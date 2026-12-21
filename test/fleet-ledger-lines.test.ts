import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readLedgerLines } from '../src/core/fleet/ledger-lines.js';

describe('readLedgerLines', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ledger-lines-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const collect = async (path: string) => {
    const lines: string[] = [];
    const ok = await readLedgerLines(path, line => lines.push(line));
    return { ok, lines };
  };

  it('delivers every line of a regular file in order and reports success', async () => {
    const path = join(dir, 'jobs.jsonl');
    writeFileSync(path, 'a\nb\n\nc');
    expect(await collect(path)).toEqual({ ok: true, lines: ['a', 'b', '', 'c'] });
  });

  it('splits CRLF lines without leaving carriage returns', async () => {
    const path = join(dir, 'crlf.jsonl');
    writeFileSync(path, 'a\r\nb\r\n');
    expect(await collect(path)).toEqual({ ok: true, lines: ['a', 'b'] });
  });

  it('treats an empty file as a readable ledger with no lines', async () => {
    const path = join(dir, 'empty.jsonl');
    writeFileSync(path, '');
    expect(await collect(path)).toEqual({ ok: true, lines: [] });
  });

  it('reports failure, not an empty ledger, for a missing path', async () => {
    expect(await collect(join(dir, 'missing.jsonl'))).toEqual({ ok: false, lines: [] });
  });

  it('refuses a directory and a symlink to a real file', async () => {
    const real = join(dir, 'real.jsonl');
    writeFileSync(real, 'secret\n');
    symlinkSync(real, join(dir, 'link.jsonl'));
    mkdirSync(join(dir, 'folder'));
    expect(await collect(join(dir, 'link.jsonl'))).toEqual({ ok: false, lines: [] });
    expect(await collect(join(dir, 'folder'))).toEqual({ ok: false, lines: [] });
  });

  it('invalidates the measurement when the line callback throws', async () => {
    const path = join(dir, 'jobs.jsonl');
    writeFileSync(path, 'a\nb\nc\n');
    const seen: string[] = [];
    const ok = await readLedgerLines(path, line => { seen.push(line); if (line === 'b') throw new Error('boom'); });
    expect(ok).toBe(false);
    expect(seen).toEqual(['a', 'b']);
  });
});
