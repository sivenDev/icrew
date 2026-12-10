import { useState, type FormEvent } from 'react';
import {
  CheckCircle2,
  HelpCircle,
  Loader2,
  RotateCcw,
  Send,
  XCircle,
} from 'lucide-react';
import type { AnswerNeedRequest, Message } from '@crew/shared';
import { ApiRequestError } from '../lib/api.ts';
import { formatFullTime, formatShortTime } from '../lib/format.ts';
import { useCrew } from '../context/CrewContext.tsx';

interface NeedCardViewProps {
  message: Message;
  askerName: string;
}

interface PendingSubmission {
  req: AnswerNeedRequest;
  label: string;
  error?: string;
}

export function NeedCardView({ message, askerName }: NeedCardViewProps) {
  const { answerNeed } = useCrew();
  const need = message.need;

  const [freeText, setFreeText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [pending, setPending] = useState<PendingSubmission | null>(null);
  const [staleError, setStaleError] = useState<string | null>(null);

  if (!need) return null;

  const answered = Boolean(need.answer);
  const isLate = Boolean(message.turn && !message.turn.current);

  const dispatchAnswer = async (req: AnswerNeedRequest, label: string) => {
    setSubmitting(true);
    setStaleError(null);
    setPending({ req, label });
    try {
      await answerNeed(message.chatId, message.id, req);
      setPending(null);
      setFreeText('');
    } catch (err) {
      if (err instanceof ApiRequestError) {
        if (err.status === 409 && err.code === 'APPROVAL_STALE') {
          setPending(null);
          setStaleError('已经回答过了');
        } else {
          // Keep same clientId so manual retry is idempotent
          setPending({ req, label, error: err.message });
        }
      } else {
        setPending({ req, label, error: '提交失败，请重试' });
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handlePickOption = (option: string) => {
    if (answered || submitting) return;
    const clientId = crypto.randomUUID();
    void dispatchAnswer({ option, clientId }, option);
  };

  const handleSubmitFreeText = (e: FormEvent) => {
    e.preventDefault();
    if (answered || submitting) return;
    const trimmed = freeText.trim();
    if (!trimmed) return;
    const clientId = crypto.randomUUID();
    void dispatchAnswer({ text: trimmed, clientId }, trimmed);
  };

  const handleRetry = () => {
    if (!pending || submitting || answered) return;
    // Reuse exact same clientId for idempotent retry
    void dispatchAnswer(pending.req, pending.label);
  };

  return (
    <div className="flex flex-col items-start">
      <div className="mb-1 flex items-center gap-1.5 px-1 text-[11px] text-slate-500">
        <span className="inline-flex h-5 w-5 items-center justify-center rounded-md bg-slate-800 text-[10px] font-bold text-white">
          {askerName.slice(0, 2).toUpperCase()}
        </span>
        <span className="font-medium text-slate-700">{askerName}</span>
        <span className="text-slate-400 tabular-nums">{formatFullTime(message.ts)}</span>
        {isLate ? (
          <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-400">迟到</span>
        ) : null}
      </div>

      <div
        data-need-id={message.id}
        className={`w-full max-w-[94%] rounded-2xl border bg-white shadow-xs sm:max-w-[82%] ${
          answered ? 'border-slate-200' : 'border-indigo-300 ring-1 ring-indigo-100'
        }`}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-slate-100 px-4 py-2.5">
          <div className="flex items-center gap-1.5">
            <span className="inline-flex items-center gap-1 rounded-md bg-indigo-100 px-2 py-0.5 text-xs font-semibold text-indigo-800">
              <HelpCircle className="h-3.5 w-3.5" />
              <span>需要你拍板</span>
            </span>
            <span className="text-xs text-slate-500">来自 {askerName}</span>
          </div>
          {answered ? (
            <span className="rounded-md bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
              已回答
            </span>
          ) : null}
        </div>

        {/* Question & options */}
        <div className="space-y-3 p-4">
          <p className="text-sm font-semibold leading-relaxed break-words text-slate-900">
            {need.question}
          </p>

          {/* Option buttons strictly from need.options */}
          <div className="flex flex-col gap-2">
            {need.options.map((opt, idx) => {
              const isChosen = need.answer?.option === opt;
              const isThisPending = submitting && pending?.req.option === opt;
              return (
                <button
                  key={`${idx}-${opt}`}
                  type="button"
                  disabled={answered || submitting}
                  onClick={() => handlePickOption(opt)}
                  className={`flex w-full items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-left text-sm font-medium transition ${
                    isChosen
                      ? 'border-emerald-400 bg-emerald-50 text-emerald-900'
                      : answered
                        ? 'cursor-not-allowed border-slate-200 bg-slate-50 text-slate-400'
                        : 'border-indigo-200 bg-indigo-50/50 text-indigo-950 hover:border-indigo-400 hover:bg-indigo-100/70 active:bg-indigo-100 disabled:cursor-not-allowed disabled:opacity-50'
                  }`}
                >
                  <span className="break-words">{opt}</span>
                  {isThisPending ? (
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin text-indigo-600" />
                  ) : isChosen ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
                  ) : null}
                </button>
              );
            })}
          </div>

          {/* Free-text answer input (only when unanswered) */}
          {!answered ? (
            <form onSubmit={handleSubmitFreeText} className="space-y-1.5 border-t border-slate-100 pt-3">
              <label htmlFor={`need-free-${message.id}`} className="block text-xs font-medium text-slate-500">
                其他回答
              </label>
              <div className="flex gap-2">
                <input
                  id={`need-free-${message.id}`}
                  type="text"
                  disabled={submitting}
                  value={freeText}
                  onChange={(e) => setFreeText(e.target.value)}
                  maxLength={2000}
                  placeholder="输入自定义回答…"
                  className="min-w-0 flex-1 rounded-xl border border-slate-300 bg-slate-50 px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-100 focus:outline-none disabled:opacity-50"
                />
                <button
                  type="submit"
                  disabled={submitting || !freeText.trim()}
                  className="inline-flex shrink-0 items-center gap-1 rounded-xl bg-slate-800 px-3 py-2 text-xs font-semibold text-white hover:bg-slate-900 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {submitting && !pending?.req.option ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Send className="h-3.5 w-3.5" />
                  )}
                  <span>提交</span>
                </button>
              </div>
            </form>
          ) : null}

          {/* Network/server error with idempotent retry */}
          {pending?.error && !answered ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700"
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <XCircle className="h-4 w-4 shrink-0" />
                <span className="break-words">{pending.error}</span>
              </div>
              <button
                type="button"
                disabled={submitting}
                onClick={handleRetry}
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-rose-300 bg-white px-2.5 py-1 text-xs font-semibold text-rose-700 hover:bg-rose-50"
              >
                <RotateCcw className="h-3 w-3" />
                <span>重试</span>
              </button>
            </div>
          ) : null}

          {staleError && !answered ? (
            <div
              role="alert"
              className="flex items-center gap-1.5 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800"
            >
              <CheckCircle2 className="h-4 w-4 shrink-0 text-amber-600" />
              <span>{staleError}</span>
            </div>
          ) : null}

          {/* Answered banner */}
          {need.answer ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">
              <div className="flex items-center gap-1.5 min-w-0">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
                <span className="font-medium break-words">
                  已回答：{need.answer.option ?? need.answer.text ?? ''}
                </span>
              </div>
              <span className="shrink-0 text-[11px] text-emerald-700 tabular-nums">
                {formatShortTime(need.answer.answeredAt)}
              </span>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
