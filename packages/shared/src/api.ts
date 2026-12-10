// 用户 API 的请求/响应、错误码、SSE 事件（docs/design.md 8.2、8.3、8.4）。
import { z } from 'zod';
import { Approval, Bot, BotId, Chat, ChatId, FromKind, Machine, Message, PermissionMode, AgentKind, ROOM_MAX_MEMBERS } from './models.ts';

export const ErrorCode = z.enum([
  'UNAUTHORIZED',
  'FORBIDDEN',
  'VALIDATION',
  'NOT_FOUND',
  'BOT_EXISTS',
  'BOT_BUSY',
  /** 旧版本启动的 bot 不能加入群，重启后升级（docs/design.md 10.10） */
  'BOT_OUTDATED',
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
  BOT_OUTDATED: 409,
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
export const CreateBotRequest = z
  .object({
    id: BotId,
    name: z.string().min(1).max(64),
    role: z.string().max(200).default(''),
    persona: z.string().max(4000).default(''),
    agent: AgentKind.default('claude'),
    machine: z.string().nullable(),
    cwd: z.string().startsWith('/', 'cwd 必须是绝对路径'),
    permissionMode: PermissionMode.default('default'),
  })
  .refine((r): boolean => !(r.agent === 'codex' && r.permissionMode === 'acceptEdits'), {
    message: 'Codex 只支持 default 和 bypass 两种权限模式',
    path: ['permissionMode'],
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

// ---- 搜索（docs/design.md 11.6） ----
export const SearchQuery = z.object({
  q: z.string().trim().min(1, '搜索词不能为空').max(100),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export const SearchHit = z.object({
  chatId: ChatId,
  messageId: z.string(),
  seq: z.number().int().positive(),
  ts: z.string(),
  from: z.object({ kind: FromKind, id: z.string().optional() }),
  /** 命中处前后约 60 个字符，换行折成空格 */
  snippet: z.string(),
});
export type SearchHit = z.infer<typeof SearchHit>;
export const SearchResponse = z.object({ chats: z.array(Chat), messages: z.array(SearchHit) });
export type SearchResponse = z.infer<typeof SearchResponse>;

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

// ---- 群（docs/design.md 10.3） ----
const RoomMembers = z
  .array(BotId)
  .min(1, '群里至少要有 1 个 bot')
  .max(ROOM_MAX_MEMBERS, `群里最多 ${ROOM_MAX_MEMBERS} 个 bot`)
  .refine((a) => new Set(a).size === a.length, '成员不能重复');

export const CreateRoomRequest = z.object({
  title: z.string().trim().min(1).max(64),
  goal: z.string().max(2000).default(''),
  members: RoomMembers,
});
export type CreateRoomRequest = z.input<typeof CreateRoomRequest>;

export const UpdateRoomRequest = z.object({
  title: z.string().trim().min(1).max(64).optional(),
  goal: z.string().max(2000).optional(),
  members: RoomMembers.optional(),
});
export type UpdateRoomRequest = z.infer<typeof UpdateRoomRequest>;

/** option 必须与卡片上的某个选项完全相同；option 为空时 text 必填。 */
export const AnswerNeedRequest = z
  .object({
    option: z.string().min(1).max(100).optional(),
    text: z.string().trim().min(1).max(2000).optional(),
    clientId: z.string().min(1).max(64),
  })
  .refine((r) => r.option !== undefined || r.text !== undefined, '选一个选项或写一个回答');
export type AnswerNeedRequest = z.infer<typeof AnswerNeedRequest>;

export const AnswerNeedResponse = z.object({ answer: Message, need: Message });
export type AnswerNeedResponse = z.infer<typeof AnswerNeedResponse>;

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
  rooms: '/api/rooms',
  room: (id: string) => `/api/rooms/${id}`,
  roomStop: (id: string) => `/api/rooms/${id}/stop`,
  roomContinue: (id: string) => `/api/rooms/${id}/continue`,
  roomDiscardPending: (id: string) => `/api/rooms/${id}/discard-pending`,
  needAnswer: (chatId: string, messageId: string) => `/api/chats/${chatId}/needs/${messageId}/answer`,
  chatMessages: (id: string) => `/api/chats/${id}/messages`,
  chatSync: (id: string) => `/api/chats/${id}/sync`,
  chatRead: (id: string) => `/api/chats/${id}/read`,
  approvals: '/api/approvals',
  approval: (id: string) => `/api/approvals/${id}`,
  events: '/api/events',
  search: '/api/search',
} as const;
