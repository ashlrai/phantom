/**
 * Fleet evidence-journal bounded-tail reads — the shared proof-byte window
 * every jobs-ledger / dispatch-event tail reader now uses. When a journal
 * outgrows its read bound and the window opens exactly on a line boundary,
 * the byte before the window is '\n' and the first retained line is
 * complete: it must be kept, not dropped with the partial-prefix discard.
 * A window opening mid-line still drops the partial prefix. Fixtures are
 * sized against each reader's injectable bound; no HOME is touched.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { readFleetBusFeedEventsSync } from '../src/core/fleet/bus-feed.js';
import { readDispatchEventsLogWindow } from '../src/core/fleet/dispatch-events-read.js';
import { readJobsTail } from '../src/core/fleet/report-ledger.js';
import { readSource } from '../src/core/fleet/runs-parked-queue.js';
import { readTail } from '../src/cli/fleet-empty-causes.js';

const TARGET = 'TARGET-RECORD-7f3a9c';

function dir(): string {
  return mkdtempSync(join(tmpdir(), 'fleet-tail-'));
}

function write(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o600 });
}

/** First non-empty line of a tail read's text — the first retained record. */
function firstRecord(text: string | null | undefined): string | undefined {
  return text?.split('\n').find((line) => line.trim().length > 0);
}

/**
 * File of exactly `bound + 2` bytes whose tail window (bound + 1 proof
 * byte) opens on a line boundary: file[0] is cut, file[1] is the '\n'
 * proof byte, then the complete target line, then blank lines. The proof
 * byte before the window is that '\n', so the target line is the first
 * retained record and must be kept.
 */
function boundaryContent(bound: number, target: string): string {
  const head = 'X\n';
  const body = `${target}\n`;
  const pad = bound + 2 - Buffer.byteLength(head) - Buffer.byteLength(body);
  return head + body + '\n'.repeat(pad);
}

/**
 * Same size, but the window opens inside a run of 'x' padding: the partial
 * 'x' line is dropped and the target line is the first retained record.
 */
function midlineContent(bound: number, target: string): string {
  const head = 'x'.repeat(64) + '\n';
  const body = `${target}\n`;
  const pad = bound + 2 - Buffer.byteLength(head) - Buffer.byteLength(body);
  return head + body + '\n'.repeat(pad);
}

describe('fleet evidence-journal bounded-tail reads', () => {
  it('report-ledger readJobsTail keeps a boundary-aligned first line', async () => {
    const bound = 512;
    const path = join(dir(), 'jobs.jsonl');
    write(path, boundaryContent(bound, TARGET));
    const read = await readJobsTail(path, bound);
    expect(read.missing).toBe(false);
    expect(read.truncated).toBe(true);
    expect(firstRecord(read.text)).toBe(TARGET);
  });

  it('report-ledger readJobsTail still drops a partial first line mid-window', async () => {
    const bound = 512;
    const path = join(dir(), 'jobs.jsonl');
    write(path, midlineContent(bound, TARGET));
    const read = await readJobsTail(path, bound);
    expect(read.truncated).toBe(true);
    expect(firstRecord(read.text)).toBe(TARGET);
  });

  it('dispatch-events readDispatchEventsLogWindow keeps a boundary-aligned first line', async () => {
    const bound = 512;
    const runsDir = dir();
    write(join(runsDir, 'dispatch-events.log'), boundaryContent(bound, TARGET));
    const window = await readDispatchEventsLogWindow(runsDir, bound);
    expect(window.truncated).toBe(true);
    expect(firstRecord(window.text)).toBe(TARGET);
  });

  it('runs-parked-queue readSource keeps a boundary-aligned first line', async () => {
    const bound = 512;
    const path = join(dir(), 'jobs.jsonl');
    write(path, boundaryContent(bound, TARGET));
    const slice = await readSource(path, bound, true);
    expect(slice.state).toBe('healthy');
    expect(firstRecord(slice.text)).toBe(TARGET);
  });

  it('fleet-empty-causes readTail keeps a boundary-aligned first line', async () => {
    const bound = 512;
    const path = join(dir(), 'jobs.jsonl');
    write(path, boundaryContent(bound, TARGET));
    const text = await readTail(path, bound);
    expect(firstRecord(text)).toBe(TARGET);
  });

  it('bus-feed events sync read keeps a boundary-aligned first event', () => {
    const bound = 256 * 1024;
    const target = '2026-12-01 00:00:00 LAUNCH boundary-marker-event';
    const path = join(dir(), 'dispatch-events.log');
    const content = boundaryContent(bound, `${target}\n`);
    expect(Buffer.byteLength(content)).toBe(bound + 2);
    write(path, content);
    const feed = readFleetBusFeedEventsSync({ eventsFile: path });
    expect(feed.eventsWindowed).toBe(true);
    expect(feed.events.some((event) => event.text.includes('boundary-marker-event'))).toBe(true);
  });
});
