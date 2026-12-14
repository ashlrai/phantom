import { describe, expect, it, vi, afterEach } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdQueue } from '../src/cli/queue.js';
import { cmdQueueAutofill } from '../src/cli/queue-autofill.js';

/**
 * Every `phm queue*` --json failure answers the same typed command envelope —
 * {schemaVersion, command, error:{code,message,fix}} — instead of the bare
 * {"error": ...} objects, schema-wrapped strings or plain stderr text the
 * verbs used to print. Text mode is unchanged: the same message on stderr,
 * the same exit code.
 */

interface Run { code: number; out: string; err: string }

async function run(args: string[]): Promise<Run> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  const code = await cmdQueue(args);
  const out = { code, out: log.mock.calls.flat().join('\n'), err: err.mock.calls.flat().join('\n') };
  log.mockRestore(); err.mockRestore();
  return out;
}

const envelope = (command: string, code: string) =>
  expect.objectContaining({ schemaVersion: 1, command, error: expect.objectContaining({ code }) });

describe('phm queue --json failures answer the typed command envelope', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it('stuck on a machine with no dispatcher queue', async () => {
    const runs = await mkdtemp(join(tmpdir(), 'queue-envelope-'));
    try {
      vi.stubEnv('ASHLR_RUNS_DIR', runs);
      const res = await run(['stuck', '--json']);
      expect(res.code).toBe(1);
      expect(res.err).toBe('');
      const body = JSON.parse(res.out);
      expect(body).toMatchObject(envelope('stuck', 'error'));
      expect(body.error.message).toContain(join(runs, 'queue', 'router-queue.md'));
      expect(body.error.fix).toBe('Run: phm queue --help');
    } finally { await rm(runs, { recursive: true, force: true }); }
  });

  it('autofill with no slot target and no --min used to print plain text under --json', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const code = await cmdQueueAutofill(['--lane', 'codex', '--json'], {
      readLane: async () => ({ running: 0, target: null, queued: 0 }),
    });
    const body = JSON.parse(log.mock.calls.flat().join('\n'));
    expect(code).toBe(2);
    expect(body).toMatchObject(envelope('autofill', 'usage'));
    expect(body.error.message).toBe('The lane has no slot target; pass --min <n>.');
    expect(err).not.toHaveBeenCalled();
    log.mockRestore(); err.mockRestore();
  });

  it('report on an unreadable events file used to print only stderr prose under --json', async () => {
    const runs = await mkdtemp(join(tmpdir(), 'queue-envelope-'));
    try {
      const missing = join(runs, 'events.json');
      const res = await run(['report', '--events', missing, '--json']);
      expect(res.code).toBe(1);
      expect(res.err).toBe('');
      const body = JSON.parse(res.out);
      expect(body).toMatchObject(envelope('report', 'error'));
      expect(body.error.message).toContain('queue report:');
    } finally { await rm(runs, { recursive: true, force: true }); }
  });

  it('a steering refusal keeps its QueueSteerCode inside the envelope', async () => {
    const runs = await mkdtemp(join(tmpdir(), 'queue-envelope-'));
    try {
      // The queue dir must exist for the ready.lock flock; ready.tsv stays
      // absent so the steer refuses queue-missing like a queue-less node.
      await mkdir(join(runs, 'queue'), { recursive: true });
      vi.stubEnv('ASHLR_RUNS_DIR', runs);
      const res = await run(['top', 'RQ-NOPE', '--json']);
      expect(res.code).toBe(1);
      const body = JSON.parse(res.out);
      expect(body).toMatchObject(envelope('top', 'queue-missing'));
      expect(body.error.message).toBe('The queue is unavailable.');
    } finally { await rm(runs, { recursive: true, force: true }); }
  });

  it('usage refusals carry code usage and the verb usage text, whatever flag order', async () => {
    const res = await run(['batches', '--bogus', '--json']);
    expect(res.code).toBe(2);
    const body = JSON.parse(res.out);
    expect(body).toMatchObject(envelope('batches', 'usage'));
    expect(body.error.message).toContain('phm queue batches');
    expect(body.readOnly).toBe(true);

    const unknown = await run(['no-such-verb', '--json']);
    expect(unknown.code).toBe(2);
    expect(JSON.parse(unknown.out)).toMatchObject(envelope('queue', 'usage'));
  });

  it('visits-sync used to wear the success schema with a bare-string error', async () => {
    const runs = await mkdtemp(join(tmpdir(), 'queue-envelope-'));
    try {
      const res = await run(['visits-sync', '--jobs', join(runs, 'missing.jsonl'), '--json']);
      expect(res.code).toBe(1);
      const body = JSON.parse(res.out);
      expect(body).toMatchObject(envelope('visits-sync', 'error'));
      expect(body.error.message).toContain('queue visits-sync:');
    } finally { await rm(runs, { recursive: true, force: true }); }
  });

  it('a job-queue failure names the op once argv proves it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'queue-envelope-'));
    try {
      const res = await run(['add', 'RQ-X', '--dir', dir, '--json']);
      expect(res.code).toBe(1);
      const body = JSON.parse(res.out);
      expect(body).toMatchObject(envelope('add', 'error'));
      expect(body.error.message).toContain('Required:');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('text mode is unchanged: the same message on stderr, the same exit code', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const code = await cmdQueueAutofill(['--lane', 'codex'], {
      readLane: async () => ({ running: 0, target: null, queued: 0 }),
    });
    expect(code).toBe(2);
    expect(err).toHaveBeenCalledWith('The lane has no slot target; pass --min <n>.');
    expect(log).not.toHaveBeenCalled();
    log.mockRestore(); err.mockRestore();
  });
});
