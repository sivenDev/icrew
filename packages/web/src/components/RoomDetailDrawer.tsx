import { useEffect, useState, type FormEvent } from 'react';
import { Check, Loader2, Settings2, ShieldAlert, Trash2, X } from 'lucide-react';
import { ROOM_MAX_MEMBERS, type RoomChat } from '@crew/shared';
import { ApiRequestError } from '../lib/api.ts';
import { formatMachineName } from '../lib/format.ts';
import { useCrew } from '../context/CrewContext.tsx';
import { AgentBadge } from './AgentBadge.tsx';
import { StatusDot } from './StatusDot.tsx';

interface RoomDetailDrawerProps {
  room: RoomChat;
  onClose: () => void;
  onDeleted: () => void;
}

export function RoomDetailDrawer({ room, onClose, onDeleted }: RoomDetailDrawerProps) {
  const { store, updateRoom, deleteRoom } = useCrew();
  const allBots = Object.values(store.bots).sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  const [title, setTitle] = useState(room.title);
  const [goal, setGoal] = useState(room.goal);
  const [selectedIds, setSelectedIds] = useState<string[]>(() => [...room.members]);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const toggleMember = (botId: string, canAdd: boolean) => {
    setError(null);
    setSavedNotice(false);
    setSelectedIds((prev) => {
      if (prev.includes(botId)) {
        return prev.filter((id) => id !== botId);
      }
      if (!canAdd || prev.length >= ROOM_MAX_MEMBERS) return prev;
      return [...prev, botId];
    });
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSavedNotice(false);
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError('群名称不能为空');
      return;
    }
    if (selectedIds.length < 1) {
      setError('群里至少需要保留 1 个成员');
      return;
    }
    setSaving(true);
    try {
      await updateRoom(room.id, {
        title: trimmedTitle,
        goal: goal.trim(),
        members: selectedIds,
      });
      setSavedNotice(true);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    setDeleting(true);
    setError(null);
    try {
      await deleteRoom(room.id);
      onDeleted();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : '删除群聊失败');
      setDeleting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-slate-950/50 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-label={`${room.title} 群设置`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex h-full w-full max-w-md flex-col bg-white shadow-2xl">
        <div className="pt-safe flex shrink-0 items-center justify-between border-b border-slate-200 px-4 py-3">
          <div className="flex items-center gap-2">
            <Settings2 className="h-4 w-4 text-slate-600" />
            <h3 className="text-sm font-semibold text-slate-900">群设置</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="crew-scroll flex-1 space-y-5 overflow-y-auto p-4">
          <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs">
            <span className="text-slate-400">群 ID：</span>
            <span className="font-mono font-medium text-slate-700">{room.id}</span>
          </div>

          <form onSubmit={(e) => void handleSave(e)} className="space-y-4">
            <div>
              <label htmlFor="edit-room-title" className="mb-1 block text-xs font-medium text-slate-700">
                群名称
              </label>
              <input
                id="edit-room-title"
                type="text"
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value);
                  setSavedNotice(false);
                }}
                maxLength={64}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor="edit-room-goal" className="mb-1 block text-xs font-medium text-slate-700">
                群目标
              </label>
              <textarea
                id="edit-room-goal"
                rows={3}
                value={goal}
                onChange={(e) => {
                  setGoal(e.target.value);
                  setSavedNotice(false);
                }}
                maxLength={2000}
                placeholder="一句话说明群目标（可选）"
                className="w-full resize-none rounded-xl border border-slate-300 px-3 py-2 text-sm focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 focus:outline-none"
              />
            </div>

            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <span className="text-xs font-medium text-slate-700">群成员（增删）</span>
                <span className="text-[11px] text-slate-500 tabular-nums">
                  {selectedIds.length} / {ROOM_MAX_MEMBERS}
                </span>
              </div>
              <p className="mb-2 text-[11px] text-slate-400">
                新加入的成员下一次讨论生效；移出成员会立即停止后续派发。
              </p>

              <div className="space-y-1.5">
                {allBots.map((bot) => {
                  const selected = selectedIds.includes(bot.id);
                  const alreadyInRoom = room.members.includes(bot.id);
                  const canAdd = bot.roomsEnabled || alreadyInRoom;
                  const disabled = !selected && (!canAdd || selectedIds.length >= ROOM_MAX_MEMBERS);

                  return (
                    <button
                      key={bot.id}
                      type="button"
                      disabled={disabled}
                      onClick={() => toggleMember(bot.id, canAdd)}
                      className={`flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition ${
                        !canAdd && !selected
                          ? 'cursor-not-allowed border-slate-200 bg-slate-50 opacity-60'
                          : selected
                            ? 'border-indigo-500 bg-indigo-50/80 ring-1 ring-indigo-200'
                            : 'border-slate-200 bg-white hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50'
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span
                          className={`flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded border ${
                            selected
                              ? 'border-indigo-600 bg-indigo-600 text-white'
                              : 'border-slate-300 bg-white'
                          }`}
                        >
                          {selected ? <Check className="h-3 w-3" /> : null}
                        </span>
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <StatusDot state={bot.status.state} size="sm" />
                            <span className="truncate text-sm font-medium text-slate-900">{bot.name}</span>
                            <AgentBadge agent={bot.agent} />
                            <span className="font-mono text-[11px] text-slate-400">@{bot.id}</span>
                          </div>
                          {!bot.roomsEnabled && !alreadyInRoom ? (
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
                    </button>
                  );
                })}
              </div>
            </div>

            {error ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700"
              >
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-500" />
                <span>{error}</span>
              </div>
            ) : null}

            {savedNotice ? (
              <p className="inline-flex items-center gap-1 text-xs font-medium text-emerald-600">
                <Check className="h-3.5 w-3.5" />
                <span>已保存修改</span>
              </p>
            ) : null}

            <button
              type="submit"
              disabled={saving || selectedIds.length === 0}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              <span>保存设置</span>
            </button>
          </form>

          {/* Danger zone */}
          <div className="rounded-xl border border-rose-200 bg-rose-50/50 p-3.5">
            <h4 className="text-xs font-semibold text-rose-800">删除群聊</h4>
            <p className="mt-1 text-xs leading-relaxed text-rose-700/90">
              将归档群消息并立即终止进行中的讨论；群内待处理的审批卡片会自动迁回对应 Bot 的单聊。删除后群 ID 不可复用。
            </p>
            {!confirmDelete ? (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-rose-300 bg-white px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-50"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>删除此群</span>
              </button>
            ) : (
              <div className="mt-3 flex items-center gap-2">
                <button
                  type="button"
                  disabled={deleting}
                  onClick={() => void handleDelete()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
                >
                  {deleting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                  <span>确认删除</span>
                </button>
                <button
                  type="button"
                  disabled={deleting}
                  onClick={() => setConfirmDelete(false)}
                  className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
                >
                  取消
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
