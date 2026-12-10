// 把 blocked 屏幕解析成审批卡片的内容（docs/design.md 4.5）：标题、来源、命令、风险说明、风险标签、
// 每个选项要按的键。解析本身用 herdr-bot 的 parseBlockedPrompt，这里补 Crew 需要的部分：
// - 没有编号的光标菜单（如目录信任框「❯ No, exit / Yes, I trust this folder」）：按方向键移动再回车；
// - 新版 Claude Code 权限框里用虚线隔开的命令块和风险说明；
// - Server 侧风险标签。
import { parseBlockedPrompt } from './blocked-prompt.ts';

export interface ViewOption {
  id: string;
  label: string;
  detail?: string;
  warning?: string;
  allowsNote?: boolean;
  /** 选它要按的键（只在服务端用） */
  keys: string[];
}

export interface ApprovalView {
  kind: 'permission' | 'question' | 'unknown';
  title: string;
  source?: string;
  command?: string;
  explanation?: string;
  body: string[];
  riskTags: string[];
  options: ViewOption[];
  /** 同一个提示框的标识：光标移动不变，下一个问题会变 */
  signature: string;
}

const HINT = /enter to confirm|enter to select|esc to cancel|to navigate/iu;
// 只认 Claude Code 实际画的虚线字符；ASCII '-' 太容易出现在命令内容里
const DASHED = /^\s*[╌┄┈╍┅┉]{8,}\s*$/u;
const CURSOR_ROW = /^\s*❯\s+(\S.*?)\s*$/u;
const PLAIN_ROW = /^\s{2,}(\S.*?)\s*$/u;
const SOURCE_SPLIT = /^(.*?)\s+·\s+(from .+)$/u;
const DONT_ASK = /don[’']?t ask again|always allow|allow all/iu;
const NO_OPTION = /^no\b/iu;

/** 解析失败（unknown）时给的兜底键。Esc 排第一；Enter 放最后并标明「选当前高亮项」（它可能就是「退出」），不做成默认动作。 */
const FALLBACK_KEYS: { label: string; keys: string[] }[] = [
  { label: 'Esc', keys: ['esc'] },
  { label: '1', keys: ['1'] },
  { label: '2', keys: ['2'] },
  { label: '3', keys: ['3'] },
  { label: '4', keys: ['4'] },
  { label: 'Enter（选当前高亮项）', keys: ['enter'] },
];

export function buildApprovalView(screen: string): ApprovalView | null {
  const menu = parseCursorMenu(screen);
  const prompt = parseBlockedPrompt(screen);
  if (prompt && prompt.kind !== 'unknown') {
    const view: ApprovalView = {
      kind: prompt.kind,
      title: prompt.kind === 'permission' ? (prompt.title ?? prompt.question) : prompt.question,
      body: [...prompt.body],
      riskTags: [],
      options: prompt.options.map((o, i) => {
        const opt: ViewOption = { id: `o${i + 1}`, label: o.label, keys: [o.key.toLowerCase()] };
        if (o.detail) opt.detail = o.detail;
        if (DONT_ASK.test(o.label)) opt.warning = '会放宽之后所有同类操作的审批';
        if (prompt.kind === 'permission' && NO_OPTION.test(o.label)) opt.allowsNote = true;
        return opt;
      }),
      signature: prompt.signature,
    };
    if (prompt.kind === 'permission') splitPermission(view, screen, prompt.question);
    // 扫全部文字：命令、说明、正文。解析被干扰时，危险内容也不会因为落进别的字段而漏标
    view.riskTags = riskTags([view.command ?? '', view.explanation ?? '', ...view.body].join('\n'));
    return view;
  }
  if (menu) return menu;
  if (prompt) {
    return {
      kind: 'unknown',
      title: prompt.question,
      body: [...prompt.body],
      riskTags: [],
      options: FALLBACK_KEYS.map((k, i) => ({ id: `k${i + 1}`, label: k.label, keys: k.keys })),
      signature: prompt.signature,
    };
  }
  return null;
}

/** 屏幕看起来是什么都不像时（但 hc 说 blocked）：只给兜底键。 */
export function unknownView(screen: string): ApprovalView {
  const lines = screen
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  return {
    kind: 'unknown',
    title: lines[lines.length - 1] ?? '等待输入',
    body: [],
    riskTags: [],
    options: FALLBACK_KEYS.map((k, i) => ({ id: `k${i + 1}`, label: k.label, keys: k.keys })),
    signature: JSON.stringify(['unknown', lines.slice(-12)]),
  };
}

/**
 * 没有编号的光标菜单：一行「❯ 选项」加上下相邻的缩进行，下面有「Enter to confirm」提示。
 * 例：Claude Code 的目录信任框（status 不报 blocked，启动探测时读屏发现）。
 */
export function parseCursorMenu(screen: string): ApprovalView | null {
  const lines = screen.split('\n').map((l) => l.replace(/\s+$/u, ''));
  const cursorIdx = findLastIndex(lines, (l) => CURSOR_ROW.test(l) && !/^\s*❯\s+\d+\.\s/u.test(l));
  if (cursorIdx < 0) return null;
  if (!lines.slice(cursorIdx + 1).some((l) => HINT.test(l))) return null;
  let start = cursorIdx;
  while (start > 0 && PLAIN_ROW.test(lines[start - 1]!) && !isBlank(lines[start - 1]!)) start--;
  let end = cursorIdx;
  while (end + 1 < lines.length && PLAIN_ROW.test(lines[end + 1]!) && !HINT.test(lines[end + 1]!)) end++;
  const rows = lines.slice(start, end + 1);
  if (rows.length < 2) return null;
  const labels = rows.map((l) => (CURSOR_ROW.exec(l)?.[1] ?? PLAIN_ROW.exec(l)?.[1] ?? '').trim());
  const cur = cursorIdx - start;
  const above = lines
    .slice(0, start)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^─+$/u.test(l));
  const qLine = above.find((l) => /[?？]/u.test(l)) ?? above.find((l) => /[:：]$/u.test(l)) ?? above[0] ?? '请选择';
  const question = /^(.*?[?？])/u.exec(qLine)?.[1] ?? qLine;
  return {
    kind: 'question',
    title: question,
    body: above.filter((l) => l !== qLine).slice(-8),
    riskTags: [],
    options: labels.map((label, i) => {
      const move = i > cur ? Array<string>(i - cur).fill('down') : Array<string>(cur - i).fill('up');
      const opt: ViewOption = { id: `o${i + 1}`, label, keys: [...move, 'enter'] };
      if (/\bexit\b|退出/iu.test(label)) opt.warning = '会让 Agent 退出';
      return opt;
    }),
    // 按键是相对当前光标算的：光标位置变了，旧卡片的按键会选错，所以光标位置也算进签名
    signature: JSON.stringify(['menu', question, labels, cur]),
  };
}

/** 权限框：标题里的「· from …」是来源；虚线之间是命令，之后是 Agent 自己的风险说明。 */
function splitPermission(view: ApprovalView, screen: string, question: string): void {
  const src = SOURCE_SPLIT.exec(view.title);
  if (src) {
    view.title = src[1]!;
    view.source = src[2]!;
  }
  const lines = screen.split('\n').map((l) => l.replace(/\s+$/u, ''));
  const qIdx = findLastIndex(lines, (l) => l.trim() === question);
  const titleIdx = findLastIndex(lines.slice(0, qIdx < 0 ? lines.length : qIdx), (l) => l.trim().startsWith(view.title));
  if (titleIdx < 0) return;
  const region = lines.slice(titleIdx + 1, qIdx < 0 ? undefined : qIdx);
  const dashes = region.map((l, i) => (DASHED.test(l) ? i : -1)).filter((i) => i >= 0);
  if (dashes.length >= 2) {
    // 第一条到最后一条分隔线之间都算命令：命令内容里即使有像分隔线的行，也会完整显示，不会被截断后当成「说明」
    const [a, b] = [dashes[0]!, dashes.at(-1)!];
    const desc = region
      .slice(0, a)
      .map((l) => l.trim())
      .filter(Boolean);
    view.command = dedent(region.slice(a + 1, b).map((l) => l.replace(/^\s*│\s?/u, '')));
    const expl = region
      .slice(b + 1)
      .map((l) => l.trim())
      .filter(Boolean);
    if (expl.length) view.explanation = expl.join(' ');
    view.body = desc;
    return;
  }
  // 经典样式：标题下第一段缩进块是命令（可能带一行说明），之后缩进更浅的是规则/风险说明。
  const titleIndent = indentOf(lines[titleIdx]!);
  const block: string[] = [];
  let i = 0;
  while (i < region.length && isBlank(region[i]!)) i++;
  while (i < region.length && !isBlank(region[i]!) && indentOf(region[i]!) > titleIndent) block.push(region[i++]!);
  if (block.length) {
    view.command = dedent(block);
    const rest = region
      .slice(i)
      .map((l) => l.trim())
      .filter(Boolean);
    if (rest.length) view.explanation = rest.join(' ');
    view.body = [];
  }
}

const RISKS: [RegExp, string][] = [
  [/\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+/u, 'rm -rf'],
  [/\brm\s/u, 'rm'],
  [/\bdown\b[^\n]*\s-v\b|\bvolume\s+rm\b|\bvolume\s+prune\b/u, 'docker 删卷'],
  [/\bdocker\s+(rm|rmi|system\s+prune)\b[^\n]*-f\b|\bdocker\s+rm\s+-f\b/u, 'docker rm -f'],
  [/\bgit\s+push\b/u, 'git push'],
  [/\bgit\s+reset\s+--hard\b/u, 'git reset --hard'],
  [/\bgit\s+clean\s+-[a-z]*f/u, 'git clean -f'],
  [/\bgit\s+(checkout|restore)\s+(--\s+)?\.\s*$/mu, '丢弃改动'],
  [/\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(ba|z)?sh\b/u, 'curl | sh'],
  [/\bsudo\b/u, 'sudo'],
  [/\bchmod\s+-R\b|\bchown\s+-R\b/u, '递归改权限'],
  [/\bkill(all)?\s+-9\b|\bpkill\b/u, '杀进程'],
  [/\b(DROP|TRUNCATE)\s+(TABLE|DATABASE)\b/iu, '删表'],
  [/>\s*\/(etc|usr|System|Library)\//u, '写系统目录'],
];

export function riskTags(text: string): string[] {
  const tags: string[] = [];
  for (const [re, tag] of RISKS) {
    if (re.test(text) && !(tag === 'rm' && tags.includes('rm -rf'))) tags.push(tag);
  }
  return tags;
}

function isBlank(l: string): boolean {
  return l.trim().length === 0;
}

function indentOf(l: string): number {
  return l.length - l.trimStart().length;
}

function dedent(lines: string[]): string {
  const ind = Math.min(...lines.filter((l) => !isBlank(l)).map(indentOf));
  return lines
    .map((l) => l.slice(Number.isFinite(ind) ? ind : 0))
    .join('\n')
    .trim();
}

function findLastIndex<T>(arr: T[], pred: (x: T) => boolean): number {
  for (let i = arr.length - 1; i >= 0; i--) if (pred(arr[i]!)) return i;
  return -1;
}
