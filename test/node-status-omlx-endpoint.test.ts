/**
 * `phm node status`/`list` mark a live node whose advertised local-model
 * caps claim an oMLX endpoint the loopback probe proved is not listening.
 *
 * Caps are join-time state and the endpoint is machine state: `local-lanes.json`
 * can stay exactly as joined — the plan current, a transient hold correctly
 * keeping the caps — while `omlx serve` stops (or was never started) long
 * after the join. The record still claims compute nothing can serve, so
 * jobs requiring those caps route to the node and fail at run time: the
 * same dishonest-capacity class `unverified-caps=` names for a missing
 * binary, `signed-out-caps=` for a dead sign-in and the `local lanes …`
 * plan-drift clause for a stale advertisement — a verdict the plan-drift
 * read cannot see because the plan itself never changed. Status re-runs
 * the same `probeOmlxEndpoint` loopback GET `phm node lanes`, the join
 * reply and contributor status's `localLaneEndpoint` pay, once per read
 * and only when a live node actually advertises a local-model cap; 'down'
 * (the refused connection — nothing listening) tags the node's line
 * `local lanes cannot serve …` with the endpoint's own fix — `omlx serve`,
 * upgraded to install-first when the same read proves the `omlx` CLI
 * itself absent — while 'up',
 * 'unknown' and an unrun probe attach nothing — unknown stays unknown,
 * never a guessed dead lane. Only live sessions annotate (an expired
 * node's recovery re-join refreshes caps anyway), a pool witness store is
 * skipped (member nodes' endpoints live on their own machines), and the
 * --json view stays the pure projection.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodesState, NodesStore } from '../src/core/drive/nodes/index.js';
import type { LocalLaneProbeDeps, OmlxCliDeps, OmlxEndpointDeps } from '../src/core/drive/nodes/local-model-caps.js';
import { emptyState } from '../src/core/drive/nodes/state.js';
import { cmdNodeFleet } from '../src/cli/node-fleet.js';

const GiB = 1024 ** 3;
class MemoryStore implements NodesStore {
  state = emptyState();
  transaction<T>(fn: (state: NodesState) => T): T {
    const draft = structuredClone(this.state);
    const result = fn(draft);
    this.state = draft;
    return structuredClone(result);
  }
}

let dir: string;
let configPath: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'phm-node-omlx-endpoint-')); configPath = join(dir, 'local-lanes.json'); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const enable = { schemaVersion: 1, enabled: true };
const headroom = (freePercent = 60, swapGb = 0, pressureLevel: 1 | 2 | 4 = 1) => () => ({ freePercent, swapGb, pressureLevel });
/** A real version on every call keeps the self-update drift tag off the node lines. */
const version = () => '3.30.89';
/** A fetch stub that rejects the way undici does when nothing listens on
 *  the oMLX port: TypeError('fetch failed') with the system error under
 *  .cause — the same shape node-contributor-status.test.ts stubs. */
const refusedFetch = () => vi.fn(async () => {
  throw Object.assign(new TypeError('fetch failed'),
    { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8000'), { code: 'ECONNREFUSED' }) });
});
/** A fetch stub whose /v1/models answer proves a server is listening. */
const upFetch = () => vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'm' }] }), { status: 200 }));
/** A fetch stub whose non-2xx answer is the 'unknown' verdict — a check
 *  that could not complete, never a guessed dead lane. */
const unknownFetch = () => vi.fn(async () => new Response('nope', { status: 503 }));
const asFetch = (stub: ReturnType<typeof vi.fn>) => stub as unknown as typeof fetch;
/** The single node line out of a multi-line status render. */
const nodeLine = (text: string, id: string): string =>
  text.split('\n').find(l => l.startsWith(`node ${id} `)) ?? '';

function capture() {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => { lines.push(String(line)); });
  return lines;
}

/** The 16 GB enabled plan produces ['omlx','omlx-work']; a bare --caps
 *  build join merges them, so the node's advertised local caps match the
 *  plan ('current' — the plan-drift clause stays quiet) and only the
 *  endpoint leg can mark the line. The cli seam defaults to no executable
 *  at any candidate path — the proven-down fix then names the
 *  commissioning install, deterministically, never this host's real omlx. */
const laneDeps = (endpoint: OmlxEndpointDeps, cli: OmlxCliDeps = { executable: () => false }): LocalLaneProbeDeps => ({
  configPath, totalBytes: () => 16 * GiB, platform: 'darwin', arch: 'arm64',
  headroom: headroom(), endpoint, cli,
});

describe('status/list oMLX endpoint honesty', () => {
  it('marks a live node advertising local caps while the endpoint refuses — on status and list', async () => {
    const lines = capture();
    try {
      writeFileSync(configPath, JSON.stringify(enable));
      const store = new MemoryStore();
      const fetchSpy = refusedFetch();
      const deps = { store, phmVersion: version, localLanes: laneDeps({ fetch: asFetch(fetchSpy) }) };
      expect(await cmdNodeFleet('join', ['--node', 'mini', '--owner', 'acme', '--caps', 'build', '--json'], deps)).toBe(0);
      fetchSpy.mockClear(); // the join reply paid its own probe; count only the status reads
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const status = nodeLine(lines.at(-1)!, 'mini');
      expect(status).toContain('local lanes cannot serve');
      expect(status).toContain('no oMLX server answered on this machine');
      // laneDeps' cli seam proves no `omlx` binary, so the fix names the
      // commissioning install before `omlx serve` — serve alone cannot run.
      expect(status).toContain('jobs requiring omlx,omlx-work fail until the `omlx` CLI is installed and `omlx serve` runs');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      lines.length = 0;
      expect(await cmdNodeFleet('list', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.at(-1)!, 'mini')).toContain('local lanes cannot serve');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally { vi.restoreAllMocks(); }
  });

  it('keeps the bare `omlx serve` fix when the CLI probe proves it installed', async () => {
    const lines = capture();
    try {
      writeFileSync(configPath, JSON.stringify(enable));
      const store = new MemoryStore();
      // executable hits every candidate and run answers --version 0: the
      // 'installed' verdict keeps the serve-only remedy — install is not
      // demanded of a machine that has the CLI.
      const cli: OmlxCliDeps = { executable: () => true,
        run: vi.fn(() => ({ status: 0 })) as unknown as typeof spawnSync };
      const deps = { store, phmVersion: version, localLanes: laneDeps({ fetch: asFetch(refusedFetch()) }, cli) };
      expect(await cmdNodeFleet('join', ['--node', 'mini', '--owner', 'acme', '--caps', 'build', '--json'], deps)).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const status = nodeLine(lines.at(-1)!, 'mini');
      expect(status).toContain('local lanes cannot serve');
      expect(status).toContain('fail until `omlx serve` runs');
      expect(status).not.toContain('CLI is installed');
    } finally { vi.restoreAllMocks(); }
  });

  it('stays quiet when the endpoint answers and when the check cannot complete', async () => {
    const lines = capture();
    try {
      writeFileSync(configPath, JSON.stringify(enable));
      const store = new MemoryStore();
      const deps = { store, phmVersion: version, localLanes: laneDeps({ fetch: asFetch(upFetch()) }) };
      expect(await cmdNodeFleet('join', ['--node', 'mini', '--owner', 'acme', '--caps', 'build', '--json'], deps)).toBe(0);
      lines.length = 0;
      // 'up': the advertised caps can serve — the line carries no local-lane
      // clause at all (the plan is current, so the drift read is quiet too).
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.at(-1)!, 'mini')).not.toContain('local lanes');
      // 'unknown': a non-answering check is never a guessed dead lane.
      deps.localLanes.endpoint = { fetch: asFetch(unknownFetch()) };
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.at(-1)!, 'mini')).not.toContain('local lanes');
    } finally { vi.restoreAllMocks(); }
  });

  it('never pays the probe for an expired node — its rejoin refreshes caps anyway', async () => {
    const lines = capture();
    try {
      writeFileSync(configPath, JSON.stringify(enable));
      const store = new MemoryStore();
      let now = 1_000_000;
      const fetchSpy = refusedFetch();
      const deps = { store, phmVersion: version, localLanes: laneDeps({ fetch: asFetch(fetchSpy) }), now: () => now };
      expect(await cmdNodeFleet('join', ['--node', 'mini', '--owner', 'acme', '--caps', 'build', '--json'], deps)).toBe(0);
      fetchSpy.mockClear();
      // Past the 30 s session expiry the node's recovery re-join refreshes
      // caps regardless, so the endpoint read is never paid for it.
      now += 120_000;
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const expired = nodeLine(lines.at(-1)!, 'mini');
      expect(expired).toContain('expired');
      expect(expired).not.toContain('local lanes cannot serve');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); }
  });

  it('never pays the probe for a node advertising no local-model cap', async () => {
    const lines = capture();
    try {
      // A disabled plan merges no omlx caps at join, so --caps codex,build
      // leaves the node with no local-model advertisement at all.
      writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, enabled: false }));
      const store = new MemoryStore();
      const fetchSpy = refusedFetch();
      const deps = { store, phmVersion: version,
        localLanes: { configPath, totalBytes: () => 16 * GiB, platform: 'darwin', arch: 'arm64',
          headroom: headroom(), endpoint: { fetch: asFetch(fetchSpy) } } };
      expect(await cmdNodeFleet('join', ['--node', 'plain', '--owner', 'acme', '--caps', 'codex,build', '--json'], deps)).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.at(-1)!, 'plain')).not.toContain('local lanes cannot serve');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); }
  });

  it('leaves the --json view as the pure projection and pays no probe', async () => {
    const lines = capture();
    try {
      writeFileSync(configPath, JSON.stringify(enable));
      const store = new MemoryStore();
      const fetchSpy = refusedFetch();
      const deps = { store, phmVersion: version, localLanes: laneDeps({ fetch: asFetch(fetchSpy) }) };
      expect(await cmdNodeFleet('join', ['--node', 'mini', '--owner', 'acme', '--caps', 'build', '--json'], deps)).toBe(0);
      fetchSpy.mockClear();
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const parsed = JSON.parse(lines.at(-1)!);
      expect(parsed.nodes[0].caps).toContain('omlx');
      expect(JSON.stringify(parsed)).not.toContain('local lanes cannot serve');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); }
  });
});
