/**
 * RQ-PHX-TEAMMATETEXTS25: `ashlr fleet teammate-texts` lists unanswered
 * teammate iMessages and marks rowids answered. Hermetic: tmp runs dir,
 * console output spied, nothing is sent.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdFleetTeammateTexts } from '../src/cli/fleet-teammate-texts.js';
import { markTeammateTextsAnswered, recordTeammateText, senderIdFor } from '../src/core/comms/imessage-teammate-inbox.js';
import { TEAMMATE_TEXTS_FRAME_BEGIN, TEAMMATE_TEXTS_FRAME_END } from '../src/core/agents/bus-cli-adapters.js';

const HANDLE = 'teammate@example.test';
const NOW = new Date('2026-11-04T23:46:00Z');
const NOW_MS = NOW.getTime();

let runs = '';
let out: string[] = [];
let err: string[];

const file = () => join(runs, 'imessage', 'teammates.jsonl');
const run = (args: string[]) => cmdFleetTeammateTexts(['--runs-dir', runs, ...args], { now: () => NOW_MS });
const seed = (rowid: number, text: string, at: Date = NOW) =>
  recordTeammateText({ rowid, handle: HANDLE, text }, runs, at);

beforeEach(() => {
  runs = mkdtempSync(join(tmpdir(), 'team-texts-'));
  out = []; err = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.join(' ')); });
});
afterEach(() => { vi.restoreAllMocks(); rmSync(runs, { recursive: true, force: true }); });

describe('fleet teammate-texts', () => {
  it('lists unanswered texts oldest first with age and a waiting summary', async () => {
    seed(11, 'second', new Date(NOW_MS - 4 * 60_000));
    seed(10, 'first', new Date(NOW_MS - 30 * 60_000));
    expect(await run([])).toBe(0);
    expect(out).toHaveLength(3);
    expect(out[0]).toMatch(/^30m {2}10 {2}imessage:[0-9a-f]{16} {2}first$/);
    expect(out[1]).toMatch(/^4m {2}11 {2}imessage:[0-9a-f]{16} {2}second$/);
    expect(out[2]).toBe('2 waiting, oldest 30m');
    expect(out.join('\n')).not.toContain(HANDLE);
  });

  it('prints 0 waiting on an empty inbox and honors --json', async () => {
    expect(await run([])).toBe(0);
    expect(out).toEqual(['0 waiting']);
    out.length = 0;
    seed(10, 'hello team');
    expect(await run(['--json'])).toBe(0);
    const json = JSON.parse(out[0]!);
    expect(json).toEqual({ v: 1, sourceState: 'healthy', texts: [
      { at: NOW.toISOString(), rowid: 10, senderId: senderIdFor(HANDLE), text: 'hello team', ageMinutes: 0 },
    ] });
    expect(out[0]).not.toContain(HANDLE);
  });

  it('filters with --since and hides answered rowids', async () => {
    seed(10, 'old', new Date(NOW_MS - 30 * 60_000));
    seed(11, 'fresh', new Date(NOW_MS - 2 * 60_000));
    expect(await run(['--since', '10'])).toBe(0);
    expect(out.slice(0, -1).map((l) => l.split('  ')[1])).toEqual(['11']);
    expect(out.at(-1)).toBe('1 waiting, oldest 2m');
    out.length = 0;
    markTeammateTextsAnswered([11], runs, NOW);
    expect(await run([])).toBe(0);
    expect(out.slice(0, -1).map((l) => l.split('  ')[1])).toEqual(['10']);
  });

  it('filters with --contains on the scrubbed text, case-insensitive and whitespace-collapsed', async () => {
    seed(10, 'deploy  the\nservice tonight');
    seed(11, 'lunch?');
    seed(12, 'DEPLOY status');
    expect(await run(['--contains', 'Deploy'])).toBe(0);
    expect(out.slice(0, -1).map((l) => l.split('  ')[1])).toEqual(['10', '12']);
    expect(out.at(-1)).toBe('2 waiting, oldest 0m');
    out.length = 0;
    expect(await run(['--contains', 'deploy  the service'])).toBe(0);
    expect(out.slice(0, -1).map((l) => l.split('  ')[1])).toEqual(['10']);
    out.length = 0;
    expect(await run(['--contains', 'nomatch'])).toBe(0);
    expect(out).toEqual(['0 waiting']);
  });

  it('filters with --from on the reported senderId and composes with --contains', async () => {
    const OTHER = 'other@example.test';
    seed(10, 'deploy now');
    recordTeammateText({ rowid: 11, handle: OTHER, text: 'deploy later' }, runs, NOW);
    recordTeammateText({ rowid: 12, handle: OTHER, text: 'unrelated' }, runs, NOW);
    const mine = senderIdFor(HANDLE), theirs = senderIdFor(OTHER);
    expect(await run(['--from', mine])).toBe(0);
    expect(out.slice(0, -1).map((l) => l.split('  ')[1])).toEqual(['10']);
    out.length = 0;
    expect(await run(['--from', theirs, '--contains', 'deploy'])).toBe(0);
    expect(out.slice(0, -1).map((l) => l.split('  ')[1])).toEqual(['11']);
    out.length = 0;
    expect(await run(['--from', 'imessage:0000000000000000'])).toBe(0);
    expect(out).toEqual(['0 waiting']);
  });

  it('refuses read filters combined with the --answered write', async () => {
    seed(10, 'one');
    for (const args of [
      ['--answered', '10', '--since', '5'],
      ['--answered', '10', '--contains', 'one'],
      ['--answered', '10', '--from', senderIdFor(HANDLE)],
    ]) {
      out.length = 0; err = [];
      expect(await run(args)).toBe(2);
      expect(err[0]).toContain('Usage: ashlr fleet teammate-texts');
      expect(out).toHaveLength(0);
    }
    // None of the refused combos marked the rowid.
    expect(await run([])).toBe(0);
    expect(out.join('\n')).toContain('one');
  });

  it('--answered marks rowids and prints the count, then they leave the list', async () => {
    seed(10, 'one'); seed(11, 'two');
    expect(await run(['--answered', '10,11'])).toBe(0);
    expect(out).toEqual(['marked 2 answered']);
    out.length = 0;
    expect(await run([])).toBe(0);
    expect(out).toEqual(['0 waiting']);
    out.length = 0;
    expect(await run(['--answered', '10'])).toBe(0);
    expect(out).toEqual(['marked 0 answered']);
    const ledger = readFileSync(file(), 'utf8');
    expect(ledger.match(/"answered"/g)).toHaveLength(2);
  });

  it('refuses bad arguments with exit 2 and keeps --help free of side effects', async () => {
    for (const args of [['--since', 'abc'], ['--answered', 'x'], ['--answered', '1,'], ['--bogus'], ['--json', '--json']]) {
      err = []; expect(await run(args)).toBe(2);
      expect(err[0]).toContain('Usage: ashlr fleet teammate-texts');
    }
    out.length = 0;
    expect(await cmdFleetTeammateTexts(['--help'])).toBe(0);
    expect(out[0]).toContain('Usage: ashlr fleet teammate-texts');
  });

  it('keeps a malformed ledger line out of the list but reports degraded in json', async () => {
    seed(10, 'fine');
    appendFileSync(file(), 'garbage line\n');
    expect(await run(['--json'])).toBe(0);
    const json = JSON.parse(out[0]!);
    expect(json.sourceState).toBe('degraded');
    expect(json.skipped).toBe(1);
    expect(json.texts).toHaveLength(1);
    out.length = 0;
    // The frame tail names the same coverage inside the untrusted block.
    expect(await run(['--frame', 'claude'])).toBe(0);
    expect(out[0]).toContain('sourceState=degraded skipped=1');
  });

  it('reports windowed coverage when the ledger outgrows the tail read', async () => {
    // Rows past the 8 MiB tail cap: the newest still list, but older records
    // were never observed — the frame tail and --json name windowed, never
    // a complete inbox.
    mkdirSync(join(runs, 'imessage'), { recursive: true });
    const row = `{"v":1,"at":"${NOW.toISOString()}","rowid":9,"senderId":"${senderIdFor(HANDLE)}","text":"${'y'.repeat(60000)}"}\n`;
    appendFileSync(file(), row.repeat(140));
    seed(10, 'live tail row');
    expect(await run(['--json'])).toBe(0);
    const json = JSON.parse(out[0]!);
    expect(json.sourceState).toBe('healthy');
    expect(json.windowed).toBe(true);
    expect(json.skipped).toBeUndefined();
    expect(json.texts.some((t: { rowid: number }) => t.rowid === 10)).toBe(true);
    out.length = 0;
    expect(await run(['--frame', 'devin'])).toBe(0);
    expect(out[0]).toContain('sourceState=healthy windowed=1');
    expect(out[0]).toContain('live tail row');
  });
});

describe('fleet teammate-texts --frame', () => {
  it('prints the read as one bounded block under the TEAMMATE TEXTS markers', async () => {
    seed(11, 'second', new Date(NOW_MS - 4 * 60_000));
    seed(10, 'first', new Date(NOW_MS - 30 * 60_000));
    expect(await run(['--frame', 'claude'])).toBe(0);
    expect(out).toHaveLength(1);
    const frame = out[0]!;
    expect(frame.startsWith(TEAMMATE_TEXTS_FRAME_BEGIN)).toBe(true);
    expect(frame.endsWith(TEAMMATE_TEXTS_FRAME_END)).toBe(true);
    expect(frame).toContain('30m  10  ');
    expect(frame).toContain('first');
    expect(frame).toContain('4m  11  ');
    expect(frame).toContain('second');
    expect(frame).toContain('2 waiting, oldest 30m sourceState=healthy');
    expect(frame).not.toContain(HANDLE);
  });

  it('carries the block as framed beside the full read under --json', async () => {
    seed(10, 'hello team');
    expect(await run(['--frame', 'grok', '--json'])).toBe(0);
    const json = JSON.parse(out[0]!) as { v: number; sourceState: string; texts: unknown[]; framed: string };
    expect(json.v).toBe(1);
    expect(json.sourceState).toBe('healthy');
    expect(json.texts).toHaveLength(1);
    expect(json.framed.startsWith(TEAMMATE_TEXTS_FRAME_BEGIN)).toBe(true);
    expect(json.framed).toContain('hello team');
    expect(json.framed.endsWith(TEAMMATE_TEXTS_FRAME_END)).toBe(true);
  });

  it('names a missing ledger inside the block rather than an invented empty inbox', async () => {
    expect(await run(['--frame', 'devin'])).toBe(0);
    const frame = out[0]!;
    expect(frame.startsWith(TEAMMATE_TEXTS_FRAME_BEGIN)).toBe(true);
    expect(frame).toContain('0 waiting sourceState=missing');
    expect(frame.endsWith(TEAMMATE_TEXTS_FRAME_END)).toBe(true);
  });

  it('names a degraded ledger inside the block', async () => {
    seed(10, 'fine');
    appendFileSync(file(), 'garbage line\n');
    expect(await run(['--frame', 'codex'])).toBe(0);
    expect(out[0]).toContain('sourceState=degraded');
    expect(out[0]).toContain('fine');
  });

  it('flattens a multi-line text into one framed row', async () => {
    seed(10, 'first line\nsecond\tline');
    expect(await run(['--frame', 'cursor'])).toBe(0);
    const frame = out[0]!;
    expect(frame).toContain('first line second line');
    // begin + 1 text row + tail + end = 4 lines
    expect(frame.split('\n')).toHaveLength(4);
  });

  it('exits 2 on a missing, flag-looking, unknown or repeated --frame value', async () => {
    for (const args of [['--frame'], ['--frame', '--json'], ['--frame', 'bogus'],
        ['--frame', 'claude', '--frame', 'grok']]) {
      out.length = 0; err = [];
      expect(await run(args)).toBe(2);
      expect(err[0]).toContain('Usage: ashlr fleet teammate-texts');
      expect(out).toHaveLength(0);
    }
  });

  it('refuses --frame with --answered, which stays a write', async () => {
    seed(10, 'one');
    out.length = 0; err = [];
    expect(await run(['--answered', '10', '--frame', 'claude'])).toBe(2);
    expect(err[0]).toContain('Usage: ashlr fleet teammate-texts');
    expect(out).toHaveLength(0);
    // The refused combo must not have marked the rowid.
    expect(await run([])).toBe(0);
    expect(out.join('\n')).toContain('one');
  });

  it('prints help naming the --frame flag', async () => {
    expect(await cmdFleetTeammateTexts(['--help'])).toBe(0);
    expect(out[0]).toContain('--frame <cli>');
    expect(out[0]).toContain('UNTRUSTED TEAMMATE TEXTS');
  });
});
