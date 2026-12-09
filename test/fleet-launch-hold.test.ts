import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  LAUNCH_GAVE_UP, LAUNCH_RETRY_WAIT, launchHoldVerdict, launchRetryKey, readReadyLaunchHolds,
} from '../src/core/fleet/ready-launch-hold.js';
import { currentUnfed } from '../src/core/fleet/unfed-capacity.js';
import {
  derivedRowCodes, marketContext, marketLaneView, parseReadyMarketRows, readyMarketLine,
} from '../src/core/fleet/unfed-market.js';

const NOW_MS = Date.parse('2026-11-26T12:00:00Z');
const NOW_S = NOW_MS / 1000;
const READY = 'RQ-T-1\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-T-1.md\n'
  + 'RQ-T-2\tphantom\tdevin\tmid\t/runs/queue/prompts/RQ-T-2.md\n'
  + 'RQ-T-3\tphantom\tcodex-personal\tfast\t/runs/queue/prompts/RQ-T-3.md\n';
const PROMPT_1 = 'Job RQ-T-1 (pool claude, tier work, repo phantom). Task from the Ashlr router queue, verbatim:\n\n'
  + 'RQ-T-1 (P1): do the thing now please\n';
const PROMPT_2 = 'RQ-T-2 (P2): another task body for hashing\n';
const PROMPT_3 = 'RQ-T-3 (P3): third task body for hashing\n';
const BODIES: Record<string, string> = {
  '/runs/queue/prompts/RQ-T-1.md': PROMPT_1,
  '/runs/queue/prompts/RQ-T-2.md': PROMPT_2,
  '/runs/queue/prompts/RQ-T-3.md': PROMPT_3,
};
const io = {
  readPrompt: async (path: string) => BODIES[path] ?? '',
  readText: async () => null,
};
const stateWith = (entries: Record<string, unknown>) => JSON.stringify(entries);

describe('launchRetryKey', () => {
  // Every expected digest was computed by running contrib/mac/launch_precheck.py
  // park_key on the same inputs — the port must match byte for byte.
  it('matches launch_precheck.park_key for the job+prompt identity', () => {
    expect(launchRetryKey('RQ-T-1', PROMPT_1))
      .toBe('3883443c088cc07479e63362f9b5f126a5a3d741ce2c8655f785a246ad7871e9');
    expect(launchRetryKey('RQ-T-2', 'unicode café 😀 prompt\n'))
      .toBe('f9918da71c1d0a696a9b0172107e20d25e75b1b8515e9a9b064f08176b385c24');
  });

  it('is prompt- and job-sensitive — that is what makes it a queue-input key', () => {
    expect(launchRetryKey('RQ-T-1', PROMPT_1)).not.toBe(launchRetryKey('RQ-T-1', `${PROMPT_1}x`));
    expect(launchRetryKey('RQ-T-1', PROMPT_1)).not.toBe(launchRetryKey('RQ-T-2', PROMPT_1));
  });
});

describe('launchHoldVerdict', () => {
  const key = launchRetryKey('RQ-T-1', PROMPT_1);
  const entry = (over: Record<string, unknown> = {}) => ({
    key, attempts: 1, reason: 'launch_script_error', gave_up: false,
    retry_at: NOW_S + 120, ...over,
  });

  it('returns null without a state entry or on a key mismatch', () => {
    expect(launchHoldVerdict({}, 'RQ-T-1', key, NOW_S)).toBeNull();
    expect(launchHoldVerdict({ 'RQ-T-1': entry({ key: 'other' }) }, 'RQ-T-1', key, NOW_S)).toBeNull();
    expect(launchHoldVerdict({ 'RQ-T-1': 'not-a-dict' }, 'RQ-T-1', key, NOW_S)).toBeNull();
    expect(launchHoldVerdict({ 'RQ-T-1': entry() }, 'RQ-T-2', key, NOW_S)).toBeNull();
  });

  it('reports the backoff wait while retry_at is still in the future', () => {
    expect(launchHoldVerdict({ 'RQ-T-1': entry() }, 'RQ-T-1', key, NOW_S)).toBe(LAUNCH_RETRY_WAIT);
    expect(launchHoldVerdict({ 'RQ-T-1': entry({ retry_at: NOW_S }) }, 'RQ-T-1', key, NOW_S)).toBeNull();
    expect(launchHoldVerdict({ 'RQ-T-1': entry({ retry_at: NOW_S - 1 }) }, 'RQ-T-1', key, NOW_S)).toBeNull();
  });

  it('reports gave_up permanently once the budget is spent', () => {
    const gave = entry({ gave_up: true, retry_at: null, attempts: 3 });
    expect(launchHoldVerdict({ 'RQ-T-1': gave }, 'RQ-T-1', key, NOW_S)).toBe(LAUNCH_GAVE_UP);
    expect(launchHoldVerdict({ 'RQ-T-1': gave }, 'RQ-T-1', key, NOW_S + 1e9)).toBe(LAUNCH_GAVE_UP);
  });

  it('treats non-numeric retry_at and falsy gave_up like dispatchd', () => {
    expect(launchHoldVerdict({ 'RQ-T-1': entry({ retry_at: 'soon' }) }, 'RQ-T-1', key, NOW_S)).toBeNull();
    expect(launchHoldVerdict({ 'RQ-T-1': entry({ gave_up: 0 }) }, 'RQ-T-1', key, NOW_S)).toBe(LAUNCH_RETRY_WAIT);
    expect(launchHoldVerdict({ 'RQ-T-1': entry({ gave_up: [] }) }, 'RQ-T-1', key, NOW_S)).toBe(LAUNCH_RETRY_WAIT);
  });
});

describe('readReadyLaunchHolds', () => {
  const key1 = launchRetryKey('RQ-T-1', PROMPT_1);
  const stateFor = (over: Record<string, unknown> = {}) => stateWith({
    'RQ-T-1': { key: key1, attempts: 1, reason: 'launch_script_error', gave_up: false, retry_at: NOW_S + 120, ...over },
  });

  it('returns undefined without ready text', async () => {
    await expect(readReadyLaunchHolds('/runs', null, null, { io, now: NOW_MS })).resolves.toBeUndefined();
  });

  it('returns an empty map for comment-only ready text and missing state', async () => {
    await expect(readReadyLaunchHolds('/runs', '# nothing\n', null, { io, now: NOW_MS })).resolves.toEqual(new Map());
    await expect(readReadyLaunchHolds('/runs', READY, null, { io, now: NOW_MS })).resolves.toEqual(new Map());
  });

  it('names the backoff wait and the spent budget for matching keys', async () => {
    const holds = await readReadyLaunchHolds('/runs', READY, null, {
      now: NOW_MS,
      io: { ...io, readText: async () => stateFor() },
    });
    expect(holds?.get('RQ-T-1')).toBe(LAUNCH_RETRY_WAIT);
    expect(holds?.has('RQ-T-2')).toBe(false);
    const gave = await readReadyLaunchHolds('/runs', READY, null, {
      now: NOW_MS,
      io: { ...io, readText: async () => stateFor({ gave_up: true, retry_at: null, attempts: 3 }) },
    });
    expect(gave?.get('RQ-T-1')).toBe(LAUNCH_GAVE_UP);
  });

  it('fails open like jload on malformed or non-object state', async () => {
    for (const text of ['not json', 'null', '[1,2]', '"x"', '5']) {
      const holds = await readReadyLaunchHolds('/runs', READY, null, {
        now: NOW_MS,
        io: { ...io, readText: async () => text },
      });
      expect(holds?.size).toBe(0);
    }
  });

  it('a stale key — edited prompt or relaunch — yields no verdict', async () => {
    const holds = await readReadyLaunchHolds('/runs', READY, null, {
      now: NOW_MS,
      io: {
        readPrompt: async (path: string) => path.endsWith('RQ-T-1.md') ? `${PROMPT_1}edited\n` : (BODIES[path] ?? ''),
        readText: async () => stateFor(),
      },
    });
    expect(holds?.size).toBe(0);
  });

  it('a prompt cell that does not resolve contributes no verdict', async () => {
    const holds = await readReadyLaunchHolds('/runs', READY, null, {
      now: NOW_MS,
      io: { readPrompt: async () => '', readText: async () => stateFor() },
    });
    expect(holds?.size).toBe(0);
  });

  it('expires the wait once retry_at passes', async () => {
    const holds = await readReadyLaunchHolds('/runs', READY, null, {
      now: NOW_MS + 121_000,
      io: { ...io, readText: async () => stateFor() },
    });
    expect(holds?.size).toBe(0);
  });

  it('reads each tracked job\'s prompt cell once and dedupes repeated jobs', async () => {
    const seen: string[] = [];
    const ready = READY + 'RQ-T-1\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-T-1.md\n';
    const keys = {
      'RQ-T-1': launchRetryKey('RQ-T-1', PROMPT_1),
      'RQ-T-2': launchRetryKey('RQ-T-2', PROMPT_2),
      'RQ-T-3': launchRetryKey('RQ-T-3', PROMPT_3),
    };
    const state = stateWith(Object.fromEntries(Object.entries(keys).map(([job, key]) => [
      job, { key, attempts: 1, reason: 'launch_script_error', gave_up: false, retry_at: NOW_S + 120 },
    ])));
    const holds = await readReadyLaunchHolds('/runs', ready, null, {
      now: NOW_MS,
      io: {
        readPrompt: async (path: string) => { seen.push(path); return BODIES[path] ?? ''; },
        readText: async () => state,
      },
    });
    expect(seen).toEqual(['/runs/queue/prompts/RQ-T-1.md', '/runs/queue/prompts/RQ-T-2.md', '/runs/queue/prompts/RQ-T-3.md']);
    expect(holds?.size).toBe(3);
  });

  it('never probes prompts for jobs the retry ledger does not track', async () => {
    const seen: string[] = [];
    await readReadyLaunchHolds('/runs', READY, null, {
      now: NOW_MS,
      io: {
        readPrompt: async (path: string) => { seen.push(path); return BODIES[path] ?? ''; },
        readText: async () => stateFor(),
      },
    });
    expect(seen).toEqual(['/runs/queue/prompts/RQ-T-1.md']);
  });

  it('retains a leading UTF-8 BOM when hashing prompt files on disk to match dispatchd rd()', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'phantom-launch-hold-bom-'));
    try {
      await mkdir(join(dir, 'queue', 'prompts'), { recursive: true });
      const promptPath = join(dir, 'queue', 'prompts', 'RQ-BOM-1.md');
      const body = 'RQ-BOM-1 (P1): prompt with leading UTF-8 BOM\n';
      await writeFile(promptPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body, 'utf8')]));
      const readyLine = `RQ-BOM-1\tphantom\tclaude\twork\t${promptPath}\n`;
      // Python's open(..., encoding='utf-8').read() retains '\uFEFF' in the hashed text.
      const bomKey = launchRetryKey('RQ-BOM-1', `\uFEFF${body}`);
      const noBomKey = launchRetryKey('RQ-BOM-1', body);
      expect(bomKey).not.toBe(noBomKey);
      const entry = (key: string) => stateWith({
        'RQ-BOM-1': { key, attempts: 1, reason: 'launch_script_error', gave_up: false, retry_at: NOW_S + 120 },
      });
      await writeFile(join(dir, 'queue', 'launch-retries.json'), entry(bomKey));
      const holds = await readReadyLaunchHolds(dir, readyLine, null, { now: NOW_MS });
      expect(holds?.get('RQ-BOM-1')).toBe(LAUNCH_RETRY_WAIT);
      // A hold keyed without the BOM must not match a BOM-prefixed prompt file.
      await writeFile(join(dir, 'queue', 'launch-retries.json'), entry(noBomKey));
      const mismatched = await readReadyLaunchHolds(dir, readyLine, null, { now: NOW_MS });
      expect(mismatched?.has('RQ-BOM-1')).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('launch_hold through the market replay', () => {
  const ctx = marketContext({ slots: '{}', nowMs: NOW_MS })!;
  const holds = new Map([
    ['RQ-T-1', LAUNCH_RETRY_WAIT],
    ['RQ-T-2', LAUNCH_GAVE_UP],
  ]);
  // launchHolds is the fifteenth positional argument, after precheckSkips.
  const rowFor = (map: ReadonlyMap<string, string> | null = holds) =>
    parseReadyMarketRows(READY, null, null, null, null, null, null, null, null, null, null, null, null, null, map).rows;

  it('populates launchHold from the map and leaves clean rows null', () => {
    const rows = rowFor();
    expect(rows[0]!.launchHold).toBe(LAUNCH_RETRY_WAIT);
    expect(rows[1]!.launchHold).toBe(LAUNCH_GAVE_UP);
    expect(rows[2]!.launchHold ?? null).toBeNull();
  });

  it('replaces deferred_after_selection on every lane view', () => {
    const [row] = rowFor();
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual([LAUNCH_RETRY_WAIT]);
    const devin = marketLaneView('devin', 0, 2, false, ctx);
    const [gave] = rowFor().slice(1);
    expect(derivedRowCodes(gave!, 'devin', devin)).toEqual([LAUNCH_GAVE_UP]);
  });

  it('keeps genuine market rejections and never appends the hold beside them', () => {
    // dispatchd consults launch_hold only after the market chose a lane —
    // a row carrying rejections was never chosen, so it keeps them alone.
    const [row] = rowFor();
    const view = marketLaneView('codex-local', 0, 2, false, ctx);
    const codes = derivedRowCodes(row!, 'codex-local', view);
    expect(codes).toContain('tier_unavailable');
    expect(codes).not.toContain(LAUNCH_RETRY_WAIT);
    expect(codes).not.toContain('deferred_after_selection');
  });

  it('keeps quota_pacing when the pacing gate already deferred the row', () => {
    // Half the weekly window remains: elapsed 0.5 paces routine work to 60%.
    const pacingCtx = marketContext({
      slots: '{}',
      budget: JSON.stringify({ claude: { weekly_used_pct: 70, reset_at: NOW_MS / 1000 + 3.5 * 86400 } }),
      nowMs: NOW_MS,
    })!;
    const [row] = rowFor();
    const view = marketLaneView('claude', 0, 2, false, pacingCtx);
    // dispatchd checks pacing before launch_hold: the row keeps
    // quota_pacing, never reaching the hold verdict.
    expect(derivedRowCodes(row!, 'claude', view)).toEqual(['quota_pacing']);
  });

  it('yields to pacing and the worktree mark, matching dispatchd order', () => {
    const view = marketLaneView('claude', 0, 2, false, ctx);
    // A worktree-blocked row keeps worktree_pending_reap: dispatchd checks
    // the mark before launch_hold, so the hold is never consulted.
    const wt = new Map([['RQ-T-1', 'worktree_pending_reap']]);
    const [wtRow] = parseReadyMarketRows(READY, null, null, null, null, null, null, wt, null, null, null, null, null, null, holds).rows;
    expect(derivedRowCodes(wtRow!, 'claude', view)).toEqual(['worktree_pending_reap']);
    // Every earlier dead-supply/dead verdict keeps its precedence too.
    const skips = new Map([['RQ-T-1', 'task_empty_repeat_24h']]);
    const [skipRow] = parseReadyMarketRows(READY, null, null, null, null, skips, null, null, null, null, null, null, null, null, holds).rows;
    expect(derivedRowCodes(skipRow!, 'claude', view)).toEqual(['task_empty_repeat_24h']);
    const active = new Set(['RQ-T-1']);
    const [activeRow] = parseReadyMarketRows(READY, null, null, null, null, null, null, null, active, null, null, null, null, null, holds).rows;
    expect(derivedRowCodes(activeRow!, 'claude', view)).toEqual(['active_attempt']);
  });

  it('leaves rows unchanged when no hold evidence is supplied', () => {
    const [row] = rowFor(null);
    expect(row!.launchHold ?? null).toBeNull();
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual(['deferred_after_selection']);
  });

  it('readyMarketLine resolves the same launchHold field', () => {
    const row = readyMarketLine(READY.split('\n')[0]!, null, null, null, null, null, null, null, null, null, null, null, null, null, holds);
    expect(row !== null && row !== 'invalid' ? row.launchHold : null).toBe(LAUNCH_RETRY_WAIT);
  });
});

describe('launch_hold through currentUnfed', () => {
  const row = (job: string, lane: string) => [job, 'phantom', lane, 'work', `/q/prompts/${job}.md`].join('\t');
  const statusWith = (lanes: Record<string, unknown>) => JSON.stringify({ lanes });
  const LANES = {
    claude: { running: 0, target: 2, held: false },
    'codex-personal': { running: 0, target: 2, held: false },
  };

  it('names the hold instead of feedable deferred_after_selection', () => {
    const report = currentUnfed(statusWith(LANES), row('RQ-A', 'claude') + '\n', {
      slots: '{}',
      launchHolds: new Map([['RQ-A', LAUNCH_RETRY_WAIT]]),
      nowMs: NOW_MS,
    });
    const claude = report.resources.find(r => r.lane === 'claude')!;
    expect(claude.hintedBlocked?.[LAUNCH_RETRY_WAIT]).toBe(1);
    expect(claude.hintedBlocked?.['deferred_after_selection']).toBeUndefined();
    const personal = report.resources.find(r => r.lane === 'codex-personal')!;
    expect(personal.blocked[LAUNCH_RETRY_WAIT]).toBe(1);
    expect(personal.blocked['deferred_after_selection']).toBeUndefined();
    expect(personal.feedable).toBe(0);
  });
});
