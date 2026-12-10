import type {
  AgentKind,
  ApprovalKind,
  ApprovalState,
  Bot,
  BotState,
  BotStatus,
  PermissionMode,
  TurnPhase,
  TurnResult,
} from '@crew/shared';

export interface AgentPermissionOption {
  value: PermissionMode;
  label: string;
  desc: string;
}

const CLAUDE_PERMISSION_OPTIONS: readonly AgentPermissionOption[] = [
  { value: 'default', label: 'default', desc: '默认审批' },
  { value: 'acceptEdits', label: 'acceptEdits', desc: '自动改文件' },
  { value: 'bypass', label: 'bypass', desc: '跳过审批' },
];

const CODEX_PERMISSION_OPTIONS: readonly AgentPermissionOption[] = [
  { value: 'default', label: 'default', desc: '沙箱可写，越界审批' },
  { value: 'bypass', label: 'bypass', desc: '跳过审批与沙箱' },
];

export function getPermissionOptionsForAgent(agent: AgentKind): readonly AgentPermissionOption[] {
  return agent === 'codex' ? CODEX_PERMISSION_OPTIONS : CLAUDE_PERMISSION_OPTIONS;
}

export function normalizePermissionModeForAgent(
  agent: AgentKind,
  current: PermissionMode,
): PermissionMode {
  if (agent === 'codex' && current === 'acceptEdits') {
    return 'default';
  }
  return current;
}

export function formatAgentLabel(agent: AgentKind): string {
  return agent === 'codex' ? 'Codex' : 'Claude';
}

export const BOT_ID_REGEX = /^[a-z0-9][a-z0-9-]{0,26}$/;

export function validateBotId(id: string): string | null {
  if (!id) return '请填写 bot ID';
  if (!BOT_ID_REGEX.test(id)) {
    return '只能用小写字母、数字和 -，必须以字母或数字开头，最长 27 个字符';
  }
  return null;
}

export function validateCwd(cwd: string): string | null {
  if (!cwd.trim()) return '请填写工作目录';
  if (!cwd.startsWith('/')) return 'cwd 必须是绝对路径（以 / 开头）';
  return null;
}

export function formatBotStateLabel(status: BotStatus): string {
  switch (status.state) {
    case 'idle':
      return '空闲';
    case 'done':
      return '已完成';
    case 'working':
      return status.msg ? `工作中 · ${status.msg}` : '工作中';
    case 'blocked':
      if (status.blockedKind === 'auth') return '需要登录';
      if (status.blockedKind === 'question') return '等待回答';
      if (status.blockedKind === 'permission') return '等待审批';
      return '等待处理';
    case 'error':
      return status.msg ? `出错 · ${status.msg}` : '出错';
    case 'starting':
      return '启动中';
    case 'stopped':
      return '已停止';
  }
}

export function getQueuedReason(status?: BotStatus): string {
  if (!status) return '排队中';
  if (!status.machineOnline) return '排队中（机器断线）';
  if (status.state === 'blocked') {
    return status.blockedKind === 'auth' ? '排队中（需要登录）' : '排队中（bot 在审批）';
  }
  if (status.state === 'stopped') return '排队中（未启动）';
  if (status.state === 'starting') return '排队中（启动中）';
  return '排队中';
}

export function formatApprovalKindLabel(kind: ApprovalKind): string {
  switch (kind) {
    case 'permission':
      return '权限审批';
    case 'question':
      return '等待选择';
    case 'auth':
      return '需要登录';
    case 'unknown':
      return '未知提示框';
  }
}

export function formatApprovalStateLabel(state: ApprovalState, resolvedWith?: string): string {
  switch (state) {
    case 'pending':
      return '待处理';
    case 'resolving':
      return '正在提交…';
    case 'resolved':
      return resolvedWith ? `已处理：${resolvedWith}` : '已处理';
    case 'expired':
      return '提示框已经变了';
    case 'failed':
      return '操作失败，请去看屏幕';
  }
}

export function isActiveApproval(state: ApprovalState): boolean {
  return state === 'pending' || state === 'resolving';
}

export function isBotRunning(state: BotState): boolean {
  return state !== 'stopped';
}

export function formatMachineName(bot: Pick<Bot, 'machine'>): string {
  return bot.machine ?? '本机';
}

export function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (sameDay) return `${hh}:${mm}`;

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();
  if (isYesterday) return `昨天 ${hh}:${mm}`;

  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const da = String(date.getDate()).padStart(2, '0');
  return `${mo}-${da} ${hh}:${mm}`;
}

export function formatFullTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/** Extract token from URL fragment if on /login#token=... */
export function extractLoginFragmentToken(pathname: string, hash: string): string | null {
  if (pathname !== '/login') return null;
  if (!hash || hash.length <= 1) return null;
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  const params = new URLSearchParams(raw);
  const token = params.get('token')?.trim();
  return token ? token : null;
}

/**
 * Determine whether pressing Enter in the chat composer should submit (W5).
 * Touch/coarse-pointer devices insert a newline on Enter and submit via button;
 * desktop devices submit on Enter and insert a newline on Shift+Enter.
 */
export function shouldSubmitOnEnter(opts: {
  key: string;
  shiftKey: boolean;
  isComposing: boolean;
  isCoarsePointer: boolean;
}): boolean {
  return opts.key === 'Enter' && !opts.shiftKey && !opts.isComposing && !opts.isCoarsePointer;
}

export function formatTurnPhase(phase: TurnPhase, waitUntil?: string, nowMs = Date.now()): string {
  switch (phase) {
    case 'waiting': {
      if (waitUntil) {
        const remainSec = Math.max(0, Math.ceil((Date.parse(waitUntil) - nowMs) / 1000));
        if (Number.isFinite(remainSec) && remainSec > 0) {
          const min = Math.floor(remainSec / 60);
          const sec = remainSec % 60;
          return min > 0 ? `等待中（剩 ${min}分${String(sec).padStart(2, '0')}秒）` : `等待中（剩 ${sec}秒）`;
        }
      }
      return '等待中';
    }
    case 'sending':
      return '发送中';
    case 'working':
      return '思考中';
    case 'blocked':
      return '等审批';
    case 'collecting':
      return '整理中';
  }
}

/** Label for recent (<30s) member turn result badge in room member strip. */
export function formatTurnResultBadge(result: TurnResult): string | null {
  switch (result) {
    case 'passed':
      return '跳过';
    case 'busy':
      return '忙';
    case 'failed':
      return '失败';
    case 'timeout':
      return '超时';
    case 'unknown':
      return '未知';
    case 'spoke':
      return null;
  }
}

export function isRecentTimestamp(iso: string, nowMs = Date.now(), windowMs = 30_000): boolean {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return false;
  const diff = nowMs - ts;
  return diff >= -5000 && diff <= windowMs;
}

export function parseApprovalReplyId(replyTo?: string): string | null {
  if (!replyTo || !replyTo.startsWith('approval:')) return null;
  const id = replyTo.slice('approval:'.length);
  return id.length > 0 ? id : null;
}
