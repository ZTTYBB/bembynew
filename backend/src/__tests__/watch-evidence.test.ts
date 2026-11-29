import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assessWatchEvidence, emptyPlaybackStats, sumPlaybackStats,
  type WatchEvidenceInput,
} from "../jobs/watchEvidence";

function evidence(patch: Partial<WatchEvidenceInput> = {}) {
  return assessWatchEvidence({
    targetSeconds: 300, observedSeconds: 300, streamedBytes: null,
    realWatchRequired: false, stopReason: "target_reached",
    stats: { progressReportsSucceeded: 10, progressReportsFailed: 0, streamChunksFailed: 0 },
    ...patch,
  });
}

describe("local playback evidence assessment", () => {
  it("records a reached local target without claiming server-side retention confirmation", () => {
    expect(evidence()).toMatchObject({
      status: "met", targetSeconds: 300, observedSeconds: 300, shortfallSeconds: 0,
      streamedBytes: null, realWatchRequired: false, stopReason: "target_reached", serverConfirmed: false,
    });
  });

  it.each(["episode_limit", "no_next_episode", "media_end"] as const)(
    "keeps the explicit %s shortfall without requesting extra playback", (stopReason) => {
      const result = evidence({ observedSeconds: 120, stopReason });
      expect(result).toMatchObject({ status: "insufficient", shortfallSeconds: 180, stopReason, serverConfirmed: false });
      expect(result.reasons.some(reason => reason.includes("180s short"))).toBe(true);
    },
  );

  it("treats required real playback with no media bytes as insufficient even when its timer completed", () => {
    const result = evidence({ realWatchRequired: true, streamedBytes: 0 });
    expect(result).toMatchObject({ status: "insufficient", observedSeconds: 300, shortfallSeconds: 0, streamedBytes: 0 });
    expect(result.reasons).toContain("Real Watch produced no media bytes");
  });

  it("marks partially failed stream windows unconfirmed despite nonzero traffic", () => {
    const result = evidence({
      realWatchRequired: true, streamedBytes: 2048,
      stats: { progressReportsSucceeded: 10, progressReportsFailed: 0, streamChunksFailed: 1 },
    });
    expect(result).toMatchObject({ status: "unconfirmed", shortfallSeconds: 0, streamedBytes: 2048 });
    expect(result.reasons).toContain("1 media stream chunk(s) failed");
  });

  it("does not hide one unavailable segment behind another segment's traffic", () => {
    expect(evidence({ realWatchRequired: true, streamedBytes: 1000, streamUnavailable: true }).status).toBe("unconfirmed");
  });

  it("distinguishes missing byte evidence from a measured zero-byte result", () => {
    expect(evidence({ realWatchRequired: true, streamedBytes: null }).status).toBe("unconfirmed");
    expect(evidence({ realWatchRequired: true, streamedBytes: 0 }).status).toBe("insufficient");
  });

  it.each([
    { progressReportsSucceeded: 0, progressReportsFailed: 10, streamChunksFailed: 0 },
    { progressReportsSucceeded: 9, progressReportsFailed: 1, streamChunksFailed: 0 },
  ])("records failed heartbeats as unconfirmed without changing the requested duration: %j", (stats) => {
    const result = evidence({ stats });
    expect(result).toMatchObject({ status: "unconfirmed", targetSeconds: 300, observedSeconds: 300, shortfallSeconds: 0, stats });
  });

  it("does not invent a failed heartbeat for a completed short segment with none attempted", () => {
    expect(evidence({ targetSeconds: 1, observedSeconds: 1, stats: emptyPlaybackStats() }).status).toBe("met");
  });

  it("accepts complete real playback while keeping server confirmation false", () => {
    expect(evidence({ realWatchRequired: true, streamedBytes: 12345 })).toMatchObject({ status: "met", streamedBytes: 12345, serverConfirmed: false });
  });

  it("does not mark an interrupted or unexplained completion as met", () => {
    expect(evidence({ stopReason: "interrupted" }).status).toBe("unconfirmed");
    expect(evidence({ stopReason: "unknown" }).status).toBe("unconfirmed");
    expect(evidence({ observedSeconds: 100, stopReason: "interrupted" })).toMatchObject({ status: "insufficient", shortfallSeconds: 200 });
  });

  it("normalizes invalid measurements into finite counters and cannot accept an invalid target", () => {
    const result = evidence({ targetSeconds: NaN, observedSeconds: -1, streamedBytes: Infinity,
      stats: { progressReportsSucceeded: Infinity, progressReportsFailed: -10, streamChunksFailed: NaN } });
    expect(result).toMatchObject({ status: "unconfirmed", targetSeconds: 0, observedSeconds: 0, shortfallSeconds: 0, stats: emptyPlaybackStats() });
  });

  it("sums per-episode counters without mutating or sharing the original stats", () => {
    const first = { progressReportsSucceeded: 2, progressReportsFailed: 1, streamChunksFailed: 3 };
    const second = { progressReportsSucceeded: 4, progressReportsFailed: 0, streamChunksFailed: 1 };
    expect(sumPlaybackStats([first, undefined, second])).toEqual({ progressReportsSucceeded: 6, progressReportsFailed: 1, streamChunksFailed: 4 });
    const result = evidence({ stats: first });
    result.stats.progressReportsSucceeded = 99;
    expect(first.progressReportsSucceeded).toBe(2);
  });
});

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock("undici", () => ({ fetch: fetchMock, Agent: class {}, ProxyAgent: class {} }));
vi.mock("../db/database", () => ({ db: { prepare: () => ({ get: () => undefined }) } }));
vi.mock("../jobs/checkin", () => ({ expandCommand: (value: string) => value }));
import { runEmbywatch } from "../jobs/embywatch";

const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
const item = (id: string, runtime: number, index = 1) => ({
  Id: id, Name: `Episode ${index}`, Type: "Episode", SeriesId: "series", IndexNumber: index,
  RunTimeTicks: runtime * 10_000_000, MediaSources: [{ Id: `${id}-source` }],
});

function routePlayback(options: { runtime?: number; episodes?: number; failedProgress?: boolean; failedData?: boolean } = {}) {
  const runtime = options.runtime ?? 100;
  const episodes = Array.from({ length: options.episodes ?? 1 }, (_, index) => item(`e${index + 1}`, runtime, index + 1));
  fetchMock.mockImplementation(async (raw: string) => {
    const url = String(raw);
    if (url.includes("/Users/AuthenticateByName")) return json({ AccessToken: "fixture-token", User: { Id: "fixture-user" } });
    if (url.includes("/Items/Resume")) return json({ Items: [episodes[0]] });
    if (url.includes("/Episodes")) return json({ Items: episodes });
    if (url.includes("/Items?SortBy=Random")) return json({ Items: [episodes[0]] });
    if (url.includes("/PlaybackInfo")) return json({ PlaySessionId: "a".repeat(32), MediaSources: [] });
    if (url.includes("/Sessions/Playing/Progress") && options.failedProgress) return new Response("fixture progress rejected", { status: 409 });
    if (url.includes("/Videos/")) {
      if (options.failedData) return new Response("fixture stream rejected", { status: 403 });
      return new Response(new Uint8Array([1, 2, 3]), { status: 206, headers: { "content-range": "bytes 0-2/1000" } });
    }
    return new Response(null, { status: 204 });
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fetchMock.mockReset();
});

describe("playback logs carry local evidence without changing playback limits", () => {
  it("attaches actual heartbeat counts to a complete single-item run", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    routePlayback();
    const pending = runEmbywatch("https://fixture.invalid", { username: "fixture", password: "fixture", playDuration: 2, verifyPlayable: false });
    await vi.runAllTimersAsync();
    const log = await pending;
    expect(log).toMatchObject({ watchedSeconds: 2, stats: { progressReportsSucceeded: 1, progressReportsFailed: 0, streamChunksFailed: 0 },
      assessment: { status: "met", targetSeconds: 2, observedSeconds: 2, serverConfirmed: false } });
  });

  it("retains nonfatal progress errors and reports the missing evidence", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    routePlayback({ failedProgress: true });
    const pending = runEmbywatch("https://fixture.invalid", { username: "fixture", password: "fixture", playDuration: 2, verifyPlayable: false });
    await vi.runAllTimersAsync();
    const log = await pending;
    expect(log).toMatchObject({ watchedSeconds: 2, stats: { progressReportsSucceeded: 0, progressReportsFailed: 1, streamChunksFailed: 0 },
      assessment: { status: "unconfirmed", targetSeconds: 2, observedSeconds: 2, shortfallSeconds: 0 } });
  });

  it("exposes a single media-end shortfall instead of silently treating clipped time as its target", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    routePlayback({ runtime: 2 });
    const pending = runEmbywatch("https://fixture.invalid", { username: "fixture", password: "fixture", playDuration: 5, verifyPlayable: false });
    await vi.runAllTimersAsync();
    const log = await pending;
    expect(log).toMatchObject({ watchedSeconds: 1, assessment: { status: "insufficient", targetSeconds: 5, observedSeconds: 1, shortfallSeconds: 4, stopReason: "media_end" } });
  });

  it("stops at the configured episode limit, sums episode stats and keeps the unused target visible", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    routePlayback({ runtime: 1, episodes: 3 });
    const pending = runEmbywatch("https://fixture.invalid", { username: "fixture", password: "fixture", playDuration: 5, verifyPlayable: false, sequencePlay: true, maxEpisodesPerRun: 2 });
    await vi.runAllTimersAsync();
    const log = await pending;
    expect(log.episodes).toHaveLength(2);
    expect(log.episodes?.map(episode => episode.stats?.progressReportsSucceeded)).toEqual([1, 1]);
    expect(log).toMatchObject({ watchedSeconds: 2, stats: { progressReportsSucceeded: 2, progressReportsFailed: 0, streamChunksFailed: 0 },
      assessment: { status: "insufficient", targetSeconds: 5, observedSeconds: 2, shortfallSeconds: 3, stopReason: "episode_limit" } });
    const starts = fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/Sessions/Playing"));
    expect(starts).toHaveLength(2);
  });

  it("records that a sequence ended without a next episode", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    routePlayback({ runtime: 1, episodes: 1 });
    const pending = runEmbywatch("https://fixture.invalid", { username: "fixture", password: "fixture", playDuration: 5, verifyPlayable: false, sequencePlay: true });
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ watchedSeconds: 1, assessment: { status: "insufficient", shortfallSeconds: 4, stopReason: "no_next_episode" } });
  });
});
