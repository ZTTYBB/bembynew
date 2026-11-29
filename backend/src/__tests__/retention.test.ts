import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { managedDb, insertManagedJob } from "./helpers/managedDb";

let database: Database.Database;
const { notifyJobEvent, deliveries, retryDelivery } = vi.hoisted(() => ({
  notifyJobEvent: vi.fn().mockResolvedValue(undefined),
  deliveries: vi.fn(() => []),
  retryDelivery: vi.fn().mockResolvedValue(null),
}));
vi.mock("../db/database", () => ({ get db() { return database; }, getDefaultTgApiCredentials: () => null }));
vi.mock("../jobs/notify", () => ({ notifyJobEvent, listNotificationDeliveries: deliveries, retryNotificationDelivery: retryDelivery }));
vi.mock("../scheduler", () => ({ getSchedulerStatus: () => [], skipNextRun: vi.fn(), setNextRun: vi.fn(), setSchedulePinned: vi.fn(), shuffleSchedules: vi.fn(), ScheduleConflictError: class extends Error {} }));
vi.mock("../jobs/execution", () => ({ cancelManagedJob: () => false, getExecutionStatus: () => ({ running: [], queued: [], maxConcurrent: 2 }) }));
vi.mock("../monitor/memory", () => ({ memoryReport: () => ({}) }));
import { assessRetention, blockedReason, ensureRetentionSchema, retentionSnapshot, safelyRecordRetention, saveRetentionResult, syncJobAttention } from "../jobs/retention";
import { getJobOutcome, markJobOutcome } from "../jobs/outcome";
import router from "../routes/status";
import { NotificationRetryRejected } from "../db/notificationDeliveries";

beforeEach(() => { database = managedDb(); vi.clearAllMocks(); });
afterEach(() => database.close());
function log(jobId: number, status = "success") {
  return Number(database.prepare("INSERT INTO job_logs(job_id,ran_at,status) VALUES(?,?,?)").run(jobId, new Date().toISOString(), status).lastInsertRowid);
}
const confirmation = { status: "confirmed", source: "bot_reply", reason: "explicit reply", observedAt: "2026-11-28T12:00:00Z", excerpt: "签到成功" };

it("assesses explicit check-in evidence without promoting a generic completion", () => {
  expect(assessRetention("checkin", [{}])).toBeNull();
  expect(assessRetention("checkin", [{ confirmation }])).toMatchObject({ status: "confirmed", serverConfirmed: false });
  expect(assessRetention("checkin", [{ confirmation: { ...confirmation, status: "unconfirmed" } }])).toMatchObject({ status: "unconfirmed" });
});
it("keeps local watch compliance separate from server confirmation", () => {
  const assessment = { status: "insufficient", targetSeconds: 1200, observedSeconds: 240, shortfallSeconds: 960 };
  expect(assessRetention("embywatch", [{ assessment }])).toMatchObject({ status: "insufficient", serverConfirmed: false, evidence: assessment });
});
it("retains legacy log identity and never infers business confirmation from legacy success", () => {
  const id = insertManagedJob(database);
  const logId = log(id);
  const [item] = retentionSnapshot(database);
  expect(item.latest).toMatchObject({ logId, executionStatus: "success", status: "unconfirmed" });
  expect(item.lastConfirmedAt).toBeNull();
});
it("returns failed legacy execution as failed rather than unconfirmed", () => {
  const id = insertManagedJob(database); log(id, "failed");
  expect(retentionSnapshot(database)[0].latest?.status).toBe("failed");
});
it("stores and reads latest evidence without leaking task credentials or sessions", () => {
  const id = insertManagedJob(database);
  database.prepare("UPDATE jobs SET config=? WHERE id=?").run(JSON.stringify({ username: "alice", password: "do-not-expose" }), id);
  const logId = log(id);
  saveRetentionResult(id, logId, { status: "met", summary: "local target", recordedAt: new Date().toISOString(), serverConfirmed: false, evidence: { targetSeconds: 300, observedSeconds: 300 } }, database);
  const [item] = retentionSnapshot(database);
  expect(item.accountLabel).toBe("alice");
  expect(item.latest).toMatchObject({ logId, status: "met" });
  expect(item.lastConfirmedAt).toBeNull();
  expect(JSON.stringify(item)).not.toContain("do-not-expose");
});
it("keeps manual outcome correction distinct from automatic evidence", () => {
  const id = insertManagedJob(database);
  database.prepare("UPDATE jobs SET job_type='checkin' WHERE id=?").run(id);
  const logId = log(id);
  saveRetentionResult(id, logId, { status: "confirmed", summary: "confirmed reply", recordedAt: new Date().toISOString(), serverConfirmed: false, evidence: confirmation }, database);
  expect(retentionSnapshot(database)[0].lastConfirmedAt).not.toBeNull();
  markJobOutcome(database, id, { status: "failed", expectedRevision: getJobOutcome(database, id).revision });
  expect(retentionSnapshot(database)[0]).toMatchObject({ lastConfirmedAt: null, latest: { status: "failed", evidence: confirmation } });
  markJobOutcome(database, id, { status: "success", expectedRevision: getJobOutcome(database, id).revision });
  expect(retentionSnapshot(database)[0]).toMatchObject({ lastConfirmedAt: null, latest: { status: "unconfirmed", evidence: confirmation } });
});
it("deduplicates a blocked cause and resolves it when the account recovers", async () => {
  const accountId = Number(database.prepare("INSERT INTO tg_accounts(name,auth_status) VALUES('test','session_expired')").run().lastInsertRowid);
  const id = insertManagedJob(database);
  database.prepare("UPDATE jobs SET job_type='checkin',account_id=? WHERE id=?").run(accountId, id);
  syncJobAttention(database); syncJobAttention(database);
  await Promise.resolve();
  expect(notifyJobEvent).toHaveBeenCalledTimes(1);
  expect(retentionSnapshot(database)[0].blocked?.code).toBe("authentication");
  database.prepare("UPDATE tg_accounts SET auth_status='authenticated',session_string='session',api_id=1,api_hash='hash' WHERE id=?").run(accountId);
  syncJobAttention(database);
  expect(retentionSnapshot(database)[0].blocked).toBeNull();
  expect(database.prepare("SELECT resolved_at FROM job_attention WHERE job_id=?").get(id)).toMatchObject({ resolved_at: expect.any(String) });
});
it("never labels deliberate pause or account-free Emby jobs as an authentication failure", () => {
  expect(blockedReason({ enabled: 0, job_type: "checkin" }, false)).toBeNull();
  expect(blockedReason({ enabled: 1, job_type: "embywatch", account_id: null }, false)).toBeNull();
  expect(blockedReason({ enabled: 1, job_type: "checkin", account_id: null }, false)?.code).toBe("missing_account");
});
it("keeps the transcript of a failed check-in as evidence instead of storing null", () => {
  const id = insertManagedJob(database);
  database.prepare("UPDATE jobs SET job_type='checkin' WHERE id=?").run(id);
  const failedLogId = log(id, "failed");
  const job = { id, jobType: "checkin", name: "Job" } as unknown as Parameters<typeof safelyRecordRetention>[0];
  const result = safelyRecordRetention(job, failedLogId, [{ confirmation: { ...confirmation, status: "failed" } }], true, database);
  expect(result).toMatchObject({ status: "failed" });
  const row = database.prepare("SELECT evidence FROM job_retention_results WHERE log_id=?").get(failedLogId) as { evidence: string };
  expect(JSON.parse(row.evidence)).toMatchObject({ status: "failed", source: "bot_reply" });
  expect(retentionSnapshot(database)[0].latest).toMatchObject({ status: "failed", evidence: expect.objectContaining({ source: "bot_reply" }) });
});
it("ignores a retired log so a deleted run stops reporting a confirmation", () => {
  database.exec("ALTER TABLE job_logs ADD COLUMN retired INTEGER NOT NULL DEFAULT 0");
  const id = insertManagedJob(database);
  database.prepare("UPDATE jobs SET job_type='checkin' WHERE id=?").run(id);
  const retiredLogId = log(id);
  saveRetentionResult(id, retiredLogId, { status: "confirmed", summary: "confirmed reply", recordedAt: new Date().toISOString(), serverConfirmed: false, evidence: confirmation }, database);
  const liveLogId = log(id);
  expect(retentionSnapshot(database)[0].lastConfirmedAt).not.toBeNull();
  database.prepare("UPDATE job_logs SET retired=1 WHERE id=?").run(retiredLogId);
  const snapshot = retentionSnapshot(database)[0];
  expect(snapshot.lastConfirmedAt).toBeNull();
  expect(snapshot.latest).toMatchObject({ logId: liveLogId, status: "unconfirmed" });
});
it("removes dependent result rows with their logs", () => {
  const id = insertManagedJob(database); const logId = log(id);
  saveRetentionResult(id, logId, { status: "failed", summary: "failed", recordedAt: new Date().toISOString(), serverConfirmed: false, evidence: null }, database);
  database.prepare("DELETE FROM job_logs WHERE id=?").run(logId);
  expect(database.prepare("SELECT COUNT(*) n FROM job_retention_results").get()).toEqual({ n: 0 });
});

let server: Server;
describe("retention and notification HTTP contracts", () => {
  beforeEach(async () => {
    const app = express(); app.use(express.json()); app.use(router);
    server = await new Promise(resolve => { const active = app.listen(0, "127.0.0.1", () => resolve(active)); });
  });
  afterEach(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
  async function request(path: string, method = "GET") { return fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { method }); }
  it("keeps the existing schedule array and adds a separate result object", async () => {
    insertManagedJob(database);
    expect(await (await request("/")).json()).toEqual([]);
    const response = await request("/retention");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ items: [expect.objectContaining({ kind: "embywatch" })] });
  });
  it("validates notification limits and retry ids before sending anything", async () => {
    expect((await request("/notifications?limit=101")).status).toBe(400);
    expect((await request("/notifications/0/retry", "POST")).status).toBe(400);
    expect(retryDelivery).not.toHaveBeenCalled();
    expect((await request("/notifications/1/retry", "POST")).status).toBe(404);
    retryDelivery.mockRejectedValueOnce(new NotificationRetryRejected("cooldown"));
    expect((await request("/notifications/1/retry", "POST")).status).toBe(409);
    retryDelivery.mockRejectedValueOnce(new Error("SQLITE_BUSY: database is locked"));
    expect((await request("/notifications/1/retry", "POST")).status).toBe(500);
  });
});
