import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { routeMoves, readRouteMoves, ROUTE_MOVES_TAIL_BYTES } from '../src/core/fleet/route-moves.js';
import { journalStartIso, localTimestamp } from '../src/core/fleet/runs-parked-queue.js';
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
  it('folds the managed supervisor\'s tight-arrow hysteresis grammar and tallies hold reasons', () => {
    // contrib/mac/dispatchd.py emits `ROUTE <job> <from>-><to>` on an accepted
    // pool change and `ROUTE_HOLD <job> <from>-><to> reason=<code>` while a
    // proposal stays refused — no tier on the line, so live events read
    // 'unknown' rather than a guessed bucket.
    const lines = [
      row(now - 5000, 'ROUTE jobA codex-personal->claude'),
      row(now - 4000, 'ROUTE_HOLD jobB claude->devin reason=minimum_residency'),
      row(now - 3000, 'ROUTE_HOLD jobC codex-personal->devin reason=move_cap'),
      row(now - 2000, 'LAUNCH jobD ashlrai/phantom claude work'),
      row(now - 1000, 'FLEET_REBALANCE jobE claude->codex-personal (shared market: resource_fit)'),
      row(now - 500, 'DEVIN_ROUTE jobF size -> devin'),
      row(now - 250, 'ROUTE_STATE_INVALID tick held'),
    ];
    const report = routeMoves(lines.join('\n'), 6, now);
    expect(report.moves).toBe(1);
    expect(report.refused).toBe(2);
    expect(report.pairs).toEqual([
      { from: 'claude', to: 'devin', moves: 0, refused: 1 },
      { from: 'codex-personal', to: 'claude', moves: 1, refused: 0 },
      { from: 'codex-personal', to: 'devin', moves: 0, refused: 1 },
    ]);
    expect(report.tiers).toEqual([{ tier: 'unknown', moves: 1, refused: 2 }]);
    expect(report.refusalReasons).toEqual([
      { reason: 'minimum_residency', refused: 1 },
      { reason: 'move_cap', refused: 1 },
    ]);
    expect(report.latest).toEqual([{ at: new Date(now - 5000).toISOString(), id: 'jobA', from: 'codex-personal', to: 'claude', tier: 'unknown', refused: false }]);
  });
  it('counts a held job\'s per-tick re-emissions as one refusal episode', () => {
    // The supervisor re-judges every ready row each tick: the same
    // ROUTE_HOLD line repeating is one continuous hold, not N refusals.
    // A different verdict — a move, a new target or a new reason — is a new
    // episode and counts again.
    const hold = 'ROUTE_HOLD jobB claude->devin reason=minimum_residency';
    const lines = [
      row(now - 9000, hold), row(now - 8000, hold), row(now - 7000, hold),
      row(now - 6000, 'ROUTE_HOLD jobB claude->devin reason=move_cap'),
      row(now - 5000, 'ROUTE_HOLD jobB claude->devin reason=move_cap'),
      row(now - 4000, 'ROUTE jobB claude->codex-personal'),
      row(now - 3000, hold),
      row(now - 2000, 'ROUTE_HOLD jobC claude->devin reason=minimum_residency'),
      row(now - 1000, 'ROUTE_HOLD jobC claude->devin reason=minimum_residency'),
    ];
    const report = routeMoves(lines.join('\n'), 6, now);
    expect(report.moves).toBe(1);
    // jobB: minimum_residency hold, then a move_cap hold (new reason), then
    // after the move the same minimum_residency hold is a new episode.
    // jobC: one held episode across two identical lines.
    expect(report.refused).toBe(4);
    expect(report.pairs).toEqual([
      { from: 'claude', to: 'codex-personal', moves: 1, refused: 0 },
      { from: 'claude', to: 'devin', moves: 0, refused: 4 },
    ]);
    expect(report.refusalReasons).toEqual([
      { reason: 'minimum_residency', refused: 3 },
      { reason: 'move_cap', refused: 1 },
    ]);
  });
  it('folds candidate and managed grammars in one journal without cross-talk', () => {
    const lines = [
      row(now - 3000, 'ROUTE jobA a -> b (tier mid)'),
      row(now - 2000, 'ROUTE jobB c->d'),
      row(now - 1000, 'ROUTE_REFUSED jobC e -> f (tier fast not accepted)'),
      row(now - 500, 'ROUTE_HOLD jobD g->h reason=launched'),
    ];
    const report = routeMoves(lines.join('\n'), 6, now);
    expect(report.moves).toBe(2);
    expect(report.refused).toBe(2);
    expect(report.tiers).toEqual([
      { tier: 'fast', moves: 0, refused: 1 },
      { tier: 'mid', moves: 1, refused: 0 },
      { tier: 'unknown', moves: 1, refused: 1 },
    ]);
    expect(report.refusalReasons).toEqual([{ reason: 'launched', refused: 1 }]);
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
  it('reports journalStart as the oldest timestamped line the fold saw, null when none', () => {
    const text = ['leading noise', '2020-05-05 05:05:05 old stamp', row(now - 1000, 'ROUTE job a -> b (tier work)')].join('\n');
    // The evidence floor is the first stamped line, even one outside the count window.
    expect(routeMoves(text, 6, now).journalStart).toBe(journalStartIso(text));
    expect(routeMoves(text, 6, now).journalStart).toBe(new Date(localTimestamp('2020-05-05 05:05:05').ms).toISOString());
    expect(routeMoves('no stamps at all', 6, now).journalStart).toBeNull();
  });
  it('reads only the bounded tail of a large journal and reports the retained floor', async () => {
    const root = await mkdtemp(join(tmpdir(), 'route-moves-tail-'));
    try {
      const path = join(root, 'dispatch-events.log');
      const head = row(now - 1000, 'ROUTE headjob a -> b (tier work)');
      const tail = row(now - 500, 'ROUTE tailjob c -> d (tier work)');
      // One giant unstamped filler line pushes the head event past the tail bound,
      // so only the newest bytes — ending at the tail event — are folded.
      const filler = 'x'.repeat(ROUTE_MOVES_TAIL_BYTES + 4096);
      await writeFile(path, `${head}\n${filler}\n${tail}\n`);
      const report = await readRouteMoves(path, 6, now);
      expect(report.moves).toBe(1);
      expect(report.pairs).toEqual([{ from: 'c', to: 'd', moves: 1, refused: 0 }]);
      expect(report.journalStart).toBe(journalStartIso(`${tail}\n`));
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
