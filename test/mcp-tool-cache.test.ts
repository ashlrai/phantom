/**
 * Behavior contract for the gateway's disposable tool-inventory cache
 * (src/core/mcp-tool-cache.ts): when a cache key changes, what a reader will
 * trust, and that a cache problem never becomes a gateway problem.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readToolCache, toolCachePath, writeToolCache } from '../src/core/mcp-tool-cache.js';
import type { McpServerSpec } from '../src/core/types.js';

const DAY = 24 * 60 * 60 * 1000;

let work: string;
let server: string;

function spec(over: Partial<McpServerSpec> = {}): McpServerSpec {
  return { name: 'demo', command: server, args: [], ...over } as McpServerSpec;
}

function cacheDir(): string {
  return join(homedir(), '.ashlr', 'cache', 'mcp-tools');
}

function entry(path: string, body: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(body));
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'mcp-tool-cache-'));
  server = join(work, 'server.js');
  writeFileSync(server, 'console.log(1)');
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(work, { recursive: true, force: true });
  rmSync(cacheDir(), { recursive: true, force: true });
});

describe('toolCachePath', () => {
  it('is a stable digest path under the user cache dir', () => {
    const a = toolCachePath(spec(), { PATH: '' });
    expect(a).toBeDefined();
    expect(a).toBe(toolCachePath(spec(), { PATH: '' }));
    expect(dirname(a!)).toBe(cacheDir());
    expect(a).toMatch(/[0-9a-f]{64}\.json$/);
  });

  it('keeps environment values off disk but invalidates when they change', () => {
    const a = toolCachePath(spec(), { PATH: '', API_TOKEN: 'sentinel-value-one' })!;
    const b = toolCachePath(spec(), { PATH: '', API_TOKEN: 'sentinel-value-two' })!;
    expect(a).not.toBe(b);
    expect(a).not.toContain('sentinel');
  });

  it('is independent of env key order', () => {
    expect(toolCachePath(spec(), { A: '1', B: '2' })).toBe(toolCachePath(spec(), { B: '2', A: '1' }));
  });

  it('invalidates when the server name or arguments change', () => {
    const base = toolCachePath(spec(), {});
    expect(toolCachePath(spec({ name: 'other' }), {})).not.toBe(base);
    expect(toolCachePath(spec({ args: ['--mode', 'x'] }), {})).not.toBe(base);
  });

  it('invalidates when the server executable is replaced', () => {
    const before = toolCachePath(spec(), {});
    writeFileSync(server, 'console.log("a much longer replacement build")');
    expect(toolCachePath(spec(), {})).not.toBe(before);
  });

  it('invalidates when an existing file argument changes, and ignores flags', () => {
    const script = join(work, 'entry.mjs');
    writeFileSync(script, 'export {}');
    const before = toolCachePath(spec({ args: [script, '--flag'] }), {});
    writeFileSync(script, 'export const longer = 1');
    expect(toolCachePath(spec({ args: [script, '--flag'] }), {})).not.toBe(before);
  });

  it('invalidates when the nearest package version changes', () => {
    const pkg = join(work, 'package.json');
    writeFileSync(pkg, JSON.stringify({ version: '1.0.0' }));
    const before = toolCachePath(spec(), {});
    writeFileSync(pkg, JSON.stringify({ version: '1.0.1' }));
    // Same size, so only the recorded version can distinguish the two.
    expect(toolCachePath(spec(), {})).not.toBe(before);
  });

  it('resolves a bare command through the env PATH', () => {
    const bin = join(work, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'demo-server'), '#!/bin/sh\n');
    expect(toolCachePath(spec({ command: 'demo-server' }), { PATH: bin })).toBeDefined();
  });

  it('returns undefined when the executable cannot be resolved, so discovery always runs', () => {
    expect(toolCachePath(spec({ command: 'definitely-not-installed-xyz' }), { PATH: work })).toBeUndefined();
    expect(toolCachePath(spec({ command: join(work, 'missing') }), {})).toBeUndefined();
  });

  it('returns undefined rather than throwing on an unreadable package manifest', () => {
    writeFileSync(join(work, 'package.json'), '{ not json');
    expect(toolCachePath(spec(), {})).toBeUndefined();
  });
});

describe('writeToolCache / readToolCache', () => {
  it('round-trips names and schemas and defaults a missing schema', () => {
    const path = toolCachePath(spec(), {})!;
    const schema = { type: 'object', properties: { q: { type: 'string' } } };
    writeToolCache(path, [{ name: 'search', inputSchema: schema }, { name: 'ping' }]);
    expect(readToolCache(path)).toEqual([
      { name: 'search', inputSchema: schema },
      { name: 'ping', inputSchema: { type: 'object' } },
    ]);
  });

  it('writes a private file and leaves no temp files behind', () => {
    const path = toolCachePath(spec(), {})!;
    writeToolCache(path, [{ name: 'a' }]);
    expect(readdirSync(cacheDir())).toEqual([`${path.split(/[\\/]/).pop()}`]);
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o077).toBe(0);
  });

  it('stores only name and schema, dropping any extra fields on the tool', () => {
    const path = toolCachePath(spec(), {})!;
    writeToolCache(path, [{ name: 'a', inputSchema: { type: 'object' }, secret: 'nope' } as never]);
    expect(readFileSync(path, 'utf8')).not.toContain('nope');
  });

  it('overwrites a previous inventory', () => {
    const path = toolCachePath(spec(), {})!;
    writeToolCache(path, [{ name: 'old' }]);
    writeToolCache(path, [{ name: 'new' }]);
    expect(readToolCache(path)?.map(t => t.name)).toEqual(['new']);
  });

  it('is a no-op for an undefined path', () => {
    expect(() => writeToolCache(undefined, [{ name: 'a' }])).not.toThrow();
    expect(readToolCache(undefined)).toBeUndefined();
  });

  it('never throws when the cache location is unwritable', () => {
    const blocker = join(work, 'blocker');
    writeFileSync(blocker, 'a file where a directory is needed');
    const path = join(blocker, 'sub', 'x.json');
    expect(() => writeToolCache(path, [{ name: 'a' }])).not.toThrow();
    expect(readToolCache(path)).toBeUndefined();
    expect(readdirSync(work).filter(f => f.endsWith('.tmp'))).toEqual([]);
  });

  it('treats a missing file as a miss', () => {
    expect(readToolCache(join(cacheDir(), 'nope.json'))).toBeUndefined();
  });
});

describe('readToolCache trust rules', () => {
  const path = () => join(cacheDir(), 'entry.json');
  const tool = (name: string) => ({ name, inputSchema: { type: 'object' } });

  it('accepts an entry younger than a day and rejects one at or past it', () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    entry(path(), { writtenAt: Date.now() - DAY + 1000, tools: [tool('a')] });
    expect(readToolCache(path())).toHaveLength(1);
    entry(path(), { writtenAt: Date.now() - DAY, tools: [tool('a')] });
    expect(readToolCache(path())).toBeUndefined();
  });

  it('rejects an entry stamped in the future (clock skew or tampering)', () => {
    entry(path(), { writtenAt: Date.now() + 60_000, tools: [tool('a')] });
    expect(readToolCache(path())).toBeUndefined();
  });

  it('rejects a missing or non-numeric timestamp', () => {
    entry(path(), { tools: [tool('a')] });
    expect(readToolCache(path())).toBeUndefined();
    entry(path(), { writtenAt: 'yesterday', tools: [tool('a')] });
    expect(readToolCache(path())).toBeUndefined();
  });

  it('rejects malformed JSON and non-array tool lists', () => {
    mkdirSync(cacheDir(), { recursive: true });
    writeFileSync(path(), '{ truncated');
    expect(readToolCache(path())).toBeUndefined();
    entry(path(), { writtenAt: Date.now(), tools: { a: 1 } });
    expect(readToolCache(path())).toBeUndefined();
  });

  it('rejects an inventory containing a malformed tool', () => {
    entry(path(), { writtenAt: Date.now(), tools: [tool('a'), { name: 'b', inputSchema: 'not-a-schema' }] });
    expect(readToolCache(path())).toBeUndefined();
  });

  it('rejects blank and duplicate tool names', () => {
    entry(path(), { writtenAt: Date.now(), tools: [tool('  ')] });
    expect(readToolCache(path())).toBeUndefined();
    entry(path(), { writtenAt: Date.now(), tools: [tool('a'), tool('a')] });
    expect(readToolCache(path())).toBeUndefined();
  });

  it('rejects oversized inventories', () => {
    entry(path(), { writtenAt: Date.now(), tools: Array.from({ length: 4097 }, (_, i) => tool(`t${i}`)) });
    expect(readToolCache(path())).toBeUndefined();
    entry(path(), { writtenAt: Date.now(), tools: [tool('a')], pad: 'x'.repeat(4 * 1024 * 1024) });
    expect(readToolCache(path())).toBeUndefined();
  });

  it('accepts an empty inventory (a server that exposes no tools)', () => {
    entry(path(), { writtenAt: Date.now(), tools: [] });
    expect(readToolCache(path())).toEqual([]);
  });

  it('ignores fields beyond name and schema when reading', () => {
    entry(path(), { writtenAt: Date.now(), tools: [{ ...tool('a'), description: 'extra', annotations: { x: 1 } }] });
    expect(readToolCache(path())).toEqual([tool('a')]);
  });
});

