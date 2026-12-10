import type { BotState } from '@crew/shared';

interface StatusDotProps {
  state: BotState;
  size?: 'sm' | 'md';
}

export function StatusDot({ state, size = 'md' }: StatusDotProps) {
  const dim = size === 'sm' ? 'h-2 w-2' : 'h-2.5 w-2.5';

  let dotColor = 'bg-slate-400';
  let pingColor: string | null = null;

  switch (state) {
    case 'idle':
    case 'done':
      dotColor = 'bg-emerald-500';
      break;
    case 'working':
      dotColor = 'bg-emerald-500';
      pingColor = 'bg-emerald-400';
      break;
    case 'blocked':
      dotColor = 'bg-amber-500';
      pingColor = 'bg-amber-400';
      break;
    case 'error':
      dotColor = 'bg-rose-500';
      break;
    case 'starting':
      dotColor = 'bg-slate-400';
      pingColor = 'bg-slate-400';
      break;
    case 'stopped':
      dotColor = 'bg-slate-300';
      break;
  }

  return (
    <span className={`relative inline-flex shrink-0 ${dim}`} aria-hidden="true">
      {pingColor ? (
        <span
          className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-75 ${pingColor}`}
        />
      ) : null}
      <span className={`relative inline-flex rounded-full ${dim} ${dotColor}`} />
    </span>
  );
}
