// vi.mock calls are hoisted before imports, preventing the DB from opening
vi.mock("../db/database", () => ({
  db: {
    prepare: vi.fn().mockReturnValue({
      get: vi.fn(),
      all: vi.fn().mockReturnValue([]),
      run: vi.fn(),
    }),
  },
}));

import { afterEach, describe, it, expect, vi } from "vitest";
import { compareVersions, isValidVersion } from "../version";
import { matchesChannel, pickNewerRelease, requestWithDeadline } from "../routes/updates";

describe("compareVersions", () => {
  it("orders by major, minor then patch", () => {
    expect(compareVersions("1.2.3", "1.2.4")).toBeLessThan(0);
    expect(compareVersions("1.3.0", "1.2.9")).toBeGreaterThan(0);
    expect(compareVersions("2.0.0", "1.99.99")).toBeGreaterThan(0);
  });

  it("treats equal versions as equal", () => {
    expect(compareVersions("1.2.3", "1.2.3")).toBe(0);
    expect(compareVersions("v1.2.3", "1.2.3")).toBe(0);
  });

  it("ignores a leading v", () => {
    expect(compareVersions("v1.0.0", "v0.9.0")).toBeGreaterThan(0);
  });

  it("sorts a pre-release below its release", () => {
    // 1.2.0-beta.1 is older than 1.2.0, which is what stops a beta build from
    // being offered the stable it precedes
    expect(compareVersions("1.2.0-beta.1", "1.2.0")).toBeLessThan(0);
    expect(compareVersions("1.2.0", "1.2.0-beta.1")).toBeGreaterThan(0);
  });

  it("compares two pre-releases of the same core", () => {
    expect(compareVersions("1.2.0-beta.1", "1.2.0-beta.2")).toBeLessThan(0);
    expect(compareVersions("1.2.0-beta.2", "1.2.0-beta.1")).toBeGreaterThan(0);
  });

  it("tolerates missing segments", () => {
    expect(compareVersions("1.2", "1.2.0")).toBe(0);
    expect(compareVersions("1", "1.0.1")).toBeLessThan(0);
  });
});

describe("version ordering regressions", () => {
  it.each([
    ["1.2.0-beta.10", "1.2.0-beta.2", 1],
    ["dev-v1.0.0-2", "dev-v1.0.0-10", -1],
    ["dev-v1.1.0-1", "dev-v1.0.99-900", 1],
    ["1.0.0-alpha.1", "1.0.0-alpha.beta", -1],
    ["1.0.0-beta", "1.0.0-beta.1", -1],
    ["1.0.0-rc.1", "1.0.0", -1],
    ["1.2.3+build.10", "1.2.3+build.2", 0],
  ])("orders %s and %s numerically", (left, right, expected) => {
    expect(compareVersions(left, right)).toBe(expected);
    expect(compareVersions(right, left)).toBe(expected === 0 ? 0 : -expected);
  });
  it.each(["garbage", "v01.2.3", "1.2.3-beta.02", "dev-v1.2.3-01", "", "1.2.3-"])("rejects invalid version %s", (value) => {
    expect(isValidVersion(value)).toBe(false);
    expect(compareVersions(value, "1.0.0")).toBe(0);
    expect(matchesChannel(value, "stable")).toBe(false);
    expect(matchesChannel(value, "beta")).toBe(false);
    expect(matchesChannel(value, "dev")).toBe(false);
  });
});

describe("request deadlines", () => {
  afterEach(() => vi.useRealTimers());
  it("cancels a request when reading its response body exceeds the deadline", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const pending = requestWithDeadline(async (activeSignal) => {
      signal = activeSignal;
      await Promise.resolve(); // headers arrived; the body stalls
      return new Promise<never>(() => {});
    }, 100, "fixture timed out");
    const assertion = expect(pending).rejects.toThrow("fixture timed out");
    await vi.advanceTimersByTimeAsync(100);
    await assertion;
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("clears deadlines on success and error", async () => {
    vi.useFakeTimers();
    await expect(requestWithDeadline(async () => 42, 100, "late")).resolves.toBe(42);
    await expect(requestWithDeadline(async () => { throw new Error("fixture error"); }, 100, "late")).rejects.toThrow("fixture error");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("matchesChannel", () => {
  it("classifies a plain version as stable", () => {
    expect(matchesChannel("v1.2.3", "stable")).toBe(true);
    expect(matchesChannel("1.2.3", "stable")).toBe(true);
  });

  it("keeps dev- and beta-tagged builds off the stable channel", () => {
    expect(matchesChannel("v1.2.3-beta.1", "stable")).toBe(false);
    expect(matchesChannel("dev-v1.2.3-1", "stable")).toBe(false);
  });

  it("routes beta tags to the beta channel only", () => {
    expect(matchesChannel("v1.2.3-beta.1", "beta")).toBe(true);
    expect(matchesChannel("v1.2.3", "beta")).toBe(false);
    expect(matchesChannel("dev-v1.2.3-1", "beta")).toBe(false);
  });

  it("routes dev- tags to the dev channel only", () => {
    expect(matchesChannel("dev-v1.2.3-1", "dev")).toBe(true);
    expect(matchesChannel("v1.2.3", "dev")).toBe(false);
    expect(matchesChannel("v1.2.3-beta.1", "dev")).toBe(false);
  });
});

describe("pickNewerRelease", () => {
  const rel = (tag: string, extra: Record<string, unknown> = {}) => ({
    tag_name: tag,
    prerelease: /beta|dev/.test(tag),
    draft: false,
    html_url: `https://example.test/${tag}`,
    published_at: "2026-01-01T00:00:00Z",
    ...extra,
  });

  it("returns null when nothing is newer", () => {
    expect(pickNewerRelease([rel("v1.0.0")], "stable", "1.0.0")).toBeNull();
    expect(pickNewerRelease([rel("v0.9.0")], "stable", "1.0.0")).toBeNull();
  });

  it("returns the highest newer release on the channel", () => {
    const picked = pickNewerRelease(
      [rel("v1.0.1"), rel("v1.2.0"), rel("v1.1.0")],
      "stable",
      "1.0.0",
    );
    expect(picked?.tag_name).toBe("v1.2.0");
  });

  it("ignores releases on other channels", () => {
    expect(
      pickNewerRelease([rel("v1.2.0-beta.1")], "stable", "1.0.0"),
    ).toBeNull();
    expect(pickNewerRelease([rel("v1.2.0")], "beta", "1.0.0")).toBeNull();
  });

  it("ignores drafts", () => {
    expect(
      pickNewerRelease([rel("v1.5.0", { draft: true })], "stable", "1.0.0"),
    ).toBeNull();
  });

  it("does not offer the release a beta precedes", () => {
    // On the beta channel, a stable 1.2.0 must not be offered to a 1.2.0-beta.2
    const picked = pickNewerRelease(
      [rel("v1.2.0"), rel("v1.2.0-beta.3")],
      "beta",
      "1.2.0-beta.2",
    );
    expect(picked?.tag_name).toBe("v1.2.0-beta.3");
  });

  it("returns null for an empty list", () => {
    expect(pickNewerRelease([], "stable", "1.0.0")).toBeNull();
  });
});
