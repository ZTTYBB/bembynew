<template>
  <section class="retention-panel" :aria-label="copy.title">
    <div class="retention-header">
      <button type="button" class="retention-toggle" :aria-expanded="expanded" @click="expanded = !expanded">
        <span aria-hidden="true">{{ expanded ? '▾' : '▸' }}</span>
        <strong>{{ copy.title }}</strong>
        <span v-if="attentionCount" class="attention-count">{{ copy.attention }} {{ attentionCount }}</span>
        <span v-else class="header-note">{{ items.length }} {{ copy.tasks }}</span>
      </button>
      <button type="button" class="panel-button" :disabled="loading || retryingId !== null" @click="refresh(false)">{{ loading ? copy.loading : copy.refresh }}</button>
    </div>
    <div v-if="expanded" class="retention-body" :aria-busy="loading">
      <p class="scope-note">{{ copy.scope }}</p>
      <p v-if="loadError" class="panel-error" role="alert">{{ loadError }}</p>
      <p v-if="!items.length && !loading && !loadError" class="empty-note">{{ copy.empty }}</p>
      <div v-if="items.length" class="results-table" role="table" :aria-label="copy.title">
        <div class="result-heading" role="row"><span role="columnheader">{{ copy.job }}</span><span role="columnheader">{{ copy.identity }}</span><span role="columnheader">{{ copy.result }}</span><span role="columnheader">{{ copy.action }}</span></div>
        <div v-for="item in sortedItems" :key="item.jobId" class="result-group" role="rowgroup">
          <div class="result-row" role="row">
            <div class="job-cell" role="cell"><strong>{{ item.jobName }}</strong><span class="secondary">{{ item.kind === 'checkin' ? copy.checkin : copy.watch }} · {{ item.enabled ? copy.enabled : copy.paused }}</span></div>
            <div role="cell" class="identity-cell">{{ item.accountLabel || copy.noIdentity }}</div>
            <div role="cell" class="outcome-cell">
              <span class="status-label" :class="statusClass(item)">{{ statusText(item) }}</span>
              <span class="secondary">{{ safe(item.latest?.summary, 240) || copy.noResult }}</span>
              <span v-if="item.blocked" class="blocked-message">{{ safe(item.blocked.message) }}</span>
            </div>
            <div class="row-actions" role="cell">
              <button type="button" class="panel-button" :aria-expanded="detailsId === item.jobId" @click="detailsId = detailsId === item.jobId ? null : item.jobId">{{ detailsId === item.jobId ? copy.collapse : copy.details }}</button>
              <button v-if="item.latest" type="button" class="panel-button" @click="emit('inspect', item.jobId, item.latest.logId)">{{ copy.log }}</button>
            </div>
          </div>
          <div v-if="detailsId === item.jobId" class="result-detail">
            <dl class="evidence-grid">
              <div><dt>{{ copy.recorded }}</dt><dd>{{ formatTime(item.latest?.recordedAt) }}</dd></div>
              <div v-if="item.kind === 'checkin'"><dt>{{ copy.confirmedAt }}</dt><dd>{{ formatTime(item.lastConfirmedAt) }}</dd></div>
              <div v-if="item.latest"><dt>{{ copy.execution }}</dt><dd>{{ executionLabel(item.latest.executionStatus) }}</dd></div>
              <template v-if="item.kind === 'embywatch' && item.latest">
                <div><dt>{{ copy.target }}</dt><dd>{{ seconds(evidenceNumber(item, 'targetSeconds')) }}</dd></div>
                <div><dt>{{ copy.observed }}</dt><dd>{{ seconds(evidenceNumber(item, 'observedSeconds')) }}</dd></div>
                <div><dt>{{ copy.shortfall }}</dt><dd>{{ seconds(evidenceNumber(item, 'shortfallSeconds')) }}</dd></div>
                <div><dt>{{ copy.bytes }}</dt><dd>{{ bytes(evidenceNumber(item, 'streamedBytes')) }}</dd></div>
                <div><dt>{{ copy.realWatch }}</dt><dd>{{ evidenceBoolean(item, 'realWatchRequired') === undefined ? copy.unknown : evidenceBoolean(item, 'realWatchRequired') ? copy.yes : copy.no }}</dd></div>
                <div><dt>{{ copy.progress }}</dt><dd>{{ statsNumber(item, 'progressReportsSucceeded') }} / {{ statsNumber(item, 'progressReportsFailed') }} {{ copy.okFailed }}</dd></div>
                <div><dt>{{ copy.streamFailures }}</dt><dd>{{ statsNumber(item, 'streamChunksFailed') }}</dd></div>
                <div v-if="evidenceString(item, 'stopReason')"><dt>{{ copy.stopReason }}</dt><dd>{{ evidenceString(item, 'stopReason') }}</dd></div>
              </template>
              <template v-if="item.kind === 'checkin' && item.latest">
                <div v-if="evidenceString(item, 'source')"><dt>{{ copy.source }}</dt><dd>{{ evidenceString(item, 'source') }}</dd></div>
                <div v-if="evidenceString(item, 'matchedRule')"><dt>{{ copy.rule }}</dt><dd>{{ evidenceString(item, 'matchedRule') }}</dd></div>
                <div v-if="evidenceString(item, 'observedAt')"><dt>{{ copy.observedAt }}</dt><dd>{{ formatTime(evidenceString(item, 'observedAt')) }}</dd></div>
              </template>
            </dl>
            <p v-if="item.kind === 'embywatch'" class="scope-note">{{ copy.notServerConfirmed }}</p>
            <p v-if="evidenceString(item, 'reason')" class="detail-copy">{{ safe(evidenceString(item, 'reason')) }}</p>
            <p v-for="(reason, index) in evidenceReasons(item)" :key="index" class="detail-copy">{{ safe(reason) }}</p>
            <blockquote v-if="evidenceString(item, 'excerpt')" class="reply-excerpt">{{ safe(evidenceString(item, 'excerpt'), 1200) }}</blockquote>
            <p v-if="item.blocked" class="blocked-detail"><strong>{{ copy.needsAction }}：</strong>{{ safe(item.blocked.message) }}<span v-if="item.blocked.action"> · {{ safe(item.blocked.action) }}</span></p>
          </div>
        </div>
      </div>
      <section v-if="failedNotifications.length || notificationError || retryError || retryMessage" class="notification-section" :aria-label="copy.notifications">
        <h4>{{ copy.notifications }} <span v-if="failedNotifications.length">{{ failedNotifications.length }}</span></h4>
        <p class="scope-note">{{ copy.deliveryNote }}</p>
        <p v-if="notificationError" class="panel-error" role="alert">{{ notificationError }}</p>
        <p v-if="retryError" class="panel-error" role="alert">{{ retryError }}</p>
        <p v-if="retryMessage" role="status" class="scope-note">{{ retryMessage }}</p>
        <div v-for="notification in failedNotifications" :key="notification.id" class="notification-row">
          <div><strong>{{ notificationJob(notification) }}</strong><span class="secondary">{{ notification.channel }} · {{ copy.attempts }} {{ notification.attempts }} · {{ formatTime(notification.lastAttemptAt || notification.createdAt) }}</span></div>
          <div class="notification-tools"><span class="secondary">{{ safe(notification.error, 240) || (notification.canRetry ? copy.deliveryUnconfirmed : copy.retryUnavailable) }}</span><button type="button" class="panel-button" :disabled="!canRetry(notification)" @click="askRetry(notification)">{{ retryLabel(notification) }}</button></div>
        </div>
      </section>
    </div>
    <dialog ref="retryDialog" class="retry-dialog" aria-labelledby="retention-retry-title" aria-describedby="retention-retry-description" @close="confirmation = null">
      <h3 id="retention-retry-title">{{ copy.retryTitle }}</h3>
      <p id="retention-retry-description">{{ copy.retryDescription }}</p>
      <p v-if="confirmation" class="secondary">{{ notificationJob(confirmation) }} · {{ confirmation.channel }}</p>
      <div class="dialog-actions"><button type="button" class="panel-button" @click="retryDialog?.close()">{{ copy.cancel }}</button><button type="button" class="panel-button primary-button" :disabled="!confirmation || !canRetry(confirmation)" @click="retryConfirmed">{{ copy.confirmRetry }}</button></div>
    </dialog>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from "vue";
import { locale } from "../i18n";
import { retentionApi, type RetentionEvidence, type RetentionItem, type RetentionNotification } from "../api/retention";
import { createLatestRequest } from "../utils/latestRequest";
import { safeRetentionText } from "../utils/retentionLabels";

const emit = defineEmits<{ inspect: [jobId: number, logId: number] }>();
const text = {
  zh: { title: "签到与观看确认", attention: "需关注", tasks: "项任务", refresh: "刷新", loading: "加载中…", scope: "执行完成不等于已确认签到或观看达标；旧记录和暂无结果均按待确认处理。", empty: "暂无签到或观看任务。添加任务后会在这里展示确认结果。", job: "服务 / 任务", identity: "执行身份", result: "最近结果 / 阻塞原因", action: "操作", checkin: "Bot 签到", watch: "Emby 观看", enabled: "计划启用", paused: "已暂停", noIdentity: "未提供账号", noResult: "暂无确认记录", details: "详情", collapse: "收起", log: "日志", recorded: "记录时间", confirmedAt: "上次确认签到", localMetAt: "上次本地达标", execution: "执行状态", target: "目标时长", observed: "观测时长", shortfall: "不足时长", bytes: "实际拉流", realWatch: "要求真实拉流", progress: "进度上报", okFailed: "成功 / 失败", streamFailures: "拉流失败次数", stopReason: "结束原因", source: "判定来源", rule: "命中规则", observedAt: "观测时间", notServerConfirmed: "观看达标仅表示本地证据达到配置目标，尚未经服务端确认保号资格。", needsAction: "需要处理", notifications: "发送失败的通知", deliveryNote: "这里只展示发送状态。重试只重发通知，不会重新运行签到或观看任务。", attempts: "尝试", deliveryUnconfirmed: "请先检查是否已收到", retryUnavailable: "当前不可重试", retry: "重试通知", retrying: "发送中…", cooldown: "秒后重试", retryTitle: "确认重新发送通知？", retryDescription: "上次发送结果可能未被确认，接收端仍可能已收到。请先检查消息；继续重试可能产生重复通知。", cancel: "取消", confirmRetry: "确认重发", loadFailed: "确认结果加载失败，保留上次结果；请稍后刷新。", notificationsFailed: "通知状态加载失败，请稍后刷新。", retryFailed: "重发未能确认，请检查接收端后再试。", retryAccepted: "已提交本次通知重试，请检查发送状态和接收端。", unknown: "未知", yes: "是", no: "否", pending: "待确认", blocked: "已阻塞", running: "运行中", failed: "失败", confirmed: "已确认签到", already_confirmed: "本周期已签到", met: "本地观看达标", insufficient: "本地观看不足", unconfirmed: "待确认", success: "执行完成", jobFallback: "任务", notificationFallback: "系统通知" },
  en: { title: "Check-in & watch confirmation", attention: "Needs attention", tasks: "tasks", refresh: "Refresh", loading: "Loading…", scope: "Execution completion is separate from confirmed check-in or watch goals. Legacy and missing results remain unconfirmed.", empty: "No check-in or watch tasks yet. Confirmation results will appear here after tasks are added.", job: "Service / task", identity: "Identity", result: "Latest result / blocked reason", action: "Actions", checkin: "Bot check-in", watch: "Emby watch", enabled: "Schedule enabled", paused: "Paused", noIdentity: "No account provided", noResult: "No confirmation recorded", details: "Details", collapse: "Collapse", log: "Log", recorded: "Recorded", confirmedAt: "Last confirmed check-in", localMetAt: "Last locally met goal", execution: "Execution", target: "Target duration", observed: "Observed duration", shortfall: "Shortfall", bytes: "Bytes streamed", realWatch: "Real streaming required", progress: "Progress reports", okFailed: "succeeded / failed", streamFailures: "Failed stream chunks", stopReason: "Stop reason", source: "Evidence source", rule: "Matched rule", observedAt: "Observed", notServerConfirmed: "A met watch goal reflects local evidence only. The server has not confirmed account retention eligibility.", needsAction: "Action needed", notifications: "Failed notifications", deliveryNote: "Delivery metadata only. Retrying resends the notification; it never reruns check-in or watch tasks.", attempts: "Attempts", deliveryUnconfirmed: "Check whether it already arrived", retryUnavailable: "Retry currently unavailable", retry: "Retry notification", retrying: "Sending…", cooldown: "s until retry", retryTitle: "Resend this notification?", retryDescription: "Delivery may be uncertain: the recipient could already have received the previous message. Check the destination first; retrying can create a duplicate.", cancel: "Cancel", confirmRetry: "Resend notification", loadFailed: "Confirmation results could not be loaded. Previous results are retained; refresh to retry.", notificationsFailed: "Notification status could not be loaded. Refresh to retry.", retryFailed: "Resend was not confirmed. Check the destination before trying again.", retryAccepted: "Notification retry submitted. Check delivery status and the destination.", unknown: "Unknown", yes: "Yes", no: "No", pending: "Unconfirmed", blocked: "Blocked", running: "Running", failed: "Failed", confirmed: "Check-in confirmed", already_confirmed: "Already checked in this cycle", met: "Watch goal met locally", insufficient: "Watch goal not met locally", unconfirmed: "Unconfirmed", success: "Execution completed", jobFallback: "Task", notificationFallback: "System notification" },
};
const copy = computed(() => locale.value === "zh" ? text.zh : text.en);
const expanded = ref(false);
const detailsId = ref<number | null>(null);
const items = ref<RetentionItem[]>([]);
const notifications = ref<RetentionNotification[]>([]);
const loading = ref(false);
const loadError = ref("");
const notificationError = ref("");
const retryError = ref("");
const retryMessage = ref("");
const retryingId = ref<number | null>(null);
const confirmation = ref<RetentionNotification | null>(null);
const retryDialog = ref<HTMLDialogElement | null>(null);
const cooldowns = ref<Record<number, number>>({});
const clock = ref(Date.now());
let disposed = false;
let pollTimer: ReturnType<typeof setTimeout> | undefined;
let cooldownTimer: ReturnType<typeof setTimeout> | undefined;

function needsAttention(item: RetentionItem): boolean {
  return Boolean(item.blocked) || (item.enabled && (!item.latest || ["insufficient", "unconfirmed", "failed"].includes(item.latest.status)));
}
const failedNotifications = computed(() => notifications.value.filter((notification) => notification.status === "failed"));
const attentionCount = computed(() => items.value.filter(needsAttention).length + failedNotifications.value.length);
const sortedItems = computed(() => [...items.value].sort((left, right) => Number(needsAttention(right)) - Number(needsAttention(left))));
function safe(value: unknown, limit = 220): string { return safeRetentionText(value, limit); }
function statusText(item: RetentionItem): string {
  if (item.blocked) return copy.value.blocked;
  if (item.latest?.executionStatus === "running") return copy.value.running;
  return item.latest ? copy.value[item.latest.status] : copy.value.pending;
}
function statusClass(item: RetentionItem): string {
  if (item.blocked) return "state-failed";
  if (item.latest?.executionStatus === "running") return "state-running";
  if (item.latest?.status === "failed") return "state-failed";
  if (!item.latest || ["unconfirmed", "insufficient"].includes(item.latest.status)) return "state-attention";
  return "state-confirmed";
}
function executionLabel(status: "running" | "success" | "failed"): string { return copy.value[status]; }
function evidence(item: RetentionItem): RetentionEvidence | null {
  const value = item.latest?.evidence;
  return isRecord(value) ? value : null;
}
function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function evidenceString(item: RetentionItem, key: string): string { const value = evidence(item)?.[key]; return typeof value === "string" ? value : ""; }
function evidenceNumber(item: RetentionItem, key: string): number | undefined { const value = evidence(item)?.[key]; return typeof value === "number" && Number.isFinite(value) ? value : undefined; }
function evidenceBoolean(item: RetentionItem, key: string): boolean | undefined { const value = evidence(item)?.[key]; return typeof value === "boolean" ? value : undefined; }
function statsNumber(item: RetentionItem, key: string): string {
  const stats = evidence(item)?.stats;
  const value = isRecord(stats) ? stats[key] : undefined;
  return typeof value === "number" && Number.isFinite(value) ? String(value) : copy.value.unknown;
}
function evidenceReasons(item: RetentionItem): string[] { const value = evidence(item)?.reasons; return Array.isArray(value) ? value.filter((reason): reason is string => typeof reason === "string") : []; }
function seconds(value: number | undefined): string {
  if (value === undefined) return copy.value.unknown;
  const whole = Math.max(0, Math.round(value));
  return locale.value === "zh" ? `${Math.floor(whole / 60)}分${whole % 60}秒` : `${Math.floor(whole / 60)}m ${whole % 60}s`;
}
function bytes(value: number | undefined): string { return value === undefined ? copy.value.unknown : `${(Math.max(0, value) / 1048576).toFixed(1)} MiB`; }
function formatTime(value: string | null | undefined): string {
  if (!value) return copy.value.unknown;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString(locale.value === "zh" ? "zh-CN" : "en-GB", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : copy.value.unknown;
}
function notificationJob(notification: RetentionNotification): string { return items.value.find((item) => item.jobId === notification.jobId)?.jobName || (notification.jobId === null ? copy.value.notificationFallback : `${copy.value.jobFallback} #${notification.jobId}`); }
function cooldown(notification: RetentionNotification): number { return Math.max(0, Math.ceil(((cooldowns.value[notification.id] ?? 0) - clock.value) / 1000)); }
function canRetry(notification: RetentionNotification): boolean { return notification.status === "failed" && notification.canRetry && retryingId.value === null && cooldown(notification) === 0; }
function retryLabel(notification: RetentionNotification): string { return retryingId.value === notification.id ? copy.value.retrying : cooldown(notification) ? `${cooldown(notification)}${copy.value.cooldown}` : copy.value.retry; }
function scheduleCooldown(): void {
  if (cooldownTimer) clearTimeout(cooldownTimer);
  clock.value = Date.now();
  if (!disposed && !document.hidden && Object.values(cooldowns.value).some((until) => until > clock.value)) cooldownTimer = setTimeout(scheduleCooldown, 1000);
}
function schedulePoll(): void {
  if (pollTimer) clearTimeout(pollTimer);
  if (!disposed && !document.hidden) pollTimer = setTimeout(() => { void refresh(true); }, 15_000);
}
const loadRequest = createLatestRequest({ onStart: () => { loading.value = true; }, onFinish: () => { loading.value = false; }, onError: () => { loadError.value = copy.value.loadFailed; } });
const retryRequest = createLatestRequest({ onError: () => { retryError.value = copy.value.retryFailed; } });
async function refresh(background = false): Promise<void> {
  if (disposed || document.hidden || retryingId.value !== null) return;
  if (pollTimer) clearTimeout(pollTimer);
  try {
    await loadRequest.run(async ({ signal, commit }) => {
      const [results, delivery] = await Promise.allSettled([retentionApi.get(signal), retentionApi.notifications(signal)]);
      commit(() => {
        if (results.status === "fulfilled") { items.value = results.value.items; loadError.value = ""; }
        else loadError.value = copy.value.loadFailed;
        if (delivery.status === "fulfilled") { notifications.value = delivery.value.items; notificationError.value = ""; }
        else notificationError.value = copy.value.notificationsFailed;
      });
    }, { ifIdle: background });
  } finally { schedulePoll(); }
}
async function askRetry(notification: RetentionNotification): Promise<void> {
  if (!canRetry(notification)) return;
  confirmation.value = notification;
  await nextTick();
  if (!disposed) retryDialog.value?.showModal();
}
async function retryConfirmed(): Promise<void> {
  const selected = confirmation.value;
  const current = notifications.value.find((item) => item.id === selected?.id);
  if (!current || !canRetry(current)) { retryDialog.value?.close(); return; }
  retryDialog.value?.close();
  retryingId.value = current.id;
  retryError.value = "";
  retryMessage.value = "";
  cooldowns.value = { ...cooldowns.value, [current.id]: Date.now() + 30_000 };
  scheduleCooldown();
  loadRequest.cancel();
  try {
    await retryRequest.run(async ({ signal, commit }) => {
      const updated = await retentionApi.retryNotification(current.id, signal);
      commit(() => {
        notifications.value = notifications.value.map((item) => item.id === current.id ? updated : item);
        if (updated.status === "failed") retryError.value = copy.value.retryFailed;
        else retryMessage.value = copy.value.retryAccepted;
      });
    });
  } finally {
    if (!disposed) { retryingId.value = null; schedulePoll(); }
  }
}
function onVisibility(): void {
  if (document.hidden) { if (pollTimer) clearTimeout(pollTimer); if (cooldownTimer) clearTimeout(cooldownTimer); loadRequest.cancel(); }
  else { scheduleCooldown(); void refresh(true); }
}
onMounted(() => { document.addEventListener("visibilitychange", onVisibility); void refresh(); });
onUnmounted(() => {
  disposed = true;
  if (pollTimer) clearTimeout(pollTimer);
  if (cooldownTimer) clearTimeout(cooldownTimer);
  document.removeEventListener("visibilitychange", onVisibility);
  loadRequest.dispose();
  retryRequest.dispose();
  retryDialog.value?.close();
});
defineExpose({ refresh });
</script>

<style scoped>
.retention-panel { margin: 0 0 16px; border: 1px solid #dfe3e8; border-radius: 6px; background: #fff; color: #242b35; }
.retention-header, .retention-toggle, .row-actions, .notification-tools, .dialog-actions { display: flex; align-items: center; gap: 8px; }
.retention-header { min-height: 48px; padding: 8px 12px; justify-content: space-between; }
.retention-toggle { border: 0; background: transparent; color: inherit; padding: 4px 0; text-align: left; cursor: pointer; flex-wrap: wrap; }
.retention-toggle strong { font-size: 14px; font-weight: 600; }
.header-note, .secondary, .scope-note, .empty-note { color: #626d7a; font-size: 12px; line-height: 1.55; }
.attention-count { color: #885515; background: #faf2e5; padding: 1px 7px; border-radius: 4px; font-size: 12px; }
.retention-body { padding: 0 12px 12px; border-top: 1px solid #edf0f3; }
.scope-note, .empty-note { margin: 10px 0; }
.panel-error { margin: 10px 0; color: #a52e32; font-size: 13px; line-height: 1.5; }
.result-heading, .result-row { display: grid; grid-template-columns: minmax(150px, 1.2fr) minmax(100px, .7fr) minmax(200px, 1.7fr) auto; gap: 14px; align-items: start; }
.result-heading { padding: 8px; background: #f6f7f9; color: #626d7a; font-size: 12px; }
.result-group { border-bottom: 1px solid #edf0f3; }
.result-group:last-child { border-bottom: 0; }
.result-row { padding: 12px 8px; font-size: 13px; }
.job-cell, .outcome-cell, .notification-row > div:first-child { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.job-cell strong, .identity-cell, .outcome-cell, .detail-copy, .blocked-detail { overflow-wrap: anywhere; }
.job-cell strong, .notification-row strong { font-weight: 600; }
.status-label { font-weight: 600; line-height: 1.5; }
.state-confirmed { color: #286543; }.state-attention { color: #885515; }.state-failed { color: #a52e32; }.state-running { color: #375e89; }
.blocked-message { color: #a52e32; font-size: 12px; }
.panel-button { min-height: 32px; border: 1px solid #d5dbe2; border-radius: 4px; padding: 5px 9px; font: inherit; font-size: 12px; background: #fff; color: #343e4b; cursor: pointer; white-space: nowrap; }
.panel-button:hover:not(:disabled) { background: #f3f5f7; }.panel-button:disabled { opacity: .5; cursor: default; }
.panel-button:focus-visible, .retention-toggle:focus-visible { outline: 2px solid #527496; outline-offset: 3px; }
.result-detail { margin: 0 8px 12px; padding: 12px; border-left: 2px solid #cdd4dc; background: #f8f9fa; font-size: 12px; }
.evidence-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin: 0; }.evidence-grid div { min-width: 0; }.evidence-grid dt { margin-bottom: 4px; color: #626d7a; }.evidence-grid dd { margin: 0; overflow-wrap: anywhere; }
.detail-copy, .blocked-detail { margin: 8px 0 0; line-height: 1.55; }.reply-excerpt { margin: 10px 0 0; padding: 8px 10px; border-left: 2px solid #b7c0ca; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.6; }
.notification-section { margin-top: 12px; padding-top: 12px; border-top: 1px solid #dfe3e8; }.notification-section h4 { margin: 0; font-size: 13px; font-weight: 600; }.notification-row { display: flex; justify-content: space-between; gap: 16px; align-items: center; padding: 10px 0; font-size: 12px; border-bottom: 1px solid #edf0f3; }
.retry-dialog { position: fixed; inset: 0; margin: auto; width: min(440px, calc(100vw - 32px)); max-height: calc(100dvh - 40px); padding: 20px; border: 1px solid #cfd6df; border-radius: 7px; color: #242b35; background: #fff; }.retry-dialog::backdrop { background: rgb(24 31 40 / 35%); }.retry-dialog h3 { font-size: 16px; margin: 0 0 12px; }.retry-dialog p { font-size: 13px; line-height: 1.65; margin: 8px 0; }.dialog-actions { justify-content: flex-end; margin-top: 18px; }.primary-button { background: #344f6c; color: #fff; border-color: #344f6c; }.primary-button:hover:not(:disabled) { background: #293f57; }
@media (max-width: 740px) { .result-heading { display: none; }.result-row { grid-template-columns: minmax(0, 1fr) auto; gap: 7px 10px; }.job-cell { grid-column: 1; }.identity-cell { grid-column: 1; color: #626d7a; font-size: 12px; }.outcome-cell { grid-column: 1 / -1; }.row-actions { grid-column: 2; grid-row: 1 / 3; }.evidence-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }.panel-button { min-height: 40px; }.notification-row { flex-direction: column; align-items: stretch; gap: 8px; }.notification-tools { justify-content: space-between; }.retention-header { align-items: flex-start; }.retention-toggle { min-height: 40px; } }
@media (max-width: 390px) { .evidence-grid { grid-template-columns: minmax(0, 1fr); }.row-actions { flex-direction: column; }.notification-tools { flex-wrap: wrap; } }
</style>
