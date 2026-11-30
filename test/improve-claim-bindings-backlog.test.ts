import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLAIM_BINDINGS_BACKLOG_MAX_ITEMS,
  CLAIM_BINDINGS_CAPACITY_WARN_RATIO,
  CLAIM_BINDINGS_MAX_BYTES,
  CLAIM_BINDINGS_MAX_PAIRS,
  claimBindingsBacklogItems,
  claimBindingsCells,
  scanClaimThreadBindings,
} from '../src/core/improve/claim-bindings-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  appendUserBacklogItems,
  readUserBacklogItems,
  validBacklogItem,
} from '../src/core/cloud/backlog.js';

const J = (o: Record<string, unknown>): string => JSON.stringify(o);
const REPO = 'ashlrai/phantom';

let home: string;
let savedHome: string | undefined;
let savedRuns: string | undefined;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'claim-bindings-backlog-'));
  savedHome = process.env['HOME'];
  savedRuns = process.env['ASHLR_RUNS_DIR'];
  process.env['HOME'] = home;
  delete process.env['ASHLR_RUNS_DIR'];
});
afterEach(async () => {
  if (savedHome === undefined) delete process.env['HOME'];
  else process.env['HOME'] = savedHome;
  if (savedRuns === undefined) delete process.env['ASHLR_RUNS_DIR'];
  else process.env['ASHLR_RUNS_DIR'] = savedRuns;
  await rm(home, { recursive: true, force: true });
});

/** One bindings row in the writer's v1 shape. */
function bindRow(spec: {
  claimId?: string; repo?: string; threadKey?: string;
  pr?: number; head?: string; at?: number; v?: number;
} = {}): string {
  return J({
    v: spec.v ?? 1,
    claimId: spec.claimId ?? 'claim-1',
    repo: spec.repo ?? 'ashlrai/phantom',
    threadKey: spec.threadKey ?? 'slack:T0123:C0456:1700000000.000100',
    ...(spec.pr === undefined ? {} : { pr: spec.pr }),
    ...(spec.head === undefined ? {} : { head: spec.head }),
    ...(spec.at === undefined ? {} : { at: spec.at }),
  });
}

/** Write bindings text to <home>/<runsDirName>/claim-thread-bindings.jsonl; returns the runs dir. */
function writeBindings(lines: string[], runsDirName = '.ashlr-runs'): string {
  const dir = join(home, runsDirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'claim-thread-bindings.jsonl'), lines.join('\n') + (lines.length ? '\n' : ''));
  return join(home, runsDirName);
}

/** N distinct valid pairs, one row each — for pair-capacity fixtures. */
function pairRows(count: number, at = 1_700_000_000_000): string[] {
  const rows: string[] = [];
  for (let i = 0; i < count; i += 1) {
    rows.push(bindRow({ claimId: `claim-${i}`, repo: 'ashlrai/phantom', at }));
  }
  return rows;
}

describe('claim-bindings bounds drift guard', () => {
  it('mirrors the reader\'s hard bounds exactly', () => {
    // The fold duplicates the bounds rather than importing the fleet
    // notice machinery into the Tier-1 closure. BINDINGS_MAX_BYTES and
    // SNAPSHOT_MAX_ROWS in src/core/fleet/claim-notice-send.ts are the
    // reader's own values — 4 MiB and 5000 distinct pairs — asserted
    // here literally so a drift on either side fails loudly.
    expect(CLAIM_BINDINGS_MAX_BYTES).toBe(4 * 1024 * 1024);
    expect(CLAIM_BINDINGS_MAX_PAIRS).toBe(5000);
    expect(CLAIM_BINDINGS_BACKLOG_MAX_ITEMS).toBeGreaterThan(0);
  });
});

describe('scanClaimThreadBindings', () => {
  it('reports absent for a missing file and trusted for an empty one', () => {
    const missing = join(home, 'no-such-runs');
    expect(scanClaimThreadBindings(join(missing, 'claim-thread-bindings.jsonl')).state).toBe('absent');
    const runsDir = writeBindings([]);
    const scan = scanClaimThreadBindings(join(runsDir, 'claim-thread-bindings.jsonl'));
    expect(scan.state).toBe('trusted');
    expect(scan.rows).toBe(0);
    expect(scan.pairs).toBe(0);
    expect(scan.bytes).toBe(0);
  });

  it('folds valid rows into rows/pairs/at census', () => {
    const runsDir = writeBindings([
      bindRow({ claimId: 'c1', at: 1_700_000_000_000 }),
      bindRow({ claimId: 'c1', at: 1_700_000_100_000, head: 'abc1234' }), // rebind: same pair, later row wins
      bindRow({ claimId: 'c2', repo: 'ashlrai/other', pr: 42 }),
      bindRow({ claimId: 'c3' }), // no at — undated context
      '',
    ]);
    const scan = scanClaimThreadBindings(join(runsDir, 'claim-thread-bindings.jsonl'));
    expect(scan.state).toBe('trusted');
    expect(scan.rows).toBe(4);
    expect(scan.validRows).toBe(4);
    expect(scan.invalidRows).toBe(0);
    expect(scan.pairs).toBe(3);
    expect(scan.atKnown).toBe(2);
    expect(scan.atMinMs).toBe(1_700_000_000_000);
    expect(scan.atMaxMs).toBe(1_700_000_100_000);
    expect(scan.bytes).toBeGreaterThan(0);
    expect(scan.mtimeMs).not.toBeNull();
  });

  it('marks any invalid row untrusted — one torn line poisons the whole file', () => {
    const runsDir = writeBindings([
      bindRow({ claimId: 'c1' }),
      '{"v":1,"claimId":"c2","repo":"ashlrai/phantom","threadKey":"slack:T1:C1:1.0', // torn tail
      'not json at all',
      bindRow({ claimId: 'c3', v: 2 }), // wrong schema version
      bindRow({ claimId: 'c4', threadKey: '' }), // empty threadKey fails bounded()
      bindRow({ claimId: 'c5', pr: -1 }), // negative pr
    ]);
    const scan = scanClaimThreadBindings(join(runsDir, 'claim-thread-bindings.jsonl'));
    expect(scan.state).toBe('untrusted');
    expect(scan.causes).toEqual(['invalid-rows']);
    expect(scan.invalidRows).toBe(5);
    expect(scan.validRows).toBe(1);
    expect(scan.pairs).toBe(1);
  });

  it('marks a file over the byte bound oversize without claiming a row census', () => {
    const runsDir = writeBindings([]);
    const file = join(runsDir, 'claim-thread-bindings.jsonl');
    // One valid row plus enough blank-padded valid rows to cross 4 MiB.
    // Rows must stay contract-valid: pad threadKey inside its 256-char bound
    // is not enough, so use many rows instead — ~120 B each needs ~36k rows.
    const rows: string[] = [];
    let size = 0;
    const target = CLAIM_BINDINGS_MAX_BYTES + 4096;
    while (size < target) {
      const line = bindRow({ claimId: `claim-${rows.length}`, at: 1_700_000_000_000 });
      rows.push(line);
      size += line.length + 1;
    }
    writeFileSync(file, rows.join('\n') + '\n');
    const scan = scanClaimThreadBindings(file);
    expect(scan.state).toBe('oversize');
    expect(scan.causes).toEqual(['oversize']);
    expect(scan.bytes).toBeGreaterThan(CLAIM_BINDINGS_MAX_BYTES);
    // The reader never parses a truncated file — no census is claimed.
    expect(scan.rows).toBeNull();
    expect(scan.pairs).toBeNull();
  });

  it('marks a non-file or symlinked store unreadable', () => {
    const dir = join(home, '.ashlr-runs');
    mkdirSync(dir, { recursive: true });
    // A directory at the bindings path: lstat proves present, read refuses.
    mkdirSync(join(dir, 'claim-thread-bindings.jsonl'));
    expect(scanClaimThreadBindings(join(dir, 'claim-thread-bindings.jsonl')).state).toBe('unreadable');
    // A symlink: O_NOFOLLOW refuses the open, lstat proves it exists.
    const other = join(home, 'elsewhere');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'real.jsonl'), bindRow() + '\n');
    const linkDir = join(home, 'link-runs');
    mkdirSync(linkDir, { recursive: true });
    symlinkSync(join(other, 'real.jsonl'), join(linkDir, 'claim-thread-bindings.jsonl'));
    const scan = scanClaimThreadBindings(join(linkDir, 'claim-thread-bindings.jsonl'));
    expect(scan.state).toBe('unreadable');
    expect(scan.causes).toEqual(['unreadable']);
  });
});

describe('claimBindingsCells', () => {
  it('emits nothing for absent or below-threshold trusted scans', () => {
    const absent = scanClaimThreadBindings(join(home, 'nope', 'claim-thread-bindings.jsonl'));
    expect(claimBindingsCells(absent)).toEqual([]);
    const runsDir = writeBindings([bindRow({ claimId: 'c1' }), bindRow({ claimId: 'c2' })]);
    const scan = scanClaimThreadBindings(join(runsDir, 'claim-thread-bindings.jsonl'));
    expect(scan.state).toBe('trusted');
    expect(claimBindingsCells(scan)).toEqual([]);
  });

  it('emits one store-untrusted cell naming every cause', () => {
    const runsDir = writeBindings([bindRow({ claimId: 'c1' }), 'garbage{{{']);
    const scan = scanClaimThreadBindings(join(runsDir, 'claim-thread-bindings.jsonl'));
    const cells = claimBindingsCells(scan);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.kind).toBe('store-untrusted');
    expect(cells[0]!.causes).toEqual(['invalid-rows']);
  });

  it('emits capacity-bytes at the warn ratio and capacity-pairs independently', () => {
    // Byte pressure: pad with valid rebind rows for ONE pair until past 75%.
    const warnBytes = Math.ceil(CLAIM_BINDINGS_MAX_BYTES * CLAIM_BINDINGS_CAPACITY_WARN_RATIO);
    const rows: string[] = [];
    let size = 0;
    while (size < warnBytes) {
      const line = bindRow({ claimId: 'same-pair', at: 1_700_000_000_000 + rows.length });
      rows.push(line);
      size += line.length + 1;
    }
    const runsDir = writeBindings(rows);
    const scan = scanClaimThreadBindings(join(runsDir, 'claim-thread-bindings.jsonl'));
    expect(scan.state).toBe('trusted');
    expect(scan.bytes!).toBeGreaterThanOrEqual(warnBytes);
    expect(scan.bytes!).toBeLessThan(CLAIM_BINDINGS_MAX_BYTES);
    const cells = claimBindingsCells(scan);
    expect(cells.map((c) => c.kind)).toEqual(['capacity-bytes']);
    expect(cells[0]!.bytesRatio!).toBeGreaterThanOrEqual(CLAIM_BINDINGS_CAPACITY_WARN_RATIO);
    expect(cells[0]!.pairs).toBe(1);

    // Pair pressure: 75% of CLAIM_BINDINGS_MAX_PAIRS distinct pairs.
    const pairCount = Math.ceil(CLAIM_BINDINGS_MAX_PAIRS * CLAIM_BINDINGS_CAPACITY_WARN_RATIO);
    const runsDir2 = writeBindings(pairRows(pairCount));
    const scan2 = scanClaimThreadBindings(join(runsDir2, 'claim-thread-bindings.jsonl'));
    expect(scan2.state).toBe('trusted');
    expect(scan2.pairs).toBe(pairCount);
    const cells2 = claimBindingsCells(scan2);
    expect(cells2.map((c) => c.kind)).toEqual(['capacity-pairs']);
    expect(cells2[0]!.pairsRatio!).toBeGreaterThanOrEqual(CLAIM_BINDINGS_CAPACITY_WARN_RATIO);
  });
});

describe('claimBindingsBacklogItems', () => {
  it('emits a store-untrusted item with causes and a stable id', async () => {
    const runsDir = writeBindings([
      bindRow({ claimId: 'c1', at: 1_700_000_000_000 }),
      '{"v":1,"claimId":"c2","repo":"ashlrai/phantom","threadKey":"slack:T1:C1:1.0',
    ]);
    const items = await claimBindingsBacklogItems({ repo: REPO, runsDir });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.area).toBe('claim-bindings-store-untrusted');
    expect(item.priority).toBe(3);
    expect(item.repo).toBe(REPO);
    expect(item.title).toContain('untrusted');
    expect(item.prompt).toContain('invalid-rows');
    expect(item.prompt).toContain('bindings-unavailable');
    expect(item.prompt).toContain('latest');
    expect(validBacklogItem(item)).not.toBeNull();

    const again = await claimBindingsBacklogItems({ repo: REPO, runsDir });
    expect(again[0]!.id).toBe(item.id);
  });

  it('emits capacity items per axis with measured ratios', async () => {
    const pairCount = Math.ceil(CLAIM_BINDINGS_MAX_PAIRS * CLAIM_BINDINGS_CAPACITY_WARN_RATIO);
    const runsDir = writeBindings(pairRows(pairCount));
    const items = await claimBindingsBacklogItems({ repo: REPO, runsDir });
    expect(items).toHaveLength(1);
    expect(items[0]!.area).toBe('claim-bindings-capacity-pairs');
    expect(items[0]!.prompt).toContain(`${pairCount} distinct pairs`);
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('stays quiet on missing, empty, healthy and non-fleet stores', async () => {
    expect(await claimBindingsBacklogItems({ repo: REPO, runsDir: join(home, 'nope') })).toEqual([]);
    const empty = writeBindings([], 'empty-runs');
    expect(await claimBindingsBacklogItems({ repo: REPO, runsDir: empty })).toEqual([]);
    const healthy = writeBindings([bindRow({ claimId: 'c1' }), bindRow({ claimId: 'c2' })], 'healthy-runs');
    expect(await claimBindingsBacklogItems({ repo: REPO, runsDir: healthy })).toEqual([]);
    // Repo gate: the store describes this install only.
    const runsDir = writeBindings(['garbage{{{'], 'bad-runs');
    expect(await claimBindingsBacklogItems({ repo: 'ashlrai/other', runsDir })).toEqual([]);
    expect(await claimBindingsBacklogItems({ repo: 'other', runsDir })).toEqual([]);
    expect(await claimBindingsBacklogItems({ repo: '', runsDir })).toEqual([]);
    expect(await claimBindingsBacklogItems({ repo: 'not a repo!!', runsDir })).toEqual([]);
  });

  it('honors ASHLR_RUNS_DIR and homeDir resolution', async () => {
    const custom = join(home, 'custom-runs');
    mkdirSync(custom, { recursive: true });
    writeFileSync(join(custom, 'claim-thread-bindings.jsonl'), 'garbage{{{\n');
    process.env['ASHLR_RUNS_DIR'] = custom;
    expect(await claimBindingsBacklogItems({ repo: REPO })).toHaveLength(1);
    delete process.env['ASHLR_RUNS_DIR'];

    const altHome = join(home, 'alt-home');
    mkdirSync(join(altHome, '.ashlr-runs'), { recursive: true });
    writeFileSync(join(altHome, '.ashlr-runs', 'claim-thread-bindings.jsonl'), 'garbage{{{\n');
    expect(await claimBindingsBacklogItems({ repo: REPO, homeDir: altHome })).toHaveLength(1);
    expect(await claimBindingsBacklogItems({ repo: REPO, homeDir: join(home, 'empty-home') })).toEqual([]);
  });

  it('caps emitted items at the limit', async () => {
    // Force both capacity axes plus untrusted is impossible (untrusted
    // suppresses capacity), so two cells is the max — verify the cap
    // mechanism with limit: 1 on a both-axes store is impractical;
    // instead assert the default covers all cells a scan can produce.
    const pairCount = Math.ceil(CLAIM_BINDINGS_MAX_PAIRS * CLAIM_BINDINGS_CAPACITY_WARN_RATIO);
    const warnBytes = Math.ceil(CLAIM_BINDINGS_MAX_BYTES * CLAIM_BINDINGS_CAPACITY_WARN_RATIO);
    // Pair rows alone cannot reach the byte bound cheaply; pad one pair
    // with rebinds to cross bytes while keeping pairs high.
    const rows = pairRows(pairCount);
    let size = rows.reduce((n, l) => n + l.length + 1, 0);
    let i = 0;
    while (size < warnBytes) {
      const line = bindRow({ claimId: `claim-${i % pairCount}`, at: 1_700_000_000_000 + i });
      rows.push(line);
      size += line.length + 1;
      i += 1;
    }
    const runsDir = writeBindings(rows);
    const scan = scanClaimThreadBindings(join(runsDir, 'claim-thread-bindings.jsonl'));
    const kinds = claimBindingsCells(scan).map((c) => c.kind).sort();
    expect(kinds).toEqual(['capacity-bytes', 'capacity-pairs']);
    const items = await claimBindingsBacklogItems({ repo: REPO, runsDir });
    expect(items).toHaveLength(2);
    expect(new Set(items.map((i) => i.id)).size).toBe(2);
    expect(new Set(items.map((i) => i.title.toLowerCase())).size).toBe(2);
    for (const item of items) expect(validBacklogItem(item)).not.toBeNull();
    const limited = await claimBindingsBacklogItems({ repo: REPO, runsDir, limit: 1 });
    expect(limited).toHaveLength(1);
  });
});

describe('discoverBacklog integration', () => {
  it('surfaces store health through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // discoverBacklog calls the feed with no path overrides, so the feed
      // resolves <home>/.ashlr-runs — HOME is this test's temp dir.
      writeBindings(['garbage{{{']);
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') {
          return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        }
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const landed = first.items.filter((i) => i.id.startsWith('claim-bindings-'));
      expect(landed).toHaveLength(1);
      expect(landed[0]!.area).toBe('claim-bindings-store-untrusted');
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(landed)).toBe(landed.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('claim-bindings-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('claim-bindings-'))).toHaveLength(landed.length);
    } finally {
      vi.useRealTimers();
    }
  });
});
