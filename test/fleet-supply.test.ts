import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetSupply, fleetSupply, formatSupply } from '../src/cli/fleet-supply.js';
import { CONTRIBUTOR_GUIDE, CONTRIBUTOR_NODE_JOIN_COMMAND, CONTRIBUTOR_READINESS_COMMAND, CONTRIBUTOR_REPO, CONTRIBUTOR_REPO_URL, CONTRIBUTOR_WORK_COMMAND } from '../src/core/drive/nodes/contributor.js';

const now = Date.parse('2026-11-02T12:30:00Z');
const hoursAgo = (h: number) => new Date(now - h * 3600_000).toISOString();
const row = (job: string, event: string, h = 1, extra = {}) => JSON.stringify({ job, event, ts: hoursAgo(h), ...extra });
const reader = (lines: string[]) => async () => lines.join('\n');
const logs = () => vi.spyOn(console, 'log').mockImplementation(() => {});

afterEach(() => vi.restoreAllMocks());

describe('fleetSupply', () => {
  it('counts each kind per batch and hour', async () => {
    const r = await fleetSupply(reader([
      row('RQ-X-FILL01', 'launch', 1), row('RQ-X-FILL02', 'launch', 1), row('RQ-X-FILL03', 'launch', 3),
      row('RQ-X-FILL01', 'skipped_empty', 1), row('RQ-X-FILL02', 'precheck_skip', 3),
      row('RQ-X-FILL01', 'publish', 1, { url: 'https://github.com/o/r/pull/1', class: 'work' }),
      row('RQ-X-FILL01', 'publish', 1, { url: 'https://github.com/o/r/pull/2' }),
      row('RQ-X-FILL01', 'outcome', 0.2, { state: 'MERGED' }),
      row('RQ-X-FILL01', 'outcome', 1, { state: 'CLOSED' }),
      row('RQ-X-FILL01', 'finish', 1),
      row('RQ-Y-OTHER01', 'launch', 1),
    ]), now);
    expect(r.known).toBe(true);
    const batches = r.batches as Exclude<typeof r.batches, 'unknown'>;
    expect(batches.map(b => b.batch)).toEqual(['RQ-X-FILL', 'RQ-Y-OTHER']);
    // Both publish rows claim a PR — the class-less one is still a publish
    // claim now that the count keys on the publish event plus a PR link
    // rather than the reaper's class stamp.
    expect(batches[0]!.total).toEqual({ launch: 3, skipped_empty: 1, precheck_skip: 1, pr_opened: 2, merged: 1 });
    expect(batches[0]!.hours.map(h => h.hour)).toEqual(['2026-11-02T09:00:00.000Z', '2026-11-02T11:00:00.000Z', '2026-11-02T12:00:00.000Z']);
    expect(batches[0]!.hours[1]).toMatchObject({ launch: 2, skipped_empty: 1, pr_opened: 2, merged: 0 });
  });

  it('counts reconciler, PUBLISHED and dialect-spelled rows the narrow parse missed', async () => {
    const r = await fleetSupply(reader([
      // metrics-outcomes reconciler row: keeps the publish event spelling,
      // swaps outcome to MERGED, links via prUrl, keyed by jobId.
      JSON.stringify({ jobId: 'RQ-X-FILL01', event: 'publish', prUrl: 'https://github.com/o/r/pull/9', outcome: 'MERGED', ts: hoursAgo(1), source: 'metrics-outcomes-reconciler' }),
      // Eventless reconciler row on the status dialect with a timestamp alias.
      JSON.stringify({ job: 'RQ-X-FILL02', prUrl: 'https://github.com/o/r/pull/10', status: 'MERGED', timestamp: hoursAgo(2) }),
      // A PUBLISHED outcome row is itself the publish claim (pr link field, no class stamp).
      JSON.stringify({ jobId: 'RQ-X-FILL03', outcome: 'PUBLISHED', pr: 'https://github.com/o/r/pull/11', at: hoursAgo(1) }),
      // Bare merged event under the type/kind dialect.
      JSON.stringify({ job: 'RQ-X-FILL04', type: 'merged', time: hoursAgo(1) }),
      // A resolved outcome row carrying url+class is merge evidence, never a fresh open.
      JSON.stringify({ job: 'RQ-X-FILL05', event: 'outcome', state: 'MERGED', url: 'https://github.com/o/r/pull/13', class: 'work', ts: hoursAgo(1) }),
      // CLOSED and OPEN outcomes open nothing and merge nothing here.
      JSON.stringify({ job: 'RQ-X-FILL06', event: 'outcome', state: 'CLOSED', url: 'https://github.com/o/r/pull/14', class: 'work', ts: hoursAgo(1) }),
      JSON.stringify({ job: 'RQ-X-FILL07', event: 'outcome', state: 'OPEN', url: 'https://github.com/o/r/pull/15', ts: hoursAgo(1) }),
    ]), now);
    const batches = r.batches as Exclude<typeof r.batches, 'unknown'>;
    expect(batches).toHaveLength(1);
    expect(batches[0]!.batch).toBe('RQ-X-FILL');
    expect(batches[0]!.total).toEqual({ launch: 0, skipped_empty: 0, precheck_skip: 0, pr_opened: 1, merged: 4 });
  });

  it('ignores old, future, undated, malformed and non-object rows', async () => {
    const r = await fleetSupply(reader([
      row('RQ-X-A01', 'launch', 25), row('RQ-X-A02', 'launch', -1), JSON.stringify({ job: 'RQ-X-A03', event: 'launch' }),
      'not json', '[]', 'null', '', JSON.stringify({ event: 'launch', ts: hoursAgo(1) }),
    ]), now);
    expect(r).toMatchObject({ known: true, batches: [] });
  });

  it('reports unknown, never zero, when the file cannot be read', async () => {
    for (const read of [async () => null, async () => { throw new Error('EACCES'); }]) {
      const r = await fleetSupply(read, now);
      expect(r).toMatchObject({ known: false, batches: 'unknown' });
      // The unknown verdict stays honest — and names the --contributor mode
      // that lists pickable work on a machine with no fleet to report, in
      // text and in the workDiscovery field a --json consumer reads.
      expect(formatSupply(r)).toBe('Supply: unknown (metrics unreadable). For open starter work an outside contributor can pick up, run `phm fleet supply --contributor`');
      expect(r.workDiscovery).toBe(CONTRIBUTOR_WORK_COMMAND);
      // The rest of the contributor pointer set rides the same fleetless
      // verdict — the same fields the contributor plan, verb answers and
      // --contributor report carry — so a --json consumer that lands here
      // gets the complete runnable pointer set, not only the work command.
      expect(r.repo).toBe(CONTRIBUTOR_REPO);
      expect(r.repoUrl).toBe(CONTRIBUTOR_REPO_URL);
      expect(r.readiness).toBe(CONTRIBUTOR_READINESS_COMMAND);
      expect(r.nodeJoin).toBe(CONTRIBUTOR_NODE_JOIN_COMMAND);
      expect(r.guide).toBe(CONTRIBUTOR_GUIDE);
      expect(r.guideUrl).toBe(`${CONTRIBUTOR_REPO_URL}/blob/master/${CONTRIBUTOR_GUIDE}`);
      // The unknown verdict stays honest — names the report like every
      // sibling metrics report and points at the --contributor mode that
      // lists pickable work on a machine with no fleet to report.
      expect(formatSupply(r)).toBe('Supply: unknown (metrics unreadable). For open starter work an outside contributor can pick up, run `phm fleet supply --contributor`');
    }
  });

  it('carries no contributor pointer set when the metrics read succeeds', async () => {
    const r = await fleetSupply(reader([row('RQ-X-A01', 'launch')]), now);
    expect(r.known).toBe(true);
    expect(r.workDiscovery).toBeUndefined();
    expect(r.repo).toBeUndefined();
    expect(r.repoUrl).toBeUndefined();
    expect(r.readiness).toBeUndefined();
    expect(r.nodeJoin).toBeUndefined();
    expect(r.guide).toBeUndefined();
    expect(r.guideUrl).toBeUndefined();
  });
});

describe('formatSupply', () => {
  it('prints one plain line per batch', async () => {
    const r = await fleetSupply(reader([row('RQ-X-A01', 'launch'), row('RQ-X-B01', 'skipped_empty'), row('RQ-X-B02', 'skipped_empty')]), now);
    expect(formatSupply(r).split('\n')).toEqual([
      'RQ-X-A: 1 launched, 0 skipped empty, 0 precheck skipped, 0 PRs opened, 0 merged',
      'RQ-X-B: 0 launched, 2 skipped empty, 0 precheck skipped, 0 PRs opened, 0 merged',
    ]);
  });

  it('says so when a readable file has nothing in the window', async () => {
    expect(formatSupply(await fleetSupply(reader([]), now))).toBe('Supply: no batch activity in the last 24 hours');
  });
});

describe('cmdFleetSupply', () => {
  it('prints json and exits 0', async () => {
    const log = logs();
    expect(await cmdFleetSupply(['--json'], reader([row('RQ-X-A01', 'launch')]), now)).toBe(0);
    expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({ schema: 'fleet.supply.v1', readOnly: true, known: true, window_hours: 24 });
  });

  it('prints unknown for an unread file in json and text', async () => {
    const log = logs();
    await cmdFleetSupply(['--json'], async () => null, now);
    expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({ readOnly: true, known: false, batches: 'unknown', workDiscovery: CONTRIBUTOR_WORK_COMMAND,
      repo: CONTRIBUTOR_REPO, repoUrl: CONTRIBUTOR_REPO_URL, readiness: CONTRIBUTOR_READINESS_COMMAND,
      nodeJoin: CONTRIBUTOR_NODE_JOIN_COMMAND, guide: CONTRIBUTOR_GUIDE,
      guideUrl: `${CONTRIBUTOR_REPO_URL}/blob/master/${CONTRIBUTOR_GUIDE}` });
    await cmdFleetSupply([], async () => null, now);
    expect(log.mock.calls[1]![0]).toBe('Supply: unknown (metrics unreadable). For open starter work an outside contributor can pick up, run `phm fleet supply --contributor`');
  });

  it('prints help and rejects bad arguments with 2', async () => {
    const log = logs();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdFleetSupply(['--help'])).toBe(0);
    expect(log.mock.calls[0]![0]).toContain('Usage: ashlr fleet supply');
    // --help/-h print usage wherever they appear — the same contract the
    // work mode and the node/org/nodes verbs keep — so a --json consumer
    // that appends --help gets help, never a usage error.
    for (const helpArgs of [['--json', '--help'], ['--help', '--json'], ['-h', '--json'], ['--help', '--bogus']]) {
      log.mockClear();
      expect(await cmdFleetSupply(helpArgs, reader([]), now)).toBe(0);
      expect(log.mock.calls[0]![0]).toContain('Usage: ashlr fleet supply');
    }
    // A valued spelling is not the help flag: --help=x stays an argument
    // error like every other unknown token.
    expect(await cmdFleetSupply(['--help=x'], reader([]), now)).toBe(2);
    // Both modes are named: the batch report, the --lane/--n queue
    // suggestion and the --contributor open-work listing.
    expect(log.mock.calls[0]![0]).toContain('--lane <lane> --n <N>');
    expect(log.mock.calls[0]![0]).toContain('--contributor');
    expect(await cmdFleetSupply(['--bogus'], reader([]), now)).toBe(2);
    expect(err.mock.calls.at(-1)![0]).toContain('--lane <lane> --n <N>');
    for (const bad of [['--json', '--json'], ['x']]) expect(await cmdFleetSupply(bad, reader([]), now)).toBe(2);
    expect(err).toHaveBeenCalled();
  });

  it('routes --flag=value spellings to the work mode', async () => {
    // Each of these fails the work parser's own validation before any source
    // read, so reaching the work usage — never the batch usage — proves the
    // '=' forms delegated exactly like the space forms do.
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const args of [
      ['--lane=codex-personal', '--n=0'],
      ['--lane=codex-personal', '--n='],
      ['--n=5'],
      ['--lane', 'codex-personal', '--n=abc'],
    ]) {
      expect(await cmdFleetSupply(args, reader([]), now)).toBe(2);
    }
    for (const call of err.mock.calls) expect(call[0]).toContain('phm fleet supply --lane <lane>');
  });

  it('routes --contributor spellings to the contributor work mode', async () => {
    // Each fails the work parser's own validation before any source read, so
    // reaching the work usage — which now names --contributor — proves the
    // spellings delegated like the --lane/--n forms do.
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const args of [
      ['--contributor=x'],
      ['--contributor', '--bogus'],
      ['--contributor', '--lane', 'codex'],
    ]) {
      expect(await cmdFleetSupply(args, reader([]), now)).toBe(2);
    }
    for (const call of err.mock.calls) expect(call[0]).toContain('phm fleet supply --contributor');
  });

  it('routes an orphaned --skip to the work mode that names its mode', async () => {
    // --skip pages only the --contributor ranked list; alone it must reach
    // the work parser's own "--skip needs --contributor" refusal rather than
    // the batch report's generic argument error — the same delegation the
    // --lane/--n/--contributor spellings already get.
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = logs();
    try {
      for (const args of [['--skip', '2'], ['--skip=2']]) {
        err.mockClear();
        expect(await cmdFleetSupply(args, reader([]), now)).toBe(2);
        // The work parser's own refusal names what --skip pages — the batch
        // report's "invalid fleet supply arguments" would prove no delegation.
        expect(err.mock.calls[0]![0]).toContain('--skip pages the --contributor');
        expect(err.mock.calls[0]![0]).not.toContain('invalid fleet supply arguments');
      }
      log.mockClear(); err.mockClear();
      expect(await cmdFleetSupply(['--skip', '2', '--json'], reader([]), now)).toBe(2);
      const out = JSON.parse(log.mock.calls[0]![0]);
      expect(out.error.message).toContain('--skip pages the --contributor');
      expect(err).not.toHaveBeenCalled();
    } finally { err.mockRestore(); log.mockRestore(); }
  });

  it('routes an orphaned --good-first to the work mode that names its mode', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = logs();
    try {
      for (const args of [['--good-first'], ['--good-first=x']]) {
        err.mockClear();
        expect(await cmdFleetSupply(args, reader([]), now)).toBe(2);
        expect(err.mock.calls[0]![0]).toContain('phm fleet supply --lane <lane>');
        expect(err.mock.calls[0]![0]).not.toContain('invalid fleet supply arguments');
      }
      err.mockClear();
      expect(await cmdFleetSupply(['--good-first'], reader([]), now)).toBe(2);
      expect(err.mock.calls[0]![0]).toContain('--good-first limits the --contributor');
    } finally { err.mockRestore(); log.mockRestore(); }
  });

  it('answers --json argument failures with the typed usage envelope', async () => {
    // A --json consumer must never parse prose on stderr for the usage
    // verdict: the same {schemaVersion, command, readOnly, error:{code,
    // message,fix}} envelope the work mode and the node/org/fleet-usage
    // verbs print, on stdout, with stderr left silent. The report only
    // reads, so the envelope carries the same readOnly marker.
    const log = logs();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const bad of [['--json', '--bogus'], ['--bogus', '--json'], ['--json', '--json'], ['x', '--json'], ['--json', 'x']]) {
        log.mockClear(); err.mockClear();
        expect(await cmdFleetSupply(bad, reader([]), now)).toBe(2);
        const out = JSON.parse(log.mock.calls[0]![0]);
        expect(out).toMatchObject({ schemaVersion: 1, command: 'supply', readOnly: true,
          error: { code: 'usage', message: expect.stringContaining('fleet supply'), fix: 'Run: phm fleet supply --help' } });
        expect(err).not.toHaveBeenCalled();
      }
      // Text mode is unchanged: the refusal still prints prose on stderr and
      // nothing on stdout.
      log.mockClear(); err.mockClear();
      expect(await cmdFleetSupply(['--bogus'], reader([]), now)).toBe(2);
      expect(log).not.toHaveBeenCalled();
      expect(err.mock.calls[0]![0]).toContain('invalid fleet supply arguments');
    } finally { err.mockRestore(); }
  });
});

it('counts merges from metrics-outcomes reconciler rows without counting them as fresh opens', async () => {
  const r = await fleetSupply(reader([
    row('RQ-X-FILL01', 'launch', 1),
    JSON.stringify({ outcome: 'MERGED', jobId: 'RQ-X-FILL01', prUrl: 'https://github.com/o/r/pull/9', source: 'metrics-outcomes-reconciler', ts: hoursAgo(0.5) }),
    JSON.stringify({ event: 'publish', job: 'RQ-X-FILL02', url: 'https://github.com/o/r/pull/10', class: 'pr', outcome: 'MERGED', source: 'metrics-outcomes-reconciler', ts: hoursAgo(0.5) }),
  ]), now);
  const batches = r.batches as Exclude<typeof r.batches, 'unknown'>;
  expect(batches).toHaveLength(1);
  expect(batches[0]!.total).toEqual({ launch: 1, skipped_empty: 0, precheck_skip: 0, pr_opened: 0, merged: 2 });
});

it('prefers reconciler verdicts over copied publish state, keeps per-row counts, and treats bare publish claims as opens', async () => {
  const r = await fleetSupply(reader([
    // Reconciler MERGED beats copied state: PUBLISHED (counts as merged, not pr_opened; repeated rows retain per-row counts).
    JSON.stringify({ event: 'publish', jobId: 'RQ-X-FILL01', prUrl: 'https://github.com/o/r/pull/20', state: 'PUBLISHED', outcome: 'MERGED', source: 'metrics-outcomes-reconciler', ts: hoursAgo(0.5) }),
    JSON.stringify({ event: 'publish', jobId: 'RQ-X-FILL01', prUrl: 'https://github.com/o/r/pull/20', state: 'PUBLISHED', outcome: 'MERGED', source: 'metrics-outcomes-reconciler', ts: hoursAgo(0.4) }),
    // Reconciler CLOSED beats copied state: MERGED (neither merged nor pr_opened).
    JSON.stringify({ event: 'publish', jobId: 'RQ-X-FILL02', prUrl: 'https://github.com/o/r/pull/21', state: 'MERGED', status: 'CLOSED', source: 'metrics-outcomes-reconciler', ts: hoursAgo(0.5) }),
    // Plain publish claim without reconciler source does not establish a merge; with a PR link it is a publish claim (pr_opened).
    JSON.stringify({ event: 'publish', job: 'RQ-X-FILL03', url: 'https://github.com/o/r/pull/22', outcome: 'MERGED', ts: hoursAgo(0.5) }),
  ]), now);
  const batches = r.batches as Exclude<typeof r.batches, 'unknown'>;
  expect(batches).toHaveLength(1);
  expect(batches[0]!.total).toEqual({ launch: 0, skipped_empty: 0, precheck_skip: 0, pr_opened: 1, merged: 2 });
});
