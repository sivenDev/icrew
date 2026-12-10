// 真机冒烟：用真实 herdr-core 起两个测试 bot（本机 + 一台 hc machine），各问一句，等 crew say 回来；
// 再建一个群跑一次讨论（两人各说一句）、一张决策卡片（回答后提问者接着说），然后删除清理。
// 用法：node scripts/real-smoke.ts [machine]     （默认 agent103）
// 只起 crew-test-* 终端，用临时 CREW_HOME，结束时删除 bot（kill + rm 终端、清 outbox）。
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { crewScript } from '@crew/cli';
import type { Approval, ServerEvent } from '@crew/shared';
import { loadOrInitConfig, Paths, saveConfig, Sessions } from '../src/config.ts';
import { Crew } from '../src/core/crew.ts';
import { RealMachineOps } from '../src/herdr/machine-ops.ts';
import { RealHerdr } from '../src/herdr/real.ts';
import { createApp } from '../src/http/app.ts';
import { Hub } from '../src/hub.ts';

const remote = process.argv[2] ?? 'agent103';
const PORT = 7499;
const MODE = (process.env.MODE ?? 'default') as 'default' | 'acceptEdits' | 'bypass';
const t0 = Date.now();
const log = (m: string) => console.log(`+${((Date.now() - t0) / 1000).toFixed(1)}s ${m}`);

const home = mkdtempSync(path.join(tmpdir(), 'crew-real-smoke-'));
const paths = new Paths(home);
const { config } = await loadOrInitConfig(paths);
config.port = PORT;
config.publicUrl = `http://127.0.0.1:${PORT}`; // agent103 访问不到 → 远程 bot 只能靠拉取兜底
await saveConfig(paths, config);

const hc = new RealHerdr({ log: (m) => log(`[hc] ${m}`) });
await hc.connect();
const ops = new RealMachineOps(hc);
const hub = new Hub();
const crew = new Crew({ paths, config, hc, ops, cliScript: crewScript(), emit: (e) => onEvent(e), log: (m) => log(`[crew] ${m}`) });
const sessions = new Sessions(paths);
await sessions.load();
const server = serve({ fetch: createApp({ crew, hub, config, sessions }).fetch, hostname: '127.0.0.1', port: PORT });

const handled = new Set<string>();
function onEvent(e: ServerEvent): void {
  hub.emit(e);
  if (e.type === 'message.upsert' && e.message.rev === e.message.seq + 0 && e.message.from.kind !== 'user') {
    log(`[${e.message.chatId}] ${e.message.from.kind}: ${e.message.text.slice(0, 120).replace(/\n/g, ' ⏎ ')}`);
  }
  if (e.type === 'bot.upsert') log(`[${e.bot.id}] state=${e.bot.status.state}${e.bot.status.msg ? ` msg=${e.bot.status.msg}` : ''}`);
  if (e.type === 'approval.upsert' && e.approval.state === 'pending' && !handled.has(e.approval.id)) {
    handled.add(e.approval.id);
    void autoApprove(e.approval);
  }
}

/** 测试脚本代替用户：只批准目录信任、以及 crew say 本身；其它一律拒绝。 */
async function autoApprove(a: Approval): Promise<void> {
  const name = `${a.kind}-${a.botId}-${Date.now()}.txt`;
  writeFileSync(path.join(home, `screen-${name}`), a.screen); // 想收作 fixture 时从数据目录拷进 test/fixtures/blocked/
  log(
    `审批卡片 ${a.kind}「${a.title}」source=${a.source ?? '-'} command=${JSON.stringify(a.command ?? '').slice(0, 100)} options=${a.options.map((o) => o.label).join(' | ')}（屏幕已存到数据目录）`,
  );
  let opt = a.options.find((o) => /trust this folder/i.test(o.label));
  if (!opt && /\.crew\/bin\/crew (say|pass|need) /.test(a.command ?? '')) opt = a.options.find((o) => o.label === 'Yes');
  if (!opt) opt = a.options.find((o) => o.allowsNote) ?? a.options.find((o) => /^no/i.test(o.label));
  if (!opt) return log('没有可选的选项，跳过');
  const r = await crew.resolveApproval(a.id, opt.id, undefined).catch((err) => ({ state: `error ${String(err)}` }));
  log(`→ 选择「${opt.label}」：${r.state}`);
}

async function until(what: string, fn: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`等待超时：${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

const botReplies = (id: string) => crew.chats.page(`dm-${id}`, undefined, 100).messages.filter((m) => m.from.kind === 'bot');
let ok = false;
try {
  await crew.start();
  // 新目录 → 会出现目录信任框
  const localDir = path.join(tmpdir(), `crew-test-local-${process.pid}`);
  mkdirSync(localDir, { recursive: true });
  const remoteDir = `/tmp/crew-test-remote-${process.pid}`;
  await hc.exec(remote, ['mkdir', '-p', remoteDir]);

  await crew.createBot({
    id: 'test-local',
    name: 'LocalTest',
    role: '冒烟测试',
    persona: '',
    agent: 'claude',
    machine: null,
    cwd: localDir,
    permissionMode: MODE,
  });
  await crew.createBot({
    id: 'test-remote',
    name: 'RemoteTest',
    role: '冒烟测试',
    persona: '',
    agent: 'claude',
    machine: remote,
    cwd: remoteDir,
    permissionMode: MODE,
  });

  for (const id of ['test-local', 'test-remote']) {
    await until(
      `${id} 就绪`,
      () =>
        ['idle', 'done'].includes(crew.getBot(id).status.state) && crew.chats.page(`dm-${id}`, undefined, 50).messages.some((m) => m.text.includes('已就绪')),
      180_000,
    );
    await crew.sendUserMessage(`dm-${id}`, '冒烟测试：请用 crew say 回复一句「pong」，然后什么都不要做。', `smoke-${id}`);
  }
  for (const id of ['test-local', 'test-remote']) {
    await until(`${id} 回复 pong`, () => botReplies(id).some((m) => /pong/i.test(m.text)), 180_000);
    log(
      `✅ ${id} 收到回复：${botReplies(id)
        .map((m) => m.text)
        .join(' / ')}`,
    );
  }

  // 第二条 DM：回合结束后 status 常变成 null，投递不能卡住
  for (const id of ['test-local', 'test-remote'])
    await crew.sendUserMessage(`dm-${id}`, '冒烟测试第二条：请用 crew say 回复一句「pong2」，然后什么都不要做。', `smoke2-${id}`);
  for (const id of ['test-local', 'test-remote']) await until(`${id} 回复 pong2`, () => botReplies(id).some((m) => /pong2/i.test(m.text)), 180_000);
  log('✅ 第二条 DM 也收到回复');
  // 等这一轮彻底结束：否则群讨论开始时它还算「忙」，会被跳过到第 2 轮（这是规格行为，但冒烟要验证 @ 顺序）
  for (const id of ['test-local', 'test-remote']) await until(`${id} 空闲`, () => ['idle', 'done'].includes(crew.getBot(id).status.state), 120_000);

  // ---- 群聊 ----
  const room = await crew.createRoom({ title: '冒烟测试群', goal: '验证群聊轮流发言', members: ['test-local', 'test-remote'] });
  const roomMsgs = () => crew.chats.page(room.id, undefined, 200).messages;
  const roomIdle = () => (crew.chats.get(room.id) as { cycle: unknown }).cycle === null;
  await crew.sendUserMessage(
    room.id,
    '冒烟测试：@test-local 用 crew say 在群里说一句「A」，@test-remote 再用 crew say 在群里说一句「B」。只说这一句，不要做其他事。',
    'smoke-room-1',
  );
  await until('群里两人各说一句', () => roomIdle() && roomMsgs().some((m) => m.text.startsWith('讨论结束')), 300_000);
  const said = roomMsgs().filter((m) => m.from.kind === 'bot');
  log(`群消息：${said.map((m) => `${m.from.id}(${m.turn?.current ? '本回合' : '迟到'})：${m.text}`).join(' / ')}`);
  if (said.length < 2 || said[0]!.from.id !== 'test-local' || !said.some((m) => m.from.id === 'test-remote')) throw new Error('群里发言顺序或人数不对');
  log('✅ 群聊轮流发言');

  await crew.sendUserMessage(
    room.id,
    '冒烟测试：@test-local 用 crew need 在群里发一张决策卡片，问题「选哪个」，选项「甲」和「乙」，发完就结束本次处理。等用户回答后再轮到你时，用 crew say 在群里说一句「选了 <用户的选择>」。',
    'smoke-room-2',
  );
  await until('决策卡片', () => roomMsgs().some((m) => m.type === 'need'), 300_000);
  const need = roomMsgs().find((m) => m.type === 'need')!;
  log(`决策卡片：${need.need?.question} [${need.need?.options.join(' | ')}]`);
  await until('讨论因决策卡片结束', roomIdle, 300_000);
  const ans = await crew.answerNeed(room.id, need.id, { option: need.need!.options.at(-1)!, clientId: 'smoke-ans' });
  await until('提问者收到回答后发言', () => roomMsgs().some((m) => m.from.id === 'test-local' && m.seq > ans.answer.seq && m.type === 'text'), 300_000);
  log(`✅ 决策卡片：回答后 test-local 说「${roomMsgs().find((m) => m.from.id === 'test-local' && m.seq > ans.answer.seq)!.text}」`);
  await until('讨论结束', roomIdle, 300_000);
  await crew.deleteRoom(room.id);
  ok = true;
} catch (e) {
  log(`❌ ${String(e)}`);
  for (const id of ['test-local', 'test-remote']) {
    const s = await crew.screen(id, 40).catch(() => null);
    if (s) log(`--- ${id} 屏幕 ---\n${s.text.split('\n').slice(-25).join('\n')}`);
  }
} finally {
  for (const id of ['test-local', 'test-remote']) await crew.deleteBot(id).catch((e) => log(`删除 ${id} 失败：${String(e)}`));
  await crew.close();
  server.close();
  await hc.close();
  log(`结束（数据目录 ${home}）`);
  process.exit(ok ? 0 : 1);
}
