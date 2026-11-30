import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import {
  queueStatusFailureMessage,
  readQueueStatusDocument,
  readQueueStatusReport,
} from '../src/core/fleet/queue-status-read.js';

const STATUS_PATH = join('/runs', 'queue', 'status.json');
const enoent = () => Object.assign(new Error('gone'), { code: 'ENOENT' });

describe('readQueueStatusDocument', () => {
  it('returns the parsed document on success', async () => {
    await expect(readQueueStatusDocument(STATUS_PATH, async () => '{"a":1}'))
      .resolves.toEqual({ ok: true, status: { a: 1 } });
  });

  it('classifies ENOENT as missing and any other read failure as unreadable', async () => {
    await expect(readQueueStatusDocument(STATUS_PATH, async () => { throw enoent(); }))
      .resolves.toEqual({ ok: false, failure: 'missing' });
    await expect(readQueueStatusDocument(STATUS_PATH, async () => { throw new Error('EACCES secret'); }))
      .resolves.toEqual({ ok: false, failure: 'unreadable' });
  });

  it('classifies a JSON parse failure as invalid', async () => {
    await expect(readQueueStatusDocument(STATUS_PATH, async () => 'not json'))
      .resolves.toEqual({ ok: false, failure: 'invalid' });
    // A document that parses but is not a status object still reaches the
    // caller's projection, which classifies it — see readQueueStatusReport.
    await expect(readQueueStatusDocument(STATUS_PATH, async () => 'null'))
      .resolves.toEqual({ ok: true, status: null });
  });
});

describe('readQueueStatusReport', () => {
  it('runs the projection on a parsed document, awaiting async projections', async () => {
    const report = await readQueueStatusReport(STATUS_PATH, async () => '{"a":1}', async status => {
      await Promise.resolve();
      return { doubled: (status as { a: number }).a * 2 };
    });
    expect(report).toEqual({ ok: true, report: { doubled: 2 } });
  });

  it('classifies a projection throw as invalid without echoing it', async () => {
    const report = await readQueueStatusReport(STATUS_PATH, async () => '{"a":1}', () => {
      throw new Error('Invalid status SECRET');
    });
    expect(report).toEqual({ ok: false, failure: 'invalid' });
    expect(JSON.stringify(report)).not.toContain('SECRET');
  });

  it('passes read failures through without running the projection', async () => {
    let projected = false;
    const report = await readQueueStatusReport(STATUS_PATH, async () => { throw enoent(); }, () => { projected = true; });
    expect(report).toEqual({ ok: false, failure: 'missing' });
    expect(projected).toBe(false);
  });
});

describe('queueStatusFailureMessage', () => {
  it('names the probed path and the no-fleet fix when the status is missing', () => {
    const message = queueStatusFailureMessage('phm fleet starved', STATUS_PATH, 'missing');
    expect(message).toContain(`No dispatcher status at ${STATUS_PATH}`);
    expect(message).toContain('phm fleet starved reads the local dispatcher');
    expect(message).toContain('run it on a node running the fleet');
    expect(message).toContain('set ASHLR_RUNS_DIR');
  });

  it('names the probed path for unreadable and invalid failures', () => {
    expect(queueStatusFailureMessage('phm fleet trim', STATUS_PATH, 'unreadable'))
      .toBe(`Cannot read queue status: ${STATUS_PATH} exists but cannot be read.`);
    expect(queueStatusFailureMessage('phm fleet trim', STATUS_PATH, 'invalid'))
      .toBe(`Cannot read queue status: ${STATUS_PATH} is not a valid dispatchd status document.`);
  });
});
