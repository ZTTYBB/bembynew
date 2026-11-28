import { beforeEach, describe, expect, it, vi } from "vitest";

// Every network operation is mocked. Public IP literals keep these tests independent
// of DNS while exercising the real URL guard and redirect implementation.
const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock("undici", () => ({
  Agent: class MockAgent {},
  fetch: fetchMock,
}));
import { ssrfSafeFetch } from "../tg/safeFetch";

const START = "https://8.8.8.8/app/start";

function redirect(status: number, location: string) {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ cancel });
  return {
    response: new Response(body, { status, headers: { location } }),
    cancel,
  };
}
function requestAt(index: number): { url: string; init: RequestInit } {
  const [url, init] = fetchMock.mock.calls[index];
  return { url: String(url), init: init as RequestInit };
}

beforeEach(() => fetchMock.mockReset());

describe("safeFetch redirect authorization", () => {
  it("checks the initial URL before making any request", async () => {
    const allowUrl = vi.fn(() => false);
    await expect(ssrfSafeFetch(START, {}, { allowUrl })).rejects.toThrow(/outside this viewer session/i);
    expect(allowUrl).toHaveBeenCalledTimes(1);
    expect(allowUrl).toHaveBeenCalledWith(START);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("checks every resolved hop and keeps valid relative redirects working", async () => {
    const first = redirect(302, "../login?next=%2Fapp");
    const second = redirect(307, "/done");
    const last = new Response("done");
    fetchMock.mockResolvedValueOnce(first.response).mockResolvedValueOnce(second.response).mockResolvedValueOnce(last);
    const allowUrl = vi.fn((url: string) => new URL(url).origin === "https://8.8.8.8");

    expect(await ssrfSafeFetch(START, {}, { allowUrl })).toBe(last);
    expect(allowUrl.mock.calls.map(([url]) => url)).toEqual([
      START, "https://8.8.8.8/login?next=%2Fapp", "https://8.8.8.8/done",
    ]);
    expect(first.cancel).toHaveBeenCalledOnce();
    expect(second.cancel).toHaveBeenCalledOnce();
    expect(requestAt(0).init.redirect).toBe("manual");
  });

  it("cancels the redirect response and refuses a destination outside the caller's boundary", async () => {
    const first = redirect(302, "https://1.1.1.1/private");
    fetchMock.mockResolvedValueOnce(first.response);
    const allowUrl = vi.fn((url: string) => new URL(url).origin === "https://8.8.8.8");

    await expect(ssrfSafeFetch(START, {}, { allowUrl })).rejects.toThrow(/outside this viewer session/i);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(allowUrl).toHaveBeenCalledWith("https://1.1.1.1/private");
    expect(first.cancel).toHaveBeenCalledOnce();
  });

  it("still rejects a private redirect address even when the caller permits it", async () => {
    const first = redirect(302, "http://127.0.0.1/internal");
    fetchMock.mockResolvedValueOnce(first.response);
    await expect(ssrfSafeFetch(START, {}, { allowUrl: () => true })).rejects.toThrow(/private/i);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(first.cancel).toHaveBeenCalledOnce();
  });

  it("strips all sensitive headers on an allowed cross-origin redirect without mutating the caller's headers", async () => {
    const first = redirect(307, "https://1.1.1.1/api");
    fetchMock.mockResolvedValueOnce(first.response).mockResolvedValueOnce(new Response("ok"));
    const headers = new Headers({
      Authorization: "Bearer fixture-only",
      "Proxy-Authorization": "Basic fixture-only",
      Cookie: "session=fixture-only",
      Cookie2: "legacy=fixture-only",
      Origin: "https://8.8.8.8",
      Referer: START,
      "X-Telegram-Init-Data": "fixture-only",
      "Content-Type": "application/json",
      Accept: "application/json",
    });
    const body = '{"fixture":true}';
    await ssrfSafeFetch(START, { method: "POST", headers, body }, { allowUrl: () => true });
    const next = requestAt(1);
    const forwarded = new Headers(next.init.headers);
    for (const name of ["authorization", "proxy-authorization", "cookie", "cookie2", "origin", "referer", "x-telegram-init-data"]) {
      expect(forwarded.has(name), name).toBe(false);
    }
    expect(forwarded.get("content-type")).toBe("application/json");
    expect(forwarded.get("accept")).toBe("application/json");
    expect(next.init.method).toBe("POST");
    expect(next.init.body).toBe(body);
    expect(headers.get("authorization")).toBe("Bearer fixture-only");
    expect(new Headers(requestAt(0).init.headers).get("authorization")).toBe("Bearer fixture-only");
  });

  it("preserves credentials on a same-origin redirect", async () => {
    fetchMock.mockResolvedValueOnce(redirect(307, "/api").response).mockResolvedValueOnce(new Response("ok"));
    await ssrfSafeFetch(START, { headers: { authorization: "Bearer fixture-only", cookie: "fixture=yes" } });
    const headers = new Headers(requestAt(1).init.headers);
    expect(headers.get("authorization")).toBe("Bearer fixture-only");
    expect(headers.get("cookie")).toBe("fixture=yes");
  });
});

describe("safeFetch redirect method semantics", () => {
  it.each([301, 302, 303])("turns POST into GET for %s and drops its body headers", async (status) => {
    fetchMock.mockResolvedValueOnce(redirect(status, "/after").response).mockResolvedValueOnce(new Response("ok"));
    await ssrfSafeFetch(START, {
      method: "post", body: "payload",
      headers: {
        "content-type": "text/plain", "content-length": "7", "content-encoding": "gzip",
        "content-language": "en", "content-location": "/payload", "x-fixture": "kept",
      },
    });
    const next = requestAt(1).init;
    expect(next.method).toBe("GET");
    expect(next.body).toBeUndefined();
    const headers = new Headers(next.headers);
    for (const name of ["content-type", "content-length", "content-encoding", "content-language", "content-location"]) {
      expect(headers.has(name), name).toBe(false);
    }
    expect(headers.get("x-fixture")).toBe("kept");
  });

  it.each([307, 308])("preserves POST body and content type for %s", async (status) => {
    const body = new Uint8Array([1, 2, 3]);
    fetchMock.mockResolvedValueOnce(redirect(status, "/after").response).mockResolvedValueOnce(new Response("ok"));
    await ssrfSafeFetch(START, { method: "POST", body, headers: { "content-type": "application/octet-stream" } });
    const next = requestAt(1).init;
    expect(next.method).toBe("POST");
    expect(next.body).toBe(body);
    expect(new Headers(next.headers).get("content-type")).toBe("application/octet-stream");
  });

  it.each([301, 302])("does not change a non-POST method for %s", async (status) => {
    fetchMock.mockResolvedValueOnce(redirect(status, "/after").response).mockResolvedValueOnce(new Response("ok"));
    await ssrfSafeFetch(START, { method: "PUT", body: "kept" });
    expect(requestAt(1).init).toMatchObject({ method: "PUT", body: "kept" });
  });

  it("turns PUT into GET on 303 but keeps HEAD as HEAD", async () => {
    fetchMock.mockResolvedValueOnce(redirect(303, "/after").response).mockResolvedValueOnce(new Response("ok"));
    await ssrfSafeFetch(START, { method: "PUT", body: "removed" });
    expect(requestAt(1).init.method).toBe("GET");
    expect(requestAt(1).init.body).toBeUndefined();

    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(redirect(303, "/after").response).mockResolvedValueOnce(new Response(null));
    await ssrfSafeFetch(START, { method: "HEAD" });
    expect(requestAt(1).init.method).toBe("HEAD");
  });
});

describe("safeFetch redirect cleanup and termination", () => {
  it("returns a redirect untouched when followRedirects is false", async () => {
    const first = redirect(302, "/later");
    fetchMock.mockResolvedValueOnce(first.response);
    expect(await ssrfSafeFetch(START, {}, { followRedirects: false })).toBe(first.response);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(first.cancel).not.toHaveBeenCalled();
    await first.response.body?.cancel();
  });

  it.each([300, 304])("does not treat %s as a redirect", async (status) => {
    const response = new Response(null, { status, headers: { location: "/later" } });
    fetchMock.mockResolvedValueOnce(response);
    expect(await ssrfSafeFetch(START, {})).toBe(response);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("leaves a response without Location for the caller to consume", async () => {
    const response = new Response("unchanged", { status: 302 });
    fetchMock.mockResolvedValueOnce(response);
    expect(await ssrfSafeFetch(START, {})).toBe(response);
    expect(await response.text()).toBe("unchanged");
  });

  it("cancels the last redirect body when the hop limit is reached", async () => {
    const first = redirect(302, "/again");
    fetchMock.mockResolvedValueOnce(first.response);
    await expect(ssrfSafeFetch(START, {}, { maxHops: 0 })).rejects.toThrow(/too many redirects/i);
    expect(first.cancel).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("bounds redirect loops and cancels every intermediate body", async () => {
    const first = redirect(302, "/loop");
    const second = redirect(302, "/loop");
    fetchMock.mockResolvedValueOnce(first.response).mockResolvedValueOnce(second.response);
    await expect(ssrfSafeFetch(START, {}, 1)).rejects.toThrow(/too many redirects/i);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(first.cancel).toHaveBeenCalledOnce();
    expect(second.cancel).toHaveBeenCalledOnce();
  });

  it("cleans up before rejecting a malformed redirect URL", async () => {
    const first = redirect(302, "http://[");
    fetchMock.mockResolvedValueOnce(first.response);
    await expect(ssrfSafeFetch(START, {})).rejects.toThrow();
    expect(first.cancel).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([-1, 0.5, 21])("rejects an invalid redirect limit %s before any network operation", async (maxHops) => {
    await expect(ssrfSafeFetch(START, {}, { maxHops })).rejects.toThrow(/invalid redirect limit/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not dispatch an already cancelled request", async () => {
    const controller = new AbortController();
    controller.abort(new Error("fixture cancelled"));
    await expect(ssrfSafeFetch(START, { signal: controller.signal })).rejects.toThrow("fixture cancelled");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
