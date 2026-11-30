import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ORCHESTRATION_CAPACITY_WARN,
  ORCHESTRATION_STALE_ADMITTED_MIN,
  ORCHESTRATION_STALE_ADMITTED_MS,
  orchestrationBacklogItems,
} from '../src/core/improve/orchestration-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW_MS = Date.parse('2026-11-29T12:00:00.000Z');
const NOW = new Date(NOW_MS);
const REPO = 'ashlrai/phantom';

let keySeq = 0;
const key = (): string => createHash('sha256').update(`orchestration-test-${keySeq++}`).digest('hex');

const receipt = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  key: key(),
  job: 'RQ-ORCH-1',
  lane: 'work',
  specialist: 'sentinel',
  assignedAt: new Date(NOW_MS - 3_600_000).toISOString(),
  status: 'reserved',
  ...over,
});

const journal = (receipts: readonly unknown[]): string => JSON.stringify({ version: 1, receipts });

const writeDefaultJournal = async (home: string, body: string): Promise<void> => {
  const dir = join(home, '.ashlr-runs', 'queue', 'specialists');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'orchestration.json'), body);
};

describe('orchestrationBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'orchestration-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  it('emits items only for the fleet repository', async () => {
    await writeDefaultJournal(home, journal([receipt()]));
    expect(await orchestrationBacklogItems({ repo: 'ashlrai/other', now: NOW })).toEqual([]);
    expect(await orchestrationBacklogItems({ repo: 'ashlrai/phantom-fork', now: NOW })).toEqual([]);
    expect(await orchestrationBacklogItems({ repo: REPO, now: NOW })).toHaveLength(1);
    expect(await orchestrationBacklogItems({ repo: 'phantom', now: NOW })).toHaveLength(1);
  });

  it('emits nothing when no candidate journal exists or the file is missing', async () => {
    expect(await orchestrationBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
    await mkdir(join(home, '.ashlr-runs', 'queue', 'specialists'), { recursive: true });
    expect(await orchestrationBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('emits a reserved cell for a single stuck send — permanent by construction', async () => {
    await writeDefaultJournal(home, journal([
      receipt({ specialist: 'sentinel', job: 'RQ-ORCH-1' }),
      receipt({ specialist: 'lookout', job: 'RQ-ORCH-2', status: 'complete' }),
      receipt({ specialist: 'warden', job: 'RQ-ORCH-3', status: 'admitted',
        assignedAt: new Date(NOW_MS - 3_600_000).toISOString() }),
    ]));
    const items = await orchestrationBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^orchestration-reserved-[a-f0-9]{16}$/);
    expect(items[0]!.prompt).toContain('reserved');
    expect(items[0]!.prompt).toContain('sentinel→RQ-ORCH-1');
    expect(items[0]!.prompt).toContain('orchestration.json');
    expect(items[0]!.prompt).not.toContain('lookout→RQ-ORCH-2');
  });

  it('emits a stale-admitted cell only at the recurring bar past the outcome window', async () => {
    const staleAt = new Date(NOW_MS - ORCHESTRATION_STALE_ADMITTED_MS - 3_600_000).toISOString();
    // Below the bar: two stale admitted receipts — silent.
    await writeDefaultJournal(home, journal([
      receipt({ status: 'admitted', assignedAt: staleAt, job: 'RQ-OLD-1' }),
      receipt({ status: 'admitted', assignedAt: staleAt, job: 'RQ-OLD-2' }),
      receipt({ status: 'complete' }),
    ]));
    expect(await orchestrationBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
    // At the bar: three stale admitted — emits, complete rows ignored.
    await writeDefaultJournal(home, journal([
      receipt({ status: 'admitted', assignedAt: staleAt, job: 'RQ-OLD-1' }),
      receipt({ status: 'admitted', assignedAt: staleAt, job: 'RQ-OLD-2' }),
      receipt({ status: 'admitted', assignedAt: staleAt, job: 'RQ-OLD-3' }),
      ...Array.from({ length: 5 }, (_, i) => receipt({ status: 'complete', job: `RQ-DONE-${i}` })),
    ]));
    const items = await orchestrationBacklogItems({ repo: REPO, now: NOW });
    expect(items.map((i) => i.id)).toEqual([expect.stringMatching(/^orchestration-stale-admitted-/)]);
    expect(items[0]!.prompt).toContain(`${ORCHESTRATION_STALE_ADMITTED_MIN}`);
    expect(items[0]!.prompt).toContain('RQ-OLD-1');
  });

  it('does not count fresh admitted receipts or boundary-age rows as stale', async () => {
    const boundaryAt = new Date(NOW_MS - ORCHESTRATION_STALE_ADMITTED_MS + 60_000).toISOString();
    await writeDefaultJournal(home, journal([
      receipt({ status: 'admitted', assignedAt: new Date(NOW_MS - 3_600_000).toISOString(), job: 'RQ-FRESH-1' }),
      receipt({ status: 'admitted', assignedAt: new Date(NOW_MS - 3_600_000).toISOString(), job: 'RQ-FRESH-2' }),
      receipt({ status: 'admitted', assignedAt: boundaryAt, job: 'RQ-EDGE' }),
    ]));
    expect(await orchestrationBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('emits a capacity cell at the warn bar of the writer hard cap', async () => {
    const below = Array.from({ length: ORCHESTRATION_CAPACITY_WARN - 1 }, (_, i) =>
      receipt({ status: 'complete', job: `RQ-DONE-${i}` }));
    await writeDefaultJournal(home, journal(below));
    expect(await orchestrationBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
    await writeDefaultJournal(home, journal([
      ...below,
      receipt({ status: 'complete', job: 'RQ-DONE-LAST' }),
    ]));
    const items = await orchestrationBacklogItems({ repo: REPO, now: NOW });
    expect(items.map((i) => i.id)).toEqual([expect.stringMatching(/^orchestration-capacity-/)]);
    expect(items[0]!.prompt).toContain(`${ORCHESTRATION_CAPACITY_WARN}`);
    expect(items[0]!.prompt).toContain('capacity reached');
  });

  it('emits an invalid cell when a candidate journal fails the read or the writer schema', async () => {
    // Malformed JSON — orchestrateFleet's journalSchema.parse would throw on it.
    await writeDefaultJournal(home, 'not json');
    let items = await orchestrationBacklogItems({ repo: REPO, now: NOW });
    expect(items.map((i) => i.id)).toEqual([expect.stringMatching(/^orchestration-invalid-/)]);
    expect(items[0]!.prompt).toContain('default');
    // Schema-valid JSON but off-contract (bad status, wrong version, extra key).
    await writeDefaultJournal(home, JSON.stringify({ version: 2, receipts: [] }));
    items = await orchestrationBacklogItems({ repo: REPO, now: NOW });
    expect(items.map((i) => i.id)).toEqual([expect.stringMatching(/^orchestration-invalid-/)]);
    await writeDefaultJournal(home, journal([receipt({ status: 'bogus' })]));
    items = await orchestrationBacklogItems({ repo: REPO, now: NOW });
    expect(items.map((i) => i.id)).toEqual([expect.stringMatching(/^orchestration-invalid-/)]);
    // A missing sibling candidate alongside a healthy one emits nothing extra.
    await writeDefaultJournal(home, journal([receipt({ status: 'complete' })]));
    expect(await orchestrationBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('merges receipts across the ASHLR_RUNS_DIR and default candidates by key', async () => {
    const runsDir = join(home, 'runs-env');
    const shared = receipt({ status: 'reserved', job: 'RQ-SHARED', specialist: 'sentinel' });
    const envOnly = receipt({ status: 'reserved', job: 'RQ-ENV-ONLY', specialist: 'lookout' });
    const defOnly = receipt({ status: 'reserved', job: 'RQ-DEF-ONLY', specialist: 'warden' });
    const envDir = join(runsDir, 'queue', 'specialists');
    await mkdir(envDir, { recursive: true });
    await writeFile(join(envDir, 'orchestration.json'), journal([shared, envOnly]));
    await writeDefaultJournal(home, journal([shared, defOnly]));
    process.env.ASHLR_RUNS_DIR = runsDir;
    const items = await orchestrationBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    // The shared key counts once across both files — 3 reserved receipts
    // total, not 4 — and both unique jobs appear in the prompt.
    expect(items[0]!.prompt).toContain('holds 3 send(s)');
    expect(items[0]!.prompt).toContain('RQ-ENV-ONLY');
    expect(items[0]!.prompt).toContain('RQ-DEF-ONLY');
    expect(items[0]!.prompt.match(/RQ-SHARED/g)).toHaveLength(1);
  });

  it('honors journalPath and directory overrides as the only candidate', async () => {
    const override = join(home, 'scratch', 'orchestration.json');
    await mkdir(join(home, 'scratch'), { recursive: true });
    await writeFile(override, journal([receipt()]));
    await writeDefaultJournal(home, journal([receipt({ status: 'complete' })]));
    // journalPath replaces the candidate set — the default file is not read.
    const viaPath = await orchestrationBacklogItems({ repo: REPO, journalPath: override, now: NOW });
    expect(viaPath).toHaveLength(1);
    expect(viaPath[0]!.prompt).toContain('sentinel→RQ-ORCH-1');
    // directory resolves <dir>/orchestration.json the way the writers do.
    const dir = join(home, 'spec-dir');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'orchestration.json'), 'corrupt');
    const viaDir = await orchestrationBacklogItems({ repo: REPO, directory: dir, now: NOW });
    expect(viaDir.map((i) => i.id)).toEqual([expect.stringMatching(/^orchestration-invalid-/)]);
    expect(viaDir[0]!.prompt).toContain('directory');
  });

  it('produces valid backlog items with honest prompts and stable dedup ids', async () => {
    const staleAt = new Date(NOW_MS - ORCHESTRATION_STALE_ADMITTED_MS - 86_400_000).toISOString();
    await writeDefaultJournal(home, journal([
      receipt({ status: 'reserved', specialist: 'sentinel', job: 'RQ-ORCH-1' }),
      receipt({ status: 'admitted', assignedAt: staleAt, job: 'RQ-OLD-1' }),
      receipt({ status: 'admitted', assignedAt: staleAt, job: 'RQ-OLD-2' }),
      receipt({ status: 'admitted', assignedAt: staleAt, job: 'RQ-OLD-3' }),
    ]));
    const items = await orchestrationBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item.priority).toBe(3);
      expect(item.area).toBe('orchestration');
      expect(item.repo).toBe(REPO);
      expect(item.prompt).toContain('orchestrateFleet');
      expect(item.prompt).toContain('no-change');
    }
    // A refresh re-derives identical ids — downstream dedup adds nothing new.
    const again = await orchestrationBacklogItems({ repo: REPO, now: NOW });
    expect(again.map((i) => i.id)).toEqual(items.map((i) => i.id));
  });
});

describe('discoverBacklog wiring', () => {
  it('folds orchestration journal evidence into discovery for the fleet repo only', async () => {
    const home = await mkdtemp(join(tmpdir(), 'orchestration-discover-'));
    const saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    try {
      delete process.env.ASHLR_HOME;
      delete process.env.ASHLR_RUNS_DIR;
      process.env.HOME = home;
      // discoverBacklog reads the real clock: reserved receipts carry no age bar,
      // so a fresh assignedAt keeps the evidence live at real now.
      await writeDefaultJournal(home, journal([receipt({ assignedAt: new Date().toISOString() })]));
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const result = await discoverBacklog(REPO, { gh: greenGh });
      expect(result.items.some((i) => i.id.startsWith('orchestration-'))).toBe(true);
      expect(result.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      const other = await discoverBacklog('ashlrai/other', { gh: greenGh });
      expect(other.items.some((i) => i.id.startsWith('orchestration-'))).toBe(false);
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      await rm(home, { recursive: true, force: true });
    }
  });
});
