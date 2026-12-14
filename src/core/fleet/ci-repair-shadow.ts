/**
 * Project narrow, typed examples from the existing CI baseline evidence.
 * Output is for offline routing evaluation only. It is not an action, job,
 * authorization, or prompt and never carries excerpts or free-form input.
 */
import type { analyzeCiBaseline } from './ci-baseline.js';

type BaselineReport = Awaited<ReturnType<typeof analyzeCiBaseline>>;
type Evidence = Pick<BaselineReport['groups'][number],
  'testId' | 'classification' | 'master' | 'unaffectedPrs' | 'runs'>;
type Input = Pick<BaselineReport, 'repo' | 'master'> & { groups: readonly Evidence[] };
type Surface = 'cli-docs' | 'cli-reference' | 'codemap' | 'versioned-docs' | 'caps-adapters'
  | 'docs-llms' | 'launcher-digests' | 'version-sync';
type RepairClass = 'refresh-generated-docs' | 'refresh-generated-adapters' | 'refresh-generated-manifest'
  | 'sync-candidate-version';

const SHA = /^[a-f0-9]{40}$/;
const MAX_EXAMPLES = 8;
const surfaces = new Map<string, { surface: Surface; repairClass: RepairClass }>([
  ['test/cli-docs-drift.test.ts > docs/cli.md drift guard > committed doc matches fresh `phm --help` output byte-for-byte', { surface: 'cli-docs', repairClass: 'refresh-generated-docs' }],
  ['test/cli-reference-drift.test.ts > generated CLI reference > matches every current registry row byte-for-byte', { surface: 'cli-reference', repairClass: 'refresh-generated-docs' }],
  ['test/codemap-drift.test.ts > source code map > tracks src directories', { surface: 'codemap', repairClass: 'refresh-generated-docs' }],
  ['test/codemap-drift.test.ts > source code map > tracks src/core directories', { surface: 'codemap', repairClass: 'refresh-generated-docs' }],
  ['test/docs-sync.test.ts > committed generated docs stay in sync > reports no drift across every local surface of the real checkout', { surface: 'versioned-docs', repairClass: 'refresh-generated-docs' }],
  ['test/caps-registry.test.ts > adapter generator > the committed capabilities/generated output matches the registry', { surface: 'caps-adapters', repairClass: 'refresh-generated-adapters' }],
  ['test/caps-registry.test.ts > phm caps CLI > generate --check against the committed adapters passes (read-only)', { surface: 'caps-adapters', repairClass: 'refresh-generated-adapters' }],
  // The clean-tree job's own identities: `Check generated files` reruns the
  // tracked-file generators and fails on the porcelain row or the digest
  // check's own line, which ci-baseline groups as `<path> > (generated)` —
  // the same drift the vitest guards above catch, seen one job earlier and
  // on every PR at once. docs/llms.txt regenerates with the docs surfaces;
  // the launcher digest manifest regenerates from bin/ashlr history under
  // `canonical-launcher-digests.mjs --write`, its own repair like the caps
  // adapters'. No other path can appear: the step writes only docs/llms.txt
  // and reads the manifest.
  ['docs/llms.txt > (generated)', { surface: 'docs-llms', repairClass: 'refresh-generated-docs' }],
  ['scripts/canonical-launcher-digests.json > (generated)', { surface: 'launcher-digests', repairClass: 'refresh-generated-manifest' }],
  // The build step's check:version gate (`npm run build` opens with
  // `sync-candidate-version.mjs --check`) prints its drift report or
  // `sync-candidate-version: <message>` and exits nonzero, which
  // ci-baseline groups as the single `scripts/sync-candidate-version.mjs
  // > (version-sync)` identity. The check derives the expected version
  // from package.json itself, so the drift is exactly the ten tracked
  // metadata files disagreeing with it — and the repair is the same
  // script's write mode with that version
  // (`node scripts/sync-candidate-version.mjs <package.json version>`),
  // a deterministic regen like the docs surfaces, not a docs regen.
  ['scripts/sync-candidate-version.mjs > (version-sync)', { surface: 'version-sync', repairClass: 'sync-candidate-version' }],
]);

export interface CiRepairShadow {
  schema: 'ci.repair-shadow.v1';
  advisory: true;
  candidates: Array<{
    repairClass: RepairClass;
    masterHead: string;
    surfaces: Surface[];
    affectedPrs: number;
    examples: Array<{ pr: number; head: string }>;
  }>;
}

export function projectCiRepairShadow(report: Input): CiRepairShadow {
  const result: CiRepairShadow = { schema: 'ci.repair-shadow.v1', advisory: true, candidates: [] };
  const { head } = report.master;
  if (report.repo !== 'ashlrai/phantom' || !report.master.known || !head || !SHA.test(head)) return result;

  // One bucket per repair class: the docs surfaces share
  // 'refresh-generated-docs' while the capabilities adapter bundle gets its
  // own class because its repair is `phm caps generate`, not a docs regen.
  // provenHeads keeps the original global conflict bail: a PR proven on two
  // different heads anywhere in the matched evidence empties the projection.
  const buckets = new Map<RepairClass, { surfaces: Set<Surface>; affected: Map<number, string> }>();
  const provenHeads = new Map<number, string>();
  for (const group of report.groups) {
    const entry = surfaces.get(group.testId);
    if (!entry || group.classification !== 'shared-baseline' || group.master !== 'fail') continue;
    const unaffected = new Set(group.unaffectedPrs);
    const heads = new Map<number, Set<string>>();
    for (const run of group.runs) {
      if (!unaffected.has(run.pr) || !Number.isSafeInteger(run.pr) || run.pr < 1 || !SHA.test(run.head)) continue;
      let values = heads.get(run.pr);
      if (!values) {
        values = new Set<string>();
        heads.set(run.pr, values);
      }
      values.add(run.head);
    }
    const proven = [...heads].flatMap(([pr, values]) =>
      values.size === 1 ? [{ pr, head: [...values][0]! }] : []);
    // Re-runs, forks pointing to the same commit, and mutable PR identities
    // cannot manufacture a repeated blocker on two independent revisions.
    if (new Set(proven.map(run => run.head)).size < 2) continue;
    let bucket = buckets.get(entry.repairClass);
    if (!bucket) {
      bucket = { surfaces: new Set(), affected: new Map() };
      buckets.set(entry.repairClass, bucket);
    }
    for (const run of proven) {
      const others = provenHeads.get(run.pr);
      if (others !== undefined && others !== run.head) return result;
      provenHeads.set(run.pr, run.head);
      bucket.affected.set(run.pr, run.head);
    }
    bucket.surfaces.add(entry.surface);
  }
  for (const repairClass of [...buckets.keys()].sort()) {
    const bucket = buckets.get(repairClass)!;
    result.candidates.push({
      repairClass,
      masterHead: head,
      surfaces: [...bucket.surfaces].sort(),
      affectedPrs: bucket.affected.size,
      examples: [...bucket.affected].sort(([a], [b]) => a - b).slice(0, MAX_EXAMPLES)
        .map(([pr, exact]) => ({ pr, head: exact })),
    });
  }
  return result;
}
