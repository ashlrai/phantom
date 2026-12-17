/**
 * coding-cost-feed-cli.test.ts — pins the documented offline adapter
 * `npx tsx src/cli/coding-cost-feed.ts <spend-or-merge.jsonl>`
 * (docs/router/README.md). The core projection is covered by
 * test/coding-cost-feed.test.ts; what no suite pinned is the PROCESS contract
 * operators actually hit:
 *   - a valid JSONL file prints the SAME feed buildCodingCostFeed computes —
 *     the adapter can never drift from the projection it wraps;
 *   - every failure (missing path, extra args, unreadable file, malformed
 *     rows) exits 1 with one generic stderr line that never echoes input
 *     rows, file paths, or parser excerpts — spend records carry
 *     credential-adjacent metadata and must stay out of logs.
 *
 * Hermetic: fixtures live in a per-test mkdtemp; the child writes only to
 * stdout/stderr. Runs the real `node --import tsx` invocation the docs
 * prescribe (same pattern as m444.external-skill-audit.test.ts).
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildCodingCostFeed } from '../src/core/observability/coding-cost-feed.js';

const ADAPTER = resolve('src/cli/coding-cost-feed.ts');
const GENERIC_ERROR = 'Coding cost feed failed. Supply one valid spend/merge JSONL file.\n';
/** Canary text planted inside a malformed row; stderr must never repeat it. */
const CANARY = 'CANARY-SECRET-ROW-9f3e2d';

let dir: string;
let feedPath: string;
let records: unknown[];

const run = (args: string[]) =>
  spawnSync(process.execPath, ['--import', 'tsx', ADAPTER, ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'coding-cost-feed-cli-'));
  records = JSON.parse(
    readFileSync(new URL('./fixtures/router/coding-cost-events.json', import.meta.url), 'utf8'),
  ) as unknown[];
  feedPath = join(dir, 'spend-events.jsonl');
  writeFileSync(feedPath, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('coding-cost-feed CLI adapter (docs/router/README.md)', () => {
  it('prints the same feed the projection computes for a valid JSONL file', () => {
    const result = run([feedPath]);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual(buildCodingCostFeed(records));
  });

  it('keeps the feed deterministic for a file with blank lines interleaved', () => {
    const sparse = join(dir, 'sparse.jsonl');
    writeFileSync(sparse, records.map((r) => `${JSON.stringify(r)}\n\n`).join(''));
    const result = run([sparse]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(buildCodingCostFeed(records));
  });

  it('exits 1 with the generic error and no stdout on usage failures', () => {
    for (const args of [[], [feedPath, 'extra'], ['--json', feedPath]]) {
      const result = run(args);
      expect(result.status, JSON.stringify(args)).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe(GENERIC_ERROR);
    }
  });

  it('never echoes a malformed row back: stderr stays generic on parse failures', () => {
    const bad = join(dir, 'bad.jsonl');
    writeFileSync(bad, `{"schemaVersion":1,"kind":"spend","note":"${CANARY}"}\nnot json {${CANARY}}\n`);
    const result = run([bad]);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(GENERIC_ERROR);
    expect(result.stderr).not.toContain(CANARY);
    expect(result.stderr).not.toContain(bad);
  });

  it('never echoes the path of an unreadable file', () => {
    const missing = join(dir, 'does-not-exist.jsonl');
    const result = run([missing]);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(GENERIC_ERROR);
    expect(result.stderr).not.toContain('does-not-exist');
  });
});
