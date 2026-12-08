/**
 * `phm node status`/`list` mark a live node whose advertised local-model
 * caps the machine's current lane plan no longer produces.
 *
 * Caps are join-time state: a node that joined (or re-joined) before
 * local-lanes.json changed, was removed or the plan backed off keeps the
 * stale advertisement — no beat re-derives it — so jobs requiring those
 * caps still route to the node and fail at run time: the same
 * dishonest-capacity class `unverified-caps=` names for a missing binary
 * and `signed-out-caps=` for a dead sign-in. Status re-reads the plan the
 * join merged (`localLaneNodeState`, the same verdict `phm node lanes`
 * prints per node and contributor status reports as localLaneState) and
 * tags the node's line `local lanes …` with the `phm node lanes` re-join
 * that refreshes the advertisement. 'differs' (the plan produces a
 * different local-cap set, including caps the record never advertised)
 * and 'stale' (the record still advertises local caps a stable plan
 * produces none of) mark; 'current', 'none' and 'transient' — a passing
 * memory-pressure/telemetry hold where keeping caps is the designed
 * behavior — stay quiet, an expired node's recovery re-join already
 * refreshes caps so it is skipped, and a plan probe that cannot run marks
 * nothing. Text only: the --json view stays the scope-filtered projection.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodesState, NodesStore } from '../src/core/drive/nodes/index.js';
import type { LocalLaneProbeDeps } from '../src/core/drive/nodes/local-model-caps.js';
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
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'phm-node-lane-stale-')); configPath = join(dir, 'local-lanes.json'); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const enable = { schemaVersion: 1, enabled: true };
const headroom = (freePercent = 60, swapGb = 0, pressureLevel: 1 | 2 | 4 = 1) => () => ({ freePercent, swapGb, pressureLevel });
/** A real version on every call keeps the self-update drift tag off the node lines. */
const version = () => '3.30.89';
/** The endpoint probe stays 'up' here: these tests exercise plan drift, so
 *  the liveness verdict `phm node status`/`list` re-run must never dial the
 *  real loopback oMLX port — an unstubbed read would mark (or clear) the
 *  `local lanes cannot serve` clause by what happens to be listening. */
const endpointUp = { fetch: (async () => new Response(JSON.stringify({ data: [{ id: 'm' }] }), { status: 200 })) as unknown as typeof fetch };
/** The single node line out of a multi-line status render. */
const nodeLine = (text: string, id: string): string =>
  text.split('\n').find(l => l.startsWith(`node ${id} `)) ?? '';

function capture() {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => { lines.push(String(line)); });
  return lines;
}

describe('status/list local-model lane staleness', () => {
  it('marks a live node whose advertised omlx caps the plan no longer produces', async () => {
    const lines = capture();
    try {
      writeFileSync(configPath, JSON.stringify(enable));
      const store = new MemoryStore();
      // The lane plan is mutable across calls: totalBytes/headroom/platform
      // are read fresh on every probe, so a "machine change" between join and
      // status is one field write — the same way local-lanes.json or RAM
      // changing under a live node reads.
      const localLanes: LocalLaneProbeDeps = { configPath, totalBytes: () => 8 * GiB, platform: 'darwin', arch: 'arm64', headroom: headroom(), endpoint: endpointUp };
      const deps = { store, phmVersion: version, localLanes };
      // An 8 GB enabled node advertises only `omlx`; the bare --caps build
      // keeps the join honest about which caps the operator chose.
      expect(await cmdNodeFleet('join', ['--node', 'mini', '--owner', 'acme', '--caps', 'build', '--json'], deps)).toBe(0);
      // Upgrade to 16 GB: the plan now produces omlx-work too, so the node's
      // advertised ['omlx'] differs from the plan's ['omlx','omlx-work'].
      localLanes.totalBytes = () => 16 * GiB;
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const differs = nodeLine(lines.at(-1)!, 'mini');
      expect(differs).toContain('local lanes differ from the plan');
      expect(differs).toContain('`phm node lanes` names the re-join');
      // Disable the config: the plan produces no local caps at all, so the
      // still-advertised omlx lane reads stale — the plan no longer produces it.
      writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, enabled: false }));
      lines.length = 0;
      expect(await cmdNodeFleet('list', ['--owner', 'acme'], deps)).toBe(0);
      const stale = nodeLine(lines.at(-1)!, 'mini');
      expect(stale).toContain('local lanes the plan no longer produces');
      expect(stale).toContain('`phm node lanes` names the re-join');
    } finally { vi.restoreAllMocks(); }
  });

  it('stays quiet on a matching plan, a transient hold, and an expired node', async () => {
    const lines = capture();
    try {
      writeFileSync(configPath, JSON.stringify(enable));
      const store = new MemoryStore();
      let now = 1_000_000;
      const localLanes: LocalLaneProbeDeps = { configPath, totalBytes: () => 16 * GiB, platform: 'darwin', arch: 'arm64', headroom: headroom(), endpoint: endpointUp };
      const deps = { store, phmVersion: version, localLanes, now: () => now };
      // 16 GB advertises omlx + omlx-work; a second node on a plain --caps
      // join with no lane plan match stays unmarked beside it.
      expect(await cmdNodeFleet('join', ['--node', 'big', '--owner', 'acme', '--caps', 'build', '--json'], deps)).toBe(0);
      expect(await cmdNodeFleet('join', ['--node', 'plain', '--owner', 'acme', '--caps', 'codex,build', '--json'], deps)).toBe(0);
      lines.length = 0;
      // Matching plan: big's advertised local caps equal the plan's — quiet.
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.at(-1)!, 'big')).not.toContain('local lanes');
      expect(nodeLine(lines.at(-1)!, 'plain')).not.toContain('local lanes');
      // Memory pressure is a transient hold: keeping the caps is the designed
      // behavior, so the node that would read 'stale' under a stable backoff
      // stays quiet here.
      localLanes.headroom = headroom(60, 0, 4);
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.at(-1)!, 'big')).not.toContain('local lanes');
      // A stable backoff marks only while the session is live: let big's
      // session expire, then the same stale caps annotate nothing — the
      // recovery re-join already refreshes them.
      localLanes.headroom = headroom();
      writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, enabled: false }));
      now += 120_000; // past the 30 s session expiry
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const expired = nodeLine(lines.at(-1)!, 'big');
      expect(expired).toContain('expired');
      expect(expired).not.toContain('local lanes');
    } finally { vi.restoreAllMocks(); }
  });

  it('leaves the --json view as the pure scope-filtered projection', async () => {
    const lines = capture();
    try {
      writeFileSync(configPath, JSON.stringify(enable));
      const store = new MemoryStore();
      const deps = { store, phmVersion: version,
        localLanes: { configPath, totalBytes: () => 8 * GiB, platform: 'darwin', arch: 'arm64', headroom: headroom(), endpoint: endpointUp } };
      expect(await cmdNodeFleet('join', ['--node', 'mini', '--owner', 'acme', '--caps', 'build', '--json'], deps)).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const parsed = JSON.parse(lines.at(-1)!);
      expect(parsed.nodes[0].caps).toContain('omlx');
      expect(JSON.stringify(parsed)).not.toContain('local lanes');
      expect(JSON.stringify(parsed)).not.toContain('laneStale');
    } finally { vi.restoreAllMocks(); }
  });
});
