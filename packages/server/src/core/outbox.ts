// bot outbox 文件（docs/design.md 4.2、10.4）：头部（`chat: …`、`ts: …`、`type: …`、`turn: …`、`option: …`）、空行、正文。
import { BotMsgId } from '@crew/shared';

export const OUTBOX_FILE = /^([0-9]{8}T[0-9]{6}\.[0-9]{9}Z-[0-9a-f]{16})\.msg$/;

export function outboxDir(home: string, botId: string): string {
  return `${home}/.crew/outbox/${botId}`;
}

/** 回合标记文件：Server 开群回合前写入 `<chat> <cycleId> <turnId>`，crew 脚本据此给消息加 turn 头 */
export function turnMarkerPath(home: string, botId: string): string {
  return `${home}/.crew/turn/${botId}`;
}

export const NEED_QUESTION_MAX = 300;
export const NEED_OPTION_MAX = 100;

const TURN_ID = /^[A-Za-z0-9_-]{1,64}$/;
const KNOWN = new Set(['chat', 'ts', 'type', 'turn', 'option', 'relay']);
const RELAY_ID = /^[A-Za-z0-9_-]{1,64}$/;

export type OutboxType = 'say' | 'pass' | 'need' | 'message';

export type ParsedOutbox =
  | {
      ok: true;
      type: OutboxType;
      chat: string;
      ts?: string;
      /** say：正文；need：问题；pass：空 */
      text: string;
      turn?: { cycleId: string; turnId: string };
      /** message：发送时处在哪个转发回合里（crew.sh 从转发标记读） */
      relay?: string;
      /** need 的选项 */
      options: string[];
    }
  | { ok: false; reason: string };

export function parseOutboxFile(content: string): ParsedOutbox {
  const sep = content.indexOf('\n\n');
  if (sep < 0) return { ok: false, reason: '没有头部' };
  const headers = new Map<string, string>();
  const options: string[] = [];
  for (const line of content.slice(0, sep).split('\n')) {
    const m = /^([a-z]+): (.*)$/u.exec(line);
    if (!m) return { ok: false, reason: `头部格式不对：${line.slice(0, 80)}` };
    const [, key, value] = m as unknown as [string, string, string];
    if (!KNOWN.has(key)) return { ok: false, reason: `未知的头部字段：${key}` };
    if (key === 'option') options.push(value);
    else if (headers.has(key)) return { ok: false, reason: `重复的头部字段：${key}` };
    else headers.set(key, value);
  }
  const chat = headers.get('chat');
  if (!chat) return { ok: false, reason: '缺少 chat' };
  const rawType = headers.get('type') ?? 'say';
  if (rawType !== 'say' && rawType !== 'pass' && rawType !== 'need' && rawType !== 'message')
    return { ok: false, reason: `未知的消息类型：${rawType.slice(0, 20)}` };
  const type: OutboxType = rawType;
  const text = content.slice(sep + 2);
  let turn: { cycleId: string; turnId: string } | undefined;
  const rawTurn = headers.get('turn');
  if (rawTurn !== undefined) {
    const [cycleId, turnId, extra] = rawTurn.split(' ');
    if (!cycleId || !turnId || extra !== undefined || !TURN_ID.test(cycleId) || !TURN_ID.test(turnId)) return { ok: false, reason: 'turn 头格式不对' };
    turn = { cycleId, turnId };
  }
  const relay = headers.get('relay');
  if (relay !== undefined) {
    if (type !== 'message') return { ok: false, reason: '只有 message 可以带 relay 头' };
    if (!RELAY_ID.test(relay)) return { ok: false, reason: 'relay 头格式不对' };
  }
  if ((type === 'say' || type === 'message') && text.length === 0) return { ok: false, reason: '正文为空' };
  if (type !== 'need' && options.length > 0) return { ok: false, reason: '只有 need 可以带选项' };
  if (type === 'need') {
    const q = text.trim();
    if (!q) return { ok: false, reason: '决策卡片没有问题' };
    if ([...q].length > NEED_QUESTION_MAX) return { ok: false, reason: `问题超过 ${NEED_QUESTION_MAX} 字` };
    if (options.length < 2 || options.length > 6) return { ok: false, reason: `选项要 2–6 个（现在 ${options.length} 个）` };
    for (const o of options) {
      if (!o.trim()) return { ok: false, reason: '有空选项' };
      if ([...o].length > NEED_OPTION_MAX) return { ok: false, reason: `选项超过 ${NEED_OPTION_MAX} 字` };
    }
    if (new Set(options).size !== options.length) return { ok: false, reason: '选项重复' };
  }
  const ts = headers.get('ts');
  return {
    ok: true,
    type,
    chat,
    ...(ts ? { ts } : {}),
    text: type === 'need' ? text.trim() : text,
    ...(turn ? { turn } : {}),
    ...(relay ? { relay } : {}),
    options,
  };
}

export function isBotMsgId(id: string): boolean {
  return BotMsgId.safeParse(id).success;
}
