import type { Request, Response } from "express";
import { once } from "node:events";
import { withTimeout } from "../util/timeout";

export const WEBVIEW_HTML_MAX_BYTES = 5 * 1024 * 1024;
export const WEBVIEW_RESOURCE_MAX_BYTES = 64 * 1024 * 1024;
const MAX_ACTIVE = 32;
const MAX_PER_TICKET = 12;
const HEADER_TIMEOUT_MS = 15_000;
const BODY_IDLE_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 5 * 60_000;
const EVENT_STREAM_TIMEOUT_MS = 30 * 60_000;
let active = 0;
const perTicket = new Map<string, number>();

export class WebviewTransferError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** Owns upstream cancellation, deadlines and the admission slot until transfer ends. */
export class WebviewTransfer {
  readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private timer: ReturnType<typeof setTimeout>;
  private disposed = false;
  private readonly onClose = () => {
    if (!this.res.writableFinished) this.controller.abort(new WebviewTransferError("Viewer disconnected", 499));
  };

  constructor(private readonly req: Request, private readonly res: Response, private readonly ticketId: string) {
    if (active >= MAX_ACTIVE || (perTicket.get(ticketId) ?? 0) >= MAX_PER_TICKET) {
      throw new WebviewTransferError("Too many active viewer requests", 429);
    }
    active++;
    perTicket.set(ticketId, (perTicket.get(ticketId) ?? 0) + 1);
    req.once("aborted", this.onClose);
    res.once("close", this.onClose);
    this.timer = setTimeout(() => this.controller.abort(new WebviewTransferError("Viewer request timed out", 504)), HEADER_TIMEOUT_MS);
    this.timer.unref();
  }

  async fetch(request: (signal: AbortSignal) => Promise<globalThis.Response>): Promise<globalThis.Response> {
    try {
      // Also bounds DNS resolution and test/custom fetchers that do not honor AbortSignal.
      const response = await withTimeout(request(this.signal), HEADER_TIMEOUT_MS, "Viewer upstream did not answer in time", this.signal);
      clearTimeout(this.timer);
      const events = (response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream");
      this.timer = setTimeout(() => this.controller.abort(new WebviewTransferError("Viewer request timed out", 504)), events ? EVENT_STREAM_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
      this.timer.unref();
      return response;
    } catch (error) {
      const reason: unknown = this.signal.aborted ? this.signal.reason : error;
      this.controller.abort(reason);
      throw reason;
    }
  }

  private async read(response: globalThis.Response, maxBytes: number, chunk: (bytes: Uint8Array) => Promise<void>): Promise<void> {
    const size = Number(response.headers.get("content-length"));
    if (Number.isFinite(size) && size > maxBytes) {
      await response.body?.cancel();
      throw new WebviewTransferError("Viewer response is too large", 413);
    }
    if (!response.body) return;
    const reader = response.body.getReader();
    let bytes = 0;
    let complete = false;
    try {
      while (true) {
        const item = await withTimeout(reader.read(), BODY_IDLE_TIMEOUT_MS, "Viewer upstream stalled", this.signal);
        if (item.done) { complete = true; break; }
        bytes += item.value.byteLength;
        if (bytes > maxBytes) throw new WebviewTransferError("Viewer response is too large", 413);
        await chunk(item.value);
      }
    } catch (error) {
      const reason: unknown = this.signal.aborted ? this.signal.reason : error;
      this.controller.abort(reason);
      throw reason;
    } finally {
      if (!complete) await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async send(response: globalThis.Response, rewrite: (html: string) => string): Promise<void> {
    if (this.req.method === "HEAD" || response.status === 204 || response.status === 304) {
      await response.body?.cancel();
      this.res.end();
      return;
    }
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/html")) {
      const chunks: Buffer[] = [];
      await this.read(response, WEBVIEW_HTML_MAX_BYTES, async (chunk) => { chunks.push(Buffer.from(chunk)); });
      this.res.send(rewrite(Buffer.concat(chunks).toString("utf8")));
      return;
    }
    // Stream assets, API responses and SSE with backpressure instead of buffering them.
    if (contentType.includes("text/event-stream")) {
      this.res.setHeader("Cache-Control", "no-cache");
      this.res.setHeader("X-Accel-Buffering", "no");
      this.res.flushHeaders();
    }
    await this.read(response, WEBVIEW_RESOURCE_MAX_BYTES, async (chunk) => {
      this.signal.throwIfAborted();
      if (!this.res.write(chunk)) {
        await withTimeout(once(this.res, "drain", { signal: this.signal }), BODY_IDLE_TIMEOUT_MS, "Viewer client stalled", this.signal);
      }
    });
    this.res.end();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.timer);
    this.req.removeListener("aborted", this.onClose);
    this.res.removeListener("close", this.onClose);
    this.controller.abort();
    active--;
    const remaining = (perTicket.get(this.ticketId) ?? 1) - 1;
    if (remaining) perTicket.set(this.ticketId, remaining);
    else perTicket.delete(this.ticketId);
  }
}

export function sendWebviewError(res: Response, error: unknown): void {
  if (res.destroyed) return;
  if (res.headersSent) { res.destroy(); return; }
  const status = error instanceof WebviewTransferError ? error.status : /timed out|stalled|answer in time/i.test(error instanceof Error ? error.message : "") ? 504 : 502;
  // Strip upstream-only headers when returning a local JSON error.
  for (const name of ["location", "set-cookie", "content-length", "content-disposition", "etag", "last-modified"]) res.removeHeader(name);
  res.status(status).json({ error: error instanceof Error ? error.message : "Viewer request failed" });
}
