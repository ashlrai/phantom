import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { publishMeshObservation, type MeshObservation } from '../src/core/agents/mesh.js';
import { cmdFleetMesh } from '../src/cli/fleet-mesh.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';

vi.mock('../src/core/agents/send-gate.js', () => ({ localWriteGate: vi.fn(() => null) }));

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fleet-mesh-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const errors = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);

const observation = (agent: string, over: Partial<MeshObservation> = {}): MeshObservation => ({
  source: 'cli', agent, displayName: agent, provider: 'claude', lane: 'claude',
  lastSeen: Date.now() - 1000, currentTask: 'RQ-MESH', status: 'active',
  expiresAt: Date.now() + 60_000, ...over,
});

describe('fleet mesh', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('mesh')).toEqual({
      module: './fleet-mesh.js', exportName: 'cmdFleetMesh' });
  });

  it('prints usage on --help/-h anywhere and exits 0', async () => {
    const log = output();
    expect(await cmdFleetMesh(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet mesh');
    log.mockClear();
    expect(await cmdFleetMesh(['--json', '-h'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet mesh');
    log.mockRestore();
  });

  it('refuses unknown flags, duplicates and bad values at exit 2', async () => {
    const log = output(), err = errors();
    for (const args of [
      ['--bogus'], ['mesh'], ['--json', '--json'],
      ['--root', 'relative/path'], ['--root'], ['--root', '--json'],
      ['--frame', 'nope'], ['--frame', 'codex', '--frame', 'devin'],
      ['extra'],
    ]) {
      expect(await cmdFleetMesh(args), args.join(' ')).toBe(2);
    }
    expect(err).toHaveBeenCalled();
    log.mockRestore();
    err.mockRestore();
  });

  it('answers a --json usage refusal with the typed read-only envelope', async () => {
    const log = output(), err = errors();
    // The failing token can precede --json — the envelope still answers.
    expect(await cmdFleetMesh(['--bogus', '--json'])).toBe(2);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
      schemaVersion: 1, command: 'mesh', readOnly: true,
      error: { code: 'usage', message: expect.stringContaining('Usage: ashlr fleet mesh'),
        fix: expect.stringContaining('--help') } });
    expect(String(err.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet mesh');
    log.mockClear(); err.mockClear();
    expect(await cmdFleetMesh(['--root', 'relative/path', '--json'])).toBe(2);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
      schemaVersion: 1, command: 'mesh', readOnly: true, error: { code: 'usage' } });
    log.mockClear(); err.mockClear();
    // Without --json the refusal stays stderr prose with empty stdout.
    expect(await cmdFleetMesh(['--bogus'])).toBe(2);
    expect(log).not.toHaveBeenCalled();
    expect(err).toHaveBeenCalled();
    log.mockRestore();
    err.mockRestore();
  });

  it('answers a verified-empty store honestly — ok with no agents, never unavailable', async () => {
    const log = output();
    expect(await cmdFleetMesh(['--root', root])).toBe(0);
    expect(log.mock.calls.map(call => String(call[0])).join('\n')).toBe('No known agents.');
    log.mockClear();
    expect(await cmdFleetMesh(['--root', root, '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
      schema: 'agent-mesh.v1', status: 'ok', agents: [] });
    log.mockRestore();
  });

  it('reads registry identities and fresh observations through the shared projection', async () => {
    expect(registerAgentIdentity({ handle: 'codex' }, { root }).status).toBe('created');
    expect(publishMeshObservation(observation('claude'), { root }).status).toBe('posted');
    const log = output();
    expect(await cmdFleetMesh(['--root', root, '--json'])).toBe(0);
    const result = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    expect(result).toMatchObject({ schema: 'agent-mesh.v1', status: 'ok' });
    const claude = result.agents.find((row: { agent: string }) => row.agent === 'claude');
    const codex = result.agents.find((row: { agent: string }) => row.agent === 'codex');
    expect(claude).toMatchObject({ address: 'agent:claude', status: 'active', source: 'cli',
      currentTask: 'RQ-MESH', lane: 'claude' });
    expect(codex).toMatchObject({ address: 'agent:codex', status: 'unknown', source: 'registry' });
    log.mockClear();
    expect(await cmdFleetMesh(['--root', root])).toBe(0);
    const text = log.mock.calls.map(call => String(call[0])).join('\n');
    expect(text).toContain('agent:claude');
    expect(text).toContain('RQ-MESH');
    expect(text).toContain('agent:codex');
    log.mockRestore();
  });

  it('reports an expired observation as offline, never guessed live', async () => {
    expect(publishMeshObservation(observation('claude', { expiresAt: Date.now() - 1_000 }), { root }).status).toBe('posted');
    const log = output();
    expect(await cmdFleetMesh(['--root', root, '--json'])).toBe(0);
    const result = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    expect(result.agents.find((row: { agent: string }) => row.agent === 'claude'))
      .toMatchObject({ status: 'offline', currentTask: null });
    log.mockRestore();
  });

  it('frames the read as bounded untrusted data and keeps unavailable unframed', async () => {
    expect(publishMeshObservation(observation('claude'), { root }).status).toBe('posted');
    const log = output();
    expect(await cmdFleetMesh(['--root', root, '--frame', 'codex'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED AGENT BUS MESH');
    expect(framed).toContain('END UNTRUSTED AGENT BUS MESH');
    expect(framed).toContain('agent:claude');
    expect(framed).toContain('RQ-MESH');
    log.mockClear();
    expect(await cmdFleetMesh(['--root', root, '--frame', 'devin', '--json'])).toBe(0);
    const payload = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    expect(payload.framed).toContain('BEGIN UNTRUSTED AGENT BUS MESH');
    expect(payload.agents).toHaveLength(1);
    // An unreadable store answers its own status, never an invented frame.
    writeFileSync(join(root, 'bus-inbox', 'messages.json'), '{broken');
    log.mockClear();
    expect(await cmdFleetMesh(['--root', root, '--frame', 'codex'])).toBe(1);
    expect(String(log.mock.calls.at(-1)?.[0])).not.toContain('BEGIN UNTRUSTED');
    expect(await cmdFleetMesh(['--root', root, '--frame', 'codex', '--json'])).toBe(1);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).not.toHaveProperty('framed');
    log.mockRestore();
  });

  it('skips a damaged retained row and counts it instead of failing the whole mesh', async () => {
    expect(publishMeshObservation(observation('claude'), { root }).status).toBe('posted');
    expect(publishMeshObservation(observation('codex'), { root }).status).toBe('posted');
    const file = join(root, 'bus-inbox', 'messages.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8'));
    snapshot.rows[0].envelope = {};
    writeFileSync(file, JSON.stringify(snapshot));
    const log = output();
    expect(await cmdFleetMesh(['--root', root, '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: 'ok', skipped: 1 });
    log.mockClear();
    expect(await cmdFleetMesh(['--root', root])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Skipped 1 damaged bus record.');
    log.mockRestore();
  });
});
