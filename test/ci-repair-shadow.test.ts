import { describe, expect, it } from 'vitest';
import { parseBaselineFailures } from '../src/core/fleet/ci-baseline.js';
import { projectCiRepairShadow } from '../src/core/fleet/ci-repair-shadow.js';

type Input = Parameters<typeof projectCiRepairShadow>[0];
type Group = Input['groups'][number];

const HEAD = 'a'.repeat(40);
const CLI_DOCS = 'test/cli-docs-drift.test.ts > docs/cli.md drift guard > committed doc matches fresh `phm --help` output byte-for-byte';
const CLI = 'test/cli-reference-drift.test.ts > generated CLI reference > matches every current registry row byte-for-byte';
const DOCS = 'test/docs-sync.test.ts > committed generated docs stay in sync > reports no drift across every local surface of the real checkout';
const CODEMAP_SRC = 'test/codemap-drift.test.ts > source code map > tracks src directories';
const CODEMAP_CORE = 'test/codemap-drift.test.ts > source code map > tracks src/core directories';
const CAPS_BUNDLE = 'test/caps-registry.test.ts > adapter generator > the committed capabilities/generated output matches the registry';
const CAPS_CHECK = 'test/caps-registry.test.ts > phm caps CLI > generate --check against the committed adapters passes (read-only)';
const LLMS = 'docs/llms.txt > (generated)';
const LAUNCHER_DIGESTS = 'scripts/canonical-launcher-digests.json > (generated)';
const VERSION_SYNC = 'scripts/sync-candidate-version.mjs > (version-sync)';
const makeRun = (pr: number, head = pr.toString(16).padStart(40, '0'), runId = pr) => ({ pr, head, runId });
const makeGroup = (testId = CLI, prs = [12, 2]): Group => ({
  testId, classification: 'shared-baseline', master: 'fail',
  unaffectedPrs: prs, runs: prs.map(pr => makeRun(pr)),
});
const makeReport = (...groups: Group[]): Input => ({
  repo: 'ashlrai/phantom', master: { known: true, head: HEAD }, groups,
});

describe('CI repair shadow projection', () => {
  it('clusters known documentation failures over disjoint and overlapping PRs without re-counting', () => {
    const ids = parseBaselineFailures([
      `FAIL  |unit| ${CLI}`,
      'AssertionError: sanitized excerpt',
      `FAIL  |unit| ${DOCS}`,
      'AssertionError: sanitized excerpt',
    ].join('\n')).map(failure => failure.testId);
    expect(ids).toEqual([CLI, DOCS]);

    const first = makeGroup(ids[0]);
    const second = makeGroup(ids[1], [2, 5]);
    first.runs.push(makeRun(2, undefined, 99), makeRun(123), makeRun(12.5));
    const result = projectCiRepairShadow(makeReport(second, first));
    expect(result).toEqual({
      schema: 'ci.repair-shadow.v1', advisory: true, candidates: [{
        repairClass: 'refresh-generated-docs', masterHead: HEAD,
        surfaces: ['cli-reference', 'versioned-docs'], affectedPrs: 3,
        examples: [2, 5, 12].map(pr => ({ pr, head: makeRun(pr).head })),
      }],
    });
    expect(projectCiRepairShadow(makeReport(first, second))).toEqual(result);
  });

  it('covers the cli-docs generated surface alongside the other two assertions', () => {
    const ids = parseBaselineFailures(`FAIL  |unit| ${CLI_DOCS}\nAssertionError: sanitized excerpt`).map(failure => failure.testId);
    expect(ids).toEqual([CLI_DOCS]);
    const candidate = projectCiRepairShadow(makeReport(makeGroup(CLI_DOCS))).candidates[0]!;
    expect(candidate.repairClass).toBe('refresh-generated-docs');
    expect(candidate.surfaces).toEqual(['cli-docs']);
    const all = projectCiRepairShadow(makeReport(makeGroup(CLI_DOCS), makeGroup(CLI), makeGroup(DOCS))).candidates[0]!;
    expect(all.surfaces).toEqual(['cli-docs', 'cli-reference', 'versioned-docs']);
  });

  it('covers both codemap inventory assertions as one codemap surface', () => {
    const ids = parseBaselineFailures([
      `FAIL  |unit| ${CODEMAP_SRC}`,
      'AssertionError: sanitized excerpt',
      `FAIL  |unit| ${CODEMAP_CORE}`,
      'AssertionError: sanitized excerpt',
    ].join('\n')).map(failure => failure.testId);
    expect(ids).toEqual([CODEMAP_SRC, CODEMAP_CORE]);

    const candidate = projectCiRepairShadow(makeReport(makeGroup(CODEMAP_SRC), makeGroup(CODEMAP_CORE, [7, 3]))).candidates[0]!;
    expect(candidate.repairClass).toBe('refresh-generated-docs');
    expect(candidate.surfaces).toEqual(['codemap']);
    expect(candidate.affectedPrs).toBe(4);

    const all = projectCiRepairShadow(makeReport(
      makeGroup(CLI_DOCS), makeGroup(CLI), makeGroup(CODEMAP_SRC), makeGroup(DOCS),
    )).candidates[0]!;
    expect(all.surfaces).toEqual(['cli-docs', 'cli-reference', 'codemap', 'versioned-docs']);
  });

  it('covers both caps adapter freshness assertions as one caps-adapters surface under its own repair class', () => {
    const ids = parseBaselineFailures([
      `FAIL  |unit| ${CAPS_BUNDLE}`,
      'AssertionError: sanitized excerpt',
      `FAIL  |unit| ${CAPS_CHECK}`,
      'AssertionError: sanitized excerpt',
    ].join('\n')).map(failure => failure.testId);
    expect(ids).toEqual([CAPS_BUNDLE, CAPS_CHECK]);

    const candidate = projectCiRepairShadow(makeReport(makeGroup(CAPS_BUNDLE), makeGroup(CAPS_CHECK, [7, 3]))).candidates[0]!;
    expect(candidate.repairClass).toBe('refresh-generated-adapters');
    expect(candidate.surfaces).toEqual(['caps-adapters']);
    expect(candidate.affectedPrs).toBe(4);
  });

  it('covers the clean-tree generated identities, splitting docs regen from manifest regen', () => {
    const ids = parseBaselineFailures([
      'canonical launcher digest list differs from bin/ashlr history; run npm run canonical-launcher-digests:regen',
      'generated files are stale; commit the regenerated tree:',
      ' M docs/llms.txt',
    ].join('\n')).map(failure => failure.testId);
    expect(ids).toEqual([LAUNCHER_DIGESTS, LLMS]);

    const result = projectCiRepairShadow(makeReport(
      makeGroup(LLMS, [12, 2]), makeGroup(LAUNCHER_DIGESTS, [7, 3]),
    ));
    expect(result.candidates.map(({ repairClass }) => repairClass)).toEqual([
      'refresh-generated-docs', 'refresh-generated-manifest',
    ]);
    const [docs, manifest] = result.candidates;
    expect(docs).toMatchObject({
      repairClass: 'refresh-generated-docs', surfaces: ['docs-llms'], affectedPrs: 2,
      examples: [2, 12].map(pr => ({ pr, head: makeRun(pr).head })),
    });
    expect(manifest).toMatchObject({
      repairClass: 'refresh-generated-manifest', surfaces: ['launcher-digests'], affectedPrs: 2,
      examples: [3, 7].map(pr => ({ pr, head: makeRun(pr).head })),
    });
  });

  it('covers the version-sync gate identity under its own deterministic repair class', () => {
    const candidate = projectCiRepairShadow(makeReport(makeGroup(VERSION_SYNC, [12, 2]))).candidates[0]!;
    expect(candidate).toMatchObject({
      repairClass: 'sync-candidate-version', masterHead: HEAD,
      surfaces: ['version-sync'], affectedPrs: 2,
      examples: [2, 12].map(pr => ({ pr, head: makeRun(pr).head })),
    });
    // The version-sync drift emits its own candidate beside the generated
    // classes when several drift at once — it is not a docs regen.
    const both = projectCiRepairShadow(makeReport(makeGroup(VERSION_SYNC, [12, 2]), makeGroup(CLI, [7, 3])));
    expect(both.candidates.map(({ repairClass }) => repairClass)).toEqual([
      'refresh-generated-docs', 'sync-candidate-version',
    ]);
    expect(both.candidates[1]).toMatchObject({ surfaces: ['version-sync'], affectedPrs: 2 });
  });

  it('folds the clean-tree llms identity into the same docs candidate as the vitest guards', () => {
    const candidate = projectCiRepairShadow(makeReport(
      makeGroup(LLMS, [12, 2]), makeGroup(DOCS, [7, 3]),
    )).candidates[0]!;
    expect(candidate.repairClass).toBe('refresh-generated-docs');
    expect(candidate.surfaces).toEqual(['docs-llms', 'versioned-docs']);
    expect(candidate.affectedPrs).toBe(4);
  });

  it('emits one candidate per repair class when docs and adapter drift coincide', () => {
    const result = projectCiRepairShadow(makeReport(
      makeGroup(CLI), makeGroup(DOCS, [5, 9]), makeGroup(CAPS_BUNDLE, [4, 8]),
    ));
    expect(result.candidates.map(({ repairClass }) => repairClass)).toEqual([
      'refresh-generated-adapters', 'refresh-generated-docs',
    ]);
    const [adapters, docs] = result.candidates;
    expect(adapters).toMatchObject({ surfaces: ['caps-adapters'], affectedPrs: 2 });
    expect(docs).toMatchObject({ surfaces: ['cli-reference', 'versioned-docs'], affectedPrs: 4 });
    // A PR proven on two different heads across classes still empties the
    // whole projection — the conflict bail stays global.
    const conflict = makeGroup(CAPS_CHECK, [12, 6]);
    conflict.runs[0] = makeRun(12, 'b'.repeat(40));
    expect(projectCiRepairShadow(makeReport(makeGroup(), conflict)).candidates).toEqual([]);
  });

  it('never projects unrecognized, protected, PR-caused, or unconfirmed failures', () => {
    expect(projectCiRepairShadow(makeReport(
      makeGroup('.github/workflows/ci.yml > (secret-scan-gate)'),
      makeGroup('test/cli-reference-drift.test.ts > unrelated failure'),
      { ...makeGroup(), classification: 'pr-caused' },
      { ...makeGroup(DOCS), master: 'unknown' },
      { ...makeGroup(DOCS), master: 'pass' },
    )).candidates).toEqual([]);
    const report = makeReport(makeGroup());
    expect(projectCiRepairShadow({ ...report, master: { known: false, head: HEAD } }).candidates).toEqual([]);
    expect(projectCiRepairShadow({ ...report, master: { known: true, head: 'short' } }).candidates).toEqual([]);
    expect(projectCiRepairShadow({ ...report, repo: 'external/project' }).candidates).toEqual([]);
  });

  it('requires two distinct proven heads, rejects contradictory evidence and caps examples', () => {
    const same = { ...makeGroup(), runs: [makeRun(2), makeRun(12, makeRun(2).head)] };
    expect(projectCiRepairShadow(makeReport(same)).candidates).toEqual([]);
    const ambiguous = makeGroup(DOCS);
    ambiguous.runs[0] = makeRun(12, 'b'.repeat(40));
    expect(projectCiRepairShadow(makeReport(makeGroup(), ambiguous)).candidates).toEqual([]);
    const withinGroup = { ...makeGroup(), runs: [...makeGroup().runs, makeRun(2, 'b'.repeat(40))] };
    expect(projectCiRepairShadow(makeReport(withinGroup)).candidates).toEqual([]);
    const many = makeGroup(CLI, Array.from({ length: 20 }, (_, x) => 20 - x));
    const candidate = projectCiRepairShadow(makeReport(many)).candidates[0]!;
    expect(candidate.affectedPrs).toBe(20);
    expect(candidate.examples.map(({ pr }) => pr)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
});
