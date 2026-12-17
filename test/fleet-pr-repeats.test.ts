import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetPrRepeats, fleetPrRepeats } from '../src/cli/fleet-pr-repeats.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const URL_A = 'https://github.com/ashlrai/phantom/pull/1';
const URL_B = 'https://github.com/ashlrai/phantom/pull/2';
const row = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({ class: 'pr', job: 'RQ-A', url: URL_A, ts: '2026-12-16T11:00:00Z', ...over });
const lines = (...rows: string[]): string => rows.join('\n') + '\n';
const printed = (log: ReturnType<typeof vi.spyOn>): string => log.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');

afterEach(() => vi.restoreAllMocks());

describe('fleetPrRepeats', () => {
  it('reports a (job, url) pair only once it has been seen more than twice', () => {
    const twice = fleetPrRepeats(lines(row(), row()), NOW, 6);
    expect(twice.repeats).toEqual([]);
    const thrice = fleetPrRepeats(lines(row(), row(), row()), NOW, 6);
    expect(thrice).toEqual({
      schema: 'fleet.pr-repeats.v1', window_hours: 6, known: true,
      repeats: [{ job: 'RQ-A', url: URL_A, count: 3 }],
    });
  });

  it('keeps the same url under different jobs apart and sorts by count then url', () => {
    const report = fleetPrRepeats(lines(
      row({ job: 'RQ-A', url: URL_B }), row({ job: 'RQ-A', url: URL_B }), row({ job: 'RQ-A', url: URL_B }),
      row({ job: 'RQ-B', url: URL_A }), row({ job: 'RQ-B', url: URL_A }), row({ job: 'RQ-B', url: URL_A }),
      row({ job: 'RQ-C', url: URL_A }), row({ job: 'RQ-C', url: URL_A }),
      ...Array.from({ length: 4 }, () => row({ job: 'RQ-D', url: URL_A })),
    ), NOW, 6);
    expect(report.repeats.map(r => [r.job, r.count])).toEqual([['RQ-D', 4], ['RQ-B', 3], ['RQ-A', 3]]);
  });

  it('ignores rows outside the window, in the future, non-pr, or missing a job, url or valid time', () => {
    const three = (over: Record<string, unknown>) => [row(over), row(over), row(over)];
    const report = fleetPrRepeats(lines(
      ...three({ ts: '2026-12-16T05:59:00Z' }), // older than 6 h
      ...three({ ts: '2026-12-16T12:00:01Z' }), // after now
      ...three({ ts: 'not a time' }),
      ...three({ class: 'issue' }),
      ...three({ url: '  ' }),
      ...three({ job: '' }),
    ), NOW, 6);
    expect(report.repeats).toEqual([]);
  });

  it('accepts the alternate field names, tolerates junk lines and CRLF', () => {
    const alt = JSON.stringify({ class: 'pr', job_id: 'RQ-ALT', pr_url: URL_A, ts: '2026-12-16T11:30:00Z' });
    const text = ['not json', '[1,2]', 'null', alt, alt, alt].join('\r\n');
    expect(fleetPrRepeats(text, NOW, 6).repeats).toEqual([{ job: 'RQ-ALT', url: URL_A, count: 3 }]);
  });

  it('widens with --hours: an older burst appears only in a long enough window', () => {
    const old = row({ ts: '2026-12-16T00:00:00Z' });
    expect(fleetPrRepeats(lines(old, old, old), NOW, 6).repeats).toEqual([]);
    expect(fleetPrRepeats(lines(old, old, old), NOW, 24).repeats).toHaveLength(1);
  });

  it('distinguishes an empty log (nothing known) from a log with rows but no repeats', () => {
    expect(fleetPrRepeats('', NOW, 6).known).toBe(false);
    expect(fleetPrRepeats('\n  \n', NOW, 6).known).toBe(false);
    expect(fleetPrRepeats(lines(row()), NOW, 6).known).toBe(true);
  });
});

describe('fleet pr-repeats command', () => {
  const run = (args: string[], data: string | null) => cmdFleetPrRepeats(args, async () => data, NOW);

  it('is registered for dispatch', () => {
    expect(FLEET_SUBCOMMAND_LOADERS['pr-repeats']).toBeDefined();
  });

  it('prints one parseable JSON report and exits 0', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await run(['--hours', '12'], lines(row(), row(), row()))).toBe(0);
    expect(JSON.parse(printed(log))).toMatchObject({ window_hours: 12, known: true, repeats: [{ count: 3 }] });
    log.mockClear();
    expect(await run(['--json'], lines(row()))).toBe(0);
    expect(JSON.parse(printed(log))).toMatchObject({ window_hours: 6, known: true, repeats: [] });
  });

  it('reports known:false when the jobs log is unreadable, whether the reader returns null or throws', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await run([], null)).toBe(0);
    expect(JSON.parse(printed(log))).toMatchObject({ known: false, repeats: [] });
    log.mockClear();
    expect(await cmdFleetPrRepeats([], async () => { throw new Error('EACCES'); }, NOW)).toBe(0);
    expect(JSON.parse(printed(log))).toMatchObject({ known: false, repeats: [] });
  });

  it('never prints a secret-shaped value that reached a job id or url', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const secretUrl = 'https://example.com/pull/9?token=ghp_' + 'a'.repeat(36);
    const leaky = row({ url: secretUrl });
    await run([], lines(leaky, leaky, leaky));
    expect(printed(log)).not.toContain('ghp_' + 'a'.repeat(36));
  });

  it.each([
    [['--hours']], [['--hours', '0']], [['--hours', '-3']], [['--hours', '1.5']], [['--hours', 'x']],
    [['--hours', '--json']], [['--json', '--json']], [['--hours', '2', '--hours', '3']], [['--bogus']], [['extra']],
  ])('rejects bad arguments %j with exit 2 and usage on stderr', async (args) => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await run(args, '')).toBe(2);
    expect(String(err.mock.calls[0]?.[0])).toContain('Usage: ashlr fleet pr-repeats');
    expect(log).not.toHaveBeenCalled();
  });

  it('prints usage for --help without reading anything', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const read = vi.fn(async () => null);
    expect(await cmdFleetPrRepeats(['-h'], read, NOW)).toBe(0);
    expect(read).not.toHaveBeenCalled();
    expect(printed(log)).toContain('Usage: ashlr fleet pr-repeats');
  });
});
