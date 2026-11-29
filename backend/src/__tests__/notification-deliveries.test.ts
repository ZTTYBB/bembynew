import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LEGACY_NOTIFICATION_RETRY_REASON,
  NOTIFICATION_MAX_ATTEMPTS,
  NOTIFICATION_RETRY_COOLDOWN_MS,
  NOTIFICATION_RECOVERY_GRACE_MS,
  NotificationDeliveryStore,
  UNKNOWN_NOTIFICATION_RESULT,
  notificationDeliveryStore,
} from "../db/notificationDeliveries";
import { resetSecretKeyCache } from "../db/secretColumns";

const { state, fetchMock, sendMessage } = vi.hoisted(() => ({
  state: { database: undefined as Database.Database | undefined },
  fetchMock: vi.fn(),
  sendMessage: vi.fn(),
}));

vi.mock("../db/database", () => ({ get db() { return state.database; } }));
vi.mock("undici", () => ({ fetch: (...args: unknown[]) => fetchMock(...args) }));
vi.mock("telegram", () => ({
  TelegramClient: vi.fn().mockImplementation(function () { return {
    connect: vi.fn().mockResolvedValue(undefined),
    destroy: vi.fn().mockResolvedValue(undefined),
    sendMessage,
  }; }),
  Logger: vi.fn().mockImplementation(function () { return {}; }),
}));
vi.mock("telegram/extensions/Logger", () => ({ LogLevel: { NONE: 0 } }));
vi.mock("telegram/sessions", () => ({ StringSession: vi.fn().mockImplementation(function () { return {}; }) }));

import {
  listNotificationDeliveries,
  notifyJobEvent,
  retryNotificationDelivery,
} from "../jobs/notify";

const tokenA = "123456789:fixture-token-never-real-a";
const tokenB = "987654321:fixture-token-never-real-b";
const account = { id: 7, name: "fixture", phoneNumber: "+10000000000", apiId: 1,
  apiHash: "fixture-api-hash", sessionString: "fixture-session", authStatus: "authenticated" } as any;
const botSuccess = () => ({ status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) });

function setSettings(rows: Record<string, string>): void {
  const insert = state.database!.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)");
  for (const [key, value] of Object.entries(rows)) insert.run(key, value);
}
function countDeliveries(): number {
  const row = state.database!.prepare("SELECT COUNT(*) AS n FROM notification_deliveries").get() as { n: number };
  return row.n;
}

beforeEach(() => {
  state.database = new Database(":memory:");
  state.database.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  fetchMock.mockReset();
  sendMessage.mockReset();
  resetSecretKeyCache();
  process.env.BEMBY_DATA_KEY = "notification-delivery-tests-only-key";
});
afterEach(() => {
  state.database?.close();
  state.database = undefined;
  delete process.env.BEMBY_DATA_KEY;
  resetSecretKeyCache();
  vi.useRealTimers();
});

describe("notification delivery receipts", () => {
  it("leaves contextless calls independent of the receipt schema", async () => {
    const exec = vi.spyOn(state.database!, "exec");
    const transaction = vi.spyOn(state.database!, "transaction");
    setSettings({ notify_bot_token: tokenA, notify_bot_target: "42" });
    fetchMock.mockResolvedValue(botSuccess());

    await expect(notifyJobEvent("failed", "failed fixture", account)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(exec).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it("does not make a receipt when notification policy disables the event", async () => {
    setSettings({ notify_tg_events: '["success"]', notify_bot_token: tokenA, notify_bot_target: "42" });
    await notifyJobEvent("failed", "not selected", account, null, { jobId: 4, logId: 9 });
    const table = state.database!.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='notification_deliveries'").get();
    expect(table).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not make a failed receipt when no notification route is configured", async () => {
    setSettings({});
    await notifyJobEvent("failed", "no route", null, null, { jobId: 4 });
    const table = state.database!.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='notification_deliveries'").get();
    expect(table).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("records missing bot target as failed and exposes no recipient or body", async () => {
    setSettings({ notify_bot_token: tokenA });
    await expect(notifyJobEvent("failed", `body mentions ${tokenA}`, account, null, { jobId: 4, logId: 9 }))
      .resolves.toBeUndefined();
    const [receipt] = listNotificationDeliveries();
    expect(receipt).toMatchObject({ jobId: 4, logId: 9, status: "failed", channel: "bot", attempts: 0,
      error: "Notification bot has no recipient configured", canRetry: false });
    expect(receipt).not.toHaveProperty("recipient");
    expect(receipt).not.toHaveProperty("body");
    const stored = state.database!.prepare("SELECT recipient, body FROM notification_deliveries").get() as { recipient: string; body: string };
    expect(stored.recipient).toMatch(/^enc:v1:/);
    expect(stored.body).toMatch(/^enc:v1:/);
    expect(stored.body).not.toContain(tokenA);
    expect(stored.recipient).not.toContain("@fixture");
  });

  it("records a sanitized failed attempt without affecting the job caller", async () => {
    setSettings({ notify_bot_token: tokenA, notify_bot_target: "42" });
    fetchMock.mockRejectedValue(new Error(`request failed for ${tokenA}`));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(notifyJobEvent("failed", "fixture failure", account, null, { jobId: 5, logId: 10 }))
      .resolves.toBeUndefined();
    const [receipt] = listNotificationDeliveries();
    expect(receipt).toMatchObject({ status: "failed", channel: "bot", attempts: 1, jobId: 5, logId: 10 });
    expect(receipt.error).not.toContain(tokenA);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("does not persist raw body, target, token or account credentials", async () => {
    setSettings({
      notify_tg_events: '["success"]',
      notify_bot_token: tokenA,
      notify_bot_target: "private-user-42",
    });
    fetchMock.mockResolvedValue(botSuccess());
    const body = `hello ${tokenA} api_hash=${account.apiHash} session=${account.sessionString}`;
    await notifyJobEvent("success", body, account, null, { jobId: 6 });
    const stored = state.database!.prepare("SELECT * FROM notification_deliveries").get();
    for (const secret of [tokenA, account.apiHash, account.sessionString, "private-user-42"]) {
      expect(JSON.stringify(stored)).not.toContain(secret);
    }
    const dto = listNotificationDeliveries()[0];
    expect(dto).toMatchObject({ status: "sent", channel: "bot", jobId: 6, logId: null, attempts: 1, canRetry: false });
    expect(Object.keys(dto).sort()).toEqual(["attempts", "canRetry", "channel", "createdAt", "error", "id", "jobId", "lastAttemptAt", "logId", "status"].sort());
  });

  it("records unavailable legacy sessions but leaves a contextless legacy mock untouched", async () => {
    setSettings({ notify_tg_username: "fixture-target" });
    await notifyJobEvent("failed", "failed", { ...account, sessionString: null }, null, { jobId: 7 });
    expect(listNotificationDeliveries()[0]).toMatchObject({
      status: "failed", channel: "legacy", error: expect.stringContaining("unavailable"), canRetry: false,
    });
    expect(() => notificationDeliveryStore({ prepare: vi.fn() } as any)).toThrow();
  });

  it("marks a crashed sending row as unknown and does not automatically send it", () => {
    const firstProcess = new NotificationDeliveryStore(state.database!);
    const delivery = firstProcess.create({ jobId: 8, channel: "bot", recipient: "42", body: "original" }, "fixture before restart");
    // A send only counts as orphaned once it outlived the recovery grace, which is
    // what keeps a second process from reclaiming a live send.
    const stale = new Date(Date.now() - NOTIFICATION_RECOVERY_GRACE_MS - 5_000).toISOString();
    state.database!.prepare(`UPDATE notification_deliveries
      SET status = 'sending', attempts = 1, created_at = ?, last_attempt_at = ? WHERE id = ?`).run(stale, stale, delivery.id);
    const afterRestart = new NotificationDeliveryStore(state.database!);
    const [receipt] = afterRestart.list();
    expect(receipt).toMatchObject({ status: "failed", lastError: UNKNOWN_NOTIFICATION_RESULT, attempts: 1 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(afterRestart.list()[0].lastError).toBe(UNKNOWN_NOTIFICATION_RESULT);
    expect(delivery.id).toBe(receipt.id);
  });

  it("leaves a still-recent sending row alone so a second process cannot reclaim it", () => {
    const firstProcess = new NotificationDeliveryStore(state.database!);
    const delivery = firstProcess.create({ jobId: 8, channel: "bot", recipient: "42", body: "in flight" });
    const secondProcess = new NotificationDeliveryStore(state.database!);
    expect(secondProcess.list()[0]).toMatchObject({ status: "sending" });
    expect(delivery.id).toBe(secondProcess.list()[0].id);
    expect(() => secondProcess.claimRetry(delivery.id)).toThrow("通知正在发送，请勿重复操作");
  });

  it("preserves legacy retry restrictions and prevents parallel Bot retries", async () => {
    const store = new NotificationDeliveryStore(state.database!);
    const legacy = store.create({ jobId: 9, channel: "legacy", recipient: "me", body: "original" }, "send failed");
    expect(() => store.claimRetry(legacy.id)).toThrow(LEGACY_NOTIFICATION_RETRY_REASON);

    setSettings({ notify_bot_token: tokenB, notify_bot_target: "new-target" });
    const bot = store.create({ jobId: 10, channel: "bot", recipient: "@original-target", body: "original-body" }, "send failed");
    state.database!.prepare("UPDATE notification_deliveries SET attempts = 1, last_attempt_at = ? WHERE id = ?")
      .run(new Date(Date.now() - NOTIFICATION_RETRY_COOLDOWN_MS - 1).toISOString(), bot.id);
    const request = deferred<void>();
    fetchMock.mockImplementationOnce(() => request.promise.then(botSuccess));

    const first = retryNotificationDelivery(bot.id);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toContain(tokenB);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ chat_id: "@original-target", text: "original-body" });
    await expect(retryNotificationDelivery(bot.id)).rejects.toThrow(/正在发送/);
    request.resolve();
    await expect(first).resolves.toMatchObject({ status: "sent", attempts: 2, canRetry: false });
    expect(countDeliveries()).toBe(2);
  });

  it("retries the original normalized job recipient after the global target changes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-11-28T12:00:00.000Z");
    setSettings({ notify_bot_token: tokenA, notify_bot_target: "original-global" });
    fetchMock.mockRejectedValueOnce(new Error("temporary transport failure"));
    await expect(notifyJobEvent("failed", "original body", account, "Original-Target", { jobId: 12, logId: 19 }))
      .resolves.toBeUndefined();
    expect(listNotificationDeliveries()[0]).toMatchObject({
      status: "failed", channel: "bot", attempts: 1, jobId: 12, logId: 19, canRetry: false,
    });

    setSettings({ notify_bot_token: tokenB, notify_bot_target: "new-global-target" });
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(botSuccess());
    await vi.advanceTimersByTimeAsync(NOTIFICATION_RETRY_COOLDOWN_MS + 1);
    await expect(retryNotificationDelivery(listNotificationDeliveries()[0].id))
      .resolves.toMatchObject({ status: "sent", attempts: 2 });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toContain(tokenB);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      chat_id: "@Original-Target", text: "original body",
    });
    expect(JSON.stringify(listNotificationDeliveries())).not.toContain("Original-Target");
  });

  it("enforces retry cooldown and five-attempt cap", () => {
    const store = new NotificationDeliveryStore(state.database!);
    const delivery = store.create({ jobId: 11, channel: "bot", recipient: "42", body: "fixture" });
    store.finish(delivery.id, 1, "failed", "failed");
    expect(() => store.claimRetry(delivery.id)).toThrow(/30 秒/);
    state.database!.prepare("UPDATE notification_deliveries SET last_attempt_at = ? WHERE id = ?")
      .run(new Date(Date.now() - NOTIFICATION_RETRY_COOLDOWN_MS - 1).toISOString(), delivery.id);
    const claimed = store.claimRetry(delivery.id)!;
    expect(claimed.attempts).toBe(2);
    expect(() => store.claimRetry(delivery.id)).toThrow(/正在发送/);
    store.finish(delivery.id, claimed.attempts, "failed", "failed");
    state.database!.prepare("UPDATE notification_deliveries SET status = 'failed', attempts = ? WHERE id = ?")
      .run(NOTIFICATION_MAX_ATTEMPTS, delivery.id);
    expect(() => store.claimRetry(delivery.id)).toThrow(/最多 5 次/);
  });
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
