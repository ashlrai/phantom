/**
 * `ashlr fleet drafts list` — the fleet-CLI spelling of the cos drafts-store
 * read (`readCommsDrafts`), the same projection the isolated fleet server's
 * `fleet_drafts` and the native `ashlr_comms_drafts` MCP tools serve over the
 * `listDrafts` read `phm drafts list` prints, so the surfaces can never
 * disagree. `list` is the only verb: `show`, `approve` and `reject` stay on
 * `phm drafts` — show carries the body the list contract never returns and
 * approve/reject are owner writes.
 *
 * Hermetic: injected reads and crafted draft stores under temp runs dirs —
 * never the real home or ~/.ashlr-runs.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleet } from '../src/cli/fleet-entry.js';
import { cmdFleetDrafts, type FleetDraftsDeps } from '../src/cli/fleet-drafts.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { approveDraft, createDraft, rejectDraft } from '../src/core/cos/drafts.js';
import {
  readCommsDrafts,
  type CommsDraftsArgs, type CommsDraftsDeps, type CommsDraftsResult,
} from '../src/core/comms/drafts-mcp.js';

const NOW = new Date('2026-12-13T12:00:00.000Z');
const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
});

const okResult = (over: Record<string, unknown> = {}): CommsDraftsResult => ({
  schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
  generatedAt: NOW.toISOString(), status: 'ok', total: 1, matched: 1,
  drafts: [{
    id: 'd-0123456789abcdef', status: 'pending', channel: 'email',
    to: 'client@example.com', subject: 'Quote', source: 'a.reply.eml',
    digest: 'sha256:0123456789abcdef01234567', createdAt: '2026-12-13T11:00:00.000Z',
  }],
  ...over,
} as CommsDraftsResult);

const unavailableResult = (): CommsDraftsResult => ({
  schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
  generatedAt: NOW.toISOString(), status: 'unavailable', reason: 'drafts-store-unreadable',
});

/** A temp runs dir; `seed` writes real draft records through the store's own writers. */
async function runsDir(seed?: (dir: string) => Promise<void>): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-drafts-'));
  roots.push(dir);
  if (seed) await seed(dir);
  return dir;
}

async function seedDrafts(dir: string): Promise<void> {
  const pending = await createDraft(
    { to: 'Client@Example.com', subject: 'Quote', body: 'The quote is attached.', source: 'a.reply.eml' },
    dir, () => NOW);
  await createDraft(
    { to: 'other@example.com', subject: 'Invoice', body: 'Invoice body.', source: 'b.reply.eml' },
    dir, () => new Date(NOW.getTime() + 1_000));
  await approveDraft(pending.id, { runsDir: dir, now: () => new Date(NOW.getTime() + 2_000) });
  const rejected = (await createDraft(
    { to: 'third@example.com', subject: 'Scheduling', body: 'Are you free?', source: 'c.reply.eml' },
    dir, () => new Date(NOW.getTime() + 3_000)));
  await rejectDraft(rejected.id, { runsDir: dir, now: () => new Date(NOW.getTime() + 4_000) });
}

/** Run one spelling capturing exactly its own stdout/stderr lines. */
async function capture(run: () => Promise<number>): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [], err: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(String(a[0])); });
  const error = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(String(a[0])); });
  try {
    return { code: await run(), out, err };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

const fleet = (args: string[], d: FleetDraftsDeps = {}) =>
  capture(() => cmdFleetDrafts(args, d));

const spyRead = (result: CommsDraftsResult) => {
  const read = vi.fn(async (_args: CommsDraftsArgs, _deps?: CommsDraftsDeps) => result);
  return { read, deps: { read } satisfies FleetDraftsDeps };
};

describe('fleet drafts', () => {
  it('is registered under the fleet naming convention and resolves through the dispatcher', async () => {
    expect(resolveFleetSubcommand('drafts')).toEqual({
      module: './fleet-drafts.js', exportName: 'cmdFleetDrafts' });
    expect('drafts' in FLEET_SUBCOMMAND_LOADERS).toBe(true);
    const { code, out } = await capture(() => cmdFleet(['drafts', '--help']));
    expect(code).toBe(0);
    expect(out[0]).toContain('Usage: ashlr fleet drafts list');
  });

  it('prints fleet usage for --help/-h anywhere and exits 0 without running the read', async () => {
    const { read, deps } = spyRead(okResult());
    const { code, out, err } = await fleet(['list', '--json', '--help'], deps);
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('Usage: ashlr fleet drafts list');
    expect(err).toHaveLength(0);
    expect(read).not.toHaveBeenCalled();
    const short = await fleet(['-h'], deps);
    expect(short.code).toBe(0);
    expect(read).not.toHaveBeenCalled();
  });

  it('rejects every non-list token as usage — exit 2, usage on stderr', async () => {
    const { read, deps } = spyRead(okResult());
    for (const args of [
      [], ['show', 'd-0123456789abcdef'], ['approve', 'd-0123456789abcdef'],
      ['reject', 'd-0123456789abcdef'], ['bogus'], ['list', 'extra'],
      ['list', '--bogus'], ['list', '--status'], ['list', '--id'],
      ['list', '--status', 'bogus'], ['list', '--id', 'not-an-id'],
      ['list', '--status', 'pending', '--status', 'approved'],
      ['list', '--frame', 'not-a-cli'], ['list', '--frame'],
      ['list', '--json', '--json'], ['list', '--root', '/tmp'],
    ]) {
      const { code, out, err } = await fleet(args, deps);
      expect(code).toBe(2);
      expect(err.join('\n')).toContain('Usage: ashlr fleet drafts list');
      expect(read).not.toHaveBeenCalled();
      if (args.includes('--json')) {
        expect(out).toHaveLength(1);
        expect(JSON.parse(out[0]!).error.code).toBe('usage');
      }
    }
  });

  it('answers a --json usage error with the typed command envelope on stdout', async () => {
    const { code, out, err } = await fleet(['show', '--json']);
    expect(code).toBe(2);
    expect(err.join('\n')).toContain('Usage: ashlr fleet drafts list');
    expect(out).toHaveLength(1);
    const body = JSON.parse(out[0]!);
    expect(body).toMatchObject({
      schemaVersion: 1, command: 'drafts', readOnly: true,
      error: { code: 'usage', fix: 'Run: phm fleet drafts --help' },
    });
    expect(typeof body.error.message).toBe('string');
  });

  it('prints the comms-drafts document verbatim under --json and pretty by default', async () => {
    const result = okResult();
    const { read, deps } = spyRead(result);
    const json = await fleet(['list', '--json'], deps);
    expect(json.code).toBe(0);
    expect(json.err).toHaveLength(0);
    expect(json.out).toHaveLength(1);
    expect(JSON.parse(json.out[0]!)).toEqual(result);
    const human = await fleet(['list'], deps);
    expect(human.code).toBe(0);
    expect(JSON.parse(human.out[0]!)).toEqual(result);
    expect(read).toHaveBeenCalledTimes(2);
    // The filters reach the shared parser's argument record unchanged.
    expect(read.mock.calls[0]![0]).toEqual({});
  });

  it('forwards --status and --id through the shared parseCommsDraftsArgs rule', async () => {
    const { read, deps } = spyRead(okResult({ matched: 0, drafts: [] }));
    const { code } = await fleet(['list', '--status', 'approved', '--id', 'd-0123456789abcdef', '--json'], deps);
    expect(code).toBe(0);
    expect(read).toHaveBeenCalledWith(
      { status: 'approved', id: 'd-0123456789abcdef' });
  });

  it('frames the matched rows as one bounded untrusted block and carries it as framed under --json', async () => {
    const { deps } = spyRead(okResult());
    const framed = await fleet(['list', '--frame', 'claude'], deps);
    expect(framed.code).toBe(0);
    expect(framed.out).toHaveLength(1);
    expect(framed.out[0]).toContain('UNTRUSTED OUTBOUND DRAFT');
    expect(framed.out[0]).toContain('client@example.com');
    expect(framed.out[0]).toContain('Quote');
    const both = await fleet(['list', '--frame', 'codex', '--json'], deps);
    expect(both.code).toBe(0);
    const body = JSON.parse(both.out[0]!);
    expect(body.status).toBe('ok');
    expect(body.framed).toContain('UNTRUSTED OUTBOUND DRAFT');
    expect(body.drafts).toHaveLength(1);
  });

  it('frames nothing on an unavailable read — exit 1 with the honest verdict', async () => {
    const { deps } = spyRead(unavailableResult());
    const { code, out } = await fleet(['list', '--frame', 'claude', '--json'], deps);
    expect(code).toBe(1);
    const body = JSON.parse(out[0]!);
    expect(body).toMatchObject({ status: 'unavailable', reason: 'drafts-store-unreadable' });
    expect(body.framed).toBeUndefined();
    const human = await fleet(['list'], deps);
    expect(human.code).toBe(1);
    expect(JSON.parse(human.out[0]!).status).toBe('unavailable');
  });

  it('answers a throwing read with the same unavailable verdict — never an invented list', async () => {
    const deps: FleetDraftsDeps = { read: async () => { throw new Error('boom'); } };
    const { code, out } = await fleet(['list', '--json'], deps);
    expect(code).toBe(1);
    expect(JSON.parse(out[0]!)).toMatchObject({
      status: 'unavailable', reason: 'drafts-store-unreadable' });
  });

  it('serves a verified-empty store as ok with zero counts — unknown stays honest', async () => {
    const dir = await runsDir();
    const deps: FleetDraftsDeps = {
      read: (args, d) => readCommsDrafts(args, { ...d, runsDir: dir, now: () => NOW }),
    };
    const { code, out } = await fleet(['list', '--json'], deps);
    expect(code).toBe(0);
    expect(JSON.parse(out[0]!)).toMatchObject({
      status: 'ok', total: 0, matched: 0, drafts: [] });
  });

  it('is deep-equal to the shared readCommsDrafts projection over a real draft store', async () => {
    const dir = await runsDir(seedDrafts);
    const readDeps: CommsDraftsDeps = { runsDir: dir, now: () => NOW };
    const deps: FleetDraftsDeps = { read: (args, d) => readCommsDrafts(args, { ...d, ...readDeps }) };
    const { code, out } = await fleet(['list', '--status', 'approved', '--json'], deps);
    expect(code).toBe(0);
    const expected = await readCommsDrafts({ status: 'approved' }, readDeps);
    expect(JSON.parse(out[0]!)).toEqual(expected);
    const body = JSON.parse(out[0]!);
    expect(body.total).toBe(3);
    expect(body.matched).toBe(1);
    // Metadata only: no body field ever crosses the read, and the digest is
    // the labeled 96-bit prefix both wire scrubbers preserve.
    expect(body.drafts[0].body).toBeUndefined();
    expect(body.drafts[0].digest).toMatch(/^sha256:[0-9a-f]{24}$/);
    expect(body.drafts[0].decidedAt).toBeDefined();
    // The id filter composes conjunctively through the same parser rule.
    const byId = await fleet(['list', '--id', body.drafts[0].id, '--json'], deps);
    expect(JSON.parse(byId.out[0]!).matched).toBe(1);
    const miss = await fleet(['list', '--id', 'd-ffffffffffffffff', '--json'], deps);
    expect(JSON.parse(miss.out[0]!)).toMatchObject({ status: 'ok', matched: 0, drafts: [] });
  });
});
