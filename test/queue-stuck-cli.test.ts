import { describe, expect, it, vi, afterEach } from 'vitest';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdQueue } from '../src/cli/queue.js';

describe('phm queue stuck failures', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('names the probed queue path and the no-fleet fix when router-queue.md is missing', async () => {
    const runs = await mkdtemp(join(tmpdir(), 'queue-stuck-cli-'));
    try {
      vi.stubEnv('ASHLR_RUNS_DIR', runs);
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      expect(await cmdQueue(['stuck'])).toBe(1);
      const queuePath = join(runs, 'queue', 'router-queue.md');
      expect(String(err.mock.calls[0]![0])).toContain(queuePath);
      expect(String(err.mock.calls[0]![0])).toContain('ASHLR_RUNS_DIR');
      expect(log).not.toHaveBeenCalled();
    } finally { await rm(runs, { recursive: true, force: true }); }
  });

  it('prints a JSON error on stdout under --json instead of text on stderr', async () => {
    const runs = await mkdtemp(join(tmpdir(), 'queue-stuck-cli-'));
    try {
      vi.stubEnv('ASHLR_RUNS_DIR', runs);
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      expect(await cmdQueue(['stuck', '--json'])).toBe(1);
      const out = JSON.parse(String(log.mock.calls[0]![0])) as { schemaVersion?: number; command?: string; error?: { code?: string; message?: string } };
      expect(out).toMatchObject({ schemaVersion: 1, command: 'stuck', error: { code: 'error' } });
      expect(out.error?.message).toContain(join(runs, 'queue', 'router-queue.md'));
      expect(err).not.toHaveBeenCalled();
    } finally { await rm(runs, { recursive: true, force: true }); }
  });

  it('reports an unreadable queue file without calling it missing', async () => {
    const runs = await mkdtemp(join(tmpdir(), 'queue-stuck-cli-'));
    try {
      // router-queue.md as a directory: readFile fails with a non-ENOENT error.
      await mkdir(join(runs, 'queue', 'router-queue.md'), { recursive: true });
      vi.stubEnv('ASHLR_RUNS_DIR', runs);
      const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      expect(await cmdQueue(['stuck'])).toBe(1);
      const message = String(err.mock.calls[0]![0]);
      expect(message).toContain('Cannot read the dispatcher queue');
      expect(message).not.toContain('No dispatcher queue');
    } finally { await rm(runs, { recursive: true, force: true }); }
  });
});
