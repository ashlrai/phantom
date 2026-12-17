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

  it('anchors batch members to the row repo cell in every ready.tsv dialect', () => {
    const ids = conflictingPrIds([
      // job-first dispatcher row: job repo lane tier prompt — repo at index 1
      'RQ-REBASE-BATCH-PHANTOM-1-2-3-abcdef\tphantom\tcodex\twork\tprompt.md',
      // status-first positional: status id pool tier repo title — repo at index 4
      'READY\tRQ-REBASE-BATCH-PHANTOM-SECRETS-7-8-9-abcdef\tdevin\twork\tphantom-secrets\tFixture',
      // the dispatcher's status-first parked shape keeps the same repo slot
      'PARKED-DEP.codex\tRQ-REBASE-BATCH-PHANTOM-40-41-42-c3d4e5\tdevin\twork\tphantom\tFixture',
      // a repo short name ending in digit segments stays whole
      'RQ-REBASE-BATCH-SVC-2-10-11-12-abcdef\tsvc-2\tcodex\twork\tprompt.md',
      // an owner/name repo cell resolves to its short name
      'RQ-REBASE-BATCH-ASHLR-PLUGIN-3-4-5-fedcba\texample/ashlr-plugin\tcodex\twork\tprompt.md',
      // generic job-first export id pool tier repo title — repo at index 3
      'RQ-REBASE-BATCH-GENERIC-6-7-8-d4e5f6\tpoolx\tcodex\tgeneric\ttitle.md',
      // keyed repo= cell
      'job_id=RQ-REBASE-BATCH-KEYED-9-10-11-a1b2c3\trepo=keyed\tstate=READY',
    ].join('\n'));
    expect([...ids].sort()).toEqual([
      'ASHLR-PLUGIN-3', 'ASHLR-PLUGIN-4', 'ASHLR-PLUGIN-5',
      'GENERIC-6', 'GENERIC-7', 'GENERIC-8',
      'KEYED-10', 'KEYED-11', 'KEYED-9',
      'PHANTOM-1', 'PHANTOM-2', 'PHANTOM-3',
      'PHANTOM-40', 'PHANTOM-41', 'PHANTOM-42',
      'PHANTOM-SECRETS-7', 'PHANTOM-SECRETS-8', 'PHANTOM-SECRETS-9',
      'SVC-2-10', 'SVC-2-11', 'SVC-2-12',
    ]);
  });

  it('anchors batch members through the header repo column', () => {
    const ids = conflictingPrIds([
      'job_id\trepo\tstatus',
      'RQ-REBASE-BATCH-ASHLRAI-CORE-9-10-11-b2c3d4\tashlrai-core\tREADY',
      'RQ-REBASE-BATCH-ASHLRAI-CORE-12-13-14-e5f6a7\tashlrai-core\tPARKED-DEP.codex',
    ].join('\n'));
    expect([...ids].sort()).toEqual([
      'ASHLRAI-CORE-10', 'ASHLRAI-CORE-11', 'ASHLRAI-CORE-12',
      'ASHLRAI-CORE-13', 'ASHLRAI-CORE-14', 'ASHLRAI-CORE-9',
    ]);
  });

  it('keeps the conservative unanchored read when no repo cell agrees with the id', () => {
    const ids = conflictingPrIds([
      // a repo cell that disagrees with the id's embedded repo under-counts
      // the greedy parse rather than inventing PRs under the wrong repo
      'RQ-REBASE-BATCH-PHANTOM-20-21-22-abcdef\tother-repo\tcodex\twork\tprompt.md',
      // a short status-first row carries no repo cell at all
      'READY\tRQ-REBASE-BATCH-PHANTOM-30-31-32-abcdef\tdevin\twork',
    ].join('\n'));
    expect([...ids].sort()).toEqual([
      'PHANTOM-20-21', 'PHANTOM-20-22', 'PHANTOM-30-31', 'PHANTOM-30-32',
    ]);
  });
});
