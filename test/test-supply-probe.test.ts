import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runTestSupplyProbe } from '../src/core/driver/test-supply-probe.js';

let dir = '';
let root = '';
let runsDir = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-test-supply-probe-'));
  root = join(dir, 'checkout');
  runsDir = join(dir, 'runs');
  await mkdir(root, { recursive: true });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const TEST_SOURCE = `import { describe, it, test } from 'vitest';
describe('suite', () => {
  it('implemented case', () => {});
  test('another implemented case', () => {});
  test.todo('declared but unwritten one');
  test.todo('declared but unwritten two');
  test.todo('declared but unwritten three');
  test.todo('declared but unwritten four');
  test.todo('declared but unwritten five');
});
`;

async function seedCheckout(): Promise<void> {
  await mkdir(join(root, 'test'), { recursive: true });
  await writeFile(join(root, 'test', 'sample.test.ts'), TEST_SOURCE);
}

async function seedQueue(text: string): Promise<string> {
  const queueDir = join(runsDir, 'queue');
  await mkdir(queueDir, { recursive: true });
  const queuePath = join(queueDir, 'router-queue.md');
  await writeFile(queuePath, text);
  return queuePath;
}

async function seedCandidates(lines: string[]): Promise<string> {
  const candidatesPath = join(runsDir, 'metrics', 'test-supply-candidates.jsonl');
  await mkdir(join(runsDir, 'metrics'), { recursive: true });
  await writeFile(candidatesPath, lines.join('\n') + '\n');
  return candidatesPath;
}

const candidateRow = (title: string, file = 'src/agent-derived.test.ts') =>
  JSON.stringify({ v: 1, repo: 'phantom', file, title, source: 'review-signals' });

describe('runTestSupplyProbe', () => {
  it('reports missing when the checkout root does not exist', async () => {
    const result = await runTestSupplyProbe({ root: join(dir, 'no-such-checkout'), homeDir: dir });
    expect(result).toEqual({ state: 'missing', root: null, supply: null });
  });

  it('reports error when the checkout root is not a directory', async () => {
    const fileRoot = join(dir, 'a-file');
    await writeFile(fileRoot, 'not a dir');
    const result = await runTestSupplyProbe({ root: fileRoot, homeDir: dir });
    expect(result.state).toBe('error');
    expect(result.supply).toBeNull();
    expect(result.error).toContain('not a directory');
  });

  it('reports queue-dark with measured tallies when the scan lands but no queue exists', async () => {
    await seedCheckout();
    const result = await runTestSupplyProbe({
      root, homeDir: dir,
      queuePath: join(runsDir, 'queue', 'router-queue.md'),
    });
    expect(result.state).toBe('queue-dark');
    expect(result.supply).toMatchObject({
      filesScanned: 1,
      cases: 2,
      todos: 5,
      todoFiles: 1,
      queueState: 'missing',
    });
    // Plan fields stay absent — the plan never ran.
    expect(result.supply?.batches).toBeUndefined();
    expect(result.supply?.queueIds).toBeUndefined();
  });

  it('reports probed with the dry-run plan tallies when the queue reads', async () => {
    await seedCheckout();
    const queuePath = await seedQueue(
      '- DONE RQ-TESTSUPPLY-0123456789ABCDEF (P1, pool=codex-personal, tier=work, repo=phantom): minted earlier.\n',
    );
    const result = await runTestSupplyProbe({ root, homeDir: dir, queuePath });
    expect(result.state).toBe('probed');
    expect(result.supply).toMatchObject({
      filesScanned: 1,
      cases: 2,
      todos: 5,
      todoFiles: 1,
      queueState: 'read',
      queueIds: 1,
    });
    // Five todo candidates in one file clear the 4-case minimum → one batch.
    expect(result.supply?.batches).toBe(1);
    expect(result.supply?.withheldBelowMinimum).toBe(0);
  });

  it('withholds groups below the four-case minimum in the plan tallies', async () => {
    await mkdir(join(root, 'test'), { recursive: true });
    await writeFile(join(root, 'test', 'thin.test.ts'), `import { test } from 'vitest';\ntest.todo('only one');\ntest.todo('only two');\n`);
    const queuePath = await seedQueue('');
    const result = await runTestSupplyProbe({ root, homeDir: dir, queuePath });
    expect(result.state).toBe('probed');
    expect(result.supply).toMatchObject({
      todos: 2,
      todoFiles: 1,
      queueState: 'read',
      batches: 0,
      withheldBelowMinimum: 1,
    });
  });

  it('reports too-large when the queue exceeds the gate bound', async () => {
    await seedCheckout();
    const queuePath = join(runsDir, 'queue', 'router-queue.md');
    await mkdir(join(runsDir, 'queue'), { recursive: true });
    await writeFile(queuePath, 'x'.repeat(1024 * 1024 + 1));
    const result = await runTestSupplyProbe({ root, homeDir: dir, queuePath });
    expect(result.state).toBe('queue-dark');
    expect(result.supply?.queueState).toBe('too-large');
  });

  it('reports the candidates journal absent when no file exists — designed, not zeroed evidence', async () => {
    await seedCheckout();
    const queuePath = await seedQueue('');
    const result = await runTestSupplyProbe({
      root, homeDir: dir, queuePath,
      candidatesPath: join(runsDir, 'metrics', 'test-supply-candidates.jsonl'),
    });
    expect(result.state).toBe('probed');
    expect(result.supply).toMatchObject({
      journalState: 'absent',
      journalCandidates: 0,
      journalIgnored: 0,
    });
  });

  it('folds journaled agent candidates into the plan after the todo declarations', async () => {
    await seedCheckout();
    const queuePath = await seedQueue('');
    const candidatesPath = await seedCandidates([
      candidateRow('agent case one'),
      candidateRow('agent case two'),
      candidateRow('agent case three'),
      candidateRow('agent case four'),
      'garbage line',
      JSON.stringify({ v: 2, repo: 'phantom', file: 'src/x.test.ts', title: 'wrong version' }),
    ]);
    const result = await runTestSupplyProbe({ root, homeDir: dir, queuePath, candidatesPath });
    expect(result.state).toBe('probed');
    expect(result.supply).toMatchObject({
      todos: 5,
      journalState: 'read',
      journalCandidates: 4,
      journalIgnored: 2,
      // The 5 todo cases mint one batch; the 4 journaled cases in their
      // own file clear the minimum and mint a second.
      batches: 2,
    });
  });

  it('tallies journal-sourced plan drops separately so consumed supply is measurable', async () => {
    await seedCheckout();
    const queuePath = await seedQueue('');
    const candidatesPath = await seedCandidates([
      // Three identical journal rows: the first survives into its file
      // group, the other two drop 'already-known' — consumed supply.
      candidateRow('dup case'), candidateRow('dup case'), candidateRow('dup case'),
      // A valid v:1 row whose file fails the planner contract drops
      // 'invalid-input' — it can never become a case.
      JSON.stringify({ v: 1, repo: 'phantom', file: '../escape.test.ts', title: 'bad path' }),
      'garbage line',
    ]);
    const result = await runTestSupplyProbe({ root, homeDir: dir, queuePath, candidatesPath });
    expect(result.state).toBe('probed');
    expect(result.supply).toMatchObject({
      journalState: 'read',
      journalCandidates: 4,
      journalIgnored: 1,
      journalDroppedAlreadyKnown: 2,
      journalDroppedInvalidInput: 1,
      journalDroppedFileBusy: 0,
      // The aggregate tallies count the same drops — journal rows are
      // candidates too.
      droppedAlreadyKnown: 2,
      droppedInvalidInput: 1,
      droppedFileBusy: 0,
      // The five todo declarations still mint their batch untouched.
      batches: 1,
    });
  });

  it('still plans on todo supply alone when the journal read is degraded', async () => {
    await seedCheckout();
    const queuePath = await seedQueue('');
    await mkdir(join(runsDir, 'metrics'), { recursive: true });
    const result = await runTestSupplyProbe({
      root, homeDir: dir, queuePath,
      candidatesPath: join(runsDir, 'metrics'), // a directory, not the file
    });
    expect(result.state).toBe('probed');
    expect(result.supply).toMatchObject({
      journalState: 'not-file',
      journalCandidates: 0,
      batches: 1,
    });
  });

  it('never leaks titles or paths into the result — counts only', async () => {
    await seedCheckout();
    const queuePath = await seedQueue('');
    const result = await runTestSupplyProbe({ root, homeDir: dir, queuePath });
    expect(result.state).toBe('probed');
    const serialized = JSON.stringify(result.supply);
    expect(serialized).not.toContain('declared but unwritten');
    expect(serialized).not.toContain('sample.test.ts');
  });

  // An explicit absent candidates path pins the journal to the designed
  // 'absent' empty source so $ASHLR_RUNS_DIR can never inject real rows.
  const absentCandidates = () => join(runsDir, 'metrics', 'test-supply-candidates.jsonl');

  it('stays a pure dry-run by default — no apply fields, queue untouched', async () => {
    await seedCheckout();
    const queuePath = await seedQueue('- READY RQ-OTHER-1 (P2): unrelated.\n');
    const before = await readFile(queuePath, 'utf8');
    const result = await runTestSupplyProbe({ root, homeDir: dir, queuePath, candidatesPath: absentCandidates() });
    expect(result.state).toBe('probed');
    expect(result.supply?.batches).toBe(1);
    expect(result.supply?.applyState).toBeUndefined();
    expect(result.supply?.applied).toBeUndefined();
    expect(await readFile(queuePath, 'utf8')).toBe(before);
  });

  it('persists the minted lines under the queue lock when apply is armed', async () => {
    await seedCheckout();
    const queuePath = await seedQueue('');
    const result = await runTestSupplyProbe({ root, homeDir: dir, queuePath, candidatesPath: absentCandidates(), apply: true });
    expect(result.state).toBe('probed');
    expect(result.supply?.applyState).toBe('applied');
    // Five todo cases in one file mint exactly one READY line.
    expect(result.supply?.applied).toBe(1);
    const queue = await readFile(queuePath, 'utf8');
    expect(queue).toContain('RQ-TESTSUPPLY-');
    expect(queue).toContain('- READY ');
    // The shared research-digest lock is released after the write.
    await expect(readFile(`${queuePath}.research-digest.lock`, 'utf8')).rejects.toThrow();
  });

  it('reports applyState empty when the armed plan mints nothing', async () => {
    await mkdir(join(root, 'test'), { recursive: true });
    await writeFile(join(root, 'test', 'thin.test.ts'), `import { test } from 'vitest';\ntest.todo('only one');\ntest.todo('only two');\n`);
    const queuePath = await seedQueue('');
    const before = await readFile(queuePath, 'utf8');
    const result = await runTestSupplyProbe({ root, homeDir: dir, queuePath, candidatesPath: absentCandidates(), apply: true });
    expect(result.state).toBe('probed');
    expect(result.supply?.batches).toBe(0);
    expect(result.supply?.applyState).toBe('empty');
    expect(result.supply?.applied).toBeUndefined();
    expect(await readFile(queuePath, 'utf8')).toBe(before);
  });

  it('reports applyState busy when the shared queue lock is already held', async () => {
    await seedCheckout();
    const queuePath = await seedQueue('');
    // A live writer holds the research-digest lock — the apply must not
    // steal it, only report 'busy' and leave the queue untouched.
    await writeFile(`${queuePath}.research-digest.lock`, JSON.stringify({ pid: 1, token: 'held' }));
    const before = await readFile(queuePath, 'utf8');
    const result = await runTestSupplyProbe({ root, homeDir: dir, queuePath, candidatesPath: absentCandidates(), apply: true });
    expect(result.state).toBe('probed');
    expect(result.supply?.applyState).toBe('busy');
    expect(result.supply?.applied).toBeUndefined();
    expect(await readFile(queuePath, 'utf8')).toBe(before);
  });

  it('carries no apply fields on a queue-dark pass even when armed', async () => {
    await seedCheckout();
    const result = await runTestSupplyProbe({
      root, homeDir: dir,
      queuePath: join(runsDir, 'queue', 'router-queue.md'),
      apply: true,
    });
    expect(result.state).toBe('queue-dark');
    expect(result.supply?.applyState).toBeUndefined();
    expect(result.supply?.applied).toBeUndefined();
  });
});
