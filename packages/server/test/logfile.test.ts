import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { RotatingLog } from '../src/logfile.ts';

it('超过大小就轮转，只保留 keep 份', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'crew-log-'));
  const file = path.join(dir, 'server.log');
  const log = new RotatingLog(file, 100, 2);
  for (let i = 0; i < 20; i++) log.write(`line ${i} ${'x'.repeat(30)}`);
  expect(readdirSync(dir).sort()).toEqual(['server.log', 'server.log.1', 'server.log.2']);
  expect(readFileSync(file, 'utf8')).toContain('line 19');
  rmSync(dir, { recursive: true });
});
