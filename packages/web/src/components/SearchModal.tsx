import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  AlertCircle,
  Loader2,
  MessageSquare,
  Search,
  Users,
  X,
} from 'lucide-react';
import type { Chat, SearchHit, SearchResponse } from '@crew/shared';
import { ApiRequestError, api } from '../lib/api.ts';
import { formatShortTime } from '../lib/format.ts';
import {
  flattenSearchResults,
  SearchRequestTracker,
  splitHighlightSegments,
  type FlattenedSearchItem,
} from '../lib/search.ts';
import { useCrew } from '../context/CrewContext.tsx';
import { AgentBadge } from './AgentBadge.tsx';
import { StatusDot } from './StatusDot.tsx';

interface SearchModalProps {
  onClose: () => void;
  onSelectChat: (chatId: string) => void;
  onJumpToMessage: (hit: { chatId: string; messageId: string; seq: number }) => void;
}

const DEBOUNCE_MS = 200;

function HighlightedText({ text, query }: { text: string; query: string }) {
  const segments = splitHighlightSegments(text, query);
  return (
    <>
      {segments.map((seg, i) =>
        seg.match ? (
          <mark
            key={i}
            className="rounded bg-amber-200/85 px-0.5 font-semibold text-slate-900"
          >
            {seg.text}
          </mark>
        ) : (
          <span key={i}>{seg.text}</span>
        ),
      )}
    </>
  );
}

export function SearchModal({ onClose, onSelectChat, onJumpToMessage }: SearchModalProps) {
  const { store } = useCrew();
  const [query, setQuery] = useState('');
  const [committedQuery, setCommittedQuery] = useState('');
  const [result, setResult] = useState<SearchResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const trackerRef = useRef<SearchRequestTracker>(new SearchRequestTracker());

  useEffect(() => {
    inputRef.current?.focus();
    const tracker = trackerRef.current;
    return () => {
      tracker.cancel();
    };
  }, []);

  // Debounced search with request sequence guard
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      trackerRef.current.cancel();
      setLoading(false);
      setError(null);
      setResult(null);
      setCommittedQuery('');
      setSelectedIndex(0);
      return;
    }

    setLoading(true);
    setError(null);

    const timer = window.setTimeout(() => {
      void trackerRef.current
        .run(trimmed, (q, signal) => api.search(q, 20, signal))
        .then((res) => {
          if (res.status === 'stale') return;
          if (res.status === 'empty') {
            setLoading(false);
            setResult(null);
            setCommittedQuery('');
            return;
          }
          if (res.status === 'error') {
            setLoading(false);
            setError(
              res.error instanceof ApiRequestError ? res.error.message : '搜索失败，请稍后重试',
            );
            return;
          }
          setLoading(false);
          setError(null);
          setCommittedQuery(res.query);
          setResult(res.data);
          setSelectedIndex(0);
        });
    }, DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
    };
  }, [query]);

  const flatItems = useMemo(() => flattenSearchResults(result), [result]);

  useEffect(() => {
    if (flatItems.length === 0) {
      setSelectedIndex(0);
    } else if (selectedIndex >= flatItems.length) {
      setSelectedIndex(flatItems.length - 1);
    }
  }, [flatItems.length, selectedIndex]);

  // Keep active item visible when navigating with arrow keys
  useEffect(() => {
    const container = listRef.current;
    if (!container) return;
    const active = container.querySelector<HTMLElement>('[data-search-active="true"]');
    active?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex]);

  const activateItem = useCallback(
    (item: FlattenedSearchItem) => {
      if (item.kind === 'chat') {
        onSelectChat(item.chat.id);
      } else {
        onJumpToMessage({
          chatId: item.hit.chatId,
          messageId: item.hit.messageId,
          seq: item.hit.seq,
        });
      }
      onClose();
    },
    [onClose, onJumpToMessage, onSelectChat],
  );

  // Global Esc handler while modal is mounted
  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  const handleInputKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (flatItems.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((i) => (i + 1) % flatItems.length);
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((i) => (i - 1 + flatItems.length) % flatItems.length);
      return;
    }
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      const target = flatItems[selectedIndex] ?? flatItems[0];
      if (target) activateItem(target);
    }
  };

  const resolveSpeakerName = (hit: SearchHit): string => {
    if (hit.from.kind === 'user') return '你';
    if (hit.from.kind === 'system') return '系统';
    const id = hit.from.id;
    return (id ? store.bots[id]?.name : undefined) ?? id ?? 'Bot';
  };

  const chats = result?.chats ?? [];
  const messages = result?.messages ?? [];
  const trimmedQuery = query.trim();
  const hasSearched = committedQuery.length > 0 && result !== null;

  const renderChatSubtitle = (chat: Chat): string => {
    if (chat.kind === 'room') {
      return chat.goal || `${chat.members.length} 位成员`;
    }
    const bot = store.bots[chat.botId];
    return bot?.role || `@${chat.botId}`;
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-slate-950/50 p-3 pt-[8vh] backdrop-blur-[1px] sm:p-4 sm:pt-[12vh]"
      role="dialog"
      aria-modal="true"
      aria-label="搜索会话和消息"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[78dvh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
        {/* Search input bar */}
        <div className="flex shrink-0 items-center gap-2.5 border-b border-slate-200 px-4 py-3">
          {loading ? (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-indigo-500" />
          ) : (
            <Search className="h-4 w-4 shrink-0 text-slate-400" />
          )}
          <input
            ref={inputRef}
            type="text"
            value={query}
            maxLength={100}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder="搜索会话标题、Bot 名称或消息正文…"
            aria-label="搜索关键词"
            autoComplete="off"
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none"
          />
          {query ? (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
              aria-label="清空搜索"
              className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
            >
              <X className="h-4 w-4" />
            </button>
          ) : null}
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-medium text-slate-500 hover:bg-slate-100"
          >
            Esc
          </button>
        </div>

        {/* Results body */}
        <div ref={listRef} className="crew-scroll flex-1 overflow-y-auto p-2">
          {!trimmedQuery ? (
            <div className="px-4 py-10 text-center text-xs text-slate-400">
              输入关键词搜索会话（标题、群目标、成员名）和历史消息
            </div>
          ) : error ? (
            <div
              role="alert"
              className="m-2 flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-700"
            >
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          ) : loading && !hasSearched ? (
            <div className="flex items-center justify-center gap-2 py-10 text-xs text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>正在搜索…</span>
            </div>
          ) : hasSearched && chats.length === 0 && messages.length === 0 ? (
            <div className="px-4 py-10 text-center text-xs text-slate-500">
              没有找到与「<span className="font-medium text-slate-700">{committedQuery}</span>」相关的会话或消息
            </div>
          ) : (
            <div className="space-y-3">
              {/* Chats group */}
              {chats.length > 0 ? (
                <section aria-label="会话搜索结果">
                  <div className="px-2.5 py-1 text-[11px] font-semibold tracking-wide text-slate-400">
                    会话（{chats.length}）
                  </div>
                  <ul className="space-y-0.5">
                    {chats.map((chat, idx) => {
                      const active = selectedIndex === idx;
                      const dmBot = chat.kind === 'dm' ? store.bots[chat.botId] : undefined;
                      const title = dmBot?.name ?? chat.title;
                      return (
                        <li key={chat.id}>
                          <button
                            type="button"
                            data-search-active={active ? 'true' : undefined}
                            onMouseEnter={() => setSelectedIndex(idx)}
                            onClick={() => activateItem({ kind: 'chat', key: `chat:${chat.id}`, chat })}
                            className={`flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left transition ${
                              active ? 'bg-indigo-50 text-indigo-950' : 'hover:bg-slate-50'
                            }`}
                          >
                            {chat.kind === 'room' ? (
                              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-indigo-100 text-indigo-700">
                                <Users className="h-4 w-4" />
                              </div>
                            ) : (
                              <div className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-slate-900 text-[11px] font-bold text-white">
                                {title.slice(0, 2).toUpperCase()}
                                {dmBot ? (
                                  <span className="absolute -right-0.5 -bottom-0.5 flex rounded-full bg-white p-0.5">
                                    <StatusDot state={dmBot.status.state} size="sm" />
                                  </span>
                                ) : null}
                              </div>
                            )}

                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                {chat.kind === 'room' ? (
                                  <span className="shrink-0 rounded bg-indigo-100 px-1 py-0.5 text-[10px] font-semibold text-indigo-700">
                                    群
                                  </span>
                                ) : null}
                                <span className="truncate text-sm font-medium text-slate-900">
                                  <HighlightedText text={title} query={committedQuery} />
                                </span>
                                {dmBot ? <AgentBadge agent={dmBot.agent} /> : null}
                              </div>
                              <p className="mt-0.5 truncate text-xs text-slate-500">
                                <HighlightedText
                                  text={renderChatSubtitle(chat)}
                                  query={committedQuery}
                                />
                              </p>
                            </div>

                            {chat.unread > 0 ? (
                              <span className="inline-flex min-w-5 shrink-0 items-center justify-center rounded-full bg-indigo-600 px-1.5 py-0.5 text-[10px] font-bold text-white tabular-nums">
                                {chat.unread > 99 ? '99+' : chat.unread}
                              </span>
                            ) : null}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ) : null}

              {/* Messages group */}
              {messages.length > 0 ? (
                <section aria-label="消息搜索结果">
                  <div className="px-2.5 py-1 text-[11px] font-semibold tracking-wide text-slate-400">
                    消息（{messages.length}）
                  </div>
                  <ul className="space-y-0.5">
                    {messages.map((hit, idx) => {
                      const flatIdx = chats.length + idx;
                      const active = selectedIndex === flatIdx;
                      const targetChat = store.chats[hit.chatId];
                      const chatName =
                        targetChat?.kind === 'dm'
                          ? (store.bots[targetChat.botId]?.name ?? targetChat.title)
                          : (targetChat?.title ?? hit.chatId);
                      const speaker = resolveSpeakerName(hit);

                      return (
                        <li key={`${hit.chatId}:${hit.messageId}`}>
                          <button
                            type="button"
                            data-search-active={active ? 'true' : undefined}
                            onMouseEnter={() => setSelectedIndex(flatIdx)}
                            onClick={() =>
                              activateItem({
                                kind: 'message',
                                key: `msg:${hit.chatId}:${hit.messageId}`,
                                hit,
                              })
                            }
                            className={`flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition ${
                              active ? 'bg-indigo-50 text-indigo-950' : 'hover:bg-slate-50'
                            }`}
                          >
                            <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-500">
                              <MessageSquare className="h-3.5 w-3.5" />
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center justify-between gap-2 text-[11px]">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  {targetChat?.kind === 'room' ? (
                                    <span className="shrink-0 rounded bg-indigo-100 px-1 py-0.2 text-[10px] font-semibold text-indigo-700">
                                      群
                                    </span>
                                  ) : null}
                                  <span className="truncate font-semibold text-slate-800">
                                    {chatName}
                                  </span>
                                  <span className="text-slate-300">·</span>
                                  <span className="truncate text-slate-600">{speaker}</span>
                                </div>
                                <span className="shrink-0 text-slate-400 tabular-nums">
                                  {formatShortTime(hit.ts)}
                                </span>
                              </div>
                              <p className="mt-1 line-clamp-2 break-words text-xs leading-relaxed text-slate-600">
                                <HighlightedText text={hit.snippet} query={committedQuery} />
                              </p>
                            </div>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ) : null}
            </div>
          )}
        </div>

        {/* Footer keyboard hints */}
        <div className="hidden shrink-0 items-center justify-between border-t border-slate-100 bg-slate-50/80 px-4 py-2 text-[11px] text-slate-400 sm:flex">
          <span>↑↓ 切换结果 · ↵ 跳转打开 · Esc 关闭</span>
          <span className="font-mono">⌘K / Ctrl+K</span>
        </div>
      </div>
    </div>
  );
}
