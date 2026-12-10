// 转发账本 relays.jsonl（docs/design.md 11.4）：Server 级，不随会话归档。
// - 接收记录：bot→bot 消息入库成功后追加，用于去重和限流；
// - 转发回合记录：开始写 active，baseline 推进时追加更新，收尾写 done。同一个 relayId 以最后一行为准。
// 保留：active 的转发回合永远保留；其余 30 天。启动时加载并重写一遍（丢掉过期的）。
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { appendJsonlSynced, loadJsonl } from '../util.ts';

export const RELAY_RETENTION_MS = 30 * 24 * 3600_000;

export interface RelayReceipt {
  kind: 'receipt';
  sender: string;
  botMsgId: string;
  to: string;
  messageId: string;
  hop: number;
  at: string;
}

export interface RelayTurn {
  kind: 'turn';
  relayId: string;
  /** 发消息的 bot */
  from: string;
  /** 处理这条消息的 bot（终端被独占的一方） */
  to: string;
  hop: number;
  messageId: string;
  terminal: string;
  baseline: number;
  state: 'active' | 'done';
  at: string;
}

type Row = RelayReceipt | RelayTurn;

export class RelayLedger {
  private receipts = new Map<string, RelayReceipt>();
  private turns = new Map<string, RelayTurn>();
  private readonly file: string;
  private readonly now: () => number;

  constructor(home: string, now: () => number = Date.now) {
    this.file = path.join(home, 'relays.jsonl');
    this.now = now;
  }

  async load(log: (msg: string) => void = () => {}): Promise<void> {
    const rows = await loadJsonl<Row>(this.file, (n) => log(`relays.jsonl 第 ${n} 行损坏，已跳过`));
    for (const r of rows) {
      if (r.kind === 'receipt') this.receipts.set(key(r.sender, r.botMsgId), r);
      else if (r.kind === 'turn') this.turns.set(r.relayId, r);
    }
    const cutoff = this.now() - RELAY_RETENTION_MS;
    let pruned = false;
    for (const [k, r] of this.receipts)
      if (Date.parse(r.at) < cutoff) {
        this.receipts.delete(k);
        pruned = true;
      }
    for (const [k, t] of this.turns)
      if (t.state === 'done' && Date.parse(t.at) < cutoff) {
        this.turns.delete(k);
        pruned = true;
      }
    if (pruned || rows.length > this.receipts.size + this.turns.size) await this.rewrite();
  }

  /** 重写成每条记录一行（tmp + rename） */
  private async rewrite(): Promise<void> {
    const tmp = `${this.file}.tmp`;
    const lines = [...this.receipts.values(), ...this.turns.values()].map((r) => JSON.stringify(r) + '\n').join('');
    const fh = await fs.open(tmp, 'w', 0o600);
    try {
      await fh.writeFile(lines);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(tmp, this.file);
  }

  hasReceipt(sender: string, botMsgId: string): boolean {
    return this.receipts.has(key(sender, botMsgId));
  }

  /** 发送者从 sinceMs 以来被接收的条数 */
  countSince(sender: string, sinceMs: number): number {
    let n = 0;
    for (const r of this.receipts.values()) if (r.sender === sender && Date.parse(r.at) >= sinceMs) n++;
    return n;
  }

  async addReceipt(r: Omit<RelayReceipt, 'kind' | 'at'> & { at?: string }): Promise<void> {
    const row: RelayReceipt = { kind: 'receipt', ...r, at: r.at ?? new Date(this.now()).toISOString() };
    await appendJsonlSynced(this.file, row);
    this.receipts.set(key(row.sender, row.botMsgId), row);
  }

  turn(relayId: string): RelayTurn | null {
    return this.turns.get(relayId) ?? null;
  }

  /** 处理方是 botId、还没收尾的转发回合 */
  activeFor(botId: string): RelayTurn | null {
    for (const t of this.turns.values()) if (t.to === botId && t.state === 'active') return t;
    return null;
  }

  active(): RelayTurn[] {
    return [...this.turns.values()].filter((t) => t.state === 'active');
  }

  async putTurn(t: Omit<RelayTurn, 'kind' | 'at'>): Promise<RelayTurn> {
    const row: RelayTurn = { kind: 'turn', ...t, at: new Date(this.now()).toISOString() };
    await appendJsonlSynced(this.file, row);
    this.turns.set(row.relayId, row);
    return row;
  }
}

function key(sender: string, botMsgId: string): string {
  return `${sender}:${botMsgId}`;
}
