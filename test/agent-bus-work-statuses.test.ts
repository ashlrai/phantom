import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listBusWorkStatuses } from '../src/core/agents/bus-statuses.js';
import { acquireCoordination, setWorkStatus } from '../src/core/agents/claim-store.js';
import { registerAgentIdentity, stableAgentId } from '../src/core/agents/bus-identity.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';

const NOW = 1_800_000_000_000;

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const status = (root: string, jobId: string, over: Partial<Parameters<typeof setWorkStatus>[0]> = {}) =>
  setWorkStatus({ root, jobId, owner: 'dot-main', provider: 'devin', repo: 'ashlrai/phantom',
    claimKeys: [`queue:${jobId}`], status: 'running', updatedAt: NOW, ...over });

describe('listBusWorkStatuses', () => {
  it('reports a verified-empty store as missing, then lists recorded statuses newest-first', () => {
    const root = tempDir('bus-statuses-');
    expect(listBusWorkStatuses({ root, now: NOW }))
      .toEqual({ status: 'ok', source: 'missing', statuses: [], asOf: new Date(NOW).toISOString() });
    status(root, 'RQ-OLD', { updatedAt: NOW - 60_000, status: 'done' });
    status(root, 'RQ-NEW', { updatedAt: NOW, status: 'running' });
    status(root, 'RQ-MID', { updatedAt: NOW - 30_000, status: 'blocked' });
    const listed = listBusWorkStatuses({ root, now: NOW });
    expect(listed).toMatchObject({ status: 'ok', source: 'available' });
    if (listed.status !== 'ok') throw new Error('expected ok');
    expect(listed.statuses.map(row => row.jobId)).toEqual(['RQ-NEW', 'RQ-MID', 'RQ-OLD']);
    expect(listed.statuses[0]).toMatchObject({ jobId: 'RQ-NEW', owner: 'dot-main', provider: 'devin',
      repo: 'ashlrai/phantom', status: 'running', updatedAt: NOW, claimKeys: ['queue:RQ-NEW'] });
  });

  it('keeps one row per job id — the newest recorded status wins the upsert', () => {
    const root = tempDir('bus-statuses-');
    status(root, 'RQ-1', { status: 'queued', updatedAt: NOW - 10_000 });
    status(root, 'RQ-1', { status: 'running', updatedAt: NOW, owner: 'other-seat' });
    status(root, 'RQ-2', { status: 'done', updatedAt: NOW - 5_000 });
    const listed = listBusWorkStatuses({ root, now: NOW });
    if (listed.status !== 'ok') throw new Error('expected ok');
    expect(listed.statuses).toHaveLength(2);
    const row = listed.statuses.find(item => item.jobId === 'RQ-1');
    expect(row).toMatchObject({ status: 'running', owner: 'other-seat', updatedAt: NOW });
  });

  it('filters by job, status, repo and the updatedAt window', () => {
    const root = tempDir('bus-statuses-');
    status(root, 'RQ-A', { status: 'running', repo: 'ashlrai/phantom', updatedAt: NOW - 50_000 });
    status(root, 'RQ-B', { status: 'done', repo: 'ashlrai/other', updatedAt: NOW - 20_000 });
    status(root, 'RQ-C', { status: 'blocked', repo: 'AshlrAI/Phantom', updatedAt: NOW });
    expect(listBusWorkStatuses({ root, now: NOW, job: 'RQ-A' }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-A' }] });
    expect(listBusWorkStatuses({ root, now: NOW, status: 'done' }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-B' }] });
    expect(listBusWorkStatuses({ root, now: NOW, repo: 'AshlrAI/Phantom' }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-C' }, { jobId: 'RQ-A' }] });
    // [since, before) on updatedAt: RQ-A and RQ-B sit inside, RQ-C at NOW is not before NOW.
    const windowed = listBusWorkStatuses({ root, now: NOW, since: NOW - 60_000, before: NOW - 10_000 });
    expect(windowed).toMatchObject({ status: 'ok' });
    if (windowed.status !== 'ok') throw new Error('expected ok');
    expect(windowed.statuses.map(row => row.jobId)).toEqual(['RQ-B', 'RQ-A']);
    expect(listBusWorkStatuses({ root, now: NOW, repo: 'not a slug' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkStatuses({ root, now: NOW, status: 'bogus' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkStatuses({ root, now: NOW, job: 'bad job' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkStatuses({ root, now: NOW, since: -1 })).toMatchObject({ status: 'invalid' });
  });

  it('filters by provider under the same PROVIDERS enum work feed --provider validates', () => {
    const root = tempDir('bus-statuses-');
    status(root, 'RQ-A', { provider: 'devin', updatedAt: NOW - 30_000 });
    status(root, 'RQ-B', { provider: 'claude', updatedAt: NOW - 20_000 });
    status(root, 'RQ-C', { provider: 'devin', status: 'done', updatedAt: NOW });
    const devin = listBusWorkStatuses({ root, now: NOW, provider: 'devin' });
    expect(devin).toMatchObject({ status: 'ok' });
    if (devin.status !== 'ok') throw new Error('expected ok');
    expect(devin.statuses.map(row => row.jobId)).toEqual(['RQ-C', 'RQ-A']);
    expect(listBusWorkStatuses({ root, now: NOW, provider: 'claude' }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-B', provider: 'claude' }] });
    // Provider composes with the other filters like every bus read's flags do.
    expect(listBusWorkStatuses({ root, now: NOW, provider: 'devin', status: 'running' }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-A' }] });
    // A provider outside the closed PROVIDERS enum is invalid, never an empty page.
    expect(listBusWorkStatuses({ root, now: NOW, provider: 'bogus' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkStatuses({ root, now: NOW, provider: 'Devin' })).toMatchObject({ status: 'invalid' });
  });

  it('filters by owner through the identity registry and excludes one holder', () => {
    const root = tempDir('bus-statuses-');
    expect(registerAgentIdentity({ handle: 'atlas', aliases: ['lane-atlas'] }, { root }).status).toBe('created');
    const atlasId = stableAgentId('atlas');
    status(root, 'RQ-1', { owner: 'atlas' });
    status(root, 'RQ-2', { owner: 'agent:atlas' });
    status(root, 'RQ-3', { owner: 'lane-atlas' });
    status(root, 'RQ-4', { owner: 'unregistered' });
    for (const ref of ['atlas', 'agent:atlas', 'lane-atlas', atlasId]) {
      const listed = listBusWorkStatuses({ root, now: NOW, owner: ref });
      expect(listed).toMatchObject({ status: 'ok',
        owner: { ref, identity: atlasId, registry: 'available' } });
      if (listed.status !== 'ok') throw new Error('expected ok');
      expect(listed.statuses.map(row => row.jobId).sort()).toEqual(['RQ-1', 'RQ-2', 'RQ-3']);
    }
    const excluded = listBusWorkStatuses({ root, now: NOW, excludeOwner: 'atlas' });
    if (excluded.status !== 'ok') throw new Error('expected ok');
    expect(excluded.statuses.map(row => row.jobId)).toEqual(['RQ-4']);
    // Owner and job filters compose.
    expect(listBusWorkStatuses({ root, now: NOW, owner: 'atlas', job: 'RQ-2' }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-2' }] });
    // An unresolvable owner falls back to the exact label and says so.
    const labelOnly = listBusWorkStatuses({ root, now: NOW, owner: 'unregistered' });
    expect(labelOnly).toMatchObject({ status: 'ok',
      owner: { ref: 'unregistered', identity: null, registry: 'available' } });
    // A missing store stays an honest empty list; malformed labels are invalid.
    expect(listBusWorkStatuses({ root: tempDir('bus-statuses-'), now: NOW, owner: 'atlas' }))
      .toMatchObject({ status: 'ok', source: 'missing', statuses: [],
        owner: { ref: 'atlas', identity: null, registry: 'missing' } });
    expect(listBusWorkStatuses({ root, now: NOW, owner: 'bad owner' })).toMatchObject({ status: 'invalid' });
  });

  it('matches only the exact owner label when the registry is unreadable', () => {
    const root = tempDir('bus-statuses-');
    registerAgentIdentity({ handle: 'atlas', aliases: ['lane-atlas'] }, { root });
    status(root, 'RQ-1', { owner: 'atlas' });
    status(root, 'RQ-2', { owner: 'agent:atlas' });
    writeFileSync(join(root, 'agent-identities', 'registry.json'), 'corrupt');
    const listed = listBusWorkStatuses({ root, now: NOW, owner: 'atlas' });
    expect(listed).toMatchObject({ status: 'ok', source: 'available',
      owner: { ref: 'atlas', identity: null, registry: 'unavailable' } });
    if (listed.status !== 'ok') throw new Error('expected ok');
    expect(listed.statuses.map(row => row.jobId)).toEqual(['RQ-1']);
  });

  it('searches the rendered row fields with --contains and pages with --limit', () => {
    const root = tempDir('bus-statuses-');
    status(root, 'RQ-ALPHA', { status: 'running', claimKeys: ['queue:RQ-ALPHA', 'path:ashlrai/phantom:src/**'], updatedAt: NOW - 30_000 });
    status(root, 'RQ-BETA', { status: 'done', owner: 'beta-seat', repo: 'ashlrai/other', updatedAt: NOW - 10_000 });
    status(root, 'RQ-GAMMA', { status: 'idle', provider: 'claude', updatedAt: NOW });
    // A claim-key needle matches the row that declares it.
    const byKey = listBusWorkStatuses({ root, now: NOW, contains: 'src/**' });
    if (byKey.status !== 'ok') throw new Error('expected ok');
    expect(byKey.statuses.map(row => row.jobId)).toEqual(['RQ-ALPHA']);
    // A provider needle matches across rows.
    expect(listBusWorkStatuses({ root, now: NOW, contains: 'claude' }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-GAMMA' }] });
    // --limit pages newest-first and reports the honest truncation pair.
    const paged = listBusWorkStatuses({ root, now: NOW, limit: 2 });
    expect(paged).toMatchObject({ status: 'ok', matched: 3, omitted: 1 });
    if (paged.status !== 'ok') throw new Error('expected ok');
    expect(paged.statuses.map(row => row.jobId)).toEqual(['RQ-GAMMA', 'RQ-BETA']);
    expect(listBusWorkStatuses({ root, now: NOW, contains: '   ' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkStatuses({ root, now: NOW, limit: 0 })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkStatuses({ root, now: NOW, limit: 513 })).toMatchObject({ status: 'invalid' });
  });

  it('joins live coordination holds over each row\'s declared claim keys', () => {
    const root = tempDir('bus-statuses-');
    status(root, 'RQ-HELD', { claimKeys: ['queue:RQ-HELD', 'repo:free/repo'], updatedAt: NOW });
    status(root, 'RQ-FREE', { claimKeys: ['queue:RQ-FREE'], updatedAt: NOW - 1_000 });
    // A live claim on one declared key blocks it; the sibling stays free.
    expect(acquireCoordination({ root, origin: 'message', key: 'queue:RQ-HELD', owner: 'other-seat',
      sourceId: 'env-1', leaseMs: 60_000, leaseUntil: NOW + 60_000, now: NOW }).status).toBe('acquired');
    const listed = listBusWorkStatuses({ root, now: NOW });
    if (listed.status !== 'ok') throw new Error('expected ok');
    const held = listed.statuses.find(row => row.jobId === 'RQ-HELD');
    expect(held).toMatchObject({ held: true, heldKeys: ['queue:RQ-HELD'], freeKeys: ['repo:free/repo'],
      holdersTruncated: false });
    expect(held?.holders).toEqual([{ claimKey: 'queue:RQ-HELD', owner: 'other-seat',
      leaseUntil: NOW + 60_000, origin: 'message' }]);
    const free = listed.statuses.find(row => row.jobId === 'RQ-FREE');
    expect(free).toMatchObject({ held: false, heldKeys: [], freeKeys: ['queue:RQ-FREE'],
      holders: [], holdersTruncated: false });
  });

  it('keeps an unreadable table unavailable rather than zero', () => {
    const root = tempDir('bus-statuses-');
    status(root, 'RQ-1');
    writeFileSync(join(root, 'coordination', 'claims.json'), 'invalid JSON');
    expect(listBusWorkStatuses({ root, now: NOW })).toEqual({ status: 'unavailable', asOf: new Date(NOW).toISOString() });
    expect(listBusWorkStatuses({ root, now: NOW, job: 'RQ-1' })).toMatchObject({ status: 'unavailable' });
    expect(listBusWorkStatuses({ root, now: NOW, owner: 'dot-main' })).toMatchObject({ status: 'unavailable' });
  });
});

describe('agents bus work statuses', () => {
  let root: string;
  const previousRuns = process.env['ASHLR_RUNS_DIR'];
  beforeEach(() => {
    root = tempDir('bus-statuses-cli-');
    process.env['ASHLR_RUNS_DIR'] = join(root, 'runs');
  });
  afterEach(() => {
    if (previousRuns === undefined) delete process.env['ASHLR_RUNS_DIR'];
    else process.env['ASHLR_RUNS_DIR'] = previousRuns;
  });

  async function cli(args: string[], env: NodeJS.ProcessEnv = {}, json = true) {
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsBusUnified([...args, ...(json ? ['--json'] : []), '--root', root], t => out.push(t), t => err.push(t), env);
    const text = out.length ? out.join('\n') : err.join('\n');
    return { code, json: json && out.length ? JSON.parse(text) : undefined, text };
  }

  it('lists recorded statuses as JSON and as a human summary', async () => {
    status(root, 'RQ-CLI', { status: 'running', updatedAt: NOW });
    const listed = await cli(['work', 'statuses']);
    expect(listed.code).toBe(0);
    expect(listed.json).toMatchObject({ status: 'ok', source: 'available',
      statuses: [{ jobId: 'RQ-CLI', status: 'running', owner: 'dot-main' }] });
    const human = await cli(['work', 'statuses', '--job', 'RQ-CLI'], {}, false);
    expect(human.code).toBe(0);
    expect(human.text).toContain('RQ-CLI status=running owner=dot-main provider=devin repo=ashlrai/phantom');
    expect(human.text).toContain('statuses=1 source=available');
  });

  it('filters by --provider and refuses values outside the PROVIDERS enum', async () => {
    status(root, 'RQ-DEVIN', { provider: 'devin', updatedAt: NOW - 10_000 });
    status(root, 'RQ-CLAUDE', { provider: 'claude', updatedAt: NOW });
    const listed = await cli(['work', 'statuses', '--provider', 'claude']);
    expect(listed.code).toBe(0);
    expect(listed.json).toMatchObject({ status: 'ok',
      statuses: [{ jobId: 'RQ-CLAUDE', provider: 'claude' }] });
    expect(listed.json.statuses).toHaveLength(1);
    expect((await cli(['work', 'statuses', '--provider', 'bogus']))).toMatchObject({ code: 2 });
    expect((await cli(['work', 'statuses', '--provider', 'Devin']))).toMatchObject({ code: 2 });
  });

  it('frames the list as untrusted data and reports usage errors', async () => {
    status(root, 'RQ-FRAME', { status: 'done', updatedAt: NOW });
    const framed = await cli(['work', 'statuses', '--frame', 'claude'], {}, false);
    expect(framed.code).toBe(0);
    expect(framed.text).toContain('BEGIN UNTRUSTED AGENT BUS WORK STATUSES');
    expect(framed.text).toContain('END UNTRUSTED AGENT BUS WORK STATUSES');
    expect(framed.text).toContain('RQ-FRAME status=done');
    const framedJson = await cli(['work', 'statuses', '--frame', 'codex']);
    expect(framedJson.json.framed).toContain('BEGIN UNTRUSTED AGENT BUS WORK STATUSES');
    expect(await cli(['work', 'statuses', '--status', 'bogus'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'statuses', '--repo', 'not a slug'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'statuses', '--limit', '0'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'statuses', '--limit', '513'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'statuses', '--frame', 'bogus-cli'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'statuses', 'extra-positional'])).toMatchObject({ code: 2 });
  });

  it('renders live claim coverage on the human line', async () => {
    status(root, 'RQ-HELD', { claimKeys: ['queue:RQ-HELD', 'repo:free/repo'], status: 'running', updatedAt: NOW });
    expect(acquireCoordination({ root, origin: 'message', key: 'queue:RQ-HELD', owner: 'other-seat',
      sourceId: 'env-1', leaseMs: 60_000, leaseUntil: NOW + 60_000, now: NOW }).status).toBe('acquired');
    const human = await cli(['work', 'statuses', '--job', 'RQ-HELD'], {}, false);
    expect(human.code).toBe(0);
    expect(human.text).toContain('held=yes');
    expect(human.text).toContain('free=repo:free/repo');
    expect(human.text).toContain('heldkeys=queue:RQ-HELD');
    expect(human.text).toContain('holders=queue:RQ-HELD>other-seat@');
  });
});
