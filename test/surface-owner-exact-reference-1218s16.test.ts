import { describe, expect, it } from 'vitest';
import type { FleetClaim } from '../src/core/fleet/coordination.js';
import { readSurfaceOwner, type SurfaceOwnerDeps } from '../src/core/fleet/surface-owner.js';

const NOW = Date.parse('2026-12-18T12:00:00Z');
const PATH = 'src/cli/fleet-dot-handoff.ts';
const claim = (task: string, agent = 'fake-agent', repo = 'ashlrai/phantom'): FleetClaim => ({
  id: `fake-${agent}`, repo, task, agent, claimedAt: NOW - 1000, expiresAt: NOW + 60_000,
});
const report = (claims: FleetClaim[]) => {
  const deps: SurfaceOwnerDeps = {
    now: () => NOW,
    board: () => ({ schema: 'fleet.coordination.v1', state: 'known', claims, messages: [], proposals: [], expiredClaims: 0 }),
    log: async path => path === PATH
      ? [{ sha: 'abc1234', date: '2026-12-17T12:00:00Z', subject: 'bridge(RQ-PHX-FAKE1): history (#42)', filesChanged: 1 }]
      : [],
  };
  return readSurfaceOwner('dot-handoff', deps);
};

describe('surface owner exact references', () => {
  it.each(['dot-handoff', 'work on `dot-handoff`, please', `(${PATH}:12)`, `edit '${PATH}', now`])(
    'accepts a complete reference: %s',
    async task => {
      expect(await report([claim(task)])).toMatchObject({ owner: 'fake-agent', ownerSource: 'advisory-claim', authority: 'none' });
    },
  );

  it.each(['dot-handoff-old', 'prefixdot-handoff', `${PATH}.backup`, `nested/${PATH}`, 'DOT-HANDOFF'])(
    'ignores a misleading reference: %s',
    async task => {
      const result = await report([claim(task)]);
      expect(result).toMatchObject({ owner: 'UNKNOWN', ownerSource: 'none', liveClaims: [], lastLanded: { jobId: 'RQ-PHX-FAKE1', pr: 42 } });
      expect(result!.reasons).toContain('no live claim names this surface; lastLanded is history, not ownership');
    },
  );

  it('keeps a true claim unambiguous alongside misleading claims', async () => {
    const result = await report([claim('dot-handoff', 'real-agent'), claim(`nested/${PATH}`, 'other-agent')]);
    expect(result).toMatchObject({ owner: 'real-agent', ownerSource: 'advisory-claim' });
    expect(result!.liveClaims.map(c => c.agent)).toEqual(['real-agent']);
  });

  it('keeps two true claims ambiguous and excludes foreign repositories', async () => {
    const result = await report([claim('dot-handoff', 'agent-a'), claim(`${PATH}:12`, 'agent-b'), claim('dot-handoff', 'foreign-agent', 'ashlrai/lexicon')]);
    expect(result).toMatchObject({ owner: 'UNKNOWN', ownerSource: 'none' });
    expect(result!.liveClaims.map(c => c.agent)).toEqual(['agent-a', 'agent-b']);
    expect(result!.reasons).toContain('2 live claims name this surface');
    expect(await report([claim('dot-handoff', 'foreign-agent', 'ashlrai/lexicon')]))
      .toMatchObject({ owner: 'UNKNOWN', liveClaims: [] });
  });
});
