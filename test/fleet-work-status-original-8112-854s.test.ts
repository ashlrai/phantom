import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cmdFleetWorkStatus } from '../src/cli/fleet-work-status.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { WORK_ITEM_STATUS_FRAME_BEGIN, WORK_ITEM_STATUS_FRAME_END } from '../src/core/agents/bus-cli-adapters.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import { mutateBusWorkClaim } from '../src/core/fleet/bus-work-claims.js';
import { postBusReply } from '../src/core/fleet/bus-reply-post.js';

let directory: string, root: string, runs: string;
const now = Date.parse('2026-11-21T12:00:00.000Z');
const iso = new Date(now).toISOString();
const id = 'fake-work-status';
function snapshot(path: string): unknown {
  return readdirSync(path).sort().map(name => {
    const file = join(path, name), stat = statSync(file);
    return [name, stat.mtimeMs, stat.isDirectory() ? snapshot(file) : readFileSync(file, 'utf8')];
  });
}
function post(channel: 'slack' | 'imessage' = 'slack') {
  expect(appendBusInbox({ id, from: 'fake-requester', to: 'fake-worker', priority: 'P1', ttl: 10_000_000,
    channel, channel_ref: channel === 'slack' ? 'slack:T0FAKE:C0FAKE:1700000000.000100' : 'fake-imessage-thread',
    sender: { agent_id: 'fake-requester', vendor: 'fake', human: true, team: true }, external: false,
    body: { text: 'routed, running, verified' } }, { root, now: () => now }).status).toBe('posted');
}
async function read(args: string[] = [id, '--json']) {
  const before = snapshot(directory);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdFleetWorkStatus(args)).toBe(0);
  const output = String(log.mock.calls.at(-1)![0]);
  expect(snapshot(directory)).toEqual(before);
  return args.includes('--json') ? JSON.parse(output) : output;
}
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'fleet-work-status-'));
  runs = join(directory, 'runs'); root = join(directory, 'ashlr', 'fleet');
  vi.stubEnv('ASHLR_HOME', join(directory, 'ashlr')); vi.stubEnv('ASHLR_RUNS_DIR', runs);
  vi.spyOn(Date, 'now').mockReturnValue(now);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(directory, { recursive: true, force: true }); });

it('registers the verb and reads exact ingress journal identities without assigning work', async () => {
  expect(resolveFleetSubcommand('work-status')).toMatchObject({ exportName: 'cmdFleetWorkStatus' });
  expect((await FLEET_SUBCOMMAND_LOADERS['work-status']!()).cmdFleetWorkStatus).toBe(cmdFleetWorkStatus);
  mkdirSync(join(runs, 'slack-bridge'), { recursive: true, mode: 0o700 });
  writeFileSync(join(runs, 'slack-bridge/journal.jsonl'), JSON.stringify({ at: iso, eventId: id,
    decision: 'ingested', bus: 'failed' }) + '\n', { mode: 0o600 });
  expect(await read()).toMatchObject({ state: 'RECEIVED', asOf: iso, source: 'slack-bridge/journal.jsonl', sources: { inbox: 'missing', claims: 'missing', journal: 'ok' } });
  expect(await read(['different', '--json'])).toMatchObject({ state: 'RECEIVED', asOf: 'unknown', missing: expect.arrayContaining(['ingress receipt']) });
});

it.each(['slack', 'imessage'] as const)('reads %s bus claims and PR/head replies without modifying stores', async channel => {
  post(channel);
  expect(await read()).toMatchObject({ state: 'RECEIVED', source: 'bus-inbox/messages.json' });
  expect(mutateBusWorkClaim({ action: 'acquire', id, owner: 'fake-worker', leaseMs: 60_000, root }).status).toBe('acquired');
  expect(await read()).toMatchObject({ state: 'RUNNING', owner: 'fake-worker', asOf: iso });
  vi.mocked(Date.now).mockReturnValue(now + 32 * 60_000);
  expect(await read()).toMatchObject({ state: 'ASSIGNED', missing: expect.arrayContaining(['fresh running evidence']) });
  expect(postBusReply(id, 'fake-block', { blocked: { dependency: 'review PR 7' } }, { root, now: () => now }).outcome).toBe('posted');
  expect(await read()).toMatchObject({ state: 'BLOCKED', source: 'bus-reply:fake-block' });
  expect(postBusReply(id, 'fake-verified', { verified: { pr: 7, head: 'a'.repeat(40) } }, { root, now: () => now }).outcome).toBe('posted');
  expect(await read()).toMatchObject({ state: 'VERIFIED', source: 'bus-reply:fake-verified' });
  expect(await read([id])).toBe(`VERIFIED · fake-worker · as of ${iso} · source bus-reply:fake-verified · missing: journal missing`);
});

it('scrubs untrusted owner in both formats and never emits fencing tokens', async () => {
  post();
  const fake = `ghp_${'FAKEONLY'.repeat(5)}`;
  const claim = mutateBusWorkClaim({ action: 'acquire', id, owner: fake, leaseMs: 60_000, root });
  expect(claim.status).toBe('acquired');
  const json = JSON.stringify(await read());
  const line = await read([id]);
  expect(json).not.toContain(fake);
  expect(line).not.toContain(fake);
  expect(claim.token).toBeTruthy();
  expect(json).not.toContain(claim.token);
  expect(line).not.toContain(claim.token);
});

it('frames the verdict line for session CLIs and carries it as framed under --json', async () => {
  post();
  expect(mutateBusWorkClaim({ action: 'acquire', id, owner: 'fake-worker', leaseMs: 60_000, root }).status).toBe('acquired');
  const framed = await read([id, '--frame', 'claude']);
  const lines = String(framed).split('\n');
  expect(lines[0]).toBe(WORK_ITEM_STATUS_FRAME_BEGIN);
  expect(lines.at(-1)).toBe(WORK_ITEM_STATUS_FRAME_END);
  expect(lines).toHaveLength(3);
  expect(lines[1]).toContain('RUNNING');
  expect(lines[1]).toContain('fake-worker');
  const json = await read([id, '--json', '--frame', 'codex']);
  expect(json.state).toBe('RUNNING');
  expect(json.framed.split('\n')[0]).toBe(WORK_ITEM_STATUS_FRAME_BEGIN);
  expect(json.framed).toContain('RUNNING');
  expect(json.framed.split('\n').at(-1)).toBe(WORK_ITEM_STATUS_FRAME_END);
});

it('refuses missing, repeated, unknown and flag-looking --frame values', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  for (const args of [
    [id, '--frame'],
    [id, '--frame', 'not-a-cli'],
    [id, '--frame=claude'],
    [id, '--frame', 'claude', '--frame', 'codex'],
    ['--frame', 'claude'],
  ]) expect(await cmdFleetWorkStatus(args)).toBe(2);
  expect(log).not.toHaveBeenCalled();
  // --json consumed as the failing --frame value still counts: the refusal
  // reads --json off raw argv, so stdout carries the typed usage envelope.
  expect(await cmdFleetWorkStatus([id, '--frame', '--json'])).toBe(2);
  expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({ schemaVersion: 1, command: 'work-status',
    readOnly: true, error: { code: 'usage' } });
});

it('answers --json usage refusals with the typed command envelope', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  // --json can sit after the failing token or be the failing token itself
  // (a repeated flag); stderr keeps the usage text either way.
  for (const args of [['--bogus', '--json'], ['--json', '--bogus'], [id, '--json', '--json']]) {
    log.mockClear(); err.mockClear();
    expect(await cmdFleetWorkStatus(args)).toBe(2);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({ schemaVersion: 1, command: 'work-status',
      readOnly: true, error: { code: 'usage', fix: 'Run: phm fleet work-status --help' } });
    expect(err).toHaveBeenCalled();
  }
  // Without --json the refusal stays stderr-only.
  log.mockClear(); err.mockClear();
  expect(await cmdFleetWorkStatus(['--bogus'])).toBe(2);
  expect(log).not.toHaveBeenCalled();
  expect(err).toHaveBeenCalled();
});

it('does not associate a journal alias with an unrelated claim', async () => {
  post();
  expect(mutateBusWorkClaim({ action: 'acquire', id, owner: 'fake-worker', leaseMs: 60_000, root }).status).toBe('acquired');
  mkdirSync(join(runs, 'slack-bridge'), { recursive: true, mode: 0o700 });
  writeFileSync(join(runs, 'slack-bridge/journal.jsonl'), JSON.stringify({ at: iso, eventId: 'fake-event',
    envelopeId: id, decision: 'ingested', bus: 'failed' }) + '\n', { mode: 0o600 });
  expect(await read(['fake-event', '--json'])).toMatchObject({ state: 'RECEIVED', asOf: iso });
  expect(await read(['fake-event', '--json'])).not.toHaveProperty('owner');
});

it('reports malformed stores without writing them', async () => {
  mkdirSync(join(root, 'bus-inbox'), { recursive: true });
  writeFileSync(join(root, 'bus-inbox/messages.json'), '{bad');
  mkdirSync(join(runs, 'slack-bridge'), { recursive: true });
  writeFileSync(join(runs, 'slack-bridge/journal.jsonl'), '{bad\n');
  expect(await read()).toMatchObject({ sources: { inbox: 'unavailable', journal: 'degraded' } });
});

it('does not create missing stores and refuses write-like flags', async () => {
  expect(await read()).toMatchObject({ state: 'RECEIVED', asOf: 'unknown' });
  const before = snapshot(directory);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdFleetWorkStatus(['--help'])).toBe(0);
  expect(log).toHaveBeenCalled();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  for (const args of [[], [id, '--send'], [id, '--json', '--json'], ['\n']]) expect(await cmdFleetWorkStatus(args)).toBe(2);
  expect(snapshot(directory)).toEqual(before);
});
