import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetSessionHandoffs } from '../src/cli/fleet-session-handoffs.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';

/**
 * `phm fleet session-handoffs list|show <job>`: the fleet-CLI spelling of
 * the session-handoff journal reads — the same
 * `readAgentBusSessionHandoffs`/`readAgentBusSessionHandoff` projections
 * `phm checkpoint handoff list|show`, the isolated fleet server's
 * `fleet_session_handoffs`/`fleet_session_handoff` and the native
 * `ashlr_agent_bus_session_handoffs`/`ashlr_agent_bus_session_handoff`
 * MCP tools serve, so the surfaces can never disagree. The runs root
 * stays server-owned (`~/.ashlr-runs` under the process home), exactly as
 * the shared reads resolve it — there is no `--root`/`--runs-dir`/`--home`
 * or clock retarget. Hermetic: HOME/ASHLR_HOME/ASHLR_RUNS_DIR/
 * PHM_AGENT_ID are stubbed per test into a mkdtemp root; journals are
 * written as `<home>/.ashlr-runs/handoffs/<job>.jsonl` fixtures — the
 * same verified-store layout `phm checkpoint handoff` reads.
 */

let home: string;
let runsDir: string;

beforeEach(() => {
  // Canonical base, matching the session-handoff suites: the shared reads
  // realpath the runs root before touching it.
  home = realpathSync(mkdtempSync(join(tmpdir(), 'fleet-session-handoffs-')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('ASHLR_RUNS_DIR', join(home, '.ashlr-runs'));
  vi.stubEnv('PHM_AGENT_ID', '');
  runsDir = join(home, '.ashlr-runs');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

function journalRecord(job: string, extra: Record<string, unknown> = {}) {
  return {
    schema: 'session-handoff.v1', revision: 1, at: '2026-11-20T10:00:00.000Z',
    signal: { kind: 'checkpoint' },
    job, attempt: 'att-1', repo: 'test/fixture', lane: 'codex-personal', model: 'model-a',
    minTier: 'work', needs: ['typescript'], goal: 'Do the fake thing',
    plan: [{ action: 'step 1', state: 'pending' }], filesTouched: ['result'],
    decisions: ['keep it'], evidence: ['e1'], nextAction: 'do step 1', contextDigest: 'ctx',
    repoState: { root: '/fake/host/root', head: 'a'.repeat(40), digest: 'b'.repeat(64), entireCheckpoint: null },
    ...extra,
  };
}

function writeJournal(job: string, records: object[]) {
  const dir = join(runsDir, 'handffs');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${job}.jsonl`), records.map(record => JSON.stringify(record)).join('\n') + '\n', { mode: 0o600 });
}

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const lastJson = (log: ReturnType<typeof output>): any =>
  JSON.parse(String(log.mock.calls.at(-1)?.[0]));

describe('fleet session-handoffs', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('session-handoffs')).toEqual({
      module: './fleet-session-handoffs.js', exportName: 'cmdFleetSessionHandoffs' });
    expect(FLEET_SUBCOMMAND_LOADERS['session-handoffs']).toBeTypeOf('function');
  });

  it('answers an honest verified-absent index when the runs store is missing', async () => {
    const log = output();
    expect(await cmdFleetSessionHandoffs(['list', '--json'])).toBe(0);
    const result = lastJson(log);
    expect(result).toMatchObject({
      v: 1, authority: 'none', status: 'missing',
      handoffs: [], unreadable: [], truncated: false });
    expect(result.note).toBeTypeOf('string');
    expect(result.asOf).toBeTypeOf('string');
  });

  it('lists journal-validated entries verbatim — no packet payload', async () => {
    writeJournal('alpha', [journalRecord('alpha')]);
    writeJournal('beta', [
      journalRecord('beta', { revision: 1 }),
      journalRecord('beta', { revision: 2, at: '2026-11-20T11:00:00.000Z',
        signal: { kind: 'completed' }, plan: [{ action: 'step 1', state: 'done' }] }),
    ]);
    const log = output();
    expect(await cmdFleetSessionHandoffs(['list', '--json'])).toBe(0);
    const result = lastJson(log);
    expect(result).toMatchObject({ status: 'ok', unreadable: [], truncated: false });
    expect(result.handoffs).toHaveLength(2);
    expect(result.handoffs[0]).toMatchObject({
      job: 'beta', attempt: 'att-1', revision: 2, state: 'completed',
      lane: 'codex-personal', model: 'model-a', minTier: 'work', repo: 'test/fixture',
      signal: { kind: 'completed' }, needs: ['typescript'], head: 'a'.repeat(40) });
    expect(result.handoffs[1]).toMatchObject({ job: 'alpha', revision: 1, state: 'open' });
    for (const entry of result.handoffs) {
      for (const dropped of ['goal', 'plan', 'filesTouched', 'decisions', 'evidence',
        'nextAction', 'contextDigest', 'repoState', 'schema']) {
        expect(entry).not.toHaveProperty(dropped);
      }
    }
  });

  it('applies the shared list filters through the fleet flags', async () => {
    writeJournal('open-checkpoint', [journalRecord('open-checkpoint')]);
    writeJournal('open-pressure', [journalRecord('open-pressure', { at: '2026-11-20T11:00:00.000Z',
      lane: 'claude', repo: 'Test/Other', signal: { kind: 'rate-limit', status: 429 } })]);
    writeJournal('done', [journalRecord('done', { at: '2026-11-20T13:00:00.000Z',
      lane: 'claude', signal: { kind: 'completed' },
      plan: [{ action: 'step 1', state: 'done' }] })]);
    const log = output();
    const jobs = async (argv: string[]) => {
      expect(await cmdFleetSessionHandoffs([...argv, '--json'])).toBe(0);
      return lastJson(log).handoffs.map((entry: { job: string }) => entry.job);
    };
    expect(await jobs(['list', '--state', 'open'])).toEqual(['open-pressure', 'open-checkpoint']);
    expect(await jobs(['list', '--pressure'])).toEqual(['open-pressure']);
    expect(await jobs(['list', '--job', 'open-checkpoint'])).toEqual(['open-checkpoint']);
    expect(await jobs(['list', '--repo', 'test/other'])).toEqual(['open-pressure']);
    expect(await jobs(['list', '--signal', 'rate-limit'])).toEqual(['open-pressure']);
    expect(await jobs(['list', '--key', 'repo:test/fixture', '--state', 'open']))
      .toEqual(['open-checkpoint']);
    expect(await jobs(['list', '--capabilities', 'typescript', '--needs', 'typescript']))
      .toEqual(['done', 'open-pressure', 'open-checkpoint']);
    // Repeatable --capabilities accumulates the candidate's set — the
    // planSessionResume admission rule every declared need must cover.
    writeJournal('rust-job', [journalRecord('rust-job', { needs: ['typescript', 'rust'] })]);
    expect(await jobs(['list', '--capabilities', 'typescript', '--capabilities', 'rust']))
      .toEqual(['done', 'open-pressure', 'open-checkpoint', 'rust-job']);
  });

  it('serves one job\'s checkpoint through show — packet fields, no host paths', async () => {
    writeJournal('job', [journalRecord('job')]);
    const log = output();
    expect(await cmdFleetSessionHandoffs(['show', 'job', '--json'])).toBe(0);
    const result = lastJson(log);
    expect(result).toMatchObject({ v: 1, authority: 'none', status: 'ok', job: 'job' });
    expect(result.checkpoint).toMatchObject({
      revision: 1,
      signal: { kind: 'checkpoint' }, attempt: 'att-1',
      repo: 'test/fixture', lane: 'codex-personal', model: 'model-a', minTier: 'work',
      needs: ['typescript'], goal: 'Do the fake thing', nextAction: 'do step 1',
      repoState: { head: 'a'.repeat(40) } });
    // The absolute host root, context digest and Entire reference stay
    // dropped exactly as the fleet server has always dropped them.
    expect(result.checkpoint).not.toHaveProperty('contextDigest');
    expect(result.checkpoint.repoState).toEqual({ head: 'a'.repeat(40) });
    expect(JSON.stringify(result)).not.toContain('/fake/host/root');
  });

  it('answers verified-absent for a job with no journal', async () => {
    writeJournal('other', [journalRecord('other')]);
    const log = output();
    expect(await cmdFleetSessionHandoffs(['show', 'missing-job', '--json'])).toBe(0);
    expect(lastJson(log)).toMatchObject({ status: 'none', job: 'missing-job' });
    expect(lastJson(log)).not.toHaveProperty('checkpoint');
  });

  it('reports unavailable for a journal that fails validation', async () => {
    const dir = join(runsDir, 'handffs');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'torn.jsonl'), '{"not":"a handoff"}\n', { mode: 0o600 });
    const log = output();
    expect(await cmdFleetSessionHandoffs(['show', 'torn', '--json'])).toBe(1);
    expect(lastJson(log)).toMatchObject({ status: 'unavailable', reason: 'session-handoff-reader-failed' });
  });

  it('frames a live checkpoint as one bounded untrusted block', async () => {
    writeJournal('job', [journalRecord('job')]);
    const log = output();
    expect(await cmdFleetSessionHandoffs(['show', 'job', '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED SESSION HANDOFF');
    expect(framed).toContain('END UNTRUSTED SESSION HANDOFF');
    expect(framed).toContain('Do the fake thing');
    // --json carries the same block as `framed` beside the full document.
    expect(await cmdFleetSessionHandoffs(['show', 'job', '--frame=codex', '--json'])).toBe(0);
    const result = lastJson(log);
    expect(result.status).toBe('ok');
    expect(result.framed).toContain('BEGIN UNTRUSTED SESSION HANDOFF');
    expect(result.checkpoint.goal).toBe('Do the fake thing');
  });

  it('frames nothing for a verified-absent or failed read', async () => {
    const log = output();
    expect(await cmdFleetSessionHandoffs(['show', 'missing-job', '--frame', 'claude', '--json'])).toBe(0);
    expect(lastJson(log)).toMatchObject({ status: 'none' });
    expect(lastJson(log)).not.toHaveProperty('framed');
  });

  it('refuses list --frame — the index projects no authored text', async () => {
    const log = output();
    expect(await cmdFleetSessionHandoffs(['list', '--frame', 'claude', '--json'])).toBe(2);
    expect(lastJson(log)).toMatchObject({
      schemaVersion: 1, command: 'session-handoffs', readOnly: true,
      error: { code: 'usage' } });
  });

  it('prints usage on --help and exits 0', async () => {
    const log = output();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await cmdFleetSessionHandoffs(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet session-handoffs');
    expect(err).not.toHaveBeenCalled();
  });

  it('rejects malformed argv as usage — never a dropped argument', async () => {
    const log = output();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const argv of [
      [], ['bogus'], ['list', 'extra'], ['list', '--state'], ['list', '--state', 'bogus'],
      ['list', '--signal', 'bogus'], ['list', '--repo', 'x'], ['list', '--pressure=true'],
      ['list', '--state', 'open', '--state', 'completed'], ['list', '--capabilities'],
      ['list', '--root', '/tmp'], ['list', '--runs-dir', '/tmp'], ['show'],
      ['show', 'a', 'b'], ['show', 'bad id!'], ['show', 'job', '--state', 'open'],
      ['show', 'job', '--frame'], ['show', 'job', '--frame', 'not-a-cli'],
      ['show', 'job', '--frame', 'claude', '--frame', 'codex'],
    ]) {
      expect(await cmdFleetSessionHandoffs(argv)).toBe(2);
    }
    // --json answers the standard read-only refusal envelope on stdout.
    expect(await cmdFleetSessionHandoffs(['list', '--bogus', '--json'])).toBe(2);
    expect(lastJson(log)).toMatchObject({
      schemaVersion: 1, command: 'session-handoffs', readOnly: true,
      error: { code: 'usage' } });
  });
});
