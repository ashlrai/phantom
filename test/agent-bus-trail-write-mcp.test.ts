/**
 * ashlr_agent_bus_trail_write: the stigmergy trail write verbs over the
 * native MCP surface — the `phm trail claim|beat|release|save|sweep`
 * commands `ashlr_agent_bus_trail` (list/show/resume reads only) never
 * covered, so an MCP-connected agent could see every marker and saved
 * checkpoint but had to shell out to `phm` for the half of the
 * stigmergy loop that makes it a participant.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict per-op argument allowlist that refuses
 * caller roots/dirs/coordRoots/clocks and every malformed field before
 * any store read, the append-class KILL refusal every sibling write
 * shares, the shared secret scrub that redacts the 64-hex fencing token
 * in transit (the claim still lands; the unscrubbed handler result keeps
 * it, exactly the custody `ashlr_agent_bus_claim` documents) — while the
 * writes themselves run against the hermetic ASHLR_HOME exactly as `phm`
 * resolves it: markers land at the derived `<ASHLR_HOME>/stigmergy`
 * store and coordination rows at `<ASHLR_HOME>/fleet`, the same roots
 * `claimTrail`/`beatTrail`/`releaseTrail`/`saveTrailCheckpoint`/
 * `sweepTrail` resolve with no dir/coordRoot override.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; no real ~/.ashlr is touched.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { acquireCoordination } from '../src/core/agents/claim-store.js';
import {
  claimTrail, TrailError,
  type TrailAcquireResult,
} from '../src/core/stigmergy.js';
import {
  parseAgentBusTrailWriteArgs, writeAgentBusTrail,
} from '../src/core/agents/bus-trail-write-mcp.js';
import type { AgentCheckpoint } from '../src/core/agent-checkpoint.js';

const NAME = 'ashlr_agent_bus_trail_write';
const READ_NAME = 'ashlr_agent_bus_trail';
const KEY = 'queue:rq-trail-write';
const WRONG_TOKEN = 'a'.repeat(64);

let home: string;
let trailRoot: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-trail-write-mcp-'));
  // Mirror the claims fixture: ASHLR_HOME relocates the data root while
  // the policy authority (KILL sentinel) and config stay under
  // HOME/.ashlr — here the same directory, exactly as a default install
  // resolves it.
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  trailRoot = join(home, '.ashlr', 'stigmergy');
  fleetRoot = join(home, '.ashlr', 'fleet');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

const write = async (args: Record<string, unknown>) => {
  const result = await callNativeTool(NAME, args);
  // Schema/KILL refusals arrive as plain text, not a JSON payload.
  let page: Record<string, unknown> = {};
  try { page = JSON.parse(result.content[0]!.text) as Record<string, unknown>; } catch { /* refusal text */ }
  return { result, page };
};

const CHECKPOINT: AgentCheckpoint = {
  version: 1,
  goal: 'finish the stalled refactor',
  done: ['mapped the claim overlap rules'],
  next: ['write the regression test', 'land the commit'],
  evidence: ['test/agent-bus-trail-write-mcp.test.ts green'],
  openQuestions: [],
};

/** Claim through the adapter (unscrubbed) so the fencing token survives for the keyed mutations. */
async function claimViaAdapter(key: string, owner: string, extra: Record<string, unknown> = {}) {
  const page = await writeAgentBusTrail({ op: 'claim', claimKey: key, owner, ...extra });
  expect(page['status']).toBe('claimed');
  return page;
}

describe('ashlr_agent_bus_trail_write registration', () => {
  it('is an append-class native tool with the op-keyed write schema', () => {
    expect(nativeToolSafety(NAME)).toBe('append');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: ['op'], additionalProperties: false,
      properties: {
        op: { type: 'string', enum: ['claim', 'beat', 'release', 'save', 'sweep'] },
        claimKey: { type: 'string' },
        owner: { type: 'string' },
        jobId: { type: 'string' },
        leaseMs: { type: 'integer', minimum: 1, maximum: 3600000 },
        note: { type: 'string' },
        worktree: { type: 'string' },
        token: { type: 'string' },
        outcome: { type: 'string', enum: ['released', 'completed'] },
        checkpointFile: { type: 'string' },
        checkpointMaxAgeMs: { type: 'integer', minimum: 1 },
      },
    });
    expect(Object.keys((tool!.inputSchema as { properties: object }).properties).sort())
      .toEqual(['checkpointFile', 'checkpointMaxAgeMs', 'claimKey', 'jobId', 'leaseMs', 'note', 'op', 'outcome', 'owner', 'token', 'worktree']);
  });
});

describe('ashlr_agent_bus_trail_write argument gates', () => {
  it('refuses missing and unknown ops before any store read', async () => {
    for (const args of [{}, { op: 'bogus' }, { op: 'LIST' }, { op: 'list' }, { op: 1 }, { op: null }, { op: ['claim'] }]) {
      const { result } = await write(args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('enforces the per-op key allowlist — every op takes only its own fields', async () => {
    const token = WRONG_TOKEN;
    const bad: Record<string, unknown>[] = [
      // claim takes no token/outcome/checkpointFile/checkpointMaxAgeMs
      { op: 'claim', claimKey: KEY, owner: 'w', token },
      { op: 'claim', claimKey: KEY, owner: 'w', outcome: 'released' },
      { op: 'claim', claimKey: KEY, owner: 'w', checkpointFile: '/tmp/x' },
      { op: 'claim', claimKey: KEY, owner: 'w', checkpointMaxAgeMs: 5 },
      // beat takes no owner/jobId/worktree/outcome/checkpointFile
      { op: 'beat', claimKey: KEY, token, owner: 'w' },
      { op: 'beat', claimKey: KEY, token, worktree: '/tmp' },
      { op: 'beat', claimKey: KEY, token, outcome: 'released' },
      // release takes no note/leaseMs/worktree/checkpointFile
      { op: 'release', claimKey: KEY, token, note: 'x' },
      { op: 'release', claimKey: KEY, token, leaseMs: 1000 },
      // save takes no owner/note/leaseMs/outcome/checkpointMaxAgeMs
      { op: 'save', claimKey: KEY, token, checkpointFile: '/tmp/x', owner: 'w' },
      { op: 'save', claimKey: KEY, token, checkpointFile: '/tmp/x', outcome: 'released' },
      // sweep takes no keyed fields at all
      { op: 'sweep', claimKey: KEY },
      { op: 'sweep', token },
      { op: 'sweep', owner: 'w' },
    ];
    for (const args of bad) {
      const { result } = await write(args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses missing required fields and malformed values before any store read', async () => {
    const bad: Record<string, unknown>[] = [
      { op: 'claim', owner: 'w' },                                  // no claimKey
      { op: 'claim', claimKey: KEY },                               // no owner
      { op: 'claim', claimKey: 'bogus', owner: 'w' },               // bad key grammar
      { op: 'claim', claimKey: 'repo:not-a-repo', owner: 'w' },
      { op: 'claim', claimKey: KEY, owner: 'has space' },
      { op: 'claim', claimKey: KEY, owner: 'w', jobId: '' },
      { op: 'claim', claimKey: KEY, owner: 'w', leaseMs: 0 },
      { op: 'claim', claimKey: KEY, owner: 'w', leaseMs: 3_600_001 },
      { op: 'claim', claimKey: KEY, owner: 'w', leaseMs: 1.5 },
      { op: 'claim', claimKey: KEY, owner: 'w', note: '' },
      { op: 'claim', claimKey: KEY, owner: 'w', note: 'x'.repeat(1025) },
      { op: 'claim', claimKey: KEY, owner: 'w', worktree: 'relative/path' },
      { op: 'claim', claimKey: KEY, owner: 'w', worktree: '/tmp/a\0b' },
      { op: 'beat' }, { op: 'beat', claimKey: KEY },                // no token
      { op: 'beat', claimKey: KEY, token: 'xyz' },                  // bad token shape
      { op: 'beat', claimKey: KEY, token: 'A'.repeat(64) },         // uppercase refused
      { op: 'release', claimKey: KEY, token: WRONG_TOKEN, outcome: 'bogus' },
      { op: 'save', claimKey: KEY, token: WRONG_TOKEN },            // no checkpointFile
      { op: 'save', claimKey: KEY, token: WRONG_TOKEN, checkpointFile: 'relative.json' },
      { op: 'sweep', checkpointMaxAgeMs: 0 },
      { op: 'sweep', checkpointMaxAgeMs: -5 },
      { op: 'sweep', checkpointMaxAgeMs: 1.5 },
      { op: 'sweep', checkpointMaxAgeMs: '7d' },
    ];
    for (const args of bad) {
      const { result } = await write(args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses caller roots, dirs, coordRoots, cwds, clocks and unknown keys', async () => {
    for (const key of ['root', 'dir', 'coordRoot', 'cwd', 'now', 'path', 'home', 'agent', 'extra', 'source']) {
      const { result } = await write({ op: 'sweep', [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
    for (const key of ['dir', 'coordRoot', 'now']) {
      const { result } = await write({ op: 'claim', claimKey: KEY, owner: 'w', [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses every op while the kill switch is engaged — append-class is KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    for (const args of [
      { op: 'claim', claimKey: KEY, owner: 'w' },
      { op: 'beat', claimKey: KEY, token: WRONG_TOKEN },
      { op: 'release', claimKey: KEY, token: WRONG_TOKEN },
      { op: 'save', claimKey: KEY, token: WRONG_TOKEN, checkpointFile: '/tmp/x' },
      { op: 'sweep' },
    ]) {
      const { result } = await write(args);
      expect(result.isError, args.op).toBe(true);
      expect(result.content[0]!.text).toContain('kill switch');
    }
  });
});

describe('ashlr_agent_bus_trail_write claim', () => {
  it('claims a key through the shared marker and coordination stores', async () => {
    const { result, page } = await write({
      op: 'claim', claimKey: KEY, owner: 'agent-a', jobId: 'job-1',
      leaseMs: 120_000, note: 'picked up the diff', worktree: join(home, 'wt'),
    });
    expect(result.isError).not.toBe(true);
    expect(page).toMatchObject({
      op: 'claim', status: 'claimed', schemaVersion: 1,
      snapshotKind: 'local-persisted', authority: 'none',
    });
    // The fencing token is secret-shaped: the shared scrub redacts it in
    // transit while the claim itself already landed — the same custody
    // ashlr_agent_bus_claim documents for its own tokens.
    expect(page['token']).toBe('[REDACTED]');
    const claim = page['claim'] as Record<string, unknown>;
    expect(claim).toMatchObject({ claimKey: KEY, owner: 'agent-a', jobId: 'job-1', status: 'live' });

    // The marker is the same store `phm trail list` and the read tool scan.
    const listed = await callNativeTool(READ_NAME, { op: 'list' });
    const rows = (payload(listed)['claims'] ?? []) as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ claimKey: KEY, owner: 'agent-a', status: 'live' });
  });

  it('reports a trail conflict with the holder and an error flag — never a second claim', async () => {
    await claimViaAdapter(KEY, 'agent-a');
    const { page } = await write({ op: 'claim', claimKey: KEY, owner: 'agent-b' });
    expect(page).toMatchObject({ op: 'claim', status: 'conflict', error: 'conflict' });
    const holder = page['holder'] as Record<string, unknown>;
    expect(holder).toMatchObject({ owner: 'agent-a' });
    expect(page['source']).toBe('trail');
  });

  it('reports a coordination conflict when the shared table already holds the key', async () => {
    const now = Date.now();
    const gate = acquireCoordination({
      root: fleetRoot, origin: 'resource', key: KEY, owner: 'bus-holder',
      leaseMs: 600_000, leaseUntil: now + 600_000, sourceId: 'test:seed', now,
    });
    expect(gate.status).toBe('acquired');
    const { page } = await write({ op: 'claim', claimKey: KEY, owner: 'agent-a' });
    expect(page).toMatchObject({ op: 'claim', status: 'conflict', error: 'conflict' });
    expect(page['source']).toBe('coordination');
    expect((page['holder'] as Record<string, unknown>)['owner']).toBe('bus-holder');
  });
});

describe('ashlr_agent_bus_trail_write keyed mutations', () => {
  it('beats, saves a checkpoint and releases a live claim end to end', async () => {
    const held = await claimViaAdapter(KEY, 'agent-a', { jobId: 'job-9' });

    // beat extends the lease and refreshes the marker's heartbeat.
    const beat = await write({ op: 'beat', claimKey: KEY, token: held['token'], note: 'still here', leaseMs: 300_000 });
    expect(beat.result.isError).not.toBe(true);
    expect(beat.page).toMatchObject({ op: 'beat', status: 'ok' });
    const view = beat.page['claim'] as Record<string, unknown>;
    expect(view).toMatchObject({ claimKey: KEY, owner: 'agent-a', status: 'live', note: 'still here' });
    expect(view['leaseUntil'] as number).toBeGreaterThan(Date.now() + 200_000);

    // save stores the authored checkpoint into the claim's slot.
    const source = join(home, 'handoff.json');
    writeFileSync(source, `${JSON.stringify(CHECKPOINT, null, 2)}\n`);
    const saved = await write({ op: 'save', claimKey: KEY, token: held['token'], checkpointFile: source });
    expect(saved.result.isError).not.toBe(true);
    expect(saved.page).toMatchObject({ op: 'save', status: 'saved' });

    // The read tool's resume op picks the checkpoint back up — the
    // successor path the whole loop exists for.
    const resumed = await callNativeTool(READ_NAME, { op: 'resume', claimKey: KEY });
    const page = payload(resumed);
    expect(page['claim']).toMatchObject({ claimKey: KEY, owner: 'agent-a', status: 'live' });
    expect(page['checkpoint']).toMatchObject({ version: 1, goal: 'finish the stalled refactor' });

    // release settles the claim; the marker evaporates and a second
    // release is an honest refusal, never an invented receipt.
    const released = await write({ op: 'release', claimKey: KEY, token: held['token'], outcome: 'completed' });
    expect(released.page).toMatchObject({ op: 'release', status: 'released', outcome: 'completed', claimKey: KEY });
    expect(released.page['error']).toBeUndefined();
    const gone = await callNativeTool(READ_NAME, { op: 'show', claimKey: KEY });
    expect(payload(gone)['claim']).toBeNull();
    const again = await write({ op: 'release', claimKey: KEY, token: held['token'] });
    expect(again.page).toMatchObject({ op: 'release', status: 'refused', reason: 'unknown-claim', error: 'refused' });
  });

  it('refuses bad tokens, expired claims and unknown keys with the fixed reasons', async () => {
    const held = await claimViaAdapter(KEY, 'agent-a');
    const realToken = held['token'] as string;
    const badToken = realToken.replace(/.$/, realToken.endsWith('0') ? '1' : '0');
    expect(badToken).not.toBe(realToken);
    expect(badToken).toMatch(/^[a-f0-9]{64}$/);

    const wrong = await write({ op: 'beat', claimKey: KEY, token: badToken });
    expect(wrong.page).toMatchObject({ op: 'beat', status: 'refused', reason: 'bad-token', error: 'refused' });

    const unknown = await write({ op: 'beat', claimKey: 'queue:never-claimed', token: WRONG_TOKEN });
    expect(unknown.page).toMatchObject({ op: 'beat', status: 'refused', reason: 'unknown-claim' });

    const badRelease = await write({ op: 'release', claimKey: KEY, token: badToken });
    expect(badRelease.page).toMatchObject({ op: 'release', status: 'refused', reason: 'bad-token' });

    const badSave = await write({ op: 'save', claimKey: KEY, token: badToken, checkpointFile: join(home, 'x.json') });
    expect(badSave.page).toMatchObject({ op: 'save', status: 'refused', reason: 'bad-token' });
  });

  it('refuses a save whose checkpoint source cannot be read — never an invented save', async () => {
    const held = await claimViaAdapter(KEY, 'agent-a');
    const missing = await write({
      op: 'save', claimKey: KEY, token: held['token'],
      checkpointFile: join(home, 'does-not-exist.json'),
    });
    // readAgentCheckpoint wraps the read failure as AgentCheckpointError,
    // which saveTrailCheckpoint maps to invalid — a refused verdict.
    expect(missing.page).toMatchObject({ op: 'save', status: 'refused', reason: 'invalid' });
    const malformed = join(home, 'bad.json');
    writeFileSync(malformed, 'not json {');
    const bad = await write({ op: 'save', claimKey: KEY, token: held['token'], checkpointFile: malformed });
    expect(bad.page).toMatchObject({ op: 'save', status: 'refused', reason: 'invalid' });
  });
});

describe('ashlr_agent_bus_trail_write sweep', () => {
  it('evaporates expired markers and keeps live ones — the `phm trail sweep` gc', async () => {
    // An already-expired marker through the same claim path the CLI uses.
    const expired: TrailAcquireResult = claimTrail({
      claimKey: 'queue:expired-one', owner: 'agent-old', dir: trailRoot,
      now: Date.now() - 3_600_000, leaseMs: 600_000,
    });
    expect(expired.status).toBe('claimed');
    await claimViaAdapter(KEY, 'agent-a');

    const { result, page } = await write({ op: 'sweep' });
    expect(result.isError).not.toBe(true);
    expect(page).toMatchObject({ op: 'sweep', status: 'ok' });
    expect(page['removedClaims'] as number).toBeGreaterThanOrEqual(1);
    expect(page['keptClaims']).toBe(1);

    const listed = await callNativeTool(READ_NAME, { op: 'list' });
    const rows = (payload(listed)['claims'] ?? []) as Record<string, unknown>[];
    expect(rows.map(row => row['claimKey'])).toEqual([KEY]);
  });
});

describe('writeAgentBusTrail deps seams', () => {
  it('maps a throwing verb to unavailable and an invalid TrailError to refused', async () => {
    const down = await writeAgentBusTrail(
      { op: 'claim', claimKey: KEY, owner: 'w' },
      { claim: () => { throw new TrailError('store down', 'io'); } },
    );
    expect(down).toMatchObject({ op: 'claim', status: 'unavailable' });
    expect(down['error']).toBeUndefined();

    const invalid = await writeAgentBusTrail(
      { op: 'claim', claimKey: KEY, owner: 'w' },
      { claim: () => { throw new TrailError('secret-shaped', 'invalid'); } },
    );
    expect(invalid).toMatchObject({ op: 'claim', status: 'refused', reason: 'invalid', error: 'invalid' });

    const unexpected = await writeAgentBusTrail(
      { op: 'sweep' },
      { sweep: () => { throw new Error('boom'); } },
    );
    expect(unexpected).toMatchObject({ op: 'sweep', status: 'unavailable' });
  });
});

describe('parseAgentBusTrailWriteArgs', () => {
  it('accepts exactly the contract keys per op', () => {
    expect(parseAgentBusTrailWriteArgs({ op: 'claim', claimKey: KEY, owner: 'w' }))
      .toEqual({ op: 'claim', claimKey: KEY, owner: 'w' });
    expect(parseAgentBusTrailWriteArgs({ op: 'claim', claimKey: KEY, owner: 'w', jobId: 'j', leaseMs: 1000, note: 'n', worktree: '/tmp/w' }))
      .toEqual({ op: 'claim', claimKey: KEY, owner: 'w', jobId: 'j', leaseMs: 1000, note: 'n', worktree: '/tmp/w' });
    expect(parseAgentBusTrailWriteArgs({ op: 'beat', claimKey: KEY, token: WRONG_TOKEN, note: 'n', leaseMs: 5 }))
      .toEqual({ op: 'beat', claimKey: KEY, token: WRONG_TOKEN, note: 'n', leaseMs: 5 });
    expect(parseAgentBusTrailWriteArgs({ op: 'release', claimKey: KEY, token: WRONG_TOKEN, outcome: 'completed' }))
      .toEqual({ op: 'release', claimKey: KEY, token: WRONG_TOKEN, outcome: 'completed' });
    expect(parseAgentBusTrailWriteArgs({ op: 'save', claimKey: KEY, token: WRONG_TOKEN, checkpointFile: '/tmp/c.json', worktree: '/tmp/w' }))
      .toEqual({ op: 'save', claimKey: KEY, token: WRONG_TOKEN, checkpointFile: '/tmp/c.json', worktree: '/tmp/w' });
    expect(parseAgentBusTrailWriteArgs({ op: 'sweep' })).toEqual({ op: 'sweep' });
    expect(parseAgentBusTrailWriteArgs({ op: 'sweep', checkpointMaxAgeMs: 1000 })).toEqual({ op: 'sweep', checkpointMaxAgeMs: 1000 });
  });

  it('refuses cross-op keys, missing required fields, bad values and non-objects', () => {
    expect(parseAgentBusTrailWriteArgs(null as unknown as Record<string, unknown>)).toBeNull();
    expect(parseAgentBusTrailWriteArgs([] as unknown as Record<string, unknown>)).toBeNull();
    expect(parseAgentBusTrailWriteArgs({})).toBeNull();
    expect(parseAgentBusTrailWriteArgs({ op: 'bogus' })).toBeNull();
    expect(parseAgentBusTrailWriteArgs({ op: 'claim', claimKey: KEY })).toBeNull();          // no owner
    expect(parseAgentBusTrailWriteArgs({ op: 'claim', owner: 'w' })).toBeNull();             // no claimKey
    expect(parseAgentBusTrailWriteArgs({ op: 'claim', claimKey: 'bogus', owner: 'w' })).toBeNull();
    expect(parseAgentBusTrailWriteArgs({ op: 'claim', claimKey: KEY, owner: 'w', token: WRONG_TOKEN })).toBeNull();
    expect(parseAgentBusTrailWriteArgs({ op: 'beat', claimKey: KEY })).toBeNull();           // no token
    expect(parseAgentBusTrailWriteArgs({ op: 'beat', claimKey: KEY, token: 'short' })).toBeNull();
    expect(parseAgentBusTrailWriteArgs({ op: 'release', claimKey: KEY, token: WRONG_TOKEN, outcome: 'bogus' })).toBeNull();
    expect(parseAgentBusTrailWriteArgs({ op: 'save', claimKey: KEY, token: WRONG_TOKEN, checkpointFile: 'rel.json' })).toBeNull();
    expect(parseAgentBusTrailWriteArgs({ op: 'save', claimKey: KEY, token: WRONG_TOKEN })).toBeNull();
    expect(parseAgentBusTrailWriteArgs({ op: 'sweep', claimKey: KEY })).toBeNull();
    expect(parseAgentBusTrailWriteArgs({ op: 'claim', claimKey: KEY, owner: 'w', dir: '/tmp' })).toBeNull();
    expect(parseAgentBusTrailWriteArgs({ op: 'claim', claimKey: KEY, owner: 'w', now: 1 })).toBeNull();
    expect(parseAgentBusTrailWriteArgs({ op: 'sweep', checkpointMaxAgeMs: 0 })).toBeNull();
  });
});
