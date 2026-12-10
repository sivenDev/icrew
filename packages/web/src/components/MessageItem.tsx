import { useState } from 'react';
import {
  AlertCircle,
  ArrowLeftRight,
  Check,
  Clock,
  CornerDownRight,
  HelpCircle,
  Loader2,
  RotateCcw,
  ShieldAlert,
  X,
} from 'lucide-react';
import type { Approval, Bot, BotStatus, Chat, Message } from '@crew/shared';
import type { LocalPendingSend } from '../context/CrewContext.tsx';
import { formatFullTime, getQueuedReason, parseApprovalReplyId } from '../lib/format.ts';
import { segmentTextByMentions } from '../lib/mentions.ts';
import {
  classifyMessageRenderKind,
  getRelayDeliveryView,
  getRelayHeaderInfo,
} from '../lib/messages.ts';
import { AgentBadge } from './AgentBadge.tsx';
import { NeedCardView } from './NeedCardView.tsx';
import { SafeMarkdown } from './SafeMarkdown.tsx';

interface MessageItemProps {
  message: Message;
  fallbackBotName: string;
  botStatus?: BotStatus;
  bots: Record<string, Bot>;
  chats: Record<string, Chat>;
  approvals: Record<string, Approval>;
  messagesById: Record<string, Message>;
  isRoom: boolean;
  onRetryDeliveredFailed: (text: string) => void;
}

export function MessageItem({
  message,
  fallbackBotName,
  botStatus,
  bots,
  chats,
  approvals,
  messagesById,
  isRoom,
  onRetryDeliveredFailed,
}: MessageItemProps) {
  const [confirmUnknownResend, setConfirmUnknownResend] = useState(false);
  const renderKind = classifyMessageRenderKind(message);

  // Need decision card (both DM and Room)
  if (renderKind === 'need' && message.need) {
    const askerId = message.from.id;
    const askerName = (askerId ? bots[askerId]?.name : undefined) ?? askerId ?? fallbackBotName;
    return <NeedCardView message={message} askerName={askerName} />;
  }

  // System / Notice message
  if (renderKind === 'notice') {
    return (
      <div className="my-2 flex justify-center px-2">
        <div className="max-w-[90%] rounded-full border border-slate-200/90 bg-slate-100/90 px-3.5 py-1 text-center text-xs leading-relaxed text-slate-600">
          <span>{message.text}</span>
          <span className="ml-2 text-[10px] text-slate-400 tabular-nums">
            {formatFullTime(message.ts)}
          </span>
        </div>
      </div>
    );
  }

  // Bot→Bot relay message (safe Markdown, delivery status, NO retry/resend button)
  if (renderKind === 'relay') {
    const relayInfo = getRelayHeaderInfo(message, bots);
    const deliveryView = getRelayDeliveryView(message, botStatus);

    return (
      <div className="flex flex-col items-start" data-message-kind="relay">
        <div className="mb-1 flex flex-wrap items-center gap-1.5 px-1 text-[11px] text-slate-500">
          <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-sky-700 text-[10px] font-bold text-white">
            {relayInfo.senderName.slice(0, 2).toUpperCase()}
          </span>
          <span className="font-semibold text-sky-900">{relayInfo.senderLabel}</span>
          {relayInfo.senderBot ? <AgentBadge agent={relayInfo.senderBot.agent} /> : null}
          <span className="inline-flex items-center gap-0.5 rounded bg-sky-100 px-1.5 py-0.5 text-[10px] font-semibold text-sky-800">
            <ArrowLeftRight className="h-2.5 w-2.5" />
            <span>bot 消息</span>
          </span>
          {relayInfo.isReply ? (
            <span
              title="第 2 跳回复（已达转发上限）"
              className="rounded bg-violet-100 px-1.5 py-0.5 text-[10px] font-semibold text-violet-800"
            >
              回复
            </span>
          ) : null}
          <span className="text-slate-400 tabular-nums">{formatFullTime(message.ts)}</span>
        </div>

        <div className="max-w-[92%] rounded-2xl rounded-tl-md border border-sky-200/90 bg-sky-50/55 px-4 py-3 text-sm text-slate-800 shadow-xs sm:max-w-[82%]">
          <SafeMarkdown content={message.text} mentions={message.mentions} />
        </div>

        {deliveryView ? (
          <div className="mt-1 flex flex-wrap items-center gap-1.5 px-1 text-[11px]">
            {deliveryView.tone === 'queued' ? (
              <span
                title={deliveryView.note}
                className="inline-flex items-center gap-1 font-medium text-amber-600"
              >
                <Clock className="h-3 w-3 shrink-0" />
                <span>{deliveryView.label}</span>
              </span>
            ) : null}
            {deliveryView.tone === 'sending' ? (
              <span
                title={deliveryView.note}
                className="inline-flex items-center gap-1 text-slate-500"
              >
                <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                <span>{deliveryView.label}</span>
              </span>
            ) : null}
            {deliveryView.tone === 'delivered' ? (
              <span
                title={deliveryView.note}
                className="inline-flex items-center gap-1 text-emerald-600"
              >
                <Check className="h-3 w-3 shrink-0" />
                <span>{deliveryView.label}</span>
              </span>
            ) : null}
            {deliveryView.tone === 'failed' ? (
              <span
                title={deliveryView.note}
                className="inline-flex items-center gap-1 font-medium text-rose-600"
              >
                <AlertCircle className="h-3 w-3 shrink-0" />
                <span>
                  {deliveryView.note ? `${deliveryView.label}：${deliveryView.note}` : deliveryView.label}
                </span>
              </span>
            ) : null}
            {deliveryView.tone === 'unknown' ? (
              <span
                title={deliveryView.note}
                className="inline-flex items-center gap-1 font-medium text-amber-700"
              >
                <AlertCircle className="h-3 w-3 shrink-0" />
                <span>
                  {deliveryView.note ? `${deliveryView.label}：${deliveryView.note}` : deliveryView.label}
                </span>
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  // User message
  if (renderKind === 'user') {
    const approvalReplyId = parseApprovalReplyId(message.replyTo);
    const isApprovalNote = approvalReplyId !== null;
    const repliedNeedMsg =
      !isApprovalNote && message.replyTo ? messagesById[message.replyTo] : undefined;
    const isNeedAnswer = Boolean(!isApprovalNote && message.replyTo);

    const approvalObj = approvalReplyId ? approvals[approvalReplyId] : undefined;
    const approvalTargetId = message.noteTo ?? approvalObj?.botId;
    const approvalTargetName = approvalTargetId
      ? (bots[approvalTargetId]?.name ?? approvalTargetId)
      : null;

    const needAskerName = repliedNeedMsg?.from.id
      ? (bots[repliedNeedMsg.from.id]?.name ?? repliedNeedMsg.from.id)
      : null;

    // In rooms, normal user messages have delivery === undefined (don't show delivery status).
    // Approval notes in rooms DO carry delivery, and DM user messages DO carry delivery.
    const showDelivery = message.delivery !== undefined;
    const isFailedOrUnknown = message.delivery === 'failed' || message.delivery === 'unknown';
    const segments = segmentTextByMentions(message.text, message.mentions);

    return (
      <div className="flex flex-col items-end">
        <div
          className={`max-w-[85%] rounded-2xl rounded-br-md px-3.5 py-2.5 text-sm leading-relaxed shadow-sm sm:max-w-[75%] ${
            isApprovalNote
              ? 'border border-amber-300 bg-amber-50 text-amber-950'
              : isNeedAnswer
                ? 'border border-indigo-200 bg-indigo-50 text-indigo-950'
                : 'bg-indigo-600 text-white'
          }`}
        >
          {isApprovalNote ? (
            <div className="mb-1.5 flex items-center gap-1 border-b border-amber-200/80 pb-1 text-[11px] font-semibold text-amber-800">
              <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
              <span>
                {approvalTargetName ? `对 ${approvalTargetName} 的审批说明` : '审批说明'}
              </span>
            </div>
          ) : null}

          {isNeedAnswer ? (
            <div className="mb-1.5 border-b border-indigo-200/80 pb-1 text-[11px] text-indigo-700">
              <div className="flex items-center gap-1 font-semibold">
                <HelpCircle className="h-3.5 w-3.5 shrink-0" />
                <span>{needAskerName ? `回答了 ${needAskerName} 的问题` : '回答了决策卡片'}</span>
              </div>
              {repliedNeedMsg?.need?.question ? (
                <p className="mt-0.5 truncate text-[11px] text-indigo-600/80">
                  「{repliedNeedMsg.need.question}」
                </p>
              ) : null}
            </div>
          ) : null}

          <p className="break-words whitespace-pre-wrap">
            {segments.map((seg, idx) =>
              seg.kind === 'mention' ? (
                <span
                  key={idx}
                  className={
                    isApprovalNote || isNeedAnswer
                      ? 'rounded bg-indigo-200/70 px-1 py-0.5 font-semibold text-indigo-900'
                      : 'rounded bg-white/20 px-1 py-0.5 font-semibold text-white'
                  }
                >
                  {seg.text}
                </span>
              ) : (
                <span key={idx}>{seg.text}</span>
              ),
            )}
          </p>
        </div>

        <div className="mt-1 flex flex-wrap items-center justify-end gap-1.5 px-1 text-[11px]">
          <span className="text-slate-400 tabular-nums">{formatFullTime(message.ts)}</span>
          {showDelivery && message.delivery === 'queued' ? (
            <span className="inline-flex items-center gap-1 font-medium text-amber-600">
              <Clock className="h-3 w-3" />
              <span>{getQueuedReason(botStatus)}</span>
            </span>
          ) : null}
          {showDelivery && message.delivery === 'sending' ? (
            <span className="inline-flex items-center gap-1 text-slate-500">
              <Loader2 className="h-3 w-3 animate-spin" />
              <span>投递中…</span>
            </span>
          ) : null}
          {showDelivery && message.delivery === 'delivered' ? (
            <span className="inline-flex items-center gap-1 text-emerald-600">
              <Check className="h-3 w-3" />
              <span>已送入终端</span>
            </span>
          ) : null}
          {showDelivery && isFailedOrUnknown ? (
            <span className="inline-flex flex-wrap items-center justify-end gap-1.5 font-medium text-rose-600">
              <AlertCircle className="h-3 w-3 shrink-0" />
              <span>
                {message.deliveryNote ||
                  (message.delivery === 'unknown' ? '投递结果未知，可能已送达' : '投递失败')}
              </span>
              {!isRoom || !isApprovalNote ? (
                message.delivery === 'unknown' ? (
                  !confirmUnknownResend ? (
                    <button
                      type="button"
                      onClick={() => setConfirmUnknownResend(true)}
                      className="inline-flex items-center gap-1 rounded-md border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800 hover:bg-amber-100"
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>再发一次</span>
                    </button>
                  ) : null
                ) : (
                  <button
                    type="button"
                    onClick={() => onRetryDeliveredFailed(message.text)}
                    className="inline-flex items-center gap-1 rounded-md border border-rose-200 bg-rose-50 px-2 py-0.5 text-[11px] font-semibold text-rose-700 hover:bg-rose-100"
                  >
                    <RotateCcw className="h-3 w-3" />
                    <span>重试</span>
                  </button>
                )
              ) : null}
            </span>
          ) : null}
        </div>

        {showDelivery && message.delivery === 'unknown' && confirmUnknownResend ? (
          <div className="mt-1.5 flex flex-wrap items-center justify-end gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-1.5 text-[11px] text-amber-900">
            <span>这条可能已经送达，确定再发一次吗？</span>
            <button
              type="button"
              onClick={() => {
                setConfirmUnknownResend(false);
                onRetryDeliveredFailed(message.text);
              }}
              className="rounded-md bg-amber-600 px-2 py-0.5 font-semibold text-white hover:bg-amber-700"
            >
              确定再发
            </button>
            <button
              type="button"
              onClick={() => setConfirmUnknownResend(false)}
              className="rounded-md border border-amber-300 bg-white px-2 py-0.5 font-medium text-amber-900 hover:bg-amber-100"
            >
              取消
            </button>
          </div>
        ) : null}
      </div>
    );
  }

  // Bot message (safe Markdown, zero raw HTML, zero action buttons)
  const speakerId = message.from.id;
  const speakerBot = speakerId ? bots[speakerId] : undefined;
  const speakerName = speakerBot?.name ?? speakerId ?? fallbackBotName;
  const isLate = Boolean(message.turn && !message.turn.current);
  const redirectedRoomTitle = message.redirectedFrom
    ? (chats[message.redirectedFrom]?.title ?? message.redirectedFrom)
    : null;

  return (
    <div className="flex flex-col items-start">
      <div className="mb-1 flex items-center gap-1.5 px-1 text-[11px] text-slate-500">
        {isRoom ? (
          <span className="inline-flex h-5 w-5 items-center justify-center rounded-md bg-slate-900 text-[10px] font-bold text-white">
            {speakerName.slice(0, 2).toUpperCase()}
          </span>
        ) : null}
        <span className="font-medium text-slate-700">{speakerName}</span>
        {speakerBot ? <AgentBadge agent={speakerBot.agent} /> : null}
        <span className="text-slate-400 tabular-nums">{formatFullTime(message.ts)}</span>
        {isLate ? (
          <span
            title="这条消息来自之前的回合或迟到送达"
            className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-400"
          >
            迟到
          </span>
        ) : null}
      </div>
      <div className="max-w-[92%] rounded-2xl rounded-tl-md border border-slate-200 bg-white px-4 py-3 text-sm text-slate-800 shadow-xs sm:max-w-[82%]">
        {redirectedRoomTitle ? (
          <div className="mb-2 flex items-center gap-1 rounded-lg bg-slate-100 px-2.5 py-1 text-[11px] text-slate-600">
            <CornerDownRight className="h-3 w-3 shrink-0 text-slate-400" />
            <span>原本发往群：{redirectedRoomTitle}</span>
          </div>
        ) : null}
        <SafeMarkdown content={message.text} mentions={message.mentions} />
      </div>
    </div>
  );
}

interface LocalPendingSendItemProps {
  item: LocalPendingSend;
  onRetry: (clientId: string) => void;
  onDismiss: (clientId: string) => void;
}

export function LocalPendingSendItem({ item, onRetry, onDismiss }: LocalPendingSendItemProps) {
  return (
    <div className="flex flex-col items-end">
      <div
        className={`max-w-[85%] rounded-2xl rounded-br-md px-3.5 py-2.5 text-sm leading-relaxed shadow-sm sm:max-w-[75%] ${
          item.status === 'network_failed'
            ? 'border border-rose-300 bg-rose-50 text-rose-900'
            : 'bg-indigo-500/80 text-white'
        }`}
      >
        <p className="break-words whitespace-pre-wrap">{item.text}</p>
      </div>
      <div className="mt-1 flex flex-wrap items-center justify-end gap-1.5 px-1 text-[11px]">
        {item.status === 'sending' ? (
          <span className="inline-flex items-center gap-1 text-slate-500">
            <Loader2 className="h-3 w-3 animate-spin" />
            <span>正在发送…</span>
          </span>
        ) : (
          <span className="inline-flex flex-wrap items-center justify-end gap-1.5 font-medium text-rose-600">
            <AlertCircle className="h-3 w-3 shrink-0" />
            <span>{item.error || '网络发送失败'}</span>
            <button
              type="button"
              onClick={() => onRetry(item.clientId)}
              className="inline-flex items-center gap-1 rounded-md border border-rose-200 bg-rose-50 px-2 py-0.5 text-[11px] font-semibold text-rose-700 hover:bg-rose-100"
            >
              <RotateCcw className="h-3 w-3" />
              <span>重试</span>
            </button>
            <button
              type="button"
              onClick={() => onDismiss(item.clientId)}
              aria-label="取消发送"
              className="rounded-md p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        )}
      </div>
    </div>
  );
}
