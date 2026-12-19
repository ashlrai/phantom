import { describe, expect, it } from 'vitest';
import { composeSlackDotEvidenceReply } from '../src/core/comms/slack-dot-evidence-reply.js';

const suggestion = 'Suggested read-only test (on runtime host): phm fleet bridge-check --json';
const diagnostic = 'synthetic failure at /fake/local/evidence-source';

describe('Slack Dot evidence source factory failure', () => {
  it.each([
    ['agent-fake', 'agent-fake', 'evidence-source-initialization-failed'],
    [null, 'unknown', 'bridge-owner-unknown, evidence-source-initialization-failed'],
    ['agent-fake\nInjected: unsafe', 'unknown', 'bridge-owner-unknown, evidence-source-initialization-failed'],
  ])('keeps the blocked receipt safe for owner %s', async (owner, expectedOwner, missing) => {
    const reply = await composeSlackDotEvidenceReply(new Date('2026-12-18T10:00:00Z'), {
      resolveOwner: async () => owner,
      completionNow: () => new Date('2026-12-18T10:00:01Z'),
      packetDeps: () => { throw new Error(diagnostic); },
    });
    const lines = reply.split('\n');
    expect(reply.length).toBeLessThan(1500);
    expect(lines).toEqual([
      'Phantom evidence as of 2026-12-18T10:00:01.000Z (read-only, grants nothing)',
      'Status: BLOCKED',
      'Runtime: UNAVAILABLE',
      'Claims: UNAVAILABLE',
      `Bridge owner: ${expectedOwner}`,
      'Transport: unknown',
      suggestion,
      `Missing: ${missing}`,
    ]);
    expect(lines.filter(line => line === suggestion)).toHaveLength(1);
    expect(reply).not.toContain(diagnostic);
    expect(reply).not.toContain('Injected: unsafe');
  });
});
