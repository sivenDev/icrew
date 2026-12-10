import { useEffect, useState, type FormEvent } from 'react';
import { AlertTriangle, Check, Loader2, Settings2, Trash2, X } from 'lucide-react';
import type { Bot } from '@crew/shared';
import { ApiRequestError } from '../lib/api.ts';
import { formatMachineName } from '../lib/format.ts';
import { useCrew } from '../context/CrewContext.tsx';
import { AgentBadge } from './AgentBadge.tsx';

interface BotDetailDrawerProps {
  bot: Bot;
  onClose: () => void;
  onDeleted: () => void;
}

export function BotDetailDrawer({ bot, onClose, onDeleted }: BotDetailDrawerProps) {
  const { updateBot, deleteBot } = useCrew();
  const [name, setName] = useState(bot.name);
  const [role, setRole] = useState(bot.role);
  const [persona, setPersona] = useState(bot.persona);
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

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError('名称不能为空');
      return;
    }
    setSaving(true);
    setError(null);
    setSavedNotice(false);
    try {
      await updateBot(bot.id, {
        name: name.trim(),
        role: role.trim(),
        persona: persona.trim(),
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
      await deleteBot(bot.id);
      onDeleted();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : '删除失败');
      setDeleting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-slate-950/50 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-label={`${bot.name} 资料与设置`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex h-full w-full max-w-md flex-col bg-white shadow-2xl">
        <div className="pt-safe flex shrink-0 items-center justify-between border-b border-slate-200 px-4 py-3">
          <div className="flex items-center gap-2">
            <Settings2 className="h-4 w-4 text-slate-600" />
            <h3 className="text-sm font-semibold text-slate-900">Bot 资料与设置</h3>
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
          {/* Readonly metadata */}
          <dl className="grid grid-cols-2 gap-3 rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs">
            <div>
              <dt className="text-slate-400">Bot ID</dt>
              <dd className="mt-0.5 font-mono font-medium text-slate-800">{bot.id}</dd>
            </div>
            <div>
              <dt className="text-slate-400">Agent</dt>
              <dd className="mt-1">
                <AgentBadge agent={bot.agent} showClaude size="sm" />
              </dd>
            </div>
            <div>
              <dt className="text-slate-400">机器</dt>
              <dd className="mt-0.5 font-medium text-slate-800">
                {formatMachineName(bot)}
                {!bot.status.machineOnline ? (
                  <span className="ml-1 text-rose-600">（离线）</span>
                ) : null}
              </dd>
            </div>
            <div>
              <dt className="text-slate-400">权限模式</dt>
              <dd className="mt-0.5 font-mono font-medium text-slate-800">{bot.permissionMode}</dd>
            </div>
            <div className="col-span-2">
              <dt className="text-slate-400">工作目录</dt>
              <dd className="mt-0.5 break-all font-mono text-slate-800">{bot.cwd}</dd>
            </div>
            <div className="col-span-2">
              <dt className="text-slate-400">终端</dt>
              <dd className="mt-0.5 truncate font-mono text-slate-700">{bot.terminal ?? '无'}</dd>
            </div>
          </dl>

          {!bot.relayEnabled || !bot.roomsEnabled ? (
            <div
              role="status"
              className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-900"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
              <div className="space-y-0.5">
                {!bot.relayEnabled ? (
                  <p className="font-medium">重启以启用 bot 互发消息</p>
                ) : null}
                {!bot.roomsEnabled ? (
                  <p className="font-medium">重启这个 bot 以启用群聊</p>
                ) : null}
              </div>
            </div>
          ) : null}

          {/* Editable form */}
          <form onSubmit={(e) => void handleSave(e)} className="space-y-3.5">
            <div>
              <label htmlFor="edit-bot-name" className="mb-1 block text-xs font-medium text-slate-700">
                显示名称
              </label>
              <input
                id="edit-bot-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={64}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor="edit-bot-role" className="mb-1 block text-xs font-medium text-slate-700">
                角色
              </label>
              <input
                id="edit-bot-role"
                type="text"
                value={role}
                onChange={(e) => setRole(e.target.value)}
                maxLength={200}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor="edit-bot-persona" className="mb-1 block text-xs font-medium text-slate-700">
                人设（下一条投递消息生效）
              </label>
              <textarea
                id="edit-bot-persona"
                rows={4}
                value={persona}
                onChange={(e) => setPersona(e.target.value)}
                maxLength={4000}
                className="w-full resize-none rounded-xl border border-slate-300 px-3 py-2 text-sm focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 focus:outline-none"
              />
            </div>

            {error ? (
              <p className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                {error}
              </p>
            ) : null}

            {savedNotice ? (
              <p className="inline-flex items-center gap-1 text-xs font-medium text-emerald-600">
                <Check className="h-3.5 w-3.5" />
                <span>已保存修改</span>
              </p>
            ) : null}

            <button
              type="submit"
              disabled={saving}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              <span>保存修改</span>
            </button>
          </form>

          {/* Danger zone */}
          <div className="rounded-xl border border-rose-200 bg-rose-50/50 p-3.5">
            <h4 className="text-xs font-semibold text-rose-800">删除 Bot</h4>
            <p className="mt-1 text-xs leading-relaxed text-rose-700/90">
              将终止终端、作废令牌并归档会话。删除后的 Bot ID（<code className="font-mono">{bot.id}</code>）不可再次复用。
            </p>
            {!confirmDelete ? (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-rose-300 bg-white px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-50"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>删除此 Bot</span>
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
