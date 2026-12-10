import { useEffect, useState, type FormEvent } from 'react';
import { AlertTriangle, Bot as BotIcon, Loader2, RefreshCw, ShieldAlert, X } from 'lucide-react';
import type { AgentKind, PermissionMode } from '@crew/shared';
import { ApiRequestError } from '../lib/api.ts';
import {
  getPermissionOptionsForAgent,
  normalizePermissionModeForAgent,
  validateBotId,
  validateCwd,
} from '../lib/format.ts';
import { useCrew } from '../context/CrewContext.tsx';

interface CreateBotModalProps {
  onClose: () => void;
  onCreated: (chatId: string) => void;
}

const LOCAL_MACHINE_SENTINEL = '__local__';

export function CreateBotModal({ onClose, onCreated }: CreateBotModalProps) {
  const { store, refreshMachines, createBot } = useCrew();
  const machines = Object.values(store.machines).sort((a, b) => {
    if (a.local !== b.local) return a.local ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  const [persona, setPersona] = useState('');
  const [agent, setAgent] = useState<AgentKind>('claude');
  const [machineSelection, setMachineSelection] = useState<string>(LOCAL_MACHINE_SENTINEL);
  const [cwd, setCwd] = useState('/srv/demo');
  const [permissionMode, setPermissionMode] = useState<PermissionMode>('default');

  const permissionOptions = getPermissionOptionsForAgent(agent);

  const handleSelectAgent = (nextAgent: AgentKind) => {
    setAgent(nextAgent);
    setPermissionMode((prev) => normalizePermissionModeForAgent(nextAgent, prev));
  };

  const [loadingMachines, setLoadingMachines] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [touched, setTouched] = useState<{ id?: boolean; name?: boolean; cwd?: boolean }>({});

  useEffect(() => {
    setLoadingMachines(true);
    void refreshMachines().finally(() => setLoadingMachines(false));
  }, [refreshMachines]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const idError = validateBotId(id);
  const nameError = !name.trim() ? '请填写显示名' : name.trim().length > 64 ? '最多 64 个字符' : null;
  const cwdError = validateCwd(cwd.trim());

  const selectedMachine =
    machineSelection === LOCAL_MACHINE_SENTINEL
      ? machines.find((m) => m.local)
      : machines.find((m) => m.name === machineSelection);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setTouched({ id: true, name: true, cwd: true });
    setServerError(null);

    if (idError || nameError || cwdError) return;

    setSubmitting(true);
    try {
      // local: true machine MUST submit machine: null
      const machinePayload =
        machineSelection === LOCAL_MACHINE_SENTINEL || selectedMachine?.local
          ? null
          : machineSelection;

      const bot = await createBot({
        id: id.trim(),
        name: name.trim(),
        role: role.trim(),
        persona: persona.trim(),
        agent,
        machine: machinePayload,
        cwd: cwd.trim(),
        permissionMode,
      });
      onCreated(`dm-${bot.id}`);
    } catch (err) {
      setServerError(err instanceof ApiRequestError ? err.message : '创建失败，请重试');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/50 backdrop-blur-[1px] sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="新建 Bot"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[92dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-2xl bg-white shadow-2xl sm:rounded-2xl">
        <div className="flex shrink-0 items-center justify-between border-b border-slate-200 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <BotIcon className="h-5 w-5 text-indigo-600" />
            <h2 className="text-base font-semibold text-slate-900">新建 Bot</h2>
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
          {/* ID & Name */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="bot-id" className="mb-1 block text-xs font-medium text-slate-700">
                Bot ID <span className="text-rose-500">*</span>
              </label>
              <input
                id="bot-id"
                type="text"
                value={id}
                onChange={(e) => setId(e.target.value)}
                onBlur={() => setTouched((t) => ({ ...t, id: true }))}
                placeholder="例如：fixer-2"
                autoComplete="off"
                spellCheck={false}
                className={`w-full rounded-xl border px-3 py-2 font-mono text-sm focus:ring-2 focus:outline-none ${
                  touched.id && idError
                    ? 'border-rose-400 focus:border-rose-500 focus:ring-rose-100'
                    : 'border-slate-300 focus:border-indigo-400 focus:ring-indigo-100'
                }`}
              />
              {touched.id && idError ? (
                <p className="mt-1 text-[11px] text-rose-600">{idError}</p>
              ) : (
                <p className="mt-1 text-[11px] text-slate-400">小写字母、数字和 -，最长 27 位</p>
              )}
            </div>

            <div>
              <label htmlFor="bot-name" className="mb-1 block text-xs font-medium text-slate-700">
                显示名称 <span className="text-rose-500">*</span>
              </label>
              <input
                id="bot-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                onBlur={() => setTouched((t) => ({ ...t, name: true }))}
                placeholder="例如：后端助手"
                className={`w-full rounded-xl border px-3 py-2 text-sm focus:ring-2 focus:outline-none ${
                  touched.name && nameError
                    ? 'border-rose-400 focus:border-rose-500 focus:ring-rose-100'
                    : 'border-slate-300 focus:border-indigo-400 focus:ring-indigo-100'
                }`}
              />
              {touched.name && nameError ? (
                <p className="mt-1 text-[11px] text-rose-600">{nameError}</p>
              ) : null}
            </div>
          </div>

          {/* Role */}
          <div>
            <label htmlFor="bot-role" className="mb-1 block text-xs font-medium text-slate-700">
              角色
            </label>
            <input
              id="bot-role"
              type="text"
              value={role}
              onChange={(e) => setRole(e.target.value)}
              placeholder="一句话描述职责，例如：负责修 bug 和补测试"
              maxLength={200}
              className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 focus:outline-none"
            />
          </div>

          {/* Persona */}
          <div>
            <label htmlFor="bot-persona" className="mb-1 block text-xs font-medium text-slate-700">
              人设 / 风格说明
            </label>
            <textarea
              id="bot-persona"
              rows={3}
              value={persona}
              onChange={(e) => setPersona(e.target.value)}
              placeholder="例如：说话简短，先给结论，改代码前说明影响范围"
              maxLength={4000}
              className="w-full resize-none rounded-xl border border-slate-300 px-3 py-2 text-sm focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 focus:outline-none"
            />
          </div>

          {/* Machine */}
          <div>
            <div className="mb-1 flex items-center justify-between">
              <label htmlFor="bot-machine" className="text-xs font-medium text-slate-700">
                执行机器 <span className="text-rose-500">*</span>
              </label>
              <button
                type="button"
                onClick={() => {
                  setLoadingMachines(true);
                  void refreshMachines().finally(() => setLoadingMachines(false));
                }}
                disabled={loadingMachines}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-600 hover:text-indigo-700"
              >
                <RefreshCw className={`h-3 w-3 ${loadingMachines ? 'animate-spin' : ''}`} />
                <span>刷新机器</span>
              </button>
            </div>
            <select
              id="bot-machine"
              value={machineSelection}
              onChange={(e) => setMachineSelection(e.target.value)}
              className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 focus:outline-none"
            >
              {machines.length === 0 ? (
                <option value={LOCAL_MACHINE_SENTINEL}>本机（Server 所在机器）</option>
              ) : (
                machines.map((m) => (
                  <option key={m.name} value={m.local ? LOCAL_MACHINE_SENTINEL : m.name}>
                    {m.name}
                    {m.local ? '（本机）' : ''}
                    {m.online ? '' : ' [离线]'}
                  </option>
                ))
              )}
            </select>
            {selectedMachine && !selectedMachine.online ? (
              <p className="mt-1 text-[11px] text-amber-600">
                注意：所选机器当前离线，创建可能会返回 503 错误。
              </p>
            ) : null}
          </div>

          {/* CWD */}
          <div>
            <label htmlFor="bot-cwd" className="mb-1 block text-xs font-medium text-slate-700">
              工作目录（cwd） <span className="text-rose-500">*</span>
            </label>
            <input
              id="bot-cwd"
              type="text"
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
              onBlur={() => setTouched((t) => ({ ...t, cwd: true }))}
              placeholder="/srv/project"
              spellCheck={false}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-sm focus:ring-2 focus:outline-none ${
                touched.cwd && cwdError
                  ? 'border-rose-400 focus:border-rose-500 focus:ring-rose-100'
                  : 'border-slate-300 focus:border-indigo-400 focus:ring-indigo-100'
              }`}
            />
            {touched.cwd && cwdError ? (
              <p className="mt-1 text-[11px] text-rose-600">{cwdError}</p>
            ) : (
              <p className="mt-1 text-[11px] text-slate-400">必须填写绝对路径（不展开 ~）</p>
            )}
          </div>

          {/* Agent Selection */}
          <div>
            <span className="mb-1.5 block text-xs font-medium text-slate-700">
              Agent <span className="text-rose-500">*</span>
            </span>
            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  { value: 'claude', label: 'Claude', desc: 'Claude Code' },
                  { value: 'codex', label: 'Codex', desc: 'OpenAI Codex CLI' },
                ] as const
              ).map((opt) => {
                const selected = agent === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => handleSelectAgent(opt.value)}
                    className={`flex flex-col items-start rounded-xl border px-3 py-2 text-left transition ${
                      selected
                        ? opt.value === 'codex'
                          ? 'border-emerald-500 bg-emerald-50 text-emerald-950 ring-1 ring-emerald-200'
                          : 'border-indigo-500 bg-indigo-50 text-indigo-900 ring-1 ring-indigo-200'
                        : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    <span className="font-mono text-xs font-semibold">{opt.label}</span>
                    <span className="mt-0.5 text-[11px] opacity-75">{opt.desc}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Permission Mode */}
          <div>
            <span className="mb-1.5 block text-xs font-medium text-slate-700">
              权限模式（{agent === 'codex' ? 'Codex' : 'Claude Code'}）
            </span>
            <div className={`grid gap-2 ${permissionOptions.length === 2 ? 'grid-cols-2' : 'grid-cols-3'}`}>
              {permissionOptions.map((opt) => {
                const selected = permissionMode === opt.value;
                const isBypass = opt.value === 'bypass';
                return (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setPermissionMode(opt.value)}
                    className={`flex flex-col items-start rounded-xl border px-3 py-2 text-left transition ${
                      selected
                        ? isBypass
                          ? 'border-rose-500 bg-rose-50 text-rose-900 ring-1 ring-rose-200'
                          : 'border-indigo-500 bg-indigo-50 text-indigo-900 ring-1 ring-indigo-200'
                        : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    <span className="font-mono text-xs font-semibold">{opt.label}</span>
                    <span className="mt-0.5 text-[11px] opacity-75">{opt.desc}</span>
                  </button>
                );
              })}
            </div>

            {permissionMode === 'bypass' ? (
              <div
                role="alert"
                className="mt-2.5 flex items-start gap-2 rounded-xl border border-rose-300 bg-rose-50 px-3 py-2.5 text-xs leading-relaxed text-rose-900"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
                <div>
                  <p className="font-semibold">
                    {agent === 'codex'
                      ? '高风险警告：会跳过 Codex 的审批与沙箱'
                      : '高风险警告：会跳过 Agent 自己的所有审批'}
                  </p>
                  <p className="mt-0.5 text-rose-800">
                    bot 在执行机器上拥有完整凭据，开启 bypass 后执行命令与修改文件将不再弹出确认框。请仅在完全受控的环境使用。
                  </p>
                </div>
              </div>
            ) : null}
          </div>

          {serverError ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-700"
            >
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-500" />
              <span>{serverError}</span>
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
              disabled={submitting}
              className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-semibold text-white transition disabled:opacity-50 ${
                permissionMode === 'bypass'
                  ? 'bg-rose-600 hover:bg-rose-700'
                  : 'bg-indigo-600 hover:bg-indigo-700'
              }`}
            >
              {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              <span>{submitting ? '正在创建…' : '创建并启动'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
