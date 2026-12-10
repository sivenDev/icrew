import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowLeft,
  ChevronUp,
  Loader2,
  Monitor,
  Play,
  Send,
  Settings2,
  ShieldAlert,
  Square,
  SquareSlash,
  StopCircle,
  Trash2,
  Users,
  WifiOff,
} from 'lucide-react';
import { ApiRequestError } from '../lib/api.ts';
import {
  formatBotStateLabel,
  formatMachineName,
  formatTurnPhase,
  formatTurnResultBadge,
  isActiveApproval,
  isBotRunning,
  isRecentTimestamp,
  shouldSubmitOnEnter,
} from '../lib/format.ts';
import {
  applyMentionSelection,
  detectMentionQuery,
  filterMentionCandidates,
  type MentionCandidate,
  type MentionQuery,
} from '../lib/mentions.ts';
import { selectSortedApprovals } from '../lib/store.ts';
import { useCrew } from '../context/CrewContext.tsx';
import { ApprovalCard } from './ApprovalCard.tsx';
import { BotDetailDrawer } from './BotDetailDrawer.tsx';
import { MentionAutocomplete } from './MentionAutocomplete.tsx';
import { LocalPendingSendItem, MessageItem } from './MessageItem.tsx';
import { RoomDetailDrawer } from './RoomDetailDrawer.tsx';
import { StatusDot } from './StatusDot.tsx';

interface ChatViewProps {
  chatId: string;
  onBack?: () => void;
  onOpenScreen: (botId: string) => void;
  onOpenApprovals: () => void;
  onChatDeleted: () => void;
}

export function ChatView({
  chatId,
  onBack,
  onOpenScreen,
  onOpenApprovals,
  onChatDeleted,
}: ChatViewProps) {
  const {
    store,
    pendingSendsByChat,
    loadChatInitial,
    loadChatOlder,
    sendMessage,
    retryNetworkSend,
    dismissNetworkSend,
    markRead,
    startBot,
    stopBot,
    interruptBot,
    stopRoom,
    continueRoom,
    discardRoomPending,
  } = useCrew();

  const chat = store.chats[chatId];
  const isRoom = chat?.kind === 'room';
  const dmBot = chat?.kind === 'dm' ? store.bots[chat.botId] : undefined;
  const room = chat?.kind === 'room' ? chat : undefined;

  const chatMsgs = store.messagesByChat[chatId];
  const messages = chatMsgs?.ordered ?? [];
  const messagesById = chatMsgs?.byId ?? {};
  const pendingSends = pendingSendsByChat[chatId] ?? [];
  const chatApprovals = selectSortedApprovals(store, chatId);
  const activeApprovals = chatApprovals.filter((a) => isActiveApproval(a.state));
  const [dismissedApprovals, setDismissedApprovals] = useState<Set<string>>(() => new Set());
  const finishedApprovals = chatApprovals.filter(
    (a) => !isActiveApproval(a.state) && !dismissedApprovals.has(a.id),
  );

  // Interleave messages and non-dismissed finished approvals chronologically so newer messages stay at bottom
  const timelineItems = [
    ...messages.map((m) => ({ kind: 'message' as const, ts: m.ts, key: `m:${m.id}`, message: m })),
    ...finishedApprovals.map((a) => ({
      kind: 'approval' as const,
      ts: a.createdAt,
      key: `a:${a.id}`,
      approval: a,
    })),
  ].sort((a, b) => a.ts.localeCompare(b.ts));

  const [inputText, setInputText] = useState('');
  const [mentionQuery, setMentionQuery] = useState<MentionQuery | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [loadingInitial, setLoadingInitial] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<
    'start' | 'stop' | 'interrupt' | 'roomStop' | 'roomContinue' | 'roomDiscard' | null
  >(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showDetail, setShowDetail] = useState(false);
  const [showJumpBottom, setShowJumpBottom] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const approvalSectionRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const isAtBottomRef = useRef(true);
  const initialScrolledRef = useRef<string | null>(null);
  const prevScrollHeightRef = useRef<number | null>(null);

  const latestSeq = messages.length > 0 ? messages[messages.length - 1]!.seq : (chat?.lastSeq ?? 0);

  // Tick every 1s in rooms when cycle is active (for waitUntil countdown & 30s result expiry)
  const hasActiveCycle = Boolean(room?.cycle);
  useEffect(() => {
    if (!hasActiveCycle) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasActiveCycle]);

  // Reset per-chat UI state ONLY when switching to a different chatId
  useEffect(() => {
    setLoadError(null);
    setActionError(null);
    setConfirmDiscard(false);
    setMentionQuery(null);
    setMentionIndex(0);
    initialScrolledRef.current = null;
    isAtBottomRef.current = true;
    setShowJumpBottom(false);
  }, [chatId]);

  // Load initial messages page when opening an unloaded chat
  useEffect(() => {
    if (chatMsgs?.loaded) return;
    setLoadingInitial(true);
    void loadChatInitial(chatId)
      .catch((err) => {
        setLoadError(err instanceof ApiRequestError ? err.message : '加载消息失败');
      })
      .finally(() => setLoadingInitial(false));
  }, [chatId, chatMsgs?.loaded, loadChatInitial]);

  // Preserve scroll position after prepending older messages
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || prevScrollHeightRef.current === null) return;
    const diff = el.scrollHeight - prevScrollHeightRef.current;
    el.scrollTop += diff;
    prevScrollHeightRef.current = null;
  }, [messages.length]);

  // Scroll to bottom on initial load of a chat, and when new messages/approvals arrive while at bottom
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !chatMsgs?.loaded) return;

    if (initialScrolledRef.current !== chatId) {
      el.scrollTop = el.scrollHeight;
      initialScrolledRef.current = chatId;
      isAtBottomRef.current = true;
      setShowJumpBottom(false);
      if (latestSeq > 0) {
        void markRead(chatId, latestSeq);
      }
      return;
    }

    if (isAtBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      if (latestSeq > 0) {
        void markRead(chatId, latestSeq);
      }
    }
  }, [chatId, chatMsgs?.loaded, messages.length, pendingSends.length, chatApprovals.length, latestSeq, markRead]);

  // Mark read if chat.lastSeq increases while already at bottom
  useEffect(() => {
    if (!chatMsgs?.loaded) return;
    if (isAtBottomRef.current && latestSeq > 0) {
      void markRead(chatId, latestSeq);
    }
  }, [chatId, chatMsgs?.loaded, latestSeq, markRead]);

  const handleLoadOlder = useCallback(async () => {
    if (loadingOlder || !chatMsgs?.hasMore) return;
    const el = scrollRef.current;
    if (el) {
      prevScrollHeightRef.current = el.scrollHeight;
    }
    setLoadingOlder(true);
    try {
      await loadChatOlder(chatId);
    } catch {
      prevScrollHeightRef.current = null;
    } finally {
      setLoadingOlder(false);
    }
  }, [chatId, chatMsgs?.hasMore, loadChatOlder, loadingOlder]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;

    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distanceFromBottom < 48;
    isAtBottomRef.current = atBottom;
    setShowJumpBottom(!atBottom && distanceFromBottom > 200);

    if (atBottom && latestSeq > 0) {
      void markRead(chatId, latestSeq);
    }

    if (el.scrollTop < 72 && chatMsgs?.hasMore && !loadingOlder) {
      void handleLoadOlder();
    }
  }, [chatId, chatMsgs?.hasMore, handleLoadOlder, latestSeq, loadingOlder, markRead]);

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    isAtBottomRef.current = true;
    setShowJumpBottom(false);
    if (latestSeq > 0) {
      void markRead(chatId, latestSeq);
    }
  };

  const scrollToApproval = () => {
    if (approvalSectionRef.current) {
      approvalSectionRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else {
      onOpenApprovals();
    }
  };

  // Room @ mention autocomplete candidates
  const mentionCandidates =
    room && mentionQuery
      ? filterMentionCandidates(room.members, store.bots, mentionQuery.query)
      : [];

  const updateMentionState = (value: string, cursorPos: number | null) => {
    if (!room || cursorPos === null) {
      setMentionQuery(null);
      return;
    }
    const q = detectMentionQuery(value, cursorPos);
    setMentionQuery(q);
    setMentionIndex(0);
  };

  const handleSelectMention = (candidate: MentionCandidate) => {
    if (!mentionQuery) return;
    const { text: nextText, cursorPos } = applyMentionSelection(
      inputText,
      mentionQuery,
      candidate.insertToken,
    );
    setInputText(nextText);
    setMentionQuery(null);
    setMentionIndex(0);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(cursorPos, cursorPos);
      }
    });
  };

  const handleSend = async (e?: FormEvent) => {
    e?.preventDefault();
    const text = inputText.trim();
    if (!text) return;
    setInputText('');
    setMentionQuery(null);
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }
    isAtBottomRef.current = true;
    await sendMessage(chatId, text);
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Handle @ mention popup navigation first
    if (mentionQuery && mentionCandidates.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMentionIndex((i) => (i + 1) % mentionCandidates.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionIndex((i) => (i - 1 + mentionCandidates.length) % mentionCandidates.length);
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.nativeEvent.isComposing) {
        e.preventDefault();
        const chosen = mentionCandidates[mentionIndex] ?? mentionCandidates[0];
        if (chosen) handleSelectMention(chosen);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMentionQuery(null);
        return;
      }
    }

    const isCoarsePointer =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: coarse)').matches;
    if (
      shouldSubmitOnEnter({
        key: e.key,
        shiftKey: e.shiftKey,
        isComposing: e.nativeEvent.isComposing,
        isCoarsePointer,
      })
    ) {
      e.preventDefault();
      void handleSend();
    }
  };

  const handleRetryDeliveredFailed = useCallback(
    (text: string) => {
      isAtBottomRef.current = true;
      void sendMessage(chatId, text);
    },
    [chatId, sendMessage],
  );

  const runBotAction = async (kind: 'start' | 'stop' | 'interrupt') => {
    if (!dmBot || actionBusy) return;
    setActionBusy(kind);
    setActionError(null);
    try {
      if (kind === 'start') await startBot(dmBot.id);
      else if (kind === 'stop') await stopBot(dmBot.id);
      else await interruptBot(dmBot.id);
    } catch (err) {
      setActionError(err instanceof ApiRequestError ? err.message : '操作失败');
    } finally {
      setActionBusy(null);
    }
  };

  const runRoomAction = async (kind: 'roomStop' | 'roomContinue' | 'roomDiscard') => {
    if (!room || actionBusy) return;
    setActionBusy(kind);
    setActionError(null);
    try {
      if (kind === 'roomStop') await stopRoom(room.id);
      else if (kind === 'roomContinue') await continueRoom(room.id);
      else {
        await discardRoomPending(room.id);
        setConfirmDiscard(false);
      }
    } catch (err) {
      setActionError(err instanceof ApiRequestError ? err.message : '操作失败');
    } finally {
      setActionBusy(null);
    }
  };

  if (!chat) {
    return (
      <div className="flex h-full flex-col items-center justify-center bg-slate-50 p-6 text-center">
        <p className="text-sm text-slate-500">该会话不存在或已被删除</p>
        {onBack ? (
          <button
            type="button"
            onClick={onBack}
            className="mt-3 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white"
          >
            返回列表
          </button>
        ) : null}
      </div>
    );
  }

  const running = dmBot ? isBotRunning(dmBot.status.state) : false;
  const isBlocked = dmBot?.status.state === 'blocked' || activeApprovals.length > 0;
  const isOffline = dmBot ? !dmBot.status.machineOnline : false;
  const activeApprovalBotNames = [...new Set(activeApprovals.map((a) => store.bots[a.botId]?.name ?? a.botId))];

  return (
    <div className="flex h-full flex-col bg-slate-50">
      {/* Top header */}
      <header className="pt-safe shrink-0 border-b border-slate-200 bg-white">
        {room ? (
          /* ================= ROOM HEADER ================= */
          <>
            <div className="flex items-center justify-between gap-2 px-3 py-2.5 sm:px-4">
              <div className="flex items-center gap-2 min-w-0">
                {onBack ? (
                  <button
                    type="button"
                    onClick={onBack}
                    aria-label="返回会话列表"
                    className="rounded-lg p-1.5 text-slate-600 hover:bg-slate-100 md:hidden"
                  >
                    <ArrowLeft className="h-5 w-5" />
                  </button>
                ) : null}
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="shrink-0 rounded bg-indigo-100 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700">
                      群
                    </span>
                    <h2 className="truncate text-sm font-semibold text-slate-900 sm:text-base">
                      {room.title}
                    </h2>
                    <span className="shrink-0 text-xs text-slate-400">
                      ({room.members.length})
                    </span>
                  </div>
                  {room.goal ? (
                    <p className="mt-0.5 truncate text-[11px] text-slate-500">{room.goal}</p>
                  ) : null}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {room.cycle ? (
                  <button
                    type="button"
                    disabled={room.cycle.state === 'stopping' || actionBusy !== null}
                    onClick={() => void runRoomAction('roomStop')}
                    className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-100 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {actionBusy === 'roomStop' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <StopCircle className="h-3.5 w-3.5" />
                    )}
                    <span>{room.cycle.state === 'stopping' ? '正在停止…' : '停止讨论'}</span>
                  </button>
                ) : null}

                <button
                  type="button"
                  onClick={() => setShowDetail(true)}
                  title="群设置"
                  aria-label="群设置"
                  className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800"
                >
                  <Settings2 className="h-4 w-4" />
                </button>
              </div>
            </div>

            {/* Room member strip */}
            {room.members.length > 0 ? (
              <div className="crew-scroll flex items-center gap-1.5 overflow-x-auto border-t border-slate-100 bg-slate-50/70 px-3 py-2 sm:px-4">
                {room.members.map((botId) => {
                  const m = store.bots[botId];
                  const isCurrent = room.cycle?.current?.botId === botId;
                  const phaseText =
                    isCurrent && room.cycle?.current
                      ? formatTurnPhase(room.cycle.current.phase, room.cycle.current.waitUntil, nowMs)
                      : null;
                  const resultEntry = room.cycle?.results[botId];
                  const recentResultLabel =
                    !isCurrent &&
                    resultEntry &&
                    isRecentTimestamp(resultEntry.at, nowMs, 30_000)
                      ? formatTurnResultBadge(resultEntry.result)
                      : null;

                  return (
                    <button
                      key={botId}
                      type="button"
                      onClick={() => onOpenScreen(botId)}
                      title={`点击查看 ${m?.name ?? botId} 终端屏幕`}
                      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition ${
                        isCurrent
                          ? room.cycle?.current?.phase === 'blocked'
                            ? 'border-amber-400 bg-amber-50 font-semibold text-amber-900 ring-1 ring-amber-200'
                            : 'border-indigo-400 bg-indigo-50 font-semibold text-indigo-900 ring-1 ring-indigo-200'
                          : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      {m ? <StatusDot state={m.status.state} size="sm" /> : null}
                      <span>{m?.name ?? botId}</span>
                      {phaseText ? (
                        <span
                          className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                            room.cycle?.current?.phase === 'blocked'
                              ? 'bg-amber-200/80 text-amber-950'
                              : 'bg-indigo-100 text-indigo-800'
                          }`}
                        >
                          {phaseText}
                        </span>
                      ) : recentResultLabel ? (
                        <span className="rounded-full bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
                          {recentResultLabel}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="flex items-center justify-between gap-2 border-t border-slate-100 bg-slate-50 px-4 py-2 text-xs text-slate-500">
                <div className="flex items-center gap-1.5">
                  <Users className="h-3.5 w-3.5" />
                  <span>群里还没有成员，请在群设置中添加 Bot。</span>
                </div>
                <button
                  type="button"
                  onClick={() => setShowDetail(true)}
                  className="rounded-md bg-indigo-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-indigo-700"
                >
                  添加成员
                </button>
              </div>
            )}

            {/* Active cycle status strip */}
            {room.cycle ? (
              <div
                className={`flex flex-wrap items-center justify-between gap-2 border-t px-4 py-1.5 text-xs ${
                  room.cycle.state === 'superseding'
                    ? 'border-amber-200 bg-amber-50 text-amber-900'
                    : room.cycle.state === 'stopping'
                      ? 'border-slate-200 bg-slate-100 text-slate-700'
                      : 'border-indigo-100 bg-indigo-50/70 text-indigo-900'
                }`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1 font-semibold">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    <span>第 {room.cycle.round} 轮</span>
                  </span>
                  <span className="text-[11px] opacity-75">已发言 {room.cycle.spoken} 条</span>
                  {room.cycle.state === 'superseding' ? (
                    <span className="font-medium text-amber-800">
                      · 收到新消息，这轮结束后重新开始
                    </span>
                  ) : room.cycle.state === 'stopping' ? (
                    <span className="font-medium">· 正在停止…</span>
                  ) : null}
                </div>
              </div>
            ) : null}

            {/* Pending unhandled user messages bar (cycle === null && pendingUserCount > 0) */}
            {room.cycle === null && room.pendingUserCount > 0 ? (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-950">
                <span className="font-medium">
                  有 {room.pendingUserCount} 条待处理消息尚未开始讨论
                </span>
                {!confirmDiscard ? (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={actionBusy !== null}
                      onClick={() => void runRoomAction('roomContinue')}
                      className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                    >
                      {actionBusy === 'roomContinue' ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Play className="h-3 w-3" />
                      )}
                      <span>继续讨论</span>
                    </button>
                    <button
                      type="button"
                      disabled={actionBusy !== null}
                      onClick={() => setConfirmDiscard(true)}
                      className="inline-flex items-center gap-1 rounded-lg border border-amber-300 bg-white px-2.5 py-1 text-xs font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-50"
                    >
                      <Trash2 className="h-3 w-3" />
                      <span>不处理这些消息</span>
                    </button>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] font-semibold text-rose-700">
                      确定跳过这 {room.pendingUserCount} 条消息？
                    </span>
                    <button
                      type="button"
                      disabled={actionBusy !== null}
                      onClick={() => void runRoomAction('roomDiscard')}
                      className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
                    >
                      {actionBusy === 'roomDiscard' ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : null}
                      <span>确认不处理</span>
                    </button>
                    <button
                      type="button"
                      disabled={actionBusy !== null}
                      onClick={() => setConfirmDiscard(false)}
                      className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs text-slate-700 hover:bg-slate-50"
                    >
                      取消
                    </button>
                  </div>
                )}
              </div>
            ) : null}
          </>
        ) : (
          /* ================= DM HEADER ================= */
          <div className="flex items-center justify-between gap-2 px-3 py-2.5 sm:px-4">
            <div className="flex items-center gap-2 min-w-0">
              {onBack ? (
                <button
                  type="button"
                  onClick={onBack}
                  aria-label="返回会话列表"
                  className="rounded-lg p-1.5 text-slate-600 hover:bg-slate-100 md:hidden"
                >
                  <ArrowLeft className="h-5 w-5" />
                </button>
              ) : null}

              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  {dmBot ? <StatusDot state={dmBot.status.state} /> : null}
                  <h2 className="truncate text-sm font-semibold text-slate-900 sm:text-base">
                    {dmBot?.name ?? chat.title}
                  </h2>
                  {dmBot ? (
                    <span className="hidden rounded-md bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-600 sm:inline">
                      {formatMachineName(dmBot)}
                    </span>
                  ) : null}
                </div>
                {dmBot ? (
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500">
                    <span className="truncate">{formatBotStateLabel(dmBot.status)}</span>
                    <span className="font-mono text-slate-400 sm:hidden">
                      · {formatMachineName(dmBot)}
                    </span>
                    {dmBot.status.queued > 0 ? (
                      <span className="font-medium text-amber-600">· {dmBot.status.queued} 条排队</span>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>

            {/* DM Bot controls */}
            {dmBot ? (
              <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
                <button
                  type="button"
                  onClick={() => onOpenScreen(dmBot.id)}
                  title="看屏幕"
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 active:bg-slate-100"
                >
                  <Monitor className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">看屏幕</span>
                </button>

                <button
                  type="button"
                  disabled={!running || actionBusy !== null}
                  onClick={() => void runBotAction('interrupt')}
                  title="打断"
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 active:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {actionBusy === 'interrupt' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <SquareSlash className="h-3.5 w-3.5 text-amber-600" />
                  )}
                  <span className="hidden sm:inline">打断</span>
                </button>

                {running ? (
                  <button
                    type="button"
                    disabled={actionBusy !== null}
                    onClick={() => void runBotAction('stop')}
                    title="停止"
                    className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-40"
                  >
                    {actionBusy === 'stop' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Square className="h-3.5 w-3.5" />
                    )}
                    <span className="hidden sm:inline">停止</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={actionBusy !== null}
                    onClick={() => void runBotAction('start')}
                    title="启动"
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-40"
                  >
                    {actionBusy === 'start' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Play className="h-3.5 w-3.5" />
                    )}
                    <span>启动</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setShowDetail(true)}
                  title="Bot 资料与设置"
                  aria-label="Bot 资料与设置"
                  className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800"
                >
                  <Settings2 className="h-4 w-4" />
                </button>
              </div>
            ) : null}
          </div>
        )}

        {/* Prominent blocked / approval banner (both DM and Room) */}
        {isBlocked ? (
          <button
            type="button"
            onClick={scrollToApproval}
            className="flex w-full items-center justify-between gap-2 border-t border-amber-200 bg-amber-500 px-4 py-2 text-left text-white transition hover:bg-amber-600"
          >
            <div className="flex items-center gap-2 min-w-0">
              <ShieldAlert className="h-4 w-4 shrink-0" />
              <span className="truncate text-xs font-semibold sm:text-sm">
                {dmBot?.status.blockedKind === 'auth'
                  ? '需要登录：请在执行机器上登录 Agent'
                  : isRoom && activeApprovalBotNames.length > 0
                    ? `${activeApprovalBotNames.join('、')} 需要你审批：点击跳转到审批卡片`
                    : '需要你审批：点击跳转到审批卡片'}
              </span>
            </div>
            <span className="shrink-0 rounded-md bg-white/20 px-2 py-0.5 text-xs font-semibold">
              去处理
            </span>
          </button>
        ) : null}

        {/* DM Machine offline notice */}
        {isOffline && dmBot ? (
          <div className="flex items-center gap-2 border-t border-rose-200 bg-rose-50 px-4 py-1.5 text-xs text-rose-700">
            <WifiOff className="h-3.5 w-3.5 shrink-0" />
            <span>
              机器 <span className="font-mono font-semibold">{formatMachineName(dmBot)}</span> 当前已断线，发送的消息将排队等待恢复后自动投递。
            </span>
          </div>
        ) : null}

        {/* Action error */}
        {actionError ? (
          <div className="flex items-center justify-between gap-2 border-t border-rose-200 bg-rose-50 px-4 py-1.5 text-xs text-rose-700">
            <div className="flex items-center gap-1.5">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>{actionError}</span>
            </div>
            <button
              type="button"
              onClick={() => setActionError(null)}
              className="text-[11px] font-medium underline"
            >
              关闭
            </button>
          </div>
        ) : null}
      </header>

      {/* Message stream */}
      <div className="relative flex-1 overflow-hidden">
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="crew-scroll h-full overflow-y-auto px-3 py-4 sm:px-5"
        >
          <div className="mx-auto flex max-w-3xl flex-col gap-3">
            {/* Load older button / indicator */}
            {chatMsgs?.hasMore ? (
              <div className="flex justify-center pb-1">
                <button
                  type="button"
                  disabled={loadingOlder}
                  onClick={() => void handleLoadOlder()}
                  className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 py-1 text-xs font-medium text-slate-600 shadow-2xs hover:bg-slate-50 disabled:opacity-50"
                >
                  {loadingOlder ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <ChevronUp className="h-3.5 w-3.5" />
                  )}
                  <span>{loadingOlder ? '正在加载更早消息…' : '加载更早消息'}</span>
                </button>
              </div>
            ) : null}

            {loadingInitial && messages.length === 0 ? (
              <div className="flex items-center justify-center gap-2 py-16 text-xs text-slate-400">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>正在加载会话记录…</span>
              </div>
            ) : loadError ? (
              <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-center text-xs text-rose-700">
                {loadError}
              </div>
            ) : messages.length === 0 && pendingSends.length === 0 && chatApprovals.length === 0 ? (
              <div className="py-16 text-center">
                <p className="text-sm font-medium text-slate-600">
                  {room ? `欢迎来到群「${room.title}」` : `开始和 ${dmBot?.name ?? chat.title} 对话`}
                </p>
                {room?.goal ? (
                  <p className="mt-1 text-xs text-slate-400">{room.goal}</p>
                ) : dmBot?.role ? (
                  <p className="mt-1 text-xs text-slate-400">{dmBot.role}</p>
                ) : null}
              </div>
            ) : null}

            {timelineItems.map((item) =>
              item.kind === 'message' ? (
                <MessageItem
                  key={item.key}
                  message={item.message}
                  fallbackBotName={dmBot?.name ?? chat.title}
                  botStatus={dmBot?.status}
                  bots={store.bots}
                  chats={store.chats}
                  approvals={store.approvals}
                  messagesById={messagesById}
                  isRoom={isRoom}
                  onRetryDeliveredFailed={handleRetryDeliveredFailed}
                />
              ) : (
                <ApprovalCard
                  key={item.key}
                  approval={item.approval}
                  showBotName={isRoom}
                  onOpenScreen={onOpenScreen}
                  onDismiss={() =>
                    setDismissedApprovals((prev) => {
                      const next = new Set(prev);
                      next.add(item.approval.id);
                      return next;
                    })
                  }
                />
              ),
            )}

            {pendingSends.map((item) => (
              <LocalPendingSendItem
                key={item.clientId}
                item={item}
                onRetry={(cid) => void retryNetworkSend(chatId, cid)}
                onDismiss={(cid) => dismissNetworkSend(chatId, cid)}
              />
            ))}

            {/* Active pending/resolving approval cards always pinned at bottom of stream */}
            {activeApprovals.length > 0 ? (
              <div ref={approvalSectionRef} className="mt-2 space-y-3">
                {activeApprovals.map((approval) => (
                  <ApprovalCard
                    key={approval.id}
                    approval={approval}
                    showBotName={isRoom}
                    onOpenScreen={onOpenScreen}
                  />
                ))}
              </div>
            ) : null}
          </div>
        </div>

        {/* Jump to bottom floating button */}
        {showJumpBottom ? (
          <button
            type="button"
            onClick={scrollToBottom}
            aria-label="滚到底部"
            className="absolute right-4 bottom-4 inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white/95 px-3 py-1.5 text-xs font-medium text-slate-700 shadow-md backdrop-blur-xs hover:bg-slate-50"
          >
            <ArrowDown className="h-3.5 w-3.5" />
            <span>回到底部</span>
          </button>
        ) : null}
      </div>

      {/* Composer */}
      <form
        onSubmit={(e) => void handleSend(e)}
        className="pb-safe shrink-0 border-t border-slate-200 bg-white px-3 pt-2.5 sm:px-4"
      >
        <div className="mx-auto max-w-3xl">
          {room && mentionQuery && mentionCandidates.length > 0 ? (
            <MentionAutocomplete
              candidates={mentionCandidates}
              selectedIndex={mentionIndex}
              bots={store.bots}
              onSelect={handleSelectMention}
            />
          ) : null}

          <div className="flex items-end gap-2">
            <textarea
              ref={textareaRef}
              rows={1}
              value={inputText}
              onChange={(e) => {
                const val = e.target.value;
                setInputText(val);
                e.target.style.height = 'auto';
                e.target.style.height = `${Math.min(e.target.scrollHeight, 140)}px`;
                updateMentionState(val, e.target.selectionStart);
              }}
              onClick={(e) => updateMentionState(inputText, e.currentTarget.selectionStart)}
              onKeyUp={(e) => {
                if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                  updateMentionState(inputText, e.currentTarget.selectionStart);
                }
              }}
              onKeyDown={handleComposerKeyDown}
              placeholder={
                room
                  ? `在「${room.title}」发言，输入 @ 提及成员…`
                  : `发消息给 ${dmBot?.name ?? chat.title}…`
              }
              className="crew-scroll max-h-36 min-h-[42px] flex-1 resize-none rounded-2xl border border-slate-300 bg-slate-50 px-3.5 py-2.5 text-sm leading-5 text-slate-900 placeholder:text-slate-400 focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-100 focus:outline-none"
            />
            <button
              type="submit"
              disabled={!inputText.trim()}
              aria-label="发送消息"
              className="flex h-[42px] w-[42px] shrink-0 items-center justify-center rounded-2xl bg-indigo-600 text-white transition hover:bg-indigo-700 active:bg-indigo-800 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-400"
            >
              <Send className="h-4 w-4" />
            </button>
          </div>
        </div>
      </form>

      {showDetail && dmBot ? (
        <BotDetailDrawer
          bot={dmBot}
          onClose={() => setShowDetail(false)}
          onDeleted={() => {
            setShowDetail(false);
            onChatDeleted();
          }}
        />
      ) : null}

      {showDetail && room ? (
        <RoomDetailDrawer
          room={room}
          onClose={() => setShowDetail(false)}
          onDeleted={() => {
            setShowDetail(false);
            onChatDeleted();
          }}
        />
      ) : null}
    </div>
  );
}
