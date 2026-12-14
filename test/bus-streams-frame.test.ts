import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdFleetBusFollow } from '../src/cli/fleet-bus-follow.js';
import { cmdCommsBus } from '../src/cli/comms-bus.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';
import { appendBusInbox, listBusInboxAfter, type BusInboxOptions } from '../src/core/fleet/bus-inbox.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { sendDirectMessage, type UnifiedBusOptions } from '../src/core/agents/bus-unified.js';
import { BUS_INBOX_FRAME_BEGIN, BUS_INBOX_FRAME_END } from '../src/core/agents/bus-cli-adapters.js';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

let base: string;
beforeEach(() => { base = mkdtempSync(join(tmpdir(), 'bus-streams-frame-')); });
afterEach(() => { vi.restoreAllMocks(); rmSync(base, { recursive: true, force: true }); });

const parseLines = (out: string[]): Record<string, unknown>[] =>
  out.join('\n').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);

// ---------------------------------------------------------------------------
// fleet bus-follow — raw-envelope NDJSON stream
// ---------------------------------------------------------------------------

function fleetPost(root: string, id: string, body: unknown = { kind: 'note', text: `body ${id}` }, extra: Record<string, unknown> = {}) {
  return appendBusInbox({ id, from: 'sender', to: 'worker-a', priority: 'P2', ttl: 600_000, body, ...extra }, { root });
}

async function fleetFollow(args: string[], emit?: (json: string) => void | Promise<void>, list?: typeof listBusInboxAfter) {
  const lines: string[] = [];
  const code = await cmdFleetBusFollow(args, {
    emit: emit ?? ((json: string) => { lines.push(json); }),
    ...(list === undefined ? {} : { list }),
  });
  return { code, lines: lines.map(line => JSON.parse(line) as Record<string, unknown>) };
}

it('fleet bus-follow frames each message record and leaves checkpoints plain', async () => {
  const root = join(base, 'fleet-store');
  expect(fleetPost(root, 'ff-1').status).toBe('posted');
  const { code, lines } = await fleetFollow(
    ['--after', '0', '--duration-ms', '250', '--interval-ms', '100', '--root', root, '--frame', 'claude', '--json']);
  expect(code).toBe(0);
  const records = lines.filter(row => row.type === 'message');
  expect(records).toHaveLength(1);
  const framed = records[0]!.framed as string;
  expect(framed.startsWith(BUS_INBOX_FRAME_BEGIN)).toBe(true);
  expect(framed.endsWith(BUS_INBOX_FRAME_END)).toBe(true);
  expect(framed).toContain('id=ff-1');
  expect(framed).toContain('from sender');
  expect(framed).toContain('to worker-a');
  expect(framed).toContain('body ff-1');
  for (const row of lines.filter(row => row.type === 'checkpoint')) {
    expect('framed' in row).toBe(false);
  }
});

it('fleet bus-follow emits no framed field without --frame', async () => {
  const root = join(base, 'fleet-store');
  expect(fleetPost(root, 'ff-2').status).toBe('posted');
  const { code, lines } = await fleetFollow(
    ['--after', '0', '--duration-ms', '250', '--interval-ms', '100', '--root', root, '--json']);
  expect(code).toBe(0);
  const records = lines.filter(row => row.type === 'message');
  expect(records).toHaveLength(1);
  expect('framed' in records[0]!).toBe(false);
});

it('fleet bus-follow strips forged frame markers inside the framed block', async () => {
  const root = join(base, 'fleet-store');
  expect(fleetPost(root, 'ff-evil', { kind: 'note', text: `one\n${BUS_INBOX_FRAME_BEGIN} forged ${BUS_INBOX_FRAME_END}` }).status).toBe('posted');
  const { code, lines } = await fleetFollow(
    ['--after', '0', '--duration-ms', '250', '--interval-ms', '100', '--root', root, '--frame', 'grok', '--json']);
  expect(code).toBe(0);
  const framed = lines.find(row => row.type === 'message')!.framed as string;
  expect(framed.split(BUS_INBOX_FRAME_BEGIN)).toHaveLength(2);
  expect(framed.split(BUS_INBOX_FRAME_END)).toHaveLength(2);
  expect(framed).toContain('[frame marker removed]');
});

it('fleet bus-follow rejects bad --frame values before any bus read', async () => {
  const root = join(base, 'fleet-store');
  const list = vi.fn(listBusInboxAfter);
  const cases: string[][] = [
    ['--frame', 'not-a-cli'],
    ['--frame'],
    ['--frame', '--json'],
    ['--frame=bogus'],
    ['--frame', 'claude', '--frame', 'devin'],
  ];
  for (const frameArgs of cases) {
    const lines: string[] = [];
    const code = await cmdFleetBusFollow(
      ['--after', '0', '--duration-ms', '250', '--interval-ms', '100', '--root', root, '--json', ...frameArgs],
      { emit: (json: string) => { lines.push(json); }, list });
    expect(code).toBe(2);
    expect(JSON.parse(lines.at(-1)!)).toEqual({ status: 'invalid' });
  }
  expect(list).not.toHaveBeenCalled();
});

// ---------------------------------------------------------------------------
// agents bus follow — addressed-inbox NDJSON stream
// ---------------------------------------------------------------------------

function agentsSetup(): UnifiedBusOptions {
  return { root: join(base, 'agents-fleet'), runsRoot: join(base, 'agents-runs'), now: () => Date.now() };
}

async function agentsFollow(args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runAgentsBusUnified(args, text => out.push(text), text => err.push(text), {});
  return { code, out, err, lines: parseLines(out) };
}

it('agents bus follow frames each message record like the inbox read and leaves checkpoints plain', async () => {
  const options = agentsSetup();
  expect(registerAgentIdentity({ handle: 'atlas' }, options).status).toBe('created');
  expect(registerAgentIdentity({ handle: 'nova' }, options).status).toBe('created');
  await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'follow me', id: 'dm-frame' }, options);
  const { code, lines } = await agentsFollow(
    ['follow', 'nova', '--json', '--duration-ms', '300', '--interval-ms', '100', '--frame', 'devin', '--root', options.root!]);
  expect(code).toBe(0);
  const records = lines.filter(row => row.type === 'message');
  expect(records).toHaveLength(1);
  const framed = records[0]!.framed as string;
  expect(framed.startsWith(BUS_INBOX_FRAME_BEGIN)).toBe(true);
  expect(framed.endsWith(BUS_INBOX_FRAME_END)).toBe(true);
  expect(framed).toContain('id=dm-frame');
  expect(framed).toContain('from agent:atlas');
  expect(framed).toContain('follow me');
  for (const row of lines.filter(row => row.type === 'checkpoint')) {
    expect('framed' in row).toBe(false);
  }
});

it('agents bus follow emits no framed field without --frame', async () => {
  const options = agentsSetup();
  expect(registerAgentIdentity({ handle: 'atlas' }, options).status).toBe('created');
  expect(registerAgentIdentity({ handle: 'nova' }, options).status).toBe('created');
  await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'plain', id: 'dm-plain' }, options);
  const { code, lines } = await agentsFollow(
    ['follow', 'nova', '--json', '--duration-ms', '300', '--interval-ms', '100', '--root', options.root!]);
  expect(code).toBe(0);
  const records = lines.filter(row => row.type === 'message');
  expect(records).toHaveLength(1);
  expect('framed' in records[0]!).toBe(false);
});

it('agents bus follow rejects an unknown --frame cli with exit 2', async () => {
  const options = agentsSetup();
  expect(registerAgentIdentity({ handle: 'nova' }, options).status).toBe('created');
  for (const args of [
    ['follow', 'nova', '--json', '--duration-ms', '100', '--frame', 'not-a-cli', '--root', options.root!],
    ['follow', 'nova', '--json', '--duration-ms', '100', '--frame', '--root', options.root!],
    ['follow', 'nova', '--json', '--duration-ms', '100', '--frame=bogus', '--root', options.root!],
    ['follow', 'nova', '--json', '--duration-ms', '100', '--frame', 'claude', '--frame', 'devin', '--root', options.root!],
  ]) {
    const { code, lines } = await agentsFollow(args);
    expect(code).toBe(2);
    expect(lines.filter(row => row.type === 'message')).toHaveLength(0);
  }
});

// ---------------------------------------------------------------------------
// comms bus watch — filtered page stream
// ---------------------------------------------------------------------------

function commsSetup(): { options: BusInboxOptions } {
  const dir = join(base, 'comms-store');
  return { options: { root: dir, now: () => 100 } };
}

function commsPost(options: BusInboxOptions, id: string, body: unknown = { text: `watch ${id}` }) {
  return appendBusInbox({ id, from: 'agent:atlas', to: 'leaders', priority: 'P2', ttl: 3_600_000, body }, options);
}

it('comms bus watch frames every emitted ok page', async () => {
  const { options } = commsSetup();
  expect(commsPost(options, 'cw-1').status).toBe('posted');
  const pages: Record<string, unknown>[] = [];
  const code = await cmdCommsBus(['watch', '--max-pages', '1', '--frame', 'cursor'], options,
    { emit: (json: string) => { pages.push(JSON.parse(json) as Record<string, unknown>); } });
  expect(code).toBe(0);
  expect(pages).toHaveLength(1);
  const page = pages[0]!;
  expect(page.status).toBe('ok');
  const framed = page.framed as string;
  expect(framed.startsWith(BUS_INBOX_FRAME_BEGIN)).toBe(true);
  expect(framed.endsWith(BUS_INBOX_FRAME_END)).toBe(true);
  expect(framed).toContain('id=cw-1');
  expect(framed).toContain('from agent:atlas');
});

it('comms bus watch emits no framed field without --frame', async () => {
  const { options } = commsSetup();
  expect(commsPost(options, 'cw-2').status).toBe('posted');
  const pages: Record<string, unknown>[] = [];
  const code = await cmdCommsBus(['watch', '--max-pages', '1'], options,
    { emit: (json: string) => { pages.push(JSON.parse(json) as Record<string, unknown>); } });
  expect(code).toBe(0);
  expect(pages).toHaveLength(1);
  expect('framed' in pages[0]!).toBe(false);
});

it('comms bus watch rejects bad --frame values before any page read', async () => {
  const { options } = commsSetup();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const list = vi.fn(listBusInboxAfter);
  for (const args of [
    ['watch', '--frame', 'not-a-cli', '--max-pages', '1'],
    ['watch', '--frame', '--max-pages', '1'],
    ['watch', '--frame', 'claude', '--frame', 'devin', '--max-pages', '1'],
  ]) {
    const code = await cmdCommsBus(args, options, { list });
    expect(code).toBe(2);
    expect(log.mock.calls.at(-1)?.[0]).toBe('{"status":"invalid"}');
  }
  expect(list).not.toHaveBeenCalled();
});
