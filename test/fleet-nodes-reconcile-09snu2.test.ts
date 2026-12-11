import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetNodes } from '../src/cli/fleet-nodes.js';
import { cmdFleet } from '../src/cli/fleet-entry.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';

const now = Date.parse('2026-11-02T12:00:30Z');
const oldHome = process.env['ASHLR_HOME'];
afterEach(() => { vi.restoreAllMocks(); if (oldHome === undefined) delete process.env['ASHLR_HOME']; else process.env['ASHLR_HOME'] = oldHome; });
function setup() {
  const home = mkdtempSync(join(tmpdir(), 'fleet-nodes-'));
  process.env['ASHLR_HOME'] = home;
  mkdirSync(join(home, 'nodes'));
  // The declared-but-absent mbp8 host only appears when the profile file the
  // join docs describe exists; without it the roster correctly lists registry
  // nodes alone, so the fixture writes the same declaration examples/ ships.
  writeFileSync(join(home, 'fleet-profile.json'), JSON.stringify({
    schema: 'fleet.profile.v1',
    nodes: [{
      id: 'mbp8', label: 'MacBook Pro (8 GB)', hostname: 'worker.example', tailnetIp: '100.64.0.9',
      owners: ['example-owner'], ramBytes: 8589934592, maxCliAgents: 2, localModels: false,
      memoryFloorPercent: 15, maxSwapGb: 2,
    }],
  }));
  return join(home, 'nodes', 'nodes.json');
}
async function run(args: string[]) {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((s: string) => { lines.push(s); });
  const code = await cmdFleetNodes(args);
  log.mockRestore();
  return { code, output: lines.join('\n') };
}
it('is registered as the fleet nodes subcommand and dispatches to the handler', async () => {
  // The verb was written sync, which the registry generator's async-only rule
  // silently skipped: `phm fleet nodes` answered "unknown fleet subcommand"
  // while docs already named the Fleet Nodes CLI. Pin the wiring so a return
  // to a non-async export fails here instead of going dark again.
  expect(resolveFleetSubcommand('nodes')).toEqual({ module: './fleet-nodes.js', exportName: 'cmdFleetNodes' });
  expect(FLEET_SUBCOMMAND_LOADERS['nodes']).toBeTypeOf('function');
  setup();
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((s: string) => { lines.push(s); });
  const code = await cmdFleet(['nodes', '--json']);
  log.mockRestore();
  // inventory missing is the handler's honest error (exit 1); an unregistered
  // verb would exit 2 with "unknown fleet subcommand" instead.
  expect(code).toBe(1);
  expect(JSON.parse(lines.join('\n')).error).toBe('inventory missing');
});
it('reads deterministic inventory and reports heartbeat evidence in JSON and text', async () => {
  const file = setup();
  const nodes = [
    { nodeId: 'fresh', session: 1, heartbeatAt: now - 30_000, expiresAt: now + 100_000, caps: ['codex'], owners: ['team'] },
    { nodeId: 'stale', session: 2, heartbeatAt: now - 120_000, expiresAt: now + 100_000 },
    { nodeId: 'unknown', session: 3, heartbeatAt: 0, expiresAt: now + 100_000 },
    { nodeId: 'offline', session: 4, heartbeatAt: now - 300_000, expiresAt: now + 100_000 },
  ];
  writeFileSync(file, JSON.stringify({ version: 'drive.nodes.v1', sequence: 4, observedAt: now, nodes, leader: null, jobs: [] }));
  const args = ['--json', '--now', new Date(now).toISOString()];
  const first = await run(args);
  expect(first.code).toBe(0);
  expect(await run(args)).toEqual(first);
  const result = JSON.parse(first.output);
  expect(result.sourcePath).toBe(file);
  expect(result.observedAt).toBe(new Date(now).toISOString());
  expect(result.nodes.map((n: { id: string; status: string }) => [n.id, n.status])).toEqual([['fresh', 'ready'], ['mbp8', 'offline'], ['offline', 'down'], ['stale', 'stale'], ['unknown', 'unknown']]);
  expect((await run(['--now', new Date(now).toISOString()])).output).toContain('stale  worker  stale  heartbeat 2m');
  expect(readFileSync(file, 'utf8')).toContain('fresh');
});
it('names the gh verdict only on nodes that advertise the gh cap', async () => {
  const file = setup();
  const at = Date.parse('2026-11-02T12:00:30Z');
  writeFileSync(file, JSON.stringify({ version: 'drive.nodes.v1', sequence: 1, observedAt: at, leader: null, jobs: [], nodes: [
    { nodeId: 'gh-node', session: 1, heartbeatAt: at - 30_000, expiresAt: at + 100_000, caps: ['codex', 'gh'], owners: ['team'], auth: 'ok' },
    { nodeId: 'plain-node', session: 1, heartbeatAt: at - 30_000, expiresAt: at + 100_000, caps: ['codex'], owners: ['team'] },
  ] }));
  const { output } = await run(['--now', new Date(at).toISOString()]);
  const ghLine = output.split('\n').find(line => line.includes('gh-node'))!;
  const plainLine = output.split('\n').find(line => line.includes('plain-node'))!;
  // Same gate `phm nodes` and `phm nodes doctor` apply: a node that cannot
  // take GitHub work does not read "gh-auth unknown" as a caveat.
  expect(ghLine).toContain('gh-auth ok');
  expect(plainLine).not.toContain('gh-auth');
  // The phantom.nodes.v1 document is the contract: ghAuth stays on every row.
  const json = JSON.parse((await run(['--json', '--now', new Date(at).toISOString()])).output);
  expect(json.nodes.find((n: { id: string }) => n.id === 'plain-node').ghAuth).toBe('unknown');
});
it('distinguishes missing, malformed and empty inventory without writing', async () => {
  const file = setup();
  expect((await run(['--json'])).code).toBe(1);
  expect(readdirSync(join(file, '..'))).toEqual([]);
  writeFileSync(file, '{');
  expect(JSON.parse((await run(['--json'])).output).error).toBe('inventory is not valid JSON');
  writeFileSync(file, JSON.stringify({ version: 'drive.nodes.v1', sequence: 0, observedAt: 0, nodes: [], leader: null, jobs: [] }));
  expect((await run(['--json'])).code).toBe(0);
});
it('answers --json usage refusals with the snapshot envelope on stdout', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  // --json is read off raw argv, so it answers even when a later token — or a
  // --now value that is not a date — is what fails the parse.
  for (const args of [['--json', '--bogus'], ['--bogus', '--json'], ['--now', '--json'], ['--now', 'garbage', '--json']]) {
    log.mockClear();
    expect(await cmdFleetNodes(args)).toBe(2);
    const body = JSON.parse(String(log.mock.calls[0]![0]));
    expect(body).toMatchObject({ schema: 'phantom.nodes.v1', readOnly: true });
    expect(body.error).toContain('Invalid arguments');
    expect(error).toHaveBeenCalled();
  }
  // Text mode keeps the refusal on stderr and prints nothing to stdout.
  log.mockClear();
  error.mockClear();
  expect(await cmdFleetNodes(['--bogus'])).toBe(2);
  expect(log).not.toHaveBeenCalled();
  expect(error).toHaveBeenCalled();
});
