import type { Bot } from '@crew/shared';

export interface MentionQuery {
  /** Index of the '@' character in text */
  start: number;
  /** Cursor index (exclusive end of the typed query) */
  end: number;
  /** Substring typed after '@' (no whitespace) */
  query: string;
}

export interface MentionCandidate {
  kind: 'all' | 'bot';
  /** Token inserted after '@' (e.g. 'fixer' or '全体') */
  insertToken: string;
  /** Primary display label */
  label: string;
  /** Secondary hint (e.g. '@fixer' or '通知所有成员') */
  sublabel: string;
  botId?: string;
}

/**
 * Detect whether cursor is currently inside an `@mention` trigger in composer input.
 * Triggered when `@` is at index 0 or preceded by whitespace, and contains no whitespace
 * between `@` and cursor.
 */
export function detectMentionQuery(text: string, cursorPos: number): MentionQuery | null {
  if (cursorPos <= 0 || cursorPos > text.length) return null;
  const before = text.slice(0, cursorPos);
  const atIdx = before.lastIndexOf('@');
  if (atIdx < 0) return null;

  // '@' must be at start or preceded by whitespace / CJK punctuation (not email like foo@bar)
  if (atIdx > 0) {
    const prevChar = before[atIdx - 1]!;
    if (/[A-Za-z0-9._-]/.test(prevChar)) return null;
  }

  const query = before.slice(atIdx + 1);
  if (/\s/.test(query)) return null;
  return { start: atIdx, end: cursorPos, query };
}

/** Build filtered autocomplete candidates (members + @全体). */
export function filterMentionCandidates(
  memberIds: readonly string[],
  bots: Record<string, Bot>,
  query: string,
): MentionCandidate[] {
  const q = query.trim().toLowerCase();
  const list: MentionCandidate[] = [];

  for (const id of memberIds) {
    const bot = bots[id];
    const name = bot?.name ?? id;
    if (!q || id.toLowerCase().includes(q) || name.toLowerCase().includes(q)) {
      list.push({
        kind: 'bot',
        insertToken: id,
        label: name,
        sublabel: `@${id}`,
        botId: id,
      });
    }
  }

  if (!q || '全体'.includes(q) || 'all'.includes(q)) {
    list.push({
      kind: 'all',
      insertToken: '全体',
      label: '@全体',
      sublabel: '通知群内所有成员',
    });
  }

  return list;
}

/** Replace the active `@query` slice with `@<token> ` and return new text + cursor position. */
export function applyMentionSelection(
  text: string,
  mentionQuery: MentionQuery,
  insertToken: string,
): { text: string; cursorPos: number } {
  const insertion = `@${insertToken} `;
  const nextText = text.slice(0, mentionQuery.start) + insertion + text.slice(mentionQuery.end);
  return {
    text: nextText,
    cursorPos: mentionQuery.start + insertion.length,
  };
}

export type TextMentionSegment =
  | { kind: 'text'; text: string }
  | { kind: 'mention'; text: string; botId?: string };

/**
 * Split plain text into normal text and highlighted mention tokens STRICTLY guided by
 * server-parsed `mentions` (never guessing arbitrary `@word` with a generic regex).
 *
 * When `mentions` is empty/undefined, returns the single plain text segment unchanged.
 */
export function segmentTextByMentions(
  text: string,
  mentions: readonly string[] | undefined,
): TextMentionSegment[] {
  if (!mentions || mentions.length === 0 || !text.includes('@')) {
    return [{ kind: 'text', text }];
  }

  // Exact tokens authorized by server `mentions` (plus @全体/@all when mentions are present)
  const allowedIds = new Set(mentions.map((id) => id.toLowerCase()));
  const escapedIds = [...allowedIds]
    .sort((a, b) => b.length - a.length)
    .map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

  const pattern = new RegExp(`@(全体|all|${escapedIds.join('|')})(?![a-z0-9-])`, 'gi');
  const out: TextMentionSegment[] = [];
  let lastIndex = 0;

  for (const match of text.matchAll(pattern)) {
    const start = match.index;
    const raw = match[0];
    const token = match[1]!.toLowerCase();

    // Skip if preceded by ASCII identifier char (e.g. email foo@fixer)
    if (start > 0 && /[A-Za-z0-9._-]/.test(text[start - 1]!)) {
      continue;
    }

    if (start > lastIndex) {
      out.push({ kind: 'text', text: text.slice(lastIndex, start) });
    }
    out.push({
      kind: 'mention',
      text: raw,
      botId: allowedIds.has(token) ? token : undefined,
    });
    lastIndex = start + raw.length;
  }

  if (lastIndex === 0) {
    return [{ kind: 'text', text }];
  }
  if (lastIndex < text.length) {
    out.push({ kind: 'text', text: text.slice(lastIndex) });
  }
  return out;
}
