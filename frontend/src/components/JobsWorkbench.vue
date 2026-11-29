<template>
  <section class="wb" :aria-label="copy.title" :aria-busy="loading || refreshing">
    <header class="wb-head">
      <div class="wb-head-copy">
        <p class="wb-eyebrow">{{ copy.eyebrow }}</p>
        <h2 class="wb-heading">{{ copy.title }}</h2>
        <p class="wb-subtitle">{{ copy.scope }}</p>
      </div>
      <div class="wb-head-actions">
        <button type="button" class="wb-btn" @click="emit('add', 'checkin')">{{ copy.addCheckin }}</button>
        <button type="button" class="wb-btn wb-btn-primary" @click="emit('add', 'embywatch')">{{ copy.addWatch }}</button>
      </div>
    </header>

    <p v-if="error" class="wb-alert wb-alert-error" role="alert">{{ safeRetentionText(error) }}</p>
    <div v-if="fetchError" class="wb-alert" role="status">
      <span>{{ copy.stale }} {{ fetchError }}</span>
      <button type="button" class="wb-link-btn" :disabled="refreshing" @click="refresh(false)">{{ copy.retryRefresh }}</button>
    </div>

    <div class="wb-summary">
      <span class="wb-summary-label">{{ copy.overview }}</span>
      <span class="wb-summary-stat">{{ copy.checkinShort }} <strong>{{ checkinConfirmed }} / {{ checkinTotal }}</strong> {{ copy.confirmedSuffix }}</span>
      <span class="wb-summary-sep" aria-hidden="true"></span>
      <span class="wb-summary-stat">{{ copy.watchShort }} <strong>{{ watchMet }} / {{ watchTotal }}</strong> {{ copy.metSuffix }}</span>
      <span class="wb-summary-sep" aria-hidden="true"></span>
      <button type="button" class="wb-summary-attention" @click="showAttention">
        <span class="wb-att-dot" aria-hidden="true"></span><strong>{{ attentionCount }}</strong> {{ copy.attentionSuffix }}
      </button>
    </div>

    <div class="wb-toolbar">
      <div class="wb-tabs" role="tablist" :aria-label="copy.filterLabel">
        <button
          v-for="tab in tabs"
          :key="tab.value"
          type="button"
          role="tab"
          class="wb-tab"
          :class="{ 'is-active': filter === tab.value }"
          :aria-selected="filter === tab.value"
          @click="setFilter(tab.value)"
        >
          {{ tab.label }}<span class="wb-tab-count">{{ tab.count }}</span>
        </button>
      </div>
      <div class="wb-toolbar-right">
        <label class="wb-search">
          <svg class="wb-search-icon" viewBox="0 0 20 20" aria-hidden="true"><circle cx="9" cy="9" r="5.5" /><path d="m13.2 13.2 4 4" /></svg>
          <input
            ref="searchInput"
            v-model="query"
            type="search"
            class="wb-search-input"
            :placeholder="copy.searchPlaceholder"
            :aria-label="copy.searchLabel"
            autocomplete="off"
          >
          <kbd class="wb-kbd" aria-hidden="true">/</kbd>
        </label>
        <select class="wb-sort" :aria-label="copy.sortLabel" :value="sort" @change="onSortChange">
          <option value="priority">{{ copy.sortPriority }}</option>
          <option value="server">{{ copy.sortServer }}</option>
          <option value="name">{{ copy.sortName }}</option>
          <option value="next">{{ copy.sortNext }}</option>
        </select>
        <button type="button" class="wb-btn wb-btn-quiet" :disabled="refreshing" @click="refresh(false)">{{ refreshing ? copy.refreshing : copy.refresh }}</button>
      </div>
    </div>

    <div class="wb-panel">
      <table class="wb-table">
        <colgroup>
          <col class="wb-col-task">
          <col class="wb-col-identity">
          <col class="wb-col-result">
          <col class="wb-col-next">
          <col class="wb-col-actions">
        </colgroup>
        <thead class="wb-thead">
          <tr>
            <th scope="col">{{ copy.service }}</th>
            <th scope="col">{{ copy.identity }}</th>
            <th scope="col">{{ copy.result }}</th>
            <th scope="col">{{ copy.next }}</th>
            <th scope="col">{{ copy.actions }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!visibleRows.length" class="wb-row wb-row-empty">
            <td colspan="5" class="wb-empty">
              <p class="wb-empty-title">{{ rows.length ? copy.emptyFilter : loading ? copy.loading : copy.empty }}</p>
              <p v-if="rows.length" class="wb-empty-hint">{{ copy.emptyFilterHint }}</p>
              <button v-if="rows.length" type="button" class="wb-btn wb-btn-small" @click="clearFilters">{{ copy.clearFilters }}</button>
            </td>
          </tr>
          <tr v-for="row in visibleRows" :key="row.job.id" class="wb-row">
            <td class="wb-cell wb-cell-task">
              <button type="button" class="wb-task" @click="openDrawer(row.job.id)">{{ row.job.name }}</button>
              <div class="wb-sublines">
                <span class="wb-chip">{{ row.kindLabel }}</span>
                <span class="wb-mono" :title="row.target">{{ row.target }}</span>
                <span v-if="!row.job.enabled" class="wb-chip wb-chip-muted">{{ copy.paused }}</span>
              </div>
            </td>
            <td class="wb-cell wb-cell-identity">
              <span class="wb-id-kind">{{ row.identityLabel }}</span>
              <span class="wb-id-name">{{ row.identityName }}</span>
            </td>
            <td class="wb-cell wb-cell-result">
              <span class="wb-pill" :class="`is-${row.retentionKind ? row.businessTone : row.executionTone}`">
                <span class="wb-dot" aria-hidden="true"></span>{{ row.retentionKind ? row.businessLabel : row.executionLabel }}
              </span>
              <p class="wb-note">{{ row.retentionKind ? resultSummary(row) : row.latest?.recordedAt ? time(row.latest.recordedAt) : copy.notRetention }}</p>
              <p v-if="!row.retentionKind && row.latest?.recordedAt" class="wb-note">{{ copy.notRetention }}</p>
              <p v-if="row.watchSummary" class="wb-note">{{ row.watchSummary }}</p>
              <p v-if="row.retentionKind && row.businessStatus === 'met'" class="wb-note">{{ copy.serverUnverified }}</p>
              <button v-if="row.blocked" type="button" class="wb-note-link" @click="openDrawer(row.job.id)">{{ copy.blocked }} · {{ blockedLabel(row.blocked.code) }}</button>
              <p v-if="row.failedNotifications.length" class="wb-note-error">
                <span>{{ copy.notificationFailed.replace('{n}', String(row.failedNotifications.length)) }}</span>
                <button type="button" class="wb-note-error-link" @click="openDrawer(row.job.id, true)">{{ copy.retryNotification }}</button>
              </p>
              <p v-if="!row.latest && row.job.lastSuccessAt" class="wb-note">{{ copy.historicalSuccess }} {{ time(row.job.lastSuccessAt) }}</p>
            </td>
            <td class="wb-cell wb-cell-next">
              <template v-if="row.schedule">
                <span class="wb-next-main">{{ scheduleLabel(row.schedule) }}</span>
                <span class="wb-next-note">{{ row.schedule.timezone }}<template v-if="row.schedule.pinned"> · {{ copy.pinned }}</template></span>
              </template>
              <span v-else class="wb-next-main">{{ !row.job.enabled ? copy.paused : row.blocked ? copy.blocked : scheduleLoaded ? copy.noSchedule : copy.unknown }}</span>
            </td>
            <td class="wb-cell wb-cell-actions">
              <div class="wb-actions">
                <button type="button" class="wb-action wb-action-strong" :disabled="loading || row.latest?.executionStatus === 'running'" @click="emit('run', row.job.id)">{{ row.latest?.executionStatus === 'running' ? copy.running : copy.run }}</button>
                <button type="button" class="wb-action" @click="openDrawer(row.job.id)">{{ copy.details }}</button>
                <details class="wb-more">
                  <summary class="wb-action wb-more-trigger" :aria-label="copy.more + ' · ' + row.job.name">⋯</summary>
                  <div class="wb-more-menu">
                    <button type="button" @click="menuAction($event, 'edit', row.job)">{{ copy.edit }}</button>
                    <button type="button" @click="menuAction($event, 'logs', row.job)">{{ copy.logs }}</button>
                    <button type="button" @click="menuAction($event, 'toggle', row.job)">{{ row.job.enabled ? copy.pause : copy.enable }}</button>
                  </div>
                </details>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
      <div class="wb-foot">
        <span>{{ copy.countTotal.replace('{n}', String(visibleRows.length)) }}{{ filtered ? copy.countFiltered : '' }}</span>
        <span>{{ copy.pageCount.replace('{n}', String(rows.length)).replace('{total}', String(total)) }}</span>
      </div>
    </div>

    <div class="wb-poll">
      <span>{{ copy.polling }}</span>
      <span v-if="updatedAt">{{ copy.updated }} {{ time(updatedAt) }}</span>
    </div>

    <dialog ref="drawer" class="wb-sheet" aria-labelledby="wb-title" @close="onDrawerClosed" @click="onBackdrop">
      <template v-if="selectedRow">
        <header class="wb-sheet-head">
          <div class="wb-sheet-head-copy">
            <p class="wb-eyebrow">{{ selectedRow.kindLabel }}</p>
            <h3 id="wb-title">{{ selectedRow.job.name }}</h3>
            <p>{{ selectedRow.identityLabel }} · {{ selectedRow.identityName }} · <span class="wb-mono">{{ selectedRow.target }}</span></p>
          </div>
          <button type="button" class="wb-icon-btn" :aria-label="copy.close" @click="closeDrawer">
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15" /></svg>
          </button>
        </header>

        <div class="wb-sheet-body">
          <section class="wb-section">
            <h4 class="wb-section-title">{{ copy.execution }}</h4>
            <dl class="wb-def">
              <dt>{{ copy.result }}</dt><dd>{{ selectedRow.executionLabel }}</dd>
              <dt>{{ copy.recordedAt }}</dt><dd>{{ time(selectedRow.latest?.recordedAt) }}</dd>
              <dt>{{ copy.lastSuccess }}</dt><dd>{{ time(selectedRow.job.lastSuccessAt) }}</dd>
              <dt>{{ copy.next }}</dt><dd>{{ selectedRow.schedule ? scheduleLabel(selectedRow.schedule) + ' · ' + selectedRow.schedule.timezone : copy.noSchedule }}</dd>
            </dl>
            <p v-if="!selectedRow.latest" class="wb-note">{{ copy.legacyNote }}</p>
            <div v-if="selectedRow.blocked" class="wb-blocked">
              <strong>{{ copy.blocked }} · {{ blockedLabel(selectedRow.blocked.code) }}</strong>
              <p>{{ safeRetentionText(selectedRow.blocked.message) }}</p>
              <p>{{ safeRetentionText(selectedRow.blocked.action) }}</p>
              <button type="button" class="wb-link-btn" @click="editSelected">{{ copy.edit }}</button>
            </div>
          </section>

          <section v-if="selectedRow.retentionKind" class="wb-section">
            <h4 class="wb-section-title">{{ selectedRow.job.jobType === 'checkin' ? copy.checkinEvidence : copy.watchEvidence }}</h4>
            <span class="wb-pill" :class="`is-${selectedRow.businessTone}`"><span class="wb-dot" aria-hidden="true"></span>{{ selectedRow.businessLabel }}</span>
            <p v-if="selectedRow.job.jobType === 'embywatch'" class="wb-note">{{ copy.localEvidenceNote }}</p>
            <dl v-if="evidenceRows.length" class="wb-def">
              <template v-for="fact in evidenceRows" :key="fact.label">
                <dt>{{ fact.label }}</dt><dd>{{ fact.value }}</dd>
              </template>
            </dl>
            <p v-else class="wb-note">{{ copy.noEvidence }}</p>
            <blockquote v-if="evidenceExcerpt" class="wb-quote">
              <small>{{ copy.botExcerpt }}</small>
              <p>{{ evidenceExcerpt }}</p>
            </blockquote>
            <details v-if="evidenceReasons.length" class="wb-reasons">
              <summary>{{ copy.assessmentReasons }}</summary>
              <ul><li v-for="reason in evidenceReasons" :key="reason">{{ reason }}</li></ul>
            </details>
          </section>
          <section v-else class="wb-section">
            <h4 class="wb-section-title">{{ copy.businessResult }}</h4>
            <p class="wb-note">{{ copy.notRetentionDetail }}</p>
          </section>

          <section ref="notificationsSection" class="wb-section">
            <h4 class="wb-section-title">{{ copy.notifications }}</h4>
            <p class="wb-note">{{ copy.notificationNote }}</p>
            <p v-if="!selectedDeliveries.length" class="wb-note">{{ copy.noDeliveries }}</p>
            <article v-for="delivery in selectedDeliveries" :key="delivery.id" class="wb-delivery">
              <div class="wb-delivery-head">
                <strong>#{{ delivery.id }} · {{ deliveryStatus(delivery.status) }}</strong>
                <small>{{ copy.attempts }} {{ delivery.attempts }}/5</small>
              </div>
              <p class="wb-note">{{ delivery.channel === 'bot' ? copy.botChannel : copy.legacyChannel }} · {{ time(delivery.lastAttemptAt || delivery.createdAt) }}</p>
              <p v-if="delivery.status === 'failed'" class="wb-delivery-error">{{ safeRetentionText(delivery.error) || copy.unknownDeliveryError }}</p>
              <template v-if="delivery.status === 'failed'">
                <button type="button" class="wb-btn wb-btn-small" :disabled="!canRetry(delivery)" @click="prepareRetry(delivery)">{{ retryingId === delivery.id ? copy.sending : copy.retryNotification }}</button>
                <p v-if="delivery.attempts >= 5" class="wb-note">{{ copy.retryLimit }}</p>
                <p v-else-if="delivery.channel !== 'bot'" class="wb-note">{{ copy.legacyNoRetry }}</p>
                <p v-else-if="!canRetry(delivery) && retryingId !== delivery.id" class="wb-note">{{ copy.retryCooldown }}</p>
              </template>
              <div v-if="confirmDeliveryId === delivery.id" class="wb-confirm" role="group" :aria-label="copy.confirmRetry">
                <strong>{{ copy.confirmRetry }}</strong>
                <p>{{ copy.confirmRetryNote }}</p>
                <div>
                  <button type="button" class="wb-btn wb-btn-small" :disabled="retryingId !== null" @click="confirmDeliveryId = null">{{ copy.cancel }}</button>
                  <button type="button" class="wb-btn wb-btn-small wb-btn-primary" :disabled="!canRetry(delivery)" @click="retryDelivery(delivery)">{{ copy.confirmSend }}</button>
                </div>
              </div>
            </article>
            <p v-if="retryMessage" class="wb-alert wb-alert-inline" role="status">{{ retryMessage }}</p>
            <p v-if="retryError" class="wb-alert wb-alert-error wb-alert-inline" role="alert">{{ retryError }}</p>
          </section>
        </div>

        <footer class="wb-sheet-foot">
          <button type="button" class="wb-btn" @click="logsSelected">{{ copy.logs }}</button>
          <button type="button" class="wb-btn" @click="editSelected">{{ copy.edit }}</button>
          <button type="button" class="wb-btn wb-btn-primary" @click="closeDrawer">{{ copy.done }}</button>
        </footer>
      </template>
    </dialog>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch, type Ref } from "vue";
import type { Account, Job } from "../api/client";
import {
  retentionApi,
  type RetentionBlocked,
  type RetentionItem,
  type RetentionLatest,
  type RetentionNotification,
  type RetentionStatus,
} from "../api/retention";
import { schedulesApi, type ScheduledJob } from "../api/schedules";
import { locale } from "../i18n";
import { createLatestRequest } from "../utils/latestRequest";
import {
  businessLabel,
  businessTone,
  evidenceRecord,
  finiteEvidence,
  formatRetentionBytes,
  formatRetentionDuration,
  formatRetentionTime,
  jobIdentity,
  jobTarget,
  retentionError,
  safeRetentionText,
  supportedBusinessStatus,
  type WorkbenchTone,
} from "../utils/retentionLabels";

const props = defineProps<{ jobs: Job[]; accounts: Account[]; total: number; loading?: boolean; error?: string }>();
const emit = defineEmits<{
  add: [kind: "checkin" | "embywatch"];
  edit: [job: Job];
  run: [jobId: number];
  logs: [jobId: number];
  toggle: [job: Job];
}>();
const strings = {
  zh: {
    title: "任务运维", eyebrow: "EMBY SERVICES", overview: "今日概览", checkinShort: "签到", watchShort: "观看", confirmedSuffix: "已确认", metSuffix: "本地达标", attentionSuffix: "项需要处理", filterLabel: "筛选任务", filterAll: "全部", filterAttention: "需处理", searchPlaceholder: "搜索本页服务或账号", searchLabel: "搜索本页服务或账号", sortLabel: "任务排序", sortPriority: "需处理优先", sortServer: "默认顺序", sortName: "按服务名称", sortNext: "按下次执行", countTotal: "共 {n} 个任务", countFiltered: " · 已筛选", emptyFilter: "本页没有符合筛选的任务。", emptyFilterHint: "调整筛选或搜索条件，或清除筛选查看本页全部任务。", clearFilters: "清除筛选", pageCount: "本页 {n} 条 / 共 {total} 条", addCheckin: "添加 Bot 签到", addWatch: "添加观看任务", refresh: "刷新结果", refreshing: "刷新中…", scope: "列表沿用上方筛选与分页。执行结果、业务确认和服端核验分别展示。", stale: "部分状态未能刷新，保留上次记录。", retryRefresh: "重新获取", service: "服务 / 任务", identity: "执行身份", result: "确认结果", next: "下次执行", actions: "操作", loading: "正在加载任务…", empty: "当前筛选没有任务。可调整上方筛选，或添加签到 / 观看任务。", paused: "已暂停", noSchedule: "暂无计划", unknown: "未知", pinned: "已固定", run: "运行", running: "运行中", details: "详情", more: "更多", edit: "编辑任务", logs: "查看日志", pause: "暂停计划", enable: "启用计划", blocked: "需处理", historicalSuccess: "上次执行完成", polling: "页面可见时，每 15 秒刷新确认结果与计划", updated: "刷新于", close: "关闭", execution: "执行记录", recordedAt: "记录时间", lastSuccess: "上次执行成功", legacyNote: "当前没有新的结构化执行记录；历史成功时间不代表已确认签到或保号达标。", checkinEvidence: "签到确认与证据", watchEvidence: "观看目标与本地证据", localEvidenceNote: "这些数据是本地执行观测；即使显示本地达标，也尚未获得服端保号核验。", noEvidence: "尚无结构化证据。旧日志、仅完成动作或人工修正的执行结果不会自动视为已确认。", botExcerpt: "Bot 原始回复摘录", assessmentReasons: "判定依据 / 不足原因", businessResult: "业务确认", notRetention: "此任务不使用保号确认", notRetentionDetail: "自定义和抢注任务保留原执行语义，不要求签到或观看保号确认。请在日志中查看它们的实际执行结果。", serverUnverified: "本地观测 · 服端未核验", notificationFailed: "{n} 条通知发送失败", notifications: "通知送达记录", notificationNote: "这里只重发原通知，不重新签到、播放或运行任务；发送成功仅表示通知渠道接受。", noDeliveries: "未获取到该任务的通知记录，不据此判断通知是否送达。", attempts: "尝试", botChannel: "通知 Bot", legacyChannel: "原账号通知渠道", unknownDeliveryError: "通知发送失败，未提供详细原因。", sending: "发送中…", retryNotification: "重发这条通知", retryLimit: "已达到 5 次尝试上限，请检查通知配置。", legacyNoRetry: "旧账号通知渠道不支持手动重发。", retryCooldown: "暂不可重发。服务端限制两次尝试至少间隔 30 秒，状态将在刷新后更新。", confirmRetry: "确认仅重发通知？", confirmRetryNote: "将再次发送这条通知原有内容，不改变任务和保号结果。请确认上一次没有重复送达。", cancel: "取消", confirmSend: "确认重发", done: "完成", failed: "执行失败", completed: "执行完成", noExecution: "暂无执行结果", stopped: "计划未执行", timeOfLastSuccess: "历史成功记录", checkin: "Bot 签到", embywatch: "Emby 观看", custom: "自定义", autoreg: "抢注", statusSending: "正在发送", statusSent: "渠道已接受", statusFailed: "发送失败", retryAccepted: "重发请求已处理，送达状态已更新。", retryUnknown: "重发结果未知，请刷新记录后再决定是否再次重发。", loadResults: "确认结果", loadNotifications: "通知记录", loadSchedules: "运行计划", source: "判定来源", rule: "命中规则", observedAt: "证据时间", messageIds: "消息 ID", target: "目标时长", observed: "本地观测时长", shortfall: "仍缺时长", bytes: "实际拉流", heartbeats: "进度上报成功 / 失败", chunkFailures: "取流失败次数", reason: "结束原因", serverVerification: "服端核验", unverified: "未核验", requiresStream: "要求真实取流", yes: "是", no: "否", needAuth: "TG 会话需要认证", needAccount: "检查关联账号", needCredentials: "检查 API 凭据", pausedReason: "任务或账号已停用", unavailable: "检查账号与任务配置", configuredRule: "自定义匹配规则", botReply: "Bot 回复", callback: "按钮回调", noSource: "无明确确认来源", targetReached: "达到设定时长", episodeLimit: "达到集数上限", noNext: "没有下一集", mediaEnd: "媒体已结束", interrupted: "播放中断", currentOutcome: "未知 / 旧记录", reloadFailed: "刷新失败", stateDispatching: "正在派发", stateInterrupted: "计划已中断",
  },
  en: {
    title: "Task workbench", eyebrow: "EMBY SERVICES", overview: "Today", checkinShort: "Check-in", watchShort: "Watch", confirmedSuffix: "confirmed", metSuffix: "met locally", attentionSuffix: "need attention", filterLabel: "Filter tasks", filterAll: "All", filterAttention: "Attention", searchPlaceholder: "Search this page", searchLabel: "Search this page", sortLabel: "Sort tasks", sortPriority: "Attention first", sortServer: "Default order", sortName: "By service name", sortNext: "By next run", countTotal: "{n} tasks", countFiltered: " · filtered", emptyFilter: "No task on this page matches the filter.", emptyFilterHint: "Adjust the filter or search, or clear them to see the whole page.", clearFilters: "Clear filters", pageCount: "{n} on this page / {total} total", addCheckin: "Add bot check-in", addWatch: "Add watch task", refresh: "Refresh results", refreshing: "Refreshing…", scope: "Uses the filters and pagination above. Execution, business confirmation and server verification are shown separately.", stale: "Some status requests failed. Previous records are retained.", retryRefresh: "Try again", service: "Service / task", identity: "Run identity", result: "Confirmed outcome", next: "Next run", actions: "Actions", loading: "Loading tasks…", empty: "No tasks match this page. Adjust the filters above, or add a check-in / watch task.", paused: "Paused", noSchedule: "No schedule", unknown: "Unknown", pinned: "Pinned", run: "Run", running: "Running", details: "Details", more: "More", edit: "Edit task", logs: "View logs", pause: "Pause schedule", enable: "Enable schedule", blocked: "Needs attention", historicalSuccess: "Last completed", polling: "Results and schedules refresh every 15 seconds while visible", updated: "Updated", close: "Close", execution: "Execution record", recordedAt: "Recorded", lastSuccess: "Last execution success", legacyNote: "No new structured execution record is available. A historical success time does not confirm check-in or account retention.", checkinEvidence: "Check-in confirmation & evidence", watchEvidence: "Watch target & local evidence", localEvidenceNote: "These are local execution observations. A locally met target has not been verified against the server's retention records.", noEvidence: "No structured evidence yet. Legacy logs, completed actions and manually corrected runs are not automatically confirmed.", botExcerpt: "Original bot reply excerpt", assessmentReasons: "Assessment / shortfall reasons", businessResult: "Business confirmation", notRetention: "Retention confirmation does not apply", notRetentionDetail: "Custom and auto-registration tasks keep their original execution semantics. Check-in / watch retention confirmation is not required; view their actual results in the logs.", serverUnverified: "Local observation · server unverified", notificationFailed: "{n} failed notifications", notifications: "Notification delivery", notificationNote: "Resending a notification does not check in, play media or run the task. Sent only means the notification channel accepted it.", noDeliveries: "No delivery records were returned for this task. This does not establish whether a notification was delivered.", attempts: "Attempts", botChannel: "Notification bot", legacyChannel: "Legacy account channel", unknownDeliveryError: "Notification failed without a detailed reason.", sending: "Sending…", retryNotification: "Resend this notification", retryLimit: "The five-attempt limit has been reached. Check notification settings.", legacyNoRetry: "Manual resend is not available for the legacy account channel.", retryCooldown: "Resend is unavailable. The server requires at least 30 seconds between attempts; refresh to update availability.", confirmRetry: "Resend only this notification?", confirmRetryNote: "This sends the original notification again without changing the task or its outcome. Check that a previous attempt was not delivered twice.", cancel: "Cancel", confirmSend: "Confirm resend", done: "Done", failed: "Execution failed", completed: "Execution completed", noExecution: "No execution result", stopped: "Not scheduled", timeOfLastSuccess: "Historical success", checkin: "Bot check-in", embywatch: "Emby watch", custom: "Custom", autoreg: "Auto registration", statusSending: "Sending", statusSent: "Channel accepted", statusFailed: "Delivery failed", retryAccepted: "The resend request was processed and delivery status updated.", retryUnknown: "Resend outcome is unknown. Refresh the record before deciding whether to resend again.", loadResults: "Outcomes", loadNotifications: "Notifications", loadSchedules: "Schedules", source: "Evidence source", rule: "Matched rule", observedAt: "Evidence time", messageIds: "Message IDs", target: "Target duration", observed: "Locally observed", shortfall: "Shortfall", bytes: "Streamed bytes", heartbeats: "Progress reports: succeeded / failed", chunkFailures: "Failed stream chunks", reason: "Stop reason", serverVerification: "Server verification", unverified: "Unverified", requiresStream: "Real streaming required", yes: "Yes", no: "No", needAuth: "Authenticate the TG session", needAccount: "Check linked account", needCredentials: "Check API credentials", pausedReason: "Task or account disabled", unavailable: "Check task and account configuration", configuredRule: "Configured match rule", botReply: "Bot reply", callback: "Button callback", noSource: "No explicit confirmation source", targetReached: "Target duration reached", episodeLimit: "Episode limit reached", noNext: "No next episode", mediaEnd: "Media ended", interrupted: "Playback interrupted", currentOutcome: "Unknown / legacy record", reloadFailed: "Refresh failed", stateDispatching: "Dispatching", stateInterrupted: "Schedule interrupted",
  },
} as const;

type Copy = { [K in keyof (typeof strings)["zh"]]: string };
type FilterValue = "all" | "attention" | "checkin" | "embywatch";
type SortValue = "priority" | "server" | "name" | "next";

const language = computed(() => (locale.value === "en" ? "en" : "zh"));
const copy = computed<Copy>(() => strings[language.value]);
const snapshots: Ref<RetentionItem[]> = ref([]);
const deliveries = ref<RetentionNotification[]>([]);
const schedules = ref<ScheduledJob[]>([]);
const scheduleLoaded = ref(false);
const refreshing = ref(false);
const outcomeError = ref("");
const notificationError = ref("");
const scheduleError = ref("");
const fetchError = computed(() => [outcomeError.value, notificationError.value, scheduleError.value].filter(Boolean).join(" · "));
const updatedAt = ref<string | null>(null);
const retryingId = ref<number | null>(null);
const confirmDeliveryId = ref<number | null>(null);
const retryError = ref("");
const retryMessage = ref("");
const cooldowns = new Map<number, number>();
const drawer = ref<HTMLDialogElement | null>(null);
const notificationsSection = ref<HTMLElement | null>(null);
const selectedId = ref<number | null>(null);
const searchInput = ref<HTMLInputElement | null>(null);
const filter = ref<FilterValue>("all");
const query = ref("");
const sort = ref<SortValue>("priority");
let pollTimer: ReturnType<typeof setTimeout> | undefined;
let disposed = false;
let previousFocus: HTMLElement | null = null;
const request = createLatestRequest({ onStart: () => { refreshing.value = true; }, onFinish: () => { refreshing.value = false; } });
const resend = createLatestRequest({ onFinish: () => { retryingId.value = null; }, onError: error => { retryError.value = retentionError(error, copy.value.retryUnknown); } });

type WorkbenchRow = {
  job: Job;
  retentionKind: boolean;
  retention: RetentionItem | undefined;
  latest: RetentionLatest | null | undefined;
  blocked: RetentionBlocked | null | undefined;
  identity: string;
  identityName: string;
  identityLabel: string;
  target: string;
  kindLabel: string;
  schedule: ScheduledJob | undefined;
  executionLabel: string;
  executionTone: WorkbenchTone;
  businessStatus: RetentionStatus | null;
  businessLabel: string;
  businessTone: WorkbenchTone;
  watchSummary: string;
  failedNotifications: RetentionNotification[];
};

function time(value: string | null | undefined, zone?: string) { return formatRetentionTime(value, language.value, zone); }
function jobKind(job: Job) { return copy.value[job.jobType]; }
/** jobIdentity() owns the prefix; the row shows it as an uppercase eyebrow instead. */
function identityName(value: string) {
  const separator = value.indexOf(" · ");
  return separator >= 0 ? value.slice(separator + 3) : value;
}
function blockedLabel(code: string) {
  if (/disabled|paused/.test(code)) return copy.value.pausedReason;
  if (/session|auth/.test(code)) return copy.value.needAuth;
  if (/credential|api/.test(code)) return copy.value.needCredentials;
  if (/account/.test(code)) return copy.value.needAccount;
  return copy.value.unavailable;
}
function executionState(retention: RetentionItem | undefined): { label: string; tone: WorkbenchTone } {
  const status = retention?.latest?.executionStatus;
  if (status === "running") return { label: copy.value.running, tone: "active" };
  if (status === "failed") return { label: copy.value.failed, tone: "bad" };
  if (status === "success") return { label: copy.value.completed, tone: "neutral" };
  return { label: copy.value.noExecution, tone: "neutral" };
}
function resultSummary(row: WorkbenchRow) {
  const recorded = row.latest?.recordedAt ? time(row.latest.recordedAt) : "";
  return recorded ? `${row.executionLabel} · ${recorded}` : row.executionLabel;
}
const rows = computed<WorkbenchRow[]>(() => {
  const byJob = new Map(snapshots.value.map(item => [item.jobId, item]));
  const bySchedule = new Map(schedules.value.map(item => [item.jobId, item]));
  // Map only: never rewrite the parent-owned page order here; filtering and sorting stay page-local below.
  return props.jobs.map(job => {
    const retentionKind = job.jobType === "checkin" || job.jobType === "embywatch";
    const retention = retentionKind ? byJob.get(job.id) : undefined;
    const status = supportedBusinessStatus(retention);
    const evidence = evidenceRecord(retention?.latest?.evidence);
    const execution = executionState(retention);
    const observed = finiteEvidence(evidence.observedSeconds);
    const target = finiteEvidence(evidence.targetSeconds);
    const identity = jobIdentity(job, props.accounts, language.value);
    return {
      job, retentionKind, retention, latest: retention?.latest, blocked: retention?.blocked,
      identity, identityName: identityName(identity),
      identityLabel: job.jobType === "embywatch" ? "EMBY" : "TELEGRAM",
      target: jobTarget(job, language.value), kindLabel: jobKind(job),
      schedule: bySchedule.get(job.id), executionLabel: execution.label, executionTone: execution.tone,
      businessStatus: status, businessLabel: businessLabel(status, language.value), businessTone: businessTone(status),
      watchSummary: job.jobType === "embywatch" && observed !== null
        ? `${formatRetentionDuration(observed, language.value)}${target !== null ? ' / ' + formatRetentionDuration(target, language.value) : ''}${finiteEvidence(evidence.streamedBytes) !== null ? ' · ' + formatRetentionBytes(evidence.streamedBytes) : ''}` : "",
      failedNotifications: deliveries.value.filter(item => item.jobId === job.id && item.status === "failed"),
    };
  });
});
function needsAttention(row: WorkbenchRow) {
  return Boolean(row.blocked) || row.failedNotifications.length > 0 || row.businessTone === "attention" || row.businessTone === "bad" || row.executionTone === "bad";
}
function nextSortKey(row: WorkbenchRow) {
  const nextRun = row.schedule?.nextRun;
  return typeof nextRun === "string" ? nextRun : "9999-99-99";
}
const checkinRows = computed(() => rows.value.filter(row => row.job.jobType === "checkin"));
const watchRows = computed(() => rows.value.filter(row => row.job.jobType === "embywatch"));
const checkinTotal = computed(() => checkinRows.value.length);
const watchTotal = computed(() => watchRows.value.length);
const checkinConfirmed = computed(() => checkinRows.value.filter(row => row.businessStatus === "confirmed" || row.businessStatus === "already_confirmed").length);
const watchMet = computed(() => watchRows.value.filter(row => row.businessStatus === "met").length);
const attentionCount = computed(() => rows.value.filter(needsAttention).length);
const tabs = computed<Array<{ value: FilterValue; label: string; count: number }>>(() => [
  { value: "all", label: copy.value.filterAll, count: rows.value.length },
  { value: "attention", label: copy.value.filterAttention, count: attentionCount.value },
  { value: "checkin", label: copy.value.checkin, count: checkinTotal.value },
  { value: "embywatch", label: copy.value.embywatch, count: watchTotal.value },
]);
const filtered = computed(() => filter.value !== "all" || query.value.trim() !== "");
/** Page-local view only: the parent still owns the server-side query, paging and its own ordering. */
const visibleRows = computed<WorkbenchRow[]>(() => {
  const needle = query.value.trim().toLowerCase();
  const matched = rows.value.filter(row => {
    if (filter.value === "attention" && !needsAttention(row)) return false;
    if (filter.value === "checkin" && row.job.jobType !== "checkin") return false;
    if (filter.value === "embywatch" && row.job.jobType !== "embywatch") return false;
    if (!needle) return true;
    return [row.job.name, row.identity, row.target, row.kindLabel].join(" ").toLowerCase().includes(needle);
  });
  if (sort.value === "server") return matched;
  const indexed = matched.map((row, index) => ({ row, index }));
  indexed.sort((left, right) => {
    if (sort.value === "name") return left.row.job.name.localeCompare(right.row.job.name, language.value === "zh" ? "zh-CN" : "en");
    if (sort.value === "next") return nextSortKey(left.row).localeCompare(nextSortKey(right.row));
    const priority = Number(needsAttention(right.row)) - Number(needsAttention(left.row));
    return priority !== 0 ? priority : left.index - right.index;
  });
  return indexed.map(entry => entry.row);
});
function isFilterValue(value: string): value is FilterValue {
  return value === "all" || value === "attention" || value === "checkin" || value === "embywatch";
}
function isSortValue(value: string): value is SortValue {
  return value === "priority" || value === "server" || value === "name" || value === "next";
}
function setFilter(value: FilterValue) { filter.value = value; }
function showAttention() { filter.value = "attention"; }
function onSortChange(event: Event) {
  const value = (event.target as HTMLSelectElement | null)?.value ?? "";
  if (isSortValue(value)) sort.value = value;
}
function clearFilters() {
  if (isFilterValue("all")) filter.value = "all";
  query.value = "";
  sort.value = "priority";
}
const selectedRow = computed(() => rows.value.find(row => row.job.id === selectedId.value));
const selectedDeliveries = computed(() => deliveries.value.filter(item => item.jobId === selectedId.value).slice().sort((a, b) => b.id - a.id).slice(0, 6));
const selectedEvidence = computed(() => evidenceRecord(selectedRow.value?.latest?.evidence));
const evidenceExcerpt = computed(() => safeRetentionText(selectedEvidence.value.excerpt, 2000));
const evidenceReasons = computed(() => {
  const reasons = selectedEvidence.value.reasons;
  return Array.isArray(reasons) ? reasons.map(value => safeRetentionText(value, 300)).filter(Boolean).slice(0, 12) : [];
});
const evidenceRows = computed(() => {
  const evidence = selectedEvidence.value;
  if (!Object.keys(evidence).length) return [];
  const facts: Array<{ label: string; value: string }> = [];
  const add = (label: string, value: string) => { facts.push({ label, value }); };
  if (selectedRow.value?.job.jobType === "checkin") {
    const sources: Record<string, string> = { configured_rule: copy.value.configuredRule, bot_reply: copy.value.botReply, callback: copy.value.callback, none: copy.value.noSource };
    add(copy.value.source, typeof evidence.source === "string" ? sources[evidence.source] || safeRetentionText(evidence.source) : copy.value.noSource);
    if (typeof evidence.matchedRule === "string") add(copy.value.rule, safeRetentionText(evidence.matchedRule));
    add(copy.value.observedAt, typeof evidence.observedAt === "string" ? time(evidence.observedAt) : "—");
    if (Array.isArray(evidence.messageIds)) add(copy.value.messageIds, evidence.messageIds.filter(id => typeof id === "number" && Number.isSafeInteger(id)).join(", ") || "—");
  } else {
    add(copy.value.target, formatRetentionDuration(evidence.targetSeconds, language.value));
    add(copy.value.observed, formatRetentionDuration(evidence.observedSeconds, language.value));
    add(copy.value.shortfall, formatRetentionDuration(evidence.shortfallSeconds, language.value));
    add(copy.value.bytes, formatRetentionBytes(evidence.streamedBytes));
    const stats = evidenceRecord(evidence.stats);
    const succeeded = finiteEvidence(stats.progressReportsSucceeded);
    const failed = finiteEvidence(stats.progressReportsFailed);
    add(copy.value.heartbeats, `${succeeded ?? '—'} / ${failed ?? '—'}`);
    add(copy.value.chunkFailures, String(finiteEvidence(stats.streamChunksFailed) ?? "—"));
    const stopReasons: Record<string, string> = { target_reached: copy.value.targetReached, episode_limit: copy.value.episodeLimit, no_next_episode: copy.value.noNext, media_end: copy.value.mediaEnd, interrupted: copy.value.interrupted, unknown: copy.value.unknown };
    add(copy.value.reason, typeof evidence.stopReason === "string" ? stopReasons[evidence.stopReason] || safeRetentionText(evidence.stopReason) : copy.value.unknown);
    add(copy.value.requiresStream, typeof evidence.realWatchRequired === "boolean" ? evidence.realWatchRequired ? copy.value.yes : copy.value.no : copy.value.unknown);
    add(copy.value.serverVerification, copy.value.unverified);
  }
  return facts;
});
function scheduleLabel(item: ScheduledJob) {
  if (item.state === "dispatching") return copy.value.stateDispatching;
  if (item.state === "interrupted") return copy.value.stateInterrupted;
  return time(item.nextRun, item.timezone);
}
function schedulePoll() {
  if (pollTimer) clearTimeout(pollTimer);
  if (!disposed && !document.hidden) pollTimer = setTimeout(() => void refresh(true), 15_000);
}
async function refresh(background = false) {
  if (disposed || document.hidden) return;
  if (pollTimer) clearTimeout(pollTimer);
  try {
    await request.run(async ({ signal, commit }) => {
      const [outcomes, notifications, plans] = await Promise.allSettled([
        retentionApi.get(signal), retentionApi.notifications(signal), schedulesApi.list(signal),
      ]);
      commit(() => {
        if (outcomes.status === "fulfilled") { snapshots.value = outcomes.value.items; outcomeError.value = ""; }
        else outcomeError.value = `${copy.value.loadResults}: ${retentionError(outcomes.reason, copy.value.reloadFailed)}`;
        if (notifications.status === "fulfilled") { deliveries.value = notifications.value.items; notificationError.value = ""; }
        else notificationError.value = `${copy.value.loadNotifications}: ${retentionError(notifications.reason, copy.value.reloadFailed)}`;
        if (plans.status === "fulfilled") { schedules.value = plans.value; scheduleLoaded.value = true; scheduleError.value = ""; }
        else scheduleError.value = `${copy.value.loadSchedules}: ${retentionError(plans.reason, copy.value.reloadFailed)}`;
        if ([outcomes.status, notifications.status, plans.status].includes("fulfilled")) updatedAt.value = new Date().toISOString();
      });
    }, { ifIdle: background });
  } finally { schedulePoll(); }
}
function visibilityChanged() {
  if (document.hidden) { if (pollTimer) clearTimeout(pollTimer); request.cancel(); }
  else void refresh(false);
}
async function openDrawer(jobId: number, focusNotifications = false) {
  previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  selectedId.value = jobId;
  confirmDeliveryId.value = null;
  retryError.value = ""; retryMessage.value = "";
  await nextTick();
  if (disposed || !selectedRow.value) return;
  if (!drawer.value?.open) drawer.value?.showModal();
  if (focusNotifications) notificationsSection.value?.scrollIntoView({ block: "start" });
}
function closeDrawer() { drawer.value?.close(); }
function editSelected() {
  const job = selectedRow.value?.job;
  if (!job) return;
  emit("edit", job);
  closeDrawer();
}
function logsSelected() {
  const job = selectedRow.value?.job;
  if (!job) return;
  emit("logs", job.id);
  closeDrawer();
}
function onDrawerClosed() {
  selectedId.value = null; confirmDeliveryId.value = null;
  if (previousFocus?.isConnected) previousFocus.focus();
  previousFocus = null;
}
function onBackdrop(event: MouseEvent) { if (event.target === drawer.value) closeDrawer(); }
function menuAction(event: MouseEvent, action: "edit" | "logs" | "toggle", job: Job) {
  (event.target as HTMLElement | null)?.closest("details")?.removeAttribute("open");
  if (action === "logs") emit("logs", job.id);
  else if (action === "edit") emit("edit", job);
  else emit("toggle", job);
}
function deliveryStatus(status: RetentionNotification["status"]) {
  return status === "sent" ? copy.value.statusSent : status === "sending" ? copy.value.statusSending : copy.value.statusFailed;
}
function canRetry(delivery: RetentionNotification) {
  return delivery.status === "failed" && delivery.channel === "bot" && delivery.canRetry && delivery.attempts < 5 && retryingId.value === null && Date.now() >= (cooldowns.get(delivery.id) ?? 0);
}
function prepareRetry(delivery: RetentionNotification) {
  if (!canRetry(delivery)) return;
  confirmDeliveryId.value = delivery.id; retryError.value = ""; retryMessage.value = "";
}
async function retryDelivery(delivery: RetentionNotification) {
  if (confirmDeliveryId.value !== delivery.id || !canRetry(delivery)) return;
  cooldowns.set(delivery.id, Date.now() + 30_000);
  retryingId.value = delivery.id;
  confirmDeliveryId.value = null;
  retryError.value = ""; retryMessage.value = "";
  await resend.run(async ({ signal, commit }) => {
    const updated = await retentionApi.retryNotification(delivery.id, signal);
    commit(() => {
      deliveries.value = deliveries.value.map(item => item.id === updated.id ? updated : item);
      retryMessage.value = copy.value.retryAccepted;
    });
  });
  if (!disposed) void refresh(false);
}
function onKeydown(event: KeyboardEvent) {
  if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
  const target = event.target instanceof HTMLElement ? event.target : null;
  if (target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
  if (drawer.value?.open) return;
  event.preventDefault();
  searchInput.value?.focus();
}
watch(() => props.jobs.map(job => job.id).join(","), () => {
  if (selectedId.value !== null && !props.jobs.some(job => job.id === selectedId.value)) closeDrawer();
});
onMounted(() => {
  document.addEventListener("visibilitychange", visibilityChanged);
  document.addEventListener("keydown", onKeydown);
  void refresh(false);
});
onUnmounted(() => {
  disposed = true;
  if (pollTimer) clearTimeout(pollTimer);
  document.removeEventListener("visibilitychange", visibilityChanged);
  document.removeEventListener("keydown", onKeydown);
  request.dispose(); resend.dispose();
  drawer.value?.close();
});
defineExpose({ refresh });
</script>

<style scoped>
.wb{
  --wb-ink:#16181d;--wb-muted:#6b7280;--wb-soft:#8b93a1;--wb-line:#e8eaee;--wb-hair:#f1f3f6;
  --wb-surface:#fff;--wb-page:#f5f6f8;--wb-navy:#16213e;--wb-navy-hover:#101a30;--wb-link:#2f5a8c;
  --wb-green:#2d6c51;--wb-green-bg:#edf6f0;--wb-amber:#99601d;--wb-amber-bg:#fcf5e8;
  --wb-red:#aa4545;--wb-red-bg:#fcf0ef;
  color:var(--wb-ink);min-width:0;
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
  font-size:14px;line-height:1.55;font-variant-numeric:tabular-nums;
}
.wb *,.wb *:before,.wb *:after{box-sizing:border-box}
.wb-head{display:flex;align-items:flex-start;justify-content:space-between;gap:20px;margin:0 0 20px}
.wb-head-copy{min-width:0}
.wb-eyebrow{margin:0 0 5px;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#7f8996;font-weight:500}
.wb-heading{margin:0 0 7px;font-size:26px;line-height:1.25;letter-spacing:-.6px;font-weight:650;color:var(--wb-ink)}
.wb-subtitle{margin:0;font-size:13px;line-height:1.65;color:var(--wb-muted);max-width:68ch}
.wb-head-actions{display:flex;align-items:center;gap:9px;padding-top:11px;flex-shrink:0}
.wb-btn{
  display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:36px;padding:7px 13px;
  border:1px solid #d8dfe8;border-radius:8px;background:var(--wb-surface);color:#35465b;
  font-family:inherit;font-size:13px;font-weight:500;line-height:1.3;white-space:nowrap;cursor:pointer;
  transition:background .12s ease,border-color .12s ease,color .12s ease;
}
.wb-btn:hover:not(:disabled){background:#f3f6fa;border-color:#bac7d7}
.wb-btn:disabled{opacity:.5;cursor:default}
.wb-btn-primary{background:var(--wb-navy);border-color:var(--wb-navy);color:#fff}
.wb-btn-primary:hover:not(:disabled){background:var(--wb-navy-hover);border-color:var(--wb-navy-hover);color:#fff}
.wb-btn-quiet{background:transparent;border-color:transparent;color:#5b6675}
.wb-btn-quiet:hover:not(:disabled){background:#edf1f5;border-color:transparent}
.wb-btn-small{min-height:30px;padding:4px 10px;font-size:12px;border-radius:6px}
.wb-btn:focus-visible,.wb-task:focus-visible,.wb-action:focus-visible,.wb-more-trigger:focus-visible,.wb-more-menu button:focus-visible,.wb-tab:focus-visible,.wb-summary-attention:focus-visible,.wb-link-btn:focus-visible,.wb-note-link:focus-visible,.wb-note-error-link:focus-visible,.wb-icon-btn:focus-visible,.wb-search-input:focus-visible,.wb-sort:focus-visible{outline:2px solid #6485ad;outline-offset:2px}
.wb-icon-btn{display:inline-grid;place-items:center;width:32px;height:32px;padding:0;border:1px solid transparent;border-radius:6px;background:transparent;color:#778294;cursor:pointer}
.wb-icon-btn:hover{background:#edf1f6;color:var(--wb-navy)}
.wb-icon-btn svg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
.wb-alert{
  display:flex;align-items:center;justify-content:space-between;gap:12px;margin:0 0 14px;padding:10px 12px;
  border:1px solid #e6dfcb;border-radius:8px;background:#fdfaf1;color:#7a5c2a;font-size:12px;line-height:1.6;
  overflow-wrap:anywhere;
}
.wb-alert-error{border-color:#eccdca;background:#fdf5f4;color:#8b4038}
.wb-alert-inline{margin:12px 0 0}
.wb-link-btn{padding:0;border:0;background:none;color:var(--wb-link);font-family:inherit;font-size:12px;text-decoration:underline;text-underline-offset:3px;cursor:pointer}
.wb-link-btn:disabled{opacity:.5;cursor:default}
.wb-summary{
  display:flex;align-items:center;gap:20px;flex-wrap:wrap;margin:0 0 18px;padding:13px 0 16px;
  border-bottom:1px solid var(--wb-line);font-size:12px;color:#788291;
}
.wb-summary-label{font-size:12px;color:#788291}
.wb-summary-stat strong{color:#304257;font-size:13px;font-weight:600}
.wb-summary-sep{width:1px;height:13px;background:#e2e6ee}
.wb-summary-attention{
  display:inline-flex;align-items:center;gap:6px;padding:0;border:0;background:transparent;
  font-family:inherit;font-size:12px;color:var(--wb-amber);cursor:pointer;
}
.wb-summary-attention strong{font-size:13px;font-weight:600;color:var(--wb-amber)}
.wb-summary-attention:hover{color:#7d4d13}
.wb-att-dot{width:6px;height:6px;border-radius:50%;background:#b78340;flex:none}
.wb-toolbar{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;margin-bottom:14px}
.wb-tabs{display:inline-flex;align-items:center;gap:2px;padding:3px;border-radius:8px;background:#eef1f5}
.wb-tab{
  display:inline-flex;align-items:center;gap:7px;min-height:32px;padding:6px 11px;border:0;border-radius:6px;
  background:transparent;color:#728093;font-family:inherit;font-size:12px;line-height:1.3;white-space:nowrap;cursor:pointer;
}
.wb-tab:hover{color:var(--wb-navy)}
.wb-tab.is-active{background:#fff;color:var(--wb-navy);font-weight:600;box-shadow:0 1px 3px rgba(25,43,66,.07)}
.wb-tab-count{font-size:10px;color:#8795a8}
.wb-tab.is-active .wb-tab-count{color:#5e7492}
.wb-toolbar-right{display:flex;align-items:center;gap:9px;margin-left:auto;flex-wrap:wrap}
.wb-search{position:relative;display:block}
.wb-search-icon{position:absolute;left:10px;top:50%;transform:translateY(-50%);width:15px;height:15px;color:#8d97a5;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round;pointer-events:none}
.wb-search-input{
  width:242px;height:36px;padding:8px 32px 8px 33px;border:1px solid #dce2e9;border-radius:8px;background:#fff;
  font-family:inherit;font-size:12px;color:#334155;
}
.wb-search-input::-webkit-search-cancel-button{display:none}
.wb-search-input::placeholder{color:#9ba3ae}
.wb-kbd{
  position:absolute;right:8px;top:50%;transform:translateY(-50%);padding:1px 5px;border:1px solid #e4e8ee;border-radius:4px;
  font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:10px;line-height:15px;color:#a3abb6;background:#fbfcfd;
}
.wb-sort{
  max-width:132px;height:36px;padding:0 4px;border:0;background:transparent;color:#7c8796;
  font-family:inherit;font-size:12px;line-height:1.3;cursor:pointer;
}
.wb-panel{background:var(--wb-surface);border:1px solid var(--wb-line);border-radius:10px}
.wb-table{width:100%;border-collapse:collapse;table-layout:fixed}
.wb-col-task{width:27%}
.wb-col-identity{width:15%}
.wb-col-result{width:auto}
.wb-col-next{width:14%}
.wb-col-actions{width:138px}
.wb-thead th:first-child{border-top-left-radius:9px}
.wb-thead th:last-child{border-top-right-radius:9px}
.wb-thead th{
  padding:12px 14px;border-bottom:1px solid var(--wb-line);background:#fafbfc;
  font-size:11px;font-weight:500;letter-spacing:.02em;color:#8290a2;text-align:left;white-space:nowrap;
}
.wb-cell{padding:18px 14px;border-bottom:1px solid var(--wb-hair);vertical-align:top;font-size:13px;overflow-wrap:anywhere}
.wb-row:last-child .wb-cell{border-bottom:0}
.wb-row-empty .wb-empty{border-bottom:0}
.wb-row:hover .wb-cell{background:#fcfdfe}
.wb-task{
  display:inline;padding:0;border:0;background:none;color:#23364e;
  font-family:inherit;font-size:13px;font-weight:600;line-height:1.45;text-align:left;overflow-wrap:anywhere;cursor:pointer;
}
.wb-task:hover{color:#597ba4;text-decoration:underline;text-underline-offset:3px}
.wb-sublines{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:5px;font-size:11px;line-height:1.6;color:#8590a0}
.wb-chip{
  flex:none;padding:0 4px;border:1px solid #e0e5ec;border-radius:4px;background:#fbfcfd;
  font-size:10px;line-height:17px;color:#8490a0;white-space:nowrap;
}
.wb-chip-muted{color:#98a2ae}
.wb-mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;line-height:1.6;color:#8590a0;overflow-wrap:anywhere}
.wb-cell-identity{line-height:1.5}
.wb-id-kind{display:block;margin-bottom:2px;font-size:10px;letter-spacing:.04em;text-transform:uppercase;color:#9ba4b0}
.wb-id-name{display:block;font-size:12px;color:#536277;overflow-wrap:anywhere}
.wb-pill{
  display:inline-flex;align-items:center;gap:5px;padding:2px 7px;border-radius:6px;background:#f1f3f6;
  font-size:11px;font-weight:500;line-height:19px;color:#788598;white-space:nowrap;
}
.wb-dot{width:4px;height:4px;border-radius:50%;background:currentColor;flex:none}
.wb-pill.is-good{color:var(--wb-green);background:var(--wb-green-bg)}
.wb-pill.is-attention{color:var(--wb-amber);background:var(--wb-amber-bg)}
.wb-pill.is-bad{color:var(--wb-red);background:var(--wb-red-bg)}
.wb-pill.is-active{color:#315d87;background:#edf2f8}
.wb-pill.is-neutral{color:#788598;background:#f1f3f6}
.wb-note{margin:5px 0 0;font-size:11px;line-height:1.55;color:#7e8998;overflow-wrap:anywhere}
.wb-note-link{
  display:block;margin-top:5px;padding:0;border:0;background:none;color:#94632d;
  font-family:inherit;font-size:11px;line-height:1.55;text-align:left;text-decoration:underline;text-underline-offset:3px;cursor:pointer;
}
.wb-note-error{margin:5px 0 0;display:flex;align-items:center;gap:7px;flex-wrap:wrap;font-size:11px;line-height:1.55;color:var(--wb-red)}
.wb-note-error-link{
  padding:0;border:0;background:none;color:var(--wb-red);font-family:inherit;font-size:11px;
  text-decoration:underline;text-underline-offset:3px;cursor:pointer;
}
.wb-cell-next{line-height:1.5;font-size:12px}
.wb-next-main{display:block;color:#526175;overflow-wrap:anywhere}
.wb-next-note{display:block;margin-top:4px;font-size:11px;color:#949daa;overflow-wrap:anywhere}
.wb-actions{display:flex;align-items:center;gap:2px;white-space:nowrap}
.wb-action{
  min-height:30px;padding:3px 7px;border:0;border-radius:6px;background:none;color:#506985;
  font-family:inherit;font-size:12px;line-height:1.3;cursor:pointer;
}
.wb-action:hover:not(:disabled){background:#eff3f8;color:var(--wb-navy)}
.wb-action:disabled{opacity:.45;cursor:default}
.wb-action-strong{color:var(--wb-navy);font-weight:550}
.wb-more{position:relative}
.wb-more-trigger{list-style:none;display:inline-flex;align-items:center;justify-content:center;min-width:26px;letter-spacing:1px}
.wb-more-trigger::-webkit-details-marker{display:none}
.wb-more-menu{
  position:absolute;right:0;top:calc(100% + 4px);z-index:20;min-width:152px;padding:4px;
  border:1px solid var(--wb-line);border-radius:8px;background:#fff;box-shadow:0 10px 28px rgba(18,31,49,.12);
}
.wb-more-menu button{
  display:block;width:100%;padding:8px 10px;border:0;border-radius:5px;background:none;color:#23364e;
  font-family:inherit;font-size:12px;line-height:1.4;text-align:left;white-space:nowrap;cursor:pointer;
}
.wb-more-menu button:hover{background:#eff3f8}
.wb-empty{padding:44px 20px;text-align:center;color:var(--wb-muted)}
.wb-empty-title{margin:0;font-size:13px;font-weight:500;line-height:1.6;color:#526175}
.wb-empty-hint{margin:5px 0 14px;font-size:12px;line-height:1.6;color:#8b93a1}
.wb-foot{
  display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;
  padding:12px 18px;border-top:1px solid var(--wb-line);font-size:11px;color:#8793a3;
}
.wb-poll{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-top:10px;font-size:11px;line-height:1.6;color:#98a3b1}
.wb-sheet{
  position:fixed;inset:0 0 0 auto;margin:0;width:min(620px,100vw);height:100dvh;max-width:100vw;max-height:100dvh;
  padding:0;border:0;border-left:1px solid var(--wb-line);background:#fff;color:var(--wb-ink);
  box-shadow:-16px 0 44px rgba(16,26,42,.14);overflow:hidden;
}
.wb-sheet[open]{display:flex;flex-direction:column}
.wb-sheet::backdrop{background:rgba(16,26,42,.4)}
.wb-sheet-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:22px 24px 18px;border-bottom:1px solid var(--wb-line);flex-shrink:0}
.wb-sheet-head-copy{min-width:0}
.wb-sheet-head h3{margin:2px 0 6px;font-size:20px;line-height:1.35;font-weight:650;letter-spacing:-.3px;overflow-wrap:anywhere}
.wb-sheet-head p{margin:0;font-size:12px;line-height:1.6;color:var(--wb-muted);overflow-wrap:anywhere}
.wb-sheet-body{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;padding:0 24px 24px}
.wb-section{padding:20px 0;border-bottom:1px solid var(--wb-line)}
.wb-section:last-child{border-bottom:0}
.wb-section-title{margin:0 0 12px;font-size:13px;font-weight:650;color:#23364e}
.wb-def{display:grid;grid-template-columns:150px minmax(0,1fr);gap:9px 14px;margin:12px 0 0;font-size:12px;line-height:1.65}
.wb-def dt{color:var(--wb-muted)}
.wb-def dd{margin:0;color:#33404f;overflow-wrap:anywhere}
.wb-blocked{margin-top:14px;padding:12px;border-left:3px solid #bd9658;border-radius:6px;background:#fbf8f0;font-size:12px;line-height:1.7}
.wb-blocked strong{color:#7b5a22}
.wb-blocked p{margin:5px 0;color:#6b5a3d;overflow-wrap:anywhere}
.wb-quote{margin:14px 0 0;padding:12px 14px;border-left:3px solid #c9d4e2;border-radius:6px;background:#f5f7fa;font-size:12px;line-height:1.8}
.wb-quote small{font-size:10px;letter-spacing:.04em;text-transform:uppercase;color:#8b93a1}
.wb-quote p{margin:6px 0 0;white-space:pre-wrap;overflow-wrap:anywhere;color:#3d4a5a}
.wb-reasons{margin-top:14px;font-size:12px;line-height:1.8;color:var(--wb-muted)}
.wb-reasons summary{cursor:pointer}
.wb-reasons ul{margin:8px 0 0;padding-left:18px}
.wb-delivery{margin-top:10px;padding:12px;border:1px solid var(--wb-line);border-radius:8px;font-size:12px}
.wb-delivery-head{display:flex;align-items:center;justify-content:space-between;gap:10px;line-height:1.6}
.wb-delivery-head strong{font-weight:600;color:#33404f}
.wb-delivery-head small{font-size:10px;color:var(--wb-muted)}
.wb-delivery-error{margin:7px 0 10px;font-size:12px;line-height:1.65;color:var(--wb-red);overflow-wrap:anywhere}
.wb-confirm{margin-top:11px;padding:11px;border:1px solid #dfe6ef;border-radius:8px;background:#f4f7fb;line-height:1.7}
.wb-confirm>p{margin:6px 0 10px;font-size:11px;color:var(--wb-muted)}
.wb-confirm>div{display:flex;justify-content:flex-end;gap:8px}
.wb-sheet-foot{
  display:flex;justify-content:flex-end;gap:8px;flex-shrink:0;
  padding:14px 24px max(14px,env(safe-area-inset-bottom));border-top:1px solid var(--wb-line);background:#fff;
}
@media (max-width:1080px){
  .wb-col-task{width:26%}
  .wb-col-identity{width:16%}
  .wb-col-result{width:auto}
  .wb-col-next{width:15%}
  .wb-col-actions{width:124px}
  .wb-thead th,.wb-cell{padding-left:11px;padding-right:11px}
  .wb-search-input{width:200px}
}
@media (max-width:820px){
  .wb-heading{font-size:23px}
  .wb-search-input{width:180px}
  .wb-sort{max-width:112px}
}
@media (max-width:660px){
  .wb-head{display:block;margin-bottom:16px}
  .wb-subtitle{max-width:none}
  .wb-head-actions{display:flex;gap:9px;padding-top:16px}
  .wb-head-actions .wb-btn{flex:1;min-height:40px}
  .wb-summary{gap:0;justify-content:space-between;row-gap:8px;padding:14px 0 15px;margin-bottom:15px}
  .wb-summary-label{width:100%;font-size:11px}
  .wb-summary-sep{display:none}
  .wb-summary-stat,.wb-summary-attention{font-size:11px}
  .wb-summary-stat strong,.wb-summary-attention strong{font-size:12px}
  .wb-toolbar{gap:12px;margin-bottom:13px}
  .wb-tabs{width:100%;justify-content:space-between;padding:3px}
  .wb-tab{flex:1;justify-content:center;padding:7px 6px;gap:5px;font-size:11px}
  .wb-tab-count{font-size:9px}
  .wb-toolbar-right{width:100%;margin-left:0;gap:8px}
  .wb-search{flex:1;min-width:0}
  .wb-search-input{width:100%;height:37px;font-size:12px}
  .wb-sort{max-width:110px;font-size:11px}
  .wb-btn-quiet{min-height:37px;padding:6px 9px;font-size:11px;border:1px solid #dce2e9;color:#5b6675}
  .wb-panel{border:0;border-radius:0;background:transparent;overflow:visible}
  .wb-thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
  .wb-table,.wb-table tbody,.wb-row,.wb-cell{display:block;width:100%}
  .wb-table{table-layout:auto}
  .wb-row{
    display:grid;grid-template-columns:minmax(0,1fr) auto;gap:9px 10px;
    margin-bottom:10px;padding:15px;border:1px solid var(--wb-line);border-radius:12px;background:#fff;
  }
  .wb-row:hover .wb-cell{background:transparent}
  .wb-cell{padding:0;border:0}
  .wb-cell-task{grid-column:1/-1}
  .wb-task{font-size:14px}
  .wb-cell-identity{grid-column:1/-1;display:flex;align-items:baseline;gap:7px;flex-wrap:wrap}
  .wb-id-kind{margin:0}
  .wb-cell-result{grid-column:1/-1;padding-top:2px}
  .wb-cell-next{align-self:center}
  .wb-next-main{font-size:12px}
  .wb-cell-actions{align-self:center;justify-self:end}
  .wb-actions{gap:0}
  .wb-action{min-height:34px;padding:4px 7px;font-size:11px}
  .wb-empty{padding:34px 16px;border:1px solid var(--wb-line);border-radius:12px;background:#fff}
  .wb-foot{border-top:0;padding:4px 2px 0;font-size:10px}
  .wb-poll{flex-direction:column;align-items:flex-start;gap:3px;font-size:10px}
  .wb-sheet{width:100vw;border-left:0}
  .wb-sheet-head{padding:20px 16px 16px}
  .wb-sheet-head h3{font-size:19px}
  .wb-sheet-body{padding:0 16px 20px}
  .wb-sheet-foot{padding-left:16px;padding-right:16px}
  .wb-sheet-foot .wb-btn{min-height:42px;flex:1}
  .wb-def{grid-template-columns:122px minmax(0,1fr);gap:8px 12px}
}
@media (max-width:380px){
  .wb-summary{gap:6px}
  .wb-summary-label{width:auto}
  .wb-def{grid-template-columns:104px minmax(0,1fr)}
}
@media (prefers-reduced-motion:reduce){
  .wb *,.wb *:before,.wb *:after{transition:none!important;animation:none!important}
}
</style>
