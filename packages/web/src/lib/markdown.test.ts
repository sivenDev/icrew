import { describe, expect, it } from 'vitest';
import { decodeBasicEntities, parseMarkdownTokens, sanitizeLinkHref } from './markdown.ts';

describe('sanitizeLinkHref', () => {
  it('allows http, https, and mailto URLs', () => {
    expect(sanitizeLinkHref('https://example.com/design')).toBe('https://example.com/design');
    expect(sanitizeLinkHref('http://127.0.0.1:7420/docs')).toBe('http://127.0.0.1:7420/docs');
    expect(sanitizeLinkHref('mailto:crew@example.com')).toBe('mailto:crew@example.com');
    expect(sanitizeLinkHref('  HTTPS://EXAMPLE.COM/path?a=1#b  ')).toBe('https://example.com/path?a=1#b');
  });

  it('blocks javascript, data, vbscript, file, relative, and control-char URLs', () => {
    expect(sanitizeLinkHref('javascript:alert(1)')).toBeNull();
    expect(sanitizeLinkHref('JaVaScRiPt:alert(1)')).toBeNull();
    expect(sanitizeLinkHref('  javascript:alert(1)')).toBeNull();
    expect(sanitizeLinkHref('java\tscript:alert(1)')).toBeNull();
    expect(sanitizeLinkHref('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(sanitizeLinkHref('vbscript:msgbox(1)')).toBeNull();
    expect(sanitizeLinkHref('file:///etc/passwd')).toBeNull();
    expect(sanitizeLinkHref('/relative/path')).toBeNull();
    expect(sanitizeLinkHref('//evil.example.com/x')).toBeNull();
    expect(sanitizeLinkHref('')).toBeNull();
    expect(sanitizeLinkHref(undefined)).toBeNull();
  });
});

describe('parseMarkdownTokens & decodeBasicEntities', () => {
  it('parses /fake long markdown including table, fenced code, safe & unsafe links, and raw script', () => {
    const longMd = `## 修复报告

改了 3 个文件：

| 文件 | 改动 |
|---|---|
| \`src/a.ts\` | 修复空指针 |
| \`src/b.ts\` | 补测试 |

\`\`\`ts
export function add(a: number, b: number) {
  return a + b;
}
\`\`\`

详情见 [设计文档](https://example.com/design)。危险链接不该可点：[x](javascript:alert(1))。

<script>alert('xss')</script>
`;

    const tokens = parseMarkdownTokens(longMd);
    const types = tokens.map((t) => t.type);
    expect(types).toContain('heading');
    expect(types).toContain('table');
    expect(types).toContain('code');
    expect(types).toContain('html');
  });

  it('decodes basic HTML entities cleanly', () => {
    expect(decodeBasicEntities('a &lt; b &amp;&amp; c &gt; &quot;d&#39;')).toBe('a < b && c > "d\'');
  });
});
