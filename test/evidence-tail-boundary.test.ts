/**
 * Append-only evidence-journal bounded-tail reads — the proof-byte window
 * every remaining hand-rolled tail reader now uses, plus the shared
 * readPrivateFileTailCapped helper ~15 callers discard-first through. When a
 * journal outgrows its read bound and the window opens exactly on a line
 * boundary, the byte before the window is '\n' and the first retained line is
 * complete: it must be kept, not dropped with the partial-prefix discard.
 * A window opening mid-line still drops the partial prefix. Fixtures are
 * sized against each reader's bound; no HOME is touched.
 */
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { readInboxAckStates } from '../src/core/fleet/inbox-ack-state.js';
import { readLandedCloses } from '../src/core/fleet/landed-closes-read.js';
import { readHotPatchLog } from '../src/core/improve/hot-patch.js';
import { postureEvidence } from '../src/core/queue/route-explain.js';
import { readLogTail } from '../src/core/verse/fleet-launch-stall-api.js';
import { readPrivateFileTailCapped } from '../src/core/verse/preferences.js';

const TARGET = 'TARGET-RECORD-7f3a9c';
const TAIL_256K = 256 * 1024;

function dir(): string {
  return mkdtempSync(join(tmpdir(), 'evidence-tail-'));
}

function write(path: string, content: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content, { mode: 0o600 });
}

/** First non-empty line of a tail read's text — the first retained record. */
function firstRecord(text: string | null | undefined): string | undefined {
  return text?.split('\n').find((line) => line.trim().length > 0);
}

/**
 * File of exactly `bound + 2` bytes whose tail window (bound + 1 proof
 * byte) opens on a line boundary: file[0] is cut, file[1] is the '\n'
 * proof byte, then the complete target line, then blank lines.
 */
function boundaryContent(bound: number, target: string): string {
  const head = 'X\n';
  const body = `${target}\n`;
  const pad = bound + 2 - Buffer.byteLength(head) - Buffer.byteLength(body);
  return head + body + '\n'.repeat(pad);
}

/** Same size, but the window opens inside a run of 'x' padding. */
function midlineContent(bound: number, target: string): string {
  const head = 'x'.repeat(64) + '\n';
  const body = `${target}\n`;
  const pad = bound + 2 - Buffer.byteLength(head) - Buffer.byteLength(body);
  return head + body + '\n'.repeat(pad);
}

describe('append-only evidence tail reads — boundary-aligned first line', () => {
  it('fleet-launch-stall readLogTail keeps a boundary-aligned first line', async () => {
    const bound = 512;
    const path = join(dir(), 'dispatchd.log');
    write(path, boundaryContent(bound, TARGET));
    expect(firstRecord(await readLogTail(path, bound))).toBe(TARGET);
    write(path, midlineContent(bound, TARGET));
    expect(firstRecord(await readLogTail(path, bound))).toBe(TARGET);
  });

  it('landed-closes readLandedCloses counts a boundary-aligned first row', async () => {
    const runsDir = dir();
    const now = Date.now();
    const row = JSON.stringify({ at: new Date(now).toISOString(), pr: 4242, outcome: 'closed' });
    write(join(runsDir, 'queue', 'landed-closes.jsonl'), boundaryContent(TAIL_256K, row));
    const report = await readLandedCloses(runsDir, now);
    expect(report.known).toBe(true);
    expect(report.closed).toBe(1);
    expect(report.rows?.[0]?.pr).toBe(4242);
  });

  it('inbox-ack-state readInboxAckStates keeps a boundary-aligned first row', () => {
    const runsDir = dir();
    const row = JSON.stringify({ entryId: 'boundary-ack-1', status: 'acked' });
    write(join(runsDir, 'queue', 'inbox-acks.jsonl'), boundaryContent(TAIL_256K, row));
    const states = readInboxAckStates(runsDir);
    expect(states.get('boundary-ack-1')?.status).toBe('acked');
  });

  it('preferences readPrivateFileTailCapped exposes the proof byte so caller discards keep boundary lines', () => {
    const bound = 512;
    const path = join(dir(), 'store.jsonl');
    write(path, boundaryContent(bound, TARGET));
    const read = readPrivateFileTailCapped(path, bound);
    expect(read?.truncated).toBe(true);
    // The proof byte leads the text: '\n' + the complete first retained line.
    expect(read?.text.startsWith(`\n${TARGET}`)).toBe(true);
    // A caller's torn-first-line discard then keeps the boundary line.
    expect(firstRecord(read?.text.slice(read.text.indexOf('\n') + 1))).toBe(TARGET);
  });

  it('preferences readPrivateFileTailCapped still drops a mid-line partial prefix', () => {
    const bound = 512;
    const path = join(dir(), 'store.jsonl');
    write(path, midlineContent(bound, TARGET));
    const read = readPrivateFileTailCapped(path, bound);
    expect(read?.truncated).toBe(true);
    expect(read?.text.startsWith(TARGET)).toBe(false);
    expect(firstRecord(read?.text.slice(read.text.indexOf('\n') + 1))).toBe(TARGET);
  });

  it('hot-patch readHotPatchLog keeps a boundary-aligned first line', () => {
    const path = join(dir(), 'hot-patch.log');
    write(path, boundaryContent(TAIL_256K, TARGET));
    expect(firstRecord(readHotPatchLog(path))).toBe(TARGET);
  });

  it('route-explain postureEvidence reads a boundary-aligned work-market row', async () => {
    const root = dir();
    const row = JSON.stringify({
      schema: 'work-market.v1', event: 'posture', ts: '2026-12-01T00:00:00.000Z',
      lanes: { 'lane-a': { posture: 'balanced', posture_reason: 'ok', projected_unused_pct: null, hours_to_reset: null } },
    });
    write(join(root, 'metrics', 'work-market.jsonl'), boundaryContent(TAIL_256K, row));
    const posture = await postureEvidence(root);
    expect(posture?.lanes['lane-a']?.posture).toBe('balanced');
  });
});
