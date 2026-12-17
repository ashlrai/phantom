import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetPoolReadings, type FleetPoolReadingsReader } from '../src/cli/fleet-pool-readings.js';
import type { PoolReadingView } from '../src/core/usage/pool-reading.js';

const STALE_AFTER_SECONDS = 8 * 3600;
const ROOT = '/private/standby/snapshot-1216s40';
const OTHER_ROOT = '/private/standby/other-1216s40';

const measured: PoolReadingView = {
  pool: 'demo',
  reading: { pct: 33, ts: 1_800_000_000, reset_at: 1_800_000_100, src: 'fixture standby copy' },
  ageSeconds: 5,
  stale: false,
};

function fakeReader(readings: PoolReadingView[]): FleetPoolReadingsReader {
  return async () => ({ readings, staleAfterSeconds: STALE_AFTER_SECONDS });
}

function capture() {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  return { log, error };
}

/** Every byte the command emitted, both streams. */
function emitted(log: ReturnType<typeof capture>['log'], error: ReturnType<typeof capture>['error']): string {
  return [...log.mock.calls, ...error.mock.calls].map(call => String(call[0])).join('\n');
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('fleet pool-readings --runs-dir explicit root', () => {
  it('forwards an explicit absolute root to the reader exactly once, with and without a named pool', async () => {
    const { log, error } = capture();
    const reader = vi.fn(fakeReader([measured]));
    const cases: Array<{ args: string[]; pool: string | undefined }> = [
      { args: ['--runs-dir', ROOT], pool: undefined },
      { args: ['demo', '--runs-dir', ROOT], pool: 'demo' },
      { args: ['--runs-dir', ROOT, 'demo'], pool: 'demo' },
      { args: ['--runs-dir', ROOT, '--json'], pool: undefined },
    ];
    for (const { args, pool } of cases) {
      reader.mockClear();
      log.mockClear();
      expect(await cmdFleetPoolReadings(args, reader)).toBe(0);
      expect(reader).toHaveBeenCalledTimes(1);
      expect(reader).toHaveBeenCalledWith(pool, ROOT);
    }
    expect(error).not.toHaveBeenCalled();
  });

  it('keeps the one-argument reader call when --runs-dir is absent', async () => {
    const { log, error } = capture();
    const reader = vi.fn(fakeReader([measured]));
    for (const args of [[], ['demo'], ['demo', '--json']]) {
      reader.mockClear();
      expect(await cmdFleetPoolReadings(args, reader)).toBe(0);
      expect(reader).toHaveBeenCalledTimes(1);
      expect(reader).toHaveBeenCalledWith(args.includes('demo') ? 'demo' : undefined);
      expect(reader.mock.calls[0]).toHaveLength(1);
    }
    expect(log).toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it.each([
    { tag: 'missing value', args: ['--json', '--runs-dir'] },
    { tag: 'option as value', args: ['--runs-dir', '--json'] },
    { tag: 'relative path', args: ['--json', '--runs-dir', 'relative/path'] },
    { tag: 'empty path', args: ['--json', '--runs-dir', ''] },
    { tag: 'repeated option', args: ['--runs-dir', ROOT, '--runs-dir', OTHER_ROOT, '--json'] },
    { tag: 'equals spelling', args: ['--runs-dir=/private/path', '--json'] },
    { tag: 'codex path', args: ['--json', '--runs-dir', '/private/standby/.codex/runs'] },
  ])('refuses malformed root argv ($tag) with one parseable refusal and zero reads', async ({ args }) => {
    const { log, error } = capture();
    const reader = vi.fn(fakeReader([measured]));
    expect(await cmdFleetPoolReadings(args, reader)).toBe(2);
    expect(log).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(log.mock.calls[0]![0]));
    expect(body).toMatchObject({ schema: 'fleet.pool-readings.v1', readOnly: true });
    expect(typeof body.error).toBe('string');
    expect(error).toHaveBeenCalledWith(expect.stringContaining('error: '));
    expect(reader).not.toHaveBeenCalled();
  });

  it.each([
    { tag: 'missing value', args: ['--runs-dir'] },
    { tag: 'relative path', args: ['--runs-dir', 'relative/path'] },
    { tag: 'repeated option', args: ['--runs-dir', ROOT, '--runs-dir', OTHER_ROOT] },
    { tag: 'equals spelling', args: ['--runs-dir=/private/path'] },
  ])('refuses malformed root argv ($tag) in text mode with no stdout', async ({ args }) => {
    const { log, error } = capture();
    const reader = vi.fn(fakeReader([measured]));
    expect(await cmdFleetPoolReadings(args, reader)).toBe(2);
    expect(log).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('error: '));
    expect(reader).not.toHaveBeenCalled();
  });

  it('never echoes the supplied path or option text in reports or refusals', async () => {
    const { log, error } = capture();
    const reader = vi.fn(fakeReader([measured]));
    const secreted = '/private/standby/snap ultra';
    // A good read names pools, never the root.
    expect(await cmdFleetPoolReadings(['--runs-dir', secreted, '--json'], reader)).toBe(0);
    expect(emitted(log, error)).not.toContain(secreted);
    // And the same silence holds in plain text.
    log.mockClear();
    expect(await cmdFleetPoolReadings(['demo', '--runs-dir', secreted], reader)).toBe(0);
    expect(emitted(log, error)).not.toContain(secreted);
    // Every malformed spelling: the refusal states the rule, not the value.
    for (const args of [
      ['--runs-dir', 'relative/private-path', '--json'],
      ['--runs-dir=/private/path', '--json'],
      ['--runs-dir', '--private-flag', '--json'],
      ['--runs-dir', `${secreted}/deeper`, '--runs-dir', secreted, '--json'],
    ]) {
      log.mockClear();
      error.mockClear();
      expect(await cmdFleetPoolReadings(args, reader)).toBe(2);
      const text = emitted(log, error);
      expect(text).not.toContain('private');
      expect(text).not.toContain(secreted);
      expect(text).not.toContain('relative');
    }
  });

  it('answers --help alone without reading and documents --runs-dir', async () => {
    const { log, error } = capture();
    const reader = vi.fn(fakeReader([measured]));
    expect(await cmdFleetPoolReadings(['--help'], reader)).toBe(0);
    const help = String(log.mock.calls.at(-1)?.[0]);
    expect(help).toContain('Usage: phm fleet pool-readings');
    expect(help).toContain('--runs-dir <absolute-path>');
    expect(reader).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('reads a copied runs root through the real reader and never scans the live default', async () => {
    const fixedNowMs = 1_900_000_000_000;
    const fixedNowSeconds = fixedNowMs / 1000;
    vi.useFakeTimers();
    vi.setSystemTime(fixedNowMs);
    const root = await mkdtemp(join(tmpdir(), 'pool-explicit-root-'));
    const decoy = await mkdtemp(join(tmpdir(), 'pool-default-decoy-'));
    vi.stubEnv('ASHLR_RUNS_DIR', decoy);
    try {
      await mkdir(join(root, 'queue'), { recursive: true });
      const sample = {
        pct: 33,
        ts: fixedNowSeconds - 90,
        reset_at: fixedNowSeconds + 7200,
        src: 'fixture standby copy',
      };
      await writeFile(join(root, 'queue', 'demo-reading.json'), JSON.stringify(sample));
      const { log, error } = capture();
      // The default reader is the real one: only --runs-dir can find demo.
      expect(await cmdFleetPoolReadings(['demo', '--runs-dir', root, '--json'])).toBe(0);
      const body = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
      expect(body).toMatchObject({ schema: 'fleet.pool-readings.v1', readOnly: true });
      expect(body.readings).toHaveLength(1);
      expect(body.readings[0]).toEqual({
        pool: 'demo',
        reading: sample,
        ageSeconds: 90,
        stale: false,
      });
      expect(error).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(decoy, { recursive: true, force: true });
    }
  });
});
