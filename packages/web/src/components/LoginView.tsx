import { useState, type FormEvent } from 'react';
import { KeyRound, Loader2, ShieldAlert, Terminal } from 'lucide-react';
import { ApiRequestError } from '../lib/api.ts';
import { useCrew } from '../context/CrewContext.tsx';

export function LoginView() {
  const { authError, loginWithToken } = useCrew();
  const [token, setToken] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const errorMsg = localError ?? authError;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = token.trim();
    if (!trimmed) {
      setLocalError('请粘贴访问令牌（token）');
      return;
    }
    setSubmitting(true);
    setLocalError(null);
    try {
      await loginWithToken(trimmed);
      setToken('');
    } catch (err) {
      setLocalError(err instanceof ApiRequestError ? err.message : '登录失败，请重试');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-full flex-col items-center justify-center bg-slate-950 px-4 py-10 text-slate-100">
      <div className="w-full max-w-sm rounded-2xl border border-slate-800 bg-slate-900/90 p-6 shadow-2xl">
        <div className="mb-6 flex flex-col items-center text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-sky-400 to-indigo-500 text-white shadow-lg shadow-indigo-500/20">
            <Terminal className="h-6 w-6" />
          </div>
          <h1 className="text-xl font-bold tracking-tight text-white">Crew</h1>
          <p className="mt-1 text-xs text-slate-400">像聊天一样指挥 Agent，像团队一样交付工作</p>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <div>
            <label htmlFor="crew-token" className="mb-1.5 block text-xs font-medium text-slate-300">
              访问令牌（Token）
            </label>
            <div className="relative">
              <KeyRound className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-500" />
              <input
                id="crew-token"
                type="password"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="粘贴登录 token…"
                className="w-full rounded-xl border border-slate-700 bg-slate-950 py-2.5 pr-3 pl-9 font-mono text-sm text-white placeholder:font-sans placeholder:text-slate-500 focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/30 focus:outline-none"
              />
            </div>
            <p className="mt-1.5 text-[11px] leading-relaxed text-slate-400">
              也可直接打开控制台输出的 <code className="rounded bg-slate-800 px-1 py-0.5 text-slate-300">/login#token=…</code> 链接自动登录。
            </p>
          </div>

          {errorMsg ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-950/60 px-3 py-2.5 text-xs text-rose-200"
            >
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
              <span>{errorMsg}</span>
            </div>
          ) : null}

          <button
            type="submit"
            disabled={submitting}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-500 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-indigo-400 active:bg-indigo-600 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            <span>{submitting ? '正在登录…' : '登录'}</span>
          </button>
        </form>
      </div>
    </div>
  );
}
