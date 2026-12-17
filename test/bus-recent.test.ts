import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdBusRecent } from '../src/cli/bus-recent.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import { BUS_RECENT_SCHEMA, buildBusRecent, formatBusRecentText, readBusRecent, type BusRecent } from '../src/core/fleet/bus-recent.js';
import type { AgentsMessages } from '../src/core/fleet/agents-messages.js';

const T0 = Date.UTC(2026, 10, 18, 12, 0, 0), NOW = T0 + 60_000;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
type Said = [at: number, from: string, to: string, text: string];
function store(said: Said[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'bus-recent-'));
  roots.push(root);
  said.forEach(([at, from, to, text], i) => expect(appendBusInbox({ id: `m${i}`, from, to, priority: 'P2', ttl: 86_400_000, body: { text } }, { root, now: () => at }).status).toBe('posted'));
  return root;
}
const read = (root: string, since?: string, before?: string): BusRecent => {
  const r = readBusRecent({ since, before }, { root, now: () => NOW });
  if (!r.ok) throw new Error(r.error);
  return r.result;
};

describe('phm bus recent', () => {
  it('an empty bus reads "No messages yet." with a schema id and an as_of time', () => {
    const none = read(store());
    expect(none).toEqual({ schema: BUS_RECENT_SCHEMA, as_of: '2026-11-18T12:01:00.000Z', messages: [], matched: 0, omitted: 0, skipped: 0 });
    expect(formatBusRecentText(none)).toBe('No messages yet.');
  });

  it('a busy bus lists every message newest first, by routing label, in stable key order', () => {
    const busy = read(store([[T0, 'leader', 'claude', 'please look at the build'], [T0 + 1_000, 'claude', 'leader', 'on it?'], [T0 + 2_000, 'claude', 'RQ-ONE', 'start the docs']]));
    expect(busy.messages!.map(m => `${m.from}>${m.to}`)).toEqual(['claude>RQ-ONE', 'claude>leader', 'leader>claude']);
    expect(Object.keys(busy.messages![0]!)).toEqual(['at', 'from', 'to', 'kind', 'summary']);
    expect(Object.keys(busy)).toEqual(['schema', 'as_of', 'messages', 'matched', 'omitted', 'skipped']);
    expect(busy.matched).toBe(3);
    expect(busy.omitted).toBe(0);
    expect(busy.skipped).toBe(0);
  });

  it('a message to an agent the map does not draw is still listed', () => {
    expect(read(store([[T0, 'claude', 'someone', 'hello there']])).messages).toMatchObject([{ from: 'claude', to: 'someone', summary: 'hello there' }]);
  });

  it('cuts each summary to 100 characters on one line', () => {
    const [m] = read(store([[T0, 'leader', 'claude', `${'word '.repeat(60)}\nend`]])).messages!;
    expect(m!.summary.length).toBeLessThanOrEqual(100);
    expect(m!.summary.endsWith('…')).toBe(true);
    expect(m!.summary).not.toContain('\n');
  });

  it('--since drops older messages and a bad one is a usage error', () => {
    const root = store([[T0 - 600_000, 'leader', 'claude', 'old news'], [T0, 'leader', 'claude', 'fresh']]);
    expect(read(root, '5m').messages).toHaveLength(1);
    expect(read(root, '1h').messages).toHaveLength(2);
    expect(readBusRecent({ since: 'soon' }, { root, now: () => NOW })).toEqual({ ok: false, error: '--since takes 10m, 2h, 1d, epoch ms or an ISO time.' });
    expect(readBusRecent({ before: 'soon' }, { root, now: () => NOW })).toEqual({ ok: false, error: '--before takes 10m, 2h, 1d, epoch ms or an ISO time.' });
  });

  it('--before keeps only messages received strictly before its cutoff, composing with --since into one window', () => {
    const root = store([[T0 - 600_000, 'leader', 'claude', 'old news'], [T0, 'leader', 'claude', 'first'], [T0 + 1_000, 'claude', 'leader', 'second'], [T0 + 2_000, 'claude', 'codex', 'third']]);
    // before at T0+1500 drops the T0+2000 row; the T0+1000 row stays.
    expect(read(root, undefined, new Date(T0 + 1_500).toISOString()).messages!.map(m => m.summary)).toEqual(['second', 'first']);
    // A message stamped exactly at the cutoff drops — adjacent windows never double-count it.
    expect(read(root, undefined, String(T0 + 2_000)).messages!.map(m => m.summary)).toEqual(['second', 'first']);
    // [since, before): since after T0 keeps only the second row inside the window.
    expect(read(root, new Date(T0 + 500).toISOString(), new Date(T0 + 1_500).toISOString()).messages!.map(m => m.summary)).toEqual(['second']);
    // An inverted window is an honest empty page, not an error.
    expect(read(root, new Date(T0 + 2_000).toISOString(), new Date(T0 + 1_000).toISOString()).messages).toEqual([]);
  });

  it('the shared phm messages filters narrow the digest too', () => {
    const root = store([[T0, 'leader', 'claude', 'please look at the build'], [T0 + 1_000, 'claude', 'leader', 'on it?'], [T0 + 2_000, 'claude', 'codex', 'RQ-ONE-1 shipped']]);
    const kind = readBusRecent({ kind: 'ask' }, { root, now: () => NOW });
    expect(kind.ok && kind.result.messages!.map(m => m.summary)).toEqual(['on it?']);
    const from = readBusRecent({ from: 'claude' }, { root, now: () => NOW });
    expect(from.ok && from.result.messages).toHaveLength(2);
    const job = readBusRecent({ job: 'RQ-ONE-1' }, { root, now: () => NOW });
    expect(job.ok && job.result.messages!.map(m => m.summary)).toEqual(['RQ-ONE-1 shipped']);
    const byId = readBusRecent({ id: 'm1' }, { root, now: () => NOW });
    expect(byId.ok && byId.result.messages!.map(m => m.summary)).toEqual(['on it?']);
    // --to decides on the recipient's routing label.
    const to = readBusRecent({ to: 'claude' }, { root, now: () => NOW });
    expect(to.ok && to.result.messages!.map(m => m.summary)).toEqual(['please look at the build']);
    const toLeader = readBusRecent({ to: 'leader' }, { root, now: () => NOW });
    expect(toLeader.ok && toLeader.result.messages!.map(m => m.summary)).toEqual(['on it?']);
    expect(readBusRecent({ with: 'codex' }, { root, now: () => NOW }))
      .toEqual({ ok: false, error: '--with takes the other agent and needs --agent.' });
  });

  it('the body-kind filter keeps only bodies carrying that discriminator', () => {
    const root = store();
    const post = (id: string, at: number, body: Record<string, unknown>) =>
      expect(appendBusInbox({ id, from: 'claude', to: 'leader', priority: 'P2', ttl: 86_400_000, body },
        { root, now: () => at }).status).toBe('posted');
    post('k1', T0, { text: 'kindless mail' });
    post('k2', T0 + 1_000, { kind: 'note', text: 'a note' });
    post('k3', T0 + 2_000, { kind: 'work.post', jobId: 'RQ-BKR', title: 'ship it', repo: 'a/b',
      provider: 'devin', claimKeys: ['repo:a/b'] });
    const notes = readBusRecent({ bodyKind: 'note' }, { root, now: () => NOW });
    expect(notes.ok && notes.result.messages!.map(m => m.summary)).toEqual(['a note']);
    const posts = readBusRecent({ bodyKind: 'work.post' }, { root, now: () => NOW });
    expect(posts.ok && posts.result.messages).toHaveLength(1);
    // A discriminator no body carries is an honest empty page; a malformed
    // value is refused like every other bus read's body-kind filter.
    const none = readBusRecent({ bodyKind: 'wake' }, { root, now: () => NOW });
    expect(none.ok && none.result.messages).toEqual([]);
    expect(readBusRecent({ bodyKind: 'has space' }, { root, now: () => NOW }))
      .toEqual({ ok: false, error: '--body-kind takes a body kind (printable, 1-128 chars).' });
  });

  it('the result filter keeps only work.result receipts reporting that outcome', () => {
    const root = store();
    const post = (id: string, at: number, body: Record<string, unknown>) =>
      expect(appendBusInbox({ id, from: 'claude', to: 'leader', priority: 'P2', ttl: 86_400_000, body },
        { root, now: () => at }).status).toBe('posted');
    const receipt = (id: string, at: number, outcome: string) => post(id, at,
      { kind: 'work.result', jobId: 'RQ-RES1', claimKey: 'job:RQ-RES1',
        queueId: 'peer-work-0123456789abcdef0123456789abcdef',
        receiptId: 'pw-0123456789abcdef0123456789abcdef', outcome });
    receipt('w1', T0, 'failed');
    receipt('w2', T0 + 1_000, 'complete');
    post('rel1', T0 + 2_000, { kind: 'work.release', claimKey: 'job:RQ-RES1', token: 'tok-1', outcome: 'released' });
    const failed = readBusRecent({ result: 'failed' }, { root, now: () => NOW });
    expect(failed.ok && failed.result.messages!.map(m => m.summary)).toEqual(['failed']);
    const complete = readBusRecent({ result: 'complete' }, { root, now: () => NOW });
    expect(complete.ok && complete.result.messages!.map(m => m.summary)).toEqual(['complete']);
    const none = readBusRecent({ result: 'admitted' }, { root, now: () => NOW });
    expect(none.ok && none.result.messages).toEqual([]);
    // An outcome outside the work-result vocabulary is a usage error, never
    // a silent empty page — the same refusal the work feed's --result gives.
    expect(readBusRecent({ result: 'released' }, { root, now: () => NOW }))
      .toEqual({ ok: false, error: '--result takes one of reserved, admitted, complete, failed.' });
  });

  it('the key filter keeps only bodies declaring a claim key overlapping it', () => {
    const root = store();
    const post = (id: string, at: number, body: Record<string, unknown>) =>
      expect(appendBusInbox({ id, from: 'claude', to: 'leader', priority: 'P2', ttl: 86_400_000, body },
        { root, now: () => at }).status).toBe('posted');
    post('k1', T0, { kind: 'work.post', jobId: 'RQ-KEY1', title: 'ship it', repo: 'a/b',
      claimKeys: ['repo:a/b', 'queue:peer-work-abc'] });
    post('k2', T0 + 1_000, { kind: 'work.claim', claimKey: 'repo:a/b', token: 'tok-1' });
    post('k3', T0 + 2_000, { kind: 'work.release', claimKey: 'queue:peer-work-abc', token: 'tok-2', outcome: 'released' });
    post('k4', T0 + 3_000, { text: 'claim repo:a/b when free' });
    // repo: overlaps the post's repo: entry and the claim's own claimKey;
    // queue: overlaps the post's queue: entry and the release's; a path
    // query overlaps the declared whole-repo key. The kindless note's
    // key-shaped text is not a declaration and never matches.
    expect(readBusRecent({ key: 'repo:a/b' }, { root, now: () => NOW }))
      .toMatchObject({ ok: true, result: { matched: 2 } });
    expect(readBusRecent({ key: 'queue:peer-work-abc' }, { root, now: () => NOW }))
      .toMatchObject({ ok: true, result: { matched: 2 } });
    expect(readBusRecent({ key: 'path:a/b:src/**' }, { root, now: () => NOW }))
      .toMatchObject({ ok: true, result: { matched: 2 } });
    expect(readBusRecent({ key: 'repo:other/x' }, { root, now: () => NOW }))
      .toMatchObject({ ok: true, result: { matched: 0, messages: [] } });
    // A malformed claim key is a usage error, never a silent empty page —
    // the same refusal every other bus read's key filter gives.
    expect(readBusRecent({ key: 'not-a-key' }, { root, now: () => NOW }))
      .toEqual({ ok: false, error: '--key takes a v2 claim key (repo:, path:, queue: or pr:).' });
  });

  it('the repo filter keeps only bodies provably scoped to that repo', () => {
    const root = store();
    const post = (id: string, at: number, body: Record<string, unknown>) =>
      expect(appendBusInbox({ id, from: 'claude', to: 'leader', priority: 'P2', ttl: 86_400_000, body },
        { root, now: () => at }).status).toBe('posted');
    post('r1', T0, { kind: 'work.post', jobId: 'RQ-REP1', title: 'ship it', repo: 'a/b',
      claimKeys: ['repo:a/b', 'queue:peer-work-abc'] });
    post('r2', T0 + 1_000, { kind: 'work.claim', claimKey: 'path:a/b:src/**', token: 'tok-1' });
    post('r3', T0 + 2_000, { kind: 'work.release', claimKey: 'queue:peer-work-abc', token: 'tok-2', outcome: 'released' });
    post('r4', T0 + 3_000, { kind: 'work.post', jobId: 'RQ-REP2', title: 'other', repo: 'c/d', claimKeys: ['repo:c/d'] });
    post('r5', T0 + 4_000, { text: 'chat about a/b' });
    // a/b keeps the post's own repo slug and the path:-scoped claim key; the
    // queue:-only release, another repo's post and repo-less mail never match.
    expect(readBusRecent({ repo: 'a/b' }, { root, now: () => NOW }))
      .toMatchObject({ ok: true, result: { matched: 2 } });
    expect(readBusRecent({ repo: 'A/B' }, { root, now: () => NOW }))
      .toMatchObject({ ok: true, result: { matched: 2 } });
    expect(readBusRecent({ repo: 'c/d' }, { root, now: () => NOW }))
      .toMatchObject({ ok: true, result: { matched: 1 } });
    expect(readBusRecent({ repo: 'never/posted' }, { root, now: () => NOW }))
      .toMatchObject({ ok: true, result: { matched: 0, messages: [] } });
    // A malformed repo slug is a usage error, never a silent empty page —
    // the same refusal every other bus read's repo filter gives.
    expect(readBusRecent({ repo: 'not-a-repo' }, { root, now: () => NOW }))
      .toEqual({ ok: false, error: '--repo takes an owner/name repo slug.' });
  });

  it('reports the true filtered total as matched and counts damaged rows as skipped', () => {
    const root = store([[T0, 'leader', 'claude', 'first'], [T0 + 1_000, 'claude', 'leader', 'second'], [T0 + 2_000, 'codex', 'claude', 'third']]);
    // matched counts every filter-kept row, not only the listed page.
    const all = read(root);
    expect(all.matched).toBe(3);
    const filtered = readBusRecent({ to: 'claude' }, { root, now: () => NOW });
    expect(filtered.ok && filtered.result.matched).toBe(2);
    expect(filtered.ok && filtered.result.messages).toHaveLength(2);
    // A damaged retained row is skipped and counted, never silently dropped.
    const file = join(root, 'bus-inbox', 'messages.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8')) as { rows: unknown[] };
    snapshot.rows.splice(1, 0, { cursor: 'x', receivedAt: T0, envelope: { id: 'broken' } });
    writeFileSync(file, JSON.stringify(snapshot), { mode: 0o600 });
    const damaged = read(root);
    expect(damaged.skipped).toBe(1);
    expect(damaged.matched).toBe(3);
    expect(damaged.messages).toHaveLength(3);
    const text = formatBusRecentText(damaged);
    expect(text).toContain('3 of 3 messages, newest first.');
    expect(text).toContain('Skipped 1 damaged bus record.');
  });

  it('--limit bounds the shown page while matched and omitted keep the true filtered totals', async () => {
    const root = store([[T0, 'leader', 'claude', 'first'], [T0 + 1_000, 'claude', 'leader', 'second'], [T0 + 2_000, 'codex', 'claude', 'third']]);
    // No --limit keeps the whole bounded window, the digest's standing contract.
    expect(read(root).messages).toHaveLength(3);
    const page = readBusRecent({ limit: '2' }, { root, now: () => NOW });
    expect(page.ok && page.result.messages!.map(m => m.summary)).toEqual(['third', 'second']);
    expect(page.ok && page.result.matched).toBe(3);
    expect(page.ok && page.result.omitted).toBe(1);
    // The page bound composes with the filters: two kept rows, one shown.
    const filtered = readBusRecent({ to: 'claude', limit: '1' }, { root, now: () => NOW });
    expect(filtered.ok && filtered.result.messages!.map(m => m.summary)).toEqual(['third']);
    expect(filtered.ok && filtered.result.matched).toBe(2);
    expect(filtered.ok && filtered.result.omitted).toBe(1);
    // A limit outside 1..1024 is a usage error, never a widened page.
    expect(readBusRecent({ limit: '0' }, { root, now: () => NOW }))
      .toEqual({ ok: false, error: '--limit takes 1..1024.' });
    expect(readBusRecent({ limit: '1025' }, { root, now: () => NOW }))
      .toEqual({ ok: false, error: '--limit takes 1..1024.' });
    expect(readBusRecent({ limit: 'ten' }, { root, now: () => NOW }))
      .toEqual({ ok: false, error: '--limit takes 1..1024.' });
    // The CLI accepts --limit too — the same page bound on argv — and a
    // repeated flag is a usage error like every other flag on this read.
    const out: string[] = [];
    expect(await cmdBusRecent(['--limit', '1', '--json'], t => out.push(t), () => {}, { root, now: () => NOW })).toBe(0);
    const parsed = JSON.parse(out.join('\n')) as BusRecent;
    expect(parsed.messages!.map(m => m.summary)).toEqual(['third']);
    expect(parsed.matched).toBe(3);
    expect(parsed.omitted).toBe(2);
    expect(await cmdBusRecent(['--limit', '1', '--limit', '2'], () => {}, () => {}, { root, now: () => NOW })).toBe(2);
  });

  it('an unreadable bus reports matched null beside messages null — unknown, never an invented count', () => {
    const unavailable: AgentsMessages = { schema: 'agents.messages.v1', version: 1,
      generatedAt: new Date(NOW).toISOString(), since: new Date(T0).toISOString(),
      source: 'unavailable', messages: null, pairs: null, matched: null, omitted: null, skipped: 2 };
    const recent = buildBusRecent(new Date(NOW).toISOString(), unavailable);
    expect(recent.messages).toBeNull();
    expect(recent.matched).toBeNull();
    expect(recent.omitted).toBeNull();
    expect(recent.skipped).toBe(2);
    expect(formatBusRecentText(recent)).toBe('Agent messages: unknown (the agent bus could not be read).');
  });

  it('the CLI: help exits 0, a bad flag exits 2', async () => {
    const lines: string[] = [];
    expect(await cmdBusRecent(['--help'], t => lines.push(t))).toBe(0);
    expect(lines[0]).toContain('phm bus recent');
    expect(await cmdBusRecent(['--nope'], () => {}, t => lines.push(t))).toBe(2);
    expect(await cmdBusRecent(['--since', '5m', '--since', '1h'], () => {}, () => {})).toBe(2);
    expect(await cmdBusRecent(['--kind', 'ask', '--kind', 'reply'], () => {}, () => {})).toBe(2);
    expect(await cmdBusRecent(['--from'], () => {}, () => {})).toBe(2);
  });

  it('the CLI answers a --json usage failure with the bus.recent.v1 envelope on stdout', async () => {
    const out: string[] = [], err: string[] = [];
    // --json can sit after the flag that fails, so the refusal reads raw argv.
    expect(await cmdBusRecent(['--bogus', '--json'], t => out.push(t), t => err.push(t))).toBe(2);
    expect(JSON.parse(out.join('\n'))).toEqual({ schema: 'bus.recent.v1', readOnly: true, error: expect.stringContaining('Usage: phm bus recent') });
    expect(err.join('\n')).toContain('Usage: phm bus recent');
    // A bad flag value the core read refuses gets the same envelope.
    out.length = 0; err.length = 0;
    expect(await cmdBusRecent(['--since', 'soon', '--json'], t => out.push(t), t => err.push(t))).toBe(2);
    expect(JSON.parse(out.join('\n'))).toEqual({ schema: 'bus.recent.v1', readOnly: true, error: '--since takes 10m, 2h, 1d, epoch ms or an ISO time.' });
    // Without --json the refusal stays text on stderr and stdout stays empty.
    out.length = 0; err.length = 0;
    expect(await cmdBusRecent(['--bogus'], t => out.push(t), t => err.push(t))).toBe(2);
    expect(out).toEqual([]);
    expect(err.join('\n')).toContain('Usage: phm bus recent');
  });

  it('the CLI --frame prints the digest as a bounded untrusted block and carries it as framed in JSON', async () => {
    const root = store([[T0, 'leader', 'claude', 'please look at the build'], [T0 + 1_000, 'claude', 'leader', 'on it?']]);
    const options = { root, now: () => NOW };
    const out: string[] = [], err: string[] = [];
    // The human read is the bare framed block.
    expect(await cmdBusRecent(['--frame', 'claude'], t => out.push(t), t => err.push(t), options)).toBe(0);
    const block = out.join('\n');
    expect(block).toContain('BEGIN UNTRUSTED AGENT BUS TIMELINE');
    expect(block).toContain('please look at the build');
    expect(block).toContain('END UNTRUSTED AGENT BUS TIMELINE');
    expect(block).not.toContain('"schema"');
    // --json carries the block as `framed` beside the full bus.recent.v1 projection.
    const json: string[] = [];
    expect(await cmdBusRecent(['--frame', 'grok', '--json'], t => json.push(t), t => err.push(t), options)).toBe(0);
    const parsed = JSON.parse(json.join('\n')) as { schema: string; framed: string };
    expect(parsed.schema).toBe('bus.recent.v1');
    expect(parsed.framed).toContain('BEGIN UNTRUSTED AGENT BUS TIMELINE');
    expect(parsed.framed).toContain('please look at the build');
    // A bad cli or a repeated/missing value is a usage error before any store read.
    expect(await cmdBusRecent(['--frame', 'gemini'], () => {}, t => err.push(t), options)).toBe(2);
    expect(await cmdBusRecent(['--frame', 'claude', '--frame', 'grok'], () => {}, t => err.push(t), options)).toBe(2);
    expect(await cmdBusRecent(['--frame'], () => {}, t => err.push(t), options)).toBe(2);
    expect(await cmdBusRecent(['--frame', '--json'], () => {}, t => err.push(t), options)).toBe(2);
  });
});
