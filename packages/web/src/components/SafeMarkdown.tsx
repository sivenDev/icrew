import type { ReactNode } from 'react';
import type { Tokens } from 'marked';
import {
  decodeBasicEntities,
  parseMarkdownTokens,
  sanitizeLinkHref,
  type MarkdownToken,
} from '../lib/markdown.ts';
import { segmentTextByMentions } from '../lib/mentions.ts';

interface SafeMarkdownProps {
  content: string;
  mentions?: readonly string[];
  className?: string;
}

/**
 * Pure React Markdown renderer built directly on marked's lexer AST.
 * - Zero dangerouslySetInnerHTML
 * - Raw HTML tokens rendered strictly as harmless escaped text
 * - Links strictly allowlist http:, https:, mailto: with target="_blank" rel="noopener noreferrer"
 * - Images rendered as safe text/link (respecting strict CSP img-src 'self')
 * - Never renders interactive buttons or forms
 */
export function SafeMarkdown({ content, mentions, className }: SafeMarkdownProps) {
  const tokens = parseMarkdownTokens(content);
  return (
    <div className={className ? `crew-md ${className}` : 'crew-md'}>
      {renderBlockTokens(tokens, mentions)}
    </div>
  );
}

function renderPlainText(text: string, mentions?: readonly string[]): ReactNode {
  const segments = segmentTextByMentions(text, mentions);
  if (segments.length === 1 && segments[0]!.kind === 'text') {
    return text;
  }
  return segments.map((seg, i) =>
    seg.kind === 'mention' ? (
      <span
        key={i}
        className="rounded bg-indigo-100 px-1 py-0.5 font-medium text-indigo-700"
      >
        {seg.text}
      </span>
    ) : (
      <span key={i}>{seg.text}</span>
    ),
  );
}

function renderBlockTokens(tokens: readonly MarkdownToken[], mentions?: readonly string[]): ReactNode[] {
  return tokens.map((token, idx) => renderBlockToken(token, idx, mentions));
}

function renderBlockToken(token: MarkdownToken, key: number, mentions?: readonly string[]): ReactNode {
  switch (token.type) {
    case 'space':
      return null;

    case 'heading': {
      const t = token as Tokens.Heading;
      const children = renderInlineTokens(t.tokens, mentions);
      switch (t.depth) {
        case 1:
          return (
            <h1 key={key} className="mt-3 mb-1.5 text-base font-bold text-slate-900 first:mt-0">
              {children}
            </h1>
          );
        case 2:
          return (
            <h2 key={key} className="mt-3 mb-1.5 text-[15px] font-bold text-slate-900 first:mt-0">
              {children}
            </h2>
          );
        case 3:
          return (
            <h3 key={key} className="mt-2.5 mb-1 text-sm font-semibold text-slate-900 first:mt-0">
              {children}
            </h3>
          );
        default:
          return (
            <h4 key={key} className="mt-2 mb-1 text-sm font-semibold text-slate-800 first:mt-0">
              {children}
            </h4>
          );
      }
    }

    case 'paragraph': {
      const t = token as Tokens.Paragraph;
      return (
        <p key={key} className="my-1.5 leading-relaxed break-words first:mt-0 last:mb-0">
          {renderInlineTokens(t.tokens, mentions)}
        </p>
      );
    }

    case 'text': {
      const t = token as Tokens.Text;
      if (t.tokens && t.tokens.length > 0) {
        return <span key={key}>{renderInlineTokens(t.tokens, mentions)}</span>;
      }
      return <span key={key}>{renderPlainText(decodeBasicEntities(t.text), mentions)}</span>;
    }

    case 'code': {
      const t = token as Tokens.Code;
      return (
        <div key={key} className="my-2 overflow-hidden rounded-lg border border-slate-200 bg-slate-900 text-slate-100">
          {t.lang ? (
            <div className="border-b border-slate-700/80 bg-slate-800/80 px-3 py-1 font-mono text-[11px] text-slate-300">
              {t.lang}
            </div>
          ) : null}
          <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed">
            <code>{t.text}</code>
          </pre>
        </div>
      );
    }

    case 'blockquote': {
      const t = token as Tokens.Blockquote;
      return (
        <blockquote
          key={key}
          className="my-2 border-l-3 border-slate-300 bg-slate-50/70 py-1 pr-2 pl-3 text-slate-700"
        >
          {renderBlockTokens(t.tokens, mentions)}
        </blockquote>
      );
    }

    case 'list': {
      const t = token as Tokens.List;
      const ListTag = t.ordered ? 'ol' : 'ul';
      return (
        <ListTag
          key={key}
          start={t.ordered && typeof t.start === 'number' ? t.start : undefined}
          className={
            t.ordered
              ? 'my-1.5 list-decimal space-y-1 pl-5 first:mt-0 last:mb-0'
              : 'my-1.5 list-disc space-y-1 pl-5 first:mt-0 last:mb-0'
          }
        >
          {t.items.map((item, idx) => (
            <li key={idx} className="leading-relaxed break-words">
              {item.task ? (
                <span className="mr-1.5 inline-block font-mono text-xs text-slate-500">
                  {item.checked ? '[x]' : '[ ]'}
                </span>
              ) : null}
              {renderListItemTokens(item.tokens, mentions)}
            </li>
          ))}
        </ListTag>
      );
    }

    case 'table': {
      const t = token as Tokens.Table;
      return (
        <div key={key} className="my-2 overflow-x-auto rounded-lg border border-slate-200">
          <table className="min-w-full border-collapse text-left text-xs">
            <thead className="bg-slate-100 text-slate-700">
              <tr>
                {t.header.map((cell, ci) => (
                  <th
                    key={ci}
                    style={{ textAlign: t.align[ci] ?? undefined }}
                    className="border-b border-slate-200 px-2.5 py-1.5 font-semibold whitespace-nowrap"
                  >
                    {renderInlineTokens(cell.tokens, mentions)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 bg-white">
              {t.rows.map((row, ri) => (
                <tr key={ri}>
                  {row.map((cell, ci) => (
                    <td
                      key={ci}
                      style={{ textAlign: t.align[ci] ?? undefined }}
                      className="px-2.5 py-1.5 align-top break-words"
                    >
                      {renderInlineTokens(cell.tokens, mentions)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }

    case 'hr':
      return <hr key={key} className="my-3 border-slate-200" />;

    case 'html': {
      // Raw HTML is strictly disabled: display verbatim as escaped plain text
      const t = token as Tokens.HTML;
      const trimmed = t.raw.trim();
      if (!trimmed) return null;
      return (
        <p key={key} className="my-1.5 font-mono text-xs break-all text-slate-500">
          {trimmed}
        </p>
      );
    }

    default:
      if ('raw' in token && typeof token.raw === 'string' && token.raw.trim()) {
        return (
          <p key={key} className="my-1.5 break-words">
            {token.raw}
          </p>
        );
      }
      return null;
  }
}

function renderListItemTokens(tokens: readonly MarkdownToken[], mentions?: readonly string[]): ReactNode[] {
  return tokens.map((token, idx) => {
    if (token.type === 'text') {
      const t = token as Tokens.Text;
      return (
        <span key={idx}>
          {t.tokens
            ? renderInlineTokens(t.tokens, mentions)
            : renderPlainText(decodeBasicEntities(t.text), mentions)}
        </span>
      );
    }
    return renderBlockToken(token, idx, mentions);
  });
}

function renderInlineTokens(tokens: readonly MarkdownToken[] | undefined, mentions?: readonly string[]): ReactNode[] {
  if (!tokens) return [];
  return tokens.map((token, idx) => renderInlineToken(token, idx, mentions));
}

function renderInlineToken(token: MarkdownToken, key: number, mentions?: readonly string[]): ReactNode {
  switch (token.type) {
    case 'text': {
      const t = token as Tokens.Text;
      if (t.tokens && t.tokens.length > 0) {
        return <span key={key}>{renderInlineTokens(t.tokens, mentions)}</span>;
      }
      return <span key={key}>{renderPlainText(decodeBasicEntities(t.text), mentions)}</span>;
    }

    case 'escape': {
      const t = token as Tokens.Escape;
      return <span key={key}>{decodeBasicEntities(t.text)}</span>;
    }

    case 'strong': {
      const t = token as Tokens.Strong;
      return (
        <strong key={key} className="font-semibold text-slate-900">
          {renderInlineTokens(t.tokens, mentions)}
        </strong>
      );
    }

    case 'em': {
      const t = token as Tokens.Em;
      return (
        <em key={key} className="italic">
          {renderInlineTokens(t.tokens, mentions)}
        </em>
      );
    }

    case 'del': {
      const t = token as Tokens.Del;
      return (
        <del key={key} className="line-through opacity-75">
          {renderInlineTokens(t.tokens, mentions)}
        </del>
      );
    }

    case 'codespan': {
      const t = token as Tokens.Codespan;
      return (
        <code
          key={key}
          className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[0.85em] text-slate-800 break-all"
        >
          {decodeBasicEntities(t.text)}
        </code>
      );
    }

    case 'br':
      return <br key={key} />;

    case 'link': {
      const t = token as Tokens.Link;
      const safeHref = sanitizeLinkHref(t.href);
      const label =
        t.tokens && t.tokens.length > 0
          ? renderInlineTokens(t.tokens, mentions)
          : decodeBasicEntities(t.text);
      if (!safeHref) {
        // Blocked unsafe link (e.g. javascript:): render as non-clickable text
        return (
          <span
            key={key}
            title="已拦截不安全链接"
            className="rounded bg-rose-50 px-1 text-rose-700 line-through decoration-rose-400"
          >
            {label}
          </span>
        );
      }
      return (
        <a
          key={key}
          href={safeHref}
          target="_blank"
          rel="noopener noreferrer"
          className="font-medium text-indigo-600 underline decoration-indigo-300 underline-offset-2 hover:text-indigo-800"
        >
          {label}
        </a>
      );
    }

    case 'image': {
      // Do not load external images (CSP img-src 'self'); show safe link or alt text
      const t = token as Tokens.Image;
      const safeHref = sanitizeLinkHref(t.href);
      const alt = decodeBasicEntities(t.text || '图片');
      if (safeHref) {
        return (
          <a
            key={key}
            href={safeHref}
            target="_blank"
            rel="noopener noreferrer"
            className="text-indigo-600 underline"
          >
            [图片: {alt}]
          </a>
        );
      }
      return (
        <span key={key} className="text-slate-500">
          [图片: {alt}]
        </span>
      );
    }

    case 'html': {
      // Raw inline HTML disabled: show verbatim as escaped text
      const t = token as Tokens.Tag;
      return (
        <span key={key} className="font-mono text-xs text-slate-500">
          {t.raw}
        </span>
      );
    }

    default:
      if ('raw' in token && typeof token.raw === 'string') {
        return <span key={key}>{token.raw}</span>;
      }
      return null;
  }
}
