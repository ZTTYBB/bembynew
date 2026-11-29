import { api } from "./client";

export type RetentionKind = "checkin" | "embywatch";
export type RetentionStatus =
  | "confirmed"
  | "already_confirmed"
  | "met"
  | "insufficient"
  | "unconfirmed"
  | "failed";
export type RetentionExecutionStatus = "success" | "failed" | "running";

export type RetentionBlocked = {
  code: string;
  message: string;
  action: string;
};

export type RetentionEvidence = Record<string, unknown>;

export type RetentionLatest = {
  logId: number;
  executionStatus: RetentionExecutionStatus;
  status: RetentionStatus;
  summary: string;
  recordedAt: string | null;
  evidence: unknown;
};

export type RetentionItem = {
  jobId: number;
  jobName: string;
  kind: RetentionKind;
  enabled: boolean;
  accountLabel: string;
  blocked: RetentionBlocked | null;
  lastConfirmedAt: string | null;
  latest: RetentionLatest | null;
};

export type RetentionResponse = { items: RetentionItem[] };

export type RetentionNotificationStatus = "sending" | "sent" | "failed";
export type RetentionNotification = {
  id: number;
  jobId: number | null;
  logId: number | null;
  status: RetentionNotificationStatus;
  channel: string;
  attempts: number;
  createdAt: string;
  lastAttemptAt: string | null;
  error: string | null;
  canRetry: boolean;
};

export type RetentionNotificationsResponse = { items: RetentionNotification[] };

export const retentionApi = {
  get: (signal?: AbortSignal) =>
    api.get<RetentionResponse>("/status/retention", { signal }).then((response) => response.data),
  /** The panel filters failures client-side, so it asks for the largest page the API allows. */
  notifications: (signal?: AbortSignal, limit = 100) =>
    api
      .get<RetentionNotificationsResponse>("/status/notifications", { signal, params: { limit } })
      .then((response) => response.data),
  retryNotification: (id: number, signal?: AbortSignal) =>
    api
      .post<RetentionNotification>(`/status/notifications/${id}/retry`, undefined, { signal })
      .then((response) => response.data),
};
