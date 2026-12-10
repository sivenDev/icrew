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
  WifiOff,
} from 'lucide-react';
import { ApiRequestError } from '../lib/api.ts';
import {
  formatBotStateLabel,
  formatMachineName,
  isActiveApproval,
  isBotRunning,
  shouldSubmitOnEnter,
} from '../lib/format.ts';
import { selectSortedApprovals } from '../lib/store.ts';
import { useCrew } from '../context/CrewContext.tsx';
import { ApprovalCard } from './ApprovalCard.tsx';
import { BotDetailDrawer } from './BotDetailDrawer.tsx';
import { LocalPendingSendItem, MessageItem } from './MessageItem.tsx';
import { StatusDot } from './StatusDot.tsx';

interface ChatViewProps {
  chatId: string;
  onBack?: () => void;
  onOpenScreen: (botId: string) => void;
  onOpenApprovals: () => void;
  onBotDeleted: () => void;
}

export function ChatView({
  chatId,
  onBack,
  onOpenScreen,
  onOpenApprovals,
  onBotDeleted,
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
  } = useCrew();

  const chat = store.chats[chatId];
  const bot = chat ? store.bots[chat.botId] : undefined;
  const chatMsgs = store.messagesByChat[chatId];
  const messages = chatMsgs?.ordered ?? [];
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
  const [loadingInitial, setLoadingInitial] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<'start' | 'stop' | 'interrupt' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showDetail, setShowDetail] = useState(false);
  const [showJumpBottom, setShowJumpBottom] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const approvalSectionRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const isAtBottomRef = useRef(true);
  const initialScrolledRef = useRef<string | null>(null);
  const prevScrollHeightRef = useRef<number | null>(null);

  const latestSeq = messages.length > 0 ? messages[messages.length - 1]!.seq : (chat?.lastSeq ?? 0);

  // Load initial messages page when opening chat
  useEffect(() => {
    setLoadError(null);
    setActionError(null);
    initialScrolledRef.current = null;
    isAtBottomRef.current = true;
    setShowJumpBottom(false);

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

  const handleSend = async (e?: FormEvent) => {
    e?.preventDefault();
    const text = inputText.trim();
    if (!text) return;
    setInputText('');
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }
    isAtBottomRef.current = true;
    await sendMessage(chatId, text);
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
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
      // Per spec: retrying a server-side failed/unknown message sends text with a NEW clientId
      isAtBottomRef.current = true;
      void sendMessage(chatId, text);
    },
    [chatId, sendMessage],
  );

  const runBotAction = async (kind: 'start' | 'stop' | 'interrupt') => {
    if (!bot || actionBusy) return;
    setActionBusy(kind);
    setActionError(null);
    try {
      if (kind === 'start') await startBot(bot.id);
      else if (kind === 'stop') await stopBot(bot.id);
      else await interruptBot(bot.id);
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

  const running = bot ? isBotRunning(bot.status.state) : false;
  const isBlocked = bot?.status.state === 'blocked' || activeApprovals.length > 0;
  const isOffline = bot ? !bot.status.machineOnline : false;

  return (
    <div className="flex h-full flex-col bg-slate-50">
      {/* Top header */}
      <header className="pt-safe shrink-0 border-b border-slate-200 bg-white">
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
                {bot ? <StatusDot state={bot.status.state} /> : null}
                <h2 className="truncate text-sm font-semibold text-slate-900 sm:text-base">
                  {bot?.name ?? chat.title}
                </h2>
                {bot ? (
                  <span className="hidden rounded-md bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-600 sm:inline">
                    {formatMachineName(bot)}
                  </span>
                ) : null}
              </div>
              {bot ? (
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500">
                  <span className="truncate">{formatBotStateLabel(bot.status)}</span>
                  <span className="font-mono text-slate-400 sm:hidden">· {formatMachineName(bot)}</span>
                  {bot.status.queued > 0 ? (
                    <span className="font-medium text-amber-600">· {bot.status.queued} 条排队</span>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>

          {/* Bot controls */}
          {bot ? (
            <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
              <button
                type="button"
                onClick={() => onOpenScreen(bot.id)}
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

        {/* Prominent blocked / approval banner */}
        {isBlocked ? (
          <button
            type="button"
            onClick={scrollToApproval}
            className="flex w-full items-center justify-between gap-2 border-t border-amber-200 bg-amber-500 px-4 py-2 text-left text-white transition hover:bg-amber-600"
          >
            <div className="flex items-center gap-2 min-w-0">
              <ShieldAlert className="h-4 w-4 shrink-0" />
              <span className="truncate text-xs font-semibold sm:text-sm">
                {bot?.status.blockedKind === 'auth'
                  ? '需要登录：请在执行机器上登录 Agent'
                  : '需要你审批：点击跳转到审批卡片'}
              </span>
            </div>
            <span className="shrink-0 rounded-md bg-white/20 px-2 py-0.5 text-xs font-semibold">
              去处理
            </span>
          </button>
        ) : null}

        {/* Machine offline notice */}
        {isOffline && bot ? (
          <div className="flex items-center gap-2 border-t border-rose-200 bg-rose-50 px-4 py-1.5 text-xs text-rose-700">
            <WifiOff className="h-3.5 w-3.5 shrink-0" />
            <span>
              机器 <span className="font-mono font-semibold">{formatMachineName(bot)}</span> 当前已断线，发送的消息将排队等待恢复后自动投递。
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
                <p className="text-sm font-medium text-slate-600">开始和 {bot?.name ?? chat.title} 对话</p>
                {bot?.role ? <p className="mt-1 text-xs text-slate-400">{bot.role}</p> : null}
              </div>
            ) : null}

            {timelineItems.map((item) =>
              item.kind === 'message' ? (
                <MessageItem
                  key={item.key}
                  message={item.message}
                  botName={bot?.name ?? chat.title}
                  botStatus={bot?.status}
                  onRetryDeliveredFailed={handleRetryDeliveredFailed}
                />
              ) : (
                <ApprovalCard
                  key={item.key}
                  approval={item.approval}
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
        <div className="mx-auto flex max-w-3xl items-end gap-2">
          <textarea
            ref={textareaRef}
            rows={1}
            value={inputText}
            onChange={(e) => {
              setInputText(e.target.value);
              e.target.style.height = 'auto';
              e.target.style.height = `${Math.min(e.target.scrollHeight, 140)}px`;
            }}
            onKeyDown={handleComposerKeyDown}
            placeholder={`发消息给 ${bot?.name ?? chat.title}…`}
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
      </form>

      {showDetail && bot ? (
        <BotDetailDrawer
          bot={bot}
          onClose={() => setShowDetail(false)}
          onDeleted={() => {
            setShowDetail(false);
            onBotDeleted();
          }}
        />
      ) : null}
    </div>
  );
}
