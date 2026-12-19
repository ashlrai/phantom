import {describe, it, expect, vi} from 'vitest';
import {createHash} from 'node:crypto';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, readFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parse} from 'yaml';
import {assertWorkflowCurrent, publisherInput, bindAttestedArtifact, acceptPackageIdentity, verifyHandoff, assertRegistryPackage, assertLatestPromotion, verifyCanonicalProvenance, publicationStatus, reconcileRegistry, reconcileLatest, installPublishedPackage, installPublishedArgs, INSTALL_ETARGET_ATTEMPTS, INSTALL_ETARGET_DELAY_MS} from '../scripts/canonical-npm-publisher.mjs';
import {resolveReleaseSourceRef, attestorSourceRef} from '../scripts/hosted-build-artifact.mjs';
const hash = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const env = {GITHUB_REPOSITORY: 'ashlrai/phantom', GITHUB_REPOSITORY_ID: '1263526319', GITHUB_REPOSITORY_OWNER_ID: '258113726',
  GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/master', GITHUB_SHA: '1'.repeat(40), CANDIDATE_SHA: '2'.repeat(40),
  VERSION: '3.27.0', CI_RUN_ID: '4', CI_RUN_ATTEMPT: '1', ATTESTOR_RUN_ID: '5', ATTESTOR_RUN_ATTEMPT: '1', ATTESTED_ARTIFACT_ID: '6', AUDIT_RUN_ID: '7', AUDIT_RUN_ATTEMPT: '1'};
const repo = {id: 1263526319, node_id: 'R_kgDOS0_hrw', full_name: 'ashlrai/phantom', owner: {id: 258113726, login: 'ashlrai'}};
const run = {repository: repo, id: 5, run_attempt: 1, head_sha: env.CANDIDATE_SHA, event: 'workflow_dispatch', path: '.github/workflows/attest-ci-build.yml', status: 'completed', conclusion: 'success'};
const artifact = {id: 6, expired: false, name: 'ashlr-attested-4-1-5-1', digest: `sha256:${'3'.repeat(64)}`, workflow_run: {id: 5, head_sha: env.CANDIDATE_SHA}};
const bytes = Buffer.from('original archive fixture');
const input = publisherInput(env);
const pkg = {name: '@ashlr/phantom', version: '3.27.0', repository: {url: 'git+https://github.com/ashlrai/phantom.git'}};
const receipt = {source: {revision: input.revision}, packageSha256: hash(bytes), attestor: {revision: input.attestorSha, runId: 5, runAttempt: 1}};

describe('canonical npm publication admission', () => {
  it('binds exact source, numeric repository and original package identity', () => {
    expect(input.attestorSha).toBe(env.CANDIDATE_SHA);
    expect(bindAttestedArtifact(input, run, artifact)).toEqual(artifact);
    expect(acceptPackageIdentity(input, pkg, receipt, bytes).sha256).toBe(hash(bytes));
  });
  it('accepts an ancestor release tag with green CI and refuses a bad tag or sha', () => {
    const master = 'a'.repeat(40), candidate = env.CANDIDATE_SHA;
    const green = {
      [`repos/ashlrai/phantom/git/ref/tags/v${env.VERSION}`]: {ref: `refs/tags/v${env.VERSION}`, object: {type: 'commit', sha: candidate}},
      [`repos/ashlrai/phantom/compare/${candidate}...${master}`]: {status: 'ahead'},
      'repos/ashlrai/phantom/rules/branches/master': [{type: 'required_status_checks', parameters: {required_status_checks: [{context: 'Merge Gate'}]}}],
      'repos/ashlrai/phantom/branches/master': {protection: {required_status_checks: {contexts: []}}},
      [`repos/ashlrai/phantom/commits/${candidate}/check-runs?filter=latest&app_id=15368&per_page=100&page=1`]: {total_count: 1, check_runs: [{name: 'Merge Gate', status: 'completed', conclusion: 'success', app: {id: 15368}}]},
    };
    const read = (endpoint: string) => {
      if (!(endpoint in green)) throw new Error(`unexpected ${endpoint}`);
      return green[endpoint as keyof typeof green];
    };
    expect(resolveReleaseSourceRef({read, repository: 'ashlrai/phantom', masterSha: master, attestorSha: candidate, candidateSha: candidate, version: env.VERSION}).ref).toBe(`refs/tags/v${env.VERSION}`);
    expect(resolveReleaseSourceRef({read, repository: 'ashlrai/phantom', masterSha: candidate, attestorSha: candidate, candidateSha: candidate, version: env.VERSION}).ref).toBe('refs/heads/master');
    const mismatch = {...green, [`repos/ashlrai/phantom/git/ref/tags/v${env.VERSION}`]: {ref: `refs/tags/v${env.VERSION}`, object: {type: 'commit', sha: master}}};
    expect(() => resolveReleaseSourceRef({read: (endpoint: string) => mismatch[endpoint as keyof typeof mismatch], repository: 'ashlrai/phantom', masterSha: master, attestorSha: candidate, candidateSha: candidate, version: env.VERSION})).toThrow(/tag sha mismatches/);
    expect(() => resolveReleaseSourceRef({read, repository: 'ashlrai/phantom', masterSha: master, attestorSha: candidate, candidateSha: candidate, version: '3.27.0-rc.1'})).toThrow();
    const red = {...green, [`repos/ashlrai/phantom/commits/${candidate}/check-runs?filter=latest&app_id=15368&per_page=100&page=1`]: {total_count: 1, check_runs: [{name: 'Merge Gate', status: 'completed', conclusion: 'failure', app: {id: 15368}}]}};
    const annotation = 'd'.repeat(40);
    const annotated = {...green,
      [`repos/ashlrai/phantom/git/ref/tags/v${env.VERSION}`]: {ref: `refs/tags/v${env.VERSION}`, object: {type: 'tag', sha: annotation}},
      [`repos/ashlrai/phantom/git/tags/${annotation}`]: {sha: annotation, object: {type: 'commit', sha: candidate}},
    };
    expect(resolveReleaseSourceRef({read: (endpoint: string) => annotated[endpoint as keyof typeof annotated], repository: 'ashlrai/phantom', masterSha: master, attestorSha: candidate, candidateSha: candidate, version: env.VERSION}).ref).toBe(`refs/tags/v${env.VERSION}`);
    const peeledWrong = {...annotated, [`repos/ashlrai/phantom/git/tags/${annotation}`]: {sha: annotation, object: {type: 'commit', sha: master}}};
    expect(() => resolveReleaseSourceRef({read: (endpoint: string) => peeledWrong[endpoint as keyof typeof peeledWrong], repository: 'ashlrai/phantom', masterSha: master, attestorSha: candidate, candidateSha: candidate, version: env.VERSION})).toThrow(/tag sha mismatches/);
    expect(() => resolveReleaseSourceRef({read: (endpoint: string) => red[endpoint as keyof typeof red], repository: 'ashlrai/phantom', masterSha: master, attestorSha: candidate, candidateSha: candidate, version: env.VERSION})).toThrow(/required CI is not green/);
  });
  it('verifies a tag-ref attestor on the master tip as the release tag', () => {
    const candidate = env.CANDIDATE_SHA;
    const tip = {
      [`repos/ashlrai/phantom/git/ref/tags/v${env.VERSION}`]: {ref: `refs/tags/v${env.VERSION}`, object: {type: 'commit', sha: candidate}},
      [`repos/ashlrai/phantom/compare/${candidate}...${candidate}`]: {status: 'identical'},
      'repos/ashlrai/phantom/rules/branches/master': [{type: 'required_status_checks', parameters: {required_status_checks: [{context: 'Merge Gate'}]}}],
      'repos/ashlrai/phantom/branches/master': {protection: {required_status_checks: {contexts: []}}},
      [`repos/ashlrai/phantom/commits/${candidate}/check-runs?filter=latest&app_id=15368&per_page=100&page=1`]: {total_count: 1, check_runs: [{name: 'Merge Gate', status: 'completed', conclusion: 'success', app: {id: 15368}}]},
    };
    const read = (endpoint: string) => tip[endpoint as keyof typeof tip];
    const base = {read, repository: 'ashlrai/phantom', masterSha: candidate, attestorSha: candidate, candidateSha: candidate, version: env.VERSION};
    expect(resolveReleaseSourceRef({...base, attestorRef: `refs/tags/v${env.VERSION}`})).toEqual({ref: `refs/tags/v${env.VERSION}`, tagSha: candidate, compareStatus: 'identical', ci: 'green'});
    expect(resolveReleaseSourceRef({...base, attestorRef: 'refs/heads/master'}).ref).toBe('refs/heads/master');
    expect(resolveReleaseSourceRef(base).ref).toBe('refs/heads/master');
    expect(() => resolveReleaseSourceRef({...base, attestorRef: 'refs/tags/v3.26.9'})).toThrow(/not the release version/);
    const red = {...tip, [`repos/ashlrai/phantom/commits/${candidate}/check-runs?filter=latest&app_id=15368&per_page=100&page=1`]: {total_count: 1, check_runs: [{name: 'Merge Gate', status: 'completed', conclusion: 'failure', app: {id: 15368}}]}};
    expect(() => resolveReleaseSourceRef({...base, read: (endpoint: string) => red[endpoint as keyof typeof red], attestorRef: `refs/tags/v${env.VERSION}`})).toThrow(/required CI is not green/);
    const moved = {...tip, [`repos/ashlrai/phantom/git/ref/tags/v${env.VERSION}`]: {ref: `refs/tags/v${env.VERSION}`, object: {type: 'commit', sha: 'a'.repeat(40)}}};
    expect(() => resolveReleaseSourceRef({...base, read: (endpoint: string) => moved[endpoint as keyof typeof moved], attestorRef: `refs/tags/v${env.VERSION}`})).toThrow(/tag sha mismatches/);
  });
  it('maps attestor head branches to signing refs', () => {
    expect(attestorSourceRef({head_branch: 'master'})).toBe('refs/heads/master');
    expect(attestorSourceRef({head_branch: 'v4.0.25'})).toBe('refs/tags/v4.0.25');
    expect(attestorSourceRef({head_branch: 'v4.0'})).toBeUndefined();
    expect(attestorSourceRef({head_branch: 'feature'})).toBeUndefined();
    expect(attestorSourceRef(null)).toBeUndefined();
  });
  it('refuses a non-release attestor branch', () => {
    expect(() => bindAttestedArtifact(input, {...run, head_branch: 'feature'}, artifact)).toThrow(/stable release tag/);
    expect(() => bindAttestedArtifact(input, {...run, head_branch: 'v1'}, artifact)).toThrow(/stable release tag/);
    expect(bindAttestedArtifact(input, {...run, head_branch: 'v3.27.0'}, artifact)).toEqual(artifact);
  });
  it('transports scheduled master attestations without enabling scheduled publishing', () => {
    expect(bindAttestedArtifact(input, {...run, event: 'schedule', head_branch: 'master'}, artifact)).toEqual(artifact);
    expect(() => publisherInput({...env, GITHUB_EVENT_NAME: 'schedule'})).toThrow();
  });
  it.each([{event: 'push'}, {event: 'pull_request'}, {event: 'schedule'}, {event: 'schedule', head_branch: 'worker'}])('refuses untrusted attestor event or branch %j', patch => {
    expect(() => bindAttestedArtifact(input, {...run, ...patch}, artifact)).toThrow();
  });
  it.each([{GITHUB_REF: 'refs/heads/worker'}, {GITHUB_REPOSITORY: 'attacker/phantom'}, {GITHUB_REPOSITORY_ID: '1'}, {VERSION: '3.27.0;echo bad'}, {CI_RUN_ATTEMPT: '0'}, {GITHUB_EVENT_NAME: 'pull_request'}, {AUDIT_RUN_ID: ''}])('refuses invalid caller inputs %j', patch => {
    expect(() => publisherInput({...env, ...patch})).toThrow();
  });
  it.each([{expired: true}, {id: 8}, {name: 'ashlr-attested-4-2-5-1'}, {workflow_run: {id: 6, head_sha: env.GITHUB_SHA}}, {digest: ''}])('refuses wrong or expired artifact %j', patch => {
    expect(() => bindAttestedArtifact(input, run, {...artifact, ...patch})).toThrow();
  });
  it.each([{conclusion: 'failure'}, {head_sha: '3'.repeat(40)}, {path: '.github/workflows/worker.yml'}, {repository: {...repo, id: 1}}])('refuses wrong attestor %j', patch => {
    expect(() => bindAttestedArtifact(input, {...run, ...patch}, artifact)).toThrow();
  });
  it('refuses archive substitution and noncanonical repository metadata', () => {
    expect(() => acceptPackageIdentity(input, pkg, receipt, Buffer.from('changed'))).toThrow();
    expect(() => acceptPackageIdentity(input, {...pkg, repository: {url: 'git+https://github.com/attacker/phantom.git'}}, receipt, bytes)).toThrow();
  });
  it('rehashes real transferred files and refuses symlink or modified handoffs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'phantom-publish-test-'));
    try {
      const accepted = acceptPackageIdentity(input, pkg, receipt, bytes);
      const admission = Buffer.from(JSON.stringify(accepted));
      writeFileSync(join(dir, 'admission.json'), admission); writeFileSync(join(dir, accepted.filename), bytes);
      expect(verifyHandoff(dir, hash(admission), hash(bytes))).toEqual(accepted);
      writeFileSync(join(dir, accepted.filename), 'changed');
      expect(() => verifyHandoff(dir, hash(admission), hash(bytes))).toThrow();
      rmSync(join(dir, accepted.filename)); symlinkSync(join(dir, 'admission.json'), join(dir, accepted.filename));
      expect(() => verifyHandoff(dir, hash(admission), hash(bytes))).toThrow();
    } finally {rmSync(dir, {recursive: true, force: true});}
  });
  it('accepts only exact public archive bytes with provenance present', () => {
    const accepted = acceptPackageIdentity(input, pkg, receipt, bytes);
    const metadata = {name: accepted.name, version: accepted.version, dist: {integrity: accepted.integrity, attestations: {provenance: {predicateType: 'https://slsa.dev/provenance/v1'}}}};
    expect(assertRegistryPackage(accepted, metadata, bytes)).toBe(true);
    expect(() => assertRegistryPackage(accepted, metadata, Buffer.from('other'))).toThrow();
    expect(() => assertRegistryPackage(accepted, {...metadata, version: '3.26.0'}, bytes)).toThrow();
  });
  it('keeps publication after read-only admission and consumer acceptance before stable promotion', () => {
    const raw = readFileSync(new URL('../.github/workflows/publish-canonical-npm.yml', import.meta.url), 'utf8');
    const workflow = parse(raw);
    expect(workflow.permissions).toEqual({});
    expect(workflow.jobs.admit.permissions['id-token']).toBeUndefined();
    expect(workflow.jobs.publish.needs).toBe('admit');
    expect(workflow.jobs.consumer.needs).toEqual(['admit', 'publish']);
    const tagCheck = workflow.jobs.admit.steps.find((step: {name?: string}) => step.name === 'Verify release tag before publication');
    expect(tagCheck.run).toContain('scripts/verify-release-policy.mjs --prepublish-tag');
    expect(tagCheck.run).toContain('set -euo pipefail');
    expect(workflow.jobs.publish.permissions['id-token']).toBe('write');
    expect(workflow.jobs.publish.environment).toBe('phantom-npm');
    expect(workflow.jobs.consumer.permissions['id-token']).toBeUndefined();
    expect(workflow.jobs.promote.needs).toContain('consumer');
    expect(workflow.jobs.publish.steps.map((step: {run?: string}) => step.run ?? '').join('\n')).not.toContain('bin/ashlr');
    expect(workflow.jobs.consumer.steps.some((step: {name?: string}) => step.name === 'Verify isolated public installed CLI')).toBe(true);
    expect(raw).toContain('--tag "qualified-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"');
    expect(raw).not.toMatch(/\bnpm pack(?:\s|$)/);
    expect(raw).not.toContain('workflow_call');
    expect(workflow.jobs.publish.env.NODE_AUTH_TOKEN).toBe('');
    // The provenance install must go through the bounded-ETARGET-retry helper, not a bare npm install.
    const provenance = workflow.jobs.publish.steps.find((step: {name?: string}) => step.name === 'Verify publisher provenance without executing candidate code').run;
    expect(provenance).toContain('canonical-npm-publisher.mjs" install "$RUNNER_TEMP/phantom-npm-admitted"');
    expect(provenance).not.toMatch(/^\s*npm install\b/m);
    const promotion = workflow.jobs.promote.steps.find((step: {name?: string}) => step.name === 'Promote accepted package and read back latest').run;
    expect(promotion.match(/npm dist-tag add/g)).toHaveLength(1);
    expect(promotion.indexOf('npm dist-tag add')).toBeLessThan(promotion.indexOf('latest-readback'));
    expect(promotion).not.toContain('Latest readback differs');
  });
  it('allows publication only for confirmed absence and verifies the archive before the consumer', () => {
    const workflow = parse(readFileSync(new URL('../.github/workflows/publish-canonical-npm.yml', import.meta.url), 'utf8'));
    expect(workflow.jobs.publish['timeout-minutes']).toBe(30);
    const steps: {name?: string; run?: string}[] = workflow.jobs.publish.steps;
    const publish = steps.findIndex(step => step.name === 'Publish original archive once or reconcile public presence');
    expect(steps[publish].run).toMatch(/publication-status[^\n]*\nif \[\[ "\$status" == 'absent' \]\]; then\n(?: *#[^\n]*\n)? *npm publish[^\n]*\nelif \[\[ "\$status" != 'present' \]\]; then/);
    expect(steps[publish + 1].run).toContain('canonical-npm-publisher.mjs registry');
  });
  it('initializes runner-local npm configuration after runner assignment', () => {
    const workflow = parse(readFileSync(new URL('../.github/workflows/publish-canonical-npm.yml', import.meta.url), 'utf8'));
    for (const job of Object.values(workflow.jobs) as { env?: Record<string, string> }[]) {
      // GitHub rejects runner context in job-level env before any steps execute.
      expect(Object.values(job.env ?? {}).join('\n')).not.toContain('${{ runner.');
    }
    for (const name of ['publish', 'promote']) {
      const configure = workflow.jobs[name].steps.find((step: { name?: string }) => step.name?.startsWith('Configure token-free'));
      expect(configure.run).toContain('export NPM_CONFIG_USERCONFIG="$RUNNER_TEMP/phantom-npmrc"');
      expect(configure.run).toContain('export NPM_CONFIG_GLOBALCONFIG="$RUNNER_TEMP/phantom-global-npmrc"');
      expect(configure.run).toContain('>> "$GITHUB_ENV"');
    }
  });
});

describe('workflow currency', () => {
  const a = 'a'.repeat(40), b = 'b'.repeat(40);
  const reader = (compare: unknown) => (endpoint: string) => { expect(endpoint).toBe(`repos/ashlrai/phantom/compare/${a}...${b}`); return compare; };
  it('accepts the tip and an ancestor with only unrelated changes', () => {
    expect(() => assertWorkflowCurrent('ashlrai/phantom', a, a, () => { throw new Error('no read'); })).not.toThrow();
    expect(() => assertWorkflowCurrent('ashlrai/phantom', a, b, reader({status: 'ahead', files: [{filename: 'docs/x.md'}, {filename: 'src/core/y.ts'}]}))).not.toThrow();
  });
  it.each([
    {status: 'diverged', files: []}, {status: 'behind', files: []}, {status: 'ahead'},
    {status: 'ahead', files: [{filename: 'scripts/canonical-npm-publisher.mjs'}]},
    {status: 'ahead', files: [{filename: '.github/workflows/publish-canonical-npm.yml'}]},
    {status: 'ahead', files: [{filename: 'docs/moved.md', previous_filename: 'scripts/old.mjs'}]},
    {status: 'ahead', files: Array.from({length: 300}, (_, i) => ({filename: `docs/${i}.md`}))},
  ])('refuses %j', compare => {
    expect(() => assertWorkflowCurrent('ashlrai/phantom', a, b, reader(compare))).toThrow('npm workflow is not current master');
  });
});

describe('canonical publication recovery', () => {
  it('allows equal or newer stable versions and rejects downgrades or unknown numeric versions', () => {
    for (const [version, latest] of [['3.27.0', '3.26.1'], ['3.27.0', '3.27.0'], ['4.0.0', '3.99.99']]) expect(() => assertLatestPromotion(version, latest)).not.toThrow();
    for (const [version, latest] of [['3.26.1', '3.27.0'], ['3.27.0', '4.0.0'], ['3.27.0', 'unknown'], ['3.27.0', '9007199254740992.0.0'], ['3.27.0-beta', '3.26.1']]) expect(() => assertLatestPromotion(version, latest)).toThrow();
  });
  it('reconciles original first-attempt provenance during a later rerun using fresh official admission', () => {
    const accepted = acceptPackageIdentity(input, pkg, receipt, bytes);
    const repository = 'https://github.com/ashlrai/phantom';
    const statement = {_type: 'https://in-toto.io/Statement/v1', predicateType: 'https://slsa.dev/provenance/v1',
      subject: [{name: 'pkg:npm/%40ashlr/phantom@3.27.0', digest: {sha512: createHash('sha512').update(bytes).digest('hex')}}],
      predicate: {buildDefinition: {buildType: 'https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1',
        externalParameters: {workflow: {repository, path: '.github/workflows/publish-canonical-npm.yml', ref: 'refs/heads/master'}},
        internalParameters: {github: {event_name: 'workflow_dispatch'}}, resolvedDependencies: [{uri: `git+${repository}@refs/heads/master`, digest: {gitCommit: env.GITHUB_SHA}}]},
      runDetails: {builder: {id: 'https://github.com/actions/runner/github-hosted'}, metadata: {invocationId: `${repository}/actions/runs/9/attempts/1`}}}};
    const audit = {invalid: [], missing: [], verified: [{name: accepted.name, version: accepted.version, location: 'node_modules/@ashlr/phantom', attestationBundles: [{predicateType: statement.predicateType, bundle: {dsseEnvelope: {payloadType: 'application/vnd.in-toto+json', payload: Buffer.from(JSON.stringify(statement)).toString('base64')}}}]}]};
    const read = (endpoint: string) => endpoint.endsWith('/jobs?per_page=100') ? {total_count: 1, jobs: [{name: 'admit', conclusion: 'success', head_sha: env.GITHUB_SHA}]} : endpoint.endsWith('/attempts/1') ? {...run, id: 9, head_sha: env.GITHUB_SHA, path: '.github/workflows/publish-canonical-npm.yml', head_branch: 'master', conclusion: 'failure'} : {...repo, default_branch: 'master', private: false, visibility: 'public'};
    expect(verifyCanonicalProvenance(accepted, audit, env.GITHUB_SHA, '9', '2', read)).toEqual({runId: '9', runAttempt: '1'});
    expect(() => verifyCanonicalProvenance(accepted, audit, '3'.repeat(40), '9', '2', read)).toThrow();
    // A later daily run on a newer master re-verifies the already published version.
    expect(verifyCanonicalProvenance(accepted, audit, null, '10', '1', read)).toEqual({runId: '9', runAttempt: '1'});
    const driftedRun = (endpoint: string) => endpoint.endsWith('/attempts/1') ? {...read(endpoint), head_sha: '4'.repeat(40)} : read(endpoint);
    expect(() => verifyCanonicalProvenance(accepted, audit, null, '10', '1', driftedRun)).toThrow();
    const failedAdmission = (endpoint: string) => endpoint.endsWith('/jobs?per_page=100') ? {total_count: 1, jobs: [{name: 'admit', conclusion: 'failure', head_sha: env.GITHUB_SHA}]} : read(endpoint);
    expect(() => verifyCanonicalProvenance(accepted, audit, env.GITHUB_SHA, '9', '2', failedAdmission)).toThrow();
  });
});


describe('public registry processing', () => {
  const accepted = acceptPackageIdentity(input, pkg, receipt, bytes);
  const registryBudget = 20 * 60_000;
  const packument = (latest: string) => ({name: accepted.name, 'dist-tags': {latest}});
  const versionMetadata = () => ({name: accepted.name, version: accepted.version,
    dist: {tarball: `https://registry.npmjs.org/@ashlr/phantom/-/phantom-${accepted.version}.tgz`, integrity: accepted.integrity,
      attestations: {provenance: {predicateType: 'https://slsa.dev/provenance/v1'}}}});
  const installCatalog = (metadata = versionMetadata()) => ({name: accepted.name, versions: {[accepted.version]: metadata}});
  it('reconciles an already published version after a stale exact-version 404', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phantom-registry-recovery-'));
    const metadata = versionMetadata();
    const read = vi.fn().mockResolvedValueOnce(new Response('', {status: 404}))
      .mockResolvedValueOnce(Response.json({...installCatalog(metadata), 'dist-tags': {latest: '3.26.1', 'qualified-9-1': accepted.version}}))
      .mockResolvedValueOnce(Response.json(metadata)).mockResolvedValueOnce(Response.json(installCatalog(metadata)))
      .mockResolvedValueOnce(new Response(bytes));
    vi.stubGlobal('fetch', read);
    try {
      expect(await publicationStatus(accepted)).toBe('present');
      await reconcileRegistry(accepted, dir);
      expect(JSON.parse(readFileSync(join(dir, 'registry-metadata.json'), 'utf8'))).toEqual(metadata);
      expect(read.mock.calls.map(([url]) => String(url))).toEqual([
        `https://registry.npmjs.org/@ashlr%2Fphantom/${accepted.version}`,
        'https://registry.npmjs.org/@ashlr%2Fphantom',
        `https://registry.npmjs.org/@ashlr%2Fphantom/${accepted.version}`,
        'https://registry.npmjs.org/@ashlr%2Fphantom',
        metadata.dist.tarball,
      ]);
      for (const [, options] of read.mock.calls) expect(options?.method).toBeUndefined();
    } finally {vi.unstubAllGlobals(); rmSync(dir, {recursive: true, force: true});}
  });
  it.each([
    [{latest: '3.26.1', 'qualified-9-1': accepted.version}, 'present'],
    [{latest: '3.26.1'}, 'absent'],
  ])('only reports absence if neither the packument versions nor its tags mention the version: %j', async (tags, expected) => {
    const read = vi.fn().mockResolvedValueOnce(new Response('', {status: 404}))
      .mockResolvedValueOnce(Response.json({name: accepted.name, versions: {}, 'dist-tags': tags}));
    vi.stubGlobal('fetch', read);
    try {expect(await publicationStatus(accepted)).toBe(expected);}
    finally {vi.unstubAllGlobals();}
  });
  it('reconciles a stale latest read without replaying publication or tag changes', async () => {
    vi.useFakeTimers();
    const read = vi.fn().mockResolvedValueOnce(Response.json(packument('3.26.1')))
      .mockResolvedValueOnce(Response.json(packument(accepted.version)));
    vi.stubGlobal('fetch', read);
    try {
      const pending = reconcileLatest(accepted);
      await vi.runAllTimersAsync();
      expect(await pending).toEqual(packument(accepted.version));
      expect(read).toHaveBeenCalledTimes(2);
      for (const [url, options] of read.mock.calls) {
        expect(url).toBe('https://registry.npmjs.org/@ashlr%2Fphantom');
        expect(options.redirect).toBe('error');
        expect(options.method).toBeUndefined();
        expect(options.body).toBeUndefined();
      }
    } finally {vi.useRealTimers(); vi.unstubAllGlobals();}
  });
  it('retries transient network and registry reads, then confirms exact latest', async () => {
    vi.useFakeTimers();
    const read = vi.fn().mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValueOnce(new Response('', {status: 429}))
      .mockResolvedValueOnce(new Response('', {status: 503}))
      .mockResolvedValueOnce(Response.json(packument(accepted.version)));
    vi.stubGlobal('fetch', read);
    try {
      const pending = reconcileLatest(accepted);
      await vi.runAllTimersAsync();
      expect(await pending).toEqual(packument(accepted.version));
      expect(read).toHaveBeenCalledTimes(4);
    } finally {vi.useRealTimers(); vi.unstubAllGlobals();}
  });
  it('bounds permanently stale readback and never reports successful promotion', async () => {
    vi.useFakeTimers(); const started = Date.now();
    const read = vi.fn().mockImplementation(() => Promise.resolve(Response.json(packument('3.26.1'))));
    vi.stubGlobal('fetch', read);
    try {
      const rejected = expect(reconcileLatest(accepted)).rejects.toThrow('Latest promotion not confirmed');
      await vi.runAllTimersAsync(); await rejected;
      expect(Date.now() - started).toBe(120_000);
      expect(read).toHaveBeenCalledTimes(7);
      expect(vi.getTimerCount()).toBe(0);
    } finally {vi.useRealTimers(); vi.unstubAllGlobals();}
  });
  it.each([
    {name: '@other/phantom', 'dist-tags': {latest: '3.27.0'}},
    {name: '@ashlr/phantom', 'dist-tags': {}},
    packument('not-a-version'), packument('3.27.1'), packument('4.0.0'),
  ])('holds corrupt, unknown or superseding latest immediately: %j', async metadata => {
    vi.useFakeTimers(); const read = vi.fn().mockResolvedValue(Response.json(metadata));
    vi.stubGlobal('fetch', read);
    try {
      await expect(reconcileLatest(accepted)).rejects.toThrow();
      expect(read).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {vi.useRealTimers(); vi.unstubAllGlobals();}
  });
  it('holds malformed public JSON immediately rather than treating it as stale success', async () => {
    vi.useFakeTimers(); const read = vi.fn().mockResolvedValue(new Response('{', {status: 200}));
    vi.stubGlobal('fetch', read);
    try {
      await expect(reconcileLatest(accepted)).rejects.toThrow();
      expect(read).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {vi.useRealTimers(); vi.unstubAllGlobals();}
  });
  it('waits for a pending version, then accepts only the original bytes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phantom-registry-test-'));
    const accepted = acceptPackageIdentity(input, pkg, receipt, bytes);
    const metadata = {name: accepted.name, version: accepted.version, dist: {tarball: `https://registry.npmjs.org/@ashlr/phantom/-/phantom-${accepted.version}.tgz`, integrity: accepted.integrity, attestations: {provenance: {predicateType: 'https://slsa.dev/provenance/v1'}}}};
    vi.useFakeTimers();
    const read = vi.fn().mockResolvedValueOnce(new Response('', {status: 404}))
      .mockResolvedValueOnce(Response.json(metadata)).mockResolvedValueOnce(Response.json(installCatalog(metadata)))
      .mockResolvedValueOnce(new Response(bytes));
    vi.stubGlobal('fetch', read);
    try {
      const pending = reconcileRegistry(accepted, dir);
      await vi.runAllTimersAsync(); await pending;
      expect(JSON.parse(readFileSync(join(dir, 'registry-metadata.json'), 'utf8'))).toEqual(metadata);
      expect(read).toHaveBeenCalledTimes(4);
    } finally {vi.useRealTimers(); vi.unstubAllGlobals(); rmSync(dir, {recursive: true, force: true});}
  });
  it('verifies the original archive after the registry lag observed for v4.0.5', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phantom-registry-test-'));
    const metadata = versionMetadata();
    vi.useFakeTimers();
    const started = Date.now();
    const visibleAfter = 19 * 60_000 + 28_000;
    const read = vi.fn(async (url: string | URL) => {
      if (String(url) === metadata.dist.tarball) return new Response(bytes);
      if (String(url).endsWith(`/${accepted.version}`)) {
        return Date.now() - started < visibleAfter ? new Response('', {status: 404}) : Response.json(metadata);
      }
      expect(url).toBe('https://registry.npmjs.org/@ashlr%2Fphantom');
      return Response.json(installCatalog(metadata));
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubGlobal('fetch', read);
    try {
      const verification = reconcileRegistry(accepted, dir);
      await Promise.all([vi.runAllTimersAsync(), verification]);
      expect(Date.now() - started).toBeGreaterThanOrEqual(visibleAfter);
      expect(JSON.parse(readFileSync(join(dir, 'registry-metadata.json'), 'utf8'))).toEqual(metadata);
    } finally {log.mockRestore(); vi.useRealTimers(); vi.unstubAllGlobals(); rmSync(dir, {recursive: true, force: true});}
  });
  it('caps registry backoff at five seconds and logs every attempt without changing tarball requests', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phantom-registry-test-'));
    const metadata = {name: accepted.name, version: accepted.version, dist: {tarball: `https://registry.npmjs.org/@ashlr/phantom/-/phantom-${accepted.version}.tgz`, integrity: accepted.integrity, attestations: {provenance: {predicateType: 'https://slsa.dev/provenance/v1'}}}};
    vi.useFakeTimers();
    const started = Date.now();
    const times: number[] = [];
    const responses = [new Error('network unavailable'), new Response('', {status: 404}),
      new Response('', {status: 429}), new Response('', {status: 503}), Response.json(metadata), Response.json(installCatalog(metadata)), new Response(bytes)];
    const read = vi.fn().mockImplementation(async () => {
      times.push(Date.now() - started);
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response;
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubGlobal('fetch', read);
    try {
      const pending = reconcileRegistry(accepted, dir);
      await vi.runAllTimersAsync(); await pending;
      expect(times).toEqual([0, 2000, 6000, 11000, 16000, 16000, 16000]);
      expect(log.mock.calls).toEqual(['unavailable', 404, 429, 503, 200].map((status, index) =>
        [`Registry verification attempt ${index + 1}: elapsed=${times[index]}ms HTTP status=${status}`]));
      for (const [url, options] of read.mock.calls.slice(0, -2)) {
        expect(url).toBe(`https://registry.npmjs.org/@ashlr%2Fphantom/${accepted.version}`);
        expect(options).toEqual({redirect: 'error', signal: expect.any(AbortSignal), headers: {'Cache-Control': 'no-cache'}});
      }
      const [catalogUrl, catalogOptions] = read.mock.calls.at(-2)!;
      expect(catalogUrl).toBe('https://registry.npmjs.org/@ashlr%2Fphantom');
      expect(catalogOptions).toEqual({redirect: 'error', signal: expect.any(AbortSignal), headers: {'Cache-Control': 'no-cache', Accept: 'application/vnd.npm.install-v1+json'}});
      const [url, options] = read.mock.calls.at(-1)!;
      expect(String(url)).toBe(metadata.dist.tarball);
      expect(options).toEqual({redirect: 'error', signal: expect.any(AbortSignal)});
      expect(JSON.parse(readFileSync(join(dir, 'registry-metadata.json'), 'utf8'))).toEqual(metadata);
      expect(vi.getTimerCount()).toBe(0);
    } finally {log.mockRestore(); vi.useRealTimers(); vi.unstubAllGlobals(); rmSync(dir, {recursive: true, force: true});}
  });

  it('waits for npm install catalog visibility even when version metadata and archive are already available', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phantom-registry-catalog-'));
    vi.useFakeTimers(); const started = Date.now(); const metadata = versionMetadata();
    const catalogTimes: number[] = []; const archiveTimes: number[] = [];
    const read = vi.fn(async (url: string | URL, _options?: RequestInit) => {
      if (String(url).endsWith(`/${accepted.version}`)) return Response.json(metadata);
      if (String(url) === metadata.dist.tarball) {archiveTimes.push(Date.now() - started); return new Response(bytes);}
      expect(url).toBe('https://registry.npmjs.org/@ashlr%2Fphantom');
      catalogTimes.push(Date.now() - started);
      return Response.json(catalogTimes.length < 3 ? {name: accepted.name, versions: {}} : installCatalog(metadata));
    });
    vi.stubGlobal('fetch', read);
    try {
      const pending = reconcileRegistry(accepted, dir);
      await vi.advanceTimersByTimeAsync(0);
      expect(catalogTimes).toEqual([0]); expect(archiveTimes).toEqual([]);
      expect(existsSync(join(dir, 'registry-metadata.json'))).toBe(false);
      await vi.advanceTimersByTimeAsync(2000);
      expect(catalogTimes).toEqual([0, 2000]); expect(archiveTimes).toEqual([]);
      await vi.advanceTimersByTimeAsync(4000); await pending;
      expect(catalogTimes).toEqual([0, 2000, 6000]); expect(archiveTimes).toEqual([6000]);
      expect(JSON.parse(readFileSync(join(dir, 'registry-metadata.json'), 'utf8'))).toEqual(metadata);
      expect(vi.getTimerCount()).toBe(0);
      for (const [, options] of read.mock.calls) {expect(options).toMatchObject({redirect: 'error'}); expect(options?.method).toBeUndefined(); expect(options?.body).toBeUndefined();}
    } finally {vi.useRealTimers(); vi.unstubAllGlobals(); rmSync(dir, {recursive: true, force: true});}
  });
  it('uses the existing transient-read backoff for the install catalog without fetching the archive repeatedly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phantom-registry-catalog-')); const metadata = versionMetadata();
    vi.useFakeTimers(); const started = Date.now(); const catalogTimes: number[] = []; let archiveReads = 0;
    const transient = [new Error('network unavailable'), 404, 429, 503];
    const read = vi.fn(async (url: string | URL) => {
      if (String(url).endsWith(`/${accepted.version}`)) return Response.json(metadata);
      if (String(url) === metadata.dist.tarball) {archiveReads++; return new Response(bytes);}
      catalogTimes.push(Date.now() - started); const next = transient.shift();
      if (next instanceof Error) throw next;
      return next ? new Response('', {status: next}) : Response.json(installCatalog(metadata));
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {}); vi.stubGlobal('fetch', read);
    try {
      const pending = reconcileRegistry(accepted, dir); await vi.runAllTimersAsync(); await pending;
      expect(catalogTimes).toEqual([0, 2000, 6000, 11000, 16000]); expect(archiveReads).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {log.mockRestore(); vi.useRealTimers(); vi.unstubAllGlobals(); rmSync(dir, {recursive: true, force: true});}
  });
  it.each([
    {name: '@other/phantom', versions: {}},
    {name: accepted.name, versions: null},
    {name: accepted.name, versions: []},
    {name: accepted.name, versions: {[accepted.version]: null}},
    installCatalog({...versionMetadata(), name: '@other/phantom'}),
    installCatalog({...versionMetadata(), version: '3.26.0'}),
    installCatalog({...versionMetadata(), dist: {...versionMetadata().dist, integrity: 'sha512-changed'}}),
    installCatalog({...versionMetadata(), dist: {...versionMetadata().dist, tarball: 'https://attacker.example/package.tgz'}}),
  ])('refuses malformed or substituted install catalog immediately: %j', async catalog => {
    const dir = mkdtempSync(join(tmpdir(), 'phantom-registry-catalog-')); vi.useFakeTimers();
    const read = vi.fn().mockResolvedValueOnce(Response.json(versionMetadata())).mockResolvedValueOnce(Response.json(catalog));
    vi.stubGlobal('fetch', read);
    try {
      await expect(reconcileRegistry(accepted, dir)).rejects.toThrow();
      expect(read).toHaveBeenCalledTimes(2); expect(vi.getTimerCount()).toBe(0);
      expect(existsSync(join(dir, 'registry-metadata.json'))).toBe(false);
    } finally {vi.useRealTimers(); vi.unstubAllGlobals(); rmSync(dir, {recursive: true, force: true});}
  });
  it('keeps the twenty-minute deadline when only the install catalog is stale', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phantom-registry-catalog-')); const metadata = versionMetadata();
    vi.useFakeTimers(); const started = Date.now(); const versionTimes: number[] = []; const catalogTimes: number[] = [];
    const read = vi.fn(async (url: string | URL) => {
      if (String(url).endsWith(`/${accepted.version}`)) {versionTimes.push(Date.now() - started); return Response.json(metadata);}
      expect(url).toBe('https://registry.npmjs.org/@ashlr%2Fphantom'); catalogTimes.push(Date.now() - started);
      return Response.json({name: accepted.name, versions: {}});
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {}); vi.stubGlobal('fetch', read);
    try {
      const rejected = expect(reconcileRegistry(accepted, dir)).rejects.toThrow('Public install catalog is still processing');
      await vi.runAllTimersAsync(); await rejected;
      expect(Date.now() - started).toBe(registryBudget);
      const attempts = [0, 2000, 6000, ...Array.from({length: 238}, (_, index) => 11000 + index * 5000)];
      expect(catalogTimes).toEqual(attempts); expect(versionTimes).toEqual(attempts);
      expect(existsSync(join(dir, 'registry-metadata.json'))).toBe(false); expect(vi.getTimerCount()).toBe(0);
    } finally {log.mockRestore(); vi.useRealTimers(); vi.unstubAllGlobals(); rmSync(dir, {recursive: true, force: true});}
  });
  it('refuses an exact catalog that arrives at the existing deadline without fetching an archive', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phantom-registry-catalog-')); vi.useFakeTimers(); const started = Date.now();
    const read = vi.fn().mockResolvedValueOnce(Response.json(versionMetadata())).mockImplementationOnce(async () => {
      vi.setSystemTime(started + registryBudget); return Response.json(installCatalog());
    });
    vi.stubGlobal('fetch', read);
    try {
      await expect(reconcileRegistry(accepted, dir)).rejects.toThrow('Public install catalog is still processing');
      expect(read).toHaveBeenCalledTimes(2); expect(vi.getTimerCount()).toBe(0);
      expect(existsSync(join(dir, 'registry-metadata.json'))).toBe(false);
    } finally {vi.useRealTimers(); vi.unstubAllGlobals(); rmSync(dir, {recursive: true, force: true});}
  });
  it('caps the new catalog request by the remaining original deadline', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phantom-registry-catalog-')); vi.useFakeTimers(); const started = Date.now();
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const read = vi.fn().mockImplementationOnce(async () => {vi.setSystemTime(started + registryBudget - 10); return Response.json(versionMetadata());})
      .mockResolvedValueOnce(Response.json(installCatalog())).mockResolvedValueOnce(new Response(bytes));
    vi.stubGlobal('fetch', read);
    try {
      await reconcileRegistry(accepted, dir);
      expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([30_000, 10, 10]);
      expect(read).toHaveBeenCalledTimes(3); expect(vi.getTimerCount()).toBe(0);
    } finally {timeout.mockRestore(); vi.useRealTimers(); vi.unstubAllGlobals(); rmSync(dir, {recursive: true, force: true});}
  });
  it('never accepts an archive that finishes reading at the deadline', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phantom-registry-catalog-'));
    vi.useFakeTimers(); const started = Date.now();
    const read = vi.fn().mockResolvedValueOnce(Response.json(versionMetadata()))
      .mockResolvedValueOnce(Response.json(installCatalog()))
      .mockImplementationOnce(async () => {vi.setSystemTime(started + registryBudget); return new Response(bytes);});
    vi.stubGlobal('fetch', read);
    try {
      await expect(reconcileRegistry(accepted, dir)).rejects.toThrow('Public registry');
      expect(read).toHaveBeenCalledTimes(3);
      expect(existsSync(join(dir, 'registry-metadata.json'))).toBe(false);
    } finally {vi.useRealTimers(); vi.unstubAllGlobals(); rmSync(dir, {recursive: true, force: true});}
  });
  it('backs off when headers arrive but the registry response body fails to read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phantom-registry-catalog-'));
    vi.useFakeTimers(); const started = Date.now();
    const broken = Response.json(versionMetadata());
    vi.spyOn(broken, 'text').mockRejectedValueOnce(new TypeError('terminated'));
    const read = vi.fn().mockResolvedValueOnce(broken).mockResolvedValueOnce(Response.json(versionMetadata()))
      .mockResolvedValueOnce(Response.json(installCatalog())).mockResolvedValueOnce(new Response(bytes));
    vi.stubGlobal('fetch', read);
    try {
      const pending = reconcileRegistry(accepted, dir);
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2000); await pending;
      expect(Date.now() - started).toBe(2000);
      expect(read).toHaveBeenCalledTimes(4);
    } finally {vi.useRealTimers(); vi.unstubAllGlobals(); rmSync(dir, {recursive: true, force: true});}
  });
  it('refuses malformed install-catalog JSON immediately', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phantom-registry-catalog-')); vi.useFakeTimers();
    const read = vi.fn().mockResolvedValueOnce(Response.json(versionMetadata())).mockResolvedValueOnce(new Response('{', {status: 200}));
    vi.stubGlobal('fetch', read);
    try {
      await expect(reconcileRegistry(accepted, dir)).rejects.toThrow();
      expect(read).toHaveBeenCalledTimes(2); expect(vi.getTimerCount()).toBe(0);
      expect(existsSync(join(dir, 'registry-metadata.json'))).toBe(false);
    } finally {vi.useRealTimers(); vi.unstubAllGlobals(); rmSync(dir, {recursive: true, force: true});}
  });
  it('still refuses original archive substitution after matching catalog visibility', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phantom-registry-catalog-')); vi.useFakeTimers();
    const read = vi.fn().mockResolvedValueOnce(Response.json(versionMetadata()))
      .mockResolvedValueOnce(Response.json(installCatalog())).mockResolvedValueOnce(new Response('substituted'));
    vi.stubGlobal('fetch', read);
    try {
      await expect(reconcileRegistry(accepted, dir)).rejects.toThrow();
      expect(read).toHaveBeenCalledTimes(3); expect(vi.getTimerCount()).toBe(0);
      expect(existsSync(join(dir, 'registry-metadata.json'))).toBe(false);
    } finally {vi.useRealTimers(); vi.unstubAllGlobals(); rmSync(dir, {recursive: true, force: true});}
  });

  it('keeps the twenty-minute registry deadline without reading again at expiry', async () => {
    vi.useFakeTimers();
    const started = Date.now();
    const times: number[] = [];
    const read = vi.fn().mockImplementation(async () => {
      times.push(Date.now() - started);
      return new Response('', {status: 404});
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubGlobal('fetch', read);
    try {
      const rejected = expect(reconcileRegistry(accepted, 'unused')).rejects.toThrow('Public registry is still processing or unavailable');
      await vi.runAllTimersAsync(); await rejected;
      expect(Date.now() - started).toBe(registryBudget);
      expect(times).toEqual([0, 2000, 6000, ...Array.from({length: 238}, (_, index) => 11000 + index * 5000)]);
      expect(log).toHaveBeenCalledTimes(times.length);
      expect(log).toHaveBeenLastCalledWith(`Registry verification attempt ${times.length}: elapsed=1196000ms HTTP status=404`);
      expect(vi.getTimerCount()).toBe(0);
    } finally {log.mockRestore(); vi.useRealTimers(); vi.unstubAllGlobals();}
  });
  it('holds corrupt metadata immediately rather than waiting for eventual consistency', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phantom-registry-test-'));
    vi.useFakeTimers();
    const read = vi.fn().mockResolvedValue(Response.json({dist: {tarball: 'https://attacker.example/package.tgz'}}));
    vi.stubGlobal('fetch', read);
    try {
      await expect(reconcileRegistry(acceptPackageIdentity(input, pkg, receipt, bytes), dir)).rejects.toThrow();
      expect(read).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {vi.useRealTimers(); vi.unstubAllGlobals(); rmSync(dir, {recursive: true, force: true});}
  });
});

describe('no-scripts consumer install', () => {
  const accepted = acceptPackageIdentity(input, pkg, receipt, bytes);
  const etarget = 'npm error code ETARGET\nnpm error No matching version found for @ashlr/phantom@3.27.0';
  const installedTree = (dir: string, {version = accepted.version, integrity = accepted.integrity} = {}) => {
    mkdirSync(join(dir, 'node_modules', '@ashlr', 'phantom'), {recursive: true});
    writeFileSync(join(dir, 'node_modules', '@ashlr', 'phantom', 'package.json'), JSON.stringify({name: accepted.name, version}));
    writeFileSync(join(dir, 'node_modules', '.package-lock.json'),
      JSON.stringify({lockfileVersion: 3, packages: {[`node_modules/${accepted.name}`]: {integrity}}}));
  };
  const failed = (output: string) => ({ok: false, code: 1, signal: null, output});

  it('runs the pinned no-scripts exact-version install and proves identity and integrity', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phantom-consumer-'));
    const calls: {argv: string[]; cwd: string}[] = [];
    const exec = vi.fn(async (argv: string[], cwd: string) => {calls.push({argv, cwd}); installedTree(cwd); return {ok: true, output: ''};});
    try {
      expect(await installPublishedPackage(accepted, dir, {exec})).toEqual(installPublishedArgs(accepted.version));
      expect(calls).toEqual([{argv: installPublishedArgs(accepted.version), cwd: dir}]);
      expect(installPublishedArgs(accepted.version)).toEqual(
        ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact', '--prefer-online',
          '--registry=https://registry.npmjs.org', '@ashlr/phantom@3.27.0']);
      expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))).toEqual(
        {name: 'phantom-install-check', version: '0.0.0', private: true});
    } finally {rmSync(dir, {recursive: true, force: true});}
  });
  it('keeps an existing consumer manifest instead of overwriting it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phantom-consumer-'));
    const manifest = {name: 'npm-init-consumer', private: true, dependencies: {}};
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest));
    const exec = vi.fn(async (_argv: string[], cwd: string) => {installedTree(cwd); return {ok: true, output: ''};});
    try {
      await installPublishedPackage(accepted, dir, {exec});
      expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))).toEqual(manifest);
    } finally {rmSync(dir, {recursive: true, force: true});}
  });
  it('retries ETARGET resolution misses with bounded backoff, then succeeds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phantom-consumer-'));
    const failures = [etarget, etarget];
    const exec = vi.fn(async (_argv: string[], cwd: string) => {
      const failure = failures.shift();
      if (failure !== undefined) return failed(failure);
      installedTree(cwd);
      return {ok: true, output: ''};
    });
    const sleep = vi.fn(async (_ms: number) => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await installPublishedPackage(accepted, dir, {exec, sleep});
      expect(exec).toHaveBeenCalledTimes(3);
      expect(sleep.mock.calls).toEqual([[INSTALL_ETARGET_DELAY_MS], [INSTALL_ETARGET_DELAY_MS * 2]]);
      expect(log.mock.calls.map(([line]) => line)).toEqual([
        `npm install attempt 1 could not resolve @ashlr/phantom@${accepted.version} (ETARGET); retrying in ${INSTALL_ETARGET_DELAY_MS}ms`,
        `npm install attempt 2 could not resolve @ashlr/phantom@${accepted.version} (ETARGET); retrying in ${INSTALL_ETARGET_DELAY_MS * 2}ms`,
        `npm install attempt 3 accepted @ashlr/phantom@${accepted.version}`,
      ]);
    } finally {log.mockRestore(); rmSync(dir, {recursive: true, force: true});}
  });
  it('bounds ETARGET retries and then holds with the npm failure output', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phantom-consumer-'));
    const exec = vi.fn(async () => failed(etarget));
    const sleep = vi.fn(async (_ms: number) => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await expect(installPublishedPackage(accepted, dir, {exec, sleep})).rejects.toThrow(/npm install exited with code 1.*ETARGET/s);
      expect(exec).toHaveBeenCalledTimes(INSTALL_ETARGET_ATTEMPTS);
      expect(sleep).toHaveBeenCalledTimes(INSTALL_ETARGET_ATTEMPTS - 1);
      expect(existsSync(join(dir, 'node_modules'))).toBe(false);
    } finally {log.mockRestore(); rmSync(dir, {recursive: true, force: true});}
  });
  it.each([
    'npm error code EINTEGRITY\nnpm error sha512- integrity checksum failed',
    'npm error code E403\nnpm error 403 Forbidden',
    'npm error code E401\nnpm error Unauthorized',
    'npm error code ENEEDAUTH\nnpm error need auth',
    'npm error code EPROVENANCE\nnpm error provenance verification failed',
    'ENOENT: npm could not spawn',
    `${etarget}\nnpm error code EINTEGRITY`,
    'npm error code E404\nnpm error 404 Not Found',
  ])('never retries or suppresses integrity, provenance, auth or other failures: %j', async output => {
    const dir = mkdtempSync(join(tmpdir(), 'phantom-consumer-'));
    const exec = vi.fn(async () => failed(output));
    const sleep = vi.fn(async (_ms: number) => {});
    try {
      await expect(installPublishedPackage(accepted, dir, {exec, sleep})).rejects.toThrow('npm install');
      expect(exec).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    } finally {rmSync(dir, {recursive: true, force: true});}
  });
  it('holds when npm installs a different version than the admitted record', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phantom-consumer-'));
    const exec = vi.fn(async (_argv: string[], cwd: string) => {installedTree(cwd, {version: '3.26.0'}); return {ok: true, output: ''};});
    const sleep = vi.fn(async (_ms: number) => {});
    try {
      await expect(installPublishedPackage(accepted, dir, {exec, sleep})).rejects.toThrow();
      expect(exec).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    } finally {rmSync(dir, {recursive: true, force: true});}
  });
  it('holds when the installed archive integrity differs from the admitted record', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phantom-consumer-'));
    const exec = vi.fn(async (_argv: string[], cwd: string) => {installedTree(cwd, {integrity: 'sha512-changed'}); return {ok: true, output: ''};});
    const sleep = vi.fn(async (_ms: number) => {});
    try {
      await expect(installPublishedPackage(accepted, dir, {exec, sleep})).rejects.toThrow('different archive');
      expect(exec).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    } finally {rmSync(dir, {recursive: true, force: true});}
  });
});
