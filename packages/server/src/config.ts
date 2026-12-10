// CREW_HOME 下的配置与登录会话（docs/design.md 7.3、7.4）。
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hashToken, KeyedMutex, newToken, readJson, tokenMatches, writeJsonAtomic } from './util.ts';

export interface CrewConfig {
  userTokenHash: string;
  port: number;
  /** 浏览器和 bot 访问 Server 的地址（P1：tailscale serve 的 https://…ts.net）。 */
  publicUrl: string;
  /** 开发模式额外允许的 Origin，如 http://localhost:5173 */
  devOrigins: string[];
  /** 删除过的 bot id，不能再用 */
  deletedBotIds: string[];
}

export function crewHome(): string {
  return process.env.CREW_HOME ?? path.join(os.homedir(), '.crew');
}

export class Paths {
  readonly home: string;
  constructor(home: string) {
    this.home = home;
  }
  get config() {
    return path.join(this.home, 'config.json');
  }
  get sessions() {
    return path.join(this.home, 'sessions.json');
  }
  get approvalsLog() {
    return path.join(this.home, 'approvals.jsonl');
  }
  get pidFile() {
    return path.join(this.home, 'server.pid');
  }
  botDir(id: string) {
    return path.join(this.home, 'bots', id);
  }
  botFile(id: string) {
    return path.join(this.botDir(id), 'bot.json');
  }
  get botsDir() {
    return path.join(this.home, 'bots');
  }
  chatDir(id: string) {
    return path.join(this.home, 'chats', id);
  }
  get chatsDir() {
    return path.join(this.home, 'chats');
  }
  archiveDir(name: string) {
    return path.join(this.home, 'archive', name);
  }
}

const DEFAULT_PORT = 7420;

/** 读配置；第一次运行时生成 userToken 并返回明文（只此一次）。 */
export async function loadOrInitConfig(paths: Paths): Promise<{ config: CrewConfig; newUserToken: string | null }> {
  await fs.mkdir(paths.home, { recursive: true, mode: 0o700 });
  await fs.chmod(paths.home, 0o700);
  const existing = await readJson<Partial<CrewConfig>>(paths.config);
  if (existing?.userTokenHash) {
    const config: CrewConfig = {
      userTokenHash: existing.userTokenHash,
      port: existing.port ?? DEFAULT_PORT,
      publicUrl: existing.publicUrl ?? `http://127.0.0.1:${existing.port ?? DEFAULT_PORT}`,
      devOrigins: existing.devOrigins ?? [],
      deletedBotIds: existing.deletedBotIds ?? [],
    };
    return { config, newUserToken: null };
  }
  const token = newToken();
  const config: CrewConfig = {
    userTokenHash: hashToken(token),
    port: existing?.port ?? DEFAULT_PORT,
    publicUrl: existing?.publicUrl ?? `http://127.0.0.1:${existing?.port ?? DEFAULT_PORT}`,
    devOrigins: existing?.devOrigins ?? [],
    deletedBotIds: existing?.deletedBotIds ?? [],
  };
  await writeJsonAtomic(paths.config, config);
  return { config, newUserToken: token };
}

const configWrites = new KeyedMutex();

/** 串行写；写的是写那一刻的 config 对象（调用方先改内存再保存） */
export async function saveConfig(paths: Paths, config: CrewConfig): Promise<void> {
  await configWrites.run(paths.config, () => writeJsonAtomic(paths.config, config));
}

export interface Session {
  idHash: string;
  createdAt: string;
  expiresAt: string;
}

const SESSION_DAYS = 30;

/** 登录会话：cookie 里放随机 sessionId，磁盘只存 hash，重启不掉登录。 */
export class Sessions {
  private list: Session[] = [];
  private readonly writes = new KeyedMutex();
  private readonly paths: Paths;
  constructor(paths: Paths) {
    this.paths = paths;
  }

  async load(): Promise<void> {
    const now = Date.now();
    this.list = ((await readJson<Session[]>(this.paths.sessions)) ?? []).filter((s) => Date.parse(s.expiresAt) > now);
  }

  async create(): Promise<{ id: string; maxAgeSec: number }> {
    const id = newToken();
    const now = new Date();
    this.list = this.list.filter((s) => Date.parse(s.expiresAt) > now.getTime());
    this.list.push({
      idHash: hashToken(id),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + SESSION_DAYS * 86400_000).toISOString(),
    });
    await this.persist();
    return { id, maxAgeSec: SESSION_DAYS * 86400 };
  }

  /** 返回会话的 hash（用作会话标识），无效返回 null。 */
  check(id: string): string | null {
    const now = Date.now();
    const s = this.list.find((x) => tokenMatches(id, x.idHash) && Date.parse(x.expiresAt) > now);
    return s?.idHash ?? null;
  }

  async remove(idHash: string): Promise<void> {
    this.list = this.list.filter((x) => x.idHash !== idHash);
    await this.persist();
  }

  async clear(): Promise<void> {
    this.list = [];
    await this.persist();
  }

  /** 串行写，每次写当时内存里的最新列表 */
  private persist(): Promise<void> {
    return this.writes.run('sessions', () => writeJsonAtomic(this.paths.sessions, this.list));
  }
}
