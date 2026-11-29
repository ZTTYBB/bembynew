import type { Account, Job } from "../api/client";
import type { RetentionItem, RetentionStatus } from "../api/retention";

export type WorkbenchLanguage = "zh" | "en";
export type WorkbenchTone = "neutral" | "good" | "attention" | "bad" | "active";
export function evidenceRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}
export function finiteEvidence(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}
/** Display only a bounded plain-text error; never render server text as markup. */
export function safeRetentionText(value: unknown, limit = 220): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/Bearer\s+[^\s,;]+/gi, "Bearer …")
    .replace(/(https?:\/\/)[^/@\s]+:[^/@\s]+@/gi, "$1…@")
    .replace(/([?&](?:token|key|api_key|password|secret|ticket)=)[^&#\s]+/gi, "$1…")
    .replace(/((?:api[_ -]?key|password|secret|authorization|session[_ -]?string)\s*[=:]\s*)[^\s,;]+/gi, "$1…")
    .slice(0, limit);
}
export function retentionError(error: unknown, fallback: string): string {
  const record = evidenceRecord(error);
  const response = evidenceRecord(record.response);
  const data = evidenceRecord(response.data);
  return safeRetentionText(data.error) || safeRetentionText(record.message) || fallback;
}
export function jobIdentity(job: Job, accounts: Account[], language: WorkbenchLanguage): string {
  if (job.jobType === "embywatch") {
    let config: unknown = null;
    try {
      config = JSON.parse(job.config ?? "null");
      if (typeof config === "string") config = JSON.parse(config);
    } catch { /* A malformed legacy config must not break the entire list. */ }
    const username = evidenceRecord(config).username;
    return `Emby · ${typeof username === "string" && username.trim()
      ? safeRetentionText(username, 80) : language === "zh" ? "未设置用户名" : "Username not set"}`;
  }
  const account = accounts.find(item => item.id === job.accountId);
  const name = account?.name || job.accountName;
  return name ? `TG · ${safeRetentionText(name, 80)}`
    : language === "zh" ? "未绑定 TG 账号" : "No TG account linked";
}
export function jobTarget(job: Job, language: WorkbenchLanguage): string {
  if (job.jobType !== "embywatch") return job.botUsername ? safeRetentionText(`@${job.botUsername.replace(/^@+/, "")}`, 140) : language === "zh" ? "未指定目标" : "Target not set";
  try { return new URL(job.botUsername).host; }
  catch { return language === "zh" ? "服务器地址待检查" : "Check server address"; }
}
/** Older execution logs and missing evidence cannot become confirmed outcomes. */
export function supportedBusinessStatus(item: RetentionItem | undefined): RetentionStatus | null {
  const latest = item?.latest;
  if (!latest) return null;
  if (latest.executionStatus === "failed") return "failed";
  const evidence = evidenceRecord(latest.evidence);
  if (item?.kind === "checkin") {
    if ((latest.status === "confirmed" || latest.status === "already_confirmed") &&
        evidence.status === latest.status && typeof evidence.source === "string") return latest.status;
    return latest.status === "failed" ? "failed" : "unconfirmed";
  }
  if (evidence.status === latest.status && ["met", "insufficient", "unconfirmed"].includes(latest.status)) return latest.status;
  return "unconfirmed";
}
export function businessLabel(status: RetentionStatus | null, language: WorkbenchLanguage): string {
  const values: Record<RetentionStatus, [string, string]> = {
    confirmed: ["签到已确认", "Check-in confirmed"],
    already_confirmed: ["本次回复：已签到", "Reply: already checked in"],
    met: ["本地观看达标", "Local watch target met"],
    insufficient: ["观看目标不足", "Watch target not met"],
    unconfirmed: ["结果待确认", "Outcome unconfirmed"],
    failed: ["未完成", "Not completed"],
  };
  return status ? values[status][language === "zh" ? 0 : 1] : language === "zh" ? "尚无确认记录" : "No confirmation recorded";
}
export function businessTone(status: RetentionStatus | null): WorkbenchTone {
  return status === "confirmed" || status === "already_confirmed" || status === "met" ? "good"
    : status === "failed" ? "bad" : status === "insufficient" || status === "unconfirmed" ? "attention" : "neutral";
}
export function formatRetentionTime(value: string | null | undefined, language: WorkbenchLanguage, timezone?: string): string {
  if (!value || !Number.isFinite(Date.parse(value))) return "—";
  try {
    return new Intl.DateTimeFormat(language === "zh" ? "zh-CN" : "en-GB", {
      month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", ...(timezone ? { timeZone: timezone } : {}),
    }).format(new Date(value));
  } catch { return new Date(value).toISOString().slice(0, 16).replace("T", " ") + " UTC"; }
}
export function formatRetentionDuration(value: unknown, language: WorkbenchLanguage): string {
  const seconds = finiteEvidence(value);
  if (seconds === null) return "—";
  const whole = Math.floor(seconds);
  const minutes = Math.floor(whole / 60);
  return language === "zh" ? `${minutes}分${whole % 60}秒` : `${minutes}m ${whole % 60}s`;
}
export function formatRetentionBytes(value: unknown): string {
  const bytes = finiteEvidence(value);
  if (bytes === null) return "—";
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}
