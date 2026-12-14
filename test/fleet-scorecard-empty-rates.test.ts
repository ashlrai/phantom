/**
 * `phm fleet scorecard` honesty contract: when the window holds no proposals,
 * the proposal-derived quality rates are 0/0-undefined, so the human-readable
 * report must render them as "unknown" — never a fabricated "0.0%" (accept
 * rate would otherwise print red, reading as a failing fleet rather than an
 * empty one). The counts stay honest and `--json` keeps the numeric contract.
 *
 * Runs the source CLI in a fresh Node/tsx subprocess against a temp HOME so it
 * never reads the real ~/.ashlr ledgers; PATH is narrowed to the Node binary's
 * directory so best-effort reads degrade instead of touching the network.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });

function runScorecard(args: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'phantom-scorecard-empty-')); homes.push(home);
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    PATH: dirname(process.execPath),
    TMPDIR: process.env.TMPDIR,
    VITEST: process.env.VITEST,
    NODE_OPTIONS: process.env.NODE_OPTIONS,
  };
  delete env.ASHLR_HOME;
  delete env.NO_COLOR;
  delete env.FORCE_COLOR;
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'src/cli/index.ts', 'fleet', 'scorecard', ...args],
    { cwd: root, encoding: 'utf8', timeout: 30_000, env },
  );
  return { home, result };
}

describe('CLI: phm fleet scorecard empty-window honesty', () => {
  it('renders proposal-derived quality rates as unknown, not 0.0%, with no proposals', () => {
    const { result } = runScorecard([]);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const out = result.stdout;
    // The Quality block exists and every derived rate is unknown.
    expect(out).toContain('Quality');
    expect(out).toContain('accept rate:');
    expect(out).toContain('reject rate:');
    expect(out).toContain('trivial ratio:');
    expect(out).toContain('empty-diff rate:');
    expect(out).toContain('avg diff lines:');
    for (const label of ['accept rate:', 'reject rate:', 'trivial ratio:', 'empty-diff rate:', 'avg diff lines:']) {
      const line = out.split('\n').find((l) => l.includes(label));
      expect(line, `missing ${label}`).toBeDefined();
      expect(line).toContain('unknown');
      expect(line).not.toContain('0.0%');
      expect(line).not.toContain('0.0');
    }
    // Honest counts are still printed as real numbers.
    expect(out).toContain('proposals created:');
  });

  it('keeps the numeric --json contract unchanged (rates stay numbers)', () => {
    const { result } = runScorecard(['--json']);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const data = JSON.parse(result.stdout);
    expect(data.proposalsCreated).toBe(0);
    expect(typeof data.acceptRate).toBe('number');
    expect(typeof data.rejectRate).toBe('number');
    expect(typeof data.trivialRatio).toBe('number');
    expect(typeof data.emptyRate).toBe('number');
    expect(typeof data.avgDiffLines).toBe('number');
  });
});
