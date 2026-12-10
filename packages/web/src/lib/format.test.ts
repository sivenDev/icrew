import { describe, expect, it } from 'vitest';
import {
  extractLoginFragmentToken,
  formatAgentLabel,
  formatTurnPhase,
  formatTurnResultBadge,
  getPermissionOptionsForAgent,
  getQueuedReason,
  isRecentTimestamp,
  normalizePermissionModeForAgent,
  parseApprovalReplyId,
  shouldSubmitOnEnter,
  validateBotId,
  validateCwd,
} from './format.ts';

describe('format & validation helpers', () => {
  it('validates bot IDs matching /^[a-z0-9][a-z0-9-]{0,26}$/', () => {
    expect(validateBotId('fixer')).toBeNull();
    expect(validateBotId('a')).toBeNull();
    expect(validateBotId('bot-123-abc')).toBeNull();
    expect(validateBotId('a'.repeat(27))).toBeNull();

    expect(validateBotId('')).not.toBeNull();
    expect(validateBotId('-bad')).not.toBeNull();
    expect(validateBotId('BadCase')).not.toBeNull();
    expect(validateBotId('has_underscore')).not.toBeNull();
    expect(validateBotId('a'.repeat(28))).not.toBeNull();
  });

  it('validates cwd as absolute path', () => {
    expect(validateCwd('/srv/demo')).toBeNull();
    expect(validateCwd('/')).toBeNull();
    expect(validateCwd('relative/path')).not.toBeNull();
    expect(validateCwd('~/demo')).not.toBeNull();
    expect(validateCwd('')).not.toBeNull();
  });

  it('explains queued delivery reason based on bot status', () => {
    expect(getQueuedReason({ state: 'idle', machineOnline: false, queued: 1 })).toBe('排队中（机器断线）');
    expect(
      getQueuedReason({ state: 'blocked', blockedKind: 'permission', machineOnline: true, queued: 1 }),
    ).toBe('排队中（bot 在审批）');
    expect(getQueuedReason({ state: 'stopped', machineOnline: true, queued: 1 })).toBe('排队中（未启动）');
    expect(getQueuedReason({ state: 'starting', machineOnline: true, queued: 1 })).toBe('排队中（启动中）');
    expect(getQueuedReason({ state: 'working', machineOnline: true, queued: 1 })).toBe('排队中');
  });

  it('extracts token only from /login#token=...', () => {
    expect(extractLoginFragmentToken('/login', '#token=dev')).toBe('dev');
    expect(extractLoginFragmentToken('/login', '#foo=1&token=abc123')).toBe('abc123');
    expect(extractLoginFragmentToken('/', '#token=dev')).toBeNull();
    expect(extractLoginFragmentToken('/login', '')).toBeNull();
    expect(extractLoginFragmentToken('/login', '#token=')).toBeNull();
  });

  it('W5: submits on Enter only on fine-pointer (desktop) without Shift or IME composing', () => {
    expect(
      shouldSubmitOnEnter({ key: 'Enter', shiftKey: false, isComposing: false, isCoarsePointer: false }),
    ).toBe(true);
    // Touch/mobile device: Enter inserts newline
    expect(
      shouldSubmitOnEnter({ key: 'Enter', shiftKey: false, isComposing: false, isCoarsePointer: true }),
    ).toBe(false);
    // Desktop Shift+Enter inserts newline
    expect(
      shouldSubmitOnEnter({ key: 'Enter', shiftKey: true, isComposing: false, isCoarsePointer: false }),
    ).toBe(false);
    // IME composition Enter does not submit
    expect(
      shouldSubmitOnEnter({ key: 'Enter', shiftKey: false, isComposing: true, isCoarsePointer: false }),
    ).toBe(false);
  });

  it('P2a: formats turn phase with countdown, turn result badges, recency, and approval replyTo', () => {
    const now = Date.parse('2026-12-10T04:00:00.000Z');
    expect(formatTurnPhase('waiting', '2026-12-10T04:02:15.000Z', now)).toBe('等待中（剩 2分15秒）');
    expect(formatTurnPhase('waiting', '2026-12-10T04:00:30.000Z', now)).toBe('等待中（剩 30秒）');
    expect(formatTurnPhase('working')).toBe('思考中');
    expect(formatTurnPhase('blocked')).toBe('等审批');
    expect(formatTurnPhase('collecting')).toBe('整理中');

    expect(formatTurnResultBadge('passed')).toBe('跳过');
    expect(formatTurnResultBadge('busy')).toBe('忙');
    expect(formatTurnResultBadge('failed')).toBe('失败');
    expect(formatTurnResultBadge('timeout')).toBe('超时');
    expect(formatTurnResultBadge('spoke')).toBeNull();

    expect(isRecentTimestamp('2026-12-10T03:59:40.000Z', now)).toBe(true);
    expect(isRecentTimestamp('2026-12-10T03:59:00.000Z', now)).toBe(false);

    expect(parseApprovalReplyId('approval:a_123')).toBe('a_123');
    expect(parseApprovalReplyId('m_need1')).toBeNull();
    expect(parseApprovalReplyId(undefined)).toBeNull();
  });

  it('P2b: restricts Codex permission modes to default/bypass and resets acceptEdits to default', () => {
    expect(getPermissionOptionsForAgent('claude').map((o) => o.value)).toEqual([
      'default',
      'acceptEdits',
      'bypass',
    ]);
    expect(getPermissionOptionsForAgent('codex').map((o) => o.value)).toEqual([
      'default',
      'bypass',
    ]);

    expect(normalizePermissionModeForAgent('codex', 'acceptEdits')).toBe('default');
    expect(normalizePermissionModeForAgent('codex', 'default')).toBe('default');
    expect(normalizePermissionModeForAgent('codex', 'bypass')).toBe('bypass');
    expect(normalizePermissionModeForAgent('claude', 'acceptEdits')).toBe('acceptEdits');

    expect(formatAgentLabel('claude')).toBe('Claude');
    expect(formatAgentLabel('codex')).toBe('Codex');
  });
});
