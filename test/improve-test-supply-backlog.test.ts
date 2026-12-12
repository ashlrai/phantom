import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  TEST_SUPPLY_QUEUE_TAIL_BYTES,
  testSupplyBacklogItems,
} from '../src/core/improve/test-supply-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const QUEUE_LINES = [
  '- READY RQ-OTHER-1 (P2, pool=codex-personal, tier=work, repo=phantom): unrelated queued work on src/core/fleet/lane-health.ts.',
  '- CLAIMED RQ-OTHER-2 (P2, pool=devin, tier=work, repo=phantom): another claimed job.',
  '- DONE RQ-OTHER-3 (P2, pool=codex-personal, tier=work, repo=phantom): finished earlier work.',
].join('\n') + '\n';

describe('testSupplyBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'test-supply-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir whose queue/router-queue.md carries the given text. */
  async function runs(name: string, queue: string): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'queue'), { recursive: true });
    await writeFile(join(dir, 'queue', 'router-queue.md'), queue);
    return dir;
  }

  const base = (runsDir: string) => ({
    repo: 'ashlrai/phantom',
    runsDir,
    homeDir: home,
  });

  it('emits the dormancy item when the retained queue window holds no RQ-TESTSUPPLY id', async () => {
    const rd = await runs('runs-a', QUEUE_LINES);
    const items = await testSupplyBacklogItems(base(rd));
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'test-supply' });
    expect(item.id).toMatch(/^test-supply-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.title).toContain('Regression-test supply');
    expect(item.prompt).toContain('RQ-TESTSUPPLY-');
    expect(item.prompt).toContain('restockTestQueue');
    expect(item.prompt).toContain('generateTestSupply');
    expect(item.prompt).toContain('fleet test-supply');
    // One producer now exists (--emit-candidates) and a scheduled
    // consumer (the test-supply-probe job) whose apply half is opt-in —
    // the other evidence classes are still missing and unattended apply
    // stays an explicit owner arming (foundry.testSupplyApply).
    expect(item.prompt).toContain('emit-candidates');
    expect(item.prompt).toContain('test-supply-probe');
    expect(item.prompt).toContain('testSupplyApply');
    expect(item.prompt).toContain('no-change');
  });

  it('derives a stable id across refreshes so re-assertion cannot twin items', async () => {
    const rd = await runs('runs-b', QUEUE_LINES);
    const first = await testSupplyBacklogItems(base(rd));
    const second = await testSupplyBacklogItems(base(rd));
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('emits nothing once an RQ-TESTSUPPLY id is recorded on any retained queue row', async () => {
    for (const status of ['READY', 'CLAIMED', 'DONE', 'DROPPED']) {
      const queue = `${QUEUE_LINES}- ${status} RQ-TESTSUPPLY-0123456789ABCDEF (P1, pool=codex-personal, tier=work, repo=phantom, size<=200, src=leader): Add tests to test/foo.test.ts for: a case.\n`;
      const rd = await runs(`runs-${status.toLowerCase()}`, queue);
      expect(await testSupplyBacklogItems(base(rd))).toEqual([]);
    }
  });

  it('emits nothing for degraded evidence: missing queue, missing runs dir, other repos, empty repo', async () => {
    const rd = await runs('runs-c', QUEUE_LINES);
    expect(await testSupplyBacklogItems(base(join(home, 'no-such-runs')))).toEqual([]);
    const bare = join(home, 'bare-runs');
    await mkdir(bare, { recursive: true });
    expect(await testSupplyBacklogItems(base(bare))).toEqual([]);
    expect(await testSupplyBacklogItems({ ...base(rd), repo: 'ashlrai/lexicon' })).toEqual([]);
    expect(await testSupplyBacklogItems({ ...base(rd), repo: '' })).toEqual([]);
    expect(await testSupplyBacklogItems({ ...base(rd), repo: 'phantom' })).toHaveLength(1);
  });

  it('states truncation as a lower bound in the prompt', async () => {
    const pad = 'x'.repeat(TEST_SUPPLY_QUEUE_TAIL_BYTES + 1024);
    const rd = await runs('runs-d', pad + '\n' + QUEUE_LINES);
    const items = await testSupplyBacklogItems(base(rd));
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('retained window');
    expect(items[0]!.prompt).toContain('lower bound');
  });
});
