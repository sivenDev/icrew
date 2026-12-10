// Crew 的核心编排（docs/design.md 8.5）：bot 生命周期与就绪握手、用户消息投递、outbox 拉取、
// 事件对账、机器在线轮询、审批。HTTP 层只调用这里的公开方法。
import type { Approval, Bot, BotState, Chat, Machine, Message, ServerEvent } from '@crew/shared';
import type { CreateBotRequest, ErrorCode, UpdateBotRequest } from '@crew/shared';
import { saveConfig, type CrewConfig, type Paths } from '../config.ts';
import type { MachineOps } from '../herdr/machine-ops.ts';
import { HcError, type HcEvent, type HcStatus, type HcTerminal, type HerdrClient } from '../herdr/types.ts';
import { BotStore, type StoredBot } from '../store/bots.ts';
import { ChatStore } from '../store/chats.ts';
import { hashToken, KeyedMutex, newToken, nowIso, tokenMatches, VerClock } from '../util.ts';
import { Approvals } from './approvals.ts';
import { OUTBOX_FILE, outboxDir, parseOutboxFile } from './outbox.ts';
import { agentArgv, briefPrompt, chatIdOf, wrapUserMessage } from './prompts.ts';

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

interface Timings {
  handshakeMs: number;
  probeMs: number;
  machinePollMs: number;
  sweepMs: number;
  workingPullMs: number;
  pullSoftDeadlineMs: number;
}

const DEFAULT_TIMINGS: Timings = {
  handshakeMs: 3 * 60_000,
  probeMs: 2000,
  machinePollMs: 10_000,
  sweepMs: 60_000,
  workingPullMs: 10_000,
  pullSoftDeadlineMs: 10_000,
};

const PULL_BATCH = 10;

type Phase = 'stopped' | 'starting' | 'running';

interface Runtime {
  phase: Phase;
  terminal: string | null;
  status: HcStatus | null;
  statusMs: number | null;
  turn: number;
  ready: boolean;
  abort: AbortController | null;
  delivering: boolean;
  deliverAgain: boolean;
  pulling: boolean;
  pullAgain: boolean;
  workingTimer: NodeJS.Timeout | null;
  waiters: Set<() => void>;
  ver: number;
  /** 移到 rejected/ 也失败的 outbox 文件：之后的拉取跳过，不再重复发提示 */
  stuckFiles: Set<string>;
}

export class Crew {
  readonly bots: BotStore;
  readonly chats: ChatStore;
  readonly approvals: Approvals;
  private readonly clock = new VerClock();
  private readonly rt = new Map<string, Runtime>();
  private readonly lifecycle = new KeyedMutex();
  private readonly machines = new Map<string, Machine>();
  private localName = 'local';
  private timers: NodeJS.Timeout[] = [];
  private unsubscribe: (() => void) | null = null;
  private readonly t: Timings;
  private readonly log: (msg: string) => void;
  private closed = false;

  private readonly d: CrewDeps;

  constructor(d: CrewDeps) {
    this.d = d;
    this.t = { ...DEFAULT_TIMINGS, ...d.timings };
    this.log = d.log ?? (() => {});
    this.bots = new BotStore(d.paths);
    this.chats = new ChatStore(d.paths, this.clock, {
      message: (m) => d.emit({ type: 'message.upsert', message: m }),
      chat: (c) => d.emit({ type: 'chat.upsert', chat: c }),
    });
    this.approvals = new Approvals(d.hc, d.paths, this.clock, (a) => d.emit({ type: 'approval.upsert', approval: a }));
  }

  // ============ 启动与关闭 ============

  async start(): Promise<void> {
    await this.bots.load();
    await this.chats.load(this.log);
    this.localName = await this.d.hc.localName();
    this.machines.set(this.localName, { name: this.localName, local: true, online: true, ver: this.clock.next() });
    for (const b of this.bots.all()) {
      this.rt.set(b.id, this.newRuntime(b.terminal));
      // 结果未知的投递（崩溃时正在 send）：不自动重发
      for (const m of this.chats.pendingUserMessages(chatIdOf(b.id))) {
        if (m.delivery === 'sending') await this.chats.update(m.chatId, m.id, { delivery: 'unknown', deliveryNote: 'Server 重启时投递结果未知，没有自动重发' });
      }
    }
    await this.pollMachines();
    this.unsubscribe = this.d.hc.subscribe({ crew: '1' }, (e) => void this.onHcEvent(e).catch((err) => this.log(`处理 hc 事件出错：${String(err)}`)));
    this.timers.push(setInterval(() => void this.pollMachines().catch(() => {}), this.t.machinePollMs));
    this.timers.push(setInterval(() => this.sweep(), this.t.sweepMs));
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const t of this.timers) clearInterval(t);
    this.unsubscribe?.();
    for (const r of this.rt.values()) {
      r.abort?.abort(new Error('closing'));
      if (r.workingTimer) clearInterval(r.workingTimer);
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

  async createBot(req: CreateBotRequest & { role: string; persona: string; agent: 'claude'; permissionMode: StoredBot['permissionMode'] }): Promise<Bot> {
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
    void this.lifecycle.run(stored.id, () => this.doStart(stored.id)).catch((e) => this.log(`启动 ${stored.id} 出错：${String(e)}`));
    return this.getBot(stored.id);
  }

  async updateBot(id: string, patch: UpdateBotRequest): Promise<Bot> {
    this.mustBot(id);
    const next = await this.bots.update(id, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)));
    if (patch.name) await this.chats.setTitle(chatIdOf(id), next.name);
    this.emitBot(id);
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
  }

  async deleteBot(id: string): Promise<void> {
    const b = this.mustBot(id);
    const rt = this.runtime(id);
    rt.abort?.abort(new Error('deleted'));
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

  // ============ 消息 ============

  async sendUserMessage(chatId: string, text: string, clientId: string): Promise<{ message: Message; created: boolean }> {
    const botId = this.chats.botIdOf(chatId);
    if (!botId) throw new CrewError('NOT_FOUND', '没有这个会话');
    const r = await this.chats.appendUser(chatId, text, clientId);
    if (r.kind === 'conflict') throw new CrewError('VALIDATION', '同一个 clientId 对应了不同的正文');
    if (r.kind === 'duplicate') return { message: r.message, created: false };
    const fake = this.d.fakeControl && /^\/fake\s+(\S+)\s*$/u.exec(text.trim());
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

  async resolveApproval(id: string, optionId: string, note: string | undefined): Promise<Approval> {
    const r = await this.approvals.resolve(id, optionId, note);
    if (!r.ok) throw new CrewError(r.code, r.message);
    const a = r.approval;
    const verdict =
      a.state === 'resolved' ? `已选择「${r.option.label}」` : a.state === 'expired' ? '提示框已经变了，没有按键（卡片已失效）' : '按键失败，请打开屏幕查看';
    await this.chats.appendNotice(a.chatId, `审批「${a.title}」：${verdict}`).catch(() => {});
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

  /** /bot/notify：bot 说 outbox 里有新消息 */
  notify(botId: string): void {
    void this.pull(botId);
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
      await this.bots.update(id, { tokenHash: hashToken(token) });
      const home = await this.d.ops.home(b.machine);
      await this.d.ops.installExecutable(b.machine, `${home}/.crew/bin/crew`, this.d.cliScript);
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
      await this.bots.update(id, { briefedTerminal: term.address });
      rt.ready = true;
      rt.phase = 'running';
      this.emitBot(id);
      await this.chats.appendNotice(chatId, `${b.name} 已就绪${b.machine ? `（${b.machine}）` : ''}`);
      this.kick(id);
      void this.pull(id);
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

  // ============ 内部：投递 ============

  private canDeliver(id: string): boolean {
    const b = this.bots.get(id);
    const rt = this.rt.get(id);
    if (!b || !rt) return false;
    if (!rt.ready || rt.phase !== 'running' || !rt.terminal) return false;
    if (b.machine && !this.machines.get(b.machine)?.online) return false;
    if (!rt.status || rt.status.state === 'blocked') return false;
    return true;
  }

  private kick(id: string): void {
    const rt = this.rt.get(id);
    if (!rt) return;
    if (rt.delivering) {
      rt.deliverAgain = true;
      return;
    }
    rt.delivering = true;
    void this.deliverLoop(id)
      .catch((e) => this.log(`投递 ${id} 出错：${e instanceof Error ? e.message : String(e)}`))
      .finally(() => {
        rt.delivering = false;
        if (rt.deliverAgain) {
          rt.deliverAgain = false;
          this.kick(id);
        }
      });
  }

  private async deliverLoop(id: string): Promise<void> {
    const chatId = chatIdOf(id);
    while (!this.closed && this.canDeliver(id)) {
      const next = this.chats.pendingUserMessages(chatId).find((m) => m.delivery === 'queued');
      if (!next) return;
      const b = this.mustBot(id);
      const rt = this.runtime(id);
      const term = rt.terminal!;
      await this.chats.update(chatId, next.id, { delivery: 'sending' });
      let outcome: { delivery: 'delivered' | 'queued' | 'failed' | 'unknown'; note?: string };
      let kind = '';
      try {
        await this.d.hc.send(term, wrapUserMessage(b, next.id, next.text));
        outcome = { delivery: 'delivered' };
      } catch (e) {
        kind = e instanceof HcError ? e.kind : 'error';
        if (kind === 'blocked' || kind === 'unavailable' || kind === 'status_mismatch' || kind === 'timeout') outcome = { delivery: 'queued' };
        else if (kind === 'finished' || kind === 'not_found') outcome = { delivery: 'failed', note: '终端已结束，请重新启动 bot 后重发' };
        // 连接断了等情况：结果未知，不重发
        else outcome = { delivery: 'unknown', note: `投递结果未知（${kind}），没有自动重发` };
      }
      // 送的这段时间里 bot 可能被删除（会话已归档）
      if (!this.chats.has(chatId)) return;
      await this.chats.update(chatId, next.id, { delivery: outcome.delivery, ...(outcome.note ? { deliveryNote: outcome.note } : {}) });
      this.emitBot(id);
      if (outcome.delivery === 'delivered') continue;
      if (kind === 'unavailable') void this.pollMachines();
      // 只有发送时的那个终端仍是当前终端，才把 bot 判成停止（期间可能已经停止后重新启动）
      if (outcome.delivery === 'failed' && this.rt.get(id) === rt && rt.terminal === term) this.markStopped(id);
      return;
    }
  }

  // ============ 内部：outbox 拉取（唯一入库路径） ============

  private async pull(id: string): Promise<void> {
    const rt = this.rt.get(id);
    const b = this.bots.get(id);
    if (!rt || !b || this.closed) return;
    if (b.machine && !this.machines.get(b.machine)?.online) return;
    if (rt.pulling) {
      rt.pullAgain = true;
      return;
    }
    rt.pulling = true;
    const started = Date.now();
    try {
      const home = await this.d.ops.home(b.machine);
      const dir = outboxDir(home, id);
      const files = (await this.d.ops.listFiles(b.machine, dir)).filter((f) => OUTBOX_FILE.test(f) && !rt.stuckFiles.has(f)).sort();
      outer: for (let i = 0; i < files.length; i += PULL_BATCH) {
        const done: string[] = [];
        for (const f of files.slice(i, i + PULL_BATCH)) {
          // bot 被删除：不再碰它的目录（否则 rejected/ 会被重新建出来）
          if (this.closed || this.bots.get(id) !== b) break outer;
          if (Date.now() - started > this.t.pullSoftDeadlineMs) {
            rt.pullAgain = true;
            await this.d.ops.removeFiles(b.machine, done);
            break outer;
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
          if (this.bots.get(id) !== b) break outer;
          if (p.chat !== chatIdOf(id) || !this.chats.has(p.chat)) {
            await this.rejectFile(b, rt, f, full, `会话 ${p.chat} 不属于这个 bot`);
            continue;
          }
          const res = await this.chats.appendBot(p.chat, id, botMsgId, p.ts, p.text);
          if (res.kind === 'conflict') await this.chats.appendNotice(p.chat, `收到一条 id 重复但内容不同的消息（${botMsgId}），已保留先到的那条`);
          done.push(full);
        }
        await this.d.ops.removeFiles(b.machine, done);
      }
    } catch (e) {
      this.log(`拉取 ${id} 的 outbox 失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      rt.pulling = false;
      if (rt.pullAgain) {
        rt.pullAgain = false;
        void this.pull(id);
      }
    }
  }

  private async rejectFile(b: StoredBot, rt: Runtime, name: string, full: string, reason: string): Promise<void> {
    if (this.bots.get(b.id) !== b) return;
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
        await this.reconcile(e.terminals, null);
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
        rt.turn = Math.max(rt.turn, e.turn);
        this.notifyWaiters(id);
        return;
      }
      case 'finished':
      case 'lost': {
        const id = this.botByTerminal(e.address);
        if (!id) return;
        const rt = this.runtime(id);
        const wasRunning = rt.phase !== 'stopped';
        this.markStopped(id);
        void this.pull(id);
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
    const term = rt.terminal;
    if (term) {
      if (status?.state === 'blocked') {
        const a = await this.approvals.onBlocked(this.blockedCtx(id, status.kind ?? null), undefined).catch((err) => {
          this.log(`建审批卡片失败：${String(err)}`);
          return null;
        });
        if (a) await this.chats.appendNotice(chatIdOf(id), a.kind === 'auth' ? a.title : `需要你审批：${a.title}`);
      } else if (prev?.state === 'blocked' || (prev === null && status !== null)) {
        this.approvals.expireFor(term);
      }
    }
    this.syncWorkingTimer(id);
    if (isQuiet(status) || status === null) void this.pull(id);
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
        void this.pull(b.id);
      } else if (rt.phase === 'starting' && rt.terminal) {
        // 启动中终端没了（断线期间错过了 finished）：让握手立即失败，而不是等满超时
        this.markStopped(b.id);
      } else if (rt.phase === 'running') {
        this.markStopped(b.id);
        void this.pull(b.id);
      } else if (rt.phase === 'stopped') {
        void this.pull(b.id);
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
        for (const b of this.bots.all()) if (b.machine === m.name) this.emitBot(b.id);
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
    for (const b of this.bots.all()) void this.pull(b.id);
  }

  private async cleanupRemote(machine: string | null, botId: string): Promise<void> {
    const home = await this.d.ops.home(machine);
    await this.d.ops.removeDir(machine, outboxDir(home, botId));
  }

  // ============ 内部：小工具 ============

  private applyTerminal(id: string, t: HcTerminal): void {
    const rt = this.runtime(id);
    rt.terminal = t.address;
    rt.status = t.status;
    rt.statusMs = t.statusMs;
    rt.turn = t.turn;
    this.syncWorkingTimer(id);
    this.notifyWaiters(id);
  }

  /** 接回一个握手完成过的活终端：直接进入 running，补建审批卡片，补投递和拉取 */
  private adopt(id: string, t: HcTerminal): void {
    const rt = this.runtime(id);
    this.applyTerminal(id, t);
    rt.phase = 'running';
    rt.ready = true;
    void this.syncApprovals(id, t);
    this.emitBot(id);
    this.kick(id);
    void this.pull(id);
  }

  private async syncApprovals(id: string, t: HcTerminal): Promise<void> {
    if (t.status?.state === 'blocked') {
      if (!this.approvals.pendingFor(t.address)) {
        const a = await this.approvals.onBlocked(this.blockedCtx(id, t.status.kind ?? null)).catch(() => null);
        if (a) await this.chats.appendNotice(chatIdOf(id), a.kind === 'auth' ? a.title : `需要你审批：${a.title}`).catch(() => {});
      }
    } else if (t.status !== null) {
      this.approvals.expireFor(t.address);
    }
  }

  /** working 期间每 workingPullMs 拉一次 outbox（中途进度不用等这一轮结束） */
  private syncWorkingTimer(id: string): void {
    const rt = this.runtime(id);
    if (rt.phase !== 'stopped' && rt.status?.state === 'working') {
      if (!rt.workingTimer) rt.workingTimer = setInterval(() => void this.pull(id), this.t.workingPullMs);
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
    if (rt.workingTimer) {
      clearInterval(rt.workingTimer);
      rt.workingTimer = null;
    }
    this.approvals.dropBot(id);
    this.notifyWaiters(id);
    this.emitBot(id);
  }

  private async killQuietly(terminal: string, alsoRm = false): Promise<void> {
    await this.d.hc.kill(terminal).catch(() => {});
    if (alsoRm) await this.d.hc.rm(terminal).catch(() => {});
  }

  private blockedCtx(id: string, kind: string | null) {
    const b = this.mustBot(id);
    const rt = this.runtime(id);
    return {
      botId: id,
      chatId: chatIdOf(id),
      terminal: rt.terminal!,
      machineLabel: b.machine ?? this.localName,
      statusMs: kind === null && rt.status === null ? null : rt.statusMs,
      turn: rt.turn,
      kind,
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
      ready: false,
      abort: null,
      delivering: false,
      deliverAgain: false,
      pulling: false,
      pullAgain: false,
      workingTimer: null,
      waiters: new Set(),
      ver: this.clock.next(),
      stuckFiles: new Set(),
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
    else if (rt.status === null) state = rt.terminal && this.approvals.pendingFor(rt.terminal) ? 'blocked' : 'starting';
    else state = rt.status.state;
    if (rt.phase === 'starting' && !rt.ready && state !== 'blocked') state = 'starting';
    const pendingApproval = rt.terminal ? this.approvals.pendingFor(rt.terminal) : null;
    const blockedKind = state === 'blocked' ? (pendingApproval?.kind ?? (rt.status?.kind as Bot['status']['blockedKind']) ?? 'unknown') : undefined;
    const queued = this.chats.pendingUserMessages(chatIdOf(b.id)).filter((m) => m.delivery === 'queued').length;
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
      ver: rt.ver,
    };
  }
}

function isQuiet(s: HcStatus | null): boolean {
  return s?.state === 'idle' || s?.state === 'done';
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
