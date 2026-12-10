// P2b 真机冒烟：本机一个 Codex bot（沙箱模式）+ 一台 hc machine 上的 Claude bot。
// 验证：Codex 启动提示框、沙箱里 crew say、crew whoami、跨机器 crew message（转发回合 + 回复）、Codex 权限卡片（拒绝并说明）。
// 用法：node scripts/real-smoke-p2b.ts [machine]     （默认 agent103）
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
const PORT = 7498;
const CX = 'test-codex';
const CL = 'test-claude';
const t0 = Date.now();
const log = (m: string) => console.log(`+${((Date.now() - t0) / 1000).toFixed(1)}s ${m}`);

const home = mkdtempSync(path.join(tmpdir(), 'crew-real-smoke-p2b-'));
const paths = new Paths(home);
const { config } = await loadOrInitConfig(paths);
config.port = PORT;
config.publicUrl = `http://127.0.0.1:${PORT}`; // 远程 bot 和 Codex 沙箱（无网络）都只能靠拉取兜底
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
const cards: Approval[] = [];
function onEvent(e: ServerEvent): void {
  hub.emit(e);
  if (e.type === 'message.upsert' && e.message.rev === e.message.seq + 0 && e.message.from.kind !== 'user') {
    const relay = e.message.relay ? `（来自 ${e.message.relay.from}，第 ${e.message.relay.hop} 跳）` : '';
    log(`[${e.message.chatId}] ${e.message.from.kind}${relay}: ${e.message.text.slice(0, 160).replace(/\n/g, ' ⏎ ')}`);
  }
  if (e.type === 'bot.upsert') log(`[${e.bot.id}] state=${e.bot.status.state}${e.bot.status.msg ? ` msg=${e.bot.status.msg}` : ''}`);
  if (e.type === 'approval.upsert' && e.approval.state === 'pending' && !handled.has(e.approval.id)) {
    handled.add(e.approval.id);
    cards.push(e.approval);
    void autoApprove(e.approval);
  }
}

/** 代替用户：批准启动时的信任/跳过更新、crew 自己的命令；其它一律选「No」并附说明。 */
async function autoApprove(a: Approval): Promise<void> {
  writeFileSync(path.join(home, `screen-${a.kind}-${a.botId}-${Date.now()}.txt`), a.screen);
  log(
    `审批卡片 ${a.kind}「${a.title}」source=${a.source ?? '-'} command=${JSON.stringify(a.command ?? '').slice(0, 120)} reason=${JSON.stringify(a.explanation ?? '').slice(0, 80)} options=${a.options.map((o) => o.label).join(' | ')}`,
  );
  let opt = a.options.find((o) => /trust this folder|^yes, continue|^trust|^skip$/i.test(o.label));
  if (!opt && /\.crew\/bin\/crew (say|pass|need|message|whoami)/.test(a.command ?? '')) opt = a.options.find((o) => /^yes(, proceed)?$/i.test(o.label));
  let note: string | undefined;
  if (!opt) {
    opt = a.options.find((o) => o.allowsNote) ?? a.options.find((o) => /^no/i.test(o.label));
    if (opt?.allowsNote) note = '冒烟测试：不允许这个命令。用 crew say 回复「已拒绝」后结束。';
  }
  if (!opt) return log('没有可选的选项，跳过');
  const r = await crew.resolveApproval(a.id, opt.id, note).catch((err) => ({ state: `error ${String(err)}` }));
  log(`→ 选择「${opt.label}」${note ? '（附说明）' : ''}：${r.state}`);
}

async function until(what: string, fn: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`等待超时：${what}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

const dm = (id: string) => crew.chats.page(`dm-${id}`, undefined, 200).messages;
const said = (id: string) => dm(id).filter((m) => m.from.kind === 'bot' && m.from.id === id);
const idle = (id: string) => ['idle', 'done'].includes(crew.getBot(id).status.state);
let ok = false;
try {
  await crew.start();
  const localDir = path.join(tmpdir(), `crew-test-codex-${process.pid}`);
  mkdirSync(localDir, { recursive: true });
  const remoteDir = `/tmp/crew-test-claude-${process.pid}`;
  await hc.exec(remote, ['mkdir', '-p', remoteDir]);

  await crew.createBot({ id: CX, name: 'CodexTest', role: '冒烟测试', persona: '', agent: 'codex', machine: null, cwd: localDir, permissionMode: 'default' });
  await crew.createBot({
    id: CL,
    name: 'ClaudeTest',
    role: '冒烟测试',
    persona: '',
    agent: 'claude',
    machine: remote,
    cwd: remoteDir,
    permissionMode: 'default',
  });
  for (const id of [CX, CL]) await until(`${id} 就绪`, () => idle(id) && dm(id).some((m) => m.text.includes('已就绪')), 240_000);
  log('✅ 两个 bot 就绪');

  // 1. Codex 沙箱里 crew say
  await crew.sendUserMessage(`dm-${CX}`, '冒烟测试：请用 crew say 回复一句「pong」，然后什么都不要做。', 'p2b-1');
  await until('Codex 回复 pong', () => said(CX).some((m) => /pong/i.test(m.text)), 240_000);
  log('✅ Codex 沙箱里 crew say 成功');
  await until(`${CX} 空闲`, () => idle(CX), 120_000);

  // 2. crew whoami
  await crew.sendUserMessage(`dm-${CX}`, '冒烟测试：执行 crew whoami，把输出里「bot id」那一行原样用 crew say 发给我，然后结束。', 'p2b-2');
  await until('whoami 内容', () => said(CX).some((m) => m.text.includes(`bot id：${CX}`)), 240_000);
  log('✅ crew whoami');
  await until(`${CX} 空闲`, () => idle(CX), 120_000);

  // 3. 跨机器 crew message：Codex → Claude（第 1 跳），Claude 可以回复一次（第 2 跳）
  await crew.sendUserMessage(
    `dm-${CX}`,
    `冒烟测试：用 crew message ${CL} 发一句「你好，我是 CodexTest，请用 crew message 回我一句 ack」，发完就结束，不要做其他事。`,
    'p2b-3',
  );
  await until('Claude 的 DM 收到 bot 消息', () => dm(CL).some((m) => m.relay?.from === CX), 240_000);
  const relayed = dm(CL).find((m) => m.relay?.from === CX)!;
  log(`✅ 转发入库：hop=${relayed.relay!.hop}`);
  await until('Claude 回复到 Codex 的 DM（第 2 跳）', () => dm(CX).some((m) => m.relay?.from === CL), 300_000);
  log(`✅ 回复：hop=${dm(CX).find((m) => m.relay?.from === CL)!.relay!.hop}`);
  await until('转发回合全部收尾', () => crew.relays.active().length === 0, 300_000);
  if (crew.chats.message(`dm-${CL}`, relayed.id)?.delivery !== 'delivered') throw new Error('转发消息不是 delivered');
  log('✅ 转发回合收尾（标记清空、账本 done）');
  for (const id of [CX, CL]) await until(`${id} 空闲`, () => idle(id), 180_000);

  // 4. Codex 权限卡片：沙箱没网络 → 申请提权 → 拒绝并说明
  const before = cards.length;
  await crew.sendUserMessage(
    `dm-${CX}`,
    '冒烟测试：运行 `curl -sI https://example.com | head -1`。如果被沙箱拦住就申请提权（需要网络）。拿到结果后用 crew say 告诉我。',
    'p2b-4',
  );
  await until('Codex 权限卡片', () => cards.slice(before).some((c) => c.botId === CX && c.kind === 'permission'), 300_000);
  const card = cards.slice(before).find((c) => c.botId === CX && c.kind === 'permission')!;
  if (card.title !== '运行命令' || !card.command) throw new Error(`Codex 权限卡片解析不对：${JSON.stringify({ title: card.title, command: card.command })}`);
  log('✅ Codex 权限卡片解析正确');
  await until('拒绝后 Codex 回复', () => said(CX).some((m) => /已拒绝|拒绝/.test(m.text)), 300_000);
  log('✅ 拒绝并说明送达');
  ok = true;
} catch (e) {
  log(`❌ ${String(e)}`);
  for (const id of [CX, CL]) {
    const s = await crew.screen(id, 40).catch(() => null);
    if (s) log(`--- ${id} 屏幕 ---\n${s.text.split('\n').slice(-25).join('\n')}`);
  }
} finally {
  for (const id of [CX, CL]) await crew.deleteBot(id).catch((e) => log(`删除 ${id} 失败：${String(e)}`));
  await crew.close();
  server.close();
  await hc.close();
  log(`结束（数据目录 ${home}）`);
  process.exit(ok ? 0 : 1);
}
