// 前后端共用的数据模型（docs/design.md 8.2）。改这里就是改契约，提交说明里写清楚。
import { z } from 'zod';

/** bot id：终端名 `crew-<id>` 不能超过 32 个字符。 */
export const BotId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,26}$/, 'bot id 只能用小写字母、数字和 -，最长 27 个字符');
export const DmChatId = z.string().regex(/^dm-[a-z0-9][a-z0-9-]{0,26}$/);
/** 群 id：`room-` + 8 位 [a-z2-7]，随机生成，删除后不复用（docs/design.md 10.2）。 */
export const RoomChatId = z.string().regex(/^room-[a-z2-7]{8}$/);
export const ChatId = z.union([DmChatId, RoomChatId]);
export const ROOM_MAX_MEMBERS = 6;
export const EntityId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
/** bot 侧 outbox 消息 id：`<UTC YYYYMMDDTHHMMSS>.<9 位纳秒>Z-<16 位 hex>`，字典序即时间顺序（docs/design.md 4.2）。 */
export const BotMsgId = z.string().regex(/^[0-9]{8}T[0-9]{6}\.[0-9]{9}Z-[0-9a-f]{16}$/);

export const Trust = z.enum(['user', 'bot', 'system']);
export type Trust = z.infer<typeof Trust>;

export const AgentKind = z.enum(['claude', 'codex']);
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
  /** 已用新版 brief 启动过，可以加入群（docs/design.md 10.10）；false 时界面提示「重启这个 bot 以启用群聊」 */
  roomsEnabled: z.boolean(),
  /** 能收发 bot→bot 消息（docs/design.md 11.2）；false 时提示「重启以启用 bot 互发消息」 */
  relayEnabled: z.boolean(),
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

const ChatCommon = {
  title: z.string(),
  /** text 截断到 200 字 */
  lastMessage: z.object({ text: z.string(), ts: z.string(), fromKind: FromKind }).optional(),
  lastSeq: z.number().int().nonnegative(),
  readThroughSeq: z.number().int().nonnegative(),
  unread: z.number().int().nonnegative(),
  ver: z.number(),
};

export const DmChat = z.object({ id: DmChatId, kind: z.literal('dm'), botId: BotId, ...ChatCommon });
export type DmChat = z.infer<typeof DmChat>;

/**
 * 一个回合的结果（docs/design.md 10.2）：
 * spoke 回合内有 say/need 入库；passed 正常结束但没发言；busy 忙，被跳过（消息已暂存）；
 * failed 终端结束/机器断线/出错/明确没送进去；timeout 20 分钟没结束；unknown 发送结果未知（不重发）。
 */
export const TurnResult = z.enum(['spoke', 'passed', 'busy', 'failed', 'timeout', 'unknown']);
export type TurnResult = z.infer<typeof TurnResult>;

/** 当前回合的阶段：等 bot 空闲 / 发提示 / 干活 / 等审批 / 拉取入库。 */
export const TurnPhase = z.enum(['waiting', 'sending', 'working', 'blocked', 'collecting']);
export type TurnPhase = z.infer<typeof TurnPhase>;

/** 一次讨论（cycle）：最多 3 个轮次（round），每个轮次里候选成员各有一个回合（turn）。 */
export const RoomCycle = z.object({
  id: EntityId,
  /** 开启这次讨论的第一条待处理用户消息 */
  triggerMessageId: EntityId,
  /** stopping：用户点了停止；superseding：来了新消息，当前回合结束后开新讨论 */
  state: z.enum(['running', 'stopping', 'superseding']),
  /** 开启时的成员快照；候选人 = 快照 ∩ 当前成员 */
  members: z.array(BotId),
  round: z.number().int().min(1).max(3),
  /** 本次讨论计数的发言条数（say + need） */
  spoken: z.number().int().nonnegative(),
  current: z
    .object({
      botId: BotId,
      phase: TurnPhase,
      since: z.string(),
      /** waiting 时的截止时间 */
      waitUntil: z.string().optional(),
    })
    .nullable(),
  /** 本轮还没轮到的成员（按顺序） */
  queue: z.array(BotId),
  /** 每个成员在本次讨论里最近一个回合的结果 */
  results: z.record(z.string(), z.object({ result: TurnResult, at: z.string() })),
});
export type RoomCycle = z.infer<typeof RoomCycle>;

export const RoomChat = z.object({
  id: RoomChatId,
  kind: z.literal('room'),
  /** 群目标，可为空；写进每次回合提示 */
  goal: z.string(),
  /** 入群顺序，0–6 个（删 bot 后可能为 0） */
  members: z.array(BotId).max(ROOM_MAX_MEMBERS),
  /** 当前讨论；没有讨论时为 null */
  cycle: RoomCycle.nullable(),
  /** 已经交给 bot 处理过的讨论请求水位（讨论的第一个回合结束后推进） */
  dispatchedThroughSeq: z.number().int().nonnegative(),
  /** seq > dispatchedThroughSeq 的讨论请求条数；cycle 为 null 且 > 0 时显示「继续讨论」 */
  pendingUserCount: z.number().int().nonnegative(),
  ...ChatCommon,
});
export type RoomChat = z.infer<typeof RoomChat>;

export const Chat = z.discriminatedUnion('kind', [DmChat, RoomChat]);
export type Chat = z.infer<typeof Chat>;

/** delivered 只表示「已送入终端」，不代表 Agent 已读。 */
export const Delivery = z.enum(['queued', 'sending', 'delivered', 'failed', 'unknown']);
export type Delivery = z.infer<typeof Delivery>;

export const NEED_MAX_OPTIONS = 6;
export const NeedCard = z.object({
  /** ≤ 300 字 */
  question: z.string().max(300),
  /** 2–6 个，每个 ≤ 100 字、单行 */
  options: z.array(z.string().min(1).max(100)).min(2).max(NEED_MAX_OPTIONS),
  answer: z
    .object({
      /** 选中的选项原文；自由回答时为 null */
      option: z.string().nullable(),
      text: z.string().optional(),
      /** 回答这张卡片的用户消息 */
      messageId: EntityId,
      answeredAt: z.string(),
    })
    .optional(),
});
export type NeedCard = z.infer<typeof NeedCard>;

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
  /** notice：Server 的系统提示（bot 启动、断线、审批结果……）；need：bot 发出的决策卡片 */
  type: z.enum(['text', 'notice', 'need']),
  /** Markdown */
  text: z.string(),
  /** 用户消息的幂等键（前端生成） */
  clientId: z.string().optional(),
  /** bot 消息在 outbox 里的 id（去重键） */
  botMsgId: BotMsgId.optional(),
  /** bot 侧写入时间，仅供参考；排序和显示用 ts（Server 收到的时间） */
  botTs: z.string().optional(),
  /** 需要投递进终端的消息才有：用户发给 bot 的消息、bot→bot 消息（relay）；普通 bot 消息没有 */
  delivery: Delivery.optional(),
  /** failed / unknown 的原因 */
  deliveryNote: z.string().optional(),
  /** Server 解析出的被 @ 的 botId（@全体 已展开）；前端据此高亮 */
  mentions: z.array(BotId).optional(),
  /** 回答决策卡片 → need 消息 id；审批附言 → `approval:<id>` */
  replyTo: z.string().optional(),
  /** 审批附言：只发给这个 bot（刷新后审批可能已不在内存，前端据此显示「对 X 的审批说明」） */
  noteTo: BotId.optional(),
  /** bot→bot 消息（crew message，docs/design.md 11.4）：在目标的 DM 里，from 是发送者；有 delivery，没有「重试」 */
  relay: z.object({ from: BotId, hop: z.number().int().min(1).max(2) }).optional(),
  /** type = need */
  need: NeedCard.optional(),
  /** bot 发往已退出/已删除的群的消息转进它的 DM 时，记原群 id */
  redirectedFrom: RoomChatId.optional(),
  /** 群里 bot 消息的回合关联；current=false 表示迟到或历史回合的消息（不计数、不影响发言资格） */
  turn: z.object({ cycleId: z.string(), turnId: z.string(), current: z.boolean() }).optional(),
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
