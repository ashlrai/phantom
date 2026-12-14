import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetSubagent } from '../src/cli/fleet-subagent.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';

/**
 * `phm fleet subagent list|result`: the fleet-CLI spelling of the
 * subagent record reads — the same `listSubagents`/`readSubagentResult`
 * projections `phm subagent list|result`, the isolated fleet server's
 * `fleet_subagent` and the native `ashlr_subagent` MCP tools serve
 * through the one shared `readSubagentRecordTool` adapter, so the
 * surfaces can never disagree. The store root stays server-owned
 * (`<home>/.ashlr/subagents` under the process home), exactly as the
 * shared reads resolve it — there is no `--root`/`--home`/`--dir` or
 * clock retarget, and `spawn` stays on `phm subagent spawn`. Hermetic:
 * HOME/ASHLR_HOME are stubbed per test into a mkdtemp root; records are
 * written as `<home>/.ashlr/subagents/sa-<16 hex>.json` fixtures — the
 * same verified-store layout `phm subagent` reads.
 */

let home: string;
let storeDir: string;

beforeEach(() => {
  // Canonical base: the store joins <home>/.ashlr/subagents and the shared
  // reads realpath where they must.
  home = realpathSync(mkdtempSync(join(tmpdir(), 'fleet-subagent-')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  storeDir = join(home, '.ashlr', 'subagents');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

function record(id: string, extra: Record<string, unknown> = {}) {
  return {
    schema: 'subagent.v1', id, parent_id: 'session-1', depth: 1, tier: 'work',
    lane: 'codex-personal', model: 'model-a',
    tools_allowed: ['read', 'search'], write_scope: ['src/**'], max_tokens: 64000,
    max_cost_class: 'included', state: 'planned', result_ref: null,
    created_at: '2026-11-20T10:00:00.000Z', reason_codes: [],
    task_digest: 'a'.repeat(64),
    ...extra,
  };
}

function writeRecord(rec: object) {
  mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(storeDir, `${(rec as { id: string }).id}.json`), JSON.stringify(rec) + '\n', { mode: 0o600 });
}

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const lastJson = (log: ReturnType<typeof output>): any =>
  JSON.parse(String(log.mock.calls.at(-1)?.[0]));

describe('fleet subagent', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('subagent')).toEqual({
      module: './fleet-subagent.js', exportName: 'cmdFleetSubagent' });
    expect(FLEET_SUBCOMMAND_LOADERS['subagent']).toBeTypeOf('function');
  });

  it('answers a verified-empty list when the store is missing', async () => {
    const log = output();
    expect(await cmdFleetSubagent(['list', '--parent', 'session-1', '--json'])).toBe(0);
    const result = lastJson(log);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      op: 'list', schema: 'subagent.list.v1', parent_id: 'session-1',
      count: 0, subagents: [] });
    expect(result.generatedAt).toBeTypeOf('string');
  });

  it('lists one parent\'s children oldest-first and no other parent\'s', async () => {
    writeRecord(record('sa-aaaaaaaaaaaaaaaa', { created_at: '2026-11-20T11:00:00.000Z' }));
    writeRecord(record('sa-bbbbbbbbbbbbbbbb', { created_at: '2026-11-20T10:00:00.000Z' }));
    writeRecord(record('sa-cccccccccccccccc', { parent_id: 'session-2' }));
    const log = output();
    expect(await cmdFleetSubagent(['list', '--parent', 'session-1', '--json'])).toBe(0);
    const result = lastJson(log);
    expect(result).not.toHaveProperty('status');
    expect(result).toMatchObject({ op: 'list', count: 2 });
    expect(result.subagents.map((row: { id: string }) => row.id))
      .toEqual(['sa-bbbbbbbbbbbbbbbb', 'sa-aaaaaaaaaaaaaaaa']);
    expect(result.subagents[0]).toMatchObject({
      schema: 'subagent.v1', parent_id: 'session-1', state: 'planned',
      write_scope: ['src/**'], task_digest: 'a'.repeat(64) });
  });

  it('serves one record\'s outcome through result — found:false stays honest', async () => {
    writeRecord(record('sa-dddddddddddddddd', {
      state: 'completed', result_ref: 'pr:123', reason_codes: ['scope-ok'],
    }));
    const log = output();
    expect(await cmdFleetSubagent(['result', 'sa-dddddddddddddddd', '--json'])).toBe(0);
    expect(lastJson(log)).toMatchObject({
      op: 'result', schema: 'subagent.result.v1', id: 'sa-dddddddddddddddd',
      found: true, state: 'completed', result_ref: 'pr:123',
      lane: 'codex-personal', depth: 1, reason_codes: ['scope-ok'] });
    // A well-formed absent id is a proven miss, not a usage error.
    expect(await cmdFleetSubagent(['result', 'sa-eeeeeeeeeeeeeeee', '--json'])).toBe(0);
    expect(lastJson(log)).toMatchObject({
      op: 'result', id: 'sa-eeeeeeeeeeeeeeee', found: false,
      state: null, result_ref: null, lane: null, depth: null, reason_codes: [] });
  });

  it('reports unavailable when the store read throws — never an invented empty', async () => {
    const log = output();
    expect(await cmdFleetSubagent(['list', '--parent', 'session-1', '--json'], {
      list: async () => { throw new Error('store blew up'); },
    })).toBe(1);
    expect(lastJson(log)).toMatchObject({ status: 'unavailable', op: 'list' });
  });

  it('frames a completed read as one bounded untrusted block', async () => {
    writeRecord(record('sa-ffffffffffffffff', { write_scope: ['docs/**'] }));
    const log = output();
    expect(await cmdFleetSubagent(['list', '--parent', 'session-1', '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED SUBAGENT RECORDS');
    expect(framed).toContain('END UNTRUSTED SUBAGENT RECORDS');
    expect(framed).toContain('sa-ffffffffffffffff');
    // --json carries the same block as `framed` beside the full document.
    expect(await cmdFleetSubagent(['result', 'sa-ffffffffffffffff', '--frame=codex', '--json'])).toBe(0);
    const result = lastJson(log);
    expect(result.op).toBe('result');
    expect(result.framed).toContain('BEGIN UNTRUSTED SUBAGENT RECORDS');
    expect(result.found).toBe(true);
  });

  it('frames nothing for an unavailable read', async () => {
    const log = output();
    expect(await cmdFleetSubagent(['list', '--parent', 'session-1', '--frame', 'claude', '--json'], {
      list: async () => { throw new Error('store blew up'); },
    })).toBe(1);
    const result = lastJson(log);
    expect(result).toMatchObject({ status: 'unavailable' });
    expect(result).not.toHaveProperty('framed');
  });

  it('prints usage on --help and exits 0', async () => {
    const log = output();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await cmdFleetSubagent(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet subagent');
    expect(err).not.toHaveBeenCalled();
  });

  it('rejects malformed argv as usage — never a dropped argument', async () => {
    const log = output();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const argv of [
      [], ['bogus'], ['spawn', '--parent', 'session-1', '--tier', 'fast', '--task', 'x'],
      ['list'], ['list', 'extra'], ['list', '--parent'], ['list', '--parent', ''],
      ['list', '--parent', 'bad id!'], ['list', '--parent', 'a', '--parent', 'b'],
      ['list', '--id', 'sa-aaaaaaaaaaaaaaaa'], ['list', '--root', '/tmp'],
      ['list', '--home', '/tmp'], ['list', '--frame'], ['list', '--frame', 'not-a-cli'],
      ['result'], ['result', 'a', 'b'], ['result', '--parent', 'session-1'],
      ['result', 'bad id!'], ['result', 'sa-AAAAAAAAAAAAAAAA'],
      ['result', 'sa-aaaaaaaaaaaaaaaa', '--frame', 'claude', '--frame', 'codex'],
    ]) {
      expect(await cmdFleetSubagent(argv)).toBe(2);
    }
    // --json answers the standard read-only refusal envelope on stdout.
    expect(await cmdFleetSubagent(['list', '--bogus', '--json'])).toBe(2);
    expect(lastJson(log)).toMatchObject({
      schemaVersion: 1, command: 'subagent', readOnly: true,
      error: { code: 'usage' } });
  });
});
