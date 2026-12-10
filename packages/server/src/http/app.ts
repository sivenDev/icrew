// HTTP API（docs/design.md 7.4、8.3、8.4）。
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { streamSSE } from 'hono/streaming';
import { serveStatic } from '@hono/node-server/serve-static';
import { z } from 'zod';
import {
  AnswerNeedRequest,
  BotId,
  ChatId,
  CreateBotRequest,
  CreateRoomRequest,
  ERROR_STATUS,
  EntityId,
  LoginRequest,
  MessagesPageQuery,
  SearchQuery,
  ReadRequest,
  ResolveApprovalRequest,
  SendMessageRequest,
  SyncQuery,
  RoomChatId,
  UpdateBotRequest,
  UpdateRoomRequest,
  type ErrorCode,
  type ServerEvent,
} from '@crew/shared';
import type { CrewConfig, Sessions } from '../config.ts';
import { Crew, CrewError } from '../core/crew.ts';
import type { Hub } from '../hub.ts';
import { tokenMatches } from '../util.ts';

export const SESSION_COOKIE = 'crew_session';

export interface AppDeps {
  crew: Crew;
  hub: Hub;
  config: CrewConfig;
  sessions: Sessions;
  /** 前端构建产物目录（packages/web/dist），不存在就不托管 */
  webDist?: string;
  log?: (msg: string) => void;
}

type Vars = { session: string };

class HttpError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

function fail(c: Context, code: ErrorCode, message: string) {
  return c.json({ error: { code, message } }, ERROR_STATUS[code] as 400);
}

async function body<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new HttpError('VALIDATION', '请求体必须是 JSON');
  }
  const r = schema.safeParse(raw);
  if (!r.success) throw new HttpError('VALIDATION', r.error.issues.map((i) => `${i.path.join('.') || '请求'}：${i.message}`).join('；'));
  return r.data;
}

function param<T extends z.ZodType>(c: Context, name: string, schema: T): z.infer<T> {
  const r = schema.safeParse(c.req.param(name));
  if (!r.success) throw new HttpError('VALIDATION', `路径参数 ${name} 格式不对`);
  return r.data;
}

function query<T extends z.ZodType>(c: Context, schema: T): z.infer<T> {
  const r = schema.safeParse(c.req.query());
  if (!r.success) throw new HttpError('VALIDATION', r.error.issues.map((i) => `${i.path.join('.')}：${i.message}`).join('；'));
  return r.data;
}

const SSE_QUEUE_MAX = 1000;

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** 简单的固定窗口限流（登录用） */
class RateLimiter {
  private hits = new Map<string, { n: number; reset: number }>();
  private readonly max: number;
  private readonly windowMs: number;
  constructor(max: number, windowMs: number) {
    this.max = max;
    this.windowMs = windowMs;
  }
  allow(key: string): boolean {
    const now = Date.now();
    if (this.hits.size > 1000) for (const [k, v] of this.hits) if (v.reset < now) this.hits.delete(k);
    const h = this.hits.get(key);
    if (!h || h.reset < now) {
      this.hits.set(key, { n: 1, reset: now + this.windowMs });
      return true;
    }
    h.n++;
    return h.n <= this.max;
  }
}

export function createApp(deps: AppDeps): Hono<{ Variables: Vars }> {
  const { crew, hub, config, sessions } = deps;
  const app = new Hono<{ Variables: Vars }>();
  const loginLimiter = new RateLimiter(10, 60_000);
  // 不论来源 IP 的总上限：即使 IP 能伪造，也挡住暴力尝试
  const loginLimiterAll = new RateLimiter(30, 60_000);
  const allowedOrigins = new Set([new URL(config.publicUrl).origin, ...config.devOrigins.map((o) => new URL(o).origin)]);
  const secureCookie = config.publicUrl.startsWith('https://');

  app.onError((err, c) => {
    if (err instanceof HttpError || err instanceof CrewError) return fail(c, err.code, err.message);
    deps.log?.(`未处理的错误：${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    return fail(c, 'INTERNAL', '服务器内部错误');
  });

  app.use('*', async (c, next) => {
    await next();
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );
  });

  // ---------- 用户认证 ----------
  const requireUser: MiddlewareHandler<{ Variables: Vars }> = async (c, next) => {
    const auth = c.req.header('authorization');
    const cookie = getCookie(c, SESSION_COOKIE);
    if (auth?.startsWith('Bearer ') && !cookie) {
      if (!tokenMatches(auth.slice(7).trim(), config.userTokenHash)) return fail(c, 'UNAUTHORIZED', '登录已失效');
      c.set('session', 'bearer');
      return next();
    }
    const s = cookie ? sessions.check(cookie) : null;
    if (!s) return fail(c, 'UNAUTHORIZED', '请先登录');
    // CSRF：用 cookie 认证的写请求必须带白名单里的 Origin
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      const origin = c.req.header('origin');
      if (!origin || !allowedOrigins.has(origin)) return fail(c, 'FORBIDDEN', '来源不被允许');
    }
    c.set('session', s);
    return next();
  };

  const requireJsonIfBody: MiddlewareHandler = async (c, next) => {
    const len = c.req.header('content-length');
    const hasBody = (len !== undefined && len !== '0') || c.req.header('transfer-encoding') !== undefined;
    if (hasBody && !(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json'))
      return fail(c, 'VALIDATION', '请求体必须是 application/json');
    return next();
  };

  app.post('/api/login', requireJsonIfBody, async (c) => {
    // tailscale serve 把真实客户端地址追加在 X-Forwarded-For 最右边；左边的部分客户端可以伪造
    const ip = c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim() || 'local';
    if (!loginLimiterAll.allow('*') || !loginLimiter.allow(ip)) return fail(c, 'RATE_LIMITED', '尝试太频繁，一分钟后再试');
    const origin = c.req.header('origin');
    if (origin && !allowedOrigins.has(origin)) return fail(c, 'FORBIDDEN', '来源不被允许');
    const { token } = await body(c, LoginRequest);
    if (!tokenMatches(token, config.userTokenHash)) return fail(c, 'UNAUTHORIZED', 'token 不对');
    const s = await sessions.create();
    setCookie(c, SESSION_COOKIE, s.id, { httpOnly: true, sameSite: 'Strict', path: '/', secure: secureCookie, maxAge: s.maxAgeSec });
    return c.body(null, 204);
  });

  app.use('/api/*', async (c, next) => {
    if (c.req.path === '/api/login') return next();
    return requireUser(c, next);
  });
  app.use('/api/*', requireJsonIfBody);

  app.post('/api/logout', async (c) => {
    const s = c.get('session');
    if (s !== 'bearer') {
      await sessions.remove(s);
      hub.closeSession(s);
    }
    deleteCookie(c, SESSION_COOKIE, { path: '/', httpOnly: true, sameSite: 'Strict', secure: secureCookie });
    return c.body(null, 204);
  });

  app.get('/api/me', (c) => c.json({ ok: true as const }));

  // ---------- 机器与 bot ----------
  app.get('/api/machines', (c) => c.json(crew.listMachines()));
  app.get('/api/search', (c) => {
    const q = query(c, SearchQuery);
    return c.json(crew.search(q.q, q.limit));
  });
  app.get('/api/bots', (c) => c.json(crew.listBots()));

  app.post('/api/bots', async (c) => {
    const req = await body(c, CreateBotRequest);
    const bot = await crew.createBot(req);
    return c.json(bot, 201);
  });

  app.patch('/api/bots/:id', async (c) => {
    const id = param(c, 'id', BotId);
    return c.json(await crew.updateBot(id, await body(c, UpdateBotRequest)));
  });

  app.post('/api/bots/:id/start', async (c) => c.json(await crew.startBot(param(c, 'id', BotId)), 202));
  app.post('/api/bots/:id/stop', async (c) => c.json(await crew.stopBot(param(c, 'id', BotId)), 202));
  app.post('/api/bots/:id/interrupt', async (c) => {
    await crew.interruptBot(param(c, 'id', BotId));
    return c.body(null, 204);
  });
  app.delete('/api/bots/:id', async (c) => {
    await crew.deleteBot(param(c, 'id', BotId));
    return c.body(null, 204);
  });
  app.get('/api/bots/:id/screen', async (c) => {
    const id = param(c, 'id', BotId);
    const lines = Math.min(2000, Math.max(0, Number(c.req.query('lines') ?? 200) || 0));
    return c.json(await crew.screen(id, lines));
  });

  // ---------- 会话与消息 ----------
  app.get('/api/chats', (c) => c.json(crew.listChats()));

  const mustChat = (c: Context) => {
    const id = param(c, 'id', ChatId);
    if (!crew.chats.has(id)) throw new HttpError('NOT_FOUND', '没有这个会话');
    return id;
  };

  app.get('/api/chats/:id/messages', (c) => {
    const id = mustChat(c);
    const q = query(c, MessagesPageQuery);
    return c.json(crew.chats.page(id, q.beforeSeq, q.limit));
  });

  app.get('/api/chats/:id/sync', (c) => {
    const id = mustChat(c);
    const q = query(c, SyncQuery);
    return c.json(crew.chats.sync(id, q.afterRev));
  });

  app.post('/api/chats/:id/messages', async (c) => {
    const id = mustChat(c);
    const req = await body(c, SendMessageRequest);
    const r = await crew.sendUserMessage(id, req.text, req.clientId);
    return c.json(r.message, r.created ? 201 : 200);
  });

  app.post('/api/chats/:id/read', async (c) => {
    const id = mustChat(c);
    const req = await body(c, ReadRequest);
    return c.json(await crew.chats.markRead(id, req.throughSeq));
  });

  // 决策卡片（docs/design.md 10.7）
  app.post('/api/chats/:id/needs/:messageId/answer', async (c) => {
    const id = mustChat(c);
    const needId = param(c, 'messageId', EntityId);
    const req = await body(c, AnswerNeedRequest);
    return c.json(await crew.answerNeed(id, needId, req));
  });

  // ---------- 群（docs/design.md 10.3） ----------
  const roomId = (c: Context) => param(c, 'id', RoomChatId);
  app.post('/api/rooms', async (c) => c.json(await crew.createRoom(await body(c, CreateRoomRequest)), 201));
  app.patch('/api/rooms/:id', async (c) => c.json(await crew.updateRoom(roomId(c), await body(c, UpdateRoomRequest))));
  app.delete('/api/rooms/:id', async (c) => {
    await crew.deleteRoom(roomId(c));
    return c.body(null, 204);
  });
  app.post('/api/rooms/:id/stop', (c) => c.json(crew.stopRoom(roomId(c))));
  app.post('/api/rooms/:id/continue', (c) => c.json(crew.continueRoom(roomId(c))));
  app.post('/api/rooms/:id/discard-pending', async (c) => c.json(await crew.discardPending(roomId(c))));

  // ---------- 审批 ----------
  app.get('/api/approvals', (c) => c.json(crew.approvals.list()));
  app.post('/api/approvals/:id', async (c) => {
    const id = param(c, 'id', EntityId);
    const req = await body(c, ResolveApprovalRequest);
    return c.json(await crew.resolveApproval(id, req.optionId, req.note));
  });

  // ---------- SSE ----------
  app.get('/api/events', (c) => {
    const session = c.get('session');
    return streamSSE(c, async (stream) => {
      let closed = false;
      const queue: ServerEvent[] = [];
      let wake: (() => void) | null = null;
      const remove = hub.add({
        session,
        send: (e) => {
          // 客户端收得太慢（手机休眠、弱网）：断开，让它重连后按 8.3 重新同步，而不是无限堆积
          if (queue.length >= SSE_QUEUE_MAX) closed = true;
          else queue.push(e);
          wake?.();
        },
        close: () => {
          closed = true;
          wake?.();
        },
      });
      stream.onAbort(() => {
        closed = true;
        wake?.();
      });
      const ping = setInterval(() => {
        void stream.write(': ping\n\n').catch(() => {
          closed = true;
          wake?.();
        });
      }, 15_000);
      try {
        await stream.writeSSE({ data: JSON.stringify({ type: 'hello', serverTime: new Date().toISOString() } satisfies ServerEvent) });
        while (!closed) {
          while (queue.length && !closed) await stream.writeSSE({ data: JSON.stringify(queue.shift()) });
          if (closed) break;
          await new Promise<void>((r) => (wake = r));
          wake = null;
        }
      } finally {
        clearInterval(ping);
        remove();
      }
    });
  });

  // ---------- Bot API ----------
  app.post('/bot/notify', (c) => {
    const auth = c.req.header('authorization');
    const botId = auth?.startsWith('Bearer ') ? crew.botByToken(auth.slice(7).trim()) : null;
    if (!botId) return c.text('unauthorized\n', 401);
    crew.notify(botId);
    return c.body(null, 204);
  });

  // ---------- 前端静态文件 ----------
  const dist = deps.webDist;
  if (dist && existsSync(path.join(dist, 'index.html'))) {
    const indexHtml = readFileSync(path.join(dist, 'index.html'), 'utf8');
    app.use('/assets/*', serveStatic({ root: path.relative(process.cwd(), dist) }));
    app.get('*', async (c, next) => {
      if (c.req.path.startsWith('/api/') || c.req.path.startsWith('/bot/')) return next();
      const file = path.join(dist, path.normalize(c.req.path).replace(/^(\.\.[/\\])+/, ''));
      if (file.startsWith(dist + path.sep) && isFile(file)) {
        return serveStatic({ root: path.relative(process.cwd(), dist) })(c, next);
      }
      return c.html(indexHtml);
    });
  }

  app.notFound((c) => fail(c, 'NOT_FOUND', `没有 ${c.req.method} ${c.req.path}`));
  return app;
}
