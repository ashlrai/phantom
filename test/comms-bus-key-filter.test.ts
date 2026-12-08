import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cmdCommsBus } from '../src/cli/comms-bus.js';
import * as inbox from '../src/core/fleet/bus-inbox.js';
import { appendBusInbox, type BusInboxOptions } from '../src/core/fleet/bus-inbox.js';
import { groupAddress } from '../src/core/fleet/bus-group.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'bus-key-')); roots.push(dir);
  return { dir, options: { root: join(dir, 'store'), now: () => 100 } satisfies BusInboxOptions };
}

function post(options: BusInboxOptions, id: string, body: unknown, extra: Record<string, unknown> = {}) {
  return appendBusInbox({ id, from: 'agent:atlas', to: 'leaders', priority: 'P2', ttl: 60_000, body, ...extra }, options);
}

async function read(options: BusInboxOptions, args: string[]): Promise<string[]> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdCommsBus(['read', ...args], options)).toBe(0);
  const page = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
  return page.messages.map((row: { envelope: { id: string } }) => row.envelope.id);
}

it('keeps only envelopes whose declared claim keys overlap --key', async () => {
  const { options } = setup();
  const rows: Array<[string, unknown]> = [
    ['key-post', { kind: 'work.post', jobId: 'RQ-A', title: 't', repo: 'acme/widgets',
      claimKeys: ['repo:acme/widgets', 'path:acme/other:src/**'] }],
    ['key-claim', { kind: 'work.claim', op: 'acquire', claimKey: 'queue:deploy', owner: 'alice', leaseMs: 60_000 }],
    ['key-release', { kind: 'work.release', claimKey: 'pr:acme/widgets#7', token: 'tok', outcome: 'released' }],
    ['key-result', { kind: 'work.result', jobId: 'RQ-A', claimKey: 'repo:acme/widgets',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', receiptId: 'r', outcome: 'failed' }],
    // work.status and every other kind declare no claim key and never match.
    ['key-status', { kind: 'work.status', jobId: 'RQ-A', status: 'open' }],
    ['key-note', { kind: 'note', thread: 't-1', text: 'no keys' }],
    ['key-plain', { text: 'no kind' }],
    // Malformed declared keys are dropped, never widened into a match.
    ['key-bad', { kind: 'work.post', jobId: 'RQ-B', title: 't', repo: 'acme/widgets',
      claimKeys: ['not a claim key', 42] }],
  ];
  for (const [id, body] of rows) expect(post(options, id, body).status).toBe('posted');

  expect(await read(options, ['--key', 'repo:acme/widgets'])).toEqual(['key-post', 'key-result']);
  // The free-form value flags also take the inline --flag=value spelling.
  expect(await read(options, ['--key=repo:acme/widgets'])).toEqual(['key-post', 'key-result']);
  // A path: query overlaps the declared repo: claim — the repo claim covers
  // every path under it — and the declared path: key in another repo.
  expect(await read(options, ['--key', 'path:acme/other:src/deep/**'])).toEqual(['key-post']);
  expect(await read(options, ['--key', 'queue:deploy'])).toEqual(['key-claim']);
  expect(await read(options, ['--key', 'pr:acme/widgets#7'])).toEqual(['key-release']);
  expect(await read(options, ['--key', 'repo:acme/other'])).toEqual(['key-post']);
  expect(await read(options, ['--key', 'queue:missing'])).toEqual([]);
  expect(await read(options, ['--key', 'path:acme/widgets:nope/**'])).toEqual(['key-post', 'key-result']);
});

it('composes --key with the other page filters', async () => {
  const { options } = setup();
  post(options, 'mix-post', { kind: 'work.post', jobId: 'RQ-A', title: 't', repo: 'acme/widgets', claimKeys: ['repo:acme/widgets'] });
  post(options, 'mix-result', { kind: 'work.result', jobId: 'RQ-A', claimKey: 'repo:acme/widgets',
    queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', receiptId: 'r', outcome: 'failed' });
  post(options, 'mix-other', { kind: 'work.post', jobId: 'RQ-B', title: 't', repo: 'acme/other', claimKeys: ['repo:acme/other'] }, { priority: 'P0' });

  expect(await read(options, ['--key', 'repo:acme/widgets', '--job', 'RQ-A'])).toEqual(['mix-post', 'mix-result']);
  expect(await read(options, ['--key', 'repo:acme/widgets', '--body-kind', 'work.result'])).toEqual(['mix-result']);
  expect(await read(options, ['--key', 'repo:acme/widgets', '--priority', 'P0'])).toEqual([]);
  expect(await read(options, ['--key', 'repo:acme/other', '--priority', 'P0'])).toEqual(['mix-other']);
});

it('applies --key to watch pages', async () => {
  const { options } = setup();
  post(options, 'wk-hit', { kind: 'work.claim', op: 'acquire', claimKey: 'repo:acme/widgets', owner: 'alice', leaseMs: 60_000 });
  post(options, 'wk-miss', { kind: 'note', text: 'n' });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdCommsBus(['watch', '--key', 'repo:acme/widgets', '--max-pages', '1'], options)).toBe(0);
  const page = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
  expect(page.messages.map((row: { envelope: { id: string } }) => row.envelope.id)).toEqual(['wk-hit']);
});

it('applies --key to comms bus group read', async () => {
  const { options } = setup();
  const address = groupAddress('team', 'work');
  post(options, 'grp-hit', { kind: 'work.post', jobId: 'RQ-A', title: 't', repo: 'acme/widgets', claimKeys: ['repo:acme/widgets'] }, { to: address });
  post(options, 'grp-miss', { kind: 'work.post', jobId: 'RQ-B', title: 't', repo: 'acme/other', claimKeys: ['repo:acme/other'] }, { to: address });
  // Same claim key posted to a different room never enters this subscription.
  post(options, 'grp-elsewhere', { kind: 'work.post', jobId: 'RQ-A', title: 't', repo: 'acme/widgets', claimKeys: ['repo:acme/widgets'] }, { to: groupAddress('team', 'other') });
  const output: string[] = [];
  const deps = { emit: (value: string) => { output.push(value); } };
  const ids = () => JSON.parse(output.at(-1)!).messages.map((row: { envelope: { id: string } }) => row.envelope.id);

  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--key', 'repo:acme/widgets'], options, deps)).toBe(0);
  expect(ids()).toEqual(['grp-hit']);
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--key', 'queue:missing'], options, deps)).toBe(0);
  expect(ids()).toEqual([]);
  // An invalid claim key is an argument error, never a widened page.
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--key', 'not a claim key'], options, deps)).toBe(2);
});

it('rejects invalid --key values before reading', async () => {
  const { options } = setup();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const list = vi.spyOn(inbox, 'listBusInboxAfter');
  for (const verb of ['read', 'watch']) {
    for (const args of [['--key', 'not a claim key'], ['--key', ''], ['--key', 'repo:'],
      ['--key', 'path:acme/widgets:../escape'], ['--key'], ['--key', 'repo:a/b', '--key', 'repo:c/d'],
      ['--key='], ['--key==repo:acme/widgets']]) {
      expect(await cmdCommsBus([verb, ...args], options, { list })).toBe(2);
      expect(log.mock.calls.at(-1)?.[0]).toBe('{"status":"invalid"}');
    }
  }
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--key', 'has space'], options)).toBe(2);
  expect(list).not.toHaveBeenCalled();
});

it('binds --key into checkpoint filter identity', async () => {
  const { options } = setup();
  // The checkpoint parent must sit under the private-storage trust anchor —
  // the worker HOME — since os.tmpdir() is outside it on hosts whose temp
  // root is not the profile home.
  const dir = mkdtempSync(join(process.env['HOME']!, 'bus-key-ck-')); roots.push(dir);
  post(options, 'ck-key', { kind: 'work.claim', op: 'acquire', claimKey: 'repo:acme/widgets', owner: 'alice', leaseMs: 60_000 });
  const checkpoint = join(dir, 'checkpoint.json');
  const state = () => JSON.parse(readFileSync(checkpoint, 'utf8')) as { filters: string };

  vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdCommsBus(['read', '--checkpoint', checkpoint, '--key', 'repo:acme/widgets'], options)).toBe(0);
  expect(state().filters).toBe(JSON.stringify({ key: 'repo:acme/widgets' }));

  // A different key or a dropped filter is a different filter set: fail closed.
  const errors: string[] = [];
  const spy = vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { errors.push(parts.join(' ')); });
  try {
    expect(await cmdCommsBus(['read', '--checkpoint', checkpoint, '--key', 'repo:acme/other'], options)).toBe(1);
    expect(await cmdCommsBus(['read', '--checkpoint', checkpoint], options)).toBe(1);
  } finally { spy.mockRestore(); }
  expect(errors.join('\n')).toContain('checkpoint filter mismatch');
});

it('advertises --key in bus help', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdCommsBus(['--help'])).toBe(0);
  expect(await cmdCommsBus(['read', '--help'])).toBe(0);
  expect(await cmdCommsBus(['watch', '--help'])).toBe(0);
  const help = log.mock.calls.map(call => String(call[0])).join('\n');
  expect(help).toContain('--key <claim-key>');
});
