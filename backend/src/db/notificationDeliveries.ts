import type Database from "better-sqlite3";
import { decryptSecret, encryptSecret } from "./secretColumns";

export type NotificationDeliveryStatus = "sending" | "sent" | "failed";
export type NotificationChannel = "bot" | "legacy";
/** `attention` marks a run that finished but needs review, so it bypasses the event filter. */
export type NotificationDeliveryContext = { jobId: number; logId?: number | null; attention?: boolean };
export type NotificationDeliveryDTO = {
  id: number;
  jobId: number | null;
  logId: number | null;
  status: NotificationDeliveryStatus;
  channel: NotificationChannel;
  attempts: number;
  createdAt: string;
  lastAttemptAt: string | null;
  error: string | null;
  canRetry: boolean;
};

export const NOTIFICATION_MAX_ATTEMPTS = 5;
export const NOTIFICATION_RETRY_COOLDOWN_MS = 30_000;
/** A send that has not finished within this window is treated as an orphan. */
export const NOTIFICATION_RECOVERY_GRACE_MS = 120_000;
export const UNKNOWN_NOTIFICATION_RESULT = "发送结果未知，请确认后再重试";
export const LEGACY_NOTIFICATION_RETRY_REASON = "会话通知暂不支持手动重试，请确认原投递结果";

/** A retry refused by policy rather than by storage; callers may surface the message. */
export class NotificationRetryRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotificationRetryRejected";
  }
}

type DeliveryRow = {
  id: number;
  job_id: number | null;
  log_id: number | null;
  status: NotificationDeliveryStatus;
  channel: NotificationChannel;
  account_id: number | null;
  attempts: number;
  created_at: string;
  last_attempt_at: string | null;
  last_error: string | null;
  recipient: string;
  body: string;
};

/** Internal record. Only NotificationDeliveryDTO may cross an HTTP/API boundary. */
export type NotificationDeliveryRecord = Omit<NotificationDeliveryDTO, "error" | "canRetry"> & {
  accountId: number | null;
  lastError: string | null;
  recipient: string | null;
  body: string | null;
};
export type NewNotificationDelivery = NotificationDeliveryContext & {
  channel: NotificationChannel;
  accountId?: number | null;
  recipient: string;
  body: string;
  /** Secrets redactable from the error log. */
  secrets?: readonly string[];
  /** Credentials only: the original notification body is sealed without rewriting its route/text. */
  bodySecrets?: readonly string[];
};

/** Never put credentials into receipt text, including errors that echo a request URL. */
export function sanitizeNotificationText(value: unknown, secrets: readonly string[] = [], limit = 500): string {
  let text = value instanceof Error ? value.message : String(value ?? "");
  for (const secret of [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length)) {
    for (const form of new Set([secret, encodeURIComponent(secret)])) {
      text = text.split(form).join("[REDACTED]");
    }
  }
  text = text
    .replace(/\bBearer\s+[^\s,;"']+/gi, "Bearer [REDACTED]")
    .replace(/\bbot\d+:[^/\s?#"']+/gi, "bot[REDACTED]")
    .replace(/\b\d{5,}:[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[REDACTED]@")
    .replace(/([?&](?:access_token|api_key|api_hash|auth|authorization|password|passwd|pwd|token|secret|session(?:_string)?|key|tgWebAppData)=)[^&#\s]*/gi, "$1[REDACTED]")
    .replace(/(\b(?:api[_ -]?key|api[_ -]?hash|password|passwd|token|secret|session(?:[_ -]?string)?|JWT_SECRET|BEMBY_DATA_KEY|authorization)\b["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi, "$1[REDACTED]")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function seal(value: string): string {
  // JSON encoding prevents an input beginning with enc:v1: from masquerading as ciphertext.
  return encryptSecret(JSON.stringify(value));
}
function unseal(value: string): string | null {
  const plaintext = decryptSecret(value);
  if (plaintext == null) return null;
  try {
    const decoded: unknown = JSON.parse(plaintext);
    return typeof decoded === "string" ? decoded : null;
  } catch {
    return null;
  }
}
function fromRow(row: DeliveryRow): NotificationDeliveryRecord {
  return {
    id: row.id, jobId: row.job_id, logId: row.log_id, channel: row.channel,
    status: row.status, accountId: row.account_id, attempts: row.attempts,
    createdAt: row.created_at, lastAttemptAt: row.last_attempt_at, lastError: row.last_error,
    recipient: unseal(row.recipient), body: unseal(row.body),
  };
}

/** No FK declarations: receipt history also works with minimal/old database schemas. */
export function ensureNotificationDeliveriesSchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS notification_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id INTEGER,
      log_id INTEGER,
      status TEXT NOT NULL CHECK(status IN ('sending', 'sent', 'failed')),
      channel TEXT NOT NULL CHECK(channel IN ('bot', 'legacy')),
      account_id INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
      created_at TEXT NOT NULL,
      last_attempt_at TEXT,
      last_error TEXT,
      recipient TEXT NOT NULL,
      body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_notification_deliveries_status
      ON notification_deliveries(status, id);
  `);
}

const liveAttempts = new WeakMap<Database.Database, Map<number, number>>();

export class NotificationDeliveryStore {
  /** Shared by every store using this database connection. */
  private readonly activeAttempts: Map<number, number>;

  constructor(private readonly database: Database.Database) {
    ensureNotificationDeliveriesSchema(database);
    let active = liveAttempts.get(database);
    if (!active) {
      active = new Map<number, number>();
      liveAttempts.set(database, active);
    }
    this.activeAttempts = active;
  }

  create(input: NewNotificationDelivery, failure?: string): NotificationDeliveryRecord {
    if (!Number.isSafeInteger(input.jobId) || input.jobId <= 0 ||
        (input.logId != null && (!Number.isSafeInteger(input.logId) || input.logId <= 0))) {
      throw new Error("Invalid notification context");
    }
    const now = new Date().toISOString();
    const status = failure === undefined ? "sending" : "failed";
    const attempts = status === "sending" ? 1 : 0;
    const result = this.database.prepare(`
      INSERT INTO notification_deliveries
        (job_id, log_id, status, channel, account_id, attempts, created_at, last_attempt_at, last_error, recipient, body)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(input.jobId, input.logId ?? null, status, input.channel, input.accountId ?? null,
      attempts, now, attempts ? now : null,
      failure === undefined ? null : sanitizeNotificationText(failure, input.secrets),
      seal(input.recipient.slice(0, 512)),
      seal(sanitizeNotificationText(input.body, input.bodySecrets ?? input.secrets, 4096)));
    const id = Number(result.lastInsertRowid);
    if (attempts) this.activeAttempts.set(id, attempts);
    return this.get(id)!;
  }

  get(id: number): NotificationDeliveryRecord | null {
    const row = this.database.prepare("SELECT * FROM notification_deliveries WHERE id = ?").get(id) as DeliveryRow | undefined;
    return row ? fromRow(row) : null;
  }

  finish(id: number, attempt: number, status: "sent" | "failed", error: string | null = null): void {
    try {
      this.database.prepare(`UPDATE notification_deliveries SET status = ?, last_error = ?
        WHERE id = ? AND status = 'sending' AND attempts = ?`).run(
          status,
          error === null ? null : sanitizeNotificationText(error),
          id,
          attempt,
        );
    } finally {
      if (this.activeAttempts.get(id) === attempt) this.activeAttempts.delete(id);
    }
  }

  /** A crashed request may already have reached Telegram. Mark unknown; never replay it. */
  recoverInterrupted(): void {
    // Only rows that outlived a send can be orphans. Without this window a second
    // process reading the same database file would declare the first process's
    // in-flight send "unknown" and offer a retry while Telegram is still answering.
    const cutoff = new Date(Date.now() - NOTIFICATION_RECOVERY_GRACE_MS).toISOString();
    const stale = this.database.prepare(`SELECT COUNT(*) AS total FROM notification_deliveries
      WHERE status = 'sending' AND COALESCE(last_attempt_at, created_at) < ?`).get(cutoff) as { total: number } | undefined;
    if (!stale?.total) return;
    this.database.transaction(() => {
      const rows = this.database.prepare(`SELECT id, attempts FROM notification_deliveries
        WHERE status = 'sending' AND COALESCE(last_attempt_at, created_at) < ?`).all(cutoff) as Array<{ id: number; attempts: number }>;
      const update = this.database.prepare(`UPDATE notification_deliveries SET status = 'failed', last_error = ?
        WHERE id = ? AND status = 'sending' AND attempts = ?`);
      for (const row of rows) {
        if (this.activeAttempts.get(row.id) !== row.attempts) update.run(UNKNOWN_NOTIFICATION_RESULT, row.id, row.attempts);
      }
    }).immediate();
  }

  list(limit = 20): NotificationDeliveryRecord[] {
    this.recoverInterrupted();
    const take = Number.isFinite(limit) ? Math.min(100, Math.max(1, Math.trunc(limit))) : 20;
    const rows = this.database.prepare("SELECT * FROM notification_deliveries ORDER BY id DESC LIMIT ?").all(take) as DeliveryRow[];
    return rows.map(fromRow);
  }

  /** Receipts hold a sealed recipient and body, so bound the table alongside log retention. */
  pruneBefore(cutoff: string): number {
    try {
      return this.database.prepare(
        "DELETE FROM notification_deliveries WHERE created_at < ? AND status != 'sending'",
      ).run(cutoff).changes;
    } catch { return 0; }
  }

  /** Transaction + guarded update prevents parallel manual retry calls from both sending. */
  claimRetry(id: number): NotificationDeliveryRecord | null {
    return this.database.transaction(() => {
      const record = this.get(id);
      if (!record) return null;
      if (record.status === "sent") throw new NotificationRetryRejected("通知已发送，不能重复投递");
      if (record.status === "sending") throw new NotificationRetryRejected("通知正在发送，请勿重复操作");
      if (record.channel === "legacy") throw new NotificationRetryRejected(LEGACY_NOTIFICATION_RETRY_REASON);
      if (record.attempts >= NOTIFICATION_MAX_ATTEMPTS) throw new NotificationRetryRejected("通知已达到最多 5 次投递，请先确认目标与网络");
      if (!record.recipient || !record.body) throw new NotificationRetryRejected("原通知内容或接收目标不可用，请恢复原数据密钥或人工核实");
      const now = Date.now();
      const cooldownAt = record.lastAttemptAt ?? record.createdAt;
      const lastAttemptMs = Date.parse(cooldownAt);
      if (!Number.isFinite(lastAttemptMs) || now - lastAttemptMs < NOTIFICATION_RETRY_COOLDOWN_MS) {
        throw new NotificationRetryRejected("请等待 30 秒冷却后再重试通知");
      }
      const changed = this.database.prepare(`UPDATE notification_deliveries
        SET status = 'sending', attempts = attempts + 1, last_attempt_at = ?, last_error = NULL
        WHERE id = ? AND status = 'failed' AND attempts = ?`).run(new Date(now).toISOString(), id, record.attempts).changes;
      if (!changed) throw new NotificationRetryRejected("通知状态已改变，请刷新后重试");
      this.activeAttempts.set(id, record.attempts + 1);
      return this.get(id);
    }).immediate();
  }
}

const stores = new WeakMap<Database.Database, NotificationDeliveryStore>();
/** Lazy: importing this module never executes SQL or touches the main database. */
export function notificationDeliveryStore(database: Database.Database): NotificationDeliveryStore {
  let store = stores.get(database);
  if (!store) {
    store = new NotificationDeliveryStore(database);
    stores.set(database, store);
  }
  return store;
}
