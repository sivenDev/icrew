import { describe, expect, it } from 'vitest';
import type { Approval, Bot, Chat, Machine, Message, RoomChat, ServerEvent } from '@crew/shared';
import {
  applyMessagesPage,
  applyMessagesSync,
  applyNeedAnswerResponse,
  applyReconnectRecovery,
  applyServerEvent,
  createInitialStoreState,
  selectPendingApprovalCount,
  selectSortedChats,
} from './store.ts';

function makeBot(
  id: string,
  ver: number,
  state: Bot['status']['state'] = 'idle',
  roomsEnabled = true,
  relayEnabled = true,
): Bot {
  return {
    id,
    name: id.toUpperCase(),
    role: 'engineer',
    persona: '',
    agent: 'claude',
    machine: null,
    cwd: '/srv/demo',
    permissionMode: 'default',
    terminal: 't1',
    status: { state, machineOnline: true, queued: 0 },
    createdAt: '2026-12-10T00:00:00.000Z',
    roomsEnabled,
    relayEnabled,
    ver,
  };
}

function makeRoom(id: string, ver: number, lastTs?: string, members: string[] = ['fixer', 'reviewer']): RoomChat {
  return {
    id,
    kind: 'room',
    title: '演示群',
    goal: '讨论方案',
    members,
    cycle: null,
    dispatchedThroughSeq: 0,
    pendingUserCount: 0,
    lastMessage: lastTs ? { text: 'hello room', ts: lastTs, fromKind: 'bot' } : undefined,
    lastSeq: 2,
    readThroughSeq: 1,
    unread: 1,
    ver,
  };
}

function makeChat(botId: string, ver: number, lastTs?: string): Chat {
  return {
    id: `dm-${botId}`,
    kind: 'dm',
    botId,
    title: botId.toUpperCase(),
    lastMessage: lastTs ? { text: 'hi', ts: lastTs, fromKind: 'bot' } : undefined,
    lastSeq: 10,
    readThroughSeq: 5,
    unread: 5,
    ver,
  };
}

function makeMsg(id: string, seq: number, rev: number, delivery: Message['delivery'] = 'queued'): Message {
  return {
    id,
    chatId: 'dm-fixer',
    seq,
    rev,
    ts: `2026-12-10T00:00:${String(seq).padStart(2, '0')}.000Z`,
    from: { kind: 'user' },
    trust: 'user',
    type: 'text',
    text: `msg-${seq}`,
    delivery,
  };
}

function makeApproval(id: string, ver: number, state: Approval['state'] = 'pending'): Approval {
  return {
    id,
    botId: 'fixer',
    chatId: 'dm-fixer',
    kind: 'permission',
    title: 'Bash command',
    body: [],
    riskTags: [],
    screen: 'screen',
    options: [{ id: 'yes', label: 'Yes' }],
    state,
    createdAt: '2026-12-10T00:00:00.000Z',
    ver,
  };
}

function makeMachine(name: string, ver: number, online = true): Machine {
  return { name, local: name === 'local', online, ver };
}

describe('store ver/rev merge rules', () => {
  it('merges Bot / Chat / Approval / Machine strictly by larger ver', () => {
    let state = createInitialStoreState();
    state = applyServerEvent(state, { type: 'bot.upsert', bot: makeBot('fixer', 10, 'working') });
    // Older ver ignored
    state = applyServerEvent(state, { type: 'bot.upsert', bot: makeBot('fixer', 9, 'idle') });
    expect(state.bots['fixer']?.status.state).toBe('working');
    // Newer ver wins
    state = applyServerEvent(state, { type: 'bot.upsert', bot: makeBot('fixer', 11, 'done') });
    expect(state.bots['fixer']?.status.state).toBe('done');

    state = applyServerEvent(state, { type: 'machine.upsert', machine: makeMachine('remote', 5, true) });
    state = applyServerEvent(state, { type: 'machine.upsert', machine: makeMachine('remote', 4, false) });
    expect(state.machines['remote']?.online).toBe(true);
    state = applyServerEvent(state, { type: 'machine.upsert', machine: makeMachine('remote', 6, false) });
    expect(state.machines['remote']?.online).toBe(false);
  });

  it('merges Messages by rev and ignores updates outside the loaded window', () => {
    let state = createInitialStoreState();
    const initialPage = applyMessagesPage(
      undefined,
      {
        messages: [makeMsg('m10', 10, 20, 'queued'), makeMsg('m11', 11, 21, 'queued')],
        hasMore: true,
        rev: 21,
      },
      'initial',
    );
    state = { ...state, messagesByChat: { 'dm-fixer': initialPage } };

    // Out-of-window message (seq 5 < minLoadedSeq 10 with hasMore=true) must be ignored
    state = applyServerEvent(state, {
      type: 'message.upsert',
      message: makeMsg('m5', 5, 99, 'delivered'),
    });
    expect(state.messagesByChat['dm-fixer']?.byId['m5']).toBeUndefined();
    expect(state.messagesByChat['dm-fixer']?.syncRev).toBe(21);

    // Older rev for in-window message ignored
    state = applyServerEvent(state, {
      type: 'message.upsert',
      message: makeMsg('m10', 10, 19, 'failed'),
    });
    expect(state.messagesByChat['dm-fixer']?.byId['m10']?.delivery).toBe('queued');

    // Larger rev for in-window message wins, AND syncRev stays 21 (never updated by SSE!)
    state = applyServerEvent(state, {
      type: 'message.upsert',
      message: makeMsg('m10', 10, 25, 'delivered'),
    });
    expect(state.messagesByChat['dm-fixer']?.byId['m10']?.delivery).toBe('delivered');
    expect(state.messagesByChat['dm-fixer']?.syncRev).toBe(21);

    // Prepending older page expands the window downward and updates syncRev
    const prepended = applyMessagesPage(
      state.messagesByChat['dm-fixer'],
      {
        messages: [makeMsg('m5', 5, 100, 'delivered'), makeMsg('m9', 9, 18, 'delivered')],
        hasMore: false,
        rev: 100,
      },
      'prepend',
    );
    expect(prepended.minLoadedSeq).toBe(5);
    expect(prepended.hasMore).toBe(false);
    expect(prepended.syncRev).toBe(100);
    expect(prepended.ordered.map((m) => m.seq)).toEqual([5, 9, 10, 11]);
  });

  it('executes 8.3 reconnect recovery: replace approvals wholesale, sync active chat, then replay buffered events', () => {
    let state = createInitialStoreState();
    state = {
      ...state,
      bots: { fixer: makeBot('fixer', 10, 'idle'), oldbot: makeBot('oldbot', 5, 'stopped') },
      chats: { 'dm-fixer': makeChat('fixer', 10), 'dm-oldbot': makeChat('oldbot', 5) },
      approvals: { staleAp: makeApproval('staleAp', 50, 'pending') },
      messagesByChat: {
        'dm-fixer': applyMessagesPage(
          undefined,
          { messages: [makeMsg('m1', 1, 10, 'queued')], hasMore: false, rev: 10 },
          'initial',
        ),
      },
    };

    const bufferedEvents: ServerEvent[] = [
      // Arrived via SSE while snapshot was in flight: bot became working at ver 25
      { type: 'bot.upsert', bot: makeBot('fixer', 25, 'working') },
      // Brand new approval arrived during recovery
      { type: 'approval.upsert', approval: makeApproval('ap2', 30, 'pending') },
      // Message update arrived after sync response
      { type: 'message.upsert', message: makeMsg('m2', 2, 16, 'delivered') },
    ];

    const recovered = applyReconnectRecovery(
      state,
      {
        bots: [makeBot('fixer', 20, 'idle')],
        chats: [makeChat('fixer', 20, '2026-12-10T01:00:00.000Z')],
        approvals: [makeApproval('ap1', 15, 'pending')],
        machines: [makeMachine('local', 1, true)],
        activeChatSync: {
          chatId: 'dm-fixer',
          sync: {
            messages: [makeMsg('m1', 1, 12, 'delivered'), makeMsg('m2', 2, 15, 'queued')],
            rev: 15,
          },
        },
      },
      bufferedEvents,
    );

    // Deleted bot/chat pruned by snapshot
    expect(recovered.bots['oldbot']).toBeUndefined();
    expect(recovered.chats['dm-oldbot']).toBeUndefined();
    // Buffered bot.upsert (ver 25) beat snapshot (ver 20)
    expect(recovered.bots['fixer']?.status.state).toBe('working');
    // Stale approval replaced wholesale by snapshot (ap1), then buffered ap2 merged in
    expect(recovered.approvals['staleAp']).toBeUndefined();
    expect(Object.keys(recovered.approvals).sort()).toEqual(['ap1', 'ap2']);
    expect(selectPendingApprovalCount(recovered)).toBe(2);
    // Active chat synced to rev 15, then buffered message rev 16 applied (syncRev stays 15)
    expect(recovered.messagesByChat['dm-fixer']?.syncRev).toBe(15);
    expect(recovered.messagesByChat['dm-fixer']?.byId['m1']?.delivery).toBe('delivered');
    expect(recovered.messagesByChat['dm-fixer']?.byId['m2']?.delivery).toBe('delivered');
  });

  it('W1: evicts non-active loaded chats on reconnect recovery so switching back reloads fresh data', () => {
    let state = createInitialStoreState();
    const reviewerMsg: Message = {
      ...makeMsg('r1', 1, 5, 'delivered'),
      chatId: 'dm-reviewer',
    };
    state = {
      ...state,
      bots: { fixer: makeBot('fixer', 10), reviewer: makeBot('reviewer', 10) },
      chats: { 'dm-fixer': makeChat('fixer', 10), 'dm-reviewer': makeChat('reviewer', 10) },
      messagesByChat: {
        'dm-fixer': applyMessagesPage(
          undefined,
          { messages: [makeMsg('m1', 1, 10, 'delivered')], hasMore: false, rev: 10 },
          'initial',
        ),
        'dm-reviewer': applyMessagesPage(
          undefined,
          { messages: [reviewerMsg], hasMore: false, rev: 5 },
          'initial',
        ),
      },
    };

    const recovered = applyReconnectRecovery(
      state,
      {
        bots: [makeBot('fixer', 11), makeBot('reviewer', 11)],
        chats: [makeChat('fixer', 11), makeChat('reviewer', 11)],
        approvals: [],
        machines: [],
        activeChatId: 'dm-fixer',
        activeChatSync: {
          chatId: 'dm-fixer',
          sync: { messages: [makeMsg('m2', 2, 11, 'queued')], rev: 11 },
        },
      },
      [],
    );

    // Active chat kept and synced
    expect(recovered.messagesByChat['dm-fixer']?.loaded).toBe(true);
    expect(recovered.messagesByChat['dm-fixer']?.byId['m2']).toBeDefined();
    // Non-active previously loaded chat evicted so opening it triggers a fresh page load
    expect(recovered.messagesByChat['dm-reviewer']).toBeUndefined();
    // Chat metadata itself still exists in chats map
    expect(recovered.chats['dm-reviewer']).toBeDefined();
  });

  it('W2: recovers an SSE message missed during initial page load via follow-up sync', () => {
    let state = createInitialStoreState();
    // SSE message rev 11 arrives BEFORE initial page completes (chat not loaded -> dropped)
    state = applyServerEvent(state, {
      type: 'message.upsert',
      message: makeMsg('m11', 11, 11, 'queued'),
    });
    expect(state.messagesByChat['dm-fixer']).toBeUndefined();

    // Initial page (snapshotted at rev 10) arrives and sets loaded=true
    const afterPage = applyMessagesPage(
      state.messagesByChat['dm-fixer'],
      { messages: [makeMsg('m10', 10, 10, 'delivered')], hasMore: true, rev: 10 },
      'initial',
    );
    state = { ...state, messagesByChat: { 'dm-fixer': afterPage } };

    // A newer SSE message rev 12 arrives after loaded=true
    state = applyServerEvent(state, {
      type: 'message.upsert',
      message: makeMsg('m12', 12, 12, 'queued'),
    });

    // Follow-up sync?afterRev=10 catches missed rev 11 and merges without downgrading rev 12
    const afterSync = applyMessagesSync(state.messagesByChat['dm-fixer'], {
      messages: [makeMsg('m11', 11, 11, 'delivered'), makeMsg('m12', 12, 12, 'queued')],
      rev: 12,
    });

    expect(afterSync.ordered.map((m) => m.seq)).toEqual([10, 11, 12]);
    expect(afterSync.byId['m11']?.delivery).toBe('delivered');
    expect(afterSync.syncRev).toBe(12);
  });

  it('sorts chats by lastMessage.ts descending and updates syncRev on applyMessagesSync', () => {
    let state = createInitialStoreState();
    state = applyServerEvent(state, {
      type: 'chat.upsert',
      chat: makeChat('fixer', 1, '2026-12-10T01:00:00.000Z'),
    });
    state = applyServerEvent(state, {
      type: 'chat.upsert',
      chat: makeChat('reviewer', 1, '2026-12-10T02:00:00.000Z'),
    });
    expect(selectSortedChats(state).map((c) => c.id)).toEqual(['dm-reviewer', 'dm-fixer']);

    const page = applyMessagesPage(
      undefined,
      { messages: [makeMsg('m5', 5, 5, 'queued')], hasMore: true, rev: 5 },
      'initial',
    );
    const synced = applyMessagesSync(page, {
      messages: [makeMsg('m2', 2, 8, 'delivered'), makeMsg('m5', 5, 9, 'delivered')],
      rev: 9,
    });
    expect(synced.syncRev).toBe(9);
    expect(synced.byId['m2']).toBeUndefined(); // outside loaded window
    expect(synced.byId['m5']?.delivery).toBe('delivered');
  });

  it('P2a: merges DmChat & RoomChat union by ver, sorts mixed list, and applies AnswerNeedResponse', () => {
    let state = createInitialStoreState();
    state = applyServerEvent(state, {
      type: 'chat.upsert',
      chat: makeChat('fixer', 1, '2026-12-10T01:00:00.000Z'),
    });
    const room1 = makeRoom('room-abcd2345', 10, '2026-12-10T02:30:00.000Z');
    state = applyServerEvent(state, { type: 'chat.upsert', chat: room1 });
    // Older ver ignored
    state = applyServerEvent(state, {
      type: 'chat.upsert',
      chat: { ...room1, title: '旧标题', ver: 9 },
    });
    expect(state.chats['room-abcd2345']?.title).toBe('演示群');
    // Newer ver with empty members (after bot deletion) & cycle update wins
    state = applyServerEvent(state, {
      type: 'chat.upsert',
      chat: { ...room1, members: [], pendingUserCount: 2, ver: 12 },
    });
    const updatedRoom = state.chats['room-abcd2345'];
    expect(updatedRoom?.kind).toBe('room');
    if (updatedRoom?.kind === 'room') {
      expect(updatedRoom.members).toEqual([]);
      expect(updatedRoom.pendingUserCount).toBe(2);
    }
    // Mixed DM + Room sorted by lastMessage.ts desc
    expect(selectSortedChats(state).map((c) => c.id)).toEqual(['room-abcd2345', 'dm-fixer']);

    // Load a need card in room and immediately apply AnswerNeedResponse
    const needMsg: Message = {
      id: 'm_need1',
      chatId: 'room-abcd2345',
      seq: 1,
      rev: 1,
      ts: '2026-12-10T02:00:00.000Z',
      from: { kind: 'bot', id: 'fixer' },
      trust: 'bot',
      type: 'need',
      text: '用哪个方案？',
      need: { question: '用哪个方案？', options: ['方案 A', '方案 B'] },
    };
    state = {
      ...state,
      messagesByChat: {
        'room-abcd2345': applyMessagesPage(
          undefined,
          { messages: [needMsg], hasMore: false, rev: 1 },
          'initial',
        ),
      },
    };
    const answeredNeed: Message = {
      ...needMsg,
      rev: 3,
      need: {
        ...needMsg.need!,
        answer: {
          option: '方案 A',
          messageId: 'm_ans1',
          answeredAt: '2026-12-10T02:05:00.000Z',
        },
      },
    };
    const answerMsg: Message = {
      id: 'm_ans1',
      chatId: 'room-abcd2345',
      seq: 2,
      rev: 2,
      ts: '2026-12-10T02:05:00.000Z',
      from: { kind: 'user' },
      trust: 'user',
      type: 'text',
      text: '方案 A',
      replyTo: 'm_need1',
      clientId: 'cid-1',
    };
    state = applyNeedAnswerResponse(state, 'room-abcd2345', {
      answer: answerMsg,
      need: answeredNeed,
    });
    const chatState = state.messagesByChat['room-abcd2345']!;
    expect(chatState.ordered.map((m) => m.id)).toEqual(['m_need1', 'm_ans1']);
    expect(chatState.byId['m_need1']?.need?.answer?.option).toBe('方案 A');
    expect(chatState.byId['m_need1']?.need?.answer?.answeredAt).toBe('2026-12-10T02:05:00.000Z');
  });
});
