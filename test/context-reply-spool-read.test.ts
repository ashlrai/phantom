import { mkdtemp, mkdir, writeFile, rm, symlink, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultContextReplySpoolDir, listContextReplySpool, readContextReplySpool,
} from '../src/core/fleet/context-reply-spool-read.js';
import { savePendingContextReply } from '../src/core/fleet/context-reply-spool.js';
import { cmdFleetContextDrain } from '../src/cli/fleet-context-drain.js';
import { readUnifiedBusStatus } from '../src/core/agents/bus-status.js';
import { validateBusEnvelope, type BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import { ashlrHome } from '../src/core/cloud/store.js';

let root: string, busRoot: string, spoolDir: string, out: string;
const sink = (write: (s: string) => void) => new Writable({ write(c, _e, done) { write(String(c)); done(); } });
const io = () => ({ stdout: sink(s => { out += s; }), stderr: sink(() => {}) });
const reply = (id: string, ttl = 60000): BusEnvelope =>
  ({ id, from: 'worker', to: 'requester', priority: 'P2', ttl, body: { kind: 'note', text: `reply ${id}` } });
const spool = (value: BusEnvelope, preparedAt = Date.now()) =>
  savePendingContextReply(spoolDir, { reply: value, preparedAt, workerExit: { status: 'returned', exitCode: 0 } });
const wireJson = (value: BusEnvelope): string => {
  const checked = validateBusEnvelope(value);
  if (!checked.ok) throw new Error('bad fixture');
  return checked.json;
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'context-spool-read-'));
  vi.stubEnv('HOME', root); vi.stubEnv('ASHLR_HOME', join(root, '.ashlr')); vi.stubEnv('ASHLR_RUNS_DIR', join(root, '.ashlr-runs'));
  busRoot = join(root, 'fleet'); spoolDir = join(busRoot, 'context-replies'); out = '';
  // The fleet root exists so the spool's parent does; the spool dir itself
  // stays absent until a test creates it (verified-missing coverage).
  await mkdir(busRoot, { recursive: true, mode: 0o700 });
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

describe('defaultContextReplySpoolDir', () => {
  it('derives the shared spool under the bus root, falling back to the fleet home', () => {
    expect(defaultContextReplySpoolDir('/x/fleet')).toBe(join('/x/fleet', 'context-replies'));
    expect(defaultContextReplySpoolDir(undefined)).toBe(join(ashlrHome(), 'fleet', 'context-replies'));
  });
});

describe('readContextReplySpool', () => {
  it('reports a verified-missing directory with real zeros', async () => {
    expect(readContextReplySpool(spoolDir)).toEqual({
      status: 'missing', scanned: 0, pending: 0, expired: 0, corrupt: 0, truncated: false });
  });

  it('reports unsafe for a non-directory, non-private or relative path', async () => {
    await writeFile(spoolDir, 'not a directory');
    expect(readContextReplySpool(spoolDir).status).toBe('unsafe');
    await rm(spoolDir);
    await mkdir(spoolDir, { mode: 0o755 });
    expect(readContextReplySpool(spoolDir).status).toBe('unsafe');
    await rm(spoolDir, { recursive: true });
    await mkdir(join(root, 'real'), { mode: 0o700 });
    await symlink(join(root, 'real'), spoolDir);
    expect(readContextReplySpool(spoolDir).status).toBe('unsafe');
    await rm(spoolDir);
    const refused = readContextReplySpool('relative/spool');
    expect(refused.status).toBe('unsafe');
    expect(refused).toMatchObject({ pending: null, expired: null, corrupt: null, truncated: null });
  });

  it('counts pending, expired and corrupt records and ignores non-record entries', async () => {
    await mkdir(spoolDir, { mode: 0o700 });
    expect(spool(reply('live-a'))).toBe('saved');
    expect(spool(reply('live-b'))).toBe('saved');
    // An expired record: preparedAt far enough back that reply.ttl elapsed.
    expect(spool(reply('old', 1000), Date.now() - 60_000)).toBe('saved');
    // A record-pattern file that is not valid JSON counts corrupt.
    await writeFile(join(spoolDir, `reply-${'a'.repeat(32)}.json`), 'not json', { mode: 0o600 });
    // A non-record entry is scanned but never counted.
    await writeFile(join(spoolDir, 'notes.txt'), 'junk', { mode: 0o600 });
    const read = readContextReplySpool(spoolDir);
    expect(read).toMatchObject({ status: 'ok', pending: 2, expired: 1, corrupt: 1, truncated: false });
    expect(read.scanned).toBe(5);
  });

  it('counts a name-mismatched record as corrupt, the same verdict delivery reaches', async () => {
    await mkdir(spoolDir, { mode: 0o700 });
    // The deterministic name binds reply-<sha256(id)[:32]>; writing the wire
    // under a different record name is tampering, never a pending reply.
    await writeFile(join(spoolDir, `reply-${'0'.repeat(32)}.json`),
      JSON.stringify({ version: 1, wire: wireJson(reply('real-id')), preparedAt: Date.now(),
        workerExit: { status: 'returned', exitCode: 0 } }), { mode: 0o600 });
    expect(readContextReplySpool(spoolDir)).toMatchObject({ status: 'ok', pending: 0, corrupt: 1 });
  });

  it('marks the census truncated when the scan bound is reached', async () => {
    await mkdir(spoolDir, { mode: 0o700 });
    // Fill past the 2048-entry scan bound with non-record junk.
    for (let i = 0; i < 2050; i++) await writeFile(join(spoolDir, `junk-${i}`), 'x', { mode: 0o600 });
    const read = readContextReplySpool(spoolDir);
    expect(read).toMatchObject({ status: 'ok', truncated: true });
    expect(read.scanned).toBe(2048);
  });
});

describe('listContextReplySpool', () => {
  it('reports a verified-missing directory with real zeros and no entries', async () => {
    expect(listContextReplySpool(spoolDir)).toEqual({
      status: 'missing', scanned: 0, pending: 0, expired: 0, corrupt: 0, truncated: false, entries: [] });
  });

  it('reports unsafe for a non-private or relative path', async () => {
    await mkdir(spoolDir, { mode: 0o755 });
    const read = listContextReplySpool(spoolDir);
    expect(read.status).toBe('unsafe');
    expect(read).toMatchObject({ pending: null, expired: null, corrupt: null, truncated: null, entries: [] });
    await rm(spoolDir, { recursive: true });
    expect(listContextReplySpool('relative/spool').status).toBe('unsafe');
  });

  it('lists only deliverable pending records with their parsed payloads', async () => {
    await mkdir(spoolDir, { mode: 0o700 });
    const preparedAt = Date.now() - 5_000;
    expect(spool(reply('live-a'), preparedAt)).toBe('saved');
    expect(spool(reply('live-b'), preparedAt)).toBe('saved');
    // An expired record counts but never lists — no retry can deliver it.
    expect(spool(reply('old', 1000), Date.now() - 60_000)).toBe('saved');
    // A corrupt record-pattern file counts but never lists.
    await writeFile(join(spoolDir, `reply-${'a'.repeat(32)}.json`), 'not json', { mode: 0o600 });
    const read = listContextReplySpool(spoolDir);
    expect(read).toMatchObject({ status: 'ok', pending: 2, expired: 1, corrupt: 1, truncated: false });
    expect(read.entries).toHaveLength(2);
    const ids = read.entries.map(entry => entry.record.reply.id).sort();
    expect(ids).toEqual(['live-a', 'live-b']);
    for (const entry of read.entries) {
      expect(entry.name).toMatch(/^reply-[0-9a-f]{32}\.json$/);
      expect(entry.record.preparedAt).toBe(preparedAt);
      expect(entry.record.workerExit).toEqual({ status: 'returned', exitCode: 0 });
    }
    // Record-name order is deterministic, matching the drain's lexical sweep.
    expect(read.entries.map(entry => entry.name)).toEqual([...read.entries.map(entry => entry.name)].sort());
  });

  it('excludes a name-mismatched record from entries and counts it corrupt', async () => {
    await mkdir(spoolDir, { mode: 0o700 });
    await writeFile(join(spoolDir, `reply-${'0'.repeat(32)}.json`),
      JSON.stringify({ version: 1, wire: wireJson(reply('real-id')), preparedAt: Date.now(),
        workerExit: { status: 'returned', exitCode: 0 } }), { mode: 0o600 });
    const read = listContextReplySpool(spoolDir);
    expect(read).toMatchObject({ status: 'ok', pending: 0, corrupt: 1, entries: [] });
  });
});

describe('agents bus status contextReplies section', () => {
  it('reports the shared spool backlog under the probe root', async () => {
    const options = { root: busRoot, now: () => Date.now() };
    // Verified-missing shared spool: real zeros.
    expect(readUnifiedBusStatus(options).contextReplies)
      .toEqual({ source: 'missing', pending: 0, expired: 0, corrupt: 0, truncated: false });
    expect(spool(reply('stuck-1'))).toBe('saved');
    expect(spool(reply('stuck-2'))).toBe('saved');
    expect(readUnifiedBusStatus(options).contextReplies)
      .toEqual({ source: 'available', pending: 2, expired: 0, corrupt: 0, truncated: false });
  });

  it('degrades only the contextReplies section when the spool is unsafe', async () => {
    const options = { root: busRoot, now: () => Date.now() };
    await mkdir(spoolDir, { mode: 0o755 });
    const status = readUnifiedBusStatus(options);
    expect(status.contextReplies)
      .toEqual({ source: 'unavailable', pending: null, expired: null, corrupt: null, truncated: null });
    expect(status.store.source).toBe('missing');
  });
});

describe('context verb --spool-dir default', () => {
  it('context-drain sweeps the shared spool when --spool-dir is omitted', async () => {
    expect(spool(reply('queued-1'))).toBe('saved');
    expect(spool(reply('queued-2'))).toBe('saved');
    expect(await cmdFleetContextDrain(['--json'], io(), { root: busRoot })).toBe(0);
    const report = JSON.parse(out) as Record<string, unknown>;
    expect(report).toMatchObject({ status: 'ok', mode: 'preview', matched: 2, selected: 2 });
    // The records are untouched by a preview.
    expect(await readdir(spoolDir)).toHaveLength(2);
  });
});
