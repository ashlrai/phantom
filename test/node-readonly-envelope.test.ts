/**
 * `readOnly: true` on --json read reports: the standalone fleet verbs that
 * only read the registry — status, list, plan and result — answer with
 * `readOnly: true` on both the success and error envelopes, like the sibling
 * fleet lane reports, so a --json consumer tells a report from an actionable
 * envelope without keeping a verb table. The same marker covers the rest of
 * the node surface that only reads: the `phm nodes` computers view family
 * (view, pool, plan, doctor — its unknown-computer refusal too), measure,
 * task-digest, self-update, route and the contributor plan/status reads.
 * The mutating verbs (join, beat, pull, renew, release, complete, leave,
 * enqueue, withdraw, nodes dispatch, nodes offload on|off, contributor
 * join/leave) omit it, and the two verbs with one write draw the boundary on
 * the flag that writes: `capacity` is marked unless argv names `--out`,
 * `lanes` unless it names `--init`.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DriveNodes, type NodesState, type NodesStore } from '../src/core/drive/nodes/index.js';
import { executeNodeFleet } from '../src/core/drive/nodes/commands.js';
import { emptyState, type HostStats, type NodeRecord } from '../src/core/drive/nodes/state.js';
import { cmdNodeFleet } from '../src/cli/node-fleet.js';
import { cmdNodes } from '../src/cli/nodes.js';
import type { NodesRegistry, NodesViewDeps } from '../src/core/fleet/nodes-view.js';
import type { QueueOrderV1 } from '../src/core/queue/order-types.js';
import { cmdNodeMeasure } from '../src/cli/node-measure.js';
import { cmdNodeTaskDigest } from '../src/cli/node-task-digest.js';
import { cmdNodeSelfUpdate } from '../src/cli/node-self-update.js';
import { cmdNodeCapacity, cmdNodeRoute } from '../src/cli/node-capacity.js';
import { cmdNodeContributor } from '../src/cli/node-contributor.js';
import { computeNodeCapacity, type NodeSnapshot } from '../src/core/drive/nodes/capacity-model.js';
import type { NodeCapacity } from '../src/core/drive/nodes/capacity.js';

class MemoryStore implements NodesStore {
  state = emptyState();
  transaction<T>(fn: (state: NodesState) => T): T {
    const draft = structuredClone(this.state);
    const result = fn(draft);
    this.state = draft;
    return structuredClone(result);
  }
}

function capture() {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => { lines.push(String(line)); });
  return lines;
}
const lastJson = (lines: string[]) => JSON.parse(lines.at(-1)!);

function seeded() {
  const store = new MemoryStore();
  const nodes = new DriveNodes(store);
  executeNodeFleet('join', ['--node', 'box', '--owner', 'acme', '--caps', 'codex'], nodes);
  executeNodeFleet('enqueue', ['--job', 'j', '--owner', 'acme'], nodes);
  return store;
}

describe('phm node fleet readOnly envelope', () => {
  it('marks the read verbs readOnly on success and omits it on mutations', async () => {
    const lines = capture();
    try {
      const store = seeded();
      const deps = { store, providerStates: () => [] };
      const reads: [string, string[]][] = [
        ['status', ['--owner', 'acme', '--json']],
        ['list', ['--owner', 'acme', '--json']],
        ['plan', ['--owner', 'acme', '--json']],
        ['result', ['--job', 'j', '--owner', 'acme', '--json']],
      ];
      for (const [verb, args] of reads) {
        lines.length = 0;
        expect(await cmdNodeFleet(verb, args, deps)).toBe(0);
        expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: verb, readOnly: true });
      }
      // A mutating verb answers the same envelope minus readOnly.
      lines.length = 0;
      expect(await cmdNodeFleet('enqueue', ['--job', 'j2', '--owner', 'acme', '--json'], deps)).toBe(0);
      expect(lastJson(lines).readOnly).toBeUndefined();
    } finally { vi.restoreAllMocks(); }
  });

  it('marks the read verbs readOnly on the error envelope too', async () => {
    const lines = capture();
    try {
      const store = seeded();
      const deps = { store, providerStates: () => [] };
      // result requires --job; the refusal is still the read-only verb.
      expect(await cmdNodeFleet('result', ['--owner', 'acme', '--json'], deps)).toBe(2);
      expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: 'result',
        readOnly: true, error: { code: expect.any(String) } });
      // A mutating verb's refusal carries no readOnly.
      lines.length = 0;
      expect(await cmdNodeFleet('enqueue', ['--json'], deps)).toBe(2);
      expect(lastJson(lines).readOnly).toBeUndefined();
    } finally { vi.restoreAllMocks(); }
  });
});

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const NOW = Date.parse('2026-11-17T12:00:00Z');
const stats = (): HostStats => ({
  sampledAtMs: NOW, uptimeSeconds: 60, load: [1, 1, 1], ramTotal: 32 * GIB, ramUsed: 8 * GIB, diskFree: null,
  cores: Array.from({ length: 8 }, () => ({ total: 100, idle: 50 })),
});
const nodeRecord = (nodeId: string): NodeRecord =>
  ({ nodeId, session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps: ['claude'], slots: 2, hostStats: stats() });
const registry = (nodes: NodeRecord[]): NodesRegistry => ({
  source: 'pool-witness', selfNode: 'node-a', pool: { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' },
  state: { version: 'drive.nodes.v1', sequence: 9, observedAt: NOW - 1_000, nodes, leader: null, jobs: [] } satisfies NodesState,
});
const tailnet = JSON.stringify({ BackendState: 'Running', Self: { HostName: 'node-a' }, Peer: {} });
const nodesDeps = (): NodesViewDeps => ({
  peers: { now: () => new Date(NOW), homeDir: () => '/fake-home', exec: () => tailnet },
  readRegistry: () => registry([nodeRecord('node-a')]), localStats: () => stats(),
  hostName: () => 'node-a.fake.example', timeZone: 'UTC',
});
const noQueue = async (): Promise<QueueOrderV1> =>
  ({ schema: 'queue.order.v1', version: 1, generatedAt: new Date(NOW).toISOString(), count: 0, parked: 0, lanes: ['claude'], jobs: [] });
const noProbe = async () => null;

describe('phm nodes --json readOnly marker', () => {
  it('marks the view, pool, plan and doctor reports — and doctor\'s unknown-computer refusal', async () => {
    const lines = capture();
    try {
      const deps = nodesDeps();
      const reads: [string[], string][] = [
        [['--json'], 'phantom.nodes-view.v1'],
        [['pool', '--json'], 'phantom.nodes-pool.v1'],
        [['plan', '--json'], 'phantom.nodes-plan.v1'],
        [['doctor', '--json'], 'phantom.nodes-doctor.v1'],
      ];
      for (const [args, schema] of reads) {
        lines.length = 0;
        expect(await cmdNodes(args, deps, noQueue, noProbe)).toBe(0);
        expect(lastJson(lines)).toMatchObject({ schema, readOnly: true });
      }
      lines.length = 0;
      expect(await cmdNodes(['doctor', '--node', 'nope', '--json'], deps, noQueue, noProbe)).toBe(1);
      expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: 'doctor', readOnly: true,
        error: { code: 'not-found' } });
    } finally { vi.restoreAllMocks(); }
  });

  it('marks usage refusals on the read subcommands, while dispatch and offload stay actionable', async () => {
    const lines = capture();
    try {
      const deps = nodesDeps();
      const reads: [string[], string][] = [
        [['bogus', '--json'], 'nodes'],
        [['pool', '--bogus', '--json'], 'pool'],
        [['plan', '--bogus', '--json'], 'plan'],
        [['doctor', '--bogus', '--json'], 'doctor'],
      ];
      for (const [args, command] of reads) {
        lines.length = 0;
        expect(await cmdNodes(args, deps, noQueue, noProbe)).toBe(2);
        expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command, readOnly: true,
          error: { code: 'usage' } });
      }
      // dispatch can start a job and offload on|off writes the setting, so
      // their refusals stay actionable envelopes.
      for (const args of [['dispatch', '--json'], ['offload', 'bogus', '--json']]) {
        lines.length = 0;
        expect(await cmdNodes(args, deps, noQueue, noProbe)).toBe(2);
        expect(lastJson(lines).readOnly).toBeUndefined();
      }
    } finally { vi.restoreAllMocks(); }
  });
});

describe('phm node read-only helpers --json readOnly marker', () => {
  it('marks measure and task-digest readOnly on success and error envelopes', async () => {
    const lines = capture();
    try {
      const measureDeps = { measure: () => ({ ramBytes: 16 * GIB, slots: 11, held: null }) as NodeCapacity,
        host: () => 'node-one', now: () => 42 };
      expect(await cmdNodeMeasure(['--json'], measureDeps)).toBe(0);
      expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: 'measure', readOnly: true });
      lines.length = 0;
      expect(await cmdNodeMeasure(['--bogus', '--json'], measureDeps)).toBe(2);
      expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: 'measure', readOnly: true,
        error: { code: 'usage' } });
      lines.length = 0;
      expect(await cmdNodeTaskDigest(['--task-part', 'do the thing', '--json'])).toBe(0);
      expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: 'task-digest', readOnly: true });
      lines.length = 0;
      expect(await cmdNodeTaskDigest(['--json'])).toBe(2);
      expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: 'task-digest', readOnly: true,
        error: { code: 'missing-flag' } });
    } finally { vi.restoreAllMocks(); }
  });

  it('marks self-update readOnly on the plan and its error envelopes', async () => {
    const lines = capture();
    try {
      const deps = { nodes: async () => [], localVersion: () => '1.0.0' };
      expect(await cmdNodeSelfUpdate(['--json'], deps)).toBe(0);
      expect(lastJson(lines)).toMatchObject({ command: 'self-update', readOnly: true });
      lines.length = 0;
      expect(await cmdNodeSelfUpdate(['--bogus', '--json'], deps)).toBe(2);
      expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: 'self-update', readOnly: true,
        error: { code: 'usage' } });
    } finally { vi.restoreAllMocks(); }
  });
});

describe('phm node route and capacity --json readOnly boundary', () => {
  const snap = (): NodeSnapshot => ({
    node: 'mbp', measuredAtMs: Date.now(), platform: 'darwin',
    cpu: { cores: 18, load: [10, 10, 10], busyPercent: 50 },
    mem: { totalBytes: 128 * GIB, freeBytes: 40 * GIB, freePercent: 43, pressureLevel: 1 },
    swap: { usedBytes: 7 * GIB, totalBytes: 8 * GIB, swapoutsTotal: 1_000 },
    processSource: 'ps',
    sessions: [{ harness: 'codex', rootPid: 10, processes: 5, memBytes: 400 * MIB, cpuPercent: 30 }],
  });
  const file = (dir: string, name: string, value: unknown) => {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(value));
    return path;
  };

  it('marks route readOnly on success and error envelopes — it only reads its input files', async () => {
    const lines = capture();
    try {
      const dir = mkdtempSync(join(tmpdir(), 'node-readonly-route-'));
      const cap = file(dir, 'cap.json', computeNodeCapacity(snap()));
      const costs = file(dir, 'costs.json', [{ provider: 'p', model: 'm', harness: 'codex', tokensPerJob: 1e6, minutesPerJob: 30 }]);
      const jobs = file(dir, 'jobs.json', [{ id: 'j1' }]);
      expect(await cmdNodeRoute(['--capacity', cap, '--costs', costs, '--jobs', jobs, '--json'])).toBe(0);
      expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: 'route', readOnly: true,
        schema: 'phantom.node-route.v1' });
      lines.length = 0;
      // route's usage refusal is still the read-only verb.
      expect(await cmdNodeRoute(['--json'])).toBe(2);
      expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: 'route', readOnly: true,
        error: { code: 'usage' } });
    } finally { vi.restoreAllMocks(); }
  });

  it('marks capacity readOnly unless the invocation names --out, the verb\'s one write', async () => {
    const lines = capture();
    try {
      const dir = mkdtempSync(join(tmpdir(), 'node-readonly-cap-'));
      const measure = async () => snap();
      // A bare measurement persists nothing, so the success reply — and a
      // usage refusal whose argv names no --out — carries the marker.
      expect(await cmdNodeCapacity(['--json'], { measure })).toBe(0);
      expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: 'capacity', readOnly: true,
        schema: 'phantom.node-capacity.v1' });
      lines.length = 0;
      expect(await cmdNodeCapacity(['--bogus', '--json'])).toBe(2);
      expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: 'capacity', readOnly: true,
        error: { code: 'usage' } });
      // An invocation that spells --out — even one the validator rejects —
      // names a persisted document, so its envelopes stay unmarked.
      lines.length = 0;
      expect(await cmdNodeCapacity(['--bogus', '--out', join(dir, 'cap.json'), '--json'])).toBe(2);
      expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: 'capacity' });
      expect(lastJson(lines).readOnly).toBeUndefined();
      lines.length = 0;
      expect(await cmdNodeCapacity(['--json', '--out', join(dir, 'cap.json')], { measure })).toBe(0);
      expect(lastJson(lines).readOnly).toBeUndefined();
    } finally { vi.restoreAllMocks(); }
  });
});

describe('phm node contributor --json readOnly marker', () => {
  it('marks the plan and status-intent replies readOnly, not join/leave', async () => {
    const lines = capture();
    try {
      // The bare plan is a static read — and so is a usage failure that names
      // no verb at all: only the plan could have run.
      expect(await cmdNodeContributor(['--json'])).toBe(0);
      expect(lastJson(lines)).toMatchObject({ command: 'contributor', readOnly: true });
      lines.length = 0;
      expect(await cmdNodeContributor(['--bogus', '--json'])).toBe(2);
      expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: 'contributor', readOnly: true,
        error: { code: 'usage' } });
      // A refusal aimed at status — the only read verb — keeps the marker.
      lines.length = 0;
      expect(await cmdNodeContributor(['status', '--bogus', '--json'])).toBe(2);
      expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: 'contributor', readOnly: true,
        error: { code: 'usage' } });
      // join and leave are mutating-intent; an unknown verb names no read.
      for (const args of [['join', '--bogus', '--json'], ['leave', '--bogus', '--json'], ['bogus', '--json']]) {
        lines.length = 0;
        expect(await cmdNodeContributor(args)).toBe(2);
        expect(lastJson(lines).readOnly).toBeUndefined();
      }
      // leave itself shares status's probe-light path but stays actionable.
      lines.length = 0;
      expect(await cmdNodeContributor(['leave', '--json'], { localNodes: async () => [] })).toBe(0);
      expect(lastJson(lines).readOnly).toBeUndefined();
    } finally { vi.restoreAllMocks(); }
  });
});
