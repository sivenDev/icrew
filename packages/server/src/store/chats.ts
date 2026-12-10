// 会话与消息存储（docs/design.md 7.3、10.2）。只有 Server 一个进程写；每个会话的写入串行。
// 会话两种：DM（dm-<botId>，一个 bot）和群（room-<8 位>，多个 bot）。群的讨论状态（cycle）只在内存，由 RoomRunner 设置。
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Chat, Message, NeedCard, RoomCycle } from '@crew/shared';
import type { Paths } from '../config.ts';
import { appendJsonlSynced, KeyedMutex, loadJsonl, newId, readJson, VerClock, writeJsonAtomic } from '../util.ts';

interface ChatMeta {
  id: string;
  /** 旧数据没有 kind：一律是 dm */
  kind?: 'dm' | 'room';
  /** dm 的 bot */
  botId?: string;
  title: string;
  readThroughSeq: number;
  createdAt: string;
  // ---- 群 ----
  goal?: string;
  members?: string[];
  /** 曾经的成员（被移出或被删除）：它们之后发来的消息转进各自的 DM */
  formerMembers?: string[];
  dispatchedThroughSeq?: number;
  /** 在途：讨论已经开始发回合提示，第一个回合还没结束（docs/design.md 10.6） */
  inflight?: { cycleId: string; throughSeq: number; botId: string } | null;
}

interface ChatState {
  meta: ChatMeta;
  /** 按 seq 升序 */
  messages: Message[];
  byId: Map<string, Message>;
  byClientId: Map<string, Message>;
  /** `${botId}:${botMsgId}` */
  byBotMsgId: Map<string, Message>;
  lastSeq: number;
  rev: number;
  lastTs: number;
  ver: number;
  cycle: RoomCycle | null;
}

export type AppendResult = { kind: 'created'; message: Message } | { kind: 'duplicate'; message: Message } | { kind: 'conflict'; message: Message };

export type AnswerResult =
  { kind: 'created' | 'duplicate'; answer: Message; need: Message } | { kind: 'conflict'; reason: string } | { kind: 'stale'; need: Message };

export interface ChatStoreEvents {
  message(m: Message): void;
  chat(c: Chat): void;
}

export interface BotMessageFields {
  type: 'text' | 'need';
  text: string;
  need?: NeedCard;
  mentions?: string[];
  turn?: { cycleId: string; turnId: string; current: boolean };
  redirectedFrom?: string;
}

const PREVIEW_LEN = 200;
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';

export function isRoomId(id: string): boolean {
  return /^room-[a-z2-7]{8}$/.test(id);
}

/** 只给某个 bot 的控制消息：审批附言；提问者已不在群里的决策回答（docs/design.md 10.6） */
export function isControlMessage(m: Message, members: readonly string[], askerOf: (needId: string) => string | undefined): boolean {
  if (m.from.kind !== 'user' || !m.replyTo) return false;
  if (m.replyTo.startsWith('approval:')) return true;
  const asker = askerOf(m.replyTo);
  return asker === undefined || !members.includes(asker);
}

export class ChatStore {
  private chats = new Map<string, ChatState>();
  /** 已删除的群：id → 曾经的全部成员（迟到消息转 DM 用） */
  private archivedRooms = new Map<string, Set<string>>();
  private mutex = new KeyedMutex();

  private readonly paths: Paths;
  private readonly clock: VerClock;
  private readonly events: ChatStoreEvents;

  constructor(paths: Paths, clock: VerClock, events: ChatStoreEvents) {
    this.paths = paths;
    this.clock = clock;
    this.events = events;
  }

  async load(log: (msg: string) => void = () => {}): Promise<void> {
    let dirs: string[] = [];
    try {
      dirs = await fs.readdir(this.paths.chatsDir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    for (const id of dirs) {
      const meta = await readJson<ChatMeta>(path.join(this.paths.chatDir(id), 'meta.json'));
      if (!meta) continue;
      const file = path.join(this.paths.chatDir(id), 'messages.jsonl');
      const rows = await loadJsonl<Message>(file, (n) => log(`chat ${id}: messages.jsonl 第 ${n} 行损坏，已跳过`));
      const st = this.emptyState(meta);
      for (const m of rows) this.applySnapshot(st, m);
      st.messages.sort((a, b) => a.seq - b.seq);
      this.chats.set(id, st);
      await this.repairNeedAnswers(st);
    }
    // 已归档的群：只读 meta
    let archived: string[] = [];
    try {
      archived = await fs.readdir(path.dirname(this.paths.archiveDir('x')));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    for (const name of archived) {
      if (!name.startsWith('room-')) continue;
      const meta = await readJson<ChatMeta>(path.join(this.paths.archiveDir(name), 'meta.json'));
      if (meta && isRoomId(meta.id)) this.archivedRooms.set(meta.id, new Set([...(meta.members ?? []), ...(meta.formerMembers ?? [])]));
    }
  }

  private emptyState(meta: ChatMeta): ChatState {
    return {
      meta,
      messages: [],
      byId: new Map(),
      byClientId: new Map(),
      byBotMsgId: new Map(),
      lastSeq: 0,
      rev: 0,
      lastTs: 0,
      ver: this.clock.next(),
      cycle: null,
    };
  }

  /** 加载时：同一 id 取最后一行快照。 */
  private applySnapshot(st: ChatState, m: Message): void {
    const prev = st.byId.get(m.id);
    if (prev) {
      const i = st.messages.indexOf(prev);
      st.messages[i] = m;
    } else {
      st.messages.push(m);
    }
    st.byId.set(m.id, m);
    if (m.clientId) st.byClientId.set(m.clientId, m);
    if (m.botMsgId) st.byBotMsgId.set(`${m.from.id ?? ''}:${m.botMsgId}`, m);
    st.lastSeq = Math.max(st.lastSeq, m.seq);
    st.rev = Math.max(st.rev, m.rev);
    const t = Date.parse(m.ts);
    if (Number.isFinite(t)) st.lastTs = Math.max(st.lastTs, t);
  }

  /** 回答写了、卡片没来得及更新（两步之间崩溃）：用回答补上 */
  private async repairNeedAnswers(st: ChatState): Promise<void> {
    for (const m of st.messages) {
      if (m.from.kind !== 'user' || !m.replyTo || m.replyTo.startsWith('approval:')) continue;
      const need = st.byId.get(m.replyTo);
      if (!need || need.type !== 'need' || !need.need || need.need.answer) continue;
      const option = need.need.options.includes(m.text) ? m.text : null;
      await this.writeUpdate(st, need.id, {
        need: { ...need.need, answer: { option, ...(option === null ? { text: m.text } : {}), messageId: m.id, answeredAt: m.ts } },
      });
    }
  }

  hasBotMsg(chatId: string, botId: string, botMsgId: string): boolean {
    return this.chats.get(chatId)?.byBotMsgId.has(`${botId}:${botMsgId}`) ?? false;
  }

  has(chatId: string): boolean {
    return this.chats.has(chatId);
  }

  // ============ 会话 ============

  async create(chatId: string, botId: string, title: string): Promise<Chat> {
    return this.mutex.run(chatId, async () => {
      const existing = this.chats.get(chatId);
      if (existing) return this.toChat(existing);
      const meta: ChatMeta = { id: chatId, kind: 'dm', botId, title, readThroughSeq: 0, createdAt: new Date().toISOString() };
      await writeJsonAtomic(path.join(this.paths.chatDir(chatId), 'meta.json'), meta);
      const st = this.emptyState(meta);
      this.chats.set(chatId, st);
      const chat = this.toChat(st);
      this.events.chat(chat);
      return chat;
    });
  }

  async createRoom(title: string, goal: string, members: string[]): Promise<Chat> {
    let id: string;
    do {
      id = `room-${[...randomBytes(8)].map((b) => B32[b & 31]).join('')}`;
    } while (this.chats.has(id) || this.archivedRooms.has(id));
    const meta: ChatMeta = {
      id,
      kind: 'room',
      title,
      readThroughSeq: 0,
      createdAt: new Date().toISOString(),
      goal,
      members: [...members],
      formerMembers: [],
      dispatchedThroughSeq: 0,
      inflight: null,
    };
    return this.mutex.run(id, async () => {
      await writeJsonAtomic(path.join(this.paths.chatDir(id), 'meta.json'), meta);
      const st = this.emptyState(meta);
      this.chats.set(id, st);
      const chat = this.toChat(st);
      this.events.chat(chat);
      return chat;
    });
  }

  /** 改群资料。返回被移出的成员。 */
  updateRoom(chatId: string, patch: { title?: string; goal?: string; members?: string[] }): Promise<{ chat: Chat; removed: string[]; added: string[] }> {
    return this.mutex.run(chatId, async () => {
      const st = this.mustRoom(chatId);
      const before = st.meta.members ?? [];
      let removed: string[] = [];
      let added: string[] = [];
      if (patch.title !== undefined) st.meta.title = patch.title;
      if (patch.goal !== undefined) st.meta.goal = patch.goal;
      if (patch.members) {
        removed = before.filter((m) => !patch.members!.includes(m));
        added = patch.members.filter((m) => !before.includes(m));
        st.meta.members = [...patch.members];
        st.meta.formerMembers = [...new Set([...(st.meta.formerMembers ?? []).filter((m) => !patch.members!.includes(m)), ...removed])];
      }
      await this.saveMeta(st);
      return { chat: this.toChat(st), removed, added };
    });
  }

  async setTitle(chatId: string, title: string): Promise<void> {
    await this.mutex.run(chatId, async () => {
      const st = this.mustGet(chatId);
      if (st.meta.title === title) return;
      st.meta.title = title;
      await this.saveMeta(st);
    });
  }

  /** 讨论状态（内存）：每次变化都 ver+1 并发完整的 chat.upsert */
  setCycle(chatId: string, cycle: RoomCycle | null): void {
    const st = this.chats.get(chatId);
    if (!st) return;
    st.cycle = cycle ? structuredClone(cycle) : null;
    st.ver = this.clock.next();
    this.events.chat(this.toChat(st));
  }

  setInflight(chatId: string, inflight: ChatMeta['inflight']): Promise<void> {
    return this.mutex.run(chatId, async () => {
      const st = this.chats.get(chatId);
      if (!st) return;
      st.meta.inflight = inflight ?? null;
      await this.saveMeta(st, false);
    });
  }

  /** 第一个回合结束后：水位推进到 throughSeq，清掉在途记录 */
  markDispatched(chatId: string, throughSeq: number): Promise<void> {
    return this.mutex.run(chatId, async () => {
      const st = this.chats.get(chatId);
      if (!st) return;
      st.meta.dispatchedThroughSeq = Math.max(st.meta.dispatchedThroughSeq ?? 0, throughSeq);
      st.meta.inflight = null;
      await this.saveMeta(st);
    });
  }

  list(): Chat[] {
    return [...this.chats.values()].map((st) => this.toChat(st)).sort((a, b) => (b.lastMessage?.ts ?? '').localeCompare(a.lastMessage?.ts ?? ''));
  }

  get(chatId: string): Chat | null {
    const st = this.chats.get(chatId);
    return st ? this.toChat(st) : null;
  }

  rooms(): string[] {
    return [...this.chats.values()].filter((st) => st.meta.kind === 'room').map((st) => st.meta.id);
  }

  /** dm 的 bot；群返回 null */
  botIdOf(chatId: string): string | null {
    const st = this.chats.get(chatId);
    return st && st.meta.kind !== 'room' ? (st.meta.botId ?? null) : null;
  }

  isRoom(chatId: string): boolean {
    return this.chats.get(chatId)?.meta.kind === 'room';
  }

  roomMeta(
    chatId: string,
  ): { title: string; goal: string; members: string[]; formerMembers: string[]; dispatchedThroughSeq: number; inflight: ChatMeta['inflight'] } | null {
    const st = this.chats.get(chatId);
    if (!st || st.meta.kind !== 'room') return null;
    return {
      title: st.meta.title,
      goal: st.meta.goal ?? '',
      members: [...(st.meta.members ?? [])],
      formerMembers: [...(st.meta.formerMembers ?? [])],
      dispatchedThroughSeq: st.meta.dispatchedThroughSeq ?? 0,
      inflight: st.meta.inflight ?? null,
    };
  }

  /** bot 曾经在这个群里（已移出，或群已删除） */
  wasMember(chatId: string, botId: string): boolean {
    const st = this.chats.get(chatId);
    if (st) return st.meta.kind === 'room' && (st.meta.formerMembers ?? []).includes(botId);
    return this.archivedRooms.get(chatId)?.has(botId) ?? false;
  }

  message(chatId: string, id: string): Message | null {
    return this.chats.get(chatId)?.byId.get(id) ?? null;
  }

  /** 全部消息（按 seq 升序，只读） */
  messages(chatId: string): readonly Message[] {
    return this.chats.get(chatId)?.messages ?? [];
  }

  /** 群里的待处理讨论请求：seq > 水位、不是控制消息的用户消息 */
  pendingRequests(chatId: string): Message[] {
    const st = this.chats.get(chatId);
    if (!st || st.meta.kind !== 'room') return [];
    return this.pendingOf(st);
  }

  private pendingOf(st: ChatState): Message[] {
    const mark = st.meta.dispatchedThroughSeq ?? 0;
    const members = st.meta.members ?? [];
    const askerOf = (id: string) => {
      const n = st.byId.get(id);
      return n?.type === 'need' ? n.from.id : undefined;
    };
    const out: Message[] = [];
    for (let i = st.messages.length - 1; i >= 0; i--) {
      const m = st.messages[i]!;
      if (m.seq <= mark) break;
      if (m.from.kind === 'user' && !isControlMessage(m, members, askerOf)) out.push(m);
    }
    return out.reverse();
  }

  // ============ 消息 ============

  /** 用户消息：同 clientId 再次提交返回原消息；正文不同则冲突。群里的用户消息没有 delivery。 */
  appendUser(
    chatId: string,
    text: string,
    clientId: string,
    extra: { mentions?: string[]; replyTo?: string; noteTo?: string; delivery?: boolean | 'sending' } = {},
  ): Promise<AppendResult> {
    return this.mutex.run(chatId, async () => {
      const st = this.mustGet(chatId);
      const dup = st.byClientId.get(clientId);
      if (dup) return dup.text === text && dup.replyTo === extra.replyTo ? { kind: 'duplicate', message: dup } : { kind: 'conflict', message: dup };
      const deliver = extra.delivery ?? st.meta.kind !== 'room';
      const m = await this.insert(st, {
        from: { kind: 'user' },
        trust: 'user',
        type: 'text',
        text,
        clientId,
        ...(deliver ? { delivery: deliver === 'sending' ? ('sending' as const) : ('queued' as const) } : {}),
        ...(extra.mentions?.length ? { mentions: extra.mentions } : {}),
        ...(extra.replyTo ? { replyTo: extra.replyTo } : {}),
        ...(extra.noteTo ? { noteTo: extra.noteTo } : {}),
      });
      return { kind: 'created', message: m };
    });
  }

  /**
   * 回答决策卡片（docs/design.md 10.7）：同一会话的串行写入里先追加回答消息，再更新卡片。
   * 同 clientId + 同卡片 + 同内容 → duplicate；同 clientId 内容不同 → conflict；卡片已被别的回答回答过 → stale。
   */
  answerNeed(chatId: string, needId: string, answer: { option: string | null; text: string }, clientId: string, deliver: boolean): Promise<AnswerResult> {
    return this.mutex.run(chatId, async () => {
      const st = this.mustGet(chatId);
      const need = st.byId.get(needId);
      if (!need || need.type !== 'need' || !need.need) throw new Error(`need ${needId} not found in ${chatId}`);
      const dup = st.byClientId.get(clientId);
      if (dup) {
        if (dup.replyTo === needId && dup.text === answer.text) return { kind: 'duplicate', answer: dup, need: st.byId.get(needId)! };
        return { kind: 'conflict', reason: '同一个 clientId 对应了不同的回答' };
      }
      if (need.need.answer) return { kind: 'stale', need };
      const a = await this.insert(st, {
        from: { kind: 'user' },
        trust: 'user',
        type: 'text',
        text: answer.text,
        clientId,
        replyTo: needId,
        ...(deliver ? { delivery: 'queued' as const } : {}),
      });
      const updated = await this.writeUpdate(st, needId, {
        need: {
          ...need.need,
          answer: { option: answer.option, ...(answer.option === null ? { text: answer.text } : {}), messageId: a.id, answeredAt: a.ts },
        },
      });
      return { kind: 'created', answer: a, need: updated };
    });
  }

  /** bot 消息（只经 outbox 拉取进来）：按 (botId, botMsgId) 去重。 */
  appendBot(chatId: string, botId: string, botMsgId: string, botTs: string | undefined, f: BotMessageFields): Promise<AppendResult> {
    return this.mutex.run(chatId, async () => {
      const st = this.mustGet(chatId);
      const dup = st.byBotMsgId.get(`${botId}:${botMsgId}`);
      if (dup) {
        const same = dup.text === f.text && dup.type === f.type && JSON.stringify(dup.need?.options ?? null) === JSON.stringify(f.need?.options ?? null);
        return same ? { kind: 'duplicate', message: dup } : { kind: 'conflict', message: dup };
      }
      const m = await this.insert(st, {
        from: { kind: 'bot', id: botId },
        trust: 'bot',
        type: f.type,
        text: f.text,
        botMsgId,
        ...(botTs ? { botTs } : {}),
        ...(f.need ? { need: f.need } : {}),
        ...(f.mentions?.length ? { mentions: f.mentions } : {}),
        ...(f.turn ? { turn: f.turn } : {}),
        ...(f.redirectedFrom ? { redirectedFrom: f.redirectedFrom } : {}),
      });
      return { kind: 'created', message: m };
    });
  }

  /**
   * bot→bot 消息（docs/design.md 11.4）：进目标的 DM，等待投递。afterInsert（写接收账本）在同一把会话锁里执行，
   * 归档也拿这把锁，所以不会插在两次 fsync 之间。
   */
  appendRelay(
    chatId: string,
    senderId: string,
    botMsgId: string,
    botTs: string | undefined,
    text: string,
    hop: number,
    afterInsert: (m: Message) => Promise<void>,
  ): Promise<AppendResult> {
    return this.mutex.run(chatId, async () => {
      const st = this.mustGet(chatId);
      const dup = st.byBotMsgId.get(`${senderId}:${botMsgId}`);
      if (dup) return dup.text === text ? { kind: 'duplicate', message: dup } : { kind: 'conflict', message: dup };
      const m = await this.insert(st, {
        from: { kind: 'bot', id: senderId },
        trust: 'bot',
        type: 'text',
        text,
        botMsgId,
        ...(botTs ? { botTs } : {}),
        relay: { from: senderId, hop },
        delivery: 'queued',
      });
      await afterInsert(m);
      return { kind: 'created', message: m };
    });
  }

  /** 带 relay 字段的 bot→bot 消息（启动时补写接收账本用） */
  relayMessages(): Message[] {
    const out: Message[] = [];
    for (const st of this.chats.values()) for (const m of st.messages) if (m.relay && m.botMsgId) out.push(m);
    return out;
  }

  appendNotice(chatId: string, text: string): Promise<Message> {
    return this.mutex.run(chatId, async () => {
      const st = this.mustGet(chatId);
      return this.insert(st, { from: { kind: 'system' }, trust: 'system', type: 'notice', text });
    });
  }

  /** 修改消息（投递状态等），rev 递增，写一行新快照。 */
  update(chatId: string, id: string, patch: Partial<Pick<Message, 'delivery' | 'deliveryNote'>>): Promise<Message> {
    return this.mutex.run(chatId, async () => this.writeUpdate(this.mustGet(chatId), id, patch));
  }

  private async writeUpdate(st: ChatState, id: string, patch: Partial<Pick<Message, 'delivery' | 'deliveryNote' | 'need'>>): Promise<Message> {
    const cur = st.byId.get(id);
    if (!cur) throw new Error(`message ${id} not found in ${st.meta.id}`);
    const next: Message = { ...cur, ...patch, rev: st.rev + 1 };
    if (patch.deliveryNote === undefined && 'deliveryNote' in patch) delete next.deliveryNote;
    await appendJsonlSynced(this.messagesFile(st.meta.id), next);
    st.rev = next.rev;
    this.applySnapshot(st, next);
    st.ver = this.clock.next();
    this.events.message(next);
    this.events.chat(this.toChat(st));
    return next;
  }

  private async insert(st: ChatState, fields: Omit<Message, 'id' | 'chatId' | 'seq' | 'rev' | 'ts'>): Promise<Message> {
    const ts = Math.max(Date.now(), st.lastTs);
    const m: Message = {
      id: newId('m'),
      chatId: st.meta.id,
      seq: st.lastSeq + 1,
      rev: st.rev + 1,
      ts: new Date(ts).toISOString(),
      ...fields,
    };
    await appendJsonlSynced(this.messagesFile(st.meta.id), m);
    this.applySnapshot(st, m);
    st.ver = this.clock.next();
    this.events.message(m);
    this.events.chat(this.toChat(st));
    return m;
  }

  page(chatId: string, beforeSeq: number | undefined, limit: number): { messages: Message[]; hasMore: boolean; rev: number } {
    const st = this.mustGet(chatId);
    const upto = beforeSeq === undefined ? st.messages.length : lowerBound(st.messages, beforeSeq);
    const from = Math.max(0, upto - limit);
    return { messages: st.messages.slice(from, upto), hasMore: from > 0, rev: st.rev };
  }

  sync(chatId: string, afterRev: number): { messages: Message[]; rev: number } {
    const st = this.mustGet(chatId);
    return { messages: st.messages.filter((m) => m.rev > afterRev), rev: st.rev };
  }

  markRead(chatId: string, throughSeq: number): Promise<Chat> {
    return this.mutex.run(chatId, async () => {
      const st = this.mustGet(chatId);
      const seq = Math.min(throughSeq, st.lastSeq);
      if (seq > st.meta.readThroughSeq) {
        st.meta.readThroughSeq = seq;
        await writeJsonAtomic(path.join(this.paths.chatDir(chatId), 'meta.json'), st.meta);
        st.ver = this.clock.next();
      }
      const chat = this.toChat(st);
      this.events.chat(chat);
      return chat;
    });
  }

  /** 删除 bot / 群时：会话目录移到 archive/。 */
  archive(chatId: string): Promise<void> {
    return this.mutex.run(chatId, async () => {
      const st = this.chats.get(chatId);
      if (!st) return;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      await fs.mkdir(path.dirname(this.paths.archiveDir('x')), { recursive: true, mode: 0o700 });
      await fs.rename(this.paths.chatDir(chatId), this.paths.archiveDir(`${chatId}-${stamp}`));
      if (st.meta.kind === 'room') this.archivedRooms.set(chatId, new Set([...(st.meta.members ?? []), ...(st.meta.formerMembers ?? [])]));
      this.chats.delete(chatId);
    });
  }

  /** 仍在 queued / sending 的消息（用户消息和 bot→bot 消息；普通 bot 消息没有 delivery），按 seq 升序。 */
  pendingDeliveries(chatId: string): Message[] {
    const st = this.chats.get(chatId);
    if (!st) return [];
    return st.messages.filter((m) => m.delivery === 'queued' || m.delivery === 'sending');
  }

  private async saveMeta(st: ChatState, emit = true): Promise<void> {
    await writeJsonAtomic(path.join(this.paths.chatDir(st.meta.id), 'meta.json'), st.meta);
    if (!emit) return;
    st.ver = this.clock.next();
    this.events.chat(this.toChat(st));
  }

  private messagesFile(chatId: string): string {
    return path.join(this.paths.chatDir(chatId), 'messages.jsonl');
  }

  private mustGet(chatId: string): ChatState {
    const st = this.chats.get(chatId);
    if (!st) throw new Error(`chat ${chatId} not found`);
    return st;
  }

  private mustRoom(chatId: string): ChatState {
    const st = this.mustGet(chatId);
    if (st.meta.kind !== 'room') throw new Error(`chat ${chatId} is not a room`);
    return st;
  }

  private toChat(st: ChatState): Chat {
    const last = st.messages[st.messages.length - 1];
    let unread = 0;
    for (let i = st.messages.length - 1; i >= 0; i--) {
      const m = st.messages[i]!;
      if (m.seq <= st.meta.readThroughSeq) break;
      if (m.from.kind !== 'user') unread++;
    }
    const common = {
      title: st.meta.title,
      ...(last ? { lastMessage: { text: last.text.slice(0, PREVIEW_LEN), ts: last.ts, fromKind: last.from.kind } } : {}),
      lastSeq: st.lastSeq,
      readThroughSeq: st.meta.readThroughSeq,
      unread,
      ver: st.ver,
    };
    if (st.meta.kind === 'room') {
      return {
        id: st.meta.id,
        kind: 'room',
        goal: st.meta.goal ?? '',
        members: [...(st.meta.members ?? [])],
        cycle: st.cycle ? structuredClone(st.cycle) : null,
        dispatchedThroughSeq: st.meta.dispatchedThroughSeq ?? 0,
        pendingUserCount: this.pendingOf(st).length,
        ...common,
      };
    }
    return { id: st.meta.id, kind: 'dm', botId: st.meta.botId ?? '', ...common };
  }
}

/** 第一个 seq >= target 的下标 */
function lowerBound(ms: Message[], target: number): number {
  let lo = 0;
  let hi = ms.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ms[mid]!.seq < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
