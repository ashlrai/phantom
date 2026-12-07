import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readLiveLaneFacts } from '../src/core/fleet/live-lane-facts.js';

// readLiveLaneFacts(runsDir) feeds the self-tick autofill stage and
// `phm jobs gaps`. Its lane snapshot must come from that runs dir — the same
// root readLocalCapacity clamps against — never from the ambient
// ASHLR_RUNS_DIR/home resolution, or a caller with a custom runs dir would
// fold two roots' lane facts into one report.
describe('readLiveLaneFacts runs-dir scoping', () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const tempDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };

  it('reads status.json and ready.tsv under runsDir, not the ambient runs dir', async () => {
    const runsDir = tempDir('llf-runs-');
    const queueDir = join(runsDir, 'queue');
    mkdirSync(queueDir, { recursive: true });
    writeFileSync(join(queueDir, 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(),
      lanes: { 'lane-a': { running: 0, target: 3, queued: 1 } },
    }));
    // One lane-hinted READY row (the lane column decides: no spec, no
    // router-queue.md envelope) and one lane-open row (explicit
    // preferred_lane null) that must count as open supply, never a lane's.
    writeFileSync(join(queueDir, 'ready.tsv'),
      'RQ-LLF-A\tphantom\tlane-a\twork\tprompts/a.md\n' +
      'RQ-LLF-B\tphantom\tlane-b\twork\tprompts/b.md\t{"preferred_lane":null}\n');

    // The ambient root is a different, empty runs dir: a snapshot read that
    // ignored the runsDir argument would find no queue and report no lanes.
    const ambient = tempDir('llf-ambient-');
    vi.stubEnv('ASHLR_RUNS_DIR', ambient);

    const facts = await readLiveLaneFacts(runsDir);
    expect(facts.lanes.find(l => l.lane === 'lane-a'))
      .toMatchObject({ running: 0, target: 3, queued: 1 });
    expect(facts.lanes.some(l => l.lane === 'lane-b')).toBe(false);
    expect(facts.openRows).toBe(1);
  });
});
