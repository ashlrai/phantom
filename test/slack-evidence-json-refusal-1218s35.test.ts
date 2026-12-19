import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetSlackEvidence } from '../src/cli/fleet-slack-evidence.js';
import type { readSlackEvidenceBundle } from '../src/core/agents/slack-evidence-bundle.js';

const thread = '1734040000.000100';
const channelId = 'C024BE91L';
const messageTs = '1734040060.000200';
const marker = '/private/fake-marker-1218s35';
type Bundle = ReturnType<typeof readSlackEvidenceBundle>;
const bundle: Bundle = {
  schema: 'phantom.fleet.slack-evidence.v1', scope: 'synthetic', thread,
  collectionScope: { thread, channelId }, asOf: '2026-12-18T12:03:00.000Z',
  rows: [{ at: '2026-12-18T12:03:00.000Z', channelId, threadTs: thread, messageTs, ingress: 'posted', outcome: 'answered' }],
  counts: { total: 1, answered: 1, uncertain: 0, busFailed: 0, unanswered: 0 },
  sources: { journal: 'ok', sends: 'ok' },
};
afterEach(() => vi.restoreAllMocks());

describe('slack-evidence argument refusals', () => {
  const cases = [
    ['--thread', 'bad'], [], ['--thread'], ['--thread', thread, '--channel', marker],
    ['--thread', thread, '--message', messageTs], ['--thread', thread, '--max-age-seconds', '0'],
    ['--thread', thread, '--unknown'], ['--thread', thread, '--thread', thread],
    ['--thread', thread, 'extra'],
  ];
  it.each(cases.flatMap((args) => [[['--json', ...args]], [[...args, '--json']]]))(
    'returns one sanitized JSON refusal for %j', async (args) => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const readBundle = vi.fn(() => bundle);
      expect(await cmdFleetSlackEvidence(args, { readBundle })).toBe(2);
      expect(readBundle).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledOnce();
      const output = String(log.mock.calls[0][0]);
      expect(JSON.parse(output)).toEqual({ v: 1, readOnly: true, error: 'Invalid slack-evidence arguments' });
      expect(output).not.toContain(marker);
      expect(error).toHaveBeenCalledOnce();
      expect(String(error.mock.calls[0][0])).toContain('Usage:');
    },
  );
  it('preserves exact selection and sanitized collector failure', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const readBundle = vi.fn(() => bundle);
    const args = ['--thread', thread, '--channel', channelId, '--message', messageTs, '--json'];
    expect(await cmdFleetSlackEvidence(args, { readBundle })).toBe(0);
    expect(JSON.parse(String(log.mock.calls[0][0])).selection).toEqual({ channelId, messageTs });
    readBundle.mockImplementation(() => { throw new Error(marker); });
    expect(await cmdFleetSlackEvidence(args, { readBundle, now: () => new Date(0) })).toBe(1);
    const output = String(log.mock.calls[1][0]);
    expect(JSON.parse(output)).toMatchObject({ collectionScope: { thread, channelId }, selection: { channelId, messageTs }, failureReason: 'slack-evidence-unavailable' });
    expect(output).not.toContain(marker);
  });
  it('retains text refusal and lone help', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const readBundle = vi.fn(() => bundle);
    expect(await cmdFleetSlackEvidence(['--help'], { readBundle })).toBe(0);
    expect(await cmdFleetSlackEvidence(['-h'], { readBundle })).toBe(0);
    expect(await cmdFleetSlackEvidence(['bad'], { readBundle })).toBe(2);
    expect(log).toHaveBeenCalledTimes(3);
    expect(error).not.toHaveBeenCalled();
    expect(readBundle).not.toHaveBeenCalled();
  });
});
