import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { cmdRoute } from '../src/cli/route.js';

describe('phm route fit flag parsing', () => {
  it('refuses repeated flags instead of silently keeping the last one', async () => {
    const root = await mkdtemp(join(tmpdir(), 'route-fit-cli-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const file = join(root, 'fit.json');
      await writeFile(file, JSON.stringify({ job: 'j1', lane: 'codex', prompt: 'fix the bug' }));
      expect(await cmdRoute(['fit', '--input', file, '--json'])).toBe(0);
      expect(JSON.parse(log.mock.calls[0]![0] as string)).toMatchObject({ schema: 'route.fit.v1', job: 'j1', lane: 'codex' });
      log.mockClear();
      // Every sibling parser (decide, seats, shadow, failover) refuses a
      // repeated flag; fit must too — --input picks the evaluated file, so
      // last-wins would read the wrong request.
      for (const args of [
        ['--input', file, '--input', file, '--json'],
        ['--input', file, '--worktree', root, '--worktree', root, '--json'],
        ['--input', file, '--json', '--json'],
        ['--input'], ['--input', file], ['--json', '--json'],
        ['--input=file', '--json'], ['--input', file, '--unknown'],
      ]) {
        expect(await cmdRoute(['fit', ...args])).toBe(2);
      }
      expect(log).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalled();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
