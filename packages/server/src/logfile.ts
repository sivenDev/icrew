// 按大小轮转的日志文件：超过 maxBytes 时 server.log → server.log.1 → … → server.log.<keep>，最旧的删掉。
// 同步追加：日志量很小，换来崩溃前的最后几行一定在文件里。
import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';

export class RotatingLog {
  private size: number;
  private readonly file: string;
  private readonly maxBytes: number;
  private readonly keep: number;

  constructor(file: string, maxBytes = 10 * 1024 * 1024, keep = 3) {
    this.file = file;
    this.maxBytes = maxBytes;
    this.keep = keep;
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.size = sizeOf(file);
  }

  write(line: string): void {
    const data = line.endsWith('\n') ? line : `${line}\n`;
    if (this.size > 0 && this.size + Buffer.byteLength(data) > this.maxBytes) this.rotate();
    appendFileSync(this.file, data, { mode: 0o600 });
    this.size += Buffer.byteLength(data);
  }

  private rotate(): void {
    rmSync(`${this.file}.${this.keep}`, { force: true });
    for (let i = this.keep - 1; i >= 1; i--) {
      try {
        renameSync(`${this.file}.${i}`, `${this.file}.${i + 1}`);
      } catch {
        // 不存在就跳过
      }
    }
    try {
      renameSync(this.file, `${this.file}.1`);
    } catch {
      // 文件被删了：直接从头写
    }
    this.size = 0;
  }
}

function sizeOf(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}
