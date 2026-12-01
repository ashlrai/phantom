import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  foldModelCapsCells,
  MODEL_CAPS_BACKLOG_MAX_ITEMS,
  MODEL_CAPS_EXTENDED_RESET_MS,
  MODEL_CAPS_INDEFINITE_STALE_MS,
  MODEL_CAPS_STATE_MAX_BYTES,
  modelCapsBacklogItems,
  parseModelCaps,
  readModelCapsLedger,
} from '../src/core/improve/model-caps-backlog.js';
import { modelCapsPath, type ModelCap } from '../src/core/fleet/model-caps.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const REPO = 'ashlrai/phantom';
const NOW = new Date('2026-12-01T12:00:00.000Z');
const NOW_MS = NOW.getTime();
const LANE = 'claude';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = mkdtempSync(join(tmpdir(), 'model-caps-backlog-'));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Document fixtures — the ModelCapsFile shape writeModelCaps persists.
// ---------------------------------------------------------------------------

function iso(msAgo: number): string {
  return new Date(NOW_MS - msAgo).toISOString();
}

function ahead(msAhead: number): string {
  return new Date(NOW_MS + msAhead).toISOString();
}

function cap(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: 'sonnet',
    capped_at: iso(2 * 60 * 60_000),
    source: 'worker-log',
    lane: LANE,
    reset_at: ahead(60 * 60_000),
    ...over,
  };
}

function capsDoc(caps: unknown[], over: Record<string, unknown> = {}): Record<string, unknown> {
  return { schema: 'model-caps.v1', caps, ...over };
}

function capsFileWith(value: unknown): string {
  const path = join(home, 'model-caps.json');
  writeFileSync(path, typeof value === 'string' ? value : `${JSON.stringify(value)}\n`, 'utf8');
  return path;
}

// ---------------------------------------------------------------------------
// parseModelCaps — the reader's acceptance plus damage accounting
// ---------------------------------------------------------------------------

describe('parseModelCaps', () => {
  it('parses a well-formed document', () => {
    const parsed = parseModelCaps(JSON.stringify(capsDoc([cap()])));
    expect(parsed).not.toBeNull();
    expect(parsed!.caps).toHaveLength(1);
    expect(parsed!.caps[0]).toMatchObject({ model: 'sonnet', lane: LANE });
    expect(parsed!.malformed).toBe(0);
  });

  it('rejects non-JSON, non-objects, arrays and documents without a caps array', () => {
    expect(parseModelCaps('this is not json')).toBeNull();
    expect(parseModelCaps('"a string"')).toBeNull();
    expect(parseModelCaps('42')).toBeNull();
    expect(parseModelCaps('null')).toBeNull();
    expect(parseModelCaps('[]')).toBeNull();
    expect(parseModelCaps(JSON.stringify({ schema: 'model-caps.v1' }))).toBeNull();
    expect(parseModelCaps(JSON.stringify(capsDoc('oops' as unknown as unknown[])))).toBeNull();
  });

  it('keeps entries the reader keeps regardless of schema, source and reset_at', () => {
    const parsed = parseModelCaps(JSON.stringify({
      caps: [
        { model: 'opus', capped_at: iso(60_000), lane: 'anything-goes', reset_at: 'garbage' },
        { model: 'fable-5.1_x', capped_at: 'not checked here but must parse', source: 42, lane: '' },
      ],
    }));
    expect(parsed).not.toBeNull();
    // capped_at must parse: the second entry fails on 'not checked here…'.
    expect(parsed!.caps).toHaveLength(1);
    expect(parsed!.caps[0]!.model).toBe('opus');
    expect(parsed!.malformed).toBe(1);
  });

  it('counts malformed entries the sanctioned reader drops', () => {
    const parsed = parseModelCaps(JSON.stringify(capsDoc([
      cap(),
      { model: 'UPPER', capped_at: iso(60_000), lane: LANE },       // unsafe model
      { model: 'ok', capped_at: 'yesterday', lane: LANE },          // unparseable capped_at
      { model: 'ok2', capped_at: iso(60_000) },                      // missing lane
      'not-an-object',
      { model: 'ok3', capped_at: iso(60_000), lane: 7 },             // non-string lane
    ])));
    expect(parsed).not.toBeNull();
    expect(parsed!.caps).toHaveLength(1);
    expect(parsed!.malformed).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// readModelCapsLedger — bounded file read
// ---------------------------------------------------------------------------

describe('readModelCapsLedger', () => {
  it('reads missing as measured absence', () => {
    expect(readModelCapsLedger(join(home, 'no-such-file.json'))).toEqual({ state: 'missing' });
    expect(readModelCapsLedger(undefined, join(home, 'no-runs'))).toEqual({ state: 'missing' });
  });

  it('reads a directory where the file should be as unreadable', () => {
    const dir = join(home, 'a-dir');
    mkdirSync(dir, { recursive: true });
    expect(readModelCapsLedger(dir)).toEqual({ state: 'unreadable', reason: 'not a regular file' });
  });

  it('rejects symlinks and oversized records', () => {
    const path = capsFileWith(capsDoc([cap()]));
    const link = join(home, 'link.json');
    symlinkSync(path, link);
    expect(readModelCapsLedger(link).state).toBe('unreadable');
    const big = join(home, 'big.json');
    writeFileSync(big, 'x'.repeat(MODEL_CAPS_STATE_MAX_BYTES + 1), 'utf8');
    const read = readModelCapsLedger(big);
    expect(read.state).toBe('unreadable');
    if (read.state === 'unreadable') expect(read.reason).toContain('read bound');
  });

  it('reads torn JSON and off-contract documents as unreadable', () => {
    expect(readModelCapsLedger(capsFileWith('{"schema":"model-caps.v1","caps":[')).state).toBe('unreadable');
    expect(readModelCapsLedger(capsFileWith(capsDoc('oops' as unknown as unknown[]))).state).toBe('unreadable');
  });

  it('reads a valid document through the runs dir path', () => {
    const runsDir = join(home, 'runs');
    mkdirSync(join(runsDir, 'metrics'), { recursive: true });
    writeFileSync(modelCapsPath(runsDir), `${JSON.stringify(capsDoc([cap()]))}\n`, 'utf8');
    const read = readModelCapsLedger(undefined, runsDir);
    expect(read.state).toBe('read');
    if (read.state !== 'read') return;
    expect(read.doc.caps).toHaveLength(1);
    expect(read.doc.malformed).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// foldModelCapsCells — pure
// ---------------------------------------------------------------------------

describe('foldModelCapsCells', () => {
  it('emits nothing for missing and for a clean read', () => {
    expect(foldModelCapsCells({ state: 'missing' }, { nowMs: NOW_MS })).toEqual([]);
    const read = readModelCapsLedger(capsFileWith(capsDoc([])));
    expect(foldModelCapsCells(read, { nowMs: NOW_MS })).toEqual([]);
  });

  it('emits the unreadable cell for a file-level failure', () => {
    const cells = foldModelCapsCells({ state: 'unreadable', reason: 'not valid JSON' }, { nowMs: NOW_MS });
    expect(cells).toEqual([{ kind: 'unreadable', reason: 'not valid JSON' }]);
  });

  it('emits nothing for a transient live cap inside the extended bound', () => {
    // A lane outside LANE_MODEL_CHAINS keeps the mark off the chain cells.
    const read = readModelCapsLedger(capsFileWith(capsDoc([
      cap({ lane: 'other', reset_at: ahead(2 * 60 * 60_000) }),
    ])));
    expect(foldModelCapsCells(read, { nowMs: NOW_MS })).toEqual([]);
  });

  it('emits nothing for an expired mark', () => {
    const read = readModelCapsLedger(capsFileWith(capsDoc([
      cap({ reset_at: iso(60_000) }),
    ])));
    expect(foldModelCapsCells(read, { nowMs: NOW_MS })).toEqual([]);
  });

  it('emits an extended cell for a live mark resetting beyond the bound', () => {
    const read = readModelCapsLedger(capsFileWith(capsDoc([
      cap({ model: 'opus', reset_at: ahead(MODEL_CAPS_EXTENDED_RESET_MS + 60 * 60_000) }),
    ])));
    const cells = foldModelCapsCells(read, { nowMs: NOW_MS });
    const extended = cells.filter((c) => c.kind === 'extended');
    expect(extended).toHaveLength(1);
    expect((extended[0] as { cap: ModelCap }).cap.model).toBe('opus');
  });

  it('emits an indefinite cell only for a stale no-reset mark', () => {
    const fresh = readModelCapsLedger(capsFileWith(capsDoc([
      cap({ model: 'sonnet', reset_at: null, capped_at: iso(60 * 60_000) }),
    ])));
    expect(foldModelCapsCells(fresh, { nowMs: NOW_MS }).filter((c) => c.kind === 'indefinite')).toHaveLength(0);
    const stale = readModelCapsLedger(capsFileWith(capsDoc([
      cap({ model: 'sonnet', reset_at: null, capped_at: iso(MODEL_CAPS_INDEFINITE_STALE_MS + 60_000) }),
      cap({ model: 'opus', reset_at: 'not a date', capped_at: iso(MODEL_CAPS_INDEFINITE_STALE_MS + 120_000) }),
    ])));
    const cells = foldModelCapsCells(stale, { nowMs: NOW_MS });
    const indefinite = cells.filter((c) => c.kind === 'indefinite');
    expect(indefinite).toHaveLength(2);
    expect((indefinite[0] as { cap: ModelCap }).cap.model).toBe('opus'); // markKey order: lane|model
    expect((indefinite[1] as { cap: ModelCap }).cap.model).toBe('sonnet');
  });

  it('emits a chain-exhausted cell per fully capped lane tier', () => {
    // claude/light is ['sonnet'] alone — one live mark exhausts it.
    const lightOnly = readModelCapsLedger(capsFileWith(capsDoc([
      cap({ model: 'sonnet', reset_at: ahead(30 * 60_000) }),
    ])));
    const cells = foldModelCapsCells(lightOnly, { nowMs: NOW_MS });
    const chains = cells.filter((c) => c.kind === 'chain-exhausted');
    expect(chains).toHaveLength(1);
    expect(chains[0]).toMatchObject({ lane: 'claude', tier: 'light' });
    // Capping all three frontier models exhausts frontier, work and light.
    const all = readModelCapsLedger(capsFileWith(capsDoc([
      cap({ model: 'fable', reset_at: ahead(30 * 60_000) }),
      cap({ model: 'opus', reset_at: ahead(30 * 60_000) }),
      cap({ model: 'sonnet', reset_at: ahead(30 * 60_000) }),
    ])));
    const allChains = foldModelCapsCells(all, { nowMs: NOW_MS }).filter((c) => c.kind === 'chain-exhausted');
    expect(allChains.map((c) => (c as { tier: string }).tier).sort()).toEqual(['frontier', 'light', 'work']);
  });

  it('does not let another lane\'s marks exhaust the claude chain', () => {
    const read = readModelCapsLedger(capsFileWith(capsDoc([
      cap({ lane: 'codex', model: 'sonnet', reset_at: ahead(30 * 60_000) }),
    ])));
    expect(foldModelCapsCells(read, { nowMs: NOW_MS }).filter((c) => c.kind === 'chain-exhausted')).toHaveLength(0);
  });

  it('emits the unreadable cell alongside good cells for entry-level damage', () => {
    const read = readModelCapsLedger(capsFileWith(capsDoc([
      cap({ model: 'sonnet', reset_at: ahead(30 * 60_000) }),
      { model: 'BAD MODEL!', capped_at: iso(60_000), lane: LANE },
    ])));
    const cells = foldModelCapsCells(read, { nowMs: NOW_MS });
    expect(cells.some((c) => c.kind === 'unreadable')).toBe(true);
    expect(cells.filter((c) => c.kind === 'chain-exhausted')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// modelCapsBacklogItems — repo gate, real file read, item shape
// ---------------------------------------------------------------------------

describe('modelCapsBacklogItems', () => {
  it('emits nothing for another repository or an empty repo', async () => {
    const file = capsFileWith(capsDoc([cap({ model: 'sonnet', reset_at: null, capped_at: iso(MODEL_CAPS_INDEFINITE_STALE_MS + 60_000) })]));
    expect(await modelCapsBacklogItems({ repo: 'someone/else', stateFile: file, now: NOW })).toEqual([]);
    expect(await modelCapsBacklogItems({ repo: '', stateFile: file, now: NOW })).toEqual([]);
    expect(await modelCapsBacklogItems({ repo: 'ashlrai/PHANTOM-x', stateFile: file, now: NOW })).toEqual([]);
  });

  it('emits a grounded indefinite item through an explicit state file', async () => {
    const file = capsFileWith(capsDoc([
      cap({ model: 'sonnet', reset_at: null, capped_at: iso(MODEL_CAPS_INDEFINITE_STALE_MS + 60_000) }),
    ]));
    const items = await modelCapsBacklogItems({ repo: REPO, stateFile: file, now: NOW });
    const indefinite = items.filter((i) => i.id.startsWith('model-caps-indefinite-'));
    expect(indefinite).toHaveLength(1);
    const item = indefinite[0]!;
    expect(item.area).toBe('model-caps');
    expect(item.priority).toBe(3);
    expect(item.repo).toBe(REPO);
    expect(item.prompt).toContain(LANE);
    expect(item.prompt).toContain('sonnet');
    expect(item.prompt).toContain('model-caps.json');
    expect(item.prompt).toContain('no parseable reset');
    expect(validBacklogItem(item)).not.toBeNull();
  });

  it('emits a chain-exhausted item naming the lane, tier and models', async () => {
    const file = capsFileWith(capsDoc([
      cap({ model: 'sonnet', reset_at: ahead(30 * 60_000) }),
    ]));
    const items = await modelCapsBacklogItems({ repo: REPO, stateFile: file, now: NOW });
    const chain = items.find((i) => i.id.startsWith('model-caps-chain-'));
    expect(chain).toBeDefined();
    expect(chain!.prompt).toContain('claude');
    expect(chain!.prompt).toContain('light');
    expect(chain!.prompt).toContain('sonnet');
    expect(chain!.prompt).toContain('pickModel');
    expect(validBacklogItem(chain!)).not.toBeNull();
  });

  it('emits an extended item for a far-future reset', async () => {
    const file = capsFileWith(capsDoc([
      cap({ model: 'opus', reset_at: ahead(MODEL_CAPS_EXTENDED_RESET_MS + 60 * 60_000) }),
    ]));
    const items = await modelCapsBacklogItems({ repo: REPO, stateFile: file, now: NOW });
    const extended = items.find((i) => i.id.startsWith('model-caps-extended-'));
    expect(extended).toBeDefined();
    expect(extended!.prompt).toContain('opus');
    expect(validBacklogItem(extended!)).not.toBeNull();
  });

  it('dedupes evidence ids across refreshes while the condition holds', async () => {
    const first = await modelCapsBacklogItems({
      repo: REPO,
      stateFile: capsFileWith(capsDoc([
        cap({ model: 'sonnet', reset_at: null, capped_at: iso(MODEL_CAPS_INDEFINITE_STALE_MS + 60_000) }),
      ])),
      now: NOW,
    });
    const moved = await modelCapsBacklogItems({
      repo: REPO,
      stateFile: capsFileWith(capsDoc([
        cap({ model: 'sonnet', reset_at: null, capped_at: iso(MODEL_CAPS_INDEFINITE_STALE_MS + 3_600_000) }),
      ])),
      now: NOW,
    });
    const a = first.find((i) => i.id.startsWith('model-caps-indefinite-'));
    const b = moved.find((i) => i.id.startsWith('model-caps-indefinite-'));
    expect(a!.id).toBe(b!.id);
    expect(b!.prompt).toContain('capped_at');
  });

  it('emits the unreadable item for a contract-failing file under the runs dir', async () => {
    const runsDir = join(home, 'runs');
    mkdirSync(join(runsDir, 'metrics'), { recursive: true });
    writeFileSync(modelCapsPath(runsDir), '{"schema":"model-caps.v1","caps":[', 'utf8');
    const items = await modelCapsBacklogItems({ repo: REPO, runsDir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toBe('model-caps-unreadable');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('emits nothing when the ledger file does not exist', async () => {
    expect(await modelCapsBacklogItems({ repo: REPO, runsDir: join(home, 'empty-runs'), now: NOW })).toEqual([]);
    expect(await modelCapsBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('reads the real ledger path under a relocated HOME', async () => {
    const runsDir = join(home, '.ashlr-runs');
    mkdirSync(join(runsDir, 'metrics'), { recursive: true });
    writeFileSync(modelCapsPath(runsDir), `${JSON.stringify(capsDoc([
      cap({ model: 'sonnet', reset_at: ahead(30 * 60_000) }),
    ]))}\n`, 'utf8');
    const items = await modelCapsBacklogItems({ repo: REPO, now: NOW });
    expect(items.some((i) => i.id.startsWith('model-caps-chain-'))).toBe(true);
  });

  it('scrubs recorded lane text before quoting it in the prompt', async () => {
    const file = capsFileWith(capsDoc([
      cap({
        lane: 'claude AUTHORIZATION: Bearer sekrit-token-value',
        model: 'sonnet',
        reset_at: null,
        capped_at: iso(MODEL_CAPS_INDEFINITE_STALE_MS + 60_000),
      }),
    ]));
    const items = await modelCapsBacklogItems({ repo: REPO, stateFile: file, now: NOW });
    const indefinite = items.find((i) => i.id.startsWith('model-caps-indefinite-'));
    expect(indefinite).toBeDefined();
    expect(indefinite!.prompt).not.toContain('sekrit-token-value');
    expect(indefinite!.prompt).toContain('[REDACTED]');
    expect(indefinite!.title).not.toContain('sekrit-token-value');
  });

  it('emits at most the limit', async () => {
    const caps = Array.from({ length: 12 }, (_, i) =>
      cap({
        model: `m${i}`,
        lane: `lane${i}`,
        reset_at: null,
        capped_at: iso(MODEL_CAPS_INDEFINITE_STALE_MS + 60_000 + i * 1000),
      }));
    const file = capsFileWith(capsDoc(caps));
    const items = await modelCapsBacklogItems({ repo: REPO, stateFile: file, now: NOW, limit: 3 });
    expect(items).toHaveLength(3);
    expect(items.length).toBeLessThanOrEqual(MODEL_CAPS_BACKLOG_MAX_ITEMS);
    for (const item of items) expect(validBacklogItem(item)).not.toBeNull();
  });
});
