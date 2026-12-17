import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SwarmRun } from '../src/core/types.js';
import { parseSwarmPilotGraph, readSwarmPilotSpec } from '../src/core/swarm/pilot-plan.js';
import { readSwarmPilotReport } from '../src/core/swarm/pilot.js';
import { listSwarms, loadSwarm, saveSwarm, swarmsDir } from '../src/core/swarm/store.js';

const mockExecFileSync = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFileSync: mockExecFileSync,
  };
});

const ROOT = resolve(import.meta.dirname, '..');
const SWARM_DIR = join(ROOT, 'src', 'core', 'swarm');

function listSwarmSources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) listSwarmSources(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.d\.ts$|\.test\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

function collectSwarmTypeEscapes(file: string, sourceText = readFileSync(file, 'utf8')): string[] {
  const source = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true);
  const rel = relative(ROOT, file).split('\\').join('/');
  const hits: string[] = [];

  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, sourceText);
  for (let tok = scanner.scan(); tok !== ts.SyntaxKind.EndOfFileToken; tok = scanner.scan()) {
    if (tok === ts.SyntaxKind.SingleLineCommentTrivia || tok === ts.SyntaxKind.MultiLineCommentTrivia) {
      const comment = scanner.getTokenText();
      const directives = comment.match(/@ts-(?:ignore|expect-error|nocheck)\b|eslint-disable(?:-next-line|-line)?[^\n]*@typescript-eslint\/no-explicit-any/g);
      if (directives) {
        const { line } = source.getLineAndCharacterOfPosition(scanner.getTokenPos());
        hits.push(`${rel}:${line + 1}: ${directives.join(', ')}`);
      }
    }
  }

  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      hits.push(`${rel}:${line + 1}: explicit any`);
    } else if (ts.isAsExpression(node)) {
      const isSafeConst =
        node.type.kind === ts.SyntaxKind.ConstKeyword ||
        (ts.isTypeReferenceNode(node.type) &&
          ts.isIdentifier(node.type.typeName) &&
          node.type.typeName.text === 'const');
      const isSafeUnknown = node.type.kind === ts.SyntaxKind.UnknownKeyword;
      if (!isSafeConst && !isSafeUnknown) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        hits.push(`${rel}:${line + 1}: as ${node.type.getText(source)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  return hits;
}

describe('src/core/swarm typing contract', () => {
  it('contains no explicit any, unsafe casts, @ts-* suppressions, or no-explicit-any disables', () => {
    const files = listSwarmSources(SWARM_DIR);
    expect(files.length).toBeGreaterThanOrEqual(9);
    const escapes = files.flatMap((file) => collectSwarmTypeEscapes(file));
    expect(escapes).toEqual([]);
  });

  it('catches explicit any, unsafe casts, and suppressions while ignoring prose and safe as const/unknown', () => {
    const sampleFile = join(SWARM_DIR, 'sample.ts');
    expect(
      collectSwarmTypeEscapes(sampleFile, [
        'const a: any = 1;',
        'const b = a as unknown as string;',
        'const c = ({} as { x: number });',
        '// @ts-ignore',
        '/* @ts-expect-error */',
        '// eslint-disable-next-line @typescript-eslint/no-explicit-any',
      ].join('\n')),
    ).toEqual([
      'src/core/swarm/sample.ts:4: @ts-ignore',
      'src/core/swarm/sample.ts:5: @ts-expect-error',
      'src/core/swarm/sample.ts:6: eslint-disable-next-line @typescript-eslint/no-explicit-any',
      'src/core/swarm/sample.ts:1: explicit any',
      'src/core/swarm/sample.ts:2: as string',
      'src/core/swarm/sample.ts:3: as { x: number }',
    ]);

    expect(
      collectSwarmTypeEscapes(sampleFile, [
        '// any prose comment explaining why a value is as unknown as a name',
        'const label = "any as unknown as string @ts-ignore";',
        'const safe = { kind: "ok" as const };',
        'const widened = JSON.parse("{}") as unknown;',
      ].join('\n')),
    ).toEqual([]);
  });
});

describe('swarm store boundary validation', () => {
  const originalHome = process.env['HOME'];
  let tmpHome = '';

  function validRun(id: string): SwarmRun {
    return {
      id,
      goal: 'Validate swarm persistence boundary',
      specId: null,
      project: null,
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:01:00.000Z',
      budget: { maxTokens: 10_000, maxSteps: 20, allowCloud: false },
      usage: { tokensIn: 10, tokensOut: 5, steps: 1, estCostUsd: 0 },
      parallel: 2,
      status: 'running',
      plan: {
        specId: null,
        goal: 'Validate swarm persistence boundary',
        tasks: [{ id: 'build-1', phase: 'build', goal: 'Implement', deps: [] }],
      },
      tasks: [{ id: 'build-1', phase: 'build', status: 'pending' }],
    };
  }

  function writeRawSwarm(id: string, value: unknown): void {
    mkdirSync(swarmsDir(), { recursive: true });
    writeFileSync(join(swarmsDir(), `${id}.json`), JSON.stringify(value, null, 2), 'utf8');
  }

  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), 'ashlr-swarm-typing-'));
    process.env['HOME'] = tmpHome;
  });

  afterEach(() => {
    rmSync(tmpHome, { recursive: true, force: true });
    if (originalHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = originalHome;
  });

  it('rejects persisted swarm records with malformed required shapes', () => {
    const good = validRun('valid-run');
    saveSwarm(good);

    const malformedCases: Array<[string, Record<string, unknown>]> = [
      ['bad-status', { ...validRun('bad-status'), status: 'unknown-status' }],
      ['bad-budget', { ...validRun('bad-budget'), budget: { maxTokens: '100', maxSteps: 1, allowCloud: false } }],
      ['bad-usage', { ...validRun('bad-usage'), usage: { tokensIn: 1, tokensOut: 1, steps: '2', estCostUsd: 0 } }],
      ['bad-plan', { ...validRun('bad-plan'), plan: { specId: null, goal: 'x', tasks: [{ id: 't1', phase: 'bogus', goal: 'g', deps: [] }] } }],
      ['bad-task-phase', { ...validRun('bad-task-phase'), tasks: [{ id: 't1', phase: 'bogus', status: 'pending' }] }],
      ['bad-task-status', { ...validRun('bad-task-status'), tasks: [{ id: 't1', phase: 'build', status: 'bogus' }] }],
      ['bad-task-sig', { ...validRun('bad-task-sig'), tasks: [{ id: 't1', phase: 'build', status: 'done', signature: { alg: 'md5' } }] }],
    ];

    for (const [id, payload] of malformedCases) {
      writeRawSwarm(id, payload);
      expect(loadSwarm(id), `expected ${id} to be rejected`).toBeNull();
    }

    expect(listSwarms().map((run) => run.id)).toEqual(['valid-run']);
  });

  it('ignores corrupt cancellation snapshots while honoring legacy boolean markers', () => {
    const legacy = validRun('legacy-cancel');
    writeRawSwarm(legacy.id, {
      ...legacy,
      tasks: [{ id: 'build-1', phase: 'build', status: 'pending', _ashlrCancelled: true }],
    });
    expect(loadSwarm(legacy.id)?.tasks[0]).toEqual({
      id: 'build-1',
      phase: 'build',
      status: 'cancelled',
    });

    const corruptSnapshot = validRun('corrupt-snapshot');
    writeRawSwarm(corruptSnapshot.id, {
      ...corruptSnapshot,
      tasks: [{
        id: 'build-1',
        phase: 'build',
        status: 'pending',
        _ashlrCancelled: { version: 1, task: { id: 'build-1', phase: 'build', status: 'cancelled', usage: 'bad' } },
      }],
    });
    expect(loadSwarm(corruptSnapshot.id)?.tasks[0]).toEqual({
      id: 'build-1',
      phase: 'build',
      status: 'pending',
    });
  });
});

describe('swarm pilot boundary validation', () => {
  let root = '';
  const commit = 'a'.repeat(40);
  const digestHex = 'b'.repeat(64);

  beforeEach(() => {
    vi.resetAllMocks();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ashlr-pilot-typing-')));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('validates pilot specs and graphs into typed records without casts', () => {
    const spec = readSwarmPilotSpec({
      id: 'pilot-demo',
      goal: 'Validate pilot boundary',
      seed: { repo: '/tmp/seed', revision: commit },
      githubRepo: 'ashlrai/phantom',
      planner: { workerId: 'planner', tier: 'frontier' },
      workers: [{ workerId: 'worker-1', tier: 'fast', fleetLane: 'lane-fast' }],
      files: ['src/a.ts', 'src/b.ts'],
      oracles: {
        leaf: { command: ['/bin/true'], executableDigest: digestHex },
        final: { command: ['/bin/true'], executableDigest: digestHex },
      },
      integrationOracle: 'final',
      baselineUsdEstimate: 5,
    });
    expect(spec.oracles['leaf']?.command).toEqual(['/bin/true']);

    const nodes = parseSwarmPilotGraph(
      JSON.stringify([
        { id: 'b', task: 'Second', dependsOn: ['a'], files: ['src/b.ts'], oracle: 'leaf', tier: 'fast' },
        { id: 'a', task: 'First', dependsOn: [], files: ['src/a.ts'], oracle: 'leaf', tier: 'fast' },
      ]),
      spec,
    );
    expect(nodes.map((node) => node.id)).toEqual(['a', 'b']);

    expect(() =>
      readSwarmPilotSpec({
        ...spec,
        oracles: { ...spec.oracles, leaf: { command: ['relative-cmd'], executableDigest: digestHex } },
      }),
    ).toThrow('invalid-pinned-oracle');
  });

  it('rejects malformed pilot ledgers and malformed gh merge receipts with explicit errors', () => {
    const pilotDir = join(root, 'swarm-pilots', 'demo');
    mkdirSync(join(root, 'swarm-pilots'), { recursive: true, mode: 0o700 });
    mkdirSync(pilotDir, { mode: 0o700 });

    writeFileSync(join(pilotDir, 'ledger.json'), JSON.stringify(null), { mode: 0o600 });
    expect(() => readSwarmPilotReport('demo', root)).toThrow('invalid-swarm-pilot-ledger');

    writeFileSync(
      join(pilotDir, 'ledger.json'),
      JSON.stringify({ schema: 'swarm.pilot.v1', id: 'demo', status: 'bogus' }),
      { mode: 0o600 },
    );
    expect(() => readSwarmPilotReport('demo', root)).toThrow('invalid-swarm-pilot-ledger');

    writeFileSync(
      join(pilotDir, 'ledger.json'),
      JSON.stringify({
        schema: 'swarm.pilot.v1',
        id: 'demo',
        specDigest: digestHex,
        githubRepo: 'ashlrai/phantom',
        status: 'delivered',
        reason: null,
        baselineUsdEstimate: 10,
        meteredCostUsd: 0,
        planner: null,
        graphDigest: digestHex,
        nodes: [],
        integration: { status: 'passed', score: 1, oracleId: 'final' },
        delivery: { branch: 'codex/swarm-demo-integrated', commit },
      }),
      { mode: 0o600 },
    );

    mockExecFileSync.mockReturnValue(JSON.stringify(null));
    expect(() => readSwarmPilotReport('demo', root, 42)).toThrow('merge-receipt-mismatch');

    mockExecFileSync.mockReturnValue(JSON.stringify({
      state: 'MERGED',
      headRefOid: commit,
      mergedAt: '2026-12-16T00:00:00.000Z',
      mergeCommit: { oid: 12345 },
    }));
    expect(() => readSwarmPilotReport('demo', root, 42)).toThrow('merge-receipt-mismatch');

    mockExecFileSync.mockReturnValue(JSON.stringify({
      state: 'MERGED',
      headRefOid: commit,
      mergedAt: '2026-12-16T00:00:00.000Z',
      mergeCommit: { oid: 'c'.repeat(40) },
    }));
    expect(readSwarmPilotReport('demo', root, 42)).toMatchObject({
      id: 'demo',
      merge: { pr: 42, commit: 'c'.repeat(40), mergedAt: '2026-12-16T00:00:00.000Z' },
      costPerMergedChangeUsd: 0,
    });
  });
});
