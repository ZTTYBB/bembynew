import { test } from "node:test";
import assert from "node:assert/strict";
import {
  businessLabel, businessTone, evidenceRecord, finiteEvidence, formatRetentionBytes,
  formatRetentionDuration, formatRetentionTime, jobIdentity, jobTarget, retentionError,
  safeRetentionText, supportedBusinessStatus,
} from "../src/utils/retentionLabels.ts";

const checkin = (latest) => ({ jobId: 1, kind: "checkin", latest });
const watch = (latest) => ({ jobId: 2, kind: "embywatch", latest });

test("a legacy success log can never become a confirmed business result", () => {
  assert.equal(supportedBusinessStatus(checkin({ executionStatus: "success", status: "confirmed", evidence: null })), "unconfirmed");
  assert.equal(supportedBusinessStatus(checkin({ executionStatus: "success", status: "already_confirmed" })), "unconfirmed");
  assert.equal(supportedBusinessStatus(checkin({ executionStatus: "success", status: "met", evidence: { status: "met" } })), "unconfirmed");
  assert.equal(supportedBusinessStatus(checkin(undefined)), null);
});

test("a confirmed check-in needs matching evidence and a recorded source", () => {
  assert.equal(supportedBusinessStatus(checkin({
    executionStatus: "success", status: "confirmed",
    evidence: { status: "confirmed", source: "bot_reply" },
  })), "confirmed");
  assert.equal(supportedBusinessStatus(checkin({
    executionStatus: "success", status: "already_confirmed",
    evidence: { status: "already_confirmed", source: "direct" },
  })), "already_confirmed");
  assert.equal(supportedBusinessStatus(checkin({
    executionStatus: "success", status: "confirmed", evidence: { status: "confirmed" },
  })), "unconfirmed");
  assert.equal(supportedBusinessStatus(checkin({
    executionStatus: "success", status: "confirmed", evidence: { status: "unconfirmed", source: "bot_reply" },
  })), "unconfirmed");
});

test("a failed execution overrides any retained business success", () => {
  assert.equal(supportedBusinessStatus(checkin({
    executionStatus: "failed", status: "confirmed", evidence: { status: "confirmed", source: "bot_reply" },
  })), "failed");
  assert.equal(supportedBusinessStatus(watch({
    executionStatus: "failed", status: "met", evidence: { status: "met" },
  })), "failed");
});

test("watch results are only shown when evidence backs the status", () => {
  assert.equal(supportedBusinessStatus(watch({ executionStatus: "success", status: "met", evidence: { status: "met" } })), "met");
  assert.equal(supportedBusinessStatus(watch({ executionStatus: "success", status: "insufficient", evidence: { status: "insufficient" } })), "insufficient");
  assert.equal(supportedBusinessStatus(watch({ executionStatus: "success", status: "failed", evidence: { status: "failed" } })), "unconfirmed");
  assert.equal(supportedBusinessStatus(watch({ executionStatus: "success", status: "met", evidence: { status: "insufficient" } })), "unconfirmed");
  assert.equal(supportedBusinessStatus(watch({ executionStatus: "running", status: "unconfirmed", evidence: { status: "unconfirmed" } })), "unconfirmed");
});

test("tones keep confirmed and met outcomes green while unknown stays neutral", () => {
  assert.equal(businessTone("confirmed"), "good");
  assert.equal(businessTone("already_confirmed"), "good");
  assert.equal(businessTone("met"), "good");
  assert.equal(businessTone("insufficient"), "attention");
  assert.equal(businessTone("unconfirmed"), "attention");
  assert.equal(businessTone("failed"), "bad");
  assert.equal(businessTone(null), "neutral");
});

test("labels are localized and never leak a raw status code", () => {
  assert.equal(businessLabel("confirmed", "zh"), "签到已确认");
  assert.equal(businessLabel("confirmed", "en"), "Check-in confirmed");
  assert.equal(businessLabel("insufficient", "zh"), "观看目标不足");
  assert.equal(businessLabel(null, "zh"), "尚无确认记录");
  assert.equal(businessLabel(null, "en"), "No confirmation recorded");
});

test("safe text strips control characters and common secret shapes", () => {
  const cleaned = safeRetentionText(
    "Bad\u0000line\nAuthorization: Bearer abc123 https://user:pass@host/x?token=deadbeef&x=1 api_key=sk-1 password: hunter2",
  );
  assert.ok(!cleaned.includes("\u0000") && !cleaned.includes("\n"));
  assert.ok(!cleaned.includes("abc123"));
  assert.ok(!cleaned.includes("user:pass"));
  assert.ok(!cleaned.includes("deadbeef"));
  assert.ok(!cleaned.includes("sk-1"));
  assert.ok(!cleaned.includes("hunter2"));
  assert.ok(cleaned.includes("host"));
  assert.equal(safeRetentionText("x".repeat(400)).length, 220);
  assert.equal(safeRetentionText("x".repeat(400), 10).length, 10);
  assert.equal(safeRetentionText(null), "");
  assert.equal(safeRetentionText(42), "");
});

test("retention errors prefer the server message then the fallback", () => {
  assert.equal(retentionError({ response: { data: { error: "Bot 拒绝" } }, message: "x" }, "fallback"), "Bot 拒绝");
  assert.equal(retentionError({ message: "Network Error" }, "fallback"), "Network Error");
  assert.equal(retentionError({}, "fallback"), "fallback");
  assert.equal(retentionError(null, "fallback"), "fallback");
});

test("numbers are only trusted when finite and non-negative", () => {
  assert.equal(finiteEvidence(0), 0);
  assert.equal(finiteEvidence(12.5), 12.5);
  for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY, "12", null, undefined, {}]) {
    assert.equal(finiteEvidence(value), null);
  }
  assert.deepEqual(evidenceRecord({ a: 1 }), { a: 1 });
  assert.deepEqual(evidenceRecord([1, 2]), {});
  assert.deepEqual(evidenceRecord(null), {});
});

test("durations and sizes render explicit placeholders for missing data", () => {
  assert.equal(formatRetentionDuration(1250, "zh"), "20分50秒");
  assert.equal(formatRetentionDuration(1250, "en"), "20m 50s");
  assert.equal(formatRetentionDuration(59, "zh"), "0分59秒");
  assert.equal(formatRetentionDuration(null, "zh"), "—");
  assert.equal(formatRetentionBytes(40 * 1024 * 1024), "40.0 MB");
  assert.equal(formatRetentionBytes(2.5 * 1024 ** 3), "2.50 GB");
  assert.equal(formatRetentionBytes(-4), "—");
  assert.equal(formatRetentionTime("2026-11-28T12:00:00.000Z", "zh", "Asia/Shanghai"), "11/28 20:00");
  assert.equal(formatRetentionTime("not-a-date", "zh"), "—");
});

test("identity reads a double-encoded Emby config and falls back safely", () => {
  const accounts = [{ id: 7, name: "常用账号" }];
  assert.equal(jobIdentity({ jobType: "embywatch", config: JSON.stringify({ username: "alice" }) }, [], "zh"), "Emby · alice");
  assert.equal(jobIdentity({ jobType: "embywatch", config: JSON.stringify(JSON.stringify({ username: "bob" })) }, [], "zh"), "Emby · bob");
  assert.equal(jobIdentity({ jobType: "embywatch", config: "{broken" }, [], "zh"), "Emby · 未设置用户名");
  assert.equal(jobIdentity({ jobType: "embywatch", config: "{broken" }, [], "en"), "Emby · Username not set");
  assert.equal(jobIdentity({ jobType: "checkin", accountId: 7, accountName: "旧名" }, accounts, "zh"), "TG · 常用账号");
  assert.equal(jobIdentity({ jobType: "checkin", accountId: 9, accountName: "旧名" }, accounts, "zh"), "TG · 旧名");
  assert.equal(jobIdentity({ jobType: "checkin", accountId: 9 }, accounts, "zh"), "未绑定 TG 账号");
});

test("targets normalize bot handles and reject unusable Emby URLs", () => {
  assert.equal(jobTarget({ jobType: "checkin", botUsername: "@demo_bot" }, "zh"), "@demo_bot");
  assert.equal(jobTarget({ jobType: "checkin", botUsername: "@@demo_bot" }, "zh"), "@demo_bot");
  assert.equal(jobTarget({ jobType: "checkin", botUsername: "" }, "zh"), "未指定目标");
  assert.equal(jobTarget({ jobType: "embywatch", botUsername: "https://emby.example.com/web/index.html" }, "zh"), "emby.example.com");
  assert.equal(jobTarget({ jobType: "embywatch", botUsername: "emby.example.com" }, "en"), "Check server address");
});
