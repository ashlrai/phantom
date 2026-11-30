import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdQueueAutofill } from '../src/cli/queue-autofill.js';
import { readLiveLaneFacts } from '../src/core/fleet/live-lane-facts.js';
import type { BetsProposal } from '../src/core/fleet/bets-propose.js';
import { planAutofill, QUEUE_AUTOFILL_SCHEMA } from '../src/core/fleet/queue-autofill.js';
import { parseFollowUps, STEP_ZERO, SHIP_PARTIAL, type AutofillCandidate } from '../src/core/fleet/autofill-sources.js';
import { QueueStore } from '../src/core/queue/store.js';
import { readGeneratorYield } from '../src/core/queue/generator-yield.js';
import { runQueueAutofill } from '../src/core/fleet/autofill-run.js';

const bet = (n: number): BetsProposal => ({
  rank: n, id: `RQ-BET${n}`, repo: 'phantom', lane: 'claude', source: 'todo', size: 100, userFacing: false, score: 100 - n, verdict: 'new',
  goal: `Fix the plain thing number ${n}.`, acceptance: `Acceptance: thing ${n} works.`, evidence: { path: 'src/a.ts', line: n, area: 'core' }, suggestedDelta: null,
});
const proposed = (count: number, droppedGoals: string[] = []) => ({ proposals: Array.from({ length: count }, (_, i) => bet(i + 1)), droppedGoals });
const base = { lane: 'claude', running: 1, target: 8, existing: [] as { id: string; scope: string }[] };

describe('queue autofill plan', () => {
  it('drafts the gap for a starved lane', () => {
    const r = planAutofill({ ...base, min: 5, queued: 2, proposed: proposed(10) });
    expect(r.schema).toBe(QUEUE_AUTOFILL_SCHEMA);
    expect(r).toMatchObject({ lane: 'claude', running: 1, target: 8, queued: 2, applied: false });
    expect(r.drafted.map(d => d.id)).toEqual(['RQ-BET1', 'RQ-BET2', 'RQ-BET3']);
    expect(r.drafted[0]).toMatchObject({ repo: 'phantom', tier: 'work', acceptance: 'Acceptance: thing 1 works.' });
    expect(r.drafted[0]!.why).toContain('src/a.ts:1');
  });

  it('does not draft a gh-dependent job for a lane declared without gh, but does for one with gh or unknown', () => {
    const ghBet = { ...bet(1), goal: 'Triage the open PRs and run gh pr merge on the green ones.' };
    const plain = bet(2);
    const input = { min: 5, queued: 0, existing: [] as { id: string; scope: string }[], proposed: { proposals: [ghBet, plain], droppedGoals: [] as string[] } };
    const claude = planAutofill({ ...base, ...input, lane: 'claude' });
    expect(claude.drafted.map(d => d.id)).toEqual(['RQ-BET2']);
    expect(claude.skipped).toEqual([{ goal: expect.stringContaining('Triage the open PRs'), reason: 'Lane claude cannot use gh, and this job needs it.' }]);
    expect(planAutofill({ ...base, ...input, lane: 'codex-personal' }).drafted.map(d => d.id)).toEqual(['RQ-BET1', 'RQ-BET2']);
    // gemini declares nothing: unknown is not a refusal.
    expect(planAutofill({ ...base, ...input, lane: 'gemini' }).drafted.map(d => d.id)).toEqual(['RQ-BET1', 'RQ-BET2']);
    // A declared override wins over the built-in list.
    expect(planAutofill({ ...base, ...input, lane: 'claude', capabilities: { claude: { gh: true } } }).drafted).toHaveLength(2);
  });

  it('says the lane is full and drafts none', () => {
    const r = planAutofill({ ...base, min: 3, queued: 3, proposed: proposed(4) });
    expect(r.drafted).toEqual([]);
    expect(r.summary).toBe('Lane is full.');
  });

  it('skips every draft that already shipped or is already queued, with reasons', () => {
    const existing = [{ id: 'RQ-BET1', scope: 'old' }, { id: 'RQ-OTHER', scope: 'Fix the plain thing number 2.' }];
    const r = planAutofill({ ...base, min: 5, queued: 0, existing, proposed: proposed(2, ['Add the shipped thing.']) });
    expect(r.drafted).toEqual([]);
    expect(r.skipped.map(s => s.reason)).toEqual([
      'Already shipped: the bets check found it in this checkout.', 'Already queued as RQ-BET1.', 'Already queued as RQ-OTHER.',
    ]);
    expect(r.summary).toBe('Lane needs 5 more but no new bets were found.');
  });

  it('keeps an unknown queue depth unknown and drafts nothing', () => {
    const r = planAutofill({ ...base, min: 5, queued: null, running: null, target: null, proposed: proposed(3) });
    expect(r).toMatchObject({ queued: null, running: null, target: null, drafted: [] });
    expect(r.summary).toContain('unknown');
  });
  it('traces same-batch duplicates and already-completed targets by source', () => {
    const first = bet(1);
    const report = planAutofill({ ...base, min: 5, queued: 0, proposed: {
      proposals: [first, first, { ...first, id: 'RQ-COPY' }], droppedGoals: ['Already completed target'],
    } });
    expect(report.drafted.map(d => d.id)).toEqual(['RQ-BET1']);
    expect(report.trace).toEqual([
      { job: expect.any(String), src: 'autofill:bet', event: 'rejected', reason: 'already_completed' },
      { job: 'RQ-BET1', src: 'autofill:bet', event: 'drafted' },
      { job: 'RQ-BET1', src: 'autofill:bet', event: 'rejected', reason: 'duplicate' },
      { job: 'RQ-COPY', src: 'autofill:bet', event: 'rejected', reason: 'duplicate' },
    ]);
  });
});

describe('phm queue autofill', () => {
  let dir = '';
  let root = '';
  // A tiny checkout of its own: three open roadmap items with words no command or doc uses.
  const fixtureRoot = (): string => {
    const r = mkdtempSync(join(tmpdir(), 'autofill-root-'));
    mkdirSync(join(r, 'docs'));
    writeFileSync(join(r, 'package.json'), '{"name":"@ashlr/phantom"}');
    writeFileSync(join(r, 'docs', 'ROADMAP-FIXTURE.md'), '- [ ] quantum harmonizer for llama choirs\n- [ ] plasma kettle scheduler\n- [ ] cobalt walrus ledger\n');
    return r;
  };
  afterEach(() => { vi.restoreAllMocks(); if (dir) rmSync(dir, { recursive: true, force: true }); if (root) rmSync(root, { recursive: true, force: true }); dir = ''; root = ''; });
  const run = async (args: string[], queued: number | null) => {
    root = root || fixtureRoot();
    dir = dir || mkdtempSync(join(tmpdir(), 'autofill-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await cmdQueueAutofill([...args, '--dir', dir], { readLane: async () => ({ running: 1, target: 8, queued }), root, runsDir: dir });
    return { code, out: log.mock.calls.map(c => String(c[0])).join('\n') };
  };

  it('is a dry run by default and writes only with --apply', async () => {
    const dry = await run(['--lane', 'claude', '--min', '2', '--json'], 0);
    const report = JSON.parse(dry.out);
    expect(dry.code).toBe(0);
    expect(report).toMatchObject({ schema: QUEUE_AUTOFILL_SCHEMA, lane: 'claude', min: 2, queued: 0, applied: false });
    expect(report.drafted).toHaveLength(2);
    expect(report.drafted[0]).toMatchObject({ repo: 'phantom', tier: 'work' });
    expect((await new QueueStore(dir).read()).jobs).toHaveLength(0);
    expect(await readGeneratorYield(dir)).toMatchObject({ generationKnown: false });

    const applied = JSON.parse((await run(['--lane', 'claude', '--min', '2', '--apply', '--json'], 0)).out);
    expect(applied.applied).toBe(true);
    const jobs = (await new QueueStore(dir).read()).jobs;
    expect(jobs.map(j => j.id)).toEqual(applied.drafted.map((d: { id: string }) => d.id));
    expect(jobs.every(j => j.status === 'READY' && j.pool === 'claude')).toBe(true);

    // Run again with the same counts: the written bets are skipped as queued, new ones fill the gap.
    const again = JSON.parse((await run(['--lane', 'claude', '--min', '2', '--json'], 0)).out);
    expect(again.drafted.map((d: { id: string }) => d.id)).not.toContain(jobs[0]!.id);
    expect(again.skipped.some((s: { reason: string }) => s.reason.startsWith('Already queued'))).toBe(true);
  });

  it('prints "Lane is full." for a full lane', async () => {
    const r = await run(['--lane', 'claude', '--min', '2'], 2);
    expect(r.code).toBe(0);
    expect(r.out).toContain('Lane is full.');
  });

  it('rejects a missing lane', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdQueueAutofill([])).toBe(2);
  });
});

describe('live lane supply counts', () => {
  // The dispatcher's status.json `queued` counts ready.tsv rows by their lane
  // column; the market routes by the resolved hint (requirements or the
  // router-queue.md envelope), which can name another lane. Autofill's
  // "already queued" count must use the resolved count — the same one the
  // starved verdict reads — or a lane whose column rows all resolve
  // elsewhere reports "Lane is full." while genuinely starved.
  const idea = (n: number) => ({
    id: `empty-launches:lane-${n}`, signal: 'empty-launches', title: `Lane job ${n} ends empty`,
    evidence: {}, payoff: { score: 5, text: 'saves slots' }, task: `Fix lane job ${n}.`, why: 'w', lane: 'lane-a', status: 'proposed',
  } as const);
  const sources = {
    readIdeas: async () => [idea(1), idea(2), idea(3)],
    readFollowUps: async () => [],
    readStopped: async () => new Set<string>(),
  };

  async function fixture(extraReadyLine = ''): Promise<{ runsDir: string; root: string; dir: string }> {
    const runsDir = mkdtempSync(join(tmpdir(), 'autofill-runs-'));
    const queueDir = join(runsDir, 'queue');
    mkdirSync(queueDir, { recursive: true });
    const root = mkdtempSync(join(tmpdir(), 'autofill-root-'));
    writeFileSync(join(root, 'package.json'), '{"name":"@ashlr/phantom"}');
    const dir = mkdtempSync(join(tmpdir(), 'autofill-store-'));
    // ready.tsv's lane column says lane-a, but the router-queue.md envelope
    // resolves preferred_lane=lane-b — the market will route the row to lane-b.
    writeFileSync(join(queueDir, 'ready.tsv'),
      `RQ-FIX-A\tphantom\tlane-a\twork\tprompts/a.md\n${extraReadyLine}`);
    writeFileSync(join(queueDir, 'router-queue.md'),
      '- READY RQ-FIX-A (P1, pool=lane-b, tier=work, repo=phantom): do the bounded thing\n');
    // dispatchd's per-lane queued counts the raw lane column: lane-a shows 5.
    writeFileSync(join(queueDir, 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(),
      lanes: {
        'lane-a': { running: 0, target: 3, queued: 5 },
        'lane-b': { running: 0, target: 2, queued: 0 },
      },
    }));
    return { runsDir, root, dir };
  }

  const cleanup = (f: { runsDir: string; root: string; dir: string }) => {
    vi.unstubAllEnvs();
    for (const d of [f.runsDir, f.root, f.dir]) rmSync(d, { recursive: true, force: true });
  };

  it('counts READY rows by the market-resolved hint, not the dispatcher lane column', async () => {
    const f = await fixture();
    vi.stubEnv('ASHLR_RUNS_DIR', f.runsDir);
    try {
      const { lanes } = await readLiveLaneFacts(f.runsDir);
      expect(lanes.find(l => l.lane === 'lane-a')).toMatchObject({ running: 0, target: 3, queued: 0 });
      expect(lanes.find(l => l.lane === 'lane-b')).toMatchObject({ running: 0, target: 2, queued: 1 });

      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const codeA = await cmdQueueAutofill(['--lane', 'lane-a', '--min', '3', '--json', '--dir', f.dir],
        { root: f.root, runsDir: f.runsDir, sources });
      const reportA = JSON.parse(String(log.mock.calls.at(-1)![0]));
      expect(codeA).toBe(0);
      expect(reportA).toMatchObject({ lane: 'lane-a', queued: 0 });
      expect(reportA.drafted).toHaveLength(3);

      const codeB = await cmdQueueAutofill(['--lane', 'lane-b', '--min', '3', '--json', '--dir', f.dir],
        { root: f.root, runsDir: f.runsDir, sources });
      const reportB = JSON.parse(String(log.mock.calls.at(-1)![0]));
      expect(codeB).toBe(0);
      expect(reportB).toMatchObject({ lane: 'lane-b', queued: 1 });
      expect(reportB.drafted).toHaveLength(2);
    } finally { cleanup(f); }
  });

  it('keeps queued unknown, never the lane-column count, when the queue read is degraded', async () => {
    const f = await fixture('garbage row with spaces\n');
    vi.stubEnv('ASHLR_RUNS_DIR', f.runsDir);
    try {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const code = await cmdQueueAutofill(['--lane', 'lane-a', '--min', '3', '--json', '--dir', f.dir],
        { root: f.root, runsDir: f.runsDir, sources });
      const report = JSON.parse(String(log.mock.calls.at(-1)![0]));
      expect(code).toBe(0);
      expect(report.queued).toBeNull();
      expect(report.drafted).toEqual([]);
      expect(report.summary).toContain('unknown');
    } finally { cleanup(f); }
  });
});

describe('autofill source order', () => {
  const pick = (id: string, source: AutofillCandidate['source'], family = 'own*'): AutofillCandidate =>
    ({ id, repo: 'phantom', goal: `Do the ${id} thing.`, acceptance: 'Acceptance: done.', why: 'Because.', source, family });
  const plan = (over: Partial<Parameters<typeof planAutofill>[0]> = {}) =>
    planAutofill({ ...base, min: 6, queued: 0, proposed: proposed(2), ...over });

  it('takes ideas, then follow-ups, then bets, and says where each came from', () => {
    const r = plan({ first: [pick('RQ-IDEA1', 'idea'), pick('RQ-FOLLOWUP-2', 'follow-up')] });
    expect(r.drafted.map(d => [d.id, d.source])).toEqual([['RQ-IDEA1', 'idea'], ['RQ-FOLLOWUP-2', 'follow-up'], ['RQ-BET1', 'bet'], ['RQ-BET2', 'bet']]);
  });

  it('skips a candidate whose family is stopped', () => {
    const r = plan({ first: [pick('RQ-IDEA1', 'idea', 'dead*'), pick('RQ-IDEA2', 'idea', 'live*')], stoppedFamilies: new Set(['dead*']) });
    expect(r.drafted.map(d => d.id)).toEqual(['RQ-IDEA2', 'RQ-BET1', 'RQ-BET2']);
    expect(r.skipped.map(s => s.reason)).toContain('Family dead* is stopped: most of its jobs end empty.');
  });

  it('skips an idea that is already shipped or queued', () => {
    const r = plan({ first: [pick('RQ-IDEA1', 'idea')], shippedIdeas: ['Fix the slow lane.'], existing: [{ id: 'RQ-IDEA1', scope: 'x' }] });
    expect(r.drafted.map(d => d.id)).toEqual(['RQ-BET1', 'RQ-BET2']);
    expect(r.skipped.map(s => s.reason)).toEqual(['Already queued or shipped: the Ideas list says so.', 'Already queued as RQ-IDEA1.']);
  });

  it('starts every prompt with the Step-0 line and the ship-partial rule', () => {
    const r = plan({ first: [pick('RQ-IDEA1', 'idea'), pick('RQ-FOLLOWUP-2', 'follow-up')] });
    expect(r.drafted).toHaveLength(4);
    for (const d of r.drafted) {
      expect(d.prompt.startsWith(`${STEP_ZERO} ${SHIP_PARTIAL} `)).toBe(true);
      expect(d.prompt.endsWith(d.goal)).toBe(true);
    }
  });

  it('does not draft a prompt again once it is queued with the Step-0 prefix', () => {
    const first = plan();
    const existing = first.drafted.map(d => ({ id: `RQ-OTHER-${d.id}`, scope: d.prompt }));
    const again = plan({ existing });
    expect(again.drafted).toEqual([]);
  });

  it('reads Not built and Gaps notes from a log, inline or as bullets', () => {
    const log = 'done\nNot built: the nightly retry for stuck lanes\nGaps:\n- show unknown disk as unknown\n- none\nGaps: n/a\n';
    expect(parseFollowUps(log, 'RQ-X1').map(f => f.text)).toEqual(['the nightly retry for stuck lanes', 'show unknown disk as unknown']);
  });

  it('writes the Step-0 prompt and the source through the CLI with the seams', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'autofill-src-'));
    const root = mkdtempSync(join(tmpdir(), 'autofill-src-root-'));
    writeFileSync(join(root, 'package.json'), '{"name":"@ashlr/phantom"}');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const idea = { id: 'empty-launches:alpha', signal: 'empty-launches', title: 'Alpha jobs end empty', evidence: {}, payoff: { score: 5, text: 'saves slots' }, task: 'Cut the alpha job family.', why: 'w', lane: 'claude', status: 'proposed' } as const;
      const shipped = { ...idea, id: 'empty-launches:beta', title: 'Beta jobs end empty', status: 'shipped' } as const;
      const code = await cmdQueueAutofill(['--lane', 'claude', '--min', '2', '--apply', '--json', '--dir', dir], {
        readLane: async () => ({ running: 0, target: 4, queued: 0 }), root, runsDir: dir,
        sources: { readIdeas: async () => [idea, shipped], readFollowUps: async () => [{ text: 'build the quiet retry path', fromJob: 'RQ-ZED1' }], readStopped: async () => new Set<string>() },
      });
      const report = JSON.parse(String(log.mock.calls[0]![0]));
      expect(code).toBe(0);
      expect(report.schema).toBe(QUEUE_AUTOFILL_SCHEMA);
      expect(report.drafted.map((d: { source: string }) => d.source)).toEqual(['idea', 'follow-up']);
      expect(report.skipped[0].reason).toContain('Already queued or shipped');
      const jobs = (await new QueueStore(dir).read()).jobs;
      expect(jobs.every(j => j.scope.startsWith(STEP_ZERO))).toBe(true);
      expect((await readGeneratorYield(dir)).generators).toMatchObject([
        { generator: 'autofill:follow-up', drafted: 1, rejected: 0, launched: 0, prs: 0 },
        { generator: 'autofill:idea', drafted: 1, rejected: 1, launched: 0, prs: 0 },
      ]);
      const capped = join(dir, 'capped');
      await runQueueAutofill({ lane: 'claude', counts: { running: 0, target: 4, queued: 0 }, min: 2, limit: 0,
        apply: true, root, dir: capped, runsDir: capped, entries: [], readIdeas: async () => [idea],
        readFollowUps: async () => [], readStopped: async () => new Set() });
      expect((await readGeneratorYield(capped)).generators).toMatchObject([
        { generator: 'autofill:idea', drafted: 0, rejected: 1, rejections: { hourly_cap: 1 } },
      ]);
    } finally { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); }
  });
});
