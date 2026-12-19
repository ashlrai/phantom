import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, writeFileSync, symlinkSync, mkdirSync, renameSync, linkSync, chmodSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { parse, parseDocument, stringify } from 'yaml';
import * as privateStorage from '../src/core/util/private-storage.js';
import * as preferences from '../src/core/verse/preferences.js';
import { pathToFileURL } from 'node:url';
import { useTmpHome, makePolicy } from './helpers/leader-310b-fakes.js';
import { HUB_REPOSITORY_IDENTITY } from '../src/core/authority/repository-binding.js';
import { enqueueTask, readTaskQueue, recordTaskDispatch, taskQueuePath } from '../src/core/fleet/task-source.js';
import { configureReleaseArticles, importProposedRelease, publicArticleDraft, readReleaseArticles, releaseArticlePaths,
  RELEASE_ARTICLE_REPO, RELEASE_TEASER_REPO, defaultReleaseArticlesDeps, syncReleaseArticles, type ReleaseArticlesDeps } from '../src/core/release-articles.js';
import { CI_JOB_INVENTORY_BY_WORKFLOW_SHA256, parseProposedRelease, RELEASE_CI_JOBS, WITHHOLD_REASONS, withholdReason, releaseRequiredSteps, releaseRequiredLabels, verifyPublishedRelease, verifyLatestWorkbenchRelease, publicWorkbenchRelease, defaultReleasePublicReader, type ReleasePublicReader } from '../src/core/release-public-facts.js';
import { releaseGapReport, runReleaseArticlesCli } from '../src/cli/release-articles.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { syncWebsiteReleaseMetadata, websiteReleaseMetadataPath, type WebsiteReleaseMetadataDeps } from '../src/core/website/release-metadata.js';


// Literal reviewed CI decision/job bytes keep historical qualification inspectable
// even after the local checkout advances to the documentation topology.
const LEGACY_GATE_DECISION = "node <<'NODE'\nconst jobs = JSON.parse(process.env.GATE_NEEDS || 'null');\nconst full = ['ci', 'ci-shared-macos', 'mac-general', 'mac-isolated', 'native-macos-broker-foundation', 'windows-service-authority'];\nconst expected = ['classify', 'site', ...full];\nif (!jobs || typeof jobs !== 'object' || Array.isArray(jobs) ||\n    expected.some((name) => !Object.hasOwn(jobs, name)) || Object.keys(jobs).length !== expected.length) {\n  throw new Error('CI dependency inventory is incomplete');\n}\nconst outcome = (name) => jobs[name]?.result;\nif (outcome('classify') !== 'success') throw new Error('CI classification did not pass');\nconst lane = jobs.classify.outputs?.lane;\nif (lane !== 'site' && lane !== 'full') throw new Error('CI lane is missing or unknown');\nconst selected = lane === 'site' ? ['site'] : full;\nconst excluded = lane === 'site' ? full : ['site'];\nfor (const name of selected) {\n  if (outcome(name) !== 'success') throw new Error(`${lane} CI required job ${name} concluded ${outcome(name) ?? 'missing'}`);\n}\nfor (const name of excluded) {\n  if (outcome(name) !== 'skipped') throw new Error(`${lane} CI excluded job ${name} concluded ${outcome(name) ?? 'missing'}`);\n}\nconsole.log(`Merge Gate passed: ${lane} CI`);\nNODE\n";
const DOCUMENTATION_GATE_DECISION = "node <<'NODE'\nconst jobs = JSON.parse(process.env.GATE_NEEDS || 'null');\nconst full = ['ci', 'ci-shared-macos', 'mac-general', 'mac-isolated', 'native-macos-broker-foundation', 'windows-service-authority'];\nconst expected = ['classify', 'site', 'documentation', ...full];\nif (!jobs || typeof jobs !== 'object' || Array.isArray(jobs) ||\n    expected.some((name) => !Object.hasOwn(jobs, name)) || Object.keys(jobs).length !== expected.length) {\n  throw new Error('CI dependency inventory is incomplete');\n}\nconst outcome = (name) => jobs[name]?.result;\nif (outcome('classify') !== 'success') throw new Error('CI classification did not pass');\nconst lane = jobs.classify.outputs?.lane;\nif (!['site', 'documentation', 'full'].includes(lane)) throw new Error('CI lane is missing or unknown');\nconst selected = lane === 'full' ? full : [lane];\nconst excluded = ['site', 'documentation', ...full].filter((name) => !selected.includes(name));\nif (lane === 'documentation' && jobs.documentation.outputs?.release_eligible !== 'false') {\n  throw new Error('Documentation PR is not marked ineligible for package admission');\n}\nfor (const name of selected) {\n  if (outcome(name) !== 'success') throw new Error(`${lane} CI required job ${name} concluded ${outcome(name) ?? 'missing'}`);\n}\nfor (const name of excluded) {\n  if (outcome(name) !== 'skipped') throw new Error(`${lane} CI excluded job ${name} concluded ${outcome(name) ?? 'missing'}`);\n}\nconsole.log(`Merge Gate passed: ${lane} CI`);\nNODE\n";
const REVIEWED_DOCUMENTATION_JOB = {
  "name": "Documentation PR (reviewed prose)",
  "needs": "classify",
  "if": "needs.classify.outputs.lane == 'documentation'",
  "runs-on": "ubuntu-latest",
  "timeout-minutes": 10,
  "outputs": {
    "release_eligible": "${{ steps.documentation.outputs.release_eligible }}"
  },
  "steps": [
    {
      "name": "Checkout",
      "uses": "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
      "with": {
        "fetch-depth": 0,
        "ref": "${{ github.event.pull_request.head.sha || github.sha }}",
        "persist-credentials": false
      }
    },
    {
      "name": "Bind candidate source",
      "env": {
        "ASHLR_CANDIDATE_SHA": "${{ github.event.pull_request.head.sha || github.sha }}"
      },
      "run": "node .github/scripts/ci-source-binding.mjs"
    },
    {
      "name": "Set up Node.js 22",
      "uses": "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020",
      "with": {
        "node-version": "22.22.3",
        "cache": "npm"
      }
    },
    {
      "name": "Install documentation test dependencies",
      "run": "npm ci --ignore-scripts"
    },
    {
      "name": "Test reviewed PR classification and receipt refusals",
      "run": "node --test .github/tests/ci-site-lane.test.mjs .github/tests/ci-docs-lane.test.mjs"
    },
    {
      "name": "Check reviewed documentation contracts (PR only)",
      "id": "documentation",
      "env": {
        "ASHLR_CI_BASE_SHA": "${{ github.event.pull_request.base.sha }}"
      },
      "run": "node .github/scripts/ci-docs-lane.mjs"
    },
    {
      "name": "Upload documentation PR receipt (PR only)",
      "uses": "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a",
      "with": {
        "name": "phantom-documentation-pr-${{ github.run_id }}-${{ github.run_attempt }}",
        "path": "${{ steps.documentation.outputs.lane_dir }}",
        "if-no-files-found": "error",
        "retention-days": 7
      }
    }
  ]
};

// Literal frozen faaa10 topology; fixture source stays independent of local CI advancement.
const FRONTEND_GATE_DECISION = "node <<'NODE'\nconst jobs = JSON.parse(process.env.GATE_NEEDS || 'null');\nconst full = ['ci', 'ci-shared-macos', 'mac-general', 'mac-isolated', 'native-macos-broker-foundation', 'windows-service-authority'];\nconst expected = ['classify', 'site', 'documentation', 'frontend', ...full];\nif (!jobs || typeof jobs !== 'object' || Array.isArray(jobs) ||\n    expected.some((name) => !Object.hasOwn(jobs, name)) || Object.keys(jobs).length !== expected.length) {\n  throw new Error('CI dependency inventory is incomplete');\n}\nconst outcome = (name) => jobs[name]?.result;\nif (outcome('classify') !== 'success') throw new Error('CI classification did not pass');\nconst lane = jobs.classify.outputs?.lane;\nif (!['site', 'documentation', 'frontend', 'full'].includes(lane)) throw new Error('CI lane is missing or unknown');\nconst selected = lane === 'full' ? full : [lane];\nconst excluded = ['site', 'documentation', 'frontend', ...full].filter((name) => !selected.includes(name));\nif (['documentation', 'frontend'].includes(lane) && jobs[lane].outputs?.release_eligible !== 'false') {\n  throw new Error('PR feedback is not marked ineligible for package admission');\n}\nfor (const name of selected) {\n  if (outcome(name) !== 'success') throw new Error(`${lane} CI required job ${name} concluded ${outcome(name) ?? 'missing'}`);\n}\nfor (const name of excluded) {\n  if (outcome(name) !== 'skipped') throw new Error(`${lane} CI excluded job ${name} concluded ${outcome(name) ?? 'missing'}`);\n}\nconsole.log(`Merge Gate passed: ${lane} CI`);\nNODE\n";
const REVIEWED_FRONTEND_CLASSIFIER = {
  "name": "Classify PR site lane",
  "runs-on": "ubuntu-latest",
  "timeout-minutes": 5,
  "outputs": {
    "lane": "${{ steps.lane.outputs.lane }}"
  },
  "steps": [
    {
      "name": "Checkout",
      "uses": "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
      "with": {
        "fetch-depth": 0,
        "ref": "${{ github.event.pull_request.head.sha || github.sha }}",
        "persist-credentials": false
      }
    },
    {
      "name": "Bind candidate source",
      "env": {
        "ASHLR_CANDIDATE_SHA": "${{ github.event.pull_request.head.sha || github.sha }}"
      },
      "run": "node .github/scripts/ci-source-binding.mjs"
    },
    {
      "name": "Detect reviewed frontend dependency candidate",
      "id": "frontend_candidate",
      "env": {
        "ASHLR_CI_BASE_SHA": "${{ github.event.pull_request.base.sha }}",
        "ASHLR_CI_HEAD_SHA": "${{ github.event.pull_request.head.sha || github.sha }}"
      },
      "run": "node .github/scripts/ci-site-lane.mjs --frontend-candidate"
    },
    {
      "name": "Node for frontend classification",
      "if": "steps.frontend_candidate.outputs.frontend_candidate == 'true'",
      "uses": "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020",
      "with": {
        "node-version": "22.22.3",
        "cache": "npm"
      }
    },
    {
      "name": "Install frontend classifier parser dependencies",
      "if": "steps.frontend_candidate.outputs.frontend_candidate == 'true'",
      "run": "npm ci --ignore-scripts"
    },
    {
      "name": "Classify exact reviewed PR lane",
      "id": "lane",
      "env": {
        "ASHLR_CI_BASE_SHA": "${{ github.event.pull_request.base.sha }}",
        "ASHLR_CI_HEAD_SHA": "${{ github.event.pull_request.head.sha || github.sha }}"
      },
      "run": "node .github/scripts/ci-site-lane.mjs"
    }
  ]
};
const REVIEWED_FRONTEND_JOB = {
  "name": "Frontend PR (reviewed presentation)",
  "needs": "classify",
  "if": "needs.classify.outputs.lane == 'frontend'",
  "runs-on": "ubuntu-latest",
  "timeout-minutes": 10,
  "outputs": {
    "release_eligible": "${{ steps.frontend.outputs.release_eligible }}"
  },
  "steps": [
    {
      "name": "Checkout",
      "uses": "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
      "with": {
        "fetch-depth": 0,
        "ref": "${{ github.event.pull_request.head.sha || github.sha }}",
        "persist-credentials": false
      }
    },
    {
      "name": "Bind candidate source",
      "env": {
        "ASHLR_CANDIDATE_SHA": "${{ github.event.pull_request.head.sha || github.sha }}"
      },
      "run": "node .github/scripts/ci-source-binding.mjs"
    },
    {
      "name": "Set up Node.js 22",
      "uses": "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020",
      "with": {
        "node-version": "22.22.3",
        "cache": "npm"
      }
    },
    {
      "name": "Install frontend test dependencies",
      "run": "npm ci --ignore-scripts"
    },
    {
      "name": "Test reviewed PR classification and receipt refusals",
      "run": "node --test .github/tests/ci-site-lane.test.mjs .github/tests/ci-frontend-lane.test.mjs"
    },
    {
      "name": "Check complete frontend and boundary contracts (PR only)",
      "id": "frontend",
      "env": {
        "ASHLR_CI_BASE_SHA": "${{ github.event.pull_request.base.sha }}"
      },
      "run": "node .github/scripts/ci-frontend-lane.mjs"
    },
    {
      "name": "Upload frontend PR receipt (PR only)",
      "uses": "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a",
      "with": {
        "name": "phantom-frontend-pr-${{ github.run_id }}-${{ github.run_attempt }}",
        "path": "${{ steps.frontend.outputs.lane_dir }}",
        "if-no-files-found": "error",
        "retention-days": 7
      }
    }
  ]
};
function qualificationWorkflow(documentation = false, frontend = false): Record<string, unknown> {
  const workflow = parseDocument(readFileSync(join(process.cwd(), '.github/workflows/ci.yml'), 'utf8')).toJS() as Record<string, unknown>;
  const jobs = workflow['jobs'] as Record<string, Record<string, unknown>>;
  // Restore the protected-era topology: post-era fast-lane jobs and their daily,
  // dispatch and merge-group conditions did not exist in the reviewed source.
  for (const name of ['secret-shape', 'secret-scan', 'quick', 'docs', 'fixup-queue', 'documentation', 'frontend']) delete jobs[name];
  jobs['site']!['if'] = "needs.classify.outputs.lane == 'site'";
  jobs['ci']!['if'] = "needs.classify.outputs.lane == 'full'";
  if (frontend) documentation = true;
  jobs['classify']!['steps'] = (jobs['classify']!['steps'] as Record<string, unknown>[]).filter(step => ![
    'Detect reviewed frontend dependency candidate', 'Node for frontend classification', 'Install frontend classifier parser dependencies',
  ].includes(String(step['name'])));
  const classifier = jobs['classify']!['steps'] as Record<string, unknown>[];
  const select = classifier.find(step => step['run'] === 'node .github/scripts/ci-site-lane.mjs')!;
  select['name'] = documentation ? 'Classify exact reviewed PR lane' : 'Classify exact ecosystem-only PR';
  const gate = jobs['merge-gate']!;
  gate['needs'] = ['classify', 'site', ...(documentation ? ['documentation'] : []), 'ci', 'ci-shared-macos',
    'mac-general', 'mac-isolated', 'native-macos-broker-foundation', 'windows-service-authority'];
  const decision = (gate['steps'] as Record<string, unknown>[])[0]!;
  decision['env'] = { GATE_NEEDS: '${{ toJSON(needs) }}' };
  decision['run'] = documentation ? DOCUMENTATION_GATE_DECISION : LEGACY_GATE_DECISION;
  if (documentation) jobs['documentation'] = structuredClone(REVIEWED_DOCUMENTATION_JOB);
  if (frontend) {
    jobs['classify'] = structuredClone(REVIEWED_FRONTEND_CLASSIFIER);
    jobs['frontend'] = structuredClone(REVIEWED_FRONTEND_JOB);
    (gate['needs'] as string[]).splice(3, 0, 'frontend');
    decision['run'] = FRONTEND_GATE_DECISION;
  }
  return workflow;
}
function qualificationWorkflowBytes(documentation = false, frontend = false): Buffer { return Buffer.from(stringify(qualificationWorkflow(documentation, frontend))); }

const home = useTmpHome();
const NOW = Date.parse('2026-10-07T06:00:00Z');
const REPO = 'ashlrai/ashlr-hub';
const SOURCE = 'a'.repeat(40); const MERGED = 'b'.repeat(40); const TREE = 'c'.repeat(40);
const proposed = { v: 1, repository: REPO, version: '3.24.3' } as const;
const repo = { full_name: REPO, id: HUB_REPOSITORY_IDENTITY.repositoryId, node_id: HUB_REPOSITORY_IDENTITY.repositoryNodeId,
  owner: { id: HUB_REPOSITORY_IDENTITY.ownerId, login: 'ashlrai' }, default_branch: 'master', private: false, visibility: 'public' };
const release = { id: 19, tag_name: 'v3.24.3', draft: false, prerelease: false, published_at: '2026-10-07T03:50:00Z',
  html_url: `https://github.com/${REPO}/releases/tag/v3.24.3`, assets: [{ name: 'ashlr-hub-3.24.3.tgz', size: 30,
    digest: `sha256:${'d'.repeat(64)}`, state: 'uploaded', browser_download_url: `https://github.com/${REPO}/releases/download/v3.24.3/ashlr-hub-3.24.3.tgz` }] };
const ref = { ref: 'refs/tags/v3.24.3', object: { type: 'commit', sha: MERGED } };
const pkg = { name: '@ashlr/hub', version: '3.24.3', dist: { tarball: 'https://registry.npmjs.org/@ashlr/hub/-/hub-3.24.3.tgz', integrity: `sha512-${'A'.repeat(86)}==` } };
function sourcePackageEvidence(bytes: Buffer) {
  const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  return { tree: { sha: TREE, truncated: false, tree: [{ path: 'package.json', mode: '100644', type: 'blob', sha, size: bytes.length }] },
    blob: { sha, encoding: 'base64', size: bytes.length, content: bytes.toString('base64').match(/.{1,60}/g)!.join('\n') + '\n' } };
}
// Older pinned ci.yml revisions qualify with the role set before the Linux exhaustive split.
const LINUX_SPLIT_WORKFLOW_SHAS = new Set(['148fc9cc58bdc0f00b710ec6815d9fc45e134ff77ad3b5abba8310df524249ef', '515956e2e0b0090d69381c8efcb3c87f831f8604afd325de50e3153cc82997a5', '2a5684989e66d674ad47e1f4794d1cd6a13e91d8b8c338f393e55e9a31173c37', 'ee50f9bfebf6cc9ecf26317c1417f38c2f198d5957b44df23ac138e4d270603d', 'b4704f40f9d3bd798c30433ff7dec083cfadc7755061731866886239fcee2df1', '06e7e4d37f7a4ef005495cbf7ce6beafa48dd7a648612fe985209edd0ed1175e', 'b0b8df3fd260c0d9715e64f0d8d6791e5c5aeccfe8500baac2623c86af6d7f6e', '68797f6b2c956e2e291789fcf29a8adcff2f1fca59a57ecb6006d1ed08e215e6']);
const LEGACY_RELEASE_JOBS = RELEASE_CI_JOBS.filter(name => !name.startsWith('Linux exhaustive'));
function fixtureReader(change?: (endpoint: string, value: unknown) => unknown,
  options: { repository?: typeof REPO | 'ashlrai/phantom'; packageName?: '@ashlr/hub' | '@ashlr/phantom'; packageBytes?: Buffer; workflowBytes?: Buffer } = {}): ReleasePublicReader {
  const repository = options.repository ?? REPO; const packageName = options.packageName ?? '@ashlr/hub';
  const source = sourcePackageEvidence(options.packageBytes ?? Buffer.from(JSON.stringify({ name: packageName, version: proposed.version })));
  const workflow = sourcePackageEvidence(options.workflowBytes ?? Buffer.from('name: CI\njobs:\n  ci:\n    name: Historical authority matrix\n'));
  const boundRepo = { ...repo, full_name: repository };
  const published = { ...release, html_url: release.html_url.replace(REPO, repository),
    assets: release.assets.map(asset => ({ ...asset, browser_download_url: asset.browser_download_url.replace(REPO, repository) })) };
  const github = vi.fn(async (endpoint: string): Promise<unknown> => {
    let value: unknown;
    if (endpoint === `repos/${repository}`) value = boundRepo;
    else if (endpoint.endsWith('/releases/latest') || endpoint.endsWith('/releases/tags/v3.24.3')) value = published;
    else if (endpoint === `repos/${repository}/contents/.github/workflows/ci.yml?ref=${SOURCE}`) value = { ...workflow.blob, type: 'file', path: '.github/workflows/ci.yml' };
    else if (endpoint.endsWith('/git/ref/tags/v3.24.3')) value = ref;
    else if (endpoint.endsWith(`/git/commits/${MERGED}`)) value = { sha: MERGED, tree: { sha: TREE }, parents: [{ sha: 'f'.repeat(40) }, { sha: SOURCE }] };
    else if (endpoint.endsWith(`/git/commits/${SOURCE}`)) value = { sha: SOURCE, tree: { sha: TREE } };
    else if (endpoint === `repos/${repository}/git/trees/${TREE}`) value = source.tree;
    else if (endpoint === `repos/${repository}/git/blobs/${source.blob.sha}`) value = source.blob;
    else if (endpoint.includes('/actions/workflows/')) value = { total_count: 1, workflow_runs: [{ id: endpoint.includes('dependency-audit') ? 21 : 20, run_attempt: 1, head_sha: SOURCE,
      path: endpoint.includes('dependency-audit') ? '.github/workflows/dependency-audit.yml' : '.github/workflows/ci.yml',
      status: 'completed', conclusion: 'success', event: 'pull_request' }] };
    else if (endpoint.includes('/jobs?')) {
      const linuxSplit = options.workflowBytes !== undefined && LINUX_SPLIT_WORKFLOW_SHAS.has(createHash('sha256').update(options.workflowBytes).digest('hex'));
      const audit = endpoint.includes('/runs/21/'); const names = audit ? ['Dependency audit (root + Raycast)'] : linuxSplit ? RELEASE_CI_JOBS : LEGACY_RELEASE_JOBS;
      value = { total_count: names.length, jobs: names.map((name, index) => ({ id: 100 + index, name, run_id: audit ? 21 : 20,
        head_sha: SOURCE, status: 'completed', conclusion: 'success', labels: ['ubuntu-latest', 'macos-15', 'windows-latest', 'windows-2022', 'macos-latest'],
        steps: releaseRequiredSteps(name, !linuxSplit).map((step) => ({ name: step, status: 'completed', conclusion: 'success' })) })) };
    } else if (/\/actions\/runs\/(20|21)(?:\/attempts\/1)?$/.test(endpoint)) value = { id: /\/runs\/21(?:\/|$)/.test(endpoint) ? 21 : 20,
      run_attempt: 1, head_sha: SOURCE, repository: boundRepo, path: /\/runs\/21(?:\/|$)/.test(endpoint) ? '.github/workflows/dependency-audit.yml' : '.github/workflows/ci.yml',
      status: 'completed', conclusion: 'success', event: 'pull_request' };
    else throw new Error(`Unexpected fixture endpoint ${endpoint}`);
    return change ? change(endpoint, structuredClone(value)) : structuredClone(value);
  });
  return { github, npm: vi.fn(async (_version, _signal, selectedName = '@ashlr/hub') => {
    expect(selectedName).toBe(packageName);
    return { ...structuredClone(pkg), name: packageName,
      dist: { ...pkg.dist, tarball: `https://registry.npmjs.org/${packageName}/-/${packageName.split('/')[1]}-${proposed.version}.tgz` } };
  }) };
}
function deps(reader = fixtureReader()): ReleaseArticlesDeps {
  return { now: () => NOW, reader, policy: () => makePolicy({ repos: [{ ...makePolicy().repos[0]!, nameWithOwner: RELEASE_ARTICLE_REPO }] }),
    stopped: () => false, stopEpoch: () => 'unchanged', enrolled: () => [RELEASE_ARTICLE_REPO], queue: () => readTaskQueue(),
    enqueue: vi.fn((input) => enqueueTask(input, { nowMs: NOW })), production: vi.fn(async () => false), teaserProduction: vi.fn(async () => false) };
}
beforeEach(() => home.setup()); afterEach(() => { vi.restoreAllMocks(); home.teardown(); });

describe('independent website release metadata maintenance', () => {
  function metadataDeps(): WebsiteReleaseMetadataDeps {
    return { ...deps(fixtureReader(undefined, { repository: 'ashlrai/phantom', packageName: '@ashlr/phantom' })),
      policy: () => makePolicy({ repos: [{ ...makePolicy().repos[0]!, nameWithOwner: RELEASE_TEASER_REPO }] }),
      enrolled: () => [RELEASE_TEASER_REPO], publicationBinding: () => 'commissioned-auto-generation-1' };
  }
  it('queues only Phantom source metadata with the company watcher disabled and deduplicates later observations', async () => {
    const ports = metadataDeps();
    const first = await syncWebsiteReleaseMetadata(ports);
    expect(first.phase).toBe('queued'); expect(readReleaseArticles().enabled).toBe(false);
    const queue = readTaskQueue(); expect(queue.ok).toBe(true);
    if (!queue.ok) throw new Error(queue.reason);
    expect(queue.tasks).toHaveLength(1);
    expect(queue.tasks[0]).toMatchObject({ repo: RELEASE_TEASER_REPO, dedupeKey: expect.stringMatching(/^website-release-metadata:/) });
    expect(queue.tasks[0]!.detail).toContain('apps/web/src/lib/workbench-release.json');
    expect(queue.tasks[0]!.detail).toContain('not original archive bytes');
    expect(queue.tasks[0]!.detail).not.toContain('canonical company article');
    const state = JSON.parse(readFileSync(websiteReleaseMetadataPath(), 'utf8'));
    expect(state.attempts[0].observedAt).toBe(new Date(NOW).toISOString());
    ports.now = () => NOW + 120_000;
    expect(await syncWebsiteReleaseMetadata(ports)).toMatchObject({ phase: 'queued', taskId: first.taskId });
    expect(ports.enqueue).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(websiteReleaseMetadataPath(), 'utf8')).attempts[0].observedAt).toBe(state.attempts[0].observedAt);
  });
  it('performs no public reads or queue writes without commissioned Auto, enrolled merge authority or with Stop', async () => {
    for (const held of ['mode', 'enrollment', 'grant', 'stop']) {
      const ports = metadataDeps();
      if (held === 'mode') ports.publicationBinding = () => null;
      if (held === 'enrollment') ports.enrolled = () => [];
      if (held === 'grant') ports.policy = () => null;
      if (held === 'stop') ports.stopped = () => true;
      expect((await syncWebsiteReleaseMetadata(ports)).phase).toBe('held');
      expect(ports.reader.github).not.toHaveBeenCalled(); expect(ports.enqueue).not.toHaveBeenCalled();
    }
    expect(existsSync(websiteReleaseMetadataPath())).toBe(false);
  });
  it('refuses late operating generation, Stop epoch and enrollment changes after fresh observation', async () => {
    let turn = 0;
    for (const change of ['generation', 'stop', 'enrollment', 'grant']) {
      let current = true; const ports = metadataDeps();
      const now = NOW + turn++ * 120_000;
      ports.now = () => now;
      if (change === 'generation') ports.publicationBinding = () => current ? 'generation-1' : 'generation-2';
      if (change === 'stop') ports.stopEpoch = () => current ? 'stop-epoch-1' : 'stop-epoch-2';
      if (change === 'enrollment') ports.enrolled = () => current ? [RELEASE_TEASER_REPO] : [];
      if (change === 'grant') ports.policy = () => makePolicy({ grantSeq: current ? 1 : 2,
        repos: [{ ...makePolicy().repos[0]!, nameWithOwner: RELEASE_TEASER_REPO }] });
      const original = ports.reader.npm;
      ports.reader.npm = async (...args) => { const value = await original(...args); current = false; return value; };
      expect((await syncWebsiteReleaseMetadata(ports)).phase).toBe('held'); expect(ports.enqueue).not.toHaveBeenCalled();
    }
  });
  it('withholds source work on unavailable fresh facts and avoids repeated per-tick public reads', async () => {
    const ports = metadataDeps(); ports.reader.npm = vi.fn(async () => { throw new Error('private diagnostic'); });
    expect(await syncWebsiteReleaseMetadata(ports)).toMatchObject({ phase: 'held', reason: expect.not.stringContaining('private diagnostic') });
    expect(ports.enqueue).not.toHaveBeenCalled();
    const count = vi.mocked(ports.reader.github).mock.calls.length;
    ports.now = () => NOW + 15_000;
    expect((await syncWebsiteReleaseMetadata(ports)).phase).toBe('waiting');
    expect(vi.mocked(ports.reader.github).mock.calls).toHaveLength(count);
    expect(JSON.parse(readFileSync(websiteReleaseMetadataPath(), 'utf8')).attempts).toEqual([]);
  });
  it('retains an unknown enqueue reservation after queue retention and never repeats the write', async () => {
    const ports = metadataDeps(); ports.enqueue = vi.fn(() => { throw new Error('unknown contact'); });
    expect((await syncWebsiteReleaseMetadata(ports)).reason).toContain('outcome is unknown');
    ports.now = () => NOW + 120_000;
    expect((await syncWebsiteReleaseMetadata(ports)).phase).toBe('awaiting-source');
    expect(ports.enqueue).toHaveBeenCalledTimes(1);
  });
  it('does not treat finished or pruned source work as live publication or permission to replay', async () => {
    const ports = metadataDeps(); const queued = await syncWebsiteReleaseMetadata(ports);
    expect(queued.phase).toBe('queued');
    recordTaskDispatch(queued.taskId!, { kind: 'produced', proposalId: null }, { nowMs: NOW + 1_000 });
    ports.now = () => NOW + 120_000;
    expect(await syncWebsiteReleaseMetadata(ports)).toMatchObject({ phase: 'awaiting-source', taskId: queued.taskId });
    // Model ordinary finished-task retention removing the queue row; the
    // separate durable reservation must survive it.
    const queue = JSON.parse(readFileSync(taskQueuePath(), 'utf8'));
    writeFileSync(taskQueuePath(), JSON.stringify({ ...queue, tasks: [] }));
    ports.now = () => NOW + 240_000;
    expect(await syncWebsiteReleaseMetadata(ports)).toMatchObject({ phase: 'awaiting-source', taskId: queued.taskId });
    expect(ports.enqueue).toHaveBeenCalledTimes(1);
  });
  it('preserves the reservation when enqueue reports failure after persisting a task', async () => {
    const ports = metadataDeps();
    const writer = preferences.writePrivateFileAtomic;
    const fault = vi.spyOn(preferences, 'writePrivateFileAtomic').mockImplementation((file, ...args) => {
      writer(file, ...args);
      if (file === taskQueuePath()) throw new Error('post-persistence fixture failure');
    });
    const first = await syncWebsiteReleaseMetadata(ports);
    fault.mockRestore();
    expect(first).toMatchObject({ phase: 'held', reason: expect.stringContaining('outcome is unknown') });
    const queue = readTaskQueue();
    expect(queue.ok).toBe(true);
    if (!queue.ok) throw new Error(queue.reason);
    expect(queue.tasks).toHaveLength(1);
    expect(vi.mocked(ports.enqueue).mock.results[0]?.value).toMatchObject({ ok: false, writeAttempted: true });
    recordTaskDispatch(queue.tasks[0]!.id, { kind: 'produced', proposalId: null }, { nowMs: NOW + 1_000 });
    const retained = JSON.parse(readFileSync(taskQueuePath(), 'utf8'));
    writeFileSync(taskQueuePath(), JSON.stringify({ ...retained, tasks: [] }));
    ports.now = () => NOW + 120_000;
    expect((await syncWebsiteReleaseMetadata(ports)).phase).toBe('awaiting-source');
    expect(ports.enqueue).toHaveBeenCalledTimes(1);
  });
  it('holds legacy enqueue failures without explicit pre-write proof', async () => {
    const ports = metadataDeps();
    ports.enqueue = vi.fn(() => ({ ok: false as const, reason: 'unclassified failure' }));
    expect((await syncWebsiteReleaseMetadata(ports)).reason).toContain('outcome is unknown');
    ports.now = () => NOW + 120_000;
    expect((await syncWebsiteReleaseMetadata(ports)).phase).toBe('awaiting-source');
    expect(ports.enqueue).toHaveBeenCalledTimes(1);
  });
  it('allows retry after a known refusal but holds failed existing work for review', async () => {
    const ports = metadataDeps(); const original = ports.enqueue;
    ports.enqueue = vi.fn(() => ({ ok: false as const, reason: 'queue full', writeAttempted: false }));
    expect((await syncWebsiteReleaseMetadata(ports)).reason).toContain('was refused');
    ports.enqueue = original; ports.now = () => NOW + 120_000;
    const queued = await syncWebsiteReleaseMetadata(ports); expect(queued.phase).toBe('queued');
    for (let i = 0; i < 3; i++) recordTaskDispatch(queued.taskId!, { kind: 'no-result', reason: 'fixture producer failed' }, { nowMs: NOW + 130_000 + i });
    ports.now = () => NOW + 240_000;
    expect(await syncWebsiteReleaseMetadata(ports)).toMatchObject({ phase: 'held', reason: expect.stringContaining('needs review'), taskId: queued.taskId });
    expect(original).toHaveBeenCalledTimes(1);
  });
});

describe('fresh public facts are data, not saved release authority', () => {
  it('projects only a fully verified canonical release and brackets latest discovery', async () => {
    const reader = fixtureReader(undefined, { repository: 'ashlrai/phantom', packageName: '@ashlr/phantom' });
    const record = await verifyLatestWorkbenchRelease(reader, NOW);
    expect(record).toMatchObject({ product: 'workbench', version: '3.24.3', packageName: '@ashlr/phantom',
      releaseUrl: 'https://github.com/ashlrai/phantom/releases/tag/v3.24.3', installCommand: 'npm install -g @ashlr/phantom@3.24.3', macDownloadUrl: null });
    expect(record.factsDigest).toMatch(/^[a-f0-9]{64}$/);
    expect((reader.github as ReturnType<typeof vi.fn>).mock.calls.filter(([path]) => path.endsWith('/releases/latest'))).toHaveLength(2);
    expect(() => publicWorkbenchRelease({ ...record } as never)).toThrow();
  });
  it('projects the published seven-asset Mac archive through the full latest verifier', async () => {
    const names = [`Phantom_${proposed.version}_aarch64.app.tar.gz`, `Phantom_${proposed.version}_aarch64.app.tar.gz.sig`,
      `ashlr-phantom-${proposed.version}.tgz`, `ashlr-phantom-${proposed.version}.tgz.sig`, 'manifest.json', 'manifest.json.sig', 'latest.json'];
    const reader = fixtureReader((endpoint, value) => endpoint.includes('/releases/') ? {
      ...(value as object), assets: names.map(name => ({ name, size: 30, digest: `sha256:${'d'.repeat(64)}`,
        state: 'uploaded', browser_download_url: `https://github.com/ashlrai/phantom/releases/download/v${proposed.version}/${name}` })),
    } : value, { repository: 'ashlrai/phantom', packageName: '@ashlr/phantom' });
    const record = await verifyLatestWorkbenchRelease(reader, NOW);
    expect(record.macDownloadUrl).toBe(`https://github.com/ashlrai/phantom/releases/download/v${proposed.version}/${names[0]}`);
    expect(record.installCommand).toBe(`npm install -g @ashlr/phantom@${proposed.version}`);
    expect((reader.github as ReturnType<typeof vi.fn>).mock.calls.filter(([path]) => path.endsWith('/releases/latest'))).toHaveLength(2);
  });
  it('retains a qualified historical DMG preference and refuses unqualified or wrong-version Mac assets', async () => {
    const facts = await verifyPublishedRelease({ ...proposed, repository: 'ashlrai/phantom' },
      fixtureReader(undefined, { repository: 'ashlrai/phantom', packageName: '@ashlr/phantom' }), NOW);
    const archive = { name: `Phantom_${proposed.version}_aarch64.app.tar.gz`, bytes: 30, digest: `sha256:${'d'.repeat(64)}` };
    const dmg = { ...archive, name: `Phantom_${proposed.version}_aarch64.dmg` };
    expect(publicWorkbenchRelease({ ...facts, assets: [archive, dmg] }).macDownloadUrl).toBe(`https://github.com/ashlrai/phantom/releases/download/v${proposed.version}/${dmg.name}`);
    expect(publicWorkbenchRelease({ ...facts, assets: [{ ...dmg, digest: null }, archive] }).macDownloadUrl).toBe(`https://github.com/ashlrai/phantom/releases/download/v${proposed.version}/${archive.name}`);
    expect(publicWorkbenchRelease({ ...facts, assets: [{ ...archive, bytes: 0 }] }).macDownloadUrl).toBeNull();
    expect(publicWorkbenchRelease({ ...facts, assets: [{ ...archive, digest: null }] }).macDownloadUrl).toBeNull();
    expect(publicWorkbenchRelease({ ...facts, assets: [{ ...archive, digest: 'sha256:invalid' }] }).macDownloadUrl).toBeNull();
    expect(publicWorkbenchRelease({ ...facts, assets: [{ ...archive, name: 'Phantom_3.24.4_aarch64.app.tar.gz' }] }).macDownloadUrl).toBeNull();
  });
  it('withholds public metadata if latest moves or registry verification fails', async () => {
    let latest = 0;
    const reader = fixtureReader((endpoint, value) => endpoint.endsWith('/releases/latest') && ++latest === 2
      ? { ...(value as object), tag_name: 'v3.24.4' } : value, { repository: 'ashlrai/phantom', packageName: '@ashlr/phantom' });
    await expect(verifyLatestWorkbenchRelease(reader, NOW)).rejects.toThrow('changed during verification');
    const unavailable = fixtureReader(undefined, { repository: 'ashlrai/phantom', packageName: '@ashlr/phantom' });
    unavailable.npm = async () => { throw new Error('Registry visibility unavailable'); };
    await expect(verifyLatestWorkbenchRelease(unavailable, NOW)).rejects.toThrow('Registry visibility unavailable');
  });
  it('catches replacement of the same latest tag or its asset set after full verification', async () => {
    for (const mutation of [{ id: 999 }, { assets: [] }]) {
      let latest = 0;
      const reader = fixtureReader((endpoint, value) => endpoint.endsWith('/releases/latest') && ++latest === 2
        ? { ...(value as object), ...mutation } : value, { repository: 'ashlrai/phantom', packageName: '@ashlr/phantom' });
      await expect(verifyLatestWorkbenchRelease(reader, NOW)).rejects.toThrow('changed during verification');
    }
  });
  it('exports metadata through the existing CLI without enabling automation or enqueueing work', async () => {
    const ports = deps(); ports.reader = fixtureReader(undefined, { repository: 'ashlrai/phantom', packageName: '@ashlr/phantom' });
    const print = vi.fn();
    expect(await runReleaseArticlesCli(['metadata', '--json'], ports, print)).toBe(0);
    expect(JSON.parse(print.mock.calls[0]![0])).toMatchObject({ product: 'workbench', version: '3.24.3' });
    expect(readReleaseArticles().enabled).toBe(false); expect(ports.enqueue).not.toHaveBeenCalled();
  });
  it('accepts only a minimal proposed version and refuses the operational index', () => {
    expect(parseProposedRelease(proposed)).toEqual(proposed);
    for (const input of [{ ...proposed, evidence: { npm: { path: '/private/receipt' } } }, { ...proposed, success: true },
      { ...proposed, repository: 'ashlrai/phantom-lookalike' }, { ...proposed, version: '../secret' }]) expect(() => parseProposedRelease(input)).toThrow();
  });
  it('freshly binds exact numeric repo, tag, identical candidate tree, all 15 jobs, Audit and npm integrity', async () => {
    const reader = fixtureReader(); const facts = await verifyPublishedRelease(proposed, reader, NOW);
    expect(facts).toMatchObject({ sourceSha: SOURCE, mergedSha: MERGED, treeSha: TREE, ci: { id: 20, attempt: 1 }, audit: { id: 21, attempt: 1 }, packageIntegrity: pkg.dist.integrity });
    expect(RELEASE_CI_JOBS).toHaveLength(27); expect(reader.npm).toHaveBeenCalledWith('3.24.3', undefined, '@ashlr/hub');
    expect((reader.github as ReturnType<typeof vi.fn>).mock.calls.filter(([path]) => path === `repos/${REPO}`)).toHaveLength(2);
  });
  function withAncillaryJobs(endpoint: string, raw: unknown): unknown {
    const value = raw as Record<string, unknown>;
    if (endpoint.includes('/runs/20/') && endpoint.includes('/jobs?')) {
      const jobs = value['jobs'] as Record<string, unknown>[];
      jobs.push({ id: 900, name: 'Classify PR site lane', run_id: 20, head_sha: SOURCE,
        status: 'completed', conclusion: 'success', labels: ['ubuntu-latest'], steps: [
          { name: 'Bind candidate source', status: 'completed', conclusion: 'success' },
          { name: 'Classify exact ecosystem-only PR', status: 'completed', conclusion: 'success' },
        ] }, { id: 901, name: 'Site PR (ecosystem)', run_id: 20, head_sha: SOURCE,
        status: 'completed', conclusion: 'skipped', labels: ['ubuntu-latest'], steps: [] });
      value['total_count'] = jobs.length;
    }
    return value;
  }
  function withMergeGateJobs(endpoint: string, raw: unknown, separateProducer = false, diffScan = false): unknown {
    const value = withAncillaryJobs(endpoint, raw) as Record<string, unknown>;
    if (endpoint.includes('/runs/20/') && endpoint.includes('/jobs?')) {
      const jobs = value['jobs'] as Record<string, unknown>[];
      if (diffScan) jobs.push({ id: 909, name: 'Secret scan (diff)', run_id: 20, head_sha: SOURCE,
        status: 'completed', conclusion: 'success', labels: ['ubuntu-latest'], steps: [
          { name: 'Checkout', status: 'completed', conclusion: 'success' },
          { name: 'Install pinned Gitleaks', status: 'completed', conclusion: 'success' },
          { name: 'Scan the commits this event adds', status: 'completed', conclusion: 'success' },
        ] });
      jobs.push({ id: 903, name: 'Docs PR (docs-only)', run_id: 20, head_sha: SOURCE,
        status: 'completed', conclusion: 'skipped', labels: ['ubuntu-latest'], steps: [] });
      jobs.push({ id: 902, name: 'Merge Gate', run_id: 20, head_sha: SOURCE,
        status: 'completed', conclusion: 'success', labels: ['ubuntu-latest'], steps: [
          { name: 'Require selected CI lane', status: 'completed', conclusion: 'success' },
        ] });
      // Seconds-fast topology: the scan always runs, the PR-only typecheck skips.
      for (const [id, name, conclusion] of [[904, 'Secret-shape scan', 'success'], [905, 'Quick typecheck', 'skipped'], [906, 'Daily fixup queue', 'skipped']] as const) {
        jobs.push({ id, name, run_id: 20, head_sha: SOURCE, status: 'completed', conclusion, labels: ['ubuntu-latest'], steps: [] });
      }
      // Both complete inventories skip every fast producer. Historical source
      // retains its separate preparation role; the reviewed combined source does not.
      for (const [id, name] of [[907, 'Prepare unsigned desktop release'], [908, 'Desktop release smoke']] as const) {
        if (name === 'Prepare unsigned desktop release' && !separateProducer) continue;
        jobs.push({ id, name, run_id: 20, head_sha: SOURCE, status: 'completed', conclusion: 'skipped', labels: ['macos-15'], steps: [] });
      }
      const scan = jobs.find(job => job['name'] === 'Secret-shape scan')!;
      scan['steps'] = [{ name: 'Scan candidate diff (fail closed)', status: 'completed', conclusion: 'success' }];
      value['total_count'] = jobs.length;
    }
    return value;
  }
  // Reviewed-era run inventory: classifier, skipped site lane and the merge gate
  // only — the docs/fast daily jobs did not exist in that source.
  function withEraGateJobs(endpoint: string, raw: unknown): unknown {
    const value = withAncillaryJobs(endpoint, raw) as Record<string, unknown>;
    if (endpoint.includes('/runs/20/') && endpoint.includes('/jobs?')) {
      const jobs = value['jobs'] as Record<string, unknown>[];
      jobs.push({ id: 902, name: 'Merge Gate', run_id: 20, head_sha: SOURCE,
        status: 'completed', conclusion: 'success', labels: ['ubuntu-latest'], steps: [
          { name: 'Require selected CI lane', status: 'completed', conclusion: 'success' },
        ] });
      value['total_count'] = jobs.length;
    }
    return value;
  }
  it('binds the current source classifier/site pair without replacing any of the 15 required gates', async () => {
    const historicalSite = qualificationWorkflow(); delete (historicalSite['jobs'] as Record<string, unknown>)['merge-gate'];
    const previousSiteSource = stringify(historicalSite);
    const reader = fixtureReader(withAncillaryJobs, { workflowBytes: Buffer.from(previousSiteSource) });
    expect(await verifyPublishedRelease(proposed, reader, NOW)).toMatchObject({ sourceSha: SOURCE, ci: { id: 20, attempt: 1 } });
    expect(reader.github).toHaveBeenCalledWith(`repos/${REPO}/contents/.github/workflows/ci.yml?ref=${SOURCE}`, undefined);
  });
  it('binds the reviewed source Merge Gate while retaining all fifteen full qualification jobs', async () => {
    const reader = fixtureReader(withEraGateJobs, { workflowBytes: qualificationWorkflowBytes() });
    expect(await verifyPublishedRelease(proposed, reader, NOW)).toMatchObject({ sourceSha: SOURCE, ci: { id: 20, attempt: 1 } });
  });
  it('binds the exact current complete source while retaining all fifteen full qualification jobs', async () => {
    // The current ci.yml (isolated split) pins its full-run inventory, so the run
    // lists every workflow job, as withV4Jobs models for the v4.0.0 pin.
    const reader = fixtureReader((endpoint, raw) => {
      const value = withMergeGateJobs(endpoint, raw, false, true) as Record<string, unknown>;
      const inventory = CI_JOB_INVENTORY_BY_WORKFLOW_SHA256.get(createHash('sha256').update(readFileSync(join(process.cwd(), '.github/workflows/ci.yml'))).digest('hex'));
      if (inventory && endpoint.includes('/runs/20/') && endpoint.includes('/jobs?')) {
        const jobs = value['jobs'] as Record<string, unknown>[];
        let id = 2000;
        for (const name of inventory) {
          if (jobs.some(job => job['name'] === name)) continue;
          jobs.push({ id: id++, name, run_id: 20, head_sha: SOURCE, status: 'completed', conclusion: 'skipped', labels: ['ubuntu-latest'], steps: [] });
        }
        value['total_count'] = jobs.length;
      }
      return value;
    }, { workflowBytes: readFileSync(join(process.cwd(), '.github/workflows/ci.yml')) });
    expect(await verifyPublishedRelease(proposed, reader, NOW)).toMatchObject({ sourceSha: SOURCE, ci: { id: 20, attempt: 1 } });
  });
  const V4_SHA = 'e3a91a3b32ba49bfbd2019aad65c9b63ba3450c0f732f38547575b176ae2e258';
  const ISOLATED_SPLIT_SHA = '7a48de8d9469e06d857a50e945a3172be097afbc2dae677c1e05a0bab2d9df8a';
  const OS_GATE_SCHEDULE_SHA = 'e459469702b6601dff88f289daaacae1a490e091c0a028d6f7e3eb338e281865';
  const COMBINER_RERUN_SHA = 'eb9adef964d7e4c0856ad44fe67d9f59e0c1c66366829594866a78c76e3c7309';
  const MAC_GENERAL_FOUR_SHA = '2b05cb8d347242b3b4c07010cc1e6f89af7863eb460ac65c233bac19c1094c4a';
  const SCHEDULE_NO_CANCEL_SHA = '798b58666503a0ea6cfe6841cca7dcd447c715630cb90227a5dbdaed7995ce4b';
  const LINUX_SPLIT_SHA = '148fc9cc58bdc0f00b710ec6815d9fc45e134ff77ad3b5abba8310df524249ef';
  const PROVENANCE_QUEUE_SHA = '515956e2e0b0090d69381c8efcb3c87f831f8604afd325de50e3153cc82997a5';
  const ISOLATED_POSIX_SHA = '2a5684989e66d674ad47e1f4794d1cd6a13e91d8b8c338f393e55e9a31173c37';
  const INCREMENTAL_BUILD_SHA = 'ee50f9bfebf6cc9ecf26317c1417f38c2f198d5957b44df23ac138e4d270603d';
  const SHARED_MACOS_INCREMENTAL_SHA = 'b4704f40f9d3bd798c30433ff7dec083cfadc7755061731866886239fcee2df1';
  const FULL_2H_NO_10_SHA = '06e7e4d37f7a4ef005495cbf7ce6beafa48dd7a648612fe985209edd0ed1175e';
  const PR_SMOKE_INCREMENTAL_SHA = 'b0b8df3fd260c0d9715e64f0d8d6791e5c5aeccfe8500baac2623c86af6d7f6e';
  const FAST_GATE_PREFETCH_SHA = '68797f6b2c956e2e291789fcf29a8adcff2f1fca59a57ecb6006d1ed08e215e6';
  const v4Fixture = (): Buffer => readFileSync(join(process.cwd(), 'test/fixtures/release-public-facts/ci-v4.0.0-e3a91a3b.yml'));
  // The full v4.0.0 run inventory: the 24-job complete inventory plus every other ci.yml job, skipped.
  function withV4Jobs(endpoint: string, raw: unknown, drop: readonly string[] = []): unknown {
    const value = withMergeGateJobs(endpoint, raw, false, true) as Record<string, unknown>;
    if (endpoint.includes('/runs/20/') && endpoint.includes('/jobs?')) {
      const jobs = value['jobs'] as Record<string, unknown>[];
      let id = 1000;
      for (const name of CI_JOB_INVENTORY_BY_WORKFLOW_SHA256.get(V4_SHA)!) {
        if (jobs.some(job => job['name'] === name)) continue;
        jobs.push({ id: id++, name, run_id: 20, head_sha: SOURCE, status: 'completed', conclusion: 'skipped', labels: ['ubuntu-latest'], steps: [] });
      }
      value['jobs'] = jobs.filter(job => !drop.includes(String(job['name'])));
      value['total_count'] = (value['jobs'] as unknown[]).length;
    }
    return value;
  }
  it('derives the exact v4.0.0 job inventory from the pinned ci.yml fixture', () => {
    const workflow = parse(v4Fixture().toString('utf8')) as { jobs: Record<string, { name: string; strategy?: { matrix?: Record<string, unknown> } }> };
    const derived: string[] = [];
    for (const job of Object.values(workflow.jobs)) {
      const matrix = job.strategy?.matrix;
      if (matrix === undefined) { derived.push(job.name); continue; }
      // A full dispatch (mac_shard all) expands every static lane; the shard exclude list is empty.
      const rows: Record<string, unknown>[] = Array.isArray(matrix['include']) ? matrix['include'] as Record<string, unknown>[]
        : (matrix['shard'] as number[]).map(shard => ({ shard }));
      for (const row of rows) derived.push(job.name.replace(/\$\{\{ matrix\.(\w+) \}\}/g, (_match, key: string) => String(row[key])));
    }
    const pinned = CI_JOB_INVENTORY_BY_WORKFLOW_SHA256.get(V4_SHA)!;
    expect(Object.keys(workflow.jobs)).toHaveLength(35);
    expect(derived).toEqual([...pinned]);
    expect(pinned).toHaveLength(44);
    expect(new Set(pinned).size).toBe(pinned.length);
    for (const name of ['Secret-shape scan', 'Secret scan (diff)', 'Merge Gate', ...RELEASE_CI_JOBS.filter(job => !job.startsWith('Linux exhaustive'))]) expect(pinned).toContain(name);
    expect(pinned.some(name => name.includes('*') || name.includes('${'))).toBe(false);
    // Older pins are not in the map and keep their exact derived 24-name inventory.
    expect([...CI_JOB_INVENTORY_BY_WORKFLOW_SHA256.keys()]).toEqual([V4_SHA, ISOLATED_SPLIT_SHA, OS_GATE_SCHEDULE_SHA, COMBINER_RERUN_SHA, MAC_GENERAL_FOUR_SHA, SCHEDULE_NO_CANCEL_SHA, LINUX_SPLIT_SHA, PROVENANCE_QUEUE_SHA, ISOLATED_POSIX_SHA, INCREMENTAL_BUILD_SHA, SHARED_MACOS_INCREMENTAL_SHA, FULL_2H_NO_10_SHA, PR_SMOKE_INCREMENTAL_SHA, FAST_GATE_PREFETCH_SHA]);
  });
  it('refuses the old 24-name inventory and any missing job for the v4.0.0 pin', async () => {
    const old = fixtureReader((endpoint, raw) => withMergeGateJobs(endpoint, raw, false, true), { workflowBytes: v4Fixture() });
    expect(withholdReason(await verifyPublishedRelease(proposed, old, NOW).catch((caught: unknown) => caught))).toBe('job_inventory_mismatch');
    for (const name of ['Merge Gate', 'Secret scan (diff)', 'Secret-shape scan', 'Auto-revert selftest']) {
      const missing = fixtureReader((endpoint, raw) => withV4Jobs(endpoint, raw, [name]), { workflowBytes: v4Fixture() });
      expect(withholdReason(await verifyPublishedRelease(proposed, missing, NOW).catch((caught: unknown) => caught))).toBe('job_inventory_mismatch');
    }
  });
  it('the reviewed v4.0.0 ci.yml (sha e3a91a3b) is accepted as an exact-bytes addition', async () => {
    const bytes = readFileSync(join(process.cwd(), 'test/fixtures/release-public-facts/ci-v4.0.0-e3a91a3b.yml'));
    expect(createHash('sha256').update(bytes).digest('hex')).toBe('e3a91a3b32ba49bfbd2019aad65c9b63ba3450c0f732f38547575b176ae2e258');
    const accepted = fixtureReader(withV4Jobs, { workflowBytes: bytes });
    expect(await verifyPublishedRelease(proposed, accepted, NOW)).toMatchObject({ ci: { id: 20, attempt: 1 } });
    const edited = fixtureReader(withV4Jobs, { workflowBytes: Buffer.concat([bytes, Buffer.from('# edited\n')]) });
    expect(withholdReason(await verifyPublishedRelease(proposed, edited, NOW).catch((caught: unknown) => caught))).toBe('ci_workflow_unpinned');
  });
  it('retains the immutable C22 separate-producer workflow and its complete 24-job inventory', async () => {
    const bytes = readFileSync(join(process.cwd(), 'test/fixtures/release-public-facts/ci-complete-c22-94ba873.yml'));
    expect(createHash('sha256').update(bytes).digest('hex')).toBe('94ba87387e1f97e1b1e22a01f152b0b580b3476e45206909e2abca6a23c14a44');
    const reader = fixtureReader((endpoint, raw) => withMergeGateJobs(endpoint, raw, true), { workflowBytes: bytes });
    expect(await verifyPublishedRelease(proposed, reader, NOW)).toMatchObject({ sourceSha: SOURCE, ci: { id: 20, attempt: 1 } });
  });
  it('still refuses a preparation producer that ran under the legacy complete topology', async () => {
    const bytes = readFileSync(join(process.cwd(), 'test/fixtures/release-public-facts/ci-complete-c22-94ba873.yml'));
    const reader = fixtureReader((endpoint, raw) => {
      const value = withMergeGateJobs(endpoint, raw, true) as Record<string, unknown>;
      if (endpoint.includes('/runs/20/') && endpoint.includes('/jobs?')) {
        const jobs = value['jobs'] as Record<string, unknown>[];
        jobs.find(job => job['name'] === 'Prepare unsigned desktop release')!['conclusion'] = 'success';
      }
      return value;
    }, { workflowBytes: bytes });
    await expect(verifyPublishedRelease(proposed, reader, NOW)).rejects.toThrow(/excluded job outcome/);
  });
  it.each(['smoke-missing', 'smoke-duplicate', 'legacy-skipped', 'daily-ran', 'daily-missing'])('refuses a mixed or incomplete combined producer inventory: %s', async kind => {
    const reader = fixtureReader((endpoint, raw) => {
      const value = withMergeGateJobs(endpoint, raw, false, true) as Record<string, unknown>;
      if (endpoint.includes('/runs/20/') && endpoint.includes('/jobs?')) {
        const jobs = value['jobs'] as Record<string, unknown>[];
        const smoke = jobs.find(job => job['name'] === 'Desktop release smoke')!;
        if (kind === 'smoke-missing') jobs.splice(jobs.indexOf(smoke), 1);
        if (kind === 'smoke-duplicate') jobs.push({ ...smoke, id: 909 });
        if (kind === 'legacy-skipped') jobs.push({ ...smoke, id: 907, name: 'Prepare unsigned desktop release' });
        const daily = jobs.find(job => job['name'] === 'Daily fixup queue')!;
        if (kind === 'daily-ran') daily['conclusion'] = 'success';
        if (kind === 'daily-missing') jobs.splice(jobs.indexOf(daily), 1);
        value['total_count'] = jobs.length;
      }
      return value;
    }, { workflowBytes: readFileSync(join(process.cwd(), '.github/workflows/ci.yml')) });
    await expect(verifyPublishedRelease(proposed, reader, NOW)).rejects.toThrow();
  });
  it.each(LEGACY_RELEASE_JOBS)('the combined producer cannot replace complete release role %s', async name => {
    const reader = fixtureReader((endpoint, raw) => {
      const value = withMergeGateJobs(endpoint, raw, false, true) as Record<string, unknown>;
      if (endpoint.includes('/runs/20/') && endpoint.includes('/jobs?')) {
        const jobs = value['jobs'] as Record<string, unknown>[];
        jobs.splice(jobs.findIndex(job => job['name'] === name), 1);
        value['total_count'] = jobs.length;
      }
      return value;
    }, { workflowBytes: readFileSync(join(process.cwd(), '.github/workflows/ci.yml')) });
    await expect(verifyPublishedRelease(proposed, reader, NOW)).rejects.toThrow();
  });
  it.each(['full-skipped', 'full-step-skipped', 'full-step-missing', 'scan-skipped', 'scan-step-skipped', 'scan-runner', 'producer-ran', 'smoke-ran', 'excluded-step-ran'])('refuses incomplete current release qualification: %s', async (kind) => {
    const reader = fixtureReader((endpoint, raw) => {
      const value = withMergeGateJobs(endpoint, raw, false, true) as Record<string, unknown>;
      if (endpoint.includes('/runs/20/') && endpoint.includes('/jobs?')) {
        const jobs = value['jobs'] as Record<string, unknown>[];
        const full = jobs.find(job => job['name'] === RELEASE_CI_JOBS[0])!;
        const scan = jobs.find(job => job['name'] === 'Secret-shape scan')!;
        if (kind === 'full-skipped') for (const job of jobs.filter(job => LEGACY_RELEASE_JOBS.includes(String(job['name'])))) { job['conclusion'] = 'skipped'; job['steps'] = []; }
        if (kind === 'full-step-skipped') (full['steps'] as Record<string, unknown>[]).find(step => step['name'] === releaseRequiredSteps(String(full['name']))[0])!['conclusion'] = 'skipped';
        if (kind === 'full-step-missing') full['steps'] = (full['steps'] as Record<string, unknown>[]).filter(step => step['name'] !== releaseRequiredSteps(String(full['name']))[0]);
        if (kind === 'scan-skipped') scan['conclusion'] = 'skipped';
        if (kind === 'scan-step-skipped') (scan['steps'] as Record<string, unknown>[])[0]!['conclusion'] = 'skipped';
        if (kind === 'scan-runner') scan['labels'] = ['ubuntu-latest', 'self-hosted'];
        if (kind === 'producer-ran') {
          jobs.push({ id: 907, name: 'Prepare unsigned desktop release', run_id: 20, head_sha: SOURCE,
            status: 'completed', conclusion: 'success', labels: ['macos-15'], steps: [] });
          value['total_count'] = jobs.length;
        }
        if (kind === 'smoke-ran') jobs.find(job => job['name'] === 'Desktop release smoke')!['conclusion'] = 'success';
        if (kind === 'excluded-step-ran') jobs.find(job => job['name'] === 'Desktop release smoke')!['steps'] = [{ name: 'fast smoke', status: 'completed', conclusion: 'success' }];
      }
      return value;
    }, { workflowBytes: readFileSync(join(process.cwd(), '.github/workflows/ci.yml')) });
    await expect(verifyPublishedRelease(proposed, reader, NOW)).rejects.toThrow();
  });
  it('retains the exact legacy complete topology and refuses unreviewed outer limits', async () => {
    const current = readFileSync(join(process.cwd(), '.github/workflows/ci.yml'), 'utf8');
    // Original workflow bytes from bd0c161c11cb3850fe075847b985347b2b1e42b8.
    const previous = readFileSync(join(process.cwd(), 'test/fixtures/release-public-facts/ci-complete-95714a1.yml'), 'utf8');
    expect(createHash('sha256').update(previous).digest('hex')).toBe('95714a1fd967c9a5b072761c1aff68ec9ea3792ac5e7058a62e0cde2a18bbd21');
    const macEnvelope = previous.replace("    # Ubuntu authority 1/3 runs the complete web suite before its existing\n    # thirty-minute backend wrapper, then verifies and uploads the original pack.\n    # Other matrix roles retain their existing twenty-five-minute outer limit.\n    timeout-minutes: ${{ matrix.label == 'ubuntu, authority 1/3' && 60 || 25 }}", '    timeout-minutes: 25');
    expect(createHash('sha256').update(macEnvelope).digest('hex')).toBe('5d88a822dabe4b188e44683991cd921623470c0fa0e20fb96df883cb4f173444');
    const separateJobs = (endpoint: string, raw: unknown): unknown => withMergeGateJobs(endpoint, raw, true);
    expect(await verifyPublishedRelease(proposed, fixtureReader(separateJobs, { workflowBytes: Buffer.from(macEnvelope) }), NOW))
      .toMatchObject({ sourceSha: SOURCE, ci: { id: 20, attempt: 1 } });
    const legacy = macEnvelope.replace('    # Complete single-worker partitions measured 60–65 minutes. Match the\n    # existing 90-minute hermetic wrapper; individual test bounds stay intact.\n    timeout-minutes: 90', '    timeout-minutes: 45');
    expect(createHash('sha256').update(legacy).digest('hex')).toBe('ed6a2ba96a8c6a46e5aa216509212d5f829b0cee491cf6bab73e339e3fd2e390');
    expect(await verifyPublishedRelease(proposed, fixtureReader(separateJobs, { workflowBytes: Buffer.from(legacy) }), NOW))
      .toMatchObject({ sourceSha: SOURCE, ci: { id: 20, attempt: 1 } });
    for (const edited of [current.replace('    timeout-minutes: 90', '    timeout-minutes: 91'),
      current.replace("matrix.label == 'ubuntu, authority 1/3' && 60 ||", "matrix.label == 'ubuntu, authority 1/3' && 61 ||")]) {
      await expect(verifyPublishedRelease(proposed, fixtureReader((endpoint, raw) => withMergeGateJobs(endpoint, raw, false, true), { workflowBytes: Buffer.from(edited) }), NOW)).rejects.toThrow();
    }
  });
  it('refuses an edited current workflow even when all reported jobs pass', async () => {
    const current = readFileSync(join(process.cwd(), '.github/workflows/ci.yml'), 'utf8');
    const reader = fixtureReader((endpoint, raw) => withMergeGateJobs(endpoint, raw, false, true), { workflowBytes: Buffer.from(current + '\n# unreviewed source revision\n') });
    await expect(verifyPublishedRelease(proposed, reader, NOW)).rejects.toThrow();
  });
  it.each([
    ['typecheck-widened-to-pr', (y: string) => y.replace("- name: Core no-emit type check\n        if: github.event_name == 'push'\n", "- name: Core no-emit type check\n        if: github.event_name == 'push' || github.event_name == 'pull_request' || github.event_name == 'merge_group'\n")],
    ['typecheck-condition-dropped', (y: string) => y.replace("- name: Core no-emit type check\n        if: github.event_name == 'push'\n", '- name: Core no-emit type check\n')],
    ['mcp-selection-widened', (y: string) => y.replace("        if: github.event_name == 'pull_request' || github.event_name == 'merge_group'\n", '        if: always()\n')],
    ['typecheck-step-deleted', (y: string) => y.replace(/ {6}- name: Core no-emit type check\n {8}if: github\.event_name == 'push'\n[\s\S]*?(?= {6}- name: Save protected-branch compiler state)/, '')],
    ['mutated-secret-scan', (y: string) => y.replace('Scan candidate diff (fail closed)', 'Scan candidate diff')],
    ['mutated-classifier-command', (y: string) => y.replace('node .github/scripts/ci-site-lane.mjs', 'node .github/scripts/ci-site-lane-mutated.mjs')],
    ['mutated-merge-gate-needs', (y: string) => y.replace('secret-shape, secret-scan, classify, clean-tree, quick,', 'secret-shape, secret-scan, classify, clean-tree,')],
    ['mutated-full-role-condition', (y: string) => y.replace("needs.classify.outputs.lane == 'full'", "needs.classify.outputs.lane == 'site'")],
  ])('refuses release facts for an unreviewed workflow mutation: %s', async (_kind, mutate) => {
    const current = readFileSync(join(process.cwd(), '.github/workflows/ci.yml'), 'utf8');
    const mutated = mutate(current);
    expect(mutated).not.toBe(current);
    const reader = fixtureReader((endpoint, raw) => withMergeGateJobs(endpoint, raw, false, true), { workflowBytes: Buffer.from(mutated) });
    await expect(verifyPublishedRelease(proposed, reader, NOW)).rejects.toThrow();
  });
  it.each([
    ['quick-reported-success', (jobs: Record<string, unknown>[]) => {
      jobs.find((job) => job['name'] === 'Quick typecheck')!['conclusion'] = 'success';
    }],
    ['quick-skipped-with-steps', (jobs: Record<string, unknown>[]) => {
      jobs.find((job) => job['name'] === 'Quick typecheck')!['steps'] = [
        { name: 'Core no-emit type check', status: 'completed', conclusion: 'skipped' },
      ];
    }],
    ['quick-compiler-step-claimed', (jobs: Record<string, unknown>[]) => {
      const quick = jobs.find((job) => job['name'] === 'Quick typecheck')!;
      quick['conclusion'] = 'success';
      quick['steps'] = [
        { name: 'Install dependencies', status: 'completed', conclusion: 'success' },
        { name: 'Core no-emit type check', status: 'completed', conclusion: 'success' },
        { name: 'Check authority drift (hermetic)', status: 'completed', conclusion: 'success' },
      ];
    }],
  ])('refuses a skipped or claimed compiler fast-path outcome in release facts: %s', async (_kind, mutate) => {
    const reader = fixtureReader((endpoint, raw) => {
      const value = withMergeGateJobs(endpoint, raw, false, true) as Record<string, unknown>;
      if (endpoint.includes('/runs/20/') && endpoint.includes('/jobs?')) {
        mutate(value['jobs'] as Record<string, unknown>[]);
        value['total_count'] = (value['jobs'] as unknown[]).length;
      }
      return value;
    }, { workflowBytes: readFileSync(join(process.cwd(), '.github/workflows/ci.yml')) });
    await expect(verifyPublishedRelease(proposed, reader, NOW)).rejects.toThrow();
  });
  it('refuses workflow evidence bound to the wrong source path', async () => {
    const current = readFileSync(join(process.cwd(), '.github/workflows/ci.yml'), 'utf8');
    const wrongPath = fixtureReader((endpoint, raw) => {
      const value = raw as Record<string, unknown>;
      if (endpoint === `repos/${REPO}/contents/.github/workflows/ci.yml?ref=${SOURCE}`) {
        return { ...(value as Record<string, unknown>), path: '.github/workflows/other.yml' };
      }
      return value;
    }, { workflowBytes: Buffer.from(current) });
    await expect(verifyPublishedRelease(proposed, wrongPath, NOW)).rejects.toThrow();
  });
  it.each(['docs-ran', 'docs-missing'])('withholds release facts when the docs lane %s', async (kind) => {
    const reader = fixtureReader((endpoint, raw) => {
      const value = withMergeGateJobs(endpoint, raw, false, true) as Record<string, unknown>;
      if (endpoint.includes('/runs/20/') && endpoint.includes('/jobs?')) {
        const jobs = value['jobs'] as Record<string, unknown>[];
        const index = jobs.findIndex((job) => job['name'] === 'Docs PR (docs-only)');
        if (kind === 'docs-ran') jobs[index]!['conclusion'] = 'success';
        if (kind === 'docs-missing') jobs.splice(index, 1);
        value['total_count'] = jobs.length;
      }
      return value;
    }, { workflowBytes: readFileSync(join(process.cwd(), '.github/workflows/ci.yml')) });
    await expect(verifyPublishedRelease(proposed, reader, NOW)).rejects.toThrow();
  });
  it.each(['missing', 'failure', 'skipped-step', 'wrong-runner'])('withholds release facts for Merge Gate %s', async (kind) => {
    const reader = fixtureReader((endpoint, raw) => {
      const value = withMergeGateJobs(endpoint, raw, false, true) as Record<string, unknown>;
      if (endpoint.includes('/runs/20/') && endpoint.includes('/jobs?')) {
        const jobs = value['jobs'] as Record<string, unknown>[];
        const gate = jobs.find((job) => job['name'] === 'Merge Gate')!;
        if (kind === 'missing') jobs.splice(jobs.indexOf(gate), 1);
        if (kind === 'failure') gate['conclusion'] = 'failure';
        if (kind === 'skipped-step') (gate['steps'] as Record<string, unknown>[])[0]!['conclusion'] = 'skipped';
        if (kind === 'wrong-runner') gate['labels'] = ['self-hosted'];
        value['total_count'] = jobs.length;
      }
      return value;
    }, { workflowBytes: readFileSync(join(process.cwd(), '.github/workflows/ci.yml')) });
    await expect(verifyPublishedRelease(proposed, reader, NOW)).rejects.toThrow();
  });
  it.each(['unknown', 'duplicate-id', 'duplicate-name', 'required-failed', 'required-missing', 'classifier-failed',
    'classifier-step-skipped', 'classifier-step-duplicate', 'site-success', 'site-ran', 'ancillary-run', 'ancillary-head',
    'ancillary-runner', 'missing-pair'])('refuses current qualification topology %s', async (kind) => {
    const reader = fixtureReader((endpoint, raw) => {
      const value = withMergeGateJobs(endpoint, raw, false, true) as Record<string, unknown>;
      if (endpoint.includes('/runs/20/') && endpoint.includes('/jobs?')) {
        const jobs = value['jobs'] as Record<string, unknown>[];
        const classifier = jobs.find(job => job['name'] === 'Classify PR site lane')!;
        const site = jobs.find(job => job['name'] === 'Site PR (ecosystem)')!;
        if (kind === 'unknown') jobs[0]!['name'] = 'Unknown qualification';
        if (kind === 'duplicate-id') classifier['id'] = jobs[0]!['id'];
        if (kind === 'duplicate-name') jobs[0]!['name'] = jobs[1]!['name'];
        if (kind === 'required-failed') jobs[0]!['conclusion'] = 'failure';
        if (kind === 'required-missing') jobs.splice(0, 1);
        if (kind === 'classifier-failed') classifier['conclusion'] = 'failure';
        if (kind === 'classifier-step-skipped') (classifier['steps'] as Record<string, unknown>[])[0]!['conclusion'] = 'skipped';
        if (kind === 'classifier-step-duplicate') (classifier['steps'] as Record<string, unknown>[]).push({ ...(classifier['steps'] as Record<string, unknown>[])[0]! });
        if (kind === 'site-success') site['conclusion'] = 'success';
        if (kind === 'site-ran') site['steps'] = [{ name: 'Site checks', status: 'completed', conclusion: 'success' }];
        if (kind === 'ancillary-run') classifier['run_id'] = 99;
        if (kind === 'ancillary-head') classifier['head_sha'] = 'e'.repeat(40);
        if (kind === 'ancillary-runner') classifier['labels'] = ['ubuntu-latest', 'self-hosted'];
        if (kind === 'missing-pair') jobs.splice(-2);
        value['total_count'] = jobs.length;
      }
      return value;
    }, { workflowBytes: readFileSync(join(process.cwd(), '.github/workflows/ci.yml')) });
    await expect(verifyPublishedRelease(proposed, reader, NOW)).rejects.toThrow();
  });
  function withDocumentationJobs(endpoint: string, raw: unknown): unknown {
    const value = withEraGateJobs(endpoint, raw) as Record<string, unknown>;
    if (endpoint.includes('/runs/20/') && endpoint.includes('/jobs?')) {
      const jobs = value['jobs'] as Record<string, unknown>[];
      const classifier = jobs.find(job => job['name'] === 'Classify PR site lane')!;
      (classifier['steps'] as Record<string, unknown>[])[1]!['name'] = 'Classify exact reviewed PR lane';
      jobs.push({ id: 903, name: 'Documentation PR (reviewed prose)', run_id: 20, head_sha: SOURCE,
        status: 'completed', conclusion: 'skipped', labels: ['ubuntu-latest'], steps: [] });
      value['total_count'] = jobs.length;
    }
    return value;
  }
  it('inspects exact reviewed documentation source with skipped PR feedback and all fifteen full gates', async () => {
    const reader = fixtureReader(withDocumentationJobs, { workflowBytes: qualificationWorkflowBytes(true) });
    expect(await verifyPublishedRelease(proposed, reader, NOW)).toMatchObject({ sourceSha: SOURCE, ci: { id: 20, attempt: 1 } });
    expect(reader.github).toHaveBeenCalledWith(`repos/${REPO}/contents/.github/workflows/ci.yml?ref=${SOURCE}`, undefined);
  });
  it.each(['success', 'cancelled', 'missing', 'steps', 'wrong-run', 'wrong-head', 'wrong-runner', 'duplicate',
    'full-skipped', 'full-cancelled', 'full-missing', 'full-step-skipped', 'wrong-classifier', 'rerun'])('documentation feedback cannot replace exact full qualification: %s', async kind => {
      const reader = fixtureReader((endpoint, raw) => {
        const value = withDocumentationJobs(endpoint, raw) as Record<string, unknown>;
        if (endpoint.includes('/runs/20/') && endpoint.includes('/jobs?')) {
          const jobs = value['jobs'] as Record<string, unknown>[];
          const doc = jobs.find(job => job['name'] === 'Documentation PR (reviewed prose)')!;
          if (kind === 'success' || kind === 'cancelled') doc['conclusion'] = kind;
          if (kind === 'missing') jobs.splice(jobs.indexOf(doc), 1);
          if (kind === 'steps') doc['steps'] = [{ name: 'docs', status: 'completed', conclusion: 'success' }];
          if (kind === 'wrong-run') doc['run_id'] = 99;
          if (kind === 'wrong-head') doc['head_sha'] = 'e'.repeat(40);
          if (kind === 'wrong-runner') doc['labels'] = ['self-hosted'];
          if (kind === 'duplicate') jobs.push({ ...doc });
          if (kind === 'full-skipped' || kind === 'full-cancelled') jobs[0]!['conclusion'] = kind.slice(5);
          if (kind === 'full-missing') jobs.shift();
          if (kind === 'full-step-skipped') (jobs[0]!['steps'] as Record<string, unknown>[])[0]!['conclusion'] = 'skipped';
          if (kind === 'wrong-classifier') {
            const c = jobs.find(job => job['name'] === 'Classify PR site lane')!;
            (c['steps'] as Record<string, unknown>[])[1]!['name'] = 'Classify exact ecosystem-only PR';
          }
          value['total_count'] = jobs.length;
        }
        if (kind === 'rerun' && endpoint.endsWith('/actions/runs/20')) value['run_attempt'] = 2;
        return value;
      }, { workflowBytes: qualificationWorkflowBytes(true) });
      await expect(verifyPublishedRelease(proposed, reader, NOW)).rejects.toThrow();
      expect(reader.npm).not.toHaveBeenCalled();
    });
  it.each(['comment-lookalike', 'success-guard', 'excluded-guard', 'docs-marker', 'dependency', 'docs-runner',
    'docs-condition', 'docs-command', 'docs-artifact', 'missing-gate', 'mixed-classifier', 'blob-mismatch'])('rejects altered original documentation CI decision bytes: %s', async kind => {
      const workflow = qualificationWorkflow(true); const jobs = workflow['jobs'] as Record<string, Record<string, unknown>>;
      const gate = jobs['merge-gate']!; const decision = (gate['steps'] as Record<string, unknown>[])[0]!;
      if (kind === 'comment-lookalike') decision['run'] = `echo permitted\n# ${DOCUMENTATION_GATE_DECISION.replace(/\n/g, '\n# ')}`;
      if (kind === 'success-guard') decision['run'] = DOCUMENTATION_GATE_DECISION.replace("outcome(name) !== 'success'", 'false');
      if (kind === 'excluded-guard') decision['run'] = DOCUMENTATION_GATE_DECISION.replace("outcome(name) !== 'skipped'", 'false');
      if (kind === 'docs-marker') decision['run'] = DOCUMENTATION_GATE_DECISION.replace("release_eligible !== 'false'", "release_eligible !== 'true'");
      if (kind === 'dependency') gate['needs'] = (gate['needs'] as string[]).filter(name => name !== 'documentation');
      if (kind === 'docs-runner') jobs['documentation']!['runs-on'] = 'self-hosted';
      if (kind === 'docs-condition') jobs['documentation']!['if'] = 'always()';
      if (kind === 'docs-command') (jobs['documentation']!['steps'] as Record<string, unknown>[])[5]!['run'] = 'echo docs';
      if (kind === 'docs-artifact') ((jobs['documentation']!['steps'] as Record<string, unknown>[])[6]!['with'] as Record<string, unknown>)['name'] = 'ashlr-build-${{ github.run_id }}-${{ github.run_attempt }}';
      if (kind === 'missing-gate') delete jobs['merge-gate'];
      if (kind === 'mixed-classifier') (jobs['classify']!['steps'] as Record<string, unknown>[]).push({ name: 'Classify exact ecosystem-only PR', run: 'node .github/scripts/ci-site-lane.mjs' });
      const reader = fixtureReader((endpoint, raw) => {
        const value = withDocumentationJobs(endpoint, raw) as Record<string, unknown>;
        if (kind === 'blob-mismatch' && endpoint.includes('/contents/.github/workflows/ci.yml?')) value['sha'] = 'e'.repeat(40);
        return value;
      }, { workflowBytes: Buffer.from(stringify(workflow)) });
      await expect(verifyPublishedRelease(proposed, reader, NOW)).rejects.toThrow(); expect(reader.npm).not.toHaveBeenCalled();
    });
  function withFrontendJobs(endpoint: string, raw: unknown): unknown {
    const value = withDocumentationJobs(endpoint, raw) as Record<string, unknown>;
    if (endpoint.includes('/runs/20/') && endpoint.includes('/jobs?')) {
      const jobs = value['jobs'] as Record<string, unknown>[];
      const classifier = jobs.find(job => job['name'] === 'Classify PR site lane')!;
      classifier['steps'] = REVIEWED_FRONTEND_CLASSIFIER.steps.map(step => ({ name: step.name, status: 'completed',
        conclusion: ['Node for frontend classification', 'Install frontend classifier parser dependencies'].includes(step.name) ? 'skipped' : 'success' }));
      jobs.push({ id: 904, name: 'Frontend PR (reviewed presentation)', run_id: 20, head_sha: SOURCE,
        status: 'completed', conclusion: 'skipped', labels: ['ubuntu-latest'], steps: [] });
      value['total_count'] = jobs.length;
    }
    return value;
  }
  it('binds frozen frontend topology with dependency install skipped and all fifteen full jobs successful', async () => {
    const reader = fixtureReader(withFrontendJobs, { workflowBytes: qualificationWorkflowBytes(true, true) });
    expect(await verifyPublishedRelease(proposed, reader, NOW)).toMatchObject({ sourceSha: SOURCE, ci: { id: 20, attempt: 1 } });
    expect(reader.github).toHaveBeenCalledWith(`repos/${REPO}/contents/.github/workflows/ci.yml?ref=${SOURCE}`, undefined);
  });
  it.each(['success', 'cancelled', 'missing', 'steps', 'wrong-run', 'wrong-head', 'wrong-runner', 'duplicate',
    'full-skipped', 'full-cancelled', 'full-missing', 'full-step-skipped', 'detect-skipped', 'detect-missing', 'detect-duplicate',
    'node-success', 'node-missing', 'install-success', 'install-cancelled', 'install-missing', 'install-duplicate', 'rerun'])('frontend feedback cannot replace full release qualification: %s', async kind => {
      const reader = fixtureReader((endpoint, raw) => {
        const value = withFrontendJobs(endpoint, raw) as Record<string, unknown>;
        if (endpoint.includes('/runs/20/') && endpoint.includes('/jobs?')) {
          const jobs = value['jobs'] as Record<string, unknown>[];
          const frontend = jobs.find(job => job['name'] === 'Frontend PR (reviewed presentation)')!;
          if (kind === 'success' || kind === 'cancelled') frontend['conclusion'] = kind;
          if (kind === 'missing') jobs.splice(jobs.indexOf(frontend), 1);
          if (kind === 'steps') frontend['steps'] = [{ name: 'frontend', status: 'completed', conclusion: 'success' }];
          if (kind === 'wrong-run') frontend['run_id'] = 99;
          if (kind === 'wrong-head') frontend['head_sha'] = 'e'.repeat(40);
          if (kind === 'wrong-runner') frontend['labels'] = ['self-hosted'];
          if (kind === 'duplicate') jobs.push({ ...frontend });
          if (kind === 'full-skipped' || kind === 'full-cancelled') jobs[0]!['conclusion'] = kind.slice(5);
          if (kind === 'full-missing') jobs.shift();
          if (kind === 'full-step-skipped') (jobs[0]!['steps'] as Record<string, unknown>[])[0]!['conclusion'] = 'skipped';
          for (const [prefix, name] of [['detect', 'Detect reviewed frontend dependency candidate'], ['node', 'Node for frontend classification'], ['install', 'Install frontend classifier parser dependencies']]) {
            const classifier = jobs.find(job => job['name'] === 'Classify PR site lane')!;
            const steps = classifier['steps'] as Record<string, unknown>[]; const step = steps.find(s => s['name'] === name)!;
            if (kind === `${prefix}-missing`) steps.splice(steps.indexOf(step), 1);
            if (kind === `${prefix}-duplicate`) steps.push({ ...step });
            for (const outcome of ['success', 'cancelled', 'skipped']) if (kind === `${prefix}-${outcome}`) step['conclusion'] = outcome;
          }
          value['total_count'] = jobs.length;
        }
        if (kind === 'rerun' && endpoint.endsWith('/actions/runs/20')) value['run_attempt'] = 2;
        return value;
      }, { workflowBytes: qualificationWorkflowBytes(true, true) });
      await expect(verifyPublishedRelease(proposed, reader, NOW)).rejects.toThrow(); expect(reader.npm).not.toHaveBeenCalled();
    });
  it.each(['classifier-condition', 'classifier-install', 'classifier-pin', 'classifier-detect', 'classifier-extra',
    'frontend-condition', 'frontend-command', 'frontend-artifact', 'gate-comment', 'gate-marker', 'gate-needs', 'gate-env',
    'missing-docs', 'missing-gate', 'blob-mismatch'])('rejects unreviewed original frontend workflow bytes: %s', async kind => {
      const workflow = qualificationWorkflow(true, true); const jobs = workflow['jobs'] as Record<string, Record<string, unknown>>;
      const classifierSteps = jobs['classify']!['steps'] as Record<string, unknown>[];
      const install = classifierSteps.find(step => step['name'] === 'Install frontend classifier parser dependencies')!;
      if (kind === 'classifier-condition') install['if'] = 'always()';
      if (kind === 'classifier-install') install['run'] = 'npm ci';
      if (kind === 'classifier-pin') classifierSteps.find(step => step['name'] === 'Node for frontend classification')!['uses'] = 'actions/setup-node@main';
      if (kind === 'classifier-detect') classifierSteps.find(step => step['name'] === 'Detect reviewed frontend dependency candidate')!['run'] = 'echo frontend_candidate=false';
      if (kind === 'classifier-extra') classifierSteps.push({ name: 'Unexpected source step', run: 'echo permitted' });
      if (kind === 'frontend-condition') jobs['frontend']!['if'] = 'always()';
      if (kind === 'frontend-command') (jobs['frontend']!['steps'] as Record<string, unknown>[])[5]!['run'] = 'echo frontend';
      if (kind === 'frontend-artifact') ((jobs['frontend']!['steps'] as Record<string, unknown>[])[6]!['with'] as Record<string, unknown>)['name'] = 'ashlr-build-${{ github.run_id }}-${{ github.run_attempt }}';
      const gate = jobs['merge-gate']!; const decision = (gate['steps'] as Record<string, unknown>[])[0]!;
      if (kind === 'gate-comment') decision['run'] = `echo permitted\n# ${FRONTEND_GATE_DECISION.replace(/\n/g, '\n# ')}`;
      if (kind === 'gate-marker') decision['run'] = FRONTEND_GATE_DECISION.replace("release_eligible !== 'false'", "release_eligible !== 'true'");
      if (kind === 'gate-needs') gate['needs'] = (gate['needs'] as string[]).filter(name => name !== 'frontend');
      if (kind === 'gate-env') decision['env'] = { GATE_NEEDS: '${{ toJSON(needs) }}', NODE_OPTIONS: '--require ./unreviewed.js' };
      if (kind === 'missing-docs') delete jobs['documentation'];
      if (kind === 'missing-gate') delete jobs['merge-gate'];
      const reader = fixtureReader((endpoint, raw) => {
        const value = withFrontendJobs(endpoint, raw) as Record<string, unknown>;
        if (kind === 'blob-mismatch' && endpoint.includes('/contents/.github/workflows/ci.yml?')) value['sha'] = 'e'.repeat(40);
        return value;
      }, { workflowBytes: Buffer.from(stringify(workflow)) });
      await expect(verifyPublishedRelease(proposed, reader, NOW)).rejects.toThrow(); expect(reader.npm).not.toHaveBeenCalled();
    });
  it('refuses ancillary jobs when the exact historical source does not declare them', async () => {
    await expect(verifyPublishedRelease(proposed, fixtureReader(withAncillaryJobs), NOW)).rejects.toThrow('job_inventory_mismatch');
  });
  it.each(['path', 'type', 'size', 'base64', 'digest', 'utf8', 'duplicate-key', 'incomplete-pair', 'site-condition', 'classifier-command'])('refuses unbound or incompatible source workflow %s', async (kind) => {
      const current = qualificationWorkflowBytes();
      let workflowBytes = current;
      if (kind === 'utf8') workflowBytes = Buffer.from([0xff]);
      if (kind === 'duplicate-key') workflowBytes = Buffer.from('name: CI\nname: Other\njobs: {}\n');
      if (kind === 'incomplete-pair') workflowBytes = Buffer.from('name: CI\njobs:\n  classify: {}\n');
      if (kind === 'site-condition') workflowBytes = Buffer.from(current.toString().replace("needs.classify.outputs.lane == 'site'", 'always()'));
      if (kind === 'classifier-command') workflowBytes = Buffer.from(current.toString().replace('node .github/scripts/ci-site-lane.mjs', 'echo site'));
      const reader = fixtureReader((endpoint, raw) => {
        const value = withMergeGateJobs(endpoint, raw) as Record<string, unknown>;
        if (endpoint.includes('/contents/.github/workflows/ci.yml?')) {
          if (kind === 'path') value['path'] = '.github/workflows/other.yml';
          if (kind === 'type') value['type'] = 'symlink';
          if (kind === 'size') value['size'] = Number(value['size']) + 1;
          if (kind === 'base64') value['content'] = 'MB==';
          if (kind === 'digest') value['sha'] = 'e'.repeat(40);
        }
        return value;
      }, { workflowBytes });
      await expect(verifyPublishedRelease(proposed, reader, NOW)).rejects.toThrow();
    });
  it.each(['numeric', 'redirect', 'tree', 'ci-failed', 'audit-failed', 'job-missing', 'step-skipped', 'runner', 'tag-race', 'release-race', 'rerun-race'])('withholds facts for %s', async (kind) => {
    let refs = 0; let releases = 0;
    const reader = fixtureReader((endpoint, raw) => {
      const value = raw as Record<string, unknown>;
      if (endpoint === `repos/${REPO}` && kind === 'numeric') value['id'] = 123;
      if (endpoint === `repos/${REPO}` && kind === 'redirect') value['full_name'] = 'ashlrai/phantom';
      if (endpoint.endsWith(`/git/commits/${SOURCE}`) && kind === 'tree') value['tree'] = { sha: 'e'.repeat(40) };
      if (endpoint.endsWith('/attempts/1') && endpoint.includes(kind === 'audit-failed' ? '/runs/21/' : '/runs/20/') && ['ci-failed', 'audit-failed'].includes(kind)) value['conclusion'] = 'failure';
      if (endpoint.includes('/runs/20/') && endpoint.includes('/jobs?')) {
        const jobs = value['jobs'] as Record<string, unknown>[];
        if (kind === 'job-missing') jobs.pop();
        if (kind === 'step-skipped') (jobs[0]!['steps'] as Record<string, unknown>[])[0]!['conclusion'] = 'skipped';
        if (kind === 'runner') jobs[0]!['labels'] = ['self-hosted'];
      }
      if (endpoint.endsWith('/git/ref/tags/v3.24.3') && ++refs === 2 && kind === 'tag-race') value['object'] = { type: 'commit', sha: 'e'.repeat(40) };
      if (endpoint.endsWith('/releases/tags/v3.24.3') && ++releases === 2 && kind === 'release-race') value['draft'] = true;
      if (endpoint.endsWith('/actions/runs/20') && kind === 'rerun-race') value['run_attempt'] = 2;
      return value;
    });
    await expect(verifyPublishedRelease(proposed, reader, NOW)).rejects.toThrow();
  });
  it('refuses npm version/integrity and arbitrary download hosts', async () => {
    for (const dist of [{ ...pkg.dist, integrity: null }, { ...pkg.dist, tarball: 'https://example.com/package.tgz' }]) {
      const reader = fixtureReader(); reader.npm = async () => ({ ...pkg, dist });
      await expect(verifyPublishedRelease(proposed, reader, NOW)).rejects.toThrow();
    }
  });
  it('public projection never copies provider responses, operational metadata or observation timestamps into stable identity', async () => {
    const reader = fixtureReader((endpoint, raw) => ({ ...(raw as object), ...(endpoint.endsWith('/releases/tags/v3.24.3') ? { body: '/Users/private token=SECRET' } : {}) }));
    const facts = await verifyPublishedRelease(proposed, reader, NOW);
    const draft = publicArticleDraft(facts); expect(JSON.stringify(draft)).not.toMatch(/SECRET|\/Users|observedAt|installed|account/);
    expect(publicArticleDraft({ ...facts, observedAt: new Date(NOW + 1000).toISOString() }).factsDigest).toBe(draft.factsDigest);
  });
  it('production adapter refuses caller-selected hosts before any transport', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch');
    await expect(defaultReleasePublicReader().github('repos/other/repo/releases/latest')).rejects.toThrow();
    await expect(defaultReleasePublicReader().npm('../secret')).rejects.toThrow(); expect(fetcher).not.toHaveBeenCalled();
  });
  it('production npm reader consumes the closed official URL with redirect refusal and never fetches archive bytes', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(pkg), { status: 200 }));
    expect(await defaultReleasePublicReader().npm('3.24.3')).toEqual(pkg);
    expect(fetcher).toHaveBeenCalledTimes(1); expect(fetcher.mock.calls[0]![0]).toBe('https://registry.npmjs.org/@ashlr%2fhub/3.24.3');
    expect(fetcher.mock.calls[0]![1]).toMatchObject({ redirect: 'error', headers: { 'Cache-Control': 'no-cache' } });
  });
});

describe('source-bound release package identity', () => {
  it.each([
    [REPO, '@ashlr/hub'], ['ashlrai/phantom', '@ashlr/hub'], ['ashlrai/phantom', '@ashlr/phantom'],
  ] as const)('selects %s history from exact source package %s, never the repository label', async (repository, packageName) => {
    const bytes = Buffer.from(JSON.stringify({ name: packageName, version: proposed.version, description: 'Phantom · 工程',
      repository: { url: 'https://github.com/ashlrai/ashlr-hub' }, privatePrompt: 'SECRET' }));
    const reader = fixtureReader(undefined, { repository, packageName, packageBytes: bytes });
    const facts = await verifyPublishedRelease({ ...proposed, repository }, reader, NOW);
    const evidence = sourcePackageEvidence(bytes);
    expect(reader.github).toHaveBeenCalledWith(`repos/${repository}/git/trees/${TREE}`, undefined);
    expect(reader.github).toHaveBeenCalledWith(`repos/${repository}/git/blobs/${evidence.blob.sha}`, undefined);
    expect((reader.github as ReturnType<typeof vi.fn>).mock.calls.filter(([path]) => path.includes('/git/trees/'))).toHaveLength(1);
    expect((reader.github as ReturnType<typeof vi.fn>).mock.calls.some(([path]) => path.includes('recursive'))).toBe(false);
    expect(reader.npm).toHaveBeenCalledExactlyOnceWith(proposed.version, undefined, packageName);
    expect(Object.hasOwn(facts, 'packageName')).toBe(packageName === '@ashlr/phantom');
    expect(publicArticleDraft(facts).sources).toContain(`https://www.npmjs.com/package/${packageName}/v/${proposed.version}`);
    expect(JSON.stringify(facts)).not.toMatch(/SECRET|description|repository.*url/);
    expect(publicArticleDraft({ ...facts, observedAt: new Date(NOW + 1000).toISOString() }).factsDigest).toBe(publicArticleDraft(facts).factsDigest);
  });
  it('retains exact legacy fact bytes and digest without a new package property', async () => {
    const facts = await verifyPublishedRelease(proposed, fixtureReader(), NOW);
    const legacy = { ...proposed, sourceSha: SOURCE, mergedSha: MERGED, treeSha: TREE, releaseId: 19,
      publishedAt: '2026-10-07T03:50:00.000Z', observedAt: new Date(NOW).toISOString(),
      ci: { id: 20, attempt: 1 }, audit: { id: 21, attempt: 1 }, packageIntegrity: pkg.dist.integrity,
      assets: [{ name: release.assets[0]!.name, bytes: 30, digest: release.assets[0]!.digest }] };
    expect(JSON.stringify(facts)).toBe(JSON.stringify(legacy));
    expect(publicArticleDraft(facts)).toEqual(publicArticleDraft(legacy));
    expect(publicArticleDraft(facts).factsDigest).toBe('743a721867c1e7bb1368c11d0cb05859920ce22aebe348f40b3d08e812e7c17b');
    expect(Object.hasOwn(publicArticleDraft(facts).facts, 'packageName')).toBe(false);
  });
  it('refuses canonical source under the legacy repository before npm', async () => {
    const reader = fixtureReader(undefined, { packageName: '@ashlr/phantom' });
    await expect(verifyPublishedRelease(proposed, reader, NOW)).rejects.toThrow('canonical release repository');
    expect(reader.npm).not.toHaveBeenCalled();
  });
  it.each(['wrong-tree', 'truncated', 'not-array', 'too-many', 'missing', 'duplicate-package', 'duplicate-root',
    'nested-path', 'symlink', 'submodule', 'directory', 'unknown-mode', 'array-mode', 'zero-size', 'fraction-size', 'oversize', 'bad-sha'])('refuses %s source trees before npm', async kind => {
    const reader = fixtureReader((endpoint, raw) => {
      if (!endpoint.includes('/git/trees/')) return raw;
      const value = raw as { sha: string; truncated: boolean; tree: Record<string, unknown>[] };
      const entry = value.tree[0]!;
      switch (kind) {
        case 'wrong-tree': value.sha = SOURCE; break;
        case 'truncated': value.truncated = true; break;
        case 'not-array': return { ...value, tree: {} };
        case 'too-many': value.tree = Array.from({ length: 10_001 }, (_, i) => ({ path: `file-${i}` })); break;
        case 'missing': value.tree = []; break;
        case 'duplicate-package': value.tree.push({ ...entry }); break;
        case 'duplicate-root': value.tree.push({ path: 'src' }, { path: 'src' }); break;
        case 'nested-path': value.tree.push({ path: 'src/package.json' }); break;
        case 'symlink': entry['mode'] = '120000'; break;
        case 'submodule': entry['type'] = 'commit'; entry['mode'] = '160000'; break;
        case 'directory': entry['type'] = 'tree'; break;
        case 'unknown-mode': entry['mode'] = '100600'; break;
        case 'array-mode': entry['mode'] = ['100644']; break;
        case 'zero-size': entry['size'] = 0; break;
        case 'fraction-size': entry['size'] = 1.5; break;
        case 'oversize': entry['size'] = 1024 * 1024 + 1; break;
        case 'bad-sha': entry['sha'] = '../other'; break;
      }
      return value;
    });
    await expect(verifyPublishedRelease(proposed, reader, NOW)).rejects.toThrow(); expect(reader.npm).not.toHaveBeenCalled();
  });
  it.each(['wrong-sha', 'encoding', 'size', 'space', 'tab', 'alphabet', 'partial', 'padding', 'noncanonical',
    'content-bound', 'raw-size', 'raw-hash'])('refuses %s blob evidence before npm', async kind => {
    const reader = fixtureReader((endpoint, raw) => {
      if (!endpoint.includes('/git/blobs/')) return raw;
      const value = raw as { sha: string; encoding: string; size: number; content: string };
      switch (kind) {
        case 'wrong-sha': value.sha = SOURCE; break;
        case 'encoding': value.encoding = 'utf-8'; break;
        case 'size': value.size++; break;
        case 'space': value.content += ' '; break;
        case 'tab': value.content += '\t'; break;
        case 'alphabet': value.content = '!!!!'; break;
        case 'partial': value.content = 'AAA'; break;
        case 'padding': value.content = 'AAAA===='; break;
        case 'noncanonical': value.content = 'AB=='; break;
        case 'content-bound': value.content = 'A'.repeat(2 * 1024 * 1024 + 1); break;
        case 'raw-size': value.content = Buffer.from('{}').toString('base64'); break;
        case 'raw-hash': value.content = Buffer.from('x'.repeat(value.size)).toString('base64'); break;
      }
      return value;
    });
    await expect(verifyPublishedRelease(proposed, reader, NOW)).rejects.toThrow(); expect(reader.npm).not.toHaveBeenCalled();
  });
  it.each([
    Buffer.from([0xff]), Buffer.from('{bad json'), Buffer.from('[]'),
    Buffer.from(JSON.stringify({ name: '@ashlr/hub-lookalike', version: proposed.version })),
    Buffer.from(JSON.stringify({ name: 'constructor', version: proposed.version })),
    Buffer.from(JSON.stringify({ name: '@ashlr/hub', version: '3.24.4' })),
  ])('refuses hash-valid invalid source package %j without npm or code execution', async packageBytes => {
    const reader = fixtureReader(undefined, { packageBytes });
    await expect(verifyPublishedRelease(proposed, reader, NOW)).rejects.toThrow(); expect(reader.npm).not.toHaveBeenCalled();
  });
  it('rejects noncanonical padding bits even when decoded bytes, length and Git hash match', async () => {
    const reader = fixtureReader((endpoint, raw) => endpoint.includes('/git/blobs/') ? { ...(raw as object), content: 'MB==' } : raw,
      { packageBytes: Buffer.from('0') });
    await expect(verifyPublishedRelease(proposed, reader, NOW)).rejects.toThrow('package Base64');
    expect(reader.npm).not.toHaveBeenCalled();
  });
  it('accepts documented CRLF wrapping and executable regular package mode', async () => {
    const reader = fixtureReader((endpoint, raw) => {
      const value = raw as Record<string, unknown>;
      if (endpoint.includes('/git/trees/')) (value['tree'] as Record<string, unknown>[])[0]!['mode'] = '100755';
      if (endpoint.includes('/git/blobs/')) value['content'] = (value['content'] as string).replaceAll('\n', '\r\n');
      return value;
    });
    expect((await verifyPublishedRelease(proposed, reader, NOW)).packageIntegrity).toBe(pkg.dist.integrity);
  });
  it('draft projection refuses unknown/mixed package identities', async () => {
    const facts = await verifyPublishedRelease(proposed, fixtureReader(), NOW);
    for (const packageName of ['@ashlr/hub', '@ashlr/other', null, {}, ['@ashlr/phantom']]) {
      expect(() => publicArticleDraft({ ...facts, packageName } as never)).toThrow();
    }
    expect(() => publicArticleDraft({ ...facts, packageName: '@ashlr/phantom' })).toThrow();
  });
  it('the production npm adapter supports the finite canonical argument and refuses unknown names before fetch', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    await defaultReleasePublicReader().npm(proposed.version, undefined, '@ashlr/phantom');
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('https://registry.npmjs.org/@ashlr%2fphantom/3.24.3', expect.objectContaining({ redirect: 'error' }));
    fetcher.mockClear();
    for (const name of ['constructor', '@ashlr/hub/../../other', null, {}]) {
      await expect(defaultReleasePublicReader().npm(proposed.version, undefined, name as never)).rejects.toThrow();
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('fresh canonical source unavailability retains durable fences without replay or false publication', async () => {
    configureReleaseArticles(true, 'ashlrai/phantom');
    const ports = deps(fixtureReader(undefined, { repository: 'ashlrai/phantom', packageName: '@ashlr/phantom' }));
    const first = await syncReleaseArticles(ports); expect(first.records[0]!.state).toBe('queued');
    ports.production = async () => true;
    const published = await syncReleaseArticles(ports); expect(published.records[0]!.state).toBe('published');
    ports.reader = fixtureReader((endpoint, raw) => endpoint.includes('/git/trees/') ? { ...(raw as object), truncated: true } : raw,
      { repository: 'ashlrai/phantom', packageName: '@ashlr/phantom' });
    for (let pass = 0; pass < 2; pass++) {
      const row = (await syncReleaseArticles(ports)).records[0]!;
      expect(row.state).toBe('pending-public-verification'); expect(row.attempted).toBe(true);
      expect(row.taskId).toBe(first.records[0]!.taskId); expect(row.digest).toBe(first.records[0]!.digest);
      expect(row.publishedAt).toBe(published.records[0]!.publishedAt);
    }
    expect(ports.reader.npm).not.toHaveBeenCalled(); expect(ports.enqueue).toHaveBeenCalledTimes(1);
  });
});

describe('durable article maintenance uses the normal task lane', () => {
  it.each(['article', 'teaser'])('preserves %s reservations after a persisted enqueue failure and retention', async kind => {
    configureReleaseArticles(true, REPO);
    const ports = deps(); ports.production = async () => kind === 'teaser';
    ports.enrolled = () => [RELEASE_ARTICLE_REPO, RELEASE_TEASER_REPO];
    ports.policy = () => makePolicy({ repos: [RELEASE_ARTICLE_REPO, RELEASE_TEASER_REPO].map((nameWithOwner) => ({ ...makePolicy().repos[0]!, nameWithOwner })) });
    const writer = preferences.writePrivateFileAtomic;
    const fault = vi.spyOn(preferences, 'writePrivateFileAtomic').mockImplementation((file, ...args) => {
      writer(file, ...args);
      if (file === taskQueuePath()) throw new Error('post-persistence fixture failure');
    });
    const first = await syncReleaseArticles(ports);
    fault.mockRestore();
    const record = kind === 'article' ? first.records[0]! : first.records[0]!.teaser;
    expect(record).toMatchObject({ attempted: true, state: 'awaiting-production' });
    const queue = readTaskQueue();
    expect(queue.ok).toBe(true);
    if (!queue.ok) throw new Error(queue.reason);
    expect(queue.tasks).toHaveLength(1);
    expect(queue.tasks[0]!.repo).toBe(kind === 'article' ? RELEASE_ARTICLE_REPO : RELEASE_TEASER_REPO);
    recordTaskDispatch(queue.tasks[0]!.id, { kind: 'produced', proposalId: null }, { nowMs: NOW + 1_000 });
    writeFileSync(taskQueuePath(), JSON.stringify({ v: 1, tasks: [], updatedAt: new Date(NOW).toISOString() }));
    ports.now = () => NOW + 120_000;
    const next = await syncReleaseArticles(ports);
    expect(kind === 'article' ? next.records[0]!.state : next.records[0]!.teaser.state).toBe('awaiting-production');
    expect(ports.enqueue).toHaveBeenCalledTimes(1);
  });
  it('fresh core defaults are canonical without changing saved legacy settings or history', async () => {
    const ports = deps();
    expect(readReleaseArticles()).toEqual({ v: 1, enabled: false, repository: 'ashlrai/phantom', records: [], observation: null });
    expect(existsSync(releaseArticlePaths().directory)).toBe(false);
    expect(configureReleaseArticles(true).repository).toBe('ashlrai/phantom');
    expect(ports.reader.github).not.toHaveBeenCalled(); expect(ports.reader.npm).not.toHaveBeenCalled(); expect(ports.enqueue).not.toHaveBeenCalled();
    configureReleaseArticles(true, REPO);
    await syncReleaseArticles(ports);
    const saved = readReleaseArticles(); const bytes = readFileSync(releaseArticlePaths().file);
    expect(saved.repository).toBe(REPO); expect(saved.records[0]!.proposed).toEqual(proposed);
    expect(saved.records[0]!.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(readReleaseArticles()).toEqual(saved); expect(readFileSync(releaseArticlePaths().file)).toEqual(bytes);
    const disabled = configureReleaseArticles(false);
    expect(disabled.repository).toBe(REPO); expect(disabled.records).toEqual(saved.records); expect(disabled.observation).toEqual(saved.observation);
  });
  it('CLI omitted enable uses the canonical default and verifies that exact release on sync', async () => {
    const ports = deps(fixtureReader(undefined, { repository: 'ashlrai/phantom', packageName: '@ashlr/phantom' }));
    const out: string[] = []; const print = (text: string): void => { out.push(text); };
    expect(await runReleaseArticlesCli(['status', '--json'], ports, print)).toBe(0);
    expect(JSON.parse(out.at(-1)!).repository).toBe('ashlrai/phantom'); expect(existsSync(releaseArticlePaths().directory)).toBe(false);
    expect(await runReleaseArticlesCli(['enable'], ports, print)).toBe(0);
    expect(readReleaseArticles()).toMatchObject({ enabled: true, repository: 'ashlrai/phantom', records: [] });
    expect(ports.reader.github).not.toHaveBeenCalled(); expect(ports.reader.npm).not.toHaveBeenCalled(); expect(ports.enqueue).not.toHaveBeenCalled();
    expect(await runReleaseArticlesCli(['sync', proposed.version, '--json'], ports, print)).toBe(0);
    expect(JSON.parse(out.at(-1)!).records[0]).toMatchObject({ state: 'queued', proposed: { ...proposed, repository: 'ashlrai/phantom' } });
    expect(ports.reader.npm).toHaveBeenCalledWith(proposed.version, undefined, '@ashlr/phantom');
    expect(ports.reader.github).toHaveBeenCalledWith('repos/ashlrai/phantom', undefined);
  });
  it('missing/disabled state is read-only and probes nothing', async () => {
    const ports = deps(); expect(readReleaseArticles().enabled).toBe(false);
    await syncReleaseArticles(ports); expect(ports.reader.github).not.toHaveBeenCalled(); expect(existsSync(releaseArticlePaths().directory)).toBe(false);
  });
  it('enable is not a grant; missing company scope yields a visible draft', async () => {
    configureReleaseArticles(true, REPO); const ports = deps(); ports.policy = () => null;
    const state = await syncReleaseArticles(ports); expect(state.records[0]!.state).toBe('blocked-repository-authority'); expect(ports.enqueue).not.toHaveBeenCalled();
  });
  it('queues a bounded public-data brief using the actual existing private queue', async () => {
    configureReleaseArticles(true, REPO); const ports = deps(); const state = await syncReleaseArticles(ports);
    expect(state.records[0]!.state).toBe('queued'); const queue = readTaskQueue(); expect(queue.ok).toBe(true);
    if (!queue.ok) throw new Error('queue'); expect(queue.tasks).toHaveLength(1); expect(queue.tasks[0]!.repo).toBe(RELEASE_ARTICLE_REPO);
    expect(queue.tasks[0]!.detail.length).toBeLessThan(4000); expect(queue.tasks[0]!.detail).toContain('Task completion is not proof');
    expect(queue.tasks[0]!.detail).not.toContain('/private'); expect(state.records[0]!.taskId).toBe(queue.tasks[0]!.id);
  });
  it('freshly observes again without duplicating active, done or pruned tasks', async () => {
    configureReleaseArticles(true, REPO); const ports = deps(); const first = await syncReleaseArticles(ports);
    await syncReleaseArticles(ports); expect(ports.enqueue).toHaveBeenCalledTimes(1);
    recordTaskDispatch(first.records[0]!.taskId!, { kind: 'produced', proposalId: 'article-proposal' }, { nowMs: NOW });
    const completedQueue = readTaskQueue(); expect(completedQueue.ok && completedQueue.tasks[0]!.status).toBe('done');
    const afterDone = await syncReleaseArticles(ports); expect(afterDone.records[0]!.state).toBe('awaiting-production');
    writeFileSync(taskQueuePath(), JSON.stringify({ v: 1, tasks: [], updatedAt: new Date(NOW).toISOString() }));
    const afterPrune = await syncReleaseArticles(ports); expect(afterPrune.records[0]!.state).toBe('awaiting-production'); expect(ports.enqueue).toHaveBeenCalledTimes(1);
    expect((ports.reader.github as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(40);
  });
  it('never treats producer completion as a deployed article and requires separate live observation', async () => {
    configureReleaseArticles(true, REPO); const ports = deps(); await syncReleaseArticles(ports);
    ports.production = async () => true;
    const live = await syncReleaseArticles(ports); expect(live.records[0]!.state).toBe('published'); expect(live.records[0]!.publishedAt).not.toBeNull();
  });
  it('real production observation binds the public marker and canonical page; a generic success JSON proves nothing', async () => {
    const draft = publicArticleDraft(await verifyPublishedRelease(proposed, fixtureReader(), NOW));
    const ports = defaultReleaseArticlesDeps();
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => new Response(String(url) === draft.evidenceUrl ?
      JSON.stringify({ canonical: draft.canonical, factsDigest: draft.factsDigest, releaseKey: draft.releaseKey, v: 1 }) :
      `<link rel="canonical" href="${draft.canonical}"><a href="${draft.evidenceUrl}">Evidence</a><a href="${draft.sources[0]}">Release</a>`, { status: 200 }));
    expect(await ports.production(draft)).toBe(true); expect(fetcher).toHaveBeenCalledTimes(2);
    fetcher.mockResolvedValue(new Response(JSON.stringify({ ok: true, success: true }), { status: 200 }));
    expect(await ports.production(draft)).toBe(false);
    await expect(ports.production({ ...draft, canonical: 'https://evil.example/' })).rejects.toThrow();
  });
  it('canonical publication queues a distinct authorized teaser, and pruned teaser tasks do not replay', async () => {
    configureReleaseArticles(true, REPO); const ports = deps(); ports.production = async () => true;
    ports.enrolled = () => [RELEASE_ARTICLE_REPO, RELEASE_TEASER_REPO];
    ports.policy = () => makePolicy({ repos: [RELEASE_ARTICLE_REPO, RELEASE_TEASER_REPO].map((nameWithOwner) => ({ ...makePolicy().repos[0]!, nameWithOwner })) });
    const state = await syncReleaseArticles(ports); expect(state.records[0]!.state).toBe('published'); expect(state.records[0]!.teaser.state).toBe('queued');
    const queue = readTaskQueue(); expect(queue.ok && queue.tasks[0]!.repo).toBe(RELEASE_TEASER_REPO);
    writeFileSync(taskQueuePath(), JSON.stringify({ v: 1, tasks: [], updatedAt: new Date(NOW).toISOString() }));
    const later = await syncReleaseArticles(ports); expect(later.records[0]!.teaser.state).toBe('awaiting-production'); expect(ports.enqueue).toHaveBeenCalledTimes(1);
  });
  it('without teaser repo authority a published company article stays published while teaser is explicitly blocked', async () => {
    configureReleaseArticles(true, REPO); const ports = deps(); ports.production = async () => true;
    const state = await syncReleaseArticles(ports); expect(state.records[0]!.state).toBe('published');
    expect(state.records[0]!.teaser.state).toBe('blocked-repository-authority'); expect(ports.enqueue).not.toHaveBeenCalled();
  });
  it('previous canonical publication becomes awaiting-production when current live proof and queue are unavailable', async () => {
    configureReleaseArticles(true, REPO); const ports = deps(); ports.production = async () => true;
    const prior = await syncReleaseArticles(ports); expect(prior.records[0]!.state).toBe('published');
    ports.production = async () => false; ports.queue = () => ({ ok: false, reason: 'unreadable' });
    const current = await syncReleaseArticles(ports); expect(current.records[0]!.state).toBe('awaiting-production');
    expect(current.records[0]!.publishedAt).toBe(prior.records[0]!.publishedAt); expect(ports.enqueue).not.toHaveBeenCalled();
  });
  it('previous teaser publication becomes awaiting-production on an unreadable queue while canonical article stays live', async () => {
    configureReleaseArticles(true, REPO); const ports = deps(); ports.production = async () => true; ports.teaserProduction = async () => true;
    const prior = await syncReleaseArticles(ports); expect(prior.records[0]!.teaser.state).toBe('published');
    ports.teaserProduction = async () => false; ports.queue = () => ({ ok: false, reason: 'unreadable' });
    const current = await syncReleaseArticles(ports); expect(current.records[0]!.state).toBe('published');
    expect(current.records[0]!.teaser.state).toBe('awaiting-production'); expect(ports.enqueue).not.toHaveBeenCalled();
  });
  it.each(['canonical-unavailable', 'facts-unavailable'] as const)('prior article and teaser publication lose current publication labels when %s without replay', async (failure) => {
    configureReleaseArticles(true, REPO); const ports = deps(); ports.production = async () => true; ports.teaserProduction = vi.fn(async () => true);
    ports.enrolled = () => [RELEASE_ARTICLE_REPO, RELEASE_TEASER_REPO];
    ports.policy = () => makePolicy({ repos: [RELEASE_ARTICLE_REPO, RELEASE_TEASER_REPO].map((nameWithOwner) => ({ ...makePolicy().repos[0]!, nameWithOwner })) });
    const prior = await syncReleaseArticles(ports); expect(prior.records[0]!.state).toBe('published');
    expect(prior.records[0]!.teaser.state).toBe('published'); expect(prior.records[0]!.teaser.taskId).toBeNull();
    ports.teaserProduction = vi.fn(async () => true);
    if (failure === 'canonical-unavailable') ports.production = async () => { throw new Error('unavailable'); };
    else ports.reader.npm = async () => { throw new Error('unavailable'); };
    for (let pass = 0; pass < 2; pass++) {
      const current = await syncReleaseArticles(ports); const row = current.records[0]!;
      expect(row.state).toBe(failure === 'canonical-unavailable' ? 'awaiting-production' : 'pending-public-verification');
      expect(row.teaser.state).toBe('awaiting-production'); expect(row.teaser).toEqual({ ...prior.records[0]!.teaser, state: 'awaiting-production' });
      expect(row.attempted).toBe(true); expect(row.publishedAt).toBe(prior.records[0]!.publishedAt);
      expect(ports.teaserProduction).not.toHaveBeenCalled(); expect(ports.enqueue).not.toHaveBeenCalled();
    }
  });
  it('a previously published teaser without a task retains its no-replay fence through repeated failed link observations', async () => {
    configureReleaseArticles(true, REPO); const ports = deps(); ports.production = async () => true; ports.teaserProduction = async () => true;
    ports.enrolled = () => [RELEASE_ARTICLE_REPO, RELEASE_TEASER_REPO];
    ports.policy = () => makePolicy({ repos: [RELEASE_ARTICLE_REPO, RELEASE_TEASER_REPO].map((nameWithOwner) => ({ ...makePolicy().repos[0]!, nameWithOwner })) });
    const prior = await syncReleaseArticles(ports); expect(prior.records[0]!.teaser.taskId).toBeNull();
    ports.teaserProduction = async () => false;
    for (let pass = 0; pass < 2; pass++) {
      const current = await syncReleaseArticles(ports); expect(current.records[0]!.teaser.state).toBe('awaiting-production');
      expect(current.records[0]!.teaser.attempted).toBe(true); expect(ports.enqueue).not.toHaveBeenCalled();
    }
  });
  it.each(['failed', 'cancelled'] as const)('retained %s article and teaser tasks are terminal holds, not active queue or automatic replay', async (status) => {
    configureReleaseArticles(true, REPO); const ports = deps(); const article = await syncReleaseArticles(ports);
    const queue = readTaskQueue(); if (!queue.ok) throw new Error('queue');
    queue.tasks[0]!.status = status;
    writeFileSync(taskQueuePath(), JSON.stringify({ v: 1, tasks: queue.tasks, updatedAt: new Date(NOW).toISOString() }));
    const held = await syncReleaseArticles(ports); expect(held.records[0]!.state).toBe('awaiting-production');
    expect(held.records[0]!.reason).toContain(`article task ${status}`); expect(ports.enqueue).toHaveBeenCalledTimes(1);
    expect(held.records[0]!.taskId).toBe(article.records[0]!.taskId);
    ports.production = async () => true;
    ports.enrolled = () => [RELEASE_ARTICLE_REPO, RELEASE_TEASER_REPO];
    ports.policy = () => makePolicy({ repos: [RELEASE_ARTICLE_REPO, RELEASE_TEASER_REPO].map((nameWithOwner) => ({ ...makePolicy().repos[0]!, nameWithOwner })) });
    await syncReleaseArticles(ports);
    const withTeaser = readTaskQueue(); if (!withTeaser.ok) throw new Error('queue');
    const teaser = withTeaser.tasks.find((task) => task.repo === RELEASE_TEASER_REPO)!; teaser.status = status;
    writeFileSync(taskQueuePath(), JSON.stringify({ v: 1, tasks: withTeaser.tasks, updatedAt: new Date(NOW).toISOString() }));
    const heldTeaser = await syncReleaseArticles(ports); expect(heldTeaser.records[0]!.teaser.state).toBe('awaiting-production');
    expect(heldTeaser.records[0]!.reason).toContain(`teaser task ${status}`); expect(ports.enqueue).toHaveBeenCalledTimes(2);
  });
  it('changed release facts cannot retain a prior published label while the original correction producer is active', async () => {
    configureReleaseArticles(true, REPO); const ports = deps(); const first = await syncReleaseArticles(ports);
    ports.production = async () => true; await syncReleaseArticles(ports);
    ports.production = async () => false;
    ports.reader = fixtureReader((endpoint, raw) => endpoint.endsWith('/releases/tags/v3.24.3') ? { ...(raw as object), assets: [{ ...release.assets[0]!, digest: `sha256:${'e'.repeat(64)}` }] } : raw);
    const held = await syncReleaseArticles(ports); expect(held.records[0]!.state).toBe('awaiting-production');
    expect(held.records[0]!.reason).toContain('still active'); expect(held.records[0]!.taskId).toBe(first.records[0]!.taskId);
    expect(ports.enqueue).toHaveBeenCalledTimes(1);
  });
  it('a correction waits for the original active task then preserves the canonical URL and creates one correction', async () => {
    configureReleaseArticles(true, REPO); const ports = deps(); const first = await syncReleaseArticles(ports);
    ports.reader = fixtureReader((endpoint, raw) => endpoint.endsWith('/releases/tags/v3.24.3') ? { ...(raw as object), assets: [{ ...release.assets[0]!, digest: `sha256:${'e'.repeat(64)}` }] } : raw);
    const waiting = await syncReleaseArticles(ports); expect(waiting.records[0]!.reason).toContain('still active'); expect(ports.enqueue).toHaveBeenCalledTimes(1);
    recordTaskDispatch(first.records[0]!.taskId!, { kind: 'produced', proposalId: 'original' }, { nowMs: NOW });
    const corrected = await syncReleaseArticles(ports); expect(corrected.records[0]!.digest).not.toBe(first.records[0]!.digest); expect(ports.enqueue).toHaveBeenCalledTimes(2);
    const queue = readTaskQueue(); expect(queue.ok && queue.tasks.every((task) => task.detail.includes('https://ashlr.ai/news/phantom-release-3-24-3'))).toBe(true);
    await syncReleaseArticles(ports); expect(ports.enqueue).toHaveBeenCalledTimes(2);
  });
  it('a crash after actual enqueue is recovered from the normal queue without creating another task', async () => {
    configureReleaseArticles(true, REPO); const ports = deps(); const insert = ports.enqueue;
    ports.enqueue = (input) => { insert(input); throw new Error('crash after queue insertion'); };
    await expect(syncReleaseArticles(ports)).rejects.toThrow('crash'); expect(readReleaseArticles().records[0]!.state).toBe('enqueueing');
    ports.enqueue = vi.fn((input) => insert(input)); const recovered = await syncReleaseArticles(ports);
    expect(recovered.records[0]!.state).toBe('queued'); expect(ports.enqueue).not.toHaveBeenCalled();
  });
  it('Stop before work performs no probes; grant/Stop epoch changes across awaits withhold enqueue', async () => {
    configureReleaseArticles(true, REPO); const stopped = deps(); stopped.stopped = () => true;
    await syncReleaseArticles(stopped); expect(stopped.reader.github).not.toHaveBeenCalled();
    for (const kind of ['grant', 'epoch', 'enrollment', 'disable'] as const) {
      configureReleaseArticles(true, REPO); const ports = deps();
      ports.production = async () => {
        if (kind === 'grant') ports.policy = () => null;
        if (kind === 'epoch') ports.stopEpoch = () => 'changed';
        if (kind === 'enrollment') ports.enrolled = () => [];
        if (kind === 'disable') configureReleaseArticles(false);
        return false;
      };
      const state = await syncReleaseArticles(ports); expect(ports.enqueue).not.toHaveBeenCalled();
      if (kind !== 'disable') expect(state.records[0]!.state).toBe('blocked-repository-authority');
    }
  });
  it('unavailable latest or invalid qualification becomes pending, never published', async () => {
    configureReleaseArticles(true, REPO); const ports = deps(); ports.reader.github = async () => { throw new Error('private token should never escape'); };
    const state = await syncReleaseArticles(ports); expect(state.observation!.state).toBe('pending-public-verification');
    expect(JSON.stringify(state)).not.toContain('private token'); expect(ports.enqueue).not.toHaveBeenCalled();
  });
  it('a prior ambiguous crash is held instead of replaying a potentially completed enqueue', async () => {
    configureReleaseArticles(true, REPO); const ports = deps(); const facts = await verifyPublishedRelease(proposed, ports.reader, NOW);
    importProposedRelease(proposed); const manifest = readReleaseArticles(); manifest.records[0]!.digest = publicArticleDraft(facts).factsDigest; manifest.records[0]!.state = 'enqueueing'; manifest.records[0]!.attempted = true;
    writeFileSync(releaseArticlePaths().file, JSON.stringify(manifest));
    const state = await syncReleaseArticles(ports); expect(state.records[0]!.state).toBe('awaiting-production'); expect(ports.enqueue).not.toHaveBeenCalled();
  });
  it('legacy V1 enqueueing records migrate their uncertain fence on read without status writes or duplicate replay', async () => {
    configureReleaseArticles(true, REPO); const ports = deps(); const facts = await verifyPublishedRelease(proposed, ports.reader, NOW);
    importProposedRelease(proposed); const manifest = readReleaseArticles();
    manifest.records[0]!.digest = publicArticleDraft(facts).factsDigest; manifest.records[0]!.state = 'enqueueing';
    manifest.records[0]!.teaser = { digest: publicArticleDraft(facts).factsDigest, state: 'enqueueing', taskId: null, attempted: true };
    const { attempted: _attempted, teaser, ...oldRecord } = manifest.records[0]!;
    const { attempted: _teaserAttempted, ...oldTeaser } = teaser;
    const bytes = JSON.stringify({ ...manifest, records: [{ ...oldRecord, teaser: oldTeaser }] });
    writeFileSync(releaseArticlePaths().file, bytes);
    const read = readReleaseArticles(); expect(read.records[0]!.attempted).toBe(true); expect(read.records[0]!.teaser.attempted).toBe(true);
    expect(readFileSync(releaseArticlePaths().file, 'utf8')).toBe(bytes);
    const held = await syncReleaseArticles(ports); expect(held.records[0]!.state).toBe('awaiting-production'); expect(ports.enqueue).not.toHaveBeenCalled();
    ports.production = async () => true;
    const teaserHeld = await syncReleaseArticles(ports); expect(teaserHeld.records[0]!.teaser.state).toBe('awaiting-production'); expect(ports.enqueue).not.toHaveBeenCalled();
  });
  it('failed fresh verification does not erase an uncertain reservation before a later healthy observation', async () => {
    configureReleaseArticles(true, REPO); const ports = deps(); const facts = await verifyPublishedRelease(proposed, ports.reader, NOW);
    importProposedRelease(proposed); const manifest = readReleaseArticles(); manifest.records[0]!.digest = publicArticleDraft(facts).factsDigest;
    manifest.records[0]!.state = 'enqueueing'; manifest.records[0]!.attempted = true;
    writeFileSync(releaseArticlePaths().file, JSON.stringify(manifest));
    ports.reader.npm = async () => { throw new Error('unavailable'); };
    const pending = await syncReleaseArticles(ports); expect(pending.records[0]!.state).toBe('pending-public-verification'); expect(pending.records[0]!.attempted).toBe(true);
    ports.reader = fixtureReader(); const recovered = await syncReleaseArticles(ports);
    expect(recovered.records[0]!.state).toBe('awaiting-production'); expect(ports.enqueue).not.toHaveBeenCalled();
  });
  it('unreadable task queue does not enqueue duplicates or reinterpret an error as zero work', async () => {
    configureReleaseArticles(true, REPO); const ports = deps(); ports.queue = () => ({ ok: false, reason: 'fixture broken queue' });
    const state = await syncReleaseArticles(ports); expect(state.records[0]!.reason).toContain('unreadable'); expect(ports.enqueue).not.toHaveBeenCalled();
  });
  it('corrupt/symlink manifests refuse reads rather than returning empty', () => {
    configureReleaseArticles(true, REPO); const path = releaseArticlePaths().file; writeFileSync(path, '{broken'); expect(() => readReleaseArticles()).toThrow();
  });
  it('an unsafe storage ancestor cannot be followed to enable maintenance', () => {
    const elsewhere = join(home.home(), 'elsewhere'); mkdirSync(elsewhere); symlinkSync(elsewhere, join(home.home(), '.ashlr'), 'dir');
    expect(() => readReleaseArticles()).toThrow(); expect(() => configureReleaseArticles(true)).toThrow(); expect(existsSync(join(elsewhere, 'release-articles', 'manifest.json'))).toBe(false);
  });
  // Exercise the real Linux adapter contract on every host: POSIX metadata is
  // checked by this caller, unlike the Darwin/Windows ACL adapter branches.
  function callerCheckedAssurance(): void {
    const actual = privateStorage.assurePrivateStoragePath;
    vi.spyOn(privateStorage, 'assurePrivateStoragePath').mockImplementation((path, kind, mode, options) =>
      actual(path, kind, mode, { ...options, platform: 'linux' }));
  }
  it.each(['.ashlr', 'release-articles'])('rejects a missing manifest under a symlinked %s with caller-checked assurance', (part) => {
    callerCheckedAssurance(); const elsewhere = join(home.home(), 'elsewhere'); mkdirSync(elsewhere, { mode: 0o700 });
    if (part === 'release-articles') mkdirSync(join(home.home(), '.ashlr'), { mode: 0o700 });
    symlinkSync(elsewhere, part === '.ashlr' ? join(home.home(), part) : releaseArticlePaths().directory, 'dir');
    expect(() => readReleaseArticles()).toThrow(/unsafe/);
    expect(() => configureReleaseArticles(true)).toThrow(/unsafe/);
    expect(existsSync(join(elsewhere, 'manifest.json'))).toBe(false);
    expect(existsSync(join(elsewhere, 'release-articles'))).toBe(false);
  });
  it('rejects an existing enabled manifest reached through an ancestor symlink on the caller-checked path', () => {
    configureReleaseArticles(true, REPO); const elsewhere = join(home.home(), 'elsewhere');
    renameSync(join(home.home(), '.ashlr'), elsewhere); symlinkSync(elsewhere, join(home.home(), '.ashlr'), 'dir');
    callerCheckedAssurance(); expect(() => readReleaseArticles()).toThrow(/unsafe/);
    expect(() => configureReleaseArticles(false)).toThrow(/unsafe/);
    expect(JSON.parse(readFileSync(join(elsewhere, 'release-articles', 'manifest.json'), 'utf8')).enabled).toBe(true);
  });
  it('refuses dangling ancestors rather than reporting safely missing configuration', () => {
    callerCheckedAssurance(); symlinkSync(join(home.home(), 'does-not-exist'), join(home.home(), '.ashlr'), 'dir');
    expect(() => readReleaseArticles()).toThrow(/unsafe/);
    expect(() => configureReleaseArticles(true)).toThrow(/unsafe/);
    expect(existsSync(join(home.home(), 'does-not-exist'))).toBe(false);
  });
  it('keeps truly missing state observational without creating or changing directories', () => {
    callerCheckedAssurance(); expect(readReleaseArticles().enabled).toBe(false);
    expect(existsSync(join(home.home(), '.ashlr'))).toBe(false);
    mkdirSync(join(home.home(), '.ashlr'), { mode: 0o700 });
    const before = lstatSync(join(home.home(), '.ashlr'), { bigint: true });
    expect(readReleaseArticles().enabled).toBe(false);
    expect(existsSync(releaseArticlePaths().directory)).toBe(false);
    const after = lstatSync(join(home.home(), '.ashlr'), { bigint: true });
    expect(after.ino).toBe(before.ino); expect(after.mode).toBe(before.mode); expect(after.ctimeNs).toBe(before.ctimeNs);
  });
  it('refuses hard-linked manifest authority on the caller-checked path', () => {
    configureReleaseArticles(true, REPO); callerCheckedAssurance();
    linkSync(releaseArticlePaths().file, join(home.home(), 'second-manifest.json'));
    expect(() => readReleaseArticles()).toThrow(/unsafe/);
  });
  it('refuses a manifest replaced during platform assurance without applying the replacement', () => {
    configureReleaseArticles(true, REPO); const { file } = releaseArticlePaths(); const old = readFileSync(file, 'utf8');
    const actual = privateStorage.assurePrivateStoragePath;
    vi.spyOn(privateStorage, 'assurePrivateStoragePath').mockImplementation((path, kind, mode, options) => {
      const proof = actual(path, kind, mode, { ...options, platform: 'linux' });
      if (path === file) { renameSync(file, `${file}.old`); writeFileSync(file, old.replace('"enabled":true', '"enabled":false'), { mode: 0o600 }); }
      return proof;
    });
    expect(() => readReleaseArticles()).toThrow(/unsafe/);
  });
  it('refuses a manifest replaced during capped reading instead of accepting old authority', () => {
    configureReleaseArticles(true, REPO); callerCheckedAssurance(); const { file } = releaseArticlePaths();
    const actual = preferences.readPrivateFileCapped;
    vi.spyOn(preferences, 'readPrivateFileCapped').mockImplementation((path, bound) => {
      const bytes = actual(path, bound);
      renameSync(path, `${path}.old`); writeFileSync(path, bytes!.text.replace('"enabled":true', '"enabled":false'), { mode: 0o600 });
      return bytes;
    });
    expect(() => readReleaseArticles()).toThrow(/changed during read/);
    expect(JSON.parse(readFileSync(file, 'utf8')).enabled).toBe(false);
  });
  it('keeps existing unsafe POSIX modes unchanged during a refused observational read', () => {
    configureReleaseArticles(true, REPO); const directory = releaseArticlePaths().directory;
    if (process.platform === 'win32') {
      // Windows modes are not its authority boundary; its existing ACL helper
      // must refuse this same read rather than substituting Unix chmod rules.
      vi.spyOn(privateStorage, 'assurePrivateStoragePath').mockReturnValue({ ok: false, reason: 'untrusted-ancestor-owner' });
      expect(() => readReleaseArticles()).toThrow(/unsafe/);
    } else {
      callerCheckedAssurance(); chmodSync(directory, 0o722);
      const before = lstatSync(directory, { bigint: true });
      expect(() => readReleaseArticles()).toThrow(/unsafe/);
      expect(lstatSync(directory, { bigint: true }).mode).toBe(before.mode);
    }
  });
  it('does not reinterpret disappearance during platform assurance as safely missing state', () => {
    mkdirSync(join(home.home(), '.ashlr'), { mode: 0o700 }); const actual = privateStorage.assurePrivateStoragePath;
    vi.spyOn(privateStorage, 'assurePrivateStoragePath').mockImplementation((path, kind, mode, options) => {
      const proof = actual(path, kind, mode, { ...options, platform: 'linux' });
      renameSync(path, `${path}.removed`); return proof;
    });
    expect(() => readReleaseArticles()).toThrow(/unsafe/);
    expect(existsSync(releaseArticlePaths().directory)).toBe(false);
  });
  it('rechecks inspected parents before accepting a missing manifest', () => {
    mkdirSync(releaseArticlePaths().directory, { recursive: true, mode: 0o700 }); const actual = privateStorage.assurePrivateStoragePath;
    const elsewhere = join(home.home(), 'elsewhere'); const parent = join(home.home(), '.ashlr'); const directory = releaseArticlePaths().directory;
    vi.spyOn(privateStorage, 'assurePrivateStoragePath').mockImplementation((path, kind, mode, options) => {
      const proof = actual(path, kind, mode, { ...options, platform: 'linux' });
      if (path === directory) { renameSync(parent, elsewhere); symlinkSync(elsewhere, parent, 'dir'); }
      return proof;
    });
    expect(() => readReleaseArticles()).toThrow(/changed during read/);
    expect(existsSync(join(elsewhere, 'release-articles', 'manifest.json'))).toBe(false);
  });
  it('rechecks parent inodes after reading even when the leaf inode remains unchanged', () => {
    configureReleaseArticles(true, REPO); callerCheckedAssurance(); const { file } = releaseArticlePaths();
    const before = lstatSync(file, { bigint: true }); const actual = preferences.readPrivateFileCapped;
    vi.spyOn(preferences, 'readPrivateFileCapped').mockImplementation((path, bound) => {
      const bytes = actual(path, bound); const parent = join(home.home(), '.ashlr'); const elsewhere = join(home.home(), 'elsewhere');
      renameSync(parent, elsewhere); symlinkSync(elsewhere, parent, 'dir'); return bytes;
    });
    expect(() => readReleaseArticles()).toThrow(/changed during read/);
    expect(lstatSync(file, { bigint: true }).ino).toBe(before.ino);
  });
  it('unknown private manifest fields are refused rather than exported into CLI output', () => {
    configureReleaseArticles(true, REPO); const manifest = readReleaseArticles();
    writeFileSync(releaseArticlePaths().file, JSON.stringify({ ...manifest, token: 'SECRET' }));
    expect(() => readReleaseArticles()).toThrow();
  });
  it('the reviewed repository rename keeps one content identity without granting the renamed label', () => {
    configureReleaseArticles(true, REPO); configureReleaseArticles(false);
    const original = importProposedRelease(proposed);
    expect(importProposedRelease({ ...proposed, repository: 'ashlrai/phantom' })).toEqual(original);
    expect(readReleaseArticles().records).toHaveLength(1);
    expect(readReleaseArticles().enabled).toBe(false);
    expect(readReleaseArticles().repository).toBe(REPO);
  });
  it('CLI status/enable/import/sync/disable use the same real lifecycle and reject unknown imports', async () => {
    const ports = deps(); const out: string[] = []; const print = (text: string): void => { out.push(text); };
    expect(await runReleaseArticlesCli(['status', '--json'], ports, print)).toBe(0); expect(existsSync(releaseArticlePaths().directory)).toBe(false);
    expect(await runReleaseArticlesCli(['enable', REPO], ports, print)).toBe(0);
    const file = join(home.home(), 'proposed.json'); writeFileSync(file, JSON.stringify(proposed));
    expect(await runReleaseArticlesCli(['import', file], ports, print)).toBe(0);
    expect(await runReleaseArticlesCli(['sync', '3.24.3', '--json'], ports, print)).toBe(0);
    expect(JSON.parse(out.at(-1)!).records[0].state).toBe('queued');
    expect(await runReleaseArticlesCli(['disable'], ports, print)).toBe(0); expect(readReleaseArticles().enabled).toBe(false);
    writeFileSync(file, JSON.stringify({ ...proposed, success: true })); expect(await runReleaseArticlesCli(['import', file], ports, print)).toBe(1);
    expect(await runReleaseArticlesCli(['publish-now'], ports, print)).toBe(2);
  });
  it('public CI claim policy matches the existing producer job policy, not caller-authored JSON', async () => {
    const module = await import(pathToFileURL(join(process.cwd(), 'scripts/hosted-build-artifact.mjs')).href) as { requiredJobPolicy(root: string): { name: string; labels: string[]; steps: string[] }[] };
    expect(RELEASE_CI_JOBS.map((name) => ({ name, labels: releaseRequiredLabels(name), steps: releaseRequiredSteps(name) }))).toEqual(module.requiredJobPolicy(process.cwd()));
    const ci = readFileSync(join(process.cwd(), '.github/workflows/ci.yml'), 'utf8');
    const audit = readFileSync(join(process.cwd(), '.github/workflows/dependency-audit.yml'), 'utf8');
    for (const name of RELEASE_CI_JOBS) for (const step of releaseRequiredSteps(name)) expect(ci).toContain(`name: ${step}\n`);
    for (const step of releaseRequiredSteps('Dependency audit (root + Raycast)')) expect(audit).toContain(`name: ${step}\n`);
  });
});

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

describe('release gap report', () => {
  it('groups first-parent changes after the published version and excludes its history', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'release-gap-')); directories.push(directory);
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-q'); git('config', 'user.email', 'fixture@example.invalid'); git('config', 'user.name', 'Fixture');
    const commit = (subject: string): string => {
      writeFileSync(join(directory, 'file'), subject); git('add', 'file'); git('commit', '-q', '-m', subject); return git('rev-parse', 'HEAD');
    };
    commit('feat: already published'); git('tag', 'v1.2.3');
    const fix = commit('fix(cli)!: repair output');
    const feature = commit('feat: add report (#12)');
    const other = commit('ordinary change');
    const report = await releaseGapReport(directory, undefined, '1.2.3');
    expect(report).toEqual({ version: '1.2.3', tag: 'v1.2.3', head: other, groups: {
      other: [{ sha: other, subject: 'ordinary change' }],
      feat: [{ sha: feature, subject: 'feat: add report (#12)' }],
      fix: [{ sha: fix, subject: 'fix(cli)!: repair output' }],
    } });
    await expect(releaseGapReport(directory, undefined, '1.2.4')).rejects.toThrow();
    await expect(releaseGapReport(directory, undefined, '../bad')).rejects.toThrow();
  });
});


describe('full CI run selection and withheld reason codes', () => {
  const FAKE_TOKEN = ['ghp', 'FAKE'.repeat(9)].join('_');
  const roleJobs = (runId: number, conclusion: string) => ({ total_count: RELEASE_CI_JOBS.length, jobs: RELEASE_CI_JOBS.map((name, index) => ({
    id: 500 + index, name, run_id: runId, head_sha: SOURCE, status: 'completed', conclusion, labels: ['ubuntu-latest'], steps: [] })) });
  const gateRun = { id: 30, run_attempt: 1, head_sha: SOURCE, path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'success', event: 'workflow_dispatch' };
  function withReleaseGateRun(extra?: (endpoint: string, value: unknown) => unknown, keepFull = true) {
    return (endpoint: string, raw: unknown): unknown => {
      const value = raw as Record<string, unknown>;
      if (endpoint.includes('/actions/workflows/ci.yml/runs')) {
        value['workflow_runs'] = [gateRun, ...(keepFull ? value['workflow_runs'] as unknown[] : [])]; value['total_count'] = (value['workflow_runs'] as unknown[]).length;
        return value;
      }
      if (endpoint.includes('/runs/30/') && endpoint.includes('/jobs?')) return roleJobs(30, 'skipped');
      return extra ? extra(endpoint, value) : value;
    };
  }
  it('(a) a newer release-gate run does not hide the older full run', async () => {
    const facts = await verifyPublishedRelease(proposed, fixtureReader(withReleaseGateRun()), NOW);
    expect(facts.ci).toEqual({ id: 20, attempt: 1 });
  });
  it('(b) a release-gate run alone is withheld with no_full_ci_run and never substituted', async () => {
    const reader = fixtureReader(withReleaseGateRun(undefined, false));
    const error = await verifyPublishedRelease(proposed, reader, NOW).catch((caught: unknown) => caught);
    expect(withholdReason(error)).toBe('no_full_ci_run');
    expect(reader.npm).not.toHaveBeenCalled();
    const ports = deps(fixtureReader(withReleaseGateRun(undefined, false), { repository: 'ashlrai/phantom', packageName: '@ashlr/phantom' })); const print = vi.fn();
    expect(await runReleaseArticlesCli(['metadata', '--json'], ports, print)).toBe(1);
    expect(JSON.parse(print.mock.calls[0]![0])).toMatchObject({ ok: false, code: 'no_full_ci_run' });
  });
  it('(c) a full run missing one inventory job is withheld with job_inventory_mismatch', async () => {
    const reader = fixtureReader((endpoint, raw) => {
      const value = raw as Record<string, unknown>;
      if (endpoint.includes('/runs/20/') && endpoint.includes('/jobs?')) { (value['jobs'] as unknown[]).pop(); value['total_count'] = (value['jobs'] as unknown[]).length; }
      return value;
    });
    expect(withholdReason(await verifyPublishedRelease(proposed, reader, NOW).catch((caught: unknown) => caught))).toBe('job_inventory_mismatch');
  });
  it('a failed newer full run is not hidden by an older green one', async () => {
    const failedFull = { ...gateRun, id: 40, conclusion: 'failure', event: 'push' };
    const reader = fixtureReader((endpoint, raw) => {
      const value = raw as Record<string, unknown>;
      if (endpoint.includes('/actions/workflows/ci.yml/runs')) { value['workflow_runs'] = [failedFull, ...(value['workflow_runs'] as unknown[])]; value['total_count'] = 2; return value; }
      if (endpoint.includes('/runs/40/') && endpoint.includes('/jobs?')) return roleJobs(40, 'failure');
      return value;
    });
    expect(withholdReason(await verifyPublishedRelease(proposed, reader, NOW).catch((caught: unknown) => caught))).toBe('full_ci_not_green');
  });
  it('an unreviewed ci.yml is withheld with ci_workflow_unpinned before any run is read', async () => {
    const reader = fixtureReader(undefined, { workflowBytes: Buffer.from('name: CI\njobs:\n  classify:\n    name: Classify PR site lane\n') });
    expect(withholdReason(await verifyPublishedRelease(proposed, reader, NOW).catch((caught: unknown) => caught))).toBe('ci_workflow_unpinned');
  });
  it('CLI output carries only a fixed reason code, never a thrown message or a token-shaped string', async () => {
    const reader: ReleasePublicReader = { github: vi.fn(async () => { throw new Error(['Bearer', FAKE_TOKEN, 'https://api.github.com/x?token=' + FAKE_TOKEN].join(' ')); }),
      npm: vi.fn(async () => { throw new Error(FAKE_TOKEN); }) };
    for (const args of [['metadata', '--json'], ['metadata']]) {
      const print = vi.fn();
      expect(await runReleaseArticlesCli(args, deps(reader), print)).toBe(1);
      const output = print.mock.calls.map(call => String(call[0])).join('\n');
      expect(output).not.toContain(FAKE_TOKEN); expect(output).not.toContain('Bearer'); expect(output).not.toContain('https://');
      expect(output).toContain('unknown');
    }
    expect(withholdReason(new Error('no_full_ci_run'))).toBe('unknown');
    expect(withholdReason(Object.assign(new Error('x'), { reason: 'no_full_ci_run' }))).toBe('unknown');
    expect(WITHHOLD_REASONS).toEqual(['ci_workflow_unpinned', 'no_full_ci_run', 'full_ci_not_green', 'job_inventory_mismatch', 'unknown']);
  });
});
