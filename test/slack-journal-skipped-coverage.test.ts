/**
 * Bounded Slack journal skipped-row coverage: `readSlackJournal` counts the
 * damaged stored rows its parse drops — bad JSON, non-object lines and rows
 * failing the observation contract — in `skipped`, a verified count (0 on a
 * clean parse, absent on missing and unreadable reads). Every surface
 * consuming that read must carry the count rather than let a degraded read
 * pass as complete evidence: the status report (`journal.skipped`, and the
 * all-ignored `next` step stays unclaimed over a degraded journal), the
 * trace read (`journalSkipped`), the desktop bridge view, the verse
 * comms-status replies slice, the `fleet_slack_replies` MCP evidence and
 * both exit-0 verdicts (`fleet slack-trace`, `fleet slack-evidence`).
 * Fixture rows use fake ids only; no sockets, credentials or message text.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSlackJournal, slackJournalPath } from '../src/core/agents/slack-journal.js';
import { readSlackRequestTrace, type SlackRequestTraceRead } from '../src/core/agents/slack-request-trace.js';
import { buildSlackBridgeStatus } from '../src/core/agents/slack-status.js';
import { projectSlackBridgeStatus } from '../src/core/web/slack-bridge-read-api.js';
import { cmdFleetSlackTrace } from '../src/cli/fleet-slack-trace.js';
import { cmdFleetSlackEvidence } from '../src/cli/fleet-slack-evidence.js';
import { readSlackEvidenceBundle } from '../src/core/agents/slack-evidence-bundle.js';
import { createFleetCommsStatusApi, VERSE_FLEET_COMMS_STATUS_PATH } from '../src/core/verse/fleet-comms-status-api.js';
import type { VerseApiContext } from '../src/core/verse/verse-api.js';
import type { SlackBridgeStatus } from '../src/core/agents/slack-status.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer } from '../src/mcp/fleet-server.js';

const CH = 'C0FAKE0199';
const THREAD = '1731000000.000100';
const MSG = '1731000010.000100';
const REPLY = '1731000050.000100';
const AT = '2026-11-14T00:00:00.000Z';
const NOW = new Date('2026-11-14T01:00:00.000Z');

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'slack-skipped-'));
  roots.push(dir);
  return { runsDir: join(dir, 'runs'), stateRoot: join(dir, 'state'),
    configPath: join(dir, 'agent-network.toml'), commsPath: join(dir, 'comms.toml') };
}

const VALID = JSON.stringify({ at: AT, decision: 'ignored', reason: 'untrusted-sender' });

/** A journal mixing one valid row with one damaged row of each parse class. */
function writeDamagedJournal(runsDir: string): void {
  mkdirSync(join(runsDir, 'slack-bridge'), { recursive: true, mode: 0o700 });
  const body = [
    VALID,
    '{"at":"not-json",',                       // bad JSON
    '42',                                      // non-object
    '{"at":"2026-11-14T00:00:00.000Z","decision":"ignored","channelId":"not-a-channel"}', // contract failure
    VALID,
  ].join('\n') + '\n';
  writeFileSync(slackJournalPath(runsDir), body, { mode: 0o600 });
}

const answeredTrace = (skipped?: number): SlackRequestTraceRead => ({
  asOf: NOW.toISOString(),
  rows: [{ at: AT, channelId: CH, threadTs: THREAD, messageTs: MSG, ingress: 'posted', outcome: 'answered', replyTs: REPLY }],
  counts: { total: 1, answered: 1, uncertain: 0, busFailed: 0, unanswered: 0 },
  sources: { journal: skipped !== undefined ? 'degraded' : 'ok', sends: 'ok' },
  ...(skipped !== undefined ? { journalSkipped: skipped } : {}),
});

describe('slack journal skipped-row coverage', () => {
  it('readSlackJournal counts every damaged row class and reports skipped: 0 on a clean parse', () => {
    const p = setup();
    writeDamagedJournal(p.runsDir);
    const read = readSlackJournal({ runsDir: p.runsDir });
    expect(read.state).toBe('degraded');
    expect(read.skipped).toBe(3);
    expect(read.entries).toHaveLength(2);
    expect(read.projectionOmitted).toBe(false);

    const clean = setup();
    mkdirSync(join(clean.runsDir, 'slack-bridge'), { recursive: true, mode: 0o700 });
    writeFileSync(slackJournalPath(clean.runsDir), `${VALID}\n`, { mode: 0o600 });
    const ok = readSlackJournal({ runsDir: clean.runsDir });
    expect(ok.state).toBe('ok');
    expect(ok.skipped).toBe(0);

    // Missing and unreadable reads carry no per-row count — never a fabricated 0.
    const missing = setup();
    expect(readSlackJournal({ runsDir: missing.runsDir })).toEqual({ state: 'missing', entries: [] });
    const oversized = setup();
    mkdirSync(join(oversized.runsDir, 'slack-bridge'), { recursive: true, mode: 0o700 });
    writeFileSync(slackJournalPath(oversized.runsDir), `${'x'.repeat(300 * 1024)}\n`, { mode: 0o600 });
    const unreadable = readSlackJournal({ runsDir: oversized.runsDir });
    expect(unreadable.state).toBe('degraded');
    expect('skipped' in unreadable).toBe(false);
  });

  it('buildSlackBridgeStatus carries journal.skipped and the desktop view projects it', () => {
    const p = setup();
    writeDamagedJournal(p.runsDir);
    const status = buildSlackBridgeStatus({ ...p, now: () => NOW });
    expect(status.journal.state).toBe('degraded');
    expect(status.journal.skipped).toBe(3);
    expect(status.journal.ignored).toBe(2);
    const view = projectSlackBridgeStatus(status);
    expect(view.journal.skipped).toBe(3);
    expect(view.journal.state).toBe('degraded');
  });

  it('a clean journal omits journal.skipped on the status and the view', () => {
    const p = setup();
    mkdirSync(join(p.runsDir, 'slack-bridge'), { recursive: true, mode: 0o700 });
    writeFileSync(slackJournalPath(p.runsDir), `${VALID}\n`, { mode: 0o600 });
    const status = buildSlackBridgeStatus({ ...p, now: () => NOW });
    expect(status.journal.state).toBe('ok');
    expect(status.journal.skipped).toBeUndefined();
    expect('skipped' in projectSlackBridgeStatus(status).journal).toBe(false);
  });

  it('the all-ignored next step is not claimed over a degraded journal', () => {
    const p = setup();
    // One valid ignored row plus one damaged row: verified evidence says
    // "all ignored" but the skipped row could hide an ingest.
    mkdirSync(join(p.runsDir, 'slack-bridge'), { recursive: true, mode: 0o700 });
    writeFileSync(slackJournalPath(p.runsDir), `${VALID}\n{"at":"bad-json",\n`, { mode: 0o600 });
    writeFileSync(p.configPath, `[team]
identities = [
  { channel = "slack", id = "U0FAKE0199" },
]

[slack]
team_id = "T0FAKE0199"
own_user_id = "U0FAKE0100"
own_bot_id = "B0FAKE0100"
bot_token_ref = "phm_SLACK_AGENTNET_BOT_TOKEN"
app_token_ref = "phm_SLACK_AGENTNET_APP_TOKEN"

[[slack.map]]
topic = "leaders"
channel = "C0FAKE0101"
`, { mode: 0o600 });
    const status = buildSlackBridgeStatus({ ...p, now: () => NOW });
    expect(status.ready).toBe(true);
    expect(status.journal.state).toBe('degraded');
    expect(status.journal.skipped).toBe(1);
    expect(status.journal.ignored).toBe(1);
    expect(status.journal.ingested).toBe(0);
    expect(status.next).toBe('mapping is ready; run phm channels slack probe --json for authenticated identity, then phm channels slack run --seconds 60 --json');
  });

  it('readSlackRequestTrace carries journalSkipped and the trace CLI names the dropped rows', async () => {
    const p = setup();
    writeDamagedJournal(p.runsDir);
    const trace = readSlackRequestTrace({ runsDir: p.runsDir, stateRoot: p.stateRoot, now: () => NOW });
    expect(trace.sources.journal).toBe('degraded');
    expect(trace.journalSkipped).toBe(3);
    expect('journalProjectionOmitted' in trace).toBe(false);

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await cmdFleetSlackTrace([], { readTrace: () => answeredTrace(3), now: () => NOW });
    expect(code).toBe(1);
    const out = log.mock.calls.map((c) => String(c[0])).join('\n');
    expect(out).toContain('journal skipped 3 damaged stored rows');
    const json = await cmdFleetSlackTrace(['--json'], { readTrace: () => answeredTrace(3), now: () => NOW });
    expect(json).toBe(1);
    expect(JSON.parse(String(log.mock.calls.at(-1)![0])).journalSkipped).toBe(3);
  });

  it('a clean trace omits journalSkipped and still exits 0', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await cmdFleetSlackTrace([], { readTrace: () => answeredTrace(), now: () => NOW });
    expect(code).toBe(0);
    const trace = answeredTrace();
    expect('journalSkipped' in trace).toBe(false);
  });

  it('fleet slack-evidence carries journalSkipped through the bundle and refuses exit 0', async () => {
    const bundle = (skipped?: number) => ({
      schema: 'phantom.fleet.slack-evidence.v1' as const,
      scope: 'test scope', thread: THREAD, collectionScope: { thread: THREAD },
      asOf: NOW.toISOString(),
      rows: [{ at: AT, channelId: CH, threadTs: THREAD, messageTs: MSG, ingress: 'posted' as const, outcome: 'answered' as const, replyTs: REPLY }],
      counts: { total: 1, answered: 1, uncertain: 0, busFailed: 0, unanswered: 0 },
      sources: { journal: skipped !== undefined ? 'degraded' as const : 'ok' as const, sends: 'ok' as const },
      ...(skipped !== undefined ? { journalSkipped: skipped } : {}),
    }) as ReturnType<typeof readSlackEvidenceBundle>;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const complete = await cmdFleetSlackEvidence(['--thread', THREAD, '--json'], { readBundle: () => bundle() });
    expect(complete).toBe(0);
    const skipped = await cmdFleetSlackEvidence(['--thread', THREAD, '--json'], { readBundle: () => bundle(2) });
    expect(skipped).toBe(1);
  });

  it('the verse comms-status slackReplies slice carries journalSkipped and degrades its source', async () => {
    const replies = (over: Partial<SlackBridgeStatus['replies']>): SlackBridgeStatus['replies'] => ({
      state: 'degraded', answered: 3, unanswered: 1, oldestUnansweredAt: null, uncertainSends: 0,
      unverified: 0, uncertainRequests: 0, rejected: 0, futureDated: 0, unansweredSample: [],
      busFailed: 0, busFailedSample: [], ...over,
    });
    const verseRuns = mkdtempSync(join(tmpdir(), 'slack-skipped-verse-'));
    roots.push(verseRuns);
    const api = createFleetCommsStatusApi({
      runsDir: verseRuns,
      now: () => NOW,
      channelHealth: async () => ({ schemaVersion: 1, asOf: NOW.toISOString(), channels: [] }),
      slackReplies: () => ({ replies: replies({}), journalSkipped: 3 }),
    });
    let status = 404, text = '';
    const res = { writeHead(code: number) { status = code; return this; }, end(body: string) { text = body; } } as unknown as ServerResponse;
    await api({ cfg: {}, allowDispatch: true } as VerseApiContext, new PassThrough() as unknown as IncomingMessage, res, VERSE_FLEET_COMMS_STATUS_PATH, 'GET');
    expect(status).toBe(200);
    const body = JSON.parse(text);
    expect(body.slackReplies).toMatchObject({ state: 'degraded', answered: 3, journalSkipped: 3 });
    expect(body.sources.slackReplies).toBe('degraded');
  });

  it('fleet_slack_replies MCP evidence carries journalSkipped from a real damaged journal', async () => {
    const p = setup();
    writeDamagedJournal(p.runsDir);
    vi.stubEnv('ASHLR_RUNS_DIR', p.runsDir);
    vi.stubEnv('ASHLR_HOME', join(p.runsDir, '..', 'ashlr-home'));
    vi.stubEnv('HOME', join(p.runsDir, '..', 'home'));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = createFleetServer({ status: async () => ({}), loop: async () => ({}) });
    const client = new Client({ name: 'slack-skipped-mcp', version: '1.0.0' });
    try {
      await server.connect(serverSide);
      await client.connect(clientSide);
      const result = await client.callTool({ name: 'fleet_slack_replies', arguments: {} });
      expect(result.isError).toBeFalsy();
      const payload = JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
      expect(payload.journalSkipped).toBe(3);
      expect(payload.state).toBe('degraded');
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});
