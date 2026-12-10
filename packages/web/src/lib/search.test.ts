import { describe, expect, it, vi } from 'vitest';
import type { Chat, SearchResponse } from '@crew/shared';
import {
  flattenSearchResults,
  SearchRequestTracker,
  splitHighlightSegments,
} from './search.ts';

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeChat(id: string, title: string): Chat {
  return {
    id,
    kind: 'dm',
    botId: id.replace(/^dm-/, ''),
    title,
    lastSeq: 1,
    readThroughSeq: 1,
    unread: 0,
    ver: 1,
  };
}

describe('splitHighlightSegments', () => {
  it('splits plain text case-insensitively without mutating original casing or regex chars', () => {
    expect(splitHighlightSegments('Hello Codex and codex!', 'CODEX')).toEqual([
      { text: 'Hello ', match: false },
      { text: 'Codex', match: true },
      { text: ' and ', match: false },
      { text: 'codex', match: true },
      { text: '!', match: false },
    ]);

    expect(splitHighlightSegments('check [a+b] (x)', '[a+b]')).toEqual([
      { text: 'check ', match: false },
      { text: '[a+b]', match: true },
      { text: ' (x)', match: false },
    ]);

    // HTML-like text stays literal text segments (never interpreted as HTML)
    expect(splitHighlightSegments('<script>alert(1)</script>', 'script')).toEqual([
      { text: '<', match: false },
      { text: 'script', match: true },
      { text: '>alert(1)</', match: false },
      { text: 'script', match: true },
      { text: '>', match: false },
    ]);
  });

  it('handles empty query or empty text cleanly', () => {
    expect(splitHighlightSegments('hello', '   ')).toEqual([{ text: 'hello', match: false }]);
    expect(splitHighlightSegments('', 'hello')).toEqual([]);
  });
});

describe('SearchRequestTracker', () => {
  it('does not send a request for empty or whitespace query and cancels prior in-flight request', async () => {
    const tracker = new SearchRequestTracker();
    const d1 = deferred<SearchResponse>();
    let aborted = false;

    const p1 = tracker.run('alpha', (_q, signal) => {
      signal.addEventListener('abort', () => {
        aborted = true;
      });
      return d1.promise;
    });

    const fetcher = vi.fn();
    const emptyRes = await tracker.run('   ', fetcher);
    expect(emptyRes).toEqual({ status: 'empty' });
    expect(fetcher).not.toHaveBeenCalled();
    expect(aborted).toBe(true);

    d1.resolve({ chats: [], messages: [] });
    expect(await p1).toEqual({ status: 'stale' });
  });

  it('discards out-of-order response from an older request when a newer request has started', async () => {
    const tracker = new SearchRequestTracker();
    const d1 = deferred<SearchResponse>();
    const d2 = deferred<SearchResponse>();

    const r1Promise = tracker.run('fix', () => d1.promise);
    const r2Promise = tracker.run('fixer', () => d2.promise);

    // Newer request resolves first
    const newerData: SearchResponse = {
      chats: [makeChat('dm-fixer', 'Fixer')],
      messages: [],
    };
    d2.resolve(newerData);
    const r2 = await r2Promise;
    expect(r2).toEqual({ status: 'ok', query: 'fixer', data: newerData });

    // Older request resolves later -> MUST be discarded as stale
    d1.resolve({
      chats: [makeChat('dm-old', 'Old')],
      messages: [],
    });
    const r1 = await r1Promise;
    expect(r1).toEqual({ status: 'stale' });
  });

  it('discards errors from stale requests without surfacing them', async () => {
    const tracker = new SearchRequestTracker();
    const d1 = deferred<SearchResponse>();
    const d2 = deferred<SearchResponse>();

    const r1Promise = tracker.run('first', () => d1.promise);
    const r2Promise = tracker.run('second', () => d2.promise);

    d1.reject(new Error('network timeout'));
    expect(await r1Promise).toEqual({ status: 'stale' });

    d2.resolve({ chats: [], messages: [] });
    expect(await r2Promise).toEqual({
      status: 'ok',
      query: 'second',
      data: { chats: [], messages: [] },
    });
  });
});

describe('flattenSearchResults', () => {
  it('flattens chats before messages in navigation order', () => {
    const res: SearchResponse = {
      chats: [makeChat('dm-coder', 'Coder')],
      messages: [
        {
          chatId: 'dm-coder',
          messageId: 'm1',
          seq: 1,
          ts: '2026-12-10T00:00:00.000Z',
          from: { kind: 'bot', id: 'coder' },
          snippet: 'hello world',
        },
      ],
    };
    const items = flattenSearchResults(res);
    expect(items.map((i) => i.kind)).toEqual(['chat', 'message']);
    expect(items[0]?.key).toBe('chat:dm-coder');
    expect(items[1]?.key).toBe('msg:dm-coder:m1');
  });
});
