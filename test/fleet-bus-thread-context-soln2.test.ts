import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetBusThread } from '../src/cli/fleet-bus-thread.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { appendBusInbox, scanBusInbox, type BusInboxReceipt, type BusInboxScan } from '../src/core/fleet/bus-inbox.js';
import { projectBusThread } from '../src/core/fleet/bus-thread-context.js';

const roots: string[] = [];
const envelope = (id: string, body: unknown = null, ttl = 1000) => ({ id, from: 'fake-a', to: 'fake-b', priority: 'P2', ttl, body });
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'bus-thread-')); roots.push(root);
  const options = { root, now: () => 100 };
  const post = (id: string, body: unknown = null, ttl = 1000) => expect(appendBusInbox(envelope(id, body, ttl), options).status).toBe('posted');
  const output = vi.fn(), error = vi.fn();
  const run = async (id: string, scan = scanBusInbox, now = 150) => {
    const code = await cmdFleetBusThread(['--id', id, '--json'], { root, now: () => now }, { scan, output, error });
    return { code, result: JSON.parse(output.mock.lastCall![0]) };
  };
  return { root, options, post, output, error, run };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it('returns cursor-ordered live descendants even when replies precede parents, using exact own correlations', async () => {
  const h = setup();
  h.post('nested', { inReplyTo: 'reply', text: 'fake nested' });
  h.post('unrelated', null);
  h.post('root', { text: 'fake root' });
  h.post('wrong-case', { inReplyTo: 'Root' });
  h.post('array', [{ inReplyTo: 'root' }]);
  h.post('other-shape', { nested: { inReplyTo: 'root' } });
  h.post('reply', { inReplyTo: 'root', text: '\u001b[31mfake' });
  h.post('expired-reply', { inReplyTo: 'root' }, 50);
  h.post('orphan', { inReplyTo: 'expired-reply' });
  const before = readFileSync(join(h.root, 'bus-inbox', 'messages.json'), 'utf8');
  const { code, result } = await h.run('root');
  expect(code).toBe(0);
  expect(result).toMatchObject({ schema: 'fleet.bus-thread.v1', requestedId: 'root', rootFound: true, scannedThrough: 9, complete: true, sourceFailure: null });
  expect(result.messages.map((row: BusInboxReceipt) => row.envelope.id)).toEqual(['nested', 'root', 'reply']);
  expect(result.messages[2].envelope.ttl).toBe(950);
  expect(readFileSync(join(h.root, 'bus-inbox', 'messages.json'), 'utf8')).toBe(before);
  expect((await h.run('Root')).result).toMatchObject({ rootFound: false, messages: [], complete: true });
  expect(await cmdFleetBusThread(['--id', 'root'], { ...h.options, now: () => 150 }, { output: h.output })).toBe(0);
  expect(h.output.mock.calls.at(-1)![0]).not.toContain('\u001b');
}, 60000);

it('finds a thread across the whole retained store in one scan and handles expired and missing roots', async () => {
  const h = setup();
  h.post('early-child', { inReplyTo: 'late-parent' });
  h.post('expired-root', null, 50);
  h.post('expired-root-child', { inReplyTo: 'expired-root' });
  for (let i = 0; i < 105; i++) h.post(`filler-${i}`);
  h.post('root'); h.post('late-parent', { inReplyTo: 'root' });
  const scan = vi.fn(scanBusInbox);
  const { code, result } = await h.run('root', scan);
  expect(code).toBe(0);
  // One atomic snapshot scan replaces the two-page strict walk: the whole
  // 110-cursor store is covered in a single read, and scannedThrough is the
  // store's high-water mark.
  expect(scan).toHaveBeenCalledTimes(1);
  expect(result.scannedThrough).toBe(110);
  expect(result.skipped).toBe(0);
  expect(result.messages.map((row: BusInboxReceipt) => row.envelope.id)).toEqual(['early-child', 'root', 'late-parent']);
  const failing: typeof scanBusInbox = () => ({ source: 'unavailable', rows: [], skipped: 0, highWater: null });
  const failed = await h.run('root', failing);
  expect(failed.code).toBe(1);
  expect(failed.result).toMatchObject({ rootFound: false, complete: false, sourceFailure: 'unavailable', scannedThrough: 0 });
  // An unreadable store leaves coverage unproven — skipped stays absent,
  // never an invented zero.
  expect(failed.result).not.toHaveProperty('skipped');
  for (const id of ['expired-root', 'missing']) {
    const missing = await h.run(id);
    expect(missing.code).toBe(1);
    expect(missing.result).toMatchObject({ rootFound: false, messages: [], complete: true, sourceFailure: null, skipped: 0 });
  }
}, 300000);

it('answers unavailable without claiming completeness when the store scan fails', async () => {
  const h = setup();
  const broken: typeof scanBusInbox = () => { throw new Error('scan failed'); };
  const result = await h.run('root', broken);
  expect(result.code).toBe(1);
  expect(result.result).toMatchObject({ complete: false, sourceFailure: 'unavailable', scannedThrough: 0 });
  expect(result.result).not.toHaveProperty('skipped');
});

it('skips a damaged retained row and counts it instead of failing the whole chain', async () => {
  const h = setup();
  h.post('d-root', { text: 'root' });
  h.post('d-reply', { inReplyTo: 'd-root', text: 'reply' });
  h.post('d-other', { text: 'unrelated' });
  // A clean scan verifies every row: skipped is the real zero, never absent.
  const clean = await h.run('d-root');
  expect(clean.result).toMatchObject({ rootFound: true, complete: true, skipped: 0 });
  expect(clean.result.messages.map((row: BusInboxReceipt) => row.envelope.id)).toEqual(['d-root', 'd-reply']);
  // Corrupting one retained row must not hide the surviving chain — the
  // strict paged read answered unavailable for the whole thread.
  const file = join(h.root, 'bus-inbox', 'messages.json');
  const snapshot = JSON.parse(readFileSync(file, 'utf8'));
  snapshot.rows[1].envelope = {};
  writeFileSync(file, JSON.stringify(snapshot));
  const damaged = await h.run('d-root');
  expect(damaged.code).toBe(0);
  expect(damaged.result).toMatchObject({ rootFound: true, complete: true, sourceFailure: null, skipped: 1 });
  expect(damaged.result.messages.map((row: BusInboxReceipt) => row.envelope.id)).toEqual(['d-root']);
  // Human output names the skipped coverage the same way every sibling read does.
  const text = vi.fn();
  expect(await cmdFleetBusThread(['--id', 'd-root'], { root: h.root, now: () => 150 }, { output: text })).toBe(0);
  expect(text.mock.calls.flat().join('\n')).toContain('Skipped 1 damaged bus record.');
  // A damaged file header still answers unavailable — skipped stays absent.
  writeFileSync(file, '{invalid', { mode: 0o600 });
  const broken = await h.run('d-root');
  expect(broken.code).toBe(1);
  expect(broken.result).toMatchObject({ rootFound: false, complete: false, sourceFailure: 'unavailable', scannedThrough: 0 });
  expect(broken.result).not.toHaveProperty('skipped');
});

it('drops messages that expire while the store is being read', async () => {
  const output = vi.fn(), now = vi.fn().mockReturnValueOnce(100).mockReturnValueOnce(150);
  const scan: typeof scanBusInbox = (): BusInboxScan => ({ source: 'available', skipped: 0, highWater: 1,
    rows: [{ cursor: 1, receivedAt: 100, envelope: envelope('root', null, 50) as BusInboxReceipt['envelope'] }] });
  expect(await cmdFleetBusThread(['--id', 'root', '--json'], { now }, { scan, output })).toBe(1);
  expect(JSON.parse(output.mock.lastCall![0])).toMatchObject({ rootFound: false, messages: [], complete: true });
});

it('guards cycles and only considers own plain-object data properties', () => {
  const row = (cursor: number, id: string, body: unknown): BusInboxReceipt => ({ cursor, receivedAt: 0, envelope: envelope(id, body) as BusInboxReceipt['envelope'] });
  const inherited = Object.create({ inReplyTo: 'a' });
  const rows = [row(3, 'b', { inReplyTo: 'a' }), row(1, 'a', { inReplyTo: 'b' }), row(2, 'bad', inherited), row(4, 'b', { inReplyTo: 'a' })];
  expect(projectBusThread(rows, 'a').map(r => r.envelope.id)).toEqual(['a', 'b']);
  expect(projectBusThread(rows, 'absent')).toEqual([]);
});

it('applies the shared bus-read filters to the projected chain members only', async () => {
  const h = setup();
  const postAt = (env: Record<string, unknown>, at: number) =>
    expect(appendBusInbox(env, { root: h.root, now: () => at }).status).toBe('posted');
  postAt({ id: 'root', from: 'fake-a', to: 'fake-b', priority: 'P2', ttl: 60_000,
    body: { kind: 'note', text: 'root ask', thread: 'rq-1' } }, 1000);
  postAt({ id: 'mid', from: 'fake-b', to: 'fake-a', priority: 'P2', ttl: 60_000,
    body: { inReplyTo: 'root', kind: 'note', text: 'alpha note', thread: 'rq-1' } }, 2000);
  postAt({ id: 'deep', from: 'fake-a', to: 'fake-b', priority: 'P0', ttl: 60_000,
    body: { inReplyTo: 'mid', kind: 'work.result', outcome: 'failed', jobId: 'RQ-9', text: 'result reply' } }, 3000);
  postAt({ id: 'chan', from: 'fake-b', to: 'group:ops:general', priority: 'P2', ttl: 60_000,
    body: { inReplyTo: 'root', kind: 'note', text: 'channel note' } }, 4000);
  postAt({ id: 'g-alerts', from: 'fake-b', to: 'group:ops:alerts', priority: 'P2', ttl: 60_000,
    body: { inReplyTo: 'root', kind: 'note', text: 'alerts note' } }, 4100);
  postAt({ id: 'g-dev', from: 'fake-b', to: 'group:dev:general', priority: 'P2', ttl: 60_000,
    body: { inReplyTo: 'root', kind: 'note', text: 'dev note' } }, 4200);
  postAt({ id: 'g-bare', from: 'fake-b', to: 'group:ops', priority: 'P2', ttl: 60_000,
    body: { inReplyTo: 'root', kind: 'note', text: 'bare room note' } }, 4300);
  postAt({ id: 'g-deep', from: 'fake-b', to: 'group:ops:general:deep', priority: 'P2', ttl: 60_000,
    body: { inReplyTo: 'root', kind: 'note', text: 'deep label note' } }, 4400);
  postAt({ id: 'other', from: 'fake-a', to: 'fake-b', priority: 'P2', ttl: 60_000,
    body: { inReplyTo: 'root', text: 'kindless other' } }, 5000);
  // An unrelated message stays out of the projection itself, filters or not.
  postAt({ id: 'sibling', from: 'fake-a', to: 'fake-b', priority: 'P2', ttl: 60_000,
    body: { inReplyTo: 'ghost', kind: 'note', text: 'not in root chain' } }, 6000);
  const runArgs = async (args: string[]) => {
    const output = vi.fn(), error = vi.fn();
    const code = await cmdFleetBusThread(['--id', 'root', '--json', ...args], { root: h.root, now: () => 7000 }, { output, error });
    return { code, result: JSON.parse(output.mock.lastCall?.[0] ?? 'null'), error: error.mock.calls.flat().join(' ') };
  };
  const ids = (result: { messages: BusInboxReceipt[] }) => result.messages.map(row => row.envelope.id);
  // The unfiltered baseline: cursor order, sibling excluded by the walk itself.
  const all = await runArgs([]);
  expect(all.code).toBe(0);
  expect(ids(all.result)).toEqual(['root', 'mid', 'deep', 'chan', 'g-alerts', 'g-dev', 'g-bare', 'g-deep', 'other']);
  // `total` is the unfiltered chain size: the 9 live members the inReplyTo
  // walk selected, equal to messages.length only when nothing was filtered.
  expect(all.result.total).toBe(9);
  expect(all.result.total).toBe(all.result.messages.length);
  // Sender include/exclude through exact labels (no registry in this root).
  expect(ids((await runArgs(['--from', 'fake-a'])).result)).toEqual(['root', 'deep', 'other']);
  expect(ids((await runArgs(['--exclude-from', 'fake-a'])).result))
    .toEqual(['mid', 'chan', 'g-alerts', 'g-dev', 'g-bare', 'g-deep']);
  expect(ids((await runArgs(['--to', 'fake-b'])).result)).toEqual(['root', 'deep', 'other']);
  // --with + --to is the pairwise exchange read every bus --with surface
  // shares: one endpoint a label of the --to agent, the other the peer's,
  // in either direction — so both legs of the fake-a↔fake-b dialogue list
  // (the a→b asks root/deep/other AND the b→a reply mid) while the
  // channel-addressed members drop: a group: to is a room, never an
  // identity label on either side. The pairwise replaces the --to
  // addressed-to narrowing — --to fake-a alone would keep only 'mid'.
  expect(ids((await runArgs(['--to', 'fake-a', '--with', 'fake-b'])).result))
    .toEqual(['root', 'mid', 'deep', 'other']);
  expect(ids((await runArgs(['--to', 'fake-b', '--with', 'fake-a'])).result))
    .toEqual(['root', 'mid', 'deep', 'other']);
  // A peer no member names keeps an honest empty page — rootFound stays
  // true, the walk honesty fields still describe the whole chain.
  const noExchange = await runArgs(['--to', 'fake-a', '--with', 'fake-c']);
  expect(noExchange.code).toBe(0);
  expect(noExchange.result).toMatchObject({ rootFound: true, messages: [], total: 9 });
  // --with composes conjunctively with the other member filters.
  expect(ids((await runArgs(['--to', 'fake-a', '--with', 'fake-b', '--from', 'fake-b'])).result))
    .toEqual(['mid']);
  // Priority band, receivedAt window, contains needle and reply citation.
  expect(ids((await runArgs(['--priority', 'P0'])).result)).toEqual(['deep']);
  expect(ids((await runArgs(['--since', '2500', '--before', '4500'])).result))
    .toEqual(['deep', 'chan', 'g-alerts', 'g-dev', 'g-bare', 'g-deep']);
  expect(ids((await runArgs(['--contains', 'ALPHA'])).result)).toEqual(['mid']);
  expect(ids((await runArgs(['--in-reply-to', 'mid'])).result)).toEqual(['deep']);
  expect(ids((await runArgs(['--in-reply-to', 'root'])).result))
    .toEqual(['mid', 'chan', 'g-alerts', 'g-dev', 'g-bare', 'g-deep', 'other']);
  // Body discriminators: work.result outcome, v2 kind and thread label, job citation, channel prefix.
  expect(ids((await runArgs(['--result', 'failed'])).result)).toEqual(['deep']);
  expect(ids((await runArgs(['--body-kind', 'note'])).result))
    .toEqual(['root', 'mid', 'chan', 'g-alerts', 'g-dev', 'g-bare', 'g-deep']);
  expect(ids((await runArgs(['--thread', 'rq-1'])).result)).toEqual(['root', 'mid']);
  expect(ids((await runArgs(['--job', 'RQ-9'])).result)).toEqual(['deep']);
  // --channel keeps every member under the room's prefix, whatever its topic
  // segment parses to — including the bare 'group:ops' room label, which has
  // no topic component at all and a four-segment 'general:deep' label, whose
  // topic part fails the channel-name grammar.
  expect(ids((await runArgs(['--channel', 'ops'])).result)).toEqual(['chan', 'g-alerts', 'g-deep']);
  // --topic keeps only members whose to parses to that exact topic component:
  // 'group:dev:general' matches 'general' in its own room, the bare room and
  // the malformed four-segment label never match, and --channel composes
  // into one room AND one topic.
  expect(ids((await runArgs(['--topic', 'general'])).result)).toEqual(['chan', 'g-dev']);
  expect(ids((await runArgs(['--topic', 'alerts'])).result)).toEqual(['g-alerts']);
  expect(ids((await runArgs(['--channel', 'ops', '--topic', 'general'])).result)).toEqual(['chan']);
  expect(ids((await runArgs(['--channel', 'ops', '--topic', 'alerts'])).result)).toEqual(['g-alerts']);
  expect(ids((await runArgs(['--channel', 'dev', '--topic', 'general'])).result)).toEqual(['g-dev']);
  expect(ids((await runArgs(['--topic', 'work'])).result)).toEqual([]);
  // Filters compose conjunctively.
  expect(ids((await runArgs(['--from', 'fake-a', '--priority', 'P2'])).result)).toEqual(['root', 'other']);
  // A filter that excludes every member keeps rootFound — an honest no-match,
  // never a proven miss — and the walk honesty fields still describe the chain.
  const none = await runArgs(['--priority', 'P3']);
  expect(none.code).toBe(0);
  expect(none.result).toMatchObject({ rootFound: true, messages: [], complete: true, scannedThrough: 10 });
  // `total` still reports the 9-member chain the filter hid every member of —
  // the no-match is honest about a real chain, not an empty one.
  expect(none.result.total).toBe(9);
  // A partial filter narrows messages but leaves total at the chain size.
  const partial = await runArgs(['--from', 'fake-a']);
  expect(partial.result.messages).toHaveLength(3);
  expect(partial.result.total).toBe(9);
  // --since/--before take the shared grammar; epoch-ms bounds work the same.
  expect(ids((await runArgs(['--since', '4000'])).result))
    .toEqual(['chan', 'g-alerts', 'g-dev', 'g-bare', 'g-deep', 'other']);
  expect(ids((await runArgs(['--before', '2000'])).result)).toEqual(['root']);
  // Invalid filter values are usage errors before any store read.
  for (const bad of [['--priority', 'P9'], ['--result', 'lost'], ['--channel', 'Bad Name'],
    ['--topic', 'Bad Name'], ['--topic'],
    ['--since', 'whenever'], ['--contains', ''], ['--from', 'bad id'], ['--in-reply-to', 'has space'],
    ['--body-kind', 'has space'], ['--thread', 'has space'], ['--job', 'has space'],
    ['--to', 'has space'], ['--exclude-from', 'has space'], ['--contains', 'x'.repeat(600)],
    // --with needs the --to anchor and a printable peer label.
    ['--with', 'fake-b'], ['--to', 'fake-a', '--with', 'has space'],
    ['--to', 'fake-a', '--with'], ['--priority'], ['--from', 'a', '--from', 'b'],
    // --key takes the v2 claim-key grammar parseClaimKey owns — wider
    // than the printable-label bound, so a path glob's spaces stay legal
    // while a key outside repo:/path:/queue:/pr: is a usage error.
    ['--key'], ['--key', 'bogus'], ['--key', 'repo:'], ['--key', 'path:only-one-part'],
    ['--key', 'has space'],
    // --repo takes the owner/name slug grammar busWorkFeedRepoKey owns —
    // a missing value or a non-slug is a usage error, never a widened read.
    ['--repo'], ['--repo', 'bogus'], ['--repo', 'has space'], ['--repo', 'a/b/c']]) {
    const refused = await runArgs(bad);
    expect(refused.code, JSON.stringify(bad)).toBe(2);
    expect(refused.result).toBeNull();
  }
}, 60000);

it('filters chain members by claim-key overlap like every other bus read', async () => {
  const h = setup();
  const postAt = (env: Record<string, unknown>, at: number) =>
    expect(appendBusInbox(env, { root: h.root, now: () => at }).status).toBe('posted');
  postAt({ id: 'k-root', from: 'fake-a', to: 'fake-b', priority: 'P2', ttl: 60_000,
    body: { kind: 'note', text: 'root ask' } }, 1000);
  // A work.post declares claimKeys; work.claim/work.release/work.result
  // declare their own claimKey — the two shapes busBodyClaimKeys reads.
  // A note declares nothing and never matches.
  postAt({ id: 'k-post', from: 'fake-b', to: 'fake-a', priority: 'P2', ttl: 60_000,
    body: { inReplyTo: 'k-root', kind: 'work.post', text: 'scoped work',
      claimKeys: ['repo:ashlrai/phantom', 'path:ashlrai/phantom:src/core/**', 'queue:rq-dvl'] } }, 2000);
  postAt({ id: 'k-claim', from: 'fake-a', to: 'fake-b', priority: 'P2', ttl: 60_000,
    body: { inReplyTo: 'k-root', kind: 'work.claim', claimKey: 'path:ashlrai/phantom:src/cli/fleet-bus-thread.ts', jobId: 'RQ-1' } }, 3000);
  postAt({ id: 'k-release', from: 'fake-b', to: 'fake-a', priority: 'P2', ttl: 60_000,
    body: { inReplyTo: 'k-post', kind: 'work.release', claimKey: 'queue:rq-other', jobId: 'RQ-2' } }, 4000);
  postAt({ id: 'k-result', from: 'fake-a', to: 'fake-b', priority: 'P2', ttl: 60_000,
    body: { inReplyTo: 'k-root', kind: 'work.result', outcome: 'done', claimKey: 'queue:rq-dvl', jobId: 'RQ-3' } }, 5000);
  postAt({ id: 'k-note', from: 'fake-b', to: 'fake-a', priority: 'P2', ttl: 60_000,
    body: { inReplyTo: 'k-root', kind: 'note', text: 'plain note' } }, 6000);
  const runArgs = async (args: string[]) => {
    const output = vi.fn(), error = vi.fn();
    const code = await cmdFleetBusThread(['--id', 'k-root', '--json', ...args], { root: h.root, now: () => 7000 }, { output, error });
    return { code, result: JSON.parse(output.mock.lastCall?.[0] ?? 'null'), error: error.mock.calls.flat().join(' ') };
  };
  const ids = (result: { messages: BusInboxReceipt[] }) => result.messages.map(row => row.envelope.id);
  const all = await runArgs([]);
  expect(all.code).toBe(0);
  expect(ids(all.result)).toEqual(['k-root', 'k-post', 'k-claim', 'k-release', 'k-result', 'k-note']);
  expect(all.result.total).toBe(6);
  // A repo: query matches declared repo: keys and every path: key in
  // that repo — the work.post's repo:/path: entries keep it and k-claim's
  // path: claim sits inside the same repo; queue: keys never cross kinds.
  expect(ids((await runArgs(['--key', 'repo:ashlrai/phantom'])).result))
    .toEqual(['k-post', 'k-claim']);
  // path: queries match path: keys in the same repo whose globs
  // intersect, and a declared repo: key covers every path in its repo —
  // so k-post stays through its repo: claimKey even when the glob misses,
  // while k-claim's 'src/cli/fleet-bus-thread.ts' only matches a glob
  // that reaches it.
  expect(ids((await runArgs(['--key', 'path:ashlrai/phantom:src/core/fleet/**'])).result))
    .toEqual(['k-post']);
  expect(ids((await runArgs(['--key', 'path:ashlrai/phantom:src/cli/*.ts'])).result))
    .toEqual(['k-post', 'k-claim']);
  // queue: matches the queue key on the post, release and result.
  expect(ids((await runArgs(['--key', 'queue:rq-dvl'])).result)).toEqual(['k-post', 'k-result']);
  expect(ids((await runArgs(['--key', 'queue:rq-other'])).result)).toEqual(['k-release']);
  // A key nothing declares keeps an honest empty page — rootFound stays
  // true and total still reports the whole chain.
  const none = await runArgs(['--key', 'pr:ashlrai/phantom#7']);
  expect(none.code).toBe(0);
  expect(none.result).toMatchObject({ rootFound: true, messages: [], total: 6, complete: true });
  // --key composes conjunctively with the other member filters.
  expect(ids((await runArgs(['--key', 'queue:rq-dvl', '--from', 'fake-a'])).result))
    .toEqual(['k-result']);
  // A path glob's spaces stay legal — the claim-key grammar is wider
  // than the printable-label bound every other filter keeps, so a spaced
  // glob parses and answers an honest no-match rather than a usage error.
  const spaced = await runArgs(['--key', 'path:other/repo:src/my dir/**']);
  expect(spaced.code).toBe(0);
  expect(ids(spaced.result)).toEqual([]);
}, 60000);

it('filters chain members by repo scope like every other bus read', async () => {
  const h = setup();
  const postAt = (env: Record<string, unknown>, at: number) =>
    expect(appendBusInbox(env, { root: h.root, now: () => at }).status).toBe('posted');
  postAt({ id: 'r-root', from: 'fake-a', to: 'fake-b', priority: 'P2', ttl: 60_000,
    body: { kind: 'note', text: 'root ask' } }, 1000);
  // A work.post's own repo field matches case-insensitively; claim-scoped
  // bodies name their repo through claimKey — repo:/path:/pr: keys count,
  // queue: never does, and a body naming no repo never matches.
  postAt({ id: 'r-post', from: 'fake-b', to: 'fake-a', priority: 'P2', ttl: 60_000,
    body: { inReplyTo: 'r-root', kind: 'work.post', text: 'scoped work', repo: 'AshlrAI/Phantom' } }, 2000);
  postAt({ id: 'r-claim', from: 'fake-a', to: 'fake-b', priority: 'P2', ttl: 60_000,
    body: { inReplyTo: 'r-root', kind: 'work.claim', claimKey: 'path:ashlrai/phantom:src/core/**', jobId: 'RQ-1' } }, 3000);
  postAt({ id: 'r-release', from: 'fake-b', to: 'fake-a', priority: 'P2', ttl: 60_000,
    body: { inReplyTo: 'r-post', kind: 'work.release', claimKey: 'queue:rq-other', jobId: 'RQ-2' } }, 4000);
  postAt({ id: 'r-result', from: 'fake-a', to: 'fake-b', priority: 'P2', ttl: 60_000,
    body: { inReplyTo: 'r-root', kind: 'work.result', outcome: 'done', claimKey: 'pr:ashlrai/phantom#9', jobId: 'RQ-3' } }, 5000);
  postAt({ id: 'r-other', from: 'fake-b', to: 'fake-a', priority: 'P2', ttl: 60_000,
    body: { inReplyTo: 'r-root', kind: 'work.post', text: 'other repo', repo: 'other/repo' } }, 6000);
  postAt({ id: 'r-note', from: 'fake-b', to: 'fake-a', priority: 'P2', ttl: 60_000,
    body: { inReplyTo: 'r-root', kind: 'note', text: 'plain note' } }, 7000);
  const runArgs = async (args: string[]) => {
    const output = vi.fn(), error = vi.fn();
    const code = await cmdFleetBusThread(['--id', 'r-root', '--json', ...args], { root: h.root, now: () => 8000 }, { output, error });
    return { code, result: JSON.parse(output.mock.lastCall?.[0] ?? 'null'), error: error.mock.calls.flat().join(' ') };
  };
  const ids = (result: { messages: BusInboxReceipt[] }) => result.messages.map(row => row.envelope.id);
  const all = await runArgs([]);
  expect(all.code).toBe(0);
  expect(ids(all.result)).toEqual(['r-root', 'r-post', 'r-claim', 'r-release', 'r-result', 'r-other', 'r-note']);
  expect(all.result.total).toBe(7);
  // The lowercase slug matches the mixed-case work.post repo field, the
  // path:-scoped claim and the pr:-scoped result; the queue: release and
  // the repo-less note/root never match.
  expect(ids((await runArgs(['--repo', 'ashlrai/phantom'])).result))
    .toEqual(['r-post', 'r-claim', 'r-result']);
  // The slug grammar accepts mixed case and normalizes to the same key.
  expect(ids((await runArgs(['--repo', 'AshlrAI/Phantom'])).result))
    .toEqual(['r-post', 'r-claim', 'r-result']);
  expect(ids((await runArgs(['--repo', 'other/repo'])).result)).toEqual(['r-other']);
  // A repo nothing declares keeps an honest empty page — rootFound stays
  // true and total still reports the whole chain.
  const none = await runArgs(['--repo', 'nobody/else']);
  expect(none.code).toBe(0);
  expect(none.result).toMatchObject({ rootFound: true, messages: [], total: 7, complete: true });
  // --repo composes conjunctively with the other member filters.
  expect(ids((await runArgs(['--repo', 'ashlrai/phantom', '--from', 'fake-a'])).result))
    .toEqual(['r-claim', 'r-result']);
}, 60000);

it('frames the reply chain as one bounded untrusted block', async () => {
  const h = setup();
  h.post('tf-root', { text: 'root question' });
  h.post('tf-reply', { inReplyTo: 'tf-root', text: 'classified answer' });
  h.post('tf-kid', { inReplyTo: 'tf-reply', text: 'kindless follow-up' });
  // --json --frame carries the bounded block on `framed` beside the full projection.
  const framedOut = vi.fn();
  expect(await cmdFleetBusThread(['--id', 'tf-root', '--json', '--frame', 'claude'],
    { root: h.root, now: () => 150 }, { output: framedOut })).toBe(0);
  const result = JSON.parse(framedOut.mock.lastCall![0]);
  expect(result.framed).toContain('BEGIN UNTRUSTED AGENT BUS THREAD');
  expect(result.framed).toContain('tf-root');
  expect(result.framed).toContain('tf-reply');
  expect(result.framed).toContain('tf-kid');
  expect(result.framed).toContain('root question');
  expect(result.framed).toContain('classified answer');
  expect(result.framed).toContain('kindless follow-up');
  expect(result.framed).toContain('END UNTRUSTED AGENT BUS THREAD');
  // A thread block can never pass for an inbox page, a digest or a feed.
  expect(result.framed).not.toContain('BEGIN UNTRUSTED AGENT BUS MESSAGES');
  expect(result.framed).not.toContain('WORK DIGEST');
  expect(result.framed).not.toContain('WORK FEED');
  // Human (non-json) output is the bare frame — one bounded block, not the
  // per-line envelope dump the unframed read prints.
  const framedText = vi.fn();
  expect(await cmdFleetBusThread(['--id', 'tf-root', '--frame', 'grok'],
    { root: h.root, now: () => 150 }, { output: framedText })).toBe(0);
  expect(framedText).toHaveBeenCalledTimes(1);
  expect(framedText.mock.calls[0]![0]).toContain('BEGIN UNTRUSTED AGENT BUS THREAD');
  expect(framedText.mock.calls[0]![0]).toContain('kindless follow-up');
  // A proven miss frames its own not-found verdict, never an invented chain.
  const miss = vi.fn();
  expect(await cmdFleetBusThread(['--id', 'tf-404', '--json', '--frame', 'claude'],
    { root: h.root, now: () => 150 }, { output: miss })).toBe(1);
  const missResult = JSON.parse(miss.mock.lastCall![0]);
  expect(missResult.framed).toContain('not found');
  expect(missResult.framed).toContain('BEGIN UNTRUSTED AGENT BUS THREAD');
  // --frame takes one of the five session CLIs; anything else is a usage error.
  for (const bad of [['--frame'], ['--frame', 'gemini'], ['--frame', '--json'],
    ['--frame='], ['--id', 'tf-root', '--frame', 'claude', '--frame', 'codex']]) {
    const refused = vi.fn(), refusedError = vi.fn();
    expect(await cmdFleetBusThread(bad, { root: h.root }, { output: refused, error: refusedError }),
      JSON.stringify(bad)).toBe(2);
  }
}, 60000);

it('pages the filtered chain members under --limit with matched/omitted', async () => {
  const h = setup();
  const postAt = (env: Record<string, unknown>, at: number) =>
    expect(appendBusInbox(env, { root: h.root, now: () => at }).status).toBe('posted');
  postAt({ id: 'root', from: 'fake-a', to: 'fake-b', priority: 'P2', ttl: 60_000,
    body: { kind: 'note', text: 'root ask' } }, 1000);
  for (let i = 0; i < 5; i++) {
    postAt({ id: `r-${i}`, from: 'fake-b', to: 'fake-a', priority: 'P2', ttl: 60_000,
      body: { inReplyTo: i === 0 ? 'root' : `r-${i - 1}`, kind: 'note', text: `reply ${i}` } }, 2000 + i);
  }
  // A member a filter would hide stays out of the page and the counts.
  postAt({ id: 'other', from: 'fake-a', to: 'fake-b', priority: 'P0', ttl: 60_000,
    body: { inReplyTo: 'r-4', kind: 'note', text: 'filtered out' } }, 9000);
  const runArgs = async (args: string[]) => {
    const output = vi.fn(), error = vi.fn();
    const code = await cmdFleetBusThread(['--id', 'root', '--json', ...args],
      { root: h.root, now: () => 10_000 }, { output, error });
    return { code, result: output.mock.lastCall === undefined ? null : JSON.parse(output.mock.lastCall[0]),
      error: error.mock.calls.flat().join(' ') };
  };
  const ids = (result: { messages: BusInboxReceipt[] }) => result.messages.map(row => row.envelope.id);
  // Without --limit every member returns and no counts are invented.
  const all = await runArgs([]);
  expect(all.code).toBe(0);
  expect(ids(all.result)).toEqual(['root', 'r-0', 'r-1', 'r-2', 'r-3', 'r-4', 'other']);
  expect(all.result).not.toHaveProperty('matched');
  expect(all.result).not.toHaveProperty('omitted');
  // --limit keeps the first rows of cursor order; matched is the filtered
  // total before the slice and omitted the members beyond the shown page.
  const page = await runArgs(['--limit', '3']);
  expect(page.code).toBe(0);
  expect(ids(page.result)).toEqual(['root', 'r-0', 'r-1']);
  expect(page.result).toMatchObject({ matched: 7, omitted: 4, total: 7, complete: true });
  // The bound composes with the shared filters: matched counts the filtered
  // total, not the chain size.
  const filtered = await runArgs(['--priority', 'P2', '--limit', '2']);
  expect(filtered.code).toBe(0);
  expect(ids(filtered.result)).toEqual(['root', 'r-0']);
  expect(filtered.result).toMatchObject({ matched: 6, omitted: 4 });
  // A limit past the filtered total shows every member with omitted 0 —
  // still an honest page, never invented counts.
  const wide = await runArgs(['--limit', '50']);
  expect(wide.code).toBe(0);
  expect(ids(wide.result)).toHaveLength(7);
  expect(wide.result).toMatchObject({ matched: 7, omitted: 0 });
  // --limit= spelling parses the same.
  const eq = await runArgs(['--limit=2']);
  expect(eq.code).toBe(0);
  expect(ids(eq.result)).toEqual(['root', 'r-0']);
  // Human output names the page beside the count.
  const humanOut = vi.fn();
  expect(await cmdFleetBusThread(['--id', 'root', '--limit', '2'],
    { root: h.root, now: () => 10_000 }, { output: humanOut })).toBe(0);
  expect(humanOut.mock.calls.flat().join('\n')).toContain('2 of 7 messages matched=7 omitted=5');
  // Invalid limits are usage errors before any store read.
  for (const bad of [['--limit'], ['--limit', '0'], ['--limit', '-1'], ['--limit', '1001'],
    ['--limit', '1.5'], ['--limit', 'abc'], ['--limit='], ['--limit', '--json'],
    ['--limit', '2', '--limit', '3']]) {
    const refused = await runArgs(bad);
    expect(refused.code, JSON.stringify(bad)).toBe(2);
    expect(refused.result).toBeNull();
  }
}, 60000);

it('rejects invalid options before reading and exposes the convention-resolved export', async () => {
  const scan = vi.fn(scanBusInbox), output = vi.fn(), error = vi.fn();
  for (const args of [[], ['--id'], ['--id', '--json'], ['--id='], ['--id', 'bad id'], ['--id', 'x', '--id', 'y'], ['--id', 'x', '--unknown'], ['--id', 'x', '--json', '--json']]) {
    expect(await cmdFleetBusThread(args, {}, { scan, output, error })).toBe(2);
  }
  expect(scan).not.toHaveBeenCalled();
  const resolved = resolveFleetSubcommand('bus-thread');
  expect(resolved).toEqual({ module: './fleet-bus-thread.js', exportName: 'cmdFleetBusThread' });
  const module = await import('../src/cli/fleet-bus-thread.js');
  expect(module[resolved!.exportName as keyof typeof module]).toBe(cmdFleetBusThread);
});
