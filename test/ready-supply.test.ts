import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseReadyTsv } from '../src/core/fleet/lane-console.js';
import { readReadySupply, summarizeReadySupply } from '../src/core/fleet/ready-supply.js';

const now = () => new Date('2026-11-01T00:00:00Z');
const dirs: string[] = [];
async function fixture(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ready-supply-'));
  dirs.push(dir);
  await mkdir(join(dir, 'queue'));
  return dir;
}
afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

describe('ready supply', () => {
  it('summarizes lanes in order, including idless and dotted parked rows', () => {
    const parsed = parseReadyTsv([
      'id\tstatus\tpool',
      'RQ-PHX-Z\tPARKED-BYHAND\tzeta',
      'RQ-PHX-FIRST\tREADY\tzeta',
      'RQ-PHX-SECOND\tREADY\tzeta',
      '\tREADY\talpha',
      'RQ-OTHER\tREADY\tPARKED-BYHAND.codex-local',
      'RQ-PHX-PARK\tREADY\tPARKED-BYHAND.codex-local',
      'RQ-OTHER-2\tRUNNING\tzeta',
      'bad id\tREADY\tzeta',
    ].join('\n'));
    const result = summarizeReadySupply(parsed.rows, { dropped: parsed.dropped, sourceState: 'healthy', now });
    expect(result).toEqual({
      v: 1, generatedAt: '2026-11-01T00:00:00.000Z', sourceState: 'healthy', rows: 7, unhinted: null, dropped: 1,
      lanes: [
        { lane: 'alpha', phxReady: 0, phxParked: 0, fillerReady: 1, fillerParked: 0, oldestPhxId: null },
        { lane: 'codex-local', phxReady: 0, phxParked: 1, fillerReady: 0, fillerParked: 1, oldestPhxId: null },
        { lane: 'zeta', phxReady: 2, phxParked: 1, fillerReady: 1, fillerParked: 0, oldestPhxId: 'RQ-PHX-FIRST' },
      ],
      totals: { phxReady: 2, phxParked: 2, fillerReady: 2, fillerParked: 1 },
    });
  });

  it('reads the real headerless five-column forms and normal positional rows', async () => {
    const dir = await fixture();
    await writeFile(join(dir, 'queue', 'ready.tsv'), [
      'RQ-MR-DRIP-RATE\tnone\tPARKED-BYHAND.codex-local\twork\t/abs/path.md',
      'RQ-PHX-LANEHOLDPLACE01\tphantom\tdevin\twork\t/abs/path.md',
      'RQ-PHX-NEXT\tdevin\ttier\trepo\ttitle',
      'RQ-OTHER\tother-repo\tdevin\twork\t/abs/other.md',
      // Lane-open rows: no lane cell and no honest preferred_lane — the market
      // may place them anywhere, so they are supply but never a lane's row.
      'RQ-PHX-OPEN1\tphantom\t\twork\t/abs/open.md',
      'RQ-FILL-OPEN2\tother-repo\t\tmid\t/abs/filler.md\t{"preferred_lane":null}',
    ].join('\n'));
    const result = await readReadySupply({ runsDir: dir, now });
    expect(result.sourceState).toBe('healthy');
    expect(result.rows).toBe(4);
    expect(result.unhinted).toEqual({ total: 2, phantom: 1, filler: 1 });
    expect(result.lanes).toEqual([
      { lane: 'codex-local', phxReady: 0, phxParked: 0, fillerReady: 0, fillerParked: 1, oldestPhxId: null },
      { lane: 'devin', phxReady: 2, phxParked: 0, fillerReady: 1, fillerParked: 0, oldestPhxId: 'RQ-PHX-LANEHOLDPLACE01' },
    ]);
  });

  it('counts each READY job once across lanes and open rows', async () => {
    const dir = await fixture();
    await writeFile(join(dir, 'queue', 'ready.tsv'), [
      'RQ-PHX-HINTED\tPARKED-BYHAND.devin',
      'RQ-PHX-HINTED\tphantom\tcodex\twork\t/q/hinted.md',
      'RQ-PHX-HINTED\tphantom\t\twork\t/q/hinted.md',
      'RQ-PHX-OPEN\tphantom\t\twork\t/q/open.md',
      'RQ-PHX-OPEN\tphantom\tdevin\twork\t/q/open.md',
    ].join('\n'));
    const result = await readReadySupply({ runsDir: dir, now });
    expect(result.unhinted).toEqual({ total: 1, phantom: 1, filler: 0 });
    expect(result.lanes).toEqual([
      { lane: 'codex', phxReady: 1, phxParked: 0, fillerReady: 0, fillerParked: 0, oldestPhxId: 'RQ-PHX-HINTED' },
      { lane: 'devin', phxReady: 0, phxParked: 1, fillerReady: 0, fillerParked: 0, oldestPhxId: null },
    ]);
  });

  it('attributes spec-less rows through their router-queue envelope', async () => {
    const dir = await fixture();
    await writeFile(join(dir, 'queue', 'ready.tsv'), [
      // The lane column says codex; the envelope is what the market routes on.
      'RQ-PHX-ENV\tphantom\tcodex\twork\t/abs/env.md',
      'RQ-PHX-OPEN\tphantom\tcodex\twork\t/abs/open.md',
      'RQ-FILL-COL\tother-repo\tcodex\twork\t/abs/col.md',
    ].join('\n'));
    await writeFile(join(dir, 'queue', 'router-queue.md'), [
      '- READY phantom RQ-PHX-ENV (preferred_lane=claude): hinted work',
      '- READY phantom RQ-PHX-OPEN (P2): open supply',
    ].join('\n'));
    const result = await readReadySupply({ runsDir: dir, now });
    expect(result.lanes).toEqual([
      { lane: 'claude', phxReady: 1, phxParked: 0, fillerReady: 0, fillerParked: 0, oldestPhxId: 'RQ-PHX-ENV' },
      { lane: 'codex', phxReady: 0, phxParked: 0, fillerReady: 1, fillerParked: 0, oldestPhxId: null },
    ]);
    // The explicit-open envelope leaves the lane column: lane-open supply,
    // counted in unhinted rather than under codex.
    expect(result.unhinted).toEqual({ total: 1, phantom: 1, filler: 0 });
    expect(result.totals.phxReady).toBe(1);
  });

  it('resolves envelopes when router-queue.md outgrows the old read bound', async () => {
    const dir = await fixture();
    await writeFile(join(dir, 'queue', 'ready.tsv'), 'RQ-PHX-DEEP\tphantom\tcodex\twork\t/abs/deep.md\n');
    // router-queue.md is append-mostly history; past the old 2 MiB window the
    // market still resolves the envelope, so this reader must too.
    const pad = `# ${'y'.repeat(1024)}\n`.repeat(2200);
    await writeFile(join(dir, 'queue', 'router-queue.md'), pad +
      '- READY phantom RQ-PHX-DEEP (preferred_lane=claude): hinted work\n');
    const result = await readReadySupply({ runsDir: dir, now });
    expect(result.lanes).toEqual([
      { lane: 'claude', phxReady: 1, phxParked: 0, fillerReady: 0, fillerParked: 0, oldestPhxId: 'RQ-PHX-DEEP' },
    ]);
  });

  it('reports a ready.tsv parse the row bound cut short as degraded', async () => {
    const dir = await fixture();
    const ready = Array.from({ length: 50_001 }, (_, i) => `RQ-T${i}\tphantom\tclaude\twork\t/p/${i}.md`).join('\n');
    await writeFile(join(dir, 'queue', 'ready.tsv'), ready);
    expect((await readReadySupply({ runsDir: dir, now })).sourceState).toBe('degraded');
  });

  it('keeps lane-open supply unknown when the source is missing or degraded, exact zero when healthy and empty', async () => {
    const dir = await fixture();
    // No ready.tsv at all: the lane-open count is unknown, never a fabricated zero.
    expect((await readReadySupply({ runsDir: dir, now })).unhinted).toBeNull();
    // A healthy file with rows but none lane-open is a measured zero, not unknown.
    await writeFile(join(dir, 'queue', 'ready.tsv'), 'RQ-PHX-HINTED\tphantom\tcodex\twork\t/q/hinted.md\n');
    expect((await readReadySupply({ runsDir: dir, now })).unhinted).toEqual({ total: 0, phantom: 0, filler: 0 });
    // An over-bound read parses only a prefix — the lane-open count stays unknown.
    await writeFile(join(dir, 'queue', 'ready.tsv'), Buffer.alloc(2 * 1024 * 1024 + 1));
    expect((await readReadySupply({ runsDir: dir, now })).unhinted).toBeNull();
    // A parse the row bound cut short cannot prove the count either.
    await writeFile(join(dir, 'queue', 'ready.tsv'),
      Array.from({ length: 50_001 }, (_, i) => `RQ-T${i}\tphantom\tclaude\twork\t/p/${i}.md`).join('\n'));
    expect((await readReadySupply({ runsDir: dir, now })).unhinted).toBeNull();
  });

  it('keeps lane-open supply unknown while a dropped row no market-invalid verdict explains may hide open work', async () => {
    const dir = await fixture();
    await writeFile(join(dir, 'queue', 'ready.tsv'), [
      'RQ-PHX-OPEN\tphantom\t\twork\t/q/open.md',
      // 'bad id' fails every dialect and the generic reader — an unexplained
      // drop that could be an open row in a format this reader does not know.
      'bad id\tREADY\tzeta',
    ].join('\n'));
    expect((await readReadySupply({ runsDir: dir, now })).unhinted).toBeNull();
    // A drop the market itself rejects (invalid_requirements — here a repo
    // cell the dispatcher's ok-check refuses) is proven dead work: the
    // lane-open count stays exact.
    await writeFile(join(dir, 'queue', 'ready.tsv'), [
      'RQ-PHX-OPEN\tphantom\t\twork\t/q/open.md',
      'RQ-DEAD\tphantom/ashlrai\tclaude\twork\t/q/dead.md',
    ].join('\n'));
    expect((await readReadySupply({ runsDir: dir, now })).unhinted).toEqual({ total: 1, phantom: 1, filler: 0 });
  });

  it('reports missing and degraded sources without throwing', async () => {
    const dir = await fixture();
    expect((await readReadySupply({ runsDir: dir, now })).sourceState).toBe('missing');
    await writeFile(join(dir, 'queue', 'ready.tsv'), Buffer.alloc(2 * 1024 * 1024 + 1));
    expect((await readReadySupply({ runsDir: dir, now })).sourceState).toBe('degraded');
    await rm(join(dir, 'queue', 'ready.tsv'));
    await mkdir(join(dir, 'queue', 'ready.tsv'));
    expect((await readReadySupply({ runsDir: dir, now })).sourceState).toBe('degraded');
    expect((await readReadySupply({ runsDir: dir, now: () => { throw new Error('clock'); } })).sourceState).toBe('degraded');
  });

  it('uses ASHLR_RUNS_DIR when no directory is supplied', async () => {
    const dir = await fixture();
    await writeFile(join(dir, 'queue', 'ready.tsv'), 'RQ-PHX-X\tdevin\n');
    vi.stubEnv('ASHLR_RUNS_DIR', dir);
    expect((await readReadySupply({ now })).totals.phxReady).toBe(1);
  });
});
