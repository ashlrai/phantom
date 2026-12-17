/**
 * `ashlr fleet comms-inbox` — the fleet-CLI spelling of `phm comms inbox`'s
 * bare unified pending view. Hermetic: dep-injected reads for the verb's own
 * contract, one seeded bus store for the real-projection parity check; no
 * network, no model calls.
 */
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import {
  UNIFIED_INBOX_SOURCES,
  type UnifiedInbox, type UnifiedInboxItem, type UnifiedInboxOptions,
  type UnifiedInboxSourceReport,
} from '../src/core/comms/unified-inbox.js';
import { cmdFleetCommsInbox, type FleetCommsInboxDeps } from '../src/cli/fleet-comms-inbox.js';
import { createCommsInboxCommand } from '../src/cli/comms-inbox.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';

const NOW = Date.parse('2026-11-07T12:00:00Z');

let base: string, runsDir: string, busRoot: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'fleet-comms-inbox-'));
  runsDir = join(base, 'runs'); mkdirSync(runsDir, { recursive: true, mode: 0o700 });
  busRoot = join(base, 'bus'); mkdirSync(busRoot, { recursive: true, mode: 0o700 });
  vi.spyOn(Date, 'now').mockImplementation(() => NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const lines = (log: ReturnType<typeof output>) => log.mock.calls.map(call => String(call[0]));

const allSources = (over: Partial<Record<string, UnifiedInboxSourceReport>> = {}): UnifiedInbox['sources'] =>
  Object.fromEntries(UNIFIED_INBOX_SOURCES.map(name =>
    [name, over[name] ?? { state: 'missing' as const, pending: 0 }])) as UnifiedInbox['sources'];

const fakeItem = (over: Partial<UnifiedInboxItem> = {}): UnifiedInboxItem => ({
  id: 'bus:fake-1', source: 'bus', kind: 'bus-work', severity: 'warn',
  priority: 'now', blocking: true, title: 'fake pending work',
  detail: 'fake detail', since: new Date(NOW - 60_000).toISOString(),
  expiresAt: null, act: ['phm fleet work-feed --json'], ...over,
});

const fakeReport = (over: Partial<UnifiedInbox> = {}): UnifiedInbox => ({
  v: 1, generatedAt: new Date(NOW).toISOString(),
  sources: allSources(), total: 1, omitted: 0,
  items: [fakeItem()], ...over,
});

/** A deps.read that records the options it was called with. */
const recordingRead = (
  report: UnifiedInbox | (() => UnifiedInbox),
  seen: { options?: UnifiedInboxOptions },
): FleetCommsInboxDeps['read'] => async options => {
  seen.options = options;
  return typeof report === 'function' ? report() : report;
};

describe('fleet comms-inbox', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('comms-inbox')).toEqual({
      module: './fleet-comms-inbox.js', exportName: 'cmdFleetCommsInbox' });
    expect(FLEET_SUBCOMMAND_LOADERS['comms-inbox']).toBeTypeOf('function');
  });

  it('prints usage on --help/-h anywhere and exits 0 without acting', async () => {
    const log = output();
    expect(await cmdFleetCommsInbox(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet comms-inbox');
    log.mockClear();
    expect(await cmdFleetCommsInbox(['--json', '-h'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet comms-inbox');
    log.mockRestore();
  });

  it('refuses malformed flags and filter values as usage errors', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [
      ['bogus'], ['--unknown'], ['--json', '--json'], ['--blocking', '--non-blocking'],
      // Watch-only flags are refused outside a watch stream.
      ['--new-only'], ['--interval-ms', '1000'], ['--max-samples', '2'],
      // --frame takes one of the session CLIs — missing or unknown refuses.
      ['--frame', 'gemini'], ['--frame'],
      ['--root', 'relative/path'], ['--root', '/x', '--root', '/y'],
      ['--source'], ['--source', 'bogus'], ['--kind', 'bogus'],
      ['--severity', 'bogus'], ['--priority', 'P0'],
      ['--id', 'bad id'], ['--job', 'bad job'], ['--key', 'bogus'],
      ['--repo', 'not a repo'], ['--since', 'garbage'], ['--before', '-1'],
      ['--contains', '   '], ['--channel', 'Bad Channel'], ['--topic', 'bad topic'],
      ['--limit', '0'], ['--limit', '201'], ['--limit', 'abc'],
      ['--watch', '--interval-ms', '999'], ['--watch', '--interval-ms', '60001'],
      ['--watch', '--max-samples', '0'], ['--watch', '--max-samples', '10001'],
      ['--source=bus', '--source', 'bus'], ['--runs-dir='],
    ]) {
      expect(await cmdFleetCommsInbox(args), args.join(' ')).toBe(2);
    }
    // Every refusal prints the usage on stderr, never a partial read.
    expect(err.mock.calls.length).toBeGreaterThanOrEqual(30);
    expect(String(err.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet comms-inbox');
    err.mockRestore();
  });

  it('renders the shared human view and prints the same JSON the comms spelling does', async () => {
    const deps: FleetCommsInboxDeps = { read: async () => fakeReport() };
    const log = output();
    expect(await cmdFleetCommsInbox([], deps)).toBe(0);
    const human = lines(log);
    expect(human).toContain('[now] bus  fake pending work');
    expect(human).toContain('         fake detail');
    expect(human).toContain('         → phm fleet work-feed --json');
    expect(human.at(-1)).toContain('1 pending');
    log.mockClear();
    expect(await cmdFleetCommsInbox(['--json'], deps)).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual(fakeReport());
    log.mockRestore();
  });

  it('forwards the parsed filter, clock and store roots to the unified read', async () => {
    const seen: { options?: UnifiedInboxOptions } = {};
    const deps: FleetCommsInboxDeps = {
      runsDir: '/dep-runs', busRoot: '/dep-bus', now: () => NOW,
      read: recordingRead(() => fakeReport({
        filter: seen.options?.filter, total: 0, items: [],
      }), seen),
    };
    const log = output();
    expect(await cmdFleetCommsInbox([
      '--source', 'bus', '--kind', 'bus-work', '--severity', 'warn', '--priority', 'now',
      '--blocking', '--id', 'bus:fake-1', '--job', 'RQ-1', '--key', 'queue:RQ-1',
      '--repo', 'ashlrai/phantom', '--since', '15m', '--before', '1h',
      '--contains', 'fake', '--channel', 'ops', '--topic', 'deploy', '--limit', '1',
      '--json'], deps)).toBe(0);
    expect(seen.options).toMatchObject({
      runsDir: '/dep-runs', busRoot: '/dep-bus',
      filter: {
        source: 'bus', kind: 'bus-work', severity: 'warn', priority: 'now',
        blocking: true, id: 'bus:fake-1', job: 'RQ-1', key: 'queue:RQ-1',
        repo: 'ashlrai/phantom', contains: 'fake', channel: 'ops', topic: 'deploy',
        since: NOW - 15 * 60_000, before: NOW - 3_600_000,
      },
    });
    expect(seen.options?.now).toBeTypeOf('function');
    const wire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as UnifiedInbox;
    expect(wire.filter).toMatchObject({ source: 'bus', job: 'RQ-1' });
    expect(wire.total).toBe(0);
    log.mockRestore();
  });

  it('lets --runs-dir and --root retarget the stores over the dep defaults', async () => {
    const seen: { options?: UnifiedInboxOptions } = {};
    const deps: FleetCommsInboxDeps = {
      runsDir: '/dep-runs', busRoot: '/dep-bus',
      read: recordingRead(fakeReport(), seen),
    };
    const log = output();
    expect(await cmdFleetCommsInbox(
      ['--runs-dir', '/flag-runs', '--root', '/flag-bus', '--json'], deps)).toBe(0);
    expect(seen.options).toMatchObject({ runsDir: '/flag-runs', busRoot: '/flag-bus' });
    log.mockRestore();
  });

  it('applies --limit as the ranked page slice while total stays the true count', async () => {
    const report = fakeReport({
      total: 5, omitted: 2,
      items: [fakeItem({ id: 'bus:a' }), fakeItem({ id: 'bus:b' }), fakeItem({ id: 'bus:c' })],
    });
    const deps: FleetCommsInboxDeps = { read: async () => report };
    const log = output();
    expect(await cmdFleetCommsInbox(['--limit', '2', '--json'], deps)).toBe(0);
    const wire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as UnifiedInbox;
    expect(wire.items.map(item => item.id)).toEqual(['bus:a', 'bus:b']);
    expect(wire.total).toBe(5);
    expect(wire.omitted).toBe(3);
    log.mockRestore();
  });

  it('keeps an unreadable source unknown in the shared human view', async () => {
    const report = fakeReport({
      sources: allSources({ bus: { state: 'unavailable', pending: null } }),
    });
    const deps: FleetCommsInboxDeps = { read: async () => report };
    const log = output();
    expect(await cmdFleetCommsInbox([], deps)).toBe(0);
    const human = lines(log);
    expect(human).toContain('note: bus source unavailable');
    expect(human.at(-1)).toContain('bus unknown');
    log.mockRestore();
  });

  it('reports comms-inbox-unreadable when the projection read throws', async () => {
    const deps: FleetCommsInboxDeps = { read: async () => { throw new Error('boom'); } };
    const log = output();
    expect(await cmdFleetCommsInbox([], deps)).toBe(1);
    expect(String(log.mock.calls.at(-1)?.[0])).toBe('unavailable: comms-inbox-unreadable');
    log.mockClear();
    expect(await cmdFleetCommsInbox(['--json'], deps)).toBe(1);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])))
      .toEqual({ status: 'unavailable', reason: 'comms-inbox-unreadable' });
    log.mockClear();
    // A watch stream reports the same verdict as one JSONL line.
    expect(await cmdFleetCommsInbox(['--watch', '--max-samples', '1'], deps)).toBe(1);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])))
      .toEqual({ status: 'unavailable', reason: 'comms-inbox-unreadable' });
    log.mockRestore();
  });

  it('frames the view as one bounded untrusted block and carries framed in --json', async () => {
    const deps: FleetCommsInboxDeps = { read: async () => fakeReport() };
    const log = output();
    expect(await cmdFleetCommsInbox(['--frame', 'claude'], deps)).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED UNIFIED COMMS INBOX');
    expect(framed).toContain('fake pending work');
    expect(framed).toContain('END UNTRUSTED UNIFIED COMMS INBOX');
    log.mockClear();
    expect(await cmdFleetCommsInbox(['--frame', 'claude', '--json'], deps)).toBe(0);
    const wire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as UnifiedInbox & { framed?: string };
    expect(wire.framed).toContain('BEGIN UNTRUSTED UNIFIED COMMS INBOX');
    expect(wire.items).toHaveLength(1);
    log.mockRestore();
  });

  it('streams JSONL snapshots under --watch and diffs stable ids under --new-only', async () => {
    const waits: number[] = [];
    let calls = 0;
    const deps: FleetCommsInboxDeps = {
      wait: async milliseconds => { waits.push(milliseconds); },
      read: async () => {
        calls += 1;
        return calls === 1
          ? fakeReport({ items: [fakeItem({ id: 'bus:a' })] })
          : fakeReport({ items: [fakeItem({ id: 'bus:a' }), fakeItem({ id: 'bus:b', title: 'second item' })] });
      },
    };
    const log = output();
    expect(await cmdFleetCommsInbox(
      ['--watch', '--new-only', '--interval-ms', '1000', '--max-samples', '2'], deps)).toBe(0);
    const samples = lines(log).map(text => JSON.parse(text) as UnifiedInbox & {
      observation: { bounded: boolean; selectionReduced: boolean; recovered: boolean };
    });
    expect(samples).toHaveLength(2);
    // First sample is the whole selection; the second carries only the arrival.
    expect(samples[0]!.items.map(item => item.id)).toEqual(['bus:a']);
    expect(samples[0]!.observation).toEqual({ bounded: true, selectionReduced: false, recovered: false });
    expect(samples[1]!.items.map(item => item.id)).toEqual(['bus:b']);
    expect(samples[1]!.observation).toEqual({ bounded: true, selectionReduced: false, recovered: false });
    expect(waits).toEqual([1000]);
    log.mockRestore();
  });

  it('decorates every watch snapshot with the same framed block the single read prints', async () => {
    const deps: FleetCommsInboxDeps = {
      wait: async () => {},
      read: async () => fakeReport(),
    };
    const log = output();
    expect(await cmdFleetCommsInbox(['--watch', '--max-samples', '2', '--frame', 'codex'], deps)).toBe(0);
    const samples = lines(log).map(text => JSON.parse(text) as UnifiedInbox & { framed?: string });
    expect(samples).toHaveLength(2);
    for (const sample of samples) {
      expect(sample.framed).toContain('BEGIN UNTRUSTED UNIFIED COMMS INBOX');
      expect(sample.framed).toContain('END UNTRUSTED UNIFIED COMMS INBOX');
      expect(sample.framed).toContain('fake pending work');
    }
    // Byte-identical to the block the single --frame read prints.
    log.mockClear();
    expect(await cmdFleetCommsInbox(['--frame', 'codex'], deps)).toBe(0);
    expect(samples[0]!.framed).toBe(String(log.mock.calls.at(-1)?.[0]));
    log.mockRestore();
  });

  it('stops a watch stream on SIGINT and unregisters its signal handlers', async () => {
    const listeners = new Map<'SIGINT' | 'SIGTERM', () => void>();
    const signals = {
      on: (event: 'SIGINT' | 'SIGTERM', listener: () => void) => { listeners.set(event, listener); },
      off: (event: 'SIGINT' | 'SIGTERM', listener: () => void) => {
        if (listeners.get(event) === listener) listeners.delete(event);
      },
    };
    const deps: FleetCommsInboxDeps = {
      signals,
      wait: async () => { listeners.get('SIGINT')?.(); },
      read: async () => fakeReport(),
    };
    const log = output();
    expect(await cmdFleetCommsInbox(['--watch', '--interval-ms', '1000'], deps)).toBe(0);
    // One full snapshot, then the abort lands during the interval wait.
    expect(lines(log)).toHaveLength(1);
    expect(listeners.size).toBe(0);
    log.mockRestore();
  });

  it('prints the identical projection phm comms inbox prints over the same stores', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      // One unclaimed bus work item both spellings project as bus-work.
      const receipt = appendBusInbox({
        id: 'parity-1', from: 'leader', to: 'worker', priority: 'P2',
        ttl: 48 * 3_600_000, body: { kind: 'work', text: 'fake parity work' },
      }, { root: busRoot, now: () => NOW });
      expect(receipt.status).toBe('posted');

      const comms = createCommsInboxCommand({ runsDir, busRoot });
      const commsJson = output();
      expect(await comms(['--json'])).toBe(0);
      const commsWire = JSON.parse(String(commsJson.mock.calls.at(-1)?.[0])) as UnifiedInbox;
      commsJson.mockRestore();

      const fleet = output();
      expect(await cmdFleetCommsInbox(
        ['--runs-dir', runsDir, '--root', busRoot, '--json'])).toBe(0);
      const fleetWire = JSON.parse(String(fleet.mock.calls.at(-1)?.[0])) as UnifiedInbox;
      fleet.mockRestore();
      expect(fleetWire).toEqual(commsWire);
      expect(fleetWire.items.some(item => item.title.includes('parity'))).toBe(true);

      // The human view is the same shared renderer line for line.
      const commsHuman: string[] = [];
      const commsSpy = vi.spyOn(console, 'log')
        .mockImplementation((line?: unknown) => { commsHuman.push(String(line)); });
      expect(await comms([])).toBe(0);
      commsSpy.mockRestore();
      const fleetHuman = output();
      expect(await cmdFleetCommsInbox(['--runs-dir', runsDir, '--root', busRoot])).toBe(0);
      expect(lines(fleetHuman)).toEqual(commsHuman);
      fleetHuman.mockRestore();

      // And a filtered read narrows identically on both spellings.
      const commsFiltered = output();
      expect(await comms(['--source', 'bus', '--json'])).toBe(0);
      const commsFilteredWire = JSON.parse(String(commsFiltered.mock.calls.at(-1)?.[0])) as UnifiedInbox;
      commsFiltered.mockRestore();
      const fleetFiltered = output();
      expect(await cmdFleetCommsInbox(
        ['--runs-dir', runsDir, '--root', busRoot, '--source', 'bus', '--json'])).toBe(0);
      const fleetFilteredWire = JSON.parse(String(fleetFiltered.mock.calls.at(-1)?.[0])) as UnifiedInbox;
      fleetFiltered.mockRestore();
      expect(fleetFilteredWire).toEqual(commsFilteredWire);
      expect(fleetFilteredWire.filter).toEqual({ source: 'bus' });
    } finally {
      vi.useRealTimers();
    }
  });
});
