// 审批卡片（docs/design.md 4.5）：建卡、作废、防按错地回填按键。待处理的卡片只在内存，重启后由对账重建。
import type { AgentKind, Approval, ApprovalKind, ApprovalOption } from '@crew/shared';
import type { Paths } from '../config.ts';
import { buildApprovalView, unknownView, type ApprovalView } from '../approvals/approval-view.ts';
import { buildCodexView } from '../approvals/codex-view.ts';
import { HcError, type HerdrClient } from '../herdr/types.ts';
import { appendJsonlSynced, KeyedMutex, newId, nowIso, sleep, type VerClock } from '../util.ts';

/** 建卡和按键前的复核必须用同一个解析器（docs/design.md 11.3） */
function parseScreen(agent: AgentKind, screen: string): ApprovalView | null {
  return agent === 'codex' ? buildCodexView(screen) : buildApprovalView(screen);
}

interface Entry {
  approval: Approval;
  agent: AgentKind;
  terminal: string;
  /** 建卡时的 status_ms；启动探测（status 为 null 的光标菜单）时为 null */
  statusMs: number | null;
  turn: number;
  signature: string;
  keys: Map<string, string[]>;
}

export type ResolveOutcome =
  | { ok: true; approval: Approval; option: ApprovalOption; note?: string }
  | { ok: false; code: 'NOT_FOUND' | 'APPROVAL_STALE' | 'VALIDATION' | 'MACHINE_OFFLINE' | 'HERDR_UNAVAILABLE'; message: string; approval?: Approval };

export interface BlockedContext {
  botId: string;
  agent: AgentKind;
  chatId: string;
  terminal: string;
  machineLabel: string;
  statusMs: number | null;
  turn: number;
  /** hc 报的 blocked kind；启动探测时为 null */
  kind: string | null;
  /** 建卡时（读屏之后）的最新 turn：读屏重试期间 Codex 的 turn 可能已经 +1 */
  turnNow?: () => number;
}

/** 读当前状态（setState 会替换 approval 对象，避免 TS 按旧值收窄） */
function stateOf(e: Entry): Approval['state'] {
  return e.approval.state;
}

export class Approvals {
  private entries = new Map<string, Entry>();
  /** 同一终端的建卡串行，避免并发读屏建出重复卡片 */
  private readonly building = new KeyedMutex();
  /** 作废计数：读屏期间终端离开了 blocked（expireFor）或 bot 被停/删（dropBot），读完就不再建卡 */
  private readonly epochs = new Map<string, number>();

  private readonly hc: HerdrClient;
  private readonly paths: Paths;
  private readonly clock: VerClock;
  private readonly emit: (a: Approval) => void;

  /** 进入 blocked 时屏幕上的提示框可能还没画出来（Codex 实测）：认不出来就隔这么久再读，最多 renderRetries 次 */
  private readonly renderRetryMs: number;
  private readonly renderRetries: number;

  constructor(hc: HerdrClient, paths: Paths, clock: VerClock, emit: (a: Approval) => void, render: { retryMs?: number; retries?: number } = {}) {
    this.renderRetryMs = render.retryMs ?? 500;
    this.renderRetries = render.retries ?? 4;
    this.hc = hc;
    this.paths = paths;
    this.clock = clock;
    this.emit = emit;
  }

  list(): Approval[] {
    return [...this.entries.values()]
      .map((e) => e.approval)
      .filter((a) => a.state === 'pending' || a.state === 'resolving')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  get(id: string): Approval | null {
    return this.entries.get(id)?.approval ?? null;
  }

  pendingFor(terminal: string): Approval | null {
    for (const e of this.entries.values())
      if (e.terminal === terminal && (e.approval.state === 'pending' || e.approval.state === 'resolving')) return e.approval;
    return null;
  }

  /**
   * 终端进入 blocked（或启动探测读到光标菜单）时调用。读屏建卡；同一个提示框（签名相同）不重复建。
   * 返回新建的卡片，没新建返回 null。`screen` 可由调用方传入（启动探测已读过屏）。
   */
  onBlocked(ctx: BlockedContext, screen?: string): Promise<Approval | null> {
    const tKey = `t:${ctx.terminal}`;
    const bKey = `b:${ctx.botId}`;
    const t0 = this.epoch(tKey);
    const b0 = this.epoch(bKey);
    return this.building.run(ctx.terminal, async () => {
      if (this.epoch(tKey) !== t0 || this.epoch(bKey) !== b0) return null;
      let text = screen ?? (await this.hc.read(ctx.terminal)).text;
      if (screen === undefined && ctx.kind !== 'auth' && ctx.statusMs !== null) {
        for (let i = 0; i < this.renderRetries && !parseScreen(ctx.agent, text); i++) {
          await sleep(this.renderRetryMs);
          if (this.epoch(tKey) !== t0 || this.epoch(bKey) !== b0) return null;
          text = (await this.hc.read(ctx.terminal)).text;
        }
      }
      if (this.epoch(tKey) !== t0 || this.epoch(bKey) !== b0) return null;
      return this.build(await this.freshCtx(ctx), text);
    });
  }

  /** 卡片记的 statusMs / turn 以读屏之后 hc 报的为准（本地的 turn 可能落后：事件晚到或丢了），复核才比得上 */
  private async freshCtx(ctx: BlockedContext): Promise<BlockedContext> {
    if (ctx.statusMs === null) return ctx;
    const t = await this.hc.get(ctx.terminal).catch(() => null);
    if (!t || t.state !== 'live' || t.status?.state !== 'blocked') return ctx;
    return { ...ctx, statusMs: t.statusMs, turn: t.turn };
  }

  /** 现有卡片是 unknown 时重新读屏：认得出来才换成新卡片；还认不出来什么都不做（unknown 的签名随屏幕跳动，不能反复重建） */
  upgradeUnknown(ctx: BlockedContext): Promise<Approval | null> {
    const tKey = `t:${ctx.terminal}`;
    const bKey = `b:${ctx.botId}`;
    const t0 = this.epoch(tKey);
    const b0 = this.epoch(bKey);
    return this.building.run(ctx.terminal, async () => {
      if (this.pendingFor(ctx.terminal)?.kind !== 'unknown') return null;
      const text = (await this.hc.read(ctx.terminal)).text;
      if (this.epoch(tKey) !== t0 || this.epoch(bKey) !== b0) return null;
      if (!parseScreen(ctx.agent, text)) return null;
      return this.build(await this.freshCtx(ctx), text);
    });
  }

  private async build(ctx: BlockedContext, text: string): Promise<Approval | null> {
    let view: ApprovalView;
    let kind: ApprovalKind;
    if (ctx.kind === 'auth') {
      view = {
        kind: 'unknown',
        title:
          ctx.agent === 'codex'
            ? `需要在 ${ctx.machineLabel} 上登录 Codex（在那台机器的终端里运行 codex login），登录后重启这个 bot`
            : `需要在 ${ctx.machineLabel} 上登录 Claude Code（在那台机器的终端里运行 /login），登录后 bot 会继续`,
        body: [],
        riskTags: [],
        options: [],
        signature: JSON.stringify(['auth', ctx.terminal]),
      };
      kind = 'auth';
    } else {
      const parsed = parseScreen(ctx.agent, text);
      if (!parsed && ctx.statusMs === null) return null; // 探测时屏幕上没有菜单
      view = parsed ?? unknownView(text);
      kind = view.kind;
    }
    for (const e of this.entries.values()) {
      if (e.terminal === ctx.terminal && (e.approval.state === 'pending' || e.approval.state === 'resolving')) {
        if (e.signature === view.signature) {
          // resolving 的卡片正在用建卡时的快照复核，不能改
          if (e.approval.state === 'pending') {
            e.statusMs = ctx.statusMs;
            e.turn = ctx.turn;
          }
          return null;
        }
        if (e.approval.state === 'pending') this.setState(e, 'expired');
      }
    }
    const approval: Approval = {
      id: newId('a'),
      botId: ctx.botId,
      chatId: ctx.chatId,
      kind,
      title: view.title,
      ...(view.source ? { source: view.source } : {}),
      ...(view.command ? { command: view.command } : {}),
      ...(view.explanation ? { explanation: view.explanation } : {}),
      body: view.body,
      riskTags: view.riskTags,
      screen: text,
      options: view.options.map(({ keys: _keys, ...o }) => o),
      state: 'pending',
      createdAt: nowIso(),
      ver: this.clock.next(),
    };
    const entry: Entry = {
      approval,
      agent: ctx.agent,
      terminal: ctx.terminal,
      statusMs: ctx.statusMs,
      turn: Math.max(ctx.turn, ctx.turnNow?.() ?? 0),
      signature: view.signature,
      keys: new Map(view.options.map((o) => [o.id, o.keys])),
    };
    this.entries.set(approval.id, entry);
    this.emit(approval);
    await this.audit('created', approval);
    return approval;
  }

  /**
   * blocked 期间收到 turn 事件：Codex 进入 blocked 时 turn +1，而且 turn 事件可能比 status 晚到（docs/design.md 11.1）。
   * 同一个提示框还在，卡片记的 turn 跟上，否则按键前的复核会误判成「提示框变了」。
   */
  onBlockedTurn(terminal: string, turn: number): void {
    for (const e of this.entries.values()) if (e.terminal === terminal && e.approval.state === 'pending' && e.turn < turn) e.turn = turn;
  }

  /** 终端离开 blocked（或探测菜单消失）：只作废 pending 的卡片，resolving 的交给 resolve 自己收尾。 */
  expireFor(terminal: string): void {
    this.bump(`t:${terminal}`);
    for (const e of this.entries.values()) {
      if (e.terminal === terminal && e.approval.state === 'pending') this.setState(e, 'expired');
    }
  }

  /** 防按错：抢占 → 复核（仍是同一个提示框）→ 按键。不自动重试。 */
  async resolve(id: string, optionId: string, note: string | undefined): Promise<ResolveOutcome> {
    const e = this.entries.get(id);
    if (!e) return { ok: false, code: 'NOT_FOUND', message: '没有这张审批卡片' };
    if (e.approval.kind === 'auth') return { ok: false, code: 'VALIDATION', message: '登录类提示不能在这里回答' };
    const option = e.approval.options.find((o) => o.id === optionId);
    const keys = e.keys.get(optionId);
    if (!option || !keys) return { ok: false, code: 'VALIDATION', message: '选项不属于这张卡片' };
    if (note !== undefined && note.trim() !== '' && !option.allowsNote) return { ok: false, code: 'VALIDATION', message: '这个选项不能附带说明' };
    if (e.approval.state !== 'pending') return { ok: false, code: 'APPROVAL_STALE', message: '这张卡片已经处理过或已失效', approval: e.approval };

    this.setState(e, 'resolving');
    // 1. 复核：还没按键，出错不算失败
    let same: boolean;
    try {
      const t = await this.hc.get(e.terminal);
      same =
        e.statusMs === null
          ? t.state === 'live' && t.status === null
          : t.state === 'live' && t.status?.state === 'blocked' && t.statusMs === e.statusMs && t.turn === e.turn;
      if (same) {
        const screen = (await this.hc.read(e.terminal)).text;
        const now = parseScreen(e.agent, screen) ?? (e.approval.kind === 'unknown' ? unknownView(screen) : null);
        same = !!now && now.signature === e.signature;
      }
    } catch (err) {
      if (!(err instanceof HcError)) {
        if (stateOf(e) === 'resolving') this.setState(e, 'pending');
        throw err;
      }
      if (err.kind === 'not_found' || err.kind === 'finished') {
        same = false;
      } else {
        // 断线、超时：退回 pending，让用户稍后再点
        if (stateOf(e) === 'resolving') this.setState(e, 'pending');
        const offline = err.kind === 'unavailable';
        return {
          ok: false,
          code: offline ? 'MACHINE_OFFLINE' : 'HERDR_UNAVAILABLE',
          message: offline ? '那台机器暂时连不上，卡片保留，稍后再试' : `暂时无法确认终端状态（${err.kind}），卡片保留，稍后再试`,
          approval: e.approval,
        };
      }
    }
    if (!same) {
      this.setState(e, 'expired');
      return { ok: true, approval: e.approval, option };
    }
    if (stateOf(e) !== 'resolving') {
      // 复核期间 bot 被停止/删除
      return { ok: false, code: 'APPROVAL_STALE', message: '这张卡片已经失效', approval: e.approval };
    }
    // 2. 按键：从这里开始出错才是「失败」（键可能已部分送达）
    try {
      await this.hc.keys(e.terminal, keys);
    } catch (err) {
      this.setState(e, 'failed');
      if (err instanceof HcError) return { ok: true, approval: e.approval, option };
      throw err;
    }
    e.approval.resolvedWith = option.label;
    this.setState(e, 'resolved');
    const trimmed = note?.trim();
    return trimmed ? { ok: true, approval: e.approval, option, note: trimmed } : { ok: true, approval: e.approval, option };
  }

  /** 卡片绑定的终端（审批附言只发给它） */
  terminalOf(id: string): string | null {
    return this.entries.get(id)?.terminal ?? null;
  }

  /** 删群时：这个群里未完成的卡片改挂到对应 bot 的 DM。返回被移动的卡片 */
  moveChat(fromChatId: string, toChatId: (botId: string) => string): Approval[] {
    const moved: Approval[] = [];
    for (const e of this.entries.values()) {
      if (e.approval.chatId !== fromChatId || (e.approval.state !== 'pending' && e.approval.state !== 'resolving')) continue;
      e.approval = { ...e.approval, chatId: toChatId(e.approval.botId), ver: this.clock.next() };
      this.emit(e.approval);
      moved.push(e.approval);
    }
    return moved;
  }

  /** 删除 bot / 终端结束时：作废它的所有未完成卡片 */
  dropBot(botId: string): void {
    this.bump(`b:${botId}`);
    for (const e of this.entries.values()) {
      if (e.approval.botId === botId && (e.approval.state === 'pending' || e.approval.state === 'resolving')) this.setState(e, 'expired');
    }
  }

  private epoch(key: string): number {
    return this.epochs.get(key) ?? 0;
  }

  private bump(key: string): void {
    this.epochs.set(key, this.epoch(key) + 1);
  }

  private setState(e: Entry, state: Approval['state']): void {
    e.approval = { ...e.approval, state, ver: this.clock.next() };
    this.emit(e.approval);
    void this.audit(state, e.approval);
    if (state !== 'pending' && state !== 'resolving') {
      // 已结束的卡片在内存里留 10 分钟（去重、排查用），之后清掉
      setTimeout(() => this.entries.delete(e.approval.id), 10 * 60_000).unref();
    }
  }

  private async audit(event: string, a: Approval): Promise<void> {
    try {
      await appendJsonlSynced(this.paths.approvalsLog, {
        at: nowIso(),
        event,
        id: a.id,
        botId: a.botId,
        kind: a.kind,
        title: a.title,
        command: a.command,
        resolvedWith: a.resolvedWith,
      });
    } catch {
      // 审计日志写失败不影响审批本身
    }
  }
}
