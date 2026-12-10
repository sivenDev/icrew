import type { MessagesPage, SyncResponse } from '@crew/shared';
import { applyMessagesPage, applyMessagesSync, type ChatMessagesState } from './store.ts';

export const JUMP_MAX_DISTANCE = 2000;
export const JUMP_PAGE_LIMIT = 200;
export const JUMP_MAX_PAGES = 15;
export const JUMP_HIGHLIGHT_MS = 2000;

export const JUMP_NOTICE_TOO_OLD = '这条太久远，请往上翻查看';
export const JUMP_NOTICE_NOT_FOUND = '找不到这条消息';

export interface JumpTarget {
  jumpId: number;
  chatId: string;
  messageId: string;
  seq: number;
}

export type JumpPhase = 'idle' | 'loading' | 'scrolling';

export interface JumpScrollGuards {
  allowAutoStickBottom: boolean;
  allowPrependCompensation: boolean;
  allowAutoMarkRead: boolean;
  allowAutoLoadOlderOnScroll: boolean;
}

/**
 * During jump locating ('loading' or 'scrolling'), pause stick-to-bottom auto scroll,
 * prepend scroll compensation, automatic mark-read, and scroll-top auto-pagination.
 */
export function getJumpScrollGuards(phase: JumpPhase): JumpScrollGuards {
  const active = phase !== 'idle';
  return {
    allowAutoStickBottom: !active,
    allowPrependCompensation: !active,
    allowAutoMarkRead: !active,
    allowAutoLoadOlderOnScroll: !active,
  };
}

export type JumpLoadOutcome =
  | { status: 'found' }
  | { status: 'too_old'; notice: typeof JUMP_NOTICE_TOO_OLD }
  | { status: 'not_found'; notice: typeof JUMP_NOTICE_NOT_FOUND }
  | { status: 'cancelled' };

export interface JumpLoadDeps {
  chatId: string;
  messageId: string;
  seq: number;
  chatLastSeq?: number;
  getCurrentState: () => ChatMessagesState | undefined;
  isCancelled: () => boolean;
  signal?: AbortSignal;
  fetchPage: (opts: { beforeSeq?: number; limit: number }, signal?: AbortSignal) => Promise<MessagesPage>;
  syncAfter: (afterRev: number, signal?: AbortSignal) => Promise<SyncResponse>;
  applyPage: (page: MessagesPage, mode: 'initial' | 'prepend') => void;
  applySync: (sync: SyncResponse) => void;
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

function getMaxLoadedSeq(state: ChatMessagesState | undefined): number | null {
  if (!state || state.ordered.length === 0) return null;
  return state.ordered[state.ordered.length - 1]!.seq;
}

/**
 * Orchestrate loading message pages from the tail backward until the continuous window
 * includes `seq` / `messageId`, respecting distance cap (> 2000), cancellation, and
 * termination guarantees for deleted/missing messages.
 */
export async function loadPagesForJump(deps: JumpLoadDeps): Promise<JumpLoadOutcome> {
  const {
    messageId,
    seq,
    chatLastSeq,
    getCurrentState,
    isCancelled,
    signal,
    fetchPage,
    syncAfter,
    applyPage,
    applySync,
  } = deps;

  const cancelled = () => isCancelled() || Boolean(signal?.aborted);
  if (cancelled()) return { status: 'cancelled' };

  try {
    const existing = getCurrentState();

    // ---- Case 1: Chat already loaded ----
    if (existing?.loaded) {
      if (existing.byId[messageId]) {
        return { status: 'found' };
      }

      let afterSyncState = existing;

      // If target seq is newer than our loaded tail, try a quick sync first
      const maxLoaded = getMaxLoadedSeq(existing);
      if (maxLoaded === null || seq > maxLoaded) {
        try {
          const sync = await syncAfter(existing.syncRev, signal);
          if (cancelled()) return { status: 'cancelled' };
          afterSyncState = applyMessagesSync(existing, sync);
          applySync(sync);
          if (afterSyncState.byId[messageId]) {
            return { status: 'found' };
          }
        } catch (err) {
          if (cancelled() || isAbortError(err)) return { status: 'cancelled' };
          // Non-fatal; continue checking loaded bounds
        }
      }

      if (afterSyncState.byId[messageId]) return { status: 'found' };

      // Target seq is already inside [minLoadedSeq, maxLoadedSeq] (or chat has no older messages)
      if (
        afterSyncState.minLoadedSeq === null ||
        seq >= afterSyncState.minLoadedSeq ||
        !afterSyncState.hasMore
      ) {
        return { status: 'not_found', notice: JUMP_NOTICE_NOT_FOUND };
      }

      // Target is older than currently loaded window; check 2000-seq cap before paginating
      const effectiveLastSeq = Math.max(chatLastSeq ?? 0, getMaxLoadedSeq(afterSyncState) ?? 0);
      if (effectiveLastSeq > 0 && effectiveLastSeq - seq > JUMP_MAX_DISTANCE) {
        return { status: 'too_old', notice: JUMP_NOTICE_TOO_OLD };
      }

      // Paginate backward from current minLoadedSeq in chunks of 200
      let working = afterSyncState;
      const fetchedPages: MessagesPage[] = [];
      let pages = 0;

      while (
        !working.byId[messageId] &&
        working.hasMore &&
        working.minLoadedSeq !== null &&
        working.minLoadedSeq > seq &&
        pages < JUMP_MAX_PAGES
      ) {
        const prevMinSeq = working.minLoadedSeq;
        const page = await fetchPage({ beforeSeq: prevMinSeq, limit: JUMP_PAGE_LIMIT }, signal);
        if (cancelled()) return { status: 'cancelled' };

        pages += 1;
        fetchedPages.push(page);
        if (page.messages.length === 0) {
          working = { ...working, hasMore: false };
          break;
        }
        working = applyMessagesPage(working, page, 'prepend');
        if (working.minLoadedSeq === null || working.minLoadedSeq >= prevMinSeq) {
          break;
        }
      }

      if (cancelled()) return { status: 'cancelled' };
      for (const page of fetchedPages) {
        applyPage(page, 'prepend');
      }

      return working.byId[messageId]
        ? { status: 'found' }
        : { status: 'not_found', notice: JUMP_NOTICE_NOT_FOUND };
    }

    // ---- Case 2: Chat NOT loaded yet (jump takes over initial load) ----
    if (chatLastSeq !== undefined && chatLastSeq - seq > JUMP_MAX_DISTANCE) {
      const latestPage = await fetchPage({ limit: 50 }, signal);
      if (cancelled()) return { status: 'cancelled' };
      applyPage(latestPage, 'initial');
      try {
        const sync = await syncAfter(latestPage.rev, signal);
        if (!cancelled()) applySync(sync);
      } catch (err) {
        if (cancelled() || isAbortError(err)) return { status: 'cancelled' };
      }
      return { status: 'too_old', notice: JUMP_NOTICE_TOO_OLD };
    }

    const tailPage = await fetchPage({ limit: JUMP_PAGE_LIMIT }, signal);
    if (cancelled()) return { status: 'cancelled' };

    let working = applyMessagesPage(undefined, tailPage, 'initial');
    const prependedPages: MessagesPage[] = [];

    // Guard against distance > 2000 if chatLastSeq wasn't known beforehand
    const tailMaxSeq = Math.max(chatLastSeq ?? 0, getMaxLoadedSeq(working) ?? 0);
    if (!working.byId[messageId] && tailMaxSeq > 0 && tailMaxSeq - seq > JUMP_MAX_DISTANCE) {
      applyPage(tailPage, 'initial');
      try {
        const sync = await syncAfter(tailPage.rev, signal);
        if (!cancelled()) applySync(sync);
      } catch (err) {
        if (cancelled() || isAbortError(err)) return { status: 'cancelled' };
      }
      return { status: 'too_old', notice: JUMP_NOTICE_TOO_OLD };
    }

    let pages = 1;
    while (
      !working.byId[messageId] &&
      working.hasMore &&
      working.minLoadedSeq !== null &&
      working.minLoadedSeq > seq &&
      pages < JUMP_MAX_PAGES
    ) {
      const prevMinSeq = working.minLoadedSeq;
      const page = await fetchPage({ beforeSeq: prevMinSeq, limit: JUMP_PAGE_LIMIT }, signal);
      if (cancelled()) return { status: 'cancelled' };

      pages += 1;
      prependedPages.push(page);
      if (page.messages.length === 0) {
        working = { ...working, hasMore: false };
        break;
      }
      working = applyMessagesPage(working, page, 'prepend');
      if (working.minLoadedSeq === null || working.minLoadedSeq >= prevMinSeq) {
        break;
      }
    }

    if (cancelled()) return { status: 'cancelled' };

    // Commit continuous window (tail + prepended pages)
    applyPage(tailPage, 'initial');
    for (const page of prependedPages) {
      applyPage(page, 'prepend');
    }

    // W2: catch up any SSE message.upsert that arrived between tailPage snapshot and loaded=true
    try {
      const sync = await syncAfter(tailPage.rev, signal);
      if (cancelled()) return { status: 'cancelled' };
      working = applyMessagesSync(working, sync);
      applySync(sync);
    } catch (err) {
      if (cancelled() || isAbortError(err)) return { status: 'cancelled' };
    }

    return working.byId[messageId]
      ? { status: 'found' }
      : { status: 'not_found', notice: JUMP_NOTICE_NOT_FOUND };
  } catch (err) {
    if (cancelled() || isAbortError(err)) {
      return { status: 'cancelled' };
    }
    throw err;
  }
}
