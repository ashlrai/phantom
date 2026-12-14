/**
 * `phm fleet bus-transport` — the fleet-CLI driver for the bus transport
 * router (`createBusRouter`/`createFileBusTransport`/`createFileDeadLetterSink`)
 * that was a tested library no command ran. These tests pin the dispatcher's
 * argv mapping, its --root store isolation, its exit codes, the plan/send
 * split, the reserved dead-letter address refusal, the host hold gate and
 * the end-to-end dead-letter a refused delivery files — plus the core
 * host-wiring functions' own honest verdicts.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listBusInboxAfter, listBusInboxLive } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import { cmdFleetBusTransport } from '../src/cli/fleet-bus-transport.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import {
  createHostBusRouter, planBusTransportRoute, sendBusTransportMessage,
} from '../src/core/fleet/bus-transport-host.js';
import type { TransportEnvelope } from '../src/core/fleet/bus-transport.js';

// The local write gate reads the real kill switch and pause state; drive it directly.
const gate = vi.hoisted(() => ({ reason: null as string | null }));
vi.mock('../src/core/agents/send-gate.js', () => ({
  localWriteGate: () => (gate.reason ? { status: 'refused', reason: gate.reason } : null),
}));

const dirs: string[] = [];
afterEach(() => {
  gate.reason = null;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const base = mkdtempSync(join(tmpdir(), 'fleet-bus-transport-'));
  dirs.push(base);
  return { root: join(base, 'fleet'), now: () => Date.now() };
}

async function run(args: string[]) {
  const out: string[] = [], err: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((text?: unknown) => { out.push(String(text)); });
  const errSpy = vi.spyOn(console, 'error').mockImplementation((text?: unknown) => { err.push(String(text)); });
  try {
    const code = await cmdFleetBusTransport(args);
    return { code, out, err };
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
}

const wire = (result: { out: string[] }) => JSON.parse(result.out.join('\n')) as Record<string, unknown>;

const SEND = ['send', '--to', 'agent:atlas', '--from', 'agent:nova', '--kind', 'task', '--body', '{"text":"do it"}'];

describe('phm fleet bus-transport', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('bus-transport')).toEqual({ module: './fleet-bus-transport.js', exportName: 'cmdFleetBusTransport' });
  });

  it('prints usage for --help without touching the store', async () => {
    const result = await run(['--help']);
    expect(result.code).toBe(0);
    expect(result.out[0]).toContain('Usage: ashlr fleet bus-transport');
    expect(result.out[0]).toContain('plan --to <role>');
    expect(result.out[0]).toContain('send --to <role>');
  });

  it('plans the host route table: the file bus live for every role, nothing skipped', async () => {
    const options = setup();
    const human = await run(['plan', '--to', 'agent:atlas', '--root', options.root]);
    expect(human.code).toBe(0);
    expect(human.out).toEqual([
      'role agent:atlas',
      'file-bus health=up priority=0',
      expect.stringMatching(/^as-of /),
    ]);
    const json = await run(['plan', '--to', 'reviewer', '--root', options.root, '--json']);
    expect(json.code).toBe(0);
    expect(wire(json)).toMatchObject({
      status: 'ok', role: 'reviewer',
      plan: { live: [{ transport: 'file-bus', health: 'up', priority: 0 }], skipped: [] },
    });
  });

  it('answers invalid for a role outside the bus token grammar', async () => {
    const options = setup();
    const human = await run(['plan', '--to', 'has space', '--root', options.root]);
    expect(human.code).toBe(2);
    expect(human.out).toEqual(['invalid: Role must be a printable ASCII token of 1 to 128 characters.']);
    const json = await run(['plan', '--to', 'has space', '--root', options.root, '--json']);
    expect(json.code).toBe(2);
    expect(wire(json)).toMatchObject({ status: 'invalid' });
  });

  it('delivers a send through the router into the bus inbox and reports the receipt', async () => {
    const options = setup();
    const result = await run([...SEND, '--id', 'msg-1', '--priority', 'P1',
      '--correlation-id', 'corr-1', '--ttl-ms', '60000', '--root', options.root, '--json']);
    expect(result.code).toBe(0);
    expect(wire(result)).toMatchObject({
      status: 'delivered', id: 'msg-1', correlationId: 'corr-1',
      transport: 'file-bus', receipt: 'cursor:1', duplicate: false,
    });
    const page = listBusInboxAfter(0, 10, { root: options.root, now: options.now });
    expect(page.status).toBe('ok');
    const rows = (page as { messages: Array<{ envelope: BusEnvelope }> }).messages;
    expect(rows).toHaveLength(1);
    // The wire form is the protocol v1 body: kind, correlation id, opaque payload.
    // ttl is the remaining lifetime — the router subtracts elapsed milliseconds,
    // so it lands at or just under the requested 60 s.
    expect(rows[0]!.envelope).toMatchObject({
      id: 'msg-1', from: 'agent:nova', to: 'agent:atlas', priority: 'P1',
      body: { protocol: { version: 1, kind: 'task' }, correlation_id: 'corr-1', payload: { text: 'do it' } },
    });
    expect(rows[0]!.envelope.ttl).toBeGreaterThan(0);
    expect(rows[0]!.envelope.ttl).toBeLessThanOrEqual(60_000);
    // The human line carries the same verdict.
    const human = await run([...SEND, '--id', 'msg-2', '--root', options.root]);
    expect(human.code).toBe(0);
    expect(human.out[0]).toContain('delivered id=msg-2');
    expect(human.out[0]).toContain('transport=file-bus');
    expect(human.out[0]).toContain('duplicate=false');
  });

  it('applies honest defaults: P2, fresh uuid id, correlation id = id, 24 h ttl', async () => {
    const options = setup();
    const result = await run([...SEND, '--root', options.root, '--json']);
    expect(result.code).toBe(0);
    const report = wire(result);
    expect(report).toMatchObject({ status: 'delivered', transport: 'file-bus', duplicate: false });
    const id = report['id'] as string;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(report['correlationId']).toBe(id);
    const page = listBusInboxAfter(0, 10, { root: options.root, now: options.now });
    const rows = (page as { messages: Array<{ envelope: BusEnvelope }> }).messages;
    expect(rows[0]!.envelope).toMatchObject({ id, priority: 'P2' });
    expect(rows[0]!.envelope.ttl).toBeGreaterThan(0);
    expect(rows[0]!.envelope.ttl).toBeLessThanOrEqual(86_400_000);
  });

  it('refuses --to bus.dead-letter before routing: only the sink writes letters', async () => {
    const options = setup();
    const result = await run(['send', '--to', 'bus.dead-letter', '--from', 'agent:nova',
      '--kind', 'status', '--body', '{"x":1}', '--root', options.root, '--json']);
    expect(result.code).toBe(2);
    expect(wire(result)).toMatchObject({ status: 'invalid' });
    const page = listBusInboxLive({ root: options.root, now: options.now });
    expect((page as { messages: unknown[] }).messages).toHaveLength(0);
  });

  it('dead-letters a refused delivery into the same store the dead-letter read serves', async () => {
    const options = setup();
    const first = await run([...SEND, '--id', 'dup', '--root', options.root, '--json']);
    expect(first.code).toBe(0);
    // Same id, different payload: the transport refuses permanently and the
    // router exhausts its attempts into a recorded dead letter.
    const second = await run(['send', '--to', 'agent:atlas', '--from', 'agent:nova', '--kind', 'task',
      '--body', '{"text":"different"}', '--id', 'dup', '--root', options.root, '--json']);
    expect(second.code).toBe(1);
    expect(wire(second)).toMatchObject({ status: 'dead-lettered', reason: 'exhausted', recorded: true });
    const letters = listBusInboxLive({ root: options.root, now: options.now });
    const rows = (letters as { messages: Array<{ envelope: BusEnvelope }> }).messages;
    const letter = rows.find(row => row.envelope.to === 'bus.dead-letter');
    expect(letter).toBeDefined();
    const payload = letter!.envelope.body as { payload: { deadLetter: { id: string } } };
    expect(payload.payload.deadLetter.id).toBe('dup');
  });

  it('holds every send while the local write gate is on — nothing posted, nothing stored', async () => {
    const options = setup();
    gate.reason = 'Kill switch is on.';
    const result = await run([...SEND, '--root', options.root, '--json']);
    expect(result.code).toBe(1);
    expect(wire(result)).toMatchObject({ status: 'held', reason: 'Kill switch is on.' });
    const page = listBusInboxLive({ root: options.root, now: options.now });
    expect((page as { messages: unknown[] }).messages).toHaveLength(0);
    gate.reason = null;
    expect((await run([...SEND, '--id', 'after-gate', '--root', options.root, '--json'])).code).toBe(0);
  });

  it('refuses malformed flags and inapplicable verbs as usage errors before any store read', async () => {
    const options = setup();
    for (const args of [
      ['plan'], ['plan', '--to'], ['send'],
      ['send', '--to', 'agent:atlas', '--from', 'agent:nova', '--kind', 'bogus', '--body', '{}'],
      ['send', '--to', 'agent:atlas', '--from', 'agent:nova', '--kind', 'task'],
      ['send', '--to', 'agent:atlas', '--from', 'agent:nova', '--kind', 'task', '--body', '{invalid'],
      ['send', '--to', 'agent:atlas', '--from', 'agent:nova', '--kind', 'task', '--body', '{}', '--priority', 'P9'],
      ['send', '--to', 'agent:atlas', '--from', 'agent:nova', '--kind', 'task', '--body', '{}', '--ttl-ms', '0'],
      ['send', '--to', 'agent:atlas', '--from', 'agent:nova', '--kind', 'task', '--body', '{}', '--ttl-ms', 'abc'],
      ['plan', '--to', 'agent:atlas', '--from', 'agent:nova'],
      ['send', '--to', 'agent:atlas', '--from', 'agent:nova', '--kind', 'task', '--body', '{}', '--unknown'],
      ['send', '--to', 'agent:atlas', '--from', 'agent:nova', '--kind', 'task', '--body', '{}', 'extra'],
      ['send', '--to', 'agent:atlas', '--from', 'agent:nova', '--kind', 'task', '--body', '{}', '--id', 'a', '--id', 'b'],
    ]) {
      const result = await run([...args, '--root', options.root]);
      expect(result.code, args.join(' ')).toBe(2);
      expect(result.out).toHaveLength(0);
    }
    expect((await run(['--root', 'relative/path', 'plan', '--to', 'x'])).code).toBe(2);
    // A malformed envelope field is the core read's own invalid verdict — exit 2 with the report.
    const badFrom = await run(['send', '--to', 'agent:atlas', '--from', 'has space', '--kind', 'task',
      '--body', '{}', '--root', options.root, '--json']);
    expect(badFrom.code).toBe(2);
    expect(wire(badFrom)).toMatchObject({ status: 'invalid' });
  });
});

describe('bus-transport-host core', () => {
  const envelope = (over: Partial<TransportEnvelope> = {}): TransportEnvelope => ({
    id: 'env-1', from: 'agent:nova', to: 'agent:atlas', kind: 'task', priority: 'P1',
    body: { text: 'x' }, correlationId: 'corr-1', ttlMs: 60_000, ...over,
  });

  it('deduplicates a repeated delivery of the same envelope', async () => {
    const options = setup();
    const fixed = { ...options, now: () => 1_000 };
    const router = createHostBusRouter(fixed);
    const first = await router.deliver(envelope());
    expect(first.status).toBe('delivered');
    const second = await router.deliver(envelope());
    expect(second).toMatchObject({ status: 'delivered', duplicate: true });
  });

  it('planBusTransportRoute rejects a malformed role before probing and stamps asOf', async () => {
    const options = setup();
    const bad = await planBusTransportRoute('has space', options);
    expect(bad).toEqual({ status: 'invalid', reason: 'Role must be a printable ASCII token of 1 to 128 characters.' });
    const ok = await planBusTransportRoute('agent:atlas', { ...options, now: () => 1_700_000_000_000 });
    expect(ok).toMatchObject({ status: 'ok', role: 'agent:atlas', asOf: new Date(1_700_000_000_000).toISOString() });
  });

  it('sendBusTransportMessage resolves defaults and refuses the reserved sink address', async () => {
    const options = setup();
    const report = await sendBusTransportMessage({
      from: 'agent:nova', to: 'agent:atlas', kind: 'question', body: null,
    }, options);
    expect(report).toMatchObject({ status: 'delivered', transport: 'file-bus', duplicate: false });
    if (report.status === 'delivered') {
      expect(report.correlationId).toBe(report.id);
    }
    const reserved = await sendBusTransportMessage({
      from: 'agent:nova', to: 'bus.dead-letter', kind: 'status', body: {},
    }, options);
    expect(reserved).toEqual({ status: 'invalid', reason: 'Address is reserved for the transport dead-letter sink.' });
  });
});
