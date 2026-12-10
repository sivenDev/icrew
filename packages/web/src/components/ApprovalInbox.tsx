import { useState } from 'react';
import { ArrowLeft, CheckCircle2, RefreshCw, ShieldCheck } from 'lucide-react';
import { isActiveApproval } from '../lib/format.ts';
import { selectSortedApprovals } from '../lib/store.ts';
import { useCrew } from '../context/CrewContext.tsx';
import { ApprovalCard } from './ApprovalCard.tsx';

interface ApprovalInboxProps {
  onBack?: () => void;
  onJumpToChat: (chatId: string) => void;
  onOpenScreen: (botId: string) => void;
}

export function ApprovalInbox({ onBack, onJumpToChat, onOpenScreen }: ApprovalInboxProps) {
  const { store, refreshApprovals } = useCrew();
  const [refreshing, setRefreshing] = useState(false);

  const approvals = selectSortedApprovals(store);
  const activeCount = approvals.filter((a) => isActiveApproval(a.state)).length;

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await refreshApprovals();
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className="flex h-full flex-col bg-slate-50">
      <header className="pt-safe flex shrink-0 items-center justify-between gap-2 border-b border-slate-200 bg-white px-4 py-3">
        <div className="flex items-center gap-2.5 min-w-0">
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
          <div className="flex items-center gap-2 min-w-0">
            <ShieldCheck className="h-5 w-5 shrink-0 text-amber-600" />
            <h2 className="truncate text-base font-semibold text-slate-900">审批收件箱</h2>
            {activeCount > 0 ? (
              <span className="rounded-full bg-amber-500 px-2 py-0.5 text-xs font-bold text-white tabular-nums">
                {activeCount}
              </span>
            ) : null}
          </div>
        </div>
        <button
          type="button"
          onClick={() => void handleRefresh()}
          disabled={refreshing}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          <span>刷新</span>
        </button>
      </header>

      <div className="crew-scroll flex-1 overflow-y-auto p-4">
        <div className="mx-auto max-w-2xl space-y-4">
          {approvals.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-slate-200 bg-white px-6 py-16 text-center">
              <CheckCircle2 className="mb-3 h-10 w-10 text-emerald-500" />
              <p className="text-sm font-medium text-slate-700">当前没有待处理的审批</p>
              <p className="mt-1 text-xs text-slate-400">
                当 bot 需要执行敏感命令、提问或登录时，审批卡片会实时出现在这里。
              </p>
            </div>
          ) : (
            approvals.map((approval) => (
              <ApprovalCard
                key={approval.id}
                approval={approval}
                showBotLink
                onJumpToChat={onJumpToChat}
                onOpenScreen={onOpenScreen}
              />
            ))
          )}
        </div>
      </div>
    </div>
  );
}
