/**
 * routing-eval-main.test.ts — pins the `npm run eval:routing` entry contract
 * (src/core/routing-eval/main.ts). The corpus scorers and invariants are
 * covered by test/routing-complexity-invariants.test.ts; what no suite pinned
 * is the entrypoint itself:
 *   - a direct run reads the checked-in corpus, prints the
 *     phantom-routing-eval/v1 report to stdout, and writes THE SAME bytes to
 *     eval/routing/out/routing-eval.json — the printed report can never
 *     disagree with the recorded one;
 *   - exit 0 on a clean corpus (0 mismatches, 0 model calls, 0 invariant
 *     violations); the exit code IS the report's health;
 *   - importing the module is inert — main() only runs when the file is the
 *     process entry (isDirectRun), so importing it as a library never emits
 *     the report or exits the process.
 *
 * The child writes the gitignored eval/routing/out artifact only; no HOME or
 * network access. Runs the real `node --import tsx` invocation the npm
 * script wraps.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ENTRY = resolve('src/core/routing-eval/main.ts');
const OUT_PATH = resolve('eval/routing/out/routing-eval.json');
const CORPUS_PATH = resolve('test/fixtures/routing-eval/corpus.json');

describe('npm run eval:routing entry (src/core/routing-eval/main.ts)', () => {
  it('prints the v1 report, records identical bytes, and exits clean on a clean corpus', () => {
    const corpus = JSON.parse(readFileSync(CORPUS_PATH, 'utf8')) as { tasks: unknown[] };
    const result = spawnSync(process.execPath, ['--import', 'tsx', ENTRY], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    const report = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(report.schema).toBe('phantom-routing-eval/v1');
    expect(report.fixtureCount).toBe(corpus.tasks.length);
    expect(report.modelCalls).toBe(0);
    expect(report.mismatches).toEqual([]);
    expect(report.invariantViolations).toEqual([]);
    // Report self-consistency the entry's exit code relies on.
    expect(report.correct).toBe(corpus.tasks.length);
    expect(Number(report.routedLocal) + Number(report.routedFrontier)).toBe(corpus.tasks.length);
    // The recorded artifact is byte-identical to stdout — print/write parity.
    expect(readFileSync(OUT_PATH, 'utf8')).toBe(result.stdout);
  });

  it('is inert when imported — main only runs as the process entry', async () => {
    // If main() ran on import it would write the report and call
    // process.exit, killing this test worker; reaching the assertion is the
    // proof, and the module must stay exportless.
    const mod = await import('../src/core/routing-eval/main.js');
    expect(Object.keys(mod)).toEqual([]);
  });
});
