import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { promises as fs, constants as fsc } from 'node:fs';
import path from 'node:path';

/** Server 全局单调版本号（docs/design.md 8.2 的 ver）：跨重启也不倒退。 */
export class VerClock {
  private last = 0;
  next(): number {
    const now = Date.now() * 1000;
    this.last = Math.max(now, this.last + 1);
    return this.last;
  }
}

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(9).toString('base64url')}`;
}

/** 256 位随机令牌。 */
export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function tokenMatches(token: string, hash: string): boolean {
  const a = Buffer.from(hashToken(token), 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** 先写同目录临时文件、fsync，再 rename。 */
export async function writeFileAtomic(file: string, data: string, mode = 0o600): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    const fh = await fs.open(tmp, 'w', mode);
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  await fsyncDir(path.dirname(file));
}

/** rename 之后 fsync 目录，崩溃后新文件名也一定在。不支持的平台忽略。 */
async function fsyncDir(dir: string): Promise<void> {
  let fh;
  try {
    fh = await fs.open(dir, 'r');
    await fh.sync();
  } catch {
    // 有的文件系统不允许 fsync 目录
  } finally {
    await fh?.close().catch(() => {});
  }
}

export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await writeFileAtomic(file, JSON.stringify(value, null, 2) + '\n');
}

export async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/** 追加一行 JSON 并 fsync，返回后数据已落盘。 */
export async function appendJsonlSynced(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const fh = await fs.open(file, fsc.O_WRONLY | fsc.O_APPEND | fsc.O_CREAT, 0o600);
  try {
    await fh.writeFile(JSON.stringify(value) + '\n'); // writeFile 保证写完全部字节
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/**
 * 读 JSONL。文件末尾不完整的一行（崩溃留下的）会被截掉，之后的追加不会和残行拼在一起。
 * 中间坏掉的行跳过并报告。
 */
export async function loadJsonl<T>(file: string, onBadLine?: (lineNo: number) => void): Promise<T[]> {
  let buf: Buffer;
  try {
    buf = await fs.readFile(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const lastNl = buf.lastIndexOf(0x0a);
  const validLen = lastNl + 1;
  if (validLen < buf.length) {
    const fh = await fs.open(file, 'r+');
    try {
      await fh.truncate(validLen);
      await fh.sync();
    } finally {
      await fh.close();
    }
  }
  const out: T[] = [];
  const lines = buf.subarray(0, validLen).toString('utf8').split('\n');
  lines.forEach((line, i) => {
    if (line.length === 0) return;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      onBadLine?.(i + 1);
    }
  });
  return out;
}

/** 同一个 key 的任务串行执行。 */
export class KeyedMutex {
  private tails = new Map<string, Promise<unknown>>();
  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return next;
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal!.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
