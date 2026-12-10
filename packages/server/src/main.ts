#!/usr/bin/env node
// crew-server 入口：
//   crew-server serve            连真实 herdr-core（hc connect）
//   crew-server serve --fake     用内存里的 FakeHerdr（界面开发、演示），数据在 <repo>/.crew/dev-fake，token 固定为 dev，端口 7430（7420 留给正式服务）
//   crew-server serve --log-file <path>   日志写进文件（按 10MB 轮转，保留 3 份），而不是 stdout
//   crew-server token reset      重新生成登录 token（Server 必须已停止）
//   crew-server service install|uninstall   macOS：装成 launchd 用户服务（登录后自启、崩溃自动重启）
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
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
import { RotatingLog } from './logfile.ts';
import { hashToken, newToken } from './util.ts';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
let logFile: RotatingLog | null = null;
const log = (msg: string) => {
  const line = `[${new Date().toISOString()}] ${msg}`;
  if (logFile) logFile.write(line);
  else console.log(line);
};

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

const SERVICE_LABEL = 'dev.crew.server';

function xml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** 生成并加载 launchd 配置。配置只写在本机 ~/Library/LaunchAgents，不进仓库。 */
async function serviceCmd(action: string | undefined): Promise<void> {
  if (process.platform !== 'darwin') {
    console.error('目前只支持 macOS（launchd）。Linux 上线时再加 systemd。');
    process.exit(2);
  }
  const plist = path.join(os.homedir(), 'Library/LaunchAgents', `${SERVICE_LABEL}.plist`);
  const domain = `gui/${process.getuid!()}`;
  const bootout = () => {
    try {
      execFileSync('launchctl', ['bootout', `${domain}/${SERVICE_LABEL}`], { stdio: 'ignore' });
    } catch {
      // 没加载过
    }
  };
  if (action === 'uninstall') {
    bootout();
    await fs.rm(plist, { force: true });
    console.log(`已卸载 ${SERVICE_LABEL}`);
    return;
  }
  if (action !== 'install') {
    console.error('用法：crew-server service install|uninstall');
    process.exit(2);
  }
  const home = crewHome();
  // hc 要在 PATH 里：取当前 PATH 里 hc 所在目录
  const hcDir = path.dirname(execFileSync('sh', ['-c', 'command -v hc'], { encoding: 'utf8' }).trim());
  const PATH = [hcDir, path.dirname(process.execPath), '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin']
    .filter((d, i, a) => a.indexOf(d) === i)
    .join(':');
  const args = [process.execPath, path.join(REPO, 'packages/server/src/main.ts'), 'serve', '--log-file', path.join(home, 'server.log')];
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join('\n')}
  </array>
  <key>WorkingDirectory</key><string>${xml(REPO)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xml(PATH)}</string>
    <key>CREW_HOME</key><string>${xml(home)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <!-- 只在异常退出时重启；正常停止（SIGTERM）不拉起 -->
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <!-- 正常日志在 --log-file；这里只接崩溃时的输出 -->
  <key>StandardOutPath</key><string>${xml(path.join(home, 'server.stdout.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(path.join(home, 'server.stderr.log'))}</string>
</dict>
</plist>
`;
  await fs.mkdir(path.dirname(plist), { recursive: true });
  await fs.writeFile(plist, content, { mode: 0o644 });
  bootout();
  execFileSync('launchctl', ['bootstrap', domain, plist], { stdio: 'inherit' });
  console.log(`已安装并启动 ${SERVICE_LABEL}（${plist}）`);
  console.log(`日志：${path.join(home, 'server.log')}；停止：crew-server service uninstall`);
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
    config.port = Number(process.env.CREW_PORT ?? 7430);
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
    await crew.createBot({
      id: 'coder',
      name: 'Coder',
      role: 'Codex 写代码',
      persona: '',
      agent: 'codex',
      machine: null,
      cwd: '/srv/demo',
      permissionMode: 'default',
    });
  }

  // 演示群：等两个预置 bot 握手完成（新版 brief）再建，不阻塞启动
  if (fake && crew.chats.rooms().length === 0) {
    void (async () => {
      for (let i = 0; i < 100; i++) {
        const ready = crew.listBots().filter((b) => b.roomsEnabled && (b.id === 'fixer' || b.id === 'reviewer'));
        if (ready.length === 2) {
          await crew.createRoom({ title: '演示群', goal: '演示群聊：@fixer 提方案，@reviewer 挑毛病', members: ['fixer', 'reviewer'] });
          log('已建演示群');
          return;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      log('预置 bot 不是新版本（重启它们后可以自己建群）');
    })().catch((e) => log(`建演示群失败：${String(e)}`));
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

process.on('uncaughtException', (e) => {
  log(`未捕获的异常，进程退出：${e.stack ?? String(e)}`);
  process.exit(1);
});
process.on('unhandledRejection', (e) => {
  log(`未处理的 Promise 拒绝，进程退出：${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  process.exit(1);
});

const [cmd, sub, ...rest] = process.argv.slice(2);
if (cmd === 'serve') {
  const args = [sub, ...rest];
  const i = args.indexOf('--log-file');
  if (i >= 0) {
    const file = args[i + 1];
    if (!file) {
      console.error('--log-file 后面要跟文件路径');
      process.exit(2);
    }
    logFile = new RotatingLog(path.resolve(file));
  }
  await serveCmd(args.includes('--fake'));
} else if (cmd === 'token' && sub === 'reset') {
  await tokenReset();
} else if (cmd === 'service') {
  await serviceCmd(sub);
} else if (cmd === 'config' && sub === 'public-url') {
  await setPublicUrl(rest[0]);
} else {
  console.error(
    '用法：crew-server serve [--fake] [--log-file <path>] | crew-server token reset | crew-server config public-url <url> | crew-server service install|uninstall',
  );
  process.exit(2);
}
