import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { routeMoves, readRouteMoves } from '../src/core/fleet/route-moves.js';
import { cmdFleetRouteMoves } from '../src/cli/fleet-route-moves.js';

const stamp = (date: Date) => {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};
const now = new Date(2026, 5, 1, 12).getTime();
const row = (time: number, body: string) => `${stamp(new Date(time))} ${body}`;

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
describe('fleet route moves', () => {
  it('counts moves and refusals within the window and orders the latest ten moves', () => {
    const lines = Array.from({ length: 12 }, (_, i) => row(now - i * 1000, `ROUTE job${i} a -> b (tier mid)`));
    lines.push(row(now - 6 * 3600000, 'ROUTE_REFUSED no a -> c (tier fast not accepted)'),
      row(now - 6 * 3600000 - 1000, 'ROUTE old a -> b (tier mid)'),
      row(now + 1000, 'ROUTE future a -> b (tier mid)'),
      row(now, 'ROUTE broken a -> b (tier mid not accepted)'));
    const report = routeMoves(lines.join('\n'), 6, now);
    expect(report.moves).toBe(12); expect(report.refused).toBe(1);
    expect(report.pairs).toEqual([{ from: 'a', to: 'b', moves: 12, refused: 0 }, { from: 'a', to: 'c', moves: 0, refused: 1 }]);
    expect(report.tiers).toEqual([{ tier: 'fast', moves: 0, refused: 1 }, { tier: 'mid', moves: 12, refused: 0 }]);
    expect(report.latest.map(e => e.id)).toEqual(Array.from({ length: 10 }, (_, i) => `job${i}`));
    expect(routeMoves(lines.join('\n'), 0.001, now).moves).toBe(4);
  });
  it('streams the log into the same fold, including a final line without a newline', async () => {
    const root = await mkdtemp(join(tmpdir(), 'route-moves-stream-'));
    try {
      const text = [row(now - 1000, 'ROUTE job a -> b (tier work)'),
        'not a route line',
        row(now - 2000, 'ROUTE_REFUSED job c -> d (tier fast not accepted)')].join('\n');
      const path = join(root, 'dispatch-events.log');
      await writeFile(path, `${text}\n${row(now - 3000, 'ROUTE job e -> f (tier mid)')}`);
      const streamed = await readRouteMoves(path, 6, now);
      expect(streamed).toEqual(routeMoves(`${text}\n${row(now - 3000, 'ROUTE job e -> f (tier mid)')}\n`, 6, now));
      expect(streamed.moves).toBe(2); expect(streamed.refused).toBe(1);
      await expect(readRouteMoves(join(root, 'missing.log'), 6, now)).rejects.toThrow();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it('reads the overridden root, supports JSON and validates arguments', async () => {
    const root = await mkdtemp(join(tmpdir(), 'route-moves-'));
    try {
      vi.stubEnv('ASHLR_RUNS_DIR', root);
      await writeFile(join(root, 'dispatch-events.log'), row(Date.now() - 1000, 'ROUTE job a -> b (tier work)'));
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(await cmdFleetRouteMoves(['--hours', '1', '--json'])).toBe(0);
      expect(JSON.parse(String(log.mock.calls[0]![0])).moves).toBe(1);
      // --hours=<N> is the inline spelling of the same flag; it reports the
      // identical window the separate form does.
      expect(await cmdFleetRouteMoves(['--hours=1', '--json'])).toBe(0);
      expect(JSON.parse(String(log.mock.calls[1]![0])).moves).toBe(1);
      expect(await cmdFleetRouteMoves([])).toBe(0);
      expect(String(log.mock.calls[2]![0])).toContain('a -> b: 1, 0');
      for (const args of [['--hours='], ['--hours=0'], ['--hours=abc'], ['--hours=1', '--hours=2'], ['--json=x']]) {
        expect(await cmdFleetRouteMoves(args)).toBe(2);
      }
      expect(await cmdFleetRouteMoves(['--hours', '0'])).toBe(2);
      expect(await cmdFleetRouteMoves(['--json', '--json'])).toBe(2);
      await rm(join(root, 'dispatch-events.log'));
      const stderrBefore = error.mock.calls.length;
      expect(await cmdFleetRouteMoves([])).toBe(2);
      // The report-unavailable verdict is report output: stdout, never stderr.
      expect(error.mock.calls.length).toBe(stderrBefore);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it('reports an unreadable journal as a schema\'d error, never empty --json stdout', async () => {
    const root = await mkdtemp(join(tmpdir(), 'route-moves-unreadable-'));
    try {
      vi.stubEnv('ASHLR_RUNS_DIR', root);
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      // Missing journal: the no-fleet verdict names the probed path and the fix.
      expect(await cmdFleetRouteMoves(['--json'])).toBe(2);
      const missing = JSON.parse(String(log.mock.calls[0]![0]));
      expect(missing).toMatchObject({ schema: 'fleet.route-moves.v1', readOnly: true });
      expect(missing.error).toContain(join(root, 'dispatch-events.log'));
      expect(missing.error).toContain('ASHLR_RUNS_DIR');
      // Text mode prints the same verdict line on stdout, like the sibling reports.
      expect(await cmdFleetRouteMoves([])).toBe(2);
      expect(String(log.mock.calls[1]![0])).toBe(missing.error);
      // A non-file at the journal path is unreadable, not missing.
      await mkdir(join(root, 'dispatch-events.log'));
      expect(await cmdFleetRouteMoves(['--json'])).toBe(2);
      const unreadable = JSON.parse(String(log.mock.calls[2]![0]));
      expect(unreadable).toMatchObject({ schema: 'fleet.route-moves.v1', readOnly: true });
      expect(unreadable.error).toContain('cannot be read');
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
