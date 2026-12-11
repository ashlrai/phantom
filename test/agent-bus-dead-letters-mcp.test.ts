/**
 * ashlr_agent_bus_dead_letters: the transport dead-letter sink's retained
 * delivery-failure reports over the native MCP surface — the same
 * `readBusDeadLetters` projection `phm agents bus dead-letters` and
 * `fleet_bus_dead_letters` serve, so an MCP-connected agent can answer
 * "which sends provably never landed, fleet-wide, and why" — with the
 * report's own filters — without shelling out to `phm` or reaching for the
 * isolated fleet server, and can resolve each letter's `originalId`
 * citation through `ashlr_agent_bus_show`.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/runs dirs/clocks and every malformed filter before any store read,
 * and the shared secret scrub every native result passes — while the read
 * itself runs against the hermetic ASHLR_HOME exactly as `phm` resolves it:
 * the bus store and identity registry roots stay server-owned and letters
 * are appended through the same `appendBusInbox` the CLI uses.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; letters are appended through appendBusInbox and identities
 * through registerAgentIdentity. No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';

const NAME = 'ashlr_agent_bus_dead_letters';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-dead-letters-mcp-'));
  // Mirror the h1 fixture: ASHLR_HOME relocates the data root while the
  // policy authority (KILL sentinel) stays under HOME/.ashlr.
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  fleetRoot = join(home, '.ashlr', 'fleet');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

function register(handle: string) {
  expect(registerAgentIdentity({ handle }, { root: fleetRoot }).status).toBe('created');
}

/** The sink's wire body (bus-transport-file `createFileDeadLetterSink`): a
 * protocol status whose payload carries the deadLetter summary, the
 * payloadDropped flag and the kept original transport envelope or null. */
const deadLetterBody = (over: { id?: string; from?: string; to?: string; kind?: string;
    reason?: string; attempts?: number; payloadDropped?: boolean; envelopeBody?: unknown } = {}) => ({
  protocol: { version: 1, kind: 'status' },
  correlation_id: 'corr-dead-1',
  payload: {
    deadLetter: {
      id: over.id ?? 'orig-env-1', from: over.from ?? 'agent:nova', to: over.to ?? 'agent:atlas',
      kind: over.kind ?? 'task', priority: 'P1', correlationId: 'corr-dead-1',
      reason: over.reason ?? 'exhausted', deadLetteredAt: 1_000,
      attempts: Array.from({ length: over.attempts ?? 2 }, (_, i) => ({
        attempt: i + 1, transport: 'fake-transport', outcome: 'retryable', at: 900 - i,
      })),
    },
    payloadDropped: over.payloadDropped ?? false,
    envelope: {
      id: over.id ?? 'orig-env-1', from: over.from ?? 'agent:nova', to: over.to ?? 'agent:atlas',
      kind: over.kind ?? 'task', priority: 'P1',
      body: over.envelopeBody ?? { kind: 'work', text: 'fake lost work' },
      correlationId: 'corr-dead-1', ttlMs: 3_600_000,
    },
  },
});

function postLetter(id: string, body: unknown = deadLetterBody(), over: Record<string, unknown> = {}) {
  const envelope: BusEnvelope = {
    id, from: 'bus-router', to: 'bus.dead-letter', priority: 'P1', ttl: 120_000,
    body: body as BusEnvelope['body'], ...over,
  };
  expect(appendBusInbox(envelope, { root: fleetRoot }).status).toBe('posted');
}

interface LetterRow {
  cursor: number; id: string; priority: string; ts: string; expiresAt: string;
  originalId: string | null; to: string | null; from: string | null; fromAgent: string | null;
  kind: string | null; reason: string | null; reasonKind: string; attempts: number | null;
  payloadDropped: boolean; summary: string;
}

describe('ashlr_agent_bus_dead_letters registration', () => {
  it('is a read-class native tool with the shared filter schema', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: [], additionalProperties: false,
      properties: {
        limit: { type: 'integer' }, reason: { type: 'string' },
        id: { type: 'string' }, from: { type: 'string' }, excludeFrom: { type: 'string' },
        to: { type: 'string' }, with: { type: 'string' }, channel: { type: 'string' },
        topic: { type: 'string' }, bodyKind: { type: 'string' }, job: { type: 'string' },
        key: { type: 'string' }, thread: { type: 'string' }, inReplyTo: { type: 'string' },
        result: { type: 'string' }, repo: { type: 'string' },
        priority: { type: 'string' },
        since: { type: 'string' }, before: { type: 'string' }, contains: { type: 'string' },
      },
    });
  });
});

describe('ashlr_agent_bus_dead_letters argument gates', () => {
  it('refuses malformed limits, enums, labels, grammars and times before any store read', async () => {
    const bad: Record<string, unknown>[] = [
      { limit: 0 }, { limit: 101 }, { limit: 2.5 }, { limit: '5' }, { limit: null },
      { reason: 'bogus' }, { reason: 7 }, { priority: 'P9' }, { priority: 'p1' },
      { id: 'has space' }, { id: '' }, { id: 'x'.repeat(129) }, { from: 5 }, { to: null },
      { channel: 'Bad Channel' }, { channel: '-lead' }, { topic: 'has space' },
      { job: 'has space' }, { job: '' }, { job: 'x'.repeat(129) }, { job: 5 }, { job: null },
      { thread: 'has space' }, { thread: '' }, { thread: 'x'.repeat(129) }, { thread: 5 }, { thread: null },
      { inReplyTo: 'has space' }, { inReplyTo: '' }, { inReplyTo: 5 }, { inReplyTo: null },
      { result: 'bogus' }, { result: 'FAILED' }, { result: '' }, { result: 5 }, { result: null },
      { repo: 'bogus' }, { repo: 'repo:' }, { repo: 'has space' }, { repo: '' }, { repo: 'a/b/c' }, { repo: 5 }, { repo: null },
      { since: 123 }, { since: '-1h' }, { before: 'soon' }, { contains: '' }, { contains: 'x'.repeat(513) },
      { key: 'bogus' }, { key: 'repo:' }, { key: 'queue:has space' }, { key: '' }, { key: 5 }, { key: null },
      { with: 'agent:peer' }, // `with` without `to` — no exchange to bind
    ];
    for (const args of bad) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs, wait budgets, clocks and unknown keys', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'waitMs', 'path', 'agent', 'extra', 'after']) {
      const result = await callNativeTool(NAME, { [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)['status']).toBe('ok');
    expect(payload(result)['source']).toBe('missing');
  });
});

describe('ashlr_agent_bus_dead_letters read', () => {
  it('reports a verified-empty sink on a missing store — never an invented error', async () => {
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['status']).toBe('ok');
    expect(page['source']).toBe('missing');
    expect(page['letters']).toEqual([]);
    expect(page['matched']).toBe(0);
    expect(page['omitted']).toBe(0);
    expect(page['truncated']).toBe(false);
    expect(page['skipped']).toBe(0);
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
    expect(typeof page['asOf']).toBe('string');
  });

  it('lists live letters with their parsed report, resolved sender and honest counts', async () => {
    register('nova');
    register('atlas');
    postLetter('dl-1', deadLetterBody({ id: 'orig-1', from: 'agent:nova', to: 'agent:atlas', reason: 'exhausted', attempts: 3 }));
    postLetter('dl-2', deadLetterBody({ id: 'orig-2', from: 'agent:nova', to: 'group:eng:alerts', kind: 'note', reason: 'no-route' }), { priority: 'P0' });
    // Ordinary mail is never a letter.
    appendBusInbox({ id: 'plain', from: 'agent:nova', to: 'agent:atlas', priority: 'P1', ttl: 60_000,
      body: { kind: 'note', text: 'hello' } }, { root: fleetRoot });

    const page = payload(await callNativeTool(NAME, {}));
    expect(page['status']).toBe('ok');
    expect(page['source']).toBe('available');
    const letters = page['letters'] as LetterRow[];
    // Claim order: priority band first, then cursor — the P0 letter leads.
    expect(letters.map(letter => letter.id)).toEqual(['dl-2', 'dl-1']);
    const first = letters[0]!;
    expect(first.originalId).toBe('orig-2');
    expect(first.to).toBe('group:eng:alerts');
    expect(first.from).toBe('agent:nova');
    expect(first.fromAgent).toBe('nova');
    expect(first.kind).toBe('note');
    expect(first.reason).toBe('no-route');
    expect(first.reasonKind).toBe('no-route');
    expect(first.priority).toBe('P0');
    expect(first.attempts).toBe(2);
    expect(first.payloadDropped).toBe(false);
    expect(first.summary).toContain('dead letter');
    expect(typeof first.cursor).toBe('number');
    expect(typeof first.ts).toBe('string');
    expect(typeof first.expiresAt).toBe('string');
    const second = letters[1]!;
    expect(second.originalId).toBe('orig-1');
    expect(second.to).toBe('agent:atlas');
    expect(second.attempts).toBe(3);
    expect(page['matched']).toBe(2);
    expect(page['omitted']).toBe(0);
    expect(page['truncated']).toBe(false);
    expect(page['skipped']).toBe(0);
  });

  it('applies the report filters — reason, dual id, sender/recipient refs, channel, topic, kind, priority, window, contains, limit', async () => {
    register('nova');
    register('atlas');
    register('ghost');
    postLetter('dl-a', deadLetterBody({ id: 'orig-a', from: 'agent:nova', to: 'agent:atlas', reason: 'exhausted', kind: 'task' }));
    postLetter('dl-b', deadLetterBody({ id: 'orig-b', from: 'agent:ghost', to: 'group:eng:alerts', kind: 'note', reason: 'expired' }), { priority: 'P0' });
    postLetter('dl-c', deadLetterBody({ id: 'orig-c', from: 'agent:nova', to: 'agent:ghost', reason: 'no-route', payloadDropped: true }));

    const ids = async (args: Record<string, unknown>) => {
      const page = payload(await callNativeTool(NAME, args));
      expect(page['status'], JSON.stringify(args)).toBe('ok');
      return (page['letters'] as LetterRow[]).map(letter => letter.id);
    };

    expect(await ids({ reason: 'expired' })).toEqual(['dl-b']);
    // `other` classifies a letter whose body never parsed — none posted here.
    expect(await ids({ reason: 'other' })).toEqual([]);
    // `id` matches the letter's own wire id OR the original envelope id.
    expect(await ids({ id: 'dl-a' })).toEqual(['dl-a']);
    expect(await ids({ id: 'orig-b' })).toEqual(['dl-b']);
    // Sender/recipient refs resolve through the registry: 'nova' matches agent:nova.
    expect(await ids({ from: 'nova' })).toEqual(['dl-a', 'dl-c']);
    expect(await ids({ to: 'agent:atlas' })).toEqual(['dl-a']);
    expect(await ids({ from: 'nova', excludeFrom: 'agent:nova' })).toEqual([]);
    // The exchange pairwise rule needs `to` and matches either direction.
    expect(await ids({ to: 'atlas', with: 'nova' })).toEqual(['dl-a']);
    expect(await ids({ to: 'nova', with: 'atlas' })).toEqual(['dl-a']);
    // Room filters decide on the ORIGINAL recipient, never the sink address.
    expect(await ids({ channel: 'eng' })).toEqual(['dl-b']);
    expect(await ids({ channel: 'eng', topic: 'alerts' })).toEqual(['dl-b']);
    expect(await ids({ topic: 'alerts' })).toEqual(['dl-b']);
    expect(await ids({ topic: 'other' })).toEqual([]);
    expect(await ids({ bodyKind: 'note' })).toEqual(['dl-b']);
    expect(await ids({ priority: 'P0' })).toEqual(['dl-b']);
    expect(await ids({ contains: 'payload dropped' })).toEqual(['dl-c']);
    expect(await ids({ contains: 'no-route' })).toEqual(['dl-c']);
    // A time window on the letter receipt: everything is "now", so a far
    // past `before` is an honest empty page and a far past `since` keeps all.
    expect(await ids({ before: '2000-01-01T00:00:00Z' })).toEqual([]);
    expect(await ids({ since: '2000-01-01T00:00:00Z' })).toHaveLength(3);
    // The page bound: matched still reports the true filtered total.
    const page = payload(await callNativeTool(NAME, { limit: 1 }));
    expect((page['letters'] as LetterRow[]).map(letter => letter.id)).toEqual(['dl-b']);
    expect(page['matched']).toBe(3);
    expect(page['omitted']).toBe(2);
    expect(page['truncated']).toBe(true);
  });

  it('filters by claim-key overlap on the retained ORIGINAL envelope body', async () => {
    register('nova');
    register('atlas');
    postLetter('dl-post', deadLetterBody({ id: 'orig-post',
      envelopeBody: { kind: 'work.post', text: 'lost announcement', claimKeys: ['repo:acme/app'] } }));
    postLetter('dl-claim', deadLetterBody({ id: 'orig-claim',
      envelopeBody: { kind: 'work.claim', claimKey: 'queue:job-9' } }));
    // The default retained body declares no claim keys — never matches,
    // and neither does a letter whose body never parsed.
    postLetter('dl-keyless', deadLetterBody({ id: 'orig-keyless' }));
    postLetter('dl-bare', { not: 'a dead letter' });

    const ids = async (args: Record<string, unknown>) => {
      const page = payload(await callNativeTool(NAME, args));
      expect(page['status'], JSON.stringify(args)).toBe('ok');
      return (page['letters'] as LetterRow[]).map(letter => letter.id);
    };
    expect(await ids({ key: 'repo:acme/app' })).toEqual(['dl-post']);
    expect(await ids({ key: 'queue:job-9' })).toEqual(['dl-claim']);
    // A path: glob wider than the printable-label bound is legal syntax —
    // a repo nothing declares is an honest empty match, not a refusal.
    expect(await ids({ key: 'path:other/repo:src/my dir/**' })).toEqual([]);
    expect(await ids({ key: 'pr:acme/app#7' })).toEqual([]);
    // The key filter composes with the report filters.
    expect(await ids({ key: 'repo:acme/app', to: 'agent:atlas' })).toEqual(['dl-post']);
    expect(await ids({ key: 'repo:acme/app', reason: 'expired' })).toEqual([]);
  });

  it('filters by the job id the retained ORIGINAL envelope body names', async () => {
    register('nova');
    register('atlas');
    postLetter('dl-post', deadLetterBody({ id: 'orig-post',
      envelopeBody: { kind: 'work.post', jobId: 'RQ-100', text: 'lost announcement' } }));
    postLetter('dl-note', deadLetterBody({ id: 'orig-note',
      envelopeBody: { kind: 'note', thread: 'job:RQ-100', text: 'lost note' } }));
    postLetter('dl-other', deadLetterBody({ id: 'orig-other',
      envelopeBody: { kind: 'work.result', jobId: 'RQ-200', outcome: 'failed' } }));
    // No job citation — never matches, and neither does a body the
    // report cannot parse.
    postLetter('dl-keyless', deadLetterBody({ id: 'orig-keyless' }));
    postLetter('dl-bare', { not: 'a dead letter' });

    const ids = async (args: Record<string, unknown>) => {
      const page = payload(await callNativeTool(NAME, args));
      expect(page['status'], JSON.stringify(args)).toBe('ok');
      return (page['letters'] as LetterRow[]).map(letter => letter.id);
    };
    // work.post's jobId and the note's job:<id> thread label both cite RQ-100.
    expect(await ids({ job: 'RQ-100' })).toEqual(['dl-post', 'dl-note']);
    expect(await ids({ job: 'RQ-200' })).toEqual(['dl-other']);
    // A well-formed id nothing cites is an honest empty match.
    expect(await ids({ job: 'RQ-999' })).toEqual([]);
    // The job filter composes with the report filters.
    expect(await ids({ job: 'RQ-100', reason: 'expired' })).toEqual([]);
    expect(await ids({ job: 'RQ-100', to: 'agent:atlas' })).toEqual(['dl-post', 'dl-note']);
  });

  it('filters by thread label, reply citation and result outcome on the retained ORIGINAL body', async () => {
    register('nova');
    register('atlas');
    postLetter('dl-note', deadLetterBody({ id: 'orig-note',
      envelopeBody: { kind: 'note', thread: 'ops-alerts', text: 'lost note' } }));
    postLetter('dl-context', deadLetterBody({ id: 'orig-context',
      envelopeBody: { kind: 'context', thread: 'ops-alerts', text: 'lost context' } }));
    postLetter('dl-post', deadLetterBody({ id: 'orig-post',
      envelopeBody: { kind: 'work.post', thread: 'ops-alerts', text: 'lost post' } }));
    postLetter('dl-reply', deadLetterBody({ id: 'orig-reply',
      envelopeBody: { kind: 'note', inReplyTo: 'env-parent-1', text: 'lost reply' } }));
    postLetter('dl-alias', deadLetterBody({ id: 'orig-alias',
      envelopeBody: { kind: 'note', replyTo: 'env-parent-1', text: 'lost alias' } }));
    postLetter('dl-failed', deadLetterBody({ id: 'orig-failed',
      envelopeBody: { kind: 'work.result', outcome: 'failed', jobId: 'RQ-2' } }));
    postLetter('dl-complete', deadLetterBody({ id: 'orig-complete',
      envelopeBody: { kind: 'work.result', outcome: 'complete' } }));
    postLetter('dl-release', deadLetterBody({ id: 'orig-release',
      envelopeBody: { kind: 'work.release', outcome: 'complete' } }));
    // No provable fields — a keyless body, a dropped payload and an
    // unparseable report all stay out of every body-derived match.
    postLetter('dl-keyless', deadLetterBody({ id: 'orig-keyless' }));
    postLetter('dl-dropped', deadLetterBody({ id: 'orig-dropped', payloadDropped: true }));
    postLetter('dl-bare', { not: 'a dead letter' });

    const ids = async (args: Record<string, unknown>) => {
      const page = payload(await callNativeTool(NAME, args));
      expect(page['status'], JSON.stringify(args)).toBe('ok');
      return (page['letters'] as LetterRow[]).map(letter => letter.id);
    };
    // --thread keeps note/context bodies carrying the label; the
    // work.post body's own thread field is never read.
    expect(await ids({ thread: 'ops-alerts' })).toEqual(['dl-note', 'dl-context']);
    expect(await ids({ thread: 'job:RQ-1' })).toEqual([]);
    // --inReplyTo is the own-property exact match — the replyTo alias
    // body never lists.
    expect(await ids({ inReplyTo: 'env-parent-1' })).toEqual(['dl-reply']);
    expect(await ids({ inReplyTo: 'env-parent' })).toEqual([]);
    // --result keeps work.result bodies reporting that outcome; the
    // release body's 'complete' is not a result outcome.
    expect(await ids({ result: 'failed' })).toEqual(['dl-failed']);
    expect(await ids({ result: 'complete' })).toEqual(['dl-complete']);
    expect(await ids({ result: 'reserved' })).toEqual([]);
    // The filters compose with the report filters.
    expect(await ids({ thread: 'ops-alerts', to: 'agent:atlas' })).toEqual(['dl-note', 'dl-context']);
    expect(await ids({ result: 'failed', reason: 'expired' })).toEqual([]);
  });

  it('filters by repo scope on the retained ORIGINAL envelope body', async () => {
    register('nova');
    register('atlas');
    postLetter('dl-post', deadLetterBody({ id: 'orig-post',
      envelopeBody: { kind: 'work.post', repo: 'Acme/App', text: 'lost announcement' } }));
    postLetter('dl-claim', deadLetterBody({ id: 'orig-claim',
      envelopeBody: { kind: 'work.claim', claimKey: 'path:acme/app:src/**' } }));
    postLetter('dl-queue', deadLetterBody({ id: 'orig-queue',
      envelopeBody: { kind: 'work.claim', claimKey: 'queue:job-9' } }));
    postLetter('dl-other', deadLetterBody({ id: 'orig-other',
      envelopeBody: { kind: 'work.post', repo: 'other/repo', text: 'lost other' } }));
    // No repo evidence — a keyless body and a body the report cannot
    // parse both stay out of the repo match.
    postLetter('dl-keyless', deadLetterBody({ id: 'orig-keyless' }));
    postLetter('dl-bare', { not: 'a dead letter' });

    const ids = async (args: Record<string, unknown>) => {
      const page = payload(await callNativeTool(NAME, args));
      expect(page['status'], JSON.stringify(args)).toBe('ok');
      return (page['letters'] as LetterRow[]).map(letter => letter.id);
    };
    // The work.post's own repo slug matches case-insensitively — the
    // argument normalizes through busWorkFeedRepoKey — and the path:
    // claim key scopes to the same repo.
    expect(await ids({ repo: 'acme/app' })).toEqual(['dl-post', 'dl-claim']);
    expect(await ids({ repo: 'ACME/APP' })).toEqual(['dl-post', 'dl-claim']);
    expect(await ids({ repo: 'other/repo' })).toEqual(['dl-other']);
    // A well-formed slug nothing scopes to is an honest empty match.
    expect(await ids({ repo: 'missing/repo' })).toEqual([]);
    // The repo filter composes with the report filters.
    expect(await ids({ repo: 'acme/app', to: 'agent:atlas' })).toEqual(['dl-post', 'dl-claim']);
    expect(await ids({ repo: 'acme/app', reason: 'expired' })).toEqual([]);
  });

  it('keeps unavailable honest — a damaged store never reads as an empty sink', async () => {
    // A malformed messages.json fails the tolerant scan's file parse —
    // unavailable, never an invented empty list or a thrown error.
    const directory = join(fleetRoot, 'bus-inbox');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'messages.json'), 'not json\n');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    const page = payload(result);
    expect(page['status']).toBe('unavailable');
    expect(page['letters']).toBeUndefined();
  });
});
