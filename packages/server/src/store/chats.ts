// 会话与消息存储（docs/design.md 7.3）。只有 Server 一个进程写；每个会话的写入串行。
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Chat, Message } from '@crew/shared';
import type { Paths } from '../config.ts';
import { appendJsonlSynced, KeyedMutex, loadJsonl, newId, readJson, VerClock, writeJsonAtomic } from '../util.ts';

interface ChatMeta {
  id: string;
  botId: string;
  title: string;
  readThroughSeq: number;
  createdAt: string;
}

interface ChatState {
  meta: ChatMeta;
  /** 按 seq 升序 */
  messages: Message[];
  byId: Map<string, Message>;
  byClientId: Map<string, Message>;
  byBotMsgId: Map<string, Message>;
  lastSeq: number;
  rev: number;
  lastTs: number;
  ver: number;
}

export type AppendResult = { kind: 'created'; message: Message } | { kind: 'duplicate'; message: Message } | { kind: 'conflict'; message: Message };

export interface ChatStoreEvents {
  message(m: Message): void;
  chat(c: Chat): void;
}

const PREVIEW_LEN = 200;

export class ChatStore {
  private chats = new Map<string, ChatState>();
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
    if (m.botMsgId) st.byBotMsgId.set(m.botMsgId, m);
    st.lastSeq = Math.max(st.lastSeq, m.seq);
    st.rev = Math.max(st.rev, m.rev);
    const t = Date.parse(m.ts);
    if (Number.isFinite(t)) st.lastTs = Math.max(st.lastTs, t);
  }

  has(chatId: string): boolean {
    return this.chats.has(chatId);
  }

  async create(chatId: string, botId: string, title: string): Promise<Chat> {
    return this.mutex.run(chatId, async () => {
      const existing = this.chats.get(chatId);
      if (existing) return this.toChat(existing);
      const meta: ChatMeta = { id: chatId, botId, title, readThroughSeq: 0, createdAt: new Date().toISOString() };
      await writeJsonAtomic(path.join(this.paths.chatDir(chatId), 'meta.json'), meta);
      const st = this.emptyState(meta);
      this.chats.set(chatId, st);
      const chat = this.toChat(st);
      this.events.chat(chat);
      return chat;
    });
  }

  async setTitle(chatId: string, title: string): Promise<void> {
    await this.mutex.run(chatId, async () => {
      const st = this.mustGet(chatId);
      if (st.meta.title === title) return;
      st.meta.title = title;
      await writeJsonAtomic(path.join(this.paths.chatDir(chatId), 'meta.json'), st.meta);
      st.ver = this.clock.next();
      this.events.chat(this.toChat(st));
    });
  }

  list(): Chat[] {
    return [...this.chats.values()].map((st) => this.toChat(st)).sort((a, b) => (b.lastMessage?.ts ?? '').localeCompare(a.lastMessage?.ts ?? ''));
  }

  get(chatId: string): Chat | null {
    const st = this.chats.get(chatId);
    return st ? this.toChat(st) : null;
  }

  botIdOf(chatId: string): string | null {
    return this.chats.get(chatId)?.meta.botId ?? null;
  }

  message(chatId: string, id: string): Message | null {
    return this.chats.get(chatId)?.byId.get(id) ?? null;
  }

  /** 用户消息：同 clientId 再次提交返回原消息；正文不同则冲突。 */
  appendUser(chatId: string, text: string, clientId: string): Promise<AppendResult> {
    return this.mutex.run(chatId, async () => {
      const st = this.mustGet(chatId);
      const dup = st.byClientId.get(clientId);
      if (dup) return dup.text === text ? { kind: 'duplicate', message: dup } : { kind: 'conflict', message: dup };
      const m = await this.insert(st, {
        from: { kind: 'user' },
        trust: 'user',
        type: 'text',
        text,
        clientId,
        delivery: 'queued',
      });
      return { kind: 'created', message: m };
    });
  }

  /** bot 消息（只经 outbox 拉取进来）：按 botMsgId 去重。 */
  appendBot(chatId: string, botId: string, botMsgId: string, botTs: string | undefined, text: string): Promise<AppendResult> {
    return this.mutex.run(chatId, async () => {
      const st = this.mustGet(chatId);
      const dup = st.byBotMsgId.get(botMsgId);
      if (dup) return dup.text === text ? { kind: 'duplicate', message: dup } : { kind: 'conflict', message: dup };
      const m = await this.insert(st, {
        from: { kind: 'bot', id: botId },
        trust: 'bot',
        type: 'text',
        text,
        botMsgId,
        ...(botTs ? { botTs } : {}),
      });
      return { kind: 'created', message: m };
    });
  }

  appendNotice(chatId: string, text: string): Promise<Message> {
    return this.mutex.run(chatId, async () => {
      const st = this.mustGet(chatId);
      return this.insert(st, { from: { kind: 'system' }, trust: 'system', type: 'notice', text });
    });
  }

  /** 修改消息（投递状态等），rev 递增，写一行新快照。 */
  update(chatId: string, id: string, patch: Partial<Pick<Message, 'delivery' | 'deliveryNote'>>): Promise<Message> {
    return this.mutex.run(chatId, async () => {
      const st = this.mustGet(chatId);
      const cur = st.byId.get(id);
      if (!cur) throw new Error(`message ${id} not found in ${chatId}`);
      const next: Message = { ...cur, ...patch, rev: st.rev + 1 };
      if (patch.deliveryNote === undefined && 'deliveryNote' in patch) delete next.deliveryNote;
      await appendJsonlSynced(this.messagesFile(chatId), next);
      st.rev = next.rev;
      this.applySnapshot(st, next);
      st.ver = this.clock.next();
      this.events.message(next);
      this.events.chat(this.toChat(st));
      return next;
    });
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

  /** 删除 bot 时：会话目录移到 archive/。 */
  archive(chatId: string): Promise<void> {
    return this.mutex.run(chatId, async () => {
      if (!this.chats.has(chatId)) return;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      await fs.mkdir(path.dirname(this.paths.archiveDir('x')), { recursive: true, mode: 0o700 });
      await fs.rename(this.paths.chatDir(chatId), this.paths.archiveDir(`${chatId}-${stamp}`));
      this.chats.delete(chatId);
    });
  }

  /** 仍在 queued / sending 的用户消息，按 seq 升序。 */
  pendingUserMessages(chatId: string): Message[] {
    const st = this.chats.get(chatId);
    if (!st) return [];
    return st.messages.filter((m) => m.from.kind === 'user' && (m.delivery === 'queued' || m.delivery === 'sending'));
  }

  private messagesFile(chatId: string): string {
    return path.join(this.paths.chatDir(chatId), 'messages.jsonl');
  }

  private mustGet(chatId: string): ChatState {
    const st = this.chats.get(chatId);
    if (!st) throw new Error(`chat ${chatId} not found`);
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
    return {
      id: st.meta.id,
      kind: 'dm',
      botId: st.meta.botId,
      title: st.meta.title,
      ...(last ? { lastMessage: { text: last.text.slice(0, PREVIEW_LEN), ts: last.ts, fromKind: last.from.kind } } : {}),
      lastSeq: st.lastSeq,
      readThroughSeq: st.meta.readThroughSeq,
      unread,
      ver: st.ver,
    };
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
