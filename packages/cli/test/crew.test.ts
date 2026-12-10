import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CREW_SH_PATH } from '../index.js';

const ID_RE = /^[0-9]{8}T[0-9]{6}\.[0-9]{9}Z-[0-9a-f]{16}\.msg$/;
const SHELLS = ['/bin/sh', '/bin/dash'].filter((s) => existsSync(s));

function run(shell: string, args: string[], env: Record<string, string>, stdin?: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const p = spawn(shell, [CREW_SH_PATH, ...args], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env } });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('close', (code) => resolve({ code, stdout, stderr }));
    p.stdin.on('error', () => {}); // 脚本读够上限就不再读（超长测试），剩下的写入会 EPIPE
    p.stdin.end(stdin ?? '');
  });
}

let server: Server;
let url = '';
const notifies: { auth: string | undefined; path: string | undefined }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    notifies.push({ auth: req.headers.authorization, path: req.url });
    res.statusCode = 204;
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const a = server.address();
  url = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
});
afterAll(() => server.close());

describe.each(SHELLS)('crew say（%s）', (shell) => {
  const mkHome = () => mkdtempSync(path.join(tmpdir(), 'crew-cli-'));
  const outbox = (home: string) => path.join(home, '.crew/outbox/fixer');

  it('stdin 超长：拒绝，不留文件', async () => {
    const home = mkHome();
    const r = await run(shell, ['say', 'dm-fixer', '-'], { HOME: home, CREW_BOT: 'fixer' }, 'x'.repeat(3 * 262144));
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/超过上限/);
    expect(readdirSync(outbox(home))).toEqual([]);
    rmSync(home, { recursive: true });
  });

  it('CREW_BOT 格式不对：拒绝', async () => {
    const home = mkHome();
    for (const bot of ['-x', 'a'.repeat(28), 'A']) {
      const r = await run(shell, ['say', 'dm-fixer', 'hi'], { HOME: home, CREW_BOT: bot });
      expect(r.code, bot).not.toBe(0);
    }
    rmSync(home, { recursive: true });
  });

  it('写进 outbox：文件名格式、头部、正文原样（含反斜杠、-n、结尾换行、中文）', async () => {
    const home = mkHome();
    const text = '-n 第一行\\n不是换行\n"引号" $HOME `x`\n\n结尾两个换行\n\n';
    const r = await run(shell, ['say', 'dm-fixer', text], { HOME: home, CREW_BOT: 'fixer' });
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/已保存 .*不要重发/);
    const files = readdirSync(outbox(home));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(ID_RE);
    const content = readFileSync(path.join(outbox(home), files[0]!), 'utf8');
    const [head, ...rest] = content.split('\n\n');
    expect(head).toMatch(/^chat: dm-fixer\nts: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(rest.join('\n\n')).toBe(text);
    expect(statSync(outbox(home)).mode & 0o777).toBe(0o700);
    rmSync(home, { recursive: true });
  });

  it('stdin 模式', async () => {
    const home = mkHome();
    const text = '## 报告\n\n- a\n- b\n';
    const r = await run(shell, ['say', 'dm-fixer', '-'], { HOME: home, CREW_BOT: 'fixer' }, text);
    expect(r.code).toBe(0);
    const f = readdirSync(outbox(home))[0]!;
    expect(readFileSync(path.join(outbox(home), f), 'utf8').endsWith('\n\n' + text)).toBe(true);
    rmSync(home, { recursive: true });
  });

  it('连发多条：文件名严格递增', async () => {
    const home = mkHome();
    for (let i = 0; i < 5; i++) await run(shell, ['say', 'dm-fixer', `m${i}`], { HOME: home, CREW_BOT: 'fixer' });
    const files = readdirSync(outbox(home)).sort();
    const bodies = files.map((f) =>
      readFileSync(path.join(outbox(home), f), 'utf8')
        .split('\n\n')
        .slice(1)
        .join('\n\n'),
    );
    expect(bodies).toEqual(['m0', 'm1', 'm2', 'm3', 'm4']);
    rmSync(home, { recursive: true });
  });

  it('校验失败非零退出，且不留临时文件', async () => {
    const home = mkHome();
    expect((await run(shell, ['say', 'dm-fixer', ''], { HOME: home, CREW_BOT: 'fixer' })).code).toBe(2);
    expect((await run(shell, ['say', 'bad chat', 'x'], { HOME: home, CREW_BOT: 'fixer' })).code).toBe(2);
    expect((await run(shell, ['say', 'dm-fixer', 'x'], { HOME: home })).code).toBe(2);
    expect((await run(shell, ['say', 'dm-fixer', 'x'], { HOME: home, CREW_BOT: '../x' })).code).toBe(2);
    expect((await run(shell, ['say', 'dm-fixer', '-'], { HOME: home, CREW_BOT: 'fixer' }, 'x'.repeat(262145))).code).toBe(2);
    const dir = outbox(home);
    expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
    rmSync(home, { recursive: true });
  });

  it('有 CREW_URL 时提醒 Server，token 走请求头；Server 不通也照样成功', async () => {
    const home = mkHome();
    notifies.length = 0;
    const ok = await run(shell, ['say', 'dm-fixer', 'hi'], { HOME: home, CREW_BOT: 'fixer', CREW_URL: url, CREW_TOKEN: 'tok123' });
    expect(ok.code).toBe(0);
    for (let i = 0; i < 50 && notifies.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
    expect(notifies).toEqual([{ auth: 'Bearer tok123', path: '/bot/notify' }]);
    const down = await run(shell, ['say', 'dm-fixer', 'hi2'], { HOME: home, CREW_BOT: 'fixer', CREW_URL: 'http://127.0.0.1:9', CREW_TOKEN: 't' });
    expect(down.code).toBe(0);
    expect(readdirSync(outbox(home))).toHaveLength(2);
    rmSync(home, { recursive: true });
  });
});
