// Codex 的提示框解析（docs/design.md 11.3）。Codex 的权限框、启动时的信任框和更新框都是带编号的 `›` 光标列表：
//   Would you like to run the following command?
//   Environment: local
//   Reason: …
//   $ <命令>
//   › 1. Yes, proceed (y)
//     2. Yes, and don't ask again for commands that start with `…` (p)
//     3. No, and tell Codex what to do differently (esc)
//   Press enter to confirm or esc to cancel
// 按键是相对的：从当前光标用方向键移到目标再回车，所以光标位置算进签名。
// 用户自己输入的行在屏幕上也以 `›` 开头，必须在选项下方看到「enter to confirm」之类的提示才认。
import { riskTags, type ApprovalView, type ViewOption } from './approval-view.ts';

const ROW = /^\s*(›\s*)?(\d+)\.\s+(\S.*?)\s*$/u;
const HINT = /press enter|enter to (confirm|continue|select)|esc to cancel/iu;
const SHORTCUT = /\s+\((?:[a-z]{1,5})\)$/iu;
const PERMISSION_TITLE = /^would you like to run the following command\??$/iu;
const YES_PROCEED = /^yes,?\s+proceed\b/iu;
const DONT_ASK = /don[’']?t ask again/iu;
const NO_OPTION = /^no\b/iu;
const EXITISH = /\b(exit|quit)\b|^back to\b|退出/iu;
/** 提示文字往上最多看多少行 */
const LOOKBACK = 60;

export function buildCodexView(screen: string): ApprovalView | null {
  const lines = screen.split('\n').map((l) => l.replace(/\s+$/u, ''));
  const hintIdx = findLastIndex(lines, (l) => HINT.test(l));
  if (hintIdx < 0) return null;
  // 提示行上方最近的一组连续编号行（中间允许空行之外的东西都不行）
  let end = hintIdx - 1;
  while (end >= 0 && lines[end]!.trim() === '') end--;
  if (end < 0 || !ROW.test(lines[end]!)) return null;
  let start = end;
  while (start > 0 && ROW.test(lines[start - 1]!)) start--;
  const rows = lines.slice(start, end + 1).map((l) => ROW.exec(l)!);
  if (rows.length < 2) return null;
  // 编号必须是 1..n
  if (rows.some((m, i) => Number(m[2]) !== i + 1)) return null;
  const cur = rows.findIndex((m) => m[1] !== undefined);
  if (cur < 0 || rows.filter((m) => m[1] !== undefined).length !== 1) return null;
  const labels = rows.map((m) => m[3]!.replace(SHORTCUT, '').trim());

  const above = lines.slice(Math.max(0, start - LOOKBACK), start);
  // 标题取整屏上**第一个**：命令和理由是模型写的，里面可以伪造标题 / Reason / `$` 行；从第一个开始取，
  // 伪造的内容只会被多显示出来，不会把真正的命令开头挤掉（安全评审）
  const titleAbs = lines.slice(0, start).findIndex((l) => PERMISSION_TITLE.test(l.trim()));
  const titleRel = titleAbs < 0 ? -1 : titleAbs - Math.max(0, start - LOOKBACK);
  const isPermission = titleRel >= 0 || (labels.some((l) => YES_PROCEED.test(l)) && labels.some((l) => NO_OPTION.test(l)));

  const options: ViewOption[] = labels.map((label, i) => {
    const move = i > cur ? Array<string>(i - cur).fill('down') : Array<string>(cur - i).fill('up');
    const opt: ViewOption = { id: `o${i + 1}`, label, keys: [...move, 'enter'] };
    if (DONT_ASK.test(label)) opt.warning = '会放宽之后所有同类操作的审批';
    if (isPermission && NO_OPTION.test(label)) opt.allowsNote = true;
    if (!isPermission && EXITISH.test(label)) opt.warning = '会让 Agent 退出或离开当前会话';
    return opt;
  });

  if (isPermission) {
    const region = titleAbs >= 0 ? lines.slice(titleAbs + 1, start) : above;
    const view: ApprovalView = { kind: 'permission', title: '运行命令', body: [], riskTags: [], options, signature: '' };
    const env = region.map((l) => /^\s*Environment:\s*(.+)$/u.exec(l)?.[1]).find((x) => x !== undefined);
    if (env) view.source = `环境：${env.trim()}`;
    // Reason 只认第一个 `$ ` 行之前的（Codex 有时不打印 Reason；命令正文里的 `Reason:` 行不算）
    const firstCmd = region.findIndex((l) => /^\s*\$\s/u.test(l));
    const firstReason = region.findIndex((l) => /^\s*Reason:/u.test(l));
    const reasonIdx = firstReason >= 0 && (firstCmd < 0 || firstReason < firstCmd) ? firstReason : -1;
    const cmdIdx = region.findIndex((l, i) => i > reasonIdx && /^\s*\$\s/u.test(l));
    if (reasonIdx >= 0) {
      const stop = cmdIdx >= 0 ? cmdIdx : region.length;
      const reason: string[] = [];
      for (let i = reasonIdx; i < stop && region[i]!.trim() !== ''; i++) reason.push(region[i]!.trim());
      view.explanation = reason.join(' ').replace(/^Reason:\s*/u, '');
    }
    if (cmdIdx >= 0) {
      const block = region.slice(cmdIdx);
      while (block.length && block.at(-1)!.trim() === '') block.pop();
      view.command = dedent(block).replace(/^\$\s/u, '');
    }
    // 标题或 `$ ` 行不在屏幕上：命令块看不全
    if (titleAbs < 0 || cmdIdx < 0) view.command = `${view.command ?? ''}${view.command ? '\n' : ''}（屏幕上不完整，请看屏幕）`;
    // 区域里还有别的标题、`Reason:` 或 `$ ` 开头的行：可能是伪造的，提醒核对
    const extra = region.filter(
      (l, i) => PERMISSION_TITLE.test(l.trim()) || (i !== reasonIdx && /^\s*Reason:/u.test(l)) || (i !== cmdIdx && /^\s*\$\s/u.test(l)),
    );
    if (extra.length > 0) view.command = `${view.command ?? ''}\n（屏幕上有多段像审批提示的内容，请看屏幕核对完整命令）`;
    // 风险标签扫整段（标题到选项之间的全部文字）
    view.riskTags = riskTags(region.join('\n'));
    view.signature = JSON.stringify(['codex', 'permission', view.command ?? '', view.explanation ?? '', labels, cur]);
    return view;
  }

  const text = above.map((l) => l.trim()).filter((l) => l.length > 0 && !/^[─━═╭╮╰╯│┃]+$/u.test(l));
  const qLine = findLast(text, (l) => /[?？]$/u.test(l)) ?? text.at(-1) ?? '请选择';
  const qPos = text.lastIndexOf(qLine);
  return {
    kind: 'question',
    title: qLine,
    body: text
      .slice(Math.max(0, qPos - 6), qPos)
      .concat(text.slice(qPos + 1))
      .slice(-8),
    riskTags: [],
    options,
    signature: JSON.stringify(['codex', 'question', qLine, labels, cur]),
  };
}

function dedent(lines: string[]): string {
  const ind = Math.min(...lines.filter((l) => l.trim() !== '').map((l) => l.length - l.trimStart().length));
  return lines
    .map((l) => l.slice(Number.isFinite(ind) ? ind : 0))
    .join('\n')
    .trim();
}

function findLastIndex<T>(arr: T[], pred: (x: T) => boolean): number {
  for (let i = arr.length - 1; i >= 0; i--) if (pred(arr[i]!)) return i;
  return -1;
}

function findLast<T>(arr: T[], pred: (x: T) => boolean): T | undefined {
  const i = findLastIndex(arr, pred);
  return i < 0 ? undefined : arr[i];
}
