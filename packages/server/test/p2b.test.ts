// P2b：Codex bot、crew message 转发回合、whoami、搜索（docs/design.md 11）
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServerEvent } from '@crew/shared';
import { loadOrInitConfig, Paths } from '../src/config.ts';
import { Crew, snippet } from '../src/core/crew.ts';
import { agentArgv } from '../src/core/prompts.ts';
import { FAKE_REMOTE, FakeHerdr, FakeMachineOps } from '../src/herdr/fake.ts';

interface Env {
  home: string;
  crew: Crew;
  hc: FakeHerdr;
  ops: FakeMachineOps;
  events: ServerEvent[];
}
const envs: Env[] = [];

async function setup(opts: { home?: string; hc?: FakeHerdr; timings?: Record<string, number> } = {}): Promise<Env> {
  const home = opts.home ?? mkdtempSync(path.join(tmpdir(), 'crew-p2b-'));
  const paths = new Paths(home);
  const { config } = await loadOrInitConfig(paths);
  const hc = opts.hc ?? new FakeHerdr({ workMs: 40, bootMs: 10 });
  const ops = new FakeMachineOps(hc);
  const events: ServerEvent[] = [];
  const crew = new Crew({
    paths,
    config,
    hc,
    ops,
    cliScript: '#!/bin/sh\n',
    emit: (e) => events.push(e),
    fakeControl: (t, c) => hc.control(t, c),
    timings: {
      handshakeMs: 3000,
      probeMs: 20,
      machinePollMs: 30,
      sweepMs: 60_000,
      workingPullMs: 50,
      pullSoftDeadlineMs: 2000,
      relayRetryMs: 50,
      ...opts.timings,
    },
  });
  hc.onNotify = (botId, token) => crew.checkBotToken(botId, token) && crew.notify(botId);
  await crew.start();
  const env = { home, crew, hc, ops, events };
  envs.push(env);
  return env;
}

afterEach(async () => {
  for (const e of envs.splice(0)) {
    await e.crew.close();
    await e.hc.close();
    rmSync(e.home, { recursive: true, force: true });
  }
});

async function until<T>(fn: () => T | Promise<T>, ms = 4000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`等待超时：${fn.toString().slice(0, 160)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const botMsgIdNow = () => `${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}.000000000Z-${Math.random().toString(16).slice(2, 10).padEnd(16, '0')}`;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const msgs = (e: Env, chat: string) => e.crew.chats.page(chat, undefined, 500).messages;
const texts = (e: Env, chat: string) => msgs(e, chat).map((m) => `${m.from.kind}:${m.text}`);
const newBot = (e: Env, id: string, extra: Partial<{ machine: string | null; agent: 'claude' | 'codex'; name: string }> = {}) =>
  e.crew.createBot({
    id,
    name: extra.name ?? id.toUpperCase(),
    role: '测试',
    persona: '',
    agent: extra.agent ?? 'claude',
    machine: extra.machine ?? null,
    cwd: '/srv/x',
    permissionMode: 'default',
  });
const ready = (e: Env, id: string) => until(() => ['done', 'idle'].includes(e.crew.getBot(id).status.state) && e.crew.getBot(id).terminal);
const term = (e: Env, id: string) => e.crew.getBot(id).terminal!;
const marker = (e: Env, id: string, machine: string | null = null) => e.hc.fsOf(machine).get(`/home/fake/.crew/turn/${id}`) ?? '';
const relayIdle = (e: Env) => until(() => e.crew.relays.active().length === 0);

async function two(e: Env, bMachine: string | null = null, bAgent: 'claude' | 'codex' = 'claude') {
  await newBot(e, 'a');
  await newBot(e, 'b', { machine: bMachine, agent: bAgent });
  await ready(e, 'a');
  await ready(e, 'b');
}

describe('crew message：转发回合', () => {
  it('a → b → a：进目标 DM、独占投递、回复带 relay 头算第 2 跳；结束后标记清空、账本 done', async () => {
    const e = await setup();
    await two(e);
    e.hc.botMessage(term(e, 'a'), 'b', '帮我看看 docs/plan.md');
    const inB = await until(() => msgs(e, 'dm-b').find((m) => m.relay));
    expect(inB).toMatchObject({ from: { kind: 'bot', id: 'a' }, trust: 'bot', relay: { from: 'a', hop: 1 }, text: '帮我看看 docs/plan.md' });
    await until(() => e.hc.sent.some((s) => s.text.startsWith('<crew-relay chat="dm-b" from="bot:a" hop="1"')));
    const prompt = e.hc.sent.find((s) => s.text.startsWith('<crew-relay chat="dm-b"'))!.text;
    expect(prompt).toContain('crew message a');
    // b 的回复：第 2 跳，a 收到后只能 crew say
    const inA = await until(() => msgs(e, 'dm-a').find((m) => m.relay));
    expect(inA.relay).toEqual({ from: 'b', hop: 2 });
    await until(() => e.hc.sent.some((s) => s.text.startsWith('<crew-relay chat="dm-a" from="bot:b" hop="2"')));
    expect(e.hc.sent.find((s) => s.text.startsWith('<crew-relay chat="dm-a"'))!.text).toContain('不要再执行 crew message');
    await until(() => texts(e, 'dm-a').includes('bot:（fake）b 找我：已处理'));
    await relayIdle(e);
    expect(marker(e, 'a').trim()).toBe('');
    expect(marker(e, 'b').trim()).toBe('');
    expect(e.crew.chats.message('dm-b', inB.id)!.delivery).toBe('delivered');
    expect(e.crew.getBot('a').relayEnabled).toBe(true);
  });

  it('跳数：第 3 跳被拒；在途省略 relay 头也降不下来；伪造的 relay 头被拒', async () => {
    const e = await setup();
    await two(e);
    // b 处理第 1 跳时发一条不带 relay 头的 message（绕过标记）→ 仍算第 2 跳
    // a 处理第 2 跳时再回一条 → 第 3 跳，拒绝
    e.hc.onRelay = ({ bot, from }) => (bot === 'b' ? [{ raw: `chat: dm-${from}\ntype: message\n\n绕过标记` }] : [{ message: { to: from, text: '第三跳' } }]);
    e.hc.botMessage(term(e, 'a'), 'b', 'ping');
    const back = await until(() => msgs(e, 'dm-a').find((m) => m.relay));
    expect(back.relay!.hop).toBe(2);
    await until(() => texts(e, 'dm-a').some((t) => t.includes('发给 b 的消息没有送出') && t.includes('最多 2 次')));
    await relayIdle(e);
    expect(msgs(e, 'dm-b').filter((m) => m.relay)).toHaveLength(1);
    // 伪造
    e.hc.fsOf(null).set(`/home/fake/.crew/outbox/a/${botMsgIdNow()}.msg`, `chat: dm-b\ntype: message\nrelay: r_forged\n\n伪造`);
    e.crew.notify('a');
    await until(() => texts(e, 'dm-a').some((t) => t.includes('转发标记无效')));
    expect(msgs(e, 'dm-b').filter((m) => m.relay)).toHaveLength(1);
  });

  it('校验：发给自己、不存在的 bot、旧版本的 bot 都拒绝，提示在发送者的 DM', async () => {
    const e = await setup();
    await two(e);
    e.hc.botMessage(term(e, 'a'), 'a', 'x');
    await until(() => texts(e, 'dm-a').some((t) => t.includes('不能发给自己')));
    e.hc.botMessage(term(e, 'a'), 'nobody', 'x');
    await until(() => texts(e, 'dm-a').some((t) => t.includes('没有 bot nobody')));
    await e.crew.bots.update('b', { briefVersion: 2 });
    e.hc.botMessage(term(e, 'a'), 'b', 'x');
    await until(() => texts(e, 'dm-a').some((t) => t.includes('旧版本启动的')));
    expect(msgs(e, 'dm-b').filter((m) => m.relay)).toHaveLength(0);
    expect(e.crew.getBot('b').roomsEnabled).toBe(true);
    expect(e.crew.getBot('b').relayEnabled).toBe(false);
  });

  it('限流：60 分钟内第 21 条被拒；重读已入库的文件走去重不计数', async () => {
    const e = await setup();
    await two(e);
    e.hc.onRelay = () => [];
    for (let i = 0; i < 21; i++) {
      e.hc.control(term(e, 'a'), 'nonotify');
      e.hc.botMessage(term(e, 'a'), 'b', `m${i}`);
    }
    e.crew.notify('a');
    await until(() => texts(e, 'dm-a').some((t) => t.includes('最近 60 分钟已经发了 20 条')));
    expect(msgs(e, 'dm-b').filter((m) => m.relay)).toHaveLength(20);
    await relayIdle(e);
  });

  it('转发回合独占：期间用户 DM 排队，审批、执行结束、收尾后才投递', async () => {
    const e = await setup();
    await two(e);
    e.hc.onRelay = ({ bot }) => (bot === 'b' ? [{ block: true }] : []);
    e.hc.botMessage(term(e, 'a'), 'b', '需要审批的活');
    const a = await until(() => e.crew.approvals.list()[0]);
    expect(marker(e, 'b')).toMatch(/^relay r/);
    const u = await e.crew.sendUserMessage('dm-b', '用户插队', 'c1');
    await wait(150);
    expect(e.crew.chats.message('dm-b', u.message.id)!.delivery).toBe('queued');
    expect(e.hc.sent.some((s) => s.text.includes('用户插队'))).toBe(false);
    await e.crew.resolveApproval(a.id, 'o1', undefined);
    await until(() => texts(e, 'dm-b').includes('bot:收到：用户插队'));
    expect(e.crew.relays.active()).toHaveLength(0);
  });

  it('机器断线不算结束：保持独占和 active；重连后执行结束再收尾', async () => {
    const e = await setup();
    await two(e, FAKE_REMOTE);
    e.hc.onRelay = ({ bot }) => (bot === 'b' ? [{ block: true }] : []);
    e.hc.botMessage(term(e, 'a'), 'b', '远端的活');
    const a = await until(() => e.crew.approvals.list()[0]);
    e.hc.setOnline(FAKE_REMOTE, false);
    await until(() => e.crew.getBot('b').status.machineOnline === false);
    await wait(200);
    expect(e.crew.relays.activeFor('b')).not.toBeNull();
    const u = await e.crew.sendUserMessage('dm-b', '断线时发的', 'c1');
    e.hc.setOnline(FAKE_REMOTE, true);
    await until(() => e.crew.getBot('b').status.machineOnline);
    await wait(100);
    expect(e.crew.relays.activeFor('b')).not.toBeNull();
    expect(e.crew.chats.message('dm-b', u.message.id)!.delivery).toBe('queued');
    await e.crew.resolveApproval(a.id, 'o1', undefined);
    await until(() => texts(e, 'dm-b').includes('bot:收到：断线时发的'));
    expect(marker(e, 'b', FAKE_REMOTE).trim()).toBe('');
  });

  it('Server 重启：恢复进行中的转发回合（独占 + 等结束 + 收尾），期间用户 DM 不插队', async () => {
    const hc = new FakeHerdr({ workMs: 40, bootMs: 10 });
    const e1 = await setup({ hc });
    await two(e1);
    hc.onRelay = ({ bot }) => (bot === 'b' ? [{ block: true }] : []);
    hc.botMessage(term(e1, 'a'), 'b', '重启前的活');
    await until(() => e1.crew.approvals.list()[0]);
    const relayId = e1.crew.relays.activeFor('b')!.relayId;
    await e1.crew.close();
    envs.splice(envs.indexOf(e1), 1);
    const e2 = await setup({ home: e1.home, hc });
    expect(e2.crew.relays.activeFor('b')?.relayId).toBe(relayId);
    const a = await until(() => e2.crew.approvals.list()[0]);
    const u = await e2.crew.sendUserMessage('dm-b', '重启后', 'c1');
    await wait(150);
    expect(e2.crew.chats.message('dm-b', u.message.id)!.delivery).toBe('queued');
    await e2.crew.resolveApproval(a.id, 'o1', undefined);
    await until(() => texts(e2, 'dm-b').includes('bot:收到：重启后'));
    expect(e2.crew.relays.turn(relayId)!.state).toBe('done');
    expect(marker(e2, 'b').trim()).toBe('');
  });

  it('重启时终端已经没了：直接收尾；会话里有、账本里没有的接收记录被补上', async () => {
    const hc = new FakeHerdr({ workMs: 40, bootMs: 10 });
    const e1 = await setup({ hc });
    await two(e1);
    hc.onRelay = ({ bot }) => (bot === 'b' ? [{ block: true }] : []);
    hc.botMessage(term(e1, 'a'), 'b', '活');
    await until(() => e1.crew.approvals.list()[0]);
    // 模拟崩溃在两次 fsync 之间：会话里有消息、账本里没有接收记录
    await e1.crew.chats.appendRelay('dm-b', 'a', '20990101T000000.000000000Z-0000000000000001', undefined, '孤儿', 1, async () => {});
    const bTerm = term(e1, 'b');
    await e1.crew.close();
    envs.splice(envs.indexOf(e1), 1);
    await hc.kill(bTerm);
    const e2 = await setup({ home: e1.home, hc });
    expect(e2.crew.relays.hasReceipt('a', '20990101T000000.000000000Z-0000000000000001')).toBe(true);
    await relayIdle(e2);
    expect(e2.crew.getBot('b').status.state).toBe('stopped');
  });
});

describe('Codex bot', () => {
  it('启动参数：default 进沙箱并放开自己的 outbox；bypass 跳过审批；都关掉更新检查', () => {
    const base = {
      id: 'cx',
      name: 'CX',
      role: '',
      persona: '',
      agent: 'codex' as const,
      machine: null,
      cwd: '/w',
      terminal: null,
      wantRunning: true,
      tokenHash: null,
      createdAt: '',
    };
    expect(agentArgv({ ...base, permissionMode: 'default' }, '/home/u')).toEqual([
      'codex',
      '-s',
      'workspace-write',
      '-a',
      'on-request',
      '--add-dir',
      '/home/u/.crew/outbox/cx',
      '-c',
      'check_for_update_on_startup=false',
    ]);
    expect(agentArgv({ ...base, permissionMode: 'bypass' }, '/home/u')).toEqual([
      'codex',
      '--dangerously-bypass-approvals-and-sandbox',
      '-c',
      'check_for_update_on_startup=false',
    ]);
    const claude = agentArgv({ ...base, agent: 'claude', permissionMode: 'default' }, '/home/u');
    expect(claude).toContain('Bash($HOME/.crew/bin/crew message *)');
    expect(claude).toContain('Bash($HOME/.crew/bin/crew whoami)');
  });

  it('启动前预建目录；审批卡片用 Codex 解析器；blocked 时 baseline 跟上 turn', async () => {
    const e = await setup();
    await two(e, null, 'codex');
    expect(e.ops.dirs.has(':/home/fake/.crew/outbox/b')).toBe(true);
    expect(e.ops.dirs.has(':/home/fake/.crew/whoami')).toBe(true);
    e.hc.onRelay = ({ bot }) => (bot === 'b' ? [{ block: true }] : []);
    e.hc.botMessage(term(e, 'a'), 'b', '清理构建');
    const a = await until(() => e.crew.approvals.list()[0]);
    expect(a).toMatchObject({ kind: 'permission', title: '运行命令', command: 'rm -rf dist && pnpm build' });
    expect(a.riskTags).toContain('rm -rf');
    const turnNow = e.hc.terminal(term(e, 'b')).turn;
    await until(() => e.crew.bots.get('b')!.lastSend?.baseline === turnNow);
    await until(() => e.crew.relays.activeFor('b')!.baseline === turnNow);
    await e.crew.resolveApproval(a.id, 'o3', '先别删');
    expect(e.hc.keysPressed.at(-1)!.keys).toEqual(['down', 'down', 'enter']);
    await relayIdle(e);
    await until(() => texts(e, 'dm-b').includes('bot:收到：先别删'));
  });

  it('先报 blocked、提示框稍后才画出来：建卡时重读几次，得到能解析的卡片', async () => {
    const e = await setup();
    await newBot(e, 'cx', { agent: 'codex' });
    await ready(e, 'cx');
    e.hc.blockLate(term(e, 'cx'), 700);
    const a = await until(() => e.crew.approvals.list()[0]);
    expect(a.kind).toBe('permission');
    expect(a.command).toBe('rm -rf dist && pnpm build');
  });

  it('提示框很久才画出来：先出 unknown 卡片，之后定时重读换成能解析的卡片', async () => {
    const e = await setup({ timings: { occTickMs: 100 } });
    await newBot(e, 'cx', { agent: 'codex' });
    await ready(e, 'cx');
    e.hc.blockLate(term(e, 'cx'), 3000);
    const u = await until(() => e.crew.approvals.list()[0]);
    expect(u.kind).toBe('unknown');
    const p = await until(() => e.crew.approvals.list().find((x) => x.kind === 'permission'), 6000);
    expect(p.command).toBe('rm -rf dist && pnpm build');
    expect(e.crew.approvals.get(u.id)!.state).toBe('expired');
    expect(e.crew.approvals.list()).toHaveLength(1);
  });

  it('卡片一出现就点（读屏重试期间 turn 已 +1）：复核通过，按键成功', async () => {
    const e = await setup();
    await newBot(e, 'cx', { agent: 'codex' });
    await ready(e, 'cx');
    e.hc.blockLate(term(e, 'cx'), 700);
    const a = await until(() => e.crew.approvals.list()[0]);
    const r = await e.crew.resolveApproval(a.id, 'o1', undefined);
    expect(r.state).toBe('resolved');
    expect(e.hc.keysPressed.at(-1)!.keys).toEqual(['enter']);
  });

  it('turn 事件丢了：卡片的 turn 以 hc 为准，复核照样通过', async () => {
    const e = await setup();
    await newBot(e, 'cx', { agent: 'codex' });
    await ready(e, 'cx');
    e.hc.dropTurnEvents = true;
    e.hc.blockLate(term(e, 'cx'), 100);
    const a = await until(() => e.crew.approvals.list()[0]);
    expect((await e.crew.resolveApproval(a.id, 'o1', undefined)).state).toBe('resolved');
  });

  it('用户在终端里移动了光标：点的卡片作废，马上出一张按新光标算键的卡片', async () => {
    const e = await setup();
    await newBot(e, 'cx', { agent: 'codex' });
    await ready(e, 'cx');
    e.hc.blockLate(term(e, 'cx'), 50);
    const a = await until(() => e.crew.approvals.list().find((x) => x.kind === 'permission'));
    e.hc.editScreen(term(e, 'cx'), (sc) => sc.replace('› 1. Yes', '  1. Yes').replace('  2. Yes', '› 2. Yes'));
    expect((await e.crew.resolveApproval(a.id, 'o1', undefined)).state).toBe('expired');
    expect(e.hc.keysPressed).toHaveLength(0);
    const b = await until(() => e.crew.approvals.list().find((x) => x.id !== a.id && x.state === 'pending'));
    expect(b.kind).toBe('permission');
    await until(() => texts(e, 'dm-cx').some((t) => t.includes('已重新生成审批卡片')));
    await e.crew.resolveApproval(b.id, 'o1', undefined);
    expect(e.hc.keysPressed.at(-1)!.keys).toEqual(['up', 'enter']);
  });

  it('acceptEdits 对 Codex 不可用（契约校验）', async () => {
    const { CreateBotRequest } = await import('@crew/shared');
    expect(CreateBotRequest.safeParse({ id: 'cx', name: 'CX', agent: 'codex', machine: null, cwd: '/w', permissionMode: 'acceptEdits' }).success).toBe(false);
    expect(CreateBotRequest.safeParse({ id: 'cx', name: 'CX', agent: 'codex', machine: null, cwd: '/w', permissionMode: 'bypass' }).success).toBe(true);
  });
});

describe('whoami', () => {
  it('启动时写入；建群、改名后刷新', async () => {
    const e = await setup();
    await two(e);
    const file = () => e.hc.fsOf(null).get('/home/fake/.crew/whoami/a') ?? '';
    expect(file()).toContain('bot id：a');
    expect(file()).toContain('能收发 bot 消息：是');
    const room = await e.crew.createRoom({ title: '评审组', goal: '看方案', members: ['a', 'b'] });
    await until(() => file().includes(room.id));
    expect(file()).toContain('b（B，测试）');
    await e.crew.updateBot('b', { name: 'Bob' });
    await until(() => file().includes('b（Bob，测试）'));
    await e.crew.deleteRoom(room.id);
    await until(() => !file().includes(room.id));
  });
});

describe('搜索', () => {
  it('会话按标题/成员名命中；消息按正文命中、倒序、不含 notice；snippet 截取', async () => {
    const e = await setup();
    await two(e);
    await e.crew.sendUserMessage('dm-a', '登录超时的问题怎么修', 'c1');
    await until(() => texts(e, 'dm-a').includes('bot:收到：登录超时的问题怎么修'));
    const r = e.crew.search('登录超时', 20);
    expect(r.messages.map((h) => h.chatId)).toEqual(['dm-a', 'dm-a']);
    expect(r.messages[0]!.from.kind).toBe('bot');
    expect(e.crew.search('已就绪', 20).messages).toEqual([]);
    expect(e.crew.search('a', 20).chats.map((c) => c.id)).toContain('dm-a');
    const long = 'x'.repeat(100) + 'NEEDLE' + '\n' + 'y'.repeat(100);
    const s = snippet(long, 'needle');
    expect(s.startsWith('…')).toBe(true);
    expect(s.endsWith('…')).toBe(true);
    expect(s).toContain('NEEDLE y');
    expect(snippet('😀😀needle', 'needle')).toBe('😀😀needle');
  });
});
