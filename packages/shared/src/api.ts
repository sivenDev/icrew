// 用户 API 的请求/响应、错误码、SSE 事件（docs/design.md 8.2、8.3、8.4）。
import { z } from 'zod';
import { Approval, Bot, BotId, Chat, ChatId, Machine, Message, PermissionMode, AgentKind } from './models.ts';

export const ErrorCode = z.enum([
  'UNAUTHORIZED',
  'FORBIDDEN',
  'VALIDATION',
  'NOT_FOUND',
  'BOT_EXISTS',
  'BOT_BUSY',
  'MACHINE_OFFLINE',
  'APPROVAL_STALE',
  'RATE_LIMITED',
  'HERDR_UNAVAILABLE',
  'INTERNAL',
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const ERROR_STATUS: Record<ErrorCode, number> = {
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  VALIDATION: 400,
  NOT_FOUND: 404,
  BOT_EXISTS: 409,
  BOT_BUSY: 409,
  MACHINE_OFFLINE: 503,
  APPROVAL_STALE: 409,
  RATE_LIMITED: 429,
  HERDR_UNAVAILABLE: 503,
  INTERNAL: 500,
};

export const ApiError = z.object({ error: z.object({ code: ErrorCode, message: z.string() }) });
export type ApiError = z.infer<typeof ApiError>;

// ---- 认证 ----
export const LoginRequest = z.object({ token: z.string().min(1).max(256) });
export type LoginRequest = z.infer<typeof LoginRequest>;
export const MeResponse = z.object({ ok: z.literal(true) });
export type MeResponse = z.infer<typeof MeResponse>;

// ---- Bot ----
export const CreateBotRequest = z.object({
  id: BotId,
  name: z.string().min(1).max(64),
  role: z.string().max(200).default(''),
  persona: z.string().max(4000).default(''),
  agent: AgentKind.default('claude'),
  machine: z.string().nullable(),
  cwd: z.string().startsWith('/', 'cwd 必须是绝对路径'),
  permissionMode: PermissionMode.default('default'),
});
export type CreateBotRequest = z.input<typeof CreateBotRequest>;

export const UpdateBotRequest = z.object({
  name: z.string().min(1).max(64).optional(),
  role: z.string().max(200).optional(),
  persona: z.string().max(4000).optional(),
});
export type UpdateBotRequest = z.infer<typeof UpdateBotRequest>;

export const ScreenResponse = z.object({ text: z.string(), complete: z.boolean(), terminal: z.string() });
export type ScreenResponse = z.infer<typeof ScreenResponse>;

// ---- 会话与消息 ----
export const MessagesPageQuery = z.object({
  beforeSeq: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export const MessagesPage = z.object({ messages: z.array(Message), hasMore: z.boolean(), rev: z.number().int().nonnegative() });
export type MessagesPage = z.infer<typeof MessagesPage>;

export const SyncQuery = z.object({ afterRev: z.coerce.number().int().nonnegative() });
export const SyncResponse = z.object({ messages: z.array(Message), rev: z.number().int().nonnegative() });
export type SyncResponse = z.infer<typeof SyncResponse>;

export const SendMessageRequest = z.object({
  text: z.string().min(1).max(100_000),
  clientId: z.string().min(1).max(64),
});
export type SendMessageRequest = z.infer<typeof SendMessageRequest>;

export const ReadRequest = z.object({ throughSeq: z.number().int().nonnegative() });
export type ReadRequest = z.infer<typeof ReadRequest>;

// ---- 审批 ----
export const ResolveApprovalRequest = z.object({
  optionId: z.string().min(1),
  /** 只在该选项 allowsNote 时接受 */
  note: z.string().max(4000).optional(),
});
export type ResolveApprovalRequest = z.infer<typeof ResolveApprovalRequest>;

// ---- SSE ----
// 只用默认的 message 帧，data 是一个 ServerEvent JSON；每 15 秒一行 `: ping`。
// Bot / Chat / Approval / Machine 按 ver 合并，Message 按 rev 合并，大的赢。
export const ServerEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), serverTime: z.string() }),
  z.object({ type: z.literal('message.upsert'), message: Message }),
  z.object({ type: z.literal('bot.upsert'), bot: Bot }),
  z.object({ type: z.literal('bot.removed'), botId: BotId }),
  z.object({ type: z.literal('chat.upsert'), chat: Chat }),
  z.object({ type: z.literal('chat.removed'), chatId: ChatId }),
  z.object({ type: z.literal('approval.upsert'), approval: Approval }),
  z.object({ type: z.literal('machine.upsert'), machine: Machine }),
]);
export type ServerEvent = z.infer<typeof ServerEvent>;

// ---- Bot API ----
// bot 消息正文只经 outbox 拉取入库；HTTP 只有 POST /bot/notify（无正文，204）。

/** 前端调用路径一览，方便两边对照。 */
export const API = {
  login: '/api/login',
  logout: '/api/logout',
  me: '/api/me',
  machines: '/api/machines',
  bots: '/api/bots',
  bot: (id: string) => `/api/bots/${id}`,
  botStart: (id: string) => `/api/bots/${id}/start`,
  botStop: (id: string) => `/api/bots/${id}/stop`,
  botInterrupt: (id: string) => `/api/bots/${id}/interrupt`,
  botScreen: (id: string) => `/api/bots/${id}/screen`,
  chats: '/api/chats',
  chatMessages: (id: string) => `/api/chats/${id}/messages`,
  chatSync: (id: string) => `/api/chats/${id}/sync`,
  chatRead: (id: string) => `/api/chats/${id}/read`,
  approvals: '/api/approvals',
  approval: (id: string) => `/api/approvals/${id}`,
  events: '/api/events',
} as const;
