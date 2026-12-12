import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadOrCreateKey } from '../src/core/foundry/provenance.js';
import {
  policyAssignmentReceiptRootPath,
  recordPolicyAssignmentReceipt,
  type PolicyAssignmentReceiptInput,
} from '../src/core/learning/policy-assignment-receipts.js';
import {
  readSelectionPropensityTrajectoryIds,
  selectionPropensityTrajectoryIds,
} from '../src/core/learning/selection-propensity.js';
import {
  PRIVATE_STORAGE_TEST_CONTROL,
  _setPrivateStorageTestControlForTest,
} from '../src/core/util/private-storage.js';
import {
  createSemanticPrivateStorageHarness,
  trustedWindowsSystemRootForTest,
} from './helpers/semantic-private-storage.js';

const GENERATION = 'a'.repeat(64);
const OBJECTIVE = 'b'.repeat(64);
const CODEX_ACTION = '1'.repeat(64);
const LOCAL_ACTION = '2'.repeat(64);
let repoPath = '';
const semanticPrivateStorage = createSemanticPrivateStorageHarness({
  systemRoot: trustedWindowsSystemRootForTest(),
});

function assignment(
  trajectoryId: string,
  overrides: Partial<PolicyAssignmentReceiptInput> = {},
): PolicyAssignmentReceiptInput {
  return {
    reportedAssignedAt: '2026-07-25T12:00:00.000Z',
    dispatchTrajectoryId: trajectoryId,
    repo: repoPath,
    workItemId: `issue:secret-${trajectoryId}`,
    workSource: 'issue',
    workItemGenerationId: GENERATION,
    objectiveHash: OBJECTIVE,
    campaignDigest: 'e'.repeat(64),
    eligibilityPopulationDigest: 'f'.repeat(64),
    contextStratum: 'issue:mid',
    policyVersion: 'router-v9',
    learningEpoch: 'epoch-2026-07',
    reportedAssignmentMechanism: 'randomized-hmac',
    reportedRandomizationCommitment: 'c'.repeat(64),
    reportedProbabilityDenominator: 10,
    reportedEligibleActions: [
      { actionId: 'codex', actionDefinitionDigest: CODEX_ACTION, probabilityNumerator: 3 },
      { actionId: 'local-coder', actionDefinitionDigest: LOCAL_ACTION, probabilityNumerator: 7 },
    ],
    reportedSelectedActionId: 'local-coder',
    ...overrides,
  };
}

describe('selection propensity trajectory ids', () => {
  let home: string;

  beforeEach(() => {
    _setPrivateStorageTestControlForTest(PRIVATE_STORAGE_TEST_CONTROL, undefined);
    home = mkdtempSync(join(tmpdir(), 'ashlr-selection-propensity-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    repoPath = join(home, 'repo');
    mkdirSync(repoPath);
    semanticPrivateStorage.reset();
    if (process.platform === 'win32') {
      _setPrivateStorageTestControlForTest(PRIVATE_STORAGE_TEST_CONTROL, {
        runner: semanticPrivateStorage.runner,
      });
    }
    loadOrCreateKey();
    semanticPrivateStorage.reset();
  });

  afterEach(() => {
    _setPrivateStorageTestControlForTest(PRIVATE_STORAGE_TEST_CONTROL, undefined);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('collects each receipt dispatch trajectory identity exactly once', () => {
    const ids = selectionPropensityTrajectoryIds([
      { dispatchTrajectoryId: 'run:attempt-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      { dispatchTrajectoryId: 'run:attempt-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
      { dispatchTrajectoryId: 'run:attempt-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    ]);
    expect([...ids].sort()).toEqual([
      'run:attempt-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'run:attempt-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    ]);
    expect(selectionPropensityTrajectoryIds([]).size).toBe(0);
  });

  it('reads recorded propensities for every verified receipt in the store', () => {
    const first = 'run:attempt-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const second = 'run:attempt-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    expect(recordPolicyAssignmentReceipt(assignment(first))).toBe('recorded');
    expect(recordPolicyAssignmentReceipt(assignment(second, {
      reportedAssignedAt: '2026-07-25T12:05:00.000Z',
    }))).toBe('recorded');

    const ids = readSelectionPropensityTrajectoryIds();
    expect(ids.has(first)).toBe(true);
    expect(ids.has(second)).toBe(true);
    expect(ids.size).toBe(2);
  });

  it('keeps verified receipts when the store read degrades on an invalid file', () => {
    const trajectoryId = 'run:attempt-cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    expect(recordPolicyAssignmentReceipt(assignment(trajectoryId))).toBe('recorded');
    writeFileSync(
      join(policyAssignmentReceiptRootPath(), `${'f'.repeat(64)}.json`),
      'not-a-receipt',
    );

    const ids = readSelectionPropensityTrajectoryIds();
    expect(ids.has(trajectoryId)).toBe(true);
    expect(ids.size).toBe(1);
  });

  it('returns an empty set when no receipt store exists', () => {
    expect(readSelectionPropensityTrajectoryIds().size).toBe(0);
  });
});
