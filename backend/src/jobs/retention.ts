import type Database from "better-sqlite3";
import { db, getDefaultTgApiCredentials } from "../db/database";
import { decryptSecret } from "../db/secretColumns";
import { notifyJobEvent } from "./notify";
import type { Job, RetentionAssessment, RetentionStatus } from "../types";
import type { CheckinAttemptLog } from "./checkin";
import type { EmbywatchLog } from "../types";

export type { RetentionStatus };
export type RetentionResult = RetentionAssessment;
export type BlockedReason = { code: string; message: string; action: string };

export function ensureRetentionSchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS job_retention_results (
      log_id INTEGER PRIMARY KEY REFERENCES job_logs(id) ON DELETE CASCADE,
      job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      status TEXT NOT NULL, summary TEXT NOT NULL, recorded_at TEXT NOT NULL, evidence TEXT
    );
    CREATE INDEX IF NOT EXISTS retention_by_job ON job_retention_results(job_id, log_id DESC);
    CREATE TABLE IF NOT EXISTS job_attention (
      job_id INTEGER PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
      code TEXT NOT NULL, message TEXT NOT NULL, action TEXT NOT NULL,
      first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, resolved_at TEXT
    );
  `);
  // The snapshot reads the newest log per job on every panel poll; without this
  // index SQLite sorts each job's log list instead of walking the tail.
  try { database.exec("CREATE INDEX IF NOT EXISTS job_logs_job_recent ON job_logs(job_id, id DESC)"); }
  catch { /* Minimal or older schemas may not expose job_logs yet. */ }
}

/** An execution can finish normally while its business outcome still needs review. */
export function assessRetention(kind: string, details: unknown[]): RetentionResult | null {
  const recordedAt = new Date().toISOString();
  if (kind === "checkin") {
    const latest = [...details].reverse().find((value): value is CheckinAttemptLog => Boolean(value && typeof value === "object" && "confirmation" in value));
    const confirmation = latest?.confirmation;
    if (!confirmation) return null;
    const summary = confirmation.status === "confirmed" ? "签到结果已确认"
      : confirmation.status === "already_confirmed" ? "Bot 明确回复已签到"
        : confirmation.status === "failed" ? "签到未完成，请检查回复"
          : "动作已完成，尚未取得明确签到成功证据";
    return { status: confirmation.status, summary, recordedAt, serverConfirmed: false, evidence: confirmation };
  }
  if (kind === "embywatch") {
    const latest = [...details].reverse().find((value): value is EmbywatchLog => Boolean(value && typeof value === "object" && "assessment" in value));
    const assessment = latest?.assessment;
    if (!assessment) return null;
    const summary = assessment.status === "met" ? "本地观看目标已达到；服务器保号状态未核验"
      : assessment.status === "insufficient" ? "本次观看证据不足，尚未达到目标"
        : "观看已结束，但部分证据需核验";
    return { status: assessment.status, summary, recordedAt, serverConfirmed: false, evidence: assessment };
  }
  return null;
}

export function saveRetentionResult(jobId: number, logId: number, result: RetentionResult, database = db): void {
  ensureRetentionSchema(database);
  database.prepare(`INSERT OR REPLACE INTO job_retention_results(log_id,job_id,status,summary,recorded_at,evidence)
    VALUES (?,?,?,?,?,?)`).run(logId, jobId, result.status, result.summary, result.recordedAt, JSON.stringify(result.evidence));
}

/** Detect lost execution eligibility even when there has been no attempted run. */
export function blockedReason(row: Record<string, unknown>, defaultCredentials: boolean): BlockedReason | null {
  if (!row.enabled || row.retired) return null;
  const telegram = row.job_type === "checkin";
  if (row.account_id != null && row.account_exists == null) return { code: "missing_account", message: "关联的 Telegram 账号不存在", action: "编辑任务并重新选择账号" };
  if (row.account_id != null && row.account_disabled) return { code: "disabled_account", message: "关联的 Telegram 账号已停用", action: "启用账号或调整任务关联" };
  if (!telegram) return null;
  if (row.account_id == null) return { code: "missing_account", message: "签到任务没有关联 Telegram 账号", action: "选择一个已认证的 Telegram 账号" };
  if (row.auth_status !== "authenticated") return { code: "authentication", message: "Telegram 会话未认证或已失效，签到已停排", action: "到账户页重新认证" };
  if (!decryptSecret(row.session_string as string | null)) return { code: "session_unreadable", message: "Telegram 会话缺失或无法解密，签到已停排", action: "恢复原数据密钥或重新认证" };
  if (!(row.api_id && decryptSecret(row.api_hash as string | null)) && !defaultCredentials) return { code: "credentials", message: "没有可用的 Telegram API 凭据", action: "配置账号或全局 API 凭据" };
  return null;
}

function jobRows(database: Database.Database): Array<Record<string, unknown>> {
  return database.prepare(`SELECT j.*, a.id AS account_exists, a.name AS account_name,
    a.disabled AS account_disabled, a.auth_status, a.session_string, a.api_id, a.api_hash
    FROM jobs j LEFT JOIN tg_accounts a ON a.id=j.account_id
    WHERE j.retired IS NULL AND j.job_type IN ('checkin','embywatch') ORDER BY j.id`).all() as Array<Record<string, unknown>>;
}

/** Called by scheduler refresh; one notice per cause, no changes to scheduling decisions. */
export function syncJobAttention(database = db): void {
  // Lightweight test/older integrations may supply an intentionally partial DB facade.
  if (typeof database.exec !== "function") return;
  ensureRetentionSchema(database);
  const now = new Date().toISOString();
  const defaults = Boolean(getDefaultTgApiCredentials());
  for (const row of jobRows(database)) {
    const reason = blockedReason(row, defaults);
    const previous = database.prepare("SELECT code,resolved_at FROM job_attention WHERE job_id=?").get(row.id) as { code: string; resolved_at: string | null } | undefined;
    if (!reason) {
      if (previous && !previous.resolved_at) database.prepare("UPDATE job_attention SET resolved_at=?,last_seen=? WHERE job_id=?").run(now, now, row.id);
      continue;
    }
    const changed = !previous || previous.code !== reason.code || previous.resolved_at !== null;
    database.prepare(`INSERT INTO job_attention(job_id,code,message,action,first_seen,last_seen,resolved_at) VALUES(?,?,?,?,?,?,NULL)
      ON CONFLICT(job_id) DO UPDATE SET code=excluded.code,message=excluded.message,action=excluded.action,
      first_seen=CASE WHEN job_attention.code!=excluded.code OR job_attention.resolved_at IS NOT NULL THEN excluded.first_seen ELSE job_attention.first_seen END,
      last_seen=excluded.last_seen,resolved_at=NULL`).run(row.id, reason.code, reason.message, reason.action, now, now);
    if (changed) void Promise.resolve().then(() => notifyJobEvent("failed", `Bemby 任务需要处理\n任务：${String(row.name)}\n原因：${reason.message}\n处理：${reason.action}`, null, undefined, { jobId: Number(row.id), logId: null })).catch(() => {});
  }
  database.prepare("DELETE FROM job_attention WHERE job_id NOT IN (SELECT id FROM jobs WHERE retired IS NULL)").run();
}

/** True when job_logs supports the soft-delete flag used by the log list. */
function logsSupportRetired(database: Database.Database): boolean {
  try {
    const columns = database.prepare("PRAGMA table_info(job_logs)").all() as Array<{ name?: unknown }>;
    return columns.some((column) => column.name === "retired");
  } catch { return false; }
}

export function retentionSnapshot(database = db) {
  ensureRetentionSchema(database);
  const rows = jobRows(database);
  const defaults = Boolean(getDefaultTgApiCredentials());
  // A retired log was removed by the operator, so it must not keep reporting a
  // confirmation: the panel falls back to the newest log that is still listed.
  const live = logsSupportRetired(database) ? " AND COALESCE(l.retired, 0) = 0" : "";
  const latestStatement = database.prepare(`SELECT l.id AS log_id, l.ran_at AS run_at, r.status, r.summary, r.recorded_at, r.evidence, l.status AS execution_status FROM job_logs l
      LEFT JOIN job_retention_results r ON r.log_id=l.id WHERE l.job_id=?${live} ORDER BY l.id DESC LIMIT 1`);
  const confirmedStatement = database.prepare(`SELECT r.recorded_at FROM job_retention_results r JOIN job_logs l ON l.id=r.log_id WHERE r.job_id=? AND r.status IN ('confirmed','already_confirmed') AND l.status='success' AND COALESCE(l.message,'') NOT LIKE 'Manually marked %'${live} ORDER BY r.log_id DESC LIMIT 1`);
  return rows.map((row) => {
    const latest = latestStatement.get(row.id) as
      { log_id: number; run_at: string; status: RetentionStatus | null; summary: string | null; recorded_at: string | null; evidence: string | null; execution_status: string } | undefined;
    const lastCheckinConfirmation = row.job_type === "checkin"
      ? confirmedStatement.get(row.id) as { recorded_at: string } | undefined
      : undefined;
    let evidence: unknown = null;
    try { evidence = latest?.evidence ? JSON.parse(latest.evidence) : null; } catch { /* Legacy data remains explicitly unknown. */ }
    let embyUsername = "";
    try { let config = JSON.parse(String(row.config || "{}")); if (typeof config === "string") config = JSON.parse(config); if (typeof config.username === "string") embyUsername = config.username; } catch { /* No credentials in response. */ }
    const blocked = blockedReason(row, defaults);
    return { jobId: Number(row.id), jobName: String(row.name), kind: String(row.job_type), enabled: Boolean(row.enabled),
      accountLabel: row.job_type === "checkin" ? String(row.account_name || "未绑定账号") : embyUsername || "未配置用户名",
      blocked, lastConfirmedAt: lastCheckinConfirmation?.recorded_at ?? null,
      latest: latest ? { logId: latest.log_id, executionStatus: latest.execution_status, status: latest.status ?? (latest.execution_status === "failed" ? "failed" : "unconfirmed"),
        summary: latest.summary || (latest.execution_status === "running" ? "任务运行中" : latest.execution_status === "failed" ? "上次执行失败，请查看日志" : "旧记录未保存业务确认证据"), recordedAt: latest.recorded_at ?? latest.run_at, evidence } : null };
  });
}

export function safelyRecordRetention(job: Job, logId: number, details: unknown[], failed = false, database: Database.Database = db): RetentionResult | null {
  if (!["checkin", "embywatch"].includes(job.jobType)) return null;
  const observed = assessRetention(job.jobType, details);
  const assessment = failed
    ? {
        status: "failed" as const,
        summary: observed?.evidence
          ? `执行失败；已观察证据保留供核查：${observed.summary}`
          : "执行失败，请查看关联日志",
        recordedAt: new Date().toISOString(),
        serverConfirmed: false as const,
        evidence: observed?.evidence ?? null,
      }
    : observed;
  if (!assessment) return null;
  try {
    if (typeof database.exec !== "function") return assessment;
    saveRetentionResult(job.id, logId, assessment, database);
    return assessment;
  } catch (error) {
    const reason = error instanceof Error ? error.message : "storage unavailable";
    console.error("[retention] could not persist business evidence", reason);
    // Reporting the stored-but-unsaved verdict would let the notification claim
    // a confirmation the panel cannot show. Downgrade to unverified instead.
    return {
      ...assessment,
      status: "unconfirmed",
      summary: `证据保存失败（${reason}），业务结果需人工核对`,
      evidence: assessment.evidence,
    };
  }
}
