/**
 * ashlr_comms_requests: the comms request ledger's full-history read over
 * the native MCP surface — the same `readCommsRequestsView` projection
 * `phm comms requests` and the isolated fleet server's
 * `fleet_comms_requests` serve (through the
 * `src/mcp/fleet-comms-requests.ts` shim re-exporting the shared
 * `src/core/comms/requests-mcp.ts` adapter): every lifecycle state
 * (pending, sent, answered, expired) and type (question, approval,
 * report) lists newest createdAt first under the CLI's own filter rules,
 * where `ashlr_comms`'s request-queue counts roll the ledger up to
 * pending/outstanding numbers, `ashlr_comms_inbox`'s requests source
 * lists only the pending/sent questions and approvals still owed an
 * answer and `ashlr_comms_diagnose` folds the ledger into fixed-code
 * verdicts — none answers "was a request answered, expired or reported,
 * and with what" across the answered, expired and report rows.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the argument rules that refuse caller roots, paths, cwd, runs dirs
 * and every other key before any store read, the read-class KILL
 * exemption and the shared secret scrub every native result passes —
 * while the read itself runs against the hermetic HOME exactly as `phm`
 * resolves it: the requests store under `<home>/.ashlr/comms`, seeded
 * as the same newline-delimited JSON `postRequest` appends.
 *
 * Hermetic: HOME/ASHLR_HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; fixtures are written through the real durable store.
 * No real ~/.ashlr or ~/.ashlr-runs is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  COMMS_REQUEST_STATUSES, COMMS_REQUEST_TYPES,
  COMMS_REQUESTS_LIMIT_DEFAULT, COMMS_REQUESTS_LIMIT_MAX,
  handleCommsRequestsTool, parseCommsRequestsArgs, readCommsRequestsLedger,
} from '../src/core/comms/requests-mcp.js';
import {
  FLEET_COMMS_REQUEST_STATUSES, FLEET_COMMS_REQUEST_TYPES,
  FLEET_COMMS_REQUESTS_LIMIT_DEFAULT, FLEET_COMMS_REQUESTS_LIMIT_MAX,
  parseFleetCommsRequestsArgs, readFleetCommsRequests,
} from '../src/mcp/fleet-comms-requests.js';
import {
  readCommsRequestsView, type CommsRequest, type CommsRequestsQuery, type CommsRequestsView,
} from '../src/core/comms/requests.js';

const TOOL_NAME = 'ashlr_comms_requests';
const NOW = Date.parse('2026-11-07T12:00:00.000Z');

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-requests-mcp-'));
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

const iso = (ms: number): string => new Date(ms).toISOString();

/** Seed the requests store exactly as `postRequest` leaves it — one JSON object per line under `<home>/.ashlr/comms`. */
function seed(records: Array<Partial<CommsRequest> & Pick<CommsRequest, 'id' | 'status'>>): void {
  const dir = join(home, '.ashlr', 'comms');
  mkdirSync(dir, { recursive: true });
  const lines = records.map((r) =>
    JSON.stringify({
      kind: 'test-kind',
      type: 'question',
      text: `text ${r.id}`,
      options: ['yes', 'no'],
      createdAt: iso(NOW),
      ...r,
    }),
  );
  writeFileSync(join(dir, 'requests.jsonl'), lines.join('\n') + '\n', 'utf8');
}

const request = (over: Partial<CommsRequest> = {}): CommsRequest => ({
  id: 'req-abc-123', kind: 'merge-gate', type: 'approval',
  text: 'Merge the release PR?', options: ['yes', 'no'],
  status: 'answered', answerIndex: 0, answerText: 'yes',
  createdAt: '2026-01-01T00:00:00.000Z', sentAt: '2026-01-01T00:01:00.000Z',
  answeredAt: '2026-01-01T00:05:00.000Z',
  ...over,
});

const view = (over: Partial<CommsRequestsView> = {}): CommsRequestsView => ({
  status: 'available', requests: [request()], matched: 1, limit: 50, ...over,
});

describe('ashlr_comms_requests registration', () => {
  it('is a read-class native tool taking only the optional ledger filters', () => {
    expect(nativeToolSafety(TOOL_NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === TOOL_NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50, description: expect.any(String) },
        status: {
          type: 'array', minItems: 1, maxItems: 4, uniqueItems: true,
          items: { type: 'string', enum: ['pending', 'sent', 'answered', 'expired'] },
          description: expect.any(String),
        },
        type: {
          type: 'array', minItems: 1, maxItems: 3, uniqueItems: true,
          items: { type: 'string', enum: ['question', 'approval', 'report'] },
          description: expect.any(String),
        },
        kind: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$', description: expect.any(String) },
        id: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$', description: expect.any(String) },
        since: { type: 'string', description: expect.any(String) },
        before: { type: 'string', description: expect.any(String) },
        contains: { type: 'string', minLength: 1, maxLength: 512, description: expect.any(String) },
      },
      additionalProperties: false,
    });
  });
});

describe('adapter argument parsing [comms-requests-mcp]', () => {
  it('defaults the page bound and accepts an empty argument set on both surfaces identically', () => {
    for (const args of [{}, { limit: 1 }, { limit: 200 }]) {
      expect(parseCommsRequestsArgs(args)).toEqual(parseFleetCommsRequestsArgs(args));
    }
    expect(parseCommsRequestsArgs({})).toEqual({ limit: COMMS_REQUESTS_LIMIT_DEFAULT });
    expect(COMMS_REQUESTS_LIMIT_DEFAULT).toBe(FLEET_COMMS_REQUESTS_LIMIT_DEFAULT);
    expect(COMMS_REQUESTS_LIMIT_DEFAULT).toBe(50);
    expect(COMMS_REQUESTS_LIMIT_MAX).toBe(FLEET_COMMS_REQUESTS_LIMIT_MAX);
    expect(COMMS_REQUESTS_LIMIT_MAX).toBe(200);
    expect([...COMMS_REQUEST_STATUSES]).toEqual([...FLEET_COMMS_REQUEST_STATUSES]);
    expect([...COMMS_REQUEST_TYPES]).toEqual([...FLEET_COMMS_REQUEST_TYPES]);
  });

  it('accepts the limit bounds and rejects the rest on both surfaces', () => {
    for (const bad of [{ limit: 0 }, { limit: 201 }, { limit: 2.5 }, { limit: '5' }, { limit: null }, { limit: -1 }]) {
      expect(parseCommsRequestsArgs(bad)).toBeNull();
      expect(parseFleetCommsRequestsArgs(bad)).toBeNull();
    }
  });

  it('maps the status/type sets and every scalar filter onto the view query identically', () => {
    const args = {
      limit: 10, status: ['sent', 'answered'], type: ['question', 'report'],
      kind: 'merge-gate', id: 'req-abc-123',
      since: '1700000000000', before: '1800000000000', contains: '  Merge   the PR ',
    };
    const parsed = parseCommsRequestsArgs(args);
    expect(parsed).toEqual({
      limit: 10,
      query: {
        status: ['sent', 'answered'], type: ['question', 'report'],
        kind: 'merge-gate', id: 'req-abc-123',
        sinceMs: 1700000000000, beforeMs: 1800000000000, contains: '  Merge   the PR ',
      },
    });
    expect(parsed).toEqual(parseFleetCommsRequestsArgs(args));
  });

  it('collapses duplicate set members like the CLI repeatable flags', () => {
    expect(parseCommsRequestsArgs({ status: ['sent', 'sent', 'answered'] }))
      .toMatchObject({ query: { status: ['sent', 'answered'] } });
    expect(parseCommsRequestsArgs({ status: ['sent', 'sent', 'answered'] }))
      .toEqual(parseFleetCommsRequestsArgs({ status: ['sent', 'sent', 'answered'] }));
  });

  it('rejects unknown keys, caller roots and malformed filter values before any read on both surfaces', () => {
    for (const bad of [
      { extra: 1 }, { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { runsDir: '/tmp' }, { home: '/tmp' },
      { now: '2026-01-01' }, { watch: true }, { frame: 'claude' }, { agent: 'worker' }, { after: 0 },
      { status: 'sent' }, { status: [] }, { status: ['bogus'] }, { status: ['sent', 'bogus'] }, { status: [5] },
      { status: ['pending', 'sent', 'answered', 'expired', 'pending'] },
      { type: 'question' }, { type: [] }, { type: ['bogus'] }, { type: [5] },
      { kind: 'has space' }, { kind: '' }, { kind: 5 }, { kind: 'x'.repeat(129) },
      { id: 'has space' }, { id: '' }, { id: 5 }, { id: 'x'.repeat(129) },
      { since: 'never' }, { since: 5 }, { since: '' }, { since: '1960-01-01T00:00:00.000Z' },
      { before: 'never' }, { before: 5 }, { before: '' }, { before: '1960-01-01T00:00:00.000Z' },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 42 },
    ]) {
      expect(parseCommsRequestsArgs(bad)).toBeNull();
      expect(parseFleetCommsRequestsArgs(bad)).toBeNull();
    }
  });
});

describe('adapter readers', () => {
  it('runs the shared view read with the parsed query and reports the envelope identically on both surfaces', async () => {
    const seen: Array<{ query: CommsRequestsQuery | undefined; limit: number }> = [];
    const read: typeof readCommsRequestsView = (query, limit) => {
      seen.push({ query, limit });
      return view({ matched: 3, requests: [request(), request({ id: 'req-def-456' })], limit });
    };
    const args = parseCommsRequestsArgs({ status: ['answered'], kind: 'merge-gate', limit: 10 })!;
    const comms = await readCommsRequestsLedger(args, { read });
    const fleet = await readFleetCommsRequests(parseFleetCommsRequestsArgs({ status: ['answered'], kind: 'merge-gate', limit: 10 })!, { read });
    expect(seen).toEqual([
      { query: { status: ['answered'], kind: 'merge-gate' }, limit: 10 },
      { query: { status: ['answered'], kind: 'merge-gate' }, limit: 10 },
    ]);
    for (const result of [comms, fleet]) {
      expect(result).toMatchObject({
        schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
        status: 'available', matched: 3, limit: 10,
      });
      expect(result.requests).toHaveLength(2);
      expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }
  });

  it('passes an absent query through as the unfiltered ledger read', async () => {
    const seen: Array<{ query: CommsRequestsQuery | undefined; limit: number }> = [];
    const read: typeof readCommsRequestsView = (query, limit) => {
      seen.push({ query, limit });
      return view();
    };
    await readCommsRequestsLedger(parseCommsRequestsArgs({})!, { read });
    expect(seen).toEqual([{ query: undefined, limit: 50 }]);
  });

  it('passes a missing store through as verified-empty and an unreadable one as unavailable', async () => {
    const missing: typeof readCommsRequestsView = () => view({ status: 'missing', requests: [], matched: 0 });
    expect(await readCommsRequestsLedger(parseCommsRequestsArgs({})!, { read: missing }))
      .toMatchObject({ status: 'missing', matched: 0, requests: [] });
    const unavailable: typeof readCommsRequestsView = () => view({ status: 'unavailable', requests: [], matched: null });
    expect(await readCommsRequestsLedger(parseCommsRequestsArgs({})!, { read: unavailable }))
      .toMatchObject({ status: 'unavailable', matched: null, requests: [] });
  });

  it('passes the windowed and skipped coverage flags through untouched', async () => {
    const read: typeof readCommsRequestsView = () => view({ matched: 2, windowed: true, skipped: 3 });
    const result = await readCommsRequestsLedger(parseCommsRequestsArgs({})!, { read });
    expect(result).toMatchObject({ status: 'available', matched: 2, windowed: true, skipped: 3 });
  });
});

describe('ashlr_comms_requests argument gates', () => {
  it('refuses malformed arguments and every foreign key before any store read', async () => {
    for (const args of [
      { root: '/tmp/fake-root' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { runsDir: '/tmp' },
      { limit: 0 }, { limit: 201 }, { limit: '5' }, { limit: null },
      { status: 'sent' }, { status: [] }, { status: ['bogus'] }, { type: 'question' }, { type: [] },
      { kind: 'has space' }, { id: 'has space' }, { since: 'never' }, { before: 'never' },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) },
      { extra: 1 }, { watch: true }, { frame: 'claude' },
    ]) {
      const result = await callNativeTool(TOOL_NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    seed([{ id: 'req-live', status: 'pending' }]);
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(TOOL_NAME, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)).toMatchObject({ status: 'available', matched: 1 });
  });
});

describe('ashlr_comms_requests read', () => {
  it('answers an honest verified-empty read when no store exists', async () => {
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'missing', matched: 0, requests: [],
    });
  });

  it('serves a real store through the server-owned home: every lifecycle state, newest createdAt first', async () => {
    seed([
      { id: 'req-old', status: 'answered', type: 'approval', kind: 'merge-gate', createdAt: iso(NOW - 4000),
        answerIndex: 0, answerText: 'ship it', answeredAt: iso(NOW - 3000) },
      { id: 'req-new', status: 'sent', type: 'question', kind: 'test-question', createdAt: iso(NOW - 1000), sentAt: iso(NOW - 900) },
      { id: 'req-mid', status: 'expired', type: 'report', kind: 'fleet-digest', createdAt: iso(NOW - 2000),
        expiredAt: iso(NOW - 1500), expiredReason: 'ttl', options: [] },
      { id: 'req-pending', status: 'pending', type: 'question', createdAt: iso(NOW - 500) },
    ]);
    const all = payload(await callNativeTool(TOOL_NAME, {}));
    expect(all).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'available', matched: 4, limit: 50,
    });
    const rows = all.requests as Array<Record<string, unknown>>;
    expect(rows.map(r => r.id)).toEqual(['req-pending', 'req-new', 'req-mid', 'req-old']);
    expect(rows.at(-1)).toMatchObject({ answerText: 'ship it', status: 'answered' });
    expect(rows[2]).toMatchObject({ type: 'report', status: 'expired' });

    const filtered = payload(await callNativeTool(TOOL_NAME, { status: ['answered', 'expired'], type: ['report'] }));
    expect(filtered).toMatchObject({ status: 'available', matched: 1 });
    expect((filtered.requests as Array<Record<string, unknown>>)[0]!.id).toBe('req-mid');

    const byKind = payload(await callNativeTool(TOOL_NAME, { kind: 'merge-gate' }));
    expect(byKind).toMatchObject({ status: 'available', matched: 1 });
    expect((byKind.requests as Array<Record<string, unknown>>)[0]!.id).toBe('req-old');

    const one = payload(await callNativeTool(TOOL_NAME, { id: 'req-new', status: ['sent'] }));
    expect(one).toMatchObject({ status: 'available', matched: 1 });
    expect((one.requests as Array<Record<string, unknown>>)[0]).toMatchObject({ id: 'req-new', status: 'sent' });

    const windowed = payload(await callNativeTool(TOOL_NAME, { since: String(NOW - 2500), before: String(NOW - 750) }));
    expect(windowed).toMatchObject({ status: 'available', matched: 2 });
    expect((windowed.requests as Array<Record<string, unknown>>).map(r => r.id)).toEqual(['req-new', 'req-mid']);

    const capped = payload(await callNativeTool(TOOL_NAME, { limit: 2 }));
    expect(capped).toMatchObject({ status: 'available', matched: 4, limit: 2 });
    expect((capped.requests as Array<Record<string, unknown>>)).toHaveLength(2);
  });

  it('reports an unreadable store as unavailable — never an empty list passed off as fact', async () => {
    // A directory where the JSONL file belongs: lstat succeeds, the read fails.
    mkdirSync(join(home, '.ashlr', 'comms', 'requests.jsonl'), { recursive: true });
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page).toMatchObject({ status: 'unavailable', matched: null, requests: [] });
  });
});

describe('handler [comms-requests-mcp]', () => {
  it('returns the invalid refusal for malformed arguments and the read for well-formed ones', async () => {
    await expect(handleCommsRequestsTool({})).resolves.toMatchObject({ status: 'missing', matched: 0 });
    await expect(handleCommsRequestsTool({ status: 'bogus' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsRequestsTool({ status: 'sent' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsRequestsTool({ kind: 'has space' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsRequestsTool({ since: 'never' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsRequestsTool({ status: ['sent'], root: '/tmp' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsRequestsTool({ runsDir: '/tmp' })).resolves.toEqual({ error: 'invalid' });
  });
});
