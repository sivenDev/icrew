#!/usr/bin/env node
// crew-server 入口：
//   crew-server serve            连真实 herdr-core（hc connect）
//   crew-server serve --fake     用内存里的 FakeHerdr（界面开发、演示），数据在 <repo>/.crew/dev-fake，token 固定为 dev
//   crew-server token reset      重新生成登录 token（Server 必须已停止）
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { crewScript } from '@crew/cli';
import { crewHome, loadOrInitConfig, Paths, saveConfig, Sessions } from './config.ts';
import { Crew } from './core/crew.ts';
import { FakeHerdr, FakeMachineOps, FAKE_REMOTE } from './herdr/fake.ts';
import { RealMachineOps } from './herdr/machine-ops.ts';
import { RealHerdr } from './herdr/real.ts';
import type { HerdrClient } from './herdr/types.ts';
import type { MachineOps } from './herdr/machine-ops.ts';
import { createApp } from './http/app.ts';
import { Hub } from './hub.ts';
import { hashToken, newToken } from './util.ts';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const log = (msg: string) => console.log(`[${new Date().toISOString()}] ${msg}`);

async function pidAlive(file: string): Promise<number | null> {
  try {
    const pid = Number((await fs.readFile(file, 'utf8')).trim());
    if (!pid) return null;
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

async function tokenReset(): Promise<void> {
  const paths = new Paths(crewHome());
  const pid = await pidAlive(paths.pidFile);
  if (pid) {
    console.error(`Crew Server 正在运行（pid ${pid}），先停掉它再重置 token。`);
    process.exit(1);
  }
  const { config } = await loadOrInitConfig(paths);
  const token = newToken();
  config.userTokenHash = hashToken(token);
  await saveConfig(paths, config);
  const sessions = new Sessions(paths);
  await sessions.clear();
  console.log(`新的登录链接：${new URL('/login', config.publicUrl).href}#token=${token}`);
  console.log('所有已登录的设备都需要重新登录。');
}

/** 设置对外地址（Origin 白名单、登录链接、cookie Secure 都以它为准）。首次运行时顺便生成 token 并打印登录链接。 */
async function setPublicUrl(raw: string | undefined): Promise<void> {
  let url: URL;
  try {
    url = new URL(raw ?? '');
  } catch {
    console.error('用法：crew-server config public-url https://<主机>.<tailnet>.ts.net');
    process.exit(2);
  }
  if (url.pathname !== '/' || url.search || url.hash) {
    console.error('publicUrl 只能是 origin（协议 + 主机 + 端口），不要带路径。');
    process.exit(2);
  }
  const paths = new Paths(crewHome());
  const { config, newUserToken } = await loadOrInitConfig(paths);
  config.publicUrl = url.origin;
  await saveConfig(paths, config);
  console.log(`publicUrl = ${config.publicUrl}${(await pidAlive(paths.pidFile)) ? '（Server 正在运行，重启后生效）' : ''}`);
  if (newUserToken) console.log(`首次初始化，登录链接（只显示这一次）：${config.publicUrl}/login#token=${newUserToken}`);
}

async function serveCmd(fake: boolean): Promise<void> {
  const home = fake ? (process.env.CREW_HOME ?? path.join(REPO, '.crew/dev-fake')) : crewHome();
  const paths = new Paths(home);
  const running = await pidAlive(paths.pidFile);
  if (running) {
    console.error(`已有 Crew Server 在用 ${home}（pid ${running}）。`);
    process.exit(1);
  }
  const { config, newUserToken } = await loadOrInitConfig(paths);
  if (fake) {
    config.userTokenHash = hashToken('dev');
    for (const o of ['http://localhost:5173', 'http://127.0.0.1:5173']) if (!config.devOrigins.includes(o)) config.devOrigins.push(o);
    config.publicUrl = `http://127.0.0.1:${config.port}`;
    await saveConfig(paths, config);
  }
  await fs.writeFile(paths.pidFile, String(process.pid));
  const sessions = new Sessions(paths);
  await sessions.load();
  const hub = new Hub();

  let hc: HerdrClient;
  let ops: MachineOps;
  let fakeHc: FakeHerdr | null = null;
  if (fake) {
    fakeHc = new FakeHerdr();
    hc = fakeHc;
    ops = new FakeMachineOps(fakeHc);
  } else {
    const real = new RealHerdr({ log });
    await real.connect();
    hc = real;
    ops = new RealMachineOps(real);
  }

  const crew = new Crew({
    paths,
    config,
    hc,
    ops,
    cliScript: crewScript(),
    emit: (e) => hub.emit(e),
    log,
    ...(fakeHc ? { fakeControl: (t: string, cmd: string) => fakeHc.control(t, cmd) } : {}),
  });
  if (fakeHc) fakeHc.onNotify = (botId, token) => crew.checkBotToken(botId, token) && crew.notify(botId);
  await crew.start();

  if (fake && crew.listBots().length === 0) {
    await crew.createBot({
      id: 'fixer',
      name: 'Fixer',
      role: '修 bug 的工程师',
      persona: '说话简短，先给结论',
      agent: 'claude',
      machine: null,
      cwd: '/srv/demo',
      permissionMode: 'default',
    });
    await crew.createBot({
      id: 'reviewer',
      name: 'Reviewer',
      role: '代码评审',
      persona: '',
      agent: 'claude',
      machine: FAKE_REMOTE,
      cwd: '/srv/demo',
      permissionMode: 'acceptEdits',
    });
  }

  const webDist = path.join(REPO, 'packages/web/dist');
  const app = createApp({ crew, hub, config, sessions, webDist, log });
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: config.port }, (info) => {
    log(`Crew Server 已启动：http://127.0.0.1:${info.port}（${fake ? 'FakeHerdr' : 'herdr-core'}，数据目录 ${home}）`);
    if (fake) log(`登录 token：dev（或打开 ${config.publicUrl}/login#token=dev）`);
    else if (newUserToken) log(`首次启动，登录链接（只显示这一次）：${new URL('/login', config.publicUrl).href}#token=${newUserToken}`);
  });

  const shutdown = async () => {
    log('正在停止……');
    hub.closeAll();
    server.close();
    await crew.close();
    await hc.close();
    await fs.rm(paths.pidFile, { force: true });
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

const [cmd, sub, ...rest] = process.argv.slice(2);
if (cmd === 'serve') {
  await serveCmd([sub, ...rest].includes('--fake'));
} else if (cmd === 'token' && sub === 'reset') {
  await tokenReset();
} else if (cmd === 'config' && sub === 'public-url') {
  await setPublicUrl(rest[0]);
} else {
  console.error('用法：crew-server serve [--fake] | crew-server token reset | crew-server config public-url <url>');
  process.exit(2);
}
