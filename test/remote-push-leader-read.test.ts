/**
 * The phone's "Leader replied" push (core/web/remote-push-leader.ts). The
 * runtime reads three local Verse routes, folds them into speaker lines and
 * diffs them against a watermark. The only existing suite drives the watcher
 * with an injected reader, so the reader itself (the part that parses live
 * route bodies and must fail closed while the fleet is stopped) had no test.
 */
import { describe, expect, it } from 'vitest';
import {
  diffLeaderRepliesForPush,
  readLeaderRepliesForPush,
  validLeaderReplies,
} from '../src/core/web/remote-push-leader.js';

const THREAD = '/api/verse/leader/thread?limit=50';
const FLEET = '/api/verse/fleet/runs';
const OWNER = '/api/verse/comms/owner-thread?limit=100';

type Bodies = Partial<Record<typeof THREAD | typeof FLEET | typeof OWNER, unknown>>;

function routes(overrides: Bodies = {}) {
  const bodies: Record<string, unknown> = {
    [THREAD]: { messages: [] },
    [FLEET]: { outbox: [] },
    [OWNER]: { schema: 'comms.owner-thread.v1', messages: [], status: { kill: false, paused: false } },
    ...overrides,
  };
  const asked: string[] = [];
  const read = async (path: string) => {
    asked.push(path);
    if (!(path in bodies)) throw new Error(`unexpected read ${path}`);
    return bodies[path];
  };
  return { read, asked };
}

const line = (who: string, at: number, text = `reply ${at}`, source = 'desktop') => ({ who, source, at, text });

describe('readLeaderRepliesForPush', () => {
  it('reads the three Leader surfaces and labels each speaker', async () => {
    const { read, asked } = routes({
      [THREAD]: { messages: [
        { from: 'mason', channel: 'desktop', at: '2026-12-21T10:00:00.000Z', text: 'status?' },
        { from: 'leader', channel: 'desktop', at: '2026-12-21T10:01:00.000Z', text: 'All green.' },
      ] },
      [FLEET]: { outbox: [{ at: '2026-12-21T10:02:00.000Z', text: 'Merged #12.' }] },
      [OWNER]: { schema: 'comms.owner-thread.v1', messages: [
        { direction: 'inbound', channel: 'telegram', at: '2026-12-21T10:03:00.000Z', text: 'thanks' },
        { direction: 'outbound', channel: 'telegram', at: '2026-12-21T10:04:00.000Z', text: 'Anytime.' },
      ] },
    });
    const lines = await readLeaderRepliesForPush(read);
    expect(asked.sort()).toEqual([OWNER, FLEET, THREAD].sort());
    expect(lines).toEqual([
      { who: 'mason', source: 'desktop', at: Date.parse('2026-12-21T10:00:00.000Z'), text: 'status?' },
      { who: 'leader', source: 'desktop', at: Date.parse('2026-12-21T10:01:00.000Z'), text: 'All green.' },
      { who: 'leader', source: 'outbox', at: Date.parse('2026-12-21T10:02:00.000Z'), text: 'Merged #12.' },
      { who: 'mason', source: 'telegram', at: Date.parse('2026-12-21T10:03:00.000Z'), text: 'thanks' },
      { who: 'leader', source: 'telegram', at: Date.parse('2026-12-21T10:04:00.000Z'), text: 'Anytime.' },
    ]);
    expect(validLeaderReplies(lines)).toBe(true);
  });

  it('accepts the bare-array thread body and the outbox minute stamp in Eastern time', async () => {
    const { read } = routes({
      [THREAD]: [{ from: 'leader', channel: 'desktop', at: '2026-12-21T10:01:00.000Z', text: 'hi' }],
      // Mason's outbox stamps are New York wall-clock minutes; December is EST (UTC-5).
      [FLEET]: { outbox: [{ at: '2026-12-21 12:00', text: 'Noon note.' }] },
    });
    const lines = await readLeaderRepliesForPush(read) as Array<{ source: string; at: number }>;
    expect(lines.map(l => l.source)).toEqual(['desktop', 'outbox']);
    expect(lines[1]!.at).toBe(Date.parse('2026-12-21T17:00:00.000Z'));
  });

  it.each([
    ['the fleet is stopped (KILL)', { [OWNER]: { schema: 'comms.owner-thread.v1', messages: [], status: { kill: true } } }],
    ['the fleet is paused', { [OWNER]: { schema: 'comms.owner-thread.v1', messages: [], status: { paused: true } } }],
    ['the owner thread is unavailable', { [OWNER]: { schema: 'comms.owner-thread.v1', messages: [], unavailable: true } }],
    ['the owner thread has another schema', { [OWNER]: { schema: 'comms.owner-thread.v2', messages: [] } }],
    ['the fleet read has no outbox', { [FLEET]: { outbox: null } }],
    ['the thread read is not a list', { [THREAD]: { messages: 'nope' } }],
    ['a route is down', { [THREAD]: null }],
  ])('refuses the read when %s, so the watermark cannot move', async (_why, overrides) => {
    await expect(readLeaderRepliesForPush(routes(overrides as Bodies).read)).rejects.toThrow('Leader read unavailable');
  });

  it.each([
    ['an unknown thread speaker', { [THREAD]: { messages: [{ from: 'agent', channel: 'desktop', at: '2026-12-21T10:00:00.000Z', text: 'x' }] } }, 'Leader thread malformed'],
    ['a thread row without text', { [THREAD]: { messages: [{ from: 'leader', channel: 'desktop', at: '2026-12-21T10:00:00.000Z' }] } }, 'Leader thread malformed'],
    ['an outbox row with a numeric time', { [FLEET]: { outbox: [{ at: 1, text: 'x' }] } }, 'Leader outbox malformed'],
    ['an owner row with no direction', { [OWNER]: { schema: 'comms.owner-thread.v1', messages: [{ channel: 'sms', at: '2026-12-21T10:00:00.000Z', text: 'x' }] } }, 'Owner thread malformed'],
  ])('rejects the whole read on %s instead of guessing', async (_why, overrides, message) => {
    await expect(readLeaderRepliesForPush(routes(overrides as Bodies).read)).rejects.toThrow(message);
  });
});

describe('validLeaderReplies', () => {
  it('accepts well-typed lines up to the 3000-line bound and nothing else', () => {
    expect(validLeaderReplies([])).toBe(true);
    expect(validLeaderReplies(Array.from({ length: 3000 }, (_, i) => line('leader', i)))).toBe(true);
    expect(validLeaderReplies(Array.from({ length: 3001 }, (_, i) => line('leader', i)))).toBe(false);
    expect(validLeaderReplies(null)).toBe(false);
    expect(validLeaderReplies({ 0: line('leader', 1) })).toBe(false);
    expect(validLeaderReplies([{ ...line('leader', 1), at: '1' }])).toBe(false);
    expect(validLeaderReplies([{ who: 'leader', source: 'desktop', at: 1 }])).toBe(false);
  });
});

describe('diffLeaderRepliesForPush', () => {
  it('baselines silently on the first read', () => {
    expect(diffLeaderRepliesForPush(null, [line('leader', 5), line('leader', 9)])).toEqual({ newestAt: 9, intent: null });
  });

  it('counts only Leader replies newer than the mark', () => {
    const result = diffLeaderRepliesForPush(5, [
      line('leader', 4), line('leader', 5), line('leader', 6), line('mason', 7), line('leader', 8, 'note', 'system'), line('leader', 9),
    ]);
    expect(result).toEqual({ newestAt: 9, intent: { kind: 'leader-reply', count: 2 } });
  });

  it('counts the same reply seen on several channels once', () => {
    const result = diffLeaderRepliesForPush(1, [
      line('leader', 2, 'Merged #12.', 'desktop'), line('leader', 3, ' Merged #12. ', 'outbox'), line('leader', 4, 'Merged #12.', 'telegram'),
    ]);
    expect(result.intent).toEqual({ kind: 'leader-reply', count: 1 });
  });

  it('never moves the mark backwards and ignores unparseable times', () => {
    expect(diffLeaderRepliesForPush(10, [line('leader', 3), line('leader', Number.NaN)])).toEqual({ newestAt: 10, intent: null });
  });

  it('a baseline with no replies still pushes the first reply that arrives', () => {
    const first = diffLeaderRepliesForPush(null, [line('mason', 1)]);
    expect(first.intent).toBeNull();
    expect(diffLeaderRepliesForPush(first.newestAt, [line('mason', 1), line('leader', 2)]).intent)
      .toEqual({ kind: 'leader-reply', count: 1 });
  });
});
