import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentChannel, registerAgentIdentity, stableAgentId } from '../src/core/agents/bus-identity.js';
import {
  postChannelMessage, readAgentInbox, sendDirectMessage, sendHandoff,
} from '../src/core/agents/bus-unified.js';
import { cmdFleetAgentFollow } from '../src/cli/fleet-agent-follow.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';
import type { AgentBusFollowRecord } from '../src/core/agents/bus-follow.js';

const NOW = 1_800_000_000_000;

let base: string, fleetRoot: string, runsRoot: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'fleet-agent-follow-'));
  fleetRoot = join(base, 'fleet');
  runsRoot = join(base, 'runs');
  vi.spyOn(Date, 'now').mockImplementation(() => NOW);
  vi.stubEnv('ASHLR_RUNS_DIR', runsRoot);
  vi.stubEnv('PHM_AGENT_ID', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

const seed = () => ({ root: fleetRoot, now: () => NOW });

const register = (...handles: string[]) => {
  for (const handle of handles) {
    expect(registerAgentIdentity({ handle }, seed()).status).toBe('created');
  }
};

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);

interface Captured {
  code: number;
  lines: string[];
  records: AgentBusFollowRecord[];
}

/** Runs the verb with a manual deadline clock: the first poll sees `now`,
 * every interval sleep jumps it past any duration, so the stream always
 * ends deterministically — 'expired' after one page cycle, 'replied' on the
 * first matching page, never on real time. A throwing `extra.emit` models a
 * rejected sink: the record is never captured, exactly like a refused write. */
async function follow(args: string[], extra: { emit?: (line: string) => void } = {}): Promise<Captured> {
  const lines: string[] = [];
  let now = 0;
  const code = await cmdFleetAgentFollow(args, {
    emit: (line: string) => { extra.emit?.(line); lines.push(line); },
    clock: () => now,
    sleep: async () => { now = 1_000_000_000; },
  });
  return { code, lines, records: lines.map(line => JSON.parse(line) as AgentBusFollowRecord) };
}

const messages = (records: AgentBusFollowRecord[]) =>
  records.filter((row): row is Extract<AgentBusFollowRecord, { type: 'message' }> => row.type === 'message');
const checkpoints = (records: AgentBusFollowRecord[]) =>
  records.filter((row): row is Extract<AgentBusFollowRecord, { type: 'checkpoint' }> => row.type === 'checkpoint');

describe('fleet agent-follow', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('agent-follow')).toEqual({ module: './fleet-agent-follow.js', exportName: 'cmdFleetAgentFollow' });
  });

  it('prints usage on --help and -h without acting', async () => {
    const log = output();
    expect(await cmdFleetAgentFollow(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet agent-follow');
    log.mockClear();
    expect(await cmdFleetAgentFollow(['nova', '-h'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('--duration-ms');
  });

  it('answers an honest final checkpoint on a verified-missing store', async () => {
    register('nova');
    const { code, records } = await follow(['--root', fleetRoot, 'nova', '--duration-ms', '5000', '--interval-ms', '100', '--json']);
    expect(code).toBe(0);
    expect(records).toEqual([{ type: 'checkpoint', cursor: 0, skipped: 0 }]);
  });

  it('streams addressed mail as projected inbox rows and ends with a resume checkpoint', async () => {
    register('atlas', 'nova', 'orion');
    createAgentChannel({ name: 'eng', createdBy: 'atlas', members: ['nova', 'orion'] }, seed());
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'dm one', id: 'dm-1' }, seed());
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'dm urgent', id: 'dm-p0', priority: 'P0' }, seed());
    await postChannelMessage({ from: 'orion', channel: 'eng', text: 'channel post', id: 'ch-1' }, seed());
    await sendHandoff({ from: 'atlas', to: 'nova', taskId: 'RQ-HO-1', prompt: 'take this', id: 'ho-1' }, seed());
    await sendDirectMessage({ from: 'nova', to: 'atlas', text: 'not for nova', id: 'dm-out' }, seed());
    const { code, records } = await follow(['--root', fleetRoot, 'nova', '--duration-ms', '5000', '--interval-ms', '100', '--json']);
    expect(code).toBe(0);
    const rows = messages(records);
    // Priority band first (P0 wake, then the P1 handoff), P2 mail in arrival order.
    expect(rows.map(row => row.envelope.id)).toEqual(['dm-p0', 'ho-1', 'dm-1', 'ch-1']);
    expect(rows.map(row => row.kind)).toEqual(['dm', 'handoff', 'dm', 'channel']);
    expect(rows.map(row => row.priority)).toEqual(['P0', 'P1', 'P2', 'P2']);
    const dm = rows.find(row => row.envelope.id === 'dm-1')!;
    expect(dm).toMatchObject({ fromAgent: 'atlas', channel: null });
    expect(dm.summary).toContain('dm one');
    const ch = rows.find(row => row.envelope.id === 'ch-1')!;
    expect(ch).toMatchObject({ kind: 'channel', channel: 'eng' });
    // One advance checkpoint after the page's messages plus the final
    // expiry checkpoint — both carry the scan's verified skipped count, 0
    // on a clean store, the same coverage every sibling inbox read reports.
    const marks = checkpoints(records);
    expect(marks).toHaveLength(2);
    expect(marks.every(row => row.skipped === 0)).toBe(true);
    expect(marks[0]!.cursor).toBeGreaterThan(0);
    expect(marks[1]).toEqual({ type: 'checkpoint', cursor: marks[0]!.cursor, skipped: 0 });
  });

  it('falls back to PHM_AGENT_ID when no agent operand is given', async () => {
    register('nova', 'atlas');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'dm', id: 'dm-self' }, seed());
    vi.stubEnv('PHM_AGENT_ID', 'nova');
    const { code, records } = await follow(['--root', fleetRoot, '--duration-ms', '5000', '--interval-ms', '100', '--json']);
    expect(code).toBe(0);
    expect(messages(records).map(row => row.envelope.id)).toEqual(['dm-self']);
  });

  it('resolves agent:, id and alias refs to the same stream', async () => {
    register('atlas', 'nova');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'dm', id: 'dm-ref' }, seed());
    for (const ref of ['agent:nova', stableAgentId('nova'), 'nova']) {
      const { code, records } = await follow(['--root', fleetRoot, ref, '--duration-ms', '5000', '--interval-ms', '100', '--json']);
      expect(code).toBe(0);
      expect(messages(records).map(row => row.envelope.id)).toEqual(['dm-ref']);
    }
  });

  it('narrows through the shared inbox filters inside the watch', async () => {
    register('atlas', 'nova', 'orion');
    createAgentChannel({ name: 'eng', createdBy: 'atlas', members: ['nova'] }, seed());
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'alpha note', thread: 'rq-1', id: 'dm-a' }, seed());
    await sendDirectMessage({ from: 'orion', to: 'nova', text: 'beta note', id: 'dm-b' }, seed());
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'gamma', id: 'dm-c', priority: 'P0' }, seed());
    await postChannelMessage({ from: 'atlas', channel: 'eng', text: 'room', id: 'ch-1' }, seed());
    const watch = async (args: string[]) => {
      const { code, records } = await follow(['--root', fleetRoot, 'nova', ...args, '--duration-ms', '5000', '--interval-ms', '100', '--json']);
      expect(code).toBe(0);
      return messages(records).map(row => row.envelope.id);
    };
    expect(await watch([])).toEqual(['dm-c', 'dm-a', 'dm-b', 'ch-1']);
    expect(await watch(['--kind', 'dm'])).toEqual(['dm-c', 'dm-a', 'dm-b']);
    expect(await watch(['--kind', 'channel'])).toEqual(['ch-1']);
    expect(await watch(['--from', 'agent:atlas'])).toEqual(['dm-c', 'dm-a', 'ch-1']);
    expect(await watch(['--exclude-from', 'agent:atlas'])).toEqual(['dm-b']);
    expect(await watch(['--with', 'agent:atlas'])).toEqual(['dm-c', 'dm-a']);
    expect(await watch(['--contains', 'alpha'])).toEqual(['dm-a']);
    expect(await watch(['--id', 'dm-b'])).toEqual(['dm-b']);
    expect(await watch(['--thread', 'rq-1'])).toEqual(['dm-a']);
    expect(await watch(['--priority', 'P0'])).toEqual(['dm-c']);
    expect(await watch(['--channel', 'eng'])).toEqual(['ch-1']);
    // --after resumes strictly after a persisted cursor: the first
    // cursor-ordered row drops, the rest re-sort priority band first.
    const page = readAgentInbox('nova', { limit: 1 }, seed());
    if (page.status !== 'ok') throw new Error('inbox read failed');
    expect(await watch(['--after', String(page.nextCursor)])).toEqual(['dm-c', 'dm-b', 'ch-1']);
  });

  it('ends --until-reply \'replied\' with exit 0 on the awaited reply', async () => {
    register('atlas', 'nova');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'the request', id: 'dm-req' }, seed());
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'unrelated', id: 'dm-noise', replyTo: 'other' }, seed());
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'the answer', id: 'dm-reply', replyTo: 'dm-req' }, seed());
    const { code, records } = await follow(['--root', fleetRoot, 'nova', '--json', '--duration-ms', '60000', '--interval-ms', '100',
      '--in-reply-to', 'dm-req', '--until-reply']);
    expect(code).toBe(0);
    const rows = messages(records);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ envelope: { id: 'dm-reply' } });
    expect(rows[0]!.summary).toContain('the answer');
    expect(checkpoints(records).at(-1)).toMatchObject({ type: 'checkpoint', skipped: 0 });
  });

  it('exits 1 when --until-reply closes its window without the awaited reply', async () => {
    register('atlas', 'nova');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'the request', id: 'dm-req' }, seed());
    const { code, records } = await follow(['--root', fleetRoot, 'nova', '--json', '--duration-ms', '5000', '--interval-ms', '100',
      '--in-reply-to', 'dm-req', '--until-reply']);
    expect(code).toBe(1);
    expect(messages(records)).toHaveLength(0);
    expect(checkpoints(records).at(-1)).toMatchObject({ type: 'checkpoint' });
  });

  it('requires --in-reply-to with --until-reply', async () => {
    register('nova');
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await cmdFleetAgentFollow(['--root', fleetRoot, 'nova', '--json', '--duration-ms', '100', '--until-reply'])).toBe(2);
    expect(err.mock.calls.length).toBeGreaterThan(0);
  });

  it('marks each message record framed under --frame and leaves checkpoints bare', async () => {
    register('atlas', 'nova');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'hello follow', id: 'dm-frame' }, seed());
    const { code, records } = await follow(['--root', fleetRoot, 'nova', '--duration-ms', '5000', '--interval-ms', '100', '--json', '--frame', 'claude']);
    expect(code).toBe(0);
    const row = messages(records)[0] as (AgentBusFollowRecord & { framed?: string }) | undefined;
    expect(row?.framed).toContain('BEGIN UNTRUSTED AGENT BUS MESSAGES');
    expect(row?.framed).toContain('dm-frame');
    expect(row?.framed).toContain('END UNTRUSTED AGENT BUS MESSAGES');
    expect(checkpoints(records).every(mark => !('framed' in mark))).toBe(true);
  });

  it('refuses malformed flags and missing addresses as usage errors', async () => {
    register('nova');
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [
      ['nova', 'extra'], ['--json', '--json'], ['--until-reply', '--until-reply'],
      ['--priority', 'P9'], ['--kind', 'bogus'], ['--result', 'bogus'],
      ['--key', 'not a key'], ['--repo', 'not a slug'], ['--since', 'not a time'],
      ['--before', 'not a time'], ['--after', '-1'], ['--after', 'abc'],
      ['--duration-ms', 'abc'], ['--interval-ms', '5'], ['--frame', 'gemini'],
      ['--unknown-flag'], ['--root', 'relative/path'], ['--frame'],
    ]) {
      // --interval-ms 5 passes the CLI integer check; the core request
      // verdict is 'invalid' — the fleet spelling maps it to exit 2 as well.
      expect(await cmdFleetAgentFollow(['--root', fleetRoot, 'nova', '--json', '--duration-ms', '100', ...args])).toBe(2);
    }
    // --json is required: the stream only emits JSONL records.
    expect(await cmdFleetAgentFollow(['--root', fleetRoot, 'nova', '--duration-ms', '100'])).toBe(2);
    // --duration-ms is required.
    expect(await cmdFleetAgentFollow(['--root', fleetRoot, 'nova', '--json'])).toBe(2);
    // No operand and no PHM_AGENT_ID: the stream has no addressee.
    expect(await cmdFleetAgentFollow(['--root', fleetRoot, '--json', '--duration-ms', '100'])).toBe(2);
    expect(err.mock.calls.length).toBeGreaterThan(0);
  });

  it('reports core-invalid requests as exit 2 and unknown agents as exit 1', async () => {
    register('nova');
    // --duration-ms 0 passes the CLI integer check; the core request
    // verdict is 'invalid' — the fleet spelling maps it to exit 2.
    const bad = await follow(['--root', fleetRoot, 'nova', '--json', '--duration-ms', '0', '--interval-ms', '100']);
    expect(bad.code).toBe(2);
    expect(bad.records).toHaveLength(0);
    // A channel name outside the channel grammar is a core 'invalid' page
    // verdict, never a usage error the CLI can see.
    const badFilter = await follow(['--root', fleetRoot, 'nova', '--json', '--duration-ms', '5000', '--interval-ms', '100', '--channel', 'Bad Channel']);
    expect(badFilter.code).toBe(2);
    expect(badFilter.records).toHaveLength(0);
    // A ref that resolves to no registered identity is unknown-agent — exit 1
    // with no invented stream, the same verdict the agents spelling reports.
    const ghost = await follow(['--root', fleetRoot, 'agent:ghost', '--json', '--duration-ms', '5000', '--interval-ms', '100']);
    expect(ghost.code).toBe(1);
    expect(ghost.records).toHaveLength(0);
  });

  it('fails the stream as output-unavailable when the sink rejects a record', async () => {
    register('atlas', 'nova');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'one', id: 'dm-1' }, seed());
    const { code, records } = await follow(['--root', fleetRoot, 'nova', '--json', '--duration-ms', '5000', '--interval-ms', '100'],
      { emit: () => { throw new Error('sink closed'); } });
    expect(code).toBe(1);
    expect(records).toHaveLength(0);
  });

  it('cancels cleanly on an aborted signal', async () => {
    register('nova');
    const controller = new AbortController();
    controller.abort();
    let now = 0;
    const code = await cmdFleetAgentFollow(['--root', fleetRoot, 'nova', '--json', '--duration-ms', '60000', '--interval-ms', '100'], {
      signal: controller.signal,
      clock: () => now,
      sleep: async () => { now = 1_000_000_000; },
    });
    expect(code).toBe(0);
  });

  it('streams through console.log by default', async () => {
    register('atlas', 'nova');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'cli mail', id: 'dm-cli' }, seed());
    const log = output();
    let now = 0;
    const code = await cmdFleetAgentFollow(['--root', fleetRoot, 'nova', '--json', '--duration-ms', '5000', '--interval-ms', '100'], {
      clock: () => now,
      sleep: async () => { now = 1_000_000_000; },
    });
    expect(code).toBe(0);
    const lines = log.mock.calls.map(call => String(call[0])).filter(line => line.startsWith('{'));
    const parsed = lines.map(line => JSON.parse(line) as AgentBusFollowRecord);
    expect(messages(parsed).map(row => row.envelope.id)).toEqual(['dm-cli']);
    expect(checkpoints(parsed).at(-1)).toMatchObject({ type: 'checkpoint' });
  });

  it('answers the same JSONL stream the agents bus follow spelling serves', async () => {
    register('atlas', 'nova');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'parity dm', id: 'dm-parity' }, seed());
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'parity out', id: 'dm-parity-out', replyTo: 'other' }, seed());
    const fleet = await follow(['--root', fleetRoot, 'nova', '--json', '--duration-ms', '300', '--interval-ms', '100']);
    expect(fleet.code).toBe(0);
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsBusUnified(['follow', 'nova', '--json', '--duration-ms', '400', '--interval-ms', '100', '--root', fleetRoot],
      t => out.push(t), t => err.push(t), { PHM_AGENT_ID: '' });
    expect(code).toBe(0);
    expect(fleet.lines).toEqual(out);
  });
});
