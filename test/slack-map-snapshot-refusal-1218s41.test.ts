import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdChannelsSlack } from '../src/cli/channels-slack.js';

let root: string;
const saved: Record<string, string | undefined> = {};

function contents(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? [`${relative(root, path)}/`, ...contents(path)] : [`${relative(root, path)}:${readFileSync(path).toString('base64')}`];
  }).sort();
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'slack-snapshot-refusal-'));
  for (const [key, name] of Object.entries({ HOME: 'home', ASHLR_HOME: 'ashlr', ASHLR_RUNS_DIR: 'runs' })) {
    saved[key] = process.env[key];
    process.env[key] = join(root, name);
    mkdirSync(process.env[key]!);
  }
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('network forbidden'); }));
  vi.stubGlobal('WebSocket', vi.fn(() => { throw new Error('WebSocket forbidden'); }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const key of Object.keys(saved)) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

async function run(path: string, json = true) {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const before = contents(root);
  const code = await cmdChannelsSlack(['map', '--snapshot', path, ...(json ? ['--json'] : [])]);
  expect(contents(root)).toEqual(before);
  expect(fetch).not.toHaveBeenCalled();
  expect(WebSocket).not.toHaveBeenCalled();
  const logs = log.mock.calls.map((call) => String(call[0]));
  const errors = error.mock.calls.map((call) => String(call[0]));
  log.mockRestore();
  error.mockRestore();
  return { code, logs, errors };
}

describe('Slack map snapshot refusal', () => {
  it.each(['absent', 'malformed', 'wrong-shape'])('refuses %s with a machine-readable result', async (kind) => {
    const path = join(root, 'snapshot.json');
    if (kind === 'malformed') writeFileSync(path, '{');
    if (kind === 'wrong-shape') writeFileSync(path, JSON.stringify({ conversation: {}, members: {} }));
    const result = await run(path);
    expect(result.code).toBe(1);
    expect(result.errors).toEqual([]);
    expect(result.logs).toHaveLength(1);
    expect(JSON.parse(result.logs[0]!)).toEqual({
      v: 1, readOnly: true, ok: false, reason: 'snapshot-unavailable-or-invalid',
      error: `snapshot is not readable or not a {conversation, members} JSON object: ${path}`,
    });
  });

  it('keeps the plain text diagnostic', async () => {
    const path = join(root, 'absent.json');
    const result = await run(path, false);
    expect(result).toEqual({ code: 1, logs: [], errors: [`snapshot is not readable or not a {conversation, members} JSON object: ${path}`] });
  });

  it('still produces a dry-run report for a valid synthetic snapshot', async () => {
    const path = join(root, 'snapshot.json');
    writeFileSync(path, JSON.stringify({ conversation: { id: 'CFAKE' }, members: [] }));
    const result = await run(path);
    expect(result.code).toBe(0);
    expect(result.logs).toHaveLength(1);
    expect(JSON.parse(result.logs[0]!)).toEqual(expect.objectContaining({ v: 1, dryRun: true }));
    expect(result.errors).toEqual([]);
  });
});
