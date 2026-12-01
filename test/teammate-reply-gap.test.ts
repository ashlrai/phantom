import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { imessageStateDir } from '../src/core/integrations/imessage.js';
import { recordTeammateText } from '../src/core/comms/imessage-teammate-inbox.js';
import { teammateReplyGap, teammateReplyGapFromInbox, type ReplyGapEvent } from '../src/core/comms/teammate-reply-gap.js';

const NOW = Date.UTC(2026, 10, 9, 12, 0, 0);
const min = (n: number) => NOW - n * 60_000;
const ev = (direction: ReplyGapEvent['direction'], at: number): ReplyGapEvent => ({ teammate: 'Ashlr.', direction, at });

const roots: string[] = [];
function runsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'teammate-reply-gap-'));
  roots.push(dir);
  return dir;
}
afterEach(() => { roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });

describe('teammateReplyGap', () => {
  it('is ok inside the warn window', () => {
    const [gap] = teammateReplyGap([ev('inbound', min(2))], NOW);
    expect(gap).toMatchObject({ teammate: 'Ashlr.', unansweredCount: 1, oldestUnansweredMs: 120_000, state: 'ok' });
  });
  it('is late at 6 minutes and counts every waiting text', () => {
    const [gap] = teammateReplyGap([ev('inbound', min(6)), ev('inbound', min(1))], NOW);
    expect(gap).toMatchObject({ unansweredCount: 2, oldestUnansweredMs: 360_000, state: 'late', lastInboundAt: min(1), lastOutboundAt: null });
  });
  it('clears when an outbound follows the inbound', () => {
    const [gap] = teammateReplyGap([ev('inbound', min(20)), ev('outbound', min(15))], NOW);
    expect(gap).toMatchObject({ unansweredCount: 0, oldestUnansweredMs: 0, state: 'ok', lastOutboundAt: min(15) });
  });
  it('is unknown with no evidence source', () => {
    expect(teammateReplyGap(null, NOW).map(gap => gap.state)).toEqual(['unknown']);
  });
  it('returns metadata only', () => {
    const rows = teammateReplyGap([{ ...ev('inbound', min(9)), body: 'hi', phone: '+15555550100' } as ReplyGapEvent], NOW);
    expect(Object.keys(rows[0]!).sort()).toEqual(['lastInboundAt', 'lastOutboundAt', 'oldestUnansweredMs', 'state', 'teammate', 'unansweredCount']);
    expect(JSON.stringify(rows)).not.toMatch(/\+1555|"hi"|body|phone/);
  });
});

describe('teammateReplyGapFromInbox', () => {
  it('reports unknown when the teammate store is absent', () => {
    expect(teammateReplyGapFromInbox(NOW, runsDir()).map(gap => gap.state)).toEqual(['unknown']);
  });
  it('computes verdicts on a healthy store', () => {
    const dir = runsDir();
    expect(recordTeammateText({ rowid: 7, handle: 'teammate@example.invalid', text: 'ping?' }, dir, new Date(min(8)))).toBe(true);
    const [gap] = teammateReplyGapFromInbox(NOW, dir);
    expect(gap).toMatchObject({ unansweredCount: 1, oldestUnansweredMs: 8 * 60_000, state: 'late' });
  });
  it('reports unknown on a degraded store — a dropped row makes ok/late unprovable', () => {
    const dir = runsDir();
    // A real unanswered text that alone would read 'late'…
    expect(recordTeammateText({ rowid: 7, handle: 'teammate@example.invalid', text: 'ping?' }, dir, new Date(min(8)))).toBe(true);
    // …then a damaged line drops coverage: the surviving rows can hide a late
    // inbound or resurrect an answered one, so no per-teammate verdict holds.
    appendFileSync(join(imessageStateDir(dir), 'teammates.jsonl'), 'this is not json\n');
    expect(teammateReplyGapFromInbox(NOW, dir).map(gap => gap.state)).toEqual(['unknown']);
  });
  it('reports unknown on a tail-windowed store — rows beyond the 8 MiB cap are unobserved', () => {
    const dir = runsDir();
    expect(recordTeammateText({ rowid: 1, handle: 'teammate@example.invalid', text: 'ping?' }, dir, new Date(min(60)))).toBe(true);
    // Enough unanswered filler to push the earliest rows beyond the bounded
    // tail read: the windowed store still reports 'healthy', yet a surviving
    // 'ok' or 'late' would be computed on partial coverage.
    const pad = 'x'.repeat(75_000);
    const lines: string[] = [];
    for (let rowid = 2; rowid <= 130; rowid++) {
      lines.push(JSON.stringify({ v: 1, at: new Date(min(30)).toISOString(), rowid, senderId: 'imessage:cccc', text: `${pad}${rowid}` }));
    }
    appendFileSync(join(imessageStateDir(dir), 'teammates.jsonl'), `${lines.join('\n')}\n`);
    expect(teammateReplyGapFromInbox(NOW, dir).map(gap => gap.state)).toEqual(['unknown']);
  });
});
