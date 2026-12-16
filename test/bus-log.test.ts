import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdBusLog } from '../src/cli/bus-log.js';

let dir: string;
let out: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bus-log-'));
  process.env.PHM_BUS_FILE = join(dir, 'q', 'agent-bus.jsonl');
  out = [];
  vi.spyOn(console, 'log').mockImplementation((m?: unknown) => { out.push(String(m)); });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); delete process.env.PHM_BUS_FILE; rmSync(dir, { recursive: true, force: true }); });

const lines = () => readFileSync(process.env.PHM_BUS_FILE!, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

describe('phm bus post|tail|ack <id> --by', () => {
  it('posts one record per line with the documented shape', async () => {
    expect(await cmdBusLog(['post', '--from', 'a', '--to', 'b', '--kind', 'assign', '--ref', 'X-1', '--body', ' hi '])).toBe(0);
    expect(await cmdBusLog(['post', '--from', 'a', '--to', 'b', '--body', 'two'])).toBe(0);
    const rows = lines();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ from: 'a', to: 'b', kind: 'assign', ref: 'X-1', body: 'hi' });
    expect(Object.keys(rows[0]).sort()).toEqual(['body', 'from', 'id', 'kind', 'ref', 'to', 'ts']);
    expect(rows[1].kind).toBe('msg');
  });

  it('refuses secret-shaped bodies and writes nothing', async () => {
    const code = await cmdBusLog(['post', '--from', 'a', '--to', 'b', '--body', `token ghp_${'a1B2c3D4'.repeat(4)}`]);
    expect(code).toBe(1);
    expect(() => readFileSync(process.env.PHM_BUS_FILE!)).toThrow();
  });

  it('ack appends an ack record and tail --pending hides it for the recipient only', async () => {
    await cmdBusLog(['post', '--from', 'a', '--to', 'b', '--body', 'one']);
    await cmdBusLog(['post', '--from', 'a', '--to', 'b', '--body', 'two']);
    const [first] = lines();
    expect(await cmdBusLog(['ack', first.id, '--by', 'b'])).toBe(0);
    expect(lines()[2]).toMatchObject({ kind: 'ack', ref: first.id, from: 'b' });
    out.length = 0;
    await cmdBusLog(['tail', '--to', 'b', '--pending', '--json']);
    expect(out.map((l) => JSON.parse(l).body)).toEqual(['two']);
    await cmdBusLog(['ack', lines()[1].id, '--by', 'someone-else']);
    out.length = 0;
    await cmdBusLog(['tail', '--to', 'b', '--pending', '--json']);
    expect(out.map((l) => JSON.parse(l).body)).toEqual(['two']);
  });

  it('tail filters by from, kind and limit; broadcast reaches every --to', async () => {
    await cmdBusLog(['post', '--from', 'a', '--to', 'all', '--body', 'bcast']);
    await cmdBusLog(['post', '--from', 'c', '--to', 'b', '--kind', 'result', '--body', 'r']);
    await cmdBusLog(['post', '--from', 'a', '--to', 'b', '--body', 'm']);
    const bodies = async (...a: string[]) => { out.length = 0; await cmdBusLog(['tail', '--json', ...a]); return out.map((l) => JSON.parse(l).body); };
    expect(await bodies('--to', 'b')).toEqual(['bcast', 'r', 'm']);
    expect(await bodies('--from', 'c')).toEqual(['r']);
    expect(await bodies('--kind', 'result')).toEqual(['r']);
    expect(await bodies('--limit', '2')).toEqual(['r', 'm']);
    expect(await bodies('--since', '1h')).toHaveLength(3);
  });

  it('rejects unknown ids and bad usage', async () => {
    expect(await cmdBusLog(['ack', 'nope', '--by', 'b'])).toBe(1);
    expect(await cmdBusLog(['post', '--from', 'a', '--to', 'b', '--kind', 'ack', '--body', 'x'])).toBe(2);
    expect(await cmdBusLog(['post', '--from', 'a', '--body', 'x'])).toBe(2);
    expect(await cmdBusLog(['tail', '--limit', '0'])).toBe(2);
    expect(await cmdBusLog(['tail', '--bogus'])).toBe(2);
  });

  it('keeps concurrent appends whole', async () => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => cmdBusLog(['post', '--from', 'a', '--to', 'b', '--body', `m${i}`])));
    expect(lines()).toHaveLength(20);
  });
});
