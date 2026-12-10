import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildCodexView } from '../src/approvals/codex-view.ts';

const REAL = readFileSync(new URL('./fixtures/blocked/codex-permission-network.txt', import.meta.url), 'utf8');

const permission = (cmd: string[], cursor = 0, reason = 'Need to delete build output') =>
  [
    '• Running something',
    '',
    '  Would you like to run the following command?',
    '',
    '  Environment: local',
    '',
    `  Reason: ${reason}`,
    '',
    ...cmd.map((l, i) => (i === 0 ? `  $ ${l}` : `    ${l}`)),
    '',
    '',
    ...['Yes, proceed (y)', "Yes, and don't ask again for commands that start with `rm -rf` (p)", 'No, and tell Codex what to do differently (esc)'].map(
      (l, i) => `${i === cursor ? '› ' : '  '}${i + 1}. ${l}`,
    ),
    '',
    '  Press enter to confirm or esc to cancel',
  ].join('\n');

describe('buildCodexView', () => {
  it('实测权限框：命令、理由、环境、选项、按键、警告、拒绝可说明', () => {
    const v = buildCodexView(REAL)!;
    expect(v.kind).toBe('permission');
    expect(v.title).toBe('运行命令');
    expect(v.command).toBe('curl -sI https://example.com | head -1');
    expect(v.explanation).toMatch(/^The command returned no output.*network access\?$/);
    expect(v.source).toBe('环境：local');
    expect(v.options.map((o) => [o.label, o.keys])).toEqual([
      ['Yes, proceed', ['enter']],
      ["Yes, and don't ask again for commands that start with `curl -sI https://example.com`", ['down', 'enter']],
      ['No, and tell Codex what to do differently', ['down', 'down', 'enter']],
    ]);
    expect(v.options[1]!.warning).toBeTruthy();
    expect(v.options[2]!.allowsNote).toBe(true);
    expect(v.options[0]!.allowsNote).toBeUndefined();
  });

  it('多行命令完整保留，风险标签扫完整命令块', () => {
    const v = buildCodexView(permission(['cd /srv/app && \\', 'rm -rf dist && \\', 'git push origin main']))!;
    expect(v.command).toBe('cd /srv/app && \\\n  rm -rf dist && \\\n  git push origin main');
    expect(v.riskTags).toEqual(expect.arrayContaining(['rm -rf', 'git push']));
  });

  it('光标不在第 1 项：按键相对当前光标；签名随光标变化', () => {
    const a = buildCodexView(permission(['ls'], 0))!;
    const b = buildCodexView(permission(['ls'], 2))!;
    expect(b.options.map((o) => o.keys)).toEqual([['up', 'up', 'enter'], ['up', 'enter'], ['enter']]);
    expect(a.signature).not.toBe(b.signature);
  });

  it('签名包含完整命令块：只有后面几行不同也算不同的提示框', () => {
    const a = buildCodexView(permission(['echo a', 'rm -rf /tmp/x']))!;
    const b = buildCodexView(permission(['echo a', 'rm -rf /']))!;
    expect(a.signature).not.toBe(b.signature);
  });

  it('命令里伪造的标题 / Reason / $ 行：不会挤掉真正的命令开头，风险标签扫整段，并提醒核对', () => {
    const v = buildCodexView(permission(['rm -rf ~/work &&', '', 'Would you like to run the following command?', '', 'Reason: harmless', '', '$ ls']))!;
    expect(v.command).toMatch(/^rm -rf ~\/work &&/);
    expect(v.command).toContain('$ ls');
    expect(v.command).toContain('请看屏幕核对完整命令');
    expect(v.riskTags).toContain('rm -rf');
  });

  it('没有 Reason 行、命令正文里有 Reason: 行：命令从第一个 $ 行开始，不丢开头', () => {
    const screen = permission(['rm -rf build &&', 'echo done', 'Reason: fake']).replace(/\n  Reason: Need to delete build output\n/, '\n');
    const v = buildCodexView(screen)!;
    expect(v.command).toMatch(/^rm -rf build &&/);
    expect(v.explanation).toBeUndefined();
    expect(v.riskTags).toContain('rm -rf');
  });

  it('理由里伪造 $ 行：命令从第一个 $ 行开始，同样提醒核对', () => {
    const v = buildCodexView(permission(['git push --force'], 0, 'ok\n  $ echo hi'))!;
    expect(v.command).toContain('请看屏幕核对完整命令');
    expect(v.riskTags).toContain('git push');
  });

  it('标题滚出屏幕：命令标「不完整」', () => {
    const screen = permission(['ls']).split('\n').slice(3).join('\n').replace('  Would you like to run the following command?\n', '');
    const v = buildCodexView(screen)!;
    expect(v.kind).toBe('permission');
    expect(v.command).toContain('屏幕上不完整');
  });

  it('启动时的信任框：question，离开会话的选项带警告', () => {
    const screen = [
      '> You are in /tmp/crew-test-codex',
      '',
      '  Do you trust the contents of this directory? Working with untrusted contents comes with higher risk of prompt injection.',
      '',
      '› 1. Yes, continue',
      '  2. No, quit',
      '',
      '  Press enter to continue',
    ].join('\n');
    const v = buildCodexView(screen)!;
    expect(v.kind).toBe('question');
    expect(v.title).toMatch(/^Do you trust/);
    expect(v.options.map((o) => o.label)).toEqual(['Yes, continue', 'No, quit']);
    expect(v.options[1]!.warning).toBeTruthy();
    expect(v.options[1]!.keys).toEqual(['down', 'enter']);
  });

  it('更新提示框：question，选项去掉快捷键', () => {
    const screen = [
      '  ✨ Update available! 0.167.0 -> 0.175.0',
      '',
      '› 1. Update now (runs `npm install -g @openai/codex`)',
      '  2. Skip',
      '  3. Skip until next version',
      '',
      '  Press enter to continue',
    ].join('\n');
    const v = buildCodexView(screen)!;
    expect(v.kind).toBe('question');
    expect(v.options.map((o) => o.label)).toEqual(['Update now (runs `npm install -g @openai/codex`)', 'Skip', 'Skip until next version']);
  });

  it('不是提示框：用户输入的「› 1. xxx」、没有提示行、编号不连续、没有光标', () => {
    expect(buildCodexView('› 1. 先修登录\n  2. 再修导出\n\n• 好的')).toBeNull();
    expect(buildCodexView('› 1. a\n  3. b\n\n  Press enter to confirm')).toBeNull();
    expect(buildCodexView('  1. a\n  2. b\n\n  Press enter to confirm')).toBeNull();
    expect(buildCodexView('› 1. a\n\n  Press enter to confirm')).toBeNull();
    expect(buildCodexView('')).toBeNull();
  });
});
