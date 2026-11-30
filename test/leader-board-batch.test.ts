import { describe, expect, it } from 'vitest';
import { conflictingPrIds } from '../src/core/fleet/leader-board.js';

describe('leader board rebase members recovered from #7167', () => {
  it('counts every member PR of batch rebase rows and unknown-head singles', () => {
    const ids = conflictingPrIds([
      'READY\tRQ-REBASE-BATCH-PHANTOM-4021-4023-a1b2c3\tdevin\twork',
      'READY\tRQ-REBASE-BATCH-phantom-secrets-168-418-abcdef\tcodex\twork',
      'READY\tRQ-REBASE-PHANTOM-4021-u3f2a1b\tdevin\twork',
      'PARKED-DEP.devin\tRQ-REBASE-BATCH-PHANTOM-4021-4023-a1b2c3\tdevin\twork',
      'READY\tRQ-REBASE-BATCH-PHANTOM-4021-4023-a1b2cX\tdevin\twork',
      'READY\tRQ-REBASE-BATCH-PHANTOM-4021\tdevin\twork',
      'READY\tRQ-TEST-1\tdevin\twork',
    ].join('\n'));
    expect([...ids].sort()).toEqual([
      'PHANTOM-4021',
      'PHANTOM-4023',
      'PHANTOM-SECRETS-168',
      'PHANTOM-SECRETS-418',
    ]);
  });

  it('never interprets a batch as a single, including malformed batch tokens', () => {
    expect([...conflictingPrIds('RQ-REBASE-BATCH-PHANTOM-7-8-abcdef')]).toEqual(['PHANTOM-7', 'PHANTOM-8']);
    expect([...conflictingPrIds('RQ-REBASE-BATCH-PHANTOM-7-8-abcdef0')]).toEqual([]);
  });

  it('counts queuegen retry-suffixed rebase ids toward their base PRs', () => {
    const ids = conflictingPrIds([
      'READY\tRQ-REBASE-PHANTOM-4021-abc1234-retry1\tdevin\twork',
      'PARKED-DEP.codex\tRQ-REBASE-phantom-4023-u3f2a1b-RETRY2',
      'READY\tRQ-REBASE-PHANTOM-4021-abc1234\tdevin\twork',
      'READY\tRQ-REBASE-BATCH-PHANTOM-7-8-abcdef-retry1\tdevin\twork',
      'READY\tRQ-REBASE-PHANTOM-4021-abc1234-retry1-extra\tdevin\twork',
      'READY\tRQ-REBASE-PHANTOM-4021-abc1234-retryX\tdevin\twork',
      'READY\tRQ-REBASE-PHANTOM-4021-retry1\tdevin\twork',
    ].join('\n'));
    expect([...ids].sort()).toEqual(['PHANTOM-4021', 'PHANTOM-4023', 'PHANTOM-7', 'PHANTOM-8']);
  });

  it('counts rebase ids for repository names with dots, underscores or leading digits', () => {
    const ids = conflictingPrIds([
      'READY\tRQ-REBASE-my_repo-42-abcdef0\tdevin\twork',
      'READY\tRQ-REBASE-repo.name-7-u3f2a1b\tdevin\twork',
      'READY\tRQ-REBASE-BATCH-404page-7-8-abcdef\tdevin\twork',
      'READY\tRQ-REBASE-BATCH-my.repo-9-10-1a2b3c\tdevin\twork',
      'READY\tRQ-REBASE-BATCH-PHANTOM-4021-4023-a1b2c3\tdevin\twork',
    ].join('\n'));
    expect([...ids].sort()).toEqual([
      '404PAGE-7',
      '404PAGE-8',
      'MY.REPO-10',
      'MY.REPO-9',
      'MY_REPO-42',
      'PHANTOM-4021',
      'PHANTOM-4023',
      'REPO.NAME-7',
    ]);
  });

  it.each([
    'RQ-REBASE-BATCH-PHANTOM-7-8-abcdef-suffix',
    'RQ-REBASE-BATCH-PHANTOM-7-8-abcdefX',
    'RQ-REBASE-PHANTOM-7-uabcdef0',
    'RQ-REBASE-PHANTOM-7-uabcdef-suffix',
    'RQ-REBASE-PHANTOM-7-abcdef0X',
    'RQ-REBASE-PHANTOM-7-abcdef0-suffix',
    'RQ-REBASE-PHANTOM-7-abcdef0-retry',
  ])('rejects incomplete or suffixed identifiers: %s', id => {
    expect([...conflictingPrIds(id)]).toEqual([]);
  });

  it('parses repo short names with dots, underscores and digit segments', () => {
    const ids = conflictingPrIds([
      'READY\tRQ-REBASE-BATCH-my.repo-12-34-a1b2c3\tdevin\twork',
      'READY\tRQ-REBASE-my_repo-7-abcdef0\tdevin\twork',
      'READY\tRQ-REBASE-BATCH-svc-2-123-456-a1b2c3\tdevin\twork',
      'READY\tRQ-REBASE-svc-2-123-abcdef0\tdevin\twork',
      'READY\tRQ-REBASE-BATCH-2024-app-5-6-abcdef\tdevin\twork',
      'READY\tRQ-REBASE-BATCH-legacy-9-a1b2c3\tdevin\twork',
    ].join('\n'));
    expect([...ids].sort()).toEqual([
      '2024-APP-5',
      '2024-APP-6',
      'LEGACY-9',
      'MY.REPO-12',
      'MY.REPO-34',
      'MY_REPO-7',
      'SVC-2-123',
      'SVC-2-456',
    ]);
  });

  it('keeps every member of longer batches without a repository hint', () => {
    expect([...conflictingPrIds('RQ-REBASE-BATCH-PHANTOM-7-8-9-10-abcdef')])
      .toEqual(['PHANTOM-7', 'PHANTOM-8', 'PHANTOM-9', 'PHANTOM-10']);
  });

  it.each([
    'RQ-REBASE-BATCH-svc-2-7-8-9-abcdef\tsvc-2\tdevin\twork\tprompt.md',
    'status\tjob_id\trepo\tpool\nPARKED-HOLD\tRQ-REBASE-BATCH-svc-2-7-8-9-abcdef\torg/svc-2\tdevin',
    'state=READY\tjob_id=RQ-REBASE-BATCH-svc-2-7-8-9-abcdef\trepo=svc-2\tlane=devin',
    'READY\tRQ-REBASE-BATCH-svc-2-7-8-9-abcdef\tdevin\twork\tsvc-2',
    'RQ-REBASE-BATCH-svc-2-7-8-9-abcdef\nRQ-REBASE-svc-2-7-abcdef0',
  ])('uses repository evidence to disambiguate numeric suffixes: %s', row => {
    expect([...conflictingPrIds(row)])
      .toEqual(['SVC-2-7', 'SVC-2-8', 'SVC-2-9']);
  });

  it('retains SHA singles, parked conflicts, cross-repo identity and comment filtering', () => {
    expect([...conflictingPrIds([
      '# RQ-REBASE-PHANTOM-99-uabcdef',
      '  # RQ-REBASE-BATCH-PHANTOM-98-97-abcdef',
      'READY\tRQ-REBASE-PHANTOM-7-abcdef0',
      'RQ-REBASE-phantom-7-uabcdef\trepo\tPARKED-DEP.work\twork\tprompt.md',
      'PARKED-HOLD\tRQ-REBASE-SECRETS-7-uabcdef',
    ].join('\n'))].sort()).toEqual(['PHANTOM-7', 'SECRETS-7']);
  });

  it('counts job IDs without picking up rebase references in prompts or requirements', () => {
    const ids = conflictingPrIds([
      'READY\tRQ-OTHER\tcodex\twork\tphantom\tFollow RQ-REBASE-PHANTOM-99-uabcdef',
      'READY\tRQ-REBASE-PHANTOM-7-uabcdef\tcodex\twork\tphantom\tSee RQ-REBASE-BATCH-PHANTOM-98-97-abcdef',
      'RQ-OTHER\tphantom\tcodex\twork\tprompt.md\t{"dependency":"RQ-REBASE-PHANTOM-96-uabcdef"}',
      'state=PARKED-DEP.codex\tlane=codex\tjob_id=RQ-REBASE-SECRETS-8-uabcdef',
      'title\tpool\tjob_id\tstatus',
      'RQ-REBASE-PHANTOM-95-uabcdef\tcodex\tRQ-OTHER\tREADY',
      'Rebase batch\tcodex\tRQ-REBASE-BATCH-PHANTOM-10-11-abcdef\tPARKED-DEP.codex',
    ].join('\n'));
    expect([...ids]).toEqual(['PHANTOM-7', 'SECRETS-8', 'PHANTOM-10', 'PHANTOM-11']);
  });

  it('excludes historical and in-flight jobs from the queued conflict count', () => {
    const ids = conflictingPrIds([
      'LAND\tRQ-REBASE-PHANTOM-1-abcdef0\tcodex\twork',
      'RUNNING\tRQ-REBASE-BATCH-PHANTOM-2-3-abcdef\tcodex\twork',
      'job_id=RQ-REBASE-PHANTOM-4-abcdef0\tlane=codex\tstate=done',
      'job_id=RQ-REBASE-PHANTOM-5-abcdef0\tlane=codex\tstatus=waiting',
      'RQ-REBASE-PHANTOM-6-abcdef0\tphantom\tcodex\twork\tprompt.md',
      'pool\tstate\tjob_id',
      'codex\tCANCELLED\tRQ-REBASE-PHANTOM-7-abcdef0',
      'codex\tPARKED-DEP.codex\tRQ-REBASE-PHANTOM-8-abcdef0',
      'codex\tREADY\tRQ-REBASE-PHANTOM-9-abcdef0',
    ].join('\n'));
    expect([...ids]).toEqual(['PHANTOM-5', 'PHANTOM-6', 'PHANTOM-8', 'PHANTOM-9']);
  });

  it('excludes closed rebase rows in positional, keyed and headered exports', () => {
    const ids = conflictingPrIds([
      'MERGED\tRQ-REBASE-PHANTOM-7-abcdef0\tcodex\twork',
      'job_id=RQ-REBASE-BATCH-PHANTOM-8-9-abcdef\tstate=failed\tlane=codex',
      'READY\tRQ-REBASE-PHANTOM-7-fedcba0\tcodex\twork',
      'title\tpool\tjob_id\tstatus',
      'Completed batch\tcodex\tRQ-REBASE-BATCH-PHANTOM-10-11-abcdef\tDONE',
      'Parked batch\tcodex\tRQ-REBASE-BATCH-PHANTOM-11-12-abcdef\tPARKED-DEP.codex',
    ].join('\n'));
    expect([...ids]).toEqual(['PHANTOM-7', 'PHANTOM-11', 'PHANTOM-12']);
  });

  it('counts queued conflicts across positional, keyed and header-based rows', () => {
    const ids = conflictingPrIds([
      'DONE\tRQ-REBASE-PHANTOM-7-abcdef0\tcodex\twork',
      'job_id=RQ-REBASE-PHANTOM-8-abcdef0\tstate=RUNNING\tlane=codex',
      'status=ready\tid=RQ-REBASE-PHANTOM-9-abcdef0\tpool=codex',
      'job_id\tpool\tstate',
      'RQ-REBASE-BATCH-PHANTOM-10-11-abcdef\tcodex\tCANCELLED',
      'RQ-REBASE-BATCH-PHANTOM-12-13-abcdef\tcodex\tPARKED-DEP.codex',
      'RQ-REBASE-PHANTOM-14-abcdef0\tcodex\tREADY',
    ].join('\n'));
    expect([...ids]).toEqual(['PHANTOM-9', 'PHANTOM-12', 'PHANTOM-13', 'PHANTOM-14']);
  });
});
