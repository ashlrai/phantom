import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { listAttemptRecords } from '../src/core/autonomy/attempt-records.js';
import {
  attachSourceQuality,
  isAutonomySourceState,
  listOutcomeRecords,
  parseDecisionSourceQuality,
  parseStopReasons,
  readAttachedSourceQuality,
} from '../src/core/autonomy/outcome-records.js';
import {
  enumLookup,
  hasExactKeys,
  isRecord,
  normalizeProtectedPrObservedBypass,
  strictPlainRecord,
} from '../src/core/autonomy/protected-pr-handoff.js';
import {
  createStandingPermitContractV1,
  digestStandingPermitBudgetV1,
  digestStandingPermitWindowV1,
  evaluateStandingPermitCanariesV1,
  type StandingPermitBindingsV1,
  type StandingPermitEvaluationInputV1,
} from '../src/core/autonomy/standing-permit-shadow.js';
import { listTrajectoryRecords } from '../src/core/autonomy/trajectory-records.js';
import type { DispatchProductionEvent } from '../src/core/fleet/dispatch-production-ledger.js';

const ROOT = resolve(import.meta.dirname, '..');
const AUTONOMY_DIR = join(ROOT, 'src', 'core', 'autonomy');
const CODEOWNERS_AUTONOMY_EXEMPTIONS = new Set([
  'src/core/autonomy/host-merge-revocation-protocol.ts',
]);

function listAutonomySources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) listAutonomySources(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.d\.ts$|\.test\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

function collectAutonomyTypeEscapes(file: string, sourceText = readFileSync(file, 'utf8')): string[] {
  const source = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true);
  const rel = relative(ROOT, file).split('\\').join('/');
  const hits: string[] = [];

  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, sourceText);
  for (let tok = scanner.scan(); tok !== ts.SyntaxKind.EndOfFileToken; tok = scanner.scan()) {
    if (tok === ts.SyntaxKind.SingleLineCommentTrivia || tok === ts.SyntaxKind.MultiLineCommentTrivia) {
      const comment = scanner.getTokenText();
      const directives = comment.match(
        /@ts-(?:ignore|expect-error|nocheck)\b|eslint-disable(?:-next-line|-line)?[^\n]*@typescript-eslint\/no-explicit-any/g,
      );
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

describe('src/core/autonomy typing contract', () => {
  it('non-CODEOWNERS autonomy sources contain no explicit any, unsafe casts, or suppressions', () => {
    const files = listAutonomySources(AUTONOMY_DIR).filter((file) => {
      const rel = relative(ROOT, file).split('\\').join('/');
      return !CODEOWNERS_AUTONOMY_EXEMPTIONS.has(rel);
    });
    expect(files.length).toBeGreaterThanOrEqual(8);
    const escapes = files.flatMap((file) => collectAutonomyTypeEscapes(file));
    expect(escapes).toEqual([]);
  });

  it('detects explicit any, unsafe casts, and suppressions while ignoring prose and safe as const/unknown', () => {
    const sampleFile = join(AUTONOMY_DIR, 'sample.ts');
    expect(
      collectAutonomyTypeEscapes(sampleFile, [
        'const a: any = 1;',
        'const b = a as unknown as string;',
        'const c = ({} as Record<string, unknown>);',
        '// @ts-ignore',
        '/* @ts-expect-error */',
        '// eslint-disable-next-line @typescript-eslint/no-explicit-any',
      ].join('\n')),
    ).toEqual([
      'src/core/autonomy/sample.ts:4: @ts-ignore',
      'src/core/autonomy/sample.ts:5: @ts-expect-error',
      'src/core/autonomy/sample.ts:6: eslint-disable-next-line @typescript-eslint/no-explicit-any',
      'src/core/autonomy/sample.ts:1: explicit any',
      'src/core/autonomy/sample.ts:2: as string',
      'src/core/autonomy/sample.ts:3: as Record<string, unknown>',
    ]);

    expect(
      collectAutonomyTypeEscapes(sampleFile, [
        '// any prose comment explaining why a value is as unknown as another',
        'const label = "any as unknown as string @ts-ignore";',
        'const safe = { kind: "ok" as const };',
        'const widened = JSON.parse("{}") as unknown;',
      ].join('\n')),
    ).toEqual([]);
  });
});

describe('autonomy typed boundary validation', () => {
  it('validates records, enum lookups, and non-Set ReadonlySet exact keys without prototype leaks', () => {
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(isRecord([])).toBe(false);
    expect(isRecord('text')).toBe(false);

    const lookup = enumLookup(['alpha', 'beta'] as const);
    expect(lookup.get('alpha')).toBe('alpha');
    expect(lookup.get('toString')).toBeUndefined();
    expect(lookup.get('__proto__')).toBeUndefined();
    expect(lookup.get(42)).toBeUndefined();

    const customReadonlySet: ReadonlySet<string> = {
      size: 2,
      has: (key) => key === 'a' || key === 'b',
      forEach: () => {},
      entries: () => new Set(['a', 'b']).entries(),
      keys: () => new Set(['a', 'b']).keys(),
      values: () => new Set(['a', 'b']).values(),
      [Symbol.iterator]: () => new Set(['a', 'b'])[Symbol.iterator](),
    };
    const record = strictPlainRecord({ a: 1, b: 2 });
    expect(record).not.toBeNull();
    expect(hasExactKeys(record!, customReadonlySet)).toBe(true);
    expect(hasExactKeys(record!, ['a', 'b'])).toBe(true);
    expect(hasExactKeys(record!, ['a'])).toBe(false);

    expect(
      normalizeProtectedPrObservedBypass([
        {
          rulesetId: '12',
          sourceType: 'Repository',
          source: 'org/repo',
          actorType: 'RepositoryRole',
          actorId: '5',
          bypassMode: 'always',
        },
      ]),
    ).toHaveLength(1);
    expect(
      normalizeProtectedPrObservedBypass([
        {
          rulesetId: '12',
          sourceType: 'Unknown',
          source: 'org/repo',
          actorType: 'RepositoryRole',
          actorId: '5',
          bypassMode: 'always',
        },
      ]),
    ).toBeNull();
  });

  it('validates attached sourceQuality payloads and filters unknown stop reasons', () => {
    expect(isAutonomySourceState('healthy')).toBe(true);
    expect(isAutonomySourceState('degraded')).toBe(true);
    expect(isAutonomySourceState('missing')).toBe(true);
    expect(isAutonomySourceState('corrupt')).toBe(false);

    const stopLookup = enumLookup(['io-error', 'row-limit'] as const);
    expect(parseStopReasons(['io-error', 'unknown-reason', 123, 'row-limit'], stopLookup)).toEqual([
      'io-error',
      'row-limit',
    ]);
    expect(parseStopReasons('not-an-array', stopLookup)).toEqual([]);

    const validDecisionQuality = parseDecisionSourceQuality({
      sourceState: 'degraded',
      complete: false,
      stopReasons: ['io-error', 'injected-reason'],
      filesRead: 2,
      semanticRejectedRows: 1,
    });
    expect(validDecisionQuality).toEqual({
      sourceState: 'degraded',
      sourcePresent: true,
      complete: false,
      stopReasons: ['io-error'],
      filesRead: 2,
      bytesRead: 0,
      rowsScanned: 0,
      invalidRows: 0,
      semanticRejectedRows: 1,
      unreadableFiles: 0,
    });

    const corruptList = attachSourceQuality(['x'], { sourceState: 'invalid', complete: 'nope' });
    expect(readAttachedSourceQuality(corruptList, parseDecisionSourceQuality)).toBeUndefined();
    expect(readAttachedSourceQuality(null, parseDecisionSourceQuality)).toBeUndefined();

    const validList = attachSourceQuality([], { sourceState: 'missing', complete: false });
    expect(readAttachedSourceQuality(validList, parseDecisionSourceQuality)).toMatchObject({
      sourceState: 'missing',
      sourcePresent: false,
      complete: false,
    });

    // Corrupt attached sourceQuality on injected decisions does not crash listOutcomeRecords.
    const corruptDecisions = Object.defineProperty([], 'sourceQuality', {
      value: { sourceState: 'bogus', complete: 1 },
      enumerable: false,
    });
    const records = listOutcomeRecords({
      deps: {
        listProposals: () => [],
        readDecisions: () => corruptDecisions,
        readJudgeTraces: () => [],
        listAutonomyEvidencePacks: () => [],
        loadWorkedLedger: () => ({ events: [] }),
      },
    });
    expect(records).toEqual([]);
  });

  it('normalizes invalid source, backend, and tier values at the attempt-records boundary', () => {
    const tamperedDispatch = {
      schemaVersion: 1,
      ts: '2026-07-09T12:00:00.000Z',
      itemId: 'item-boundary',
      source: 'not-a-valid-source',
      repo: '/tmp/repo',
      title: 'Boundary test',
      backend: 'not-an-engine',
      tier: 'not-a-tier',
      model: 'model-1',
      assignedBy: 'test',
      routeReason: 'boundary',
      outcome: 'proposal-created',
      proposalCreated: true,
      proposalId: 'prop-boundary',
      runId: 'run-boundary',
      trajectoryId: 'traj-boundary',
      spentUsd: 0,
      basis: 'run-proposal-outcome',
    } as unknown as DispatchProductionEvent;

    const records = listAttemptRecords({
      deps: {
        readDispatchProductionEvents: () => [tamperedDispatch],
        readAgentActions: () => [],
        listOutcomeRecords: () => [],
        readDecisions: () => [],
        listAutonomyEvidencePacks: () => [],
        loadWorkedLedger: () => ({ events: [] }),
      },
    });

    expect(records).toHaveLength(1);
    expect(records[0]?.source).toBe('goal');
    expect(records[0]?.backend).toBeNull();
    expect(records[0]?.tier).toBeNull();
  });

  it('validates standing permit contract inputs and handles throwing verifier safely', () => {
    const hex = (ch: string) => ch.repeat(64);
    const window = { validFrom: '2026-07-10T00:00:00.000Z', expiresAt: '2026-07-11T00:00:00.000Z' };
    const budget = { unit: 'tokens' as const, maximumUnits: 100 };
    const bindings: StandingPermitBindingsV1 = {
      principalDigest: hex('1'),
      workloadDigest: hex('2'),
      repositoryDigest: hex('3'),
      missionDigest: hex('4'),
      specDigest: hex('5'),
      toolDigest: hex('6'),
      environmentDigest: hex('7'),
      budgetDigest: digestStandingPermitBudgetV1(budget),
      timeWindowDigest: digestStandingPermitWindowV1(window),
      acceptanceDigest: hex('a'),
      rollbackDigest: hex('b'),
      revocationPolicyDigest: hex('c'),
    };
    const built = createStandingPermitContractV1({
      schemaVersion: 1,
      permitId: 'permit-typed-1',
      capability: 'workspace-edit',
      effectClass: 'workspace-write',
      blastRadius: 'sandbox',
      reversibility: 'proven',
      bindings,
      window,
      budget,
      trustedSignerKeyId: hex('d'),
      requestedAt: '2026-07-09T23:59:00.000Z',
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const badBudget = createStandingPermitContractV1({
      schemaVersion: 1,
      permitId: 'permit-typed-2',
      capability: 'workspace-edit',
      effectClass: 'workspace-write',
      blastRadius: 'sandbox',
      reversibility: 'proven',
      bindings,
      window,
      budget: { unit: 'tokens', maximumUnits: 0 },
      trustedSignerKeyId: hex('d'),
      requestedAt: '2026-07-09T23:59:00.000Z',
    });
    expect(badBudget.ok).toBe(false);
    expect(badBudget.issues).toEqual(['budget-digest-mismatch', 'invalid-budget']);

    const input: StandingPermitEvaluationInputV1 = {
      schemaVersion: 1,
      evaluatedAt: '2026-07-10T01:00:00.000Z',
      permit: built.permit,
      currentBindings: bindings,
      request: {
        capability: 'workspace-edit',
        effectClass: 'workspace-write',
        requestedBudgetUnits: 10,
      },
      evidence: {
        sourceComplete: true,
        baseSequence: 1,
        basePreviousReceiptDigest: null,
        receipts: [],
      },
      currentPosture: {
        killSwitchOn: false,
        revoked: false,
        killEpochDigest: hex('e'),
        revocationEpochDigest: hex('f'),
        observedAt: '2026-07-10T00:59:00.000Z',
        evidenceHeadDigest: hex('9'),
      },
    };
    const evaluation = evaluateStandingPermitCanariesV1(input, {
      verifier: {
        verifyReceipt: () => {
          throw new Error('verifier failed');
        },
        verifyCurrentAnchor: () => {
          throw new Error('anchor verifier failed');
        },
      },
      currentAnchor: null,
    });
    expect(evaluation.eligibility.criteriaSatisfied).toBe(false);
    expect(evaluation.eligibility.blockers).toContain('evidence-head-replayed-or-stale');
  });

  it('scrubs secrets and strips unknown actionCounts keys in trajectory typed sanitizers', () => {
    const dispatchEvent: DispatchProductionEvent = {
      schemaVersion: 1,
      ts: '2026-07-09T12:00:00.000Z',
      itemId: 'item-traj-1',
      source: 'goal',
      repo: '/tmp/repo',
      title: 'Trajectory sanitizer test',
      backend: 'codex',
      tier: 'frontier',
      model: 'gpt-5.5',
      assignedBy: 'router',
      routeReason: 'route RAW_TEST_SECRET_VALUE',
      outcome: 'proposal-created',
      proposalCreated: true,
      proposalId: 'prop-traj-1',
      runId: 'run-traj-1',
      trajectoryId: 'traj-typed-1',
      spentUsd: 0,
      basis: 'run-proposal-outcome',
      routeSnapshot: {
        backend: 'codex',
        tier: 'frontier',
        model: 'gpt-5.5',
        reason: 'route RAW_SNAPSHOT_SECRET_TOKEN',
        skillMode: 'active',
        promptVariant: { arm: 'arm-RAW_ARM_SECRET', classId: 'cls-1', mode: 'promoted' },
      },
      runEventSummary: {
        runId: 'run-traj-1',
        status: 'done',
        outcome: 'proposal-created',
        proposalCreated: true,
        diffFiles: 2,
        diffLines: 14,
        actionCounts: {
          proposalCreated: 1,
          diffFiles: 2,
          ...({ ['stdout:RAW_ACTION_SECRET']: 9 } as Record<string, number>),
        },
      },
    };

    const records = listTrajectoryRecords({
      windowHours: 48,
      asOfMs: Date.parse('2026-07-10T00:00:00.000Z'),
      deps: {
        readDispatchProductionEvents: () => [dispatchEvent],
        listOutcomeRecords: () => [],
        readAgentActions: () => [],
        readSkillUseEvents: () => [],
      },
    });

    expect(records).toHaveLength(1);
    const serialized = JSON.stringify(records);
    expect(serialized).not.toContain('RAW_TEST_SECRET_VALUE');
    expect(serialized).not.toContain('RAW_SNAPSHOT_SECRET_TOKEN');
    expect(serialized).not.toContain('RAW_ARM_SECRET');
    expect(serialized).not.toContain('RAW_ACTION_SECRET');
    expect(records[0]?.routeSnapshot?.promptVariant).toEqual({
      arm: 'arm-[REDACTED]',
      classId: 'cls-1',
      mode: 'promoted',
    });
    expect(records[0]?.runEventSummary?.actionCounts).toEqual({
      proposalCreated: 1,
      diffFiles: 2,
    });
  });
});
