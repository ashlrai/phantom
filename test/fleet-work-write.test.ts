/**
 * `ashlr fleet work-write` — the fleet-CLI spelling of the unified agent
 * bus's two work-feed write verbs (`agents bus work post` and
 * `agents bus work status`, the same ops `ashlr_agent_bus_work_write`
 * serves over MCP). Every op delegates to the same core send the
 * `agents bus` spelling and the MCP tool dispatch to, so the suite
 * proves the fleet surface lands the same `work.post`/`work.status`
 * envelopes in the same store the fleet reads serve: a posted
 * announcement reads back through `readBusWorkFeed`, a status moves the
 * job's projected state, and a stable `--id` retry deduplicates.
 *
 * The honest verdicts are the contract: `conflict` for a job id the live
 * feed already shows or a status on a job the feed does not show or the
 * sender did not announce, `refused` for a status from a non-announcing
 * identity, `invalid` for a malformed body/claim key/provider/dispatch
 * triple/status/priority/ttl/id or the dead-letter `--to` (exit 2, the
 * fleet write-verb convention) — and every usage error exits 2 before
 * any store write. Hermetic: HOME/ASHLR_HOME are the suite's relocated
 * temp home, `--root` retargets store+registry into a per-test mkdtemp,
 * and PHM_AGENT_ID is stubbed so `--from` resolution is explicit. No
 * real ~/.ashlr is touched.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { readBusWorkFeed } from '../src/core/agents/bus-work-feed-read.js';
import type { UnifiedBusOptions } from '../src/core/agents/bus-unified.js';
import { cmdFleetWorkWrite } from '../src/cli/fleet-work-write.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';

let root: string;
let log: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fleet-work-write-'));
  vi.stubEnv('PHM_AGENT_ID', '');
  log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const options = (): UnifiedBusOptions => ({ root });
const register = (handle: string) => {
  expect(registerAgentIdentity({ handle }, options()).status).toBe('created');
};
const lastJson = () => JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
const write = (args: string[]) => cmdFleetWorkWrite([...args, '--root', root]);
const feed = () => {
  const read = readBusWorkFeed(options());
  if (read.status !== 'ok') throw new Error(`feed ${read.status}`);
  return read.jobs;
};
const post = (job: string, extra: string[] = []) =>
  write(['post', '--job', job, '--title', `title ${job}`, '--repo', 'ashlrai/phantom',
    '--provider', 'claude', '--from', 'atlas', '--id', `wp-${job}`, ...extra]);

describe('fleet work-write registration and help', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('work-write')).toEqual({
      module: './fleet-work-write.js', exportName: 'cmdFleetWorkWrite',
    });
  });

  it('answers --help with usage and writes nothing', async () => {
    expect(await cmdFleetWorkWrite(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet work-write');
    expect(await cmdFleetWorkWrite(['post', '--help'])).toBe(0);
    expect(await cmdFleetWorkWrite(['status', '-h'])).toBe(0);
    expect(feed()).toHaveLength(0);
  });
});

describe('fleet work-write post', () => {
  it('announces a job the work feed projects, with claim keys and the dispatch triple', async () => {
    register('atlas');
    expect(await post('RQ-T-1', ['--claim', 'queue:RQ-T-1', '--claim', 'path:ashlrai/phantom:src/**',
      '--tier', 'work', '--scope', 'one file', '--acceptance', 'tests pass',
      '--priority', 'P1', '--ttl', '60000', '--to', 'workers'])).toBe(0);
    const result = lastJson();
    expect(result).toMatchObject({ status: 'posted', to: 'workers' });
    expect(result['id']).toBe('wp-RQ-T-1');
    expect(result['cursor']).toBeTypeOf('number');
    const jobs = feed();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ id: 'RQ-T-1', status: 'queued',
      title: 'title RQ-T-1', repo: 'ashlrai/phantom',
      claimKeys: ['queue:RQ-T-1', 'path:ashlrai/phantom:src/**'],
      dispatch: { tier: 'work', scope: 'one file', acceptance: 'tests pass' } });
  });

  it('defaults --to to the leaders sink and --from to PHM_AGENT_ID', async () => {
    register('atlas');
    vi.stubEnv('PHM_AGENT_ID', 'atlas');
    expect(await write(['post', '--job', 'RQ-T-2', '--title', 't', '--repo', 'a/b',
      '--provider', 'claude', '--id', 'wp-2'])).toBe(0);
    expect(lastJson()).toMatchObject({ status: 'posted', to: 'leaders' });
    log.mockClear();
    vi.stubEnv('PHM_AGENT_ID', '');
    expect(await write(['post', '--job', 'RQ-T-3', '--title', 't', '--repo', 'a/b',
      '--provider', 'claude', '--id', 'wp-3'])).toBe(2);
  });

  it('refuses a second announcement of the same job id', async () => {
    register('atlas');
    expect(await post('RQ-T-1')).toBe(0);
    log.mockClear();
    // A different --id reposting the same job id is a feed conflict, not a duplicate.
    expect(await write(['post', '--job', 'RQ-T-1', '--title', 'again', '--repo', 'ashlrai/phantom',
      '--provider', 'claude', '--from', 'atlas', '--id', 'wp-again'])).toBe(1);
    expect(lastJson()).toMatchObject({ status: 'conflict' });
    expect(feed()).toHaveLength(1);
  });

  it('reports unknown-sender and provider-contract verdicts honestly', async () => {
    register('atlas');
    expect(await write(['post', '--job', 'RQ-T-1', '--title', 't', '--repo', 'a/b',
      '--provider', 'claude', '--from', 'ghost', '--id', 'wp-g'])).toBe(1);
    expect(lastJson()).toMatchObject({ status: 'unknown-sender' });
    log.mockClear();
    // No provider and no runtime on the sender identity: the core's invalid verdict.
    expect(await write(['post', '--job', 'RQ-T-2', '--title', 't', '--repo', 'a/b',
      '--from', 'atlas', '--id', 'wp-np'])).toBe(2);
    expect(lastJson()).toMatchObject({ status: 'invalid' });
    log.mockClear();
    expect(await write(['post', '--job', 'RQ-T-3', '--title', 't', '--repo', 'a/b',
      '--provider', 'bogus', '--from', 'atlas', '--id', 'wp-bp'])).toBe(2);
    expect(lastJson()).toMatchObject({ status: 'invalid' });
    expect(feed()).toHaveLength(0);
  });
});

describe('fleet work-write status', () => {
  it('moves the announced job through the feed the status reports', async () => {
    register('atlas');
    expect(await post('RQ-T-1')).toBe(0);
    expect(await write(['status', '--job', 'RQ-T-1', '--status', 'running',
      '--detail', 'picked up', '--from', 'atlas', '--id', 'ws-1'])).toBe(0);
    const result = lastJson();
    expect(result).toMatchObject({ status: 'posted', statusRecorded: true });
    expect(feed()[0]).toMatchObject({ id: 'RQ-T-1', status: 'running' });
  });

  it('deduplicates a stable --id status retry to duplicate', async () => {
    register('atlas');
    expect(await post('RQ-T-1')).toBe(0);
    const args = ['status', '--job', 'RQ-T-1', '--status', 'running', '--from', 'atlas', '--id', 'ws-1'];
    expect(await write(args)).toBe(0);
    log.mockClear();
    expect(await write(args)).toBe(0);
    expect(lastJson()).toMatchObject({ status: 'duplicate', id: 'ws-1' });
    expect(feed()).toHaveLength(1);
  });

  it('refuses a status on a job the feed does not show and from a non-announcer', async () => {
    register('atlas'); register('nova');
    expect(await write(['status', '--job', 'RQ-MISSING', '--status', 'running',
      '--from', 'atlas', '--id', 'ws-x'])).toBe(2);
    expect(lastJson()).toMatchObject({ status: 'invalid' });
    log.mockClear();
    expect(await post('RQ-T-1')).toBe(0);
    log.mockClear();
    expect(await write(['status', '--job', 'RQ-T-1', '--status', 'idle',
      '--from', 'nova', '--id', 'ws-y'])).toBe(1);
    expect(lastJson()).toMatchObject({ status: 'refused' });
    expect(feed()[0]).toMatchObject({ status: 'queued' });
  });

  it('reports the claim-holder fan-out fields on a terminal status', async () => {
    register('atlas');
    expect(await post('RQ-T-1')).toBe(0);
    expect(await write(['status', '--job', 'RQ-T-1', '--status', 'done',
      '--from', 'atlas', '--id', 'ws-done'])).toBe(0);
    const result = lastJson();
    expect(result).toMatchObject({ status: 'posted', statusRecorded: true });
    expect(result['claimHoldersWoken']).toBeTypeOf('number');
    expect(result['claimHolders']).toBeTypeOf('number');
    expect(feed()[0]).toMatchObject({ status: 'done' });
  });
});

describe('fleet work-write usage errors', () => {
  it('refuses an unknown op, an op-less call and write-looking tokens', async () => {
    expect(await cmdFleetWorkWrite(['bogus', '--job', 'x'])).toBe(2);
    expect(await cmdFleetWorkWrite([])).toBe(2);
    expect(await cmdFleetWorkWrite(['post', '--job', 'x', '--claim'])).toBe(2);
    expect(await write(['status', '--job', 'x', '--status', 'done', '--root', 'relative/path'])).toBe(2);
  });

  it('keeps the per-op flag scoping — a flag the op does not take is a usage error', async () => {
    register('atlas');
    // status takes no announcement fields
    expect(await write(['status', '--job', 'RQ-T-1', '--status', 'done', '--title', 'x', '--from', 'atlas'])).toBe(2);
    expect(await write(['status', '--job', 'RQ-T-1', '--status', 'done', '--claim', 'queue:x', '--from', 'atlas'])).toBe(2);
    expect(await write(['status', '--job', 'RQ-T-1', '--status', 'done', '--tier', 'fast', '--from', 'atlas'])).toBe(2);
    // post takes no status fields
    expect(await write(['post', '--job', 'RQ-T-1', '--title', 't', '--repo', 'a/b', '--detail', 'x',
      '--provider', 'claude', '--from', 'atlas'])).toBe(2);
    expect(await write(['post', '--job', 'RQ-T-1', '--title', 't', '--repo', 'a/b', '--status', 'done',
      '--provider', 'claude', '--from', 'atlas'])).toBe(2);
    // neither op takes a positional or a message-body flag
    expect(await write(['post', 'extra', '--job', 'RQ-T-1', '--title', 't', '--repo', 'a/b',
      '--provider', 'claude', '--from', 'atlas'])).toBe(2);
    expect(await write(['status', '--job', 'RQ-T-1', '--status', 'done', '--text', 'hi', '--from', 'atlas'])).toBe(2);
    expect(await write(['status', '--job', 'RQ-T-1', '--status', 'done', '--kind', 'note', '--from', 'atlas'])).toBe(2);
    expect(feed()).toHaveLength(0);
  });

  it('validates required flags, the dispatch triple and the enums before dispatch', async () => {
    register('atlas');
    expect(await write(['post', '--title', 't', '--repo', 'a/b', '--provider', 'claude', '--from', 'atlas'])).toBe(2); // --job missing
    expect(await write(['post', '--job', 'RQ-T-1', '--repo', 'a/b', '--provider', 'claude', '--from', 'atlas'])).toBe(2); // --title missing
    expect(await write(['post', '--job', 'RQ-T-1', '--title', 't', '--provider', 'claude', '--from', 'atlas'])).toBe(2); // --repo missing
    expect(await write(['status', '--job', 'RQ-T-1', '--from', 'atlas'])).toBe(2); // --status missing
    // the dispatch triple is all-or-none and --tier is the closed enum
    expect(await post('RQ-T-1', ['--tier', 'fast'])).toBe(2);
    expect(await post('RQ-T-1', ['--scope', 's', '--acceptance', 'a'])).toBe(2);
    expect(await post('RQ-T-1', ['--tier', 'warp', '--scope', 's', '--acceptance', 'a'])).toBe(2);
    expect(await write(['status', '--job', 'RQ-T-1', '--status', 'bogus', '--from', 'atlas'])).toBe(2);
    expect(await write(['status', '--job', 'RQ-T-1', '--status', 'done', '--ttl', 'soon', '--from', 'atlas'])).toBe(2);
    expect(await write(['status', '--job', 'RQ-T-1', '--status', 'done', '--status', 'idle', '--from', 'atlas'])).toBe(2); // duplicate
    expect(await write(['status', '--job', 'RQ-T-1', '--status', 'done', '--claim', 'a', '--claim', 'b', '--from', 'atlas'])).toBe(2); // --claim not repeatable on status (not taken at all)
    // a bad priority is the core's invalid verdict, not a usage error — same split agents bus keeps
    expect(await write(['post', '--job', 'RQ-T-9', '--title', 't', '--repo', 'a/b', '--provider', 'claude',
      '--priority', 'P9', '--from', 'atlas'])).toBe(2);
    expect(lastJson()).toMatchObject({ status: 'invalid' });
    expect(feed()).toHaveLength(0);
  });

  it('writes nothing on a usage error', async () => {
    register('atlas');
    expect(await write(['post', '--job', 'RQ-T-1', '--title', 't', '--repo', 'a/b', '--provider', 'claude',
      '--from', 'atlas', '--bogus'])).toBe(2);
    expect(await write(['post', '--job', 'RQ-T-1', '--title', 't', '--repo', 'a/b', '--provider', 'claude',
      '--from', 'atlas', '--detail', 'x'])).toBe(2);
    expect(feed()).toHaveLength(0);
  });
});
