// bot outbox 文件（docs/design.md 4.2）：`chat: …`、`ts: …`、空行、正文。
import { BotMsgId } from '@crew/shared';

export const OUTBOX_FILE = /^([0-9]{8}T[0-9]{6}\.[0-9]{9}Z-[0-9a-f]{16})\.msg$/;

export function outboxDir(home: string, botId: string): string {
  return `${home}/.crew/outbox/${botId}`;
}

export type ParsedOutbox = { ok: true; chat: string; ts?: string; text: string } | { ok: false; reason: string };

export function parseOutboxFile(content: string): ParsedOutbox {
  const sep = content.indexOf('\n\n');
  if (sep < 0) return { ok: false, reason: '没有头部' };
  const headers = new Map<string, string>();
  for (const line of content.slice(0, sep).split('\n')) {
    const m = /^([a-z]+): (.*)$/u.exec(line);
    if (!m) return { ok: false, reason: `头部格式不对：${line.slice(0, 80)}` };
    headers.set(m[1]!, m[2]!);
  }
  const chat = headers.get('chat');
  if (!chat) return { ok: false, reason: '缺少 chat' };
  const text = content.slice(sep + 2);
  if (text.length === 0) return { ok: false, reason: '正文为空' };
  const ts = headers.get('ts');
  return ts ? { ok: true, chat, ts, text } : { ok: true, chat, text };
}

export function isBotMsgId(id: string): boolean {
  return BotMsgId.safeParse(id).success;
}
