import { describe, expect, it } from 'vitest';
import type { Bot } from '@crew/shared';
import {
  applyMentionSelection,
  detectMentionQuery,
  filterMentionCandidates,
  segmentTextByMentions,
} from './mentions.ts';

function makeBot(id: string, name: string): Bot {
  return {
    id,
    name,
    role: '',
    persona: '',
    agent: 'claude',
    machine: null,
    cwd: '/srv/demo',
    permissionMode: 'default',
    terminal: 't1',
    status: { state: 'idle', machineOnline: true, queued: 0 },
    createdAt: '2026-12-10T00:00:00.000Z',
    roomsEnabled: true,
    relayEnabled: true,
    ver: 1,
  };
}

describe('mentions autocomplete & highlight', () => {
  it('detects @ trigger at start or after whitespace, ignoring emails', () => {
    expect(detectMentionQuery('@', 1)).toEqual({ start: 0, end: 1, query: '' });
    expect(detectMentionQuery('请 @fix', 6)).toEqual({ start: 2, end: 6, query: 'fix' });
    expect(detectMentionQuery('你好，@rev', 7)).toEqual({ start: 3, end: 7, query: 'rev' });
    // Email address should NOT trigger mention
    expect(detectMentionQuery('a@b', 3)).toBeNull();
    // Space after @ cancels trigger
    expect(detectMentionQuery('@fixer hi', 9)).toBeNull();
  });

  it('filters room members by id or name plus @全体, and inserts @<id> + space', () => {
    const bots = {
      fixer: makeBot('fixer', '修Bug助手'),
      reviewer: makeBot('reviewer', 'Reviewer'),
    };
    const all = filterMentionCandidates(['fixer', 'reviewer'], bots, '');
    expect(all.map((c) => c.insertToken)).toEqual(['fixer', 'reviewer', '全体']);

    const byName = filterMentionCandidates(['fixer', 'reviewer'], bots, '修bug');
    expect(byName.map((c) => c.insertToken)).toEqual(['fixer']);

    const byAll = filterMentionCandidates(['fixer', 'reviewer'], bots, '全');
    expect(byAll.map((c) => c.insertToken)).toEqual(['全体']);

    const q = detectMentionQuery('请 @fix 看看', 6)!;
    const applied = applyMentionSelection('请 @fix 看看', q, 'fixer');
    expect(applied.text).toBe('请 @fixer  看看');
    expect(applied.cursorPos).toBe(9);
  });

  it('highlights strictly according to server mentions (does not guess unmentioned @words)', () => {
    // No mentions from server -> nothing highlighted
    expect(segmentTextByMentions('@fixer 你好', undefined)).toEqual([
      { kind: 'text', text: '@fixer 你好' },
    ]);
    expect(segmentTextByMentions('@fixer 你好', [])).toEqual([
      { kind: 'text', text: '@fixer 你好' },
    ]);

    // Only fixer is in mentions; @ghost must remain plain text
    expect(segmentTextByMentions('@fixer 看看 @ghost 的代码', ['fixer'])).toEqual([
      { kind: 'mention', text: '@fixer', botId: 'fixer' },
      { kind: 'text', text: ' 看看 @ghost 的代码' },
    ]);

    // @全体 highlighted when mentions are present
    expect(segmentTextByMentions('@全体 讨论一下', ['fixer', 'reviewer'])).toEqual([
      { kind: 'mention', text: '@全体', botId: undefined },
      { kind: 'text', text: ' 讨论一下' },
    ]);
  });
});
