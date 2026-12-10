import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadOrInitConfig, Paths, saveConfig, Sessions } from '../src/config.ts';
import { Crew } from '../src/core/crew.ts';
import { FakeHerdr, FakeMachineOps } from '../src/herdr/fake.ts';
import { createApp, SESSION_COOKIE } from '../src/http/app.ts';
import { Hub } from '../src/hub.ts';
import { hashToken } from '../src/util.ts';

const ORIGIN = 'https://crew.example.ts.net';
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function setup() {
  const home = mkdtempSync(path.join(tmpdir(), 'crew-http-'));
  const paths = new Paths(home);
  const { config } = await loadOrInitConfig(paths);
  config.userTokenHash = hashToken('secret-token');
  config.publicUrl = ORIGIN;
  config.devOrigins = ['http://localhost:5173'];
  await saveConfig(paths, config);
  const hc = new FakeHerdr({ workMs: 20, bootMs: 5 });
  const hub = new Hub();
  const crew = new Crew({
    paths,
    config,
    hc,
    ops: new FakeMachineOps(hc),
    cliScript: '#!/bin/sh\n',
    emit: (e) => hub.emit(e),
    timings: { probeMs: 10, machinePollMs: 50 },
  });
  await crew.start();
  const sessions = new Sessions(paths);
  await sessions.load();
  const app = createApp({ crew, hub, config, sessions });
  cleanups.push(async () => {
    hub.closeAll();
    await crew.close();
    await hc.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { app, crew, hc, hub };
}

const bearer = { Authorization: 'Bearer secret-token' };
const json = { 'Content-Type': 'application/json' };

async function login(app: Awaited<ReturnType<typeof setup>>['app']) {
  const r = await app.request('/api/login', { method: 'POST', headers: { ...json, Origin: ORIGIN }, body: JSON.stringify({ token: 'secret-token' }) });
  expect(r.status).toBe(204);
  const setCookie = r.headers.get('set-cookie')!;
  expect(setCookie).toMatch(/HttpOnly/i);
  expect(setCookie).toMatch(/SameSite=Strict/i);
  expect(setCookie).toMatch(/Secure/i);
  return setCookie.split(';')[0]!;
}

describe('HTTP API', () => {
  it('未登录 401；Bearer 可用；错 token 401', async () => {
    const { app } = await setup();
    expect((await app.request('/api/bots')).status).toBe(401);
    expect((await app.request('/api/bots', { headers: bearer })).status).toBe(200);
    expect((await app.request('/api/bots', { headers: { Authorization: 'Bearer nope' } })).status).toBe(401);
  });

  it('cookie 登录；写请求必须带白名单 Origin', async () => {
    const { app, crew } = await setup();
    const cookie = await login(app);
    expect((await app.request('/api/me', { headers: { Cookie: cookie } })).status).toBe(200);
    await crew.createBot({ id: 'fixer', name: 'F', role: '', persona: '', agent: 'claude', machine: null, cwd: '/x', permissionMode: 'default' });
    const send = (origin?: string) =>
      app.request('/api/chats/dm-fixer/messages', {
        method: 'POST',
        headers: { Cookie: cookie, ...json, ...(origin ? { Origin: origin } : {}) },
        body: JSON.stringify({ text: 'hi', clientId: 'c1' }),
      });
    expect((await send()).status).toBe(403);
    expect((await send('https://evil.example')).status).toBe(403);
    expect((await send('http://localhost:5173')).status).toBe(201);
    expect((await send(ORIGIN)).status).toBe(200); // 同 clientId：返回原消息
  });

  it('有请求体必须是 JSON；参数校验', async () => {
    const { app } = await setup();
    const r1 = await app.request('/api/bots', { method: 'POST', headers: { ...bearer, 'Content-Type': 'text/plain' }, body: 'x' });
    expect(r1.status).toBe(400);
    const r2 = await app.request('/api/bots', {
      method: 'POST',
      headers: { ...bearer, ...json },
      body: JSON.stringify({ id: '../etc', name: 'x', machine: null, cwd: '/x' }),
    });
    expect(r2.status).toBe(400);
    expect(((await r2.json()) as { error: { code: string } }).error.code).toBe('VALIDATION');
    const r3 = await app.request('/api/bots', {
      method: 'POST',
      headers: { ...bearer, ...json },
      body: JSON.stringify({ id: 'ok', name: 'x', machine: null, cwd: 'relative/path' }),
    });
    expect(r3.status).toBe(400);
    expect((await app.request('/api/chats/..%2Fx/messages', { headers: bearer })).status).toBe(400);
  });

  it('登录限流', async () => {
    const { app } = await setup();
    let last = 0;
    for (let i = 0; i < 11; i++) {
      last = (await app.request('/api/login', { method: 'POST', headers: { ...json, 'X-Forwarded-For': '9.9.9.9' }, body: JSON.stringify({ token: 'wrong' }) }))
        .status;
    }
    expect(last).toBe(429);
  });

  it('登出后会话失效', async () => {
    const { app } = await setup();
    const cookie = await login(app);
    expect((await app.request('/api/logout', { method: 'POST', headers: { Cookie: cookie, Origin: ORIGIN } })).status).toBe(204);
    expect((await app.request('/api/me', { headers: { Cookie: cookie } })).status).toBe(401);
  });

  it('SSE：第一帧是 hello，之后推事件', async () => {
    const { app, crew } = await setup();
    const r = await app.request('/api/events', { headers: bearer });
    expect(r.headers.get('content-type')).toMatch(/text\/event-stream/);
    const reader = r.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const next = async () => {
      while (!buf.includes('\n\n')) buf += dec.decode((await reader.read()).value);
      const i = buf.indexOf('\n\n');
      const frame = buf.slice(0, i);
      buf = buf.slice(i + 2);
      return JSON.parse(frame.replace(/^data: /, ''));
    };
    expect((await next()).type).toBe('hello');
    await crew.createBot({ id: 'fixer', name: 'F', role: '', persona: '', agent: 'claude', machine: null, cwd: '/x', permissionMode: 'default' });
    const types = new Set<string>();
    for (let i = 0; i < 4; i++) types.add((await next()).type);
    expect(types.has('bot.upsert') || types.has('chat.upsert')).toBe(true);
    await reader.cancel();
  });

  it('/bot/notify：token 对才 204', async () => {
    const { app } = await setup();
    expect((await app.request('/bot/notify', { method: 'POST' })).status).toBe(401);
    expect((await app.request('/bot/notify', { method: 'POST', headers: { Authorization: 'Bearer secret-token' } })).status).toBe(401);
  });

  it('安全响应头', async () => {
    const { app } = await setup();
    const r = await app.request('/api/me', { headers: bearer });
    expect(r.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(r.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('cookie 名字', () => {
    expect(SESSION_COOKIE).toBe('crew_session');
  });
});
