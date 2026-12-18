import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetLaunchable } from '../src/cli/fleet-launchable.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { planLaunchable } from '../src/core/fleet/launchable.js';
import { readyAdmissionKey } from '../src/core/fleet/unfed-market.js';

let root: string;
let queue: string;
const original = process.env.ASHLR_RUNS_DIR;
let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'launchable-'));
  queue = join(root, 'queue');
  mkdirSync(queue);
  process.env.ASHLR_RUNS_DIR = root;
  log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  if (original === undefined) delete process.env.ASHLR_RUNS_DIR;
  else process.env.ASHLR_RUNS_DIR = original;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});
const status = (lanes: unknown, tick: Record<string, unknown> = {}) => writeFileSync(join(queue, 'status.json'), JSON.stringify({
  schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(), ...tick, lanes,
}));
// Dispatcher dialect: job, repo, lane, tier, prompt[, requirements].
const row = (id: string, lane: string, prompt: string) => [id, 'repo', lane, 'work', prompt].join('\t');
// slots.json advertising each named lane as a fully-capable work lane, so
// the market replay measures supply instead of falling back to the
// prompt-filtered hint approximation — which launchableExitCode now
// reports as an unknown verdict (exit 2), never a measured 0 or 1.
const marketSlots = (...lanes: string[]) => writeFileSync(join(queue, 'slots.json'), JSON.stringify(
  Object.fromEntries(lanes.map(lane => [lane, { tiers: ['fast', 'mid', 'work', 'frontier'], cost_class: 'included' }]))));
const report = () => JSON.parse(String(log.mock.calls.at(-1)?.[0]));

describe('fleet launchable', () => {
  it('proposes only tier- and security-compatible failover for two queued Claude API jobs', async () => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'fixture');
    const ids = ['RQ-CLAUDE-API-WORK', 'RQ-CLAUDE-API-FRONTIER'];
    const rows = ids.map((id, i) => {
      const tier = i === 0 ? 'work' : 'frontier';
      return [id, 'phantom', 'claude', tier, prompt, JSON.stringify({ preferred_lane: 'claude-api',
        needs: ['gh'], min_tier: tier, max_tier: tier, data_class: 'confidential', max_cost_class: 'included' })].join('\t');
    });
    const ready = rows.concat(rows[0]!, row('RQ-OPEN', '', prompt), row('RQ-PARKED', 'PARKED-DEP.claude', prompt)).join('\n');
    const slot = { cost_class: 'included', data_class: 'confidential', capabilities: ['gh'], repos: ['phantom'],
      executor_ready: true, target: 1, ceiling: 1, hard_cap: 1 };
    const slots = {
      'claude-api': { ...slot, auth_failed: true },
      'codex-personal': { ...slot, tiers: ['work'] },
      agy: { ...slot, tiers: ['frontier'] },
      claude: { ...slot, capabilities: [] },
      devin: { ...slot, cost_class: 'metered' },
      'codex-local': { ...slot, cost_class: 'local' },
      cursor: { ...slot, data_class: 'public' },
      grok: { ...slot, repos: ['other'] },
      zai: { ...slot, hard_cap: 0 },
    };
    const lanes = Object.fromEntries(Object.keys(slots).map(lane => [lane, { running: 0, target: 1, held: false }]));
    lanes['claude-api'] = { running: 0, target: 0, held: true };
    status(lanes);
    writeFileSync(join(queue, 'slots.json'), JSON.stringify(slots));
    writeFileSync(join(queue, 'ready.tsv'), ready);
    expect(await cmdFleetLaunchable(['--failover', '--json'])).toBe(1);
    expect(report().failover).toEqual([
      { job: ids[0], lane: 'claude-api', tier: 'work', reasons: expect.arrayContaining(['held', 'auth_failed_or_zero_quota', 'saturated']), alternatives: [{ lane: 'codex-personal', free: 1 }] },
      { job: ids[1], lane: 'claude-api', tier: 'frontier', reasons: expect.arrayContaining(['held', 'auth_failed_or_zero_quota', 'saturated']), alternatives: [{ lane: 'agy', free: 1 }] },
    ]);
    expect(await cmdFleetLaunchable(['--failover'])).toBe(1);
    expect(log.mock.calls.flat().join('\n')).toContain('Alternatives: agy (1 free)');
    expect(await import('node:fs/promises').then(fs => fs.readFile(join(queue, 'ready.tsv'), 'utf8'))).toBe(ready);

    // Both otherwise eligible destinations have lost their capacity.
    lanes['codex-personal'] = { running: 1, target: 1, held: false };
    lanes.agy = { running: 0, target: 1, held: true };
    status(lanes);
    expect(await cmdFleetLaunchable(['--json', '--failover'])).toBe(1);
    expect(report().failover.map((job: { alternatives: unknown[] }) => job.alternatives)).toEqual([[], []]);
    // Stale or missing market evidence cannot produce a live recommendation.
    status(lanes, { last_tick: new Date(Date.now() - 180_000).toISOString() });
    expect(await cmdFleetLaunchable(['--failover', '--json'])).toBe(2);
    expect(report().failover).toBeNull();
    status(lanes);
    rmSync(join(queue, 'slots.json'));
    expect(await cmdFleetLaunchable(['--failover', '--json'])).toBe(2);
    expect(report().failover).toBeNull();
  });

  it('keeps local execution local and suppresses alternatives at the shared admission cap', async () => {
    const now = Date.now();
    const lanes = { 'codex-personal': { running: 0, target: 2 }, 'codex-local': { running: 0, target: 0 } };
    const readyTsv = [
      ['RQ-LOCAL', 'phantom', 'codex-local', 'mid', '/fixture.md'].join('\t'),
      ['RQ-MISSING', 'phantom', 'claude-api', 'work', '/fixture.md'].join('\t'),
      ['RQ-HEALTHY', 'phantom', 'codex-personal', 'work', '/fixture.md'].join('\t'),
    ].join('\n');
    const plan = (admission: unknown) => planLaunchable({
      statusJson: JSON.stringify({ schema: 'dispatchd.status.v1', last_tick: new Date(now).toISOString(), lanes, admission }),
      readyTsv, market: { slots: '{}' },
    }, { now, promptExists: () => true, failover: true });
    expect((await plan({ cap: 2, running: 0 })).failover).toEqual([
      { job: 'RQ-LOCAL', lane: 'codex-local', tier: 'mid', reasons: ['saturated'], alternatives: [] },
      { job: 'RQ-MISSING', lane: 'claude-api', tier: 'work', reasons: ['lane_missing'], alternatives: [{ lane: 'codex-personal', free: 2 }] },
    ]);
    expect((await plan({ cap: 2, running: 2 })).failover?.map(job => job.alternatives)).toEqual([[], []]);
  });

  it('counts eligible rows and compares each lane with its free slots', async () => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    status({ alpha: { target: 4, running: 1 }, beta: { target: 1, running: 1 }, PARKEDx: { target: 0, running: 0 } });
    writeFileSync(join(queue, 'ready.tsv'), [
      row('good', 'alpha', prompt), row('A123456Q8', 'alpha', prompt),
      row('A12345Q8', 'alpha', prompt), row('missing', 'alpha', join(root, 'missing')),
      row('drop', 'alpha', prompt), row('defer', 'alpha', prompt), row('other', 'alpha', prompt),
      row('parked', 'PARKEDx', prompt), row('RQ-PD8', 'PARKED-DEP.alpha', prompt),
      'PARKED-DEP.alpha\tRQ-PD9\talpha\twork\t' + prompt,
      row('beta', 'beta', prompt), '# comment',
    ].join('\n'));
    writeFileSync(join(queue, 'skipped-empty.tsv'), 'time\tdrop\tdrop\treason\ntime\tdefer\tdefer\treason\ntime\tother\tobserve\treason\n');
    writeFileSync(join(queue, 'FILLER_HOLD'), '');
    // No slots.json: the market is unmeasured, so the rows still count but
    // the exit is the unknown-verdict 2, never a measured supply verdict.
    expect(await cmdFleetLaunchable(['--json'])).toBe(2);
    expect(report()).toMatchObject({ fillerHold: true, statusFresh: true, marketMeasured: false, lanes: [
      { lane: 'alpha', free: 3, launchable: 3 }, { lane: 'beta', free: 0, launchable: 1 },
      { lane: 'PARKEDx', free: 0, launchable: 0 },
    ] });
    status({ alpha: { target: 5, running: 1 } });
    // beta's lane is gone from the status set, so its hinted row reads as
    // open-equivalent supply the market routes like lane-open work — it
    // covers alpha's fourth free slot instead of vanishing.
    expect(await cmdFleetLaunchable(['--json'])).toBe(2);
    rmSync(join(queue, 'FILLER_HOLD'));
    expect(await cmdFleetLaunchable(['--json'])).toBe(2);
    expect(report().lanes[0].launchable).toBe(4);
  });
  it('excludes dispatchd candidate-gate rejections from launchable supply', async () => {
    // The gate verdicts arrive precomputed (readReadyAdmission probes the
    // filesystem); a rejected (repo, prompt) pair is dead work here exactly
    // like a spec the market refuses — never counted, never launchable.
    const plan = await planLaunchable({
      statusJson: JSON.stringify({
        schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(),
        lanes: { alpha: { running: 0, target: 2 } },
      }),
      readyTsv: [
        row('RQ-OK', 'alpha', '/p/ok.md'),
        row('RQ-DEAD', 'alpha', '/p/dead.md'),
      ].join('\n'),
      market: { admission: new Map([[readyAdmissionKey('repo', '/p/dead.md'), 'repo_missing' as const]]) },
    }, { promptExists: () => true });
    expect(plan.lanes).toEqual([
      expect.objectContaining({ lane: 'alpha', free: 2, launchable: 1 }),
    ]);
    // Without verdicts the same dead row counts as supply — the gate stays
    // unmodelled off the dispatchd host.
    const unmodelled = await planLaunchable({
      statusJson: JSON.stringify({
        schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(),
        lanes: { alpha: { running: 0, target: 2 } },
      }),
      readyTsv: [row('RQ-OK', 'alpha', '/p/ok.md'), row('RQ-DEAD', 'alpha', '/p/dead.md')].join('\n'),
    }, { promptExists: () => true });
    expect(unmodelled.lanes[0]).toMatchObject({ launchable: 2 });
  });
  it('resolves the market lane hint and counts lane-open rows as shared supply', async () => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    status({ alpha: { target: 2, running: 0 }, beta: { target: 1, running: 0 } });
    marketSlots('alpha', 'beta');
    const spec = (value: unknown) => JSON.stringify(value);
    writeFileSync(join(queue, 'ready.tsv'), [
      // requirements preferred_lane beats the lane column
      ['RQ-HINT', 'work', 'alpha', 'work', prompt, spec({ preferred_lane: 'beta' })].join('\t'),
      // explicit null preferred_lane is lane-open even with a lane cell
      ['RQ-OPEN1', 'work', 'alpha', 'work', prompt, spec({ preferred_lane: null })].join('\t'),
      // empty lane cell with no requirements is lane-open
      ['RQ-OPEN2', 'work', '', 'work', prompt].join('\t'),
      // a hint to a lane the status does not list is open-equivalent supply:
      // the market routes it like lane-open work under unknown_preference
      ['RQ-GHOST', 'work', 'alpha', 'work', prompt, spec({ preferred_lane: 'ghost' })].join('\t'),
      // specs the market rejects are dead work, never launchable
      ['RQ-BADC', 'work', 'alpha', 'work', prompt, spec({ preferred_lane: 'CLAUDE!' })].join('\t'),
      ['RQ-BADK', 'work', 'alpha', 'work', prompt, spec({ bogus: 1 })].join('\t'),
      ['RQ-BADJSON', 'work', 'alpha', 'work', prompt, 'not-json'].join('\t'),
    ].join('\n'));
    // alpha: 2 free, 0 hinted; beta: 1 free, 1 hinted; 3 lane-open rows (two
    // explicit plus the unknown-lane hint the market routes as open work)
    // can fill either lane, so no lane is under-supplied.
    expect(await cmdFleetLaunchable(['--json'])).toBe(0);
    expect(report()).toMatchObject({ openRows: 3, lanes: [
      { lane: 'alpha', free: 2, launchable: 0 },
      { lane: 'beta', free: 1, launchable: 1 },
    ] });
  });
  it('counts each job once across lane-hinted and lane-open supply', async () => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    status({ alpha: { target: 3, running: 0 }, beta: { target: 1, running: 0 } });
    marketSlots('alpha', 'beta');
    writeFileSync(join(queue, 'ready.tsv'), [
      row('RQ-HINT', 'alpha', join(root, 'missing')),
      row('RQ-HINT', 'alpha', prompt),
      row('RQ-HINT', 'alpha', prompt),
      row('RQ-HINT', '', prompt),
      row('RQ-OPEN', '', prompt),
      row('RQ-OPEN', 'beta', prompt),
      row('RQ-OPEN', '', prompt),
    ].join('\n'));
    expect(await cmdFleetLaunchable(['--json'])).toBe(1);
    expect(report()).toMatchObject({ openRows: 1, lanes: [
      { lane: 'alpha', free: 3, launchable: 1 },
      { lane: 'beta', free: 1, launchable: 0 },
    ] });
  });
  it('resolves spec-less rows through their router-queue envelope like the market', async () => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    status({ alpha: { target: 2, running: 0 }, beta: { target: 1, running: 0 } });
    marketSlots('alpha', 'beta');
    writeFileSync(join(queue, 'router-queue.md'), [
      '- READY phantom RQ-ENV (preferred_lane=beta): hinted work',
      '- READY phantom RQ-ENVALPHA (preferred_lane=alpha): back on the column lane anyway',
      '- READY phantom RQ-ENVBAD (preferred_lane=CLAUDE!): rejected spec',
    ].join('\n'));
    writeFileSync(join(queue, 'ready.tsv'), [
      // spec-less rows: the envelope's preferred_lane beats the lane column
      row('RQ-ENV', 'alpha', prompt), row('RQ-ENVALPHA', 'alpha', prompt),
      row('RQ-ENVLONE', 'alpha', prompt), // no envelope line: the lane column stands
      row('RQ-ENVBAD', 'alpha', prompt), // envelope spec the market rejects: dead work
      // a spec-less row whose lane cell is not a lane id and matches no
      // envelope fails the requirements fallback: dead work
      [ 'RQ-BADLANE', 'repo', 'Not A Lane!', 'work', prompt ].join('\t'),
    ].join('\n'));
    // beta gets RQ-ENV through its envelope; alpha gets RQ-ENVALPHA and
    // RQ-ENVLONE; RQ-ENVBAD and RQ-BADLANE are market-rejected, never supply.
    expect(await cmdFleetLaunchable(['--json'])).toBe(0);
    expect(report()).toMatchObject({ openRows: 0, lanes: [
      { lane: 'alpha', free: 2, launchable: 2 },
      { lane: 'beta', free: 1, launchable: 1 },
    ] });
  });
  it('never counts rows the market would reject', async () => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    status({ alpha: { target: 5, running: 0 } });
    marketSlots('alpha');
    writeFileSync(join(queue, 'ready.tsv'), [
      row('good', 'alpha', prompt),
      // unknown tier: dispatchd skips it silently, so it can never launch
      ['RQ-TIER', 'repo', 'alpha', 'bogus', prompt].join('\t'),
      // job id the market rejects
      ['bad id!', 'repo', 'alpha', 'work', prompt].join('\t'),
      // repo cell carrying a path
      ['RQ-REPO', 'org/repo', 'alpha', 'work', prompt].join('\t'),
      // requirements cell that is not a JSON object
      ['RQ-REQ', 'repo', 'alpha', 'work', prompt, 'null'].join('\t'),
    ].join('\n'));
    expect(await cmdFleetLaunchable(['--json'])).toBe(1);
    expect(report()).toMatchObject({ lanes: [{ lane: 'alpha', free: 5, launchable: 1 }] });
  });
  it('replays surviving hinted rows through the work market when slots.json is readable', async () => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    status({ claude: { target: 2, running: 0 } });
    writeFileSync(join(queue, 'slots.json'), '{}');
    writeFileSync(join(queue, 'budget-overrides.json'), JSON.stringify({ claude: { weekly_used_pct: 100 } }));
    writeFileSync(join(queue, 'ready.tsv'), [
      row('RQ-ONE', 'claude', prompt), row('RQ-TWO', 'claude', prompt),
    ].join('\n'));
    // Quota exhausted: the market rejects both rows on claude, so the lane
    // reads under-supplied even though two prompt-existing rows hint at it.
    expect(await cmdFleetLaunchable(['--json'])).toBe(1);
    expect(report()).toMatchObject({ lanes: [{
      lane: 'claude', free: 2, launchable: 0, scored: 2,
      blocked: { quota_exhausted: 2 }, openSupply: 0,
    }] });
    expect(await cmdFleetLaunchable([])).toBe(1);
    expect(log.mock.calls.map((call: unknown[]) => String(call[0])).join('\n'))
      .toContain('claude: 0 launchable, 2 free slots (0/2 running); blocked quota_exhausted 2');
    // The same rows count once the lane has quota headroom again.
    writeFileSync(join(queue, 'budget-overrides.json'), JSON.stringify({ claude: { weekly_used_pct: 40 } }));
    expect(await cmdFleetLaunchable(['--json'])).toBe(0);
    expect(report().lanes[0]).toMatchObject({ launchable: 2, blocked: {}, openSupply: 0 });
  });
  it('replays prompt-file size declarations through the market scope gates', async () => {
    const promptDir = join(root, 'queue', 'prompts');
    mkdirSync(promptDir, { recursive: true });
    const promptPath = join(promptDir, 'RQ-A.md');
    writeFileSync(promptPath, 'RQ-A (P1, pool=codex-local, size<=100): too big for local\n');
    status({ 'codex-local': { target: 2, running: 0 } });
    writeFileSync(join(queue, 'slots.json'), '{}');
    writeFileSync(join(queue, 'ready.tsv'),
      ['RQ-A', 'repo', 'codex-local', 'mid', promptPath].join('\t'));
    // The oversize declaration fires the local scope gate exactly like
    // dispatchd's _size_hint prompt leg — and like `phm fleet unfed` reports.
    expect(await cmdFleetLaunchable(['--json'])).toBe(1);
    expect(report().lanes[0]).toMatchObject({
      lane: 'codex-local', launchable: 0, scored: 1,
      blocked: { local_scope_unavailable: 1 }, openSupply: 0,
    });
    // A small declared size passes the gate and counts as launchable.
    writeFileSync(promptPath, 'RQ-A (P1, pool=codex-local, size<=40): scoped local work\n');
    expect(await cmdFleetLaunchable(['--json'])).toBe(1);
    expect(report().lanes[0]).toMatchObject({
      lane: 'codex-local', launchable: 1, blocked: {}, openSupply: 0,
    });
  });
  it('replays dispatchd\'s codex-local mid-cap and loopback gates from status admission', async () => {
    const readyTsv = ['RQ-A', 'repo', 'codex-local', 'mid', '/p/a.md'].join('\t');
    const statusJson = (admission: Record<string, unknown>, lastTick?: string) => JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: lastTick ?? new Date().toISOString(),
      lanes: { 'codex-local': { running: 0, target: 2 } },
      admission,
    });
    const plan = (status: string) => planLaunchable({
      statusJson: status, readyTsv, market: { slots: '{}' },
    }, { promptExists: () => true });

    // local_mid at local_mid_cap: the mid-tier row hits dispatchd's scope
    // gate exactly like the oversize leg — named, never silently dropped.
    expect((await plan(statusJson({ local_mid: 4, local_mid_cap: 4, codex_local_healthy: true }))).lanes[0])
      .toMatchObject({ lane: 'codex-local', launchable: 0, scored: 1, blocked: { local_scope_unavailable: 1 } });
    // Below the cap the same row is launchable supply.
    expect((await plan(statusJson({ local_mid: 3, local_mid_cap: 4, codex_local_healthy: true }))).lanes[0])
      .toMatchObject({ launchable: 1, blocked: {} });
    // A failed loopback probe outranks the scope check (dispatchd's elif order).
    expect((await plan(statusJson({ local_mid: 0, local_mid_cap: 4, codex_local_healthy: false }))).lanes[0])
      .toMatchObject({ launchable: 0, blocked: { local_unhealthy: 1 } });
    // A stale admission block (ts != last_tick) is not this tick's evidence.
    const tick = new Date().toISOString();
    expect((await plan(statusJson(
      { ts: '2000-01-01T00:00:00.000Z', local_mid: 9, local_mid_cap: 1, codex_local_healthy: false }, tick,
    ))).lanes[0]).toMatchObject({ launchable: 1, blocked: {} });
  });
  it('counts lane-open supply per lane through the market', async () => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    status({ claude: { target: 2, running: 0 }, 'codex-local': { target: 1, running: 0 } });
    writeFileSync(join(queue, 'slots.json'), '{}');
    writeFileSync(join(queue, 'ready.tsv'), [
      row('RQ-CL', 'claude', prompt),
      // codex-local serves only fast/mid and only on explicit opt-in, so
      // the work-tier lane-open row cannot reach it.
      ['RQ-LOC', 'repo', 'codex-local', 'fast', prompt].join('\t'),
      row('RQ-OPEN', '', prompt),
    ].join('\n'));
    // codex-local's scope gate reads dispatchd's prompt-file size leg: the
    // row needs a declared bound under queue/prompts or it reads unbounded.
    mkdirSync(join(queue, 'prompts'), { recursive: true });
    writeFileSync(join(queue, 'prompts', 'RQ-LOC.md'), 'RQ-LOC (size<=40): scoped local work\n');
    expect(await cmdFleetLaunchable(['--json'])).toBe(0);
    expect(report()).toMatchObject({ openRows: 1, lanes: [
      { lane: 'claude', free: 2, launchable: 1, scored: 1, blocked: {}, openSupply: 1 },
      { lane: 'codex-local', free: 1, launchable: 1, scored: 1, blocked: {}, openSupply: 0 },
    ] });
  });
  it('counts a hint naming no status lane as open supply through the market', async () => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    // claude's one free slot is covered by the unknown-hint row's open
    // supply; codex-local runs full and takes no open work anyway.
    status({ claude: { target: 1, running: 0 }, 'codex-local': { target: 1, running: 1 } });
    writeFileSync(join(queue, 'slots.json'), '{}');
    writeFileSync(join(queue, 'ready.tsv'), [
      // The market routes an unknown-lane hint like open work
      // (unknown_preference override, identical eligibility): shared supply.
      ['RQ-GHOST', 'repo', 'claude', 'work', prompt, JSON.stringify({ preferred_lane: 'ghost' })].join('\t'),
      // A local-execution hint whose lane is not running is dead supply on
      // every lane (local_execution_required), never open work.
      ['RQ-LOCALGHOST', 'repo', 'claude', 'work', prompt, JSON.stringify({ preferred_lane: 'omlx' })].join('\t'),
    ].join('\n'));
    mkdirSync(join(queue, 'prompts'), { recursive: true });
    expect(await cmdFleetLaunchable(['--json'])).toBe(0);
    expect(report()).toMatchObject({ openRows: 1, lanes: [
      { lane: 'claude', free: 1, launchable: 0, scored: 0, blocked: {}, openSupply: 1 },
      { lane: 'codex-local', free: 0, launchable: 0, scored: 0, blocked: {}, openSupply: 0 },
    ] });
  });
  it('weighs live .diskguard marks against the published disk gate in the measured replay', async () => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    mkdirSync(join(queue, 'run'), { recursive: true });
    // dispatchd's disk reuse-only gate deferred RQ-HELD before market
    // selection; the mark persists until the job launches.
    writeFileSync(join(queue, 'run', 'RQ-HELD.diskguard'), '');
    writeFileSync(join(queue, 'slots.json'), '{}');
    writeFileSync(join(queue, 'ready.tsv'), [
      row('RQ-HELD', 'claude', prompt), row('RQ-FREE', 'claude', prompt),
    ].join('\n'));
    // A published disk_free_gb below the reuse-only threshold keeps the mark
    // live: RQ-HELD is disk-held — not launchable — and records the observed
    // disk_guarded verdict instead of deferred_after_selection.
    status({ claude: { target: 2, running: 0 } }, { admission: { disk_free_gb: 10 } });
    expect(await cmdFleetLaunchable(['--json'])).toBe(1);
    expect(report().lanes[0]).toMatchObject({
      lane: 'claude', free: 2, launchable: 1, scored: 2,
      blocked: { disk_guarded: 1 }, openSupply: 0,
    });
    // A published reading at/above the threshold leaves the mark stale: the
    // row counts as ordinary launchable supply again.
    status({ claude: { target: 2, running: 0 } }, { admission: { disk_free_gb: 100000 } });
    expect(await cmdFleetLaunchable(['--json'])).toBe(0);
    expect(report().lanes[0]).toMatchObject({ launchable: 2, blocked: {} });
  });
  it('excludes dispatchd dead-supply rows from launchable supply', async () => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    mkdirSync(join(queue, 'run'), { recursive: true });
    writeFileSync(join(queue, 'run', 'RQ-BATCHED.batched'), '');
    status({ claude: { target: 3, running: 0 } });
    writeFileSync(join(queue, 'slots.json'), '{}');
    writeFileSync(join(queue, 'router-queue.md'), '# router queue\n');
    // dispatchd drops these before the market sees them: RQ-DEAD and
    // RQ-OPENDEAD publish receipts already carry RESULT PR, and RQ-BATCHED
    // sits under a .batched lease — none can ever launch.
    writeFileSync(join(root, 'RQ-DEAD.publish'), 'RESULT PR https://example.invalid/pull/1\n');
    writeFileSync(join(root, 'RQ-OPENDEAD.publish'), 'RESULT PR https://example.invalid/pull/2\n');
    writeFileSync(join(queue, 'ready.tsv'), [
      row('RQ-DEAD', 'claude', prompt),
      row('RQ-BATCHED', 'claude', prompt),
      row('RQ-OPENDEAD', '', prompt),
      row('RQ-LIVE', 'claude', prompt),
    ].join('\n'));
    // Only RQ-LIVE counts as launchable; the dead rows name their recorded
    // drops in blocked, and the lane-open dead row cannot fill openSupply.
    // free 3 > launchable 1 + openSupply 0, so the lane reads under-supplied.
    expect(await cmdFleetLaunchable(['--json'])).toBe(1);
    expect(report()).toMatchObject({ openRows: 1, lanes: [{
      lane: 'claude', free: 3, launchable: 1, scored: 3,
      blocked: { result_pr: 1, batch_leased: 1 }, openSupply: 0,
    }] });
    // Without router-queue.md dispatchd's retired() fails closed for the
    // tick: only the claude-recovery drop precedes it, so with no recovery
    // evidence every row counts as supply again — the same verdict `phm
    // fleet unfed` reaches.
    rmSync(join(queue, 'router-queue.md'));
    expect(await cmdFleetLaunchable(['--json'])).toBe(0);
    expect(report().lanes[0]).toMatchObject({
      lane: 'claude', launchable: 3, blocked: {}, openSupply: 1,
    });
  });
  it('tallies a prototype-named journal reason code numerically', async () => {
    // MARKET_REASON_CODE admits 'constructor' — the one Object.prototype
    // member matching its shape. The blocked tally must count it as an own
    // numeric key: a plain `{}` tally resolving the inherited constructor
    // through `?? 0` writes "function Object() { [native code] }1" — a
    // string — into a field the report types as numbers.
    const plan = await planLaunchable({
      statusJson: JSON.stringify({
        schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(),
        lanes: { claude: { running: 0, target: 2 } },
      }),
      readyTsv: row('RQ-A', 'claude', '/p/a.md'),
      market: { slots: '{}', emptySkips: new Map([['RQ-A', 'constructor']]) },
    }, { promptExists: () => true });
    expect(plan.lanes[0]!.blocked).toEqual({ constructor: 1 });
    expect(typeof plan.lanes[0]!.blocked!['constructor']).toBe('number');
  });
  it('does not count disk-held rows as launchable or lane-open supply', async () => {
    const statusJson = () => JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(),
      lanes: { claude: { running: 0, target: 3 } },
    });
    const base = {
      readyTsv: [
        row('RQ-HELD', 'claude', '/p/held.md'), row('RQ-FREE', 'claude', '/p/free.md'),
        row('RQ-OPENHELD', '', '/p/openheld.md'), row('RQ-OPENFREE', '', '/p/openfree.md'),
      ].join('\n'),
      market: { slots: '{}' },
      diskGuarded: new Set(['RQ-HELD', 'RQ-OPENHELD']),
    };
    const opts = { promptExists: () => true };
    // A live reuse-only verdict holds both marks: the hinted row is
    // disk-held (disk_guarded, not launchable) and the lane-open row is
    // excluded from openSupply — it cannot start on any lane.
    const live = await planLaunchable(
      { statusJson: statusJson(), ...base, diskGate: { freeGb: 10, reuseOnlyBelowGb: 100, reuseOnly: true } }, opts);
    expect(live.lanes[0]).toMatchObject({
      lane: 'claude', launchable: 1, scored: 2,
      blocked: { disk_guarded: 1 }, openSupply: 1,
    });
    // A recovered volume leaves the marks stale: both rows count again.
    const stale = await planLaunchable(
      { statusJson: statusJson(), ...base, diskGate: { freeGb: 200, reuseOnlyBelowGb: 100, reuseOnly: false } }, opts);
    expect(stale.lanes[0]).toMatchObject({ launchable: 2, blocked: {}, openSupply: 2 });
    // An unmeasured gate keeps marks as evidence — dispatchd's fail-closed
    // read — so the live verdict above still applies.
    const unmeasured = await planLaunchable(
      { statusJson: statusJson(), ...base, diskGate: { freeGb: null, reuseOnlyBelowGb: null, reuseOnly: null } }, opts);
    expect(unmeasured.lanes[0]).toMatchObject({
      launchable: 1, blocked: { disk_guarded: 1 }, openSupply: 1,
    });
  });
  it('applies the operator HOLD file before the next status tick', async () => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    status({ claude: { target: 2, running: 0 } });
    writeFileSync(join(queue, 'slots.json'), '{}');
    writeFileSync(join(root, 'HOLD'), 'claude\n');
    writeFileSync(join(queue, 'ready.tsv'), row('RQ-ONE', 'claude', prompt));
    // The lane is held: no free slots and its row rejected 'held', so the
    // lane is neither supplied nor under-supplied.
    expect(await cmdFleetLaunchable(['--json'])).toBe(0);
    expect(report().lanes[0]).toMatchObject({
      lane: 'claude', free: 0, launchable: 0, scored: 1,
      blocked: { held: 1 }, openSupply: 0,
    });
  });
  it('keeps the prompt-filtered counts when slots.json is absent or unreadable', async () => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    status({ claude: { target: 1, running: 0 } });
    writeFileSync(join(queue, 'ready.tsv'), row('RQ-ONE', 'claude', prompt));
    // budget-overrides.json alone cannot anchor the market view.
    writeFileSync(join(queue, 'budget-overrides.json'), JSON.stringify({ claude: { weekly_used_pct: 100 } }));
    for (const slots of [undefined, 'not json']) {
      if (slots === undefined) rmSync(join(queue, 'slots.json'), { force: true });
      else writeFileSync(join(queue, 'slots.json'), slots);
      // The approximation rows still count, but an unmeasured market cannot
      // carry a verdict: the exit is the unknown-verdict 2.
      expect(await cmdFleetLaunchable(['--json'])).toBe(2);
      expect(report().lanes[0]).toMatchObject({
        lane: 'claude', free: 1, launchable: 1, blocked: null, scored: null, openSupply: null,
      });
    }
  });
  it('flags marketMeasured and names the unmeasured fallback in text', async () => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    status({ claude: { target: 1, running: 0 } });
    writeFileSync(join(queue, 'ready.tsv'), row('RQ-ONE', 'claude', prompt));
    // slots.json absent: the market cannot run, so launchable is the
    // prompt-filtered approximation — the report flags it, text names it,
    // and the exit is the unknown-verdict 2 rather than a measured 0.
    expect(await cmdFleetLaunchable(['--json'])).toBe(2);
    expect(report()).toMatchObject({ marketMeasured: false, lanes: [
      { lane: 'claude', launchable: 1, blocked: null },
    ] });
    expect(await cmdFleetLaunchable([])).toBe(2);
    let out = log.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(out).toContain('Work market unmeasured');
    expect(out).toContain('not market-verified supply');
    // slots.json parses: the same row is market-verified — the flag flips
    // and the fallback note disappears.
    writeFileSync(join(queue, 'slots.json'), '{}');
    expect(await cmdFleetLaunchable(['--json'])).toBe(0);
    expect(report()).toMatchObject({ marketMeasured: true, lanes: [
      { lane: 'claude', launchable: 1, blocked: {} },
    ] });
    log.mockClear();
    expect(await cmdFleetLaunchable([])).toBe(0);
    out = log.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(out).not.toContain('Work market unmeasured');
  });
  it('flags a lane only when even all lane-open supply cannot fill its free slots', async () => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    status({ alpha: { target: 4, running: 0 }, beta: { target: 1, running: 0 } });
    marketSlots('alpha', 'beta');
    writeFileSync(join(queue, 'ready.tsv'), [
      row('RQ-OPEN', '', prompt), row('RQ-HINT', 'beta', prompt),
    ].join('\n'));
    // alpha has 4 free slots and only 1 lane-open row can reach it: under-supplied.
    expect(await cmdFleetLaunchable(['--json'])).toBe(1);
    expect(report()).toMatchObject({ openRows: 1, lanes: [
      { lane: 'alpha', free: 4, launchable: 0 },
      { lane: 'beta', free: 1, launchable: 1 },
    ] });
    expect(await cmdFleetLaunchable([])).toBe(1);
    expect(log.mock.calls.map((call: unknown[]) => String(call[0])).join('\n')).toContain('1 lane-open row(s) can start on any lane that accepts open work.');
  });
  it('never credits lane-open supply to a local lane, measured or not', async () => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    status({ claude: { target: 1, running: 0 }, 'codex-local': { target: 1, running: 0 } });
    writeFileSync(join(queue, 'ready.tsv'), row('RQ-OPEN', '', prompt));
    // No slots.json: the market is unmeasured — the explicit-hint rule for
    // local lanes still shapes the approximation rows, but the exit is the
    // unknown-verdict 2, never a measured supply verdict.
    expect(await cmdFleetLaunchable(['--json'])).toBe(2);
    expect(report()).toMatchObject({ openRows: 1, lanes: [
      { lane: 'claude', free: 1, launchable: 0, openSupply: null },
      { lane: 'codex-local', free: 1, launchable: 0, openSupply: null },
    ] });
    // slots.json parses: builtin lanes measure directly — the one open row
    // can only fill claude's slot, so codex-local's free slot is
    // under-supplied and the measured verdict is the shortage exit 1.
    writeFileSync(join(queue, 'slots.json'), '{}');
    expect(await cmdFleetLaunchable(['--json'])).toBe(1);
    expect(report()).toMatchObject({ openRows: 1, lanes: [
      { lane: 'claude', free: 1, launchable: 0, openSupply: 1 },
      { lane: 'codex-local', free: 1, launchable: 0, openSupply: 0 },
    ] });
  });
  it('counts free slots against the shed launch target', async () => {
    status({ shed: { target: 4, running: 3, effective_target: 3 }, room: { target: 4, running: 2, effective_target: 3 } });
    marketSlots('shed', 'room');
    expect(await cmdFleetLaunchable(['--json'])).toBe(1);
    expect(report().lanes).toEqual([
      { lane: 'room', running: 2, target: 3, free: 1, launchable: 0, blocked: {}, scored: 0, openSupply: 0 },
      { lane: 'shed', running: 3, target: 3, free: 0, launchable: 0, blocked: {}, scored: 0, openSupply: 0 },
    ]);
  });
  it.each([
    { paused: 'operator pause' },
    { admission: { admit: false } },
    { admission: { cap: 3, running: 3 } },
  ])('keeps ready supply visible when dispatcher admission is closed (%j)', async tick => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    writeFileSync(join(queue, 'ready.tsv'), [row('RQ-HINT', 'alpha', prompt), row('RQ-OPEN', '', prompt)].join('\n'));
    marketSlots('alpha');
    status({ alpha: { target: 4, running: 1, effective_target: 3 } }, tick);

    expect(await cmdFleetLaunchable(['--json'])).toBe(0);
    expect(report()).toMatchObject({ openRows: 1, lanes: [
      { lane: 'alpha', running: 1, target: 3, free: 0, launchable: 1 },
    ] });
  });
  it('bounds each lane by shared headroom only when admission belongs to the same tick', async () => {
    const lastTick = new Date().toISOString();
    const lanes = { alpha: { target: 4, running: 1 }, beta: { target: 2, running: 1 } };
    marketSlots('alpha', 'beta');
    status(lanes, { last_tick: lastTick, admission: { ts: lastTick, cap: 4, running: 2 } });
    expect(await cmdFleetLaunchable(['--json'])).toBe(1);
    expect(report().lanes).toMatchObject([{ lane: 'alpha', free: 2 }, { lane: 'beta', free: 1 }]);

    status(lanes, { last_tick: lastTick, admission: { ts: '2026-11-26T11:59:30Z', admit: false } });
    expect(await cmdFleetLaunchable(['--json'])).toBe(1);
    expect(report().lanes).toMatchObject([{ lane: 'alpha', free: 3 }, { lane: 'beta', free: 1 }]);
  });
  it('reports zero free slots for held lanes and resumes counting them when released', async () => {
    marketSlots('alpha');
    status({ alpha: { target: 4, running: 1, effective_target: 3, held: true } });
    expect(await cmdFleetLaunchable(['--json'])).toBe(0);
    expect(report().lanes).toEqual([
      { lane: 'alpha', running: 1, target: 3, free: 0, launchable: 0, blocked: {}, scored: 0, openSupply: 0 },
    ]);

    status({ alpha: { target: 4, running: 1, effective_target: 3, held: false } });
    expect(await cmdFleetLaunchable(['--json'])).toBe(1);
    expect(report().lanes[0].free).toBe(2);
  });
  it.each([
    { evidence: { paused: 'operator pause', admission: { cap: 5, running: 2 } }, free: 0, code: 0 },
    { evidence: { admission: { admit: false } }, free: 0, code: 0 },
    { evidence: { admission: { cap: 5, running: 5 } }, free: 0, code: 0 },
    { evidence: { admission: { cap: 5, running: 4 } }, free: 1, code: 0 },
    { evidence: { admission: { cap: 5, running: 5, ts: '2026-11-26T11:59:30Z' } }, free: 3, code: 1 },
  ])('bounds free slots by admission from the dispatcher tick (%j)', async ({ evidence, free, code }) => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    writeFileSync(join(queue, 'ready.tsv'), row('RQ-READY', 'alpha', prompt));
    marketSlots('alpha');
    const lastTick = new Date().toISOString();
    writeFileSync(join(queue, 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1',
      last_tick: lastTick,
      paused: evidence.paused,
      admission: evidence.admission && { ts: lastTick, ...evidence.admission },
      lanes: { alpha: { target: 5, running: 1, effective_target: 4 } },
    }));
    expect(await cmdFleetLaunchable(['--json'])).toBe(code);
    expect(report().lanes).toEqual([{
      lane: 'alpha', running: 1, target: 4, free, launchable: 1,
      blocked: {}, scored: 1, openSupply: 0,
    }]);
  });
  it('handles absent optional files and clamps negative free slots', async () => {
    marketSlots('idle', 'full');
    status({ idle: { target: 2, running: 0 }, full: { target: 1, running: 2 } });
    expect(await cmdFleetLaunchable([])).toBe(1);
    expect(log.mock.calls.map((call: unknown[]) => String(call[0])).join('\n')).toContain('idle: 0 launchable, 2 free slots');
    expect(await cmdFleetLaunchable(['--json'])).toBe(1);
    expect(report().lanes.find((lane: { lane: string }) => lane.lane === 'full').free).toBe(0);
  });
  it.each([
    { reason: 'one shared slot', evidence: { admission: { cap: 4, running: 3 } }, free: 1, code: 0 },
    { reason: 'full fleet', evidence: { admission: { cap: 3, running: 3 } }, free: 0, code: 0 },
    { reason: 'admission stopped', evidence: { admission: { admit: false, cap: 4, running: 3 } }, free: 0, code: 0 },
    { reason: 'dispatcher paused', evidence: { paused: 'operator pause' }, free: 0, code: 0 },
    { reason: 'older admission record', evidence: { admission: { ts: '2026-11-26T11:59:59Z', admit: false } }, free: 3, code: 1 },
  ])('uses the dispatcher admission bound for $reason', async ({ evidence, free, code }) => {
    const tick = new Date().toISOString();
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    writeFileSync(join(queue, 'ready.tsv'), [row('RQ-ALPHA', 'alpha', prompt), row('RQ-BETA', 'beta', prompt)].join('\n'));
    marketSlots('alpha', 'beta');
    writeFileSync(join(queue, 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1',
      last_tick: tick,
      ...evidence,
      admission: evidence.admission && { ts: tick, ...evidence.admission },
      lanes: { alpha: { target: 4, running: 1 }, beta: { target: 5, running: 2 } },
    }));
    expect(await cmdFleetLaunchable(['--json'])).toBe(code);
    expect(report().lanes).toEqual([
      { lane: 'alpha', free, running: 1, target: 4, launchable: 1, blocked: {}, scored: 1, openSupply: 0 },
      { lane: 'beta', free, running: 2, target: 5, launchable: 1, blocked: {}, scored: 1, openSupply: 0 },
    ]);
  });
  it('reports snapshot freshness and exits 2 instead of a live verdict on a stale tick', async () => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    const stale = new Date(Date.now() - 10 * 60_000).toISOString();
    writeFileSync(join(queue, 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: stale,
      lanes: { alpha: { target: 4, running: 0 } },
    }));
    writeFileSync(join(queue, 'ready.tsv'), row('RQ-ONE', 'alpha', prompt));
    // The last published counts still print, but the verdict is unknown.
    expect(await cmdFleetLaunchable(['--json'])).toBe(2);
    expect(report()).toMatchObject({ statusFresh: false, statusAsOf: stale, lanes: [
      { lane: 'alpha', free: 4, launchable: 1 },
    ] });
  });
  it('treats a missing, future or non-dispatchd last_tick as unknown freshness', async () => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    writeFileSync(join(queue, 'ready.tsv'), row('RQ-ONE', 'alpha', prompt));
    const lanes = { alpha: { target: 1, running: 0 } };
    // No last_tick at all.
    writeFileSync(join(queue, 'status.json'), JSON.stringify({ schema: 'dispatchd.status.v1', lanes }));
    expect(await cmdFleetLaunchable(['--json'])).toBe(2);
    expect(report()).toMatchObject({ statusFresh: false, statusAsOf: null });
    // A tick in the future cannot describe now.
    const future = new Date(Date.now() + 60_000).toISOString();
    writeFileSync(join(queue, 'status.json'), JSON.stringify({ schema: 'dispatchd.status.v1', last_tick: future, lanes }));
    expect(await cmdFleetLaunchable(['--json'])).toBe(2);
    expect(report()).toMatchObject({ statusFresh: false, statusAsOf: future });
    // A document without the dispatchd schema cannot claim dispatcher freshness.
    writeFileSync(join(queue, 'status.json'), JSON.stringify({ last_tick: new Date().toISOString(), lanes }));
    expect(await cmdFleetLaunchable(['--json'])).toBe(2);
    expect(report()).toMatchObject({ statusFresh: false });
  });
  it('prints the stale-snapshot note in text mode', async () => {
    const stale = new Date(Date.now() - 10 * 60_000).toISOString();
    writeFileSync(join(queue, 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: stale,
      lanes: { alpha: { target: 1, running: 0 } },
    }));
    expect(await cmdFleetLaunchable([])).toBe(2);
    const out = log.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(out).toContain(`Status snapshot is stale: last dispatcher tick ${stale}`);
    expect(out).toContain('alpha: 0 launchable, 1 free slots');
  });
  it('fails closed on missing or malformed status and rejects invalid arguments', async () => {
    expect(await cmdFleetLaunchable(['--json'])).toBe(2);
    const missing = report().error as string;
    expect(missing).toContain(`No dispatcher status at ${join(queue, 'status.json')}`);
    expect(missing).toContain('set ASHLR_RUNS_DIR');
    writeFileSync(join(queue, 'status.json'), 'not json');
    expect(await cmdFleetLaunchable(['--json'])).toBe(2);
    expect(report().error).toBe(
      `Cannot read queue status: ${join(queue, 'status.json')} is not a valid dispatchd status document.`);
    status({ bad: { target: '2', running: 0 } });
    expect(await cmdFleetLaunchable(['--json'])).toBe(2);
    expect(report().error).toContain('not a valid dispatchd status document');
    expect(await cmdFleetLaunchable(['--bad'])).toBe(2);
    expect(await cmdFleetLaunchable(['--help'])).toBe(0);
    expect(await cmdFleetLaunchable(['--json', '--help'])).toBe(0);
    expect(await cmdFleetLaunchable(['--help', '--json'])).toBe(0);
    expect(FLEET_SUBCOMMAND_LOADERS.launchable).toBeTypeOf('function');
  });
  it('answers --json usage refusals with the report envelope on stdout', async () => {
    // --json can sit after the flag that fails, so the envelope reads it off
    // raw argv — the same rule fleet supply's work mode follows.
    for (const args of [['--json', 'extra'], ['extra', '--json'], ['--json', '--json']]) {
      log.mockClear();
      expect(await cmdFleetLaunchable(args)).toBe(2);
      expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({
        schema: 'fleet.launchable.v1', readOnly: true, error: expect.stringContaining('Usage: ashlr fleet launchable'),
      });
    }
    // Text mode keeps the refusal on stderr and prints nothing to stdout.
    log.mockClear();
    expect(await cmdFleetLaunchable(['extra'])).toBe(2);
    expect(log).not.toHaveBeenCalled();
  });
  it('names the probed path when status.json exists but cannot be read', async () => {
    mkdirSync(join(queue, 'status.json'));
    expect(await cmdFleetLaunchable(['--json'])).toBe(2);
    expect(report().error).toBe(
      `Cannot read queue status: ${join(queue, 'status.json')} exists but cannot be read.`);
  });
  it('reports an unreadable queue input as queue data, never as a status problem', async () => {
    status({ alpha: { target: 1, running: 0 } });
    mkdirSync(join(queue, 'ready.tsv'));
    expect(await cmdFleetLaunchable(['--json'])).toBe(2);
    const error = report().error as string;
    expect(error).toContain('Cannot read queue data');
    expect(error).not.toContain('status.json');
  });
  it('discloses a cut jobs ledger as ledgerTruncated in JSON and a note in text', async () => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    status({ alpha: { target: 1, running: 0 } });
    marketSlots('alpha');
    writeFileSync(join(queue, 'ready.tsv'), row('RQ-OK', 'alpha', prompt));
    mkdirSync(join(root, 'metrics'), { recursive: true });
    // Over the 32 MiB gate-fold bound: one torn pad line the tail read drops.
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), 'x'.repeat(32 * 1024 * 1024 + 16));
    expect(await cmdFleetLaunchable(['--json'])).toBe(0);
    expect(report()).toMatchObject({ ledgerTruncated: true, lanes: [{ lane: 'alpha', launchable: 1 }] });
    expect(await cmdFleetLaunchable([])).toBe(0);
    expect(log.mock.calls.map((call: unknown[]) => String(call[0])).join('\n'))
      .toContain('Job history covered only the newest 32 MiB of metrics/jobs.jsonl; older rows were not counted.');
  });
});
