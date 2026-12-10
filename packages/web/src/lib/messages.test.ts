import { describe, expect, it } from 'vitest';
import type { Bot, Message } from '@crew/shared';
import {
  classifyMessageRenderKind,
  getRelayDeliveryView,
  getRelayHeaderInfo,
} from './messages.ts';

function makeBot(id: string, name: string, agent: Bot['agent'] = 'claude'): Bot {
  return {
    id,
    name,
    role: '',
    persona: '',
    agent,
    machine: null,
    cwd: '/srv/demo',
    permissionMode: 'default',
    terminal: 't1',
    status: { state: 'idle', machineOnline: true, queued: 0 },
    createdAt: '2026-12-10T00:00:00.000Z',
    roomsEnabled: true,
    relayEnabled: true,
    ver: 1,
  };
}

function makeBaseMsg(overrides: Partial<Message> = {}): Message {
  return {
    id: 'm1',
    chatId: 'dm-reviewer',
    seq: 1,
    rev: 1,
    ts: '2026-12-10T00:00:00.000Z',
    from: { kind: 'bot', id: 'reviewer' },
    trust: 'bot',
    type: 'text',
    text: 'hello',
    ...overrides,
  };
}

describe('relay message classification & presentation', () => {
  it('routes messages with relay field to relay branch separate from user and normal bot messages', () => {
    const relayMsg = makeBaseMsg({
      from: { kind: 'bot', id: 'fixer' },
      trust: 'bot',
      relay: { from: 'fixer', hop: 1 },
      delivery: 'delivered',
    });
    const normalBotMsg = makeBaseMsg();
    const userMsg = makeBaseMsg({ from: { kind: 'user' }, trust: 'user', delivery: 'delivered' });
    const noticeMsg = makeBaseMsg({ from: { kind: 'system' }, trust: 'system', type: 'notice' });
    const needMsg = makeBaseMsg({
      type: 'need',
      need: { question: '选哪个？', options: ['A', 'B'] },
    });

    expect(classifyMessageRenderKind(relayMsg)).toBe('relay');
    expect(classifyMessageRenderKind(normalBotMsg)).toBe('bot');
    expect(classifyMessageRenderKind(userMsg)).toBe('user');
    expect(classifyMessageRenderKind(noticeMsg)).toBe('notice');
    expect(classifyMessageRenderKind(needMsg)).toBe('need');
  });

  it('formats sender header and hop=2 reply flag for relay messages', () => {
    const bots = {
      fixer: makeBot('fixer', 'Fixer'),
      coder: makeBot('coder', 'Coder', 'codex'),
    };

    const hop1 = makeBaseMsg({
      from: { kind: 'bot', id: 'fixer' },
      relay: { from: 'fixer', hop: 1 },
    });
    expect(getRelayHeaderInfo(hop1, bots)).toMatchObject({
      senderId: 'fixer',
      senderName: 'Fixer',
      senderLabel: '来自 Fixer（bot）',
      hop: 1,
      isReply: false,
    });

    const hop2 = makeBaseMsg({
      from: { kind: 'bot', id: 'coder' },
      relay: { from: 'coder', hop: 2 },
    });
    expect(getRelayHeaderInfo(hop2, bots)).toMatchObject({
      senderId: 'coder',
      senderName: 'Coder',
      senderLabel: '来自 Coder（bot）',
      hop: 2,
      isReply: true,
    });

    // Fallback when sender bot has since been deleted
    const deletedSender = makeBaseMsg({
      from: { kind: 'bot', id: 'ghost' },
      relay: { from: 'ghost', hop: 1 },
    });
    expect(getRelayHeaderInfo(deletedSender, bots).senderLabel).toBe('来自 ghost（bot）');
  });

  it('maps all relay delivery states with deliveryNote and NEVER exposes retry', () => {
    expect(
      getRelayDeliveryView(
        { delivery: 'queued' },
        { state: 'stopped', machineOnline: true, queued: 1 },
      ),
    ).toEqual({
      tone: 'queued',
      label: '排队中（未启动）',
      note: undefined,
      canRetry: false,
    });

    expect(getRelayDeliveryView({ delivery: 'sending' })).toEqual({
      tone: 'sending',
      label: '发送中…',
      note: undefined,
      canRetry: false,
    });

    expect(getRelayDeliveryView({ delivery: 'delivered' })).toEqual({
      tone: 'delivered',
      label: '已送达',
      note: undefined,
      canRetry: false,
    });

    expect(
      getRelayDeliveryView({ delivery: 'failed', deliveryNote: '终端已退出' }),
    ).toEqual({
      tone: 'failed',
      label: '投递失败',
      note: '终端已退出',
      canRetry: false,
    });

    expect(
      getRelayDeliveryView({ delivery: 'unknown', deliveryNote: '发送期间服务重启' }),
    ).toEqual({
      tone: 'unknown',
      label: '投递结果未知',
      note: '发送期间服务重启',
      canRetry: false,
    });

    expect(getRelayDeliveryView({ delivery: undefined })).toBeNull();
  });
});
