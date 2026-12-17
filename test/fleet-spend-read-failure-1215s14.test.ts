import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectUsageSpend, type SpendSnapshot } from '../src/core/usage/spend.js';
import { cmdFleetSpend, spendLine } from '../src/cli/fleet-spend.js';

// RQ-PHX-SPENDREADFAIL1215S14: a rejected usage read answers exit 2 with a
// sanitized failure receipt. The thrown error's message, path, stack or
// account identifier must never reach stdout or stderr.
const PRIVATE_PATH = '/Users/fixture-private/.ashlr-runs/queue/status.json';
const ACCOUNT_ID = 'acct-fake-99887';

const run = async (args: string[], read: () => Promise<SpendSnapshot>) => {
  const out: string[] = []; const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => { out.push(line); });
  vi.spyOn(console, 'error').mockImplementation((line: string) => { err.push(line); });
  const code = await cmdFleetSpend(args, read);
  return { code, out, err, everything: [...out, ...err].join('\n') };
};

afterEach(() => { vi.restoreAllMocks(); });

describe('phm spend read failure', () => {
  it('answers --json with exactly one sanitized usage.spend.v1 envelope', async () => {
    const { code, out, err, everything } = await run(['--json'], async () => {
      throw new Error(`ENOENT: open '${PRIVATE_PATH}' failed for account ${ACCOUNT_ID}`);
    });
    expect(code).toBe(2);
    expect(out).toHaveLength(1);
    const envelope = JSON.parse(out[0]!);
    expect(envelope).toEqual({ schema: 'usage.spend.v1', readOnly: true, error: expect.any(String) });
    expect(envelope.error).toMatch(/unavailable/);
    expect(err).toHaveLength(0);
    expect(everything).not.toContain(PRIVATE_PATH);
    expect(everything).not.toContain(ACCOUNT_ID);
    expect(everything).not.toContain('ENOENT');
    expect(everything).not.toContain('.test.ts');
  });

  it('answers text mode with one concise unavailable line on stderr', async () => {
    const { code, out, err, everything } = await run([], async () => {
      throw new Error(`read failed at ${PRIVATE_PATH} for ${ACCOUNT_ID}`);
    });
    expect(code).toBe(2);
    expect(out).toHaveLength(0);
    expect(err).toHaveLength(1);
    expect(err[0]).toMatch(/unavailable/);
    expect(everything).not.toContain(PRIVATE_PATH);
    expect(everything).not.toContain(ACCOUNT_ID);
  });

  it('sanitizes a non-Error string rejection the same way', async () => {
    const { code, out, everything } = await run(['--json'], () => Promise.reject(`RAW ${ACCOUNT_ID} ${PRIVATE_PATH}`));
    expect(code).toBe(2);
    expect(JSON.parse(out[0]!)).toMatchObject({ schema: 'usage.spend.v1', readOnly: true });
    expect(everything).not.toContain(ACCOUNT_ID);
    expect(everything).not.toContain(PRIVATE_PATH);
  });

  it('keeps exit 0 and byte-compatible rendering for a valid snapshot', async () => {
    const snapshot = projectUsageSpend(null);
    const text = await run([], async () => snapshot);
    expect(text.code).toBe(0);
    expect(text.err).toHaveLength(0);
    expect(text.out).toEqual([snapshot.headline, ...snapshot.pools.map(spendLine)]);
    const json = await run(['--json'], async () => snapshot);
    expect(json.code).toBe(0);
    expect(json.err).toHaveLength(0);
    expect(JSON.parse(json.out[0]!)).toEqual(snapshot);
  });

  it('still refuses invalid argv before the read runs', async () => {
    let called = 0;
    const read = async (): Promise<SpendSnapshot> => { called++; throw new Error('must not run'); };
    const bogus = await run(['--bogus'], read);
    expect(bogus.code).toBe(2);
    const extra = await run(['--json', 'extra'], read);
    expect(extra.code).toBe(2);
    const both = await run(['--bogus', '--json'], read);
    expect(both.code).toBe(2);
    expect(JSON.parse(both.out[0]!)).toMatchObject({ schema: 'usage.spend.v1', readOnly: true });
    expect(called).toBe(0);
  });
});
