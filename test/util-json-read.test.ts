import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readJsonOrNull, readJsonSyncOrNull } from '../src/core/util/json-read.js';

let dir: string;

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ashlr-json-read-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('readJsonOrNull', () => {
  it('parses a JSON file', async () => {
    const path = join(dir, 'ok.json');
    writeFileSync(path, '{"a":1}');
    await expect(readJsonOrNull(path)).resolves.toEqual({ a: 1 });
  });

  it('returns null for a missing file', async () => {
    await expect(readJsonOrNull(join(dir, 'missing.json'))).resolves.toBeNull();
  });

  it('returns null for malformed JSON', async () => {
    const path = join(dir, 'bad.json');
    writeFileSync(path, '{not json');
    await expect(readJsonOrNull(path)).resolves.toBeNull();
  });
});

describe('readJsonSyncOrNull', () => {
  it('parses a JSON file with the caller type', () => {
    const path = join(dir, 'ok.json');
    writeFileSync(path, '{"schema":"x.v1"}');
    expect(readJsonSyncOrNull<{ schema: string }>(path)).toEqual({ schema: 'x.v1' });
  });

  it('returns null for a missing file', () => {
    expect(readJsonSyncOrNull(join(dir, 'missing.json'))).toBeNull();
  });

  it('returns null for malformed JSON', () => {
    const path = join(dir, 'bad.json');
    writeFileSync(path, 'nope');
    expect(readJsonSyncOrNull(path)).toBeNull();
  });
});
