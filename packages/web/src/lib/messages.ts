import type { Bot, BotStatus, Message } from '@crew/shared';
import { getQueuedReason } from './format.ts';

export type MessageRenderKind = 'need' | 'notice' | 'relay' | 'user' | 'bot';

/**
 * Determine which UI branch renders a message.
 * `relay` is checked before `user` / `bot` so bot→bot messages are always isolated
 * from user-message affordances (specifically retry/resend buttons).
 */
export function classifyMessageRenderKind(message: Message): MessageRenderKind {
  if (message.type === 'need' && message.need) {
    return 'need';
  }
  if (message.type === 'notice' || message.from.kind === 'system') {
    return 'notice';
  }
  if (message.relay) {
    return 'relay';
  }
  if (message.from.kind === 'user') {
    return 'user';
  }
  return 'bot';
}

export interface RelayDeliveryView {
  tone: 'queued' | 'sending' | 'delivered' | 'failed' | 'unknown';
  label: string;
  note?: string;
  /** Relay messages MUST NEVER show retry/resend buttons (would become user trust). */
  canRetry: false;
}

export function getRelayDeliveryView(
  message: Pick<Message, 'delivery' | 'deliveryNote'>,
  targetBotStatus?: BotStatus,
): RelayDeliveryView | null {
  if (!message.delivery) return null;
  const note = message.deliveryNote?.trim() || undefined;
  switch (message.delivery) {
    case 'queued':
      return { tone: 'queued', label: getQueuedReason(targetBotStatus), note, canRetry: false };
    case 'sending':
      return { tone: 'sending', label: '发送中…', note, canRetry: false };
    case 'delivered':
      return { tone: 'delivered', label: '已送达', note, canRetry: false };
    case 'failed':
      return { tone: 'failed', label: '投递失败', note, canRetry: false };
    case 'unknown':
      return { tone: 'unknown', label: '投递结果未知', note, canRetry: false };
  }
}

export interface RelayHeaderInfo {
  senderId: string;
  senderName: string;
  senderBot?: Bot;
  senderLabel: string;
  hop: number;
  isReply: boolean;
}

export function getRelayHeaderInfo(message: Message, bots: Record<string, Bot>): RelayHeaderInfo {
  const senderId = message.relay?.from ?? message.from.id ?? 'bot';
  const senderBot = bots[senderId];
  const senderName = senderBot?.name ?? senderId;
  const hop = message.relay?.hop ?? 1;
  return {
    senderId,
    senderName,
    senderBot,
    senderLabel: `来自 ${senderName}（bot）`,
    hop,
    isReply: hop === 2,
  };
}
