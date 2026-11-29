import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => {
  const handlers: Array<{ handler: (event: any) => unknown; name: string }> = [];
  const client = {
    connect: vi.fn().mockResolvedValue(undefined),
    destroy: vi.fn().mockResolvedValue(undefined),
    getPeerId: vi.fn().mockResolvedValue('fixture-peer'),
    getInputEntity: vi.fn().mockResolvedValue({}),
    getMessages: vi.fn().mockResolvedValue([]),
    sendMessage: vi.fn(),
    invoke: vi.fn(),
    addEventHandler: vi.fn((handler, event) => handlers.push({ handler, name: event.constructor.name })),
    removeEventHandler: vi.fn((handler) => {
      const index = handlers.findIndex((entry) => entry.handler === handler);
      if (index >= 0) handlers.splice(index, 1);
    }),
  };
  return { handlers, client };
});
vi.mock('../db/database', () => ({ db: { prepare: () => ({ get: () => undefined, all: () => [], run: () => {} }) } }));
vi.mock('telegram', async (importOriginal) => {
  const original = await importOriginal<typeof import('telegram')>();
  return { ...original, TelegramClient: vi.fn(function () { return fixture.client; }), utils: { ...original.utils, getPeerId: () => 'fixture-peer' } };
});
vi.mock('telegram/sessions', () => ({ StringSession: vi.fn(function () { return {}; }) }));
vi.mock('../jobs/custom', () => ({ parseTgReturnLink: () => undefined }));

import { Api } from 'telegram';
import { CheckinError, classifyCheckinEvidence, runCheckin, type CheckinEvidenceObservation } from '../jobs/checkin';

const reply = (text: string, ids: number[] = [7]): CheckinEvidenceObservation => ({ text, source: 'bot_reply', messageIds: ids });

beforeEach(() => {
  vi.useFakeTimers();
  fixture.handlers.splice(0);
  vi.clearAllMocks();
  fixture.client.connect.mockResolvedValue(undefined);
  fixture.client.destroy.mockResolvedValue(undefined);
  fixture.client.getMessages.mockResolvedValue([]);
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe('check-in business confirmation evidence', () => {
  it('confirms explicit direct success and timestamps the observation', () => {
    const evidence = classifyCheckinEvidence([reply('✅ 签到成功，积分 +1')]);
    expect(evidence).toMatchObject({ status: 'confirmed', source: 'bot_reply', matchedRule: 'DIRECT_CHECKIN_SUCCESS_RE', messageIds: [7] });
    expect(Number.isFinite(Date.parse(evidence.observedAt))).toBe(true);
  });
  it.each(['今日已签到，请明天再来', 'already checked in today'])('distinguishes already confirmed: %s', (text) => {
    expect(classifyCheckinEvidence([reply(text)]).status).toBe('already_confirmed');
  });
  it('gives configured failure precedence over success and already text', () => {
    expect(classifyCheckinEvidence([reply('今日已签 完成 账户封禁')], { successContains: '完成', failContains: '封禁' }))
      .toMatchObject({ status: 'failed', source: 'configured_rule', matchedRule: 'failContains' });
  });
  it('gives configured success rule precedence and supports page evidence', () => {
    expect(classifyCheckinEvidence([{ text: '业务登记完成', source: 'none' }], { successContains: '登记完成', cfChallenge: true }))
      .toMatchObject({ status: 'confirmed', source: 'configured_rule', matchedRule: 'successContains' });
  });
  it.each(['OK', '已收到', '按钮已处理', '处理中'])('does not turn a callback ACK into business success: %s', (text) => {
    expect(classifyCheckinEvidence([{ text, source: 'callback' }])).toMatchObject({ status: 'unconfirmed', source: 'callback' });
  });
  it('recognizes explicit callback business text without treating any toast as proof', () => {
    expect(classifyCheckinEvidence([{ text: '签到成功', source: 'callback' }])).toMatchObject({ status: 'confirmed', source: 'callback' });
  });
  it.each([
    '签到失败，请点击签到成功按钮',
    '未签到',
    '尚未签到',
    '未签到 已签到示例',
    '操作失败 check-in succeeded',
    '操作失败，但文案包含签到成功',
    '点击按钮即可签到成功',
  ])('does not infer success from negative or instructional text: %s', (text) => {
    expect(classifyCheckinEvidence([reply(text)]).status).toBe('unconfirmed');
  });
  it('preserves configured success-rule compatibility while fail rule wins when both match', () => {
    expect(classifyCheckinEvidence([reply('操作失败，但服状态=已登记')], { successContains: '服状态=已登记' }))
      .toMatchObject({ status: 'confirmed', source: 'configured_rule', matchedRule: 'successContains' });
    expect(classifyCheckinEvidence([reply('操作失败，服状态=已登记')], { successContains: '服状态=已登记', failContains: '操作失败' }))
      .toMatchObject({ status: 'failed', source: 'configured_rule', matchedRule: 'failContains' });
  });
  it('keeps empty observations unknown rather than successful', () => {
    expect(classifyCheckinEvidence([])).toMatchObject({ status: 'unconfirmed', source: 'none' });
    expect(classifyCheckinEvidence([reply('')])).toMatchObject({ status: 'unconfirmed' });
  });
  it('does not promote a web challenge page through generic bot matching', () => {
    expect(classifyCheckinEvidence([{ text: '签到成功', source: 'none' }]).status).toBe('unconfirmed');
  });
  it('redacts URLs, credentials and init data and caps the stored excerpt', () => {
    const evidence = classifyCheckinEvidence([reply('签到成功 https://example.test/app?token=abc#tgWebAppData=SECRET initData=hidden&hash=alsohidden password=pass token=ABC Bearer JWT ' + 'x'.repeat(300))]);
    expect(evidence.excerpt!.length).toBeLessThanOrEqual(200);
    for (const secret of ['SECRET', 'alsohidden', 'pass ', 'ABC', 'JWT', 'example.test']) expect(evidence.excerpt).not.toContain(secret);
  });
  it('redacts known credentials even without a key label and filters message ids', () => {
    const evidence = classifyCheckinEvidence([reply('签到成功 sensitive-api sensitive-session', [7, 7, 0, -1, Number.NaN, Number.MAX_SAFE_INTEGER + 1, 8])], { secretValues: ['sensitive-api', 'sensitive-session'] });
    expect(evidence.messageIds).toEqual([7, 8]);
    expect(evidence.excerpt).not.toContain('sensitive');
  });
});

function message(text: string, withButton = false) {
  return { id: 21, message: text, date: Math.floor(Date.now() / 1000), peerId: {},
    ...(withButton ? { replyMarkup: new Api.ReplyInlineMarkup({ rows: [new Api.KeyboardButtonRow({ buttons: [new Api.KeyboardButtonCallback({ text: '签到', data: Buffer.from('sign') })] })] }) } : {}) };
}
function sendReply(text: string, withButton = false) {
  fixture.client.sendMessage.mockImplementation(async () => {
    const listeners = fixture.handlers.filter((entry) => entry.name === 'NewMessage');
    for (const entry of listeners) await entry.handler({ message: message(text, withButton) });
    return { id: 10 };
  });
}
async function run(successContains?: string, failContains?: string) {
  const pending = runCheckin(1, 'sensitive-api', 'sensitive-session', 'fixture_bot', 100, '/checkin', '签到', 1, 0, undefined, undefined, undefined, successContains, failContains);
  const settled = pending.then((log) => ({ log }), (error: unknown) => ({ error }));
  await vi.runAllTimersAsync();
  return settled;
}

describe('runCheckin confirmation on real control-flow paths', () => {
  it.each([['签到成功', 'confirmed'], ['今日已签到', 'already_confirmed']] as const)('annotates direct/partial completion for %s', async (text, status) => {
    sendReply(text);
    const result = await run();
    expect(result).toHaveProperty('log.confirmation.status', status);
    if ('log' in result) expect(result.log.confirmation?.messageIds).toEqual([21]);
    expect(fixture.client.sendMessage).toHaveBeenCalledOnce();
    expect(fixture.client.destroy).toHaveBeenCalledOnce();
  });
  it('returns compatibility success with unconfirmed evidence for a plain button ACK', async () => {
    sendReply('请选择签到', true);
    fixture.client.invoke.mockResolvedValue({ message: 'OK' });
    const result = await run();
    expect(result).toHaveProperty('log.confirmation.status', 'unconfirmed');
    expect(result).toHaveProperty('log.confirmation.source', 'callback');
    expect(fixture.client.sendMessage).toHaveBeenCalledOnce();
  });
  it('annotates the callback already-completed early return', async () => {
    sendReply('请选择签到', true);
    fixture.client.invoke.mockResolvedValue({ message: '今日已签到' });
    expect(await run()).toHaveProperty('log.confirmation.status', 'already_confirmed');
  });
  it('keeps failed evidence on the original CheckinError log', async () => {
    sendReply('签到成功，但账户封禁');
    const result = await run('签到成功', '账户封禁');
    expect(result).toHaveProperty('error');
    if ('error' in result) {
      expect(result.error).toBeInstanceOf(CheckinError);
      expect((result.error as CheckinError).log.confirmation).toMatchObject({ status: 'failed', source: 'configured_rule' });
      expect((result.error as CheckinError).log.commandResponseHtml).toContain('账户封禁');
    }
  });
});
