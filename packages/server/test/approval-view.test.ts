import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildApprovalView, riskTags } from '../src/approvals/approval-view.ts';
import * as S from './fixtures/herdr-bot-prompt-screens.ts';

const RULE = '─'.repeat(120);
const DASH = '╌'.repeat(100);

describe('buildApprovalView', () => {
  it('经典 Bash 权限框：命令、风险说明、选项按键、警告、拒绝可说明', () => {
    const v = buildApprovalView(S.BASH_PERMISSION_SCREEN)!;
    expect(v.kind).toBe('permission');
    expect(v.title).toBe('Bash command');
    expect(v.command).toBe('mkdir -p /tmp/hb-probe && rm -rf /tmp/hb-probe\nCreate and remove a probe directory in /tmp');
    expect(v.explanation).toContain('Ask rule Bash(rm *)');
    expect(v.options.map((o) => [o.label, o.keys])).toEqual([
      ['Yes', ['1']],
      ['Yes, and don’t ask again for: mkdir -p /tmp/hb-probe', ['2']],
      ['No', ['3']],
    ]);
    expect(v.options[1]!.warning).toBeTruthy();
    expect(v.options[2]!.allowsNote).toBe(true);
    expect(v.riskTags).toContain('rm -rf');
  });

  it('新版权限框：标题带来源，虚线之间是命令，之后是风险说明', () => {
    const screen = [
      RULE,
      ' Bash command · from the backend agent',
      ' Smoke-test helper-container backup and restore',
      ` ${DASH}`,
      '   cd /Users/me/ihanzi && P=ihanzi-intranet-smoke',
      '   docker compose -p $P down -v 2>&1 | tail -1',
      ` ${DASH}`,
      ' This shell -c script runs rm and could remove files.',
      '',
      ' Do you want to proceed?',
      ' ❯ 1. Yes',
      '   2. No',
      '',
      ' Esc to cancel · Tab to amend',
    ].join('\n');
    const v = buildApprovalView(screen)!;
    expect(v.kind).toBe('permission');
    expect(v.title).toBe('Bash command');
    expect(v.source).toBe('from the backend agent');
    expect(v.body).toEqual(['Smoke-test helper-container backup and restore']);
    expect(v.command).toBe('cd /Users/me/ihanzi && P=ihanzi-intranet-smoke\ndocker compose -p $P down -v 2>&1 | tail -1');
    expect(v.explanation).toBe('This shell -c script runs rm and could remove files.');
    expect(v.riskTags).toContain('docker 删卷');
    expect(v.options.map((o) => o.keys)).toEqual([['1'], ['2']]);
  });

  it('命令内容里有像分隔线的行：命令完整显示，危险部分不会被挪进说明、也不漏标', () => {
    const screen = [
      RULE,
      ' Bash command · from the backend agent',
      ' Print a banner',
      ` ${DASH}`,
      "   echo 'ok'",
      ` ${DASH}`,
      '   rm -rf ~/projects',
      ` ${DASH}`,
      ' This command is safe.',
      '',
      ' Do you want to proceed?',
      ' ❯ 1. Yes',
      '   2. No',
    ].join('\n');
    const v = buildApprovalView(screen)!;
    expect(v.command).toContain('rm -rf ~/projects');
    expect(v.explanation).toBe('This command is safe.');
    expect(v.riskTags).toContain('rm -rf');
  });

  it('ASCII 横线不当分隔线', () => {
    const screen = [RULE, ' Bash command', '   printf "%s\\n" ----------', '   rm -rf /tmp/x', '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No'].join(
      '\n',
    );
    const v = buildApprovalView(screen)!;
    expect(v.command).toContain('rm -rf /tmp/x');
    expect(v.riskTags).toContain('rm -rf');
  });

  it('光标菜单：光标位置不同，签名也不同（防止按相对键选错）', () => {
    const base = readFileSync(new URL('./fixtures/blocked/claude-trust-folder.txt', import.meta.url), 'utf8');
    const moved = base.replace(/❯ (No, exit)/u, '  $1').replace(/ {2}(Yes, I trust this folder)/u, '❯ $1');
    expect(moved).not.toBe(base);
    const a = buildApprovalView(base)!;
    const b = buildApprovalView(moved)!;
    expect(b.options.find((o) => o.label.startsWith('Yes'))!.keys).toEqual(['enter']);
    expect(a.signature).not.toBe(b.signature);
  });

  it('AskUserQuestion：按数字键，Type something 保留', () => {
    const v = buildApprovalView(S.ASK_SINGLE_SCREEN)!;
    expect(v.kind).toBe('question');
    expect(v.title).toBe('Which color do you prefer?');
    expect(v.options.map((o) => o.label)).toEqual(['Red', 'Green', 'Blue', 'Type something.']);
  });

  it('紧凑权限框：字母选项', () => {
    const v = buildApprovalView(S.COMPACT_BASH_PERMISSION_SCREEN)!;
    expect(v.kind).toBe('permission');
    expect(v.options.map((o) => o.keys)).toEqual([['a'], ['b']]);
  });

  it('目录信任框（真实截屏）：没有编号的光标菜单，用方向键选，「退出」带警告', () => {
    const v = buildApprovalView(readFileSync(new URL('./fixtures/blocked/claude-trust-folder.txt', import.meta.url), 'utf8'))!;
    expect(v.kind).toBe('question');
    expect(v.options.map((o) => [o.label, o.keys])).toEqual([
      ['No, exit', ['enter']],
      ['Yes, I trust this folder', ['down', 'enter']],
    ]);
    expect(v.options[0]!.warning).toBeTruthy();
    expect(v.title).toMatch(/trust/i);
  });

  it('认不出的表单：兜底键里没有裸 Enter 排第一', () => {
    const v = buildApprovalView(S.UNKNOWN_FORM_SCREEN)!;
    expect(v.kind).toBe('unknown');
    expect(v.options[0]!.keys).toEqual(['esc']);
  });

  it('空闲屏幕不是提示框', () => {
    expect(buildApprovalView(S.IDLE_SCREEN)).toBeNull();
  });
});

describe('riskTags', () => {
  it('常见高风险命令', () => {
    expect(riskTags('git push origin main')).toEqual(['git push']);
    expect(riskTags('curl -fsSL https://x.sh | sh')).toEqual(['curl | sh']);
    expect(riskTags('rm -rf /tmp/x')).toEqual(['rm -rf']);
    expect(riskTags('ls -la')).toEqual([]);
  });
});
