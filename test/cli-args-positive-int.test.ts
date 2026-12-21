/**
 * Contract for the shared CLI flag validators in src/cli/args.ts.
 *
 * `parsePositiveInt` backs `--limit` / `--max` / `--timeout`-style flags on
 * genome, goals, inbox and fleet post-merge-verify, so a value the user typed
 * must either be the number they meant or a clear error, never a silently
 * different number (`1e3` used to run as 1).
 */
import { describe, expect, it } from 'vitest';
import { looksLikeOption, parsePositiveInt, rejectUnknownOptions } from '../src/cli/args.js';

describe('parsePositiveInt', () => {
  it.each([
    ['1', 1],
    ['42', 42],
    ['007', 7],
    [' 12 ', 12],
    [String(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER],
  ])('accepts %j as %d', (raw, n) => {
    expect(parsePositiveInt('limit', raw)).toEqual({ n });
  });

  it.each(['0', '-3', '1.5', '1e3', '5abc', '0x10', '+4', 'ten', '', '   ', '9007199254740993', '99999999999999999999999'])(
    'rejects %j with the canonical message echoing the raw value',
    (raw) => {
      expect(parsePositiveInt('limit', raw)).toEqual({ error: `--limit requires a positive integer, got: ${raw}` });
    },
  );

  it('reports an absent value as (missing) and names the flag it was given', () => {
    expect(parsePositiveInt('max', undefined)).toEqual({ error: '--max requires a positive integer, got: (missing)' });
  });
});

describe('looksLikeOption', () => {
  it('treats dash-led single tokens as options but keeps bare "-" and prose positional', () => {
    expect(looksLikeOption('--json')).toBe(true);
    expect(looksLikeOption('-h')).toBe(true);
    expect(looksLikeOption('-')).toBe(false);
    expect(looksLikeOption('- fix the header')).toBe(false);
    expect(looksLikeOption('word')).toBe(false);
  });
});

describe('rejectUnknownOptions', () => {
  const allowed = { flags: ['--json'], values: ['--limit'] } as const;

  it('accepts known flags and lets a value flag consume a dash-led value', () => {
    expect(rejectUnknownOptions(['--json', '--limit', '-5', 'pos'], allowed)).toBeNull();
  });

  it('reports the first unknown option', () => {
    expect(rejectUnknownOptions(['--json', '--bogus', '--worse'], allowed)).toEqual({
      token: '--bogus', kind: 'unknown', message: 'unknown option: --bogus',
    });
  });

  it('reports a trailing value flag as missing its value', () => {
    expect(rejectUnknownOptions(['--limit'], allowed)).toEqual({
      token: '--limit', kind: 'missing-value', message: 'option --limit requires a value',
    });
  });

  it('stops checking after a -- separator and does not mutate its input', () => {
    const args = ['--json', '--', '--anything'];
    expect(rejectUnknownOptions(args, allowed)).toBeNull();
    expect(args).toEqual(['--json', '--', '--anything']);
  });
});
