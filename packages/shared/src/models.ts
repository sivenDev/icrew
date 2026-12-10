// 前后端共用的数据模型（docs/design.md 8.2）。改这里就是改契约，提交说明里写清楚。
import { z } from 'zod';

/** bot id：终端名 `crew-<id>` 不能超过 32 个字符。 */
export const BotId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,26}$/, 'bot id 只能用小写字母、数字和 -，最长 27 个字符');
export const ChatId = z.string().regex(/^dm-[a-z0-9][a-z0-9-]{0,26}$/);
export const EntityId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
/** bot 侧 outbox 消息 id：`<UTC YYYYMMDDTHHMMSS>.<9 位纳秒>Z-<16 位 hex>`，字典序即时间顺序（docs/design.md 4.2）。 */
export const BotMsgId = z.string().regex(/^[0-9]{8}T[0-9]{6}\.[0-9]{9}Z-[0-9a-f]{16}$/);

export const Trust = z.enum(['user', 'bot', 'system']);
export type Trust = z.infer<typeof Trust>;

export const AgentKind = z.enum(['claude']);
export type AgentKind = z.infer<typeof AgentKind>;

export const PermissionMode = z.enum(['default', 'acceptEdits', 'bypass']);
export type PermissionMode = z.infer<typeof PermissionMode>;

export const BotState = z.enum(['stopped', 'starting', 'idle', 'working', 'done', 'blocked', 'error']);
export type BotState = z.infer<typeof BotState>;

export const BlockedKind = z.enum(['permission', 'question', 'auth', 'unknown']);
export type BlockedKind = z.infer<typeof BlockedKind>;

export const BotStatus = z.object({
  state: BotState,
  blockedKind: BlockedKind.optional(),
  /** Agent 自己报的状态文字 */
  msg: z.string().optional(),
  machineOnline: z.boolean(),
  /** 待投递的用户消息数 */
  queued: z.number().int().nonnegative(),
});
export type BotStatus = z.infer<typeof BotStatus>;

export const Bot = z.object({
  id: BotId,
  name: z.string().min(1).max(64),
  role: z.string().max(200),
  persona: z.string().max(4000),
  agent: AgentKind,
  /** null = Server 本机；否则 hc machine 名 */
  machine: z.string().nullable(),
  /** 绝对路径 */
  cwd: z.string(),
  permissionMode: PermissionMode,
  /** 当前或最后一个终端地址（终端结束后保留，便于看最后画面） */
  terminal: z.string().nullable(),
  status: BotStatus,
  createdAt: z.string(),
  ver: z.number(),
});
export type Bot = z.infer<typeof Bot>;

export const Machine = z.object({
  name: z.string(),
  local: z.boolean(),
  online: z.boolean(),
  ver: z.number(),
});
export type Machine = z.infer<typeof Machine>;

export const FromKind = z.enum(['user', 'bot', 'system']);
export type FromKind = z.infer<typeof FromKind>;

export const Chat = z.object({
  id: ChatId,
  kind: z.literal('dm'),
  botId: BotId,
  title: z.string(),
  /** text 截断到 200 字 */
  lastMessage: z.object({ text: z.string(), ts: z.string(), fromKind: FromKind }).optional(),
  lastSeq: z.number().int().nonnegative(),
  readThroughSeq: z.number().int().nonnegative(),
  unread: z.number().int().nonnegative(),
  ver: z.number(),
});
export type Chat = z.infer<typeof Chat>;

/** delivered 只表示「已送入终端」，不代表 Agent 已读。 */
export const Delivery = z.enum(['queued', 'sending', 'delivered', 'failed', 'unknown']);
export type Delivery = z.infer<typeof Delivery>;

export const Message = z.object({
  id: EntityId,
  chatId: ChatId,
  /** 会话内顺序，创建时分配，不变 */
  seq: z.number().int().positive(),
  /** 会话内变更号，每次创建或修改都递增 */
  rev: z.number().int().positive(),
  ts: z.string(),
  from: z.object({ kind: FromKind, id: z.string().optional() }),
  trust: Trust,
  /** notice：Server 的系统提示（bot 启动、断线、审批结果……） */
  type: z.enum(['text', 'notice']),
  /** Markdown */
  text: z.string(),
  /** 用户消息的幂等键（前端生成） */
  clientId: z.string().optional(),
  /** bot 消息在 outbox 里的 id（去重键） */
  botMsgId: BotMsgId.optional(),
  /** bot 侧写入时间，仅供参考；排序和显示用 ts（Server 收到的时间） */
  botTs: z.string().optional(),
  /** 只用于 user → bot */
  delivery: Delivery.optional(),
  /** failed / unknown 的原因 */
  deliveryNote: z.string().optional(),
});
export type Message = z.infer<typeof Message>;

export const ApprovalKind = z.enum(['permission', 'question', 'auth', 'unknown']);
export type ApprovalKind = z.infer<typeof ApprovalKind>;

export const ApprovalState = z.enum(['pending', 'resolving', 'resolved', 'expired', 'failed']);
export type ApprovalState = z.infer<typeof ApprovalState>;

export const ApprovalOption = z.object({
  id: z.string(),
  label: z.string(),
  detail: z.string().optional(),
  /** 如「don't ask again」类选项：会放宽之后所有同类操作 */
  warning: z.string().optional(),
  /** 拒绝类选项：界面提供「拒绝并说明」输入框；只有这类选项接受 note */
  allowsNote: z.boolean().optional(),
});
export type ApprovalOption = z.infer<typeof ApprovalOption>;

export const Approval = z.object({
  id: EntityId,
  botId: BotId,
  chatId: ChatId,
  kind: ApprovalKind,
  /** 解析出的问题（auth：需要登录的说明） */
  title: z.string(),
  /** 标题里的「from …」（子 agent） */
  source: z.string().optional(),
  /** 待执行的命令/操作正文，多行原样 */
  command: z.string().optional(),
  /** Agent 自己的风险说明 */
  explanation: z.string().optional(),
  /** 其余说明行 */
  body: z.array(z.string()),
  /** Server 识别的风险标签 */
  riskTags: z.array(z.string()),
  /** 屏幕原文 */
  screen: z.string(),
  /** unknown 时为兜底键；auth 时为空 */
  options: z.array(ApprovalOption),
  state: ApprovalState,
  /** 选中的选项 label */
  resolvedWith: z.string().optional(),
  createdAt: z.string(),
  ver: z.number(),
});
export type Approval = z.infer<typeof Approval>;
