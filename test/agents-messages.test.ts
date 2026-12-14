import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENTS_MESSAGES_USAGE, runAgentsMessagesCli } from '../src/cli/agents-messages.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import { buildAgentsMessages, formatAgentsMessagesText, readAgentsMessages, type AgentsMessages, type AgentsMessagesFlags } from '../src/core/fleet/agents-messages.js';
import { AGENT_MESSAGES_PATH, createFleetLiveMapApi } from '../src/core/verse/fleet-live-map-api.js';

const T0 = Date.UTC(2026, 10, 18, 12, 0, 0), NOW = T0 + 60_000;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
type Said = [at: number, from: string, to: string, body: Record<string, unknown>];
function store(said: Said[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'agents-messages-'));
  roots.push(root);
  said.forEach(([at, from, to, body], i) => expect(appendBusInbox({ id: `m${i}`, from, to, priority: 'P2', ttl: 86_400_000, body },
    { root, now: () => at }).status).toBe('posted'));
  return root;
}
const read = (root: string, input: AgentsMessagesFlags = {}) => {
  const result = readAgentsMessages(input, { root, now: () => NOW });
  if (!result.ok) throw new Error(result.error);
  return result.result;
};
const chat: Said[] = [[T0, 'leader', 'claude', { text: 'please look at the build', thread: 'build' }],
  [T0 + 1_000, 'claude', 'leader', { text: 'on it?' }], [T0 + 2_000, 'leader', 'claude', { text: 'thanks, next the docs' }]];

describe('phm agents messages', () => {
  it('an empty bus: no messages, no lines, schema and version in stable key order', () => {
    const none = read(store());
    expect(none).toEqual({ schema: 'agents.messages.v1', version: 1, generatedAt: '2026-11-18T12:01:00.000Z', since: '2026-11-18T11:01:00.000Z',
      source: 'missing', messages: [], pairs: [], matched: 0, omitted: 0, skipped: 0 });
    expect(Object.keys(none)).toEqual(['schema', 'version', 'generatedAt', 'since', 'source', 'messages', 'pairs', 'matched', 'omitted', 'skipped']);
    expect(formatAgentsMessagesText(none)).toBe('No agent-to-agent messages since 2026-11-18 11:01 UTC.');
  });

  it('two agents exchanging messages: newest first, map node ids, kinds and named threads only', () => {
    const result = read(store(chat));
    expect(result.messages).toEqual([
      { at: '2026-11-18T12:00:02.000Z', from: 'leader', to: 'lane:claude', kind: 'status', summary: 'thanks, next the docs', fromName: 'leader', toName: 'claude' },
      { at: '2026-11-18T12:00:01.000Z', from: 'lane:claude', to: 'leader', kind: 'ask', summary: 'on it?', fromName: 'claude', toName: 'leader' },
      { at: '2026-11-18T12:00:00.000Z', from: 'leader', to: 'lane:claude', kind: 'status', summary: 'please look at the build', threadId: 'build', fromName: 'leader', toName: 'claude' }]);
    expect(Object.keys(result.messages![2]!)).toEqual(['at', 'from', 'to', 'kind', 'summary', 'threadId', 'fromName', 'toName']);
    expect(formatAgentsMessagesText(result).split('\n')[0]).toBe('3 of 3 agent messages since 2026-11-18 11:01 UTC, newest first.');
  });

  it('a message to an agent the map does not draw reads unknown, with its label kept', () => {
    const result = read(store([[T0, 'claude', 'someone', { text: 'hello there' }], [T0 + 1, 'claude', 'RQ-ONE', { text: 'start' }]]));
    expect(result.messages!.map(m => [m.from, m.to, m.toName])).toEqual([['lane:claude', 'job:RQ-ONE', 'RQ-ONE'], ['lane:claude', 'unknown', 'someone']]);
    expect(formatAgentsMessagesText(result)).toContain('lane:claude -> someone (unknown): hello there');
  });

  it('caps each summary at 160 characters on one line', () => {
    const [message] = read(store([[T0, 'leader', 'claude', { text: `${'word '.repeat(60)}\nend` }]])).messages!;
    expect(message!.summary).toHaveLength(160);
    expect(message!.summary.endsWith('…')).toBe(true);
    expect(message!.summary).not.toContain('\n');
  });

  it('--since and --limit narrow the read; bad values are refused', () => {
    const root = store([[T0 - 2 * 3_600_000, 'leader', 'claude', { text: 'old news' }], ...chat]);
    expect(read(root).matched).toBe(3);
    expect(read(root, { since: '3h' }).matched).toBe(4);
    expect(read(root, { since: '30s' }).matched).toBe(0);
    expect(read(root, { limit: '1' })).toMatchObject({ matched: 3, omitted: 2, messages: [{ summary: 'thanks, next the docs' }] });
    expect(readAgentsMessages({ since: 'soon' }, { root })).toEqual({ ok: false, error: '--since takes 10m, 2h, 1d, epoch ms or an ISO time.' });
    expect(readAgentsMessages({ before: 'soon' }, { root })).toEqual({ ok: false, error: '--before takes 10m, 2h, 1d, epoch ms or an ISO time.' });
    expect(readAgentsMessages({ limit: '0' }, { root })).toEqual({ ok: false, error: '--limit takes 1..1024.' });
  });

  it('--before keeps only messages received strictly before its cutoff, composing with --since into one [since, before) window', () => {
    const root = store(chat);
    // before at T0+1500 drops the T0+2000 row; the T0 and T0+1000 rows stay.
    expect(read(root, { before: new Date(T0 + 1_500).toISOString() }).messages!.map(m => m.summary))
      .toEqual(['on it?', 'please look at the build']);
    expect(read(root, { before: new Date(T0 + 1_500).toISOString() }).matched).toBe(2);
    // A message stamped exactly at the cutoff drops — adjacent windows never double-count it.
    expect(read(root, { before: String(T0 + 2_000) }).matched).toBe(2);
    // [since, before): since after T0 keeps only the T0+1000 row inside the window.
    expect(read(root, { since: new Date(T0 + 500).toISOString(), before: new Date(T0 + 1_500).toISOString() }).messages!.map(m => m.summary))
      .toEqual(['on it?']);
    // An inverted window is an honest empty page, not an error.
    expect(read(root, { since: new Date(T0 + 2_000).toISOString(), before: new Date(T0 + 1_000).toISOString() }))
      .toMatchObject({ matched: 0, messages: [], pairs: [] });
    // pairs and matched reflect only the windowed rows.
    const windowed = read(root, { before: new Date(T0 + 1_500).toISOString() });
    expect(windowed.pairs!.map(p => `${p.from}->${p.to}`)).toEqual(['lane:claude->leader', 'leader->lane:claude']);
  });

  it('the shared phm messages filters narrow messages, matched and pairs alike', () => {
    const root = store([
      [T0, 'leader', 'claude', { text: 'please look at the build', thread: 'build' }],
      [T0 + 1_000, 'claude', 'leader', { text: 'on it?' }],
      [T0 + 2_000, 'leader', 'claude', { text: 'thanks, next the docs' }],
      [T0 + 3_000, 'claude', 'codex', { text: 'RQ-ONE-1 shipped the patch' }],
      [T0 + 4_000, 'codex', 'group:build:general', { kind: 'note', thread: 'build', text: 'build notes here' }],
      [T0 + 5_000, 'claude', 'leader', { text: 'answering you', inReplyTo: 'm1' }],
    ]);
    const summaries = (input: AgentsMessagesFlags) => read(root, input).messages!.map(m => m.summary);
    // --kind keeps one classified kind; --contains is the scrubbed-summary substring search.
    expect(summaries({ kind: 'ask' })).toEqual(['on it?']);
    expect(summaries({ kind: 'reply' })).toEqual(['answering you']);
    expect(summaries({ contains: 'DOCS' })).toEqual(['thanks, next the docs']);
    // --from/--exclude-from decide on the sender's routing label; --to decides
    // on the recipient's — the same addressed-to rule the flat bus reads apply.
    expect(summaries({ from: 'claude' })).toEqual(['answering you', 'RQ-ONE-1 shipped the patch', 'on it?']);
    expect(summaries({ excludeFrom: 'leader' })).toEqual(['answering you', 'build notes here', 'RQ-ONE-1 shipped the patch', 'on it?']);
    expect(summaries({ to: 'claude' })).toEqual(['thanks, next the docs', 'please look at the build']);
    expect(summaries({ to: 'leader' })).toEqual(['answering you', 'on it?']);
    expect(summaries({ to: 'codex', agent: 'claude' })).toEqual(['RQ-ONE-1 shipped the patch']);
    // --job keeps the traffic naming one job; --thread is the strict v2 note/context match.
    expect(summaries({ job: 'RQ-ONE-1' })).toEqual(['RQ-ONE-1 shipped the patch']);
    expect(summaries({ thread: 'build' })).toEqual(['build notes here']);
    // --channel keeps the room's posts; --in-reply-to keeps the citation;
    // --id keeps the one envelope carrying that wire id; --body-kind keeps
    // only bodies carrying that exact discriminator — the kindless mail
    // never matches.
    expect(summaries({ channel: 'build' })).toEqual(['build notes here']);
    // --topic keeps only the well-formed group:<room>:<topic> address's topic
    // component; composing with --channel narrows to one room AND one topic.
    expect(summaries({ topic: 'general' })).toEqual(['build notes here']);
    expect(summaries({ channel: 'build', topic: 'general' })).toEqual(['build notes here']);
    expect(summaries({ topic: 'gone' })).toEqual([]);
    expect(summaries({ inReplyTo: 'm1' })).toEqual(['answering you']);
    expect(summaries({ id: 'm1' })).toEqual(['on it?']);
    expect(summaries({ id: 'm-gone' })).toEqual([]);
    expect(summaries({ bodyKind: 'note' })).toEqual(['build notes here']);
    expect(summaries({ bodyKind: 'note', agent: 'codex' })).toEqual(['build notes here']);
    expect(summaries({ bodyKind: 'work.post' })).toEqual([]);
    // --agent/--with scope to the named participants.
    expect(read(root, { agent: 'codex' }).matched).toBe(2);
    expect(summaries({ agent: 'claude', with: 'codex' })).toEqual(['RQ-ONE-1 shipped the patch']);
    // matched and pairs count only the filtered set, --limit still pages it.
    const filtered = read(root, { from: 'claude', limit: '1' });
    expect(filtered).toMatchObject({ matched: 3 });
    expect(filtered.messages).toHaveLength(1);
    expect(filtered.pairs!.map(p => `${p.from}->${p.to}`)).toEqual(['lane:claude->leader', 'lane:claude->lane:codex']);
    // The same parser refuses what phm messages refuses.
    expect(readAgentsMessages({ with: 'codex' }, { root, now: () => NOW }))
      .toEqual({ ok: false, error: '--with takes the other agent and needs --agent.' });
    expect(readAgentsMessages({ kind: 'bogus' }, { root, now: () => NOW }))
      .toEqual({ ok: false, error: '--kind takes one of ask, reply, handoff, status, blocker.' });
    expect(readAgentsMessages({ bodyKind: 'has space' }, { root, now: () => NOW }))
      .toEqual({ ok: false, error: '--body-kind takes a body kind (printable, 1-128 chars).' });
    expect(readAgentsMessages({ result: 'released' }, { root, now: () => NOW }))
      .toEqual({ ok: false, error: '--result takes one of reserved, admitted, complete, failed.' });
    expect(readAgentsMessages({ topic: 'BAD TOPIC' }, { root, now: () => NOW }))
      .toEqual({ ok: false, error: '--topic takes a bus channel topic (a-z, 0-9, _ -; 1-32 chars).' });
  });

  it('the --result filter keeps only work.result receipts reporting that outcome', () => {
    const receipt = (at: number, outcome: string): Said => [at, 'worker', 'leader',
      { kind: 'work.result', jobId: 'RQ-RES1', claimKey: 'job:RQ-RES1',
        queueId: 'peer-work-0123456789abcdef0123456789abcdef',
        receiptId: 'pw-0123456789abcdef0123456789abcdef', outcome }];
    const root = store([
      receipt(T0, 'failed'), receipt(T0 + 1_000, 'complete'),
      // A work.release's own released/completed vocabulary and a kindless
      // note's outcome field never satisfy the kind-scoped match.
      [T0 + 2_000, 'worker', 'leader', { kind: 'work.release', claimKey: 'job:RQ-RES1', token: 'tok-1', outcome: 'released' }],
      [T0 + 3_000, 'worker', 'leader', { text: 'all done', outcome: 'failed' }],
    ]);
    const summaries = (input: AgentsMessagesFlags) => read(root, input).messages!.map(m => m.summary);
    expect(summaries({ result: 'failed' })).toEqual(['failed']);
    expect(summaries({ result: 'complete' })).toEqual(['complete']);
    expect(summaries({ result: 'admitted' })).toEqual([]);
    expect(summaries({ result: 'failed', agent: 'worker' })).toEqual(['failed']);
    expect(read(root, { result: 'failed' }).matched).toBe(1);
  });

  it('the --key filter keeps only bodies declaring a claim key overlapping it', () => {
    const root = store([
      [T0, 'leader', 'claude', { kind: 'work.post', jobId: 'RQ-KEY1', title: 'Parser fix',
        claimKeys: ['repo:ashlrai/phantom', 'queue:peer-work-abc'] }],
      [T0 + 1_000, 'claude', 'leader', { kind: 'work.claim', claimKey: 'repo:ashlrai/phantom', token: 'tok-1' }],
      [T0 + 2_000, 'codex', 'leader', { kind: 'work.release', claimKey: 'queue:peer-work-abc', token: 'tok-2', outcome: 'released' }],
      // A key-shaped string in free text is not a declaration.
      [T0 + 3_000, 'leader', 'claude', { text: 'claim repo:ashlrai/phantom when free' }],
    ]);
    const rows = (input: AgentsMessagesFlags) => read(root, input).messages!.map(m => `${m.from}->${m.to}`);
    // repo: overlaps the post's repo: claimKeys entry and the claim's own
    // claimKey; queue: overlaps the post's queue: entry and the release's.
    expect(rows({ key: 'repo:ashlrai/phantom' })).toEqual(['lane:claude->leader', 'leader->lane:claude']);
    expect(rows({ key: 'queue:peer-work-abc' })).toEqual(['lane:codex->leader', 'leader->lane:claude']);
    // A path query overlaps a declared whole-repo key in that repo.
    expect(read(root, { key: 'path:ashlrai/phantom:src/**' }).matched).toBe(2);
    expect(read(root, { key: 'repo:other/x' })).toMatchObject({ matched: 0, messages: [] });
    expect(read(root, { key: 'pr:ashlrai/phantom#7' })).toMatchObject({ matched: 0, messages: [] });
    // --key composes with the other filters on the same matched set.
    expect(rows({ key: 'repo:ashlrai/phantom', from: 'claude' })).toEqual(['lane:claude->leader']);
    expect(readAgentsMessages({ key: 'not-a-key' }, { root, now: () => NOW }))
      .toEqual({ ok: false, error: '--key takes a v2 claim key (repo:, path:, queue: or pr:).' });
  });

  it('the --repo filter keeps only bodies provably scoped to that repo', () => {
    const root = store([
      [T0, 'leader', 'claude', { kind: 'work.post', jobId: 'RQ-REP1', title: 'Parser fix', repo: 'a/b',
        claimKeys: ['repo:a/b', 'queue:peer-work-abc'] }],
      [T0 + 1_000, 'claude', 'leader', { kind: 'work.claim', claimKey: 'path:a/b:src/**', token: 'tok-1' }],
      [T0 + 2_000, 'codex', 'leader', { kind: 'work.release', claimKey: 'queue:peer-work-abc', token: 'tok-2', outcome: 'released' }],
      [T0 + 3_000, 'leader', 'claude', { kind: 'work.post', jobId: 'RQ-REP2', title: 'Other', repo: 'c/d', claimKeys: ['repo:c/d'] }],
      // A repo-shaped string in free text is not a declaration.
      [T0 + 4_000, 'leader', 'claude', { text: 'chat about a/b' }],
    ]);
    const rows = (input: AgentsMessagesFlags) => read(root, input).messages!.map(m => `${m.from}->${m.to}`);
    // a/b keeps the post's own repo slug and the path:-scoped claim key; the
    // queue:-only release, another repo's post and repo-less mail never match.
    expect(rows({ repo: 'a/b' })).toEqual(['lane:claude->leader', 'leader->lane:claude']);
    expect(rows({ repo: 'A/B' })).toEqual(['lane:claude->leader', 'leader->lane:claude']);
    expect(read(root, { repo: 'c/d' }).matched).toBe(1);
    expect(read(root, { repo: 'never/posted' })).toMatchObject({ matched: 0, messages: [] });
    // --repo composes with the other filters on the same matched set.
    expect(rows({ repo: 'a/b', from: 'claude' })).toEqual(['lane:claude->leader']);
    expect(readAgentsMessages({ repo: 'not-a-repo' }, { root, now: () => NOW }))
      .toEqual({ ok: false, error: '--repo takes an owner/name repo slug.' });
  });

  it('aggregates edge weights per node pair over the whole window, keeping the last 5 summaries', () => {
    const many: Said[] = Array.from({ length: 7 }, (_, i): Said => [T0 + i * 1_000, 'claude', 'RQ-ONE', { text: `step ${i}` }]);
    // Two labels the map does not draw pool under one unknown line.
    const result = read(store([...chat, ...many, [T0 + 9_000, 'claude', 'someone', { text: 'a' }], [T0 + 9_500, 'claude', 'another', { text: 'b' }]]), { limit: '2' });
    expect(result.messages).toHaveLength(2);
    expect(result.pairs!.map(p => [p.from, p.to, p.count])).toEqual([
      ['lane:claude', 'unknown', 2], ['lane:claude', 'job:RQ-ONE', 7], ['leader', 'lane:claude', 2], ['lane:claude', 'leader', 1]]);
    expect(result.pairs![1]!.recent.map(r => r.summary)).toEqual(['step 6', 'step 5', 'step 4', 'step 3', 'step 2']);
    expect(result.pairs![1]!.lastAt).toBe('2026-11-18T12:00:06.000Z');
  });

  it('a dead-letter notice is a delivery report, not agent mail', () => {
    const result = read(store([
      [T0, 'bus-router', 'bus.dead-letter', { protocol: { version: 1, kind: 'status' }, correlation_id: 'c-1',
        payload: { deadLetter: { id: 'lost', reason: 'exhausted' }, payloadDropped: false, envelope: null } }],
      [T0 + 1_000, 'leader', 'claude', { text: 'hi' }],
    ]));
    expect(result.matched).toBe(1);
    expect(result.messages!.map(m => m.summary)).toEqual(['hi']);
    expect(result.pairs!.map(p => `${p.from}->${p.to}`)).toEqual(['leader->lane:claude']);
  });

  it('an unreadable bus is unknown, not zero', () => {
    const result = buildAgentsMessages({ source: 'unavailable', matched: [], skipped: 2 }, { since: T0 }, NOW);
    expect(result).toMatchObject({ messages: null, pairs: null, matched: null, omitted: null, skipped: 2 });
    expect(formatAgentsMessagesText(result)).toBe('Agent messages: unknown (the agent bus could not be read).');
  });

  it('the CLI prints help, refuses bad usage and exits 0 on a read', async () => {
    const out: string[] = [], err: string[] = [];
    expect(await runAgentsMessagesCli(['--help'], line => out.push(line))).toBe(0);
    expect(out).toEqual([AGENTS_MESSAGES_USAGE]);
    expect(await runAgentsMessagesCli(['--limit'], () => {}, line => err.push(line))).toBe(2);
    expect(await runAgentsMessagesCli(['--since', 'later'], () => {}, line => err.push(line))).toBe(2);
    expect(err.at(-1)).toBe('--since takes 10m, 2h, 1d, epoch ms or an ISO time.');
    expect(await runAgentsMessagesCli(['--before', 'later'], () => {}, line => err.push(line))).toBe(2);
    expect(err.at(-1)).toBe('--before takes 10m, 2h, 1d, epoch ms or an ISO time.');
    expect(await runAgentsMessagesCli(['--before'], () => {}, line => err.push(line))).toBe(2);
    expect(await runAgentsMessagesCli(['--before', '1h', '--before', '2h'], () => {}, line => err.push(line))).toBe(2);
  });

  it('the CLI answers a --json usage failure with the agents.messages.v1 envelope on stdout', async () => {
    const out: string[] = [], err: string[] = [];
    // --json can sit after the flag that fails, so the refusal reads raw argv.
    expect(await runAgentsMessagesCli(['--bogus', '--json'], line => out.push(line), line => err.push(line))).toBe(2);
    expect(JSON.parse(out.join('\n'))).toEqual({ schema: 'agents.messages.v1', readOnly: true, error: expect.stringContaining('Usage: phm agents messages') });
    expect(err.join('\n')).toContain('Usage: phm agents messages');
    // A bad flag value the core read refuses gets the same envelope.
    out.length = 0; err.length = 0;
    expect(await runAgentsMessagesCli(['--since', 'later', '--json'], line => out.push(line), line => err.push(line))).toBe(2);
    expect(JSON.parse(out.join('\n'))).toEqual({ schema: 'agents.messages.v1', readOnly: true, error: '--since takes 10m, 2h, 1d, epoch ms or an ISO time.' });
    // Without --json the refusal stays text on stderr and stdout stays empty.
    out.length = 0; err.length = 0;
    expect(await runAgentsMessagesCli(['--bogus'], line => out.push(line), line => err.push(line))).toBe(2);
    expect(out).toEqual([]);
    expect(err.join('\n')).toContain('Usage: phm agents messages');
  });

  it('the CLI --frame prints the timeline as a bounded untrusted block and carries it as framed in JSON', async () => {
    const root = store(chat);
    const options = { root, now: () => NOW };
    const out: string[] = [], err: string[] = [];
    // The human read is the bare framed block.
    expect(await runAgentsMessagesCli(['--frame', 'claude'], line => out.push(line), line => err.push(line), options)).toBe(0);
    const block = out.join('\n');
    expect(block).toContain('BEGIN UNTRUSTED AGENT BUS TIMELINE');
    expect(block).toContain('please look at the build');
    expect(block).toContain('END UNTRUSTED AGENT BUS TIMELINE');
    expect(block).not.toContain('"schema"');
    // --json carries the block as `framed` beside the full projection.
    const json: string[] = [];
    expect(await runAgentsMessagesCli(['--frame', 'grok', '--json'], line => json.push(line), line => err.push(line), options)).toBe(0);
    const parsed = JSON.parse(json.join('\n')) as { schema: string; framed: string };
    expect(parsed.schema).toBe('agents.messages.v1');
    expect(parsed.framed).toContain('BEGIN UNTRUSTED AGENT BUS TIMELINE');
    expect(parsed.framed).toContain('please look at the build');
    // A bad cli or a repeated flag is a usage error before any store read.
    expect(await runAgentsMessagesCli(['--frame', 'gemini'], () => {}, line => err.push(line), options)).toBe(2);
    expect(await runAgentsMessagesCli(['--frame', 'claude', '--frame', 'grok'], () => {}, line => err.push(line), options)).toBe(2);
    expect(await runAgentsMessagesCli(['--frame'], () => {}, line => err.push(line), options)).toBe(2);
  });

  it('the API serves the same read and refuses unknown params', async () => {
    const root = store(chat);
    const api = createFleetLiveMapApi(async () => { throw new Error('unused'); }, () => null, input => readAgentsMessages(input, { root, now: () => NOW }));
    const call = async (url: string) => {
      let status = 0, body = '';
      const res = { writeHead: (code: number) => { status = code; return res; }, setHeader: () => res, end: (text?: string) => { body = text ?? ''; }, statusCode: 0 };
      const handled = await api({ readSession: { expiresAt: Date.now() + 60_000 } } as never, { url, headers: {} } as never, res as never, AGENT_MESSAGES_PATH, 'GET');
      return { handled, status: status || res.statusCode, body: body ? JSON.parse(body) as AgentsMessages & { error?: string } : null };
    };
    const ok = await call(`${AGENT_MESSAGES_PATH}?since=1h&limit=1`);
    expect(ok).toMatchObject({ handled: true, status: 200, body: { schema: 'agents.messages.v1', version: 1, matched: 3 } });
    expect(ok.body!.messages).toHaveLength(1);
    const windowed = await call(`${AGENT_MESSAGES_PATH}?before=${encodeURIComponent(new Date(T0 + 1_500).toISOString())}`);
    expect(windowed).toMatchObject({ handled: true, status: 200, body: { matched: 2 } });
    expect(windowed.body!.messages!.map(m => m.summary)).toEqual(['on it?', 'please look at the build']);
    const filtered = await call(`${AGENT_MESSAGES_PATH}?from=leader`);
    expect(filtered).toMatchObject({ handled: true, status: 200, body: { matched: 2 } });
    expect(filtered.body!.messages!.map(m => m.summary)).toEqual(['thanks, next the docs', 'please look at the build']);
    const addressed = await call(`${AGENT_MESSAGES_PATH}?to=claude`);
    expect(addressed).toMatchObject({ handled: true, status: 200, body: { matched: 2 } });
    expect(addressed.body!.messages!.map(m => m.summary)).toEqual(['thanks, next the docs', 'please look at the build']);
    const threaded = await call(`${AGENT_MESSAGES_PATH}?kind=ask`);
    expect(threaded).toMatchObject({ handled: true, status: 200, body: { matched: 1 } });
    const byId = await call(`${AGENT_MESSAGES_PATH}?id=m1`);
    expect(byId).toMatchObject({ handled: true, status: 200, body: { matched: 1 } });
    expect(byId.body!.messages!.map(m => m.summary)).toEqual(['on it?']);
    const byBodyKind = await call(`${AGENT_MESSAGES_PATH}?bodyKind=note`);
    expect(byBodyKind).toMatchObject({ handled: true, status: 200, body: { matched: 0 } });
    const byResult = await call(`${AGENT_MESSAGES_PATH}?result=failed`);
    expect(byResult).toMatchObject({ handled: true, status: 200, body: { matched: 0 } });
    const byKey = await call(`${AGENT_MESSAGES_PATH}?key=repo%3Aashlrai%2Fphantom`);
    expect(byKey).toMatchObject({ handled: true, status: 200, body: { matched: 0 } });
    const byRepo = await call(`${AGENT_MESSAGES_PATH}?repo=a%2Fb`);
    expect(byRepo).toMatchObject({ handled: true, status: 200, body: { matched: 0 } });
    expect((await call(`${AGENT_MESSAGES_PATH}?bogus=1`)).status).toBe(400);
    expect((await call(`${AGENT_MESSAGES_PATH}?key=not-a-key`)).status).toBe(400);
    expect((await call(`${AGENT_MESSAGES_PATH}?key=repo%3Aa%2Fb&key=repo%3Ac%2Fd`)).status).toBe(400);
    expect((await call(`${AGENT_MESSAGES_PATH}?repo=not-a-repo`)).status).toBe(400);
    expect((await call(`${AGENT_MESSAGES_PATH}?repo=a%2Fb&repo=c%2Fd`)).status).toBe(400);
    expect((await call(`${AGENT_MESSAGES_PATH}?id=has%20space`)).status).toBe(400);
    expect((await call(`${AGENT_MESSAGES_PATH}?to=has%20space`)).status).toBe(400);
    expect((await call(`${AGENT_MESSAGES_PATH}?bodyKind=has%20space`)).status).toBe(400);
    expect((await call(`${AGENT_MESSAGES_PATH}?result=released`)).status).toBe(400);
    expect((await call(`${AGENT_MESSAGES_PATH}?id=a&id=b`)).status).toBe(400);
    expect((await call(`${AGENT_MESSAGES_PATH}?since=never`)).body!.error).toContain('--since');
    expect((await call(`${AGENT_MESSAGES_PATH}?before=never`)).body!.error).toContain('--before');
    expect((await call(`${AGENT_MESSAGES_PATH}?before=1h&before=2h`)).status).toBe(400);
  });
});
