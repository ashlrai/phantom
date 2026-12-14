/**
 * `phm fleet bus-dead-letters` — the fleet-CLI spelling of the transport
 * dead-letter journal `phm agents bus dead-letters`, `fleet_bus_dead_letters`
 * and `ashlr_agent_bus_dead_letters` all serve. Both CLIs run the same
 * `readBusDeadLetters` projection and the same `formatBusDeadLetters`
 * renderer, so these tests pin the fleet dispatcher's argv mapping, its
 * --root store isolation, its exit codes, its honest missing/invalid states
 * and its line-for-line parity with the agents bus read.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { cmdFleetBusDeadLetters } from '../src/cli/fleet-bus-dead-letters.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup() {
  const base = mkdtempSync(join(tmpdir(), 'fleet-bus-dead-letters-'));
  dirs.push(base);
  const now = Date.now();
  return { root: join(base, 'fleet'), now: () => now };
}

function register(root: string, ...handles: string[]): void {
  for (const handle of handles) {
    expect(registerAgentIdentity({ handle }, { root }).status).toBe('created');
  }
}

/** The sink's wire body (bus-transport-file `createFileDeadLetterSink`): a
 * protocol status whose payload carries the deadLetter summary, the
 * payloadDropped flag and the kept original transport envelope or null. */
const deadLetterBody = (over: { id?: string; from?: string; to?: string; kind?: string;
    reason?: string; priority?: string; attempts?: number; payloadDropped?: boolean;
    withPayload?: boolean; bare?: boolean; envelopeBody?: unknown } = {}) => ({
  protocol: { version: 1, kind: 'status' },
  correlation_id: 'corr-dead-1',
  payload: {
    ...(over.bare === true ? {} : {
      deadLetter: {
        id: over.id ?? 'orig-env-1', from: over.from ?? 'agent:nova', to: over.to ?? 'agent:atlas',
        kind: over.kind ?? 'task', priority: over.priority ?? 'P1', correlationId: 'corr-dead-1',
        reason: over.reason ?? 'exhausted', deadLetteredAt: 1_000,
        attempts: Array.from({ length: over.attempts ?? 2 }, (_, i) => ({
          attempt: i + 1, transport: 'fake-transport', outcome: 'retryable', at: 900 - i,
        })),
      },
    }),
    payloadDropped: over.payloadDropped ?? false,
    envelope: over.withPayload === false || over.bare === true ? null : {
      id: over.id ?? 'orig-env-1', from: over.from ?? 'agent:nova', to: over.to ?? 'agent:atlas',
      kind: over.kind ?? 'task', priority: over.priority ?? 'P1',
      body: over.envelopeBody ?? { kind: 'work', text: 'fake lost work' },
      correlationId: 'corr-dead-1', ttlMs: 3_600_000,
    },
  },
});

const postLetter = (options: ReturnType<typeof setup>, id: string, body: unknown,
  extra: Partial<BusEnvelope> = {}) => {
  const posted = appendBusInbox({ id, from: 'bus-router', to: 'bus.dead-letter',
    priority: 'P1', ttl: 120_000, body: body as BusEnvelope['body'], ...extra },
    { root: options.root, now: options.now });
  expect(posted.status).toBe('posted');
};

async function run(args: string[]) {
  const out: string[] = [], err: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((text?: unknown) => { out.push(String(text)); });
  const errSpy = vi.spyOn(console, 'error').mockImplementation((text?: unknown) => { err.push(String(text)); });
  try {
    const code = await cmdFleetBusDeadLetters(args);
    return { code, out, err };
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
}

const wire = (result: { out: string[] }) => JSON.parse(result.out.join('\n')) as Record<string, unknown>;

describe('phm fleet bus-dead-letters', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('bus-dead-letters')).toEqual({ module: './fleet-bus-dead-letters.js', exportName: 'cmdFleetBusDeadLetters' });
  });

  it('prints usage for --help without touching the store', async () => {
    const result = await run(['--help']);
    expect(result.code).toBe(0);
    expect(result.out[0]).toContain('Usage: ashlr fleet bus-dead-letters');
    expect(result.out[0]).toContain('--reason <exhausted|expired|no-route|other>');
  });

  it('reports a verified-missing store honestly, never an invented letter', async () => {
    const options = setup();
    const missing = await run(['--root', options.root]);
    expect(missing.code).toBe(0);
    expect(missing.out).toEqual([
      'dead-letter store missing',
      expect.stringMatching(/^matched=0 shown=0 omitted=0 source=missing as-of=/),
    ]);
    const json = await run(['--root', options.root, '--json']);
    expect(json.code).toBe(0);
    expect(wire(json)).toMatchObject({ status: 'ok', source: 'missing',
      letters: [], matched: 0, omitted: 0, truncated: false, skipped: 0 });
  });

  it('lists live dead letters with their parsed reports and shared filters', async () => {
    const options = setup();
    register(options.root, 'atlas', 'nova', 'ghost');
    postLetter(options, 'dl-a', deadLetterBody({ id: 'orig-a', from: 'agent:nova', to: 'agent:atlas', reason: 'exhausted' }));
    postLetter(options, 'dl-b', deadLetterBody({ id: 'orig-b', from: 'agent:ghost', to: 'group:eng:alerts',
      reason: 'expired', kind: 'note', envelopeBody: { kind: 'note', thread: 'ops-alerts', text: 'lost note' } }));
    postLetter(options, 'dl-c', deadLetterBody({ id: 'orig-c', from: 'agent:nova', to: 'agent:ghost',
      reason: 'no-route', payloadDropped: true, withPayload: false }));
    // Ordinary mail is never a dead letter.
    appendBusInbox({ id: 'plain', from: 'agent:nova', to: 'agent:atlas', priority: 'P1', ttl: 60_000,
      body: { kind: 'note', text: 'hi' } }, { root: options.root, now: options.now });

    const all = await run(['--root', options.root, '--json']);
    expect(all.code).toBe(0);
    expect(wire(all)).toMatchObject({ status: 'ok', source: 'available', matched: 3, omitted: 0 });
    const letters = wire(all)['letters'] as Array<Record<string, unknown>>;
    expect(letters.map(item => item['id'])).toEqual(['dl-a', 'dl-b', 'dl-c']);
    expect(letters[0]).toMatchObject({ originalId: 'orig-a', to: 'agent:atlas',
      fromAgent: 'nova', reasonKind: 'exhausted', attempts: 2 });
    // --reason keeps one classified failure.
    const expired = await run(['--root', options.root, '--reason', 'expired', '--json']);
    expect(wire(expired)).toMatchObject({ matched: 1 });
    expect((wire(expired)['letters'] as Array<Record<string, unknown>>)[0]!['id']).toBe('dl-b');
    // --to resolves the ORIGINAL recipient through the identity registry.
    const atlas = await run(['--root', options.root, '--to', 'atlas', '--json']);
    expect((wire(atlas)['letters'] as Array<Record<string, unknown>>).map(item => item['id'])).toEqual(['dl-a']);
    // --channel/--topic compose on the original recipient's room address.
    const room = await run(['--root', options.root, '--channel', 'eng', '--topic', 'alerts', '--json']);
    expect((wire(room)['letters'] as Array<Record<string, unknown>>).map(item => item['id'])).toEqual(['dl-b']);
    // --thread reads the retained ORIGINAL body under the own-field rule —
    // the payloadDropped letter kept no envelope and never matches.
    const thread = await run(['--root', options.root, '--thread', 'ops-alerts', '--json']);
    expect((wire(thread)['letters'] as Array<Record<string, unknown>>).map(item => item['id'])).toEqual(['dl-b']);
  });

  it('pages with --limit and reports matched/omitted/truncated honestly', async () => {
    const options = setup();
    register(options.root, 'atlas', 'nova');
    for (const id of ['dl-1', 'dl-2', 'dl-3']) {
      postLetter(options, id, deadLetterBody({ id: `orig-${id}` }));
    }
    const page = await run(['--root', options.root, '--limit', '2', '--json']);
    expect(page.code).toBe(0);
    expect(wire(page)).toMatchObject({ status: 'ok', matched: 3, omitted: 1, truncated: true });
    const human = await run(['--root', options.root, '--limit', '2']);
    expect(human.out.at(-1)).toContain('matched=3 shown=2 omitted=1 truncated');
  });

  it('frames the letter list as one bounded untrusted block under its own markers', async () => {
    const options = setup();
    register(options.root, 'atlas', 'nova');
    postLetter(options, 'dl-frame', deadLetterBody({ id: 'orig-frame' }));
    const framed = await run(['--root', options.root, '--frame', 'claude']);
    expect(framed.code).toBe(0);
    const text = framed.out.join('\n');
    expect(text).toContain('BEGIN UNTRUSTED AGENT BUS DEAD LETTERS');
    expect(text).toContain('dl-frame');
    expect(text).toContain('matched=1 shown=1 omitted=0');
    expect(text).toContain('END UNTRUSTED AGENT BUS DEAD LETTERS');
    const wireFramed = await run(['--root', options.root, '--frame', 'grok', '--json']);
    expect((wire(wireFramed)['framed'] as string)).toContain('BEGIN UNTRUSTED AGENT BUS DEAD LETTERS');
    const badFrame = await run(['--root', options.root, '--frame', 'gemini']);
    expect(badFrame.code).toBe(2);
  });

  it('refuses malformed flags as usage errors before any store read', async () => {
    const options = setup();
    for (const args of [
      ['--priority', 'P9'], ['--reason', 'bogus'], ['--result', 'bogus'],
      ['--key', 'bogus'], ['--since', 'not a time'], ['--before', 'not a time'],
      ['--limit', '0x10'], ['--limit', 'abc'], ['--frame', 'gemini'],
      ['--unknown-flag'], ['extra-operand'],
      ['--priority', 'P1', '--priority', 'P2'], ['--id'],
    ]) {
      const result = await run(['--root', options.root, ...args]);
      expect(result.code, args.join(' ')).toBe(2);
      expect(result.out).toHaveLength(0);
    }
    // A relative --root is refused on its own, and --with without --to is the
    // core read's own invalid verdict — both exit 2.
    expect((await run(['--root', 'relative/path'])).code).toBe(2);
    const withNoTo = await run(['--root', options.root, '--with', 'ghost', '--json']);
    expect(withNoTo.code).toBe(2);
    expect(wire(withNoTo)).toMatchObject({ status: 'invalid' });
  });

  it('answers the same projection and lines the agents bus read serves', async () => {
    const options = setup();
    register(options.root, 'atlas', 'nova', 'ghost');
    postLetter(options, 'dl-a', deadLetterBody({ id: 'orig-a', from: 'agent:nova', to: 'agent:atlas', reason: 'no-route' }));
    postLetter(options, 'dl-b', deadLetterBody({ id: 'orig-b', from: 'agent:ghost', to: 'group:eng:alerts', reason: 'expired' }));
    const args = ['--root', options.root];
    const fleetJson = await run([...args, '--json']);
    expect(fleetJson.code).toBe(0);
    const fleetWire = wire(fleetJson);
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsBusUnified(['dead-letters', ...args, '--json'],
      t => out.push(t), t => err.push(t), {});
    expect(code).toBe(0);
    const busWire = JSON.parse(out.join('\n')) as Record<string, unknown>;
    // asOf is each read's own wall clock — everything else must be identical.
    expect({ ...fleetWire, asOf: null }).toEqual({ ...busWire, asOf: null });
    // Human lines are identical too once the per-read as-of stamp is masked —
    // the agents dispatcher emits one joined string, the fleet verb one
    // console line per row, so both sides join before the compare.
    const fleetHuman = await run(args);
    const busOut: string[] = [];
    const busCode = await runAgentsBusUnified(['dead-letters', ...args],
      t => busOut.push(t), () => undefined, {});
    expect(busCode).toBe(0);
    const mask = (text: string) => text.replace(/as-of=\S+/g, 'as-of=<ts>');
    expect(mask(fleetHuman.out.join('\n'))).toBe(mask(busOut.join('\n')));
    // The same usage-vs-invalid split: a malformed job id is the core read's
    // invalid verdict on both surfaces, exit 2 with the same JSON.
    const fleetBad = await run([...args, '--job', 'has space', '--json']);
    expect(fleetBad.code).toBe(2);
    expect(wire(fleetBad)).toMatchObject({ status: 'invalid' });
    const busBadOut: string[] = [];
    const busBadCode = await runAgentsBusUnified(['dead-letters', ...args, '--job', 'has space', '--json'],
      t => busBadOut.push(t), () => undefined, {});
    expect(busBadCode).toBe(2);
    expect(JSON.parse(busBadOut.join('\n'))).toMatchObject({ status: 'invalid' });
  });
});
