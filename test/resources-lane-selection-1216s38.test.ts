import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetResources } from '../src/cli/fleet-resources.js';

const slots = { healthy: { target: 2 }, unseen: { target: 1 }, zero: { target: 0 }, ' healthy ': { target: 9 } };
const resources = { healthy: { used_frac: 0.25 }, ' healthy ': { used_frac: 0.9 } };
const now = () => new Date('2026-12-16T00:00:00.000Z');

afterEach(() => vi.restoreAllMocks());

async function run(args: string[], slotValue: unknown = slots) {
  const out = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  const read = vi.fn(async (path: string) => {
    if (path.endsWith('slots.json')) {
      if (slotValue instanceof Error) throw slotValue;
      return JSON.stringify(slotValue);
    }
    return JSON.stringify(resources);
  });
  const code = await cmdFleetResources(args, { read, runsDir: '/synthetic', now });
  const stdout = String(out.mock.calls.at(-1)?.[0] ?? '');
  const stderr = String(err.mock.calls.at(-1)?.[0] ?? '');
  out.mockRestore();
  err.mockRestore();
  return { code, stdout, stderr, read };
}

describe('fleet resources lane selection', () => {
  it('selects the exact raw key before public formatting, independently of unseen lanes', async () => {
    for (const args of [['--lane', 'healthy', '--json'], ['--json', '--lane', 'healthy']]) {
      const result = await run(args);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        schema: 'fleet.resources.v1', readOnly: true, generatedAt: now().toISOString(),
        slots: 'healthy', resources: 'healthy', selection: { lane: 'healthy', matched: true },
        unseenLanes: [], lanes: [{ lane: 'healthy', target: 2, usedFrac: 0.25, status: 'ok' }],
      });
      expect(JSON.parse(result.stdout).lanes).toHaveLength(1);
    }
  });

  it('distinguishes unseen, zero target and absent lanes', async () => {
    const unseen = await run(['--lane', 'unseen', '--json']);
    expect(unseen.code).toBe(1);
    expect(JSON.parse(unseen.stdout)).toMatchObject({ selection: { lane: 'unseen', matched: true }, unseenLanes: ['unseen'] });
    const zero = await run(['--lane', 'zero', '--json']);
    expect(zero.code).toBe(0);
    expect(JSON.parse(zero.stdout)).toMatchObject({ selection: { lane: 'zero', matched: true }, lanes: [{ target: 0, status: 'ok' }] });
    const missing = await run(['--lane', 'absent', '--json']);
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.stdout)).toMatchObject({ selection: { lane: 'absent', matched: false }, lanes: [], unseenLanes: [] });
    expect((await run(['--lane', 'absent'])).stdout).toContain('unknown lane: absent');
  });

  it.each(['ENOENT', 'EACCES'])('does not fabricate a lane when slots fail with %s', async code => {
    const error = Object.assign(new Error('synthetic'), { code });
    const result = await run(['--json', '--lane', 'healthy'], error);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ slots: code === 'ENOENT' ? 'missing' : 'unreadable', selection: { lane: 'healthy', matched: false }, lanes: [], unseenLanes: [] });
  });

  it.each([
    ['--lane'], ['--lane', '--json'], ['--lane', 'bad/name', '--json'],
    ['--lane', 'a'.repeat(81)], ['--lane', 'healthy', '--lane', 'zero', '--json'],
    ['--lane', 'healthy', '--help', '--json'], ['--help', '--lane', 'healthy'],
  ])('rejects invalid arguments before reads (#%#): %j', async (...args) => {
    const result = await run(args);
    expect(result.code).toBe(2);
    expect(result.read).not.toHaveBeenCalled();
    if (args.includes('--json')) expect(JSON.parse(result.stdout)).toMatchObject({ schema: 'fleet.resources.v1', readOnly: true, error: expect.any(String) });
  });

  it('preserves unselected JSON and text output', async () => {
    const json = await run(['--json']);
    expect(json.code).toBe(1);
    const view = JSON.parse(json.stdout);
    expect(view).not.toHaveProperty('selection');
    expect(view.lanes).toHaveLength(4);
    expect(view.unseenLanes).toEqual(['unseen']);
    const text = await run([]);
    expect(text.code).toBe(1);
    expect(text.stdout).toContain('healthy: ok; target=2; used_frac=0.25; reset=unknown');
    expect(text.stdout).toContain('unseen: unseen; target=1; used_frac=unknown; reset=unknown');
  });
});
