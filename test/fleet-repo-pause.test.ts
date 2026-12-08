import { describe, expect, it } from 'vitest';
import {
  pausedRepoKeys, readReadyRepoPauses, repoKey, REPO_PAUSED,
} from '../src/core/fleet/ready-repo-pause.js';
import {
  derivedRowCodes, marketContext, marketLaneView, parseReadyMarketRows, readyMarketLine,
} from '../src/core/fleet/unfed-market.js';

const NOW_MS = Date.parse('2026-11-26T12:00:00Z');
const READY = 'RQ-T-1\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-T-1.md\n'
  + 'RQ-T-2\tlexicon\tdevin\tmid\t/runs/queue/prompts/RQ-T-2.md\n'
  + 'RQ-T-3\tphantom-secrets\tcodex-personal\tfast\t/runs/queue/prompts/RQ-T-3.md\n';

const shares = (repos: Record<string, unknown>) => JSON.stringify({ at: 1764000000, repos });

describe('repoKey', () => {
  it('ports work_market.repo_key: bare names gain the ashlrai/ owner', () => {
    expect(repoKey('phantom')).toBe('ashlrai/phantom');
    expect(repoKey('Phantom')).toBe('ashlrai/phantom');
    // A bare name outside the enrolled ecosystem still keys — dispatchd's
    // gate does not consult the ecosystem list the way canonicalMarketRepo does.
    expect(repoKey('mylib')).toBe('ashlrai/mylib');
  });

  it('keeps a valid owner/name after lowercasing', () => {
    expect(repoKey('ashlrai/phantom')).toBe('ashlrai/phantom');
    expect(repoKey('UPPER/Name.With_Under')).toBe('upper/name.with_under');
  });

  it('returns null for labels repo_key cannot fullmatch', () => {
    expect(repoKey('')).toBeNull();
    expect(repoKey('foo/bar/baz')).toBeNull();
    expect(repoKey('bad repo!')).toBeNull();
    expect(repoKey('-lead')).toBeNull();
    // Owner segment caps at 39 chars, repo segment at 100.
    expect(repoKey(`${'a'.repeat(40)}/name`)).toBeNull();
    expect(repoKey(`ashlrai/${'b'.repeat(101)}`)).toBeNull();
  });
});

describe('pausedRepoKeys', () => {
  it('returns null on absent, unparseable or shapeless input', () => {
    expect(pausedRepoKeys(null)).toBeNull();
    expect(pausedRepoKeys(undefined)).toBeNull();
    expect(pausedRepoKeys('')).toBeNull();
    expect(pausedRepoKeys('not json')).toBeNull();
    expect(pausedRepoKeys('[]')).toBeNull();
    expect(pausedRepoKeys('{}')).toBeNull();
    expect(pausedRepoKeys('{"repos":[]}')).toBeNull();
    expect(pausedRepoKeys('{"repos":"x"}')).toBeNull();
  });

  it('collects only the repos whose priority is pause', () => {
    const paused = pausedRepoKeys(shares({
      'ashlrai/phantom': { priority: 'pause', score: 0, share: 0 },
      'ashlrai/lexicon': { priority: 'boost', score: 4, share: 0.5 },
      'ashlrai/binshield': { priority: 'normal', score: 2, share: 0.5 },
    }));
    expect(paused).toEqual(new Set(['ashlrai/phantom']));
  });

  it('returns an empty set — evaluated, nothing paused — for a parsed snapshot', () => {
    expect(pausedRepoKeys(shares({}))).toEqual(new Set());
    expect(pausedRepoKeys(shares({ 'ashlrai/phantom': { priority: 'normal' } }))).toEqual(new Set());
  });

  it('skips malformed entries rather than guessing a pause', () => {
    const paused = pausedRepoKeys(shares({
      'ashlrai/phantom': 'pause',
      'ashlrai/lexicon': { priority: 'pause' },
      'ashlrai/locus': { score: 1 },
      'ashlrai/morphkit': null,
    }));
    expect(paused).toEqual(new Set(['ashlrai/lexicon']));
  });
});

describe('readReadyRepoPauses', () => {
  const readText = (files: Record<string, string>) => async (path: string) => files[path] ?? null;
  const SHARES = '/runs/queue/repo-shares.json';

  it('returns undefined without ready text or share evidence', async () => {
    await expect(readReadyRepoPauses('/runs', null, null)).resolves.toBeUndefined();
    await expect(readReadyRepoPauses('/runs', READY, null,
      { io: { readText: async () => null } })).resolves.toBeUndefined();
    await expect(readReadyRepoPauses('/runs', READY, null,
      { io: { readText: readText({ [SHARES]: 'not json' }) } })).resolves.toBeUndefined();
  });

  it('returns an empty set when the shares snapshot pauses nothing', async () => {
    const paused = await readReadyRepoPauses('/runs', READY, null,
      { io: { readText: readText({ [SHARES]: shares({ 'ashlrai/phantom': { priority: 'normal' } }) }) } });
    expect(paused).toEqual(new Set());
  });

  it('marks the jobs whose repo_key the owner paused', async () => {
    // RQ-T-1 and RQ-T-3 pause (phantom, phantom-secrets); RQ-T-2 stays live.
    const paused = await readReadyRepoPauses('/runs', READY, null,
      { io: { readText: readText({ [SHARES]: shares({
        'ashlrai/phantom': { priority: 'pause' },
        'ashlrai/phantom-secrets': { priority: 'pause' },
        'ashlrai/lexicon': { priority: 'boost' },
      }) }) } });
    expect(paused).toEqual(new Set(['RQ-T-1', 'RQ-T-3']));
  });

  it('uses each job\'s first valid row, like dispatchd\'s seen dedup', async () => {
    // RQ-T-1 appears twice: the first row's repo (lexicon, unpaused) decides,
    // so the job is not paused even though its second row names phantom.
    const ready = 'RQ-T-1\tlexicon\tclaude\twork\t/runs/queue/prompts/RQ-T-1.md\n'
      + 'RQ-T-1\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-T-1.md\n';
    const paused = await readReadyRepoPauses('/runs', ready, null,
      { io: { readText: readText({ [SHARES]: shares({ 'ashlrai/phantom': { priority: 'pause' } }) }) } });
    expect(paused).toEqual(new Set());
  });

  it('ignores rows the market would reject and unmappable repo cells', async () => {
    const ready = 'RQ-T-1\t!!!\tclaude\twork\t/runs/queue/prompts/RQ-T-1.md\n'
      + 'RQ-T-2\tphantom\tclaude\tbogus-tier\t/runs/queue/prompts/RQ-T-2.md\n'
      + 'RQ-T-3\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-T-3.md\n';
    const paused = await readReadyRepoPauses('/runs', ready, null,
      { io: { readText: readText({ [SHARES]: shares({ 'ashlrai/phantom': { priority: 'pause' } }) }) } });
    // '!!!' repo_keys to null (never paused); the bogus-tier row is invalid
    // and never reaches the market; only the valid phantom row pauses.
    expect(paused).toEqual(new Set(['RQ-T-3']));
  });
});

describe('repoPaused through the market replay', () => {
  const ctx = marketContext({ slots: '{}', nowMs: NOW_MS })!;
  const rowFor = (repoPauses: ReadonlySet<string> | null) =>
    parseReadyMarketRows(READY, null, null, null, null, null, null, null, null, null, repoPauses).rows;

  it('populates repoPaused from the pause set and leaves clean rows null', () => {
    const rows = rowFor(new Set(['RQ-T-1']));
    expect(rows[0]!.repoPaused).toBe(true);
    expect(rows[1]!.repoPaused ?? null).toBeNull();
    expect(rows[2]!.repoPaused ?? null).toBeNull();
  });

  it('emits repo_paused instead of deferred_after_selection on every lane', () => {
    const [row] = rowFor(new Set(['RQ-T-1']));
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual([REPO_PAUSED]);
  });

  it('reports repo_paused beside genuine market rejections', () => {
    const [row] = rowFor(new Set(['RQ-T-1']));
    // codex-local is a local lane: a claude-hinted row is rejected there, and
    // the pause verdict still reports beside the rejection.
    const view = marketLaneView('codex-local', 0, 2, false, ctx);
    const codes = derivedRowCodes(row!, 'codex-local', view);
    expect(codes).toContain(REPO_PAUSED);
    expect(codes).not.toContain('deferred_after_selection');
  });

  it('precedes every later per-row gate, including the recovery dead codes', () => {
    // dispatchd checks the pause before the claude-recovery drop,
    // ACTIVE_LAUNCHES, retired() and the rest — a row that is paused AND a
    // superseded recovery parent AND still launch-claimed reads repo_paused.
    const dead = new Map([['RQ-T-1', 'recovery_superseded']]);
    const [row] = parseReadyMarketRows(READY, null, null, null, null, null, dead,
      null, new Set(['RQ-T-1']), null, new Set(['RQ-T-1'])).rows;
    expect(row!.repoPaused).toBe(true);
    expect(row!.activeAttempt).toBe(true);
    expect(row!.deadCode).toBe('recovery_superseded');
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual([REPO_PAUSED]);
  });

  it('leaves rows unchanged when no pause evidence is supplied', () => {
    const [row] = rowFor(null);
    expect(row!.repoPaused ?? null).toBeNull();
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual(['deferred_after_selection']);
  });

  it('readyMarketLine resolves the same repoPaused field', () => {
    const row = readyMarketLine(READY.split('\n')[0]!, null, null, null, null, null,
      null, null, null, null, new Set(['RQ-T-1']));
    expect(row !== null && row !== 'invalid' ? row.repoPaused : null).toBe(true);
  });
});
