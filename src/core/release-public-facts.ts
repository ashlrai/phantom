/** Fresh public release facts. This is claim eligibility, never build or effect authority. */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parseDocument } from 'yaml';
import { canonicalJson } from './authority/canonical-json.js';
import { requireHubRepositoryMetadata, requireHubRepositoryReference, type HubRepositoryLabel } from './authority/repository-binding.js';
import { desktopUpdateProfileForPackage, type DesktopUpdateProfile } from './desktop/update-manifest.js';

export interface ProposedRelease { v: 1; repository: HubRepositoryLabel; version: string }
export interface PublishedReleaseFacts extends ProposedRelease {
  sourceSha: string; mergedSha: string; treeSha: string;
  releaseId: number; publishedAt: string; observedAt: string;
  ci: { id: number; attempt: number }; audit: { id: number; attempt: number };
  packageIntegrity: string;
  assets: { name: string; bytes: number; digest: string | null }[];
  /** Omitted for legacy facts so their stable public representation is unchanged. */
  packageName?: '@ashlr/phantom';
}
export interface ReleasePublicReader {
  github(endpoint: string, signal?: AbortSignal): Promise<unknown>;
  npm(version: string, signal?: AbortSignal, packageName?: DesktopUpdateProfile['packageName']): Promise<unknown>;
}
/** Public presentation only; this record never authorizes installation or effects. */
export interface PublicWorkbenchRelease {
  v: 1; product: 'workbench'; repository: 'ashlrai/phantom'; packageName: '@ashlr/phantom';
  version: string; sourceSha: string; publishedAt: string; observedAt: string;
  releaseUrl: string; registryUrl: string; installCommand: string;
  macDownloadUrl: string | null; factsDigest: string;
}
/** Fixed vocabulary for why release metadata was withheld. No message, URL, header or environment text ever travels with it. */
export const WITHHOLD_REASONS = ['ci_workflow_unpinned', 'no_full_ci_run', 'full_ci_not_green', 'job_inventory_mismatch', 'unknown'] as const;
export type WithholdReason = typeof WITHHOLD_REASONS[number];
export class ReleaseFactsError extends Error {
  readonly reason: WithholdReason;
  constructor(reason: WithholdReason) { super(reason); this.name = 'ReleaseFactsError'; this.reason = reason; }
}
/** Only a ReleaseFactsError carries a code; every other thrown value is reported as "unknown". */
export function withholdReason(error: unknown): WithholdReason {
  return error instanceof ReleaseFactsError && WITHHOLD_REASONS.includes(error.reason) ? error.reason : 'unknown';
}
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA = /^[a-f0-9]{40}$/;
const MAX_JSON = 4 * 1024 * 1024;
const MAX_PACKAGE = 1024 * 1024;
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid public release response');
  return value as Record<string, unknown>;
};
const positive = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw new Error('Invalid public identifier');
  return Number(value);
};
const hash = (value: unknown): string => {
  if (typeof value !== 'string' || !SHA.test(value)) throw new Error('Invalid public source hash');
  return value;
};
function equal(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) throw new Error(`Public ${label} does not match`);
}
function iso(value: unknown): string {
  if (typeof value !== 'string' || value.length > 40 || !Number.isFinite(Date.parse(value))) throw new Error('Invalid publication time');
  return new Date(value).toISOString();
}
export function parseProposedRelease(value: unknown): ProposedRelease {
  const raw = object(value);
  if (Object.keys(raw).sort().join(',') !== 'repository,v,version' || raw['v'] !== 1 ||
    !['ashlrai/ashlr-hub', 'ashlrai/phantom'].includes(String(raw['repository'])) ||
    typeof raw['version'] !== 'string' || raw['version'].length > 40 || !VERSION.test(raw['version'])) {
    throw new Error('Expected only proposed release {v:1, repository, version}; saved receipts are not evidence');
  }
  return { v: 1, repository: raw['repository'] as HubRepositoryLabel, version: raw['version'] };
}

// Closed official reads only. No arbitrary URL, token argument, candidate code,
// output logging, asset execution, or native build-adoption capability is exposed.
export function defaultReleasePublicReader(): ReleasePublicReader {
  return {
    github: async (endpoint, signal) => {
      if (!/^repos\/ashlrai\/(?:ashlr-hub|phantom)(?:\/[A-Za-z0-9_./?=&%-]+)?$/.test(endpoint) || endpoint.includes('..')) throw new Error('Non-release GitHub endpoint refused');
      const output = await new Promise<string>((done, fail) => {
        execFile('gh', ['api', '--hostname', 'github.com', '--method', 'GET', '-H', 'Accept: application/vnd.github+json', endpoint], {
          encoding: 'utf8', timeout: 10_000, maxBuffer: MAX_JSON, signal,
          env: { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
        }, (error, stdout) => error ? fail(new Error('Fresh GitHub release facts unavailable')) : done(stdout));
      });
      return JSON.parse(output) as unknown;
    },
    npm: async (version, signal, packageName = '@ashlr/hub') => {
      if (!VERSION.test(version)) throw new Error('Invalid npm release version');
      const profile = desktopUpdateProfileForPackage(packageName);
      const timeout = AbortSignal.timeout(10_000);
      const response = await fetch(`https://registry.npmjs.org/${profile.packageName.replace('/', '%2f')}/${version}`, {
        redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
      });
      if (!response.ok || !response.body) throw new Error('Fresh npm release facts unavailable');
      const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let length = 0;
      try {
        for (;;) {
          const part = await reader.read(); if (part.done) break;
          length += part.value.byteLength;
          if (length > MAX_JSON) throw new Error('Public npm response too large');
          chunks.push(part.value);
        }
      } finally { await reader.cancel().catch(() => {}); }
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    },
  };
}

/** Release role set before the Linux exhaustive split; pinned older ci.yml inventories keep it. */
const LEGACY_RELEASE_CI_JOBS = Object.freeze([
  ...['ubuntu, authority 1/3', 'ubuntu, authority 2/3', 'ubuntu, authority 3/3',
    'windows, portability 1/3', 'windows, portability 2/3', 'windows, portability 3/3', 'windows, portability overflow',
    'macos, shared queue authority'].map((label) => `CI (Node 22, ${label})`),
  ...[1, 2, 3, 4].map((shard) => `Mac exhaustive (${shard}/4)`), 'Mac exhaustive (isolated)',
  'Native macOS broker foundation (Rust 1.97.1)', 'Windows service authority (Server 2022)',
]);
/** Linux exhaustive shards that together qualify the complete general test inventory. */
export const LINUX_EXHAUSTIVE_SHARDS = 12;
/** Same exhaustive role set as the release producer; no caller-supplied job policy. */
export const RELEASE_CI_JOBS = Object.freeze([
  ...['ubuntu, authority 1/3', 'ubuntu, authority 2/3', 'ubuntu, authority 3/3',
    'windows, portability 1/3', 'windows, portability 2/3', 'windows, portability 3/3', 'windows, portability overflow',
    'macos, shared queue authority'].map((label) => `CI (Node 22, ${label})`),
  ...Array.from({ length: LINUX_EXHAUSTIVE_SHARDS }, (_, index) => `Linux exhaustive (${index + 1}/${LINUX_EXHAUSTIVE_SHARDS})`),
  ...[1, 2, 3, 4].map((shard) => `Mac exhaustive (${shard}/4)`), 'Mac exhaustive (isolated)',
  'Native macOS broker foundation (Rust 1.97.1)', 'Windows service authority (Server 2022)',
]);
/** Pinned ci.yml revisions that run the Linux exhaustive split; every older pin keeps the legacy role set. */
const LINUX_SPLIT_CI_WORKFLOW_SHA256: ReadonlySet<string> = new Set(['148fc9cc58bdc0f00b710ec6815d9fc45e134ff77ad3b5abba8310df524249ef', '515956e2e0b0090d69381c8efcb3c87f831f8604afd325de50e3153cc82997a5', '2a5684989e66d674ad47e1f4794d1cd6a13e91d8b8c338f393e55e9a31173c37', 'ee50f9bfebf6cc9ecf26317c1417f38c2f198d5957b44df23ac138e4d270603d', 'b4704f40f9d3bd798c30433ff7dec083cfadc7755061731866886239fcee2df1', '06e7e4d37f7a4ef005495cbf7ce6beafa48dd7a648612fe985209edd0ed1175e', 'b0b8df3fd260c0d9715e64f0d8d6791e5c5aeccfe8500baac2623c86af6d7f6e', '68797f6b2c956e2e291789fcf29a8adcff2f1fca59a57ecb6006d1ed08e215e6']);
const releaseCiJobsFor = (workflowSha: string | undefined): readonly string[] =>
  workflowSha !== undefined && LINUX_SPLIT_CI_WORKFLOW_SHA256.has(workflowSha) ? RELEASE_CI_JOBS : LEGACY_RELEASE_CI_JOBS;
export function releaseRequiredSteps(name: string, legacy = false): readonly string[] {
  if (name.startsWith('CI (Node 22,')) {
    const steps = ['Bind candidate source', 'Install dependencies', 'Check generated authority ownership (hermetic)', 'Build', 'Test (hermetic)'];
    if (name.includes('ubuntu, authority 1/3')) steps.push('Capture pack smoke build snapshot', 'Test web operator console', 'Pack smoke (exports map)', 'Upload qualified build handoff');
    if (name.includes('ubuntu, authority 3/3')) steps.push('Typecheck', 'Lint', 'Check documentation', 'Test complete dispatch production ledger (hermetic)');
    if (name.includes('windows, portability 2/3') || name.includes('macos, shared queue authority')) steps.push('Test native alias authority (hermetic)');
    if (name.includes('windows, portability 1/3')) steps.push('Test native path and lifecycle authority (hermetic)');
    if (name.includes('windows, portability overflow')) steps.push('Test native ACL enrollment fences (hermetic)');
    if (name.includes('macos, shared queue authority')) steps.push('Test npm runtime snapshot authority (hermetic)', 'Clean disposable native launchd fixture');
    return steps;
  }
  if (name.startsWith('Mac exhaustive (')) return ['Bind candidate source', 'Install dependencies', 'Build',
    name === 'Mac exhaustive (isolated)' ? 'Test complete Mac isolated suites' : legacy ? 'Test complete Mac general partition' : 'Test macOS-specific general partition', 'Upload Mac qualification'];
  if (name.startsWith('Linux exhaustive (')) return ['Bind candidate source', 'Install dependencies', 'Build', 'Test complete Linux general partition', 'Upload Linux qualification'];
  if (name.startsWith('Native macOS broker')) return ['Bind candidate source', 'Check native broker formatting', 'Check native broker library', 'Lint native broker library', 'Test native broker library', 'Remove disposable Tauri sidecar fixture'];
  if (name.startsWith('Windows service authority')) return ['Bind candidate source', 'Install dependencies', 'Build hardened inventory', 'Test npm runtime snapshot authority (hermetic)', 'Test native Windows service authority (hermetic)'];
  return ['Install pinned npm', 'Verify root dependency graph installs', 'Verify Raycast dependency graph installs', 'Audit root dependencies',
    'Audit root production dependencies', 'Audit Raycast dependencies', 'Audit Raycast production dependencies', 'Audit desktop Cargo dependencies'];
}
export function releaseRequiredLabels(name: string): readonly string[] {
  if (name.startsWith('Mac exhaustive')) return ['macos-15'];
  if (name.startsWith('Linux exhaustive')) return ['ubuntu-latest'];
  if (name.startsWith('Native macOS broker') || name.includes('macos, shared')) return ['macos-latest'];
  if (name.startsWith('Windows service')) return ['windows-2022'];
  if (name.includes('windows, portability')) return ['windows-latest'];
  return ['ubuntu-latest'];
}
async function jobsFor(reader: ReleasePublicReader, base: string, id: number, attempt: number, signal?: AbortSignal): Promise<Record<string, unknown>[]> {
  const jobs: Record<string, unknown>[] = []; let expected: number | undefined;
  for (let page = 1; page <= 10; page++) {
    const raw = object(await reader.github(`${base}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100&page=${page}`, signal));
    const count = raw['total_count'];
    if (!Number.isSafeInteger(count) || Number(count) < 1 || Number(count) > 1000 || !Array.isArray(raw['jobs'])) throw new Error('Invalid job enumeration');
    if (expected === undefined) expected = Number(count); else equal(count, expected, 'job inventory');
    jobs.push(...raw['jobs'].map(object));
    if (jobs.length === expected) return jobs;
    if (jobs.length > expected || raw['jobs'].length !== 100) throw new Error('Incomplete job enumeration');
  }
  throw new Error('Job enumeration limit exceeded');
}
/** The exact candidate workflow distinguishes historical full matrices from the
 * later site lane and merge gate. Neither replaces the 15 authority gates. */
type CiAncillaryTopology = 'historical' | 'site' | 'gate' | 'gate-docs' | 'gate-fast' | 'gate-complete' | 'gate-complete-combined' | 'gate-complete-combined-scan' | 'documentation-gate' | 'frontend-gate';
const isCompleteTopology = (topology: CiAncillaryTopology): boolean => topology === 'gate-complete' || topology === 'gate-complete-combined' || topology === 'gate-complete-combined-scan';
const isCombinedTopology = (topology: CiAncillaryTopology): boolean => topology === 'gate-complete-combined' || topology === 'gate-complete-combined-scan';
// Reviewed complete decision bodies, not executable lookalikes containing guard strings.
// Legacy body: protected b5a6 CI. Documentation body/job: reviewed da4db0 CI patch.
// These bind parsed original-CI bytes fetched at sourceSha, never the local checkout.
const CI_GATE_DECISION_DIGESTS = Object.freeze({
  gate: '94cf9fa3f19024bc12d971256f5e192f6961c85dfa16b57fd9da0d1901afe507',
  'documentation-gate': '1cae78c15b4e4528efe7df3efa7ceff610121a4baa27cd2f6b827af6f4778e19',
  'frontend-gate': '3b39569528b8c70137732eb9f32f65f3c6f5c0f23ce3fdc3ff6bf685aa32e12b',
});
const DOCUMENTATION_JOB_DIGEST = '0ea1ea105f7da070d0df4e0974213f6043496c9cf0df6033a733168437f569c0';
// Complete reviewed faaa10 frontend topology, including conditional parser install.
const FRONTEND_CLASSIFIER_DIGEST = 'fb04339d6f10683afffff4d0679f707ced7b17a2f066cb46008f2c58495941d1';
const FRONTEND_JOB_DIGEST = '6a174eada446929143ad43c69290321cc62333d739d313d460a938bd458f0261';
const FRONTEND_GATE_JOB_DIGEST = '8c477174fb3c694aa5e3ea4e7f8cf0480a561ff7d9cfb274ef4a85b40731dca5';
const hasDocumentationTopology = (topology: CiAncillaryTopology): boolean => ['documentation-gate', 'frontend-gate'].includes(topology);
const classifierStepName = (topology: CiAncillaryTopology): string => hasDocumentationTopology(topology)
  ? 'Classify exact reviewed PR lane' : 'Classify exact ecosystem-only PR';
async function sourceCiAncillaryJobs(base: string, sourceSha: string, reader: ReleasePublicReader, pin: { workflowSha?: string }, signal?: AbortSignal): Promise<CiAncillaryTopology> {
  const path = '.github/workflows/ci.yml';
  const file = object(await reader.github(`${base}/contents/${path}?ref=${sourceSha}`, signal));
  equal(file['type'], 'file', 'CI workflow type'); equal(file['path'], path, 'CI workflow path');
  const blobSha = hash(file['sha']);
  if (!Number.isSafeInteger(file['size']) || Number(file['size']) < 1 || Number(file['size']) > MAX_PACKAGE) throw new Error('Bounded source CI workflow unavailable');
  const bytes = decodeSourceBlob(file, blobSha, Number(file['size']), 'CI workflow');
  const document = parseDocument(new TextDecoder('utf-8', { fatal: true }).decode(bytes), { uniqueKeys: true, prettyErrors: false });
  if (document.errors.length > 0 || document.warnings.length > 0) throw new Error('Invalid source CI workflow');
  const workflow = object(document.toJS({ maxAliasCount: 100 }) as unknown);
  equal(workflow['name'], 'CI', 'CI workflow name');
  const jobs = object(workflow['jobs']);
  // These reviewed source revisions retain the separate fast desktop producer.
  // Only their exact original bytes are recognized; an edited workflow cannot inherit the
  // admission. Runtime verification below still requires all fifteen complete
  // roles and their successful steps, never the fast producer's green summary.
  if (COMPLETE_CI_WORKFLOW_SHA256.has(createHash('sha256').update(bytes).digest('hex'))) return 'gate-complete';
  const workflowSha = createHash('sha256').update(bytes).digest('hex');
  pin.workflowSha = workflowSha;
  if (COMBINED_COMPLETE_CI_WORKFLOW_SCAN_SHA256.has(workflowSha)) return 'gate-complete-combined-scan';
  if (COMBINED_COMPLETE_CI_WORKFLOW_SHA256.has(workflowSha)) return 'gate-complete-combined';
  const hasClassifier = Object.hasOwn(jobs, 'classify'); const hasSite = Object.hasOwn(jobs, 'site');
  const hasGate = Object.hasOwn(jobs, 'merge-gate');
  const hasDocumentation = Object.hasOwn(jobs, 'documentation');
  const hasFrontend = Object.hasOwn(jobs, 'frontend');
  if (!hasClassifier && !hasSite && !hasGate && !hasDocumentation && !hasFrontend) return 'historical';
  if (!hasClassifier || !hasSite) throw new Error('Incomplete source CI site topology');
  if (hasDocumentation && !hasGate) throw new Error('Incomplete source documentation gate topology');
  if (hasFrontend && (!hasGate || !hasDocumentation)) throw new Error('Incomplete source frontend gate topology');
  const topology = hasFrontend ? 'frontend-gate' : hasDocumentation ? 'documentation-gate' : hasGate ? 'gate' : 'site';
  const classifier = object(jobs['classify']); const site = object(jobs['site']); const full = object(jobs['ci']);
  equal(classifier['name'], 'Classify PR site lane', 'classifier source name');
  equal(classifier['runs-on'], 'ubuntu-latest', 'classifier source runner');
  equal(site['name'], 'Site PR (ecosystem)', 'site source name'); equal(site['runs-on'], 'ubuntu-latest', 'site source runner');
  // Seconds-fast topology (Oct 28 2026): full lanes skip PR and merge-queue runs
  // and qualify on the daily, dispatch or reusable run instead.
  const fast = site['if'] === `needs.classify.outputs.lane == 'site'${FAST_SUFFIX}`;
  const suffix = fast ? FAST_SUFFIX : '';
  equal(site['needs'], 'classify', 'site source dependency'); equal(site['if'], `needs.classify.outputs.lane == 'site'${suffix}`, 'site source condition');
  equal(full['needs'], 'classify', 'full source dependency'); equal(full['if'], `needs.classify.outputs.lane == 'full'${suffix}`, 'full source condition');
  if (!Array.isArray(classifier['steps'])) throw new Error('Classifier source steps unavailable');
  for (const [name, command] of [['Bind candidate source', 'node .github/scripts/ci-source-binding.mjs'],
    [classifierStepName(topology), 'node .github/scripts/ci-site-lane.mjs']]) {
    const matches = classifier['steps'].map(object).filter((step) => step['name'] === name);
    if (matches.length !== 1) throw new Error('Classifier source step missing or ambiguous');
    equal(matches[0]!['run'], command, 'classifier source command');
  }
  const classifierNames = classifier['steps'].map(object).map(step => step['name']);
  if (classifierNames.includes(classifierStepName(hasDocumentation ? 'gate' : 'documentation-gate'))) {
    throw new Error('Mixed source classifier generations');
  }
  if (hasDocumentation) {
    equal(createHash('sha256').update(canonicalJson(object(jobs['documentation']))).digest('hex'),
      DOCUMENTATION_JOB_DIGEST, 'reviewed documentation source job');
  }
  if (hasFrontend) {
    equal(createHash('sha256').update(canonicalJson(classifier)).digest('hex'), FRONTEND_CLASSIFIER_DIGEST, 'reviewed frontend source classifier');
    equal(createHash('sha256').update(canonicalJson(object(jobs['frontend']))).digest('hex'), FRONTEND_JOB_DIGEST, 'reviewed frontend source job');
    equal(createHash('sha256').update(canonicalJson(object(jobs['merge-gate']))).digest('hex'), FRONTEND_GATE_JOB_DIGEST, 'reviewed frontend source gate');
  }
  if (!hasGate) return 'site';
  const gate = object(jobs['merge-gate']);
  equal(gate['name'], 'Merge Gate', 'merge gate source name');
  equal(gate['runs-on'], 'ubuntu-latest', 'merge gate source runner');
  equal(gate['if'], '${{ always() }}', 'merge gate source condition');
  // A docs lane (docs-only PRs) adds one Ubuntu job that a release run skips.
  const hasDocs = Object.hasOwn(jobs, 'docs');
  if (hasDocs) {
    const docs = object(jobs['docs']);
    equal(docs['name'], 'Docs PR (docs-only)', 'docs source name'); equal(docs['runs-on'], 'ubuntu-latest', 'docs source runner');
    equal(docs['needs'], 'classify', 'docs source dependency'); equal(docs['if'], `needs.classify.outputs.lane == 'docs'${suffix}`, 'docs source condition');
  }
  if (fast) {
    if (!hasDocs || !Object.hasOwn(jobs, 'secret-shape') || !Object.hasOwn(jobs, 'quick')) throw new Error('Incomplete source fast gate topology');
    const scan = object(jobs['secret-shape']);
    equal(scan['name'], 'Secret-shape scan', 'secret-shape source name');
    if (Object.hasOwn(scan, 'if') || Object.hasOwn(scan, 'needs')) throw new Error('Conditional source secret-shape scan');
  }
  const required = fast ? ['secret-shape', 'classify', 'quick', 'site', 'docs', 'ci', 'windows-service-authority'] :
    ['classify', 'site', ...(hasDocs ? ['docs'] : []), ...(hasDocumentation ? ['documentation'] : []), ...(hasFrontend ? ['frontend'] : []),
      'ci', 'ci-shared-macos', 'mac-general', 'mac-isolated', 'native-macos-broker-foundation', 'windows-service-authority'];
  if (!Array.isArray(gate['needs']) || JSON.stringify(gate['needs']) !== JSON.stringify(required)) throw new Error('Incomplete source merge gate dependencies');
  if (!Array.isArray(gate['steps']) || gate['steps'].length !== 1) throw new Error('Unexpected source merge gate steps');
  const step = object(gate['steps'][0]);
  equal(step['name'], 'Require selected CI lane', 'merge gate source step');
  equal(object(step['env'])['GATE_NEEDS'], '${{ toJSON(needs) }}', 'merge gate source input');
  if (typeof step['run'] !== 'string') throw new Error('Incomplete source merge gate decision');
  if (hasDocumentation || hasFrontend || (!hasDocs && !fast)) {
    const expected = CI_GATE_DECISION_DIGESTS[hasFrontend ? 'frontend-gate' : hasDocumentation ? 'documentation-gate' : 'gate'];
    if (createHash('sha256').update(step['run']).digest('hex') !== expected) throw new Error('Incomplete source merge gate decision');
  } else {
    const selection = "const selected = lane === 'full' ? full : [lane];";
    if (!step['run'].includes(selection) ||
        !step['run'].includes("if (outcome(name) !== 'success')") || !step['run'].includes("if (outcome(name) !== 'skipped')")) {
      throw new Error('Incomplete source merge gate decision');
    }
  }
  return hasFrontend ? 'frontend-gate' : hasDocumentation ? 'documentation-gate' : fast ? 'gate-fast' : hasDocs ? 'gate-docs' : 'gate';
}

// Exact reviewed source bytes: legacy topology and bounded outer envelopes for
// the same complete roles. Per-test bounds and required coverage are unchanged.
const COMPLETE_CI_WORKFLOW_SHA256 = new Set([
  '94ba87387e1f97e1b1e22a01f152b0b580b3476e45206909e2abca6a23c14a44',
  'ed6a2ba96a8c6a46e5aa216509212d5f829b0cee491cf6bab73e339e3fd2e390',
  '5d88a822dabe4b188e44683991cd921623470c0fa0e20fb96df883cb4f173444',
  '95714a1fd967c9a5b072761c1aff68ec9ea3792ac5e7058a62e0cde2a18bbd21',
  'ce859f45ba3f0dc32eb307bfb7e7f77dc664eaecb99273e53820d875b892dffc',
]);
const COMPLETE_SKIPPED_JOBS = Object.freeze(['Prepare unsigned desktop release', 'Desktop release smoke', 'Daily fixup queue']);
// One reviewed same-runner producer replaces the two separate fast jobs. The
// exhaustive role set remains unchanged; fast execution cannot qualify here.
const COMBINED_COMPLETE_CI_WORKFLOW_SHA256 = new Set([
  '846f957410fcaf44b5002833fd21e59dacbf6972ccc7603b2898e7dcd2d78692',
  // Reviewed current workflow. Its site, docs and full lanes also exclude
  // release_gate, and the merge gate needs release-build. Exact bytes only:
  // the structural fast suffix still refuses every other revision.
  'c7f63536c65c2edf637a96e4ffc2d8594397d50346c96502a7e390eb6f064b08',
  // Same reviewed topology after #4592 keyed release-gate dispatch concurrency
  // on the tag (the source of v3.30.31), then after #4677 moved the release
  // build into an isolated tree. Earlier releases above still verify.
  'c2a41bf98e08fcdadba1dd4eb54547214cefc3555ceaec04def355a37989d02c',
  'a0aaa485a663c5ef4ed3d713e8adb8368fcd366ed01b35f8bcbb3d9fa8b23b2f',
]);
// The same combined topology after the diff secret scan joined Merge Gate
// (#1128): the scan runs on every event, so a skipped or failed scan can
// never qualify a release. Exact bytes only.
const COMBINED_COMPLETE_CI_WORKFLOW_SCAN_SHA256 = new Set([
  '071527b2a95fc6845d93dd2088e22e83e977eb006b99ccf8650a65e9a379f4cc',
  // Same combined scan topology after the half-hour release cron was removed
  // and Quick's Core no-emit type check was limited to master pushes.
  // Exact bytes only. A skipped or failed secret scan still cannot qualify.
  '963bdf97974d8bc707049bb5b7eb4f0c30e9f91b297830398b2393df0c8a0ccb',
  // Reviewed ci.yml of v4.0.0 (ab8a926c). Same merge-gate, secret-shape and secret-scan
  // needs and conditions as the entry above; exact bytes only.
  'e3a91a3b32ba49bfbd2019aad65c9b63ba3450c0f732f38547575b176ae2e258',
  // master ci.yml after #13870 and #13877 (strict merge queue ref, macOS and
  // Windows jobs off pull_request and merge_group). Exact bytes only.
  '65edce70f9760c9a94de39d5603ab00de3b7d162567421974cfb62a049400116',
  // master ci.yml after #13888 (Windows release-PR full shards get the 30s vitest timeout). Exact bytes only.
  '40070937c2b2fed4d88c48db1cd58605b2c19933f539d5748db2fc57c435eb93',
  // master ci.yml after #13904 (autorevert gains issues: write for its flag issue),
  // #13913 (scheduled native Windows/macOS fast shards), #13914 (secret-shape
  // scans binary-flagged diffs with --text) and the Ubuntu authority 2/3 and 3/3
  // 40-minute outer limit. Merge Gate jobs, needs and top-level permissions match
  // the entry above; secret-shape only widens what it scans. Exact bytes only;
  // needs Security review.
  '5684422cae739f35ec171c3c2f43c06379dd4fe7106de4f1127ab126ec193761',
  // master ci.yml as of 2026-12-15 (after #14094 and later merges). Exact bytes only.
  '9590f0f18fd19da1ffa835a06595f37da1f124b4797cf2bec5c03a967c61b822',
  // master ci.yml after #14120 and #14133 (CI fast-path caching and typecheck
  // changes). Merge Gate, secret-shape, secret-scan, triggers and the job list
  // match the entry above. Exact bytes only.
  '8cb8b1acd41cb3d92c3019f64c6d775c29a788a4a50bd53063d166f8e18083b9',
  // master ci.yml after #14212 (install-smoke published-release step only on
  // schedule and workflow_dispatch). Merge Gate, secret-shape, secret-scan and
  // the job list match the entry above. Exact bytes only.
  'e12fdb115b80f29b92f5654d5e872f3f7118e4c65c0def4ffd9c22a2fc0392f2',
  // master ci.yml after #14226 (classify steps gated to pull_request and
  // merge_group, Mac rotation gated to schedule and workflow_dispatch). Merge
  // Gate, secret-shape, secret-scan and the job list match the entry above.
  // Exact bytes only.
  '4d9602a42997793e4ff2cb6e2bcc9592e1fcdde75c568708cce9dd124edb442f',
  // master ci.yml after the full-dispatch supersede change (a newer plain
  // workflow_dispatch full suite on master shares ci-full-dispatch-master and
  // cancels the older one). Merge Gate, secret-shape, secret-scan and the job
  // list match the entry above. Exact bytes only.
  'df4313e1d2000ee0916de27b2ba789ccda499ff6509aaccbf8f7f9e9abe39beb',
  // master ci.yml after the FULL-2H change (an added full-suite cron about every
  // two hours; scheduled full runs join ci-full-dispatch-master). Reviewed: only
  // the schedule list, the concurrency group and the full-lane schedule guards
  // change. Merge Gate, secret-shape, secret-scan and the job list match the
  // entry above. Exact bytes only.
  '19ef2f5ee3991265711ed4e810c6706f38c1e99d5a04f16c136d634f480c5bdd',
  // master ci.yml after the Mac isolated split (the complete Mac isolated set
  // runs as two shards, "Mac exhaustive (isolated shard N/2)", and the
  // "Mac exhaustive (isolated)" job combines their qualification lanes).
  // Reviewed: Merge Gate, secret-shape, secret-scan, triggers, top-level
  // permissions and every other job are unchanged; the aggregator gains
  // actions: read to download the shard artifacts. Exact bytes only.
  '7a48de8d9469e06d857a50e945a3172be097afbc2dae677c1e05a0bab2d9df8a',
  // master ci.yml after the Merge Gate OS-gate schedule fix (Merge Gate treats
  // schedule 41 5 * * * alongside 17 11 * * * as OS-gate owned on schedule
  // events only, still requiring secret-shape, secret-scan, classify and all
  // excluded full/fast jobs skipped). Reviewed: secret-shape, secret-scan,
  // triggers, permissions, release/full/PR Merge Gate paths and the job list
  // are unchanged. Exact bytes only.
  'e459469702b6601dff88f289daaacae1a490e091c0a028d6f7e3eb338e281865',
  // Isolated combiner rerun fix (MAS-31): the combiner downloads shard lanes
  // from any attempt and combines each shard's newest attempt, so a
  // failed-jobs rerun finds lanes uploaded by an earlier attempt. Jobs unchanged.
  'eb9adef964d7e4c0856ad44fe67d9f59e0c1c66366829594866a78c76e3c7309',
  // Mac general cap raised from 2 to 4 with one FIFO pool per shard (MAS-31). Jobs unchanged.
  '2b05cb8d347242b3b4c07010cc1e6f89af7863eb460ac65c233bac19c1094c4a',
  // Scheduled full runs no longer cancel an in-progress dispatched full run (MAS-31). Jobs unchanged.
  '798b58666503a0ea6cfe6841cca7dcd447c715630cb90227a5dbdaed7995ce4b',
  // Linux exhaustive split (Mason, Dec 16 2026): twelve "Linux exhaustive (N/12)"
  // ubuntu-latest jobs qualify the complete general inventory and Mac exhaustive
  // runs only the macOS-specific files. Merge Gate, secret-shape, secret-scan,
  // triggers and permissions are unchanged. Exact bytes only.
  '148fc9cc58bdc0f00b710ec6815d9fc45e134ff77ad3b5abba8310df524249ef',
  // Release-please provenance reads the queued PR head in merge_group runs. Jobs unchanged from the Linux split.
  '515956e2e0b0090d69381c8efcb3c87f831f8604afd325de50e3153cc82997a5',
  // Isolated POSIX split (Dec 16 2026): the isolated shard matrix gains a third
  // lane, "Linux exhaustive (isolated POSIX)" on ubuntu-latest, holding the three
  // isolated suites with no macOS dependency; the two Mac shards rebalance the
  // eleven macOS cases and the combiner requires all three lanes. Merge Gate,
  // secret-shape, secret-scan, triggers and permissions are unchanged. Exact bytes only.
  '2a5684989e66d674ad47e1f4794d1cd6a13e91d8b8c338f393e55e9a31173c37',
  // Incremental test-shard builds (Dec 16 2026): Linux/Mac exhaustive and Mac
  // isolated shards restore the latest prior dist + tsc build info, prune
  // outputs of deleted sources and compile incrementally; the exact-key build
  // cache keeps only clean builds. Jobs unchanged. Exact bytes only.
  'ee50f9bfebf6cc9ecf26317c1417f38c2f198d5957b44df23ac138e4d270603d',
  // Shared-queue incremental build (Dec 16 2026): ci-shared-macos restores the
  // latest macOS dist + tsc build info on a dist miss; job inventory unchanged.
  'b4704f40f9d3bd798c30433ff7dec083cfadc7755061731866886239fcee2df1',
  // FULL-2H cron drops the 10:17 UTC hour that ran back-to-back with 09:17 (MAS-50). Jobs unchanged.
  '06e7e4d37f7a4ef005495cbf7ce6beafa48dd7a648612fe985209edd0ed1175e',
  // PR and merge-queue install smoke (linux) restores the latest master tsc
  // build info and dist, prunes it and compiles incrementally; scheduled and
  // dispatched smokes stay cold. Jobs unchanged. Exact bytes only.
  'b0b8df3fd260c0d9715e64f0d8d6791e5c5aeccfe8500baac2623c86af6d7f6e',
  // Fast gate prefetches the head's blobs into an object alternate (two new
  // steps in fast-gate only). Jobs unchanged. Exact bytes only.
  '68797f6b2c956e2e291789fcf29a8adcff2f1fca59a57ecb6006d1ed08e215e6',
]);
const ISOLATED_SPLIT_CI_JOB_INVENTORY = Object.freeze([
  'Secret-shape scan', 'Quick typecheck', 'Check generated files', 'Check authority drift (hermetic)',
  'Fast gate (typecheck + affected tests)', 'Classify PR site lane',
  'Fast gate (windows 1/2)', 'Fast gate (windows 2/2)', 'Fast gate (windows 3/4)', 'Fast gate (windows 4/4)', 'Fast gate (macos)',
  'install smoke (linux)', 'install smoke (windows)', 'install smoke (macos)', 'Gate (linux)', 'Gate (windows)', 'Gate (macos)',
  'Site PR (ecosystem)', 'Docs PR (docs-only)', ...LEGACY_RELEASE_CI_JOBS,
  'Mac exhaustive (isolated shard 1/2)', 'Mac exhaustive (isolated shard 2/2)',
  'Secret scan (diff)', 'Security Gate', 'Merge Gate', 'Master full qualification', 'Daily fixup queue', 'Desktop release smoke',
  'Release suites (build + signing path)', 'Dispatch Auto-tag for green release-gate SHA', 'Auto-revert red master', 'Auto-revert selftest',
]);
// Exact run job inventory per pinned ci.yml revision. A pin listed here replaces the
// derived inventory with every job name the full run reports, matrix lanes expanded;
// pins absent from this map keep their derived inventory unchanged. Exact names only.
export const CI_JOB_INVENTORY_BY_WORKFLOW_SHA256: ReadonlyMap<string, readonly string[]> = new Map([
  ['e3a91a3b32ba49bfbd2019aad65c9b63ba3450c0f732f38547575b176ae2e258', Object.freeze([
    'Secret-shape scan', 'Quick typecheck', 'Check generated files', 'Check authority drift (hermetic)',
    'Fast gate (typecheck + affected tests)', 'Classify PR site lane',
    'Fast gate (windows 1/2)', 'Fast gate (windows 2/2)', 'Fast gate (windows 3/4)', 'Fast gate (windows 4/4)', 'Fast gate (macos)',
    'install smoke (linux)', 'install smoke (windows)', 'install smoke (macos)', 'Gate (linux)', 'Gate (windows)', 'Gate (macos)',
    'Site PR (ecosystem)', 'Docs PR (docs-only)', ...LEGACY_RELEASE_CI_JOBS,
    'Secret scan (diff)', 'Security Gate', 'Merge Gate', 'Master full qualification', 'Daily fixup queue', 'Desktop release smoke',
    'Release suites (build + signing path)', 'Dispatch Auto-tag for green release-gate SHA', 'Auto-revert red master', 'Auto-revert selftest',
  ])],
  // Mac isolated split (ci.yml 7a48de8d) and subsequent Merge Gate OS-gate
  // schedule fix (ci.yml e4594697): a full run reports every workflow job,
  // including skipped ones, so its inventory is the previous full-run inventory
  // plus the two isolated shard jobs. Exact names only.
  ['7a48de8d9469e06d857a50e945a3172be097afbc2dae677c1e05a0bab2d9df8a', ISOLATED_SPLIT_CI_JOB_INVENTORY],
  ['e459469702b6601dff88f289daaacae1a490e091c0a028d6f7e3eb338e281865', ISOLATED_SPLIT_CI_JOB_INVENTORY],
  ['eb9adef964d7e4c0856ad44fe67d9f59e0c1c66366829594866a78c76e3c7309', ISOLATED_SPLIT_CI_JOB_INVENTORY],
  ['2b05cb8d347242b3b4c07010cc1e6f89af7863eb460ac65c233bac19c1094c4a', ISOLATED_SPLIT_CI_JOB_INVENTORY],
  ['798b58666503a0ea6cfe6841cca7dcd447c715630cb90227a5dbdaed7995ce4b', ISOLATED_SPLIT_CI_JOB_INVENTORY],
  ['148fc9cc58bdc0f00b710ec6815d9fc45e134ff77ad3b5abba8310df524249ef', Object.freeze([...ISOLATED_SPLIT_CI_JOB_INVENTORY,
    ...Array.from({ length: LINUX_EXHAUSTIVE_SHARDS }, (_, index) => `Linux exhaustive (${index + 1}/${LINUX_EXHAUSTIVE_SHARDS})`)])],
  ['515956e2e0b0090d69381c8efcb3c87f831f8604afd325de50e3153cc82997a5', Object.freeze([...ISOLATED_SPLIT_CI_JOB_INVENTORY,
    ...Array.from({ length: LINUX_EXHAUSTIVE_SHARDS }, (_, index) => `Linux exhaustive (${index + 1}/${LINUX_EXHAUSTIVE_SHARDS})`)])],
  ['2a5684989e66d674ad47e1f4794d1cd6a13e91d8b8c338f393e55e9a31173c37', Object.freeze([...ISOLATED_SPLIT_CI_JOB_INVENTORY,
    ...Array.from({ length: LINUX_EXHAUSTIVE_SHARDS }, (_, index) => `Linux exhaustive (${index + 1}/${LINUX_EXHAUSTIVE_SHARDS})`),
    'Linux exhaustive (isolated POSIX)'])],
  ['ee50f9bfebf6cc9ecf26317c1417f38c2f198d5957b44df23ac138e4d270603d', Object.freeze([...ISOLATED_SPLIT_CI_JOB_INVENTORY,
    ...Array.from({ length: LINUX_EXHAUSTIVE_SHARDS }, (_, index) => `Linux exhaustive (${index + 1}/${LINUX_EXHAUSTIVE_SHARDS})`),
    'Linux exhaustive (isolated POSIX)'])],
  ['b4704f40f9d3bd798c30433ff7dec083cfadc7755061731866886239fcee2df1', Object.freeze([...ISOLATED_SPLIT_CI_JOB_INVENTORY,
    ...Array.from({ length: LINUX_EXHAUSTIVE_SHARDS }, (_, index) => `Linux exhaustive (${index + 1}/${LINUX_EXHAUSTIVE_SHARDS})`),
    'Linux exhaustive (isolated POSIX)'])],
  ['06e7e4d37f7a4ef005495cbf7ce6beafa48dd7a648612fe985209edd0ed1175e', Object.freeze([...ISOLATED_SPLIT_CI_JOB_INVENTORY,
    ...Array.from({ length: LINUX_EXHAUSTIVE_SHARDS }, (_, index) => `Linux exhaustive (${index + 1}/${LINUX_EXHAUSTIVE_SHARDS})`),
    'Linux exhaustive (isolated POSIX)'])],
  ['b0b8df3fd260c0d9715e64f0d8d6791e5c5aeccfe8500baac2623c86af6d7f6e', Object.freeze([...ISOLATED_SPLIT_CI_JOB_INVENTORY,
    ...Array.from({ length: LINUX_EXHAUSTIVE_SHARDS }, (_, index) => `Linux exhaustive (${index + 1}/${LINUX_EXHAUSTIVE_SHARDS})`),
    'Linux exhaustive (isolated POSIX)'])],
  ['68797f6b2c956e2e291789fcf29a8adcff2f1fca59a57ecb6006d1ed08e215e6', Object.freeze([...ISOLATED_SPLIT_CI_JOB_INVENTORY,
    ...Array.from({ length: LINUX_EXHAUSTIVE_SHARDS }, (_, index) => `Linux exhaustive (${index + 1}/${LINUX_EXHAUSTIVE_SHARDS})`),
    'Linux exhaustive (isolated POSIX)'])],
]);
const completeSkippedJobs = (topology: CiAncillaryTopology): readonly string[] => isCombinedTopology(topology)
  ? COMPLETE_SKIPPED_JOBS.filter(name => name !== 'Prepare unsigned desktop release') : COMPLETE_SKIPPED_JOBS;
const FAST_SUFFIX = " && github.event_name != 'pull_request' && github.event_name != 'merge_group'";
const FAST_JOBS = Object.freeze(['Secret-shape scan', 'Quick typecheck', 'Daily fixup queue']);

function verifyCiAncillaryJobs(jobs: Record<string, unknown>[], id: number, sourceSha: string, topology: CiAncillaryTopology): void {
  if (topology === 'gate-fast' || isCompleteTopology(topology)) {
    for (const [name, conclusion] of [['Secret-shape scan', 'success'], ['Quick typecheck', 'skipped']]) {
      const matches = jobs.filter((job) => job['name'] === name);
      if (matches.length !== 1) throw new Error('Fast gate qualification job missing or ambiguous');
      equal(matches[0]!['run_id'], id, 'fast gate job run'); equal(matches[0]!['head_sha'], sourceSha, 'fast gate job candidate');
      equal(matches[0]!['conclusion'], conclusion, 'fast gate job outcome');
    }
  }
  if (isCompleteTopology(topology)) {
    const scan = jobs.find(job => job['name'] === 'Secret-shape scan')!;
    equal(scan['status'], 'completed', 'secret-shape job status');
    if (!Array.isArray(scan['labels']) || scan['labels'].includes('self-hosted') || !scan['labels'].includes('ubuntu-latest')) throw new Error('Unexpected secret-shape runner');
    if (!Array.isArray(scan['steps']) || scan['steps'].some(step => object(step)['status'] !== 'completed' || !['success', 'skipped'].includes(String(object(step)['conclusion'])))) throw new Error('Secret-shape steps incomplete');
    const steps = scan['steps'].map(object).filter(step => step['name'] === 'Scan candidate diff (fail closed)');
    if (steps.length !== 1 || steps[0]!['conclusion'] !== 'success') throw new Error('Required secret-shape step missing or skipped');
    if (topology === 'gate-complete-combined-scan') {
      const diffScans = jobs.filter(job => job['name'] === 'Secret scan (diff)');
      if (diffScans.length !== 1) throw new Error('Secret scan job missing or ambiguous');
      const diffScan = diffScans[0]!;
      equal(diffScan['run_id'], id, 'secret scan run'); equal(diffScan['head_sha'], sourceSha, 'secret scan candidate');
      equal(diffScan['status'], 'completed', 'secret scan status'); equal(diffScan['conclusion'], 'success', 'secret scan outcome');
      if (!Array.isArray(diffScan['labels']) || diffScan['labels'].includes('self-hosted') || !diffScan['labels'].includes('ubuntu-latest')) throw new Error('Unexpected secret scan runner');
      if (!Array.isArray(diffScan['steps']) || diffScan['steps'].some(step => object(step)['status'] !== 'completed' || !['success', 'skipped'].includes(String(object(step)['conclusion'])))) throw new Error('Secret scan steps incomplete');
      const scanSteps = diffScan['steps'].map(object).filter(step => step['name'] === 'Scan the commits this event adds');
      if (scanSteps.length !== 1 || scanSteps[0]!['status'] !== 'completed' || scanSteps[0]!['conclusion'] !== 'success') throw new Error('Required secret scan step missing or skipped');
    }
    for (const name of ['Quick typecheck', ...completeSkippedJobs(topology)]) {
      const matches = jobs.filter(job => job['name'] === name);
      if (matches.length !== 1) throw new Error('Excluded complete qualification job missing or ambiguous');
      const job = matches[0]!;
      equal(job['run_id'], id, 'excluded job run'); equal(job['head_sha'], sourceSha, 'excluded job candidate');
      equal(job['status'], 'completed', 'excluded job status'); equal(job['conclusion'], 'skipped', 'excluded job outcome');
      if (!Array.isArray(job['steps']) || job['steps'].length !== 0) throw new Error('Excluded complete qualification job executed');
    }
  }
  for (const name of ['Classify PR site lane', 'Site PR (ecosystem)',
    ...(topology === 'gate-docs' || topology === 'gate-fast' || isCompleteTopology(topology) ? ['Docs PR (docs-only)'] : []),
    ...(hasDocumentationTopology(topology) ? ['Documentation PR (reviewed prose)'] : []),
    ...(topology === 'frontend-gate' ? ['Frontend PR (reviewed presentation)'] : [])]) {
    const matches = jobs.filter((job) => job['name'] === name);
    if (matches.length !== 1) throw new Error('Ancillary qualification job missing or ambiguous');
    const job = matches[0]!;
    equal(job['run_id'], id, 'ancillary job run'); equal(job['head_sha'], sourceSha, 'ancillary job candidate');
    equal(job['status'], 'completed', 'ancillary job status');
    if (!Array.isArray(job['labels']) || job['labels'].includes('self-hosted') || !job['labels'].includes('ubuntu-latest')) throw new Error('Unexpected ancillary qualification runner');
    if (!Array.isArray(job['steps'])) throw new Error('Ancillary qualification steps unavailable');
    if (name !== 'Classify PR site lane') {
      // A public full release must qualify every authority gate, not the site lane.
      equal(job['conclusion'], 'skipped', 'PR-only qualification outcome'); equal(job['steps'].length, 0, 'PR-only skipped steps');
    } else {
      equal(job['conclusion'], 'success', 'classifier qualification outcome');
      if (job['steps'].some((step) => !['success', 'skipped'].includes(String(object(step)['conclusion'])) || object(step)['status'] !== 'completed')) throw new Error('Classifier qualification steps incomplete');
      for (const stepName of ['Bind candidate source', classifierStepName(topology),
        ...(topology === 'frontend-gate' ? ['Checkout', 'Detect reviewed frontend dependency candidate'] : [])]) {
        const steps = job['steps'].map(object).filter((step) => step['name'] === stepName);
        if (steps.length !== 1 || steps[0]!['status'] !== 'completed' || steps[0]!['conclusion'] !== 'success') throw new Error('Required classifier step missing or skipped');
      }
      if (topology === 'frontend-gate') {
        for (const stepName of ['Node for frontend classification', 'Install frontend classifier parser dependencies']) {
          const steps = job['steps'].map(object).filter(step => step['name'] === stepName);
          if (steps.length !== 1 || steps[0]!['status'] !== 'completed' || steps[0]!['conclusion'] !== 'skipped') throw new Error('Frontend-only classifier dependency ran in full qualification');
        }
      }
    }
  }
  if (topology !== 'site') {
    const matches = jobs.filter((job) => job['name'] === 'Merge Gate');
    if (matches.length !== 1) throw new Error('Merge gate job missing or ambiguous');
    const job = matches[0]!;
    equal(job['run_id'], id, 'merge gate run'); equal(job['head_sha'], sourceSha, 'merge gate candidate');
    equal(job['status'], 'completed', 'merge gate status'); equal(job['conclusion'], 'success', 'merge gate outcome');
    if (!Array.isArray(job['labels']) || job['labels'].includes('self-hosted') || !job['labels'].includes('ubuntu-latest')) throw new Error('Unexpected merge gate runner');
    if (!Array.isArray(job['steps']) || job['steps'].some((step) => !['success', 'skipped'].includes(String(object(step)['conclusion'])) || object(step)['status'] !== 'completed')) throw new Error('Merge gate steps incomplete');
    const steps = job['steps'].map(object).filter((step) => step['name'] === 'Require selected CI lane');
    if (steps.length !== 1 || steps[0]!['status'] !== 'completed' || steps[0]!['conclusion'] !== 'success') throw new Error('Required merge gate step missing or skipped');
  }
}

/** Newest run of the exact candidate that executed the full authority roles. Release-gate and
 * fast-lane runs skip those roles, so they are excluded by the roles themselves, never by a job
 * count. Without a full run this fails closed; it never falls back to the newest run. */
async function selectFullCiRun(reader: ReleasePublicReader, base: string, ordered: Record<string, unknown>[], sourceSha: string,
  workflowSha: string | undefined, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const roles = new Set<string>(releaseCiJobsFor(workflowSha));
  for (const candidate of ordered.slice(0, 20)) {
    if (candidate['path'] !== '.github/workflows/ci.yml' || candidate['head_sha'] !== sourceSha) continue;
    const jobs = await jobsFor(reader, base, positive(candidate['id']), positive(candidate['run_attempt']), signal);
    // Matrix names that were never expanded (skipped lanes) are not role names, so they cannot mark a full run.
    const executed = jobs.some((job) => roles.has(String(job['name'])) && job['conclusion'] !== 'skipped');
    if (!executed) continue;
    if (candidate['status'] !== 'completed' || candidate['conclusion'] !== 'success') throw new ReleaseFactsError('full_ci_not_green');
    return candidate;
  }
  throw new ReleaseFactsError('no_full_ci_run');
}

async function successfulRun(reader: ReleasePublicReader, base: string, repository: string, sourceSha: string, workflow: string, signal?: AbortSignal): Promise<{ id: number; attempt: number }> {
  // Query a fixed workflow and exact candidate. A ci.yml release is qualified only by a run
  // that executed the full authority roles: release-gate and fast-lane runs of the same sha
  // (roles skipped) are excluded by that positive marker and never substitute for it.
  const listing = object(await reader.github(`${base}/actions/workflows/${workflow}/runs?head_sha=${sourceSha}&per_page=100`, signal));
  if (!Array.isArray(listing['workflow_runs']) || !Number.isSafeInteger(listing['total_count']) || Number(listing['total_count']) < 1) throw new Error('Candidate qualification unavailable');
  const runs = listing['workflow_runs'].map(object).filter((run) => run['head_sha'] === sourceSha);
  if (runs.length === 0) throw new Error('Candidate qualification missing');
  const ordered = runs.sort((a, b) => positive(b['id']) - positive(a['id']));
  let ancillary: CiAncillaryTopology = 'historical';
  const pin: { workflowSha?: string } = {};
  let selected: Record<string, unknown>;
  if (workflow === 'ci.yml') {
    // Static workflow identity first: an unreviewed ci.yml is refused before any run is read.
    try { ancillary = await sourceCiAncillaryJobs(base, sourceSha, reader, pin, signal); }
    catch { throw new ReleaseFactsError('ci_workflow_unpinned'); }
    selected = await selectFullCiRun(reader, base, ordered, sourceSha, pin.workflowSha, signal);
  } else selected = ordered[0]!;
  const id = positive(selected['id']); const attempt = positive(selected['run_attempt']);
  const run = object(await reader.github(`${base}/actions/runs/${id}/attempts/${attempt}`, signal));
  requireHubRepositoryReference(repository, run['repository']);
  equal(run['id'], id, 'run'); equal(run['run_attempt'], attempt, 'run attempt'); equal(run['head_sha'], sourceSha, 'candidate');
  equal(run['path'], `.github/workflows/${workflow}`, 'workflow'); equal(run['status'], 'completed', 'run status'); equal(run['conclusion'], 'success', 'run outcome');
  if (!['pull_request', 'push', 'workflow_dispatch'].includes(String(run['event']))) throw new Error('Unexpected qualification event');
  const jobs = await jobsFor(reader, base, id, attempt, signal);
  const names = workflow === 'ci.yml' ? releaseCiJobsFor(pin.workflowSha) : ['Dependency audit (root + Raycast)'];
  const legacyRoles = workflow === 'ci.yml' && names === LEGACY_RELEASE_CI_JOBS;
  const pinnedNames = pin.workflowSha === undefined ? undefined : CI_JOB_INVENTORY_BY_WORKFLOW_SHA256.get(pin.workflowSha);
  const allNames: readonly string[] = pinnedNames ?? (ancillary === 'historical' ? names :
    [...names, 'Classify PR site lane', 'Site PR (ecosystem)',
      ...(ancillary === 'gate-docs' || ancillary === 'gate-fast' || isCompleteTopology(ancillary) ? ['Docs PR (docs-only)'] : []),
      ...(hasDocumentationTopology(ancillary) ? ['Documentation PR (reviewed prose)'] : []),
      ...(ancillary === 'frontend-gate' ? ['Frontend PR (reviewed presentation)'] : []),
      ...(ancillary === 'gate-complete-combined-scan' ? ['Secret scan (diff)'] : []),
      ...(ancillary === 'site' ? [] : ['Merge Gate']), ...(ancillary === 'gate-fast' || isCompleteTopology(ancillary) ? FAST_JOBS : []),
      ...(isCompleteTopology(ancillary) ? completeSkippedJobs(ancillary).filter(name => name !== 'Daily fixup queue') : [])]);
  if (jobs.length !== allNames.length || new Set(jobs.map((job) => job['id'])).size !== jobs.length ||
      new Set(jobs.map((job) => job['name'])).size !== jobs.length || jobs.some((job) => !allNames.includes(String(job['name'])))) {
    throw workflow === 'ci.yml' ? new ReleaseFactsError('job_inventory_mismatch') : new Error('Unexpected qualification job inventory');
  }
  if (ancillary !== 'historical') verifyCiAncillaryJobs(jobs, id, sourceSha, ancillary);
  for (const name of names) {
    const matches = jobs.filter((job) => job['name'] === name);
    if (matches.length !== 1) throw new Error('Required qualification job missing or ambiguous');
    const job = matches[0]!;
    equal(job['run_id'], id, 'job run'); equal(job['head_sha'], sourceSha, 'job candidate');
    equal(job['status'], 'completed', 'job status'); equal(job['conclusion'], 'success', 'job outcome');
    if (!Array.isArray(job['labels']) || job['labels'].includes('self-hosted') ||
      releaseRequiredLabels(name).some((label) => !(job['labels'] as unknown[]).includes(label))) throw new Error('Unexpected qualification runner');
    if (!Array.isArray(job['steps']) || !job['steps'].some((step) => object(step)['conclusion'] === 'success') ||
      job['steps'].some((step) => !['success', 'skipped'].includes(String(object(step)['conclusion'])) || object(step)['status'] !== 'completed')) throw new Error('Qualification steps incomplete');
    for (const stepName of releaseRequiredSteps(name, legacyRoles)) {
      const matches = job['steps'].map(object).filter((step) => step['name'] === stepName);
      if (matches.length !== 1 || matches[0]!['conclusion'] !== 'success') throw new Error('Required qualification step missing or skipped');
    }
  }
  const current = object(await reader.github(`${base}/actions/runs/${id}`, signal));
  requireHubRepositoryReference(repository, current['repository']);
  equal(current['id'], id, 'current run'); equal(current['run_attempt'], attempt, 'current run attempt');
  equal(current['status'], 'completed', 'current run status'); equal(current['conclusion'], 'success', 'current run outcome');
  equal(current['head_sha'], sourceSha, 'current candidate'); equal(current['path'], `.github/workflows/${workflow}`, 'current workflow');
  return { id, attempt };
}

async function latestReleaseObservation(repository: HubRepositoryLabel, reader: ReleasePublicReader, signal?: AbortSignal): Promise<{ proposed: ProposedRelease; release: Record<string, unknown> }> {
  requireHubRepositoryMetadata(repository, await reader.github(`repos/${repository}`, signal));
  const release = object(await reader.github(`repos/${repository}/releases/latest`, signal));
  if (typeof release['tag_name'] !== 'string' || !release['tag_name'].startsWith('v')) throw new Error('Stable release version missing');
  return { proposed: parseProposedRelease({ v: 1, repository, version: release['tag_name'].slice(1) }), release };
}
export async function discoverLatestRelease(repository: HubRepositoryLabel, reader: ReleasePublicReader, signal?: AbortSignal): Promise<ProposedRelease> {
  return (await latestReleaseObservation(repository, reader, signal)).proposed;
}

export function publicWorkbenchRelease(facts: PublishedReleaseFacts): PublicWorkbenchRelease {
  parseProposedRelease({ v: facts.v, repository: facts.repository, version: facts.version });
  if (facts.repository !== 'ashlrai/phantom' || facts.packageName !== '@ashlr/phantom') throw new Error('Canonical workbench release facts required');
  hash(facts.sourceSha); iso(facts.publishedAt); iso(facts.observedAt);
  const { observedAt: _observedAt, ...stable } = facts;
  const releaseUrl = `https://github.com/ashlrai/phantom/releases/tag/v${facts.version}`;
  // Keep historical DMG preference; current signed releases publish an app archive.
  const mac = [`Phantom_${facts.version}_aarch64.dmg`, `Phantom_${facts.version}_aarch64.app.tar.gz`]
    .map(name => facts.assets.find(asset => asset.name === name && asset.bytes > 0 && /^sha256:[a-f0-9]{64}$/.test(asset.digest ?? '')))
    .find(asset => asset !== undefined);
  return { v: 1, product: 'workbench', repository: 'ashlrai/phantom', packageName: '@ashlr/phantom', version: facts.version,
    sourceSha: facts.sourceSha, publishedAt: facts.publishedAt, observedAt: facts.observedAt, releaseUrl,
    registryUrl: `https://www.npmjs.com/package/@ashlr/phantom/v/${facts.version}`,
    installCommand: `npm install -g @ashlr/phantom@${facts.version}`,
    macDownloadUrl: mac ? `https://github.com/ashlrai/phantom/releases/download/v${facts.version}/${mac.name}` : null,
    factsDigest: createHash('sha256').update(JSON.stringify(stable)).digest('hex') };
}

/** Bracket the existing full verifier so candidate bumps or a moving latest pointer cannot become public latest claims. */
export async function verifyLatestWorkbenchRelease(reader: ReleasePublicReader, nowMs: number, signal?: AbortSignal): Promise<PublicWorkbenchRelease> {
  const before = await latestReleaseObservation('ashlrai/phantom', reader, signal);
  const facts = await verifyPublishedRelease(before.proposed, reader, nowMs, signal);
  const after = await latestReleaseObservation('ashlrai/phantom', reader, signal);
  const fingerprint = (release: Record<string, unknown>): string => {
    if (release['draft'] !== false || release['prerelease'] !== false || !Array.isArray(release['assets'])) throw new Error('Latest public workbench release is incomplete');
    const assets = release['assets'].map((raw) => { const asset = object(raw); return { name: stringAssetName(asset['name']), size: asset['size'], digest: asset['digest'] ?? null, state: asset['state'], url: asset['browser_download_url'] }; }).sort((a, b) => a.name.localeCompare(b.name));
    return JSON.stringify({ id: positive(release['id']), tag: release['tag_name'], publishedAt: iso(release['published_at']), assets });
  };
  const latestAssets = Array.isArray(before.release['assets']) ? before.release['assets'].map((raw) => {
    const asset = object(raw); return { name: stringAssetName(asset['name']), bytes: positive(asset['size']), digest: asset['digest'] ?? null };
  }).sort((a, b) => a.name.localeCompare(b.name)) : null;
  if (facts.releaseId !== positive(before.release['id']) || facts.publishedAt !== iso(before.release['published_at']) ||
      JSON.stringify(latestAssets) !== JSON.stringify(facts.assets) ||
      fingerprint(before.release) !== fingerprint(after.release) || signal?.aborted) throw new Error('Latest workbench release changed during verification');
  return publicWorkbenchRelease(facts);
}
function stringAssetName(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,200}$/.test(value)) throw new Error('Invalid latest release asset name');
  return value;
}

function decodeSourceBlob(blob: Record<string, unknown>, blobSha: string, expectedSize: number, label: string): Buffer {
  equal(blob['sha'], blobSha, `${label} source blob`); equal(blob['encoding'], 'base64', `${label} blob encoding`);
  equal(blob['size'], expectedSize, `${label} source size`);
  const content = blob['content'];
  if (typeof content !== 'string' || content.length > MAX_PACKAGE * 2) throw new Error(`${label} blob exceeds bound`);
  // GitHub wraps Base64 with ASCII line breaks; Buffer's other tolerances are refused.
  const encoded = content.replace(/[\r\n]/g, '');
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    throw new Error(`Invalid ${label} blob Base64`);
  }
  const bytes = Buffer.from(encoded, 'base64');
  equal(bytes.length, expectedSize, `${label} raw byte length`); equal(bytes.toString('base64'), encoded, `${label} Base64`);
  const actualSha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  equal(actualSha, blobSha, `${label} Git blob hash`);
  return bytes;
}

/** A renamed repository does not identify an historical release's npm package. */
async function sourcePackageProfile(base: string, treeSha: string, pin: ProposedRelease, reader: ReleasePublicReader,
  signal?: AbortSignal): Promise<DesktopUpdateProfile> {
  // Omit recursive entirely: GitHub treats even recursive=0 as recursive.
  const tree = object(await reader.github(`${base}/git/trees/${treeSha}`, signal));
  equal(tree['sha'], treeSha, 'package source tree');
  if (tree['truncated'] !== false || !Array.isArray(tree['tree']) || tree['tree'].length > 10_000) {
    throw new Error('Complete bounded package source tree unavailable');
  }
  const paths = new Set<string>(); let entry: Record<string, unknown> | undefined;
  for (const raw of tree['tree']) {
    const row = object(raw); const path = row['path'];
    if (typeof path !== 'string' || path.length < 1 || path.length > 255 || path === '.' || path === '..' ||
      /[\\/\0]/.test(path) || paths.has(path)) throw new Error('Invalid root package source tree');
    paths.add(path);
    if (path === 'package.json') entry = row;
  }
  if (!entry || entry['type'] !== 'blob' || !['100644', '100755'].includes(entry['mode'] as string) ||
    !Number.isSafeInteger(entry['size']) || Number(entry['size']) < 1 || Number(entry['size']) > MAX_PACKAGE) {
    throw new Error('Regular bounded source package unavailable');
  }
  const blobSha = hash(entry['sha']); const blob = object(await reader.github(`${base}/git/blobs/${blobSha}`, signal));
  const bytes = decodeSourceBlob(blob, blobSha, Number(entry['size']), 'package');
  const pkg = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown);
  const profile = desktopUpdateProfileForPackage(pkg['name']); equal(pkg['version'], pin.version, 'source package version');
  if (profile.name === 'canonical-v2') equal(pin.repository, profile.repository, 'canonical release repository');
  return profile;
}

export async function verifyPublishedRelease(proposed: ProposedRelease, reader: ReleasePublicReader, nowMs: number, signal?: AbortSignal): Promise<PublishedReleaseFacts> {
  const pin = parseProposedRelease(proposed); const base = `repos/${pin.repository}`; const tag = `v${pin.version}`;
  requireHubRepositoryMetadata(pin.repository, await reader.github(base, signal));
  const release = object(await reader.github(`${base}/releases/tags/${tag}`, signal));
  equal(release['tag_name'], tag, 'release tag'); equal(release['draft'], false, 'release visibility'); equal(release['prerelease'], false, 'release stability');
  equal(release['html_url'], `https://github.com/${pin.repository}/releases/tag/${tag}`, 'release URL');
  const ref = object(await reader.github(`${base}/git/ref/tags/${tag}`, signal));
  equal(ref['ref'], `refs/tags/${tag}`, 'tag ref'); let target = object(ref['object']);
  for (let depth = 0; target['type'] === 'tag'; depth++) {
    if (depth >= 4) throw new Error('Annotated tag nesting exceeds bound');
    const annotated = object(await reader.github(`${base}/git/tags/${hash(target['sha'])}`, signal));
    equal(annotated['sha'], target['sha'], 'annotated tag'); target = object(annotated['object']);
  }
  equal(target['type'], 'commit', 'tag target'); const mergedSha = hash(target['sha']);
  const merged = object(await reader.github(`${base}/git/commits/${mergedSha}`, signal)); equal(merged['sha'], mergedSha, 'merged commit');
  const treeSha = hash(object(merged['tree'])['sha']);
  if (!Array.isArray(merged['parents']) || merged['parents'].length > 2) throw new Error('Unexpected release merge ancestry');
  const sourceSha = merged['parents'].length === 2 ? hash(object(merged['parents'][1])['sha']) : mergedSha;
  const source = object(await reader.github(`${base}/git/commits/${sourceSha}`, signal));
  equal(source['sha'], sourceSha, 'source commit'); equal(object(source['tree'])['sha'], treeSha, 'candidate tree');
  const ci = await successfulRun(reader, base, pin.repository, sourceSha, 'ci.yml', signal);
  const audit = await successfulRun(reader, base, pin.repository, sourceSha, 'dependency-audit.yml', signal);
  const profile = await sourcePackageProfile(base, treeSha, pin, reader, signal);
  const pkg = object(await reader.npm(pin.version, signal, profile.packageName)); const dist = object(pkg['dist']);
  equal(pkg['name'], profile.packageName, 'npm package'); equal(pkg['version'], pin.version, 'npm version');
  equal(dist['tarball'], `https://registry.npmjs.org/${profile.packageName}/-/${profile.packageName.split('/')[1]}-${pin.version}.tgz`, 'npm tarball');
  if (typeof dist['integrity'] !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(dist['integrity'])) throw new Error('npm integrity missing');
  if (!Array.isArray(release['assets']) || release['assets'].length === 0 || release['assets'].length > 100) throw new Error('Published asset inventory unavailable');
  const assets = release['assets'].map((raw) => {
    const asset = object(raw); const name = asset['name'];
    if (typeof name !== 'string' || !/^[A-Za-z0-9._-]{1,200}$/.test(name)) throw new Error('Invalid public asset name');
    equal(asset['state'], 'uploaded', 'asset state');
    equal(asset['browser_download_url'], `https://github.com/${pin.repository}/releases/download/${tag}/${name}`, 'asset URL');
    if (asset['digest'] !== null && asset['digest'] !== undefined && (typeof asset['digest'] !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(asset['digest']))) throw new Error('Invalid public asset digest');
    return { name, bytes: positive(asset['size']), digest: typeof asset['digest'] === 'string' ? asset['digest'] : null };
  }).sort((a, b) => a.name.localeCompare(b.name));
  if (new Set(assets.map((asset) => asset.name)).size !== assets.length) throw new Error('Ambiguous public assets');
  if (Date.parse(iso(release['published_at'])) > nowMs) throw new Error('Release publication time is in the future');
  // Final repository/ref reads catch rename or retag races. Observation is not
  // an immutable signature or permission to adopt a serialized build receipt.
  requireHubRepositoryMetadata(pin.repository, await reader.github(base, signal));
  equal(JSON.stringify(object(await reader.github(`${base}/git/ref/tags/${tag}`, signal))['object']), JSON.stringify(ref['object']), 'tag stability');
  const finalRelease = object(await reader.github(`${base}/releases/tags/${tag}`, signal));
  for (const field of ['id', 'tag_name', 'draft', 'prerelease', 'published_at', 'assets']) equal(JSON.stringify(finalRelease[field]), JSON.stringify(release[field]), 'release stability');
  if (signal?.aborted) throw new Error('Release observation stopped');
  return { ...pin, sourceSha, mergedSha, treeSha, releaseId: positive(release['id']), publishedAt: iso(release['published_at']),
    observedAt: new Date(nowMs).toISOString(), ci, audit, packageIntegrity: dist['integrity'], assets,
    ...(profile.name === 'canonical-v2' ? { packageName: '@ashlr/phantom' as const } : {}) };
}
