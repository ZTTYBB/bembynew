import { Agent, ProxyAgent, fetch as undiciFetch } from 'undici';
import { lookup } from 'node:dns';
import { randomUUID } from 'node:crypto';
import { db } from '../db/database';
import type { EmbywatchConfig, EmbywatchEpisode, EmbywatchLog, RealWatchNote } from '../types';
import { expandCommand } from './checkin';
import { assessWatchEvidence, emptyPlaybackStats, sumPlaybackStats, type PlaybackStats, type WatchStopReason } from './watchEvidence';
import {
  hasEmbyDuration,
  resolveEmbyDefaultPlayDuration,
  resolveEmbyDefaultPlayDurationMax,
  validateEmbyDurations,
} from './embyTemplate';

// Per-username cache of the expanded device name. Persisting it keeps random
// tokens (e.g. {word:4}) stable across runs; we only re-expand when the template
// changes (captured by `sig`). Keyed by Emby username since {username} varies.
const DEVICE_NAMES_KEY = 'emby_device_names';

type CachedDeviceName = { sig: string; deviceName: string };

function readDeviceNames(): Record<string, CachedDeviceName> {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(DEVICE_NAMES_KEY) as
      | { value: string }
      | undefined;
    if (!row?.value) return {};
    return JSON.parse(row.value) as Record<string, CachedDeviceName>;
  } catch {
    return {};
  }
}

function saveDeviceName(username: string, entry: CachedDeviceName): void {
  const map = readDeviceNames();
  map[username] = entry;
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
    DEVICE_NAMES_KEY,
    JSON.stringify(map),
  );
}

// Expand template variables in the device name. {username} is the Emby account
// username for the job; random tokens ({word:N}, {num:N}, {alpha:N}, {uuid})
// come from expandCommand. The expanded value is persisted per username so random
// tokens stay stable across runs, and is only re-rolled when the template changes.
function resolveDeviceName(template: string, username: string): string {
  if (!template.includes('{')) return template;
  const sig = template;
  const cached = readDeviceNames()[username];
  if (cached && cached.sig === sig) return cached.deviceName;
  const deviceName = expandCommand(template, { username });
  saveDeviceName(username, { sig, deviceName });
  return deviceName;
}

// Forces IPv4-only DNS resolution so Happy Eyeballs doesn't waste the connect
// timeout on broken IPv6 routes in container environments.
const ipv4Agent = new Agent({
  connect: { lookup: (hostname, opts, cb) => lookup(hostname, { ...opts, family: 4 }, cb) },
});
let insecureIpv4Agent: Agent | undefined;

function getInsecureIpv4Agent(): Agent {
  if (!insecureIpv4Agent) {
    insecureIpv4Agent = new Agent({
      connect: {
        lookup: (hostname, opts, cb) => lookup(hostname, { ...opts, family: 4 }, cb),
        rejectUnauthorized: false,
      },
    });
  }
  return insecureIpv4Agent;
}

// One dispatcher per proxy URL (plus optional insecure variant), reused for the
// life of the process. A fresh ProxyAgent per request leaves its keep-alive sockets
// open until they time out, so a long watch session paid a new tunnel handshake every
// call and dragged RSS up with it. The map is bounded by the number of configured proxies.
const proxyAgents = new Map<string, ProxyAgent>();

function dispatcherFor(proxyUrl?: string, ignoreCertErrors = false): Agent | ProxyAgent {
  if (!proxyUrl) return ignoreCertErrors ? getInsecureIpv4Agent() : ipv4Agent;
  const cacheKey = ignoreCertErrors ? `insecure:${proxyUrl}` : proxyUrl;
  let agent = proxyAgents.get(cacheKey);
  if (!agent) {
    agent = ignoreCertErrors
      ? new ProxyAgent({ uri: proxyUrl, requestTls: { rejectUnauthorized: false } })
      : new ProxyAgent(proxyUrl);
    proxyAgents.set(cacheKey, agent);
  }
  return agent;
}

const TLS_CERT_ERROR_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_REVOKED',
  'CERT_SIGNATURE_FAILURE',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'HOSTNAME_MISMATCH',
]);

function extractNetworkErrorCode(err: unknown): string {
  if (!err || typeof err !== 'object') return '';
  const anyErr = err as { code?: unknown; cause?: { code?: unknown } };
  const rawCode = anyErr.cause?.code ?? anyErr.code;
  if (typeof rawCode !== 'string') return '';
  if (/^(?:E[A-Z0-9_]+|UND_ERR_[A-Z0-9_]+|ABORT_ERR)$/.test(rawCode) || TLS_CERT_ERROR_CODES.has(rawCode)) {
    return rawCode;
  }
  return '';
}

export function resolveIgnoreCertErrors(value?: boolean): boolean {
  if (typeof value === 'boolean') return value;
  const setting = getSetting('default_ignore_cert_errors')?.trim().toLowerCase();
  return setting === 'true' || setting === '1';
}

const DEFAULT_UA = 'SenPlayer/6.1.2 CFNetwork/1490.0.4 Darwin/23.2.0';
const PROGRESS_INTERVAL_S = 30;
// Real Watch pace assumed (~4 Mbps) when the server exposes neither a file size
// nor a bitrate, so streaming still happens instead of being skipped.
const ASSUMED_BYTES_PER_SECOND = 500_000;
// Emby uses 100-nanosecond ticks (same as .NET TimeSpan)
const TICKS_PER_SECOND = 10_000_000;

function getSetting(key: string): string | undefined {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value;
}

/**
 * Coerces a stored duration to a usable positive number.
 *
 * Both the per-job play duration and the system default arrive as strings from
 * settings or as whatever the client serialised. An empty value, a NaN, a zero
 * or a negative must not survive: `'' ?? x` is `''` (?? only catches null and
 * undefined), `'' * 1.1` is 0, and a zero-second budget makes the job play
 * nothing at all -- which reads as "my play duration got reset".
 */
export function positiveSeconds(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * The playback budget for one run, drawn from the configured range.
 *
 * Old minimum values retain their positive-number fallback. An explicitly set
 * upper bound is strict: an invalid range must fail instead of being ignored.
 */
export function resolvePlayDuration(
  min: unknown,
  max: unknown,
  fallback: number,
): number {
  const lo = positiveSeconds(min, fallback);
  if (!hasEmbyDuration(max)) return lo;
  const error = validateEmbyDurations({ playDurationMax: max });
  if (error) throw new Error(error);
  const hi = Number(max);
  if (hi < lo) {
    throw new Error('playDurationMax must not be less than the effective playDuration');
  }
  if (hi === lo) return lo;
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

/** Fixed durations retain their old jitter; explicit ranges never exceed max. */
export function resolvePlaybackBudget(
  min: unknown,
  max: unknown,
  fallback: number,
): number {
  const seconds = resolvePlayDuration(min, max, fallback);
  return hasEmbyDuration(max)
    ? seconds
    : Math.floor(seconds * (1 + Math.random() * 0.1));
}

/**
 * Whether a failure justifies trying the next address.
 *
 * Two kinds do: the request never got an answer at all (refused, DNS, timeout),
 * or the server answered with a server error (5xx) -- either way the host is not
 * serving us. A 4xx does not: the server is up and has replied, and a backup
 * would reply the same way, so switching would bury the real error (a wrong
 * password, say) behind an unrelated one.
 */
export function isFallbackWorthy(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.message.startsWith('Cannot reach Emby server')) return true;
  // embyRequest formats HTTP failures as
  // "Emby POST /path failed: HTTP 503: detail"
  const status = /HTTP\s(\d{3})\b/.exec(err.message);
  return status ? Number(status[1]) >= 500 : false;
}

/**
 * Every address a run may try: the primary first, then the configured backups
 * in the order given.
 *
 * Trims, drops blanks and removes duplicates, so a server listed twice is not
 * tried twice. The older single-address field is read only when no list is
 * configured -- a job that somehow carries both must not try an address the
 * panel no longer shows.
 */
export function resolveServerCandidates(
  primary: string,
  config: Pick<EmbywatchConfig, 'backupUrls' | 'backupUrl'>,
): string[] {
  const list = Array.isArray(config.backupUrls) ? config.backupUrls : [];
  const listed = list.length > 0 ? list : config.backupUrl ? [config.backupUrl] : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [primary, ...listed]) {
    const url = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

// Job cancellation. The runner reports a job as "Cancelled" only when the error
// message is exactly this, so every abort path must surface it.
const CANCELLED = 'Job cancelled';

function credentialSecrets(...values: unknown[]): string[] {
  const secrets = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string' || !value) continue;
    secrets.add(value);
    try {
      const url = new URL(value);
      for (const credential of [url.username, url.password]) {
        if (!credential) continue;
        secrets.add(credential);
        try { secrets.add(decodeURIComponent(credential)); } catch { /* keep encoded form */ }
      }
      for (const secret of url.searchParams.values()) {
        if (secret) secrets.add(secret);
      }
    } catch { /* passwords and tokens are not URLs */ }
  }
  return [...secrets].sort((a, b) => b.length - a.length);
}

function safeEmbyError(error: unknown, secrets: string[] = []): string {
  let message = error instanceof Error ? error.message : String(error ?? 'Emby playback failed');
  message = message.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+/gi, '[URL redacted]');
  for (const secret of secrets) {
    if (!secret) continue;
    const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const before = /^[a-z0-9_]/i.test(secret) ? '(?<![a-z0-9_])' : '';
    const after = /[a-z0-9_]$/i.test(secret) ? '(?![a-z0-9_])' : '';
    message = message.replace(new RegExp(`${before}${escaped}${after}`, 'gi'), '[redacted]');
  }
  return message.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 1000);
}

export class EmbywatchError extends Error {
  readonly log: EmbywatchLog;

  constructor(message: string, proxy: string, sequencePlay: boolean) {
    super(message);
    this.name = 'EmbywatchError';
    this.log = {
      itemType: 'Unknown',
      title: 'Playback failed',
      runtimeSeconds: 0,
      startSeconds: 0,
      endSeconds: 0,
      watchedSeconds: 0,
      markedWatched: false,
      proxy,
      error: message,
      ...(sequencePlay ? { sequencePlay: true } : {}),
    };
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error(CANCELLED);
}

/** setTimeout that rejects immediately when the job is cancelled. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error(CANCELLED));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error(CANCELLED));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Emby's dashboard shows the session's app name/version from the Client and
// Version fields of X-Emby-Authorization, not the HTTP User-Agent. Derive them
// from the chosen UA so a custom preset (e.g. "CapyPlayer/1.0") is reflected in
// the Emby backend instead of a hardcoded client name.
function parseUaClient(ua: string): { client: string; version: string } {
  const match = /^([^/\s]+)\/([^\s(]+)/.exec(ua.trim());
  if (match?.[1] && match?.[2]) {
    return { client: match[1], version: match[2] };
  }
  return parseUaClient(DEFAULT_UA);
}

function buildAuthHeader(deviceName: string, ua: string, token?: string): string {
  // DeviceId must stay URL-safe: some stream proxies embed it in signed
  // redirect URLs and break on whitespace (the display name can keep spaces)
  const deviceId = `${deviceName.replace(/\s+/g, '-')}`;
  const { client, version } = parseUaClient(ua);
  const parts = [
    `MediaBrowser Client="${client}"`,
    `Device="${deviceName}"`,
    `DeviceId="${deviceId}"`,
    `Version="${version}"`,
  ];
  if (token) parts.push(`Token="${token}"`);
  return parts.join(', ');
}

async function embyRequest<T = any>(
  baseUrl: string,
  path: string,
  // `signal` aborts the request itself (e.g. a timeout); `cancelSignal` is the
  // job's cancellation signal and additionally maps the abort to a Job cancelled
  // error so the runner records the run as Cancelled rather than unreachable.
  opts: {
    method?: string;
    token?: string;
    ua: string;
    deviceName: string;
    body?: unknown;
    proxyUrl?: string;
    ignoreCertErrors?: boolean;
    signal?: AbortSignal;
    cancelSignal?: AbortSignal;
  }
): Promise<T> {
  const url = `${baseUrl.replace(/\/$/, '')}${path}`;
  const method = opts.method ?? 'GET';

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': opts.ua,
    'X-Emby-Authorization': buildAuthHeader(opts.deviceName, opts.ua, opts.token),
  };
  const body = opts.body != null ? JSON.stringify(opts.body) : undefined;

  throwIfAborted(opts.cancelSignal);

  let res: Response;
  try {
    res = await undiciFetch(url, {
      method,
      headers,
      body,
      signal: opts.signal ?? opts.cancelSignal,
      dispatcher: dispatcherFor(opts.proxyUrl, opts.ignoreCertErrors),
    } as Parameters<typeof undiciFetch>[1]) as unknown as Response;
  } catch (err: any) {
    throwIfAborted(opts.cancelSignal);
    // Network-level failure (ECONNREFUSED, ENOTFOUND, TLS cert errors, timeout, etc.)
    const code = extractNetworkErrorCode(err);
    const certHint =
      !opts.ignoreCertErrors && TLS_CERT_ERROR_CODES.has(code)
        ? ' — SSL/TLS certificate verification failed; enable ignoreCertErrors if this server uses an expired or mismatched cert'
        : '';
    throw new Error(`Cannot reach Emby server${code ? ` (${code})` : ''}${certHint}`);
  }

  let text: string;
  try {
    text = await res.text();
  } catch {
    throwIfAborted(opts.cancelSignal);
    throw new Error('Failed to read Emby server response');
  }
  if (!res.ok) {
    // Only an explicit API message is useful; raw bodies can contain signed URLs.
    let detail = '';
    try {
      const json = JSON.parse(text) as Record<string, unknown>;
      if (typeof json.Message === 'string' && json.Message) detail = json.Message;
      else if (typeof json.message === 'string' && json.message) detail = json.message;
    } catch { /* an HTML proxy response is not a safe log message */ }
    const password = opts.body && typeof opts.body === 'object' && 'Pw' in opts.body
      ? (opts.body as { Pw?: unknown }).Pw
      : undefined;
    const safeDetail = safeEmbyError(
      detail,
      credentialSecrets(opts.proxyUrl, baseUrl, opts.token, typeof password === 'string' ? password : undefined),
    );
    throw new Error(`Emby ${method} ${path.split('?')[0]} failed: HTTP ${res.status}${safeDetail ? `: ${safeDetail}` : ''}`);
  }
  return text ? JSON.parse(text) : (null as T);
}

/** Resolves a configured proxy id to its URL from settings, if any. */
function resolveProxyUrl(proxyId?: string): string | undefined {
  if (!proxyId) return undefined;
  try {
    const raw = getSetting('proxies');
    if (!raw) return undefined;
    const list = JSON.parse(raw) as Array<{ id: string; name?: string; url: string }>;
    return list.find(p => p.id === proxyId)?.url;
  } catch {
    return undefined;
  }
}

/**
 * The name a run's proxy is recorded under in the log, so a later investigation
 * can tell which exit a job used without cross-referencing the settings list.
 * Never log the URL: it may contain proxy credentials.
 */
export function resolveProxyLabel(proxyId?: string): string {
  if (!proxyId) return 'direct';
  try {
    const raw = getSetting('proxies');
    if (!raw) return 'direct';
    const list = JSON.parse(raw) as Array<{ id: string; name?: string; url: string }>;
    const hit = list.find(p => p.id === proxyId);
    if (!hit?.url) return 'direct';
    const label = hit.name || `proxy (${proxyId})`;
    return safeEmbyError(label, credentialSecrets(hit.url));
  } catch {
    return 'direct';
  }
}

// Cap the connection test so the UI isn't stuck waiting on a dead host
const TEST_TIMEOUT_MS = 12_000;

/**
 * Authenticates against the Emby server without playing anything, so the UI
 * can confirm the server is reachable and the credentials are valid before a
 * job is saved.
 *
 * Walks the same address list a run would, in the same order and on the same
 * rule, so a job that tests green is a job that will run. The address that
 * answered is reported back.
 */
export async function testEmbyConnection(
  serverUrl: string,
  opts: {
    username: string;
    password: string;
    userAgent?: string;
    proxyId?: string;
    backupUrls?: string[];
    backupUrl?: string;
    ignoreCertErrors?: boolean;
  },
): Promise<{ ok: boolean; userName?: string; error?: string; serverUrl?: string }> {
  const ua = opts.userAgent || getSetting('default_ua') || DEFAULT_UA;
  const deviceName = resolveDeviceName(getSetting('default_device_name') ?? 'Mac', opts.username);
  const proxyUrl = resolveProxyUrl(opts.proxyId);
  const ignoreCertErrors = resolveIgnoreCertErrors(opts.ignoreCertErrors);
  const candidates = resolveServerCandidates(serverUrl, opts);

  let lastError = '';
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    try {
      const auth = await embyRequest<any>(candidate, '/Users/AuthenticateByName', {
        method: 'POST',
        ua,
        deviceName,
        proxyUrl,
        ignoreCertErrors,
        signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
        body: { Username: opts.username, Pw: opts.password },
      });
      return { ok: true, userName: auth?.User?.Name, serverUrl: candidate };
    } catch (err: any) {
      lastError = safeEmbyError(err, credentialSecrets(opts.password, proxyUrl, candidate));
      // A 4xx is answered the same way everywhere, so stop at the first one
      if (!isFallbackWorthy(err) || i === candidates.length - 1) break;
    }
  }
  return { ok: false, error: lastError };
}

// Everything needed to reach the Emby media endpoints as the logged-in user.
type MediaOpts = {
  token: string;
  ua: string;
  userId: string;
  deviceName: string;
  proxyUrl?: string;
  ignoreCertErrors?: boolean;
  signal?: AbortSignal;
};

// Number of random items to try before giving up when verifying playability.
const MAX_PICK_ATTEMPTS = 5;
// Byte range fetched to confirm the media file is actually readable.
const PROBE_RANGE_BYTES = 65_535;

/**
 * Fetch the first bytes of a stream URL, as a real player would.
 * A readable file yields 206 (partial) or 200 with body bytes.
 */
async function probeStream(
  url: string,
  opts: { ua: string; proxyUrl?: string; ignoreCertErrors?: boolean; signal?: AbortSignal },
): Promise<boolean> {
  try {
    const res = (await undiciFetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': opts.ua,
        Range: `bytes=0-${PROBE_RANGE_BYTES}`,
      },
      signal: opts.signal,
      dispatcher: dispatcherFor(opts.proxyUrl, opts.ignoreCertErrors),
    } as Parameters<typeof undiciFetch>[1])) as unknown as Response;

    if (res.status !== 200 && res.status !== 206) {
      await res.body?.cancel?.();
      return false;
    }
    // Read one chunk and stop, rather than buffering the response. A 200 here means the
    // server ignored the Range header and is sending the whole file (common when a proxy
    // fronts Emby), so reading it in full would pull an entire movie into memory.
    const reader = res.body?.getReader?.();
    if (!reader) return false;
    try {
      const { done, value } = await reader.read();
      return !done && (value?.byteLength ?? 0) > 0;
    } finally {
      try { await reader.cancel?.(); } catch { /* already closed */ }
    }
  } catch (err) {
    // A cancelled job must abort, not be read as an unplayable item
    throwIfAborted(opts.signal);
    const code = extractNetworkErrorCode(err);
    if (!opts.ignoreCertErrors && TLS_CERT_ERROR_CODES.has(code)) {
      console.warn(
        `[embywatch] Stream probe failed TLS verification (${code}); enable ignoreCertErrors if stream host cert is expired or mismatched`,
      );
    }
    // Network-level failure reaching the stream, treat as unavailable
    return false;
  }
}

/**
 * Ask PlaybackInfo for the stream URL a real client would play. Some servers
 * front Emby with a proxy that only routes this form (e.g. redirecting
 * /videos/{id}/original.{container} to a dedicated stream host) and return
 * errors for the generic /Videos/{id}/stream path.
 */
async function getClientStreamUrl(
  baseUrl: string,
  itemId: string,
  mediaSourceId: string,
  opts: MediaOpts & { directOnly?: boolean; transcodeOnly?: boolean }
): Promise<string | undefined> {
  try {
    const info = await embyRequest<any>(baseUrl, `/Items/${itemId}/PlaybackInfo?UserId=${opts.userId}`, {
      method: 'POST',
      ua: opts.ua,
      token: opts.token,
      deviceName: opts.deviceName,
      proxyUrl: opts.proxyUrl,
      ignoreCertErrors: opts.ignoreCertErrors,
      cancelSignal: opts.signal,
      body: { DeviceProfile: { MaxStreamingBitrate: 140_000_000 } },
    });
    const sources: any[] = info?.MediaSources ?? [];
    const source = sources.find(s => s.Id === mediaSourceId) ?? sources[0];
    // directOnly keeps Real Watch on direct play; transcodeOnly is its last-resort
    // fallback for servers that advertise no direct stream at all
    const path: string | undefined = opts.directOnly
      ? source?.DirectStreamUrl
      : opts.transcodeOnly
        ? source?.TranscodingUrl
        : (source?.DirectStreamUrl ?? source?.TranscodingUrl ?? undefined);
    if (!path) return undefined;
    if (/^https?:\/\//i.test(path)) return path;
    return `${baseUrl.replace(/\/$/, '')}${path.startsWith('/') ? '' : '/'}${path}`;
  } catch {
    throwIfAborted(opts.signal);
    // PlaybackInfo unsupported or failed, caller falls back to the static URL
    return undefined;
  }
}

/**
 * Confirm the media file is actually streamable, mimicking what a real player
 * does: fetch the first bytes of the stream. If the disk/mount is down, Emby
 * can't read the file and returns a non-2xx (or an empty body), so we treat the
 * item as unavailable and avoid reporting a fake watch.
 */
async function isMediaAvailable(
  baseUrl: string,
  itemId: string,
  mediaSourceId: string,
  opts: MediaOpts
): Promise<boolean> {
  // Prefer the URL a real client would play; proxies that offload streaming
  // to another host often only route this form
  const clientUrl = await getClientStreamUrl(baseUrl, itemId, mediaSourceId, opts);
  if (clientUrl && (await probeStream(clientUrl, opts))) return true;

  // Fall back to the generic static stream URL
  const params = new URLSearchParams({
    static: 'true',
    mediaSourceId,
    api_key: opts.token,
  });
  const staticUrl = `${baseUrl.replace(/\/$/, '')}/Videos/${itemId}/stream?${params.toString()}`;
  return probeStream(staticUrl, opts);
}

function appendParam(url: string, key: string, value: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}${key}=${encodeURIComponent(value)}`;
}

// Static direct-play stream URL, tied to the play session so the byte transfer
// registers against the reported Now Playing session on the Emby dashboard.
function buildStaticStreamUrl(
  baseUrl: string,
  itemId: string,
  mediaSourceId: string,
  opts: { token: string; playSessionId: string; deviceId: string }
): string {
  const params = new URLSearchParams({
    static: 'true',
    mediaSourceId,
    api_key: opts.token,
    PlaySessionId: opts.playSessionId,
    DeviceId: opts.deviceId,
  });
  return `${baseUrl.replace(/\/$/, '')}/Videos/${itemId}/stream?${params.toString()}`;
}

type StreamProbe = { ok: boolean; size: number };

// Learn whether a stream URL is servable and, when it says so, its total size, so
// we can map a playback position to a byte offset. Servers behind proxies often
// answer without a length (chunked, redirected, or transcoding), which is fine:
// the caller streams open-ended instead of skipping Real Watch.
async function probeStreamSize(
  url: string,
  opts: { ua: string; proxyUrl?: string; ignoreCertErrors?: boolean; signal?: AbortSignal },
): Promise<StreamProbe> {
  try {
    const res = (await undiciFetch(url, {
      method: 'GET',
      headers: { 'User-Agent': opts.ua, Range: 'bytes=0-0' },
      signal: opts.signal,
      dispatcher: dispatcherFor(opts.proxyUrl, opts.ignoreCertErrors),
    } as Parameters<typeof undiciFetch>[1])) as unknown as Response;
    const contentRange = res.headers.get('content-range');
    const contentLength = res.headers.get('content-length');
    await res.body?.cancel?.();
    const ok = res.status === 200 || res.status === 206;
    if (!ok) return { ok: false, size: 0 };
    if (contentRange) {
      const m = /\/(\d+)\s*$/.exec(contentRange);
      if (m) return { ok, size: Number(m[1]) };
    }
    if (res.status === 200 && contentLength) return { ok, size: Number(contentLength) };
    return { ok, size: 0 };
  } catch {
    throwIfAborted(opts.signal);
    return { ok: false, size: 0 };
  }
}

// An HLS playlist is a text manifest, not media bytes, so its length says nothing
// about the media and it has to be drained segment by segment.
function isHlsUrl(url: string): boolean {
  return /\.m3u8(\?|$)/i.test(url);
}

type ResolvedStream = { url: string; size: number; transcoding: boolean; hls: boolean };

function withPlaySession(url: string, playSessionId: string): string {
  return /PlaySessionId=/.test(url) ? url : appendParam(url, 'PlaySessionId', playSessionId);
}

/**
 * Resolve the URL Real Watch streams from, in the order a real client would
 * settle on one: the static direct-play route, then the direct-stream URL
 * PlaybackInfo advertises (some proxies only route that form), and finally the
 * transcode stream for servers that offer no direct play at all. Transcoded bytes
 * are still real traffic, they just cost the server more.
 */
async function resolveRealStreamUrl(
  baseUrl: string,
  itemId: string,
  mediaSourceId: string,
  opts: MediaOpts & { playSessionId: string; deviceId: string }
): Promise<ResolvedStream | undefined> {
  const staticUrl = buildStaticStreamUrl(baseUrl, itemId, mediaSourceId, opts);
  const staticProbe = await probeStreamSize(staticUrl, opts);
  if (staticProbe.ok) return { url: staticUrl, size: staticProbe.size, transcoding: false, hls: false };

  const direct = await getClientStreamUrl(baseUrl, itemId, mediaSourceId, { ...opts, directOnly: true });
  if (direct) {
    const url = withPlaySession(direct, opts.playSessionId);
    const probe = await probeStreamSize(url, opts);
    if (probe.ok) return { url, size: probe.size, transcoding: false, hls: isHlsUrl(url) };
  }

  // Direct play is unavailable or unservable: fall back to the transcode stream.
  const transcode = await getClientStreamUrl(baseUrl, itemId, mediaSourceId, { ...opts, transcodeOnly: true });
  if (!transcode) return undefined;
  const url = withPlaySession(transcode, opts.playSessionId);
  const probe = await probeStreamSize(url, opts);
  if (!probe.ok) return undefined;
  const hls = isHlsUrl(url);
  return { url, size: hls ? 0 : probe.size, transcoding: true, hls };
}

/**
 * Download bytes from a URL at real playback pace and discard them, so the
 * transfer looks like a player buffering without holding the chunk in memory.
 * `end` may be omitted for an open-ended range when the file size is unknown;
 * `maxBytes` then bounds how much of it is read before the body is released.
 */
async function drainRange(
  url: string,
  start: number,
  end: number | undefined,
  opts: { ua: string; proxyUrl?: string; ignoreCertErrors?: boolean; signal?: AbortSignal; maxBytes?: number }
): Promise<number> {
  const res = (await undiciFetch(url, {
    method: 'GET',
    headers: { 'User-Agent': opts.ua, Range: `bytes=${start}-${end ?? ''}` },
    signal: opts.signal,
    dispatcher: dispatcherFor(opts.proxyUrl, opts.ignoreCertErrors),
  } as Parameters<typeof undiciFetch>[1])) as unknown as Response;

  if (res.status !== 200 && res.status !== 206) {
    await res.body?.cancel?.();
    throw new Error(`stream returned ${res.status}`);
  }
  // Cap how much of the body is read: `end` gives the requested window, maxBytes bounds an
  // open-ended range, and an HLS segment (neither set) is read to EOF. A server that ignores
  // Range answers 200 with the whole file, so without a cap one interval would pull the
  // entire movie. Stopping only once the cap is passed lets a compliant 206 finish on `done`,
  // which leaves its socket reusable.
  const cap = Math.min(end != null ? end - start + 1 : Infinity, opts.maxBytes ?? Infinity);
  let bytes = 0;
  const reader = res.body?.getReader?.();
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) bytes += value.byteLength;
        if (bytes > cap) break;
      }
    } finally {
      try { await reader.cancel?.(); } catch { /* already closed */ }
    }
  }
  return bytes;
}

// Fetch a text body (HLS playlists), returning undefined rather than throwing so
// a manifest hiccup only disables streaming for the segment.
async function fetchText(
  url: string,
  opts: { ua: string; proxyUrl?: string; ignoreCertErrors?: boolean; signal?: AbortSignal },
): Promise<string | undefined> {
  try {
    const res = (await undiciFetch(url, {
      method: 'GET',
      headers: { 'User-Agent': opts.ua },
      signal: opts.signal,
      dispatcher: dispatcherFor(opts.proxyUrl, opts.ignoreCertErrors),
    } as Parameters<typeof undiciFetch>[1])) as unknown as Response;
    if (!res.ok) {
      await res.body?.cancel?.();
      return undefined;
    }
    return await res.text();
  } catch {
    throwIfAborted(opts.signal);
    return undefined;
  }
}

type HlsSegment = { url: string; duration: number };

/**
 * Resolve an HLS master/media playlist to its segment list. A master playlist
 * (variant streams only) is followed one level to its first variant.
 */
async function loadHlsSegments(
  playlistUrl: string,
  opts: { ua: string; proxyUrl?: string; ignoreCertErrors?: boolean; signal?: AbortSignal },
  depth = 0,
): Promise<HlsSegment[]> {
  const body = await fetchText(playlistUrl, opts);
  if (!body) return [];
  const lines = body.split(/\r?\n/).map(l => l.trim());
  const abs = (uri: string) => new URL(uri, playlistUrl).toString();

  if (lines.some(l => l.startsWith('#EXT-X-STREAM-INF'))) {
    if (depth > 0) return [];
    const idx = lines.findIndex(l => l.startsWith('#EXT-X-STREAM-INF'));
    const variant = lines.slice(idx + 1).find(l => l && !l.startsWith('#'));
    return variant ? loadHlsSegments(abs(variant), opts, depth + 1) : [];
  }

  const segments: HlsSegment[] = [];
  let duration = 0;
  for (const line of lines) {
    if (line.startsWith('#EXTINF:')) {
      duration = Number.parseFloat(line.slice('#EXTINF:'.length)) || 0;
    } else if (line && !line.startsWith('#')) {
      segments.push({ url: abs(line), duration });
      duration = 0;
    }
  }
  return segments;
}

// A single playable unit: the raw Emby item plus the ids/runtime we need.
type Segment = { item: any; itemId: string; mediaSourceId: string; runtimeSeconds: number };

type PlayCtx = {
  token: string;
  ua: string;
  userId: string;
  deviceName: string;
  proxyUrl?: string;
  ignoreCertErrors: boolean;
  playSessionId: string;
  realWatch: boolean;
  signal?: AbortSignal;
};

function toSegment(candidate: any): Segment {
  const itemId: string = candidate.Id;
  return {
    item: candidate,
    itemId,
    mediaSourceId: candidate.MediaSources?.[0]?.Id ?? itemId,
    runtimeSeconds: candidate.RunTimeTicks ? Math.floor(candidate.RunTimeTicks / TICKS_PER_SECOND) : 0,
  };
}

function reqOpts(ctx: PlayCtx) {
  return {
    ua: ctx.ua,
    token: ctx.token,
    deviceName: ctx.deviceName,
    proxyUrl: ctx.proxyUrl,
    ignoreCertErrors: ctx.ignoreCertErrors,
    cancelSignal: ctx.signal,
  };
}

function mediaOpts(ctx: PlayCtx): MediaOpts {
  return {
    token: ctx.token,
    ua: ctx.ua,
    userId: ctx.userId,
    deviceName: ctx.deviceName,
    proxyUrl: ctx.proxyUrl,
    ignoreCertErrors: ctx.ignoreCertErrors,
    signal: ctx.signal,
  };
}

// Pulls the bytes a player would consume between two playback positions.
type Streamer = {
  transcoding: boolean;
  pull: (fromSeconds: number, toSeconds: number) => Promise<number>;
};

/**
 * Build the Real Watch byte puller for a segment: resolve a stream URL, work out
 * a playback rate, and pick the strategy that suits what the server exposes
 * (ranged reads when the size is known, open-ended reads when it isn't, segment
 * reads for HLS). Returns undefined only when no URL is servable at all.
 */
async function buildStreamer(serverUrl: string, ctx: PlayCtx, seg: Segment): Promise<Streamer | undefined> {
  const { itemId, mediaSourceId, item, runtimeSeconds } = seg;
  const net = { ua: ctx.ua, proxyUrl: ctx.proxyUrl, ignoreCertErrors: ctx.ignoreCertErrors, signal: ctx.signal };

  const resolved = await resolveRealStreamUrl(serverUrl, itemId, mediaSourceId, {
    ...mediaOpts(ctx),
    playSessionId: ctx.playSessionId,
    deviceId: ctx.deviceName.replace(/\s+/g, '-'),
  });
  if (!resolved) return undefined;

  const source = item.MediaSources?.[0];
  const fileSize = resolved.size > 0 ? resolved.size : Number(source?.Size) || 0;
  const bytesPerSecond =
    fileSize > 0 && runtimeSeconds > 0
      ? fileSize / runtimeSeconds
      : Number(source?.Bitrate) > 0
        ? Number(source.Bitrate) / 8
        : ASSUMED_BYTES_PER_SECOND;

  const kind = resolved.hls ? 'HLS transcode' : resolved.transcoding ? 'transcode' : 'direct';
  const rate = `~${Math.round((bytesPerSecond * 8) / 1000)} kbps`;
  console.log(
    `[embywatch] Real Watch — ${rate} ${kind} stream for "${item.Name}"${fileSize > 0 ? '' : ' (size unknown)'}`,
  );

  if (resolved.hls) {
    const segments = await loadHlsSegments(resolved.url, net);
    if (!segments.length) return undefined;
    // Walk the playlist in step with playback, skipping past what the reported
    // position has already covered so a resume doesn't re-download the start.
    // Only when the playlist spans that position though: a transcode session
    // started mid-item lists segments from the current position, not from zero.
    const playlistSeconds = segments.reduce((s, e) => s + e.duration, 0);
    let cursor = 0;
    let covered = 0;
    return {
      transcoding: true,
      pull: async (from, to) => {
        while (
          playlistSeconds > from &&
          cursor < segments.length &&
          covered + segments[cursor].duration <= from
        ) {
          covered += segments[cursor].duration;
          cursor++;
        }
        const window = Math.max(0, to - from);
        let bytes = 0;
        let pulled = 0;
        while (cursor < segments.length && pulled < window) {
          const s = segments[cursor];
          bytes += await drainRange(s.url, 0, undefined, net);
          pulled += s.duration > 0 ? s.duration : window;
          covered += s.duration;
          cursor++;
        }
        return bytes;
      },
    };
  }

  const offsetAt = (sec: number): number => {
    const at = Math.max(0, Math.floor(sec * bytesPerSecond));
    return fileSize > 0 ? Math.min(fileSize - 1, at) : at;
  };
  // With an unknown size the byte offset is only an estimate, so it can land past
  // the end of the file. The first 416 drops us back to reading from the start.
  let useOffsets = true;
  return {
    transcoding: resolved.transcoding,
    pull: async (from, to) => {
      const start = useOffsets ? offsetAt(from) : 0;
      if (fileSize > 0) {
        const end = Math.max(start, offsetAt(to) - 1);
        return drainRange(resolved.url, start, end, net);
      }
      // Size unknown: read open-ended and stop at this window's byte budget.
      const maxBytes = Math.max(1, Math.floor((to - from) * bytesPerSecond));
      try {
        return await drainRange(resolved.url, start, undefined, { ...net, maxBytes });
      } catch (e: any) {
        if (start === 0 || !/416/.test(String(e?.message))) throw e;
        useOffsets = false;
        return drainRange(resolved.url, 0, undefined, { ...net, maxBytes });
      }
    },
  };
}

/**
 * Generates a standard 32-character lowercase hex string compliant with Emby's
 * GUID session validation model (introduced and enforced in Emby 4.9+).
 */
export function generatePlaySessionId(): string {
  return randomUUID().replace(/-/g, '').toLowerCase();
}

/** POST /Sessions/Playing → progress loop (+ Real Watch byte streaming) → /Sessions/Playing/Stopped. */
async function playSegment(
  serverUrl: string,
  ctx: PlayCtx,
  seg: Segment,
  startSeconds: number,
  watchSeconds: number,
): Promise<{ streamedBytes: number; note?: RealWatchNote; transcoded?: boolean; stats: PlaybackStats }> {
  const { itemId, mediaSourceId } = seg;
  const startTicks = startSeconds * TICKS_PER_SECOND;

  // Emby 4.9+ validates PlaySessionId strictly as a 32-hex GUID and expects the
  // ID returned by POST /Items/{id}/PlaybackInfo when available.
  let playSessionId = generatePlaySessionId();
  try {
    const info = await embyRequest<any>(serverUrl, `/Items/${itemId}/PlaybackInfo?UserId=${ctx.userId}`, {
      method: 'POST',
      ...reqOpts(ctx),
      body: { DeviceProfile: { MaxStreamingBitrate: 140_000_000 } },
    });
    if (typeof info?.PlaySessionId === 'string' && /^[0-9a-fA-F-]{32,36}$/.test(info.PlaySessionId)) {
      playSessionId = info.PlaySessionId.replace(/-/g, '').toLowerCase();
    }
  } catch {
    // If PlaybackInfo fails or is unsupported by an older/custom server, proceed
    // with the generated standard 32-hex GUID
  }

  // Update ctx.playSessionId for this segment so byte streaming, progress reports,
  // and stopped notifications all reference the matching valid session
  ctx.playSessionId = playSessionId;

  await embyRequest(serverUrl, '/Sessions/Playing', {
    method: 'POST',
    ...reqOpts(ctx),
    body: {
      ItemId: itemId,
      MediaSourceId: mediaSourceId,
      PlaySessionId: playSessionId,
      PositionTicks: startTicks,
      IsPaused: false,
      CanSeek: true,
    },
  });

  // Real Watch: resolve a stream and pull the media bytes a real client would,
  // in step with the reported position. When nothing is servable we record why,
  // so the log explains itself instead of just reporting 0 bytes.
  let streamedBytes = 0;
  const stats = emptyPlaybackStats();
  let streamer: Streamer | undefined;
  let note: RealWatchNote | undefined;
  if (ctx.realWatch) {
    streamer = await buildStreamer(serverUrl, ctx, seg);
    if (!streamer) {
      note = 'no-stream-url';
      console.warn('[embywatch] Real Watch: the server serves no direct-play or transcode stream — streaming skipped for this segment');
    }
  }

  let elapsed = 0;
  try {
    while (elapsed < watchSeconds) {
      // Natural jitter: vary the interval slightly (±3s) to simulate realistic player network activity
      const jitter = Math.floor(Math.random() * 7) - 3;
      const nominal = Math.max(10, PROGRESS_INTERVAL_S + jitter);
      const wait = Math.min(nominal, watchSeconds - elapsed);

      if (streamer) {
        // Pull this interval's byte window while waiting, so real streaming
        // traffic tracks the reported position like an actual player.
        const from = startSeconds + elapsed;
        await Promise.all([
          sleep(wait * 1000, ctx.signal),
          streamer
            .pull(from, from + wait)
            .then(b => {
              streamedBytes += b;
            })
            .catch(e => {
              if (ctx.signal?.aborted) return; // cancellation surfaces via sleep
              stats.streamChunksFailed++;
              console.warn(
                '[embywatch] Real Watch stream chunk failed:',
                safeEmbyError(e, credentialSecrets(ctx.proxyUrl, ctx.token)),
              );
            }),
        ]);
      } else {
        await sleep(wait * 1000, ctx.signal);
      }
      elapsed += wait;

      try {
        await embyRequest(serverUrl, '/Sessions/Playing/Progress', {
          method: 'POST',
          ...reqOpts(ctx),
          body: {
            ItemId: itemId,
            MediaSourceId: mediaSourceId,
            PlaySessionId: ctx.playSessionId,
            PositionTicks: startTicks + elapsed * TICKS_PER_SECOND,
            IsPaused: false,
          },
        });
        stats.progressReportsSucceeded++;
      } catch (err) {
        if (ctx.signal?.aborted) throw err;
        stats.progressReportsFailed++;
        console.warn(
          '[embywatch] Progress report failed (non-fatal):',
          safeEmbyError(err, credentialSecrets(ctx.proxyUrl, ctx.token)),
        );
      }
    }
  } catch (err) {
    // Cancelled (or failed) mid-playback: still tell Emby we stopped, otherwise
    // the session lingers in Now Playing until the server times it out.
    await reportStopped(serverUrl, ctx, seg, startSeconds + elapsed).catch(() => {});
    throw err;
  }

  await reportStopped(serverUrl, ctx, seg, startSeconds + watchSeconds);

  // A resolved stream that yielded nothing means every ranged read failed.
  if (ctx.realWatch && !note && streamedBytes === 0) note = 'stream-failed';

  return { streamedBytes, note, transcoded: streamer?.transcoding, stats };
}

// The Stopped report deliberately ignores the job's cancel signal — it is the
// cleanup for a cancelled run, so it gets its own timeout instead.
const STOP_REPORT_TIMEOUT_MS = 10_000;

async function reportStopped(serverUrl: string, ctx: PlayCtx, seg: Segment, positionSeconds: number): Promise<void> {
  await embyRequest(serverUrl, '/Sessions/Playing/Stopped', {
    method: 'POST',
    ua: ctx.ua,
    token: ctx.token,
    deviceName: ctx.deviceName,
    proxyUrl: ctx.proxyUrl,
    ignoreCertErrors: ctx.ignoreCertErrors,
    signal: AbortSignal.timeout(STOP_REPORT_TIMEOUT_MS),
    body: {
      ItemId: seg.itemId,
      MediaSourceId: seg.mediaSourceId,
      PlaySessionId: ctx.playSessionId,
      PositionTicks: positionSeconds * TICKS_PER_SECOND,
    },
  });
}

async function markPlayed(serverUrl: string, ctx: PlayCtx, itemId: string): Promise<boolean> {
  try {
    await embyRequest(serverUrl, `/Users/${ctx.userId}/PlayedItems/${itemId}`, { method: 'POST', ...reqOpts(ctx) });
    return true;
  } catch (e) {
    throwIfAborted(ctx.signal);
    console.warn(
      '[embywatch] Failed to mark item as watched:',
      safeEmbyError(e, credentialSecrets(ctx.proxyUrl, ctx.token)),
    );
    return false;
  }
}

/** First streamable segment from a candidate list, honouring verifyPlayable. */
async function firstPlayable(
  serverUrl: string,
  ctx: PlayCtx,
  candidates: any[],
  verifyPlayable: boolean,
): Promise<Segment | undefined> {
  for (const candidate of candidates) {
    throwIfAborted(ctx.signal);
    const seg = toSegment(candidate);
    if (!verifyPlayable || (await isMediaAvailable(serverUrl, seg.itemId, seg.mediaSourceId, mediaOpts(ctx)))) {
      return seg;
    }
    console.warn(`[embywatch] "${candidate.Name}" is not streamable — trying another item`);
  }
  return undefined;
}

/**
 * Resolve a configured library (name or 1-based index) to its Emby id. Returns
 * undefined when blank or unmatched, so callers fall back to the whole server.
 */
async function resolveLibraryId(serverUrl: string, ctx: PlayCtx, library?: string): Promise<string | undefined> {
  const raw = (library ?? '').trim();
  if (!raw) return undefined;
  try {
    const views = await embyRequest<any>(serverUrl, `/Users/${ctx.userId}/Views`, reqOpts(ctx));
    const items: any[] = views.Items ?? [];
    // Name match first, so a library literally named "4" wins over index 4.
    const byName = items.find(v => (v.Name ?? '').trim().toLowerCase() === raw.toLowerCase());
    if (byName) return byName.Id;
    if (/^\d+$/.test(raw)) {
      const idx = Number(raw) - 1; // 1-based
      if (idx >= 0 && idx < items.length) return items[idx].Id;
    }
    console.warn(`[embywatch] Library "${raw}" not found — using the whole server`);
    return undefined;
  } catch (e) {
    throwIfAborted(ctx.signal);
    console.warn(
      '[embywatch] Failed to list libraries, using the whole server:',
      safeEmbyError(e, credentialSecrets(ctx.proxyUrl, ctx.token)),
    );
    return undefined;
  }
}

// Library scoping notes: some servers (and ID-aliasing proxies) ignore ParentId
// on Resume/NextUp and on any item-selector query (Ids, SearchTerm, Filters), and
// won't recurse to Episodes under a library. Only plain ParentId *browsing* of a
// library's Series/Movies is reliable. So we never enumerate the whole library
// (that reads like scraping) — we take a small random sample to pick from, and
// scoped resume returns only in-library resumables (or nothing), never the global
// Continue Watching list.
const LIBRARY_SAMPLE_SIZE = 12;

async function available(serverUrl: string, ctx: PlayCtx, seg: Segment): Promise<boolean> {
  return isMediaAvailable(serverUrl, seg.itemId, seg.mediaSourceId, mediaOpts(ctx));
}

/** A bounded random sample of a library's Series/Movies (no full enumeration). */
async function librarySample(serverUrl: string, ctx: PlayCtx, parentId: string, limit: number): Promise<any[]> {
  try {
    const page = await embyRequest<any>(
      serverUrl,
      `/Users/${ctx.userId}/Items?ParentId=${parentId}&Recursive=true&IncludeItemTypes=Series,Movie&SortBy=Random&Limit=${limit}&Fields=MediaSources,RunTimeTicks`,
      reqOpts(ctx),
    );
    return page.Items ?? [];
  } catch {
    throwIfAborted(ctx.signal);
    return [];
  }
}

/** Expand a library member to a segment: a Series → a random episode; a Movie as-is. */
async function memberToSegment(serverUrl: string, ctx: PlayCtx, member: any): Promise<Segment | undefined> {
  if (member.Type !== 'Series') return toSegment(member);
  const eps = await embyRequest<any>(serverUrl, `/Shows/${member.Id}/Episodes?UserId=${ctx.userId}&Fields=MediaSources,RunTimeTicks`, reqOpts(ctx));
  const list: any[] = eps.Items ?? [];
  if (!list.length) return undefined;
  return toSegment(list[Math.floor(Math.random() * list.length)]);
}

// Pick a random streamable segment from within a library, using a bounded sample.
async function pickRandomFromLibrary(serverUrl: string, ctx: PlayCtx, parentId: string, verifyPlayable: boolean): Promise<Segment | undefined> {
  const sample = await librarySample(serverUrl, ctx, parentId, LIBRARY_SAMPLE_SIZE);
  const maxAttempts = Math.min(sample.length, verifyPlayable ? MAX_PICK_ATTEMPTS : 1);
  const tried = new Set<number>();
  for (let attempt = 0; attempt < maxAttempts && tried.size < sample.length; attempt++) {
    throwIfAborted(ctx.signal);
    let idx = Math.floor(Math.random() * sample.length);
    while (tried.has(idx)) idx = (idx + 1) % sample.length;
    tried.add(idx);
    const seg = await memberToSegment(serverUrl, ctx, sample[idx]);
    if (!seg) continue;
    if (!verifyPlayable || (await available(serverUrl, ctx, seg))) return seg;
    console.warn(`[embywatch] "${seg.item.Name}" is not streamable — trying another library item`);
  }
  return undefined;
}

// Library membership for a resume candidate. The primary signal is the item's
// Ancestors chain: real Emby servers return it with the library's CollectionFolder
// (view) id, even though the physical ParentId chain runs through separate folders
// (Series -> letter folder -> disk folder -> root), so "series ParentId == view id"
// never matches there. Falls back to the series' ParentId for aliasing proxies that
// flatten the hierarchy and 404 on Ancestors. Bounded: at most one lookup per series
// (episodes of a series share the same ancestors), cached across the resume list.
async function ancestorsIncludeLibrary(serverUrl: string, ctx: PlayCtx, itemId: string, libraryId: string): Promise<boolean> {
  try {
    const anc = await embyRequest<any>(serverUrl, `/Items/${itemId}/Ancestors?UserId=${ctx.userId}`, reqOpts(ctx));
    return Array.isArray(anc) && anc.some((a: any) => a?.Id === libraryId);
  } catch {
    throwIfAborted(ctx.signal);
    return false;
  }
}

async function seriesParentId(serverUrl: string, ctx: PlayCtx, seriesId: string): Promise<string | undefined> {
  try {
    const s = await embyRequest<any>(serverUrl, `/Users/${ctx.userId}/Items/${seriesId}?Fields=ParentId`, reqOpts(ctx));
    return s?.ParentId;
  } catch {
    throwIfAborted(ctx.signal);
    return undefined;
  }
}

async function itemInLibrary(serverUrl: string, ctx: PlayCtx, item: any, libraryId: string, cache: Map<string, boolean>): Promise<boolean> {
  if (!item) return false;
  if (item.ParentId === libraryId) return true; // movie/series directly under the view
  const key = item.Type === 'Episode' ? (item.SeriesId ?? item.Id) : item.Id;
  if (cache.has(key)) return cache.get(key) as boolean;
  let inLib = await ancestorsIncludeLibrary(serverUrl, ctx, item.Id, libraryId);
  if (!inLib) {
    const seriesId = item.Type === 'Episode' ? item.SeriesId : item.Id;
    if (seriesId) inLib = (await seriesParentId(serverUrl, ctx, seriesId)) === libraryId;
  }
  cache.set(key, inLib);
  return inLib;
}

// In-library resume: the global Continue Watching list (which the proxy returns
// unscoped) filtered to the target library by each item's series ParentId. This
// is what lets us resume the right in-library show without scanning the library.
async function libraryResumeSegment(serverUrl: string, ctx: PlayCtx, parentId: string, verifyPlayable: boolean): Promise<Segment | undefined> {
  let res: any;
  try {
    res = await embyRequest<any>(
      serverUrl,
      `/Users/${ctx.userId}/Items/Resume?Limit=25&MediaTypes=Video&Recursive=true&Fields=MediaSources,RunTimeTicks,UserData,ParentId,SeriesId`,
      reqOpts(ctx),
    );
  } catch {
    throwIfAborted(ctx.signal);
    return undefined;
  }
  const cache = new Map<string, boolean>();
  for (const cand of res.Items ?? []) {
    throwIfAborted(ctx.signal);
    if (Number(cand.UserData?.PlaybackPositionTicks) <= 0) continue;
    if (!(await itemInLibrary(serverUrl, ctx, cand, parentId, cache))) continue;
    const seg = toSegment(cand);
    if (!verifyPlayable || (await available(serverUrl, ctx, seg))) return seg;
  }
  return undefined;
}

/** Random streamable item (existing behaviour), retried up to MAX_PICK_ATTEMPTS. */
async function pickRandomSegment(serverUrl: string, ctx: PlayCtx, verifyPlayable: boolean, parentId?: string): Promise<Segment | undefined> {
  const attempts = verifyPlayable ? MAX_PICK_ATTEMPTS : 1;
  const scope = parentId ? `&ParentId=${parentId}` : '';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const items = await embyRequest<any>(
      serverUrl,
      `/Users/${ctx.userId}/Items?SortBy=Random&Limit=1&IncludeItemTypes=Episode,Movie&Recursive=true&Fields=MediaSources,RunTimeTicks${scope}`,
      reqOpts(ctx),
    );
    if (!items.Items?.length) return undefined;
    const seg = toSegment(items.Items[0]);
    if (!verifyPlayable || (await isMediaAvailable(serverUrl, seg.itemId, seg.mediaSourceId, mediaOpts(ctx)))) {
      return seg;
    }
    console.warn(`[embywatch] "${seg.item.Name}" is not streamable (attempt ${attempt}/${attempts}) — trying another item`);
  }
  return undefined;
}

/** The next episode in the series after `item`, or undefined at the series end. */
async function getNextEpisode(serverUrl: string, ctx: PlayCtx, item: any, verifyPlayable: boolean): Promise<Segment | undefined> {
  if (item.Type !== 'Episode' || !item.SeriesId) return undefined;
  const eps = await embyRequest<any>(serverUrl, `/Shows/${item.SeriesId}/Episodes?UserId=${ctx.userId}&Fields=MediaSources,RunTimeTicks`, reqOpts(ctx));
  const list: any[] = eps.Items ?? [];
  const idx = list.findIndex(e => e.Id === item.Id);
  if (idx < 0 || idx + 1 >= list.length) return undefined;
  const next = toSegment(list[idx + 1]);
  if (verifyPlayable && !(await isMediaAvailable(serverUrl, next.itemId, next.mediaSourceId, mediaOpts(ctx)))) {
    return undefined;
  }
  return next;
}

// Bound the chain so a bad runtime/position can never loop forever.
const MAX_SEQUENCE_SEGMENTS = 30;

/**
 * Sequence Play: resume where the user left off (Emby "Continue Watching"),
 * else the next unwatched episode (Next Up), else a random item; then keep
 * playing the next episode each time one finishes until the play duration is
 * used up. An episode is marked watched only when it actually reaches the end,
 * so a partially-watched item stays in the resume list for next time.
 */
async function runSequencePlay(
  serverUrl: string,
  ctx: PlayCtx,
  config: EmbywatchConfig,
  opts: { playDuration: number; verifyPlayable: boolean; parentId?: string },
): Promise<EmbywatchLog> {
  const { playDuration, verifyPlayable, parentId } = opts;

  const asResume = (seg: Segment): { seg: Segment; start: number } => {
    const posTicks = Number(seg.item.UserData?.PlaybackPositionTicks) || 0;
    const start = posTicks > 0 ? Math.floor(posTicks / TICKS_PER_SECOND) : 0;
    console.log(`[embywatch] Sequence Play: resuming "${seg.item.Name}" at ${start}s`);
    return { seg, start };
  };
  const asRandom = (seg: Segment, label: string): { seg: Segment; start: number } => {
    const start = seg.runtimeSeconds > 0 ? Math.floor(seg.runtimeSeconds * (0.05 + Math.random() * 0.05)) : 0;
    console.log(`[embywatch] Sequence Play: ${label} "${seg.item.Name}" from ${start}s`);
    return { seg, start };
  };

  // Pick within the library (bounded, no full scan). Resume is scoped and only
  // kept when it has a real playback position; otherwise start a random title.
  const pickInLibrary = async (lib: string): Promise<{ seg: Segment; start: number } | undefined> => {
    const resumeSeg = await libraryResumeSegment(serverUrl, ctx, lib, verifyPlayable);
    if (resumeSeg) return asResume(resumeSeg);
    const seg = await pickRandomFromLibrary(serverUrl, ctx, lib, verifyPlayable);
    return seg ? asRandom(seg, 'nothing to resume, random from library') : undefined;
  };

  // Whole-server selection (no library scope): resume → next up → random.
  const pickWholeServer = async (): Promise<{ seg: Segment; start: number } | undefined> => {
    const resume = await embyRequest<any>(
      serverUrl,
      `/Users/${ctx.userId}/Items/Resume?Limit=10&MediaTypes=Video&Recursive=true&Fields=MediaSources,RunTimeTicks`,
      reqOpts(ctx),
    );
    let seg = await firstPlayable(serverUrl, ctx, resume.Items ?? [], verifyPlayable);
    if (seg) return asResume(seg);
    const nextUp = await embyRequest<any>(serverUrl, `/Shows/NextUp?UserId=${ctx.userId}&Limit=10&Fields=MediaSources,RunTimeTicks`, reqOpts(ctx));
    seg = await firstPlayable(serverUrl, ctx, nextUp.Items ?? [], verifyPlayable);
    if (seg) {
      console.log(`[embywatch] Sequence Play: starting Next Up "${seg.item.Name}"`);
      return { seg, start: 0 };
    }
    seg = await pickRandomSegment(serverUrl, ctx, verifyPlayable);
    return seg ? asRandom(seg, 'nothing to resume, random') : undefined;
  };

  let started = parentId ? await pickInLibrary(parentId) : await pickWholeServer();
  // If the chosen library has nothing to play, fall back to the whole server.
  if (!started && parentId) {
    console.warn('[embywatch] Sequence Play: library has nothing to play — falling back to the whole server');
    started = await pickWholeServer();
  }
  if (!started) {
    throw new Error('No streamable items found on Emby server — media may be offline (disk down); skipped reporting');
  }
  let cur: Segment | undefined = started.seg;
  let curStart = started.start;

  let budget = playDuration;
  let totalStreamed = 0;
  let episodesCompleted = 0;
  let stopReason: WatchStopReason = 'unknown';
  const episodes: Array<EmbywatchEpisode & { stats: PlaybackStats }> = [];
  const maxEpisodes = typeof config.maxEpisodesPerRun === 'number' && config.maxEpisodesPerRun > 0
    ? config.maxEpisodesPerRun
    : 2;

  for (let i = 0; i < MAX_SEQUENCE_SEGMENTS && cur && budget > 0; i++) {
    throwIfAborted(ctx.signal);
    const rt = cur.runtimeSeconds;
    const episodeRemaining = rt > 0 ? Math.max(0, rt - curStart) : budget;
    const watchSeconds = Math.min(budget, episodeRemaining);

    let segStreamed = 0;
    let segNote: RealWatchNote | undefined;
    let segTranscoded = false;
    let segStats = emptyPlaybackStats();
    if (watchSeconds > 0) {
      console.log(`[embywatch] Watching "${cur.item.Name}" (${cur.item.Type}) from ${curStart}s for ${watchSeconds}s`);
      const played = await playSegment(serverUrl, ctx, cur, curStart, watchSeconds);
      segStreamed = played.streamedBytes;
      segNote = played.note;
      segTranscoded = played.transcoded === true;
      segStats = played.stats;
      totalStreamed += segStreamed;
    }

    const end = curStart + watchSeconds;
    const finished = rt > 0 && end >= Math.floor(rt * 0.99);
    budget -= watchSeconds;

    // Mark watched only when the episode actually reached its end.
    let marked = false;
    if (finished && config.markWatched !== false) marked = await markPlayed(serverUrl, ctx, cur.itemId);
    if (finished) episodesCompleted++;

    // Record every segment that actually played (skip zero-length resume-at-end hops).
    if (watchSeconds > 0) {
      episodes.push({
        itemType: cur.item.Type ?? 'Unknown',
        title: cur.item.Name ?? 'Unknown',
        seriesName: cur.item.SeriesName,
        seasonNumber: cur.item.ParentIndexNumber,
        episodeNumber: cur.item.IndexNumber,
        runtimeSeconds: rt,
        startSeconds: curStart,
        endSeconds: end,
        watchedSeconds: watchSeconds,
        markedWatched: marked,
        streamedBytes: ctx.realWatch ? segStreamed : undefined,
        realWatchNote: segNote,
        realWatchTranscoded: segTranscoded ? true : undefined,
        stats: segStats,
      });
    }

    if (!finished) {
      stopReason = budget <= 0 ? 'target_reached' : 'media_end';
      break; // leave the partial in resume
    }
    if (episodesCompleted >= maxEpisodes) {
      stopReason = budget <= 0 ? 'target_reached' : 'episode_limit';
      console.log(`[embywatch] Sequence Play: reached episode limit (${maxEpisodes}), ending sequence`);
      break;
    }
    cur = await getNextEpisode(serverUrl, ctx, cur.item, verifyPlayable);
    curStart = 0;
    if (!cur) stopReason = budget <= 0 ? 'target_reached' : 'no_next_episode';
  }

  // Fall back to a placeholder entry if nothing ever played (e.g. runtime unknown
  // and budget 0), so the log always has a top-level item.
  const totalWatched = episodes.reduce((s, e) => s + e.watchedSeconds, 0);
  if (totalWatched >= playDuration) stopReason = 'target_reached';
  const stats = sumPlaybackStats(episodes.map(episode => episode.stats));
  const assessment = assessWatchEvidence({
    targetSeconds: playDuration, observedSeconds: totalWatched,
    streamedBytes: ctx.realWatch ? totalStreamed : null,
    realWatchRequired: ctx.realWatch, stopReason, stats,
    streamUnavailable: episodes.some(episode => episode.realWatchNote !== undefined),
  });
  const head = episodes[episodes.length - 1] ?? {
    itemType: 'Unknown',
    title: 'Unknown',
    runtimeSeconds: 0,
    startSeconds: 0,
    endSeconds: 0,
    watchedSeconds: 0,
    markedWatched: false,
  };

  // Surface the first segment's failure reason at the top level, so a run that
  // streamed nothing says why rather than showing a bare 0 MB.
  const runNote = episodes.find(e => e.realWatchNote)?.realWatchNote;
  const runTranscoded = episodes.some(e => e.realWatchTranscoded);

  if (ctx.realWatch) {
    console.log(`[embywatch] Real Watch streamed ${(totalStreamed / 1_048_576).toFixed(1)} MB across ${episodes.length} segment(s)`);
  }
  console.log(`[embywatch] Sequence Play complete — ${episodes.length} segment(s), ${episodesCompleted} finished, ${totalWatched}s total`);

  return {
    ...head,
    // The sequence can stop below its target; assessment records that shortfall.
    watchedSeconds: totalWatched,
    streamedBytes: ctx.realWatch ? totalStreamed : undefined,
    realWatchNote: totalStreamed === 0 ? runNote : undefined,
    realWatchTranscoded: runTranscoded ? true : undefined,
    sequencePlay: true,
    episodesCompleted,
    episodes,
    stats,
    assessment,
  };
}

async function runEmbywatchSession(
  serverUrl: string,
  config: EmbywatchConfig,
  signal: AbortSignal | undefined,
  context: { proxyUrl?: string; proxyLabel: string; secrets: string[] },
): Promise<EmbywatchLog> {
  throwIfAborted(signal);
  if (!config.username) throw new Error('Emby username is required');
  const ua = config.userAgent ?? getSetting('default_ua') ?? DEFAULT_UA;
  // Neither the job's own value nor the system default is trusted to be a usable
  // number -- see positiveSeconds. A range above the floor re-rolls per run.
  const defaultPlayDuration = resolveEmbyDefaultPlayDuration(getSetting('default_play_duration'));
  const defaultPlayDurationMax = resolveEmbyDefaultPlayDurationMax(getSetting('default_play_duration_max'));
  const effectiveMin = config.playDuration ?? defaultPlayDuration;
  let effectiveMax = config.playDurationMax;
  if (!hasEmbyDuration(effectiveMax) && defaultPlayDurationMax !== undefined && defaultPlayDurationMax >= Number(effectiveMin)) {
    effectiveMax = defaultPlayDurationMax;
  }
  const playDuration = resolvePlaybackBudget(
    effectiveMin,
    effectiveMax,
    defaultPlayDuration,
  );
  const deviceName = resolveDeviceName(getSetting('default_device_name') ?? 'Yamby', config.username);

  const proxyUrl = context.proxyUrl;
  // Recorded in the log so a later investigation knows which exit was used
  const proxyLabel = context.proxyLabel;
  const ignoreCertErrors = resolveIgnoreCertErrors(config.ignoreCertErrors);

  // 1. Authenticate. A backup address only steps in when the primary is
  //    unreachable outright; the URL that answers is the one the whole run uses,
  //    because the auth token, library picks and playback reports must all land
  //    on the same server.
  const authenticate = (baseUrl: string) =>
    embyRequest<any>(baseUrl, '/Users/AuthenticateByName', {
      method: 'POST',
      ua,
      deviceName,
      proxyUrl,
      ignoreCertErrors,
      cancelSignal: signal,
      body: { Username: config.username, Pw: config.password },
    });

  // Try each address in turn. The first that answers is the one the whole run
  // uses -- the auth token, library picks and playback reports must all land on
  // the same server -- so `serverUrl` is reassigned rather than threaded through.
  const candidates = resolveServerCandidates(serverUrl, config);
  let auth: any;
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    try {
      auth = await authenticate(candidate);
      if (candidate !== serverUrl) {
        console.warn(`[embywatch] Switched to backup server ${candidate}`);
        serverUrl = candidate;
      }
      break;
    } catch (err) {
      throwIfAborted(signal);
      // A 4xx is answered the same way by every address, so report it instead of
      // walking the rest of the list
      if (!isFallbackWorthy(err) || i === candidates.length - 1) throw err;
      const detail = err instanceof Error ? err.message : String(err);
      console.warn(`[embywatch] ${candidate} did not serve us (${detail}); trying ${candidates[i + 1]}`);
    }
  }

  const token: string = auth.AccessToken;
  if (typeof token === 'string' && token) context.secrets.push(token);
  const userId: string = auth.User.Id;
  console.log('[embywatch] Authenticated with Emby server');

  // 2. Build the play context (session id, device, streaming flag).
  const verifyPlayable = config.verifyPlayable !== false;
  const ctx: PlayCtx = {
    token,
    ua,
    userId,
    deviceName,
    proxyUrl,
    ignoreCertErrors,
    playSessionId: generatePlaySessionId(),
    realWatch: config.realWatch === true,
    signal,
  };

  // Optionally scope everything to one library (name or 1-based index).
  const parentId = await resolveLibraryId(serverUrl, ctx, config.library);
  if (parentId) console.log(`[embywatch] Scoped to library "${config.library}"`);

  // Sequence Play resumes and chains episodes; the default path plays one random item.
  if (config.sequencePlay === true) {
    const seqLog = await runSequencePlay(serverUrl, ctx, config, { playDuration, verifyPlayable, parentId });
    return { ...seqLog, proxy: proxyLabel };
  }

  // 3. Pick a random streamable item. When the disk is down the metadata item
  // still exists, so verifying playability avoids reporting an unplayable file.
  let picked = parentId
    ? await pickRandomFromLibrary(serverUrl, ctx, parentId, verifyPlayable)
    : await pickRandomSegment(serverUrl, ctx, verifyPlayable);
  // If the chosen library has nothing to play, fall back to the whole server.
  if (!picked && parentId) {
    console.warn('[embywatch] Library has nothing to play — falling back to the whole server');
    picked = await pickRandomSegment(serverUrl, ctx, verifyPlayable);
  }
  if (!picked) {
    throw new Error('No streamable items found on Emby server — media may be offline (disk down); skipped reporting');
  }
  const { item, itemId, runtimeSeconds } = picked;

  // 4. Start at a random 5-10% into the item
  const startSeconds = runtimeSeconds > 0 ? Math.floor(runtimeSeconds * (0.05 + Math.random() * 0.05)) : 0;

  // 5. The budget already includes jitter for fixed durations.
  const maxWatchable = runtimeSeconds > 0 ? Math.max(0, Math.floor(runtimeSeconds * 0.97) - startSeconds) : Infinity;
  const watchDuration = maxWatchable < Infinity ? Math.min(playDuration, maxWatchable) : playDuration;
  const endSeconds = startSeconds + watchDuration;

  console.log(`[embywatch] Watching "${item.Name}" (${item.Type}) from ${startSeconds}s, duration ${watchDuration}s`);

  const { streamedBytes, note, transcoded, stats } = await playSegment(serverUrl, ctx, picked, startSeconds, watchDuration);

  // 6. Optionally mark the item as watched (enabled by default)
  let markedWatched = false;
  if (config.markWatched !== false) markedWatched = await markPlayed(serverUrl, ctx, itemId);

  if (ctx.realWatch) {
    console.log(`[embywatch] Real Watch streamed ${(streamedBytes / 1_048_576).toFixed(1)} MB for "${item.Name}"`);
  }
  console.log(`[embywatch] Session complete for "${item.Name}" — marked watched: ${markedWatched}`);

  return {
    itemType: item.Type ?? 'Unknown',
    title: item.Name ?? 'Unknown',
    seriesName: item.SeriesName,
    seasonNumber: item.ParentIndexNumber,
    episodeNumber: item.IndexNumber,
    runtimeSeconds,
    startSeconds,
    endSeconds,
    watchedSeconds: watchDuration,
    markedWatched,
    streamedBytes: ctx.realWatch ? streamedBytes : undefined,
    realWatchNote: note,
    realWatchTranscoded: transcoded ? true : undefined,
    stats,
    assessment: assessWatchEvidence({
      targetSeconds: playDuration, observedSeconds: watchDuration,
      streamedBytes: ctx.realWatch ? streamedBytes : null,
      realWatchRequired: ctx.realWatch,
      stopReason: watchDuration >= playDuration ? 'target_reached' : 'media_end',
      stats, streamUnavailable: note !== undefined,
    }),
    proxy: proxyLabel,
  };
}

export async function runEmbywatch(
  serverUrl: string,
  config: EmbywatchConfig,
  signal?: AbortSignal,
): Promise<EmbywatchLog> {
  const proxyUrl = resolveProxyUrl(config.proxyId);
  const proxyLabel = resolveProxyLabel(config.proxyId);
  const secrets = credentialSecrets(config.password, proxyUrl, ...resolveServerCandidates(serverUrl, config));
  try {
    return await runEmbywatchSession(serverUrl, config, signal, { proxyUrl, proxyLabel, secrets });
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.message === CANCELLED)) {
      throw new Error(CANCELLED);
    }
    throw new EmbywatchError(safeEmbyError(error, secrets), proxyLabel, config.sequencePlay === true);
  }
}
