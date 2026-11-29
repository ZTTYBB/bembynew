import { TelegramClient, Api, Logger, utils } from 'telegram';
import { db } from '../db/database';
import { LogLevel } from 'telegram/extensions/Logger';
import { StringSession } from 'telegram/sessions';
import type { TgProxy } from '../types';
import type { TgDeviceParams } from '../auth/tgAuth';
import { NewMessage, NewMessageEvent, Raw } from 'telegram/events';
import {
  cfFailureFallback,
  cfNoCandidatesMessage,
  cfNoteFailure,
  cfRefusedFor,
  loadCheckinUrl,
  newCfRunState,
  type CfRunState,
} from './cloudflare';
import { openableButtonUrl, webButtonOf, type WebButton } from '../tg/miniApp';
import { parseTgReturnLink } from './custom';
import { escapeHtml, safeHref } from '../tg/htmlEscape';
import { cfProxyCandidatesFor, rememberCfProxy } from '../tg/proxyProviders';
import { CONNECT_TIMEOUT_MS, settleQuietly, withTimeout } from '../util/timeout';

export type CheckinEvidence = {
  status: 'confirmed' | 'already_confirmed' | 'unconfirmed' | 'failed';
  source: 'configured_rule' | 'bot_reply' | 'callback' | 'none';
  reason: string;
  observedAt: string;
  messageIds?: number[];
  matchedRule?: string;
  excerpt?: string;
};

export type CheckinAttemptLog = {
  confirmation?: CheckinEvidence;
  attempt: number;
  commandSent: string;
  hasMedia: boolean;
  commandResponseHtml: string;
  commandResponseImages?: string[];
  availableButtons: string[][];
  buttonClicked?: string;
  callbackAnswer?: string;
  /** The clicked button came from the bot's pinned message, not from the reply. */
  pinnedButton?: boolean;
  buttonResponseHtml?: string;
  buttonResponseHasMedia?: boolean;
  buttonResponseImage?: string;
  buttonResponseButtons?: string[][];
  /** Set when {aiBtn} was used; records how long the AI took to pick a button */
  aiDurationMs?: number;
  /** The exact prompt text sent to the AI */
  aiPrompt?: string;
  /** The raw response text returned by the AI */
  aiResponse?: string;
  /** Failed AI responses from earlier attempts, when the first attempt(s) didn't match any button */
  aiRetries?: string[];
  error?: string;
  // Dev timing fields
  connectMs?: number;
  replyLatencyMs?: number;
  buttonClickMs?: number;
  buttonResponseMs?: number;
  /** Whether the button response came via a message edit or a new message */
  buttonResponseSource?: 'edit' | 'new_message';
  totalMs?: number;
  replyTimeoutMs?: number;
  errorName?: string;
  /** Host of the Cloudflare-gated checkin URL that was opened (full URL is sensitive). */
  cfHost?: string;
  /** A Cloudflare "I am not a bot" challenge was encountered on that URL. */
  cfChallenged?: boolean;
  /** The challenge was cleared (or the page loaded with none). */
  cfPassed?: boolean;
  /** The page was opened as a Telegram Mini App (WebView button). */
  cfMiniApp?: boolean;
  /** Telegram returned a signed Mini App URL (the app loads logged in). */
  cfMiniAppSigned?: boolean;
  /** Label of the checkin control pressed inside the Mini App page. */
  cfMiniAppAction?: string;
  /** The bot never replied; a standing Mini App button from the chat was opened. */
  cfFromHistory?: boolean;
  /** Proxy whose exit IP the challenge was cleared through. */
  cfProxy?: string;
  /**
   * Which browser build ran this step: "keyed" is the licensed build, "free" the
   * unlicensed fallback used when no licence seat was available. The free build is older
   * and passes fewer challenges, so a run that quietly fell back is worth seeing.
   */
  cfBuild?: "keyed" | "free";
  /** How many exits were tried before the page loaded. */
  cfAttempts?: number;
};

export class CheckinError extends Error {
  constructor(message: string, public readonly log: CheckinAttemptLog) {
    super(message);
    this.name = 'CheckinError';
  }
}

// Carries partial messages when timeout fires before a buttons-message arrives
class BotReplyTimeoutError extends Error {
  constructor(ms: number, public readonly partial: Api.Message[]) {
    super(`Timed out after ${ms}ms waiting for bot reply`);
    this.name = 'BotReplyTimeoutError';
  }
}

/** Regex to match bot messages indicating checkin was already performed today. */
export const ALREADY_CHECKED_IN_RE =
  /今日已签|已签到|您今天已|重复签到|今日已打卡|已经签到|签到过了|今天已经|您今日已|already checked in|already signed|already checked-in/i;

/** Regex for command-only bots whose reply immediately reports check-in completion. */
export const DIRECT_CHECKIN_SUCCESS_RE =
  /(?:^|[\s🎉✅💎✨🎊>：:])(?:签到成功|打卡成功|出席率\s*成功)|(?:checkin|check-in|sign[- ]?in)\s*succeeded/i;

const DIRECT_CHECKIN_NEGATIVE_RE =
  /(?:签到|打卡|操作|校验|验证|请求)失败|请先|请点击|点击.{0,15}(?:按钮|签到|打卡|验证)|点击下方|即可签到|未签到|尚未签到|\bfailed\b/i;

export function matchesDirectCheckinText(
  text: string,
  options: { cfChallenge?: boolean; successContains?: string; failContains?: string } = {},
): 'fail' | 'already' | 'success_contains' | 'direct_success' | null {
  if (!text) return null;
  if (options.failContains && text.includes(options.failContains)) return 'fail';
  if (ALREADY_CHECKED_IN_RE.test(text)) return 'already';
  if (options.cfChallenge) return null;
  if (options.successContains && text.includes(options.successContains)) return 'success_contains';
  if (!DIRECT_CHECKIN_NEGATIVE_RE.test(text) && DIRECT_CHECKIN_SUCCESS_RE.test(text)) {
    return 'direct_success';
  }
  return null;
}

export type CheckinEvidenceObservation = {
  text: string;
  source: 'bot_reply' | 'callback' | 'none';
  messageIds?: number[];
};

type CheckinEvidenceOptions = {
  cfChallenge?: boolean;
  successContains?: string;
  failContains?: string;
  secretValues?: readonly string[];
};

function sanitizeEvidenceExcerpt(value: string, secretValues: readonly string[] = []): string | undefined {
  for (const secret of secretValues) {
    if (secret) value = value.split(secret).join('[redacted]');
  }
  const excerpt = htmlToText(value)
    .replace(/(?:tgWebAppData|tgWebAppStartParam|initData)\s*[=:]\s*[^\s]+/gi, '[redacted]')
    .replace(/\b(authorization|api[_ -]?hash|session[_ -]?string|password|token|secret)\s*[:=]\s*["']?[^,\s;"']+/gi, '$1=[redacted]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/https?:\/\/\S+/gi, '[URL]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
  return excerpt || undefined;
}

/** Classify only known business evidence; a button click or generic ACK is not proof. */
export function classifyCheckinEvidence(
  observations: readonly CheckinEvidenceObservation[],
  options: CheckinEvidenceOptions = {},
): CheckinEvidence {
  const joined = observations.map((item) => item.text).filter(Boolean).join('\n');
  let status: CheckinEvidence['status'] = 'unconfirmed';
  let source: CheckinEvidence['source'] = [...observations].reverse()
    .find((item) => item.text.trim() || item.messageIds?.length)?.source ?? 'none';
  let reason = options.successContains
    ? 'Configured success rule was not observed.'
    : 'No explicit check-in confirmation was observed.';
  let matchedRule: string | undefined;

  if (options.failContains && joined.includes(options.failContains)) {
    status = 'failed';
    source = 'configured_rule';
    reason = 'Configured failure rule matched.';
    matchedRule = 'failContains';
  } else if (options.successContains && joined.includes(options.successContains)) {
    status = 'confirmed';
    source = 'configured_rule';
    reason = 'Configured success rule matched.';
    matchedRule = 'successContains';
  } else {
    const matching = [...observations].reverse().find((item) => {
      if (item.source === 'none' || DIRECT_CHECKIN_NEGATIVE_RE.test(item.text)) return false;
      const kind = matchesDirectCheckinText(item.text, { cfChallenge: options.cfChallenge });
      return kind === 'already' || kind === 'direct_success';
    });
    if (matching) {
      const kind = matchesDirectCheckinText(matching.text, { cfChallenge: options.cfChallenge });
      status = kind === 'already' ? 'already_confirmed' : 'confirmed';
      reason = kind === 'already' ? 'Bot reported that check-in was already completed.' : 'Bot explicitly reported check-in success.';
      source = matching.source;
      matchedRule = kind === 'already' ? 'ALREADY_CHECKED_IN_RE' : 'DIRECT_CHECKIN_SUCCESS_RE';
    }
  }

  const excerpt = sanitizeEvidenceExcerpt(joined, options.secretValues);
  const messageIds = [...new Set(observations.flatMap((item) => item.messageIds ?? [])
    .filter((id) => Number.isSafeInteger(id) && id > 0))].slice(0, 20);
  return {
    status,
    source,
    reason,
    observedAt: new Date().toISOString(),
    ...(messageIds.length ? { messageIds } : {}),
    ...(matchedRule ? { matchedRule } : {}),
    ...(excerpt ? { excerpt } : {}),
  };
}

function tryDirectCheckinOutcome(
  commandText: string,
  log: CheckinAttemptLog,
  attemptStart: number,
  options: CheckinEvidenceOptions,
  context: { source?: 'bot_reply' | 'callback'; messageIds?: number[] } = {},
): boolean {
  const kind = matchesDirectCheckinText(commandText, options);
  if (!kind) return false;
  log.confirmation = classifyCheckinEvidence([{
    text: commandText,
    source: context.source ?? 'bot_reply',
    ...(context.messageIds?.length ? { messageIds: context.messageIds } : {}),
  }], options);
  if (kind === 'fail') {
    throw new Error(`Reply indicates failure: "${options.failContains}" detected`);
  }
  const labels: Record<'already' | 'success_contains' | 'direct_success', string> = {
    already: '今日已签 (提前完成)',
    success_contains: '命令直签 (命中成功关键字)',
    direct_success: '命令直签 (已完成)',
  };
  log.buttonClicked = labels[kind];
  log.totalMs = Date.now() - attemptStart;
  return true;
}

// ── Command template expansion ────────────────────────────────────────────────

const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const DIGITS = '0123456789';
const ALNUM = LOWER + UPPER + DIGITS;

function pick(chars: string, len: number): string {
  return Array.from({ length: len }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
}

/**
 * Expands template placeholders before sending a command.
 * Syntax: {type} or {type:length}
 * Types: word (lowercase), WORD (uppercase), num (digits), alpha (mixed alnum), uuid
 * An optional context map supplies named tokens (e.g. {name}) that take
 * precedence over the built-in random types.
 */
export function expandCommand(template: string, context?: Record<string, string>): string {
  return template.replace(/\{(\w+)(?::(\d+))?\}/g, (match, type: string, lenStr?: string) => {
    if (context && Object.prototype.hasOwnProperty.call(context, type)) {
      return context[type];
    }
    const len = lenStr ? parseInt(lenStr, 10) : 0;
    switch (type) {
      case 'word':  return pick(LOWER, len || 6);
      case 'WORD':  return pick(UPPER, len || 6);
      case 'num':   return pick(DIGITS, len || 6);
      case 'alpha': return pick(ALNUM, len || 8);
      case 'uuid': {
        // RFC 4122 v4
        return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
          const r = Math.random() * 16 | 0;
          return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
        });
      }
      default: return match; // unknown placeholder — leave as-is
    }
  });
}

// ── Shared Telegram helpers (also used by custom.ts) ─────────────────────────

export type ParsedMessages = {
  html: string;
  hasMedia: boolean;
  /** All photos in the message group, as base64 data URLs */
  images: string[];
  buttons: string[][];
};

// ── AI button selection ───────────────────────────────────────────────────────

// Strips HTML tags to plain text for the AI prompt
export function htmlToText(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function getAiSetting(key: string, fallbackEnv: string, defaultVal: string): string {
  const rows = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return rows?.value || process.env[fallbackEnv] || defaultVal;
}

/** Returns true if the value is an aiBtn placeholder (with or without hint) */
export function isAiBtn(val: string): boolean {
  return val === '{aiBtn}' || /^\{aiBtn:.+\}$/.test(val);
}

/** Extracts the hint from {aiBtn:hint}, returns undefined for plain {aiBtn} */
export function parseAiBtnHint(val: string): string | undefined {
  const m = val.match(/^\{aiBtn:(.+)\}$/);
  return m ? m[1].trim() : undefined;
}

type AICreds = { modelId: string; apiKey: string; baseUrl: string; timeoutMs: number };

// The answer itself (captcha chars / button text) is tiny, but reasoning models
// burn the budget on chain-of-thought first; too small and content comes back
// empty. Generous cap — non-reasoning models still stop early once done.
const AI_ANSWER_MAX_TOKENS = 2048;

function resolveAICreds(modelId?: string): AICreds {
  type CredsRow = { model_id: string; api_key: string; base_url: string; timeout_ms: number };
  const override = modelId?.trim();
  let row: CredsRow | undefined;

  // Pinned default: an exact ai_models row, so the same model under a second
  // supplier (e.g. another account of the same provider) can be the primary
  if (!override) {
    const pinnedId = Number(getAiSetting('ai_default_model_id', '', ''));
    if (pinnedId) {
      row = db.prepare(`
        SELECT m.model_id, s.api_key, s.base_url, s.timeout_ms
        FROM ai_models m JOIN ai_suppliers s ON s.id = m.supplier_id
        WHERE m.id = ?
      `).get(pinnedId) as CredsRow | undefined;
    }
  }

  const model = override || row?.model_id || getAiSetting('ai_model', 'AI_MODEL', 'nvidia/nemotron-nano-12b-v2-vl:free');

  // Prefer a supplier with a non-empty key: the same model can exist under
  // multiple suppliers
  if (!row) {
    row = db.prepare(`
      SELECT m.model_id, s.api_key, s.base_url, s.timeout_ms
      FROM ai_models m JOIN ai_suppliers s ON s.id = m.supplier_id
      WHERE m.model_id = ?
      ORDER BY (s.api_key != '') DESC, m.id
      LIMIT 1
    `).get(model) as CredsRow | undefined;
  }

  return {
    modelId: model,
    // `||` not `??`: upgraded installs can have a seeded supplier with an empty
    // key while the real key lives in the legacy setting or AI_API_KEY env
    apiKey: row?.api_key || getAiSetting('ai_api_key', 'AI_API_KEY', ''),
    baseUrl: (row?.base_url ?? getAiSetting('ai_base_url', 'AI_BASE_URL', 'https://openrouter.ai/api/v1')).replace(/\/$/, ''),
    timeoutMs: row ? row.timeout_ms : Number(getAiSetting('ai_timeout_ms', 'AI_TIMEOUT_MS', '25000')),
  };
}

function getAllModelCreds(): AICreds[] {
  type Row = { model_id: string; api_key: string; base_url: string; timeout_ms: number };
  return (db.prepare(`
    SELECT m.model_id, s.api_key, s.base_url, s.timeout_ms
    FROM ai_models m JOIN ai_suppliers s ON s.id = m.supplier_id
    ORDER BY s.id, m.id
  `).all() as Row[]).map(r => ({
    modelId: r.model_id,
    apiKey: r.api_key,
    baseUrl: r.base_url.replace(/\/$/, ''),
    timeoutMs: r.timeout_ms,
  }));
}

async function callAIWithCreds(
  images: string[],
  prompt: string,
  maxTokens: number,
  creds: AICreds,
): Promise<{ response: string }> {
  if (!creds.apiKey) throw new Error('AI API key not configured — set it in Settings');

  const content: object[] = [];
  for (const img of images) content.push({ type: 'image_url', image_url: { url: img } });
  content.push({ type: 'text', text: prompt });

  const res = await fetch(`${creds.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${creds.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: creds.modelId, messages: [{ role: 'user', content }], max_tokens: maxTokens }),
    signal: AbortSignal.timeout(creds.timeoutMs),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`AI API error ${res.status}: ${body}`);
  }

  const data = await res.json() as {
    choices?: { message?: { content?: string }; finish_reason?: string }[];
  };
  const choice = data.choices?.[0];
  const response = stripReasoning(choice?.message?.content ?? '');

  // Reasoning models spend the token budget on chain-of-thought; when it runs
  // out before any answer, content comes back empty with finish_reason 'length'
  if (!response && choice?.finish_reason === 'length') {
    throw new Error(
      `AI response truncated before an answer (finish_reason=length, max_tokens=${maxTokens}). ` +
      `The model "${creds.modelId}" is likely a reasoning model — try a larger token budget or a non-reasoning model.`,
    );
  }

  return { response };
}

/**
 * Strips chain-of-thought that reasoning models emit inline despite being told
 * not to, so the answer isn't buried in (or masked by) <think> blocks.
 */
function stripReasoning(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/i, '') // unterminated block (truncated response)
    .trim();
}

/** Generic AI call: sends images + prompt, returns the raw text response. */
export async function callAI(
  images: string[],
  prompt: string,
  maxTokens = 200,
  modelOverride?: string,
): Promise<{ response: string }> {
  if (modelOverride) {
    return callAIWithCreds(images, prompt, maxTokens, resolveAICreds(modelOverride));
  }
  return callAIWithFallback(images, prompt, maxTokens);
}

/**
 * Tries the default model first; on any API error, falls back to other configured
 * suppliers/models in order (if ai_fallback_enabled is true).
 */
async function callAIWithFallback(
  images: string[],
  prompt: string,
  maxTokens: number,
): Promise<{ response: string }> {
  const primary = resolveAICreds();
  const fallbackEnabled = getAiSetting('ai_fallback_enabled', '', 'true') === 'true';

  // Dedupe by full credentials, not model id: the same model under a different
  // supplier (e.g. a second account of the same provider) is a valid fallback
  const credsKey = (c: AICreds) => `${c.modelId}|${c.baseUrl}|${c.apiKey}`;
  const candidates: AICreds[] = [primary];
  if (fallbackEnabled) {
    const seen = new Set([credsKey(primary)]);
    for (const c of getAllModelCreds()) {
      if (seen.has(credsKey(c))) continue;
      seen.add(credsKey(c));
      candidates.push(c);
    }
  }

  // Vision-aware sorting: if images are present, prioritize models that likely support vision
  if (images.length > 0 && candidates.length > 1) {
    const isVision = (id: string) => /vision|4o|flash|sonnet|vl|image/i.test(id);
    candidates.sort((a, b) => {
      const aV = isVision(a.modelId);
      const bV = isVision(b.modelId);
      if (aV && !bV) return -1;
      if (!aV && bV) return 1;
      return 0;
    });
  }

  let lastError: Error = new Error('AI API key not configured — set it in Settings');
  for (let i = 0; i < candidates.length; i++) {
    const creds = candidates[i];
    if (!creds.apiKey) continue;
    try {
      const res = await callAIWithCreds(images, prompt, maxTokens, creds);
      if (i > 0) {
        console.log(`[ai-fallback] Successfully fell back to candidate ${i + 1}/${candidates.length} "${creds.modelId}" (${creds.baseUrl})`);
      }
      return res;
    } catch (err: any) {
      lastError = err;
      const msg = err?.message ?? String(err);
      console.warn(`[ai-fallback] Candidate ${i + 1}/${candidates.length} "${creds.modelId}" failed: ${msg}`);
      // Continue to next candidate
    }
  }
  throw lastError;
}

/** Returns true if a command template contains an {aiInput} or {aiInput:N} placeholder */
export function hasAiInput(template: string): boolean {
  return /\{aiInput(?::\d+)?\}/.test(template);
}

/** Extracts the expected length from {aiInput:N}, returns undefined for plain {aiInput} */
export function parseAiInputLength(template: string): number | undefined {
  const m = template.match(/\{aiInput:(\d+)\}/);
  return m ? parseInt(m[1], 10) : undefined;
}

type AiInputResult = { text: string; prompt: string; response: string };

/** Builds the captcha recognition prompt so callers can log it before the fetch. */
export function buildCaptchaPrompt(length?: number): string {
  const lengthHint = length ? ` The captcha is exactly ${length} characters.` : '';
  return `Read this captcha image.${lengthHint} Reply with ONLY the captcha characters, nothing else.`;
}

/** Sends captcha image(s) to the AI and returns the recognised text only. */
export async function recognizeCaptchaWithAI(
  images: string[],
  length?: number,
): Promise<AiInputResult> {
  if (!resolveAICreds().apiKey) throw new Error('{aiInput} requires an AI API key — configure it in Settings');
  if (!images.length) throw new Error('{aiInput} requires an image in the previous message');

  const prompt = buildCaptchaPrompt(length);
  const { response: recognized } = await callAIWithFallback(images, prompt, AI_ANSWER_MAX_TOKENS);
  if (!recognized) throw new Error('AI returned empty response for captcha recognition');
  return { text: recognized, prompt, response: recognized };
}

type AiSelectionResult = { button: string; prompt: string; response: string; retries: string[] };

export async function selectButtonWithAI(
  buttons: string[][],
  html: string,
  images: string[],
  hint?: string,
  maxRetries = 0,
): Promise<AiSelectionResult> {
  if (!resolveAICreds().apiKey) throw new Error('{aiBtn} requires an AI API key — configure it in Settings');

  const flat = buttons.flat();
  const text = htmlToText(html);
  const task = hint ?? ('pick ONE button based on the message' + (images.length ? ' and attached image(s).' : ''));
  const prompt = `Task: "${task}".\n\nThe message:\n${text}\n\nThe available inline buttons are: ${JSON.stringify(flat)}\n\nWhich button should be clicked to "${task}"? If you don't know which button, please pick the most likely one. You MUST reply with ONLY the EXACT BUTTON TEXT from the available list, nothing else. Do NOT include any thinking logic.`;

  const effectiveMax = Math.min(maxRetries, 5); // hard cap to avoid exhausting AI credits
  const failedResponses: string[] = [];

  for (let attempt = 0; attempt <= effectiveMax; attempt++) {
    const { response: picked } = await callAIWithFallback(images, prompt, AI_ANSWER_MAX_TOKENS);
    if (!picked) throw new Error('AI API returned an empty response');

    const exact = flat.find(b => b === picked);
    if (exact) return { button: exact, prompt, response: picked, retries: failedResponses };
    const partial = flat.find(b => b.includes(picked) || picked.includes(b));
    if (partial) return { button: partial, prompt, response: picked, retries: failedResponses };
    // No match -- log this attempt and retry
    failedResponses.push(picked);
  }

  const err = new Error(`AI selected "${failedResponses.at(-1)}" but it does not match any available button after ${effectiveMax + 1} attempt(s): ${JSON.stringify(flat)}`);
  (err as any).aiRetries = failedResponses;
  (err as any).aiPrompt = prompt;
  (err as any).aiResponse = failedResponses.at(-1) ?? '';
  throw err;
}

type AiMultiSelectionResult = { buttons: string[]; prompt: string; response: string; retries: string[] };

/** Strips a Markdown code fence some models wrap JSON in (```json ... ``` or ``` ... ```). */
function stripCodeFence(text: string): string {
  const m = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  return (m ? m[1] : text).trim();
}

/**
 * Like selectButtonWithAI but picks multiple buttons to click in order. The AI replies
 * with a JSON array of exact button texts (avoids delimiter-in-label ambiguity); every
 * entry must map to an available button or the attempt is retried.
 */
export async function selectMultipleButtonsWithAI(
  buttons: string[][],
  html: string,
  images: string[],
  hint?: string,
  maxRetries = 0,
): Promise<AiMultiSelectionResult> {
  if (!resolveAICreds().apiKey) throw new Error('The multiple-button click action requires an AI API key — configure it in Settings');

  const flat = buttons.flat();
  const text = htmlToText(html);
  const task = hint ?? ('pick the buttons that should be clicked based on the message' + (images.length ? ' and attached image(s).' : ''));
  const prompt = `Task: "${task}".\n\nThe message:\n${text}\n\nThe available inline buttons are: ${JSON.stringify(flat)}\n\nWhich button(s) should be clicked to "${task}", and in what order? You MUST reply with ONLY a JSON array of the EXACT BUTTON TEXTS to click, listed in click order, e.g. ["Button A", "Button B"]. Use ONLY texts from the available list. Do NOT include any other text or thinking logic.`;

  const effectiveMax = Math.min(maxRetries, 5); // hard cap to avoid exhausting AI credits
  const failedResponses: string[] = [];

  for (let attempt = 0; attempt <= effectiveMax; attempt++) {
    const { response: picked } = await callAIWithFallback(images, prompt, AI_ANSWER_MAX_TOKENS);
    if (!picked) throw new Error('AI API returned an empty response');

    let parsed: unknown;
    try {
      parsed = JSON.parse(stripCodeFence(picked));
    } catch {
      failedResponses.push(picked);
      continue;
    }
    if (!Array.isArray(parsed) || !parsed.length || !parsed.every((e) => typeof e === 'string')) {
      failedResponses.push(picked);
      continue;
    }

    const matched: string[] = [];
    let ok = true;
    for (const entry of parsed as string[]) {
      const val = entry.trim();
      const btn = flat.find(b => b === val) ?? flat.find(b => b.includes(val) || val.includes(b));
      if (!btn) { ok = false; break; }
      matched.push(btn);
    }
    if (ok && matched.length) return { buttons: matched, prompt, response: picked, retries: failedResponses };
    failedResponses.push(picked);
  }

  const err = new Error(`AI selection "${failedResponses.at(-1)}" did not map to available buttons after ${effectiveMax + 1} attempt(s): ${JSON.stringify(flat)}`);
  (err as any).aiRetries = failedResponses;
  (err as any).aiPrompt = prompt;
  (err as any).aiResponse = failedResponses.at(-1) ?? '';
  throw err;
}

// ── HTML helpers ──────────────────────────────────────────────────────────────


function messageToHtml(text: string, entities?: Api.TypeMessageEntity[]): string {
  if (!entities?.length) return escapeHtml(text).replace(/\n/g, '<br>');

  type Ins = { pos: number; html: string; isClose: boolean };
  const ins: Ins[] = [];

  for (const e of entities) {
    const end = e.offset + e.length;
    if (e instanceof Api.MessageEntityBold) {
      ins.push({ pos: e.offset, html: '<strong>', isClose: false });
      ins.push({ pos: end, html: '</strong>', isClose: true });
    } else if (e instanceof Api.MessageEntityItalic) {
      ins.push({ pos: e.offset, html: '<em>', isClose: false });
      ins.push({ pos: end, html: '</em>', isClose: true });
    } else if (e instanceof Api.MessageEntityCode) {
      ins.push({ pos: e.offset, html: '<code>', isClose: false });
      ins.push({ pos: end, html: '</code>', isClose: true });
    } else if (e instanceof Api.MessageEntityPre) {
      ins.push({ pos: e.offset, html: '<pre>', isClose: false });
      ins.push({ pos: end, html: '</pre>', isClose: true });
    } else if (e instanceof Api.MessageEntityUnderline) {
      ins.push({ pos: e.offset, html: '<u>', isClose: false });
      ins.push({ pos: end, html: '</u>', isClose: true });
    } else if (e instanceof Api.MessageEntityStrike) {
      ins.push({ pos: e.offset, html: '<s>', isClose: false });
      ins.push({ pos: end, html: '</s>', isClose: true });
    } else if (e instanceof Api.MessageEntityUrl) {
      const safe = safeHref(text.slice(e.offset, end));
      if (safe) {
        ins.push({ pos: e.offset, html: `<a href="${escapeHtml(safe)}" target="_blank" rel="noopener">`, isClose: false });
        ins.push({ pos: end, html: '</a>', isClose: true });
      }
    } else if (e instanceof Api.MessageEntityTextUrl) {
      const safe = safeHref((e as Api.MessageEntityTextUrl).url ?? '');
      if (safe) {
        ins.push({ pos: e.offset, html: `<a href="${escapeHtml(safe)}" target="_blank" rel="noopener">`, isClose: false });
        ins.push({ pos: end, html: '</a>', isClose: true });
      }
    } else if (e instanceof Api.MessageEntityBotCommand) {
      ins.push({ pos: e.offset, html: '<span style="color:#2563eb">', isClose: false });
      ins.push({ pos: end, html: '</span>', isClose: true });
    }
  }

  // Sort: by position; close tags before open tags at same position (correct nesting)
  ins.sort((a, b) => a.pos - b.pos || (a.isClose ? -1 : 1) - (b.isClose ? -1 : 1));

  let result = '';
  let pos = 0;
  for (const { pos: iPos, html } of ins) {
    if (iPos > pos) result += escapeHtml(text.slice(pos, iPos));
    result += html;
    pos = iPos;
  }
  result += escapeHtml(text.slice(pos));
  return result.replace(/\n/g, '<br>');
}

// Renders a Telegram web page preview as inline HTML (inline styles required for v-html)
function webpageToHtml(wp: Api.WebPage): string {
  const site = escapeHtml(wp.siteName || wp.displayUrl || '');
  const title = escapeHtml(wp.title ?? '');
  const desc = escapeHtml(wp.description ?? '');
  let html = '<div style="border-left:3px solid #4a9eff;padding:3px 0 3px 8px;margin-top:6px;font-size:12px;line-height:1.4">';
  if (site) html += `<div style="color:#4a9eff;font-weight:500">${site}</div>`;
  if (title) html += `<div style="font-weight:600;color:#111">${title}</div>`;
  if (desc) html += `<div style="color:#555;margin-top:1px">${desc}</div>`;
  html += '</div>';
  return html;
}

// Extracts display data from a set of bot messages
export async function parseMessages(
  messages: Api.Message[],
  client: TelegramClient,
  signal?: AbortSignal,
): Promise<ParsedMessages> {
  const hasMedia = messages.some(
    m => m.media instanceof Api.MessageMediaPhoto || m.media instanceof Api.MessageMediaDocument,
  );

  const htmlParts: string[] = [];
  for (const m of messages) {
    const textHtml = messageToHtml(m.message, m.entities as Api.TypeMessageEntity[] | undefined);
    let msgHtml = textHtml;
    if (m.media instanceof Api.MessageMediaWebPage && m.media.webpage instanceof Api.WebPage) {
      msgHtml += webpageToHtml(m.media.webpage);
    }
    if (msgHtml.trim()) htmlParts.push(msgHtml);
  }
  const html = htmlParts.join('<hr style="margin:8px 0;border:none;border-top:1px solid #d0d0d0">');

  const buttons: string[][] = [];
  const buttonsMsg = [...messages].reverse().find(m => (m as any).replyMarkup instanceof Api.ReplyInlineMarkup);
  if (buttonsMsg) {
    const markup = (buttonsMsg as any).replyMarkup as Api.ReplyInlineMarkup;
    for (const row of markup.rows) {
      const rowTexts = row.buttons.map(btn => (btn as any).text as string).filter(Boolean);
      if (rowTexts.length) buttons.push(rowTexts);
    }
  }

  const images: string[] = [];
  if (!signal?.aborted) {
    for (const m of messages) {
      if (!(m.media instanceof Api.MessageMediaPhoto)) continue;
      try {
        const photo = m.media.photo;
        if (photo instanceof Api.Photo) {
          const mSize = photo.sizes.find(
            (s): s is Api.PhotoSize => s instanceof Api.PhotoSize && s.type === 'm'
          ) ?? photo.sizes[1] ?? photo.sizes[0];
          if (mSize) {
            const bytes = await client.downloadMedia(m, { thumb: mSize }) as Buffer | undefined;
            if (bytes) images.push(`data:image/jpeg;base64,${bytes.toString('base64')}`);
          }
        }
      } catch { /* skip image on error */ }
    }
  }

  return { html, hasMedia, images, buttons };
}

// Finds an openable inline button that carries a web address rather than a
// callback: a URL button (e.g. "我不是机器人") or a Mini App button (e.g. FutureEcho's
// "🔐 Verify", or a "打开小程序签到" checkin app). Mini App buttons are flagged so the
// caller can have Telegram sign the URL before opening it. When `matchText` is
// given, only a button whose label contains it is returned.
export function findUrlButton(msg: Api.Message | undefined, matchText?: string): WebButton | undefined {
  const markup = (msg as any)?.replyMarkup;
  if (!(markup instanceof Api.ReplyInlineMarkup)) return undefined;
  for (const row of markup.rows) {
    for (const btn of row.buttons) {
      const web = webButtonOf(btn);
      if (!web) continue;
      if (!matchText || web.text.includes(matchText)) return web;
    }
  }
  return undefined;
}

// Scans several recent bot messages for an openable web button. Bots often send
// the verify prompt as one of several follow-up messages (error + prompt + fresh
// menu), so the single raced reply isn't enough.
async function findUrlButtonRecent(
  client: TelegramClient,
  botUsername: string,
  signal?: AbortSignal,
  miniAppOnly = false,
): Promise<{ web: WebButton; msg: Api.Message } | undefined> {
  if (signal?.aborted) return undefined;
  try {
    const msgs = (await client.getMessages(botUsername, { limit: 6 })) as Api.Message[];
    for (const m of msgs) {
      const found = findUrlButton(m);
      if (found && (!miniAppOnly || found.miniApp)) return { web: found, msg: m };
    }
  } catch {
    /* ignore fetch errors, fall back to the raced reply */
  }
  return undefined;
}

// A verify page (e.g. FutureEcho's Turnstile) only unlocks the checkin; after it
// passes, the bot expects the checkin button clicked again. Best-effort re-click
// on the latest menu, returning the follow-up text for success/fail matching.
// Never throws -- a failed re-click just yields no extra text.
async function reclickCheckinButton(
  client: TelegramClient,
  botUsername: string,
  buttonText: string,
  replyTimeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  try {
    if (signal?.aborted) return '';
    await new Promise(r => setTimeout(r, 3000)); // let the bot register the verification
    const msgs = (await client.getMessages(botUsername, { limit: 6 })) as Api.Message[];
    const menu = msgs.find(m => (m as any).replyMarkup instanceof Api.ReplyInlineMarkup);
    if (!menu) return '';
    const markup = (menu as any).replyMarkup as Api.ReplyInlineMarkup;
    let target: Api.KeyboardButtonCallback | undefined;
    for (const row of markup.rows)
      for (const btn of row.buttons)
        if (btn instanceof Api.KeyboardButtonCallback && ((btn as any).text as string).includes(buttonText)) target = btn;
    if (!target) return '';

    const peer = await client.getInputEntity(botUsername);
    const botPeerId = await client.getPeerId(botUsername);
    const editP = waitForBotMessageEdit(client, menu.id, replyTimeoutMs, signal, botPeerId);
    const newP = waitForNewBotMessage(client, botUsername, replyTimeoutMs, signal);
    let answer: Api.messages.BotCallbackAnswer | undefined;
    try {
      answer = (await client.invoke(
        new Api.messages.GetBotCallbackAnswer({ peer, msgId: menu.id, data: target.data }),
      )) as Api.messages.BotCallbackAnswer;
    } catch (err: any) {
      if (!/BOT_RESPONSE_TIMEOUT/.test(err?.message ?? '')) throw err;
    }
    const capP = new Promise<Api.Message | null>(r =>
      setTimeout(() => r(null), Math.min(replyTimeoutMs, 15_000)),
    );
    const resp = await Promise.race([editP, newP, capP]);
    const parts = [answer?.message ?? ''];
    if (resp && !signal?.aborted) {
      const bp = await parseMessages([resp], client, signal);
      parts.push(htmlToText(bp.html ?? ''));
    }
    return parts.filter(Boolean).join('\n');
  } catch {
    return '';
  }
}

export type WaitForBotReplyOptions = {
  /** Resolves shortly after a qualifying text reply when no inline button menu arrives. */
  earlyTextMatch?: (msg: Api.Message) => boolean;
  earlySettleMs?: number;
};

function isActionableReplyMarkup(markup: unknown): boolean {
  if (!markup) return false;
  // Bottom reply keyboards (e.g. menu keyboards) cannot be invoked via GetBotCallbackAnswer
  // and often precede the real inline/text response by a second or two.
  if (
    markup instanceof Api.ReplyKeyboardMarkup ||
    markup instanceof Api.ReplyKeyboardHide ||
    markup instanceof Api.ReplyKeyboardForceReply
  ) {
    return false;
  }
  const className = (markup as { className?: string }).className;
  if (
    className === 'ReplyKeyboardMarkup' ||
    className === 'ReplyKeyboardHide' ||
    className === 'ReplyKeyboardForceReply'
  ) {
    return false;
  }
  return true;
}

// Collects ALL bot messages; resolves when one has buttons, times out otherwise
export function waitForBotReply(
  client: TelegramClient,
  botUsername: string,
  timeoutMs: number,
  signal?: AbortSignal,
  peerId?: string,
  options?: WaitForBotReplyOptions,
): Promise<Api.Message[]> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('Job cancelled')); return; }

    // Only messages that arrive from now on count. A client that just connected
    // can be handed updates queued while it was offline, and an old broadcast
    // from the bot (with buttons) would otherwise satisfy the wait instantly.
    // The tolerance absorbs a small clock offset between us and Telegram.
    const startedAtSec = Math.floor(Date.now() / 1000);
    const CLOCK_TOLERANCE_SEC = 5;

    const collected: Api.Message[] = [];
    let earlyTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      clearTimeout(timer);
      if (earlyTimer) clearTimeout(earlyTimer);
      client.removeEventHandler(handler, new NewMessage({}));
      signal?.removeEventListener('abort', onAbort);
    };

    const timer = setTimeout(() => {
      cleanup();
      reject(new BotReplyTimeoutError(timeoutMs, collected));
    }, timeoutMs);

    const onAbort = () => { cleanup(); reject(new Error('Job cancelled')); };
    signal?.addEventListener('abort', onAbort, { once: true });

    const handler = async (event: NewMessageEvent) => {
      const msg = event.message as Api.Message;
      // Stale delivery -- queued before the command went out, not a reply to it
      if (msg.date && msg.date < startedAtSec - CLOCK_TOLERANCE_SEC) return;
      // fromUsers only says who sent it. The same bot posting in a group (or any
      // other chat) would otherwise be collected as the checkin reply, so pin
      // the message to the bot's own conversation when its peer id is known.
      if (peerId && (!msg.peerId || utils.getPeerId(msg.peerId) !== peerId)) return;
      collected.push(msg);
      // Use replyMarkup (raw TLObject field) instead of msg.buttons getter, which
      // requires inputChat to be resolved and silently returns undefined when it isn't.
      if (isActionableReplyMarkup((msg as any).replyMarkup)) {
        cleanup();
        resolve(collected);
        return;
      }
      if (!earlyTimer && options?.earlyTextMatch?.(msg)) {
        const settleMs = options.earlySettleMs ?? 1_500;
        earlyTimer = setTimeout(() => {
          cleanup();
          resolve(collected);
        }, settleMs);
      }
    };

    client.addEventHandler(handler, new NewMessage({ fromUsers: [botUsername] }));
  });
}

// Watches for an in-place edit of a specific message (bot edits the original reply).
// Uses raw Telegram updates since GramJS has no dedicated EditedMessage event.
// Never rejects -- resolves null on timeout or abort.
export function waitForBotMessageEdit(
  client: TelegramClient,
  originalMsgId: number,
  maxMs: number,
  signal?: AbortSignal,
  peerId?: string,
): Promise<Api.Message | null> {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(null); return; }

    const finish = (msg: Api.Message | null) => {
      clearTimeout(timer);
      client.removeEventHandler(handler, new Raw({}));
      signal?.removeEventListener('abort', onAbort);
      resolve(msg);
    };

    const timer = setTimeout(() => finish(null), maxMs);
    const onAbort = () => finish(null);
    signal?.addEventListener('abort', onAbort, { once: true });

    const handler = async (update: any) => {
      const isEdit =
        update.className === 'UpdateEditMessage' ||
        update.className === 'UpdateEditChannelMessage';
      if (isEdit) {
        const msg = update.message as Api.Message;
        // Catch any inbound edit from the bot (not our own outgoing messages).
        // Some bots edit a different message than the one that had the buttons.
        if (!msg || msg.out) return;
        // When a peer filter is given, ignore edits from unrelated chats
        if (peerId && (!msg.peerId || utils.getPeerId(msg.peerId) !== peerId)) return;
        finish(msg);
      }
    };

    client.addEventHandler(handler, new Raw({}));
  });
}

// Waits for any new message from the bot within the given timeout.
// Never rejects -- resolves null on timeout or abort.
export function waitForNewBotMessage(
  client: TelegramClient,
  botUsername: string,
  maxMs: number,
  signal?: AbortSignal,
): Promise<Api.Message | null> {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(null); return; }

    const finish = (msg: Api.Message | null) => {
      clearTimeout(timer);
      client.removeEventHandler(handler, new NewMessage({}));
      signal?.removeEventListener('abort', onAbort);
      resolve(msg);
    };

    const timer = setTimeout(() => finish(null), maxMs);
    const onAbort = () => finish(null);
    signal?.addEventListener('abort', onAbort, { once: true });

    const handler = async (event: NewMessageEvent) => {
      finish(event.message as Api.Message);
    };

    client.addEventHandler(handler, new NewMessage({ fromUsers: [botUsername] }));
  });
}

export type SpamStatus = "free" | "mild" | "limited" | "blocked" | "frozen" | "unknown";

export function parseSpamStatus(text: string): SpamStatus {
  const lower = text.toLowerCase();
  if (lower.includes("good news") || lower.includes("no limits") || lower.includes("free as a bird")) return "free";
  // SpamBot has a separate phone-number limit: the account can still message
  // non-contacts, but the number itself is subject to a stricter cap. Check
  // this before the generic "limited" branch so the UI does not discard usable
  // accounts as fully restricted.
  const numberLimited =
    (/(?:phone\s+)?number|号码|手机号/.test(lower) &&
      /(limit|restrict|spam|限制|受限)/.test(lower) &&
      /(non[-\s]?contacts?|非联系人|联系人以外|仍可)/.test(lower)) ||
    /(?:number|号码|手机号).{0,30}(?:submit (?:a )?complaint|ok|申诉)/.test(lower);
  if (numberLimited) return "mild";
  if (
    lower.includes("permanently") ||
    lower.includes("banned") ||
    lower.includes("suspended") ||
    lower.includes("blocked for violations") ||
    lower.includes("account was blocked") ||
    lower.includes("违反") ||
    lower.includes("封禁")
  ) return "blocked";
  // A temporary Telegram freeze is distinct from a permanent terms-of-service
  // block. Some localisations still use "blocked" in the frozen wording.
  if (lower.includes("frozen") || lower.includes("冻结")) return "frozen";
  if (lower.includes("limited")) return "limited";
  if (lower.includes("限制") || lower.includes("受限")) return "limited";
  return "unknown";
}

export async function checkSpamStatus(
  apiId: number,
  apiHash: string,
  sessionString: string,
  proxy?: TgProxy,
  deviceParams?: TgDeviceParams,
): Promise<{ spamStatus: SpamStatus; rawMessage: string }> {
  const SPAM_BOT = "SpamBot";
  const TIMEOUT_MS = 25_000;

  const client = new TelegramClient(new StringSession(sessionString), apiId, apiHash, {
    connectionRetries: 5,
    autoReconnect: false,
    baseLogger: new Logger(LogLevel.NONE),
    ...(proxy ? { proxy } : {}),
    ...(deviceParams ?? {}),
  });

  try {
    // Inside the try so a failed/hung connect still reaches the destroy below
    await withTimeout(
      client.connect(),
      CONNECT_TIMEOUT_MS,
      "Telegram connect timed out (SpamBot check)",
    );

    // Set up listener BEFORE sending to avoid missing a fast reply
    const replyPromise = new Promise<{ text: string; id: number }>((resolve, reject) => {
      let done = false;

      const finish = (result: { text: string; id: number } | Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        client.removeEventHandler(handler, new NewMessage({}));
        if (result instanceof Error) reject(result);
        else resolve(result);
      };

      const timer = setTimeout(() => finish(new Error("SpamBot did not reply in time")), TIMEOUT_MS);

      const handler = async (event: NewMessageEvent) => {
        const msg = event.message as Api.Message;
        const text = (msg.message ?? "").trim();
        if (text) finish({ text, id: msg.id });
      };

      client.addEventHandler(handler, new NewMessage({ fromUsers: [SPAM_BOT] }));
    });

    await client.sendMessage(SPAM_BOT, { message: "/start" });
    const { text: rawMessage, id: replyId } = await replyPromise;

    // Mark SpamBot conversation as read so it doesn't show as unread in the chat list
    try {
      const spamBotEntity = await client.getEntity(SPAM_BOT);
      await client.invoke(new Api.messages.ReadHistory({ peer: spamBotEntity, maxId: replyId }));
    } catch { /* non-critical, ignore */ }

    return { spamStatus: parseSpamStatus(rawMessage), rawMessage };
  } finally {
    // destroy, not disconnect -- disconnect leaves the GramJS ping loop running,
    // which pins the client and grows its send queue forever (issue #14).
    // Bounded so a wedged client cannot stall the caller that is cleaning up.
    await settleQuietly(client.destroy());
  }
}

/** How far back to look for a pinned message carrying the check-in button. */
const PINNED_SCAN_LIMIT = 50;

/** Bounds on the pause before a button is pressed, so taps are not instant. */
const CLICK_DELAY_MIN_MS = 400;
const CLICK_DELAY_MAX_MS = 1_800;

/** A `setTimeout` that rejects instead of resolving once the job is cancelled. */
function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('Job cancelled')); return; }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Job cancelled'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Whether a button's label is the one we are looking for. */
export function buttonMatches(
  btn: unknown,
  targetText: string,
  useExactMatch: boolean,
): boolean {
  const text = (btn as { text?: string } | undefined)?.text;
  if (!text) return false;
  return useExactMatch ? text === targetText : text.includes(targetText);
}

/**
 * A pinned message from the bot that carries the button we are after.
 *
 * Some bots keep the check-in button on a pinned message rather than sending it
 * in the reply, so a reply with no matching button is not a dead end. Scans
 * recent history for the pinned flag instead of calling the pinned-filter search
 * endpoint, so it reuses the message objects the rest of the flow already knows
 * how to read.
 *
 * Never throws: a failed lookup leaves the caller on the reply's own buttons.
 */
export async function findPinnedButtonMessage(
  client: TelegramClient,
  botUsername: string,
  targetText: string,
  useExactMatch: boolean,
  signal?: AbortSignal,
): Promise<{ msg: Api.Message; rows: Api.ReplyInlineMarkup['rows'] } | undefined> {
  if (signal?.aborted) return undefined;
  let pinned: Api.Message[];
  try {
    const recent = (await client.getMessages(botUsername, {
      limit: PINNED_SCAN_LIMIT,
    })) as Api.Message[];
    pinned = recent.filter((m) => (m as any).pinned === true);
  } catch {
    return undefined;
  }
  for (const msg of pinned) {
    const markup = (msg as any).replyMarkup;
    if (!(markup instanceof Api.ReplyInlineMarkup)) continue;
    // An empty target is used by {anyBtn} and {aiBtn}: there is no text to
    // match until the pinned message has supplied its button rows.
    const matches = targetText
      ? markup.rows.some((row) =>
          row.buttons.some((btn: any) => buttonMatches(btn, targetText, useExactMatch)),
        )
      : markup.rows.some((row) =>
          row.buttons.some((btn: any) => Boolean((btn as any).text)),
        );
    if (matches) {
      return { msg, rows: markup.rows };
    }
  }
  return undefined;
}

export async function runCheckin(
  apiId: number,
  apiHash: string,
  sessionString: string,
  botUsername: string,
  replyTimeoutMs = 40_000,
  startCommand = '/start',
  checkinButton = '签到',
  attempt = 1,
  maxAiRetries = 0,
  signal?: AbortSignal,
  proxy?: TgProxy,
  deviceParams?: TgDeviceParams,
  successContains?: string,
  failContains?: string,
  cfChallenge = false,
  webProxyUrl?: string,
  // Shared across the runner's retries, so an exit refused earlier in this run is not
  // offered again instead of the same few being cycled
  cfRun: CfRunState = newCfRunState(),
): Promise<CheckinAttemptLog> {
  const attemptStart = Date.now();
  const log: CheckinAttemptLog = {
    attempt, commandSent: startCommand, hasMedia: false,
    commandResponseHtml: '', availableButtons: [] as string[][],
    replyTimeoutMs,
  };
  const observations: CheckinEvidenceObservation[] = [];
  const evidenceOptions = { cfChallenge, successContains, failContains, secretValues: [apiHash, sessionString] };
  const observe = (text: string, source: CheckinEvidenceObservation['source'], messages: readonly { id?: number }[] = []) => {
    observations.push({ text, source, messageIds: messages.map((message) => message.id).filter((id): id is number => Number.isSafeInteger(id) && (id ?? 0) > 0) });
  };
  const complete = (): CheckinAttemptLog => {
    // Unknown business confirmation is metadata, never a reason to throw or resend.
    log.confirmation = classifyCheckinEvidence(observations, evidenceOptions);
    return log;
  };

  const client = new TelegramClient(new StringSession(sessionString), apiId, apiHash, {
    connectionRetries: 5,
    autoReconnect: false,
    baseLogger: new Logger(LogLevel.NONE),
    ...(proxy ? { proxy } : {}),
    ...(deviceParams ?? {}),
  });

  const t_connect = Date.now();
  // Bounded: an unreachable proxy or a black-holed route leaves connect()
  // pending forever, which would leak this client (and the scheduler slot the
  // run holds) for good. Destroy before rethrowing -- the try/finally that owns
  // the normal teardown has not started yet at this point.
  try {
    await withTimeout(
      client.connect(),
      CONNECT_TIMEOUT_MS,
      "Telegram connect timed out",
      signal,
    );
  } catch (err) {
    await settleQuietly(client.destroy());
    throw err;
  }
  log.connectMs = Date.now() - t_connect;

  // Mini App buttons must be signed by Telegram before the page will accept us.
  const toOpenableUrl = async (web: WebButton, msg?: Api.Message): Promise<string> => {
    if (!web.miniApp) return web.url;
    log.cfMiniApp = true;
    const { url, signed } = await openableButtonUrl(client, web, botUsername, msg);
    log.cfMiniAppSigned = signed;
    return url;
  };

  // Opens a checkin page in the installed browser, passing any Cloudflare challenge.
  // Returns the page text and any return link for success/fail matching and completion.
  const openCheckinPage = async (url: string): Promise<{ text: string; returnTgLink?: string }> => {
    if (!cfChallenge) {
      throw new Error(
        'Checkin requires opening a Cloudflare-protected page ("I am not a bot"). Enable "Solve Cloudflare challenge" for this job.',
      );
    }
    const host = (() => {
      try {
        return new URL(url).host;
      } catch {
        return '';
      }
    })();
    const refused = cfRefusedFor(cfRun, host);
    const candidates = cfProxyCandidatesFor({ primaryUrl: webProxyUrl, host, exclude: refused });
    if (!candidates.length) {
      throw new Error(cfNoCandidatesMessage(cfRun, host));
    }
    const result = await loadCheckinUrl(url, webProxyUrl, {
      miniApp: log.cfMiniApp,
      // Cloudflare refuses some exit IPs outright, so the rest of the pool stands by --
      // minus the ones this run has already had refused
      proxyCandidates: candidates,
    });
    for (const id of result.refusedProxyIds ?? []) refused.add(id);
    if (!result.ok) cfNoteFailure(cfRun, result.finalHost, result.reason);
    log.cfHost = result.finalHost;
    log.cfChallenged = result.challenged;
    log.cfPassed = result.ok;
    log.cfMiniAppAction = result.inAppAction;
    log.cfProxy = result.proxyLabel;
    log.cfBuild = result.browserTier;
    log.cfAttempts = result.attempts;
    if (result.ok && result.proxyId) rememberCfProxy(result.finalHost, result.proxyId);
    if (!result.ok)
      throw new Error(result.reason ?? cfFailureFallback(result.challenged, log.cfMiniApp));
    return { text: result.text, returnTgLink: result.returnTgLink };
  };

  const assertOutcome = (...texts: string[]): void => {
    if (!successContains && !failContains) return;
    const joined = texts.filter(Boolean).join('\n');
    if (failContains && joined.includes(failContains)) {
      throw new Error(`Reply indicates failure: "${failContains}" detected`);
    }
    if (successContains && !joined.includes(successContains)) {
      throw new Error(`Expected success indicator "${successContains}" not found in response`);
    }
  };

  try {
    if (signal?.aborted) throw new Error('Job cancelled');
    const expandedCommand = expandCommand(startCommand);
    log.commandSent = expandedCommand; // record what was actually sent, not the template
    // Resolved up front so the reply listener can pin itself to this conversation
    const botPeerId = await client.getPeerId(botUsername);
    const replyPromise = waitForBotReply(client, botUsername, replyTimeoutMs, signal, botPeerId, {
      earlyTextMatch: (msg) =>
        matchesDirectCheckinText((msg as any).message || (msg as any).text || '', {
          cfChallenge,
          successContains,
          failContains,
        }) !== null,
      earlySettleMs: 1_500,
    });
    const t_send = Date.now();
    await client.sendMessage(botUsername, { message: expandedCommand });

    let messages: Api.Message[];
    try {
      messages = await replyPromise;
      log.replyLatencyMs = Date.now() - t_send;
    } catch (err) {
      log.replyLatencyMs = Date.now() - t_send;
      if (err instanceof BotReplyTimeoutError && err.partial.length > 0) {
        const parsed = await parseMessages(err.partial, client, signal);
        log.hasMedia = parsed.hasMedia;
        log.commandResponseHtml = parsed.html;
        log.commandResponseImages = parsed.images;
        log.availableButtons = parsed.buttons;

        const partialText = htmlToText(parsed.html || '');
        observe(partialText, 'bot_reply', err.partial);
        if (tryDirectCheckinOutcome(partialText, log, attemptStart, evidenceOptions)) {
          console.log(`[checkin] Bot reply timed out waiting for buttons, matched direct outcome: "${partialText.slice(0, 80)}"`);
          return complete();
        }
      }

      // Some bots answer minutes or hours later, but a Mini App checkin button is a
      // standing entry point (unlike a one-shot verify link): open the one already in
      // the chat rather than failing on the reply that never came.
      if (cfChallenge && err instanceof BotReplyTimeoutError) {
        const standing = await findUrlButtonRecent(client, botUsername, signal, true);
        if (standing) {
          log.cfFromHistory = true;
          log.buttonClicked = standing.web.text;
          const cfRes = await openCheckinPage(await toOpenableUrl(standing.web, standing.msg));
          observe(cfRes.text, 'none');
          let returnReplyText = '';
          if (cfRes.returnTgLink) {
            const returnParsed = parseTgReturnLink(cfRes.returnTgLink);
            if (returnParsed) {
              const returnTarget = returnParsed.bot || botUsername;
              console.log(`[checkin] Mini App return link detected, auto-sending ${returnParsed.startCmd} to ${returnTarget}`);
              try {
                const returnReplyPromise = waitForBotReply(client, returnTarget, replyTimeoutMs, signal);
                await client.sendMessage(returnTarget, { message: returnParsed.startCmd });
                const returnMsgs = await returnReplyPromise;
                observe('', 'bot_reply', returnMsgs);
                if (returnMsgs.length) {
                  returnReplyText = htmlToText((await parseMessages(returnMsgs, client, signal)).html || '');
                }
              } catch (err: any) {
                console.warn(`[checkin] Mini App return auto-completion warning: ${err?.message ?? err}`);
              }
            }
          }
          if (!returnReplyText) {
            returnReplyText = await reclickCheckinButton(client, botUsername, log.buttonClicked ?? checkinButton, replyTimeoutMs, signal);
          }
          observe(returnReplyText, 'bot_reply');
          assertOutcome(cfRes.text, returnReplyText);
          log.totalMs = Date.now() - attemptStart;
          return complete();
        }
      }
      throw err;
    }

    let parsed = await parseMessages(messages, client, signal);
    log.hasMedia = parsed.hasMedia;
    log.commandResponseHtml = parsed.html;
    log.commandResponseImages = parsed.images;
    log.availableButtons = parsed.buttons;

    const commandText = htmlToText(parsed.html || '');
    observe(commandText, 'bot_reply', messages);
    const directKind = matchesDirectCheckinText(commandText, evidenceOptions);
    if (directKind === 'already' || directKind === 'direct_success') {
      tryDirectCheckinOutcome(commandText, log, attemptStart, evidenceOptions);
      console.log(`[checkin] Bot command reply already completed check-in (${directKind}): "${commandText.slice(0, 80)}"`);
      return complete();
    }

    let buttonsMsg = [...messages].reverse().find(m => (m as any).replyMarkup instanceof Api.ReplyInlineMarkup);
    if (!buttonsMsg && tryDirectCheckinOutcome(commandText, log, attemptStart, evidenceOptions)) {
      console.log(`[checkin] Bot replied without inline buttons, matched direct outcome: "${commandText.slice(0, 80)}"`);
      return complete();
    }
    // Some bots keep the actionable menu on a pinned message and reply to the
    // command with plain text. Search that menu before declaring the reply
    // unusable. An empty target means "take any button" for {anyBtn}/{aiBtn};
    // their actual target is resolved after the pinned rows are loaded.
    if (!buttonsMsg && checkinButton.trim()) {
      const pinnedHit = await findPinnedButtonMessage(
        client,
        botUsername,
        checkinButton === '{anyBtn}' || isAiBtn(checkinButton) ? '' : checkinButton,
        isAiBtn(checkinButton),
        signal,
      );
      if (pinnedHit) {
        buttonsMsg = pinnedHit.msg;
        log.pinnedButton = true;
        const pinnedParsed = await parseMessages([pinnedHit.msg], client, signal);
        parsed = {
          html: [parsed.html, pinnedParsed.html].filter(Boolean).join('<hr style="margin:8px 0;border:none;border-top:1px solid #d0d0d0">'),
          hasMedia: parsed.hasMedia || pinnedParsed.hasMedia,
          images: [...parsed.images, ...pinnedParsed.images],
          buttons: pinnedParsed.buttons.length ? pinnedParsed.buttons : parsed.buttons,
        };
        log.commandResponseHtml = parsed.html;
        log.commandResponseImages = parsed.images;
        log.availableButtons = parsed.buttons;
      }
    }
    if (!buttonsMsg) {
      if (tryDirectCheckinOutcome(commandText, log, attemptStart, evidenceOptions)) {
        return complete();
      }
      throw new Error('No message with buttons received');
    }

    if (signal?.aborted) throw new Error('Job cancelled');

    const markup = (buttonsMsg as any).replyMarkup as Api.ReplyInlineMarkup;
    let allBtnRows = markup.rows;

    // Resolve target button text and match mode
    let targetText: string;
    let useExactMatch: boolean;

    if (checkinButton === '{anyBtn}') {
      const flat = allBtnRows.flatMap(row => row.buttons.map((btn: any) => btn.text as string));
      if (!flat.length) throw new Error('No buttons available for {anyBtn}');
      targetText = flat[Math.floor(Math.random() * flat.length)];
      useExactMatch = true;
    } else if (isAiBtn(checkinButton)) {
      const aiStart = Date.now();
      const hint = parseAiBtnHint(checkinButton);
      const aiResult = await selectButtonWithAI(log.availableButtons, log.commandResponseHtml, parsed.images, hint, maxAiRetries);
      targetText = aiResult.button;
      log.aiDurationMs = Date.now() - aiStart;
      log.aiPrompt = aiResult.prompt;
      log.aiResponse = aiResult.response;
      if (aiResult.retries.length) log.aiRetries = aiResult.retries;
      useExactMatch = true;
    } else {
      targetText = checkinButton;
      useExactMatch = false;
    }

    // A reply with no matching button is not a dead end: some bots keep the
    // check-in button on a pinned message instead of sending it in the reply.
    // The reply still wins when it does match -- it is the answer to the command
    // we just sent, whereas a pinned copy can be months old.
    const replyHasMatch = allBtnRows.some((row) =>
      row.buttons.some((btn: any) => buttonMatches(btn, targetText, useExactMatch)),
    );
    if (!replyHasMatch) {
      if (tryDirectCheckinOutcome(commandText, log, attemptStart, evidenceOptions)) {
        return complete();
      }
      const pinnedHit = await findPinnedButtonMessage(
        client,
        botUsername,
        targetText,
        useExactMatch,
        signal,
      );
      if (pinnedHit) {
        buttonsMsg = pinnedHit.msg;
        allBtnRows = pinnedHit.rows;
        log.pinnedButton = true;
        console.log('[checkin] reply has no matching button; falling back to the pinned message');
      }
    }

    const peer = await client.getInputEntity(botUsername);
    let clicked = false;
    // Set when the checkin completes by opening a web URL behind Cloudflare
    // (e.g. a "我不是机器人" link) rather than by a callback.
    let urlToOpen: string | undefined;

    for (const row of allBtnRows) {
      for (const btn of row.buttons) {
        const btnText = (btn as any).text as string;
        const matches = useExactMatch ? btnText === targetText : btnText.includes(targetText);
        if (matches) {
          // A URL or Mini App button carries the web checkin address; neither is
          // clickable via callback, so we open it in a browser (below) to pass the
          // CF check -- which is also how a real client runs a Mini App.
          const web = webButtonOf(btn);
          if (web) {
            urlToOpen = await toOpenableUrl(web, buttonsMsg);
            log.buttonClicked = btnText;
            clicked = true;
            break;
          }
          if (!(btn instanceof Api.KeyboardButtonCallback)) {
            const typeName = (btn as any).className ?? btn.constructor?.name ?? 'unknown';
            throw new Error(
              `Button "${btnText}" is a ${typeName}, not a callback button — only KeyboardButtonCallback can be clicked automatically`,
            );
          }

          // A real client does not tap the instant the message appears, so pause
          // a little before invoking. Costs nothing and reads as human pacing.
          await sleepUnlessAborted(
            CLICK_DELAY_MIN_MS +
              Math.floor(Math.random() * (CLICK_DELAY_MAX_MS - CLICK_DELAY_MIN_MS + 1)),
            signal,
          );

          // Start watching BEFORE invoking to avoid missing a fast response.
          // Edit listener catches any inbound bot edit (not just the buttons message).
          const editPromise = waitForBotMessageEdit(client, buttonsMsg.id, replyTimeoutMs, signal, botPeerId);
          const newMsgPromise = waitForNewBotMessage(client, botUsername, replyTimeoutMs, signal);

          const preClickEditDate = (buttonsMsg as any).editDate as number | undefined;
          const t_click = Date.now();
          let answer: Api.messages.BotCallbackAnswer | null = null;
          let callbackTimedOut = false;
          try {
            answer = await client.invoke(new Api.messages.GetBotCallbackAnswer({
              peer,
              msgId: buttonsMsg.id,
              data: btn.data,
            })) as Api.messages.BotCallbackAnswer;
          } catch (err: any) {
            // BOT_RESPONSE_TIMEOUT means the click reached the bot but it never called
            // answerCallbackQuery -- the check-in may still have registered (the bot edits
            // the message or acts via a follow-up Cloudflare page). Fall through and let
            // the edit/new-message watchers below decide.
            if (!err?.message?.includes('BOT_RESPONSE_TIMEOUT')) throw err;
            callbackTimedOut = true;
          }
          log.buttonClickMs = Date.now() - t_click;
          log.buttonClicked = btnText;
          if (answer?.message) log.callbackAnswer = answer.message;
          observe(answer?.message ?? '', 'callback', [buttonsMsg]);
          console.log(`[checkin] callback answer: message="${answer?.message ?? ''}" url="${(answer as any)?.url ?? ''}" alert=${(answer as any)?.alert ?? false}`);
          clicked = true;
          if (answer?.message && ALREADY_CHECKED_IN_RE.test(answer.message)) {
            console.log(`[checkin] Callback toast indicates already checked in today: "${answer.message}"`);
            log.totalMs = Date.now() - attemptStart;
            return complete();
          }
          // The bot may answer with a URL to open (a web checkin / CF page).
          if ((answer as any)?.url) urlToOpen = (answer as any).url as string;

          // If the bot already confirmed via toast (answer.message), allow a short
          // grace window for any follow-up edit/message; otherwise wait longer.
          const capMs = answer?.message
            ? Math.min(replyTimeoutMs, 5_000)
            : Math.min(replyTimeoutMs, 30_000);
          const capPromise = new Promise<{ msg: null; src: 'cap' }>(r =>
            setTimeout(() => r({ msg: null, src: 'cap' }), capMs),
          );

          // Take whichever response arrives first; track the source for dev logs
          const t_resp = Date.now();
          const taggedEdit = editPromise.then(m => ({ msg: m, src: 'edit' as const }));
          const taggedNew = newMsgPromise.then(m => ({ msg: m, src: 'new_message' as const }));
          const { msg: responseMsg, src: respSrc } = await Promise.race([taggedEdit, taggedNew, capPromise]);
          log.buttonResponseMs = Date.now() - t_resp;
          if (responseMsg && !signal?.aborted) {
            log.buttonResponseSource = respSrc;
            const bp = await parseMessages([responseMsg], client, signal);
            observe(htmlToText(bp.html || ''), 'bot_reply', [responseMsg]);
            if (bp.html || bp.hasMedia) {
              log.buttonResponseHtml = bp.html || undefined;
              log.buttonResponseHasMedia = bp.hasMedia || undefined;
              log.buttonResponseImage = bp.images[0];
              log.buttonResponseButtons = bp.buttons.length ? bp.buttons : undefined;
            }
            if (ALREADY_CHECKED_IN_RE.test(htmlToText(bp.html || ''))) {
              console.log(`[checkin] Button response indicates already checked in today`);
              log.totalMs = Date.now() - attemptStart;
              return complete();
            }
            // A follow-up URL / Mini App button (e.g. "我不是机器人") takes precedence
            // as the step that actually completes the checkin.
            if (!urlToOpen) {
              const followUp = findUrlButton(responseMsg);
              if (followUp) urlToOpen = await toOpenableUrl(followUp, responseMsg);
            }
          }

          // A timed-out callback only counts as a failure if the bot never reacted. If no
          // edit/new message was seen live, re-fetch the message: a changed editDate proves
          // the bot processed the click and the check-in registered.
          if (callbackTimedOut && !responseMsg && !signal?.aborted) {
            const fresh = await client
              .getMessages(botUsername, { ids: [buttonsMsg.id] })
              .then(r => (r as Api.Message[])?.[0] ?? null)
              .catch(() => null);
            const freshEditDate = (fresh as any)?.editDate as number | undefined;
            const wasEdited = !!fresh && !!freshEditDate && freshEditDate !== preClickEditDate;
            if (!wasEdited) {
              throw new Error(`Button "${btnText}" click timed out (BOT_RESPONSE_TIMEOUT) with no response`);
            }
            log.buttonResponseSource = 'edit';
            const bp = await parseMessages([fresh!], client, signal);
            observe(htmlToText(bp.html || ''), 'bot_reply', [fresh!]);
            if (bp.html || bp.hasMedia) {
              log.buttonResponseHtml = bp.html || undefined;
              log.buttonResponseHasMedia = bp.hasMedia || undefined;
              log.buttonResponseImage = bp.images[0];
              log.buttonResponseButtons = bp.buttons.length ? bp.buttons : undefined;
            }
          }
          break;
        }
      }
      if (clicked) break;
    }

    const notFoundLabel = isAiBtn(checkinButton) ? `{aiBtn} -> "${targetText}"` : `"${checkinButton}"`;
    if (!clicked) {
      if (
        tryDirectCheckinOutcome(commandText, log, attemptStart, evidenceOptions) ||
        (log.callbackAnswer &&
          tryDirectCheckinOutcome(log.callbackAnswer, log, attemptStart, evidenceOptions))
      ) {
        return complete();
      }
      throw new Error(`Button ${notFoundLabel} not found in bot reply`);
    }

    // The verify/CF prompt is often one of several follow-up messages, so fall
    // back to scanning recent messages if the raced reply didn't carry it.
    if (cfChallenge && !urlToOpen) {
      const recent = await findUrlButtonRecent(client, botUsername, signal);
      if (recent) urlToOpen = await toOpenableUrl(recent.web, recent.msg);
    }

    // Some bots complete (or unlock) the checkin only after a Cloudflare-gated web
    // page is opened: a "我不是机器人" URL button, or a Mini App button ("Verify",
    // "打开小程序签到") whose page carries the challenge. Open it in the installed
    // browser to pass the check.
    let cfPageText = '';
    let reclickText = '';
    if (urlToOpen) {
      const cfRes = await openCheckinPage(urlToOpen);
      cfPageText = cfRes.text;
      observe(cfPageText, 'none');

      // If the Mini App emitted a Telegram return link (e.g. /start <param>), send it to complete verification
      if (cfRes.returnTgLink) {
        const returnParsed = parseTgReturnLink(cfRes.returnTgLink);
        if (returnParsed) {
          const returnTarget = returnParsed.bot || botUsername;
          console.log(`[checkin] Mini App return link detected, auto-sending ${returnParsed.startCmd} to ${returnTarget}`);
          try {
            const returnReplyPromise = waitForBotReply(client, returnTarget, replyTimeoutMs, signal);
            await client.sendMessage(returnTarget, { message: returnParsed.startCmd });
            const returnMsgs = await returnReplyPromise;
            observe('', 'bot_reply', returnMsgs);
            if (returnMsgs.length) {
              reclickText = htmlToText((await parseMessages(returnMsgs, client, signal)).html || '');
            }
          } catch (err: any) {
            console.warn(`[checkin] Mini App return auto-completion warning: ${err?.message ?? err}`);
          }
        }
      }

      if (!reclickText) {
        // Verify pages only unlock the checkin; re-click the button to register it.
        reclickText = await reclickCheckinButton(client, botUsername, log.buttonClicked ?? checkinButton, replyTimeoutMs, signal);
      }
    }

    // Check success/fail text in callback answer, button response, CF page, or re-click
    observe(reclickText, 'bot_reply');
    assertOutcome(log.callbackAnswer ?? '', htmlToText(log.buttonResponseHtml ?? ''), cfPageText, reclickText);

    log.totalMs = Date.now() - attemptStart;
    return complete();
  } catch (err: any) {
    const evidence = classifyCheckinEvidence(observations, evidenceOptions);
    log.confirmation = { ...evidence, status: 'failed', reason: evidence.status === 'failed' ? evidence.reason : 'Check-in attempt failed.' };
    log.error = err?.message ?? String(err);
    log.errorName = err?.name ?? err?.constructor?.name;
    log.totalMs = Date.now() - attemptStart;
    if (Array.isArray(err?.aiRetries) && err.aiRetries.length) log.aiRetries = err.aiRetries;
    throw new CheckinError(log.error!, log);
  } finally {
    // GramJS throws TIMEOUT when the update loop stops; always swallow here.
    // destroy, not disconnect -- only destroy stops the ping loop (issue #14).
    // Bounded so a wedged client cannot stall the caller that is cleaning up.
    await settleQuietly(client.destroy());
  }
}
