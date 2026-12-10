import { useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  KeyRound,
  Loader2,
  MessageSquareWarning,
  Monitor,
  Send,
  ShieldAlert,
  X,
  XCircle,
} from 'lucide-react';
import type { Approval } from '@crew/shared';
import { ApiRequestError } from '../lib/api.ts';
import {
  formatApprovalKindLabel,
  formatApprovalStateLabel,
  formatShortTime,
  isActiveApproval,
} from '../lib/format.ts';
import { useCrew } from '../context/CrewContext.tsx';
import { AgentBadge } from './AgentBadge.tsx';

interface ApprovalCardProps {
  approval: Approval;
  showBotLink?: boolean;
  /** Show bot name badge inside room chat so users know which bot is requesting approval */
  showBotName?: boolean;
  onJumpToChat?: (chatId: string) => void;
  onOpenScreen?: (botId: string) => void;
  onDismiss?: () => void;
}

const DEFAULT_COMMAND_LINES = 6;

export function ApprovalCard({
  approval,
  showBotLink = false,
  showBotName = false,
  onJumpToChat,
  onOpenScreen,
  onDismiss,
}: ApprovalCardProps) {
  const { store, resolveApproval } = useCrew();
  const bot = store.bots[approval.botId];
  const targetChat = store.chats[approval.chatId];

  const [commandExpanded, setCommandExpanded] = useState(false);
  const [screenExpanded, setScreenExpanded] = useState(false);
  const [noteByOption, setNoteByOption] = useState<Record<string, string>>({});
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const isPending = approval.state === 'pending';
  const isResolving = approval.state === 'resolving' || submittingId !== null;
  const active = isActiveApproval(approval.state);

  const commandLines = approval.command ? approval.command.split('\n') : [];
  const canCollapseCommand = commandLines.length > DEFAULT_COMMAND_LINES;
  const displayedCommand =
    canCollapseCommand && !commandExpanded
      ? commandLines.slice(0, DEFAULT_COMMAND_LINES).join('\n')
      : approval.command;

  const handleSelectOption = async (optionId: string, noteText?: string) => {
    if (!isPending || submittingId !== null) return;
    setSubmittingId(optionId);
    setSubmitError(null);
    try {
      const trimmedNote = noteText?.trim();
      await resolveApproval(approval.id, {
        optionId,
        ...(trimmedNote ? { note: trimmedNote } : {}),
      });
    } catch (err) {
      if (err instanceof ApiRequestError) {
        if (err.status === 409 && err.code === 'APPROVAL_STALE') {
          setSubmitError('审批状态已过期，正在刷新列表…');
        } else {
          setSubmitError(err.message);
        }
      } else {
        setSubmitError('提交失败，请重试');
      }
    } finally {
      setSubmittingId(null);
    }
  };

  return (
    <div
      data-approval-id={approval.id}
      className={`rounded-2xl border bg-white shadow-sm transition ${
        active
          ? approval.riskTags.length > 0
            ? 'border-rose-300 ring-1 ring-rose-100'
            : 'border-amber-300 ring-1 ring-amber-100'
          : 'border-slate-200 opacity-90'
      }`}
    >
      {/* Top header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <KindBadge kind={approval.kind} />
          {showBotLink ? (
            <button
              type="button"
              onClick={() => onJumpToChat?.(approval.chatId)}
              className="inline-flex items-center gap-1.5 truncate rounded-md bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700 hover:bg-slate-200"
            >
              <span>
                {bot?.name ?? approval.botId}
                {targetChat?.kind === 'room' ? ` · 群「${targetChat.title}」` : ''}
              </span>
              {bot ? <AgentBadge agent={bot.agent} /> : null}
            </button>
          ) : showBotName ? (
            <span className="inline-flex items-center gap-1.5 truncate rounded-md bg-slate-900 px-2 py-0.5 text-xs font-semibold text-white">
              <span>{bot?.name ?? approval.botId}</span>
              {bot ? <AgentBadge agent={bot.agent} /> : null}
            </span>
          ) : null}
          {approval.source ? (
            <span className="rounded-md bg-indigo-50 px-2 py-0.5 text-xs font-medium text-indigo-700">
              {approval.source}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2 text-[11px] text-slate-400">
          <span>{formatShortTime(approval.createdAt)}</span>
          {approval.kind !== 'unknown' && approval.screen ? (
            <button
              type="button"
              onClick={() => setScreenExpanded((v) => !v)}
              className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[11px] font-medium text-slate-600 hover:bg-slate-100"
            >
              <Monitor className="h-3 w-3" />
              <span>{screenExpanded ? '收起截屏' : '截屏原文'}</span>
            </button>
          ) : null}
          {!active && onDismiss ? (
            <button
              type="button"
              onClick={onDismiss}
              aria-label="收起此卡片"
              title="收起此卡片"
              className="rounded-md p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          ) : null}
        </div>
      </div>

      {/* Main content */}
      <div className="space-y-3 p-4">
        <h3 className="text-sm font-semibold leading-snug text-slate-900">{approval.title}</h3>

        {/* Risk tags */}
        {approval.riskTags.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5" aria-label="风险标签">
            {approval.riskTags.map((tag) => (
              <span
                key={tag}
                className="inline-flex items-center gap-1 rounded-md border border-rose-200 bg-rose-50 px-2 py-0.5 text-xs font-semibold text-rose-700"
              >
                <AlertOctagon className="h-3.5 w-3.5 shrink-0" />
                <span>{tag}</span>
              </span>
            ))}
          </div>
        ) : null}

        {/* Command block: monospace, default 6 lines expandable, horizontal scroll */}
        {approval.command ? (
          <div className="overflow-hidden rounded-xl border border-slate-800 bg-slate-950 text-slate-100">
            <div className="flex items-center justify-between border-b border-slate-800 bg-slate-900/90 px-3 py-1.5 text-[11px] text-slate-400">
              <span>待执行命令（共 {commandLines.length} 行）</span>
              {canCollapseCommand ? (
                <button
                  type="button"
                  onClick={() => setCommandExpanded((v) => !v)}
                  className="inline-flex items-center gap-1 font-medium text-sky-400 hover:text-sky-300"
                >
                  {commandExpanded ? (
                    <>
                      <span>收起</span>
                      <ChevronUp className="h-3.5 w-3.5" />
                    </>
                  ) : (
                    <>
                      <span>展开全部</span>
                      <ChevronDown className="h-3.5 w-3.5" />
                    </>
                  )}
                </button>
              ) : null}
            </div>
            <pre className="crew-scroll overflow-x-auto px-3 py-2.5 font-mono text-xs leading-5 whitespace-pre text-slate-100">
              {displayedCommand}
            </pre>
            {canCollapseCommand && !commandExpanded ? (
              <button
                type="button"
                onClick={() => setCommandExpanded(true)}
                className="flex w-full items-center justify-center gap-1 border-t border-slate-800 bg-slate-900/70 py-1.5 text-xs font-medium text-sky-400 hover:bg-slate-900 hover:text-sky-300"
              >
                <ChevronDown className="h-3.5 w-3.5" />
                <span>还有 {commandLines.length - DEFAULT_COMMAND_LINES} 行，点击展开查看完整命令</span>
              </button>
            ) : null}
          </div>
        ) : null}

        {/* Agent's risk explanation (highlighted) */}
        {approval.explanation ? (
          <div className="flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-950">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
            <p className="font-medium break-words">{approval.explanation}</p>
          </div>
        ) : null}

        {/* Additional body lines */}
        {approval.body.length > 0 ? (
          <div className="space-y-1 text-xs leading-relaxed text-slate-600">
            {approval.body.map((line, i) => (
              <p key={i} className="break-words">
                {line}
              </p>
            ))}
          </div>
        ) : null}

        {/* Unknown kind: always display raw screen text */}
        {approval.kind === 'unknown' ? (
          <div className="space-y-1.5">
            <p className="text-xs font-medium text-slate-600">未能解析出选项，终端屏幕原文：</p>
            <pre className="crew-scroll max-h-64 overflow-auto rounded-xl border border-slate-200 bg-slate-950 p-3 font-mono text-xs leading-5 whitespace-pre text-slate-100">
              {approval.screen || '(空屏幕)'}
            </pre>
          </div>
        ) : null}

        {/* Optional expanded raw screen for other kinds */}
        {approval.kind !== 'unknown' && screenExpanded ? (
          <pre className="crew-scroll max-h-60 overflow-auto rounded-xl border border-slate-200 bg-slate-950 p-3 font-mono text-xs leading-5 whitespace-pre text-slate-100">
            {approval.screen || '(空屏幕)'}
          </pre>
        ) : null}

        {/* Auth kind: display notice only, NO buttons */}
        {approval.kind === 'auth' ? (
          <div className="flex items-start gap-2 rounded-xl border border-sky-200 bg-sky-50 px-3 py-2.5 text-xs leading-relaxed text-sky-900">
            <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-sky-600" />
            <div className="space-y-1">
              <p className="font-medium">此操作需要手动在执行机器的终端上完成登录，不提供远程按键。</p>
              <p className="text-sky-700">登录完成前，发给该 bot 的消息会自动排队。</p>
            </div>
          </div>
        ) : null}

        {/* Action options for pending/resolving non-auth cards */}
        {approval.kind !== 'auth' && active && approval.options.length > 0 ? (
          <div className="space-y-2 pt-1">
            {approval.kind === 'unknown' ? (
              <p className="text-xs font-medium text-slate-500">兜底按键：</p>
            ) : null}
            <div
              className={
                approval.kind === 'unknown'
                  ? 'flex flex-wrap gap-2'
                  : 'flex flex-col gap-2'
              }
            >
              {approval.options.map((opt) => {
                const isThisSubmitting = submittingId === opt.id;
                const noteValue = noteByOption[opt.id] ?? '';
                const isDangerLike = Boolean(opt.warning);
                const isRejectLike = Boolean(opt.allowsNote);
                const hasRiskTags = approval.riskTags.length > 0;

                if (approval.kind === 'unknown') {
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={!isPending || isResolving}
                      onClick={() => void handleSelectOption(opt.id)}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-slate-50 px-3.5 py-2 font-mono text-xs font-semibold text-slate-800 transition hover:bg-slate-100 active:bg-slate-200 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isThisSubmitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                      <span>{opt.label}</span>
                    </button>
                  );
                }

                // W6: When riskTags are present, tone down allow options to outlined/neutral style
                // so users don't reflexively tap a bright primary "Yes" on mobile.
                const buttonToneClass = isRejectLike
                  ? hasRiskTags
                    ? 'bg-slate-800 text-white hover:bg-slate-900'
                    : 'bg-slate-200/80 text-slate-900 hover:bg-slate-300/80'
                  : isDangerLike
                    ? hasRiskTags
                      ? 'border border-amber-400 bg-amber-50 text-amber-950 hover:bg-amber-100'
                      : 'bg-amber-600 text-white hover:bg-amber-700'
                    : hasRiskTags
                      ? 'border border-slate-300 bg-white text-slate-800 hover:bg-slate-50'
                      : 'bg-indigo-600 text-white hover:bg-indigo-700';

                const detailToneClass =
                  isRejectLike
                    ? hasRiskTags
                      ? 'text-slate-300'
                      : 'text-slate-600'
                    : hasRiskTags
                      ? 'text-slate-500'
                      : 'text-white/85';

                return (
                  <div
                    key={opt.id}
                    className={`rounded-xl border p-2.5 transition ${
                      isDangerLike
                        ? 'border-amber-200 bg-amber-50/50'
                        : isRejectLike
                          ? 'border-slate-200 bg-slate-50/70'
                          : 'border-slate-200 bg-white'
                    }`}
                  >
                    <button
                      type="button"
                      disabled={!isPending || isResolving}
                      onClick={() => void handleSelectOption(opt.id)}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${buttonToneClass}`}
                    >
                      <div className="min-w-0">
                        <div className="break-words">{opt.label}</div>
                        {opt.detail ? (
                          <div className={`mt-0.5 text-xs font-normal ${detailToneClass}`}>
                            {opt.detail}
                          </div>
                        ) : null}
                      </div>
                      {isThisSubmitting ? (
                        <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                      ) : null}
                    </button>

                    {opt.warning ? (
                      <div className="mt-2 flex items-start gap-1.5 text-xs text-amber-800">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
                        <span>{opt.warning}</span>
                      </div>
                    ) : null}

                    {opt.allowsNote ? (
                      <div className="mt-2.5 space-y-1.5 border-t border-slate-200/80 pt-2.5">
                        <label
                          htmlFor={`note-${approval.id}-${opt.id}`}
                          className="block text-xs font-medium text-slate-600"
                        >
                          拒绝并说明（可选，提交后将作为下一条消息发给 bot）
                        </label>
                        <div className="flex gap-2">
                          <input
                            id={`note-${approval.id}-${opt.id}`}
                            type="text"
                            disabled={!isPending || isResolving}
                            value={noteValue}
                            onChange={(e) =>
                              setNoteByOption((prev) => ({ ...prev, [opt.id]: e.target.value }))
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && noteValue.trim()) {
                                e.preventDefault();
                                void handleSelectOption(opt.id, noteValue);
                              }
                            }}
                            placeholder="例如：改用 -p 只动 smoke 项目…"
                            className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 focus:outline-none disabled:opacity-50"
                          />
                          <button
                            type="button"
                            disabled={!isPending || isResolving || !noteValue.trim()}
                            onClick={() => void handleSelectOption(opt.id, noteValue)}
                            className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-900 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <Send className="h-3 w-3" />
                            <span>拒绝并说明</span>
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
            <p className="text-[11px] text-slate-400">
              提交前服务端会复核终端状态；复核到按键送达间仍有极短窗口，如遇异常请查看终端屏幕。
            </p>
          </div>
        ) : null}

        {/* Submit error message */}
        {submitError ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700"
          >
            <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{submitError}</span>
          </div>
        ) : null}

        {/* Final state banner (resolved / expired / failed) */}
        {!active ? (
          <div
            className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs font-medium ${
              approval.state === 'resolved'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : approval.state === 'expired'
                  ? 'border-amber-200 bg-amber-50 text-amber-800'
                  : 'border-rose-200 bg-rose-50 text-rose-800'
            }`}
          >
            <div className="flex items-center gap-2">
              {approval.state === 'resolved' ? (
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
              ) : approval.state === 'expired' ? (
                <Clock className="h-4 w-4 shrink-0 text-amber-600" />
              ) : (
                <XCircle className="h-4 w-4 shrink-0 text-rose-600" />
              )}
              <span>{formatApprovalStateLabel(approval.state, approval.resolvedWith)}</span>
            </div>
            {approval.state === 'failed' && onOpenScreen ? (
              <button
                type="button"
                onClick={() => onOpenScreen(approval.botId)}
                className="rounded-md bg-rose-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-rose-700"
              >
                去看屏幕
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function KindBadge({ kind }: { kind: Approval['kind'] }) {
  const label = formatApprovalKindLabel(kind);
  switch (kind) {
    case 'permission':
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-800">
          <ShieldAlert className="h-3.5 w-3.5" />
          {label}
        </span>
      );
    case 'question':
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-indigo-100 px-2 py-0.5 text-xs font-semibold text-indigo-800">
          <MessageSquareWarning className="h-3.5 w-3.5" />
          {label}
        </span>
      );
    case 'auth':
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-sky-100 px-2 py-0.5 text-xs font-semibold text-sky-800">
          <KeyRound className="h-3.5 w-3.5" />
          {label}
        </span>
      );
    case 'unknown':
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-slate-200 px-2 py-0.5 text-xs font-semibold text-slate-800">
          <AlertTriangle className="h-3.5 w-3.5" />
          {label}
        </span>
      );
  }
}
