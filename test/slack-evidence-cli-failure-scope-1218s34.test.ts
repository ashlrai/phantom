import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetSlackEvidence } from '../src/cli/fleet-slack-evidence.js';
import { readSlackEvidenceBundle } from '../src/core/agents/slack-evidence-bundle.js';

const thread = '1734040000.000100';
const channelId = 'C024BE91L';
const messageTs = '1734040060.000200';
const asOf = '2026-12-18T12:03:00.000Z';
const now = () => new Date(asOf);
type Bundle = ReturnType<typeof readSlackEvidenceBundle>;
const healthy: Bundle = {
  schema: 'phantom.fleet.slack-evidence.v1',
  scope: 'Local journal and send evidence only; does not prove current runtime reachability, durable task ownership, or execution.',
  thread,
  collectionScope: { thread, channelId },
  asOf,
  rows: [{ at: asOf, channelId, threadTs: thread, messageTs, ingress: 'posted', outcome: 'answered' }],
  counts: { total: 1, answered: 1, uncertain: 0, busFailed: 0, unanswered: 0 },
  sources: { journal: 'ok', sends: 'ok' },
};

afterEach(() => vi.restoreAllMocks());

describe('fleet slack-evidence CLI failure scope', () => {
  it('reports thread-only collector failure scope without private throw details', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const readBundle = vi.fn((): Bundle => { throw new Error('/private/thread-only failure'); });

    expect(await cmdFleetSlackEvidence(['--thread', thread, '--json'], { now, readBundle })).toBe(1);

    const output = String(log.mock.calls[0]?.[0]);
    expect(JSON.parse(output)).toEqual({
      schema: healthy.schema,
      scope: healthy.scope,
      thread,
      collectionScope: { thread },
      asOf,
      rows: [],
      counts: { total: 0, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 },
      sources: { journal: 'degraded', sends: 'degraded' },
      sourceState: 'unavailable',
      failureReason: 'slack-evidence-unavailable',
    });
    expect(output).not.toContain('private');
    expect(output).not.toContain('fresh');
    expect(output).not.toContain('/private');
  });

  it('reports selected channel scope on collector failure', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const readBundle = vi.fn((): Bundle => { throw '/private/channel-selected failure'; });

    expect(await cmdFleetSlackEvidence(['--thread', thread, '--channel', channelId, '--json'], { now, readBundle })).toBe(1);

    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({
      schema: healthy.schema,
      scope: healthy.scope,
      thread,
      collectionScope: { thread, channelId },
      asOf,
      rows: [],
      counts: { total: 0, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 },
      sources: { journal: 'degraded', sends: 'degraded' },
      sourceState: 'unavailable',
      failureReason: 'slack-evidence-unavailable',
    });
  });

  it('echoes exact selection while keeping failure unavailable and freshness absent', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const readBundle = vi.fn((): Bundle => { throw new Error('/private/exact failure'); });

    expect(await cmdFleetSlackEvidence([
      '--thread', thread,
      '--channel', channelId,
      '--message', messageTs,
      '--max-age-seconds', '60',
      '--json',
    ], { now, readBundle })).toBe(1);

    const parsed = JSON.parse(String(log.mock.calls[0]?.[0]));
    expect(parsed).toEqual({
      schema: healthy.schema,
      scope: healthy.scope,
      thread,
      collectionScope: { thread, channelId },
      selection: { channelId, messageTs },
      asOf,
      rows: [],
      counts: { total: 0, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 },
      sources: { journal: 'degraded', sends: 'degraded' },
      sourceState: 'unavailable',
      failureReason: 'slack-evidence-unavailable',
    });
    expect(parsed).not.toHaveProperty('freshness');
    expect(JSON.stringify(parsed)).not.toContain('private');
  });

  it('rejects invalid selector before any collector call', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const readBundle = vi.fn(() => healthy);

    expect(await cmdFleetSlackEvidence(['--thread', thread, '--message', messageTs, '--json'], { now, readBundle })).toBe(2);

    expect(readBundle).not.toHaveBeenCalled();
    // A --json refusal keeps stdout machine-readable and names the usage on stderr.
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({ v: 1, readOnly: true, error: 'Invalid slack-evidence arguments' });
    expect(error).toHaveBeenCalledOnce();
    expect(String(error.mock.calls[0]?.[0])).toContain('Usage: phm fleet slack-evidence');
  });

  it('keeps successful collector output free of failureReason', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const readBundle = vi.fn(() => healthy);

    expect(await cmdFleetSlackEvidence(['--thread', thread, '--channel', channelId, '--json'], { now, readBundle })).toBe(0);

    const parsed = JSON.parse(String(log.mock.calls[0]?.[0]));
    expect(parsed).toEqual(healthy);
    expect(parsed).not.toHaveProperty('failureReason');
  });
});
