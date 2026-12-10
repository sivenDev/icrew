import { Users } from 'lucide-react';
import type { Bot } from '@crew/shared';
import type { MentionCandidate } from '../lib/mentions.ts';
import { StatusDot } from './StatusDot.tsx';

interface MentionAutocompleteProps {
  candidates: MentionCandidate[];
  selectedIndex: number;
  bots: Record<string, Bot>;
  onSelect: (candidate: MentionCandidate) => void;
}

export function MentionAutocomplete({
  candidates,
  selectedIndex,
  bots,
  onSelect,
}: MentionAutocompleteProps) {
  if (candidates.length === 0) return null;

  return (
    <div
      role="listbox"
      aria-label="提及成员"
      className="mb-2 max-h-52 overflow-y-auto rounded-2xl border border-slate-200 bg-white p-1.5 shadow-lg"
    >
      {candidates.map((cand, idx) => {
        const active = idx === selectedIndex;
        const bot = cand.botId ? bots[cand.botId] : undefined;
        return (
          <button
            key={cand.insertToken}
            type="button"
            role="option"
            aria-selected={active}
            onMouseDown={(e) => {
              // Prevent textarea blur before selection
              e.preventDefault();
              onSelect(cand);
            }}
            className={`flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-xs transition ${
              active ? 'bg-indigo-50 text-indigo-950' : 'text-slate-700 hover:bg-slate-50'
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              {cand.kind === 'all' ? (
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-amber-100 text-amber-700">
                  <Users className="h-3.5 w-3.5" />
                </span>
              ) : (
                <span className="relative flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-slate-900 text-[10px] font-bold text-white">
                  {cand.label.slice(0, 2).toUpperCase()}
                  {bot ? (
                    <span className="absolute -right-0.5 -bottom-0.5 flex rounded-full bg-white p-0.5">
                      <StatusDot state={bot.status.state} size="sm" />
                    </span>
                  ) : null}
                </span>
              )}
              <span className="truncate font-semibold">{cand.label}</span>
              <span className="truncate font-mono text-[11px] text-slate-400">{cand.sublabel}</span>
            </div>
          </button>
        );
      })}
    </div>
  );
}
