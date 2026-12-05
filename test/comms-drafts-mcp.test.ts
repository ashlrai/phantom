/**
 * ashlr_comms_drafts: the cos drafts-store read over the native MCP
 * surface — the same `readCommsDrafts` projection `phm drafts list
 * [--status ...] --json`, `phm drafts show` and the isolated fleet
 * server's `fleet_drafts` serve (through the
 * `src/mcp/fleet-drafts.ts` shim re-exporting the shared
 * `src/core/comms/drafts-mcp.ts` adapter): every outbound email draft's
 * decision state (pending, approved, rejected) with metadata-only rows —
 * never the body, matching the CLI list contract — plus honest
 * `total`/`matched` counts from one read. `ashlr_comms_agent_drafts`
 * covers the comms-agent reply store, not this one;
 * `ashlr_comms_inbox`'s drafts source flattens only pending drafts into
 * ranked items and `ashlr_comms_agent_status` reports only the pending
 * count; none answers "which outbound drafts exist, what is each one's
 * decision state and when was it decided".
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the argument rules that refuse caller roots, paths, cwd, runs dirs
 * and every other key before any store read, the read-class KILL
 * exemption and the shared secret scrub every native result passes —
 * while the read itself runs against the hermetic HOME exactly as `phm`
 * resolves it: the drafts store under `<home>/.ashlr-runs/drafts`,
 * created and decided through the same `createDraft`/`approveDraft`/
 * `rejectDraft` the CLI uses.
 *
 * Hermetic: HOME/ASHLR_HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; fixtures are written through the real durable store.
 * No real ~/.ashlr or ~/.ashlr-runs is touched.
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  handleCommsDraftsTool, parseCommsDraftsArgs, readCommsDrafts,
} from '../src/core/comms/drafts-mcp.js';
import {
  parseFleetDraftsArgs, readFleetDrafts,
} from '../src/mcp/fleet-drafts.js';
import { approveDraft, createDraft, rejectDraft, type Draft } from '../src/core/cos/drafts.js';

const TOOL_NAME = 'ashlr_comms_drafts';
const ID = 'd-0123456789abcdef';

let home: string;
let runsDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-drafts-mcp-'));
  runsDir = join(home, '.ashlr-runs');
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

const draft = (over: Partial<Draft> = {}): Draft => ({
  id: ID, status: 'pending', channel: 'email',
  to: 'someone@example.invalid', subject: 'Subject', body: 'Body text',
  source: 'outbox-1.eml', digest: 'a'.repeat(64),
  createdAt: '2026-11-01T00:00:00.000Z', ...over,
});

describe('ashlr_comms_drafts registration', () => {
  it('is a read-class native tool taking only the optional status and id filters', () => {
    expect(nativeToolSafety(TOOL_NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === TOOL_NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['pending', 'approved', 'rejected'], description: expect.any(String) },
        id: { type: 'string', pattern: '^d-[0-9a-f]{16}$', description: expect.any(String) },
      },
      additionalProperties: false,
    });
  });
});

describe('adapter argument parsing', () => {
  it('accepts an empty object and each optional filter on both surfaces identically', () => {
    for (const args of [
      {}, { status: 'pending' }, { status: 'approved' }, { status: 'rejected' },
      { id: ID }, { status: 'pending', id: ID },
    ]) {
      expect(parseCommsDraftsArgs(args)).toEqual(args);
      expect(parseFleetDraftsArgs(args)).toEqual(args);
    }
  });

  it('rejects unknown keys, caller roots and malformed values before any read on both surfaces', () => {
    for (const bad of [
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { home: '/tmp' },
      { runsDir: '/tmp/x' }, { dir: '/tmp/x' }, { limit: 1 }, { json: true },
      { apply: true }, { approve: true }, { reject: true }, { send: true },
      { status: 'sent' }, { status: 'all' }, { status: 1 }, { status: null }, { status: true },
      { id: 'x' }, { id: 'd-0123' }, { id: 'd-0123456789abcde' }, { id: 'd-0123456789abcdef0' },
      { id: 'D-0123456789ABCDEF' }, { id: 'd-0123456789abcdeg' }, { id: 42 }, { id: null },
      { status: 'pending', extra: 1 },
    ]) {
      expect(parseCommsDraftsArgs(bad)).toBeNull();
      expect(parseFleetDraftsArgs(bad)).toBeNull();
    }
  });
});

describe('adapter readers', () => {
  it('spreads the store read beside the envelope metadata, rows without body', async () => {
    const list = async () => [
      draft(),
      draft({ id: 'd-fedcba9876543210', status: 'approved', decidedAt: '2026-11-02T00:00:00.000Z' }),
    ];
    const deps = { list, now: () => new Date('2026-11-03T00:00:00.000Z') };
    const comms = await readCommsDrafts({}, deps);
    const fleet = await readFleetDrafts({}, deps);
    for (const result of [comms, fleet]) {
      expect(result).toMatchObject({
        schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
        status: 'ok', total: 2, matched: 2,
        generatedAt: '2026-11-03T00:00:00.000Z',
      });
      if (result.status !== 'ok') throw new Error('drafts read reported unavailable');
      expect(result.drafts).toHaveLength(2);
      for (const row of result.drafts) {
        expect(row).not.toHaveProperty('body');
        expect(row.digest).toBe(`sha256:${'a'.repeat(24)}`);
      }
      expect(result.drafts[1]).toMatchObject({ id: 'd-fedcba9876543210', status: 'approved', decidedAt: '2026-11-02T00:00:00.000Z' });
    }
  });

  it('filters by status and id conjunctively with honest counts on both surfaces', async () => {
    const rows = [
      draft(),
      draft({ id: 'd-1111111111111111', status: 'approved' }),
      draft({ id: 'd-2222222222222222', status: 'rejected' }),
    ];
    const list = async () => rows;
    const deps = { list };
    for (const read of [readCommsDrafts, readFleetDrafts]) {
      const pending = await read({ status: 'pending' }, deps);
      expect(pending).toMatchObject({ status: 'ok', total: 3, matched: 1 });
      if (pending.status === 'ok') expect(pending.drafts.map(d => d.id)).toEqual([ID]);
      const one = await read({ id: 'd-2222222222222222' }, deps);
      expect(one).toMatchObject({ status: 'ok', total: 3, matched: 1 });
      if (one.status === 'ok') expect(one.drafts[0]).toMatchObject({ status: 'rejected' });
      const both = await read({ status: 'approved', id: 'd-2222222222222222' }, deps);
      expect(both).toMatchObject({ status: 'ok', total: 3, matched: 0, drafts: [] });
      const none = await read({ id: 'd-ffffffffffffffff' }, deps);
      expect(none).toMatchObject({ status: 'ok', total: 3, matched: 0, drafts: [] });
    }
  });

  it('reads a real store: pending, approved and rejected drafts with decidedAt', async () => {
    const make = (n: number) => createDraft(
      { to: `someone${n}@example.invalid`, subject: `Subject ${n}`, body: `Body ${n}`, source: `outbox-${n}.eml` },
      runsDir, () => new Date(Date.UTC(2026, 10, n)),
    );
    const a = await make(1);
    const b = await make(2);
    const c = await make(3);
    await approveDraft(a.id, { runsDir, now: () => new Date(Date.UTC(2026, 10, 4)) });
    await rejectDraft(b.id, { runsDir, now: () => new Date(Date.UTC(2026, 10, 5)) });

    const all = await readCommsDrafts({}, { runsDir });
    expect(all).toMatchObject({ status: 'ok', total: 3, matched: 3 });
    if (all.status !== 'ok') throw new Error('drafts read reported unavailable');
    const byId = new Map(all.drafts.map(d => [d.id, d]));
    expect(byId.get(a.id)).toMatchObject({ status: 'approved', decidedAt: '2026-11-04T00:00:00.000Z' });
    expect(byId.get(b.id)).toMatchObject({ status: 'rejected', decidedAt: '2026-11-05T00:00:00.000Z' });
    expect(byId.get(c.id)).toMatchObject({ status: 'pending' });
    expect(byId.get(c.id)).not.toHaveProperty('decidedAt');
    for (const row of all.drafts) expect(row).not.toHaveProperty('body');
    // Digests are the sha256:-labeled 96-bit prefix so the content binding survives every wire scrubber.
    for (const row of all.drafts) expect(row.digest).toMatch(/^sha256:[0-9a-f]{24}$/);

    const pending = await readCommsDrafts({ status: 'pending' }, { runsDir });
    expect(pending).toMatchObject({ status: 'ok', total: 3, matched: 1 });
    if (pending.status === 'ok') expect(pending.drafts[0]!.id).toBe(c.id);
    const shown = await readCommsDrafts({ id: c.id }, { runsDir });
    expect(shown).toMatchObject({ status: 'ok', total: 3, matched: 1 });
  });

  it('keeps verified records only when the store carries damaged lines', async () => {
    await createDraft(
      { to: 'someone@example.invalid', subject: 'Subject', body: 'Body', source: 'outbox-1.eml' },
      runsDir, () => new Date(Date.UTC(2026, 10, 1)),
    );
    const file = join(runsDir, 'drafts', 'drafts.jsonl');
    appendFileSync(file, 'not-json\n');
    appendFileSync(file, `${JSON.stringify(draft({ digest: 'b'.repeat(64) }))}\n`); // digest mismatch: dropped
    const result = await readCommsDrafts({}, { runsDir });
    expect(result).toMatchObject({ status: 'ok', total: 1, matched: 1 });
  });

  it('reports a verified-empty read for an absent store', async () => {
    const result = await readCommsDrafts({}, { runsDir: join(home, 'absent') });
    expect(result).toMatchObject({ status: 'ok', total: 0, matched: 0, drafts: [] });
  });

  it('fails closed on reader failures without returning raw exceptions', async () => {
    const report = await readCommsDrafts({}, {
      list: () => Promise.reject(new Error('fake private exception /secret/path')),
    });
    expect(report).toMatchObject({ status: 'unavailable', reason: 'drafts-store-unreadable' });
    expect(JSON.stringify(report)).not.toContain('fake private exception');
    expect(JSON.stringify(report)).not.toContain('/secret/path');
  });
});

describe('ashlr_comms_drafts argument gates', () => {
  it('refuses malformed arguments and every foreign key before any store read', async () => {
    for (const args of [
      { status: 'bogus' }, { status: 'sent' }, { status: 1 }, { status: null },
      { id: 'not-an-id' }, { id: 'd-0123' }, { id: 'D-0123456789ABCDEF' }, { id: 42 }, { id: null },
      { status: 'pending', extra: 1 },
      { status: 'pending', root: '/tmp/fake-root' }, { id: ID, path: '/tmp/x' }, { cwd: '/tmp' },
      { runsDir: '/tmp' }, { home: '/tmp' }, { dir: '/tmp' }, { limit: 5 }, { approve: true },
      { send: true }, { apply: true },
    ]) {
      const result = await callNativeTool(TOOL_NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    const made = await createDraft(
      { to: 'someone@example.invalid', subject: 'Subject', body: 'Body', source: 'outbox-1.eml' },
      runsDir, () => new Date(Date.UTC(2026, 10, 1)),
    );
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(TOOL_NAME, { id: made.id });
    expect(result.isError).not.toBe(true);
    expect(payload(result)).toMatchObject({ status: 'ok', total: 1, matched: 1 });
  });
});

describe('ashlr_comms_drafts read', () => {
  it('answers an honest verified-empty read when no store exists', async () => {
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'ok', total: 0, matched: 0, drafts: [],
    });
  });

  it('serves a real store through the server-owned runs root: metadata rows, digest labeled, body never leaves', async () => {
    const a = await createDraft(
      { to: 'client@example.invalid', subject: 'Quarterly hello', body: 'Body text', source: 'outbox-1.eml' },
      runsDir, () => new Date(Date.UTC(2026, 10, 1)),
    );
    const b = await createDraft(
      { to: 'other@example.invalid', subject: 'Second', body: 'More text', source: 'outbox-2.eml' },
      runsDir, () => new Date(Date.UTC(2026, 10, 2)),
    );
    await approveDraft(a.id, { runsDir, digest: a.digest.slice(0, 12), now: () => new Date(Date.UTC(2026, 10, 3)) });

    const all = payload(await callNativeTool(TOOL_NAME, {}));
    expect(all).toMatchObject({ status: 'ok', total: 2, matched: 2 });
    const rows = all.drafts as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    const approved = rows.find(row => row.id === a.id)!;
    const pending = rows.find(row => row.id === b.id)!;
    expect(approved).toMatchObject({ status: 'approved', channel: 'email', subject: 'Quarterly hello', decidedAt: '2026-11-03T00:00:00.000Z' });
    expect(pending).toMatchObject({ status: 'pending', subject: 'Second' });
    expect(pending).not.toHaveProperty('decidedAt');
    for (const row of rows) {
      expect(row).not.toHaveProperty('body');
      expect(row.digest).toBe(`sha256:${(row.id === a.id ? a.digest : b.digest).slice(0, 24)}`);
      // The native secret scrub leaves addresses readable — the same
      // posture ashlr_comms_agent_drafts and ashlr_comms_agent_inbox keep.
      expect(String(row.to)).toContain('@example.invalid');
    }

    const filtered = payload(await callNativeTool(TOOL_NAME, { status: 'pending' }));
    expect(filtered).toMatchObject({ status: 'ok', total: 2, matched: 1 });
    expect((filtered.drafts as Array<Record<string, unknown>>)[0]!.id).toBe(b.id);

    const one = payload(await callNativeTool(TOOL_NAME, { id: a.id, status: 'approved' }));
    expect(one).toMatchObject({ status: 'ok', total: 2, matched: 1 });
    expect((one.drafts as Array<Record<string, unknown>>)[0]).toMatchObject({ id: a.id, status: 'approved' });

    const miss = payload(await callNativeTool(TOOL_NAME, { id: a.id, status: 'rejected' }));
    expect(miss).toMatchObject({ status: 'ok', total: 2, matched: 0, drafts: [] });
  });
});

describe('handler', () => {
  it('returns the invalid refusal for malformed arguments and the read for well-formed ones', async () => {
    // Empty args are valid — both filters are optional — so the handler
    // runs the read against the hermetic runs root and answers ok.
    await expect(handleCommsDraftsTool({})).resolves.toMatchObject({ status: 'ok', total: 0, matched: 0 });
    await expect(handleCommsDraftsTool({ status: 'bogus' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsDraftsTool({ id: 'not-an-id' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsDraftsTool({ status: 'pending', root: '/tmp' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsDraftsTool({ runsDir: '/tmp' })).resolves.toEqual({ error: 'invalid' });
  });
});
