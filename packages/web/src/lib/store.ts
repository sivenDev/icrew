import type {
  AnswerNeedResponse,
  Approval,
  Bot,
  Chat,
  Machine,
  Message,
  MessagesPage,
  ServerEvent,
  SyncResponse,
} from '@crew/shared';
import { isActiveApproval } from './format.ts';

export interface ChatMessagesState {
  byId: Record<string, Message>;
  ordered: Message[];
  hasMore: boolean;
  loaded: boolean;
  /** Last rev returned by HTTP /messages or /sync (NEVER derived from SSE events) */
  syncRev: number;
  /** Minimum seq currently loaded in the window (null if no messages loaded) */
  minLoadedSeq: number | null;
}

export interface CrewStoreState {
  bots: Record<string, Bot>;
  chats: Record<string, Chat>;
  approvals: Record<string, Approval>;
  machines: Record<string, Machine>;
  messagesByChat: Record<string, ChatMessagesState>;
}

export function createInitialStoreState(): CrewStoreState {
  return {
    bots: {},
    chats: {},
    approvals: {},
    machines: {},
    messagesByChat: {},
  };
}

export function createEmptyChatMessages(): ChatMessagesState {
  return {
    byId: {},
    ordered: [],
    hasMore: false,
    loaded: false,
    syncRev: 0,
    minLoadedSeq: null,
  };
}

/** Merge an entity into a map by `ver`: strictly larger `ver` wins. */
export function mergeEntityByVer<T extends { ver: number }>(
  map: Record<string, T>,
  key: string,
  incoming: T,
): Record<string, T> {
  const existing = map[key];
  if (existing && existing.ver >= incoming.ver) {
    return map;
  }
  return { ...map, [key]: incoming };
}

/**
 * Merge a full snapshot list (bots / chats / machines):
 * Keeps only IDs present in the snapshot (cleaning up entities removed while offline),
 * while still honoring `ver` against any newer local copy.
 */
export function applySnapshotByVer<T extends { ver: number }>(
  existingMap: Record<string, T>,
  snapshotList: readonly T[],
  getKey: (item: T) => string,
): Record<string, T> {
  const next: Record<string, T> = {};
  for (const item of snapshotList) {
    const key = getKey(item);
    const existing = existingMap[key];
    next[key] = existing && existing.ver > item.ver ? existing : item;
  }
  return next;
}

/**
 * Replace the approvals set wholesale from GET /api/approvals (design 8.3).
 * Pending + resolving come from the server snapshot; buffered SSE events are replayed afterward.
 */
export function replaceApprovalsSnapshot(snapshotList: readonly Approval[]): Record<string, Approval> {
  const next: Record<string, Approval> = {};
  for (const item of snapshotList) {
    next[item.id] = item;
  }
  return next;
}

function rebuildOrdered(byId: Record<string, Message>): { ordered: Message[]; minLoadedSeq: number | null } {
  const ordered = Object.values(byId).sort((a, b) => a.seq - b.seq);
  const first = ordered[0];
  return {
    ordered,
    minLoadedSeq: first ? first.seq : null,
  };
}

/**
 * Upsert a single message into a loaded chat window:
 * - Ignores updates for messages outside the loaded window (seq < minLoadedSeq when hasMore is true)
 * - Merges by `rev` (larger `rev` wins)
 * - NEVER advances `syncRev` (only HTTP /messages and /sync responses advance `syncRev`)
 */
export function upsertMessageInWindow(chatState: ChatMessagesState, msg: Message): ChatMessagesState {
  if (chatState.hasMore && chatState.minLoadedSeq !== null && msg.seq < chatState.minLoadedSeq) {
    return chatState;
  }
  const existing = chatState.byId[msg.id];
  if (existing && existing.rev >= msg.rev) {
    return chatState;
  }
  const byId = { ...chatState.byId, [msg.id]: msg };
  const { ordered, minLoadedSeq } = rebuildOrdered(byId);
  return {
    ...chatState,
    byId,
    ordered,
    minLoadedSeq,
  };
}

/**
 * Apply a page returned by GET /api/chats/:id/messages (initial load or scroll-up pagination).
 * Expands the loaded window downward and advances `syncRev` from the HTTP response.
 */
export function applyMessagesPage(
  prev: ChatMessagesState | undefined,
  page: MessagesPage,
  mode: 'initial' | 'prepend',
): ChatMessagesState {
  const base = prev ?? createEmptyChatMessages();
  const byId: Record<string, Message> = { ...base.byId };
  for (const msg of page.messages) {
    const existing = byId[msg.id];
    if (!existing || msg.rev > existing.rev) {
      byId[msg.id] = msg;
    }
  }
  const { ordered, minLoadedSeq } = rebuildOrdered(byId);
  return {
    byId,
    ordered,
    hasMore: mode === 'initial' && base.loaded ? base.hasMore && page.hasMore : page.hasMore,
    loaded: true,
    syncRev: Math.max(base.syncRev, page.rev),
    minLoadedSeq,
  };
}

/**
 * Apply an incremental sync response from GET /api/chats/:id/sync?afterRev=...
 * Respects the loaded window rule and advances `syncRev` from the HTTP response.
 */
export function applyMessagesSync(
  prev: ChatMessagesState | undefined,
  syncRes: SyncResponse,
): ChatMessagesState {
  const base = prev ?? createEmptyChatMessages();
  let next: ChatMessagesState = {
    ...base,
    syncRev: Math.max(base.syncRev, syncRes.rev),
  };
  for (const msg of syncRes.messages) {
    next = upsertMessageInWindow(next, msg);
  }
  return next;
}

/** Apply a single SSE ServerEvent to the store state. */
export function applyServerEvent(state: CrewStoreState, event: ServerEvent): CrewStoreState {
  switch (event.type) {
    case 'hello':
      return state;

    case 'bot.upsert': {
      const bots = mergeEntityByVer(state.bots, event.bot.id, event.bot);
      return bots === state.bots ? state : { ...state, bots };
    }

    case 'bot.removed': {
      if (!(event.botId in state.bots)) return state;
      const bots = { ...state.bots };
      delete bots[event.botId];
      // Also clean up approvals belonging to the removed bot if still pending
      let approvalsChanged = false;
      const approvals: Record<string, Approval> = {};
      for (const [id, ap] of Object.entries(state.approvals)) {
        if (ap.botId === event.botId) {
          approvalsChanged = true;
        } else {
          approvals[id] = ap;
        }
      }
      return {
        ...state,
        bots,
        approvals: approvalsChanged ? approvals : state.approvals,
      };
    }

    case 'chat.upsert': {
      const chats = mergeEntityByVer(state.chats, event.chat.id, event.chat);
      return chats === state.chats ? state : { ...state, chats };
    }

    case 'chat.removed': {
      const hasChat = event.chatId in state.chats;
      const hasMsgs = event.chatId in state.messagesByChat;
      if (!hasChat && !hasMsgs) return state;
      const chats = { ...state.chats };
      delete chats[event.chatId];
      const messagesByChat = { ...state.messagesByChat };
      delete messagesByChat[event.chatId];
      return { ...state, chats, messagesByChat };
    }

    case 'approval.upsert': {
      const approvals = mergeEntityByVer(state.approvals, event.approval.id, event.approval);
      return approvals === state.approvals ? state : { ...state, approvals };
    }

    case 'machine.upsert': {
      const machines = mergeEntityByVer(state.machines, event.machine.name, event.machine);
      return machines === state.machines ? state : { ...state, machines };
    }

    case 'message.upsert': {
      const chatId = event.message.chatId;
      const chatState = state.messagesByChat[chatId];
      // Only merge into chats that have already loaded a message window
      if (!chatState || !chatState.loaded) {
        return state;
      }
      const nextChatState = upsertMessageInWindow(chatState, event.message);
      if (nextChatState === chatState) return state;
      return {
        ...state,
        messagesByChat: {
          ...state.messagesByChat,
          [chatId]: nextChatState,
        },
      };
    }
  }
}

export interface ReconnectSnapshot {
  bots: Bot[];
  chats: Chat[];
  approvals: Approval[];
  machines: Machine[];
  activeChatId?: string | null;
  activeChatSync?: {
    chatId: string;
    sync: SyncResponse;
  };
}

/**
 * Full 8.3 reconnect recovery step:
 * 1. Apply HTTP snapshots (bots/chats/machines merged by ver, approvals wholesale replaced)
 * 2. Keep and sync ONLY the active loaded chat; evict cached windows of non-active chats
 *    so switching to them later reloads a fresh page instead of showing stale pre-disconnect data (W1)
 * 3. Replay all buffered SSE events in arrival order
 */
export function applyReconnectRecovery(
  state: CrewStoreState,
  snapshot: ReconnectSnapshot,
  bufferedEvents: readonly ServerEvent[],
): CrewStoreState {
  const chatIdSet = new Set(snapshot.chats.map((c) => c.id));
  const nextMessagesByChat: Record<string, ChatMessagesState> = {};

  if (snapshot.activeChatSync && chatIdSet.has(snapshot.activeChatSync.chatId)) {
    const { chatId, sync } = snapshot.activeChatSync;
    const existing = state.messagesByChat[chatId];
    if (existing && existing.loaded) {
      nextMessagesByChat[chatId] = applyMessagesSync(existing, sync);
    }
  } else if (snapshot.activeChatId && chatIdSet.has(snapshot.activeChatId)) {
    const existing = state.messagesByChat[snapshot.activeChatId];
    if (existing && !existing.loaded) {
      nextMessagesByChat[snapshot.activeChatId] = existing;
    }
  }

  let next: CrewStoreState = {
    bots: applySnapshotByVer(state.bots, snapshot.bots, (b) => b.id),
    chats: applySnapshotByVer(state.chats, snapshot.chats, (c) => c.id),
    approvals: replaceApprovalsSnapshot(snapshot.approvals),
    machines: applySnapshotByVer(state.machines, snapshot.machines, (m) => m.name),
    messagesByChat: nextMessagesByChat,
  };

  for (const event of bufferedEvents) {
    next = applyServerEvent(next, event);
  }

  return next;
}

/**
 * Immediately merge `{ answer, need }` returned by POST /api/chats/:id/needs/:messageId/answer
 * into the loaded message window by `rev` (without advancing syncRev, which only HTTP /messages & /sync advance).
 */
export function applyNeedAnswerResponse(
  state: CrewStoreState,
  chatId: string,
  res: AnswerNeedResponse,
): CrewStoreState {
  const existing = state.messagesByChat[chatId];
  if (!existing || !existing.loaded) return state;
  let nextChat = upsertMessageInWindow(existing, res.need);
  nextChat = upsertMessageInWindow(nextChat, res.answer);
  if (nextChat === existing) return state;
  return {
    ...state,
    messagesByChat: {
      ...state.messagesByChat,
      [chatId]: nextChat,
    },
  };
}

/** Select sorted chat list: DM & Room mixed, by lastMessage.ts desc, fallback to bot createdAt desc, then title. */
export function selectSortedChats(state: CrewStoreState): Chat[] {
  return Object.values(state.chats).sort((a, b) => {
    const tsA = a.lastMessage?.ts ?? (a.kind === 'dm' ? state.bots[a.botId]?.createdAt : undefined) ?? '';
    const tsB = b.lastMessage?.ts ?? (b.kind === 'dm' ? state.bots[b.botId]?.createdAt : undefined) ?? '';
    if (tsA !== tsB) return tsB.localeCompare(tsA);
    return a.title.localeCompare(b.title);
  });
}

/** Count approvals that still require action (pending or resolving). */
export function selectPendingApprovalCount(state: CrewStoreState): number {
  let count = 0;
  for (const ap of Object.values(state.approvals)) {
    if (isActiveApproval(ap.state)) count++;
  }
  return count;
}

/** Select approvals sorted with active (pending/resolving) first, then newest first. */
export function selectSortedApprovals(state: CrewStoreState, chatId?: string): Approval[] {
  return Object.values(state.approvals)
    .filter((ap) => (chatId ? ap.chatId === chatId : true))
    .sort((a, b) => {
      const activeA = isActiveApproval(a.state) ? 1 : 0;
      const activeB = isActiveApproval(b.state) ? 1 : 0;
      if (activeA !== activeB) return activeB - activeA;
      return b.createdAt.localeCompare(a.createdAt);
    });
}
