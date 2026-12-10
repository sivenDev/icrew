import { useCallback, useEffect, useState } from 'react';
import { Loader2, Monitor, RefreshCw, X } from 'lucide-react';
import type { ScreenResponse } from '@crew/shared';
import { ApiRequestError, api } from '../lib/api.ts';

interface ScreenDrawerProps {
  botId: string;
  botName: string;
  onClose: () => void;
}

export function ScreenDrawer({ botId, botName, onClose }: ScreenDrawerProps) {
  const [data, setData] = useState<ScreenResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadScreen = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getBotScreen(botId, 200);
      setData(res);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : '读取终端屏幕失败');
    } finally {
      setLoading(false);
    }
  }, [botId]);

  useEffect(() => {
    void loadScreen();
  }, [loadScreen]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-slate-950/50 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-label={`${botName} 终端屏幕`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex h-full w-full max-w-2xl flex-col bg-slate-950 text-slate-100 shadow-2xl">
        <div className="pt-safe flex shrink-0 items-center justify-between gap-2 border-b border-slate-800 px-4 py-3">
          <div className="flex items-center gap-2 min-w-0">
            <Monitor className="h-4 w-4 shrink-0 text-sky-400" />
            <div className="min-w-0">
              <h3 className="truncate text-sm font-semibold text-white">{botName} · 终端屏幕</h3>
              {data ? (
                <p className="truncate font-mono text-[11px] text-slate-400">
                  {data.terminal}
                  {data.complete ? '' : ' · 已截断'}
                </p>
              ) : null}
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void loadScreen()}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>刷新</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭屏幕抽屉"
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        <div className="crew-scroll flex-1 overflow-auto p-4">
          {loading && !data ? (
            <div className="flex h-40 items-center justify-center gap-2 text-xs text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>正在读取终端屏幕…</span>
            </div>
          ) : error ? (
            <div className="rounded-xl border border-rose-500/30 bg-rose-950/50 p-4 text-xs text-rose-200">
              {error}
            </div>
          ) : (
            <pre className="font-mono text-xs leading-5 whitespace-pre text-slate-100">
              {data?.text || '(屏幕为空)'}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
}
