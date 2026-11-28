import { randomBytes } from "crypto";
import { parse } from "tldts";

// A page shown in the messenger viewer is served from Bemby's own origin by the proxy, so
// whatever credential that page's address carries is readable by the site's own scripts
// (location.search is not hidden from them). A Bemby session token there would hand a
// third-party page the whole API. A ticket is issued instead: it authorises one thing --
// fetching from the site it was issued for, for a while -- so a page that reads its own
// ticket gains nothing it could not already do by talking to its own server.

export type WebviewMode = "app" | "page";

export type WebviewTicket = {
  id: string;
  /** The address the ticket was issued for, which is what the proxy will serve. */
  origin: string;
  host: string;
  /** `app` also injects the Mini App runtime shim; `page` is a plain web page. */
  mode: WebviewMode;
  expiresAt: number;
};

/** Long enough for a session in the viewer, short enough that a leaked ticket goes stale. */
const TTL_MS = 30 * 60_000;

/** Cap so a long session cannot grow the map without bound; oldest go first. */
const MAX_TICKETS = 200;

const tickets = new Map<string, WebviewTicket>();

function sweep(): void {
  const now = Date.now();
  for (const [id, ticket] of tickets) if (ticket.expiresAt <= now) tickets.delete(id);
  while (tickets.size >= MAX_TICKETS) {
    const oldest = tickets.keys().next();
    if (oldest.done) break;
    tickets.delete(oldest.value);
  }
}

/** Issues a ticket for one address. Throws when the URL is not one that can be proxied. */
export function issueWebviewTicket(url: string, mode: WebviewMode): WebviewTicket {
  const parsed = new URL(url);
  if (!/^https?:$/i.test(parsed.protocol)) throw new Error("Only http(s) allowed");
  sweep();
  const ticket: WebviewTicket = {
    id: randomBytes(24).toString("base64url"),
    origin: parsed.origin,
    host: parsed.hostname.toLowerCase(),
    mode,
    expiresAt: Date.now() + TTL_MS,
  };
  tickets.set(ticket.id, ticket);
  return ticket;
}

export function resolveWebviewTicket(id: string | undefined): WebviewTicket | undefined {
  if (!id) return undefined;
  const ticket = tickets.get(id);
  if (!ticket) return undefined;
  if (ticket.expiresAt <= Date.now()) {
    tickets.delete(id);
    return undefined;
  }
  return ticket;
}

/**
 * A second address for this same server, e.g. `http://ports2.example.com:53333` -- another
 * hostname pointing at the same host and port is enough, no extra port or certificate.
 *
 * Why it is needed: a Mini App reads `location.pathname` to route itself, so it has to own `/`
 * on whatever origin serves it, and Bemby's own panel already owns `/` on its origin. Served
 * under a path prefix instead, the app's router matches nothing and it renders an empty page.
 * `window.location` cannot be shimmed, so a separate origin is the only way.
 *
 * Keeping it on the same registrable domain matters twice over: the ticket cookie is then
 * same-site, so it needs no `Secure` and works over plain http; and the origin is still
 * distinct, so the page cannot reach the panel's storage where the session token lives.
 */
export function webviewPublicOrigin(): string | undefined {
  const raw = process.env.WEBVIEW_PUBLIC_ORIGIN?.trim();
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (!/^https?:$/i.test(parsed.protocol)) throw new Error("scheme");
    return parsed.origin;
  } catch {
    console.warn(`[webview] ignoring WEBVIEW_PUBLIC_ORIGIN: "${raw}" is not a valid origin`);
    return undefined;
  }
}

/** Whether a request's Host names the viewer origin, so it is the app that should answer. */
export function isWebviewHost(host: string | undefined, publicOrigin: string): boolean {
  if (!host) return false;
  const want = new URL(publicOrigin);
  const [name] = host.toLowerCase().split(":");
  return name === want.hostname.toLowerCase();
}

/** The cookie the claim step leaves behind; HttpOnly, so the page cannot read its own ticket. */
export const WEBVIEW_COOKIE = "bemby_webview";

/** Path that trades the ticket in the address for the cookie, then steps out of the way. */
export const WEBVIEW_CLAIM_PATH = "/__bemby_webview_claim";

/**
 * The address the viewer loads: the claim path on the viewer origin, carrying the ticket once
 * and the app's own path to land on. The fragment rides along untouched -- a browser keeps it
 * across a redirect, and never sends it to a server, which is where a Mini App's signed
 * account data lives.
 */
export function webviewClaimUrl(ticketId: string, url: string, publicOrigin: string): string {
  const target = new URL(url);
  const fragment = target.hash;
  const landing = `${target.pathname}${target.search}`;
  return (
    `${publicOrigin}${WEBVIEW_CLAIM_PATH}?t=${encodeURIComponent(ticketId)}` +
    `&to=${encodeURIComponent(landing)}${fragment}`
  );
}

/**
 * Where the proxy serves a ticket's pages when no viewer origin is configured. Shaped as a
 * path so the page's own relative URLs and module imports resolve through it, which a query
 * string cannot stand in for. A Mini App needs the origin above; this still suits a plain page.
 */
export function webviewProxyPath(ticketId: string): string {
  return `/api/webview/r/${encodeURIComponent(ticketId)}`;
}

/** Turns an address into the one the viewer loads, keeping the fragment on the browser side. */
export function webviewProxyUrl(ticketId: string, url: string): string {
  const target = new URL(url);
  const fragment = target.hash; // never sent to a server; a Mini App reads its account from it
  target.hash = "";
  return (
    `${webviewProxyPath(ticketId)}/${target.protocol.replace(":", "")}/${target.host}` +
    `${target.pathname}${target.search}${fragment}`
  );
}

/** Includes private suffixes: two github.io or vercel.app tenants are different sites. */
function domainInfo(host: string) {
  return parse(host.toLowerCase().replace(/\.$/, ""), { allowPrivateDomains: true });
}

/** Unknown suffixes, public suffixes and IPs fall back to their exact host. */
export function registrableDomain(host: string): string {
  const normalized = host.toLowerCase().replace(/\.$/, "");
  const result = domainInfo(normalized);
  return (result.isIcann || result.isPrivate) && result.domain ? result.domain : normalized;
}

/** A suffix alone never grants all of its tenants access. */
export function sameParty(host: string, domain: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  const d = domain.toLowerCase().replace(/\.$/, "");
  if (h === d) return true;
  const result = domainInfo(d);
  return Boolean(result.domain && (result.isIcann || result.isPrivate) && h.endsWith(`.${d}`));
}

/**
 * Whether a ticket may fetch an address: its own origin, or another host on the same
 * registrable domain. Apps commonly serve their page and their API from sibling hosts, so
 * pinning to the exact origin would break them, while allowing anything at all would make
 * the proxy a relay for any page holding a ticket.
 */
export function ticketAllowsUrl(ticket: WebviewTicket, url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!/^https?:$/i.test(parsed.protocol) || parsed.username || parsed.password) return false;
  if (parsed.origin === ticket.origin) return true;
  const origin = new URL(ticket.origin);
  const info = domainInfo(ticket.host);
  if (!info.domain || !(info.isIcann || info.isPrivate)) return false;
  if (parsed.protocol !== origin.protocol || parsed.port !== origin.port) return false;
  return sameParty(parsed.hostname, info.domain);
}
