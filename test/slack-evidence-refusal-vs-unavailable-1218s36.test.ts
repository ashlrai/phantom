import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetSlackEvidence } from '../src/cli/fleet-slack-evidence.js';
import type { readSlackEvidenceBundle } from '../src/core/agents/slack-evidence-bundle.js';

const thread = '1734040000.000100';
const channelId = 'C024BE91L';
const messageTs = '1734040060.000200';
const asOf = '2026-12-18T12:03:00.000Z';
const marker = 'private-collector-exception';
type Bundle = ReturnType<typeof readSlackEvidenceBundle>;
const healthy: Bundle = {
  schema: 'phantom.fleet.slack-evidence.v1', scope: 'synthetic', thread,
  collectionScope: { thread, channelId }, asOf,
  rows: [{ at: asOf, channelId, threadTs: thread, messageTs, ingress: 'posted', outcome: 'answered' }],
  counts: { total: 1, answered: 1, uncertain: 0, busFailed: 0, unanswered: 0 },
  sources: { journal: 'ok', sends: 'ok' },
};
const exactArgs = ['--thread', thread, '--channel', channelId, '--message', messageTs, '--json'];

afterEach(() => vi.restoreAllMocks());

it.each([
  { kind: 'invalid', args: ['--thread', thread, '--message', messageTs, '--json'], exit: 2 },
  { kind: 'unavailable', args: exactArgs, exit: 1 },
  { kind: 'answered', args: exactArgs, exit: 0 },
])('distinguishes $kind evidence', async ({ kind, args, exit }) => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const readBundle = vi.fn((): Bundle => {
    if (kind === 'unavailable') throw new Error(marker);
    return healthy;
  });
  expect(await cmdFleetSlackEvidence(args, { readBundle, now: () => new Date(asOf) })).toBe(exit);
  expect(log).toHaveBeenCalledOnce();
  const output = String(log.mock.calls[0]?.[0]);
  const parsed = JSON.parse(output);
  expect(output).not.toContain(marker);
  if (kind === 'invalid') {
    expect(readBundle).not.toHaveBeenCalled();
    expect(parsed).toEqual({ v: 1, readOnly: true, error: 'Invalid slack-evidence arguments' });
    expect(error).toHaveBeenCalledOnce();
    expect(String(error.mock.calls[0]?.[0])).toContain('Usage: phm fleet slack-evidence');
  } else {
    expect(readBundle).toHaveBeenCalledOnce();
    expect(readBundle).toHaveBeenCalledWith(thread, expect.objectContaining({ channelId }));
    expect(error).not.toHaveBeenCalled();
    expect(parsed.collectionScope).toEqual({ thread, channelId });
    expect(parsed.selection).toEqual({ channelId, messageTs });
    if (kind === 'unavailable') {
      expect(parsed).toMatchObject({ asOf, rows: [], sourceState: 'unavailable', failureReason: 'slack-evidence-unavailable' });
    } else {
      expect(parsed.rows).toEqual(healthy.rows);
      expect(parsed.counts).toEqual(healthy.counts);
      expect(parsed).not.toHaveProperty('failureReason');
    }
  }
});
