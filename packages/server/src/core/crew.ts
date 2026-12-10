// Crew 的核心编排（docs/design.md 8.5、10.5）：bot 生命周期与就绪握手、每 bot 一个终端调度器（DM 投递 + 群回合租约 + 终端占用）、
// outbox 拉取（唯一入库路径）、事件对账、机器在线轮询、审批、群。HTTP 层只调用这里的公开方法。
import type { Approval, Bot, BotState, Chat, Machine, Message, SearchHit, SearchResponse, ServerEvent } from '@crew/shared';
import type { AnswerNeedRequest, CreateBotRequest, CreateRoomRequest, ErrorCode, UpdateBotRequest, UpdateRoomRequest } from '@crew/shared';
import { saveConfig, type CrewConfig, type Paths } from '../config.ts';
import type { MachineOps } from '../herdr/machine-ops.ts';
import { HcError, type HcEvent, type HcState, type HcStatus, type HcTerminal, type HerdrClient } from '../herdr/types.ts';
import { BotStore, type StoredBot } from '../store/bots.ts';
import { ChatStore, isRoomId, type BotMessageFields } from '../store/chats.ts';
import { RelayLedger, RELAY_RETENTION_MS } from '../store/relays.ts';
import { hashToken, KeyedMutex, newId, newToken, nowIso, sleep, tokenMatches, VerClock } from '../util.ts';
import { Approvals } from './approvals.ts';
import { OUTBOX_FILE, outboxDir, parseOutboxFile, turnMarkerPath, type ParsedOutbox } from './outbox.ts';
import {
  agentArgv,
  approvalNotePrompt,
  BRIEF_VERSION,
  briefPrompt,
  chatIdOf,
  encLine,
  RELAY_MIN_BRIEF,
  relayPrompt,
  ROOMS_MIN_BRIEF,
  wrapUserMessage,
} from './prompts.ts';
import { parseMentions, RoomRunner, type EndReason, type Lease, type RoomHost, type RoomTimings, type SendOutcome } from './rooms.ts';

export class CrewError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface CrewDeps {
  paths: Paths;
  config: CrewConfig;
  hc: HerdrClient;
  ops: MachineOps;
  cliScript: string;
  emit: (e: ServerEvent) => void;
  log?: (msg: string) => void;
  /** 只在 FakeHerdr 下提供：处理 /fake 指令 */
  fakeControl?: (terminal: string, cmd: string) => string | null;
  timings?: Partial<Timings>;
}

interface Timings extends RoomTimings {
  handshakeMs: number;
  probeMs: number;
  machinePollMs: number;
  sweepMs: number;
  workingPullMs: number;
  pullSoftDeadlineMs: number;
  /** 终端占用：发送之后连续这么久没开始干活，视为没送进去（docs/design.md 10.5） */
  quietMs: number;
  occTickMs: number;
  /** DM 暂时投不进去（blocked、超时……）之后多久再试 */
  retryMs: number;
  /** 转发回合收尾（拉取屏障、清标记）失败后多久再试（docs/design.md 11.4） */
  relayRetryMs: number;
}

const DEFAULT_TIMINGS: Timings = {
  handshakeMs: 3 * 60_000,
  probeMs: 2000,
  machinePollMs: 10_000,
  sweepMs: 60_000,
  workingPullMs: 10_000,
  pullSoftDeadlineMs: 10_000,
  quietMs: 60_000,
  occTickMs: 5000,
  retryMs: 3000,
  relayRetryMs: 30_000,
  singleWaitMs: 10 * 60_000,
  turnTimeoutMs: 20 * 60_000,
};

const PULL_BATCH = 10;
/** bot→bot 限流：发送者每 60 分钟最多被接收 20 条（docs/design.md 11.4） */
const RELAY_RATE_WINDOW_MS = 60 * 60_000;
const RELAY_RATE_MAX = 20;
const RELAY_MAX_HOP = 2;
const SEARCH_CHATS_MAX = 10;
const SNIPPET_CONTEXT = 60;

/** 进行中的转发回合：独占目标的终端，直到收尾（屏障 + 清标记 + 账本 done）完成 */
interface RelayRun {
  relayId: string;
  messageId: string;
  from: string;
  hop: number;
  terminal: string;
  /** 等结束 / 收尾的任务；重启恢复时为 null，等 adopt 或对账来接手 */
  task: Promise<void> | null;
}

type Phase = 'stopped' | 'starting' | 'running';

/** 终端占用：往终端里发过东西、这次执行还没确认结束（docs/design.md 10.5） */
interface Occupancy {
  terminal: string;
  /** 发送时的 turn；看到 turn 超过它且不在干活，才算执行结束 */
  baseline: number;
  /** 从什么时候开始一直没在干活（事件流断开期间为 null） */
  quietSince: number | null;
  /** 审批附言还没送出：期间的结束事件不算结束 */
  awaitingNote: boolean;
  resolve: (r: EndReason) => void;
  done: Promise<EndReason>;
}

interface LeaseRequest {
  roomId: string;
  at: number;
  resolve: (lease: Lease | null) => void;
}

interface Runtime {
  phase: Phase;
  terminal: string | null;
  status: HcStatus | null;
  statusMs: number | null;
  turn: number;
  /** 最近一个 turn 事件自带的状态 */
  turnState: HcState | null;
  ready: boolean;
  abort: AbortController | null;
  /** 调度器：正在往终端发一条 DM */
  sending: boolean;
  /** 调度器：借给某个群回合 */
  lease: Lease | null;
  leaseQueue: LeaseRequest[];
  /** 调度器冻结（审批附言按键期间） */
  frozen: number;
  occ: Occupancy | null;
  retryAt: number;
  retryTimer: NodeJS.Timeout | null;
  pullP: Promise<PullResult> | null;
  pullAgain: boolean;
  workingTimer: NodeJS.Timeout | null;
  waiters: Set<() => void>;
  ver: number;
  /** 移到 rejected/ 也失败的 outbox 文件：之后的拉取跳过，不再重复发提示 */
  stuckFiles: Set<string>;
  relay: RelayRun | null;
  /** 转发标记可能残留：写转发标记时置上，标记被覆盖或清掉成功才放下（docs/design.md 11.4） */
  markerDirty: boolean;
}

interface PullResult {
  ok: boolean;
  /** 软截止到了，还有没拉完的 */
  more: boolean;
}

export class Crew {
  readonly bots: BotStore;
  readonly chats: ChatStore;
  readonly approvals: Approvals;
  readonly rooms: RoomRunner;
  readonly relays: RelayLedger;
  /** whoami 文件要重写的 bot；每个 bot 一个串行写入器（docs/design.md 11.5） */
  private readonly whoamiDirty = new Set<string>();
  private readonly whoamiBusy = new Set<string>();
  private readonly clock = new VerClock();
  private readonly rt = new Map<string, Runtime>();
  private readonly lifecycle = new KeyedMutex();
  private readonly machines = new Map<string, Machine>();
  /** 发生在群回合里、或者从群迁到 DM 的审批：它们的附言走专用控制发送 */
  private readonly controlApprovals = new Set<string>();
  private readonly leaseOcc = new WeakMap<Lease, Occupancy>();
  private localName = 'local';
  private timers: NodeJS.Timeout[] = [];
  private unsubscribe: (() => void) | null = null;
  private streamUp = false;
  private readonly t: Timings;
  private readonly log: (msg: string) => void;
  private closed = false;

  private readonly d: CrewDeps;

  constructor(d: CrewDeps) {
    this.d = d;
    this.t = { ...DEFAULT_TIMINGS, ...d.timings };
    this.log = d.log ?? (() => {});
    this.bots = new BotStore(d.paths);
    this.relays = new RelayLedger(d.paths.home);
    this.chats = new ChatStore(d.paths, this.clock, {
      message: (m) => d.emit({ type: 'message.upsert', message: m }),
      chat: (c) => d.emit({ type: 'chat.upsert', chat: c }),
    });
    this.approvals = new Approvals(d.hc, d.paths, this.clock, (a) => d.emit({ type: 'approval.upsert', approval: a }));
    this.rooms = new RoomRunner(this.roomHost(), { singleWaitMs: this.t.singleWaitMs, turnTimeoutMs: this.t.turnTimeoutMs });
  }

  // ============ 启动与关闭 ============

  async start(): Promise<void> {
    await this.bots.load();
    await this.chats.load(this.log);
    await this.relays.load(this.log);
    // 会话里已有、账本里没有的接收记录：崩溃发生在两次 fsync 之间，补写
    for (const m of this.chats.relayMessages()) {
      if (!this.relays.hasReceipt(m.relay!.from, m.botMsgId!))
        await this.relays.addReceipt({
          sender: m.relay!.from,
          botMsgId: m.botMsgId!,
          to: this.chats.botIdOf(m.chatId) ?? '',
          messageId: m.id,
          hop: m.relay!.hop,
          at: m.ts,
        });
    }
    this.localName = await this.d.hc.localName();
    this.machines.set(this.localName, { name: this.localName, local: true, online: true, ver: this.clock.next() });
    for (const b of this.bots.all()) {
      this.rt.set(b.id, this.newRuntime(b.terminal));
      // 结果未知的投递（崩溃时正在 send）：不自动重发
      for (const m of this.chats.pendingDeliveries(chatIdOf(b.id))) {
        if (m.delivery === 'sending') await this.chats.update(m.chatId, m.id, { delivery: 'unknown', deliveryNote: 'Server 重启时投递结果未知，没有自动重发' });
      }
    }
    // 没收尾的转发回合：先恢复独占，等 adopt（接回同一个终端）或对账（终端没了）来接手
    for (const t of this.relays.active()) {
      const rt = this.rt.get(t.to);
      if (!rt) {
        await this.relays.putTurn({ ...t, state: 'done' });
        continue;
      }
      rt.relay = { relayId: t.relayId, messageId: t.messageId, from: t.from, hop: t.hop, terminal: t.terminal, task: null };
      rt.markerDirty = true;
    }
    for (const roomId of this.chats.rooms()) {
      for (const m of this.chats.pendingDeliveries(roomId)) {
        if (m.delivery === 'sending')
          await this.chats.update(roomId, m.id, { delivery: 'unknown', deliveryNote: 'Server 重启时附言是否送达未知，没有自动重发' });
      }
    }
    await this.rooms.startup();
    await this.pollMachines();
    this.unsubscribe = this.d.hc.subscribe({ crew: '1' }, (e) => void this.onHcEvent(e).catch((err) => this.log(`处理 hc 事件出错：${String(err)}`)));
    this.timers.push(setInterval(() => void this.pollMachines().catch(() => {}), this.t.machinePollMs));
    this.timers.push(setInterval(() => this.sweep(), this.t.sweepMs));
    this.timers.push(setInterval(() => this.occTick(), this.t.occTickMs));
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const t of this.timers) clearInterval(t);
    this.unsubscribe?.();
    this.rooms.close();
    for (const r of this.rt.values()) {
      r.abort?.abort(new Error('closing'));
      if (r.workingTimer) clearInterval(r.workingTimer);
      if (r.retryTimer) clearTimeout(r.retryTimer);
      for (const q of r.leaseQueue.splice(0)) q.resolve(null);
    }
  }

  // ============ 查询 ============

  listMachines(): Machine[] {
    return [...this.machines.values()].sort((a, b) => Number(b.local) - Number(a.local) || a.name.localeCompare(b.name));
  }

  listBots(): Bot[] {
    return this.bots.all().map((b) => this.toBot(b));
  }

  getBot(id: string): Bot {
    return this.toBot(this.mustBot(id));
  }

  listChats(): Chat[] {
    return this.chats.list();
  }

  checkBotToken(botId: string, token: string): boolean {
    const b = this.bots.get(botId);
    return !!b?.tokenHash && tokenMatches(token, b.tokenHash);
  }

  /** 根据 token 找 bot（notify 用） */
  botByToken(token: string): string | null {
    for (const b of this.bots.all()) if (b.tokenHash && tokenMatches(token, b.tokenHash)) return b.id;
    return null;
  }

  // ============ Bot 生命周期 ============

  async createBot(
    req: CreateBotRequest & { role: string; persona: string; agent: StoredBot['agent']; permissionMode: StoredBot['permissionMode'] },
  ): Promise<Bot> {
    if (this.bots.get(req.id) || this.d.config.deletedBotIds.includes(req.id)) throw new CrewError('BOT_EXISTS', `bot id ${req.id} 已存在或删除过，换一个`);
    const machine = req.machine === this.localName ? null : req.machine;
    if (machine !== null) {
      const m = this.machines.get(machine);
      if (!m) throw new CrewError('VALIDATION', `没有机器 ${machine}`);
      if (!m.online) throw new CrewError('MACHINE_OFFLINE', `${machine} 不在线`);
    }
    const stored: StoredBot = {
      id: req.id,
      name: req.name,
      role: req.role,
      persona: req.persona,
      agent: req.agent,
      machine,
      cwd: req.cwd,
      permissionMode: req.permissionMode,
      terminal: null,
      wantRunning: true,
      tokenHash: null,
      createdAt: nowIso(),
    };
    await this.bots.save(stored);
    this.rt.set(stored.id, this.newRuntime(null));
    await this.chats.create(chatIdOf(stored.id), stored.id, stored.name);
    const rt = this.rt.get(stored.id)!;
    rt.phase = 'starting';
    this.emitBot(stored.id);
    this.markWhoamiAll();
    void this.lifecycle.run(stored.id, () => this.doStart(stored.id)).catch((e) => this.log(`启动 ${stored.id} 出错：${String(e)}`));
    return this.getBot(stored.id);
  }

  async updateBot(id: string, patch: UpdateBotRequest): Promise<Bot> {
    this.mustBot(id);
    const next = await this.bots.update(id, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)));
    if (patch.name) await this.chats.setTitle(chatIdOf(id), next.name);
    this.emitBot(id);
    this.markWhoamiAll();
    return this.getBot(id);
  }

  async startBot(id: string): Promise<Bot> {
    const b = this.mustBot(id);
    const rt = this.runtime(id);
    if (rt.phase !== 'stopped') throw new CrewError('BOT_BUSY', '这个 bot 已经在运行或正在启动');
    if (b.machine && !this.machines.get(b.machine)?.online) throw new CrewError('MACHINE_OFFLINE', `${b.machine} 不在线`);
    await this.bots.update(id, { wantRunning: true });
    rt.phase = 'starting';
    this.emitBot(id);
    void this.lifecycle.run(id, () => this.doStart(id)).catch((e) => this.log(`启动 ${id} 出错：${String(e)}`));
    return this.getBot(id);
  }

  async stopBot(id: string): Promise<Bot> {
    this.mustBot(id);
    const rt = this.runtime(id);
    rt.abort?.abort(new Error('stopped by user'));
    await this.bots.update(id, { wantRunning: false });
    await this.lifecycle.run(id, async () => {
      this.markStopped(id);
      if (rt.terminal) await this.killQuietly(rt.terminal);
    });
    return this.getBot(id);
  }

  async interruptBot(id: string): Promise<void> {
    const rt = this.runtime(id);
    if (!rt.terminal || rt.phase === 'stopped') throw new CrewError('BOT_BUSY', 'bot 没有在运行');
    try {
      await this.d.hc.interrupt(rt.terminal);
    } catch (e) {
      throw toCrewError(e);
    }
    // 打断后 turn 不一定递增：直接解除占用，否则群回合会一直等
    if (rt.occ) this.releaseOcc(id, 'interrupt');
  }

  async deleteBot(id: string): Promise<void> {
    const b = this.mustBot(id);
    const rt = this.runtime(id);
    rt.abort?.abort(new Error('deleted'));
    // 先从所有群移出（各留 notice），再按 P1 删除
    for (const roomId of this.chats.rooms()) {
      const meta = this.chats.roomMeta(roomId);
      if (!meta?.members.includes(id)) continue;
      await this.chats.updateRoom(roomId, { members: meta.members.filter((m) => m !== id) });
      this.rooms.onMembersRemoved(roomId, [id]);
      await this.chats.appendNotice(roomId, `${b.name} 已被删除，移出了群。`).catch(() => {});
    }
    for (const q of rt.leaseQueue.splice(0)) q.resolve(null);
    await this.lifecycle.run(id, async () => {
      this.markStopped(id);
      if (rt.terminal) await this.killQuietly(rt.terminal, true);
      this.approvals.dropBot(id);
      // 机器离线时清不掉 outbox：等机器恢复、对账时按 deletedBotIds 清理
      await this.cleanupRemote(b.machine, id).catch(() => {});
      this.d.config.deletedBotIds.push(id);
      await saveConfig(this.d.paths, this.d.config);
      await this.bots.remove(id);
      await this.chats.archive(chatIdOf(id));
      this.rt.delete(id);
    });
    this.d.emit({ type: 'bot.removed', botId: id });
    this.d.emit({ type: 'chat.removed', chatId: chatIdOf(id) });
    this.markWhoamiAll();
  }

  async screen(id: string, lines = 200): Promise<{ text: string; complete: boolean; terminal: string }> {
    const rt = this.runtime(id);
    if (!rt.terminal) throw new CrewError('NOT_FOUND', '这个 bot 还没有终端');
    try {
      const r = await this.d.hc.read(rt.terminal, lines);
      return { ...r, terminal: rt.terminal };
    } catch (e) {
      throw toCrewError(e);
    }
  }

  // ============ 群（docs/design.md 10.3） ============

  async createRoom(req: CreateRoomRequest & { goal: string }): Promise<Chat> {
    this.checkMembers(req.members, req.members);
    const chat = await this.chats.createRoom(req.title, req.goal, req.members);
    const names = req.members.map((m) => this.bots.get(m)?.name ?? m).join('、');
    await this.chats.appendNotice(chat.id, `群已创建，成员：${names}。发消息开始讨论，用 @<id> 叫某个成员。`);
    this.markWhoami(req.members);
    return this.chats.get(chat.id)!;
  }

  async updateRoom(id: string, patch: UpdateRoomRequest): Promise<Chat> {
    const meta = this.mustRoom(id);
    if (patch.members)
      this.checkMembers(
        patch.members,
        patch.members.filter((m) => !meta.members.includes(m)),
      );
    const { removed, added } = await this.chats.updateRoom(id, patch);
    if (removed.length) this.rooms.onMembersRemoved(id, removed);
    const name = (b: string) => this.bots.get(b)?.name ?? b;
    if (added.length) await this.chats.appendNotice(id, `${added.map(name).join('、')} 加入了群（下次讨论开始参与）。`);
    if (removed.length) await this.chats.appendNotice(id, `${removed.map(name).join('、')} 被移出了群。`);
    this.markWhoami([...meta.members, ...added]);
    return this.chats.get(id)!;
  }

  async deleteRoom(id: string): Promise<void> {
    const meta = this.mustRoom(id);
    this.rooms.onRoomDeleted(id);
    for (const a of this.approvals.moveChat(id, (botId) => chatIdOf(botId))) {
      this.controlApprovals.add(a.id);
      await this.chats.appendNotice(a.chatId, `群已删除，这张审批卡片挪到了这里：${a.title}`).catch(() => {});
    }
    await this.chats.archive(id);
    this.d.emit({ type: 'chat.removed', chatId: id });
    this.markWhoami(meta.members);
  }

  stopRoom(id: string): Chat {
    this.mustRoom(id);
    this.rooms.stop(id);
    return this.chats.get(id)!;
  }

  continueRoom(id: string): Chat {
    this.mustRoom(id);
    this.rooms.continue(id);
    return this.chats.get(id)!;
  }

  async discardPending(id: string): Promise<Chat> {
    this.mustRoom(id);
    if ((this.chats.get(id) as { cycle?: unknown } | undefined)?.cycle) throw new CrewError('BOT_BUSY', '讨论进行中，先停止讨论再跳过待处理的消息');
    const pending = this.chats.pendingRequests(id);
    const last = this.chats.messages(id).at(-1);
    if (pending.length && last) {
      await this.chats.markDispatched(id, last.seq);
      await this.chats.appendNotice(id, `已跳过 ${pending.length} 条待处理的消息，不会发给 bot。`);
    }
    return this.chats.get(id)!;
  }

  /** 群成员：存在、不重复；新加入的必须已升级（docs/design.md 10.10） */
  private checkMembers(members: string[], joining: string[]): void {
    for (const m of members) if (!this.bots.get(m)) throw new CrewError('VALIDATION', `没有 bot ${m}`);
    for (const m of joining) {
      if (!this.roomsEnabled(this.bots.get(m)!)) throw new CrewError('BOT_OUTDATED', `${this.bots.get(m)!.name} 是旧版本启动的，重启这个 bot 以启用群聊`);
    }
  }

  private mustRoom(id: string) {
    const meta = this.chats.roomMeta(id);
    if (!meta) throw new CrewError('NOT_FOUND', '没有这个群');
    return meta;
  }

  // ============ 消息 ============

  async sendUserMessage(chatId: string, text: string, clientId: string): Promise<{ message: Message; created: boolean }> {
    if (this.chats.isRoom(chatId)) {
      const meta = this.chats.roomMeta(chatId)!;
      const r = await this.chats.appendUser(chatId, text, clientId, { mentions: parseMentions(text, meta.members, true) });
      if (r.kind === 'conflict') throw new CrewError('VALIDATION', '同一个 clientId 对应了不同的正文');
      if (r.kind === 'duplicate') return { message: r.message, created: false };
      this.rooms.onRequest(chatId);
      return { message: r.message, created: true };
    }
    const botId = this.chats.botIdOf(chatId);
    if (!botId) throw new CrewError('NOT_FOUND', '没有这个会话');
    const r = await this.chats.appendUser(chatId, text, clientId);
    if (r.kind === 'conflict') throw new CrewError('VALIDATION', '同一个 clientId 对应了不同的正文');
    if (r.kind === 'duplicate') return { message: r.message, created: false };
    const fake = this.d.fakeControl && /^\/fake\s+(\S[\s\S]*?)\s*$/u.exec(text.trim());
    if (fake) {
      const rt = this.runtime(botId);
      const updated = await this.chats.update(chatId, r.message.id, { delivery: 'delivered', deliveryNote: 'fake 指令，没有送入终端' });
      let out: string | null;
      try {
        out = rt.terminal ? this.d.fakeControl!(rt.terminal, fake[1]!) : '这个 bot 没有终端';
      } catch (e) {
        out = `fake 指令出错：${e instanceof Error ? e.message : String(e)}`;
      }
      await this.chats.appendNotice(chatId, out ?? `未知的 fake 指令：${fake[1]}`);
      return { message: updated, created: true };
    }
    this.emitBot(botId);
    this.kick(botId);
    return { message: r.message, created: true };
  }

  /** 回答决策卡片（docs/design.md 10.7） */
  async answerNeed(chatId: string, needId: string, req: AnswerNeedRequest): Promise<{ answer: Message; need: Message }> {
    const room = this.chats.isRoom(chatId);
    if (!room && !this.chats.botIdOf(chatId)) throw new CrewError('NOT_FOUND', '没有这个会话');
    const need = this.chats.message(chatId, needId);
    if (!need || need.type !== 'need' || !need.need) throw new CrewError('NOT_FOUND', '没有这张决策卡片');
    let option: string | null = null;
    let text: string;
    if (req.option !== undefined) {
      if (!need.need.options.includes(req.option)) throw new CrewError('VALIDATION', '选项不属于这张卡片');
      option = req.option;
      text = req.option;
    } else {
      text = req.text!.trim();
    }
    const asker = need.from.id ?? '';
    const askerIn = room ? (this.chats.roomMeta(chatId)?.members ?? []).includes(asker) : !!this.bots.get(asker);
    const r = await this.chats.answerNeed(chatId, needId, { option, text }, req.clientId, !room);
    if (r.kind === 'conflict') throw new CrewError('VALIDATION', r.reason);
    if (r.kind === 'stale') throw new CrewError('APPROVAL_STALE', '这张卡片已经回答过了');
    if (r.kind === 'created') {
      if (!room) {
        this.emitBot(asker);
        this.kick(asker);
      } else if (askerIn) {
        this.rooms.onRequest(chatId, asker);
      } else {
        await this.chats.appendNotice(chatId, `已记录你的回答；提问的 ${this.bots.get(asker)?.name ?? asker} 已不在群里，不会开始讨论。`);
      }
    }
    return { answer: r.answer, need: r.need };
  }

  async resolveApproval(id: string, optionId: string, note: string | undefined): Promise<Approval> {
    const pre = this.approvals.get(id);
    const control = !!pre && !!note?.trim() && (this.chats.isRoom(pre.chatId) || this.controlApprovals.has(id));
    try {
      if (!control) return await this.resolvePlain(id, optionId, note);
      return await this.resolveWithNote(pre, optionId, note!);
    } finally {
      if (this.approvals.get(id)?.state !== 'pending') this.controlApprovals.delete(id);
      // 复核判定「提示框变了」但 bot 还停在 blocked：马上重新建卡，不让用户手里没有卡片
      if (pre && this.approvals.get(id)?.state === 'expired') void this.rebuildApproval(pre.botId);
    }
  }

  private async rebuildApproval(botId: string): Promise<void> {
    const rt = this.rt.get(botId);
    if (!rt?.terminal || rt.phase === 'stopped' || rt.status?.state !== 'blocked' || this.approvals.pendingFor(rt.terminal)) return;
    const a = await this.approvals.onBlocked(this.blockedCtx(botId, rt.status.kind ?? null)).catch((err) => {
      this.log(`重新建审批卡片失败：${String(err)}`);
      return null;
    });
    if (!a) return;
    if (this.chats.isRoom(a.chatId)) this.controlApprovals.add(a.id);
    await this.chats.appendNotice(a.chatId, `提示框还在，已重新生成审批卡片：${a.title}`).catch(() => {});
  }

  private async resolvePlain(id: string, optionId: string, note: string | undefined): Promise<Approval> {
    const r = await this.approvals.resolve(id, optionId, note);
    if (!r.ok) throw new CrewError(r.code, r.message);
    const a = r.approval;
    await this.chats.appendNotice(a.chatId, `审批「${a.title}」：${verdictOf(a, r.option.label)}`).catch(() => {});
    if (r.note && a.state === 'resolved') {
      // 按键已经成功；说明没能入队只提示，不让整个请求失败
      await this.sendUserMessage(a.chatId, r.note, `note-${a.id}`).catch(async (e) => {
        this.log(`审批说明入队失败：${String(e)}`);
        await this.chats
          .appendNotice(a.chatId, `你的说明没能发给 bot（${e instanceof Error ? e.message : String(e)}），请直接在聊天里再发一次`)
          .catch(() => {});
      });
    }
    return a;
  }

  /**
   * 群里的「拒绝并说明」（docs/design.md 10.9）：按键前冻结调度器、让当前回合等附言；按键成功后立即把附言发给审批绑定的终端。
   * 附言不开启讨论，也不进任何回合提示。
   */
  private async resolveWithNote(pre: Approval, optionId: string, note: string): Promise<Approval> {
    const terminal = this.approvals.terminalOf(pre.id);
    const rt = this.rt.get(pre.botId);
    if (!rt || !terminal) return this.resolvePlain(pre.id, optionId, note);
    rt.frozen++;
    const occ = rt.occ && rt.occ.terminal === terminal ? rt.occ : null;
    if (occ) occ.awaitingNote = true;
    try {
      const r = await this.approvals.resolve(pre.id, optionId, note);
      if (!r.ok) throw new CrewError(r.code, r.message);
      const a = r.approval;
      await this.chats.appendNotice(a.chatId, `审批「${a.title}」：${verdictOf(a, r.option.label)}`).catch(() => {});
      if (r.note && a.state === 'resolved') await this.sendApprovalNote(a, r.note, terminal);
      return a;
    } finally {
      if (occ) occ.awaitingNote = false;
      rt.frozen--;
      this.checkOcc(pre.botId);
      this.kick(pre.botId);
    }
  }

  private async sendApprovalNote(a: Approval, note: string, terminal: string): Promise<void> {
    const b = this.bots.get(a.botId);
    const rt = this.rt.get(a.botId);
    if (!b || !rt || !this.chats.has(a.chatId)) return;
    const added = await this.chats.appendUser(a.chatId, note, `note-${a.id}`, { replyTo: `approval:${a.id}`, noteTo: a.botId, delivery: 'sending' });
    if (added.kind !== 'created') return;
    const msg = added.message;
    if (rt.terminal !== terminal || rt.phase === 'stopped') {
      await this.chats.update(a.chatId, msg.id, { delivery: 'failed', deliveryNote: 'bot 已重启，说明没有送出' });
      await this.chats.appendNotice(a.chatId, `${b.name} 已重启，说明没有送出，请直接发消息。`).catch(() => {});
      return;
    }
    // 回合标记不变：附言之后 bot 在群里说的话仍算这个回合
    const hadOcc = rt.occ?.terminal === terminal;
    const occ = this.occupy(a.botId, rt, terminal, rt.turn);
    // 按键可能已经让 turn 前进（被拒绝的那次执行结束了）：基线跟上，附言送达结果未知时也不会被当成已结束
    occ.baseline = Math.max(occ.baseline, rt.turn);
    await this.persistLastSend(a.botId, occ);
    try {
      const sent = await this.d.hc.send(terminal, approvalNotePrompt(b, a.chatId, a.title, note));
      occ.baseline = Math.max(occ.baseline, sent.turn);
      await this.persistLastSend(a.botId, occ);
      await this.chats.update(a.chatId, msg.id, { delivery: 'delivered' });
    } catch (e) {
      const kind = e instanceof HcError ? e.kind : 'error';
      const definite = ['blocked', 'unavailable', 'status_mismatch', 'finished', 'not_found'].includes(kind);
      if (definite && !hadOcc && rt.occ === occ) this.releaseOcc(a.botId, 'quiet');
      await this.chats.update(a.chatId, msg.id, {
        delivery: definite ? 'failed' : 'unknown',
        deliveryNote: definite ? `说明没有送出（${kind}）` : `说明是否送达未知（${kind}），没有自动重发`,
      });
      await this.chats.appendNotice(a.chatId, `你的说明${definite ? '没有送出' : '是否送达未知'}（${kind}），需要的话请直接发消息。`).catch(() => {});
    }
  }

  /** /bot/notify：bot 说 outbox 里有新消息 */
  notify(botId: string): void {
    this.pull(botId);
  }

  // ============ 内部：启动与握手 ============

  private async doStart(id: string): Promise<void> {
    const rt = this.runtime(id);
    const abort = new AbortController();
    rt.abort = abort;
    rt.phase = 'starting';
    rt.ready = false;
    // 旧终端地址作废：对账看到它不在了不该把这次启动判成「已结束」
    rt.terminal = null;
    rt.status = null;
    if (rt.occ) this.releaseOcc(id, 'gone');
    this.emitBot(id);
    const chatId = chatIdOf(id);
    try {
      const b = this.mustBot(id);
      const existing = await this.d.hc.list({ 'crew.bot': id });
      for (const t of existing) {
        if (t.state === 'live' && t.address === b.briefedTerminal) {
          // 接回握手完成过的活终端：不换 token、不重新握手
          this.adopt(id, t);
          await this.bots.update(id, { terminal: t.address });
          return;
        }
        // 没完成握手的（比如停在目录信任框）或已结束的：清掉重来
        if (t.state === 'live') await this.d.hc.kill(t.address).catch(() => {});
        await this.d.hc.rm(t.address).catch(() => {});
      }
      const token = newToken();
      await this.bots.update(id, { tokenHash: hashToken(token), lastSend: null });
      const home = await this.d.ops.home(b.machine);
      await this.d.ops.installExecutable(b.machine, `${home}/.crew/bin/crew`, this.d.cliScript);
      // 目录预建（Codex 沙箱里 crew.sh 建不了 ~/.crew 下的目录，docs/design.md 11.3）
      for (const dir of [outboxDir(home, id), `${home}/.crew/turn`, `${home}/.crew/whoami`]) await this.d.ops.ensureDir(b.machine, dir);
      await this.d.ops.writeText(b.machine, turnMarkerPath(home, id), '').catch(() => {});
      rt.markerDirty = false;
      await this.d.ops.writeTextAtomic(b.machine, whoamiPath(home, id), this.whoamiText(b)).catch((e) => {
        this.markWhoami([id]);
        this.log(`写 whoami 失败（${id}）：${String(e)}`);
      });
      const term = await this.d.hc.run({
        on: b.machine,
        cwd: b.cwd,
        name: `crew-${id}`,
        argv: agentArgv(b, home),
        labels: { crew: '1', 'crew.bot': id },
        env: { CREW_URL: this.d.config.publicUrl, CREW_BOT: id, CREW_TOKEN: token },
      });
      rt.terminal = term.address;
      rt.status = term.status;
      rt.statusMs = term.statusMs;
      rt.turn = term.turn;
      await this.bots.update(id, { terminal: term.address });
      this.emitBot(id);

      const deadline = Date.now() + this.t.handshakeMs;
      // 1. 等第一次 idle/done；status 为 null 期间读屏找对话框（目录信任框不报状态）
      await this.waitReady(id, deadline, abort.signal);
      // 2. 发身份说明，记下 turn
      const sent = await this.d.hc.send(term.address, briefPrompt(this.mustBot(id)));
      const briefTurn = sent.turn;
      // 3. 等 turn 变大且回到 idle/done
      await this.waitFor(id, (r) => r.turn > briefTurn && isQuiet(r.status), deadline, abort.signal);
      await this.bots.update(id, { briefedTerminal: term.address, briefVersion: BRIEF_VERSION });
      rt.ready = true;
      rt.phase = 'running';
      this.emitBot(id);
      await this.chats.appendNotice(chatId, `${b.name} 已就绪${b.machine ? `（${b.machine}）` : ''}`);
      // 重启前没收尾的转发回合：终端已经换了，直接收尾
      this.resumeRelay(id);
      this.markWhoami([id]);
      this.kick(id);
      this.pull(id);
    } catch (e) {
      if (abort.signal.aborted) return;
      const reason = e instanceof HcError ? `${e.kind}：${e.message}` : e instanceof Error ? e.message : String(e);
      this.log(`启动 ${id} 失败：${reason}`);
      if (rt.terminal) await this.killQuietly(rt.terminal);
      this.markStopped(id);
      await this.chats.appendNotice(chatId, `启动失败：${reason}。可以点「启动」重试。`).catch(() => {});
    } finally {
      if (rt.abort === abort) rt.abort = null;
    }
  }

  /** 等到第一次 idle/done。status 为 null 时每 probeMs 读一次屏，认出光标菜单就建审批卡片。 */
  private async waitReady(id: string, deadline: number, signal: AbortSignal): Promise<void> {
    const rt = this.runtime(id);
    while (!isQuiet(rt.status)) {
      if (Date.now() > deadline) throw new Error('等 Agent 就绪超时');
      if (rt.phase === 'stopped') throw new Error('终端已结束');
      if (rt.status === null && rt.terminal) {
        const screen = await this.d.hc.read(rt.terminal).catch(() => null);
        if (screen) {
          const created = await this.approvals.onBlocked(this.blockedCtx(id, null), screen.text);
          if (created) await this.chats.appendNotice(chatIdOf(id), `启动时需要你确认：${created.title}`);
        }
      }
      await this.waitFor(id, (r) => isQuiet(r.status) || r.phase === 'stopped', Math.min(deadline, Date.now() + this.t.probeMs), signal).catch((e) => {
        if (signal.aborted) throw e;
      });
    }
    if (rt.terminal) this.approvals.expireFor(rt.terminal);
  }

  private waitFor(id: string, pred: (r: Runtime) => boolean, deadline: number, signal: AbortSignal): Promise<void> {
    const rt = this.runtime(id);
    if (pred(rt)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const done = (err?: unknown) => {
        clearTimeout(timer);
        rt.waiters.delete(check);
        signal.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve();
      };
      const check = () => {
        if (rt.phase === 'stopped' && !pred(rt)) return done(new Error('终端已结束'));
        if (pred(rt)) done();
      };
      const onAbort = () => done(signal.reason);
      const timer = setTimeout(() => done(new Error('超时')), Math.max(0, deadline - Date.now()));
      rt.waiters.add(check);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  // ============ 内部：调度器（DM 投递 + 群回合租约，docs/design.md 10.5） ============

  /** 能不能往终端里发 DM（P1 规则） */
  private canDeliver(id: string): boolean {
    const b = this.bots.get(id);
    const rt = this.rt.get(id);
    if (!b || !rt) return false;
    if (!rt.ready || rt.phase !== 'running' || !rt.terminal) return false;
    if (b.machine && !this.machines.get(b.machine)?.online) return false;
    // status 为 null 也能发：回合结束后常见（docs/design.md 10.5，不看瞬时 status）
    if (rt.status?.state === 'blocked') return false;
    return true;
  }

  /** 能不能把终端借给群回合：DM 的条件 + 终端没有未结束的执行 + 不在干活（status 为 null 也可以：回合结束后常见） */
  private canLease(id: string): boolean {
    const b = this.bots.get(id);
    const rt = this.rt.get(id);
    if (!b || !rt) return false;
    if (!rt.ready || rt.phase !== 'running' || !rt.terminal || rt.occ) return false;
    if (b.machine && !this.machines.get(b.machine)?.online) return false;
    const st = rt.status?.state;
    return st !== 'working' && st !== 'blocked';
  }

  private kick(id: string): void {
    this.pump(id);
  }

  /** 取下一个工作项：DM 和群租约请求按到达先后（FIFO） */
  private pump(id: string): void {
    const rt = this.rt.get(id);
    if (!rt || this.closed || rt.sending || rt.lease || rt.relay || rt.frozen > 0) return;
    if (Date.now() < rt.retryAt) return;
    const dm = this.chats.pendingDeliveries(chatIdOf(id)).find((m) => m.delivery === 'queued');
    const req = rt.leaseQueue[0];
    if (dm && (!req || Date.parse(dm.ts) <= req.at)) {
      if (dm.relay) {
        // bot→bot 消息：按群回合的准入独占终端（docs/design.md 11.4）
        if (this.canLease(id)) this.startRelay(id, dm);
        return;
      }
      if (!this.canDeliver(id)) return;
      rt.sending = true;
      void this.clearStaleMarker(id)
        .then((ok) => (ok ? this.deliverOne(id, dm) : this.retryLater(id, rt)))
        .catch((e) => this.log(`投递 ${id} 出错：${e instanceof Error ? e.message : String(e)}`))
        .finally(() => {
          rt.sending = false;
          this.pump(id);
        });
      return;
    }
    if (req && this.canLease(id)) {
      rt.leaseQueue.shift();
      const lease: Lease = { botId: id, roomId: req.roomId, terminal: rt.terminal! };
      rt.lease = lease;
      req.resolve(lease);
    }
  }

  private retryLater(id: string, rt: Runtime): void {
    rt.retryAt = Date.now() + this.t.retryMs;
    if (rt.retryTimer) clearTimeout(rt.retryTimer);
    rt.retryTimer = setTimeout(() => {
      rt.retryTimer = null;
      rt.retryAt = 0;
      this.pump(id);
    }, this.t.retryMs);
    rt.retryTimer.unref?.();
  }

  private async deliverOne(id: string, next: Message): Promise<void> {
    const chatId = chatIdOf(id);
    const b = this.mustBot(id);
    const rt = this.runtime(id);
    const term = rt.terminal!;
    await this.chats.update(chatId, next.id, { delivery: 'sending' });
    const hadOcc = rt.occ?.terminal === term;
    const occ = this.occupy(id, rt, term, rt.turn);
    await this.persistLastSend(id, occ);
    let outcome: { delivery: 'delivered' | 'queued' | 'failed' | 'unknown'; note?: string };
    let kind = '';
    try {
      const sent = await this.d.hc.send(term, wrapUserMessage(b, next.id, this.deliveryText(chatId, next)));
      occ.baseline = Math.max(occ.baseline, sent.turn);
      await this.persistLastSend(id, occ);
      outcome = { delivery: 'delivered' };
    } catch (e) {
      kind = e instanceof HcError ? e.kind : 'error';
      if (kind === 'blocked' || kind === 'unavailable' || kind === 'status_mismatch') outcome = { delivery: 'queued' };
      else if (kind === 'finished' || kind === 'not_found') outcome = { delivery: 'failed', note: '终端已结束，请重新启动 bot 后重发' };
      // 连接断了、请求超时（hc 自己没有 timeout 错误，超时是我们这边等不到回应）：结果未知，不重发
      else outcome = { delivery: 'unknown', note: `投递结果未知（${kind}），没有自动重发` };
      // 明确没送进去：这次发送不算占用；占用是前一条消息留下的就不动
      if ((outcome.delivery === 'queued' || outcome.delivery === 'failed') && !hadOcc && rt.occ === occ) this.releaseOcc(id, 'quiet');
    }
    // 送的这段时间里 bot 可能被删除（会话已归档）
    if (!this.chats.has(chatId)) return;
    await this.chats.update(chatId, next.id, { delivery: outcome.delivery, ...(outcome.note ? { deliveryNote: outcome.note } : {}) });
    this.emitBot(id);
    if (outcome.delivery === 'delivered') return;
    if (kind === 'unavailable') void this.pollMachines();
    if (outcome.delivery === 'queued') this.retryLater(id, rt);
    // 只有发送时的那个终端仍是当前终端，才把 bot 判成停止（期间可能已经停止后重新启动）
    if (outcome.delivery === 'failed' && this.rt.get(id) === rt && rt.terminal === term) this.markStopped(id);
  }

  /** DM 里回答决策卡片的消息：带上问题，bot 才知道在回答什么 */
  private deliveryText(chatId: string, m: Message): string {
    if (!m.replyTo) return m.text;
    const need = this.chats.message(chatId, m.replyTo);
    if (need?.type !== 'need' || !need.need) return m.text;
    return `（回答你的决策卡片 ${encLine(need.need.question)}）\n${m.text}`;
  }

  // ---- 终端占用 ----

  private occupy(id: string, rt: Runtime, terminal: string, baseline: number): Occupancy {
    if (rt.occ && rt.occ.terminal === terminal) {
      rt.occ.quietSince = null;
      return rt.occ;
    }
    if (rt.occ) this.releaseOcc(id, 'gone');
    let resolve!: (r: EndReason) => void;
    const done = new Promise<EndReason>((r) => (resolve = r));
    const occ: Occupancy = { terminal, baseline, quietSince: null, awaitingNote: false, resolve, done };
    rt.occ = occ;
    return occ;
  }

  private releaseOcc(id: string, reason: EndReason): void {
    const rt = this.rt.get(id);
    const o = rt?.occ;
    if (!rt || !o) return;
    rt.occ = null;
    o.resolve(reason);
    if (this.bots.get(id)?.lastSend) void this.persistLastSend(id, null);
    this.pump(id);
  }

  private async persistLastSend(id: string, occ: Occupancy | null): Promise<void> {
    if (!this.bots.get(id)) return;
    await this.bots
      .update(id, { lastSend: occ ? { terminal: occ.terminal, baseline: occ.baseline } : null })
      .catch((e) => this.log(`写 lastSend 失败：${String(e)}`));
  }

  /** 看占用能不能解除（turn 事件、状态变化、定时） */
  private checkOcc(id: string): void {
    const rt = this.rt.get(id);
    const o = rt?.occ;
    if (!rt || !o) return;
    if (rt.phase === 'stopped' || rt.terminal !== o.terminal) return this.releaseOcc(id, 'gone');
    // 机器断线：回合算失败（docs/design.md 10.9）；还不知道机器状态（刚启动）时不算
    const machine = this.bots.get(id)?.machine;
    if (machine && this.machines.get(machine)?.online === false) {
      // 转发回合：断线不算结束，远端 bot 可能还在跑；重连后接着等（docs/design.md 11.4）
      if (rt.relay?.terminal === o.terminal) {
        o.quietSince = null;
        return;
      }
      return this.releaseOcc(id, 'gone');
    }
    if (o.awaitingNote) return;
    const st = rt.status?.state;
    const busy = st === 'working' || st === 'blocked';
    if (rt.turn > o.baseline && !busy && rt.turnState !== 'working' && rt.turnState !== 'blocked') return this.releaseOcc(id, 'turn');
    if (busy || !this.streamUp) {
      o.quietSince = null;
      return;
    }
    if (o.quietSince === null) o.quietSince = Date.now();
    // 兜底：事件流在线、连续 quietMs 不忙就放开（turn 已前进但 turnState 残留也靠它解开）
    else if (Date.now() - o.quietSince >= this.t.quietMs) this.releaseOcc(id, rt.turn > o.baseline ? 'turn' : 'quiet');
  }

  /** 推进占用的 baseline，并持久化到 lastSend 和进行中的转发记录（docs/design.md 11.3、11.4） */
  private async bumpBaseline(id: string, turn: number): Promise<void> {
    const rt = this.rt.get(id);
    const o = rt?.occ;
    if (!rt || !o || turn <= o.baseline) return;
    o.baseline = turn;
    await this.persistLastSend(id, o);
    const run = rt.relay;
    const rec = run && run.terminal === o.terminal ? this.relays.turn(run.relayId) : null;
    if (rec?.state === 'active' && rec.baseline < turn)
      await this.relays.putTurn({ ...rec, baseline: turn }).catch((e) => this.log(`写转发记录失败：${String(e)}`));
  }

  private occTick(): void {
    for (const id of this.rt.keys()) {
      this.checkOcc(id);
      this.refreshUnknownApproval(id);
    }
  }

  /** 一直 blocked、卡片还是 unknown：重新读屏，提示框画出来了就换成能解析的卡片（签名不同，旧卡片作废） */
  private refreshUnknownApproval(id: string): void {
    const rt = this.rt.get(id);
    if (!rt?.terminal || rt.phase === 'stopped' || rt.status?.state !== 'blocked') return;
    const term = rt.terminal;
    if (this.approvals.pendingFor(term)?.kind !== 'unknown') return;
    void this.approvals
      .upgradeUnknown(this.blockedCtx(id, rt.status.kind ?? null))
      .then(async (a) => {
        if (!a) return;
        if (this.chats.isRoom(a.chatId)) this.controlApprovals.add(a.id);
        if (rt.terminal === term && rt.status?.state === 'blocked') this.approvals.onBlockedTurn(term, rt.turn);
        await this.chats.appendNotice(a.chatId, `${this.bots.get(id)?.name ?? id} 需要你审批：${a.title}`).catch(() => {});
      })
      .catch((err) => this.log(`刷新审批卡片失败：${String(err)}`));
  }

  // ---- 群回合用的接口 ----

  private roomHost(): RoomHost {
    return {
      chats: this.chats,
      bot: (id) => this.bots.get(id),
      tryLease: (botId, roomId) => {
        const rt = this.rt.get(botId);
        if (!rt || rt.sending || rt.lease || rt.relay || rt.frozen > 0 || rt.leaseQueue.length > 0) return null;
        if (this.chats.pendingDeliveries(chatIdOf(botId)).some((m) => m.delivery === 'queued')) return null;
        if (!this.canLease(botId)) return null;
        const lease: Lease = { botId, roomId, terminal: rt.terminal! };
        rt.lease = lease;
        return lease;
      },
      acquireLease: (botId, roomId, signal) =>
        new Promise<Lease | null>((resolve) => {
          const rt = this.rt.get(botId);
          if (!rt || signal.aborted) return resolve(null);
          const req: LeaseRequest = {
            roomId,
            at: Date.now(),
            resolve: (l) => {
              signal.removeEventListener('abort', onAbort);
              resolve(l);
            },
          };
          const onAbort = () => {
            const i = rt.leaseQueue.indexOf(req);
            if (i >= 0) {
              rt.leaseQueue.splice(i, 1);
              req.resolve(null);
            }
          };
          signal.addEventListener('abort', onAbort, { once: true });
          rt.leaseQueue.push(req);
          this.pump(botId);
        }),
      releaseLease: (lease) => {
        const rt = this.rt.get(lease.botId);
        if (rt?.lease !== lease) return;
        rt.lease = null;
        this.emitBot(lease.botId);
        this.pump(lease.botId);
      },
      flushOutbox: (botId) => this.flushOutbox(botId),
      setTurnMarker: (botId, content) => this.writeMarker(botId, content ?? ''),
      sendTurn: (lease, text) => this.sendTurn(lease, text),
      waitTurnEnd: (lease, deadline, signal) => this.waitTurnEnd(lease, deadline, signal),
      notice: async (chatId, text) => {
        await this.chats.appendNotice(chatId, text).catch(() => {});
      },
      log: (m) => this.log(m),
    };
  }

  private async sendTurn(lease: Lease, text: string): Promise<SendOutcome> {
    const id = lease.botId;
    const rt = this.rt.get(id);
    if (!rt || rt.lease !== lease || rt.terminal !== lease.terminal || rt.phase !== 'running') return { kind: 'failed', reason: 'bot 已停止' };
    // 占用在发送之前预留；结果未知时 baseline 用发送之前的 turn
    const occ = this.occupy(id, rt, lease.terminal, rt.turn);
    this.leaseOcc.set(lease, occ);
    await this.persistLastSend(id, occ);
    this.emitBot(id);
    try {
      const sent = await this.d.hc.send(lease.terminal, text);
      occ.baseline = Math.max(occ.baseline, sent.turn);
      await this.persistLastSend(id, occ);
      return { kind: 'sent' };
    } catch (e) {
      const kind = e instanceof HcError ? e.kind : 'error';
      if (['blocked', 'unavailable', 'status_mismatch', 'finished', 'not_found'].includes(kind)) {
        if (rt.occ === occ) this.releaseOcc(id, 'quiet');
        if (kind === 'unavailable') void this.pollMachines();
        return { kind: 'failed', reason: kind };
      }
      return { kind: 'unknown' };
    }
  }

  private waitTurnEnd(lease: Lease, deadline: number, signal: AbortSignal): Promise<EndReason | 'timeout' | 'aborted'> {
    const occ = this.leaseOcc.get(lease);
    if (!occ) return Promise.resolve('gone');
    this.checkOcc(lease.botId);
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish('timeout'), Math.max(0, deadline - Date.now()));
      const onAbort = () => finish('aborted');
      const finish = (r: EndReason | 'timeout' | 'aborted') => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(r);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      void occ.done.then(finish);
    });
  }

  // ============ 内部：outbox 拉取（唯一入库路径） ============

  /** 后台拉取：已有拉取在跑就让它结束后再来一次 */
  private pull(id: string): void {
    const rt = this.rt.get(id);
    if (!rt || this.closed) return;
    if (rt.pullP) {
      rt.pullAgain = true;
      return;
    }
    rt.pullAgain = false;
    void this.runPull(id).then((r) => {
      if ((r.more || rt.pullAgain) && this.rt.get(id) === rt) this.pull(id);
    });
  }

  private runPull(id: string): Promise<PullResult> {
    const rt = this.rt.get(id)!;
    const p: Promise<PullResult> = this.pullPass(id).finally(() => {
      if (rt.pullP === p) rt.pullP = null;
    });
    rt.pullP = p;
    return p;
  }

  /** 拉取屏障（docs/design.md 10.6）：等进行中的拉取结束，再完整跑一次在此之后开始的扫描（含续批） */
  async flushOutbox(id: string): Promise<boolean> {
    const rt = this.rt.get(id);
    if (!rt) return false;
    for (let i = 0; i < 100; i++) {
      while (rt.pullP) await rt.pullP.catch(() => {});
      const r = await this.runPull(id);
      if (!r.ok) return false;
      if (!r.more) return true;
    }
    return false;
  }

  private async pullPass(id: string): Promise<PullResult> {
    const rt = this.rt.get(id);
    const b = this.bots.get(id);
    if (!rt || !b || this.closed) return { ok: false, more: false };
    if (b.machine && !this.machines.get(b.machine)?.online) return { ok: false, more: false };
    const started = Date.now();
    try {
      const home = await this.d.ops.home(b.machine);
      const dir = outboxDir(home, id);
      const files = (await this.d.ops.listFiles(b.machine, dir)).filter((f) => OUTBOX_FILE.test(f) && !rt.stuckFiles.has(f)).sort();
      for (let i = 0; i < files.length; i += PULL_BATCH) {
        const done: string[] = [];
        for (const f of files.slice(i, i + PULL_BATCH)) {
          // bot 被删除：不再碰它的目录（否则 rejected/ 会被重新建出来）
          if (this.closed || !this.bots.get(id)) {
            await this.d.ops.removeFiles(b.machine, done);
            return { ok: false, more: false };
          }
          if (Date.now() - started > this.t.pullSoftDeadlineMs) {
            await this.d.ops.removeFiles(b.machine, done);
            return { ok: true, more: true };
          }
          const full = `${dir}/${f}`;
          const r = await this.d.ops.readText(b.machine, full);
          if (!r.ok) {
            if (r.reason === 'not_found') continue;
            await this.rejectFile(b, rt, f, full, `读取失败（${r.reason}${r.detail ? `：${r.detail}` : ''}）`);
            continue;
          }
          const p = parseOutboxFile(r.text);
          const botMsgId = OUTBOX_FILE.exec(f)![1]!;
          if (!p.ok) {
            await this.rejectFile(b, rt, f, full, p.reason);
            continue;
          }
          if (!this.bots.get(id)) break;
          const out = await this.ingest(id, botMsgId, p, rt, f, full);
          if (out === 'done') done.push(full);
        }
        await this.d.ops.removeFiles(b.machine, done);
      }
      return { ok: true, more: false };
    } catch (e) {
      this.log(`拉取 ${id} 的 outbox 失败：${e instanceof Error ? e.message : String(e)}`);
      return { ok: false, more: false };
    }
  }

  /** 一条 outbox 消息入库（docs/design.md 10.4）。返回 done（可以删文件）或 handled（已移走） */
  private async ingest(
    id: string,
    botMsgId: string,
    p: Extract<ParsedOutbox, { ok: true }>,
    rt: Runtime,
    f: string,
    full: string,
  ): Promise<'done' | 'handled'> {
    const b = this.bots.get(id)!;
    const dm = chatIdOf(id);
    const fields = (extra: Partial<BotMessageFields> = {}): BotMessageFields => ({
      type: p.type === 'need' ? 'need' : 'text',
      text: p.text,
      ...(p.type === 'need' ? { need: { question: p.text, options: p.options } } : {}),
      ...extra,
    });
    const toDm = async (extra: Partial<BotMessageFields> = {}) => {
      if (p.type === 'pass') return 'done' as const;
      if (!this.chats.has(dm)) {
        await this.rejectFile(b, rt, f, full, `会话 ${dm} 不存在`);
        return 'handled' as const;
      }
      const res = await this.chats.appendBot(dm, id, botMsgId, p.ts, fields(extra));
      if (res.kind === 'conflict') await this.chats.appendNotice(dm, `收到一条 id 重复但内容不同的消息（${botMsgId}），已保留先到的那条`);
      return 'done' as const;
    };

    if (p.type === 'message') return this.ingestRelay(id, botMsgId, p, rt, f, full);
    if (p.chat === dm) return toDm();

    const meta = this.chats.roomMeta(p.chat);
    if (meta && meta.members.includes(id)) {
      if (p.type === 'pass') return 'done';
      const cls = this.rooms.classify(p.chat, id, p.turn);
      // 已经入库过的（上次删文件失败又读到）走去重，不算超上限
      if (cls.overCap && !this.chats.hasBotMsg(p.chat, id, botMsgId)) {
        await this.d.ops.reject(b.machine, full).catch(() => rt.stuckFiles.add(f));
        if (this.rooms.noteOverCap(p.chat)) await this.chats.appendNotice(p.chat, `${b.name} 这个回合发言太多，之后的消息已移到 rejected/。`).catch(() => {});
        return 'handled';
      }
      const res = await this.chats.appendBot(
        p.chat,
        id,
        botMsgId,
        p.ts,
        fields({
          mentions: parseMentions(p.text, meta.members, false),
          ...(p.turn ? { turn: { ...p.turn, current: cls.current } } : {}),
        }),
      );
      if (res.kind === 'created') this.rooms.onIngested(p.chat, res.message);
      if (res.kind === 'conflict') await this.chats.appendNotice(p.chat, `收到 ${b.name} 一条 id 重复但内容不同的消息（${botMsgId}），已保留先到的那条`);
      return 'done';
    }
    // 曾经所在的群（已退出 / 已删除）：转进它的 DM，不丢
    if (isRoomId(p.chat) && this.chats.wasMember(p.chat, id)) return toDm({ redirectedFrom: p.chat });
    await this.rejectFile(b, rt, f, full, `会话 ${p.chat} 不属于这个 bot`);
    return 'handled';
  }

  /** bot→bot 消息入库（docs/design.md 11.4）：去重 → 校验 → 跳数 → 限流 → 进目标的 DM 排队 */
  private async ingestRelay(
    id: string,
    botMsgId: string,
    p: Extract<ParsedOutbox, { ok: true }>,
    rt: Runtime,
    f: string,
    full: string,
  ): Promise<'done' | 'handled'> {
    const b = this.bots.get(id)!;
    const target = p.chat.startsWith('dm-') ? p.chat.slice(3) : '';
    const targetDm = chatIdOf(target);
    // 1. 已入库过（删文件失败后重读）
    if (this.relays.hasReceipt(id, botMsgId) || (this.chats.has(targetDm) && this.chats.hasBotMsg(targetDm, id, botMsgId))) return 'done';
    const reject = async (reason: string): Promise<'handled'> => {
      try {
        await this.d.ops.reject(b.machine, full);
      } catch (e) {
        if (e instanceof HcError && (e.kind === 'unavailable' || e.kind === 'disconnected')) throw e;
        rt.stuckFiles.add(f);
      }
      this.log(`拒绝 ${id} 发给 ${target || p.chat} 的消息：${reason}`);
      await this.chats.appendNotice(chatIdOf(id), `发给 ${target || p.chat} 的消息没有送出：${reason}`).catch(() => {});
      return 'handled';
    };
    // 太旧的文件：去重记录可能已经淘汰，不入库
    const stamp = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/.exec(botMsgId);
    const at = stamp ? Date.UTC(+stamp[1]!, +stamp[2]! - 1, +stamp[3]!, +stamp[4]!, +stamp[5]!, +stamp[6]!) : 0;
    if (Date.now() - at > RELAY_RETENTION_MS) return reject('消息超过 30 天，已过期');
    // 2. 校验
    const tb = this.bots.get(target);
    if (!tb || !this.chats.has(targetDm)) return reject(`没有 bot ${target || p.chat}`);
    if (target === id) return reject('不能发给自己');
    if (!this.relayEnabled(b)) return reject('你是旧版本启动的，重启后才能给其他 bot 发消息');
    if (!this.relayEnabled(tb)) return reject(`${tb.name} 是旧版本启动的，重启它之后才能收 bot 消息`);
    // 3. 跳数：relay 头查账本（必须是发给发送者的转发）；进行中的转发回合给下限
    let hop = 1;
    if (p.relay) {
      const rec = this.relays.turn(p.relay);
      if (!rec || rec.to !== id) return reject('转发标记无效');
      hop = rec.hop + 1;
    }
    const active = this.relays.activeFor(id);
    if (active) hop = Math.max(hop, active.hop + 1);
    if (hop > RELAY_MAX_HOP) return reject(`bot 之间连续转发最多 ${RELAY_MAX_HOP} 次，需要反馈请用 crew say 告诉用户`);
    // 4. 限流
    if (this.relays.countSince(id, Date.now() - RELAY_RATE_WINDOW_MS) >= RELAY_RATE_MAX)
      return reject(`最近 60 分钟已经发了 ${RELAY_RATE_MAX} 条 bot 消息，稍后再发`);
    // 5. 入库：消息和接收记录在同一把会话锁里先后 fsync
    const res = await this.chats.appendRelay(targetDm, id, botMsgId, p.ts, p.text, hop, (m) =>
      this.relays.addReceipt({ sender: id, botMsgId, to: target, messageId: m.id, hop }),
    );
    if (res.kind === 'conflict') await this.chats.appendNotice(targetDm, `收到 ${b.name} 一条 id 重复但内容不同的消息（${botMsgId}），已保留先到的那条`);
    if (res.kind === 'created') {
      this.emitBot(target);
      this.kick(target);
    }
    return 'done';
  }

  // ---- 转发回合（docs/design.md 11.4） ----

  /** 写回合标记（群回合、转发回合、清空共用）。写转发标记前置上 markerDirty，写成功后按内容更新 */
  private async writeMarker(id: string, content: string): Promise<boolean> {
    const b = this.bots.get(id);
    const rt = this.rt.get(id);
    if (!b || !rt) return false;
    const isRelay = content.startsWith('relay ');
    if (isRelay) rt.markerDirty = true;
    try {
      const home = await this.d.ops.home(b.machine);
      await this.d.ops.writeText(b.machine, turnMarkerPath(home, id), content ? `${content}\n` : '');
      rt.markerDirty = isRelay;
      return true;
    } catch (e) {
      this.log(`写回合标记失败（${id}）：${String(e)}`);
      return false;
    }
  }

  /** 投递用户 DM 前：残留的转发标记先清掉，不让用户任务继承旧的跳数 */
  private async clearStaleMarker(id: string): Promise<boolean> {
    const rt = this.rt.get(id);
    if (!rt?.markerDirty) return true;
    return this.writeMarker(id, '');
  }

  private startRelay(id: string, m: Message): void {
    const rt = this.runtime(id);
    const run: RelayRun = { relayId: newId('r'), messageId: m.id, from: m.relay!.from, hop: m.relay!.hop, terminal: rt.terminal!, task: null };
    rt.relay = run;
    this.emitBot(id);
    run.task = this.runRelay(id, run, m).catch((e) => {
      this.log(`转发回合 ${run.relayId}（${id}）出错：${e instanceof Error ? e.message : String(e)}`);
      return this.finishRelay(id, run, true);
    });
  }

  private async runRelay(id: string, run: RelayRun, m: Message): Promise<void> {
    const rt = this.runtime(id);
    const b = this.mustBot(id);
    const dm = chatIdOf(id);
    const baseline = rt.turn;
    await this.relays.putTurn({
      relayId: run.relayId,
      from: run.from,
      to: id,
      hop: run.hop,
      messageId: m.id,
      terminal: run.terminal,
      baseline,
      state: 'active',
    });
    if (!(await this.writeMarker(id, `relay ${run.relayId}`))) {
      // 标记写不进去（机器断线等）：这次不发，收尾后稍后再试（先定好重试时间，收尾时的 pump 才不会立刻重来）
      this.retryLater(id, rt);
      await this.finishRelay(id, run, false);
      return;
    }
    await this.chats.update(dm, m.id, { delivery: 'sending' });
    const occ = this.occupy(id, rt, run.terminal, baseline);
    await this.persistLastSend(id, occ);
    const fb = this.bots.get(run.from);
    const from = fb ? { id: fb.id, name: fb.name, role: fb.role } : { id: run.from, name: run.from, role: '' };
    let outcome: { delivery: 'delivered' | 'queued' | 'failed' | 'unknown'; note?: string };
    let kind = '';
    try {
      const sent = await this.d.hc.send(run.terminal, relayPrompt(b, from, run.hop, m.id, m.text));
      await this.bumpBaseline(id, sent.turn);
      outcome = { delivery: 'delivered' };
    } catch (e) {
      kind = e instanceof HcError ? e.kind : 'error';
      if (kind === 'blocked' || kind === 'unavailable' || kind === 'status_mismatch') outcome = { delivery: 'queued' };
      else if (kind === 'finished' || kind === 'not_found') outcome = { delivery: 'failed', note: '终端已结束，bot 重新启动后不会自动重发' };
      else outcome = { delivery: 'unknown', note: `投递结果未知（${kind}），没有自动重发` };
      if ((outcome.delivery === 'queued' || outcome.delivery === 'failed') && rt.occ === occ) this.releaseOcc(id, 'quiet');
    }
    if (this.chats.has(dm)) await this.chats.update(dm, m.id, { delivery: outcome.delivery, ...(outcome.note ? { deliveryNote: outcome.note } : {}) });
    this.emitBot(id);
    if (outcome.delivery === 'queued' || outcome.delivery === 'failed') {
      // 明确没送进去：不等执行结束，直接收尾。先定好重试时间 / 先判停止，收尾里的 pump 才不会立刻把下一条往坏终端里发（agy 评审）
      if (outcome.delivery === 'queued') this.retryLater(id, rt);
      if (outcome.delivery === 'failed' && this.rt.get(id) === rt && rt.terminal === run.terminal) this.markStopped(id);
      await this.finishRelay(id, run, false);
      if (kind === 'unavailable') void this.pollMachines();
      return;
    }
    // 等这次执行真正结束（没有超时；断线不算结束，见 checkOcc）
    await occ.done;
    await this.finishRelay(id, run, true);
  }

  /** 收尾：拉取屏障 → 清标记 → 账本 done → 放开调度器。失败就保持独占，每 relayRetryMs 重试 */
  private async finishRelay(id: string, run: RelayRun, barrier: boolean): Promise<void> {
    for (;;) {
      const rt = this.rt.get(id);
      const rec = this.relays.turn(run.relayId);
      if (!this.bots.get(id) || !rt) {
        if (rec?.state === 'active') await this.relays.putTurn({ ...rec, state: 'done' });
        return;
      }
      if (this.closed) return;
      const ok = (!barrier || (await this.flushOutbox(id))) && (await this.writeMarker(id, ''));
      if (ok) {
        if (rec?.state === 'active') await this.relays.putTurn({ ...rec, state: 'done' });
        if (rt.relay === run) rt.relay = null;
        this.emitBot(id);
        this.pump(id);
        return;
      }
      this.log(`转发回合 ${run.relayId}（${id}）收尾失败，${Math.round(this.t.relayRetryMs / 1000)} 秒后重试`);
      await sleep(this.t.relayRetryMs);
    }
  }

  /** 重启后接手没收尾的转发回合：同一个终端还在跑就恢复独占接着等；终端没了就直接收尾；机器离线等重连 */
  private resumeRelay(id: string): void {
    const rt = this.rt.get(id);
    const run = rt?.relay;
    const b = this.bots.get(id);
    if (!rt || !run || run.task || !b) return;
    if (b.machine && this.machines.get(b.machine)?.online !== true) return;
    if (rt.phase === 'running' && rt.terminal === run.terminal) {
      const rec = this.relays.turn(run.relayId);
      const last = b.lastSend?.terminal === run.terminal ? b.lastSend.baseline : 0;
      const baseline = Math.max(rec?.baseline ?? 0, last);
      const occ = this.occupy(id, rt, run.terminal, baseline);
      occ.baseline = Math.max(occ.baseline, baseline);
      run.task = occ.done.then(() => this.finishRelay(id, run, true));
      this.checkOcc(id);
      return;
    }
    if (rt.phase === 'starting' && rt.terminal === null) return; // 启动中，doStart 就绪后再来
    run.task = this.finishRelay(id, run, true);
  }

  // ---- whoami（docs/design.md 11.5） ----

  private markWhoami(ids: string[]): void {
    for (const id of ids) {
      if (!this.bots.get(id)) continue;
      this.whoamiDirty.add(id);
      void this.flushWhoami(id);
    }
  }

  private markWhoamiAll(): void {
    this.markWhoami(this.bots.all().map((b) => b.id));
  }

  /** 单飞：写的时候又变了，写完再写一次最新快照。离线或失败保持脏，机器回来再写 */
  private async flushWhoami(id: string): Promise<void> {
    if (this.whoamiBusy.has(id) || this.closed) return;
    this.whoamiBusy.add(id);
    try {
      while (this.whoamiDirty.has(id) && !this.closed) {
        const b = this.bots.get(id);
        if (!b) {
          this.whoamiDirty.delete(id);
          break;
        }
        if (b.machine && this.machines.get(b.machine)?.online !== true) break;
        this.whoamiDirty.delete(id);
        try {
          const home = await this.d.ops.home(b.machine);
          await this.d.ops.writeTextAtomic(b.machine, whoamiPath(home, id), this.whoamiText(b));
        } catch (e) {
          this.whoamiDirty.add(id);
          this.log(`写 whoami 失败（${id}）：${String(e)}`);
          break;
        }
      }
    } finally {
      this.whoamiBusy.delete(id);
    }
  }

  private whoamiText(b: StoredBot): string {
    const label = (x: StoredBot) => `${x.id}（${x.name}${x.role ? `，${x.role}` : ''}）`;
    const lines = [
      `你是「${b.name}」，bot id：${b.id}`,
      `角色：${b.role || '（无）'}`,
      ...(b.persona.trim() ? [`人设：${b.persona.trim()}`] : []),
      `Agent：${b.agent}；机器：${b.machine ?? this.localName}；工作目录：${b.cwd}`,
      `你的单聊：${chatIdOf(b.id)}（回复用户：crew say ${chatIdOf(b.id)} "<内容>"）`,
      `能收发 bot 消息：${this.relayEnabled(b) ? '是（crew message <botId> "<内容>"）' : '否（重启后启用）'}`,
      '',
      '所在的群：',
    ];
    const rooms = this.chats.rooms().filter((r) => this.chats.roomMeta(r)?.members.includes(b.id));
    if (rooms.length === 0) lines.push('（没有）');
    for (const r of rooms) {
      const meta = this.chats.roomMeta(r)!;
      const chat = this.chats.get(r);
      lines.push(`- ${r}「${chat?.title ?? ''}」${meta.goal ? `目标：${meta.goal}` : ''}`);
      lines.push(`  成员：${meta.members.map((m) => (this.bots.get(m) ? label(this.bots.get(m)!) : m)).join('、')}`);
    }
    const others = this.bots.all().filter((x) => x.id !== b.id);
    lines.push('', '其他 bot：', ...(others.length ? others.map((x) => `- ${label(x)}`) : ['（没有）']));
    return lines.join('\n') + '\n';
  }

  // ============ 搜索（docs/design.md 11.6） ============

  search(q: string, limit: number): SearchResponse {
    const needle = q.trim().toLowerCase();
    const has = (s: string | undefined) => !!s && s.toLowerCase().includes(needle);
    const chats: Chat[] = [];
    for (const c of this.chats.list()) {
      if (chats.length >= SEARCH_CHATS_MAX) break;
      const meta = this.chats.isRoom(c.id) ? this.chats.roomMeta(c.id) : null;
      const botId = this.chats.botIdOf(c.id);
      const members = meta ? meta.members : botId ? [botId] : [];
      if (has(c.title) || has(meta?.goal) || members.some((m) => has(m) || has(this.bots.get(m)?.name))) chats.push(c);
    }
    const hits: SearchHit[] = [];
    for (const c of this.chats.list()) {
      const msgs = this.chats.messages(c.id);
      let n = 0;
      for (let i = msgs.length - 1; i >= 0 && n < limit; i--) {
        const m = msgs[i]!;
        if (m.type === 'notice' || !has(m.text)) continue;
        hits.push({ chatId: c.id, messageId: m.id, seq: m.seq, ts: m.ts, from: m.from, snippet: snippet(m.text, needle) });
        n++;
      }
    }
    hits.sort((a, b) => b.ts.localeCompare(a.ts));
    return { chats, messages: hits.slice(0, limit) };
  }

  private async rejectFile(b: StoredBot, rt: Runtime, name: string, full: string, reason: string): Promise<void> {
    if (!this.bots.get(b.id)) return;
    try {
      await this.d.ops.reject(b.machine, full);
      await this.chats.appendNotice(chatIdOf(b.id), `bot 的一条消息无法读取，已移到 rejected/：${reason}`);
    } catch (e) {
      // 移不走：记下来以后跳过，只提示这一次
      if (e instanceof HcError && (e.kind === 'unavailable' || e.kind === 'disconnected')) throw e;
      rt.stuckFiles.add(name);
      this.log(`移动坏文件 ${full} 失败：${String(e)}`);
      await this.chats.appendNotice(chatIdOf(b.id), `bot 的一条消息无法读取（${reason}），而且没能移到 rejected/，已跳过：${full}`);
    }
  }

  // ============ 内部：hc 事件与对账 ============

  private async onHcEvent(e: HcEvent): Promise<void> {
    switch (e.type) {
      case 'snapshot':
        this.streamUp = true;
        // 重连后 60 秒安静计时从头开始
        for (const r of this.rt.values()) if (r.occ) r.occ.quietSince = null;
        await this.reconcile(e.terminals, null);
        return;
      case 'stream_down':
        this.streamUp = false;
        for (const r of this.rt.values()) if (r.occ) r.occ.quietSince = null;
        return;
      case 'created':
        return;
      case 'status': {
        const id = this.botByTerminal(e.address);
        if (id) await this.onStatus(id, e.status, e.statusMs);
        return;
      }
      case 'turn': {
        const id = this.botByTerminal(e.address);
        if (!id) return;
        const rt = this.runtime(id);
        if (e.turn >= rt.turn) rt.turnState = e.state;
        rt.turn = Math.max(rt.turn, e.turn);
        if (rt.status?.state === 'blocked' && rt.terminal) this.approvals.onBlockedTurn(rt.terminal, rt.turn);
        if (rt.occ && (rt.status?.state === 'blocked' || e.state === 'blocked')) void this.bumpBaseline(id, rt.turn);
        this.notifyWaiters(id);
        this.checkOcc(id);
        return;
      }
      case 'finished':
      case 'lost': {
        const id = this.botByTerminal(e.address);
        if (!id) return;
        const rt = this.runtime(id);
        const wasRunning = rt.phase !== 'stopped';
        this.markStopped(id);
        this.pull(id);
        if (wasRunning) {
          const how = e.type === 'lost' ? '终端丢失' : `终端已结束${e.exitCode !== null ? `（退出码 ${e.exitCode}）` : ''}`;
          await this.chats.appendNotice(chatIdOf(id), `${how}。可以点「启动」重新开始。`);
        }
        return;
      }
      case 'removed':
        return;
    }
  }

  private async onStatus(id: string, status: HcStatus | null, statusMs: number | null): Promise<void> {
    const rt = this.runtime(id);
    if (rt.phase === 'stopped') return; // 停止/删除过程中 kill 引起的状态变化
    const prev = rt.status;
    rt.status = status;
    rt.statusMs = statusMs;
    // 进入 blocked：Codex 这时 turn 已经 +1，批准后的短暂 idle 不能算执行结束
    if (status?.state === 'blocked' && rt.occ) void this.bumpBaseline(id, rt.turn);
    // 群回合的阶段先更新，再去读屏建卡（建卡要等读屏）
    if (rt.lease?.onPhase) {
      if (status?.state === 'blocked') rt.lease.onPhase('blocked');
      else if (status?.state === 'working') rt.lease.onPhase('working');
    }
    const term = rt.terminal;
    if (term) {
      if (status?.state === 'blocked') {
        const a = await this.approvals.onBlocked(this.blockedCtx(id, status.kind ?? null), undefined).catch((err) => {
          this.log(`建审批卡片失败：${String(err)}`);
          return null;
        });
        // 建卡要读屏，期间可能已经收到 turn 事件
        if (rt.status?.state === 'blocked' && rt.terminal === term) this.approvals.onBlockedTurn(term, rt.turn);
        if (a) {
          if (this.chats.isRoom(a.chatId)) this.controlApprovals.add(a.id);
          await this.chats.appendNotice(a.chatId, a.kind === 'auth' ? a.title : `${this.bots.get(id)?.name ?? id} 需要你审批：${a.title}`).catch(() => {});
        }
      } else if (prev?.state === 'blocked' || (prev === null && status !== null)) {
        this.approvals.expireFor(term);
      }
    }
    // 发送之后变成 error（API 出错等）：这次执行结束了
    if (status?.state === 'error' && prev?.state !== 'error' && rt.occ) this.releaseOcc(id, 'error');
    this.syncWorkingTimer(id);
    if (isQuiet(status) || status === null) this.pull(id);
    this.checkOcc(id);
    this.notifyWaiters(id);
    this.emitBot(id);
    this.kick(id);
  }

  /**
   * 用快照对账。onlyMachine 不为 undefined 时只处理那台机器上的 bot。
   * bot 所在机器不在线：快照里本来就没有它的终端，不下「已结束」的结论。
   */
  private async reconcile(terminals: HcTerminal[], onlyMachine: string | null | undefined): Promise<void> {
    const byBot = new Map<string, HcTerminal>();
    for (const t of terminals) {
      const id = t.labels['crew.bot'];
      if (!id) continue;
      if (!this.bots.get(id)) {
        if (this.d.config.deletedBotIds.includes(id)) await this.killQuietly(t.address, true);
        continue;
      }
      if (t.state === 'live') byBot.set(id, t);
    }
    for (const b of this.bots.all()) {
      if (onlyMachine !== undefined && onlyMachine !== null && b.machine !== onlyMachine) continue;
      if (b.machine && !this.machines.get(b.machine)?.online) continue;
      const rt = this.runtime(b.id);
      const t = byBot.get(b.id);
      if (t && rt.phase === 'stopped') {
        if (!b.wantRunning || t.address !== b.briefedTerminal) {
          // 用户已停止（当时没杀掉），或者握手没完成（Server 在启动中途重启）：结束它，不接回
          await this.killQuietly(t.address, true);
          if (b.wantRunning) await this.chats.appendNotice(chatIdOf(b.id), 'Server 重启时 bot 还没启动完成，已结束那个终端。可以点「启动」重新开始。');
          continue;
        }
        // Server 重启后接回仍在跑的 bot：不重新握手
        this.adopt(b.id, t);
        if (b.terminal !== t.address) await this.bots.update(b.id, { terminal: t.address });
      } else if (t) {
        if (rt.phase === 'starting' && rt.terminal !== t.address) continue; // 启动中，还不是这次的终端
        this.applyTerminal(b.id, t);
        await this.syncApprovals(b.id, t);
        this.emitBot(b.id);
        this.kick(b.id);
        this.pull(b.id);
      } else if (rt.phase === 'starting' && rt.terminal) {
        // 启动中终端没了（断线期间错过了 finished）：让握手立即失败，而不是等满超时
        this.markStopped(b.id);
      } else if (rt.phase === 'running') {
        this.markStopped(b.id);
        this.pull(b.id);
        this.resumeRelay(b.id);
      } else if (rt.phase === 'stopped') {
        this.pull(b.id);
        this.resumeRelay(b.id);
      }
    }
  }

  private async pollMachines(): Promise<void> {
    let list;
    try {
      list = await this.d.hc.machines();
    } catch (e) {
      this.log(`machine.list 失败：${String(e)}`);
      return;
    }
    const cameBack: string[] = [];
    const firstSeen: string[] = [];
    const seen = new Set(list.map((m) => m.name));
    // 从 hc 里移除的机器：标成离线（不删，bot 可能还指向它）
    for (const [name, m] of this.machines) if (!m.local && m.online && !seen.has(name)) list.push({ name, online: false });
    for (const m of list) {
      if (m.name === this.localName) continue;
      const prev = this.machines.get(m.name);
      if (!prev || prev.online !== m.online) {
        this.machines.set(m.name, { name: m.name, local: false, online: m.online, ver: this.clock.next() });
        this.d.emit({ type: 'machine.upsert', machine: this.machines.get(m.name)! });
        if (prev && m.online) cameBack.push(m.name);
        if (!prev && m.online) firstSeen.push(m.name);
        for (const b of this.bots.all())
          if (b.machine === m.name) {
            this.emitBot(b.id);
            this.checkOcc(b.id);
            if (m.online) void this.flushWhoami(b.id);
          }
      }
    }
    // Server 启动后第一次看到在线：对账由事件快照负责，这里只补清理已删除 bot 的 outbox
    for (const name of firstSeen) {
      for (const id of this.d.config.deletedBotIds) await this.cleanupRemote(name, id).catch(() => {});
    }
    for (const name of cameBack) {
      try {
        const terms = await this.d.hc.list({ crew: '1' });
        await this.reconcile(
          terms.filter((t) => t.address.startsWith(`${name}/`)),
          name,
        );
        for (const id of this.d.config.deletedBotIds) await this.cleanupRemote(name, id).catch(() => {});
      } catch (e) {
        this.log(`机器 ${name} 恢复后对账失败：${String(e)}`);
      }
    }
  }

  private sweep(): void {
    for (const b of this.bots.all()) this.pull(b.id);
  }

  private async cleanupRemote(machine: string | null, botId: string): Promise<void> {
    const home = await this.d.ops.home(machine);
    await this.d.ops.removeDir(machine, outboxDir(home, botId));
    await this.d.ops.removeDir(machine, `${home}/.crew/rejected/${botId}`);
    await this.d.ops.removeFiles(machine, [turnMarkerPath(home, botId), whoamiPath(home, botId)]);
  }

  // ============ 内部：小工具 ============

  private applyTerminal(id: string, t: HcTerminal): void {
    const rt = this.runtime(id);
    // 换了终端，或快照里的 turn 跳过了我们没收到的 turn 事件：上一个 turn 事件带的状态作废
    if (rt.terminal !== t.address || t.turn !== rt.turn) rt.turnState = null;
    rt.terminal = t.address;
    rt.status = t.status;
    rt.statusMs = t.statusMs;
    rt.turn = t.turn;
    this.syncWorkingTimer(id);
    this.notifyWaiters(id);
    this.checkOcc(id);
  }

  /** 接回一个握手完成过的活终端：直接进入 running，补建审批卡片，补投递和拉取 */
  private adopt(id: string, t: HcTerminal): void {
    const rt = this.runtime(id);
    const b = this.bots.get(id);
    // 先进入 running，applyTerminal 里的 working 定时拉取才会启动
    rt.phase = 'running';
    rt.ready = true;
    this.applyTerminal(id, t);
    // 重启前发过东西、或者无法确认空闲：先算占用（docs/design.md 10.5）
    const last = b?.lastSend && b.lastSend.terminal === t.address ? b.lastSend : null;
    if (!rt.occ && (last || !t.status || t.status.state === 'working' || t.status.state === 'blocked')) {
      this.occupy(id, rt, t.address, last ? last.baseline : t.turn);
      this.checkOcc(id);
    }
    // 转发标记可能还在（重启前写的）
    rt.markerDirty = true;
    this.resumeRelay(id);
    this.markWhoami([id]);
    void this.syncApprovals(id, t);
    this.emitBot(id);
    this.kick(id);
    this.pull(id);
  }

  private async syncApprovals(id: string, t: HcTerminal): Promise<void> {
    if (t.status?.state === 'blocked') {
      if (!this.approvals.pendingFor(t.address)) {
        const a = await this.approvals.onBlocked(this.blockedCtx(id, t.status.kind ?? null)).catch(() => null);
        if (a) await this.chats.appendNotice(a.chatId, a.kind === 'auth' ? a.title : `需要你审批：${a.title}`).catch(() => {});
      }
    } else if (t.status !== null) {
      this.approvals.expireFor(t.address);
    }
  }

  /** working 期间每 workingPullMs 拉一次 outbox（中途进度不用等这一轮结束） */
  private syncWorkingTimer(id: string): void {
    const rt = this.runtime(id);
    if (rt.phase !== 'stopped' && rt.status?.state === 'working') {
      if (!rt.workingTimer) rt.workingTimer = setInterval(() => this.pull(id), this.t.workingPullMs);
    } else if (rt.workingTimer) {
      clearInterval(rt.workingTimer);
      rt.workingTimer = null;
    }
  }

  private markStopped(id: string): void {
    const rt = this.rt.get(id);
    if (!rt) return;
    rt.phase = 'stopped';
    rt.ready = false;
    rt.status = null;
    rt.turnState = null;
    if (rt.workingTimer) {
      clearInterval(rt.workingTimer);
      rt.workingTimer = null;
    }
    if (rt.occ) this.releaseOcc(id, 'gone');
    this.approvals.dropBot(id);
    this.notifyWaiters(id);
    this.emitBot(id);
  }

  private async killQuietly(terminal: string, alsoRm = false): Promise<void> {
    await this.d.hc.kill(terminal).catch(() => {});
    if (alsoRm) await this.d.hc.rm(terminal).catch(() => {});
  }

  /** 审批归属：正持有某个群的回合租约 → 那个群；否则 DM（docs/design.md 10.9） */
  private blockedCtx(id: string, kind: string | null) {
    const b = this.mustBot(id);
    const rt = this.runtime(id);
    const room = rt.lease && this.chats.isRoom(rt.lease.roomId) ? rt.lease.roomId : null;
    return {
      botId: id,
      agent: b.agent,
      chatId: room ?? chatIdOf(id),
      terminal: rt.terminal!,
      machineLabel: b.machine ?? this.localName,
      statusMs: kind === null && rt.status === null ? null : rt.statusMs,
      turn: rt.turn,
      kind,
      turnNow: () => rt.turn,
    };
  }

  private botByTerminal(address: string): string | null {
    for (const [id, rt] of this.rt) if (rt.terminal === address) return id;
    return null;
  }

  private notifyWaiters(id: string): void {
    const rt = this.rt.get(id);
    if (!rt) return;
    for (const w of [...rt.waiters]) w();
  }

  private newRuntime(terminal: string | null): Runtime {
    return {
      phase: 'stopped',
      terminal,
      status: null,
      statusMs: null,
      turn: 0,
      turnState: null,
      ready: false,
      abort: null,
      sending: false,
      lease: null,
      leaseQueue: [],
      frozen: 0,
      occ: null,
      retryAt: 0,
      retryTimer: null,
      pullP: null,
      pullAgain: false,
      workingTimer: null,
      waiters: new Set(),
      ver: this.clock.next(),
      stuckFiles: new Set(),
      relay: null,
      markerDirty: false,
    };
  }

  private runtime(id: string): Runtime {
    const rt = this.rt.get(id);
    if (!rt) throw new CrewError('NOT_FOUND', `没有 bot ${id}`);
    return rt;
  }

  private mustBot(id: string): StoredBot {
    const b = this.bots.get(id);
    if (!b) throw new CrewError('NOT_FOUND', `没有 bot ${id}`);
    return b;
  }

  private roomsEnabled(b: StoredBot): boolean {
    return (b.briefVersion ?? 0) >= ROOMS_MIN_BRIEF;
  }

  private relayEnabled(b: StoredBot): boolean {
    return (b.briefVersion ?? 0) >= RELAY_MIN_BRIEF;
  }

  private emitBot(id: string): void {
    const b = this.bots.get(id);
    const rt = this.rt.get(id);
    if (!b || !rt) return;
    rt.ver = this.clock.next();
    this.d.emit({ type: 'bot.upsert', bot: this.toBot(b) });
  }

  private toBot(b: StoredBot): Bot {
    const rt = this.rt.get(b.id) ?? this.newRuntime(b.terminal);
    const machineOnline = b.machine === null || this.machines.get(b.machine)?.online === true;
    let state: BotState;
    if (rt.phase === 'stopped') state = 'stopped';
    else if (rt.status === null) state = rt.terminal && this.approvals.pendingFor(rt.terminal) ? 'blocked' : rt.ready ? 'idle' : 'starting';
    else state = rt.status.state;
    if (rt.phase === 'starting' && !rt.ready && state !== 'blocked') state = 'starting';
    const pendingApproval = rt.terminal ? this.approvals.pendingFor(rt.terminal) : null;
    const blockedKind = state === 'blocked' ? (pendingApproval?.kind ?? (rt.status?.kind as Bot['status']['blockedKind']) ?? 'unknown') : undefined;
    const queued = this.chats.pendingDeliveries(chatIdOf(b.id)).filter((m) => m.delivery === 'queued').length;
    return {
      id: b.id,
      name: b.name,
      role: b.role,
      persona: b.persona,
      agent: b.agent,
      machine: b.machine,
      cwd: b.cwd,
      permissionMode: b.permissionMode,
      terminal: rt.terminal ?? b.terminal,
      status: {
        state,
        ...(blockedKind ? { blockedKind } : {}),
        ...(rt.status?.msg ? { msg: rt.status.msg } : {}),
        machineOnline,
        queued,
      },
      createdAt: b.createdAt,
      roomsEnabled: this.roomsEnabled(b),
      relayEnabled: this.relayEnabled(b),
      ver: rt.ver,
    };
  }
}

function whoamiPath(home: string, botId: string): string {
  return `${home}/.crew/whoami/${botId}`;
}

/** 命中处前后各约 SNIPPET_CONTEXT 个字符（按码点，不切断 emoji），换行折成空格 */
export function snippet(text: string, needleLower: string): string {
  const lower = text.toLowerCase();
  const idx = lower.length === text.length ? lower.indexOf(needleLower) : -1;
  const cps = Array.from(text);
  const at = idx < 0 ? 0 : Array.from(text.slice(0, idx)).length;
  const len = Array.from(needleLower).length;
  const start = Math.max(0, at - SNIPPET_CONTEXT);
  const end = Math.min(cps.length, at + len + SNIPPET_CONTEXT);
  const body = cps
    .slice(start, end)
    .join('')
    .replace(/\s*\n\s*/g, ' ');
  return `${start > 0 ? '…' : ''}${body}${end < cps.length ? '…' : ''}`;
}

function isQuiet(s: HcStatus | null): boolean {
  return s?.state === 'idle' || s?.state === 'done';
}

function verdictOf(a: Approval, label: string): string {
  return a.state === 'resolved' ? `已选择「${label}」` : a.state === 'expired' ? '提示框已经变了，没有按键（卡片已失效）' : '按键失败，请打开屏幕查看';
}

/** hc 的错误转成 API 错误码 */
function toCrewError(e: unknown): unknown {
  if (!(e instanceof HcError)) return e;
  switch (e.kind) {
    case 'not_found':
    case 'finished':
      return new CrewError('NOT_FOUND', '终端已不存在');
    case 'unavailable':
      return new CrewError('MACHINE_OFFLINE', '机器不在线');
    case 'disconnected':
    case 'timeout':
      return new CrewError('HERDR_UNAVAILABLE', `暂时连不上 herdr-core（${e.kind}）`);
    default:
      return new CrewError('INTERNAL', `hc 出错（${e.kind}）：${e.message}`);
  }
}
