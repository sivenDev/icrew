import type { AgentKind } from '@crew/shared';
import { formatAgentLabel } from '../lib/format.ts';

interface AgentBadgeProps {
  agent: AgentKind;
  /** When false (default), only Codex renders a badge; Claude stays unmarked. */
  showClaude?: boolean;
  size?: 'xs' | 'sm';
}

export function AgentBadge({ agent, showClaude = false, size = 'xs' }: AgentBadgeProps) {
  if (agent === 'claude' && !showClaude) {
    return null;
  }

  const sizeClass =
    size === 'sm' ? 'px-2 py-0.5 text-[11px]' : 'px-1.5 py-0.5 text-[10px]';

  if (agent === 'codex') {
    return (
      <span
        className={`inline-flex shrink-0 items-center rounded font-mono font-semibold leading-none ${sizeClass} bg-emerald-100 text-emerald-800 ring-1 ring-inset ring-emerald-200/80`}
      >
        {formatAgentLabel(agent)}
      </span>
    );
  }

  return (
    <span
      className={`inline-flex shrink-0 items-center rounded font-mono font-semibold leading-none ${sizeClass} bg-slate-100 text-slate-700 ring-1 ring-inset ring-slate-200`}
    >
      {formatAgentLabel(agent)}
    </span>
  );
}
