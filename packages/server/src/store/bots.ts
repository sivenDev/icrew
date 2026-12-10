// Bot 资料存储（bots/<id>/bot.json，0600）。token 只存 hash，永不出现在 API 里。
import { promises as fs } from 'node:fs';
import type { AgentKind, PermissionMode } from '@crew/shared';
import type { Paths } from '../config.ts';
import { KeyedMutex, readJson, writeJsonAtomic } from '../util.ts';

export interface StoredBot {
  id: string;
  name: string;
  role: string;
  persona: string;
  agent: AgentKind;
  machine: string | null;
  cwd: string;
  permissionMode: PermissionMode;
  /** 当前或最后一个终端地址 */
  terminal: string | null;
  /** 完成了就绪握手（发过身份说明）的终端地址。Server 重启时只接回这个终端，别的（握手到一半的）结束掉 */
  briefedTerminal?: string | null;
  /** 握手时用的身份说明版本（docs/design.md 10.10）；没有 = P1 */
  briefVersion?: number;
  /** 最近一次往终端发东西：发之前写入，执行结束（终端占用解除）后清掉；重启接回时据此判断是否占用（10.5） */
  lastSend?: { terminal: string; baseline: number } | null;
  /** 用户的意图：要不要让它跑着（stop 之后为 false，start 之后为 true） */
  wantRunning: boolean;
  tokenHash: string | null;
  createdAt: string;
}

export class BotStore {
  private bots = new Map<string, StoredBot>();
  private readonly writes = new KeyedMutex();
  private readonly paths: Paths;
  constructor(paths: Paths) {
    this.paths = paths;
  }

  async load(): Promise<void> {
    let ids: string[] = [];
    try {
      ids = await fs.readdir(this.paths.botsDir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    for (const id of ids) {
      const b = await readJson<StoredBot>(this.paths.botFile(id));
      if (b) this.bots.set(b.id, b);
    }
  }

  all(): StoredBot[] {
    return [...this.bots.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  get(id: string): StoredBot | null {
    return this.bots.get(id) ?? null;
  }

  async save(bot: StoredBot): Promise<void> {
    this.bots.set(bot.id, bot);
    await this.persist(bot.id);
  }

  /** 同步合并进内存再落盘：并发的 update 互不覆盖 */
  async update(id: string, patch: Partial<StoredBot>): Promise<StoredBot> {
    const cur = this.bots.get(id);
    if (!cur) throw new Error(`bot ${id} not found`);
    const next = { ...cur, ...patch };
    this.bots.set(id, next);
    await this.persist(id);
    return next;
  }

  async remove(id: string): Promise<void> {
    this.bots.delete(id);
    await this.writes.run(id, () => fs.rm(this.paths.botDir(id), { recursive: true, force: true }));
  }

  /** 按 id 串行写，每次写的是写那一刻内存里的最新值；已删除的不再写回 */
  private persist(id: string): Promise<void> {
    return this.writes.run(id, async () => {
      const b = this.bots.get(id);
      if (b) await writeJsonAtomic(this.paths.botFile(id), b);
    });
  }
}
