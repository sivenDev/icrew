// 群聊的一次讨论（docs/design.md 10.6）：轮次、选人、回合、结束条件、暂存、重启后的提示。
// 往终端里发东西、等回合结束、拉取屏障都由 Crew 的每 bot 调度器提供（RoomHost），这里只管算法和群状态。
import type { Message, RoomCycle, TurnPhase, TurnResult } from '@crew/shared';
import type { StoredBot } from '../store/bots.ts';
import { isControlMessage, type ChatStore } from '../store/chats.ts';
import { newId, nowIso } from '../util.ts';
import { turnPrompt } from './prompts.ts';

/** 调度器借给群回合的租约：拿到之后到 releaseLease 之前，这个 bot 的终端只属于这个回合 */
export interface Lease {
  botId: string;
  roomId: string;
  terminal: string;
  /** 回合进行中 bot 进入/离开 blocked 时由调度器调用 */
  onPhase?: (p: TurnPhase) => void;
}

export type SendOutcome = { kind: 'sent' | 'unknown' } | { kind: 'failed'; reason: string };
/** 回合结束的原因：turn 正常结束；interrupt 被打断；error 出错；gone 终端换了/结束/机器断线；quiet 60 秒没开始干活 */
export type EndReason = 'turn' | 'interrupt' | 'error' | 'gone' | 'quiet';

export interface RoomHost {
  readonly chats: ChatStore;
  bot(id: string): StoredBot | null;
  /** 现在就能借给群回合（不排队）；不能返回 null */
  tryLease(botId: string, roomId: string): Lease | null;
  /** 排队等租约；signal 中止时返回 null */
  acquireLease(botId: string, roomId: string, signal: AbortSignal): Promise<Lease | null>;
  releaseLease(lease: Lease): void;
  /** 拉取屏障：等进行中的拉取结束，再完整拉一次；失败返回 false */
  flushOutbox(botId: string): Promise<boolean>;
  /** 写/清回合标记文件；失败返回 false */
  setTurnMarker(botId: string, content: string | null): Promise<boolean>;
  sendTurn(lease: Lease, text: string): Promise<SendOutcome>;
  /** 等这次发送引起的执行结束（终端占用解除） */
  waitTurnEnd(lease: Lease, deadline: number, signal: AbortSignal): Promise<EndReason | 'timeout' | 'aborted'>;
  notice(chatId: string, text: string): Promise<void>;
  log(msg: string): void;
}

export interface RoomTimings {
  /** 唯一候选人忙时最多等多久 */
  singleWaitMs: number;
  /** 一个回合最多等多久 */
  turnTimeoutMs: number;
}

export const DEFAULT_ROOM_TIMINGS: RoomTimings = { singleWaitMs: 10 * 60_000, turnTimeoutMs: 20 * 60_000 };

const MAX_ROUNDS = 3;
const MAX_SPOKEN = 10;
/** 单个回合超过这么多条就拒收（防止 bot 写错循环刷屏） */
export const TURN_HARD_CAP = 6;
const HISTORY_MAX = 24;
const HISTORY_CHARS = 8000;
const REQUESTS_CHARS = 16000;
const HELD_MAX = 3;

interface ActiveTurn {
  botId: string;
  cycleId: string;
  turnId: string;
  /** 本回合计数的 say/need */
  count: number;
  needs: number;
  capNotified: boolean;
}

interface RoomRun {
  /** 每次开新讨论、删群都 +1：迟到的异步回调核对它 */
  gen: number;
  cycle: RoomCycle | null;
  loop: Promise<void> | null;
  /** 等待（waiting 阶段）的中止器：stop / superseding / 移出成员时用 */
  waitAbort: AbortController | null;
  /** 删群时中止正在等的回合 */
  turnAbort: AbortController | null;
  /** 待接替：讨论结束后再开一次；firstBot = 决策回答的提问者 */
  next: { firstBot?: string } | null;
  active: ActiveTurn | null;
  /** 本次讨论每个 bot 计数的条数（结束小结用） */
  tally: Map<string, number>;
}

export class RoomRunner {
  private runs = new Map<string, RoomRun>();
  /** `${roomId}:${botId}` → 暂存的消息 id（最多 3 条） */
  private held = new Map<string, string[]>();
  private readonly host: RoomHost;
  private readonly t: RoomTimings;
  private closed = false;

  constructor(host: RoomHost, timings: Partial<RoomTimings> = {}) {
    this.host = host;
    this.t = { ...DEFAULT_ROOM_TIMINGS, ...timings };
  }

  /** Server 启动时：讨论不恢复；在途的、待处理的各发一条提示 */
  async startup(): Promise<void> {
    const chats = this.host.chats;
    for (const id of chats.rooms()) {
      const meta = chats.roomMeta(id);
      if (!meta) continue;
      if (meta.inflight) {
        const who = this.host.bot(meta.inflight.botId)?.name ?? meta.inflight.botId;
        await chats.setInflight(id, null);
        await this.host.notice(id, `Server 重启，讨论中断；这些消息可能已经发给了 ${who}，没有自动重发，需要的话点「继续讨论」。`);
      }
      const pending = chats.pendingRequests(id).length;
      if (pending > 0) await this.host.notice(id, `有 ${pending} 条消息还没开始讨论，点「继续讨论」开始。`);
    }
  }

  close(): void {
    this.closed = true;
    for (const r of this.runs.values()) {
      r.gen++;
      r.waitAbort?.abort();
      r.turnAbort?.abort();
    }
  }

  // ============ 外部事件 ============

  /** 群里来了一条讨论请求（用户消息、决策回答）。firstBot：决策回答的提问者先说 */
  onRequest(roomId: string, firstBot?: string): void {
    const run = this.run(roomId);
    if (run.loop) {
      run.next = { ...(firstBot ? { firstBot } : run.next?.firstBot ? { firstBot: run.next.firstBot } : {}) };
      if (run.cycle && run.cycle.state === 'running') {
        run.cycle.state = 'superseding';
        this.publish(roomId, run);
      }
      run.waitAbort?.abort();
      return;
    }
    this.start(roomId, firstBot);
  }

  /** 「继续讨论」：没有进行中的讨论且有待处理请求时开始 */
  continue(roomId: string): void {
    const run = this.run(roomId);
    if (run.loop) return;
    this.start(roomId);
  }

  /** 停止：清掉待接替、取消等待，正在进行的回合等它结束 */
  stop(roomId: string): void {
    const run = this.runs.get(roomId);
    if (!run?.loop) return;
    run.next = null;
    if (run.cycle) {
      run.cycle.state = 'stopping';
      this.publish(roomId, run);
    }
    run.waitAbort?.abort();
  }

  /** 移出成员 / 删 bot：从队列去掉、取消对它的等待；正在进行的回合不打断 */
  onMembersRemoved(roomId: string, removed: string[]): void {
    for (const b of removed) this.held.delete(`${roomId}:${b}`);
    const run = this.runs.get(roomId);
    if (!run?.cycle) return;
    run.cycle.queue = run.cycle.queue.filter((b) => !removed.includes(b));
    if (run.cycle.current && removed.includes(run.cycle.current.botId) && run.cycle.current.phase === 'waiting') run.waitAbort?.abort();
    this.publish(roomId, run);
  }

  onRoomDeleted(roomId: string): void {
    const run = this.runs.get(roomId);
    if (run) {
      run.gen++;
      run.next = null;
      run.waitAbort?.abort();
      run.turnAbort?.abort();
    }
    this.runs.delete(roomId);
    for (const k of [...this.held.keys()]) if (k.startsWith(`${roomId}:`)) this.held.delete(k);
  }

  /** 正在持有某个群回合租约的 bot（审批归属用） */
  activeRoomOf(botId: string): string | null {
    for (const [roomId, r] of this.runs) if (r.active?.botId === botId) return roomId;
    return null;
  }

  /**
   * 拉取到一条发往群的 say/need：判断属于不属于当前回合、有没有超过单回合上限。
   * 只有 turn 头和当前回合完全一致才算 current。
   */
  classify(roomId: string, botId: string, turn: { cycleId: string; turnId: string } | undefined): { current: boolean; overCap: boolean } {
    const a = this.runs.get(roomId)?.active;
    const current = !!a && !!turn && a.botId === botId && a.cycleId === turn.cycleId && a.turnId === turn.turnId;
    return { current, overCap: current && a!.count >= TURN_HARD_CAP };
  }

  /** 第一次超过单回合上限时返回 true（调用方发一次 notice） */
  noteOverCap(roomId: string): boolean {
    const a = this.runs.get(roomId)?.active;
    if (!a || a.capNotified) return false;
    a.capNotified = true;
    return true;
  }

  /** 新入库的当前回合消息（去重重拉不会调用） */
  onIngested(roomId: string, m: Message): void {
    const run = this.runs.get(roomId);
    const a = run?.active;
    if (!run || !a || !m.turn?.current || m.from.id !== a.botId || m.turn.turnId !== a.turnId) return;
    a.count++;
    if (m.type === 'need') a.needs++;
    run.tally.set(a.botId, (run.tally.get(a.botId) ?? 0) + 1);
    if (run.cycle) {
      run.cycle.spoken++;
      this.publish(roomId, run);
    }
  }

  // ============ 讨论 ============

  private run(roomId: string): RoomRun {
    let r = this.runs.get(roomId);
    if (!r) {
      r = { gen: 0, cycle: null, loop: null, waitAbort: null, turnAbort: null, next: null, active: null, tally: new Map() };
      this.runs.set(roomId, r);
    }
    return r;
  }

  private start(roomId: string, firstBot?: string): void {
    if (this.closed) return;
    const chats = this.host.chats;
    const meta = chats.roomMeta(roomId);
    if (!meta) return;
    const requests = chats.pendingRequests(roomId);
    if (requests.length === 0) return;
    if (meta.members.length === 0) {
      void this.host.notice(roomId, '群里还没有成员，先在群设置里加 bot。');
      return;
    }
    const size = requests.reduce((n, m) => n + m.text.length, 0);
    if (size > REQUESTS_CHARS) {
      void this.host.notice(roomId, `待处理的消息太长（${size} 字）。先点「不处理这些消息」，再精简后重发。`);
      return;
    }
    const run = this.run(roomId);
    const gen = ++run.gen;
    run.tally = new Map();
    const cycle: RoomCycle = {
      id: newId('c'),
      triggerMessageId: requests[0]!.id,
      state: 'running',
      members: [...meta.members],
      round: 1,
      spoken: 0,
      current: null,
      queue: [],
      results: {},
    };
    run.cycle = cycle;
    this.publish(roomId, run);
    run.loop = this.runCycle(roomId, gen, cycle, requests, firstBot)
      .catch((e) => this.host.log(`群 ${roomId} 的讨论出错：${e instanceof Error ? (e.stack ?? e.message) : String(e)}`))
      .finally(() => {
        if (run.gen !== gen) return; // 群已删除，或者 close
        run.loop = null;
        run.cycle = null;
        run.active = null;
        this.publish(roomId, run);
        const next = run.next;
        run.next = null;
        if (next && !this.closed) this.start(roomId, next.firstBot);
      });
  }

  private alive(roomId: string, gen: number): boolean {
    return !this.closed && this.runs.get(roomId)?.gen === gen && this.host.chats.isRoom(roomId);
  }

  private async runCycle(roomId: string, gen: number, cycle: RoomCycle, requests: Message[], firstBot: string | undefined): Promise<void> {
    const run = this.run(roomId);
    const chats = this.host.chats;
    const triggerSeq = requests[0]!.seq;
    const throughSeq = requests[requests.length - 1]!.seq;
    /** 正常结束过回合的 bot → 结束时的 lastSeq（之后被新 @ 才再轮到） */
    const done = new Map<string, number>();
    /** failed / timeout / unknown：本次讨论不再派给它 */
    const bad = new Set<string>();
    const ctx = { dispatched: false, throughSeq };
    let endNote: string | null = null;

    rounds: for (let round = 1; round <= MAX_ROUNDS; round++) {
      if (!this.alive(roomId, gen) || cycle.state !== 'running') break;
      if (cycle.spoken >= MAX_SPOKEN) {
        endNote = `已到本次讨论 ${MAX_SPOKEN} 条的上限`;
        break;
      }
      const cands = this.candidates(roomId, cycle, triggerSeq, done, bad, round === 1 ? firstBot : undefined);
      if (cands.length === 0) break;
      cycle.round = round;
      cycle.queue = [...cands];
      this.publish(roomId, run);
      let roundSpoke = 0;
      while (cycle.queue.length > 0) {
        if (!this.alive(roomId, gen) || cycle.state !== 'running') break rounds;
        if (cycle.spoken >= MAX_SPOKEN) {
          endNote = `已到本次讨论 ${MAX_SPOKEN} 条的上限`;
          break rounds;
        }
        const botId = cycle.queue.shift()!;
        if (!(chats.roomMeta(roomId)?.members ?? []).includes(botId)) continue;
        const out = await this.turn(roomId, gen, cycle, botId, cands.length === 1, requests, ctx);
        if (!this.alive(roomId, gen)) return;
        if (out.result) {
          cycle.results[botId] = { result: out.result, at: nowIso() };
          if (out.result === 'spoke' || out.result === 'passed') {
            done.set(botId, chats.messages(roomId).at(-1)?.seq ?? 0);
            this.held.delete(`${roomId}:${botId}`);
          }
          if (out.result === 'failed' || out.result === 'timeout' || out.result === 'unknown') bad.add(botId);
          if (out.result === 'spoke') roundSpoke++;
        }
        cycle.current = null;
        this.publish(roomId, run);
        if (out.endCycle) {
          endNote = out.endCycle;
          break rounds;
        }
      }
      if (roundSpoke === 0) break;
    }
    if (!this.alive(roomId, gen)) return;
    // 一个回合都没真正开始（全员忙、stop、没开始干活）：不推进水位，请求仍是待处理
    if (!ctx.dispatched) await chats.setInflight(roomId, null);
    const tally = [...run.tally].map(([b, n]) => `${this.host.bot(b)?.name ?? b} ${n} 条`).join('，');
    const why = cycle.state === 'stopping' ? '已停止' : cycle.state === 'superseding' ? '收到新消息，重新开始' : endNote ? endNote : '';
    if (cycle.state !== 'superseding' || tally) await this.host.notice(roomId, `讨论结束${why ? `（${why}）` : ''}${tally ? `：${tally}` : '：没有人发言'}`);
  }

  /** 每个轮次开始时重算候选人和顺序（docs/design.md 10.6） */
  private candidates(
    roomId: string,
    cycle: RoomCycle,
    triggerSeq: number,
    done: Map<string, number>,
    bad: Set<string>,
    firstBot: string | undefined,
  ): string[] {
    const chats = this.host.chats;
    const meta = chats.roomMeta(roomId);
    if (!meta) return [];
    const members = meta.members.filter((b) => cycle.members.includes(b));
    const askerOf = (id: string) => {
      const n = chats.message(roomId, id);
      return n?.type === 'need' ? n.from.id : undefined;
    };
    const order: string[] = [];
    const lastMention = new Map<string, number>();
    for (const m of chats.messages(roomId)) {
      if (m.seq < triggerSeq) continue;
      let ms: string[] = [];
      if (m.from.kind === 'user') {
        if (isControlMessage(m, meta.members, askerOf)) continue;
        // 回答决策卡片：提问的 bot 视为被 @、排在前面（重启后「继续讨论」也成立，docs/design.md 10.7）
        const asker = m.replyTo ? askerOf(m.replyTo) : undefined;
        ms = asker ? [asker, ...(m.mentions ?? [])] : (m.mentions ?? []);
      } else if (m.from.kind === 'bot' && m.turn?.current) {
        ms = m.mentions ?? [];
      }
      for (const b of ms) {
        if (!members.includes(b)) continue;
        if (!order.includes(b)) order.push(b);
        lastMention.set(b, m.seq);
      }
    }
    let cands = order.length > 0 ? order : [...members];
    if (firstBot && members.includes(firstBot)) {
      cands = [firstBot, ...cands.filter((b) => b !== firstBot)];
      lastMention.set(firstBot, Number.MAX_SAFE_INTEGER);
    }
    return cands.filter((b) => {
      if (bad.has(b)) return false;
      const end = done.get(b);
      return end === undefined || (lastMention.get(b) ?? -1) > end;
    });
  }

  private async turn(
    roomId: string,
    gen: number,
    cycle: RoomCycle,
    botId: string,
    single: boolean,
    requests: Message[],
    ctx: { dispatched: boolean; throughSeq: number },
  ): Promise<{ result: TurnResult | null; endCycle?: string }> {
    const run = this.run(roomId);
    const name = this.host.bot(botId)?.name ?? botId;
    const setPhase = (phase: TurnPhase, extra: { waitUntil?: string } = {}) => {
      cycle.current = { botId, phase, since: nowIso(), ...extra };
      this.publish(roomId, run);
    };
    setPhase('waiting');

    // 1. 等可以开
    let lease = this.host.tryLease(botId, roomId);
    if (!lease) {
      if (!single) {
        this.hold(roomId, botId, requests);
        await this.host.notice(roomId, `${name} 忙，消息已暂存，下次轮到时处理。`);
        return { result: 'busy' };
      }
      const until = Date.now() + this.t.singleWaitMs;
      setPhase('waiting', { waitUntil: new Date(until).toISOString() });
      const ac = new AbortController();
      run.waitAbort = ac;
      const timer = setTimeout(() => ac.abort(), this.t.singleWaitMs);
      try {
        lease = await this.host.acquireLease(botId, roomId, ac.signal);
      } finally {
        clearTimeout(timer);
        if (run.waitAbort === ac) run.waitAbort = null;
      }
      if (!lease) {
        if (!this.alive(roomId, gen)) return { result: null };
        if (cycle.state !== 'running') return { result: null };
        if (!(this.host.chats.roomMeta(roomId)?.members ?? []).includes(botId)) return { result: null };
        this.hold(roomId, botId, requests);
        return { result: 'busy', endCycle: `${name} 一直在忙，等了 ${Math.round(this.t.singleWaitMs / 60_000)} 分钟，消息已暂存` };
      }
    }

    const turnAbort = new AbortController();
    run.turnAbort = turnAbort;
    const turnId = newId('t');
    let markerSet = false;
    try {
      // 2. 发提示：先把之前遗留的消息入库（它们没有这个回合的标记，不会被计入）
      await this.host.flushOutbox(botId);
      if (!this.alive(roomId, gen) || cycle.state !== 'running') return { result: null };
      if (!(this.host.chats.roomMeta(roomId)?.members ?? []).includes(botId)) return { result: null };
      if (!(await this.host.setTurnMarker(botId, `${roomId} ${cycle.id} ${turnId}`))) {
        await this.host.notice(roomId, `没能给 ${name} 开回合（写回合标记失败），跳过。`);
        return { result: 'failed' };
      }
      markerSet = true;
      // 写标记期间群可能被删、成员被移出、bot 被删
      if (!this.alive(roomId, gen) || cycle.state !== 'running') return { result: null };
      if (!this.host.bot(botId) || !(this.host.chats.roomMeta(roomId)?.members ?? []).includes(botId)) return { result: null };
      run.active = { botId, cycleId: cycle.id, turnId, count: 0, needs: 0, capNotified: false };
      if (!ctx.dispatched) await this.host.chats.setInflight(roomId, { cycleId: cycle.id, throughSeq: ctx.throughSeq, botId });
      setPhase('sending');
      const sent = await this.host.sendTurn(lease, this.prompt(roomId, cycle, botId, requests));
      if (sent.kind === 'failed') {
        await this.host.notice(roomId, `没能把回合提示送给 ${name}：${sent.reason}`);
        return { result: 'failed' };
      }

      // 3. 等这个终端的回合结束
      setPhase('working');
      lease.onPhase = (p) => {
        if (run.active?.turnId === turnId) setPhase(p);
      };
      const end = await this.host.waitTurnEnd(lease, Date.now() + this.t.turnTimeoutMs, turnAbort.signal);
      lease.onPhase = undefined;
      if (end === 'aborted') return { result: null };
      if (end !== 'quiet' && !ctx.dispatched) {
        ctx.dispatched = true;
        await this.host.chats.markDispatched(roomId, ctx.throughSeq);
      }

      // 4. 拉取屏障
      setPhase('collecting');
      const flushed = await this.host.flushOutbox(botId);
      const count = run.active?.turnId === turnId ? run.active.count : 0;
      const needs = run.active?.turnId === turnId ? run.active.needs : 0;
      // 按安静结束的回合里 bot 发了言：说明提示确实送到了，水位照样推进
      if (count > 0 && !ctx.dispatched) {
        ctx.dispatched = true;
        await this.host.chats.markDispatched(roomId, ctx.throughSeq);
      }
      // 终端没了 / 机器断线时拉不到是意料之中：按失败跳过它，讨论继续（docs/design.md 10.9）
      if (!flushed && end !== 'gone') {
        await this.host.notice(roomId, `拉取 ${name} 的消息失败，讨论暂停。`);
        return { result: count > 0 ? 'spoke' : 'failed', endCycle: '拉取消息失败' };
      }

      // 5. 结果
      let result: TurnResult;
      if (count > 0) result = 'spoke';
      else if (end === 'timeout') result = 'timeout';
      else if (end === 'gone' || end === 'error') result = 'failed';
      else if (sent.kind === 'unknown') result = 'unknown';
      else result = 'passed';
      if (end === 'timeout')
        await this.host.notice(
          roomId,
          `${name} ${Math.round(this.t.turnTimeoutMs / 60_000)} 分钟还没说完，先不等了（它可能还在干活，之后发的消息照样会出现在群里）。`,
        );
      else if (end === 'gone') await this.host.notice(roomId, `${name} 的终端已结束或机器断线，这次讨论跳过它。`);
      else if (end === 'error') await this.host.notice(roomId, `${name} 出错了（Agent 报 error），这次讨论跳过它。`);
      if (needs > 0) return { result, endCycle: `等你回答 ${name} 的问题` };
      return { result };
    } finally {
      if (run.turnAbort === turnAbort) run.turnAbort = null;
      if (run.active?.turnId === turnId) run.active = null;
      if (markerSet) await this.host.setTurnMarker(botId, null).catch(() => false);
      this.host.releaseLease(lease);
    }
  }

  private hold(roomId: string, botId: string, requests: Message[]): void {
    const key = `${roomId}:${botId}`;
    const ids = [...new Set([...(this.held.get(key) ?? []), ...requests.map((m) => m.id)])].slice(-HELD_MAX);
    this.held.set(key, ids);
  }

  private prompt(roomId: string, cycle: RoomCycle, botId: string, requests: Message[]): string {
    const chats = this.host.chats;
    const meta = chats.roomMeta(roomId)!;
    const bot = this.host.bot(botId)!;
    const askerOf = (id: string) => {
      const n = chats.message(roomId, id);
      return n?.type === 'need' ? n.from.id : undefined;
    };
    const reqIds = new Set(requests.map((m) => m.id));
    const heldIds = (this.held.get(`${roomId}:${botId}`) ?? []).filter((id) => !reqIds.has(id));
    const heldSet = new Set(heldIds);
    // 其他新消息：去掉 notice、控制消息、已在请求/暂存里的；从新往旧取，最多 24 条、8000 字
    const history: Message[] = [];
    let chars = 0;
    const all = chats.messages(roomId);
    for (let i = all.length - 1; i >= 0 && history.length < HISTORY_MAX; i--) {
      const m = all[i]!;
      if (m.type === 'notice' || reqIds.has(m.id) || heldSet.has(m.id)) continue;
      if (m.from.kind === 'user' && isControlMessage(m, meta.members, askerOf)) continue;
      const len = m.text.length + (m.need ? JSON.stringify(m.need).length : 0);
      if (chars + len > HISTORY_CHARS) {
        // 最新的一条就超长：截断后放进去；否则截掉更早的
        if (history.length === 0) history.push({ ...m, text: `${m.text.slice(0, HISTORY_CHARS)}…（过长已截断，完整内容在群聊记录里）` });
        break;
      }
      chars += len;
      history.push(m);
    }
    history.reverse();
    const held = heldIds.map((id) => chats.message(roomId, id)).filter((m): m is Message => !!m);
    const others = meta.members
      .filter((b) => b !== botId)
      .map((b) => this.host.bot(b))
      .filter((b): b is StoredBot => !!b)
      .map((b) => ({ id: b.id, name: b.name, role: b.role }));
    return turnPrompt({
      bot,
      room: { id: roomId, title: meta.title, goal: meta.goal },
      others,
      round: cycle.round,
      requests,
      history,
      held,
    });
  }

  private publish(roomId: string, run: RoomRun): void {
    this.host.chats.setCycle(roomId, run.cycle);
  }
}

/**
 * 解析 @：`@<id>`（只认群成员）；用户消息里 @全体 / @all 展开为全体成员，bot 消息不认。
 * 按第一次出现的顺序去重。
 */
export function parseMentions(text: string, members: readonly string[], allowAll: boolean): string[] {
  const out: string[] = [];
  const re = /(?<![A-Za-z0-9._%+-])@([a-z0-9][a-z0-9-]*|全体|all)(?![a-z0-9-])/gu;
  for (const m of text.matchAll(re)) {
    const id = m[1]!;
    if (id === '全体' || id === 'all') {
      if (allowAll) for (const b of members) if (!out.includes(b)) out.push(b);
      continue;
    }
    if (members.includes(id) && !out.includes(id)) out.push(id);
  }
  return out;
}
