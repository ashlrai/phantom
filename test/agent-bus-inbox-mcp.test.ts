/**
 * ashlr_agent_bus_inbox: the per-agent addressed bus inbox over the native
 * MCP surface — the same `readAgentInbox` projection `phm agents bus inbox`,
 * `phm agents bus work mine`'s inbox section and `fleet_agent_inbox` serve,
 * so an MCP-connected agent can page "what is addressed to me" without
 * shelling out to `phm` or reaching for the isolated fleet server. Where
 * `ashlr_agent_bus_work` answers the digest's capped next-inbox-page slice
 * and `ashlr_comms_inbox` projects the bus source's feed jobs, this tool is
 * the paginated addressed-mail read itself.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/runs dirs/clocks and every malformed filter before any store read,
 * and the shared secret scrub every native result passes — while the inbox
 * itself runs against the hermetic ASHLR_HOME exactly as `phm` resolves it:
 * the bus store and identity registry roots stay server-owned and mail is
 * appended through the same `appendBusInbox` the CLI uses.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; envelopes are appended through appendBusInbox and identities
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

const NAME = 'ashlr_agent_bus_inbox';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-inbox-mcp-'));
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

function postMail(id: string, to: string, over: Record<string, unknown> = {}, from = 'agent:nova') {
  const envelope: BusEnvelope = {
    id, from, to, priority: 'P2', ttl: 120_000,
    body: { kind: 'note', text: `mail ${id}` }, ...over,
  };
  expect(appendBusInbox(envelope, { root: fleetRoot }).status).toBe('posted');
}

describe('ashlr_agent_bus_inbox registration', () => {
  it('is a read-class native tool requiring agent with the shared inbox schema', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: ['agent'], additionalProperties: false,
      properties: {
        agent: { type: 'string' },
        after: { type: 'integer', minimum: 0, default: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
        matched: { type: 'boolean' },
        kind: { enum: ['dm', 'channel', 'handoff', 'legacy'] },
        priority: { enum: ['P0', 'P1', 'P2', 'P3'] },
        result: { enum: ['reserved', 'admitted', 'complete', 'failed'] },
        key: { type: 'string' },
      },
    });
  });
});

describe('ashlr_agent_bus_inbox argument gates', () => {
  it('refuses a missing or malformed agent before any store read', async () => {
    for (const args of [{}, { agent: 5 }, { agent: '' }, { agent: 'has space' }, { agent: 'x'.repeat(129) }]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs, wait budgets, clocks and unknown keys', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'waitMs', 'path', 'op', 'extra']) {
      const result = await callNativeTool(NAME, { agent: 'worker-a', [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses malformed page bounds and filter values before any store read', async () => {
    for (const args of [
      { after: -1 }, { after: 1.5 }, { after: '3' }, { after: null },
      { limit: 0 }, { limit: 101 }, { limit: 2.5 }, { limit: '5' }, { limit: null },
      { matched: 'yes' }, { matched: 1 }, { matched: null },
      { priority: 'P9' }, { priority: 'p0' }, { kind: 'bogus' }, { kind: 'work' },
      { result: 'bogus' }, { result: 'released' },
      { thread: 'has space' }, { thread: '' }, { job: 'has space' },
      { from: 5 }, { excludeFrom: null }, { with: 'has space' },
      { channel: 'Bad Name' }, { topic: 'Has Space' }, { topic: 'deploy:extra' },
      { since: 'not-a-time' }, { before: 'not-a-time' },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 42 },
      { inReplyTo: 'has space' }, { id: 'has space' }, { bodyKind: 'has space' },
      { key: 'bogus' }, { key: 'repo:' }, { key: 'has space' }, { key: 'path:o/n:../up' }, { key: 5 }, { key: '' },
      { repo: 'has space' }, { repo: 'noslash' }, { repo: 'a/b/c' }, { repo: 'o/' }, { repo: '/n' }, { repo: 5 }, { repo: '' }, { repo: null },
    ]) {
      const result = await callNativeTool(NAME, { agent: 'worker-a', ...args });
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, { agent: 'worker-a' });
    expect(result.isError).not.toBe(true);
    expect(payload(result)['status']).toBe('unknown-agent');
  });
});

describe('ashlr_agent_bus_inbox read', () => {
  it('answers the addressed-mail page with delivery kinds and honest counts', async () => {
    register('worker-a');
    register('worker-b');
    postMail('m-dm', 'agent:worker-a');
    postMail('m-legacy', 'worker-a');
    postMail('m-other', 'agent:worker-b');

    const inbox = payload(await callNativeTool(NAME, { agent: 'worker-a' }));
    expect(inbox['status']).toBe('ok');
    expect(inbox['agent']).toBe('worker-a');
    const messages = inbox['messages'] as { kind: string; envelope: { id: string } }[];
    // The agent:-addressed mail is a dm; the bare-handle spelling is legacy;
    // the mail addressed to worker-b never lists.
    expect(messages.map(m => m.envelope.id).sort()).toEqual(['m-dm', 'm-legacy']);
    expect(messages.find(m => m.envelope.id === 'm-dm')!.kind).toBe('dm');
    expect(messages.find(m => m.envelope.id === 'm-legacy')!.kind).toBe('legacy');
    expect(typeof inbox['nextCursor']).toBe('number');
  });

  it('reports unknown-agent for an unregistered ref, never a guessed match', async () => {
    const inbox = payload(await callNativeTool(NAME, { agent: 'ghost' }));
    expect(inbox['status']).toBe('unknown-agent');
    expect(inbox['messages']).toBeUndefined();
  });

  it('pages with after/limit and reports matched/omitted only when asked', async () => {
    register('worker-a');
    for (const id of ['m-1', 'm-2', 'm-3']) postMail(id, 'agent:worker-a');

    const plain = payload(await callNativeTool(NAME, { agent: 'worker-a', limit: 2 }));
    expect(plain['status']).toBe('ok');
    expect((plain['messages'] as unknown[])).toHaveLength(2);
    // matched is absent unless requested — no invented total.
    expect('matched' in plain).toBe(false);

    const counted = payload(await callNativeTool(NAME, { agent: 'worker-a', limit: 2, matched: true }));
    expect(counted['matched']).toBe(3);
    expect(counted['omitted']).toBe(1);
  });

  it('narrows through the shared inbox filters', async () => {
    register('worker-a');
    register('worker-b');
    postMail('m-alpha', 'agent:worker-a', { body: { kind: 'note', text: 'parser fix' } });
    postMail('m-beta', 'agent:worker-a', { body: { kind: 'note', text: 'unrelated' } });
    postMail('m-b', 'agent:worker-b', { body: { kind: 'note', text: 'parser fix' } });
    postMail('m-post', 'agent:worker-a', { body: { kind: 'work.post', jobId: 'RQ-1', title: 't', repo: 'o/n',
      claimKeys: ['repo:o/n', 'path:o/n:src/**'] } });
    postMail('m-res', 'agent:worker-a', { body: { kind: 'work.result', jobId: 'RQ-1', claimKey: 'queue:RQ-9',
      queueId: 'q', receiptId: 'r', outcome: 'complete' } });
    // A note body's stray claimKey field is never trusted — only the
    // kind-scoped claim-key read counts.
    postMail('m-note-key', 'agent:worker-a', { body: { kind: 'note', text: 'x', claimKey: 'repo:o/n' } });

    const byContains = payload(await callNativeTool(NAME, { agent: 'worker-a', contains: 'parser' }));
    expect(byContains['status']).toBe('ok');
    expect((byContains['messages'] as { envelope: { id: string } }[]).map(m => m.envelope.id)).toEqual(['m-alpha']);

    const byFrom = payload(await callNativeTool(NAME, { agent: 'worker-a', from: 'agent:nova' }));
    expect((byFrom['messages'] as unknown[])).toHaveLength(5);
    const byExclude = payload(await callNativeTool(NAME, { agent: 'worker-a', excludeFrom: 'agent:nova' }));
    expect((byExclude['messages'] as unknown[])).toHaveLength(0);

    const byKind = payload(await callNativeTool(NAME, { agent: 'worker-a', kind: 'channel' }));
    expect((byKind['messages'] as unknown[])).toHaveLength(0);
    const byId = payload(await callNativeTool(NAME, { agent: 'worker-a', id: 'm-beta' }));
    expect((byId['messages'] as { envelope: { id: string } }[]).map(m => m.envelope.id)).toEqual(['m-beta']);

    // key keeps only mail whose body declares an overlapping claim key —
    // the work.post claimKeys list and the work.result claimKey each count.
    const byKey = payload(await callNativeTool(NAME, { agent: 'worker-a', key: 'repo:o/n' }));
    expect((byKey['messages'] as { envelope: { id: string } }[]).map(m => m.envelope.id)).toEqual(['m-post']);
    const byPath = payload(await callNativeTool(NAME, { agent: 'worker-a', key: 'path:o/n:src/a.ts' }));
    expect((byPath['messages'] as { envelope: { id: string } }[]).map(m => m.envelope.id)).toEqual(['m-post']);
    const byQueue = payload(await callNativeTool(NAME, { agent: 'worker-a', key: 'queue:RQ-9' }));
    expect((byQueue['messages'] as { envelope: { id: string } }[]).map(m => m.envelope.id)).toEqual(['m-res']);
    const byMiss = payload(await callNativeTool(NAME, { agent: 'worker-a', key: 'repo:other/repo' }));
    expect((byMiss['messages'] as unknown[])).toHaveLength(0);
  });

  it('narrows to mail whose body provably scopes to the repo', async () => {
    register('worker-a');
    register('worker-b');
    // A work.post naming the repo on its own slug — matched case-insensitively.
    postMail('m-post', 'agent:worker-a', { body: { kind: 'work.post', jobId: 'RQ-1', title: 't', repo: 'O/N',
      claimKeys: ['repo:o/n', 'path:o/n:src/**'] } });
    // A work.result whose own claimKey is repo-scoped to the same repo.
    postMail('m-res-repo', 'agent:worker-a', { body: { kind: 'work.result', jobId: 'RQ-1', claimKey: 'repo:o/n',
      queueId: 'q', receiptId: 'r', outcome: 'complete' } });
    // A work.result whose claimKey is queue-scoped names no repo — never matches.
    postMail('m-res-queue', 'agent:worker-a', { body: { kind: 'work.result', jobId: 'RQ-2', claimKey: 'queue:RQ-9',
      queueId: 'q', receiptId: 'r', outcome: 'complete' } });
    // A work.post naming a different repo, a note, and mail to another agent.
    postMail('m-post-other', 'agent:worker-a', { body: { kind: 'work.post', jobId: 'RQ-3', title: 't', repo: 'other/repo',
      claimKeys: ['repo:other/repo'] } });
    postMail('m-note', 'agent:worker-a', { body: { kind: 'note', text: 'no repo here' } });
    postMail('m-other', 'agent:worker-b', { body: { kind: 'work.post', jobId: 'RQ-4', title: 't', repo: 'o/n' } });

    const ids = (result: Record<string, unknown>) =>
      (result['messages'] as { envelope: { id: string } }[]).map(m => m.envelope.id).sort();

    // repo keeps the work.post naming it and the work.result whose
    // repo-scoped claimKey names it; the queue-scoped result, the
    // other-repo post, the note and worker-b's mail all stay out.
    const byRepo = payload(await callNativeTool(NAME, { agent: 'worker-a', repo: 'o/n' }));
    expect(byRepo['status']).toBe('ok');
    expect(ids(byRepo)).toEqual(['m-post', 'm-res-repo']);

    // The owner/name slug is case-insensitive on input as well as on the body.
    const byRepoCase = payload(await callNativeTool(NAME, { agent: 'worker-a', repo: 'O/N' }));
    expect(ids(byRepoCase)).toEqual(['m-post', 'm-res-repo']);

    // A repo nothing scopes to is an honest empty page, never an error.
    const byMiss = payload(await callNativeTool(NAME, { agent: 'worker-a', repo: 'absent/repo' }));
    expect(byMiss['status']).toBe('ok');
    expect(ids(byMiss)).toEqual([]);
  });
});
