import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  RESEARCH_INTAKE_QUEUE_TAIL_BYTES,
  researchIntakeBacklogItems,
} from '../src/core/improve/research-intake-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW = new Date('2026-12-01T12:00:00.000Z');
/** Lint override the research-proposals suite uses: every repo folder "exists". */
const LINT = { isDir: () => true, reposRoot: '/tmp/fleet' };

const TOPICS = `# Research topics

- TOPIC-A | Survey how agent fleets schedule research work.
- TOPIC-B | Compare digest-driven proposal queues across factories.
`;

/** A digest in the writer's shape: S-sources plus a ## Proposals section. */
const DIGEST = `# Fleet research digest

## S1 — Spawn fleet model
- Checked: 2026-11-30.
- Source: [writeup](https://example.com/spawn)
- Takeaway: Production signals become work via a triage agent.

## S2 — Queue review gates
- Checked: 2026-11-30.
- Source: [post](https://example.com/gates)

## Proposals

- RQ-INTAKE-ONE | S1,S2 | impact=4 effort=m confidence=high repo=phantom pool=codex-personal tier=work | Add intake starvation checks in src/core/improve/research-intake-backlog.ts. | Acceptance: npx vitest run test/improve-research-intake-backlog.test.ts passes.
- RQ-INTAKE-TWO | S1 | impact=4 effort=s confidence=medium repo=phantom pool=codex-personal tier=work | Note a field in src/cli/fleet-research-digest.ts. | Acceptance: npm run check:docs passes.
- RQ-INTAKE-LOW | S2 | impact=1 effort=l confidence=low | Rejigger src/cli/queue.ts defaults. | Acceptance: npx vitest run test/queue.test.ts passes.
`;

const QUEUE_LINES = [
  '- READY RQ-OTHER-1 (P2, pool=codex-personal, tier=work, repo=phantom): unrelated queued work on src/core/fleet/lane-health.ts.',
  '- CLAIMED RQ-OTHER-2 (P2, pool=devin, tier=work, repo=phantom): another claimed job.',
].join('\n') + '\n';

const JOBS_LINES = [
  JSON.stringify({ job: 'RQ-OTHER-1', status: 'MERGED' }),
  JSON.stringify({ job: 'RQ-OTHER-2', status: 'RUNNING' }),
].join('\n') + '\n';

describe('researchIntakeBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'research-intake-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await rm(home, { recursive: true, force: true });
  });

  /** A fleet-mirror checkout carrying docs/research/. */
  async function checkout(name: string, files: Record<string, string>): Promise<string> {
    const dir = join(home, name);
    const researchDir = join(dir, 'docs', 'research');
    await mkdir(researchDir, { recursive: true });
    for (const [file, text] of Object.entries(files)) await writeFile(join(researchDir, file), text);
    return dir;
  }

  /** A runs dir whose queue/router-queue.md and metrics/jobs.jsonl carry the given text. */
  async function runs(name: string, queue: string, jobs?: string): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'queue'), { recursive: true });
    await mkdir(join(dir, 'metrics'), { recursive: true });
    await writeFile(join(dir, 'queue', 'router-queue.md'), queue);
    if (jobs !== undefined) await writeFile(join(dir, 'metrics', 'jobs.jsonl'), jobs);
    return dir;
  }

  const base = (checkoutDir: string, runsDir: string) => ({
    repo: 'ashlrai/phantom',
    checkoutDir,
    runsDir,
    lint: LINT,
    now: NOW,
  });

  it('emits both items when topics are declared, no RQ-RESEARCH id exists, and a digest admits proposals', async () => {
    const co = await checkout('mirror-a', { 'TOPICS.md': TOPICS, 'fleet-digest-2026-11-08.md': DIGEST });
    const rd = await runs('runs-a', QUEUE_LINES, JOBS_LINES);
    const items = await researchIntakeBacklogItems(base(co, rd));
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'research-intake' });
      expect(item.id).toMatch(/^research-intake-[0-9a-f]{16}$/);
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item.prompt).toContain('no-change');
    }
    const [starved, review] = items;
    expect(starved!.title).toContain('restock');
    expect(starved!.prompt).toContain('RQ-RESEARCH-');
    expect(starved!.prompt).toContain('TOPICS.md');
    expect(starved!.prompt).toContain('restockQueue');
    expect(starved!.prompt).toContain('generateResearchLines');
    expect(review!.title).toContain('digest');
    expect(review!.prompt).toContain('admits 2 of 3');
    expect(review!.prompt).toContain('fleet-digest-2026-11-08.md');
    expect(review!.prompt).toContain('research-digest');
    expect(review!.prompt).toContain('score=1');
  });

  it('derives stable ids across refreshes so re-assertion cannot twin items', async () => {
    const co = await checkout('mirror-b', { 'TOPICS.md': TOPICS, 'fleet-digest-2026-11-08.md': DIGEST });
    const rd = await runs('runs-b', QUEUE_LINES, JOBS_LINES);
    const first = await researchIntakeBacklogItems(base(co, rd));
    const second = await researchIntakeBacklogItems(base(co, rd));
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('emits only the digest item once RQ-RESEARCH ids are recorded in the queue window', async () => {
    const co = await checkout('mirror-c', { 'TOPICS.md': TOPICS, 'fleet-digest-2026-11-08.md': DIGEST });
    const queue = `${QUEUE_LINES}- READY RQ-RESEARCH-20261130-TOPIC-A (P2, pool=codex-personal, tier=work, repo=phantom): Research Survey how agent fleets schedule research work.\n`;
    const rd = await runs('runs-c', queue, JOBS_LINES);
    const items = await researchIntakeBacklogItems(base(co, rd));
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('admits 2 of 3');
    expect(items[0]!.prompt).not.toContain('starved');
  });

  it('emits no digest item when every proposal dedups or drops, and no starved item without TOPICS.md', async () => {
    // The admitted proposal ids already sit in the queue corpus → dedup drops them.
    const queue = `${QUEUE_LINES}- READY RQ-INTAKE-ONE (P2, pool=codex-personal, tier=work, repo=phantom): Add intake starvation checks.\n- READY RQ-INTAKE-TWO (P2, pool=codex-personal, tier=work, repo=phantom): Note a field.\n`;
    const co = await checkout('mirror-d', { 'fleet-digest-2026-11-08.md': DIGEST });
    const rd = await runs('runs-d', queue, JOBS_LINES);
    expect(await researchIntakeBacklogItems(base(co, rd))).toEqual([]);
  });

  it('emits nothing for degraded evidence: missing queue, missing checkout, missing research dir, other repos', async () => {
    const co = await checkout('mirror-e', { 'TOPICS.md': TOPICS, 'fleet-digest-2026-11-08.md': DIGEST });
    const rd = await runs('runs-e', QUEUE_LINES, JOBS_LINES);
    expect(await researchIntakeBacklogItems(base(co, join(home, 'no-such-runs')))).toEqual([]);
    expect(await researchIntakeBacklogItems(base(join(home, 'no-such-mirror'), rd))).toEqual([]);
    const bare = join(home, 'bare-checkout');
    await mkdir(bare, { recursive: true });
    expect(await researchIntakeBacklogItems(base(bare, rd))).toEqual([]);
    expect(await researchIntakeBacklogItems({ ...base(co, rd), repo: 'ashlrai/lexicon' })).toEqual([]);
    expect(await researchIntakeBacklogItems({ ...base(co, rd), repo: '' })).toEqual([]);
  });

  it('keeps the digest item honest when the jobs ledger is unreadable', async () => {
    const co = await checkout('mirror-f', { 'fleet-digest-2026-11-08.md': DIGEST });
    const rd = await runs('runs-f', QUEUE_LINES); // no metrics/jobs.jsonl
    const items = await researchIntakeBacklogItems(base(co, rd));
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('jobs ledger was unreadable');
    expect(items[0]!.prompt).toContain('queue corpus alone');
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const co = await checkout('mirror-g', { 'TOPICS.md': TOPICS, 'fleet-digest-2026-11-08.md': DIGEST });
    const pad = 'x'.repeat(RESEARCH_INTAKE_QUEUE_TAIL_BYTES + 1024);
    const rd = await runs('runs-g', pad + '\n' + QUEUE_LINES, JOBS_LINES);
    const items = await researchIntakeBacklogItems(base(co, rd));
    expect(items).toHaveLength(2);
    expect(items.every((i) => i.prompt.includes('retained window') && i.prompt.includes('lower bound'))).toBe(true);
  });

  it('skips markdown without a ## Proposals section', async () => {
    const files: Record<string, string> = {
      'TOPICS.md': TOPICS,
      'notes-00.md': '# Notes\n\nNo proposals section here.\n',
      'notes-01.md': '# More notes\n\nStill nothing to queue.\n',
      'fleet-digest-2026-11-08.md': DIGEST,
    };
    const co = await checkout('mirror-h', files);
    const rd = await runs('runs-h', QUEUE_LINES, JOBS_LINES);
    const items = await researchIntakeBacklogItems(base(co, rd));
    // TOPICS.md declares topics and the queue has no RQ-RESEARCH id → starved item;
    // the digest still admits → review item. The notes files contribute nothing.
    expect(items).toHaveLength(2);
    expect(items[1]!.prompt).toContain('fleet-digest-2026-11-08.md');
    expect(items[1]!.prompt).not.toContain('notes-0');
  });
});
