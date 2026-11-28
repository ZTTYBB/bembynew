import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Request, Response as ExpressResponse } from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { EventEmitter } from "node:events";
import {
  sendWebviewError, WebviewTransfer, WebviewTransferError,
  WEBVIEW_HTML_MAX_BYTES, WEBVIEW_RESOURCE_MAX_BYTES,
} from "../routes/webviewTransfer";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function microtasks() { for (let n = 0; n < 12; n++) await Promise.resolve(); }

const transfers = new Set<WebviewTransfer>();
function createTransfer(req: Request, res: ExpressResponse, ticket: string) {
  const transfer = new WebviewTransfer(req, res, ticket);
  transfers.add(transfer);
  return transfer;
}
function release(transfer: WebviewTransfer) {
  transfer.dispose();
  transfers.delete(transfer);
}

// These unit fixtures exercise admission, deadlines and backpressure without a
// real socket or any dependence on private implementation counters.
function memoryPair() {
  const req = Object.assign(new EventEmitter(), { method: "GET" }) as unknown as Request;
  const res = Object.assign(new EventEmitter(), {
    writableFinished: false, headersSent: false, destroyed: false,
    statusCode: 200, payload: undefined as unknown,
    setHeader: vi.fn(), removeHeader: vi.fn(), flushHeaders: vi.fn(),
    write: vi.fn(() => true),
    end: vi.fn(function (this: { writableFinished: boolean }) { this.writableFinished = true; }),
    send: vi.fn(), destroy: vi.fn(),
    status(code: number) { this.statusCode = code; return this; },
    json(value: unknown) { this.payload = value; return this; },
  });
  return { req, res: res as unknown as ExpressResponse, observed: res };
}

afterEach(() => {
  for (const transfer of transfers) transfer.dispose();
  transfers.clear();
  vi.useRealTimers();
});

describe("viewer transfer admission and cleanup", () => {
  it("limits a ticket to twelve active transfers and releases exactly one slot when disposed twice", () => {
    const pair = memoryPair();
    const held = Array.from({ length: 12 }, () => createTransfer(pair.req, pair.res, "limited"));
    expect(() => createTransfer(pair.req, pair.res, "limited")).toThrowError(
      expect.objectContaining({ status: 429 }),
    );
    const other = createTransfer(pair.req, pair.res, "independent");
    release(other);
    release(held[0]);
    held[0].dispose();
    createTransfer(pair.req, pair.res, "limited");
    expect(() => createTransfer(pair.req, pair.res, "limited")).toThrowError(
      expect.objectContaining({ status: 429 }),
    );
  });

  it("limits all tickets to thirty-two transfers and reopens admission after cleanup", () => {
    const pair = memoryPair();
    const held = Array.from({ length: 32 }, (_, n) => createTransfer(pair.req, pair.res, `ticket-${n}`));
    expect(() => createTransfer(pair.req, pair.res, "overflow")).toThrowError(
      expect.objectContaining({ status: 429 }),
    );
    for (const transfer of held) release(transfer);
    for (let n = 0; n < 32; n++) createTransfer(pair.req, pair.res, `next-${n}`);
    expect(() => createTransfer(pair.req, pair.res, "overflow-again")).toThrowError(
      expect.objectContaining({ status: 429 }),
    );
  });

  it("removes disconnect listeners when a transfer finishes", () => {
    const pair = memoryPair();
    const transfer = createTransfer(pair.req, pair.res, "listeners");
    expect(pair.req.listenerCount("aborted")).toBe(1);
    expect(pair.res.listenerCount("close")).toBe(1);
    release(transfer);
    expect(pair.req.listenerCount("aborted")).toBe(0);
    expect(pair.res.listenerCount("close")).toBe(0);
  });
});

describe("viewer transfer limits, deadlines and backpressure", () => {
  it("rejects a declared resource larger than 64 MiB before writing and cancels its body", async () => {
    const pair = memoryPair();
    const transfer = createTransfer(pair.req, pair.res, "large-asset");
    const cancel = vi.fn();
    const response = new Response(new ReadableStream<Uint8Array>({ cancel }), {
      headers: { "content-type": "application/octet-stream", "content-length": String(WEBVIEW_RESOURCE_MAX_BYTES + 1) },
    });
    await expect(transfer.send(response, (html) => html)).rejects.toMatchObject({ status: 413 });
    expect(cancel).toHaveBeenCalledOnce();
    expect(pair.observed.write).not.toHaveBeenCalled();
  });

  it("waits for the writable drain before pulling the next upstream chunk", async () => {
    const pair = memoryPair();
    pair.observed.write.mockReturnValueOnce(false).mockReturnValue(true);
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        if (pulls <= 2) controller.enqueue(new Uint8Array([pulls]));
        else controller.close();
      },
    }, { highWaterMark: 0 });
    const transfer = createTransfer(pair.req, pair.res, "backpressure");
    const pending = transfer.send(new Response(body, { headers: { "content-type": "application/octet-stream" } }), (html) => html);
    await microtasks();
    expect(pair.observed.write).toHaveBeenCalledOnce();
    expect(pulls).toBe(1);
    expect(pair.observed.end).not.toHaveBeenCalled();
    pair.res.emit("drain");
    await pending;
    expect(pair.observed.write).toHaveBeenCalledTimes(2);
    expect(pair.observed.end).toHaveBeenCalledOnce();
  });

  it("aborts a non-cooperating header fetch at fifteen seconds and responds with 504", async () => {
    vi.useFakeTimers();
    const pair = memoryPair();
    const transfer = createTransfer(pair.req, pair.res, "header-timeout");
    const outcome = transfer.fetch(() => new Promise<Response>(() => {})).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(transfer.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await outcome;
    expect(transfer.signal.aborted).toBe(true);
    sendWebviewError(pair.res, error);
    expect(pair.observed.statusCode).toBe(504);
  });

  it("cancels a stalled body after thirty idle seconds and returns 504", async () => {
    vi.useFakeTimers();
    const pair = memoryPair();
    const transfer = createTransfer(pair.req, pair.res, "idle-timeout");
    const cancel = vi.fn();
    const response = await transfer.fetch(async () => new Response(new ReadableStream<Uint8Array>({ cancel }), {
      headers: { "content-type": "text/html" },
    }));
    const outcome = transfer.send(response, (html) => html).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(transfer.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await outcome;
    expect(cancel).toHaveBeenCalledOnce();
    sendWebviewError(pair.res, error);
    expect(pair.observed.statusCode).toBe(504);
    expect(pair.observed.payload).toEqual({ error: "Viewer upstream stalled" });
  });

  it("gives a normal response a five-minute lifetime and SSE thirty minutes", async () => {
    vi.useFakeTimers();
    const normalPair = memoryPair();
    const eventsPair = memoryPair();
    const normal = createTransfer(normalPair.req, normalPair.res, "normal-lifetime");
    const events = createTransfer(eventsPair.req, eventsPair.res, "sse-lifetime");
    await normal.fetch(async () => new Response(null, { headers: { "content-type": "application/json" } }));
    await events.fetch(async () => new Response(null, { headers: { "content-type": "text/event-stream; charset=utf-8" } }));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(normal.signal.aborted).toBe(true);
    expect(normal.signal.reason).toMatchObject({ status: 504 });
    expect(events.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(25 * 60_000);
    expect(events.signal.aborted).toBe(true);
    expect(events.signal.reason).toMatchObject({ status: 504 });
  });

  it("removes upstream redirect and entity headers when returning a local error", () => {
    const pair = memoryPair();
    sendWebviewError(pair.res, new WebviewTransferError("fixture too large", 413));
    expect(pair.observed.statusCode).toBe(413);
    for (const name of ["location", "set-cookie", "content-length", "content-disposition", "etag", "last-modified"]) {
      expect(pair.observed.removeHeader).toHaveBeenCalledWith(name);
    }
    expect(pair.observed.payload).toEqual({ error: "fixture too large" });
  });
});

let upstream: http.Server;
let proxy: http.Server;
let upstreamBase = "";
let proxyBase = "";
let endEvents = () => {};
let upstreamEnded = false;
let disconnected = deferred<void>();
let proxyAborted = deferred<void>();
let proxyReleased = deferred<void>();
const openUpstream = new Set<http.ServerResponse>();
const clientControllers = new Set<AbortController>();
const rewrite = vi.fn((html: string) => `rewritten:${html}`);

beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    openUpstream.add(res);
    res.once("close", () => openUpstream.delete(res));
    if (req.url === "/events") {
      upstreamEnded = false;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first\n\n");
      endEvents = () => { upstreamEnded = true; res.end("data: last\n\n"); };
    } else if (req.url === "/too-large") {
      res.writeHead(200, { "content-type": "text/html" });
      // No Content-Length: enforcement must count actual bytes, not trust a header.
      res.end(Buffer.alloc(WEBVIEW_HTML_MAX_BYTES + 1, 97));
    } else if (req.url === "/html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      const bytes = Buffer.from("<p>流式页面</p>");
      res.write(bytes.subarray(0, 5));
      res.end(bytes.subarray(5));
    } else if (req.url === "/disconnect") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.write("first-byte");
      res.once("close", () => disconnected.resolve());
    } else {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end("ok");
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  upstreamBase = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const app = express();
  app.use(async (req, res) => {
    let transfer: WebviewTransfer | undefined;
    try {
      transfer = createTransfer(req, res, String(req.query.ticket ?? "http-fixture"));
      if (req.path === "/disconnect") transfer.signal.addEventListener("abort", () => proxyAborted.resolve(), { once: true });
      const response = await transfer.fetch((signal) => fetch(`${upstreamBase}${req.path}`, { signal }));
      res.status(response.status).setHeader("Content-Type", response.headers.get("content-type") ?? "application/octet-stream");
      await transfer.send(response, rewrite);
    } catch (error) {
      sendWebviewError(res, error);
    } finally {
      if (transfer) release(transfer);
      if (req.path === "/disconnect") proxyReleased.resolve();
    }
  });
  proxy = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => proxy.once("listening", resolve));
  proxyBase = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
});

afterEach(() => {
  for (const controller of clientControllers) controller.abort();
  clientControllers.clear();
  for (const response of openUpstream) response.destroy();
  rewrite.mockClear();
});

afterAll(async () => {
  for (const response of openUpstream) response.destroy();
  upstream.closeAllConnections();
  proxy.closeAllConnections();
  await Promise.all([
    new Promise<void>((resolve) => upstream.close(() => resolve())),
    new Promise<void>((resolve) => proxy.close(() => resolve())),
  ]);
});

describe("viewer transfer through local Express and HTTP streams", () => {
  it("delivers the first SSE event before upstream end and disables proxy buffering", async () => {
    const response = await fetch(`${proxyBase}/events`);
    const reader = response.body!.getReader();
    try {
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain("data: first\n\n");
      expect(upstreamEnded).toBe(false);
      expect(response.headers.get("x-accel-buffering")).toBe("no");
      expect(response.headers.get("cache-control")).toBe("no-cache");
      endEvents();
      let remainder = "";
      for (;;) {
        const item = await reader.read();
        if (item.done) break;
        remainder += new TextDecoder().decode(item.value);
      }
      expect(remainder).toContain("data: last\n\n");
      expect(rewrite).not.toHaveBeenCalled();
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  });

  it("returns 413 for a chunked HTML body above 5 MiB without rewriting a partial document", async () => {
    const response = await fetch(`${proxyBase}/too-large`);
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "Viewer response is too large" });
    expect(rewrite).not.toHaveBeenCalled();
    const next = await fetch(`${proxyBase}/html`);
    expect(next.status).toBe(200);
    expect(await next.text()).toBe("rewritten:<p>流式页面</p>");
  });

  it("reassembles UTF-8 split across chunks before rewriting HTML", async () => {
    const response = await fetch(`${proxyBase}/html`);
    expect(await response.text()).toBe("rewritten:<p>流式页面</p>");
    expect(rewrite).toHaveBeenCalledTimes(1);
    expect(rewrite).toHaveBeenCalledWith("<p>流式页面</p>");
  });

  it("cancels the upstream request and releases its slot when the viewer disconnects", async () => {
    disconnected = deferred<void>();
    proxyAborted = deferred<void>();
    proxyReleased = deferred<void>();
    const controller = new AbortController();
    clientControllers.add(controller);
    const response = await fetch(`${proxyBase}/disconnect`, { signal: controller.signal });
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("first-byte");
    controller.abort();
    await Promise.all([disconnected.promise, proxyAborted.promise, proxyReleased.promise]);
    reader.releaseLock();
    const next = await fetch(`${proxyBase}/html`);
    expect(next.status).toBe(200);
    await next.text();
  });
});
