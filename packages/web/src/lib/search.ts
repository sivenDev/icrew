import type { Chat, SearchHit, SearchResponse } from '@crew/shared';

export interface HighlightSegment {
  text: string;
  match: boolean;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Split plain text into highlighted / non-highlighted segments for safe React rendering.
 * Never produces HTML strings and never uses innerHTML.
 */
export function splitHighlightSegments(text: string, query: string): HighlightSegment[] {
  if (!text) return [];
  const trimmed = query.trim();
  if (!trimmed) return [{ text, match: false }];

  const re = new RegExp(escapeRegExp(trimmed), 'gi');
  const segments: HighlightSegment[] = [];
  let lastIndex = 0;

  for (const m of text.matchAll(re)) {
    const index = m.index ?? -1;
    if (index < 0 || m[0].length === 0) continue;
    if (index > lastIndex) {
      segments.push({ text: text.slice(lastIndex, index), match: false });
    }
    segments.push({ text: text.slice(index, index + m[0].length), match: true });
    lastIndex = index + m[0].length;
  }

  if (lastIndex < text.length) {
    segments.push({ text: text.slice(lastIndex), match: false });
  }

  return segments.length > 0 ? segments : [{ text, match: false }];
}

export type FlattenedSearchItem =
  | { kind: 'chat'; key: string; chat: Chat }
  | { kind: 'message'; key: string; hit: SearchHit };

export function flattenSearchResults(response: SearchResponse | null): FlattenedSearchItem[] {
  if (!response) return [];
  const items: FlattenedSearchItem[] = [];
  for (const chat of response.chats) {
    items.push({ kind: 'chat', key: `chat:${chat.id}`, chat });
  }
  for (const hit of response.messages) {
    items.push({ kind: 'message', key: `msg:${hit.chatId}:${hit.messageId}`, hit });
  }
  return items;
}

export type SearchDispatchResult =
  | { status: 'empty' }
  | { status: 'stale' }
  | { status: 'ok'; query: string; data: SearchResponse }
  | { status: 'error'; query: string; error: unknown };

export type SearchFetcher = (query: string, signal: AbortSignal) => Promise<SearchResponse>;

/**
 * Request-sequence-guarded search coordinator:
 * - Empty trimmed queries do not trigger network requests and invalidate in-flight requests.
 * - Out-of-order responses from older requests are discarded by sequence number.
 * - Previous in-flight requests are aborted via AbortController.
 */
export class SearchRequestTracker {
  private seq = 0;
  private controller: AbortController | null = null;

  get currentSeq(): number {
    return this.seq;
  }

  cancel(): void {
    this.seq += 1;
    this.controller?.abort();
    this.controller = null;
  }

  async run(rawQuery: string, fetcher: SearchFetcher): Promise<SearchDispatchResult> {
    const trimmed = rawQuery.trim();
    this.seq += 1;
    const mySeq = this.seq;
    this.controller?.abort();

    if (!trimmed) {
      this.controller = null;
      return { status: 'empty' };
    }

    const controller = new AbortController();
    this.controller = controller;

    try {
      const data = await fetcher(trimmed, controller.signal);
      if (mySeq !== this.seq) {
        return { status: 'stale' };
      }
      return { status: 'ok', query: trimmed, data };
    } catch (error) {
      if (mySeq !== this.seq) {
        return { status: 'stale' };
      }
      if (error instanceof DOMException && error.name === 'AbortError') {
        return { status: 'stale' };
      }
      return { status: 'error', query: trimmed, error };
    } finally {
      if (this.controller === controller) {
        this.controller = null;
      }
    }
  }
}
