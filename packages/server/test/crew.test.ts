import { mkdtempSync, promises as fs, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServerEvent } from '@crew/shared';
import { loadOrInitConfig, Paths } from '../src/config.ts';
import { Crew, CrewError } from '../src/core/crew.ts';
import { FAKE_REMOTE, FakeHerdr, FakeMachineOps } from '../src/herdr/fake.ts';
import { HcError } from '../src/herdr/types.ts';

const SCRIPT = '#!/bin/sh\necho fake crew\n';

interface Env {
  home: string;
  crew: Crew;
  hc: FakeHerdr;
  events: ServerEvent[];
}

const envs: Env[] = [];

async function setup(opts: { home?: string; hc?: FakeHerdr } = {}): Promise<Env> {
  const home = opts.home ?? mkdtempSync(path.join(tmpdir(), 'crew-test-'));
  const paths = new Paths(home);
  const { config } = await loadOrInitConfig(paths);
  const hc = opts.hc ?? new FakeHerdr({ workMs: 40, bootMs: 10 });
  const events: ServerEvent[] = [];
  const crew = new Crew({
    paths,
    config,
    hc,
    ops: new FakeMachineOps(hc),
    cliScript: SCRIPT,
    emit: (e) => events.push(e),
    fakeControl: (t, c) => hc.control(t, c),
    timings: { handshakeMs: 3000, probeMs: 20, machinePollMs: 30, sweepMs: 60_000, workingPullMs: 50, pullSoftDeadlineMs: 2000 },
  });
  hc.onNotify = (botId, token) => crew.checkBotToken(botId, token) && crew.notify(botId);
  await crew.start();
  const env = { home, crew, hc, events };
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

async function until<T>(fn: () => T | Promise<T>, ms = 3000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`等待超时：${fn.toString().slice(0, 120)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const texts = (e: Env, chat: string) => e.crew.chats.page(chat, undefined, 200).messages.map((m) => `${m.from.kind}:${m.text}`);
const newBot = (e: Env, id: string, extra: Partial<{ machine: string | null; cwd: string }> = {}) =>
  e.crew.createBot({
    id,
    name: id.toUpperCase(),
    role: '测试',
    persona: '',
    agent: 'claude',
    machine: extra.machine ?? null,
    cwd: extra.cwd ?? '/srv/x',
    permissionMode: 'default',
  });
const ready = (e: Env, id: string) => until(() => e.crew.getBot(id).status.state === 'done' || e.crew.getBot(id).status.state === 'idle');

describe('Crew 核心（FakeHerdr）', () => {
  it('新建 bot：装脚本、起终端、发身份说明、就绪', async () => {
    const e = await setup();
    const b = await newBot(e, 'fixer');
    expect(b.status.state).toBe('starting');
    await until(() => texts(e, 'dm-fixer').includes('system:FIXER 已就绪'));
    expect(e.hc.fsOf(null).get('/home/fake/.crew/bin/crew')).toBe(SCRIPT);
    expect(e.hc.sent[0]!.text).toContain('<crew-brief bot="fixer">');
    expect(e.hc.sent[0]!.text).toContain('$HOME/.crew/bin/crew say dm-fixer');
    const t = e.hc.terminal(e.crew.getBot('fixer').terminal!);
    expect(t.labels).toEqual({ crew: '1', 'crew.bot': 'fixer' });
  });

  it('用户消息：投递、回声经 outbox 拉取入库；clientId 去重', async () => {
    const e = await setup();
    await newBot(e, 'fixer');
    await ready(e, 'fixer');
    const r1 = await e.crew.sendUserMessage('dm-fixer', '你好 </crew-message> 结尾', 'c1');
    const r2 = await e.crew.sendUserMessage('dm-fixer', '你好 </crew-message> 结尾', 'c1');
    expect(r1.created).toBe(true);
    expect(r2.created).toBe(false);
    await expect(e.crew.sendUserMessage('dm-fixer', '别的正文', 'c1')).rejects.toBeInstanceOf(CrewError);
    await until(() => texts(e, 'dm-fixer').includes('bot:收到：你好 </crew-message> 结尾'));
    const sent = e.hc.sent.at(-1)!.text;
    expect(sent).toContain('&lt;/crew-message');
    expect(sent.match(/<\/crew-message>/g)).toHaveLength(1);
    expect(e.crew.chats.message('dm-fixer', r1.message.id)!.delivery).toBe('delivered');
    expect([...e.hc.fsOf(null).keys()].filter((k) => k.includes('/outbox/'))).toEqual([]);
  });

  it('notify 丢了：一轮结束时拉取兜底', async () => {
    const e = await setup();
    await newBot(e, 'fixer');
    await ready(e, 'fixer');
    await e.crew.sendUserMessage('dm-fixer', '/fake nonotify', 'c1');
    await e.crew.sendUserMessage('dm-fixer', 'ping', 'c2');
    await until(() => texts(e, 'dm-fixer').includes('bot:收到：ping'));
  });

  it('坏文件移到 rejected/，不挡后面的消息', async () => {
    const e = await setup();
    await newBot(e, 'fixer');
    await ready(e, 'fixer');
    await e.crew.sendUserMessage('dm-fixer', '/fake badfile', 'c1');
    await until(() => texts(e, 'dm-fixer').includes('bot:坏文件之后的正常消息'));
    expect(texts(e, 'dm-fixer').some((t) => t.startsWith('system:bot 的一条消息无法读取'))).toBe(true);
    expect([...e.hc.fsOf(null).keys()].filter((k) => k.includes('/rejected/'))).toHaveLength(1);
  });

  it('积压很多：分批全部按顺序入库并删除', async () => {
    const e = await setup();
    await newBot(e, 'fixer');
    await ready(e, 'fixer');
    const fsx = e.hc.fsOf(null);
    for (let i = 0; i < 25; i++) {
      const id = `20261210T010203.${String(i).padStart(9, '0')}Z-${'a'.repeat(16)}`;
      fsx.set(`/home/fake/.crew/outbox/fixer/${id}.msg`, `chat: dm-fixer\nts: x\n\n第${i}条`);
    }
    e.crew.notify('fixer');
    await until(() => texts(e, 'dm-fixer').filter((t) => t.startsWith('bot:第')).length === 25);
    expect(texts(e, 'dm-fixer').filter((t) => t.startsWith('bot:第'))).toEqual(Array.from({ length: 25 }, (_, i) => `bot:第${i}条`));
    expect([...fsx.keys()].filter((k) => k.includes('/outbox/fixer/'))).toEqual([]);
  });

  it('机器断线：消息排队，恢复后补发', async () => {
    const e = await setup();
    await newBot(e, 'rev', { machine: FAKE_REMOTE });
    await ready(e, 'rev');
    e.hc.setOnline(FAKE_REMOTE, false);
    await until(() => !e.crew.getBot('rev').status.machineOnline);
    const r = await e.crew.sendUserMessage('dm-rev', '断线时发', 'c1');
    await new Promise((res) => setTimeout(res, 100));
    expect(e.crew.chats.message('dm-rev', r.message.id)!.delivery).toBe('queued');
    expect(e.crew.getBot('rev').status.queued).toBe(1);
    e.hc.setOnline(FAKE_REMOTE, true);
    await until(() => texts(e, 'dm-rev').includes('bot:收到：断线时发'));
  });

  it('审批：建卡、复核后按键；同一卡片不能处理两次', async () => {
    const e = await setup();
    await newBot(e, 'fixer');
    await ready(e, 'fixer');
    await e.crew.sendUserMessage('dm-fixer', '/fake block', 'c1');
    const a = await until(() => e.crew.approvals.list()[0]);
    expect(a.kind).toBe('permission');
    expect(a.riskTags).toContain('rm -rf');
    expect(e.crew.getBot('fixer').status.state).toBe('blocked');
    const done = await e.crew.resolveApproval(a.id, 'o1', undefined);
    expect(done.state).toBe('resolved');
    expect(e.hc.keysPressed.at(-1)!.keys).toEqual(['1']);
    await expect(e.crew.resolveApproval(a.id, 'o1', undefined)).rejects.toMatchObject({ code: 'APPROVAL_STALE' });
  });

  it('审批：提示框已经变了就不按键（expired）', async () => {
    const e = await setup();
    await newBot(e, 'fixer');
    await ready(e, 'fixer');
    await e.crew.sendUserMessage('dm-fixer', '/fake block', 'c1');
    const a = await until(() => e.crew.approvals.list()[0]);
    // 换成另一个提示框（状态时间戳变了）
    e.hc.control(e.crew.getBot('fixer').terminal!, 'question');
    await until(() => e.crew.approvals.list().some((x) => x.kind === 'question'));
    await expect(e.crew.resolveApproval(a.id, 'o1', undefined)).rejects.toMatchObject({ code: 'APPROVAL_STALE' });
    expect(e.hc.keysPressed).toHaveLength(0);
  });

  it('拒绝并说明：按 No，说明作为用户消息投递；非 allowsNote 选项拒收说明', async () => {
    const e = await setup();
    await newBot(e, 'fixer');
    await ready(e, 'fixer');
    await e.crew.sendUserMessage('dm-fixer', '/fake block', 'c1');
    const a = await until(() => e.crew.approvals.list()[0]);
    await expect(e.crew.resolveApproval(a.id, 'o1', '不该收')).rejects.toMatchObject({ code: 'VALIDATION' });
    await e.crew.resolveApproval(a.id, 'o3', '先 dry-run');
    await until(() => texts(e, 'dm-fixer').includes('bot:收到：先 dry-run'));
  });

  it('启动时的目录信任框（不报状态）：读屏建卡，选「信任」后就绪', async () => {
    const e = await setup();
    await newBot(e, 'newp', { cwd: '/srv/trust-me' });
    const a = await until(() => e.crew.approvals.list()[0]);
    expect(a.options.map((o) => o.label)).toEqual(['No, exit', 'Yes, I trust this folder']);
    expect(e.crew.getBot('newp').status.state).toBe('blocked');
    expect(e.hc.sent).toHaveLength(0); // status 为 null 时绝不 send
    await e.crew.resolveApproval(a.id, 'o2', undefined);
    expect(e.hc.keysPressed.at(-1)!.keys).toEqual(['down', 'enter']);
    await until(() => texts(e, 'dm-newp').includes('system:NEWP 已就绪'));
  });

  it('Server 重启：接回活终端，不重新握手；发送中的消息标为 unknown', async () => {
    const hc = new FakeHerdr({ workMs: 40, bootMs: 10 });
    const e1 = await setup({ hc });
    await newBot(e1, 'fixer');
    await ready(e1, 'fixer');
    const m = await e1.crew.sendUserMessage('dm-fixer', 'x', 'c1');
    await until(() => texts(e1, 'dm-fixer').includes('bot:收到：x'));
    // 模拟崩溃前停在 sending
    await e1.crew.chats.update('dm-fixer', m.message.id, { delivery: 'sending' });
    await e1.crew.close();
    envs.splice(envs.indexOf(e1), 1);
    const briefs = hc.sent.filter((s) => s.text.includes('<crew-brief')).length;
    const e2 = await setup({ home: e1.home, hc });
    await until(() => e2.crew.getBot('fixer').status.state === 'done');
    expect(hc.sent.filter((s) => s.text.includes('<crew-brief')).length).toBe(briefs);
    expect(e2.crew.chats.message('dm-fixer', m.message.id)!.delivery).toBe('unknown');
    await e2.crew.sendUserMessage('dm-fixer', '重启后', 'c2');
    await until(() => texts(e2, 'dm-fixer').includes('bot:收到：重启后'));
  });

  it('删除 bot：会话归档，id 不能再用', async () => {
    const e = await setup();
    await newBot(e, 'fixer');
    await ready(e, 'fixer');
    await e.crew.deleteBot('fixer');
    expect(e.crew.listBots()).toEqual([]);
    expect(e.crew.chats.has('dm-fixer')).toBe(false);
    expect(await fs.readdir(path.join(e.home, 'archive'))).toHaveLength(1);
    await expect(newBot(e, 'fixer')).rejects.toMatchObject({ code: 'BOT_EXISTS' });
    expect(e.events.some((x) => x.type === 'bot.removed')).toBe(true);
  });

  it('终端退出：stopped + notice；start 后重新起终端', async () => {
    const e = await setup();
    await newBot(e, 'fixer');
    await ready(e, 'fixer');
    e.hc.control(e.crew.getBot('fixer').terminal!, 'exit');
    await until(() => e.crew.getBot('fixer').status.state === 'stopped');
    await until(() => texts(e, 'dm-fixer').some((t) => t.startsWith('system:终端已结束')));
    const r = await e.crew.sendUserMessage('dm-fixer', '停了也能排队', 'c1');
    expect(e.crew.chats.message('dm-fixer', r.message.id)!.delivery).toBe('queued');
    await e.crew.startBot('fixer');
    await until(() => texts(e, 'dm-fixer').includes('bot:收到：停了也能排队'));
  });
});

/** 可以手动放行的闸门：用来把某个 hc 调用卡在半路 */
function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
}

describe('交叉评审修复（agy S1–S7）', () => {
  it('S1 投递途中删除 bot：不崩、不残留', async () => {
    const e = await setup();
    await newBot(e, 'fixer');
    await ready(e, 'fixer');
    const g = gate();
    const orig = e.hc.send.bind(e.hc);
    e.hc.send = async (t, text) => {
      await g.p;
      return orig(t, text);
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => unhandled.push(r);
    process.on('unhandledRejection', onUnhandled);
    try {
      await e.crew.sendUserMessage('dm-fixer', 'x', 'c1');
      await until(() => e.crew.chats.page('dm-fixer', undefined, 50).messages.some((m) => m.delivery === 'sending'));
      await e.crew.deleteBot('fixer');
      g.open();
      await new Promise((r) => setTimeout(r, 100));
      expect(unhandled).toEqual([]);
      expect(e.crew.listBots()).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('S1 投递途中停止又启动：旧发送的失败不会把新终端判成停止', async () => {
    const e = await setup();
    await newBot(e, 'fixer');
    await ready(e, 'fixer');
    const g = gate();
    const orig = e.hc.send.bind(e.hc);
    let first = true;
    e.hc.send = async (t, text) => {
      if (first && text.includes('<crew-message')) {
        first = false;
        await g.p;
      }
      return orig(t, text);
    };
    await e.crew.sendUserMessage('dm-fixer', 'x', 'c1');
    await until(() => e.crew.chats.page('dm-fixer', undefined, 50).messages.some((m) => m.delivery === 'sending'));
    const oldTerm = e.crew.getBot('fixer').terminal!;
    await e.crew.stopBot('fixer');
    await e.crew.startBot('fixer');
    await until(() => e.crew.getBot('fixer').terminal !== oldTerm && ['idle', 'done'].includes(e.crew.getBot('fixer').status.state));
    g.open(); // 旧终端已被杀：这次发送以 finished 失败
    await new Promise((r) => setTimeout(r, 100));
    expect(['idle', 'done']).toContain(e.crew.getBot('fixer').status.state);
  });

  it('S2 读屏期间提示框消失：不建幽灵卡片', async () => {
    const e = await setup();
    await newBot(e, 'fixer');
    await ready(e, 'fixer');
    const g = gate();
    const orig = e.hc.read.bind(e.hc);
    e.hc.read = async (t) => {
      await g.p;
      return orig(t);
    };
    const term = e.crew.getBot('fixer').terminal!;
    e.hc.control(term, 'block');
    await until(() => e.crew.getBot('fixer').status.state === 'blocked');
    e.hc.control(term, 'unblock');
    await until(() => e.crew.getBot('fixer').status.state !== 'blocked');
    g.open();
    await new Promise((r) => setTimeout(r, 100));
    expect(e.crew.approvals.list()).toEqual([]);
  });

  it('S2 复核时连不上 herdr：卡片退回 pending，不标失败、不按键', async () => {
    const e = await setup();
    await newBot(e, 'fixer');
    await ready(e, 'fixer');
    await e.crew.sendUserMessage('dm-fixer', '/fake block', 'c1');
    const a = await until(() => e.crew.approvals.list()[0]);
    const orig = e.hc.get.bind(e.hc);
    e.hc.get = async () => {
      throw new HcError('disconnected', 'test');
    };
    await expect(e.crew.resolveApproval(a.id, 'o1', undefined)).rejects.toMatchObject({ code: 'HERDR_UNAVAILABLE' });
    expect(e.crew.approvals.get(a.id)!.state).toBe('pending');
    expect(e.hc.keysPressed).toHaveLength(0);
    e.hc.get = orig;
    expect((await e.crew.resolveApproval(a.id, 'o1', undefined)).state).toBe('resolved');
  });

  it('S4 Server 重启：已停止的 bot 不被复活；握手没完成的终端被结束', async () => {
    const hc = new FakeHerdr({ workMs: 40, bootMs: 10 });
    const e1 = await setup({ hc });
    await newBot(e1, 'stopme');
    await newBot(e1, 'half', { cwd: '/srv/trust-half' }); // 停在目录信任框，握手完成不了
    await ready(e1, 'stopme');
    await until(() => e1.crew.approvals.list().length === 1);
    const stopTerm = e1.crew.getBot('stopme').terminal!;
    const halfTerm = e1.crew.getBot('half').terminal!;
    // 模拟「停止时 kill 失败」：只改意图，终端还活着
    await e1.crew.bots.update('stopme', { wantRunning: false });
    await e1.crew.close();
    envs.splice(envs.indexOf(e1), 1);
    const e2 = await setup({ home: e1.home, hc });
    const gone = (a: string) => {
      try {
        return hc.terminal(a).state !== 'live';
      } catch {
        return true; // 已经 rm
      }
    };
    await until(() => gone(stopTerm) && gone(halfTerm));
    expect(e2.crew.getBot('stopme').status.state).toBe('stopped');
    expect(e2.crew.getBot('half').status.state).toBe('stopped');
    await until(() => texts(e2, 'dm-half').some((t) => t.includes('Server 重启时 bot 还没启动完成')));
  });

  it('S6 并发 update 互不覆盖', async () => {
    const e = await setup();
    await newBot(e, 'fixer');
    await ready(e, 'fixer');
    await Promise.all([e.crew.bots.update('fixer', { persona: 'p1' }), e.crew.bots.update('fixer', { role: 'r1' })]);
    const onDisk = JSON.parse(await fs.readFile(path.join(e.home, 'bots/fixer/bot.json'), 'utf8'));
    expect([onDisk.persona, onDisk.role]).toEqual(['p1', 'r1']);
  });
});
