import { useEffect, useState, type FormEvent } from 'react';
import { Check, Loader2, ShieldAlert, Users, X } from 'lucide-react';
import { ROOM_MAX_MEMBERS } from '@crew/shared';
import { ApiRequestError } from '../lib/api.ts';
import { formatMachineName } from '../lib/format.ts';
import { useCrew } from '../context/CrewContext.tsx';
import { AgentBadge } from './AgentBadge.tsx';
import { StatusDot } from './StatusDot.tsx';

interface CreateRoomModalProps {
  onClose: () => void;
  onCreated: (roomId: string) => void;
}

export function CreateRoomModal({ onClose, onCreated }: CreateRoomModalProps) {
  const { store, createRoom } = useCrew();
  const bots = Object.values(store.bots).sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  const [title, setTitle] = useState('');
  const [goal, setGoal] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const toggleMember = (botId: string, enabled: boolean) => {
    if (!enabled) return;
    setError(null);
    setSelectedIds((prev) => {
      if (prev.includes(botId)) return prev.filter((id) => id !== botId);
      if (prev.length >= ROOM_MAX_MEMBERS) return prev;
      return [...prev, botId];
    });
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError('请填写群名称');
      return;
    }
    if (selectedIds.length < 1) {
      setError('请至少选择 1 个 Bot');
      return;
    }
    setSubmitting(true);
    try {
      const room = await createRoom({
        title: trimmedTitle,
        goal: goal.trim(),
        members: selectedIds,
      });
      onCreated(room.id);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : '创建群聊失败，请重试');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/50 backdrop-blur-[1px] sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="新建群聊"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[92dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-2xl bg-white shadow-2xl sm:rounded-2xl">
        <div className="flex shrink-0 items-center justify-between border-b border-slate-200 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Users className="h-5 w-5 text-indigo-600" />
            <h2 className="text-base font-semibold text-slate-900">新建群聊</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="crew-scroll flex-1 space-y-4 overflow-y-auto p-5">
          <div>
            <label htmlFor="room-title" className="mb-1 block text-xs font-medium text-slate-700">
              群名称 <span className="text-rose-500">*</span>
            </label>
            <input
              id="room-title"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={64}
              placeholder="例如：登录重构讨论"
              className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="room-goal" className="mb-1 block text-xs font-medium text-slate-700">
              群目标（可选）
            </label>
            <textarea
              id="room-goal"
              rows={2}
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              maxLength={2000}
              placeholder="一句话说明群目标，会写入每次发言提示"
              className="w-full resize-none rounded-xl border border-slate-300 px-3 py-2 text-sm focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 focus:outline-none"
            />
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-xs font-medium text-slate-700">
                选择成员 <span className="text-rose-500">*</span>
              </span>
              <span className="text-[11px] text-slate-500 tabular-nums">
                已选 {selectedIds.length} / {ROOM_MAX_MEMBERS}
              </span>
            </div>

            {bots.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50 p-4 text-center text-xs text-slate-500">
                还没有可用的 Bot，请先创建一个 Bot。
              </div>
            ) : (
              <div className="space-y-1.5">
                {bots.map((bot) => {
                  const selected = selectedIds.includes(bot.id);
                  const disabled = !bot.roomsEnabled || (!selected && selectedIds.length >= ROOM_MAX_MEMBERS);
                  return (
                    <button
                      key={bot.id}
                      type="button"
                      disabled={disabled}
                      onClick={() => toggleMember(bot.id, bot.roomsEnabled)}
                      className={`flex w-full items-center justify-between gap-3 rounded-xl border px-3 py-2.5 text-left transition ${
                        !bot.roomsEnabled
                          ? 'cursor-not-allowed border-slate-200 bg-slate-50/80 opacity-60'
                          : selected
                            ? 'border-indigo-500 bg-indigo-50/80 ring-1 ring-indigo-200'
                            : 'border-slate-200 bg-white hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50'
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span
                          className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md border ${
                            selected
                              ? 'border-indigo-600 bg-indigo-600 text-white'
                              : 'border-slate-300 bg-white'
                          }`}
                        >
                          {selected ? <Check className="h-3.5 w-3.5" /> : null}
                        </span>
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <StatusDot state={bot.status.state} size="sm" />
                            <span className="truncate text-sm font-medium text-slate-900">{bot.name}</span>
                            <AgentBadge agent={bot.agent} />
                            <span className="font-mono text-[11px] text-slate-400">@{bot.id}</span>
                          </div>
                          {!bot.roomsEnabled ? (
                            <p className="mt-0.5 text-[11px] font-medium text-amber-700">
                              重启这个 bot 以启用群聊
                            </p>
                          ) : (
                            <p className="mt-0.5 truncate text-[11px] text-slate-500">
                              {bot.role || formatMachineName(bot)}
                            </p>
                          )}
                        </div>
                      </div>
                      {selected ? (
                        <span className="shrink-0 rounded-full bg-indigo-100 px-2 py-0.5 text-[10px] font-semibold text-indigo-700 tabular-nums">
                          #{selectedIds.indexOf(bot.id) + 1}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {error ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-700"
            >
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-500" />
              <span>{error}</span>
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2 border-t border-slate-100 pt-4">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={submitting || selectedIds.length === 0}
              className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              <span>{submitting ? '正在创建…' : '创建群聊'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
