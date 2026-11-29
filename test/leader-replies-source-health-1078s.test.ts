import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readLeaderReplies } from '../src/core/fleet/mason-outbox.js';

describe('leader replies source health', () => {
  let dir: string;
  let plan: string;
  let outbox: string;
  const planReply = '## 2026-11-17 ~09:00 ET\n**Reply for Mason**: "Plan reply."\n';
  const outboxReply = '## 2026-11-17T16:00:00Z\nOutbox reply.\n';

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'reply-health-'));
    plan = join(dir, 'PLAN-LOG.md');
    outbox = join(dir, 'MASON-OUTBOX.md');
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it('reports a healthy plan and missing outbox while retaining plan entries', async () => {
    await writeFile(plan, planReply);
    const result = await readLeaderReplies({ planLog: plan });
    expect(result.sourceHealth).toEqual({ planLog: 'healthy', outbox: 'missing' });
    expect(result.sourceState).toBe('healthy');
    expect(result.reason).toBeUndefined();
    expect(result.replies).toEqual([{ at: '2026-11-17 09:00', text: 'Plan reply.', source: 'plan-log' }]);
    expect(result.entries).toHaveLength(1);
  });

  it('distinguishes an unreadable outbox from a missing one', async () => {
    await writeFile(plan, planReply);
    await mkdir(outbox);
    const result = await readLeaderReplies({ planLog: plan });
    expect(result.sourceHealth).toEqual({ planLog: 'healthy', outbox: 'unknown' });
    expect(result.sourceState).toBe('healthy');
    expect(result.replies[0]?.text).toBe('Plan reply.');
  });

  it.each(['missing', 'unknown'] as const)('keeps a healthy outbox reply when the plan is %s', async state => {
    if (state === 'unknown') await mkdir(plan);
    await writeFile(outbox, outboxReply);
    const result = await readLeaderReplies({ planLog: plan });
    expect(result.sourceHealth).toEqual({ planLog: state, outbox: 'healthy' });
    expect(result.sourceState).toBe(state);
    expect(result.reason).toContain(state === 'missing' ? 'No PLAN-LOG file' : 'Could not read the PLAN-LOG');
    expect(result.replies).toEqual([{ at: '2026-11-17T16:00:00Z', text: 'Outbox reply.', source: 'outbox' }]);
    expect(result.entries).toEqual([]);
  });

  it('reports both absent journals independently', async () => {
    const result = await readLeaderReplies({ planLog: plan });
    expect(result.sourceHealth).toEqual({ planLog: 'missing', outbox: 'missing' });
    expect(result.sourceState).toBe('missing');
    expect(result.replies).toEqual([]);
    expect(result.entries).toEqual([]);
  });

  it('reports empty journals as healthy', async () => {
    await writeFile(plan, '');
    await writeFile(outbox, '');
    const result = await readLeaderReplies({ planLog: plan });
    expect(result.sourceHealth).toEqual({ planLog: 'healthy', outbox: 'healthy' });
    expect(result.sourceState).toBe('healthy');
    expect(result.replies).toEqual([]);
    expect(result.entries).toEqual([]);
  });

  it('does not request the sibling outbox for an explicit file', async () => {
    await writeFile(plan, planReply);
    await writeFile(outbox, outboxReply);
    const result = await readLeaderReplies({ file: plan });
    expect(result.sourceHealth).toEqual({ planLog: 'healthy', outbox: 'not-requested' });
    expect(result.sourceState).toBe('healthy');
    expect(result.replies.map(reply => reply.source)).toEqual(['plan-log']);
    expect(result.entries).toHaveLength(1);
  });
});
