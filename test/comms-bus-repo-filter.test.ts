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
  const dir = mkdtempSync(join(tmpdir(), 'bus-repo-')); roots.push(dir);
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

it('keeps only envelopes whose body provably scopes to --repo', async () => {
  const { options } = setup();
  const rows: Array<[string, unknown]> = [
    ['repo-post', { kind: 'work.post', jobId: 'RQ-A', title: 't', repo: 'Acme/Widgets',
      claimKeys: ['repo:acme/widgets'] }],
    ['repo-release', { kind: 'work.release', claimKey: 'pr:acme/widgets#7', token: 'tok', outcome: 'released' }],
    ['repo-path', { kind: 'work.result', jobId: 'RQ-A', claimKey: 'path:acme/widgets:src/**',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', receiptId: 'r', outcome: 'complete' }],
    // A queue: claim key names no repo and never matches.
    ['repo-queue', { kind: 'work.claim', op: 'acquire', claimKey: 'queue:deploy', owner: 'alice', leaseMs: 60_000 }],
    ['repo-other', { kind: 'work.post', jobId: 'RQ-B', title: 't', repo: 'acme/other',
      claimKeys: ['path:acme/other:src/**'] }],
    // work.status and every other kind declare no repo scope and never match —
    // even a body whose text merely names the repo.
    ['repo-status', { kind: 'work.status', jobId: 'RQ-A', status: 'open' }],
    ['repo-note', { kind: 'note', thread: 't-1', text: 'repo:acme/widgets is busy' }],
    ['repo-plain', { text: 'no kind' }],
    // A work.post with no repo field and no repo-scoped claim keys never matches.
    ['repo-keyless', { kind: 'work.post', jobId: 'RQ-C', title: 't', claimKeys: ['queue:deploy'] }],
  ];
  for (const [id, body] of rows) expect(post(options, id, body).status).toBe('posted');

  // A work.post body's own repo slug matches case-insensitively; repo:, path:
  // and pr: claim keys prove the same scope — the same busBodyRepoMatch
  // verdict every other bus read's --repo applies.
  expect(await read(options, ['--repo', 'acme/widgets'])).toEqual(['repo-post', 'repo-release', 'repo-path']);
  // The free-form value flags also take the inline --flag=value spelling.
  expect(await read(options, ['--repo=acme/widgets'])).toEqual(['repo-post', 'repo-release', 'repo-path']);
  expect(await read(options, ['--repo', 'ACME/WIDGETS'])).toEqual(['repo-post', 'repo-release', 'repo-path']);
  expect(await read(options, ['--repo', 'acme/other'])).toEqual(['repo-other']);
  expect(await read(options, ['--repo', 'acme/missing'])).toEqual([]);
});

it('composes --repo with the other page filters', async () => {
  const { options } = setup();
  post(options, 'mix-post', { kind: 'work.post', jobId: 'RQ-A', title: 't', repo: 'acme/widgets', claimKeys: ['repo:acme/widgets'] });
  post(options, 'mix-result', { kind: 'work.result', jobId: 'RQ-A', claimKey: 'repo:acme/widgets',
    queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', receiptId: 'r', outcome: 'failed' });
  post(options, 'mix-other', { kind: 'work.post', jobId: 'RQ-B', title: 't', repo: 'acme/other', claimKeys: ['repo:acme/other'] }, { priority: 'P0' });

  expect(await read(options, ['--repo', 'acme/widgets', '--job', 'RQ-A'])).toEqual(['mix-post', 'mix-result']);
  expect(await read(options, ['--repo', 'acme/widgets', '--body-kind', 'work.result'])).toEqual(['mix-result']);
  expect(await read(options, ['--repo', 'acme/widgets', '--priority', 'P0'])).toEqual([]);
  expect(await read(options, ['--repo', 'acme/other', '--priority', 'P0'])).toEqual(['mix-other']);
});

it('applies --repo to watch pages', async () => {
  const { options } = setup();
  post(options, 'wk-hit', { kind: 'work.post', jobId: 'RQ-A', title: 't', repo: 'acme/widgets' });
  post(options, 'wk-miss', { kind: 'note', text: 'n' });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdCommsBus(['watch', '--repo', 'acme/widgets', '--max-pages', '1'], options)).toBe(0);
  const page = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
  expect(page.messages.map((row: { envelope: { id: string } }) => row.envelope.id)).toEqual(['wk-hit']);
});

it('applies --repo to comms bus group read', async () => {
  const { options } = setup();
  const address = groupAddress('team', 'work');
  post(options, 'grp-hit', { kind: 'work.post', jobId: 'RQ-A', title: 't', repo: 'acme/widgets' }, { to: address });
  post(options, 'grp-miss', { kind: 'work.post', jobId: 'RQ-B', title: 't', repo: 'acme/other' }, { to: address });
  // Same repo posted to a different room never enters this subscription.
  post(options, 'grp-elsewhere', { kind: 'work.post', jobId: 'RQ-A', title: 't', repo: 'acme/widgets' }, { to: groupAddress('team', 'other') });
  const output: string[] = [];
  const deps = { emit: (value: string) => { output.push(value); } };
  const ids = () => JSON.parse(output.at(-1)!).messages.map((row: { envelope: { id: string } }) => row.envelope.id);

  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--repo', 'acme/widgets'], options, deps)).toBe(0);
  expect(ids()).toEqual(['grp-hit']);
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--repo=acme/widgets'], options, deps)).toBe(0);
  expect(ids()).toEqual(['grp-hit']);
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--repo', 'acme/missing'], options, deps)).toBe(0);
  expect(ids()).toEqual([]);
  // An invalid repo slug is an argument error, never a widened page.
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--repo', 'not a repo'], options, deps)).toBe(2);
});

it('rejects invalid --repo values before reading', async () => {
  const { options } = setup();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const list = vi.spyOn(inbox, 'listBusInboxAfter');
  for (const verb of ['read', 'watch']) {
    for (const args of [['--repo', 'not a repo'], ['--repo', ''], ['--repo', 'a/b/c'],
      ['--repo', '/leading'], ['--repo'], ['--repo', 'acme/widgets', '--repo', 'acme/other'],
      ['--repo='], ['--repo==acme/widgets']]) {
      expect(await cmdCommsBus([verb, ...args], options, { list })).toBe(2);
      expect(log.mock.calls.at(-1)?.[0]).toBe('{"status":"invalid"}');
    }
  }
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--repo', 'has space'], options)).toBe(2);
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--repo='], options)).toBe(2);
  expect(list).not.toHaveBeenCalled();
});

it('binds --repo into checkpoint filter identity', async () => {
  const { options } = setup();
  // The checkpoint parent must sit under the private-storage trust anchor —
  // the worker HOME — since os.tmpdir() is outside it on hosts whose temp
  // root is not the profile home.
  const dir = mkdtempSync(join(process.env['HOME']!, 'bus-repo-ck-')); roots.push(dir);
  post(options, 'ck-repo', { kind: 'work.post', jobId: 'RQ-A', title: 't', repo: 'acme/widgets' });
  const checkpoint = join(dir, 'checkpoint.json');
  const state = () => JSON.parse(readFileSync(checkpoint, 'utf8')) as { filters: string };

  vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdCommsBus(['read', '--checkpoint', checkpoint, '--repo', 'acme/widgets'], options)).toBe(0);
  expect(state().filters).toBe(JSON.stringify({ repo: 'acme/widgets' }));

  // A different repo or a dropped filter is a different filter set: fail closed.
  const errors: string[] = [];
  const spy = vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { errors.push(parts.join(' ')); });
  try {
    expect(await cmdCommsBus(['read', '--checkpoint', checkpoint, '--repo', 'acme/other'], options)).toBe(1);
    expect(await cmdCommsBus(['read', '--checkpoint', checkpoint], options)).toBe(1);
  } finally { spy.mockRestore(); }
  expect(errors.join('\n')).toContain('checkpoint filter mismatch');
});

it('advertises --repo in bus help', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdCommsBus(['--help'])).toBe(0);
  expect(await cmdCommsBus(['read', '--help'])).toBe(0);
  expect(await cmdCommsBus(['watch', '--help'])).toBe(0);
  const help = log.mock.calls.map(call => String(call[0])).join('\n');
  expect(help).toContain('--repo <owner/name>');
});
