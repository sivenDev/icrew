// 真实的 herdr-core 客户端：两条 `hc connect --json`（docs/design.md 4.1、7.2）。
// - rpc：所有请求；
// - events：只订阅（plain 模式下订阅后这条连接只收通知，不能再发请求）。
// 子进程退出时指数退避重连；events 重连后重新订阅，订阅结果作为 snapshot 交给上层对账。
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import {
  HcError,
  type ExecResult,
  type HcEvent,
  type HcMachine,
  type HcState,
  type HcStatus,
  type HcTerminal,
  type HerdrClient,
  type RunOptions,
  type SendResult,
} from './types.ts';

/** 起 hc connect 时去掉的变量：它们会让 Server 被当成某个 hc 终端里的程序（父子关系、<hc from> 包装）。保留 HC_SESSION / HC_SOCKET。 */
const STRIP_ENV = ['HC_TERMINAL_ID', 'HC_TERMINAL_SOCKET', 'HC_SCOPE'];
const HEARTBEAT_TIMEOUT_MS = 45_000;

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
  /** 在读到响应的同一个同步回调里执行（events.subscribe 用：必须先于紧随其后的事件行处理） */
  onResultSync?: (v: unknown) => void;
}

class RpcConn {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 0;
  private pending = new Map<number, Pending>();
  onNotification: (method: string, params: Record<string, unknown>) => void = () => {};
  onExit: () => void = () => {};

  private readonly label: string;
  private readonly log: (m: string) => void;
  private readonly hcBin: string;

  constructor(label: string, log: (m: string) => void, hcBin: string) {
    this.label = label;
    this.log = log;
    this.hcBin = hcBin;
  }

  get alive(): boolean {
    return this.proc !== null;
  }

  start(): void {
    const env = { ...process.env };
    for (const k of STRIP_ENV) delete env[k];
    const p = spawn(this.hcBin, ['connect', '--json'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = p;
    readline.createInterface({ input: p.stdout }).on('line', (line) => {
      if (this.proc === p) this.onLine(line);
    });
    readline.createInterface({ input: p.stderr }).on('line', (line) => this.log(`hc connect（${this.label}）stderr：${line}`));
    // 子进程退出后再写 stdin 会报 EPIPE；不接住会让整个 Server 崩掉
    p.stdin.on('error', (e) => this.log(`hc connect（${this.label}）stdin：${e.message}`));
    // spawn 失败（如找不到 hc）只有 error 没有 exit；两者都走同一个收尾
    p.on('error', (e) => this.gone(p, `启动失败：${e.message}`));
    p.on('exit', (code, signal) => this.gone(p, `退出：code=${code} signal=${signal}`));
  }

  /** 意外断开：清掉挂起的请求并通知上层重连（只触发一次） */
  private gone(p: ChildProcessWithoutNullStreams, why: string): void {
    if (this.proc !== p) return;
    this.proc = null;
    this.log(`hc connect（${this.label}）${why}`);
    this.rejectAll();
    this.onExit();
  }

  /** 主动关闭：不触发 onExit */
  stop(): void {
    const p = this.proc;
    this.proc = null;
    this.rejectAll();
    if (p) {
      p.stdin.end();
      p.kill();
    }
  }

  private rejectAll(): void {
    for (const [, pd] of this.pending) {
      clearTimeout(pd.timer);
      pd.reject(new HcError('disconnected', `与 herdr-core 的连接断开（${pd.method}）`));
    }
    this.pending.clear();
  }

  call<T>(method: string, params: Record<string, unknown>, timeoutMs: number, onResultSync?: (v: T) => void): Promise<T> {
    const p = this.proc;
    if (!p) return Promise.reject(new HcError('disconnected', `与 herdr-core 的连接未就绪（${method}）`));
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HcError('timeout', `${method} 超时`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        method,
        ...(onResultSync ? { onResultSync: onResultSync as (v: unknown) => void } : {}),
      });
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  private onLine(line: string): void {
    let m: { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string; data?: { kind?: string } } };
    try {
      m = JSON.parse(line);
    } catch {
      this.log(`hc connect（${this.label}）输出了无法解析的行：${line.slice(0, 200)}`);
      return;
    }
    if (m.id !== undefined && m.id !== null) {
      const pd = this.pending.get(m.id);
      if (!pd) return;
      this.pending.delete(m.id);
      clearTimeout(pd.timer);
      if (m.error) {
        pd.reject(new HcError(m.error.data?.kind ?? 'error', m.error.message ?? 'hc error'));
        return;
      }
      try {
        pd.onResultSync?.(m.result);
      } catch (e) {
        this.log(`hc connect（${this.label}）处理 ${pd.method} 响应出错：${String(e)}`);
      }
      pd.resolve(m.result);
      return;
    }
    if (m.method) this.onNotification(m.method, m.params ?? {});
  }
}

interface Sub {
  labels: Record<string, string>;
  fn: (e: HcEvent) => void;
}

export interface RealHerdrOptions {
  log?: (m: string) => void;
  hcBin?: string;
}

export class RealHerdr implements HerdrClient {
  private readonly log: (m: string) => void;
  private readonly hcBin: string;
  private rpc: RpcConn;
  private sub: Sub | null = null;
  private events: RpcConn | null = null;
  private eventsSeq = 0;
  private lastBeat = 0;
  private watchdog: NodeJS.Timeout | null = null;
  private rpcBackoff = 500;
  private eventsBackoff = 500;
  private closed = false;
  private coreName = 'local';

  constructor(opts: RealHerdrOptions = {}) {
    this.log = opts.log ?? (() => {});
    this.hcBin = opts.hcBin ?? 'hc';
    this.rpc = this.makeRpc();
  }

  async connect(): Promise<void> {
    this.rpc.start();
    const hello = await this.rpc.call<{ core: { name: string } }>('hello', {}, 10_000);
    this.coreName = hello.core.name;
    this.rpcBackoff = 500;
  }

  private makeRpc(): RpcConn {
    const c = new RpcConn('rpc', this.log, this.hcBin);
    c.onExit = () => {
      if (this.closed) return;
      const wait = this.rpcBackoff;
      this.rpcBackoff = Math.min(this.rpcBackoff * 2, 30_000);
      setTimeout(() => {
        if (this.closed) return;
        this.rpc.start();
        this.rpc.call('hello', {}, 10_000).then(
          () => (this.rpcBackoff = 500),
          (e) => {
            // 起来了但不响应：关掉再退避重连
            this.log(`hc 重连后 hello 失败：${String(e)}`);
            this.rpc.stop();
            c.onExit();
          },
        );
      }, wait).unref();
    };
    return c;
  }

  async localName(): Promise<string> {
    return this.coreName;
  }

  async machines(): Promise<HcMachine[]> {
    const r = await this.rpc.call<{ machines: { name: string; state: string }[] }>('machine.list', {}, 15_000);
    return r.machines.map((m) => ({ name: m.name, online: m.state === 'connected' }));
  }

  async run(o: RunOptions): Promise<HcTerminal> {
    const params: Record<string, unknown> = { cwd: o.cwd, name: o.name, argv: o.argv, labels: o.labels, env: o.env, no_parent: true, no_notify: true };
    if (o.on) params.on = o.on;
    return toTerminal(await this.rpc.call('terminal.run', params, 60_000));
  }

  async send(terminal: string, text: string): Promise<SendResult> {
    // hc 最多等对方的草稿 60 秒
    const r = await this.rpc.call<{ turn: number; status?: string | null; started?: boolean | null }>('terminal.send', { terminal, text }, 90_000);
    return { turn: r.turn, status: r.status ?? null, started: r.started ?? null };
  }

  async keys(terminal: string, keys: string[]): Promise<{ turn: number; status: string | null }> {
    const r = await this.rpc.call<{ turn: number; status?: string | null }>('terminal.keys', { terminal, keys }, 30_000);
    return { turn: r.turn, status: r.status ?? null };
  }

  async interrupt(terminal: string): Promise<{ outcome: string }> {
    return this.rpc.call<{ outcome: string }>('terminal.interrupt', { terminal }, 30_000);
  }

  async read(terminal: string, lines?: number): Promise<{ text: string; complete: boolean }> {
    const r = await this.rpc.call<{ text: string; complete: boolean }>('terminal.read', lines === undefined ? { terminal } : { terminal, lines }, 20_000);
    return { text: r.text, complete: r.complete };
  }

  async get(terminal: string): Promise<HcTerminal> {
    return toTerminal(await this.rpc.call('terminal.get', { terminal }, 15_000));
  }

  async list(labels: Record<string, string>): Promise<HcTerminal[]> {
    const r = await this.rpc.call<{ terminals: unknown[] }>('terminal.list', { all: true, labels }, 20_000);
    return r.terminals.map(toTerminal);
  }

  async kill(terminal: string): Promise<void> {
    await this.rpc.call('terminal.kill', { terminal }, 30_000);
  }

  async rm(terminal: string): Promise<void> {
    await this.rpc.call('terminal.rm', { terminal }, 15_000);
  }

  async exec(on: string | null, argv: string[], timeoutSec = 30): Promise<ExecResult> {
    const params: Record<string, unknown> = { argv, timeout: timeoutSec };
    if (on) params.on = on;
    const r = await this.rpc.call<{ code: number | null; stdout: string; stderr: string; timed_out: boolean }>(
      'machine.exec',
      params,
      (timeoutSec + 10) * 1000,
    );
    return { code: r.code, stdout: b64(r.stdout), stderr: b64(r.stderr), timedOut: r.timed_out };
  }

  async writeFile(on: string | null, path: string, data: Buffer): Promise<void> {
    const params: Record<string, unknown> = { path, data: data.toString('base64') };
    if (on) params.on = on;
    await this.rpc.call('file.write', params, 30_000);
  }

  async readFile(on: string | null, path: string): Promise<{ text: string; complete: boolean }> {
    const params: Record<string, unknown> = { path };
    if (on) params.on = on;
    const r = await this.rpc.call<{ text: string; last: number; lines: number }>('file.read', params, 30_000);
    return { text: r.text, complete: r.lines === 0 || r.last >= r.lines };
  }

  subscribe(labels: Record<string, string>, fn: (e: HcEvent) => void): () => void {
    if (this.sub) throw new Error('RealHerdr 只支持一个订阅');
    this.sub = { labels, fn };
    this.startEvents();
    this.watchdog = setInterval(() => {
      if (this.events?.alive && Date.now() - this.lastBeat > HEARTBEAT_TIMEOUT_MS) {
        this.log('hc 事件流超过 45 秒没有心跳，重连');
        this.events.stop();
        this.restartEventsLater();
      }
    }, 15_000);
    return () => {
      this.sub = null;
      if (this.watchdog) clearInterval(this.watchdog);
      this.events?.stop();
      this.events = null;
    };
  }

  private startEvents(): void {
    if (!this.sub || this.closed) return;
    const conn = new RpcConn('events', this.log, this.hcBin);
    this.events = conn;
    conn.onExit = () => {
      if (this.events !== conn) return;
      this.sub?.fn({ type: 'stream_down' });
      this.restartEventsLater();
    };
    conn.onNotification = (method, params) => this.onEventNote(method, params);
    conn.start();
    this.lastBeat = Date.now();
    conn
      .call<{ seq: number; terminals: unknown[] }>('events.subscribe', { labels: this.sub.labels }, 20_000, (r) => {
        // 同步处理：同一块输出里紧跟着的事件行要在快照之后、并按新的 seq 过滤（core 重启后 seq 会变小）
        if (this.events !== conn) return;
        this.eventsBackoff = 500;
        this.eventsSeq = r.seq;
        this.sub?.fn({ type: 'snapshot', terminals: r.terminals.map(toTerminal) });
      })
      .catch((e) => {
        this.log(`订阅 hc 事件失败：${String(e)}`);
        conn.stop();
        if (this.events === conn) {
          this.sub?.fn({ type: 'stream_down' });
          this.restartEventsLater();
        }
      });
  }

  private restartEventsLater(): void {
    if (this.closed || !this.sub) return;
    this.events = null;
    const wait = this.eventsBackoff;
    this.eventsBackoff = Math.min(this.eventsBackoff * 2, 30_000);
    setTimeout(() => this.startEvents(), wait).unref();
  }

  private onEventNote(method: string, params: Record<string, unknown>): void {
    this.lastBeat = Date.now();
    const sub = this.sub;
    if (!sub) return;
    if (method === 'heartbeat') return;
    if (Array.isArray(params.terminals)) {
      // missed：落后了，给的是新快照
      this.eventsSeq = Number(params.seq ?? this.eventsSeq);
      sub.fn({ type: 'snapshot', terminals: params.terminals.map(toTerminal) });
      return;
    }
    if (method !== 'event') return;
    const seq = Number(params.seq ?? 0);
    if (seq && seq <= this.eventsSeq) return;
    if (seq) this.eventsSeq = seq;
    const address = String(params.terminal ?? '');
    const data = (params.data ?? {}) as Record<string, unknown>;
    switch (params.type) {
      case 'created':
        sub.fn({ type: 'created', terminal: toTerminal(data) });
        return;
      case 'status':
        sub.fn({ type: 'status', address, status: toStatus(data.status), statusMs: numOrNull(data.status_ms) });
        return;
      case 'turn':
        sub.fn({ type: 'turn', address, turn: Number(data.turn ?? 0), state: typeof data.state === 'string' ? (data.state as HcState) : null });
        return;
      case 'finished':
        sub.fn({ type: 'finished', address, exitCode: numOrNull(data.exit_code), reason: (data.reason as string | null) ?? null });
        return;
      case 'lost':
        sub.fn({ type: 'lost', address });
        return;
      case 'removed':
        sub.fn({ type: 'removed', address });
        return;
      default:
        return;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.watchdog) clearInterval(this.watchdog);
    this.events?.stop();
    this.rpc.stop();
  }
}

function b64(s: string | undefined): string {
  return s ? Buffer.from(s, 'base64').toString('utf8') : '';
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' ? v : null;
}

function toStatus(v: unknown): HcStatus | null {
  if (!v || typeof v !== 'object') return null;
  const s = v as Record<string, unknown>;
  const state = s.state as HcStatus['state'];
  const out: HcStatus = { state };
  if (typeof s.kind === 'string' || s.kind === null) out.kind = s.kind as string | null;
  if (typeof s.msg === 'string') out.msg = s.msg;
  return out;
}

export function toTerminal(v: unknown): HcTerminal {
  const t = (v ?? {}) as Record<string, unknown>;
  return {
    address: String(t.address ?? ''),
    name: (t.name as string | null) ?? null,
    labels: (t.labels as Record<string, string>) ?? {},
    cwd: String(t.cwd ?? ''),
    state: String(t.state ?? 'live'),
    status: toStatus(t.status),
    statusMs: numOrNull(t.status_ms),
    turn: Number(t.turn ?? 0),
    exitCode: numOrNull(t.exit_code),
  };
}
