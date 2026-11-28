import dns from "dns";
import net from "net";
import { Agent, fetch as undiciFetch } from "undici";

// Fetching an address the operator supplied means the server can be pointed at anything it
// can reach, so every such fetch goes through here. Two things guard it: the URL is checked
// before the request is made, and the socket's own name resolution is checked again as it
// connects. The second is what closes the gap the first cannot -- between a check and a
// connection the same name can resolve somewhere else, and only the address actually dialled
// decides where the bytes go.

/** Reserved and private IPv4 ranges, as [first octet, mask, match] rules where it helps. */
function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  return (
    a === 0 || // "this network"
    a === 10 || // RFC1918
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // RFC6598 carrier-grade NAT
    (a === 169 && b === 254) || // link-local, and the cloud metadata service with it
    (a === 172 && b >= 16 && b <= 31) || // RFC1918
    (a === 192 && b === 0) || // IETF protocol assignments and TEST-NET-1
    (a === 192 && b === 168) || // RFC1918
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51) || // TEST-NET-2
    (a === 203 && b === 0) || // TEST-NET-3
    a >= 224 // multicast and everything reserved above it, broadcast included
  );
}

/**
 * Expands an IPv6 address to its 16 bytes, or null when it does not parse. Written out rather
 * than matched by prefix string: `::ffff:127.0.0.1` and `::ffff:7f00:1` are the same address,
 * and a check that only reads the text form sees two different ones and lets one through.
 */
function ipv6Bytes(ip: string): Uint8Array | null {
  let text = ip;
  const zone = text.indexOf("%");
  if (zone !== -1) text = text.slice(0, zone);

  // A trailing dotted quad occupies the last four bytes
  let tail: number[] = [];
  const lastColon = text.lastIndexOf(":");
  const afterColon = text.slice(lastColon + 1);
  if (afterColon.includes(".")) {
    if (!net.isIPv4(afterColon)) return null;
    tail = afterColon.split(".").map(Number);
    text = text.slice(0, lastColon + 1) + "0:0";
  }

  const halves = text.split("::");
  if (halves.length > 2) return null;
  const toGroups = (s: string): number[] | null => {
    if (!s) return [];
    const out: number[] = [];
    for (const group of s.split(":")) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
      out.push(parseInt(group, 16));
    }
    return out;
  };
  const head = toGroups(halves[0]);
  const rest = halves.length === 2 ? toGroups(halves[1]) : [];
  if (!head || !rest) return null;

  // The dotted quad was rewritten to "0:0" above, so it is already counted in head/rest and
  // every form is simply eight groups once "::" is expanded.
  let groups: number[];
  if (halves.length === 2) {
    const fill = 8 - head.length - rest.length;
    if (fill < 0) return null;
    groups = [...head, ...Array<number>(fill).fill(0), ...rest];
  } else {
    if (head.length !== 8) return null;
    groups = head;
  }

  const bytes = new Uint8Array(16);
  const upper = tail.length ? 6 : 8;
  for (let i = 0; i < upper; i++) {
    const g = groups[i] ?? 0;
    bytes[i * 2] = (g >> 8) & 0xff;
    bytes[i * 2 + 1] = g & 0xff;
  }
  if (tail.length) bytes.set(tail, 12);
  return bytes;
}

function isBlockedIpv6(ip: string): boolean {
  const b = ipv6Bytes(ip);
  if (!b) return true;

  const embeddedIpv4 = (): string => `${b[12]}.${b[13]}.${b[14]}.${b[15]}`;
  const zeroThrough = (n: number): boolean => b.slice(0, n).every((x) => x === 0);

  // ::ffff:a.b.c.d -- an IPv4 address wearing an IPv6 coat. Judged as the IPv4 it is,
  // which is what stops ::ffff:127.0.0.1 reaching loopback.
  if (zeroThrough(10) && b[10] === 0xff && b[11] === 0xff) return isBlockedIpv4(embeddedIpv4());
  // 64:ff9b::/96 -- the well-known NAT64 prefix, likewise carrying an IPv4 destination
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b.slice(4, 12).every((x) => x === 0)) {
    return isBlockedIpv4(embeddedIpv4());
  }
  // :: (unspecified) and ::1 (loopback)
  if (zeroThrough(15) && (b[15] === 0 || b[15] === 1)) return true;
  if ((b[0] & 0xfe) === 0xfc) return true; // fc00::/7 unique local
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (b[0] === 0xff) return true; // ff00::/8 multicast
  return false;
}

/** Rejects IPs in private/reserved ranges, to prevent SSRF against internal services. */
export function isBlockedIp(ip: string): boolean {
  if (net.isIPv4(ip)) return isBlockedIpv4(ip);
  if (net.isIPv6(ip)) return isBlockedIpv6(ip);
  return true; // reject unrecognised formats
}

/**
 * The resolver the request's own socket uses. Every address a name offers is checked, not
 * just the first: a host that answers with one public and one private address would otherwise
 * pass the check and connect to the private one.
 */
const ssrfLookup = ((
  hostname: string,
  options: dns.LookupOptions | ((...args: any[]) => void),
  callback?: (...args: any[]) => void,
): void => {
  const cb = (typeof options === "function" ? options : callback)!;
  const opts: dns.LookupOptions = typeof options === "function" ? {} : options;

  dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) {
      cb(err);
      return;
    }
    const allowed = (addresses as dns.LookupAddress[]).filter((a) => !isBlockedIp(a.address));
    if (!allowed.length) {
      cb(new Error("Private IP not allowed"));
      return;
    }
    if (opts.all) cb(null, allowed);
    else cb(null, allowed[0].address, allowed[0].family);
  });
}) as unknown as typeof dns.lookup;

/** One dispatcher for every operator-supplied fetch, so the check lives on the socket. */
const ssrfAgent = new Agent({ connect: { lookup: ssrfLookup } });

export async function assertPublicUrl(rawUrl: string): Promise<void> {
  const parsed = new URL(rawUrl);
  if (!/^https?:$/i.test(parsed.protocol)) throw new Error("Only http(s) allowed");
  // A bracketed IPv6 literal keeps its brackets in `hostname`
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(hostname)) {
    // A literal address never reaches the resolver hook below, so this is its only check
    if (isBlockedIp(hostname)) throw new Error("Private IP not allowed");
    return;
  }
  const addresses = await dns.promises.lookup(hostname, { all: true });
  if (!addresses.length || addresses.some((a) => isBlockedIp(a.address))) {
    throw new Error("Private IP not allowed");
  }
}

export type SsrfFetchOptions = {
  /** Hops to follow before giving up. */
  maxHops?: number;
  /** Hand redirects back to callers that rewrite Location for a browser. */
  followRedirects?: boolean;
  /** A caller's authorization boundary, checked before every request. */
  allowUrl?: (url: string) => boolean;
};

/** Check the actual socket address as well as each URL, including redirect hops. */
export async function ssrfSafeFetch(
  startUrl: string,
  init: RequestInit,
  options: number | SsrfFetchOptions = {},
): Promise<globalThis.Response> {
  const { maxHops = 5, followRedirects = true, allowUrl } =
    typeof options === "number" ? { maxHops: options } : options;
  if (!Number.isInteger(maxHops) || maxHops < 0 || maxHops > 20) {
    throw new Error("Invalid redirect limit");
  }

  let current = new URL(startUrl);
  let method = (init.method ?? "GET").toUpperCase();
  let body = init.body;
  const headers = new Headers(init.headers);
  for (let hop = 0; hop <= maxHops; hop++) {
    init.signal?.throwIfAborted();
    if (allowUrl && !allowUrl(current.toString())) throw new Error("Redirect URL is outside this viewer session");
    await assertPublicUrl(current.toString());
    init.signal?.throwIfAborted();
    const resp = (await undiciFetch(current, {
      ...init,
      method,
      headers: Object.fromEntries(headers.entries()),
      body,
      redirect: "manual",
      dispatcher: ssrfAgent,
    } as Parameters<typeof undiciFetch>[1])) as unknown as globalThis.Response;
    if (!followRedirects || ![301, 302, 303, 307, 308].includes(resp.status)) return resp;
    const location = resp.headers.get("location");
    if (!location) return resp;
    // No redirect body is consumed by the caller. Release its connection even
    // when the next URL is malformed, refused, or exceeds the hop limit.
    await resp.body?.cancel();
    if (hop === maxHops) throw new Error("Too many redirects");
    const next = new URL(location, current);
    if (next.origin !== current.origin) {
      for (const name of ["authorization", "proxy-authorization", "cookie", "cookie2", "origin", "referer", "x-telegram-init-data"]) {
        headers.delete(name);
      }
    }
    if ((resp.status === 303 && method !== "GET" && method !== "HEAD") ||
        ((resp.status === 301 || resp.status === 302) && method === "POST")) {
      method = "GET";
      body = undefined;
      for (const name of ["content-type", "content-length", "content-encoding", "content-language", "content-location"]) headers.delete(name);
    }
    current = next;
  }
  throw new Error("Too many redirects");
}

/** Whether a response's headers let another origin frame it. */
export function headersAllowFraming(headers: Headers): boolean {
  const xfo = (headers.get("x-frame-options") ?? "").toLowerCase();
  if (xfo.includes("deny") || xfo.includes("sameorigin")) return false;
  const csp = headers.get("content-security-policy") ?? "";
  const m = csp.match(/frame-ancestors([^;]*)/i);
  // frame-ancestors listing anything but a wildcard will not include our origin
  if (m && !m[1].trim().toLowerCase().split(/\s+/).includes("*")) return false;
  return true;
}

/** Probes a URL to see whether it can be shown in the messenger's webview iframe. */
export async function isFrameable(url: string): Promise<boolean> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    let resp = await ssrfSafeFetch(url, { method: "HEAD", signal: ctrl.signal });
    if (resp.status === 405 || resp.status === 501) {
      resp = await ssrfSafeFetch(url, { signal: ctrl.signal });
      resp.body?.cancel().catch(() => {});
    }
    return headersAllowFraming(resp.headers);
  } catch {
    // Unreachable from the backend; let the browser iframe try anyway
    return true;
  } finally {
    clearTimeout(timer);
  }
}
