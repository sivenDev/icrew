import { describe, expect, it, vi } from 'vitest';
import type { Message, MessagesPage, SyncResponse } from '@crew/shared';
import {
  getJumpScrollGuards,
  JUMP_NOTICE_NOT_FOUND,
  JUMP_NOTICE_TOO_OLD,
  JUMP_PAGE_LIMIT,
  loadPagesForJump,
} from './jump.ts';
import { applyMessagesPage, applyMessagesSync, type ChatMessagesState } from './store.ts';

function makeMsg(seq: number, chatId = 'dm-fixer'): Message {
  return {
    id: `m${seq}`,
    chatId,
    seq,
    rev: seq,
    ts: `2026-12-10T00:00:${String(seq % 60).padStart(2, '0')}.000Z`,
    from: { kind: 'bot', id: 'fixer' },
    trust: 'bot',
    type: 'text',
    text: `message ${seq}`,
  };
}

function makeRange(fromSeq: number, toSeq: number, skipIds: Set<number> = new Set()): Message[] {
  const out: Message[] = [];
  for (let s = fromSeq; s <= toSeq; s++) {
    if (!skipIds.has(s)) out.push(makeMsg(s));
  }
  return out;
}

describe('getJumpScrollGuards', () => {
  it('pauses auto-scroll, prepend compensation, auto mark-read, and scroll-top pagination while locating', () => {
    expect(getJumpScrollGuards('loading')).toEqual({
      allowAutoStickBottom: false,
      allowPrependCompensation: false,
      allowAutoMarkRead: false,
      allowAutoLoadOlderOnScroll: false,
    });
    expect(getJumpScrollGuards('scrolling')).toEqual({
      allowAutoStickBottom: false,
      allowPrependCompensation: false,
      allowAutoMarkRead: false,
      allowAutoLoadOlderOnScroll: false,
    });
    expect(getJumpScrollGuards('idle')).toEqual({
      allowAutoStickBottom: true,
      allowPrependCompensation: true,
      allowAutoMarkRead: true,
      allowAutoLoadOlderOnScroll: true,
    });
  });
});

describe('loadPagesForJump', () => {
  it('returns found immediately with zero HTTP calls when target is already in loaded window', async () => {
    let state: ChatMessagesState | undefined = applyMessagesPage(
      undefined,
      { messages: makeRange(90, 100), hasMore: true, rev: 100 },
      'initial',
    );
    const fetchPage = vi.fn();
    const syncAfter = vi.fn();

    const outcome = await loadPagesForJump({
      chatId: 'dm-fixer',
      messageId: 'm95',
      seq: 95,
      chatLastSeq: 100,
      getCurrentState: () => state,
      isCancelled: () => false,
      fetchPage,
      syncAfter,
      applyPage: (p, mode) => {
        state = applyMessagesPage(state, p, mode);
      },
      applySync: (s) => {
        state = applyMessagesSync(state, s);
      },
    });

    expect(outcome).toEqual({ status: 'found' });
    expect(fetchPage).not.toHaveBeenCalled();
    expect(syncAfter).not.toHaveBeenCalled();
  });

  it('takes over initial load and paginates backward in chunks of 200 while keeping window continuous', async () => {
    let state: ChatMessagesState | undefined;
    const allMsgs = makeRange(1, 500);

    const fetchPage = vi.fn(async (opts: { beforeSeq?: number; limit: number }): Promise<MessagesPage> => {
      const upto = opts.beforeSeq === undefined ? allMsgs.length : allMsgs.findIndex((m) => m.seq >= opts.beforeSeq!);
      const end = upto === -1 ? allMsgs.length : upto;
      const start = Math.max(0, end - opts.limit);
      return {
        messages: allMsgs.slice(start, end),
        hasMore: start > 0,
        rev: 500,
      };
    });
    const syncAfter = vi.fn(async (): Promise<SyncResponse> => ({ messages: [], rev: 500 }));

    const outcome = await loadPagesForJump({
      chatId: 'dm-fixer',
      messageId: 'm120',
      seq: 120,
      chatLastSeq: 500,
      getCurrentState: () => state,
      isCancelled: () => false,
      fetchPage,
      syncAfter,
      applyPage: (p, mode) => {
        state = applyMessagesPage(state, p, mode);
      },
      applySync: (s) => {
        state = applyMessagesSync(state, s);
      },
    });

    expect(outcome).toEqual({ status: 'found' });
    // Page 1: 301..500, Page 2: 101..300 (contains m120)
    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(fetchPage).toHaveBeenNthCalledWith(1, { limit: JUMP_PAGE_LIMIT }, undefined);
    expect(fetchPage).toHaveBeenNthCalledWith(2, { beforeSeq: 301, limit: JUMP_PAGE_LIMIT }, undefined);
    expect(syncAfter).toHaveBeenCalledWith(500, undefined);

    // Continuous window from 101 to 500 (latest)
    expect(state?.loaded).toBe(true);
    expect(state?.minLoadedSeq).toBe(101);
    expect(state?.ordered[state.ordered.length - 1]?.seq).toBe(500);
    expect(state?.ordered.length).toBe(400);
    expect(state?.byId['m120']).toBeDefined();
  });

  it('skips pagination when chat.lastSeq - seq > 2000, opens latest page, and returns too_old notice', async () => {
    let state: ChatMessagesState | undefined;
    const fetchPage = vi.fn(async (): Promise<MessagesPage> => ({
      messages: makeRange(2501, 2550),
      hasMore: true,
      rev: 2550,
    }));
    const syncAfter = vi.fn(async (): Promise<SyncResponse> => ({ messages: [], rev: 2550 }));

    const outcome = await loadPagesForJump({
      chatId: 'dm-fixer',
      messageId: 'm100',
      seq: 100,
      chatLastSeq: 2550, // 2550 - 100 = 2450 > 2000
      getCurrentState: () => state,
      isCancelled: () => false,
      fetchPage,
      syncAfter,
      applyPage: (p, mode) => {
        state = applyMessagesPage(state, p, mode);
      },
      applySync: (s) => {
        state = applyMessagesSync(state, s);
      },
    });

    expect(outcome).toEqual({ status: 'too_old', notice: JUMP_NOTICE_TOO_OLD });
    // Only loaded the latest 50-message page, did NOT paginate backward
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(fetchPage).toHaveBeenCalledWith({ limit: 50 }, undefined);
    expect(state?.loaded).toBe(true);
    expect(state?.minLoadedSeq).toBe(2501);
  });

  it('returns not_found without looping when target message was deleted or reached start of history', async () => {
    let state: ChatMessagesState | undefined;
    // History has seq 1..150, but seq 42 is missing (deleted)
    const allMsgs = makeRange(1, 150, new Set([42]));

    const fetchPage = vi.fn(async (opts: { beforeSeq?: number; limit: number }): Promise<MessagesPage> => {
      const end = opts.beforeSeq === undefined ? allMsgs.length : allMsgs.findIndex((m) => m.seq >= opts.beforeSeq!);
      const resolvedEnd = end === -1 ? allMsgs.length : end;
      const start = Math.max(0, resolvedEnd - opts.limit);
      return {
        messages: allMsgs.slice(start, resolvedEnd),
        hasMore: start > 0,
        rev: 150,
      };
    });
    const syncAfter = vi.fn(async (): Promise<SyncResponse> => ({ messages: [], rev: 150 }));

    const outcome = await loadPagesForJump({
      chatId: 'dm-fixer',
      messageId: 'm42',
      seq: 42,
      chatLastSeq: 150,
      getCurrentState: () => state,
      isCancelled: () => false,
      fetchPage,
      syncAfter,
      applyPage: (p, mode) => {
        state = applyMessagesPage(state, p, mode);
      },
      applySync: (s) => {
        state = applyMessagesSync(state, s);
      },
    });

    expect(outcome).toEqual({ status: 'not_found', notice: JUMP_NOTICE_NOT_FOUND });
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it('terminates safely if server returns empty page or non-decreasing seq', async () => {
    let state: ChatMessagesState | undefined = applyMessagesPage(
      undefined,
      { messages: makeRange(201, 250), hasMore: true, rev: 250 },
      'initial',
    );

    const fetchPage = vi.fn(async (): Promise<MessagesPage> => ({
      messages: [],
      hasMore: true, // buggy server claiming hasMore despite empty page
      rev: 250,
    }));
    const syncAfter = vi.fn(async (): Promise<SyncResponse> => ({ messages: [], rev: 250 }));

    const outcome = await loadPagesForJump({
      chatId: 'dm-fixer',
      messageId: 'm10',
      seq: 10,
      chatLastSeq: 250,
      getCurrentState: () => state,
      isCancelled: () => false,
      fetchPage,
      syncAfter,
      applyPage: (p, mode) => {
        state = applyMessagesPage(state, p, mode);
      },
      applySync: (s) => {
        state = applyMessagesSync(state, s);
      },
    });

    expect(outcome).toEqual({ status: 'not_found', notice: JUMP_NOTICE_NOT_FOUND });
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it('stops paginating and discards results when cancelled by a newer jump', async () => {
    let state: ChatMessagesState | undefined;
    let cancelled = false;
    const applyPage = vi.fn((p: MessagesPage, mode: 'initial' | 'prepend') => {
      state = applyMessagesPage(state, p, mode);
    });

    const fetchPage = vi.fn(async (): Promise<MessagesPage> => {
      // Simulate newer jump arriving while first page is in flight
      cancelled = true;
      return { messages: makeRange(301, 500), hasMore: true, rev: 500 };
    });
    const syncAfter = vi.fn();

    const outcome = await loadPagesForJump({
      chatId: 'dm-fixer',
      messageId: 'm10',
      seq: 10,
      chatLastSeq: 500,
      getCurrentState: () => state,
      isCancelled: () => cancelled,
      fetchPage,
      syncAfter,
      applyPage,
      applySync: () => {},
    });

    expect(outcome).toEqual({ status: 'cancelled' });
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(applyPage).not.toHaveBeenCalled();
    expect(syncAfter).not.toHaveBeenCalled();
  });
});
