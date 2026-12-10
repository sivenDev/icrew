// 在执行机器上做的文件操作（装 crew 脚本、读写 outbox）。真实实现走 hc 的 machine.exec / file.*，
// 假实现在 fake.ts 里用内存文件系统。路径一律绝对路径（hc 不展开 ~，见 docs/design.md 4.1）。
import { HcError, type HerdrClient } from './types.ts';

export type ReadOutcome = { ok: true; text: string } | { ok: false; reason: 'not_found' | 'not_text' | 'truncated' | 'error'; detail?: string };

export interface MachineOps {
  home(on: string | null): Promise<string>;
  /** 写入普通文本文件（0600，目录不存在就建） */
  writeText(on: string | null, path: string, content: string): Promise<void>;
  /** 先写同目录的临时文件再 mv 覆盖：读的一方不会看到半份内容（docs/design.md 11.5） */
  writeTextAtomic(on: string | null, path: string, content: string): Promise<void>;
  /** mkdir -p，并把目录设成 700（umask 077） */
  ensureDir(on: string | null, dir: string): Promise<void>;
  /** 写入并 chmod 755 */
  installExecutable(on: string | null, path: string, content: string): Promise<void>;
  /** 目录里的文件名（不含子目录），目录不存在返回 [] */
  listFiles(on: string | null, dir: string): Promise<string[]>;
  readText(on: string | null, path: string): Promise<ReadOutcome>;
  removeFiles(on: string | null, paths: string[]): Promise<void>;
  /**
   * 把 `<home>/.crew/outbox/<bot>/<file>` 移到 `<home>/.crew/rejected/<bot>/`。
   * 不放在 outbox 里：outbox 目录 Codex 沙箱可写，bot 能把 rejected/ 换成符号链接，让 Server 替它把文件挪到沙箱外（安全评审）
   */
  reject(on: string | null, path: string): Promise<void>;
  removeDir(on: string | null, dir: string): Promise<void>;
}

const EXEC_TIMEOUT_SEC = 10;

export class RealMachineOps implements MachineOps {
  private homes = new Map<string, string>();
  private readonly hc: HerdrClient;
  constructor(hc: HerdrClient) {
    this.hc = hc;
  }

  async home(on: string | null): Promise<string> {
    const key = on ?? '';
    const cached = this.homes.get(key);
    if (cached) return cached;
    const r = await this.sh(on, 'printf %s "$HOME"');
    const home = r.trim();
    if (!home.startsWith('/')) throw new HcError('bad_home', `无法取得 ${on ?? '本机'} 的 HOME：${home}`);
    this.homes.set(key, home);
    return home;
  }

  async writeText(on: string | null, path: string, content: string): Promise<void> {
    const dir = path.slice(0, path.lastIndexOf('/'));
    await this.sh(on, 'umask 077 && mkdir -p "$1"', [dir]);
    await this.hc.writeFile(on, path, Buffer.from(content, 'utf8'));
  }

  async writeTextAtomic(on: string | null, path: string, content: string): Promise<void> {
    const slash = path.lastIndexOf('/');
    const tmp = `${path.slice(0, slash)}/.${path.slice(slash + 1)}.tmp`;
    await this.writeText(on, tmp, content);
    await this.sh(on, 'mv -f -- "$1" "$2"', [tmp, path]);
  }

  async ensureDir(on: string | null, dir: string): Promise<void> {
    await this.sh(on, 'umask 077 && mkdir -p "$1" && chmod 700 "$1"', [dir]);
  }

  async installExecutable(on: string | null, path: string, content: string): Promise<void> {
    const dir = path.slice(0, path.lastIndexOf('/'));
    await this.sh(on, 'umask 077 && mkdir -p "$1"', [dir]);
    await this.hc.writeFile(on, path, Buffer.from(content, 'utf8'));
    await this.sh(on, 'chmod 755 "$1"', [path]);
  }

  async listFiles(on: string | null, dir: string): Promise<string[]> {
    const out = await this.sh(on, 'cd "$1" 2>/dev/null || exit 0; for f in *; do [ -f "$f" ] && printf "%s\\n" "$f"; done; true', [dir]);
    return out.split('\n').filter((x) => x.length > 0);
  }

  async readText(on: string | null, path: string): Promise<ReadOutcome> {
    try {
      const r = await this.hc.readFile(on, path);
      if (!r.complete) return { ok: false, reason: 'truncated' };
      return { ok: true, text: r.text };
    } catch (e) {
      if (e instanceof HcError) {
        if (e.kind === 'not_found') return { ok: false, reason: 'not_found' };
        if (e.kind === 'not_text') return { ok: false, reason: 'not_text' };
        if (e.kind === 'unavailable' || e.kind === 'disconnected') throw e;
        return { ok: false, reason: 'error', detail: `${e.kind}: ${e.message}` };
      }
      throw e;
    }
  }

  async removeFiles(on: string | null, paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    await this.sh(on, 'rm -f -- "$@"', paths);
  }

  async reject(on: string | null, path: string): Promise<void> {
    // 文件已经不在（被别的拉取处理了）算成功；移动失败要报出来，由调用方记下并跳过
    await this.sh(
      on,
      '[ -e "$1" ] || [ -L "$1" ] || exit 0; b=$(dirname "$1"); d=$(dirname "$(dirname "$b")")/rejected/$(basename "$b"); ' +
        'umask 077 && mkdir -p "$d" && [ ! -L "$d" ] && mv -f -- "$1" "$d/"',
      [path],
    );
  }

  async removeDir(on: string | null, dir: string): Promise<void> {
    await this.sh(on, 'rm -rf -- "$1"', [dir]);
  }

  /** 参数一律通过 "$@" 传，不拼进 shell 字符串。 */
  private async sh(on: string | null, script: string, args: string[] = []): Promise<string> {
    const r = await this.hc.exec(on, ['sh', '-c', script, 'crew', ...args], EXEC_TIMEOUT_SEC);
    if (r.timedOut) throw new HcError('timeout', `machine.exec 超时（${on ?? '本机'}）`);
    if (r.code !== 0) throw new HcError('exec_failed', `machine.exec 失败（${on ?? '本机'}，code ${r.code}）：${r.stderr.trim()}`);
    return r.stdout;
  }
}
