// 内存里的 herdr-core + 执行机器文件系统（docs/design.md 7.2）。用于单元测试和 `pnpm dev:fake`。
// 模拟的 Agent：启动后 idle；收到用户消息 → working → 往 outbox 写一条回声并提醒 Server → done。
// 收到群回合提示（<crew-turn>）→ 按 onTurn 脚本（默认：第 1 轮说一句，之后 pass）往群里写，像 crew 脚本一样带上回合标记。
// `/fake …` 指令由 Server 在进投递队列之前拦截，调用 control()。
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { MachineOps, ReadOutcome } from './machine-ops.ts';
import {
  HcError,
  type ExecResult,
  type HcEvent,
  type HcMachine,
  type HcStatus,
  type HcTerminal,
  type HerdrClient,
  type RunOptions,
  type SendResult,
} from './types.ts';

export const FAKE_LOCAL = 'fakehost';
export const FAKE_REMOTE = 'fake-remote';
const HOME = '/home/fake';

const PERMISSION_SCREEN = `
⏺ Bash(docker compose -p demo-smoke down -v)

${'─'.repeat(100)}
 Bash command · from the backend agent
 Tear down the smoke-test stack
 ${'╌'.repeat(80)}
   cd /srv/demo && P=demo-smoke
   docker compose -p $P down -v 2>&1 | tail -1
   rm -rf /tmp/demo-smoke
 ${'╌'.repeat(80)}
 This shell -c script runs rm and could remove files outside the project.

 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don’t ask again for: docker compose -p demo-smoke down
   3. No

 Esc to cancel · Tab to amend
`;

/** Codex 的权限框（实测格式，docs/design.md 11.1） */
const CODEX_PERMISSION_SCREEN = `
• Running rm -rf dist

  Would you like to run the following command?

  Environment: local

  Reason: Need to clean the build output before rebuilding

  $ rm -rf dist && pnpm build

› 1. Yes, proceed (y)
  2. Yes, and don't ask again for commands that start with \`rm -rf dist\` (p)
  3. No, and tell Codex what to do differently (esc)

  Press enter to confirm or esc to cancel
`;

const QUESTION_SCREEN = `
${'─'.repeat(100)}
 ☐ 方案

用哪个方案？

❯ 1. 方案 A
     改动小，先修主路径
  2. 方案 B
     顺便重构
  3. Type something.
${'─'.repeat(100)}
  4. Chat about this

Enter to select · ↑/↓ to navigate · Esc to cancel
`;

const UNKNOWN_SCREEN = `
${'─'.repeat(100)}
 Some new dialog we do not recognise yet

 Press the right key to continue

 Enter to confirm · Esc to cancel
`;

const TRUST_SCREEN = `
${'─'.repeat(100)}
 Accessing workspace:

 /srv/new-project

 Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team). If not, take a moment to review what's in this
 folder first.

 Claude Code'll be able to read, edit, and execute files here.

 Security guide

 ❯ No, exit
   Yes, I trust this folder

 Enter to confirm · Esc to cancel
`;

const IDLE_SCREEN = `
${'─'.repeat(100)}
❯
${'─'.repeat(100)}
  [fake] ⏵⏵ auto mode on
`;

const LONG_MD = `## 修复报告

改了 3 个文件：

| 文件 | 改动 |
|---|---|
| \`src/a.ts\` | 修复空指针 |
| \`src/b.ts\` | 补测试 |

\`\`\`ts
export function add(a: number, b: number) {
  return a + b; // 这里原来写成了 a - b
}
\`\`\`

详情见 [设计文档](https://example.com/design)。危险链接不该可点：[x](javascript:alert(1))。

<script>alert('xss')</script>
`;

interface FakeTerm {
  address: string;
  /** 按 argv[0] 区分：codex 进入 blocked 时 turn +1（docs/design.md 11.1） */
  agent: 'claude' | 'codex';
  machine: string | null;
  name: string;
  labels: Record<string, string>;
  env: Record<string, string>;
  cwd: string;
  state: 'live' | 'finished';
  status: HcStatus | null;
  statusMs: number | null;
  turn: number;
  exitCode: number | null;
  screen: string;
  /** 目录信任框：status 为 null、要用 down+enter 选「信任」 */
  trustPending: boolean;
  noNotify: boolean;
  /** 报过 idle：之后 status 为 null 是回合结束后的空闲，不是启动中 */
  wasReady?: boolean;
  timers: Set<NodeJS.Timeout>;
}

/** 群回合里模拟 Agent 做的事 */
export type FakeTurnAction =
  | { say: string }
  | { pass: true }
  | { need: { question: string; options: string[] } }
  /** 进入权限审批，停住（测试里再 keys / unblock） */
  | { block: true }
  /** 写一条带指定 turn 头的消息（模拟旧回合的迟到消息） */
  | { raw: string }
  /** crew message：发给另一个 bot（有转发标记时带 relay 头） */
  | { message: { to: string; text: string } };

export interface FakeRelayContext {
  bot: string;
  from: string;
  hop: number;
  prompt: string;
}

export interface FakeTurnContext {
  bot: string;
  chat: string;
  round: number;
  prompt: string;
}

export interface FakeOptions {
  /** 模拟 Agent 处理一条消息的时间 */
  workMs?: number;
  /** 起终端后多久报 idle */
  bootMs?: number;
  /** 和真实 Claude 一样：回合结束后 status 变成 null（done → turn → null） */
  nullAfterTurn?: boolean;
}

export class FakeHerdr implements HerdrClient {
  readonly fs = new Map<string, Map<string, string>>();
  readonly sent: { terminal: string; text: string }[] = [];
  readonly keysPressed: { terminal: string; keys: string[] }[] = [];
  private terms = new Map<string, FakeTerm>();
  private online = new Map<string, boolean>([[FAKE_REMOTE, true]]);
  private subs = new Set<{ labels: Record<string, string>; fn: (e: HcEvent) => void }>();
  private seq = 0;
  /** Server 注入：模拟 crew 脚本的 notify */
  onNotify: (botId: string, token: string) => void = () => {};
  /** 测试注入：群回合里做什么。返回 null 用默认行为 */
  onTurn: (ctx: FakeTurnContext) => FakeTurnAction[] | null = () => null;
  /** 测试注入：收到 <crew-relay> 时做什么。返回 null 用默认行为（在自己的 DM 里说一句；hop 1 时回复对方一次） */
  onRelay: (ctx: FakeRelayContext) => FakeTurnAction[] | null = () => null;
  /** 测试注入：send 之前抛这个错（返回 null 照常发） */
  sendFault: (terminal: string, text: string) => HcError | null = () => null;
  /** 测试：回合结束不发 turn 事件（丢事件） */
  dropTurnEvents = false;
  private streamGapOn = false;
  private readonly workMs: number;
  private readonly bootMs: number;
  private readonly nullAfterTurn: boolean;

  constructor(opts: FakeOptions = {}) {
    this.workMs = opts.workMs ?? 1500;
    this.bootMs = opts.bootMs ?? 300;
    this.nullAfterTurn = opts.nullAfterTurn ?? false;
  }

  /** 测试：事件流断开（之后的事件都丢掉），直到 streamResume() 发一份快照 */
  streamGap(): void {
    for (const s of this.subs) s.fn({ type: 'stream_down' });
    this.streamGapOn = true;
  }

  streamResume(): void {
    this.streamGapOn = false;
    for (const s of this.subs)
      s.fn({ type: 'snapshot', terminals: [...this.terms.values()].filter((t) => this.visible(t) && matches(t.labels, s.labels)).map((t) => this.view(t)) });
  }

  /** 测试：发一个带指定状态的 turn 事件（turn 号不变） */
  emitTurnState(terminal: string, state: 'working' | 'done'): void {
    const t = this.find(terminal);
    this.emit({ type: 'turn', address: t.address, turn: t.turn, state }, t);
  }

  // ---------- HerdrClient ----------
  async localName(): Promise<string> {
    return FAKE_LOCAL;
  }

  async machines(): Promise<HcMachine[]> {
    return [...this.online].map(([name, online]) => ({ name, online }));
  }

  async run(o: RunOptions): Promise<HcTerminal> {
    this.checkMachine(o.on);
    for (const t of this.terms.values())
      if (t.name === o.name && t.state === 'live' && t.machine === o.on) throw new HcError('name_taken', `name ${o.name} in use`);
    const id = `t${(++this.seq).toString(36)}`;
    const address = o.on ? `${o.on}/${id}` : id;
    const t: FakeTerm = {
      address,
      agent: o.argv[0] === 'codex' ? 'codex' : 'claude',
      machine: o.on,
      name: o.name,
      labels: { ...o.labels },
      env: { ...o.env },
      cwd: o.cwd,
      state: 'live',
      status: null,
      statusMs: null,
      turn: 0,
      exitCode: null,
      screen: '',
      trustPending: o.cwd.includes('trust'),
      noNotify: false,
      timers: new Set(),
    };
    this.terms.set(address, t);
    this.emit({ type: 'created', terminal: this.view(t) }, t);
    if (t.trustPending) {
      t.screen = TRUST_SCREEN;
    } else {
      this.later(t, this.bootMs, () => this.setStatus(t, { state: 'idle', msg: '' }, IDLE_SCREEN));
    }
    return this.view(t);
  }

  async send(terminal: string, text: string): Promise<SendResult> {
    const t = this.live(terminal);
    if (t.status?.state === 'blocked') throw new HcError('blocked', 'program is blocked');
    const fault = this.sendFault(terminal, text);
    if (fault) throw fault;
    this.sent.push({ terminal, text });
    if (t.status === null && !t.wasReady) {
      // 和真实情况一样：在信任框里打字回车 = 选当前高亮的「No, exit」
      if (t.trustPending) this.finish(t, 1);
      return { turn: t.turn, status: null, started: null };
    }
    const before = t.status?.state ?? null;
    this.setStatus(t, { state: 'working', msg: '处理中' });
    const isBrief = text.includes('<crew-brief');
    const turn = /^<crew-turn chat="(room-[a-z2-7]{8})" round="(\d+)">/u.exec(text);
    const note = /^<crew-message chat="([^"]+)" from="user" kind="approval-note">/u.exec(text);
    const relay = /^<crew-relay chat="[^"]+" from="bot:([a-z0-9-]+)" hop="(\d)"/u.exec(text);
    this.later(t, isBrief ? Math.min(this.workMs, 200) : this.workMs, () => {
      if (turn) {
        if (this.fakeTurn(t, turn[1]!, Number(turn[2]), text) === 'blocked') return;
      } else if (relay) {
        const bot = t.env.CREW_BOT ?? '?';
        const from = relay[1]!;
        const hop = Number(relay[2]);
        const actions = this.onRelay({ bot, from, hop, prompt: text }) ?? [
          { say: `（fake）${from} 找我：已处理` },
          ...(hop < 2 ? [{ message: { to: from, text: `（fake）${bot} 回复 ${from}` } }] : []),
        ];
        if (this.runActions(t, `dm-${bot}`, actions) === 'blocked') return;
      } else if (note) {
        this.writeOutbox(t, '（fake）好的，按你的说明调整。', note[1]!);
      } else if (!isBrief) {
        this.writeOutbox(t, `收到：${extractUserText(text).slice(0, 500)}`);
      }
      this.endTurn(t);
    });
    return { turn: t.turn, status: before, started: true };
  }

  async keys(terminal: string, keys: string[]): Promise<{ turn: number; status: string | null }> {
    const t = this.live(terminal);
    this.keysPressed.push({ terminal, keys });
    if (t.trustPending) {
      if (keys.join(',') === 'down,enter') {
        t.trustPending = false;
        this.later(t, this.bootMs, () => this.setStatus(t, { state: 'idle', msg: '' }, IDLE_SCREEN));
      } else if (keys.at(-1) === 'enter') {
        this.finish(t, 1);
      }
      return { turn: t.turn, status: null };
    }
    if (t.status?.state === 'blocked') {
      this.setStatus(t, { state: 'working', msg: '继续' }, IDLE_SCREEN);
      this.later(t, Math.min(this.workMs, 500), () => this.endTurn(t));
    }
    return { turn: t.turn, status: t.status?.state ?? null };
  }

  async interrupt(terminal: string): Promise<{ outcome: string }> {
    const t = this.live(terminal);
    for (const x of t.timers) clearTimeout(x);
    t.timers.clear();
    this.setStatus(t, { state: 'idle', msg: '' }, IDLE_SCREEN);
    return { outcome: 'stopped' };
  }

  async read(terminal: string): Promise<{ text: string; complete: boolean }> {
    const t = this.find(terminal);
    return { text: t.screen, complete: true };
  }

  async get(terminal: string): Promise<HcTerminal> {
    return this.view(this.find(terminal));
  }

  async list(labels: Record<string, string>): Promise<HcTerminal[]> {
    return [...this.terms.values()].filter((t) => this.visible(t) && matches(t.labels, labels)).map((t) => this.view(t));
  }

  async kill(terminal: string): Promise<void> {
    const t = this.find(terminal);
    if (t.state === 'live') this.finish(t, null);
  }

  async rm(terminal: string): Promise<void> {
    const t = this.find(terminal);
    if (t.state === 'live') throw new HcError('live', 'terminal is still running');
    this.terms.delete(t.address);
    this.emit({ type: 'removed', address: t.address }, t);
  }

  async exec(): Promise<ExecResult> {
    throw new HcError('unsupported', 'FakeHerdr 不支持 exec；用 FakeMachineOps');
  }

  async writeFile(on: string | null, p: string, data: Buffer): Promise<void> {
    this.checkMachine(on);
    this.fsOf(on).set(p, data.toString('utf8'));
  }

  async readFile(on: string | null, p: string): Promise<{ text: string; complete: boolean }> {
    this.checkMachine(on);
    const v = this.fsOf(on).get(p);
    if (v === undefined) throw new HcError('not_found', `${p} not found`);
    if (v.includes('\u0000')) throw new HcError('not_text', `${p} is not text`);
    return { text: v, complete: true };
  }

  subscribe(labels: Record<string, string>, fn: (e: HcEvent) => void): () => void {
    const sub = { labels, fn };
    this.subs.add(sub);
    queueMicrotask(() =>
      fn({ type: 'snapshot', terminals: [...this.terms.values()].filter((t) => this.visible(t) && matches(t.labels, labels)).map((t) => this.view(t)) }),
    );
    return () => this.subs.delete(sub);
  }

  async close(): Promise<void> {
    for (const t of this.terms.values()) for (const x of t.timers) clearTimeout(x);
    this.subs.clear();
  }

  // ---------- 控制（/fake 指令、测试） ----------
  /** 返回给用户看的说明；未知指令返回 null */
  control(terminal: string, cmd: string): string | null {
    // 不检查机器在线：离线时也要能 /fake online
    const t = this.terms.get(terminal);
    if (!t) return '找不到这个 bot 的终端';
    switch (cmd) {
      case 'block':
        this.block(t);
        return '已进入权限审批（Bash 命令）';
      case 'question':
        this.setStatus(t, { state: 'blocked', kind: 'question', msg: '等待回答' }, QUESTION_SCREEN);
        return '已进入提问';
      case 'unknown':
        this.setStatus(t, { state: 'blocked', kind: null, msg: '' }, UNKNOWN_SCREEN);
        return '已进入无法解析的提示框';
      case 'auth':
        this.setStatus(t, { state: 'blocked', kind: 'auth', msg: '需要登录' }, '\n Please run /login\n');
        return '已进入需要登录';
      case 'unblock':
        this.setStatus(t, { state: 'idle', msg: '' }, IDLE_SCREEN);
        return '已解除';
      case 'error':
        this.setStatus(t, { state: 'error', msg: 'API Error: 403 Request not allowed' });
        return '已进入 error';
      case 'offline':
      case 'online': {
        if (!t.machine) return '这个 bot 在 Server 本机，不能模拟断线';
        this.setOnline(t.machine, cmd === 'online');
        return cmd === 'online' ? `${t.machine} 已恢复` : `${t.machine} 已断线`;
      }
      case 'long':
        this.writeOutbox(t, LONG_MD);
        return '已写入一条长 Markdown';
      case 'nonotify':
        t.noNotify = true;
        return '下一条回声只写 outbox、不提醒 Server';
      case 'badfile':
        this.fsOf(t.machine).set(path.join(HOME, '.crew/outbox', t.labels['crew.bot'] ?? 'x', `${idNow()}.msg`), 'garbage without header');
        this.writeOutbox(t, '坏文件之后的正常消息');
        return '已放入一个坏文件和一条正常消息';
      case 'exit':
        this.finish(t, 1);
        return '终端已退出';
      default: {
        // /fake message <botId> <正文>：模拟 crew message
        const m = /^message ([a-z0-9-]+) ([\s\S]+)$/u.exec(cmd);
        if (m) {
          this.writeMessage(t, m[1]!, m[2]!);
          return `已模拟 crew message 发给 ${m[1]}`;
        }
        return null;
      }
    }
  }

  setOnline(machine: string, online: boolean): void {
    this.online.set(machine, online);
    if (online) {
      for (const s of this.subs)
        s.fn({ type: 'snapshot', terminals: [...this.terms.values()].filter((t) => this.visible(t) && matches(t.labels, s.labels)).map((t) => this.view(t)) });
    }
  }

  terminal(address: string): HcTerminal {
    return this.view(this.find(address));
  }

  // ---------- 内部 ----------
  /** 群回合：按脚本写消息。进入审批时返回 blocked（不结束回合） */
  private fakeTurn(t: FakeTerm, chat: string, round: number, prompt: string): 'ok' | 'blocked' {
    const bot = t.env.CREW_BOT ?? '?';
    const actions = this.onTurn({ bot, chat, round, prompt }) ?? defaultTurn(bot, round, prompt);
    return this.runActions(t, chat, actions);
  }

  private runActions(t: FakeTerm, chat: string, actions: FakeTurnAction[]): 'ok' | 'blocked' {
    for (const a of actions) {
      if ('say' in a) this.writeOutbox(t, a.say, chat);
      else if ('pass' in a) this.writeOutbox(t, '', chat, { type: 'pass' });
      else if ('need' in a) this.writeOutbox(t, a.need.question, chat, { type: 'need', options: a.need.options });
      else if ('raw' in a) this.writeRaw(t, a.raw);
      else if ('message' in a) this.writeMessage(t, a.message.to, a.message.text);
      else if ('block' in a) {
        this.block(t);
        return 'blocked';
      }
    }
    return 'ok';
  }

  /** 进入权限审批。Codex：turn +1、turn 事件带 blocked（和真实 Codex 一样） */
  private block(t: FakeTerm): void {
    if (t.agent === 'codex') {
      t.turn++;
      this.setStatus(t, { state: 'blocked', kind: 'permission', msg: '等待批准' }, CODEX_PERMISSION_SCREEN);
      if (!this.dropTurnEvents) this.emit({ type: 'turn', address: t.address, turn: t.turn, state: 'blocked' }, t);
      return;
    }
    this.setStatus(t, { state: 'blocked', kind: 'permission', msg: '等待批准' }, PERMISSION_SCREEN);
  }

  /** 测试：先报 blocked、屏幕还是「Working」，ms 之后才画出权限框（真实 Codex 实测，状态不再变） */
  blockLate(terminal: string, ms: number): void {
    const t = this.find(terminal);
    if (t.agent === 'codex') t.turn++;
    this.setStatus(t, { state: 'blocked', kind: 'permission', msg: '等待批准' }, '\n• Working (3s • esc to interrupt)\n› Ask Codex to do anything\n');
    // turn 事件比 status 晚到（实测）
    if (t.agent === 'codex' && !this.dropTurnEvents)
      this.later(t, Math.min(200, ms), () => this.emit({ type: 'turn', address: t.address, turn: t.turn, state: 'blocked' }, t));
    this.later(t, ms, () => {
      t.screen = t.agent === 'codex' ? CODEX_PERMISSION_SCREEN : PERMISSION_SCREEN;
    });
  }

  /** 测试：直接改屏幕（不发状态事件），比如模拟用户在终端里移动了光标 */
  editScreen(terminal: string, fn: (screen: string) => string): void {
    const t = this.find(terminal);
    t.screen = fn(t.screen);
  }

  /** 测试：让终端里的 bot 执行 crew message（和 crew 脚本一样读转发标记） */
  botMessage(terminal: string, to: string, text: string): void {
    this.writeMessage(this.find(terminal), to, text);
  }

  private writeMessage(t: FakeTerm, to: string, text: string): void {
    const bot = t.env.CREW_BOT ?? '';
    const marker = (this.fsOf(t.machine).get(path.join(HOME, '.crew/turn', bot)) ?? '').trim().split(' ');
    const relay = marker.length === 2 && marker[0] === 'relay' ? `relay: ${marker[1]}\n` : '';
    this.writeRaw(t, `chat: dm-${to}\nts: ${new Date().toISOString()}\ntype: message\n${relay}\n${text}`);
  }

  /** 和 crew 脚本一样：发往回合标记里那个 chat 的消息带 turn 头 */
  private turnHeader(t: FakeTerm, chat: string): string {
    const bot = t.env.CREW_BOT ?? '';
    const marker = (this.fsOf(t.machine).get(path.join(HOME, '.crew/turn', bot)) ?? '').trim().split(' ');
    return marker.length === 3 && marker[0] === chat ? `turn: ${marker[1]} ${marker[2]}\n` : '';
  }

  private writeRaw(t: FakeTerm, content: string): void {
    const bot = t.env.CREW_BOT;
    if (!bot) return;
    this.fsOf(t.machine).set(path.join(HOME, '.crew/outbox', bot, `${idNow()}.msg`), content);
    if (t.machine === null || this.online.get(t.machine)) this.onNotify(bot, t.env.CREW_TOKEN ?? '');
  }

  private writeOutbox(t: FakeTerm, body: string, chatId?: string, opts: { type?: 'pass' | 'need'; options?: string[] } = {}): void {
    const bot = t.env.CREW_BOT;
    if (!bot) return;
    const chat = chatId ?? `dm-${bot}`;
    const file = path.join(HOME, '.crew/outbox', bot, `${idNow()}.msg`);
    const head =
      `chat: ${chat}\nts: ${new Date().toISOString()}\n` +
      (opts.type ? `type: ${opts.type}\n` : '') +
      this.turnHeader(t, chat) +
      (opts.options ?? []).map((o) => `option: ${o}\n`).join('');
    this.fsOf(t.machine).set(file, `${head}\n${body}`);
    if (t.noNotify) {
      t.noNotify = false;
      return;
    }
    if (t.machine === null || this.online.get(t.machine)) this.onNotify(bot, t.env.CREW_TOKEN ?? '');
  }

  private endTurn(t: FakeTerm): void {
    t.turn++;
    this.setStatus(t, { state: 'done', msg: '' }, IDLE_SCREEN);
    if (!this.dropTurnEvents) this.emit({ type: 'turn', address: t.address, turn: t.turn, state: 'done' }, t);
    if (this.nullAfterTurn) this.setStatus(t, null);
  }

  private finish(t: FakeTerm, code: number | null): void {
    for (const x of t.timers) clearTimeout(x);
    t.timers.clear();
    t.state = 'finished';
    t.exitCode = code;
    t.status = null;
    this.emit({ type: 'finished', address: t.address, exitCode: code, reason: code === null ? 'killed' : 'exited' }, t);
  }

  private setStatus(t: FakeTerm, status: HcStatus | null, screen?: string): void {
    if (t.state !== 'live') return;
    if (status?.state === 'idle') t.wasReady = true;
    t.status = status;
    t.statusMs = Date.now();
    if (screen !== undefined) t.screen = screen;
    this.emit({ type: 'status', address: t.address, status, statusMs: t.statusMs }, t);
  }

  private later(t: FakeTerm, ms: number, fn: () => void): void {
    const x = setTimeout(() => {
      t.timers.delete(x);
      if (t.state === 'live') fn();
    }, ms);
    t.timers.add(x);
  }

  private emit(e: HcEvent, t: FakeTerm): void {
    if (!this.visible(t) || this.streamGapOn) return;
    for (const s of this.subs) if (matches(t.labels, s.labels)) s.fn(e);
  }

  private visible(t: FakeTerm): boolean {
    return t.machine === null || this.online.get(t.machine) === true;
  }

  private checkMachine(on: string | null): void {
    if (on === null) return;
    if (!this.online.has(on)) throw new HcError('machine_unknown', `no machine ${on}`);
    if (!this.online.get(on)) throw new HcError('unavailable', `${on} is not connected`);
  }

  private find(terminal: string): FakeTerm {
    const t = this.terms.get(terminal) ?? [...this.terms.values()].find((x) => x.name === terminal);
    if (!t) throw new HcError('not_found', `no terminal ${terminal}`);
    if (!this.visible(t)) throw new HcError('unavailable', `${t.machine} is not connected`);
    return t;
  }

  private live(terminal: string): FakeTerm {
    const t = this.find(terminal);
    if (t.state !== 'live') throw new HcError('finished', 'terminal has finished');
    return t;
  }

  private view(t: FakeTerm): HcTerminal {
    return {
      address: t.address,
      name: t.name,
      labels: { ...t.labels },
      cwd: t.cwd,
      state: t.state,
      status: t.status ? { ...t.status } : null,
      statusMs: t.statusMs,
      turn: t.turn,
      exitCode: t.exitCode,
    };
  }

  fsOf(on: string | null): Map<string, string> {
    const key = on ?? FAKE_LOCAL;
    let m = this.fs.get(key);
    if (!m) this.fs.set(key, (m = new Map()));
    return m;
  }
}

/** 基于 FakeHerdr 内存文件系统的 MachineOps */
export class FakeMachineOps implements MachineOps {
  private readonly hc: FakeHerdr;
  constructor(hc: FakeHerdr) {
    this.hc = hc;
  }

  async home(on: string | null): Promise<string> {
    await this.hc.machines().then((ms) => {
      if (on && !ms.find((m) => m.name === on)?.online) throw new HcError('unavailable', `${on} is not connected`);
    });
    return HOME;
  }

  async writeText(on: string | null, p: string, content: string): Promise<void> {
    await this.hc.writeFile(on, p, Buffer.from(content));
  }

  async writeTextAtomic(on: string | null, p: string, content: string): Promise<void> {
    await this.hc.writeFile(on, p, Buffer.from(content));
  }

  readonly dirs = new Set<string>();
  async ensureDir(on: string | null, dir: string): Promise<void> {
    await this.home(on);
    this.dirs.add(`${on ?? ''}:${dir}`);
  }

  async installExecutable(on: string | null, p: string, content: string): Promise<void> {
    await this.hc.writeFile(on, p, Buffer.from(content));
  }

  async listFiles(on: string | null, dir: string): Promise<string[]> {
    await this.home(on);
    const prefix = dir.endsWith('/') ? dir : dir + '/';
    return [...this.hc.fsOf(on).keys()].filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/')).map((k) => k.slice(prefix.length));
  }

  async readText(on: string | null, p: string): Promise<ReadOutcome> {
    try {
      return { ok: true, text: (await this.hc.readFile(on, p)).text };
    } catch (e) {
      if (e instanceof HcError && (e.kind === 'not_found' || e.kind === 'not_text')) return { ok: false, reason: e.kind };
      throw e;
    }
  }

  async removeFiles(on: string | null, paths: string[]): Promise<void> {
    await this.home(on);
    for (const p of paths) this.hc.fsOf(on).delete(p);
  }

  async reject(on: string | null, p: string): Promise<void> {
    await this.home(on);
    const fs = this.hc.fsOf(on);
    const v = fs.get(p);
    if (v === undefined) return;
    fs.delete(p);
    const outbox = path.dirname(p);
    fs.set(path.join(path.dirname(path.dirname(outbox)), 'rejected', path.basename(outbox), path.basename(p)), v);
  }

  async removeDir(on: string | null, dir: string): Promise<void> {
    await this.home(on);
    const prefix = dir.endsWith('/') ? dir : dir + '/';
    for (const k of [...this.hc.fsOf(on).keys()]) if (k.startsWith(prefix)) this.hc.fsOf(on).delete(k);
  }
}

function matches(have: Record<string, string>, want: Record<string, string>): boolean {
  return Object.entries(want).every(([k, v]) => have[k] === v);
}

let lastIdNs = 0n;
/** 和 crew.sh 同格式的 id，保证同进程内严格递增 */
function idNow(): string {
  let ns = BigInt(Date.now()) * 1_000_000n;
  if (ns <= lastIdNs) ns = lastIdNs + 1n;
  lastIdNs = ns;
  const d = new Date(Number(ns / 1_000_000n));
  const stamp = d.toISOString().replace(/[-:]/g, '').slice(0, 15);
  const frac = (ns % 1_000_000_000n).toString().padStart(9, '0');
  return `${stamp}.${frac}Z-${randomBytes(8).toString('hex')}`;
}

/**
 * 默认的群回合行为（界面开发用）：第 1 轮说一句，之后 pass。
 * 本次讨论的用户消息里有 /need → 发决策卡片；有 /block → 进入权限审批。
 */
function defaultTurn(bot: string, round: number, prompt: string): FakeTurnAction[] {
  // 只看本次请求段，不看历史和暂存段（历史里的旧 /need 不能再触发）
  const start = prompt.indexOf('本次讨论要处理的用户消息');
  const ends = ['其他新消息', '你之前忙时暂存的消息', '\n---\n'].map((m) => prompt.indexOf(m, start)).filter((i) => i > 0);
  const requests = prompt.slice(start, Math.min(...ends));
  if (round > 1) return [{ pass: true }];
  if (requests.includes('/need')) return [{ need: { question: `（fake）${bot} 问：先做哪个？`, options: ['先修 bug', '先写测试', '都不做'] } }];
  if (requests.includes('/block')) return [{ block: true }];
  return [{ say: `（fake）${bot} 第 1 轮发言：收到。` }];
}

/** 从 <crew-message> 包装里取出用户原文（回声用） */
function extractUserText(text: string): string {
  const m = /\n---\n([\s\S]*)\n<\/crew-message>/u.exec(text);
  return (m ? m[1]! : text).replace(/&lt;\/crew-message/gu, '</crew-message');
}
