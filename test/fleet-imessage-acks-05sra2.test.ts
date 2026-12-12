import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cmdFleetImessageAcks } from '../src/cli/fleet-imessage-acks.js';

const dirs: string[] = [];
function fixture(): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ack-test-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'imessage'));
  return { dir, file: join(dir, 'imessage', 'acks.jsonl') };
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const row = (rowid: number, extra: object = {}) => JSON.stringify({ at: '2026-01-02T03:04:05.000Z', rowid, status: 'accepted', delivery: 'recorded-not-sent', ...extra });
async function run(dir: string, args: string[]) {
  const out: string[] = []; const errors: string[] = [];
  const code = await cmdFleetImessageAcks(args, { runsDir: dir, output: s => out.push(s), error: s => errors.push(s) });
  return { code, out: out.join('\n'), errors: errors.join('\n') };
}

describe('fleet imessage-acks', () => {
  it('prints usage for --help and -h without reading evidence', async () => {
    const { dir } = fixture();
    for (const flag of ['--help', '-h']) {
      const result = await run(dir, [flag]);
      expect(result.code).toBe(0);
      expect(result.out).toContain('Usage: phm fleet imessage-acks');
      expect(result.errors).toBe('');
    }
  });
  it('projects and redacts records in both formats, and does not claim delivery', async () => {
    const { dir, file } = fixture();
    writeFileSync(file, `${row(1, { text: 'FAKE_PRIVATE_TEXT', receipt: 'FAKE_RECEIPT', extra: 'FAKE_EXTRA' })}\n${row(2, { status: 'duplicate', delivery: 'FAKE_PRIVATE_DELIVERY' })}\n`);
    for (const args of [['--json'], []]) {
      const result = await run(dir, args);
      expect(result.code).toBe(0);
      expect(result.out).not.toMatch(/FAKE_|receipt|extra/);
      expect(result.out).toContain('unknown');
      if (args.length) {
        expect(JSON.parse(result.out)).toMatchObject({ sourceState: 'ok', deliveryProof: false, malformedRows: 0, rows: [{ rowid: 1, delivery: 'unknown' }, { rowid: 2, delivery: 'unknown' }] });
      } else expect(result.out).toContain('do not establish delivery');
    }
  });
  it('preserves legacy journal bytes and never trusts claimed proof or native outcomes', async () => {
    const { dir, file } = fixture();
    const labels = ['recorded-not-sent', 'sent', 'delivered', 'failed', 'native-success', 'unknown'];
    const original = labels.map((delivery, index) => row(index + 1, {
      delivery, deliveryProof: true, nativeReturn: { ok: true },
      handle: 'FAKE_PRIVATE_HANDLE', error: 'FAKE_PRIVATE_ERROR', text: 'FAKE_PRIVATE_BODY',
    })).join('\n') + '\n';
    writeFileSync(file, original);
    const result = await run(dir, ['--json']);
    const report = JSON.parse(result.out);
    expect(report.deliveryProof).toBe(false);
    expect(report.rows).toHaveLength(labels.length);
    expect(report.rows.every((entry: { delivery: string }) => entry.delivery === 'unknown')).toBe(true);
    expect(result.out).not.toMatch(/FAKE_|nativeReturn|handle|error|text/);
    expect(readFileSync(file, 'utf8')).toBe(original);
  });
  it('limits rows, bounds the tail, and counts malformed and torn records', async () => {
    const { dir, file } = fixture();
    writeFileSync(file, `${'x'.repeat(300000)}\n${Array.from({ length: 25 }, (_, i) => row(i + 1)).join('\n')}\nnot-json\n{"at":`);
    const result = JSON.parse((await run(dir, ['--limit', '2', '--json'])).out);
    expect(result.rows.map((r: { rowid: number }) => r.rowid)).toEqual([24, 25]);
    expect(result.malformedRows).toBe(2);
    // Coverage: 25 valid rows sat in the scanned window, the limit hid 23,
    // and the 300 KB journal exceeded the 256 KiB tail so older records may
    // be unscanned — reported, never claimed complete.
    expect(result).toMatchObject({ matched: 25, omitted: 23, tailTruncated: true });
  });
  it('distinguishes missing, empty, and unreadable sources', async () => {
    const { dir, file } = fixture();
    // A verified-absent journal is a proven empty window: matched 0, nothing
    // omitted, no tail to cut. An unreadable one leaves every count unknown.
    expect(JSON.parse((await run(dir, ['--json'])).out)).toMatchObject({
      sourceState: 'missing', matched: 0, omitted: 0, tailTruncated: false });
    writeFileSync(file, '');
    expect(JSON.parse((await run(dir, ['--json'])).out)).toMatchObject({
      sourceState: 'ok', rows: [], malformedRows: 0, matched: 0, omitted: 0, tailTruncated: false });
    rmSync(file); mkdirSync(file);
    expect(JSON.parse((await run(dir, ['--json'])).out)).toMatchObject({
      sourceState: 'unreadable', matched: null, omitted: null, tailTruncated: null });
  });
  it('answers --help and -h with usage before reading', async () => {
    const { dir } = fixture();
    for (const flag of ['--help', '-h']) {
      const result = await run(dir, [flag]);
      expect(result.code).toBe(0);
      expect(result.out).toContain('Usage: phm fleet imessage-acks [--limit N] [--rowid N] [--json]');
      expect(result.errors).toBe('');
    }
  });
  it('rejects invalid flags before filesystem reads', async () => {
    const { dir } = fixture();
    for (const args of [['--limit', '0'], ['--limit', '101'], ['--limit', '1.5'], ['--limit'], ['--wat'], ['--limit', '1', '--limit', '2']]) {
      const result = await run(dir, args);
      expect(result.code).toBe(2);
      expect(result.out).toBe('');
      expect(result.errors).toBe('Usage: phm fleet imessage-acks [--limit N] [--rowid N] [--json]');
    }
    // A --json refusal answers the typed command envelope on stdout instead —
    // --json is read off raw argv, so it counts even after the token that fails.
    for (const args of [['--json', '--json'], ['--limit', '0', '--json'], ['--wat', '--json']]) {
      const result = await run(dir, args);
      expect(result.code).toBe(2);
      expect(JSON.parse(result.out)).toMatchObject({ schemaVersion: 1, command: 'imessage-acks', readOnly: true,
        error: { code: 'usage', fix: 'Run: phm fleet imessage-acks --help' } });
      expect(result.errors).toBe('Usage: phm fleet imessage-acks [--limit N] [--rowid N] [--json]');
    }
  });
});
