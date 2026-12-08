import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PRECHECK_PARKED, parkKey, readReadyParks, specDumpJson,
} from '../src/core/fleet/ready-precheck-park.js';
import { currentUnfed } from '../src/core/fleet/unfed-capacity.js';
import {
  derivedRowCodes, marketContext, marketLaneView, parseReadyMarketRows, readyMarketLine,
} from '../src/core/fleet/unfed-market.js';

const NOW_MS = Date.parse('2026-11-26T12:00:00Z');
const NOW_S = NOW_MS / 1000;
const READY = 'RQ-P-1\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-P-1.md\n'
  + 'RQ-P-2\tphantom\tdevin\tmid\t/runs/queue/prompts/RQ-P-2.md\n'
  + 'RQ-P-3\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-P-3.md\t{"impact":2,"preferred_lane":"claude","needs":["git"]}\n';
const ROUTER_Q = '- READY RQ-P-4 (P1, preferred_lane=codex-personal, needs=git|gh, impact=2.5): do x\n';
const READY_ENV = 'RQ-P-4\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-P-4.md\n';
const PROMPT_1 = 'Job RQ-P-1 (pool claude, tier work, repo phantom). Task from the Ashlr router queue, verbatim:\n\n'
  + 'RQ-P-1 (P1): do the thing now please\n';
const PROMPT_2 = 'RQ-P-2 (P2): another task body for hashing\n';
const PROMPT_3 = 'RQ-P-3 (P3): third task body for hashing\n';
const PROMPT_4 = 'RQ-P-4 (P1): envelope task body\n';
const BODIES: Record<string, string> = {
  '/runs/queue/prompts/RQ-P-1.md': PROMPT_1,
  '/runs/queue/prompts/RQ-P-2.md': PROMPT_2,
  '/runs/queue/prompts/RQ-P-3.md': PROMPT_3,
  '/runs/queue/prompts/RQ-P-4.md': PROMPT_4,
};
const io = {
  readPrompt: async (path: string) => BODIES[path] ?? '',
  readText: async () => null,
};
const stateWith = (entries: Record<string, unknown>) => JSON.stringify(entries);

// dispatchd's normalized line for RQ-P-1 when the market chose `claude`:
// the five raw cells with the lane column overwritten plus the re-dumped
// requirements spec — exactly what park_key hashes.
const NORM_1_CLAUDE = 'RQ-P-1\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-P-1.md'
  + '\t{"preferred_lane":"claude","needs":[],"repo":"phantom"}';
const DIGEST_1_CLAUDE = 'c5fa5d073d1c7ca821d77b24d2d704bd73948d6e6049e3de7247b82d500e65c8';
const DIGEST_1_DEVIN = '69146852920a5aa87d8a1eea31d4b05efb4a902909479069097c53a8ddd52716';
const DIGEST_2_DEVIN = '4d5004b05d609a835915071d79b9c93b405b071cb68c002407775fda2ae97324';
const DIGEST_3_CLAUDE = '8a01e9a69907ce4a6d3ec4a11b12539c193dd37f8f233becf5887cce450d1caa';
const DIGEST_4_CODEX = 'b0196b40cb963b49383e75b2d3c87ffaf9f96ab5634bca97eeba695c6de7bfb5';

const parkEntry = (key: string, over: Record<string, unknown> = {}) => ({
  key, count: 1, retry_at: NOW_S + 120, code: 13, reason: 'precheck_failed', ...over,
});

describe('parkKey', () => {
  // Every expected digest was computed by running contrib/mac/launch_precheck.py
  // park_key on dispatchd's normalized line — the port must match byte for byte.
  it('matches launch_precheck.park_key for the normalized line + prompt', () => {
    expect(parkKey(NORM_1_CLAUDE, PROMPT_1)).toBe(DIGEST_1_CLAUDE);
    expect(parkKey(NORM_1_CLAUDE.replace('\tclaude\t', '\tdevin\t'), PROMPT_1)).toBe(DIGEST_1_DEVIN);
  });

  it('is lane-, line- and prompt-sensitive — that is what makes it a queue-input key', () => {
    expect(parkKey(NORM_1_CLAUDE, PROMPT_1)).not.toBe(parkKey(NORM_1_CLAUDE, `${PROMPT_1}x`));
    expect(parkKey(NORM_1_CLAUDE, PROMPT_1)).not.toBe(parkKey(NORM_1_CLAUDE.replace('RQ-P-1', 'RQ-P-9'), PROMPT_1));
    expect(parkKey(NORM_1_CLAUDE, 'unicode café 😀 prompt\n'))
      .toBe('ad6844aad7849422a25bfce6e945993e645508d87a0266a0e070484f8e7bc9c8');
  });
});

describe('specDumpJson', () => {
  it('re-dumps a spec-less row like requirements({}) — lane column becomes preferred_lane', () => {
    expect(specDumpJson(READY.split('\n')[0]!.split('\t'), null, 'RQ-P-1'))
      .toBe('{"preferred_lane":"claude","needs":[],"repo":"phantom"}');
    expect(specDumpJson('RQ-P-9\tphantom\t\twork\t/p.md'.split('\t'), null, 'RQ-P-9'))
      .toBe('{"preferred_lane":null,"needs":[],"repo":"phantom"}');
  });

  it('preserves spec member order and appends repo last like requirements()', () => {
    expect(specDumpJson(READY.split('\n')[2]!.split('\t'), null, 'RQ-P-3'))
      .toBe('{"impact":2,"preferred_lane":"claude","needs":["git"],"repo":"phantom"}');
  });

  it('keeps impact int-vs-float lexemes like Python json.dumps', () => {
    const base = 'RQ-P-5\tphantom\tclaude\twork\t/p.md';
    expect(specDumpJson(`${base}\t{"impact":2.0}`.split('\t'), null, 'RQ-P-5'))
      .toContain('"impact":2.0');
    expect(specDumpJson(`${base}\t{"impact":1e3}`.split('\t'), null, 'RQ-P-5'))
      .toContain('"impact":1000.0');
    expect(specDumpJson(`${base}\t{"impact":0.00001}`.split('\t'), null, 'RQ-P-5'))
      .toContain('"impact":1e-05');
    expect(specDumpJson(`${base}\t{"impact":"abc"}`.split('\t'), null, 'RQ-P-5')).toBeNull();
  });

  it('reproduces from_envelope dumps — no repo member, impact always float', () => {
    expect(specDumpJson(READY_ENV.split('\t'), ROUTER_Q, 'RQ-P-4'))
      .toBe('{"preferred_lane":"codex-personal","needs":["git","gh"],"priority":"P1","impact":2.5}');
  });

  it('returns null where the dump cannot be reproduced byte-exact', () => {
    expect(specDumpJson('RQ-P-6\tphantom\tclaude\twork\t/p.md\tnot json'.split('\t'), null, 'RQ-P-6')).toBeNull();
    expect(specDumpJson('RQ-P-7\tphantom\tclaude\twork\t/p.md\t[1,2]'.split('\t'), null, 'RQ-P-7')).toBeNull();
    expect(specDumpJson('RQ-P-8\tphantom\tclaude\twork'.split('\t'), null, 'RQ-P-8')).toBeNull();
  });
});

describe('readReadyParks', () => {
  const stateFor = (entries: Record<string, unknown>) => stateWith(entries);

  it('returns undefined without ready text', async () => {
    await expect(readReadyParks('/runs', null, null, { io, now: NOW_MS })).resolves.toBeUndefined();
  });

  it('returns an empty map for comment-only ready text and missing state', async () => {
    await expect(readReadyParks('/runs', '# nothing\n', null, { io, now: NOW_MS })).resolves.toEqual(new Map());
    await expect(readReadyParks('/runs', READY, null, { io, now: NOW_MS })).resolves.toEqual(new Map());
  });

  it('names the lane whose normalized-line key still matches while retry_at is future', async () => {
    const parks = await readReadyParks('/runs', READY, null, {
      now: NOW_MS,
      io: {
        ...io,
        readText: async (path: string) => path.endsWith('precheck-parked.json')
          ? stateFor({
            'RQ-P-1': parkEntry(DIGEST_1_CLAUDE),
            'RQ-P-2': parkEntry(DIGEST_2_DEVIN),
            'RQ-P-3': parkEntry(DIGEST_3_CLAUDE),
          })
          : null,
      },
    });
    expect(parks?.get('RQ-P-1')).toBe('claude');
    expect(parks?.get('RQ-P-2')).toBe('devin');
    expect(parks?.get('RQ-P-3')).toBe('claude');
  });

  it('names the lane the entry was minted under — the verdict is per-lane', async () => {
    // The entry's key matches the normalized line only when the market
    // chooses devin; the verdict names that lane so derivedRowCodes emits
    // the park on devin's view alone.
    const parks = await readReadyParks('/runs', READY, null, {
      now: NOW_MS,
      io: { ...io, readText: async (path: string) => path.endsWith('precheck-parked.json') ? stateFor({ 'RQ-P-1': parkEntry(DIGEST_1_DEVIN) }) : null },
    });
    expect(parks?.get('RQ-P-1')).toBe('devin');
    const none = await readReadyParks('/runs', READY, null, {
      now: NOW_MS,
      io: { ...io, readText: async (path: string) => path.endsWith('precheck-parked.json') ? stateFor({ 'RQ-P-1': parkEntry('f'.repeat(64)) }) : null },
    });
    expect(none?.size).toBe(0);
  });

  it('a stale key — edited prompt, spec or lane column — yields no verdict', async () => {
    const edited = await readReadyParks('/runs', READY, null, {
      now: NOW_MS,
      io: {
        readPrompt: async (path: string) => path.endsWith('RQ-P-1.md') ? `${PROMPT_1}edited\n` : (BODIES[path] ?? ''),
        readText: async (path: string) => path.endsWith('precheck-parked.json') ? stateFor({ 'RQ-P-1': parkEntry(DIGEST_1_CLAUDE) }) : null,
      },
    });
    expect(edited?.size).toBe(0);
    const respec = 'RQ-P-1\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-P-1.md\t{"impact":3}\n';
    const changed = await readReadyParks('/runs', respec, null, {
      now: NOW_MS,
      io: { ...io, readText: async (path: string) => path.endsWith('precheck-parked.json') ? stateFor({ 'RQ-P-1': parkEntry(DIGEST_1_CLAUDE) }) : null },
    });
    expect(changed?.size).toBe(0);
  });

  it('expires the hold once retry_at passes and ignores non-object entries', async () => {
    const due = await readReadyParks('/runs', READY, null, {
      now: NOW_MS + 121_000,
      io: { ...io, readText: async (path: string) => path.endsWith('precheck-parked.json') ? stateFor({ 'RQ-P-1': parkEntry(DIGEST_1_CLAUDE) }) : null },
    });
    expect(due?.size).toBe(0);
    const malformed = await readReadyParks('/runs', READY, null, {
      now: NOW_MS,
      io: { ...io, readText: async (path: string) => path.endsWith('precheck-parked.json')
        ? stateFor({ 'RQ-P-1': 'not-a-dict', 'RQ-P-2': parkEntry('wrong'), 'RQ-P-3': parkEntry(DIGEST_3_CLAUDE, { retry_at: 'soon' }) })
        : null },
    });
    expect(malformed?.size).toBe(0);
  });

  it('fails open like jload on malformed or non-object state', async () => {
    for (const text of ['not json', 'null', '[1,2]', '"x"', '5']) {
      const parks = await readReadyParks('/runs', READY, null, {
        now: NOW_MS,
        io: { ...io, readText: async () => text },
      });
      expect(parks?.size).toBe(0);
    }
  });

  it('resolves envelope specs for spec-less rows like the routed pass', async () => {
    const parks = await readReadyParks('/runs', READY_ENV, ROUTER_Q, {
      now: NOW_MS,
      io: {
        ...io,
        readText: async (path: string) => path.endsWith('precheck-parked.json')
          ? stateFor({ 'RQ-P-4': parkEntry(DIGEST_4_CODEX) }) : null,
      },
    });
    expect(parks?.get('RQ-P-4')).toBe('codex-personal');
  });

  it('a prompt cell that does not resolve contributes no verdict', async () => {
    const parks = await readReadyParks('/runs', READY, null, {
      now: NOW_MS,
      io: { readPrompt: async () => '', readText: async (path: string) => path.endsWith('precheck-parked.json') ? stateFor({ 'RQ-P-1': parkEntry(DIGEST_1_CLAUDE) }) : null },
    });
    expect(parks?.size).toBe(0);
  });

  it('never probes prompts or specs for jobs the park ledger does not track', async () => {
    const seen: string[] = [];
    const parks = await readReadyParks('/runs', READY, null, {
      now: NOW_MS,
      io: {
        readPrompt: async (path: string) => { seen.push(path); return BODIES[path] ?? ''; },
        readText: async (path: string) => path.endsWith('precheck-parked.json') ? stateFor({ 'RQ-P-2': parkEntry(DIGEST_2_DEVIN) }) : null,
      },
    });
    expect(seen).toEqual(['/runs/queue/prompts/RQ-P-2.md']);
    expect(parks?.size).toBe(1);
  });
});

describe('precheck_parked through the market replay', () => {
  const ctx = marketContext({ slots: '{}', nowMs: NOW_MS })!;
  const parks = new Map([
    ['RQ-P-1', 'claude'],
    ['RQ-P-2', 'devin'],
  ]);
  // parks is the sixteenth positional argument, after launchHolds.
  const rowFor = (map: ReadonlyMap<string, string> | null = parks) =>
    parseReadyMarketRows(READY, null, null, null, null, null, null, null, null, null, null, null, null, null, null, map).rows;

  it('populates parkedLane from the map and leaves clean rows null', () => {
    const rows = rowFor();
    expect(rows[0]!.parkedLane).toBe('claude');
    expect(rows[1]!.parkedLane).toBe('devin');
    expect(rows[2]!.parkedLane ?? null).toBeNull();
  });

  it('emits precheck_parked only on the lane whose key still matches', () => {
    const [row] = rowFor();
    const claude = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', claude)).toEqual([PRECHECK_PARKED]);
    // The same row viewed through another lane is not the lane the park
    // key was minted under — dispatchd would re-run its precheck there.
    const devin = marketLaneView('devin', 0, 2, false, ctx);
    const codes = derivedRowCodes(row!, 'devin', devin);
    expect(codes).not.toContain(PRECHECK_PARKED);
    expect(codes).toContain('deferred_after_selection');
    const [second] = rowFor().slice(1);
    expect(derivedRowCodes(second!, 'devin', devin)).toEqual([PRECHECK_PARKED]);
  });

  it('keeps genuine market rejections and never appends the park beside them', () => {
    const [row] = rowFor();
    const view = marketLaneView('codex-local', 0, 2, false, ctx);
    const codes = derivedRowCodes(row!, 'codex-local', view);
    expect(codes).toContain('tier_unavailable');
    expect(codes).not.toContain(PRECHECK_PARKED);
    expect(codes).not.toContain('deferred_after_selection');
  });

  it('yields to pacing, worktree and launch_hold, matching dispatchd order', () => {
    const view = marketLaneView('claude', 0, 2, false, ctx);
    const pacingCtx = marketContext({
      slots: '{}',
      budget: JSON.stringify({ claude: { weekly_used_pct: 70, reset_at: NOW_MS / 1000 + 3.5 * 86400 } }),
      nowMs: NOW_MS,
    })!;
    const [row] = rowFor();
    const pacingView = marketLaneView('claude', 0, 2, false, pacingCtx);
    expect(derivedRowCodes(row!, 'claude', pacingView)).toEqual(['quota_pacing']);
    const wt = new Map([['RQ-P-1', 'worktree_pending_reap']]);
    const [wtRow] = parseReadyMarketRows(READY, null, null, null, null, null, null, wt, null, null, null, null, null, null, null, parks).rows;
    expect(derivedRowCodes(wtRow!, 'claude', view)).toEqual(['worktree_pending_reap']);
    const holds = new Map([['RQ-P-1', 'launch_retry_wait']]);
    const [holdRow] = parseReadyMarketRows(READY, null, null, null, null, null, null, null, null, null, null, null, null, null, holds, parks).rows;
    expect(derivedRowCodes(holdRow!, 'claude', view)).toEqual(['launch_retry_wait']);
  });

  it('leaves rows unchanged when no park evidence is supplied', () => {
    const [row] = rowFor(null);
    expect(row!.parkedLane ?? null).toBeNull();
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual(['deferred_after_selection']);
  });

  it('readyMarketLine resolves the same parkedLane field', () => {
    const row = readyMarketLine(READY.split('\n')[0]!, null, null, null, null, null, null, null, null, null, null, null, null, null, null, parks);
    expect(row !== null && row !== 'invalid' ? row.parkedLane : null).toBe('claude');
  });
});

describe('precheck_parked through currentUnfed', () => {
  const row = (job: string, lane: string) => [job, 'phantom', lane, 'work', `/q/prompts/${job}.md`].join('\t');
  const statusWith = (lanes: Record<string, unknown>) => JSON.stringify({ lanes });
  const LANES = {
    claude: { running: 0, target: 2, held: false },
    devin: { running: 0, target: 2, held: false },
  };

  it('names the park on the matching lane view only', () => {
    const report = currentUnfed(statusWith(LANES), row('RQ-A', 'claude') + '\n', {
      slots: '{}',
      parks: new Map([['RQ-A', 'claude']]),
      nowMs: NOW_MS,
    });
    const claude = report.resources.find(r => r.lane === 'claude')!;
    expect(claude.hintedBlocked?.[PRECHECK_PARKED]).toBe(1);
    expect(claude.hintedBlocked?.['deferred_after_selection']).toBeUndefined();
    const devin = report.resources.find(r => r.lane === 'devin')!;
    expect(devin.blocked[PRECHECK_PARKED]).toBeUndefined();
    expect(devin.blocked['deferred_after_selection']).toBe(1);
    // The row is not parked on devin's view, so it still counts feedable
    // there — the park holds only the lane its key was minted under.
    expect(devin.feedable).toBe(1);
    expect(claude.feedable).toBe(0);
  });

  it('retains a leading UTF-8 BOM when hashing prompt files on disk to match dispatchd rd()', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'phantom-precheck-bom-'));
    try {
      await mkdir(join(dir, 'queue'), { recursive: true });
      const promptPath = join(dir, 'RQ-BOM-1.md');
      const body = 'RQ-BOM-1 (P1): prompt with leading UTF-8 BOM\n';
      await writeFile(promptPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body, 'utf8')]));
      const readyLine = `RQ-BOM-1\tphantom\tclaude\twork\t${promptPath}\n`;
      const normLine = `RQ-BOM-1\tphantom\tclaude\twork\t${promptPath}\t{"preferred_lane":"claude","needs":[],"repo":"phantom"}`;
      // Python's open(..., encoding='utf-8').read() retains '\uFEFF' in the hashed text.
      const bomKey = parkKey(normLine, `\uFEFF${body}`);
      const noBomKey = parkKey(normLine, body);
      expect(bomKey).not.toBe(noBomKey);

      await writeFile(join(dir, 'queue', 'precheck-parked.json'), stateWith({ 'RQ-BOM-1': parkEntry(bomKey) }));
      const parks = await readReadyParks(dir, readyLine, null, { now: NOW_MS });
      expect(parks?.get('RQ-BOM-1')).toBe('claude');
      // A park keyed without the BOM must not match a BOM-prefixed prompt file.
      await writeFile(join(dir, 'queue', 'precheck-parked.json'), stateWith({ 'RQ-BOM-1': parkEntry(noBomKey) }));
      const mismatched = await readReadyParks(dir, readyLine, null, { now: NOW_MS });
      expect(mismatched?.has('RQ-BOM-1')).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
