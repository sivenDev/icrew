// herdr-core（hc）的最小接口：Crew 只用到这些（docs/design.md 4.1）。
// RealHerdr 走 `hc connect` JSON-RPC，FakeHerdr 在内存里模拟，测试和界面开发用。

export type HcState = 'idle' | 'working' | 'done' | 'blocked' | 'error';

export interface HcStatus {
  state: HcState;
  /** blocked 时：permission / question / auth */
  kind?: string | null;
  msg?: string;
}

export interface HcTerminal {
  /** `t7` 或 `agent103/t7` */
  address: string;
  name: string | null;
  labels: Record<string, string>;
  cwd: string;
  /** live / finished / lost … 原样 */
  state: string;
  status: HcStatus | null;
  statusMs: number | null;
  turn: number;
  exitCode: number | null;
}

export interface HcMachine {
  name: string;
  online: boolean;
}

/** 订阅到的事件（只保留 Crew 关心的）。 */
export type HcEvent =
  /** 订阅建立、重连或落后（missed）后的全量快照：本机 + 已连接机器上匹配的终端 */
  | { type: 'snapshot'; terminals: HcTerminal[] }
  | { type: 'created'; terminal: HcTerminal }
  | { type: 'status'; address: string; status: HcStatus | null; statusMs: number | null }
  /** 回合结束：state 是结束时的状态（idle / done / error …），hc 没给时为 null */
  | { type: 'turn'; address: string; turn: number; state: HcState | null }
  /** 事件流断开（重连后会先来一条 snapshot）；终端占用的 60 秒安静计时在断开期间暂停 */
  | { type: 'stream_down' }
  | { type: 'finished'; address: string; exitCode: number | null; reason: string | null }
  | { type: 'lost'; address: string }
  | { type: 'removed'; address: string };

export interface RunOptions {
  /** null = 本机 */
  on: string | null;
  cwd: string;
  name: string;
  argv: string[];
  labels: Record<string, string>;
  env: Record<string, string>;
}

export interface SendResult {
  turn: number;
  status: string | null;
  /** 几秒内是否进入 working；null 表示程序不报状态 */
  started: boolean | null;
}

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** hc 返回的错误，`kind` 是 hc 的 data.kind（not_found、unavailable、blocked、finished、status_mismatch……）；连接断开时为 `disconnected`。 */
export class HcError extends Error {
  readonly kind: string;
  constructor(kind: string, message: string) {
    super(message);
    this.kind = kind;
    this.name = 'HcError';
  }
}

export interface HerdrClient {
  /** 本机 core 的名字 */
  localName(): Promise<string>;
  machines(): Promise<HcMachine[]>;
  run(opts: RunOptions): Promise<HcTerminal>;
  send(terminal: string, text: string): Promise<SendResult>;
  keys(terminal: string, keys: string[]): Promise<{ turn: number; status: string | null }>;
  interrupt(terminal: string): Promise<{ outcome: string }>;
  read(terminal: string, lines?: number): Promise<{ text: string; complete: boolean }>;
  get(terminal: string): Promise<HcTerminal>;
  /** 一律包含已结束的终端（all: true） */
  list(labels: Record<string, string>): Promise<HcTerminal[]>;
  kill(terminal: string): Promise<void>;
  rm(terminal: string): Promise<void>;
  exec(on: string | null, argv: string[], timeoutSec?: number): Promise<ExecResult>;
  writeFile(on: string | null, path: string, data: Buffer): Promise<void>;
  readFile(on: string | null, path: string): Promise<{ text: string; complete: boolean }>;
  /**
   * 订阅带这些 label 的终端事件。连接建立/重连/落后时都会先给一条 snapshot。
   * 返回取消函数。
   */
  subscribe(labels: Record<string, string>, onEvent: (e: HcEvent) => void): () => void;
  close(): Promise<void>;
}
