import { marked, type Token, type TokensList } from 'marked';

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

/**
 * Validate URL against strict allowlist: ONLY http:, https:, mailto:.
 * Rejects javascript:, data:, vbscript:, relative URLs, protocol-relative URLs,
 * and URLs containing ASCII control characters.
 */
export function sanitizeLinkHref(rawHref: string | undefined | null): string | null {
  if (!rawHref) return null;
  const trimmed = rawHref.trim();
  if (!trimmed) return null;
  // Reject control characters that browsers might strip when parsing schemes
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/** Decode the minimal HTML entities that marked lexer emits in text tokens. */
export function decodeBasicEntities(input: string): string {
  return input
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Parse Markdown into GFM tokens using marked's lexer (no HTML string generation). */
export function parseMarkdownTokens(markdown: string): TokensList {
  return marked.lexer(markdown, {
    gfm: true,
    breaks: true,
  });
}

export type MarkdownToken = Token;
