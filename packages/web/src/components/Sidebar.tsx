import {
  LogOut,
  Plus,
  Search,
  ShieldAlert,
  Terminal,
  Users,
  Wifi,
  WifiOff,
} from 'lucide-react';
import {
  formatBotStateLabel,
  formatMachineName,
  formatShortTime,
  formatTurnPhase,
} from '../lib/format.ts';
import {
  selectPendingApprovalCount,
  selectSortedChats,
} from '../lib/store.ts';
import { useCrew } from '../context/CrewContext.tsx';
import { AgentBadge } from './AgentBadge.tsx';
import { StatusDot } from './StatusDot.tsx';

interface SidebarProps {
  selectedView: { kind: 'chat'; chatId: string } | { kind: 'approvals' } | { kind: 'empty' };
  onSelectChat: (chatId: string) => void;
  onSelectApprovals: () => void;
  onOpenCreateBot: () => void;
  onOpenCreateRoom: () => void;
  onOpenSearch: () => void;
}

export function Sidebar({
  selectedView,
  onSelectChat,
  onSelectApprovals,
  onOpenCreateBot,
  onOpenCreateRoom,
  onOpenSearch,
}: SidebarProps) {
  const { store, connectionStatus, logout } = useCrew();
  const chats = selectSortedChats(store);
  const pendingApprovals = selectPendingApprovalCount(store);

  return (
    <aside className="flex h-full flex-col bg-white">
      {/* Top branding + actions */}
      <header className="pt-safe flex shrink-0 items-center justify-between border-b border-slate-200 bg-slate-900 px-3.5 py-3 text-white">
        <div className="flex items-center gap-2 min-w-0">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-sky-400 to-indigo-500 shadow-sm">
            <Terminal className="h-4 w-4 text-white" />
          </div>
          <div className="min-w-0">
            <h1 className="text-sm font-bold tracking-tight">Crew</h1>
            <div className="flex items-center gap-1 text-[10px] text-slate-300">
              {connectionStatus === 'connected' ? (
                <>
                  <Wifi className="h-3 w-3 text-emerald-400" />
                  <span>实时已连接</span>
                </>
              ) : connectionStatus === 'syncing' || connectionStatus === 'connecting' ? (
                <>
                  <Wifi className="h-3 w-3 animate-pulse text-sky-400" />
                  <span>正在同步…</span>
                </>
              ) : (
                <>
                  <WifiOff className="h-3 w-3 text-amber-400" />
                  <span>重连中…</span>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={onOpenCreateRoom}
            title="新建群聊"
            aria-label="新建群聊"
            className="inline-flex items-center gap-1 rounded-lg bg-slate-800 px-2 py-1.5 text-xs font-medium text-slate-100 transition hover:bg-slate-700"
          >
            <Users className="h-3.5 w-3.5" />
            <span>建群</span>
          </button>
          <button
            type="button"
            onClick={onOpenCreateBot}
            title="新建 Bot"
            aria-label="新建 Bot"
            className="inline-flex items-center gap-1 rounded-lg bg-indigo-500 px-2 py-1.5 text-xs font-semibold text-white transition hover:bg-indigo-400 active:bg-indigo-600"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>Bot</span>
          </button>
          <button
            type="button"
            onClick={() => void logout()}
            title="退出登录"
            aria-label="退出登录"
            className="rounded-lg p-1.5 text-slate-300 transition hover:bg-slate-800 hover:text-white"
          >
            <LogOut className="h-4 w-4" />
          </button>
        </div>
      </header>

      {/* Search trigger & Approval Inbox entry at top */}
      <div className="shrink-0 space-y-2 border-b border-slate-200 p-2.5">
        <button
          type="button"
          onClick={onOpenSearch}
          aria-label="搜索会话和消息"
          className="flex w-full items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-left text-xs text-slate-500 transition hover:border-slate-300 hover:bg-slate-100 hover:text-slate-700"
        >
          <span className="inline-flex items-center gap-2 min-w-0">
            <Search className="h-3.5 w-3.5 shrink-0 text-slate-400" />
            <span className="truncate">搜索会话或消息…</span>
          </span>
          <kbd className="hidden shrink-0 rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-400 sm:inline-block">
            ⌘K
          </kbd>
        </button>

        <button
          type="button"
          onClick={onSelectApprovals}
          className={`flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-left transition ${
            selectedView.kind === 'approvals'
              ? 'bg-amber-50 text-amber-950 ring-1 ring-amber-300'
              : pendingApprovals > 0
                ? 'bg-amber-50/70 text-amber-950 hover:bg-amber-100/70'
                : 'bg-slate-50 text-slate-700 hover:bg-slate-100'
          }`}
        >
          <div className="flex items-center gap-2.5">
            <div
              className={`flex h-8 w-8 items-center justify-center rounded-lg ${
                pendingApprovals > 0
                  ? 'bg-amber-500 text-white shadow-xs'
                  : 'bg-slate-200 text-slate-600'
              }`}
            >
              <ShieldAlert className="h-4 w-4" />
            </div>
            <div>
              <div className="text-sm font-semibold">审批收件箱</div>
              <div className="text-[11px] text-slate-500">
                {pendingApprovals > 0 ? `${pendingApprovals} 项等待你处理` : '暂无待处理审批'}
              </div>
            </div>
          </div>
          {pendingApprovals > 0 ? (
            <span className="inline-flex min-w-6 items-center justify-center rounded-full bg-amber-500 px-2 py-0.5 text-xs font-bold text-white tabular-nums">
              {pendingApprovals}
            </span>
          ) : null}
        </button>
      </div>

      {/* Mixed DM + Room chat list */}
      <div className="crew-scroll flex-1 overflow-y-auto">
        {chats.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
            <p className="text-sm font-medium text-slate-600">还没有会话</p>
            <p className="mt-1 text-xs text-slate-400">点击右上角创建 Bot 或群聊开始对话</p>
          </div>
        ) : (
          <ul className="divide-y divide-slate-100">
            {chats.map((chat) => {
              const isSelected = selectedView.kind === 'chat' && selectedView.chatId === chat.id;

              if (chat.kind === 'room') {
                const visibleMembers = chat.members.slice(0, 3);
                const extraCount = Math.max(0, chat.members.length - 3);
                const currentSpeaker = chat.cycle?.current
                  ? (store.bots[chat.cycle.current.botId]?.name ?? chat.cycle.current.botId)
                  : null;
                const currentPhase = chat.cycle?.current
                  ? formatTurnPhase(chat.cycle.current.phase)
                  : null;

                return (
                  <li key={chat.id}>
                    <button
                      type="button"
                      onClick={() => onSelectChat(chat.id)}
                      className={`flex w-full items-start gap-3 px-4 py-3 text-left transition ${
                        isSelected ? 'bg-indigo-50/80' : 'hover:bg-slate-50 active:bg-slate-100'
                      }`}
                    >
                      {/* Stacked member avatars (up to 3 + overflow number) */}
                      <div className="mt-1 flex h-9 w-9 shrink-0 items-center justify-center">
                        {visibleMembers.length === 0 ? (
                          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-slate-200 text-slate-500">
                            <Users className="h-4 w-4" />
                          </div>
                        ) : (
                          <div className="relative flex h-9 w-9 items-center justify-center">
                            <div className="flex -space-x-2">
                              {visibleMembers.map((botId, idx) => {
                                const m = store.bots[botId];
                                const initials = (m?.name ?? botId).slice(0, 1).toUpperCase();
                                const tones = ['bg-indigo-600', 'bg-sky-600', 'bg-slate-800'];
                                return (
                                  <span
                                    key={botId}
                                    className={`inline-flex h-6 w-6 items-center justify-center rounded-full border-2 border-white text-[10px] font-bold text-white ${tones[idx % tones.length]}`}
                                  >
                                    {initials}
                                  </span>
                                );
                              })}
                            </div>
                            {extraCount > 0 ? (
                              <span className="absolute -right-1 -bottom-0.5 rounded-full border border-white bg-slate-700 px-1 text-[9px] font-bold text-white tabular-nums">
                                +{extraCount}
                              </span>
                            ) : null}
                          </div>
                        )}
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="shrink-0 rounded bg-indigo-100 px-1 py-0.5 text-[10px] font-semibold text-indigo-700">
                              群
                            </span>
                            <span className="truncate text-sm font-semibold text-slate-900">
                              {chat.title}
                            </span>
                            {chat.cycle === null && chat.pendingUserCount > 0 ? (
                              <span className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                                待继续
                              </span>
                            ) : null}
                          </div>
                          {chat.lastMessage ? (
                            <span className="shrink-0 text-[11px] text-slate-400 tabular-nums">
                              {formatShortTime(chat.lastMessage.ts)}
                            </span>
                          ) : null}
                        </div>

                        <div className="mt-0.5 flex items-center justify-between gap-2">
                          {currentSpeaker ? (
                            <p className="truncate text-xs font-medium text-indigo-600">
                              {currentSpeaker} · {currentPhase}
                            </p>
                          ) : (
                            <p className="truncate text-xs text-slate-500">
                              {chat.lastMessage ? (
                                <>
                                  {chat.lastMessage.fromKind === 'user' ? '你: ' : ''}
                                  {chat.lastMessage.text}
                                </>
                              ) : chat.goal ? (
                                chat.goal
                              ) : (
                                `${chat.members.length} 位成员`
                              )}
                            </p>
                          )}
                          {chat.unread > 0 ? (
                            <span className="inline-flex min-w-5 shrink-0 items-center justify-center rounded-full bg-indigo-600 px-1.5 py-0.5 text-[10px] font-bold text-white tabular-nums">
                              {chat.unread > 99 ? '99+' : chat.unread}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </button>
                  </li>
                );
              }

              // DM chat item
              const bot = store.bots[chat.botId];
              const isOffline = bot ? !bot.status.machineOnline : false;
              const isBlocked = bot?.status.state === 'blocked';

              return (
                <li key={chat.id}>
                  <button
                    type="button"
                    onClick={() => onSelectChat(chat.id)}
                    className={`flex w-full items-start gap-3 px-4 py-3 text-left transition ${
                      isSelected ? 'bg-indigo-50/80' : 'hover:bg-slate-50 active:bg-slate-100'
                    }`}
                  >
                    <div className="relative mt-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-slate-900 text-xs font-bold text-white">
                      {(bot?.name ?? chat.title).slice(0, 2).toUpperCase()}
                      {bot ? (
                        <span className="absolute -right-0.5 -bottom-0.5 flex rounded-full bg-white p-0.5">
                          <StatusDot state={bot.status.state} size="sm" />
                        </span>
                      ) : null}
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="truncate text-sm font-semibold text-slate-900">
                            {bot?.name ?? chat.title}
                          </span>
                          {bot ? <AgentBadge agent={bot.agent} /> : null}
                          {isOffline ? (
                            <span
                              title="机器已断线"
                              className="inline-flex shrink-0 items-center gap-0.5 rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700"
                            >
                              <WifiOff className="h-2.5 w-2.5" />
                              <span>断线</span>
                            </span>
                          ) : null}
                          {isBlocked ? (
                            <span className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                              待审批
                            </span>
                          ) : null}
                        </div>
                        {chat.lastMessage ? (
                          <span className="shrink-0 text-[11px] text-slate-400 tabular-nums">
                            {formatShortTime(chat.lastMessage.ts)}
                          </span>
                        ) : null}
                      </div>

                      <div className="mt-0.5 flex items-center justify-between gap-2">
                        <p className="truncate text-xs text-slate-500">
                          {chat.lastMessage ? (
                            <>
                              {chat.lastMessage.fromKind === 'user' ? '你: ' : ''}
                              {chat.lastMessage.text}
                            </>
                          ) : bot ? (
                            `${formatMachineName(bot)} · ${formatBotStateLabel(bot.status)}`
                          ) : (
                            '暂无消息'
                          )}
                        </p>
                        {chat.unread > 0 ? (
                          <span className="inline-flex min-w-5 shrink-0 items-center justify-center rounded-full bg-indigo-600 px-1.5 py-0.5 text-[10px] font-bold text-white tabular-nums">
                            {chat.unread > 99 ? '99+' : chat.unread}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>
  );
}
