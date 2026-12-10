import { useState } from 'react';
import { AlertCircle, Check, Clock, Loader2, RotateCcw, X } from 'lucide-react';
import type { BotStatus, Message } from '@crew/shared';
import type { LocalPendingSend } from '../context/CrewContext.tsx';
import { formatFullTime, getQueuedReason } from '../lib/format.ts';
import { SafeMarkdown } from './SafeMarkdown.tsx';

interface MessageItemProps {
  message: Message;
  botName: string;
  botStatus?: BotStatus;
  onRetryDeliveredFailed: (text: string) => void;
}

export function MessageItem({
  message,
  botName,
  botStatus,
  onRetryDeliveredFailed,
}: MessageItemProps) {
  const [confirmUnknownResend, setConfirmUnknownResend] = useState(false);

  // System / Notice message
  if (message.type === 'notice' || message.from.kind === 'system') {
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

  // User message
  if (message.from.kind === 'user') {
    const isFailedOrUnknown = message.delivery === 'failed' || message.delivery === 'unknown';
    return (
      <div className="flex flex-col items-end">
        <div className="max-w-[85%] rounded-2xl rounded-br-md bg-indigo-600 px-3.5 py-2.5 text-sm leading-relaxed text-white shadow-sm sm:max-w-[75%]">
          <p className="break-words whitespace-pre-wrap">{message.text}</p>
        </div>

        <div className="mt-1 flex flex-wrap items-center justify-end gap-1.5 px-1 text-[11px]">
          <span className="text-slate-400 tabular-nums">{formatFullTime(message.ts)}</span>
          {message.delivery === 'queued' ? (
            <span className="inline-flex items-center gap-1 font-medium text-amber-600">
              <Clock className="h-3 w-3" />
              <span>{getQueuedReason(botStatus)}</span>
            </span>
          ) : null}
          {message.delivery === 'sending' ? (
            <span className="inline-flex items-center gap-1 text-slate-500">
              <Loader2 className="h-3 w-3 animate-spin" />
              <span>投递中…</span>
            </span>
          ) : null}
          {message.delivery === 'delivered' ? (
            <span className="inline-flex items-center gap-1 text-emerald-600">
              <Check className="h-3 w-3" />
              <span>已送入终端</span>
            </span>
          ) : null}
          {isFailedOrUnknown ? (
            <span className="inline-flex flex-wrap items-center justify-end gap-1.5 font-medium text-rose-600">
              <AlertCircle className="h-3 w-3 shrink-0" />
              <span>
                {message.deliveryNote ||
                  (message.delivery === 'unknown' ? '投递结果未知，可能已送达' : '投递失败')}
              </span>
              {message.delivery === 'unknown' ? (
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
              )}
            </span>
          ) : null}
        </div>
        {message.delivery === 'unknown' && confirmUnknownResend ? (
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
  return (
    <div className="flex flex-col items-start">
      <div className="mb-1 flex items-center gap-1.5 px-1 text-[11px] text-slate-500">
        <span className="font-medium text-slate-700">{botName}</span>
        <span className="text-slate-400 tabular-nums">{formatFullTime(message.ts)}</span>
      </div>
      <div className="max-w-[92%] rounded-2xl rounded-tl-md border border-slate-200 bg-white px-4 py-3 text-sm text-slate-800 shadow-xs sm:max-w-[82%]">
        <SafeMarkdown content={message.text} />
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
