import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { computeLaneFit } from '../src/core/fleet/lane-fit.js';
import { cmdLanes } from '../src/cli/lanes.js';

it('scores measured outcomes by job kind and leaves gaps unknown', async () => {
  const text = await readFile(new URL('./fixtures/lane-fit/jobs.jsonl', import.meta.url), 'utf8');
  const report = computeLaneFit(text, 'codex-local');
  expect(report.kinds).toContainEqual({ repo: 'phantom', tier: 'work', verb: 'fix', jobs: 4, prs: 0, unknownOutcomes: 1, prRate: 0, recommendation: 'avoid' });
  expect(report.kinds).toContainEqual({ repo: 'phantom', tier: 'work', verb: 'build', jobs: 3, prs: 2, unknownOutcomes: 0, prRate: 2 / 3, recommendation: 'send' });
  expect(report.kinds).toContainEqual({ repo: 'phantom', tier: 'work', verb: null, jobs: 1, prs: 0, unknownOutcomes: 0, prRate: 0, recommendation: 'unknown' });
  expect(computeLaneFit(null, 'codex-local')).toMatchObject({ known: false, kinds: [] });
  expect(computeLaneFit('', 'codex-local')).toMatchObject({ known: true, kinds: [] });
});

it('exposes fit as JSON and validates flags', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await cmdLanes(['fit', '--lane', 'codex-local', '--json'])).toBe(0);
    expect(JSON.parse(log.mock.calls[0]![0] as string)).toMatchObject({ schema: 'lanes.fit.v1', readOnly: true, lane: 'codex-local' });
    expect(await cmdLanes(['fit', '--lane'])).toBe(2);
    expect(await cmdLanes(['fit', '--lane', 'x', '--bad'])).toBe(2);
  } finally { log.mockRestore(); error.mockRestore(); }
});

it('reads the jobs ledger under the runs-dir override', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'lane-fit-runs-'));
  try {
    await mkdir(join(runs, 'metrics'), { recursive: true });
    const text = await readFile(new URL('./fixtures/lane-fit/jobs.jsonl', import.meta.url), 'utf8');
    await writeFile(join(runs, 'metrics', 'jobs.jsonl'), text);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdLanes(['fit', '--lane', 'codex-local', '--json'], { runsDir: runs })).toBe(0);
      const report = JSON.parse(log.mock.calls.at(-1)![0] as string);
      expect(report).toMatchObject({ schema: 'lanes.fit.v1', lane: 'codex-local', known: true });
      expect(report.kinds).toContainEqual({ repo: 'phantom', tier: 'work', verb: 'fix', jobs: 4, prs: 0, unknownOutcomes: 1, prRate: 0, recommendation: 'avoid' });
    } finally { log.mockRestore(); }
  } finally { await rm(runs, { recursive: true, force: true }); }
});
