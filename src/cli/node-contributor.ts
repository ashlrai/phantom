/** `phm node contributor [join|status|leave] [--json]`: planned public compute enrollment. Thin: core/drive/nodes/contributor.ts holds the plan; status and leave read this machine's Node.js runtime verdict, this build's phm version and its drift against the checkout — or, when no checkout version exists to compare, against the latest published release — local-registry nodes and the node-pool configuration that decides whether that registry is this machine's authority, installed agent CLIs, the local-model lane state (local-lanes.json's plan and, when it advertises caps, the loopback oMLX endpoint verdict — the join reply's own localLanes/localLaneInit pair), git presence, author-identity and commit-signing verdicts, npm verdict, the advisory pnpm verdict and its pinned-version read the parallel-worktree install needs, npm-registry route verdict, github.com git-route verdict and api.github.com route verdict, gh verdict (sign-in state or absent), the gh credential's repo-scope verdict, the signed-in account's fork verdict, provider sign-in verdicts, phantom-checkout presence — plus, when the working directory sits outside one, a conventional-location clone the elsewhere probe finds — that checkout's dependency state, whether git can run repository commands inside it, whether its working tree carries the source-tree entries the documented commands run from, whether its `origin` remote fetches the canonical repository, whether a configured remote pushes to a GitHub fork of it, whether git can authenticate a push to that fork remote, whether the checkout's `origin/master` tracking ref matches the head `git fetch origin` would write, memory headroom on this machine, free disk space on the home filesystem and the compute-capacity offer those readings feed (slots or the admission hold). */
import { spawnSync } from 'node:child_process';
import { statfsSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir, totalmem } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { CONTRIBUTOR_MIN_FREE_DISK_BYTES, CONTRIBUTOR_NODE_JOIN_COMMAND, CONTRIBUTOR_PLAN_COMMAND, CONTRIBUTOR_READINESS_COMMAND, CONTRIBUTOR_REPO_URL, CONTRIBUTOR_SPEC, CONTRIBUTOR_VERBS, CONTRIBUTOR_WORK_COMMAND, contributorAutoCapsHint, contributorBlockers, contributorCapsHint, contributorCheckout, contributorDisk, contributorForkPushUrl, contributorForkRemote, contributorForkRepo, contributorGitSigningVerdict, contributorGitVersion, contributorLeaveCommand, contributorLocalLaneEndpoint, contributorLocalLaneStaleness, contributorLocalNodes, contributorMemory, contributorNextStep, contributorNodeDrift, contributorOriginSync, contributorPhm, contributorPlan, contributorPnpmVersion, contributorProviderSignIn, contributorPushTransport, contributorRuntime, contributorSignedOutLanes, contributorUpstreamRemote, contributorVerbAnswer, type ContributorBlocker, type ContributorCheckout, type ContributorDepsVerdict, type ContributorDisk, type ContributorForkRemoteVerdict, type ContributorForkVerdict, type ContributorGhScopesVerdict, type ContributorGitIdentityVerdict, type ContributorGitRepoVerdict, type ContributorGitSigningRead, type ContributorGitSigningVerdict, type ContributorGitVerdict, type ContributorGitVersion, type ContributorGithubApiVerdict, type ContributorGithubGitVerdict, type ContributorLocalNode, type ContributorMemory, type ContributorNpmRegistryVerdict, type ContributorNpmVerdict, type ContributorOriginSyncVerdict, type ContributorPhm, type ContributorPnpmVerdict, type ContributorPnpmVersion, type ContributorProviderVerdict, type ContributorPushAuthVerdict, type ContributorReadiness, type ContributorRuntime, type ContributorTreeVerdict, type ContributorUpstreamRemoteVerdict, type ContributorVerb } from '../core/drive/nodes/contributor.js';
import type { OmlxLanePlan } from '../core/local-runtime/omlx/models.js';
import type { HostHeadroom } from '../core/run/host-headroom.js';
import { allocatableMemoryHeadroom, assessNodeCapacity, type NodeCapacity } from '../core/drive/nodes/capacity.js';
import { NODE_RUNTIME_MIN } from '../core/util/node-runtime.js';
import { localPhmVersion } from '../core/drive/nodes/phm-version.js';
import { NODE_PROVIDERS, PROVIDER_LOGIN_COMMANDS, binaryCandidates, executableFile, installedAgentClis, type NodeProvider, type ProviderBinaryDeps } from '../core/drive/nodes/provider-binary.js';
import { probeGhAuth, probeGhAuthScopes, probeGhScopes, type GhAuthScopesReport, type GhAuthVerdict } from '../core/drive/nodes/auth-probe.js';
import type { LocalLaneProbeDeps, LocalLaneReply, OmlxCliState } from '../core/drive/nodes/local-model-caps.js';

export const CONTRIBUTOR_USAGE = `Usage: phm node contributor [join|status|leave] [--json]

Planned open contributor fleet: outside machines enroll a short-lived, revocable
grant (node key, owner scope, caps, job limit, max data class) and pull
public-only jobs over outbound authenticated connections. No public broker is
deployed yet, so the surface is a plan, not a service:

  (no verb)     Print the enrollment plan: broker status, tiers, data boundary,
                custody rules, the proposed verbs, the paths that work today,
                the read-only command that lists the pickable work, the
                command that reports this machine's contributor readiness and
                the command that offers this machine's compute today.
  join          Cannot enroll: the broker is not deployed (exit 1).
  status        Reports enrolled:false while no broker exists, plus this
                machine's Node.js runtime verdict, this build's phm version
                and its drift against the checkout — or, when no checkout
                version exists to compare, against the latest published
                release — local-registry nodes,
                installed agent CLIs, the local-model lane state
                (localLanes/localLaneInit — the sign-in-free compute path),
                git presence, author-identity and
                commit-signing verdicts, npm verdict, the advisory pnpm
                verdict and pinned-version read the parallel-worktree
                install needs,
                npm-registry route
                verdict, github.com git-route verdict and
                api.github.com route verdict, gh
                sign-in verdict, the gh credential's repo-scope verdict,
                the signed-in account's fork verdict, provider
                (codex/claude) sign-in verdicts, whether the working
                directory sits inside a
                phantom checkout — and, when it does not, a phantom clone
                found at a conventional location — that checkout's
                dependency state, whether
                git can run repository commands inside that checkout,
                whether its working tree carries the source-tree entries
                the documented commands run from, whether
                its origin remote fetches the canonical
                repository, whether a configured remote pushes to a
                GitHub fork of it, whether git can authenticate a push to
                that fork remote, whether the checkout's origin/master
                tracking ref matches the head git fetch origin would
                write, memory headroom on this machine, free disk space on the
                home filesystem and the compute-capacity offer those readings
                feed — and nextStep,
                the single
                highest-priority missing prerequisite those verdicts imply
                (exit 0).
  leave         Reports left:false: there is no contributor session to revoke, and
                names this machine's local-registry nodes it does not touch (exit 0).

What works today instead: code via fork pull request (docs/CONTRIBUTE-WITH-AN-AGENT.md),
this machine as a local node (docs/add-a-computer.md), the team pool by invitation
(docs/NODES.md). Spec: ${CONTRIBUTOR_SPEC}`;

const VERB_SET = new Set<string>(CONTRIBUTOR_VERBS);

/** The contributor invocations that only read — the bare plan and `status` —
 *  mark their --json envelopes `readOnly: true` like the sibling node
 *  status/list/plan/result reports, so a usage failure on the same
 *  invocation carries the marker too: a --json consumer tells a report from
 *  an actionable reply without re-running the command to learn which it
 *  almost got. `join` enrolls and `leave` revokes — action verbs whose
 *  envelopes stay unmarked — and an unknown verb proves nothing about what
 *  would have run, so those failures stay unmarked as well. The first
 *  non-flag token is the would-be verb: stray flags ahead of it change
 *  nothing (`--bogus status` still fails as status), and no positional at
 *  all means the bare plan. */
function usageReadOnly(rest: readonly string[]): boolean {
  const first = rest.find(a => !a.startsWith('-'));
  return first === undefined || first === 'status';
}

function usageError(json: boolean, message: string, readOnly = false): number {
  if (json) console.log(JSON.stringify({ schemaVersion: 1, command: 'contributor',
    ...(readOnly ? { readOnly: true } : {}),
    error: { code: 'usage', message, fix: 'Run: phm node contributor --help' } }));
  else console.error(`${message}\n${CONTRIBUTOR_USAGE}`);
  return 2;
}

/** The contribution paths that work today while the public broker is absent.
 *  join's refusal names them, and status/leave name them too, so whichever
 *  verb a first-time contributor tries first lands on the same real next step
 *  instead of dead-ending on "broker not deployed". */
const TODAY_PATHS = 'Contribute code via a fork pull request (docs/CONTRIBUTE-WITH-AN-AGENT.md), '
  + 'run this machine as a local node (docs/add-a-computer.md), or join the team pool by invitation (docs/NODES.md).';
// The work-discovery pointer every verb's text answer carries beside the plan
// pointer: `today` names the contribution flow through doc paths, but a
// contributor still needs the command that lists the pickable work itself —
// status reports readiness, and this is where the work it could take lives.
// The bare plan prints it too: the plan is the first surface a contributor
// lands on, so "where is the work" is as explicit there as on the verb answers.
const WORK_POINTER = `Pickable work: \`${CONTRIBUTOR_WORK_COMMAND}\` lists the open starter issues an outside contributor can take — read-only, nothing written (docs/CONTRIBUTE-WITH-AN-AGENT.md).`;
// The readiness pointer every plan and verb answer names beside the work and
// walkthrough pointers: `today`/`workDiscovery`/`guide` answer "where is the
// work" and "how do I contribute", but the first question a contributor's
// agent asks is "can this machine contribute" — and `status` is the deployed
// read that answers it, not one of the not-deployed verbs the plan's verb
// list describes. Naming it keeps a first run from dead-ending on
// "enrolled:false" without ever learning the readiness verdicts exist.
const READINESS_POINTER = `Machine readiness: \`${CONTRIBUTOR_READINESS_COMMAND}\` reports this machine's contributor-readiness verdicts and nextStep — the "can this machine contribute" check that runs today (docs/CONTRIBUTE-WITH-AN-AGENT.md).`;
// The compute pointer every plan and verb answer names beside the work,
// readiness and plan pointers: `today` names the doc that walks the join and
// status's localNodes reports the nodes it produced, but the literal command
// that offers this machine's compute today — the one runnable enrollment
// step — appeared only inside status's localNodes clause, so join's refusal
// and leave's footer named the paths without the command. Naming it keeps a
// first run from dead-ending on "not deployed" without ever learning the
// works-today join exists; --json carries the same command as `nodeJoin`.
const NODE_JOIN_POINTER = `Offer this machine's compute: \`${CONTRIBUTOR_NODE_JOIN_COMMAND}\` joins it as a node in a local owner scope it creates itself and keeps the session live — single-host registry, credentials never pooled (docs/add-a-computer.md); the team pool stays by invitation (docs/NODES.md).`;
// status's pool footer pointer: on a pool-configured Mac the works-today
// compute offer is the pool path itself — the same verbs the `join --watch`
// refusal names — never the standalone keep-alive join NODE_JOIN_POINTER
// spells, which this machine's dispatcher refuses. It swaps in for
// NODE_JOIN_POINTER only on the confirmed pool read; every other surface
// keeps the plan-level pointer since the plan names the self-serve path a
// non-pool machine takes.
const NODE_POOL_POINTER = 'Offer this machine\'s compute through the team pool it is configured into: `phm node join --json` re-enrolls it and `phm node worker --runner <path>` holds the batch sessions (docs/NODES.md); the standalone `phm node join --owner <scope> --watch` keep-alive is refused on a pool Mac.';
const PLAN_POINTER = `The full plan: ${CONTRIBUTOR_PLAN_COMMAND}`;
// The pointer sentences JOIN_FIX joins for the one-line error fixes; text
// reports print them one per line instead, the same footer planText lays out.
const JOIN_POINTERS = [TODAY_PATHS, WORK_POINTER, READINESS_POINTER, NODE_JOIN_POINTER, PLAN_POINTER];
const JOIN_FIX = JOIN_POINTERS.join(' ');

function planText(): string {
  const plan = contributorPlan();
  return [
    'Contributor fleet — planned; no public broker is deployed (executable:false).',
    `Repository: ${plan.repoUrl} — the doc paths below are repo-relative to it.`,
    '',
    'Enrollment: a short-lived, revocable grant bound to a node key, owner scope,',
    'capabilities, job limit and maximum data class. The server derives eligibility; a worker never supplies',
    'its own owner or caps. Workers connect outbound only; the private node store and trusted',
    'SSH endpoints are never exposed.',
    '',
    'Data boundary: Public-only jobs; unclassified work fails closed. No private repos,',
    'credentials, merge ability or held-out corpus reaches a community node.',
    '',
    'Custody: bring your own compute (local model, permitted subscription capacity or your own',
    'metered credits) with explicit limits and a quota circuit breaker. Sign in locally; jobs',
    'carry secret NAMES, never values; community nodes get no merge credential.',
    '',
    'Tiers:',
    ...plan.tiers.map(t => `  ${t.name}: ${t.contribution} Boundary: ${t.boundary}`),
    '',
    'Verbs (all planned, none deployed):',
    ...CONTRIBUTOR_VERBS.map(v => `  ${v}: ${plan.verbs[v]}`),
    '',
    'Works today:',
    ...plan.today.map(p => `  ${p.path}: ${p.does}`),
    '',
    WORK_POINTER,
    '',
    READINESS_POINTER,
    '',
    NODE_JOIN_POINTER,
    '',
    'When the broker ships:',
    ...plan.steps.map((s, i) => `  ${i + 1}. ${s}`),
  ].join('\n');
}

/** What status's git probe reports: the presence verdict plus, when the
 *  `git --version` spawn completed and its output parsed a release, the
 *  version read that carries the documented `git switch` floor verdict.
 *  `version` stays null on every leg that cannot name a release — a
 *  missing/unknown verdict, the ENOENT allowlist fallback that proves the
 *  binary exists without running it, or a `--version` output the parser
 *  rejects — never a guessed version. */
export interface ContributorGitProbe {
  verdict: ContributorGitVerdict;
  version: ContributorGitVersion | null;
}

/** What status's pnpm probe reports: the presence verdict plus, when the
 *  `pnpm --version` spawn completed and its output parsed a release, the
 *  version read that carries the pinned-release verdict
 *  `npm run install:worktree` enforces. `version` stays null on every
 *  leg that cannot name a release — a missing/unknown verdict, the ENOENT
 *  allowlist fallback that proves the binary exists without running it,
 *  or a `--version` output the parser rejects — never a guessed version. */
export interface ContributorPnpmProbe {
  verdict: ContributorPnpmVerdict;
  version: ContributorPnpmVersion | null;
}

export interface ContributorDeps {
  /** Test seam for status and leave's local-registry read: this machine's standalone
   *  node records, or null when the registry does not report them — a
   *  pool-configured Mac keeps its nodes on the primary's witness, and an
   *  unreadable store is unknown, never an empty list. */
  localNodes?: () => Promise<readonly ContributorLocalNode[] | null>;
  /** Test seam for the advertised-caps binary probe status runs over the
   *  local-registry nodes' lanes — the same file-presence deps
   *  unverifiedCliCaps takes (home, platform, execPath, executable). */
  cliBinaryDeps?: ProviderBinaryDeps;
  /** Test seam for status's installed-community-CLI read: the cap names of
   *  the agent CLIs installed on this machine — the same file-presence list
   *  `phm node join` reports as installedClis, the caps `--caps` could
   *  advertise. Default: installedAgentClis over cliBinaryDeps. */
  installedClis?: () => string[];
  /** Test seam for status's local-model lane probe — the same
   *  LocalLaneProbeDeps `phm node join` and `phm node lanes` take
   *  (configPath, totalBytes, headroom, platform, arch, endpoint): the
   *  local-lanes.json plus live-headroom plan that decides which omlx caps
   *  this machine could advertise — the sign-in-free compute path neither
   *  the provider sign-in probe nor --caps can name. Default:
   *  probeLocalLanePlan over this machine's real config and telemetry,
   *  with the oMLX endpoint check paid only when the plan advertises caps.
   *  A probe that cannot run reports nothing — the fields stay absent.
   *  Status-only: join and leave never run it. */
  localLanes?: LocalLaneProbeDeps;
  /** Test seam for status's git probe — the `git --version` verdict every
   *  contribution path needs (`git clone`, branch, commit, push), widened
   *  with the version read the real probe also returns so a stub can name
   *  a `git switch` floor result; a bare verdict string reports presence
   *  only and leaves gitVersion unreported, exactly like a probe whose
   *  `--version` output did not parse. Default: probeGit over
   *  cliBinaryDeps, with a probe that cannot run degrading to 'unknown'.
   *  Status-only: join and leave never spawn it. */
  git?: () => ContributorGitVerdict | ContributorGitProbe;
  /** Test seam for status's git-identity probe — the `git config --get
   *  user.name`/`user.email` verdict the first `git commit` needs, the one
   *  prerequisite clone, branch and push never check. Default:
   *  probeGitIdentity over cliBinaryDeps, with a probe that cannot run
   *  degrading to 'unknown'. Status-only: join and leave never spawn it. */
  gitIdentity?: () => ContributorGitIdentityVerdict;
  /** Test seam for status's git-signing probe — the `commit.gpgsign`
   *  verdict the first `git commit` needs when signing is configured:
   *  gitIdentity proves the author keys, but a global `commit.gpgsign=true`
   *  still routes the commit through gpg or ssh-keygen, and a machine
   *  whose signing program or key is absent dies there after every
   *  presence probe passed. Default: probeGitSigning over cliBinaryDeps
   *  projected through contributorGitSigningVerdict, with a probe that
   *  cannot run degrading to 'unknown'. Status-only: join and leave never
   *  spawn it. */
  gitSigning?: () => ContributorGitSigningVerdict;
  /** Test seam for status's npm probe — the `npm --version` verdict every
   *  post-clone step needs (`npm ci`, `npm run dev`, `npx tsx`, the test
   *  suites), the package-manager half of the runtime verdict's floor.
   *  Default: probeNpm over cliBinaryDeps, with a probe that cannot run
   *  degrading to 'unknown'. Status-only: join and leave never spawn it. */
  npm?: () => ContributorNpmVerdict;
  /** Test seam for status's pnpm probe — the `pnpm --version` verdict the
   *  documented `npm run install:worktree` multi-worktree install needs,
   *  the package-manager half of that optional path `npm ci` never
   *  requires. Advisory like gitVersion: reported on status, never a
   *  nextStep blocker. Widened with the version read the real probe also
   *  returns so a stub can name a pinned-release result; a bare verdict
   *  string reports presence only and leaves pnpmVersion unreported,
   *  exactly like a probe whose `--version` output did not parse.
   *  Default: probePnpm over cliBinaryDeps, with a probe that cannot run
   *  degrading to 'unknown'. Status-only: join and leave never spawn it. */
  pnpm?: () => ContributorPnpmVerdict | ContributorPnpmProbe;
  /** Test seam for status's npm-registry probe — the `npm ping` verdict
   *  the `npm ci`/`npm install -g`/`npx` fetches share, the route half of
   *  the install step the npm presence verdict cannot see. Default:
   *  probeNpmRegistry over cliBinaryDeps, with a probe that cannot run
   *  degrading to 'unknown'. Status-only: join and leave never spawn it. */
  npmRegistry?: () => ContributorNpmRegistryVerdict | Promise<ContributorNpmRegistryVerdict>;
  /** Test seam for status's api.github.com probe — the route verdict the
   *  supply scan's anonymous issue/PR reads and every `gh api`/`gh pr
   *  create` call share, the host the github.com git-route and the
   *  npm-registry verdict do not cover. Default: probeGithubApi over
   *  fetch, with a probe that cannot run degrading to 'unknown'.
   *  Status-only: join and leave never fetch. */
  githubApi?: () => ContributorGithubApiVerdict | Promise<ContributorGithubApiVerdict>;
  /** Test seam for status's github.com git-route probe — the route verdict
   *  `git clone`, `git fetch`/`git pull` and an https `git push` share,
   *  the host the api.github.com verdict does not cover. Default:
   *  probeGithubGit over fetch, with a probe that cannot run degrading to
   *  'unknown'. Status-only: join and leave never fetch. */
  githubGit?: () => ContributorGithubGitVerdict | Promise<ContributorGithubGitVerdict>;
  /** Test seam for status's gh probe — the `gh auth status --json hosts`
   *  verdict a join reports as ghAuth, widened with 'absent' when no gh
   *  binary resolved on
   *  PATH or at the checked install paths. Default: probeGhAuth, with a
   *  probe that cannot run degrading to 'unknown'. Status-only: join and
   *  leave never spawn it. */
  ghAuth?: () => GhAuthVerdict;
  /** Test seam for status's combined gh read — the one `gh auth status
   *  --json hosts` spawn answering BOTH the ghAuth sign-in verdict and the
   *  ghScopes credential-scope verdict, paid once where the per-verdict
   *  defaults would spawn gh twice: `gh auth status` validates the
   *  credential against GitHub's API on every call. Consulted only when
   *  neither ghAuth nor ghScopes is stubbed — a stubbed side keeps its own
   *  seam (and its own probe for the unstubbed sibling) exactly as before.
   *  Default: probeGhAuthScopes over cliBinaryDeps, with a probe that
   *  cannot run degrading both verdicts to 'unknown'. Status-only: join
   *  and leave never spawn it. */
  ghAuthScopes?: () => { auth: GhAuthVerdict; scopes: ContributorGhScopesVerdict } | Promise<{ auth: GhAuthVerdict; scopes: ContributorGhScopesVerdict }>;
  /** Test seam for status's GitHub-fork read — whether the gh-signed-in
   *  account already holds the fork of ashlrai/phantom the documented
   *  `gh repo fork` step creates, the artifact `git remote add fork` and
   *  `gh pr create` need. Runs only when ghAuth reports 'ok' — every other
   *  gh verdict means gh cannot answer, so the field stays absent rather
   *  than claiming a check that never ran. Default: probeGhFork over
   *  cliBinaryDeps, with a probe that cannot run degrading to 'unknown'.
   *  Status-only: join and leave never spawn it. */
  fork?: () => ContributorForkVerdict | Promise<ContributorForkVerdict>;
  /** Test seam for status's gh-scope probe — whether the credential gh
   *  resolves for github.com commands carries the `repo`/`public_repo`
   *  OAuth scope `gh repo fork`, `gh pr create` and gh-helper pushes
   *  need, the authorization half ghAuth's "the token validates" cannot
   *  see; the deciding credential is the `active` entry a
   *  GH_TOKEN/GITHUB_TOKEN environment token wins over the stored
   *  login. Runs only when ghAuth reports 'ok' — every other gh verdict
   *  means gh cannot answer what its credential may do, so the field
   *  stays absent rather than claiming a check that never ran. Default:
   *  probeGhScopes over cliBinaryDeps, with a probe that cannot run
   *  degrading to 'unknown'. Status-only: join and leave never spawn
   *  it. */
  ghScopes?: () => ContributorGhScopesVerdict | Promise<ContributorGhScopesVerdict>;
  /** Test seam for status's provider sign-in read — the per-provider
   *  verdicts `phm node join` reports under providerSignIn, here covering
   *  every probed provider including 'ok' and 'absent'. Default:
   *  probeProviderStates projected through contributorProviderSignIn, with
   *  a probe that cannot run degrading every provider to 'unknown'.
   *  Status-only: join and leave never spawn it. */
  providerSignIn?: () => Record<string, ContributorProviderVerdict>;
  /** Test seam for status's runtime verdict — the `process.version`
   *  spelling the engines floor is checked against. Default: the real
   *  running runtime. Status-only: join and leave never read it. */
  nodeVersion?: () => string;
  /** Test seam for status's phantom-checkout read: the verdict
   *  contributorCheckout projects — location, plus on a present checkout
   *  its dependency state and on an absent one a conventional-location
   *  clone the elsewhere probe found — or null when the probe could not
   *  report; unknown stays unknown. Default: phantomCheckoutRoot over the
   *  working directory, the same anchor `phm fleet supply --contributor`
   *  uses for its checkout-local sources, then checkoutDepsState over the
   *  resolved root, or probeCheckoutElsewhere over the conventional clone
   *  parents when the walk finds none. Status-only: join and leave never
   *  run it. */
  checkout?: () => Promise<ContributorCheckout | null>;
  /** Test seam for status's checkout repo-access probe — the `git -C
   *  <root> rev-parse --is-inside-work-tree` verdict proving git will run
   *  repository commands inside the resolved checkout: 'unsafe' is the
   *  "detected dubious ownership" refusal container and multi-user
   *  filesystems raise, 'no-repo' a checkout tree with no .git, 'blocked'
   *  any other completed refusal and 'unknown' a check that could not
   *  complete. Runs only when the checkout verdict resolved a present
   *  root — every other state has no repository to probe, so the field
   *  stays absent. Default: probeGitRepo over cliBinaryDeps. Status-only:
   *  join and leave never spawn it. */
  gitRepo?: () => ContributorGitRepoVerdict | Promise<ContributorGitRepoVerdict>;
  /** Test seam for status's checkout source-tree probe — whether the
   *  resolved checkout's working tree carries the directories the
   *  documented commands run from (src/, test/, scripts/, docs/, site/,
   *  queue/): 'complete'
   *  all present, 'sparse' one absent and `git sparse-checkout list`
   *  proves sparse-checkout active, 'partial' one absent and sparse not
   *  proven, 'unknown' the presence check could not complete. Runs only
   *  when the checkout verdict resolved a present root AND gitRepo
   *  reported 'ok' — every other state has no repository git will
   *  operate in, so the field stays absent. Default: probeCheckoutTree
   *  over cliBinaryDeps. Status-only: join and leave never spawn it. */
  tree?: () => ContributorTreeVerdict | Promise<ContributorTreeVerdict>;
  /** Test seam for status's upstream-remote probe — the `git -C <root>
   *  remote -v` verdict proving the checkout's `origin` remote FETCHES
   *  the canonical repository, the fetch half of the remote pair
   *  forkRemote's push half complements: 'ok' an origin `(fetch)` line
   *  carries the ashlrai/phantom url, 'missing' the read completed with
   *  none — a fork-first clone, the sibling repos' fork-`origin` layout
   *  and a remote-less checkout alike — 'unknown' a check that could not
   *  complete. Runs only when the checkout resolved a present root AND
   *  gitRepo reported 'ok' — every other state has no repository git
   *  will operate in, so the field stays absent. Default:
   *  probeUpstreamRemote over cliBinaryDeps. Status-only: join and leave
   *  never spawn it. */
  upstreamRemote?: () => ContributorUpstreamRemoteVerdict | Promise<ContributorUpstreamRemoteVerdict>;
  /** Test seam for status's fork-remote probe — the `git -C <root> remote
   *  -v` verdict proving the checkout has a remote whose push url points
   *  at a GitHub fork of ashlrai/phantom, the local half of the artifact
   *  ghFork proves tracker-side: 'ok' a fork-shaped push url exists,
   *  'missing' the read completed with none, 'unknown' a check that could
   *  not complete. Runs only when the checkout resolved a present root
   *  AND gitRepo reported 'ok' — every other state has no repository git
   *  will operate in, so the field stays absent. Default: probeForkRemote
   *  over cliBinaryDeps. Status-only: join and leave never spawn it. */
  forkRemote?: () => ContributorForkRemoteVerdict | Promise<ContributorForkRemoteVerdict>;
  /** Test seam for status's push-auth probe — whether git can authenticate
   *  a push to the checkout's fork remote, the last prerequisite `git
   *  push fork` checks that no other verdict reads: 'ok' the transport's
   *  own check proved a credential (https: `git credential fill` returned
   *  a stored github.com password; ssh: a bounded BatchMode `ssh -T
   *  git@github.com` authenticated), 'missing' the check completed with
   *  no credential, 'unknown' a check that could not complete. Runs only
   *  when forkRemote reported 'ok' — every other state has no fork push
   *  target to authenticate, so the field stays absent. Default:
   *  probePushAuth over cliBinaryDeps. Status-only: join and leave never
   *  spawn it. */
  pushAuth?: () => ContributorPushAuthVerdict | Promise<ContributorPushAuthVerdict>;
  /** Test seam for status's origin-sync probe — whether the checkout's
   *  `refs/remotes/origin/master` tracking ref matches the master head
   *  `git ls-remote origin refs/heads/master` advertises: 'current' the
   *  two shas match, 'stale' the local ref is absent or names a different
   *  commit — `git fetch origin` is the fix — 'unknown' a check that
   *  could not complete. Runs only when the checkout resolved a present
   *  root AND gitRepo reported 'ok' — every other state has no
   *  repository git will operate in, so the field stays absent. Default:
   *  probeOriginSync over cliBinaryDeps. Status-only: join and leave
   *  never spawn it. */
  originSync?: () => ContributorOriginSyncVerdict | Promise<ContributorOriginSyncVerdict>;
  /** Test seam for status's phm-version verdict — the running build's own
   *  version against the resolved checkout's declared package.json version,
   *  projected by contributorPhm. Default: localPhmVersion() for the
   *  running leg plus checkoutPackageVersion over the checkout probe's
   *  resolved root — a null checkout leg when no checkout resolved, its
   *  package.json cannot be read, or the checkout probe itself could not
   *  report. Status-only: join and leave never read it. */
  phm?: () => ContributorPhm | Promise<ContributorPhm>;
  /** Test seam for the running build's version leg alone — pins the drift
   *  direction without depending on this checkout's real package.json.
   *  Default: localPhmVersion(). Status-only: join and leave never read
   *  it. */
  phmVersion?: () => string | null;
  /** Test seam for status's published-version read — the latest
   *  @ashlr/phantom release on registry.npmjs.org, the drift fallback the
   *  phm verdict compares against only when no checkout version exists to
   *  compare (outside a checkout, an absent or unreadable package.json, or
   *  a checkout probe that could not report). The resolved version string,
   *  or null when the registry read could not resolve one — unknown stays
   *  unknown. Default: probePublishedPhmVersion over the update channel's
   *  registry probe. Status-only: join and leave never read it, and a
   *  resolved checkout version never pays the read. */
  phmPublished?: () => string | null | Promise<string | null>;
  /** Test seam for status's disk probe — free bytes on the filesystem
   *  holding this machine's home directory, or null when the measurement
   *  could not run; contributorDisk projects the reading to the {freeBytes,
   *  verdict} field. Default: probeDiskFree — statfs of the home directory,
   *  the same reader `phm node capacity` and `phm nodes doctor` pay.
   *  Status-only: join and leave never run it. */
  disk?: () => number | null;
  /** Test seam for status's memory probe — the platform memory-headroom
   *  reading (freePercent, swapGb, pressureLevel) or null when telemetry
   *  could not be read; contributorMemory projects it through the pool's
   *  own assessHostHeadroom floor to the {freePercent, pressureLevel,
   *  verdict} field. Default: probeMemoryHeadroom —
   *  allocatableMemoryHeadroom, the allocatable-share reading `phm node
   *  capacity` publishes. Status-only: join and leave never run it. */
  memory?: () => HostHeadroom | null;
  /** Test seam for status's capacity read — the {slots, ramBytes, held}
   *  offer assessNodeCapacity computes from this machine's RAM, the same
   *  memory-headroom and free-disk readings the memory/disk verdicts already
   *  pay for, so the field costs no third probe. Default: that assessment
   *  over totalmem() and the resolved readings — the pre-lease offer a join
   *  starts from (shareNodeCapacity's host-slot registry is runtime lease
   *  state a readiness check neither reads nor mints), never the
   *  lease-adjusted figure `phm node pool status` reports. A null return
   *  leaves the field unreported, the same "check never ran" an absent
   *  probe keeps. Status-only: join and leave never run it. */
  capacity?: () => NodeCapacity | null;
}

/** The live file-presence verdict `phm node status` prints as
 *  `unverified-caps=` and `phm nodes` as "unverified caps", carried onto the
 *  contributor status rows: one probe over the union of advertised lanes
 *  (only caps naming a known agent CLI are ever probed, so build/gh/pack/
 *  omlx/phm caps cost nothing), then each node's own misses — the same
 *  batching statusUnverifiedCaps applies. A standalone registry only ever
 *  holds this machine's nodes, so the check is exact; a miss means "not at
 *  an allowlisted path", never proof the lane is unservable. */
function withUnverifiedCaps(
  nodes: readonly ContributorLocalNode[],
  deps: ProviderBinaryDeps,
  check: (caps: readonly string[], deps: ProviderBinaryDeps) => string[],
): ContributorLocalNode[] {
  const all = [...new Set(nodes.flatMap(n => n.lanes))];
  if (all.length === 0) return [...nodes];
  const missing = new Set(check(all, deps));
  if (missing.size === 0) return [...nodes];
  return nodes.map(n => {
    const bad = n.lanes.filter(c => missing.has(c)).sort();
    return bad.length === 0 ? n : { ...n, unverifiedCaps: bad };
  });
}

/** Why the local node registry could not be read — the classification
 *  `phm node contributor status` reports as `localNodesStore` so a broken
 *  ~/.ashlr/nodes store is named instead of reading as the same silent null
 *  a pool witness produces. Kept to the store's own operator-facing
 *  messages; anything else is 'unreadable', never a guessed cause. */
type LocalNodesStoreReason = 'corrupt' | 'unsafe' | 'capacity' | 'invalid' | 'unreadable';

function localNodesStoreReason(error: unknown): LocalNodesStoreReason {
  const message = error instanceof Error ? error.message : '';
  if (message === 'Drive nodes state file is corrupt') return 'corrupt';
  if (message === 'Drive nodes state capacity exceeded') return 'capacity';
  if (message === 'Invalid drive nodes state') return 'invalid';
  if (/^(?:Unsafe drive nodes state|Private storage must be|Cannot create filesystem root)/.test(message)) return 'unsafe';
  return 'unreadable';
}

/** status and leave's real read: the node records this machine holds in the standalone
 *  registry — the compute it already contributes through the path that works
 *  today. Mirrors `phm node lanes`' registry check: a pool Mac's nodes live on
 *  the primary's witness (null — this store is not their authority), a missing
 *  nodes.json is a positive "never joined" (`[]`, and the existsSync guard
 *  keeps the probe from creating the store since every transaction writes it
 *  back), and any read failure degrades to null — unknown stays unknown, with
 *  the store's own reason carried on `storeReason` so status can name it. */
async function readLocalNodes(binaryDeps: ProviderBinaryDeps = {}): Promise<{ nodes: readonly ContributorLocalNode[] | null; storeReason?: LocalNodesStoreReason }> {
  try {
    const [{ hasNodePool }, { DriveNodes, LocalNodesStore }, { ashlrHome },
      { canonicalPath, privateDirectory }, { join }, { existsSync },
      { unverifiedCliCaps }] = await Promise.all([
      import('./node-pool.js'), import('../core/drive/nodes/index.js'), import('../core/cloud/store.js'),
      import('../core/universe/artifacts.js'), import('node:path'), import('node:fs'),
      import('../core/drive/nodes/provider-binary.js')]);
    // A pool-configured Mac's nodes live on the primary's witness: nodePool
    // already reports that known state, so the null carries no storeReason.
    if (hasNodePool()) return { nodes: null };
    if (!existsSync(join(ashlrHome(), 'nodes', 'nodes.json'))) return { nodes: [] };
    const store = new LocalNodesStore(privateDirectory(canonicalPath(join(ashlrHome(), 'nodes'))));
    const state = new DriveNodes(store).snapshot();
    // A pool witness store's nodes are remote workers, not this machine's joins.
    if (state.pool !== undefined) return { nodes: null };
    return { nodes: withUnverifiedCaps(contributorLocalNodes(state), binaryDeps, unverifiedCliCaps) };
  } catch (error) {
    // The read failed — name the store's own reason so status can report the
    // broken registry the fleet verbs would refuse on, not a silent null.
    return { nodes: null, storeReason: localNodesStoreReason(error) };
  }
}

/** status's provider sign-in read: the same exit-code-only probe a bare
 *  `phm node join` runs to auto-advertise provider lanes, projected to the
 *  per-provider verdicts the join reply names — here covering every probed
 *  provider, 'ok' and 'absent' included, so a contributor sees the whole
 *  picture before the mutating join. A probe that cannot run at all degrades
 *  every provider to 'unknown' — the check could not complete, never a
 *  guessed verdict. Status-only: join and leave never spawn it. */
async function readProviderSignIn(binaryDeps: ProviderBinaryDeps): Promise<Record<string, ContributorProviderVerdict>> {
  try {
    const { probeProviderStates } = await import('../core/drive/nodes/worker.js');
    return contributorProviderSignIn(probeProviderStates(undefined, binaryDeps));
  } catch {
    return Object.fromEntries(NODE_PROVIDERS.map(p => [p, 'unknown' as const]));
  }
}

const DEPS_MARKERS: ReadonlyArray<readonly [marker: string, lockfile: string]> = [
  ['.package-lock.json', 'package-lock.json'],
  ['.modules.yaml', 'pnpm-lock.yaml'],
  ['.yarn-integrity', 'yarn.lock'],
];

/** status's checkout dependency probe: whether the resolved phantom
 *  checkout's dependencies are installed — the last prerequisite the
 *  documented flow needs before `npm test`, `npm run dev`, `npx tsx` and
 *  `node scripts/verify-changed.mjs` can run, and the one every other status
 *  probe can pass without: a fresh clone has git, gh, npm, sign-ins and a
 *  checkout verdict yet still dead-ends at the first test run until
 *  `npm ci` completes. 'installed' requires a recognized install marker
 *  inside the checkout's node_modules — npm's `.package-lock.json`,
 *  pnpm's `.modules.yaml` or yarn's `.yarn-integrity`, the markers the
 *  documented installs leave — so a node_modules that exists without one
 *  (a partial or foreign install) reads 'unknown', never a guessed
 *  installed. 'missing' is the positive no-node_modules answer — no
 *  install has completed there — and any stat failure that is not ENOENT
 *  stays 'unknown': the check could not complete, never a verdict either
 *  way. A proven marker also answers freshness: each package manager
 *  writes its lockfile before the install marker (npm and pnpm both order
 *  it that way), so a lockfile whose mtime postdates the marker means a
 *  `git pull` or rebase moved the manifest past what node_modules holds
 *  — 'stale', the state where every other probe stays green and `npm test`
 *  still dies on packages the lockfile moved past. A lockfile that is
 *  absent or unreadable cannot prove staleness and degrades to
 *  'installed', never a guessed 'stale'. One checkout can carry markers
 *  from more than one package manager — the documented `npm ci` followed
 *  by `npm run install:worktree`'s pnpm install leaves `.package-lock.json`
 *  beside `.modules.yaml`, and pnpm does not remove npm's marker — so the
 *  freshness read keys on the newest marker, the install that last wrote
 *  the tree (`npm ci` deletes node_modules outright, so a surviving older
 *  marker is a leftover, not a co-owner); only its lockfile can prove
 *  staleness, and checking markers in list order would let a stale pnpm
 *  install read 'installed' off an older npm marker — a fabricated-fresh
 *  verdict that hides the `npm test` death 'stale' exists to name.
 *  Exported for the suite's temp-dir checks; status-only: join and leave
 *  never call it. */
export async function checkoutDepsState(root: string): Promise<ContributorDepsVerdict> {
  const nm = join(root, 'node_modules');
  let isDir = false;
  try { isDir = (await stat(nm)).isDirectory(); }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unknown'; }
  if (!isDir) return 'unknown';
  const markers: { mtimeMs: number; lockfile: string }[] = [];
  for (const [marker, lockfile] of DEPS_MARKERS) {
    let markerStat: Awaited<ReturnType<typeof stat>>;
    try { markerStat = await stat(join(nm, marker)); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return 'unknown'; continue; }
    markers.push({ mtimeMs: markerStat.mtimeMs, lockfile });
  }
  if (markers.length === 0) return 'unknown';
  // The newest marker names the install that owns the tree; markers tied at
  // that mtime are co-owners on a coarse-granularity filesystem, so each is
  // checked — a proven staleness on any of them is still a real 'stale'.
  const newest = Math.max(...markers.map(m => m.mtimeMs));
  for (const { mtimeMs, lockfile } of markers) {
    if (mtimeMs !== newest) continue;
    try {
      if ((await stat(join(root, lockfile))).mtimeMs > mtimeMs) return 'stale';
    } catch { /* absent or unreadable lockfile cannot prove staleness */ }
  }
  return 'installed';
}

/** status's phantom-checkout read: the same `phantomCheckoutRoot` ancestor
 *  walk `phm fleet supply --contributor` runs over the working directory for
 *  its checkout-local sources (ROADMAP.md, TODO comments), so the verdict
 *  answers "would those sources resolve from here" exactly — present inside
 *  a clone (a worktree counts: the walk matches package.json, not .git),
 *  absent from the home directory or a foreign repository. Every
 *  "works today" code path needs the clone too — the fork pull-request flow
 *  branches and pushes inside it — so a contributor whose every other probe
 *  is green still needs this verdict before the first mutating step. A
 *  present verdict also carries the checkout's dependency state: the clone
 *  is necessary but not sufficient — `npm ci` still has to run before the
 *  test suites, `npm run dev` or `npx tsx` resolve anything. An absent
 *  verdict also carries the elsewhere probe's find when a conventional-
 *  location clone exists: `cd` into it beats a second `git clone`. A probe
 *  that cannot run degrades to null — the field's unknown state, never a
 *  guessed verdict; a deps or elsewhere read that fails degrades to the
 *  location verdict alone. Status-only: join and leave never run it. */
async function readCheckout(): Promise<ContributorCheckout | null> {
  try {
    const { phantomCheckoutRoot, probeCheckoutElsewhere } = await import('../core/fleet/supply.js');
    const root = await phantomCheckoutRoot(process.cwd());
    if (root === null) {
      // The elsewhere read is a hint layered on the absent verdict, never
      // part of it: a probe failure (or a homedir() that cannot resolve)
      // leaves the location verdict standing alone rather than sinking it.
      let elsewhere: string | null = null;
      try { elsewhere = await probeCheckoutElsewhere(homedir()); } catch { /* hint only */ }
      return contributorCheckout(null, undefined, elsewhere ?? undefined);
    }
    const deps = await checkoutDepsState(root).catch(() => undefined);
    return contributorCheckout(root, deps);
  } catch { return null; }
}

/** status's checkout-version read: the resolved phantom checkout's declared
 *  package.json version — the comparison target the phm drift verdict
 *  measures the running build against. phantomCheckoutRoot already proved
 *  the file names @ashlr/phantom during its walk, so this is one bounded
 *  read of a file the walk just parsed; any failure — unreadable,
 *  unparseable, or a version that is not a non-empty string — degrades to
 *  null, the "no comparable target" the drift verdict reports as unknown
 *  rather than guessing a version. Exported for the suite's temp-dir
 *  checks; status-only: join and leave never call it. */
export async function checkoutPackageVersion(root: string): Promise<string | null> {
  try {
    const pkg: unknown = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    if (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg)) return null;
    const version = (pkg as Record<string, unknown>)['version'];
    return typeof version === 'string' && version.length > 0 ? version : null;
  } catch { return null; }
}

/** status's published-version read: the latest @ashlr/phantom release on
 *  registry.npmjs.org — the fallback drift target the phm verdict compares
 *  the running build against only when no checkout version exists to
 *  compare, which is exactly the first-run shape the checkout comparison
 *  cannot serve: a global `npm install -g @ashlr/phantom` on a machine
 *  that has not cloned yet. Reuses the update channel's registry probe —
 *  credentials omitted, no redirects, a bounded read of the `/latest`
 *  packument — so the version it reports is the same one `phm update`
 *  would offer. A registry that cannot answer, a packument naming a
 *  different package, or a version spelling outside the strict x.y.z
 *  release shape all degrade to null — 'unknown', never a guessed
 *  version. Status-only: join and leave never read it, and a resolved
 *  checkout version never pays the read. */
async function probePublishedPhmVersion(): Promise<string | null> {
  try {
    const [{ probeNpmRegistry: fetchLatestPhantom }, { PHANTOM_PACKAGE_NAME }] = await Promise.all([
      import('../core/update/registry.js'), import('../core/fleet/supply.js')]);
    const probe = await fetchLatestPhantom(PHANTOM_PACKAGE_NAME);
    const metadata = probe.metadata as { name?: string; version?: string } | null;
    return metadata?.name === PHANTOM_PACKAGE_NAME && typeof metadata.version === 'string' && /^\d+\.\d+\.\d+$/.test(metadata.version)
      ? metadata.version : null;
  } catch { return null; }
}

/** status's git probe: `git --version` must run for every contribution path —
 *  the documented flow starts at `git clone` and the pull-request path needs
 *  branch, commit and push — yet the other status probes (gh sign-in,
 *  provider sign-ins, installed CLIs) can all pass on a machine with no git.
 *  The spawn resolves git through this process's PATH exactly like `phm
 *  doctor`'s readiness check; an ENOENT — PATH found no git — falls back to
 *  the allowlisted install paths before 'missing', so a PATH-stripped agent
 *  session does not misreport an installed git as absent. A non-zero exit,
 *  a killed probe or any other spawn failure stays 'unknown' — the check
 *  could not complete, never a verdict either way. The same spawn's stdout
 *  feeds contributorGitVersion, so a completed `git --version` also carries
 *  the release the documented `git switch` floor (2.23) is checked against —
 *  the version read the `gitVersion` field reports beside the 'ok' verdict,
 *  null on every leg that cannot name a release. Status-only: join and
 *  leave never spawn it. */
function probeGit(deps: ProviderBinaryDeps): ContributorGitProbe {
  const bare = (verdict: ContributorGitVerdict): ContributorGitProbe => ({ verdict, version: null });
  try {
    const r = spawnSync('git', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 });
    if (r.error === undefined) {
      if (r.status !== 0) return bare('unknown');
      return { verdict: 'ok', version: contributorGitVersion(r.stdout ?? '') };
    }
    if ((r.error as NodeJS.ErrnoException).code !== 'ENOENT') return bare('unknown');
    const executable = deps.executable ?? executableFile;
    return bare(binaryCandidates('git', deps).some(executable) ? 'ok' : 'missing');
  } catch { return bare('unknown'); }
}

/** status's git-identity probe: `git --version` proves the binary runs, but
 *  the first `git commit` needs an author identity — `user.name` and
 *  `user.email` — that clone, branch and push never check, so a machine can
 *  pass every other probe and still die at "Author identity unknown" (where
 *  git's auto-detect cannot guess) or author an auto-detected `user@host`
 *  ident GitHub cannot attribute to the contributor's account. The check is
 *  `git config --get` for both keys — the effective value across system,
 *  global, local and env-injected (GIT_CONFIG_*) config — with an empty
 *  value counting as unset, since `user.name ""` shadows the global value
 *  and git still refuses the commit. 'ok' needs both non-empty; 'missing'
 *  is the completed read with either unset; 'unknown' is a check that could
 *  not complete — no git binary resolved, a spawn failure or a config read
 *  git itself rejected — never a verdict either way. Only presence decides
 *  the verdict: the name and email values themselves are never read out, so
 *  no personal data reaches the report. The spawn resolves git through this
 *  process's PATH like probeGit, falling back to the allowlisted install
 *  paths on ENOENT so a PATH-stripped agent session still gets a verdict.
 *  Status-only: join and leave never spawn it.
 *
 *  Git resolves each ident field env-first, then config, then auto-detect:
 *  GIT_AUTHOR_NAME/GIT_AUTHOR_EMAIL cover the author role and
 *  GIT_COMMITTER_NAME/GIT_COMMITTER_EMAIL the committer role independently
 *  of user.name/user.email (the committer never reads the author vars —
 *  verified against `git var GIT_COMMITTER_IDENT`), so a complete env
 *  identity is as attributable as the config pair. The fix text's own
 *  `export GIT_AUTHOR_NAME=… GIT_COMMITTER_NAME=…` alternative would
 *  otherwise leave this verdict 'missing' forever — the documented fix
 *  could never clear the check that prescribed it. Each field counts as
 *  sourced when its env var is non-empty (an empty export is no identity,
 *  matching git's own unset treatment) or its config key read non-empty;
 *  a field with neither falls to git's auto-detect — the unattributed
 *  ident this verdict exists to flag — so a partial env (author vars
 *  only) still reads 'missing' on the committer half. */
function probeGitIdentity(deps: ProviderBinaryDeps): ContributorGitIdentityVerdict {
  try {
    const executable = deps.executable ?? executableFile;
    let bin = 'git';
    // true: git resolved the key to a non-empty value; false: the read
    // completed and the key is unset or empty; undefined: the check itself
    // could not complete.
    const configured = (key: string): boolean | undefined => {
      for (;;) {
        const r = spawnSync(bin, ['config', '--get', key],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 });
        if (r.error === undefined) {
          if (r.status === 0) return (r.stdout ?? '').trim().length > 0;
          return r.status === 1 ? false : undefined;
        }
        if ((r.error as NodeJS.ErrnoException).code !== 'ENOENT' || bin !== 'git') return undefined;
        const resolved = binaryCandidates('git', deps).find(executable);
        if (resolved === undefined) return undefined;
        bin = resolved;
      }
    };
    const name = configured('user.name');
    const email = configured('user.email');
    if (name === undefined || email === undefined) return 'unknown';
    // Presence only, never the value — the same discipline the config reads
    // keep, so an env-provided identity reports 'ok' without its contents
    // reaching the report.
    const envSet = (key: string): boolean => (process.env[key] ?? '').trim().length > 0;
    const author = (envSet('GIT_AUTHOR_NAME') || name) && (envSet('GIT_AUTHOR_EMAIL') || email);
    const committer = (envSet('GIT_COMMITTER_NAME') || name) && (envSet('GIT_COMMITTER_EMAIL') || email);
    return author && committer ? 'ok' : 'missing';
  } catch { return 'unknown'; }
}

/** status's git-signing probe: `git --version` and the identity reads prove
 *  the binary and author config, but a machine can still carry a
 *  `commit.gpgsign=true` in its effective config — common on
 *  security-conscious setups — pointing at a signing program or key that
 *  is not there, and the first `git commit` dies inside gpg or
 *  ssh-keygen after clone, branch, install and every presence probe
 *  already passed. The read is three legs `git config` walks first:
 *  `--bool --get commit.gpgsign` gates everything (unset or false needs
 *  no signature at all); when true, `gpg.format` picks the signing stack
 *  — openpgp (the unset default) resolves `gpg.openpgp.program` then the
 *  `gpg.program` legacy synonym then 'gpg', x509 resolves
 *  `gpg.x509.program` then 'gpgsm', and each proves its program with
 *  `--version` before the key leg runs (openpgp lists secret keys with
 *  `--batch --with-colons --list-secret-keys [user.signingkey]` — a `sec`
 *  line proves a usable secret key and gpg's exit 2 proves the configured
 *  pattern matched none; x509's gpgsm keyring stays unprobed, so a running
 *  program reports 'unknown' rather than a guessed pass); ssh resolves
 *  `gpg.ssh.program` (a custom program leaves the leg 'unknown'), then
 *  `user.signingkey` — a `key::`/raw spec or an unset key with
 *  `gpg.ssh.defaultKeyCommand` set stays 'unknown' since the agent-held
 *  or command-produced key cannot be listed, unset with neither is the
 *  provable 'absent', and a path value is proven by `ssh-keygen -l -f` —
 *  the same spawn proves the tool and reads the key, so program and key
 *  report together. Program spawns fall back to the allowlisted install
 *  paths on ENOENT exactly like the git reads, since a PATH-stripped
 *  agent session does not mean the program is absent; the signingkey
 *  value itself is only ever a spawn argument — it never reaches the
 *  report, the same discipline probeGitIdentity keeps for the identity
 *  values. 'missing' is always a completed read that proves a needed
 *  piece absent; 'unknown' is a check that could not complete or cannot
 *  prove either way. Status-only: join and leave never spawn it.
 *  Exported for the suite's fake-run checks. */
export function probeGitSigning(run: typeof spawnSync = spawnSync, deps: ProviderBinaryDeps = {}): ContributorGitSigningRead {
  const unread = (): ContributorGitSigningRead => ({ required: 'unknown', format: 'unknown', program: 'unchecked', key: 'unchecked' });
  const done = (required: ContributorGitSigningRead['required'], format: ContributorGitSigningRead['format'],
    program: ContributorGitSigningRead['program'], key: ContributorGitSigningRead['key']): ContributorGitSigningRead =>
    ({ required, format, program, key });
  try {
    const executable = deps.executable ?? executableFile;
    let bin = 'git';
    const gitConfig = (key: string, bool = false): { status: number | null; stdout: string } | undefined => {
      for (;;) {
        const r = run(bin, ['config', ...(bool ? ['--bool'] : []), '--get', key],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 });
        if (r.error === undefined) return { status: r.status, stdout: r.stdout ?? '' };
        if ((r.error as NodeJS.ErrnoException).code !== 'ENOENT' || bin !== 'git') return undefined;
        const resolved = binaryCandidates('git', deps).find(executable);
        if (resolved === undefined) return undefined;
        bin = resolved;
      }
    };
    const configValue = (key: string): string | null | undefined => {
      const r = gitConfig(key);
      if (r === undefined || r.status === null) return undefined;
      if (r.status === 1) return null;
      return r.status === 0 ? r.stdout : undefined;
    };
    const gpgsign = gitConfig('commit.gpgsign', true);
    if (gpgsign === undefined || gpgsign.status === null || gpgsign.status > 1) return unread();
    if (gpgsign.status === 1) return done('unset', 'unknown', 'unchecked', 'unchecked');
    const on = gpgsign.stdout.trim();
    if (on === 'false') return done('false', 'unknown', 'unchecked', 'unchecked');
    if (on !== 'true') return unread();
    const formatRaw = configValue('gpg.format');
    if (formatRaw === undefined) return done('true', 'unknown', 'unchecked', 'unchecked');
    const normalized = formatRaw === null ? 'openpgp' : formatRaw.trim().toLowerCase();
    const format: ContributorGitSigningRead['format'] =
      normalized === 'openpgp' || normalized === 'x509' || normalized === 'ssh' ? normalized : 'unknown';
    if (format === 'unknown') return done('true', format, 'unchecked', 'unchecked');
    // Program spawns share the git reads' ENOENT allowlist fallback: a
    // PATH-stripped session does not mean gpg/ssh-keygen is absent, so the
    // resolved install path is tried before the leg reports 'missing'.
    const spawnProg = (prog: string, args: readonly string[], timeout = 5_000) => {
      let name = prog;
      let fellBack = false;
      for (;;) {
        const r = run(name, [...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout });
        if (r.error === undefined) return { r, enoent: false };
        if ((r.error as NodeJS.ErrnoException).code !== 'ENOENT') return { r, enoent: false };
        // ENOENT on the bare name earns one allowlisted-path retry — a
        // PATH-stripped session does not mean the program is absent — and
        // ENOENT on that resolved path (or none resolving at all) is the
        // provable 'missing' the leg reports.
        if (fellBack) return { r, enoent: true };
        const alt = binaryCandidates(prog, deps).find(executable);
        if (alt === undefined) return { r, enoent: true };
        name = alt;
        fellBack = true;
      }
    };
    if (format === 'ssh') {
      const sshProgram = configValue('gpg.ssh.program');
      if (sshProgram === undefined) return done('true', format, 'unknown', 'unknown');
      // A custom ssh signing program has semantics the probe cannot
      // reproduce — 'unknown', never a guessed pass or fail.
      if (sshProgram !== null && sshProgram.trim() !== '' && sshProgram.trim() !== 'ssh-keygen') {
        return done('true', format, 'unknown', 'unknown');
      }
      const signingKey = configValue('user.signingkey');
      if (signingKey === undefined) return done('true', format, 'unknown', 'unknown');
      if (signingKey === null || signingKey.trim() === '') {
        const dkc = configValue('gpg.ssh.defaultKeyCommand');
        if (dkc === undefined) return done('true', format, 'unknown', 'unknown');
        return done('true', format, 'unchecked', dkc === null || dkc.trim() === '' ? 'absent' : 'unknown');
      }
      const key = signingKey.trim();
      // `key::` specs and the deprecated raw `ssh-*`/`ecdsa-*`/`sk-*` blobs
      // name public keys whose private half lives in ssh-agent — the probe
      // cannot list the agent, so the leg stays 'unknown'.
      if (key.startsWith('key::') || /^(ssh-|ecdsa-|sk-)/.test(key)) {
        return done('true', format, 'unchecked', 'unknown');
      }
      // Anything else is a key file path: only an absolute path can be
      // proven — git's tilde and relative resolution is not something the
      // probe reproduces safely.
      if (!isAbsolute(key)) return done('true', format, 'unchecked', 'unknown');
      try {
        if (!statSync(key).isFile()) return done('true', format, 'unchecked', 'absent');
      } catch (e) {
        return done('true', format, 'unchecked', (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unknown');
      }
      const lf = spawnProg('ssh-keygen', ['-l', '-f', key]);
      if (lf.enoent) return done('true', format, 'missing', 'unchecked');
      if (lf.r.error !== undefined || lf.r.status === null) return done('true', format, 'unknown', 'unknown');
      if (lf.r.status === 0) return done('true', format, 'present', 'present');
      return done('true', format, 'present', 'unknown');
    }
    // gpg-backed formats resolve gpg.<format>.program — with gpg.program
    // the openpgp legacy synonym — then prove the program with --version.
    let program = configValue(format === 'x509' ? 'gpg.x509.program' : 'gpg.openpgp.program');
    if (program === undefined) return done('true', format, 'unknown', 'unchecked');
    if (program === null || program.trim() === '') {
      program = format === 'openpgp' ? configValue('gpg.program') : null;
      if (program === undefined) return done('true', format, 'unknown', 'unchecked');
    }
    const programName = program === null || program.trim() === '' ? (format === 'x509' ? 'gpgsm' : 'gpg') : program.trim();
    const pv = spawnProg(programName, ['--version']);
    if (pv.enoent) return done('true', format, 'missing', 'unchecked');
    if (pv.r.error !== undefined || pv.r.status === null || pv.r.status !== 0) {
      return done('true', format, 'unknown', 'unchecked');
    }
    if (format === 'x509') {
      // gpgsm's secret-key listing has no colon format the classifier can
      // trust across versions — a running program stays 'unknown' rather
      // than a guessed pass.
      return done('true', format, 'present', 'unchecked');
    }
    // openpgp: list secret keys scoped to user.signingkey when set — the
    // same pattern gpg's --local-user receives. The value is only ever a
    // spawn argument; it never reaches the report.
    const signingKey = configValue('user.signingkey');
    if (signingKey === undefined) return done('true', format, 'present', 'unknown');
    const args = ['--batch', '--with-colons', '--list-secret-keys'];
    if (signingKey !== null && signingKey.trim() !== '') args.push(signingKey.trim());
    const kl = spawnProg(programName, args, 10_000);
    if (kl.enoent) return done('true', format, 'missing', 'unknown');
    if (kl.r.error !== undefined || kl.r.status === null) return done('true', format, 'present', 'unknown');
    if (kl.r.status === 0) {
      return done('true', format, 'present', /^sec/m.test(kl.r.stdout ?? '') ? 'present' : 'absent');
    }
    // gpg exits 2 when the pattern matches no secret key — a completed
    // read proving the configured key (or an empty keyring) is absent.
    return done('true', format, 'present', kl.r.status === 2 ? 'absent' : 'unknown');
  } catch { return unread(); }
}

/** status's checkout repo-access probe: `git --version` proves the binary
 *  runs and `git config --get` proves the identity keys resolve, but every
 *  repository command — `git remote add`, `git switch`, `git commit`,
 *  `git push` — still needs git to accept the checkout itself, and
 *  "detected dubious ownership" (the refusal container and multi-user
 *  filesystems raise for a checkout owned by another uid) kills all of
 *  them while both earlier probes stay green. `git -C <root> rev-parse
 *  --is-inside-work-tree` is the cheapest completed repository read —
 *  discovery hits the same ownership check every repo command does, and
 *  rev-parse writes nothing (unlike `git status`, which can refresh the
 *  index). 'ok' is a clean exit; 'unsafe' is stderr's "dubious ownership"
 *  refusal — the `safe.directory` fix applies; 'no-repo' is stderr's "not
 *  a git repository" — the tree has no .git for branch/commit/push to
 *  work in; 'blocked' is any other completed refusal the report cannot
 *  name; 'unknown' is a check that could not complete — spawn failure,
 *  timeout, killed probe or no resolvable git — never a verdict either
 *  way. The spawn resolves git through this process's PATH like
 *  probeGitIdentity, falling back to the allowlisted install paths on
 *  ENOENT so a PATH-stripped agent session still gets a verdict.
 *  Status-only: join and leave never spawn it, and the caller runs it
 *  only when the checkout verdict resolved a present root. Exported for
 *  the suite's fake-run checks. */
export function probeGitRepo(root: string, run: typeof spawnSync = spawnSync, deps: ProviderBinaryDeps = {}): ContributorGitRepoVerdict {
  try {
    const executable = deps.executable ?? executableFile;
    let bin = 'git';
    for (;;) {
      const r = run(bin, ['-C', root, 'rev-parse', '--is-inside-work-tree'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5_000 });
      if (r.error === undefined) {
        if (r.status === 0) return 'ok';
        // A killed or timed-out probe reports a null status with no error —
        // the check could not complete, so it is never a verdict; only a
        // real exit code classifies the refusal.
        if (r.status === null) return 'unknown';
        const stderr = String(r.stderr ?? '');
        if (/dubious ownership/i.test(stderr)) return 'unsafe';
        if (/not a git repository/i.test(stderr)) return 'no-repo';
        return 'blocked';
      }
      if ((r.error as NodeJS.ErrnoException).code !== 'ENOENT' || bin !== 'git') return 'unknown';
      const resolved = binaryCandidates('git', deps).find(executable);
      if (resolved === undefined) return 'unknown';
      bin = resolved;
    }
  } catch { return 'unknown'; }
}

/** The directories the documented contributor commands run from: `src/`
 *  is `npm run dev`, `npx tsx src/cli/index.ts`, doc-facts' src/ scan and
 *  every vitest suite's import root; `test/` is `npm test` and the suites
 *  verify-changed runs; `scripts/` is `node scripts/verify-changed.mjs`
 *  and the check/evidence/generate helpers the flow names; `docs/` is
 *  check:docs' operator-documentation list and doc-facts' page scan, which
 *  verify-changed runs on every src/-touching diff; `site/` is doc-facts'
 *  website pages, read on the same diffs; `queue/` is the quarantine
 *  ledger verify-changed checks whenever the diff touches test files —
 *  the regression-test half of nearly every contributor change. A full
 *  clone always carries all six; a sparse clone materializes only what
 *  its patterns name, so any one absent means the documented commands
 *  cannot all run even after `npm ci`. */
const TREE_REQUIRED_DIRS = ['src', 'test', 'scripts', 'docs', 'site', 'queue'] as const;

/** The checkout-root files the same documented commands cannot run
 *  without — the entries a directory check cannot see. `package.json` is
 *  every npm script's manifest and doc-facts' npm-script read;
 *  `package-lock.json` is `npm ci`'s hard requirement — it refuses
 *  outright without one; `pnpm-lock.yaml` and `pnpm-workspace.yaml` are
 *  `npm run install:worktree`'s pair — the documented install for
 *  parallel trusted worktrees runs `pnpm install --frozen-lockfile`,
 *  which refuses without the lockfile and fails
 *  ERR_PNPM_LOCKFILE_CONFIG_MISMATCH when pnpm-workspace.yaml — the
 *  manifest carrying the `overrides` the lockfile records — is absent;
 *  `tsconfig.json` is the backend typecheck leg
 *  verify-changed runs on every src/-touching diff (and `npm run
 *  build`/`typecheck`); `vitest.config.ts` is `npm test`'s lane and
 *  hermetic-HOME setup — without it vitest runs the suites against the
 *  real home — and `vitest.config.mock-compat.ts` is that config's own
 *  setupFiles entry, so its absence fails the config load itself;
 *  `eslint.config.js` is the flat config the eslint leg needs — ESLint
 *  refuses to run without one; `.mcp.json` is doc-facts' companion-server
 *  read on the same diffs; `vitest.config.web.ts` is `npm run test:web`'s
 *  lane and verify-changed's web leg — the changed-suite step runs
 *  `scripts/test-ci.mjs --config vitest.config.web.ts` on any src/web-ui
 *  or desktop test diff, so its absence dead-ends the required pre-PR
 *  check for web-touching changes exactly as a missing vitest.config.ts
 *  dead-ends `npm test`; `vite.config.web.ts` is `npm run build:web`'s
 *  (and `dev:web`'s) config — the documented console-UI asset build —
 *  without which vite refuses to bundle. The opt-in lanes stay out:
 *  vitest.config.engineering-performance.ts backs only the macOS
 *  real-CLI latency gate no verify-changed leg or required command runs,
 *  and vitest.config.coverage.mjs is referenced by no npm script. A full
 *  clone always carries all eleven; non-cone sparse patterns and partial
 *  copies can drop a root file while keeping every directory, so each
 *  takes the same missing-entry verdict the directories do. */
const TREE_REQUIRED_FILES = ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.json', 'vitest.config.ts', 'vitest.config.mock-compat.ts', 'vitest.config.web.ts', 'vite.config.web.ts', 'eslint.config.js', '.mcp.json'] as const;

const TREE_ENTRY_LIST = [...TREE_REQUIRED_DIRS.map((dir) => `${dir}/`), ...TREE_REQUIRED_FILES].join(', ');

/** status's checkout source-tree probe: whether the resolved phantom
 *  checkout's working tree carries TREE_REQUIRED_DIRS and
 *  TREE_REQUIRED_FILES — the layer `checkout.deps` sits above, since a
 *  present checkout with dependencies installed still dead-ends at `npm
 *  ci`, `npm run dev`/`npx tsx`, `npm test` and
 *  `node scripts/verify-changed.mjs` when the tree itself is partial. The
 *  presence half is a bounded statSync per required entry — 'complete'
 *  short-circuits before any git spawn, so the common full clone pays no
 *  subprocess. When a required entry is absent the probe pays one
 *  `git -C <root> sparse-checkout list` to name the cause: a clean exit
 *  carrying patterns proves sparse-checkout active ('sparse' — the fix is
 *  `git sparse-checkout disable`), while a nonzero exit — "this worktree
 *  is not sparse", a git too old for the subcommand, or any refusal —
 *  leaves sparse unproven and the missing tree reads 'partial' (a tarball,
 *  copied directory, deleted files or an unanswerable git — re-clone or
 *  restore). A stat failure that is not ENOENT, or a spawn the binary
 *  fallback cannot resolve, is 'unknown' only when it leaves the presence
 *  question itself unanswered; a proven-absent entry keeps its verdict
 *  even when the sparse read cannot run, since 'partial' already covers
 *  "sparse not proven". The spawn resolves git through this process's
 *  PATH like probeGitRepo, falling back to the allowlisted install paths
 *  on ENOENT so a PATH-stripped agent session still gets a verdict.
 *  Status-only: join and leave never spawn it, and the caller runs it only
 *  when gitRepo reports 'ok'. Exported for the suite's fake-run checks. */
export function probeCheckoutTree(root: string, run: typeof spawnSync = spawnSync, deps: ProviderBinaryDeps = {}): ContributorTreeVerdict {
  try {
    // A proven-absent required entry dooms completeness on its own, so
    // it wins over a sibling the stat could not read; only when nothing is
    // proven missing does an unreadable entry leave 'complete'
    // unprovable — 'unknown', never a guessed verdict.
    let missing = false, unreadable = false;
    for (const dir of TREE_REQUIRED_DIRS) {
      try {
        if (!statSync(join(root, dir)).isDirectory()) missing = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') missing = true;
        else unreadable = true;
      }
    }
    for (const file of TREE_REQUIRED_FILES) {
      try {
        if (!statSync(join(root, file)).isFile()) missing = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') missing = true;
        else unreadable = true;
      }
    }
    if (!missing) return unreadable ? 'unknown' : 'complete';
    const executable = deps.executable ?? executableFile;
    let bin = 'git';
    for (;;) {
      const r = run(bin, ['-C', root, 'sparse-checkout', 'list'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5_000 });
      if (r.error === undefined) {
        // A clean exit listing patterns proves sparse-checkout active; a
        // nonzero exit ("this worktree is not sparse", a git too old for
        // the subcommand, or any refusal) leaves sparse unproven — 'partial'
        // already covers that, and a killed/timed-out null status cannot
        // complete the read either way, so both stay 'partial', never a
        // guessed 'sparse'.
        if (r.status === 0 && String(r.stdout ?? '').trim().length > 0) return 'sparse';
        return 'partial';
      }
      if ((r.error as NodeJS.ErrnoException).code !== 'ENOENT' || bin !== 'git') return 'partial';
      const resolved = binaryCandidates('git', deps).find(executable);
      if (resolved === undefined) return 'partial';
      bin = resolved;
    }
  } catch { return 'unknown'; }
}

/** status's fork-remote probe: `git --version` proves the binary runs,
 *  gitRepo proves it will operate inside the checkout, and ghFork proves
 *  the account holds the fork on GitHub — but the documented
 *  `git remote add fork https://github.com/<you>/phantom.git` step that
 *  makes `git push fork` name a real remote is the one prerequisite no
 *  other verdict reads: a contributor inside an upstream-only clone
 *  passes every probe and still dies at push time. `git -C <root>
 *  remote -v` is the read — one spawn listing each remote's fetch and
 *  push urls (the push url is `remote.<name>.pushurl` when set, else the
 *  fetch url, exactly what `git push <remote>` targets) — and
 *  contributorForkRemote classifies the push urls for the
 *  github.com/<owner>/phantom fork shape. A clean exit is the completed
 *  read, 'ok' or 'missing' per the urls it carried; a nonzero exit, a
 *  killed or timed-out probe, a spawn failure or output the classifier
 *  cannot fully parse is 'unknown' — the check could not complete,
 *  never a verdict either way. The spawn resolves git through this
 *  process's PATH like probeGitRepo, falling back to the allowlisted
 *  install paths on ENOENT so a PATH-stripped agent session still gets
 *  a verdict. Remote names and urls never leave the probe: only the
 *  verdict is reported. Status-only: join and leave never spawn it, and
 *  the caller runs it only when gitRepo reports 'ok'. Exported for the
 *  suite's fake-run checks. */
export function probeForkRemote(root: string, run: typeof spawnSync = spawnSync, deps: ProviderBinaryDeps = {}): ContributorForkRemoteVerdict {
  try {
    const executable = deps.executable ?? executableFile;
    let bin = 'git';
    for (;;) {
      const r = run(bin, ['-C', root, 'remote', '-v'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5_000 });
      if (r.error === undefined) {
        if (r.status === 0) return contributorForkRemote(String(r.stdout ?? ''));
        // A killed or timed-out probe reports a null status with no error —
        // the check could not complete, so it is never a verdict; only a
        // real exit code means git ran and refused.
        if (r.status === null) return 'unknown';
        return 'unknown';
      }
      if ((r.error as NodeJS.ErrnoException).code !== 'ENOENT' || bin !== 'git') return 'unknown';
      const resolved = binaryCandidates('git', deps).find(executable);
      if (resolved === undefined) return 'unknown';
      bin = resolved;
    }
  } catch { return 'unknown'; }
}

/** status's upstream-remote probe: forkRemote proves a remote's push url
 *  has the github.com/<owner>/phantom fork shape — but the documented
 *  layout's other half, `origin` fetching the canonical repository, is
 *  the prerequisite `git fetch`/`git pull` and `verify-changed.mjs`'s
 *  `origin/master` diff base share, and no other verdict reads it: a
 *  fork-first clone (GitHub's default, and the sibling repos' taught
 *  layout) passes every push-side check while `origin/master` stays the
 *  fork's stale master. `git -C <root> remote -v` is the same read-only
 *  listing probeForkRemote pays — each remote's fetch and push urls —
 *  and contributorUpstreamRemote classifies the `(fetch)` lines for the
 *  remote named `origin` against the canonical repo shape. A clean exit
 *  is the completed read, 'ok' or 'missing' per the urls it carried; a
 *  nonzero exit, a killed or timed-out probe, a spawn failure or output
 *  the classifier cannot fully parse is 'unknown' — the check could not
 *  complete, never a verdict either way. The spawn resolves git through
 *  this process's PATH like probeForkRemote, falling back to the
 *  allowlisted install paths on ENOENT so a PATH-stripped agent session
 *  still gets a verdict. Remote names and urls never leave the probe:
 *  only the verdict is reported. Status-only: join and leave never
 *  spawn it, and the caller runs it only when gitRepo reports 'ok'.
 *  Exported for the suite's fake-run checks. */
export function probeUpstreamRemote(root: string, run: typeof spawnSync = spawnSync, deps: ProviderBinaryDeps = {}): ContributorUpstreamRemoteVerdict {
  try {
    const executable = deps.executable ?? executableFile;
    let bin = 'git';
    for (;;) {
      const r = run(bin, ['-C', root, 'remote', '-v'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5_000 });
      if (r.error === undefined) {
        if (r.status === 0) return contributorUpstreamRemote(String(r.stdout ?? ''));
        // A killed or timed-out probe reports a null status with no error —
        // the check could not complete, so it is never a verdict; only a
        // real exit code means git ran and refused.
        if (r.status === null) return 'unknown';
        return 'unknown';
      }
      if ((r.error as NodeJS.ErrnoException).code !== 'ENOENT' || bin !== 'git') return 'unknown';
      const resolved = binaryCandidates('git', deps).find(executable);
      if (resolved === undefined) return 'unknown';
      bin = resolved;
    }
  } catch { return 'unknown'; }
}

/** The https half of probePushAuth: `git credential fill` answers the
 *  credential `git push https://github.com/...` would use — the same
 *  helper chain `git push` consults (credential.helper config, gh's `gh
 *  auth git-credential`, osxkeychain and kin) — with GIT_TERMINAL_PROMPT=0
 *  so a helper that would block on a TTY/GUI ask answers empty instead of
 *  hanging status. A completed fill carrying a non-empty `password=`
 *  field is 'ok' — the secret push needs exists; a completed fill
 *  without one is 'missing'. stdout carries the credential itself, so
 *  only the field's presence is tested and the value never leaves the
 *  probe; a killed, timed-out, failed or unspawnable fill is 'unknown'. */
function probeHttpsPushAuth(git: string, run: typeof spawnSync): ContributorPushAuthVerdict {
  try {
    const r = run(git, ['credential', 'fill'], {
      input: 'protocol=https\nhost=github.com\n\n',
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 10_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    if (r.error !== undefined || r.status !== 0) return 'unknown';
    return /^password=\S.*$/m.test(String(r.stdout ?? '')) ? 'ok' : 'missing';
  } catch { return 'unknown'; }
}

/** The ssh half of probePushAuth: GitHub's auth-only handshake —
 *  `ssh -T git@github.com` exits 1 even on success ("Hi <user>! You've
 *  successfully authenticated"), so the verdict reads the answer text,
 *  not the exit code. BatchMode refuses passphrase and host-key prompts —
 *  the same non-interactive ceiling an agent-driven push has — the null
 *  known-hosts file keeps the probe from reading or writing host keys
 *  (it proves authentication only, which is all the push needs answered),
 *  and ConnectTimeout plus the spawn timeout bound a blackholed route.
 *  "successfully authenticated" is 'ok', "Permission denied" is
 *  'missing' — the completed refusal `git push` would hit — and anything
 *  else (timeout, unreachable host, missing ssh, an unrecognized answer)
 *  is 'unknown': a network verdict is not an auth verdict. */
function probeSshPushAuth(run: typeof spawnSync): ContributorPushAuthVerdict {
  try {
    const r = run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8',
      '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null',
      '-T', 'git@github.com'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 });
    if (r.error !== undefined) return 'unknown';
    const text = `${String(r.stdout ?? '')}\n${String(r.stderr ?? '')}`;
    if (/successfully authenticated/i.test(text)) return 'ok';
    if (/permission denied/i.test(text)) return 'missing';
    return 'unknown';
  } catch { return 'unknown'; }
}

/** status's push-auth probe: forkRemote proves a remote's push url has the
 *  github.com/<owner>/phantom fork shape — url evidence, not access proof —
 *  and `git push fork` is the one step every other verdict cannot vouch
 *  for: https dies on "could not read Username" with no credential helper
 *  or stored login, ssh on "Permission denied (publickey)" with no
 *  authorized key. The probe re-reads `git -C <root> remote -v` for the
 *  fork push url — the same read forkRemote ran, so a remote set that
 *  changed mid-status or a read that does not complete is 'unknown',
 *  never a guessed transport — classifies its transport with
 *  contributorPushTransport, then pays the transport's own check:
 *  `git credential fill` for https, the bounded BatchMode `ssh -T` for
 *  ssh, 'unknown' for a transport neither covers. The spawn resolves git
 *  through this process's PATH like probeForkRemote, falling back to the
 *  allowlisted install paths on ENOENT so a PATH-stripped agent session
 *  still gets a verdict; ssh stays on PATH since no allowlisted spelling
 *  exists for it — an unresolvable ssh is a check that could not
 *  complete, 'unknown'. Status-only: join and leave never spawn it, and
 *  the caller runs it only when forkRemote reports 'ok'. Exported for the
 *  suite's fake-run checks. */
export function probePushAuth(root: string, run: typeof spawnSync = spawnSync, deps: ProviderBinaryDeps = {}): ContributorPushAuthVerdict {
  try {
    const executable = deps.executable ?? executableFile;
    let git = 'git';
    for (;;) {
      const r = run(git, ['-C', root, 'remote', '-v'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5_000 });
      if (r.error === undefined) {
        if (r.status !== 0) return 'unknown';
        const url = contributorForkPushUrl(String(r.stdout ?? ''));
        if (url === null) return 'unknown';
        const transport = contributorPushTransport(url);
        if (transport === 'https') return probeHttpsPushAuth(git, run);
        if (transport === 'ssh') return probeSshPushAuth(run);
        return 'unknown';
      }
      if ((r.error as NodeJS.ErrnoException).code !== 'ENOENT' || git !== 'git') return 'unknown';
      const resolved = binaryCandidates('git', deps).find(executable);
      if (resolved === undefined) return 'unknown';
      git = resolved;
    }
  } catch { return 'unknown'; }
}

/** The master head out of `git ls-remote origin refs/heads/master`
 *  stdout: the `<oid>\t<ref>` line whose ref field is exactly
 *  `refs/heads/master`, oid validated as a git object id — sha1's 40 or
 *  sha256's 64 lowercase hex. Anything else — no such line, a peeled
 *  `^{}` suffix, a malformed oid — is null, the remote head unproven. */
function originMasterHead(lsRemote: string): string | null {
  for (const line of lsRemote.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab < 0 || line.slice(tab + 1).trimEnd() !== 'refs/heads/master') continue;
    const oid = line.slice(0, tab);
    return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid) ? oid : null;
  }
  return null;
}

/** status's origin-sync probe: every remote verdict — upstreamRemote's
 *  url shape, forkRemote's push target, pushAuth's credential — is config
 *  or access evidence, and all of them can pass on a clone nobody has
 *  fetched since it was made. `node scripts/verify-changed.mjs` anchors
 *  its merge-base diff, its authority-drift "current master" rerun and
 *  its `git archive origin/master` materialization on the local
 *  `refs/remotes/origin/master` ref, and the doc's "rebase onto
 *  origin/master" advice reads the same ref — a stale one silently
 *  corrupts every check built on it while every other verdict stays
 *  green. Two reads answer it: `git -C <root> rev-parse --verify
 *  --quiet refs/remotes/origin/master` for the local tracking sha —
 *  exit 1 with --quiet is the absent ref (a single-branch or
 *  topic-branch clone that never fetched master), exit 0 the sha — and
 *  `git -C <root> ls-remote origin refs/heads/master` for the head the
 *  `origin` remote currently serves, the same remote `git fetch origin`
 *  reads so url.insteadOf rewrites, ssh remotes and credential helpers
 *  all resolve exactly as the real fetch would (GIT_TERMINAL_PROMPT=0
 *  keeps a credential prompt from hanging status; an interactive-only
 *  remote reads 'unknown', a check that could not complete). Sha
 *  equality is 'current', an absent local ref or a mismatch is 'stale',
 *  and a remote head that cannot be vouched for — the ls-remote failed,
 *  was killed or timed out, or advertised no `refs/heads/master` — is
 *  'unknown', never a verdict either way. A behind-count needs objects
 *  the read does not fetch, so the verdict reports sync state only. The
 *  spawn resolves git through this process's PATH like probeGitRepo,
 *  falling back to the allowlisted install paths on ENOENT so a
 *  PATH-stripped agent session still gets a verdict; the resolved binary
 *  serves both reads. Remote shas and urls never leave the probe: only
 *  the verdict is reported. Status-only: join and leave never spawn it,
 *  and the caller runs it only when gitRepo reports 'ok'. Exported for
 *  the suite's fake-run checks. */
export function probeOriginSync(root: string, run: typeof spawnSync = spawnSync, deps: ProviderBinaryDeps = {}): ContributorOriginSyncVerdict {
  try {
    const executable = deps.executable ?? executableFile;
    let git = 'git';
    let local: string | null;
    for (;;) {
      const r = run(git, ['-C', root, 'rev-parse', '--verify', '--quiet', 'refs/remotes/origin/master'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5_000 });
      if (r.error === undefined) {
        // A killed or timed-out probe reports a null status with no error —
        // the check could not complete, so it is never a verdict; only a
        // real exit code classifies the read.
        if (r.status === null) return 'unknown';
        if (r.status === 0) {
          const sha = String(r.stdout ?? '').trim();
          if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) return 'unknown';
          local = sha;
        } else if (r.status === 1) {
          // --quiet suppresses the error text: exit 1 is the absent ref —
          // a clone that never fetched master — the 'stale' leg, not a
          // failed check.
          local = null;
        } else {
          return 'unknown';
        }
        break;
      }
      if ((r.error as NodeJS.ErrnoException).code !== 'ENOENT' || git !== 'git') return 'unknown';
      const resolved = binaryCandidates('git', deps).find(executable);
      if (resolved === undefined) return 'unknown';
      git = resolved;
    }
    const remote = run(git, ['-C', root, 'ls-remote', 'origin', 'refs/heads/master'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    if (remote.error !== undefined || remote.status !== 0) return 'unknown';
    return contributorOriginSync(local, originMasterHead(String(remote.stdout ?? '')));
  } catch { return 'unknown'; }
}

/** The allowlisted install paths an npm shim can sit at, in binaryCandidates'
 *  order. POSIX npm is the extensionless script binaryCandidates already
 *  names; on Windows npm ships as `npm`/`npm.cmd`/`npm.ps1` shims (and
 *  `npm.exe` under version managers like Volta), none of which the
 *  extensionless spelling alone resolves — the same PATHEXT gap
 *  communityCliPresent's Windows dirs cover for community CLIs. */
function npmBinaryCandidates(deps: ProviderBinaryDeps): string[] {
  const bases = binaryCandidates('npm', deps);
  if ((deps.platform ?? process.platform) !== 'win32') return bases;
  return [...new Set(bases.flatMap(base => [base, `${base}.cmd`, `${base}.exe`]))];
}

/** status's npm probe: `npm --version` must run for every "works today" path
 *  once the clone exists — `npm ci`/`npm run install:worktree` install the
 *  checkout's dependencies and `npm run dev`, `npm test`, `npm run build`,
 *  `node scripts/verify-changed.mjs`'s npm legs and the documented `npx tsx`
 *  CLI spelling all need it — yet the runtime verdict proves only the
 *  Node.js floor: a Node install without npm (a distro `nodejs` package, a
 *  stripped container image, a broken global prefix) passes `runtime` and
 *  still dead-ends at the first `npm ci`. The spawn resolves npm through
 *  this process's PATH exactly like probeGit; an ENOENT — PATH found no
 *  npm — falls back to the allowlisted install paths before 'missing', so
 *  a PATH-stripped agent session does not misreport an installed npm as
 *  absent. npm is a `.cmd`/`.ps1` shim pair on Windows — spawnSync does not
 *  consult PATHEXT — so the bare name spawns through the shell there, the
 *  same rule verify-commands.ts's WINDOWS_SHIM_BINS applies to npm/npx; a
 *  shell that finds no npm exits nonzero with "not recognized" on stderr,
 *  the Windows spelling of POSIX's ENOENT and the same trigger for the
 *  allowlist fallback. A non-zero exit, a killed probe or any other spawn
 *  failure stays 'unknown' — the check could not complete, never a verdict
 *  either way. Status-only: join and leave never spawn it. Exported for the
 *  suite's fake-run checks. */
export function probeNpm(run: typeof spawnSync = spawnSync, deps: ProviderBinaryDeps = {}): ContributorNpmVerdict {
  try {
    const isWin = (deps.platform ?? process.platform) === 'win32';
    const r = run('npm', ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5_000,
      windowsHide: true,
      // npm is a cmd/powershell shim pair on Windows: without the shell,
      // spawnSync cannot resolve npm.cmd through PATHEXT and every Windows
      // machine would misread 'missing'.
      ...(isWin ? { shell: true } : {}),
    });
    if (r.error === undefined) {
      if (r.status === 0) return 'ok';
      // A shell that found no npm exits nonzero with "not recognized" on
      // stderr — the Windows spelling of POSIX's ENOENT, so it earns the
      // same allowlist fallback rather than a guessed 'unknown'.
      const unrecognized = isWin && /'npm' is not recognized|is not recognized as an internal or external command/i
        .test(String(r.stderr ?? ''));
      if (!unrecognized) return 'unknown';
    } else if ((r.error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return 'unknown';
    }
    const executable = deps.executable ?? executableFile;
    return npmBinaryCandidates(deps).some(executable) ? 'ok' : 'missing';
  } catch { return 'unknown'; }
}

/** pnpm resolves through the same allowlisted install locations npm does —
 *  a standalone installer, corepack's node-adjacent shim, a version-manager
 *  shim (volta/mise/asdf), a `pnpm add -g` global bin, Homebrew — plus the
 *  Windows `.cmd`/`.exe` shim spellings spawnSync cannot resolve through
 *  PATHEXT, exactly the rule npmBinaryCandidates applies. */
function pnpmBinaryCandidates(deps: ProviderBinaryDeps): string[] {
  const bases = binaryCandidates('pnpm', deps);
  if ((deps.platform ?? process.platform) !== 'win32') return bases;
  return [...new Set(bases.flatMap(base => [base, `${base}.cmd`, `${base}.exe`]))];
}

/** status's pnpm probe: `pnpm --version` must run for the documented
 *  `npm run install:worktree` path — `scripts/worktree-install.mjs` shells
 *  out to `pnpm install --frozen-lockfile` against a shared store and
 *  refuses with "Install pnpm 10.28.2" when no pnpm resolves, so a
 *  contributor running several agents in parallel worktrees on one machine
 *  passes every other verdict and still dead-ends there; `npm ci` needs no
 *  pnpm, which is why the verdict is advisory and never gates nextStep. The
 *  spawn resolves pnpm through this process's PATH exactly like probeNpm;
 *  an ENOENT — PATH found no pnpm — falls back to the allowlisted install
 *  paths before 'missing', so a PATH-stripped agent session does not
 *  misreport an installed pnpm as absent. pnpm is a `.cmd`/`.ps1` shim
 *  pair on Windows — spawnSync does not consult PATHEXT — so the bare name
 *  spawns through the shell there, the same rule verify-commands.ts's
 *  WINDOWS_SHIM_BINS applies; a shell that finds no pnpm exits nonzero
 *  with "not recognized" on stderr, the Windows spelling of POSIX's ENOENT
 *  and the same trigger for the allowlist fallback. A non-zero exit, a
 *  killed probe or any other spawn failure stays 'unknown' — the check
 *  could not complete, never a verdict either way, and the pinned-version
 *  check stays install:worktree's own (`pnpm --version` succeeding says
 *  nothing about whether it is 10.28.2). The same spawn's stdout feeds
 *  contributorPnpmVersion, so a completed `pnpm --version` also carries
 *  the release the pinned check is compared against — the version read
 *  the `pnpmVersion` field reports beside the 'ok' verdict, null on
 *  every leg that cannot name a release. Status-only: join and leave
 *  never spawn it. Exported for the suite's fake-run checks. */
export function probePnpm(run: typeof spawnSync = spawnSync, deps: ProviderBinaryDeps = {}): ContributorPnpmProbe {
  const bare = (verdict: ContributorPnpmVerdict): ContributorPnpmProbe => ({ verdict, version: null });
  try {
    const isWin = (deps.platform ?? process.platform) === 'win32';
    const r = run('pnpm', ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5_000,
      windowsHide: true,
      // pnpm is a cmd/powershell shim pair on Windows: without the shell,
      // spawnSync cannot resolve pnpm.cmd through PATHEXT and every Windows
      // machine would misread 'missing'.
      ...(isWin ? { shell: true } : {}),
    });
    if (r.error === undefined) {
      if (r.status === 0) return { verdict: 'ok', version: contributorPnpmVersion(r.stdout ?? '') };
      // A shell that found no pnpm exits nonzero with "not recognized" on
      // stderr — the Windows spelling of POSIX's ENOENT, so it earns the
      // same allowlist fallback rather than a guessed 'unknown'.
      const unrecognized = isWin && /'pnpm' is not recognized|is not recognized as an internal or external command/i
        .test(String(r.stderr ?? ''));
      if (!unrecognized) return bare('unknown');
    } else if ((r.error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return bare('unknown');
    }
    const executable = deps.executable ?? executableFile;
    return bare(pnpmBinaryCandidates(deps).some(executable) ? 'ok' : 'missing');
  } catch { return bare('unknown'); }
}

/** `npm ping` call bound: the probe is one small request, but npm's own
 *  fetch-timeout does not cover a blackholed connect (a dead route can
 *  hold the socket for minutes), so the spawn's timeout is the real bound
 *  — a killed probe is a check that could not complete, 'unknown', never
 *  a guessed verdict. `--fetch-retries=0` keeps npm's default retry
 *  backoff (up to a minute between tries) out of the read. */
const NPM_PING_TIMEOUT_MS = 15_000;

/** npm's `--json` error `code` values that prove a network- or TLS-class
 *  failure — the errno family `npm ci` dies on identically (DNS, refused
 *  or reset connects, timeouts, the certificate-verification set an
 *  SSL-inspection middlebox trips). An `E<digits>` code is an HTTP-status
 *  answer instead: the registry or a middlebox responded, so the route
 *  is unproven either way and the verdict stays 'unknown'. Anything else
 *  — npm-internal codes, missing or unparseable output — is likewise a
 *  check that could not complete, never a guessed 'unreachable'. */
const NPM_REGISTRY_UNREACHABLE = /^(?:EAI_|ENOTFOUND|ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|EHOSTUNREACH|EHOSTDOWN|ENETUNREACH|ENETDOWN|ENETRESET|EPIPE|EPROTO|ESOCKETTIMEDOUT|ERR_SOCKET_TIMEOUT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|UNABLE_TO_GET_ISSUER_CERT|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|UNABLE_TO_GET_CRL|ERR_SSL_|ERR_TLS_)/;

/** Classify one failed `npm ping --json` run by its error `code`: npm
 *  writes the JSON error to stdout (stderr carries the notice noise), so
 *  stdout is read first and stderr is the fallback for versions that
 *  split it. 'unreachable' only on a proven network/TLS errno; every
 *  other shape — an HTTP-status answer (`E404` and kin, where the route
 *  answered but `/-/ping` proves nothing about packument fetches), a
 *  missing or unparseable body — is 'unknown', never a verdict either
 *  way. */
function npmPingFailure(stdout: unknown, stderr: unknown): ContributorNpmRegistryVerdict {
  for (const text of [stdout, stderr]) {
    let code: unknown;
    try {
      const parsed: unknown = JSON.parse(String(text ?? ''));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const error = (parsed as Record<string, unknown>)['error'];
      if (error === null || typeof error !== 'object' || Array.isArray(error)) continue;
      code = (error as Record<string, unknown>)['code'];
    } catch { continue; }
    if (typeof code !== 'string' || code.length === 0) continue;
    if (/^E\d{3}$/.test(code)) return 'unknown';
    return NPM_REGISTRY_UNREACHABLE.test(code) ? 'unreachable' : 'unknown';
  }
  return 'unknown';
}

/** status's npm-registry probe: `npm --version` proves the binary runs,
 *  but `npm ci`, `npm install -g @ashlr/phantom` and every `npx`/`npm
 *  exec` fetch still need the configured registry's route — the one
 *  dependency every other probe is local to or pointed elsewhere
 *  (ghFork's `gh api` hits api.github.com behind a working gh sign-in,
 *  which a contributor's code path never requires). `npm ping` is the
 *  check npm itself ships for exactly this question, run without a
 *  `--registry` override so project/user `.npmrc`, `npm_config_registry`
 *  and npm's proxy/cert config resolve the same endpoint `npm ci` would
 *  — a mirror reads the verdict the install would get. `--json` makes the
 *  failure machine-readable and `--fetch-retries=0` drops npm's retry
 *  backoff; the spawn timeout is the real bound since npm's fetch-timeout
 *  does not cover a blackholed connect. 'ok' is a clean exit — the
 *  registry answered PONG; 'unreachable' is a completed network/TLS-class
 *  failure npm ci hits identically; 'unknown' is a check that could not
 *  complete — spawn failure, killed probe, no npm resolved on PATH or at
 *  the checked install paths, an HTTP-status answer or garbage output —
 *  never a verdict either way. The registry URL never leaves the probe:
 *  only the verdict is reported. This probe spawns through the shell on
 *  Windows for the same `.cmd`/`.ps1` shim reason probeNpm documents, and
 *  an ENOENT — PATH found no npm — falls back to the allowlisted install
 *  paths before 'unknown', so a PATH-stripped agent session still gets a
 *  verdict. Status-only: join and leave never spawn it. Exported for the
 *  suite's fake-run checks. */
export function probeNpmRegistry(run: typeof spawnSync = spawnSync, deps: ProviderBinaryDeps = {}): ContributorNpmRegistryVerdict {
  try {
    const isWin = (deps.platform ?? process.platform) === 'win32';
    const executable = deps.executable ?? executableFile;
    let bin = 'npm';
    for (;;) {
      const r = run(bin, ['ping', '--fetch-retries=0', '--fetch-timeout=8000', '--json'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: NPM_PING_TIMEOUT_MS,
        windowsHide: true,
        // npm is a cmd/powershell shim pair on Windows: without the shell,
        // spawnSync cannot resolve npm.cmd through PATHEXT — the same rule
        // probeNpm applies.
        ...(isWin ? { shell: true } : {}),
      });
      // Two spellings of "PATH found no npm" earn the allowlist fallback,
      // and only while the bare name is still the binary tried — a resolved
      // path that fails the same way is a check that could not complete,
      // never a second guess (the loop cannot re-resolve itself forever).
      const enoent = r.error !== undefined && (r.error as NodeJS.ErrnoException).code === 'ENOENT';
      const unrecognized = r.error === undefined && isWin &&
        /'npm' is not recognized|is not recognized as an internal or external command/i.test(String(r.stderr ?? ''));
      if (enoent || unrecognized) {
        if (bin !== 'npm') return 'unknown';
        const resolved = npmBinaryCandidates(deps).find(executable);
        if (resolved === undefined) return 'unknown';
        bin = resolved;
        continue;
      }
      if (r.error !== undefined) return 'unknown';
      if (r.status === 0) return 'ok';
      // A killed or timed-out probe reports a null status with no error —
      // the check could not complete, so it is never a verdict.
      if (r.status === null) return 'unknown';
      return npmPingFailure(r.stdout, r.stderr);
    }
  } catch { return 'unknown'; }
}

/** api.github.com probe bound: the same 10 s deadline the supply scan's
 *  anonymous transport uses — the verdict answers whether the route the
 *  scan's issue/PR reads and every `gh api`/`gh pr create` call share can
 *  complete a request, so probe and real reads share one budget. fetch's
 *  own connect timeout does not cover a blackholed response, so the
 *  AbortSignal is the real bound — a fired signal is a check that could
 *  not complete, 'unknown', never a guessed verdict (the same split
 *  NPM_PING_TIMEOUT_MS draws between npm's own fetch-timeout and the
 *  spawn kill). */
const GITHUB_API_TIMEOUT_MS = 10_000;

/** Undici/node errno codes that prove a network- or TLS-class failure —
 *  the same family the supply scan's fetch and `gh api` die on
 *  identically (DNS, refused or reset connects, timeouts, the
 *  certificate-verification set an SSL-inspection middlebox trips) plus
 *  undici's own connect/socket spellings. An HTTP response — any status
 *  — is NOT in this family: something answered, so the route verdict
 *  rides the GitHub stamp checks instead. */
const GITHUB_FETCH_UNREACHABLE = /^(?:EAI_|ENOTFOUND|ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|EHOSTUNREACH|EHOSTDOWN|ENETUNREACH|ENETDOWN|ENETRESET|EPIPE|EPROTO|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|UNABLE_TO_GET_ISSUER_CERT|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|UNABLE_TO_GET_CRL|ERR_SSL_|ERR_TLS_)/;

/** Classify one rejected GitHub fetch — api.github.com's rate-limit probe
 *  or github.com's git-route probe share the same fetch path and die on
 *  the same failures: 'unreachable' only on a proven network/TLS errno
 *  somewhere in the error's cause chain — undici wraps the socket failure
 *  in `cause` and layers can nest — while the probe's own AbortSignal
 *  firing (TimeoutError/AbortError) and every other shape are checks that
 *  could not complete, 'unknown', never a guessed verdict. */
function githubFetchFailure(err: unknown): 'unreachable' | 'unknown' {
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) return 'unknown';
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur !== null && cur !== undefined; depth += 1) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0 && GITHUB_FETCH_UNREACHABLE.test(code)) return 'unreachable';
    cur = (cur as { cause?: unknown }).cause;
  }
  return 'unknown';
}

/** status's api.github.com probe: `phm fleet supply --contributor`'s
 *  anonymous issue/PR reads — the work-discovery command every
 *  contributor runs — and every `gh api` call ghAuth's own verification,
 *  ghFork's fork read and `gh pr create` make share this one host, which
 *  no other verdict reaches: the github.com git-route verdict covers git
 *  smart-HTTP on a different host a network can route independently, the
 *  npm-registry verdict covers registry.npmjs.org, and ghFork's api read
 *  runs only behind a working gh sign-in — so a contributor without gh,
 *  or a signed-in gh whose api read failed into 'unknown', has no other
 *  signal naming the host the supply scan needs regardless. One
 *  unauthenticated GET /rate_limit answers it — the canonical
 *  side-effect-free endpoint, sent with the same User-Agent/Accept pair
 *  the supply transport uses since GitHub's API refuses UA-less requests.
 *  'ok' requires the response's X-GitHub-Request-Id header — the edge's
 *  own stamp on every API answer — so a captive portal or
 *  SSL-inspection block page that completes HTTPS without it reads
 *  'unknown', the route unproven either way (the same verdict an
 *  HTTP-status answer earns npmRegistry); any status with the stamp
 *  counts, since a 403 rate-limit or 404 still proves the route the real
 *  reads share works. 'unreachable' is a completed network/TLS-class
 *  fetch failure the supply scan dies on identically; 'unknown' is a
 *  check that could not complete — the probe's own timeout, a
 *  header-less answer, a non-errno fetch failure or a throwing probe —
 *  never a verdict either way. No credential leaves the probe and only
 *  the verdict is reported. Status-only: join and leave never fetch.
 *  Exported for the suite's fake-fetch checks. */
export async function probeGithubApi(fetchImpl: typeof fetch = fetch): Promise<ContributorGithubApiVerdict> {
  try {
    const response = await fetchImpl('https://api.github.com/rate_limit', {
      headers: { 'User-Agent': 'phantom-contributor-status', Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS),
    });
    return response.headers.get('x-github-request-id') !== null ? 'ok' : 'unknown';
  } catch (err) {
    return githubFetchFailure(err);
  }
}

/** Bound on the git advertisement head read: the smart-HTTP service
 *  announcement is the body's first pkt-line — `001e# service=git-upload-
 *  pack\n` — so the first stream chunk always carries it, and 4 KiB is
 *  generous headroom for a pathological chunk split. Cancelling after
 *  the head keeps the ~1 MB ref advertisement a full clone's info/refs
 *  returns from downloading whole on a metered link. */
const GITHUB_GIT_HEAD_BYTES = 4096;
/** The service announcement every https clone, fetch and pull parses
 *  first: a 4-hex-digit pkt-line length, `# service=`, then the verb —
 *  protocol-fixed, so a captive portal or block page that answers 200
 *  with HTML never matches. */
const GIT_UPLOAD_PACK_HEAD = /^[0-9a-fA-F]{4}# service=git-upload-pack[\r\n]/;

/** Read only the head of a git smart-HTTP advertisement response. Real
 *  fetch bodies are streams, so the reader pulls chunks until the
 *  announcement is certainly inside (256 chars covers the ~30-byte
 *  pkt-line with chunk-boundary margin) or the stream ends, then cancels
 *  — the ref listing behind the service line is never fetched. A body
 *  shape without a stream reader (a fake fetch's plain Response, or a
 *  runtime that buffers) falls back to `.text()` sliced to the same
 *  bound. */
async function gitAdvertisementHead(response: Response): Promise<string> {
  const body = response.body as ReadableStream<Uint8Array> | null | undefined;
  if (body === null || body === undefined || typeof body.getReader !== 'function') {
    return (await response.text()).slice(0, GITHUB_GIT_HEAD_BYTES);
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < 256) {
      const { value, done } = await reader.read();
      if (done || value === undefined) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const head = new Uint8Array(Math.min(size, GITHUB_GIT_HEAD_BYTES));
  let offset = 0;
  for (const chunk of chunks) {
    const take = Math.min(chunk.byteLength, head.byteLength - offset);
    if (take <= 0) break;
    head.set(chunk.subarray(0, take), offset);
    offset += take;
  }
  return new TextDecoder().decode(head);
}

/** status's github.com git-route probe: `git clone
 *  https://github.com/ashlrai/phantom.git` — the documented flow's first
 *  mutating step — and every `git fetch`/`git pull` on the upstream
 *  remote and an https `git push` share this one host:443, which the
 *  api.github.com verdict does not cover (a network can route the two
 *  independently — proxies and DNS filters routinely allow one and
 *  refuse the other), and every other verdict passes without it: git
 *  proves the binary runs, gitRepo proves a repository exists, forkRemote
 *  and pushAuth prove a push target and credential — none of them proves
 *  the host the clone and the fetch/push round-trips reach answers at
 *  all, so a machine behind a portal, DNS failure, proxy refusal or
 *  SSL-inspection middlebox passes every tool check and still dies at
 *  `git clone` (or at `git push`/`git fetch` inside an existing clone).
 *  One unauthenticated GET
 *  <repo>.git/info/refs?service=git-upload-pack answers it — the exact
 *  front-door request every https clone, fetch and pull issues first,
 *  sent with git's own Accept header since the endpoint is
 *  content-negotiated. 'ok' requires a 2xx whose body opens with the
 *  protocol-mandated `# service=git-upload-pack` pkt-line — the payload
 *  git itself parses — so a captive portal or block page that completes
 *  HTTPS with HTML reads 'unknown', the route unproven either way (the
 *  same verdict an HTTP-status answer earns npmRegistry); only the
 *  advertisement head is read, so a metered link never pays the full
 *  ref listing. 'unreachable' is a completed network/TLS-class fetch
 *  failure `git clone` dies on identically; 'unknown' is a check that
 *  could not complete — the probe's own timeout, a non-2xx answer or a
 *  body without the advertisement, a non-errno fetch failure or a
 *  throwing probe — never a verdict either way. The verdict covers the
 *  documented https route only: an ssh remote speaks github.com:22, a
 *  different route this check does not measure. No credential leaves the
 *  probe and only the verdict is reported. Status-only: join and leave
 *  never fetch. Exported for the suite's fake-fetch checks. */
export async function probeGithubGit(fetchImpl: typeof fetch = fetch): Promise<ContributorGithubGitVerdict> {
  try {
    const response = await fetchImpl(`${CONTRIBUTOR_REPO_URL}.git/info/refs?service=git-upload-pack`, {
      headers: { 'User-Agent': 'phantom-contributor-status', Accept: 'application/x-git-upload-pack-advertisement' },
      signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS),
    });
    if (!response.ok) return 'unknown';
    return GIT_UPLOAD_PACK_HEAD.test(await gitAdvertisementHead(response)) ? 'ok' : 'unknown';
  } catch (err) {
    return githubFetchFailure(err);
  }
}

/** `gh api` call bound: the fork read makes two sequential calls, so each
 *  gets the same 15 s budget the supply scan's gh transport uses — a slow
 *  tracker read degrades to 'unknown', never a hang. */
const GH_API_TIMEOUT_MS = 15_000;
const GH_API_MAX_BUFFER = 1024 * 1024;

/** status's GitHub-fork probe: every other status verdict can pass on a
 *  machine whose gh-signed-in account never ran `gh repo fork
 *  ashlrai/phantom --clone=false` — the step that creates the fork
 *  `git remote add fork`, `git push fork` and `gh pr create` all need — so
 *  the pull-request path's last precondition gets its own read. Two
 *  `gh api` calls answer it: `user` resolves the signed-in login (which
 *  never leaves the probe — only the verdict is reported, so no handle
 *  reaches the output), then `repos/<login>/phantom` proves whether the
 *  account visibly holds a usable fork through contributorForkRepo. A
 *  missing repo — gh's `HTTP 404`, on stderr or in the API's `"status"`
 *  body — reads 'absent': no fork by the documented name is visible to
 *  this sign-in (a private fork a narrower token cannot see lands here
 *  too, and the flow needs repo scope regardless). Every other failure —
 *  no gh binary resolved on PATH or at the checked install paths, a
 *  refused or unparseable api read — stays 'unknown', never a verdict
 *  either way. Status-only: join and leave never spawn it, and the caller
 *  runs it only when ghAuth reports 'ok'. Exported for the suite's fake-run
 *  checks. */
export function probeGhFork(run: typeof spawnSync = spawnSync, deps: ProviderBinaryDeps = {}): ContributorForkVerdict {
  try {
    const executable = deps.executable ?? executableFile;
    let bin = 'gh';
    // One binary resolution serves both calls: an ENOENT — PATH found no gh
    // — falls back to the allowlisted install paths once, the same order
    // probeGitIdentity gives git, so a PATH-stripped agent session still
    // gets a verdict.
    const api = (endpoint: string): { status: number | null; stdout: string; stderr: string } | null => {
      for (;;) {
        const r = run(bin, ['api', endpoint],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: GH_API_TIMEOUT_MS, maxBuffer: GH_API_MAX_BUFFER });
        if (r.error === undefined) {
          return { status: r.status, stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? '') };
        }
        if ((r.error as NodeJS.ErrnoException).code !== 'ENOENT' || bin !== 'gh') return null;
        const resolved = binaryCandidates('gh', deps).find(executable);
        if (resolved === undefined) return null;
        bin = resolved;
      }
    };
    const user = api('user');
    if (user === null || user.status !== 0) return 'unknown';
    let login: unknown;
    try { login = (JSON.parse(user.stdout) as Record<string, unknown>)['login']; }
    catch { return 'unknown'; }
    if (typeof login !== 'string' || login.length === 0) return 'unknown';
    const repo = api(`repos/${encodeURIComponent(login)}/phantom`);
    if (repo === null) return 'unknown';
    if (repo.status !== 0) {
      return /HTTP 404\b/i.test(repo.stderr) || /"status"\s*:\s*"404"/.test(repo.stdout) ? 'absent' : 'unknown';
    }
    let doc: unknown;
    try { doc = JSON.parse(repo.stdout); } catch { return 'unknown'; }
    return contributorForkRepo(doc);
  } catch { return 'unknown'; }
}

/** status's disk probe: free bytes on the filesystem holding this
 *  machine's home directory — where the clone, node_modules, npm's cache
 *  and test artifacts land — the same statfs-of-home reader `phm node
 *  capacity` (readNodeCapacity's readDisk) and `phm nodes doctor`'s self
 *  probe pay, so the verdict measures the disk every other surface
 *  already watches. Every other status verdict can pass on a machine
 *  whose disk is nearly full, and below the pool's
 *  CONTRIBUTOR_MIN_FREE_DISK_BYTES floor a joined node would hold
 *  'disk-pressure' on its next capacity sample anyway — the readiness
 *  read names the space before `npm ci` or a clone hits ENOSPC. A statfs
 *  that cannot run — an unresolvable home, a filesystem that refuses the
 *  call — or a reading that is not a usable byte count degrades to null,
 *  the measurement's unknown state, never a guessed verdict.
 *  Status-only: join and leave never run it. */
function probeDiskFree(): number | null {
  try {
    const disk = statfsSync(homedir());
    const free = disk.bavail * disk.bsize;
    return Number.isFinite(free) && free >= 0 ? free : null;
  } catch { return null; }
}

/** status's memory probe: the platform memory-headroom reading — the
 *  allocatable share, used swap and the pressure level — reported through
 *  allocatableMemoryHeadroom, which re-sources freePercent to the same
 *  allocatable figure `phm node capacity` publishes (the admission reading's
 *  own freePercent counts only unallocated+speculative pages on macOS and
 *  reads near zero on a healthy Mac). pressureLevel, swapGb and the
 *  assessHostHeadroom verdict are unchanged — admission gates on the kernel
 *  pressure level, never this percentage. The platform readers
 *  (macOS vm_stat + memorystatus pressure level, Linux /proc/meminfo +
 *  /proc/pressure/memory, Windows CIM commit telemetry; a platform with no
 *  reader returns null) each degrade their own failures to null — telemetry
 *  that cannot be read is
 *  unknown, never a guessed verdict; the outer catch keeps a reader that
 *  throws inside the same contract. Status-only: join and leave never run
 *  it. */
function probeMemoryHeadroom(): HostHeadroom | null {
  try { return allocatableMemoryHeadroom(); } catch { return null; }
}

/** status's runtime clause: the Node.js floor is the one prerequisite no
 *  spawn probe can miss — `npm ci` warns below it, the test suites assume
 *  it and `phm node join` refuses under it — so an all-green status on an
 *  unsupported runtime would still dead-end at the first mutating step.
 *  Supported reads as the floor met; anything else names the upgrade. The
 *  verdict needs no probe (`process.version` is the running runtime), so
 *  unlike the other clauses it is never 'unknown' — undefined only when a
 *  non-status verb reaches the shared renderer, which never happens. */
function runtimeLine(runtime: ContributorRuntime | undefined): string {
  if (runtime === undefined) return '';
  if (runtime.supported) {
    return ` Node.js ${runtime.version} meets the stable Node.js ${NODE_RUNTIME_MIN}+ floor package.json declares and \`phm node join\` enforces.`;
  }
  return ` Node.js ${runtime.version} is not a supported runtime — Phantom requires stable Node.js ${NODE_RUNTIME_MIN} or newer; upgrade Node.js before \`npm ci\`, the test suites or \`phm node join\`.`;
}

/** status's phm-version clause: the running build's own version against the
 *  checkout's declared one — the freshness read every other clause cannot
 *  give, since a stale global install passes every probe (git, gh, sign-ins,
 *  runtime, checkout, deps) and still lacks commands the docs on master
 *  name. 'behind' names the reinstall-or-run-from-source fix outright;
 *  'current' closes the read in one clause; 'ahead' and 'unknown' stay
 *  honest about which side could not be compared — the version itself is
 *  always reported when the build can name it. When no checkout version
 *  could be compared at all, the published-release fallback still answers
 *  the freshness question for the first-run global install: a resolved
 *  `published` earns its own clause per publishedDrift, while an
 *  unresolved one leaves the honest "could not be measured" — unknown
 *  stays unknown. */
function phmLine(phm: ContributorPhm | undefined): string {
  if (phm === undefined) return '';
  if (phm.running === null) return ' This build cannot name its phm version, so drift against any checkout is unmeasured.';
  if (phm.drift === 'behind') return ` This phm is version ${phm.running} but the checkout declares ${phm.checkout} — the installed CLI may predate the commands and docs on this branch; reinstall @ashlr/phantom or run \`npm run dev --\` inside the clone.`;
  if (phm.drift === 'ahead') return ` This phm is version ${phm.running}, ahead of the checkout's declared ${phm.checkout} — a newer build than this clone; its docs may describe an older CLI.`;
  if (phm.drift === 'current') return ` This phm is version ${phm.running}, matching the checkout's declared version.`;
  const base = ` This phm is version ${phm.running}; drift against a checkout could not be measured`;
  if (typeof phm.published === 'string' && phm.publishedDrift !== undefined) {
    if (phm.publishedDrift === 'behind') return `${base}, but the latest published @ashlr/phantom is ${phm.published} — this build is behind it; reinstall @ashlr/phantom before trusting doc-named commands.`;
    if (phm.publishedDrift === 'ahead') return `${base}, and this build is ahead of the latest published ${phm.published} — a dev or pre-release install.`;
    if (phm.publishedDrift === 'current') return `${base}, but it matches the latest published ${phm.published}.`;
  }
  return `${base}.`;
}

/** The status verb's local-registry clause: names each joined node with its
 *  owners, lanes, session state and the admission truth `phm node status`
 *  carries — a live session is not proof the router feeds the node, so a
 *  heartbeat-stale session, a measured hold, a zero advertised bound, open
 *  work in scope, a fenced gh auth or an advertised agent-CLI cap with no
 *  binary on this machine each earn their own qualifier. An unheld,
 *  unbounded node with an empty scope stays one clause. The footer names
 *  the verbs that make a listed node earn — `phm node plan` shows the jobs
 *  routed into the scope and `phm node pull` claims one — beside the doc
 *  pointer for keep-alive and rejoin, since "nodes exist" without the
 *  claim path is a dead end for the compute this line offers. null means
 *  the registry was not reported — the clause stays silent rather than
 *  claiming "no nodes" it cannot prove. */
function localNodesLine(localNodes: readonly ContributorLocalNode[] | null): string {
  if (localNodes === null) return '';
  if (localNodes.length === 0) {
    // The hint names `join --watch`, the standalone keep-alive every other
    // compute-join suggestion prints (joinHintCommand's watch option,
    // self-update's owner fix, `phm nodes plan`/`doctor`): a bare join's
    // session dies 30 s after its last beat, so "adds one" would leave a
    // node that is expired before the next status read — the compute this
    // line offers never actually serves. This clause only prints when
    // localNodes resolved to a real empty list, which readLocalNodes
    // returns only with no node-pool config and no pool witness store —
    // the standalone case where `join --watch` is never refused.
    return ' This machine has no local-registry nodes — `phm node join --owner <scope> --watch` adds one and keeps its session live (docs/add-a-computer.md).';
  }
  const nodes = localNodes.map(n => {
    const session = `session ${n.session} ${n.sessionLive ? (n.routingLive ? 'live' : 'live (heartbeat stale)') : 'expired'}`;
    const held = typeof n.held === 'string' ? `, held ${n.held}` : '';
    // The admission bound `phm node status` prints as slots=: a live session's
    // effective slots (the join/rejoin --slots capped by the latest capacity
    // sample — 0 under a measured hold), an expired session's durable
    // slotsBound (the --slots a rejoin restores — the effective slots is
    // stale measured state once the session dies). Both absent is legacy
    // unbounded routing, not a measured zero, so the clause stays silent
    // rather than printing a bound that does not exist.
    const bound = n.sessionLive ? n.slots ?? n.slotsBound : n.slotsBound;
    const slots = bound === undefined ? '' : `, slots ${bound}`;
    const open = n.openJobs > 0 ? `, ${n.openJobs} open ${n.openJobs === 1 ? 'job' : 'jobs'} in scope` : '';
    // The fenced complement of open: work in this node's scopes it cannot
    // take — the same breakdown an empty pull reports — so "0 open jobs"
    // reads empty-queue vs fenced-queue, and the caps a --caps rejoin could
    // advertise are named. Absent means no fenced work (the count is always
    // computed on the standalone registry), never unmeasured. The clause
    // mirrors `phm node status`'s `fenced=N (kinds) needs caps`.
    const f = n.fenced;
    const fencedKinds = f === undefined ? [] : [
      f.caps > 0 ? 'caps' : null, f.auth > 0 ? 'auth' : null, f.declined > 0 ? 'declined' : null,
    ].filter((c): c is string => c !== null);
    const fencedNeeded = f !== undefined && f.capsNeeded.length > 0 ? ` needs ${f.capsNeeded.join(',')}` : '';
    // capsLanePlan names the local-model caps capsNeeded excludes — the lane
    // plan owns them, so the fix is `phm node lanes`, not a --caps rejoin.
    const fencedLanePlan = f !== undefined && f.capsLanePlan !== undefined && f.capsLanePlan.length > 0
      ? `; local-model caps ${f.capsLanePlan.join(',')} — \`phm node lanes\`` : '';
    // capsVersion names the build caps capsNeeded excludes the same way —
    // the node must run that phm build, which no --caps rejoin advertises.
    const fencedVersion = f !== undefined && f.capsVersion !== undefined && f.capsVersion.length > 0
      ? `; build caps ${f.capsVersion.join(',')} — \`phm node self-update\`` : '';
    const fenced = f !== undefined && f.jobs > 0
      ? `, ${f.jobs} fenced${fencedKinds.length ? ` (${fencedKinds.join(', ')})` : ''}${fencedNeeded}${fencedLanePlan}${fencedVersion}`
      : '';
    const running = n.running > 0 ? `, ${n.running} ${n.running === 1 ? 'job' : 'jobs'} running` : '';
    // The node's self-reported load (permille) is the base term of the
    // router's placement load beside the claim load `running` counts — a
    // node reporting heavy background load reads why it wins less work even
    // with open jobs waiting. Positive load is the diagnostic worth a
    // clause; an idle (0) or never-reported (absent) load adds nothing, and
    // --json carries the honest field either way.
    const load = typeof n.usage === 'number' && n.usage > 0 ? `, load ${n.usage / 10}%` : '';
    const auth = n.auth !== undefined && n.auth !== 'ok' && n.lanes.includes('gh') ? `, gh auth ${n.auth}` : '';
    const lanes = n.lanes.length === 0 ? 'none — only jobs with no --requires can route to it' : n.lanes.join(', ');
    // The same unverified-caps verdict node status and phm nodes print: an
    // advertised agent-CLI cap with no binary at the checked install paths
    // would otherwise read as a ready lane here too.
    const unverified = n.unverifiedCaps !== undefined && n.unverifiedCaps.length > 0
      ? `, unverified-caps=${n.unverifiedCaps.join(',')}` : '';
    // The same cap-spelling verdict node status prints as cap-suggest= and the
    // join reply as capSuggestions: an advertised name that near-misses a
    // known lane claims a capability no job requires, and caps are frozen at
    // join — without the clause the typo'd lane reads ready here forever.
    // The projection derives it from the advertised names alone (no probe),
    // so it marks live and expired records alike; --json carries the same
    // map under capSuggestions.
    const capSuggest = n.capSuggestions !== undefined && Object.keys(n.capSuggestions).length > 0
      ? `, cap-suggest=${Object.entries(n.capSuggestions).map(([typed, fix]) => `${typed}->${fix}`).join(',')}` : '';
    // The same local-lane staleness verdict `phm node lanes` prints per node:
    // caps are join-time state, so a node that advertised omlx lanes before
    // local-lanes.json changed or the plan backed off still claims them. The
    // clause names the verdict and defers the leave+join pair to `phm node
    // lanes`, which prints the exact commands for this record — 'differs'
    // the plan produces a different set, 'stale' it produces none.
    const localLane = n.localLaneState === undefined ? ''
      : `, local lanes ${n.localLaneState === 'stale' ? 'the plan no longer produces' : 'differ from the plan'} — \`phm node lanes\` names the re-join`;
    // The same endpoint verdict the localLanes clause reports, tied back to
    // the node rows: a session-live node advertising local-model caps while
    // the loopback probe proved nothing listens claims compute it cannot
    // serve — jobs requiring those caps still route here and fail. 'up',
    // 'unknown' and an unprobed read attach nothing, so the clause names
    // only the proven-down case and defers the `omlx serve` fix the
    // machine-level clause already spells out.
    const laneEndpoint = n.localLaneEndpoint === 'down'
      ? ', local lanes cannot serve — no oMLX server answered on this machine' : '';
    // Provider lanes whose sign-in now reads 'signed-out': the cap stays
    // advertised — jobs requiring it still route here — but the provider
    // CLI cannot authenticate until it logs in again, so the lane reads
    // ready while it cannot serve. The providerSignIn clause carries the
    // per-provider login fix; the row names only which advertised lanes
    // the dead sign-in strands.
    const signedOut = n.signedOutLanes !== undefined && n.signedOutLanes.length > 0
      ? `, signed-out lanes ${n.signedOutLanes.join(',')}` : '';
    // The join-time build cap read against the running phm: phm.drift
    // compares running-vs-checkout and cannot see a node that joined under
    // an older build still advertising it, so a stale node would read fully
    // live here. drift is set only for a confirmed different build —
    // 'unreported', 'unknown' and 'current' attach nothing, so the clause
    // names the advertised version beside the verdict.
    const phmDrift = n.drift === undefined ? ''
      : `, phm ${n.phmVersion === undefined ? n.drift : `${n.phmVersion} ${n.drift}`}`;
    // The recovery command the projection names for a node that needs one —
    // the rejoin for an expired session, the keep-alive beat for a stale
    // heartbeat — so the status line hands over the fix, not just the state.
    const recovery = n.recovery === undefined ? '' : ` — run: ${n.recovery}`;
    // The claim command the projection names only when the router's plan
    // routes this node a job on this read — the exact `phm node pull` that
    // returns work, beside recovery's fix command, so a node with work
    // waiting hands over the claim rather than just the open count.
    const pull = n.pull === undefined ? '' : ` — pull: ${n.pull}`;
    return `${n.nodeId} (owner ${n.owners.join(', ') || 'none'}, lanes ${lanes}) ${session}${held}${slots}${open}${fenced}${running}${load}${auth}${unverified}${capSuggest}${localLane}${laneEndpoint}${signedOut}${phmDrift}${recovery}${pull}`;
  });
  // Only a node advertising an OLDER build is self-update's rejoin case —
  // 'ahead' is newer, not stale, and unreported/unknown attach no drift —
  // so the footer fires on 'behind' alone, naming the per-node update plan
  // the same way node status does and keeping <scope> when the drifted
  // nodes span owners since self-update takes one --owner scope.
  const drifted = localNodes.filter(n => n.drift === 'behind');
  const driftOwners = new Set(drifted.flatMap(n => n.owners));
  const driftNote = drifted.length === 0 ? ''
    : ` Some nodes run a different phm build than this machine: phm node self-update --owner ${driftOwners.size === 1 ? [...driftOwners][0]! : '<scope>'} reports the per-node update plan.`;
  return ` This machine's local registry holds ${localNodes.length === 1 ? 'a node' : `${localNodes.length} nodes`}: ${nodes.join('; ')} — the compute path that works today: \`phm node plan --owner <scope>\` lists the jobs routed to them and \`phm node pull --node <nodeId> --session <n>\` claims one; docs/add-a-computer.md has the keep-alive and rejoin.${driftNote}`;
}

/** status's pool clause: a pool-configured Mac keeps its nodes on the
 *  primary's witness, so localNodes' null there is a known state — this
 *  store is not the authority — not the unreadable-store unknown the same
 *  null otherwise reads. The clause names that state so the silent localNodes
 *  line stops reading as a broken registry, and points at docs/NODES.md for
 *  the pool path; the runnable verbs ride the footer's swapped compute
 *  pointer. Emitted only on the confirmed config — an absent or failed pool
 *  read prints nothing, the same "check never ran" silence every optional
 *  verdict keeps, and a non-pool machine's status is byte-identical to
 *  before. */
function nodePoolLine(configured: boolean): string {
  if (!configured) return '';
  return ' This machine is configured into the team node pool — its nodes live on the primary\'s witness, not this store, so localNodes stays unreported (docs/NODES.md).';
}

/** status's broken-store clause: the one localNodes null that is a failed
 *  read rather than the known pool-witness answer. Every `phm node` verb
 *  refuses on the same store, so the clause names the reason and the repair
 *  the fleet verbs print — a silent null would leave a contributor whose
 *  registry is damaged reading "no nodes" with no signal the compute path is
 *  down. `nodesDir` is the store directory's operator-facing spelling — the
 *  same home-contracted path the fleet verbs' store failures print, so a
 *  relocated $ASHLR_HOME names its real store instead of the default
 *  ~/.ashlr one. Absent on a healthy read, a never-joined machine and a pool
 *  Mac — the same "check never ran / known state" silence every optional
 *  clause keeps. */
function localNodesStoreLine(reason: LocalNodesStoreReason | undefined, nodesDir: string): string {
  if (reason === undefined) return '';
  const detail = reason === 'corrupt' ? 'nodes.json is damaged'
    : reason === 'capacity' ? 'nodes.json is over the 16 MiB bound'
    : reason === 'invalid' ? 'nodes.json holds an invalid state'
    : reason === 'unsafe' ? 'the nodes directory fails its privacy checks'
    : 'the store could not be read';
  const fix = reason === 'unsafe'
    ? `${nodesDir} must be a private (0700) directory you own with no symlinks`
    : `inspect ${nodesDir}/nodes.json — if it cannot be repaired, move it aside and rejoin (the store never resets its records on its own)`;
  return ` This machine's local node registry could not be read (${detail}) — every \`phm node\` verb fails until it is repaired: ${fix}.`;
}

/** status's installed-CLI clause: the community agent CLIs on this machine
 *  that `phm node join --caps` could advertise — the read-only counterpart
 *  to the join reply's installedClis, so a contributor previews what compute
 *  the machine could offer before the mutating join names it. File presence
 *  only: installed is never signed in, and each CLI still needs its own
 *  login before it can serve, so the clause says so rather than reading the
 *  list as ready lanes. The clause also spells the community-CLI `--caps`
 *  value the way the join reply's capsHint does — a --json consumer joins
 *  installedClis itself, but a text reader gets the paste-ready spelling
 *  here. `capsHint` is contributorCapsHint's answer — the keep-set plus the
 *  installed CLIs — so the suggested `--caps` can never silently drop a lane
 *  the way naming only the CLIs would: with joined nodes it keeps their
 *  advertised lanes, with none it keeps the lanes a bare join auto-detects,
 *  and `joined` picks the join/re-join wording to match. The hint stays
 *  absent only when the registry cannot be reported — the joined-node
 *  keep-set is then unknown — and the clause falls back to
 *  contributorAutoCapsHint's answer: the auto-detected lanes (which never
 *  depend on the registry) plus these CLIs, still under "plus any lanes to
 *  keep" for the joined lanes that stay unknown, so the paste cannot drop
 *  the auto-detect lanes the way naming only the CLIs would. autoCapsHint
 *  always resolves beside a non-empty installedClis, so the CLIs-alone
 *  spelling survives only as the defensive last resort. An empty list adds
 *  nothing — "no community CLIs installed" is not worth a clause on every
 *  status. */
function installedClisLine(installedClis: readonly string[] | undefined, capsHint: string | undefined, autoCapsHint: string | undefined, joined: boolean): string {
  if (installedClis === undefined || installedClis.length === 0) return '';
  const advertise = capsHint !== undefined
    ? `To advertise them, ${joined ? 're-join' : 'join'} with \`--caps ${capsHint}\` — it keeps ${joined ? "the lanes this machine's nodes already advertise" : 'the lanes a bare join auto-detects'} and adds these CLIs (\`--caps\` ${joined ? 'replaces the whole set' : 'replaces auto-detection'}).`
    : autoCapsHint !== undefined
      ? `To advertise them, re-join with \`--caps ${autoCapsHint}\` plus any lanes to keep (\`--caps\` replaces the whole set) — it keeps the lanes a bare join auto-detects and adds these CLIs.`
      : `To advertise them, re-join with \`--caps ${installedClis.join(',')}\` plus any lanes to keep (\`--caps\` replaces the whole set).`;
  return ` Agent CLIs installed on this machine that \`phm node join --caps\` could advertise: ${installedClis.join(', ')} — installed is not signed in; each CLI still needs its own login. ${advertise}`;
}

/** status's local-model lane clause: the sign-in-free compute path — the
 *  one capability neither the provider sign-in verdicts nor the installed
 *  CLI list covers, since oMLX lanes need no login at all. localLaneInit
 *  names the `phm node lanes --init` that enables it on a supported
 *  machine with no local-lanes.json yet; localLanes accounts for a
 *  configured file in the join reply's own vocabulary — 'invalid' the
 *  parse error and its `phm node lanes` fix, 'advertised' the picked
 *  model/slots/caps plus the endpoint verdict (`down` means the advertised
 *  caps cannot serve jobs until the endpoint's own fix runs — `omlx serve`,
 *  or the commissioning install first when the `omlx` CLI is absent),
 *  'held' the plan's backoff reason. The two never coexist and an
 *  unsupported or unconfigured-unsupported machine reports neither, so the
 *  clause drops out rather than claim a check that found nothing.
 *  `endpointFix` is omlxEndpointFix — passed in because the lane module
 *  stays a lazy import on this surface. */
function localLaneLine(laneReply: LocalLaneReply | undefined, endpointFix: (cli: OmlxCliState | undefined) => string): string {
  const init = laneReply?.localLaneInit;
  if (init !== undefined) {
    return ` This machine can also serve local model lanes with no provider sign-in — \`${init}\` writes the starter config (docs/OMLX-SMALL-MACS.md).`;
  }
  const lanes = laneReply?.localLanes;
  if (lanes === undefined) return '';
  if (lanes.state === 'invalid') {
    return ` Local model lanes not advertised: ${lanes.error}. ${lanes.fix}`;
  }
  if (lanes.state === 'held') {
    return ` Local model lanes are enabled but not advertised: ${lanes.reason}. \`phm node lanes\` shows the plan.`;
  }
  const picked = [lanes.model, `${lanes.slots} slot${lanes.slots === 1 ? '' : 's'}`].filter((p): p is string => p !== null).join(', ');
  const caps = lanes.caps.join(', ') || 'omlx';
  const endpoint = lanes.endpoint === 'up'
    ? 'oMLX answered on this machine — the advertised caps can serve jobs.'
    : lanes.endpoint === 'down'
      ? `No oMLX server answered on this machine — the advertised caps cannot serve jobs ${endpointFix(lanes.cli)} (docs/OMLX-SMALL-MACS.md).`
      : 'The oMLX endpoint check did not complete — the advertised caps stay unverified until `omlx serve` answers (docs/OMLX-SMALL-MACS.md).';
  return ` Local model lanes advertised: ${caps}${picked ? ` — ${picked}` : ''}. ${endpoint}`;
}

/** status's git clause: git is the one tool every contribution path shares —
 *  the documented flow starts at `git clone` and the pull-request path needs
 *  branch, commit and push — yet the other status probes (gh sign-in,
 *  provider sign-ins, installed CLIs) can all pass on a machine with no git.
 *  'missing' names the install fix outright; 'unknown' is a check that could
 *  not complete, never a verdict either way. A reported gitVersion names the
 *  `git --version` release beside the 'ok' verdict, and `supportsSwitch:false`
 *  — below the documented 2.23 floor `git switch` needs — appends the
 *  `git checkout -b` spelling the doc already gives, so the branch step never
 *  dead-ends on a spelling this install lacks. */
function gitLine(git: ContributorGitVerdict, gitVersion?: ContributorGitVersion): string {
  if (git === 'ok') {
    const version = gitVersion === undefined ? '' : ` ${gitVersion.version}`;
    const switchNote = gitVersion !== undefined && !gitVersion.supportsSwitch
      ? ' `git switch` needs git 2.23+, which this install is below — use `git checkout -b` for the branch step (the doc\'s named equivalent).' : '';
    return ` Git${version} is installed on this machine — clone, branch and push are ready for every contribution path.${switchNote}`;
  }
  if (git === 'missing') return ' Git is not installed on this machine — every contribution path starts with `git clone`; install git, then re-run status.';
  return ' Git could not be checked — install it if it is missing; every contribution path needs `git clone`, branch and push.';
}

/** status's git-identity clause: `git --version` proves the binary runs,
 *  but the first `git commit` needs `user.name`/`user.email` — the one
 *  prerequisite clone, branch and push never check — so a machine can pass
 *  every other probe and still die at "Author identity unknown" or author
 *  an auto-detected `user@host` ident GitHub cannot attribute to the
 *  contributor's account. 'missing' names the one-time `git config
 *  --global` fix (the GIT_AUTHOR_* and GIT_COMMITTER_* env pairs are the
 *  session-scoped alternative); 'unknown' is a check that could not
 *  complete, never a verdict either way. */
function gitIdentityLine(gitIdentity: ContributorGitIdentityVerdict): string {
  if (gitIdentity === 'ok') return ' Git author identity is configured — commits attribute to it, so the pull-request path is ready end to end.';
  if (gitIdentity === 'missing') return ' Git has no author identity configured (`user.name`/`user.email`) — the first `git commit` can fail with "Author identity unknown" or author an auto-detected ident GitHub cannot attribute; run `git config --global user.name` and `git config --global user.email` once here (or export GIT_AUTHOR_*/GIT_COMMITTER_*).';
  return ' Git author identity could not be checked — if `git commit` fails with "Author identity unknown", set `git config --global user.name` and `git config --global user.email`.';
}

/** status's git-signing clause: the author identity is not the only thing
 *  the first `git commit` needs — a `commit.gpgsign` anywhere in the
 *  effective config routes it through gpg or ssh-keygen, and a machine
 *  whose signing program or key is absent dies there after clone, branch,
 *  install and every presence probe passed. 'missing' names both fixes —
 *  repair the signing setup or disable signing, since Phantom pull
 *  requests do not require signed commits; 'unknown' is a check that could
 *  not complete or prove either way, never a verdict either way. */
function gitSigningLine(gitSigning: ContributorGitSigningVerdict): string {
  if (gitSigning === 'ok') return ' Git commit signing is ready — `git commit` will not fail for want of a signature or signing key.';
  if (gitSigning === 'missing') return ' Git is configured to sign commits (`commit.gpgsign`) but the signing setup cannot work — the signing program or key is missing, so the first `git commit` dies at signing; fix `user.signingkey`/`gpg.format` or the key itself, or run `git config --global commit.gpgsign false` — Phantom pull requests do not require signed commits.';
  return ' Git commit signing could not be fully checked — if `git commit` fails with a gpg/ssh signing error, check `commit.gpgsign`, `gpg.format` and `user.signingkey`, or disable signing with `git config --global commit.gpgsign false`.';
}

/** status's npm clause: the package manager is the half of the toolchain the
 *  runtime verdict cannot see — `runtime.supported` proves the Node.js floor
 *  but a Node install without npm (a distro `nodejs` package, a stripped
 *  container, a broken global prefix) still passes it, and every mutating
 *  step after the clone — `npm ci`, `npm run install:worktree`, `npm run
 *  dev`, `npm test`, `npm run build`, the documented `npx tsx` spelling —
 *  dead-ends at "command not found". 'missing' names the install fix
 *  outright; 'unknown' is a check that could not complete, never a verdict
 *  either way. npx ships inside npm, so the one verdict covers both. */
function npmLine(npm: ContributorNpmVerdict | undefined): string {
  if (npm === undefined) return '';
  if (npm === 'ok') return ' npm and npx are installed — `npm ci`, `npm run dev` and `npx tsx` can run.';
  if (npm === 'missing') return ' npm is not installed on this machine — every step after the clone needs it (`npm ci`, `npm run dev`, `npx tsx`, the test suites); reinstall Node.js with npm or add npm, then re-run status.';
  return ' npm could not be checked — if `npm ci` or `npx tsx` fails with "command not found", install npm alongside Node.js and re-run status.';
}

/** status's pnpm clause: the package manager the documented
 *  `npm run install:worktree` multi-worktree install needs —
 *  `scripts/worktree-install.mjs` shells out to `pnpm install
 *  --frozen-lockfile` and refuses "Install pnpm 10.28.2" when no pnpm
 *  resolves, so a contributor running several agents in parallel
 *  worktrees on one machine passes every other verdict and still
 *  dead-ends there. `npm ci` needs no pnpm, so the clause is advisory —
 *  it names the optional path's tool and never reads as a blocker the way
 *  npm's 'missing' does. 'ok' means `pnpm --version` ran clean (or an
 *  installed shim resolved at an allowlisted path); the pinned-version
 *  check stays install:worktree's own, and pnpmVersion reports what that
 *  check would say — a parsed release that is not the pin gets its own
 *  clause naming the version and the `npm install -g pnpm@<pin>` fix,
 *  since 'ok' alone would read as ready for a path that refuses it.
 *  'missing' names the install fix outright; 'unknown' is a check that
 *  could not complete, never a verdict either way. */
function pnpmLine(pnpm: ContributorPnpmVerdict | undefined, pnpmVersion?: ContributorPnpmVersion): string {
  if (pnpm === undefined) return '';
  if (pnpm === 'ok') {
    // A parsed release that is not the pin fails install:worktree's exact
    // `pnpm --version` compare the same way a missing pnpm does — name the
    // actual version and the documented install fix instead of letting
    // "pnpm is installed" read as ready for the parallel-worktree path.
    if (pnpmVersion !== undefined && !pnpmVersion.supported) {
      return ` pnpm ${pnpmVersion.version} is installed, but \`npm run install:worktree\` pins pnpm ${pnpmVersion.pinned} — install pnpm ${pnpmVersion.pinned} (\`npm install -g pnpm@${pnpmVersion.pinned}\`) before using that path; \`npm ci\` needs no pnpm.`;
    }
    return ' pnpm is installed — `npm run install:worktree` can run for parallel worktrees (it verifies the pinned pnpm 10.28.2 itself).';
  }
  if (pnpm === 'missing') return ' pnpm is not installed on this machine — only `npm run install:worktree` (the parallel-worktree install) needs it, not `npm ci`; install pnpm 10.28.2 before using that path.';
  return ' pnpm could not be checked — if `npm run install:worktree` fails on a missing or wrong-version pnpm, install pnpm 10.28.2 and re-run status.';
}

/** status's npm-registry clause: npm presence proves the binary runs but
 *  says nothing about the route `npm ci`, `npm install -g @ashlr/phantom`
 *  and `npx` fetch through — the last network dependency in the documented
 *  contribution flow with no other verdict (ghFork's api.github.com read is
 *  behind a gh sign-in the code path never needs). 'unreachable' names the
 *  route fix outright — the same errno family `npm ci` would die on — while
 *  'ok' names the configured endpoint's answer and 'unknown' stays a check
 *  that could not complete, never a verdict either way. The registry URL
 *  never leaves the probe. */
function npmRegistryLine(npmRegistry: ContributorNpmRegistryVerdict | undefined): string {
  if (npmRegistry === undefined) return '';
  if (npmRegistry === 'ok') return ' The configured npm registry answered `npm ping` — `npm ci`, `npm install -g` and `npx` fetches have a working route.';
  if (npmRegistry === 'unreachable') return ' The configured npm registry is unreachable — `npm ci`, `npm install -g` and `npx` fail the same way the status read did; check the network, proxy, SSL-inspection settings and any registry override (`.npmrc`, `npm_config_registry`), then re-run status.';
  return ' The npm registry route could not be checked — if `npm ci`, `npm install -g` or `npx` fails on a network or TLS error, check the network, proxy, SSL-inspection settings and any registry override (`.npmrc`, `npm_config_registry`), then re-run status.';
}

/** status's github.com git-route clause: `git clone`, every `git fetch`/
 *  `git pull` on the upstream remote and an https `git push` share this
 *  one host — the api.github.com verdict's sibling, a different host a
 *  network can route independently — and every other probe (git binary,
 *  the checkout, forkRemote, pushAuth) passes without it, so a machine
 *  behind a portal, DNS failure, proxy refusal or SSL-inspection
 *  middlebox passes every tool check and still dies at the clone (or at
 *  fetch/push inside an existing checkout). 'unreachable' names the route
 *  fix outright — the same network/TLS failure `git clone` dies on —
 *  while 'ok' names the answered route and 'unknown' stays a check that
 *  could not complete, never a verdict either way. The clause covers the
 *  documented https route only; an ssh remote uses github.com:22. */
function githubGitLine(githubGit: ContributorGithubGitVerdict | undefined): string {
  if (githubGit === undefined) return '';
  if (githubGit === 'ok') return ' The route to github.com answered git\'s smart-HTTP protocol — `git clone`, `git fetch`/`git pull` and an https `git push` have a working route.';
  if (githubGit === 'unreachable') return ' The route to github.com is unreachable — `git clone`, `git fetch`/`git pull` and an https `git push` fail the same way the status read did; check the network, proxy, SSL-inspection settings and DNS, then re-run status (an ssh remote uses github.com:22 instead — a different route this check does not cover).';
  return ' The github.com git route could not be checked — if `git clone`, `git fetch`/`git pull` or `git push` fails on a network or TLS error, check the network, proxy, SSL-inspection settings and DNS, then re-run status.';
}

/** status's api.github.com clause: the supply scan's anonymous issue/PR
 *  reads — the work-discovery command every contributor runs — and every
 *  `gh api` call ghAuth's own verification, ghFork's fork read and `gh
 *  pr create` make share this one host, which the github.com git route
 *  and the npm-registry verdict do not cover (different hosts a network
 *  can route independently). 'unreachable' names the route fix outright —
 *  the same network/TLS failure the supply scan's fetch and `gh api`
 *  die on — while 'ok' names the answered route and 'unknown' stays a
 *  check that could not complete, never a verdict either way. */
function githubApiLine(githubApi: ContributorGithubApiVerdict | undefined): string {
  if (githubApi === undefined) return '';
  if (githubApi === 'ok') return ' The route to api.github.com answered — `phm fleet supply --contributor`\'s issue and pull-request reads, `gh api` calls and `gh pr create` have a working route.';
  if (githubApi === 'unreachable') return ' The route to api.github.com is unreachable — the supply scan\'s issue and pull-request reads and every `gh api`/`gh pr create` call fail the same way the status read did; check the network, proxy, SSL-inspection settings and DNS, then re-run status.';
  return ' The api.github.com route could not be checked — if `phm fleet supply --contributor` reports its GitHub sources unknown or a `gh` command fails on a network or TLS error, check the network, proxy, SSL-inspection settings and DNS, then re-run status.';
}

/** status's gh clause: the GitHub CLI sign-in every "works today" code path
 *  shares — `gh repo fork`, `gh pr create` and the supply scan's authenticated
 *  fallback all need it, and `gh auth login` is the one-time setup
 *  CONTRIBUTING names. The verdict is probeGhAuth's, the join's ghAuth
 *  vocabulary plus 'absent': 'missing' means gh proved no usable login —
 *  no configured account or every failed check a dead credential,
 *  'absent' means no gh binary resolved on PATH or at the checked install
 *  paths — the install fix, named outright like git's 'missing' — and
 *  'unknown' means the check itself could not complete, never a verdict
 *  either way: a signed-in gh lands there too when its api.github.com read
 *  fails on the network, so the clause names that route rather than only
 *  the install fix. */
function ghAuthLine(ghAuth: GhAuthVerdict): string {
  if (ghAuth === 'ok') return ' GitHub CLI (gh) is signed in on this machine — the fork pull-request path\'s GitHub setup is done.';
  if (ghAuth === 'missing') return ' GitHub CLI (gh) is installed but not signed in — run `gh auth login` once on this machine to unlock `gh pr create` and the supply scan\'s authenticated reads.';
  if (ghAuth === 'absent') return ' GitHub CLI (gh) is not installed on this machine — install it from https://cli.github.com, then run `gh auth login` once; the fork pull-request path and the supply scan\'s authenticated fallback need it.';
  return ' GitHub CLI (gh) could not be checked — a signed-in gh lands here too when its api.github.com read fails on the network, proxy, SSL-inspection or DNS; install gh from https://cli.github.com if it is missing and run `gh auth login` — the fork pull-request path and the supply scan\'s authenticated fallback need it.';
}

/** status's gh-scope clause: rides only a working gh sign-in — the same
 *  gate ghFork follows, since every other gh verdict means gh cannot
 *  answer what its credential may do. ghAuth 'ok' proves the token
 *  validates, not that it may write: the credential gh resolves for
 *  github.com commands — the `active` entry, which a
 *  GH_TOKEN/GITHUB_TOKEN environment token wins over the stored login —
 *  either carries the `repo`/`public_repo` scope `gh repo fork`,
 *  `gh pr create` and gh-helper pushes need ('ok'), provably lacks it
 *  ('missing', naming the env-token shadow first since `gh auth login`
 *  cannot help while it overrides the stored login), or cannot be
 *  scope-checked at all ('unknown' — the fine-grained-token shape, whose
 *  permissions stay unproven rather than guessed). */
function ghScopesLine(ghScopes: ContributorGhScopesVerdict | undefined): string {
  if (ghScopes === undefined) return '';
  if (ghScopes === 'ok') return ' The credential gh resolves for github.com carries the `repo` scope — `gh repo fork` and `gh pr create` are authorized.';
  if (ghScopes === 'missing') return ' The credential gh resolves for github.com lacks the `repo` scope `gh repo fork` and `gh pr create` need — if GH_TOKEN or GITHUB_TOKEN is set it shadows `gh auth login`, so replace it or unset it; otherwise re-run `gh auth login` and grant repo scope.';
  return ' The credential gh resolves for github.com could not be scope-checked — a fine-grained token reports no OAuth scopes; if `gh repo fork` or `gh pr create` is refused for permissions, re-run `gh auth login` granting repo scope.';
}

/** status's fork clause: `gh repo fork ashlrai/phantom --clone=false` is the
 *  documented step that creates the fork `git remote add fork`, `git push
 *  fork` and `gh pr create` all need — and every other probe (git,
 *  git-identity, gh sign-in, provider sign-ins, runtime, checkout, deps)
 *  can pass on an account that never ran it, so the pull-request path's
 *  last precondition gets its own verdict. It rides only a working gh
 *  sign-in: ghAuth 'ok' is what lets `gh api` answer, so the field — and
 *  this clause — stays absent on every other gh verdict rather than
 *  claiming a check that never ran. 'present' names the remaining
 *  `git remote add fork` step; 'absent' names the fork command outright
 *  (with the private-fork scope caveat, since a 404 cannot tell "no fork"
 *  from "fork exists but this token cannot see it"); 'unknown' is a check
 *  that could not complete, never a verdict either way. */
function forkLine(fork: ContributorForkVerdict | undefined): string {
  if (fork === undefined) return '';
  if (fork === 'present') return ' A fork of ashlrai/phantom exists under the signed-in GitHub account — the `git remote add fork` step can point at it.';
  if (fork === 'absent') return ' No fork of ashlrai/phantom is visible to this gh sign-in — run `gh repo fork ashlrai/phantom --clone=false` before adding the `fork` remote (if a private fork already exists, check the token\'s repo scope).';
  return ' This machine\'s GitHub fork state could not be checked — if `git push fork` or `gh pr create` fails, run `gh repo fork ashlrai/phantom --clone=false` first.';
}

/** status's provider clause: the codex/claude sign-in verdicts a bare
 *  `phm node join` auto-advertises lanes from — the compute counterpart of
 *  installedClis, which covers the --caps CLIs instead. Signed-in providers
 *  lead (their lanes advertise automatically), installed-but-not-signed-in
 *  and unverifiable providers each name their login fix, and absent
 *  providers close the list so a contributor sees which lanes the machine
 *  could gain by installing one. */
function providerSignInLine(signIn: Record<string, ContributorProviderVerdict> | undefined): string {
  if (signIn === undefined) return '';
  const ok: string[] = [];
  const absent: string[] = [];
  const problems: string[] = [];
  for (const provider of Object.keys(signIn).sort()) {
    const verdict = signIn[provider]!;
    if (verdict === 'ok') { ok.push(provider); continue; }
    if (verdict === 'absent') { absent.push(provider); continue; }
    const login = PROVIDER_LOGIN_COMMANDS[provider as NodeProvider] ?? `${provider} login`;
    problems.push(verdict === 'signed-out'
      ? `${provider} is installed but not signed in — run \`${login}\` here; a bare \`phm node join\` then advertises its lane.`
      : `${provider} is installed but its sign-in check could not complete — a bare \`phm node join\` advertises its lane only once the check passes; if it is signed out run \`${login}\`.`);
  }
  const sentences: string[] = [];
  if (ok.length > 0) sentences.push(`${ok.join(' and ')} ${ok.length === 1 ? 'is' : 'are'} signed in on this machine — a bare \`phm node join\` advertises ${ok.length === 1 ? 'its lane' : 'their lanes'} automatically.`);
  sentences.push(...problems);
  if (absent.length > 0) sentences.push(`${absent.join(' and ')} ${absent.length === 1 ? 'is' : 'are'} not installed — install and sign in to add the lane.`);
  return sentences.length === 0 ? '' : ` ${sentences.join(' ')}`;
}

/** POSIX single-quote one shell word — a checkout path with spaces or
 *  metacharacters would otherwise split the `cd` and `safe.directory`
 *  commands the status clauses print into pieces the shell cannot run.
 *  Plainly-safe paths pass through bare so the common case stays readable. */
function shellQuote(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/** status's checkout clause: the clone every "works today" code path runs
 *  inside — the documented fork pull-request flow branches and pushes there,
 *  and `phm fleet supply --contributor`'s checkout-local sources (ROADMAP.md,
 *  TODO comments) resolve only under it, anchored to the working directory
 *  exactly as the supply command anchors them. 'present' names the resolved
 *  root so a contributor can tell which clone — upstream, fork or worktree —
 *  status judged, then the checkout's dependency state when the probe
 *  reported one: 'installed' closes the readiness read, 'missing' names the
 *  `npm ci` fix outright since every mutating step after the clone —
 *  `npm test`, `npm run dev`, `npx tsx`, `node scripts/verify-changed.mjs` —
 *  dead-ends without it even when every other probe is green, 'stale'
 *  names the re-install since the lockfile moved past the last install —
 *  the `git pull`/rebase case where the same steps die on packages
 *  node_modules no longer matches — and 'unknown' is a node_modules the
 *  check cannot vouch for, never a guessed verdict. 'absent' is the walk's
 *  positive "no phantom checkout at or above this directory" and names the
 *  clone command outright, since every other green verdict still
 *  dead-ends at the first mutating step without it. null means the probe
 *  could not report — the clause stays silent rather than claiming a
 *  verdict it cannot prove. */
function checkoutLine(checkout: ContributorCheckout | null | undefined): string {
  if (checkout === undefined || checkout === null) return '';
  if (checkout.present) {
    const deps = checkout.deps === 'installed'
      ? ' Dependencies are installed — `npm test`, `npm run dev` and `npx tsx` can run.'
      : checkout.deps === 'missing'
        ? ' Dependencies are not installed — run `npm ci` before `npm test`, `npm run dev` or `npx tsx`.'
        : checkout.deps === 'stale'
          ? ' The dependency lockfile changed after the last install — re-run `npm ci` (or `npm run install:worktree` for a pnpm worktree install) before `npm test`, `npm run dev` or `npx tsx`.'
          : checkout.deps === 'unknown'
            ? ' The checkout\'s dependency state could not be verified — if `npm test` cannot resolve packages, run `npm ci`.'
            : '';
    return ` The working directory is inside a phantom checkout at ${checkout.root} — \`phm fleet supply --contributor\`'s checkout-local sources (ROADMAP.md, TODO comments) resolve from here.${deps}`;
  }
  const elsewhere = checkout.foundElsewhere;
  if (typeof elsewhere === 'string' && elsewhere.length > 0) {
    return ` No phantom checkout at or above the current directory, but one exists at ${elsewhere} — run commands from inside it (\`cd ${shellQuote(elsewhere)}\`); supply's checkout-local sources and the fork pull-request path resolve only under it.`;
  }
  return ` No phantom checkout at or above the current directory — \`git clone ${CONTRIBUTOR_REPO_URL}.git\` and work from inside it; supply's checkout-local sources and the fork pull-request path need the clone.`;
}

/** status's checkout repo-access clause: rides only a present checkout —
 *  the same absent-on-absent-checkout rule the deps verdict follows, since
 *  with no checkout there is no repository to probe. `git --version` and
 *  the identity reads prove the binary and config, but "detected dubious
 *  ownership" — the refusal container and multi-user filesystems raise for
 *  a checkout owned by another uid — kills every repository command inside
 *  the clone (`git remote add`, `git switch`, commit, push) while every
 *  other probe stays green, so an all-green status on such a machine still
 *  dead-ends at the first in-repo step. 'ok' closes the read; 'unsafe'
 *  names the one-time scoped `safe.directory` fix (never the wildcard —
 *  marking every directory safe would vouch for repos git never checked);
 *  'no-repo' names the re-clone since a tarball or copied directory carries
 *  no .git; 'blocked' is a completed refusal the report cannot name and
 *  points at `git status` for the reason; 'unknown' is a check that could
 *  not complete, never a verdict either way. */
function gitRepoLine(gitRepo: ContributorGitRepoVerdict | undefined, checkout: ContributorCheckout | null | undefined): string {
  if (gitRepo === undefined) return '';
  const root = checkout !== null && checkout !== undefined && checkout.present === true && checkout.root !== null ? checkout.root : null;
  const at = root === null ? '' : ` at ${root}`;
  if (gitRepo === 'ok') return ` Git can run repository commands inside the checkout${at} — branch, commit and push are ready.`;
  if (gitRepo === 'unsafe') return ` Git refuses repository commands inside the checkout${at} — "detected dubious ownership", the refusal container and multi-user filesystems raise for a checkout owned by another uid; mark it safe once with \`git config --global --add safe.directory ${root === null ? '<checkout-path>' : shellQuote(root)}\`, or clone into a directory this user owns, then re-run status.`;
  if (gitRepo === 'no-repo') return ` The checkout${at} is not a git repository — there is no .git for branch, commit and push to work in; clone fresh with \`git clone ${CONTRIBUTOR_REPO_URL}.git\` (a tarball or copied directory is not a checkout).`;
  if (gitRepo === 'blocked') return ` Git could not complete a repository command inside the checkout${at} — run \`git status\` there to see the refusal before branch, commit or push.`;
  return ` Git's access to repository commands inside the checkout${at} could not be checked — if \`git status\` fails there, check ownership (\`safe.directory\`) and re-run status.`;
}

/** status's checkout source-tree clause: rides only a present checkout
 *  whose gitRepo verdict read 'ok' — the same absent-on-absent-checkout
 *  rule the remote verdicts follow. `checkout.deps` and every tool probe
 *  can pass on a partial working tree — a sparse clone materializes only
 *  the paths its patterns name — so a green status whose `npm ci` fix
 *  still cannot run `npm run dev`, `npm test` or
 *  `node scripts/verify-changed.mjs` needs this verdict to name it.
 *  'complete' closes the read; 'sparse' names the `git sparse-checkout
 *  disable` materialize fix; 'partial' names re-clone/restore for the
 *  causes sparse-checkout cannot explain; 'unknown' is a check that could
 *  not complete, never a verdict either way. */
function treeLine(tree: ContributorTreeVerdict | undefined, checkout: ContributorCheckout | null | undefined): string {
  if (tree === undefined) return '';
  const root = checkout !== null && checkout !== undefined && checkout.present === true && checkout.root !== null ? checkout.root : null;
  const at = root === null ? '' : ` at ${root}`;
  if (tree === 'complete') return ` The checkout${at} carries the source-tree entries the documented commands run from (${TREE_ENTRY_LIST}) — \`npm run dev\`, \`npm test\` and \`node scripts/verify-changed.mjs\` have their inputs once dependencies install.`;
  if (tree === 'sparse') return ` The checkout${at} is a sparse clone missing source-tree entries the documented commands run from (${TREE_ENTRY_LIST}) — \`npm ci\` installs dependencies but cannot materialize the tree; inside it run \`git sparse-checkout disable\` (or re-clone without \`--sparse\`), then \`npm ci\`.`;
  if (tree === 'partial') return ` The checkout${at} is missing source-tree entries the documented commands run from (${TREE_ENTRY_LIST}) and sparse-checkout does not explain it — a tarball, copied directory or deleted files; re-clone \`git clone ${CONTRIBUTOR_REPO_URL}.git\` or restore the missing entries, then \`npm ci\`.`;
  return ` The checkout${at}'s source-tree completeness could not be checked — if \`npm run dev\` or \`npm test\` cannot find ${TREE_ENTRY_LIST}, materialize the full tree (a sparse clone: \`git sparse-checkout disable\`) or re-clone, then re-run status.`;
}

/** status's upstream-remote clause: rides only a present checkout whose
 *  gitRepo verdict read 'ok' — the same absent-on-absent-checkout rule
 *  the deps verdict follows, since with no working repository there is
 *  no remote set to read. Every push-side verdict can pass on a
 *  checkout whose `origin` fetches the fork instead of upstream — a
 *  fork-first clone, or the sibling repositories' taught layout — while
 *  `git fetch`/`git pull` and `verify-changed.mjs`'s `origin/master`
 *  diff base all read that one remote, so the fetch half gets its own
 *  verdict beside forkRemote's push half. 'ok' names the canonical
 *  fetch target `origin` carries; 'missing' names the doc's remote
 *  layout outright — `origin` must be ashlrai/phantom; 'unknown' is a
 *  check that could not complete, never a verdict either way. The
 *  check is url-shape evidence: fetch success is what `git fetch`
 *  itself proves. */
function upstreamRemoteLine(upstreamRemote: ContributorUpstreamRemoteVerdict | undefined): string {
  if (upstreamRemote === undefined) return '';
  if (upstreamRemote === 'ok') return ' This checkout\'s `origin` remote fetches the canonical ashlrai/phantom repository — `git fetch`/`git pull` and `verify-changed.mjs`\'s `origin/master` diff base read upstream, as the doc\'s remote layout requires.';
  if (upstreamRemote === 'missing') return ' This checkout\'s `origin` remote does not fetch the canonical ashlrai/phantom repository — a fork-first clone, the sibling repos\' fork-`origin` layout or a canonical remote under another name leaves `origin/master` stale or absent while `git fetch`/`git pull` and `verify-changed.mjs` still read it; inside the checkout run `git remote -v` to see the layout, then make `origin` fetch https://github.com/ashlrai/phantom.git — `git remote rename origin fork && git remote add origin https://github.com/ashlrai/phantom.git` when `origin` is your fork, `git remote rename <that-remote> origin` when a differently-named remote already fetches ashlrai/phantom, `git remote set-url origin https://github.com/ashlrai/phantom.git` when `origin` fetches an unrelated repo, `git remote add origin https://github.com/ashlrai/phantom.git` with no remotes (docs/CONTRIBUTE-WITH-AN-AGENT.md step 2 names the layout).';
  return ' This checkout\'s git remotes could not be fully read — if `git fetch origin` or `verify-changed.mjs` diffs against the wrong master, run `git remote -v` and check which repo `origin` fetches.';
}

/** status's fork-remote clause: rides only a present checkout whose
 *  gitRepo verdict read 'ok' — the same absent-on-absent-checkout rule
 *  the deps verdict follows, since with no working repository there is
 *  no remote set to read. `git --version`, repo access and the
 *  tracker-side fork (ghFork) can all pass on a checkout that never ran
 *  the documented `git remote add fork` step, so `git push fork` — the
 *  pull-request path's last local precondition — gets its own verdict.
 *  'ok' means a configured remote's push url has the
 *  github.com/<owner>/phantom fork shape — `fork` per the doc, or
 *  `origin` when the contributor cloned their fork directly — and names
 *  `git remote -v` for which remote carries it; 'missing' means the
 *  read completed with no fork-shaped push url — upstream-only remotes,
 *  unrelated remotes and a remote-less checkout alike — and names the
 *  doc's `git remote add fork` fix outright; 'unknown' is a check that
 *  could not complete, never a verdict either way. The check is
 *  url-shape evidence: push permission is what the push itself proves. */
function forkRemoteLine(forkRemote: ContributorForkRemoteVerdict | undefined): string {
  if (forkRemote === undefined) return '';
  if (forkRemote === 'ok') return ' A configured remote in this checkout pushes to a GitHub fork of ashlrai/phantom — `git push` has a fork target (`git remote -v` names which remote); push permission is what the push itself proves.';
  if (forkRemote === 'missing') return ' No remote in this checkout pushes to a GitHub fork of ashlrai/phantom — `git push fork` has no remote to push to; run `git remote add fork https://github.com/<you>/phantom.git` inside the checkout (docs/CONTRIBUTE-WITH-AN-AGENT.md), or point an existing remote\'s push url at your fork.';
  return ' This checkout\'s git remotes could not be read — if `git push fork` fails with "\'fork\' does not appear to be a git repository", run `git remote -v` and add the fork remote the doc names.';
}

/** status's push-auth clause: rides only a forkRemote 'ok' — the same
 *  absent-on-absent rule the verdict it extends follows, since with no
 *  fork push target there is nothing to authenticate. forkRemote's 'ok'
 *  is url-shape evidence; this verdict is the access proof `git push
 *  fork` itself would run — `git credential fill` for an https remote,
 *  a bounded BatchMode `ssh -T git@github.com` for an ssh remote.
 *  'ok' names the proven credential; 'missing' names both documented
 *  fixes outright — `gh auth setup-git` for https, an ssh-agent or
 *  deploy key for ssh — since `git push fork` dies on the credential
 *  prompt either way; 'unknown' is a check that could not complete,
 *  never a verdict either way. */
function pushAuthLine(pushAuth: ContributorPushAuthVerdict | undefined): string {
  if (pushAuth === undefined) return '';
  if (pushAuth === 'ok') return ' Git push authentication to github.com is proven — the fork remote\'s push url has a working credential, so `git push fork` can authenticate.';
  if (pushAuth === 'missing') return ' Git has no working push authentication for this checkout\'s fork remote — `git push fork` fails or hangs on a credential prompt; for an https remote run `gh auth setup-git` after `gh auth login` (or store a github.com credential), for an ssh remote load a key into ssh-agent or add a deploy key (docs/CONTRIBUTE-WITH-AN-AGENT.md names both paths).';
  return ' Push authentication for this checkout\'s fork remote could not be checked — if `git push fork` fails on credentials, run `gh auth setup-git` for an https remote or fix the ssh key for an ssh remote.';
}

/** status's origin-sync clause: rides only a present checkout whose
 *  gitRepo verdict read 'ok' — the same absent-on-absent-checkout rule
 *  the remote verdicts follow, since with no working repository there is
 *  no tracking ref to compare. Every remote verdict can pass on a clone
 *  nobody has fetched since it was made, and a stale `origin/master`
 *  silently corrupts `verify-changed.mjs`'s merge-base diff, its
 *  authority-drift "current master" rerun and the doc's "rebase onto
 *  origin/master" advice — all of which read that one local ref. 'current'
 *  names the match; 'stale' names the absent-or-mismatched ref and the
 *  `git fetch origin` fix outright; 'unknown' is a check that could not
 *  complete — the remote head unreadable — never a verdict either way. */
function originSyncLine(originSync: ContributorOriginSyncVerdict | undefined): string {
  if (originSync === undefined) return '';
  if (originSync === 'current') return ' This checkout\'s `origin/master` ref matches the master head `git fetch origin` would write — `verify-changed.mjs`\'s merge-base diff, its authority-drift "current master" rerun and the doc\'s rebase advice all read current upstream history.';
  if (originSync === 'stale') return ' This checkout\'s `origin/master` ref is absent or behind the master head `git fetch origin` would write — `verify-changed.mjs`\'s merge-base diff, its authority-drift "current master" rerun and the doc\'s "rebase onto origin/master" advice all read stale history; inside the checkout run `git fetch origin` (docs/CONTRIBUTE-WITH-AN-AGENT.md).';
  return ' This checkout\'s `origin/master` freshness could not be checked — if `verify-changed.mjs` or a rebase reads unexpected history, run `git fetch origin` and re-run status.';
}

/** status's disk clause: the room every "works today" path consumes — the
 *  clone, node_modules, npm's cache and test artifacts all land on the
 *  home filesystem the probe statfs'd — and the one resource every other
 *  verdict can pass without: git, gh, sign-ins, runtime, the checkout and
 *  its deps all verify tools and trees, not space, so an all-green status
 *  on a nearly-full disk still dead-ends at `npm ci` or a clone with
 *  ENOSPC. 'ok' reports the measured GB against the pool's 20 GB floor;
 *  'low' names the free-space fix outright and notes a joined node would
 *  hold disk-pressure on its next capacity sample anyway; 'unknown' is a
 *  measurement that could not run, never a verdict either way. */
function diskLine(disk: ContributorDisk | undefined): string {
  if (disk === undefined) return '';
  const gb = disk.freeBytes === null ? null : Math.round(disk.freeBytes / 1e8) / 10;
  const floorGb = CONTRIBUTOR_MIN_FREE_DISK_BYTES / 1e9;
  if (disk.verdict === 'ok') {
    return ` Free disk on this machine's home filesystem is about ${gb} GB — above the ${floorGb} GB floor the node pool holds jobs under, so the clone, \`npm ci\` and test runs have room.`;
  }
  if (disk.verdict === 'low') {
    return ` Free disk on this machine's home filesystem is only about ${gb} GB — below the ${floorGb} GB floor the node pool holds jobs under; free space before \`npm ci\`, clones and test runs fill it (a joined node would hold disk-pressure on its next capacity sample anyway).`;
  }
  return ' Free disk on this machine\'s home filesystem could not be measured — if `npm ci`, a clone or a test run fails with ENOSPC, free space and re-run status.';
}

/** status's memory clause: the headroom every "works today" path consumes —
 *  `npm ci`, the test suites and verify-changed.mjs all allocate against the
 *  same RAM the probe read — and the one resource every other verdict can
 *  pass without: git, gh, sign-ins, runtime, the checkout and its deps all
 *  verify tools and trees, not memory, so an all-green status on a
 *  thrashing machine still dead-ends at a slow or killed run. 'ok' reports
 *  the measured allocatable share at pressure level 1 — the same floor the
 *  node pool's capacity admission holds jobs under; 'pressure' names the
 *  held level and the close-apps fix outright and notes a joined node
 *  would hold memory-pressure on its next capacity sample anyway;
 *  'unknown' is a measurement that could not run — a platform with no
 *  reader included — never a verdict either way. */
function memoryLine(memory: ContributorMemory | undefined): string {
  if (memory === undefined) return '';
  const pct = memory.freePercent === null ? null : Math.round(memory.freePercent);
  if (memory.verdict === 'ok') {
    return ` Memory headroom on this machine is normal — about ${pct}% of RAM allocatable to new work at pressure level ${memory.pressureLevel}, the same floor the node pool holds jobs under, so \`npm ci\` and the test suites have room.`;
  }
  if (memory.verdict === 'pressure') {
    return ` Memory pressure on this machine is high — level ${memory.pressureLevel} of the scale the node pool holds jobs under, with about ${pct}% of RAM allocatable to new work; \`npm ci\`, the test suites and verify-changed.mjs can thrash or be killed, so close memory-heavy apps and re-run status (a joined node would hold memory-pressure on its next capacity sample anyway).`;
  }
  return ' Memory headroom on this machine could not be measured — if `npm ci`, a test run or verify-changed.mjs is killed or thrashes, close memory-heavy apps and re-run status.';
}

/** Plain words for every hold the capacity read can report — the same
 *  codes pool-readiness's join note and beat --watch name; an unknown code
 *  (a newer writer) falls back to the code itself rather than a guess. */
const CAPACITY_HELD_WORDS: Record<Exclude<NodeCapacity['held'], null>, string> = {
  'memory-unmeasured': 'memory not measured',
  'memory-pressure': 'memory pressure',
  'disk-unmeasured': 'disk not measured',
  'disk-pressure': 'disk pressure',
  'cpu-unmeasured': 'cpu not measured',
  'cpu-pressure': 'cpu pressure',
  'host-slots-unmeasured': 'host slots not measured',
  'host-slots-exhausted': 'host slots exhausted',
};

/** status's capacity clause: the compute offer the same memory and disk
 *  readings feed through assessNodeCapacity — the pre-lease admission read
 *  a join starts from — so the readiness report names what this machine
 *  could offer compute work before `phm node join` ever runs. `held` names
 *  why it offers nothing yet; absent (join/leave, or a probe that never
 *  ran) prints nothing, the same silence the other optional clauses keep. */
function capacityLine(capacity: NodeCapacity | null | undefined): string {
  if (capacity === undefined || capacity === null) return '';
  if (capacity.held === null) {
    return ` Compute capacity on this machine offers ${capacity.slots} slot${capacity.slots === 1 ? '' : 's'} — the same admission read a joined node's beats apply, so this machine could take compute work today.`;
  }
  const held = CAPACITY_HELD_WORDS[capacity.held] ?? capacity.held;
  return ` Compute capacity on this machine is held (${held}) — it offers no slots until the hold clears; a joined node would hold the same way on its next capacity sample.`;
}

/** status's next-step clause: the single highest-priority missing prerequisite
 *  contributorNextStep names from the same verdicts the clauses above report —
 *  the "fix this first" a first-time contributor's agent would otherwise have
 *  to derive by weighing every verdict itself. null means no reported verdict
 *  names a blocker (ready, or every gap an 'unknown' a check that could not
 *  run), so the clause never claims readiness it cannot prove — it states the
 *  blocker set outright and names 'unknown' as the non-gap it is, leaving the
 *  all-green clauses above to carry the per-verdict detail. */
function nextStepLine(nextStep: string | null | undefined): string {
  if (nextStep === undefined) return '';
  if (nextStep === null) return ' No contributor-readiness blocker remains — checks that could not run read \'unknown\', never a proven gap; the contribution paths are below.';
  return ` Next: ${nextStep}`;
}

/** status's blocker-order clause: `blockers` is nextStep's full ordered set —
 *  every reported verdict that blocks the documented path, in the order the
 *  fork pull-request flow hits them — but the text clauses above print each
 *  verdict's fix inline in field order, so a reader sees every fix yet not
 *  the sequence to run them in. Names the verdicts (the same field names
 *  --json's blockers carry) in fix order. A single blocker needs no list —
 *  nextStep already names it — and an empty or unreported set prints
 *  nothing, the same silence nextStep's null reads. */
function blockersLine(blockers: readonly ContributorBlocker[] | undefined): string {
  if (blockers === undefined || blockers.length <= 1) return '';
  return ` Blocking, in fix order: ${blockers.map(b => b.verdict).join(', ')}.`;
}

/** leave's local-registry clause: "stop contributing" is the question leave
 *  answers, and a bare "nothing to revoke" would leave a still-live local
 *  node unmentioned — the contributor fleet and the standalone registry are
 *  separate enrollments, so the clause names the nodes this command does not
 *  touch and the `phm node leave` that retires them. Unlike status it speaks
 *  only when nodes exist: an empty or unreported registry adds nothing to a
 *  leave answer. Each node's session number differs, so every record gets
 *  its own exact retire command — the same spelling the row's `leave` field
 *  carries in --json — rather than a template the reader must fill in. */
function leaveLocalNodesClause(localNodes: readonly ContributorLocalNode[] | null): string {
  if (localNodes === null || localNodes.length === 0) return '';
  const nodes = localNodes.map(n => `${n.nodeId} (session ${n.session} ${n.sessionLive ? 'live' : 'expired'})`);
  // A seam row may carry its own `leave` spelling; the real read's rows and
  // bare fixtures fall back to the shared command builder.
  const leaveOf = (n: ContributorLocalNode) => n.leave ?? contributorLeaveCommand(n.nodeId, n.session);
  const retire = localNodes.length === 1
    ? `retire it with \`${leaveOf(localNodes[0]!)}\``
    : `retire them: ${localNodes.map(n => `\`${leaveOf(n)}\``).join('; ')}`;
  return ` This machine's local registry still holds ${localNodes.length === 1 ? 'a node' : `${localNodes.length} nodes`} this leave does not touch: ${nodes.join('; ')} — ${retire} (docs/add-a-computer.md).`;
}

export async function cmdNodeContributor(args: string[], deps: ContributorDeps = {}): Promise<number> {
  // Help never acts; cmdNode's dispatcher-level --help normally answers first.
  if (args.includes('--help') || args.includes('-h')) { console.log(CONTRIBUTOR_USAGE); return 0; }
  const json = args.includes('--json');
  const jsonCount = args.filter(a => a === '--json').length;
  const rest = args.filter(a => a !== '--json');
  const verb = rest.length === 1 ? rest[0]! : undefined;
  const bad = jsonCount > 1 || rest.length > 1 ||
    rest.some(a => a.startsWith('-')) || (verb !== undefined && !VERB_SET.has(verb));
  if (bad) {
    // Name the constraint that failed rather than a bare "invalid arguments":
    // a first-time contributor's only signal is error.message, and "'join'
    // takes no arguments" answers the mistake directly where the generic line
    // sends them to --help to decode it — the natural `join --owner <scope>`
    // conflation with `phm node join` included. Only schema tokens are ever
    // echoed — the fixed verb names and the literal --json spelling — never
    // an argument value, which could carry anything the caller typed.
    const first = rest[0];
    const detail = jsonCount > 1 ? 'duplicate --json'
      : first !== undefined && !first.startsWith('-') && !VERB_SET.has(first) ? `unknown verb '${first}'`
      : first !== undefined && VERB_SET.has(first) ? `'${first}' takes no arguments — only --json is accepted`
      : 'unexpected arguments — only a verb and --json are accepted';
    return usageError(json, `Invalid contributor arguments: ${detail}.`, usageReadOnly(rest));
  }
  if (verb === undefined) {
    // The bare plan is a read-only report like status: it prints the not-yet-
    // deployed broker plan and the readiness pointers without enrolling,
    // joining or writing any node state, so its --json reply carries the same
    // readOnly marker the sibling node-fleet reports use.
    if (json) console.log(JSON.stringify({ command: 'contributor', readOnly: true, ...contributorPlan() }));
    else console.log(planText());
    return 0;
  }
  const v = verb as ContributorVerb;
  const answer = contributorVerbAnswer(v);
  if (v === 'join') {
    if (json) console.log(JSON.stringify({ schemaVersion: 1, command: 'contributor', ...answer,
      error: { code: 'unavailable', message: 'The public contributor broker is not deployed; join cannot enroll a node.', fix: JOIN_FIX } }));
    else console.error(`Contributor enrollment is not available: the public broker is not deployed, so this command cannot enroll a node.\nFix: ${JOIN_FIX}`);
    return 1;
  }
  // status alone reads this machine's Node.js runtime verdict, this build's
  // phm version and its drift against the checkout, local-registry nodes,
  // installed agent CLIs, git presence and author identity, npm verdict,
  // the advisory pnpm verdict the parallel-worktree install needs, gh sign-in, provider sign-ins,
  // phantom-checkout presence, memory headroom and free disk space: join
  // and leave are
  // about the public session, which does not exist — but "what compute does
  // this machine already contribute, and what could it offer" is exactly what
  // status answers, and the standalone registry plus the local probes are
  // the only contribution signals deployed today. localNodes is always
  // present on status: an array (possibly empty — a positive read) or null
  // when the registry could not be reported. installedClis is the
  // community-CLI caps --caps could advertise, always an array (possibly
  // empty) since the file-presence probe cannot fail — a miss is "not
  // installed", never "unknown". git is the one tool every contribution path
  // shares — the documented flow starts at `git clone` — so its verdict
  // rides beside the sign-in probes that can all pass on a machine with no
  // git; gitIdentity is the author-identity half of that readiness — the
  // `user.name`/`user.email` the first `git commit` needs, which presence
  // alone never proves; gitSigning is the signature half of that same
  // commit — the `commit.gpgsign` → gpg/ssh-keygen chain a configured
  // signer still needs to work; npm is the package-manager half of the runtime
  // verdict — `runtime` proves the Node.js floor but a Node install without
  // npm still passes it, and every post-clone step needs `npm ci`, `npm run
  // dev` or `npx tsx`. providerSignIn is the codex/claude verdict map a bare join
  // auto-advertises lanes from — every probed provider keeps its verdict,
  // 'ok' and 'absent' included. runtime is the engines-floor verdict every
  // path assumes — always known, since process.version is the running
  // runtime and needs no probe. checkout is the working-directory verdict —
  // inside a phantom clone or not — or null when the walk could not report.
  // phm is the running build's version against that checkout's declared
  // package.json version — the drift read that catches a stale global
  // install every other probe passes — with the latest published release
  // as the fallback target when no checkout version exists to compare.
  // gitRepo is the checkout's
  // repo-access verdict — whether git will run repository commands inside
  // that clone — emitted only beside a present root, the same
  // absent-on-absent-checkout rule the deps verdict follows. upstreamRemote
  // is the checkout's upstream-remote verdict — whether its `origin`
  // remote fetches the canonical repository, the fetch half of the remote
  // pair forkRemote's push half complements — emitted only beside a
  // present root whose gitRepo read 'ok', since every other state has no
  // repository git will operate in. forkRemote is
  // the checkout's fork-remote verdict — whether a configured remote's
  // push url points at a GitHub fork of ashlrai/phantom, the local half of
  // the artifact ghFork proves tracker-side — emitted only beside a
  // present root whose gitRepo read 'ok', since every other state has no
  // repository git will operate in. pushAuth is the fork remote's
  // push-auth verdict — whether git can authenticate a push to it, the
  // access proof forkRemote's url shape cannot give — emitted only
  // beside a forkRemote 'ok', since every other state has no fork push
  // target to authenticate. originSync is the checkout's origin-sync
  // verdict — whether its `origin/master` tracking ref matches the master
  // head `git ls-remote origin` advertises, the freshness every remote
  // verdict can pass without on a clone nobody has fetched since it was
  // made — emitted only beside a present root whose gitRepo read 'ok',
  // the same absent-on-absent-checkout rule the remote verdicts follow.
  // disk is the
  // home filesystem's free
  // space — the resource every path consumes and the one verdict that can
  // pass every tool and tree check on a nearly-full disk. memory is the
  // platform headroom reading projected through the pool's own
  // assessHostHeadroom floor — the RAM `npm ci` and the test suites
  // allocate against, the other resource every tool and tree check can
  // pass without on a thrashing machine.
  // status's ungated probes are independent — no probe reads another
  // ungated probe's verdict — so the four whose default does real async
  // I/O start before the first await: the github.com and api.github.com
  // fetches, the checkout walk and the local-registry read overlap the
  // spawnSync chain below (`git --version`, the config reads, `npm`/
  // `pnpm --version`, `npm ping`, `gh auth status`) and each other
  // instead of queueing serially behind it, which is what made the
  // first-run readiness read pay every probe's latency summed. Each
  // promise is awaited exactly where its verdict is consumed, so a probe
  // failure still surfaces at the same point it did serially, the sync
  // probes still run inline in the same order, and the gated probes
  // (ghFork, ghScopes, the checkout-repo chain, phm) stay lazy — they
  // invoke only when their gate resolves. join and leave start nothing.
  // deps.localNodes is the nodes-only seam: an injected answer owns the whole
  // registry read, so it carries no storeReason — the broken-store verdict is
  // the real read's to report, never a guess layered over a stub.
  const localNodesReadP = v === 'status' || v === 'leave'
    ? Promise.resolve(deps.localNodes !== undefined
        ? deps.localNodes().then((nodes): { nodes: readonly ContributorLocalNode[] | null; storeReason?: LocalNodesStoreReason } => ({ nodes }))
        : readLocalNodes(deps.cliBinaryDeps ?? {}))
    : undefined;
  // status's pool read: hasNodePool is the same existsSync check
  // node-fleet delegates on — a pool-configured Mac keeps its nodes on the
  // primary's witness, so localNodes' null there is a known state (this
  // store is not the authority), not the unreadable-store unknown the same
  // null otherwise reads. Resolved beside localNodes so --json and the text
  // clause see the same answer; a module that cannot load leaves the field
  // unreported, the same "check never ran" silence every optional verdict
  // keeps. Status-only: join exits before this and leave answers revocation,
  // not this machine's compute readiness.
  const nodePoolP = v === 'status'
    ? import('./node-pool.js').then(m => m.hasNodePool()).catch(() => undefined)
    : undefined;
  const githubGitP = v === 'status' ? Promise.resolve((deps.githubGit ?? (async () => { try { return await probeGithubGit(); } catch { return 'unknown' as ContributorGithubGitVerdict; } }))()) : undefined;
  const githubApiP = v === 'status' ? Promise.resolve((deps.githubApi ?? (async () => { try { return await probeGithubApi(); } catch { return 'unknown' as ContributorGithubApiVerdict; } }))()) : undefined;
  const checkoutP = v === 'status' ? Promise.resolve((deps.checkout ?? readCheckout)()) : undefined;
  // The local-model lane reply joins the early starts for the same reason:
  // its plan read is a file parse plus telemetry, and when the plan
  // advertises caps the loopback oMLX endpoint GET (2 s ceiling) is the one
  // genuinely async leg — started here it overlaps the spawnSync chain
  // instead of serializing after it. A probe that cannot run reports
  // nothing: the fields stay absent, never a guessed verdict.
  const laneReplyP = v === 'status'
    ? (async (): Promise<{ reply: LocalLaneReply; plan: Pick<OmlxLanePlan, 'caps' | 'backoff'> | null }> => {
        const { localLaneReply, probeLocalLanePlan } = await import('../core/drive/nodes/local-model-caps.js');
        const probe = probeLocalLanePlan(deps.localLanes);
        // The same probe feeds two reads: localLaneReply's config-state pair
        // and the plan's caps/backoff the per-node staleness cross-check
        // needs — one probe, so the node rows and the lane clause can never
        // describe different plans. A null probe (the plan read itself
        // failed) reports nothing for either.
        return {
          reply: await localLaneReply(probe, deps.localLanes?.endpoint, deps.localLanes?.cli),
          plan: probe === null ? null : { caps: probe.plan.caps, backoff: probe.plan.backoff },
        };
      })()
    : undefined;
  const localNodesRead = localNodesReadP === undefined ? undefined : await localNodesReadP;
  const localNodes = localNodesRead?.nodes;
  // The store's own failure reason, set only when the real read could not open
  // ~/.ashlr/nodes on a non-pool machine — the one null that is a broken
  // registry rather than the known pool-witness answer. Status reports it;
  // leave ignores it (revocation, not this machine's compute readiness).
  const localNodesStore = v === 'status' ? localNodesRead?.storeReason : undefined;
  const nodePool = nodePoolP === undefined ? undefined : await nodePoolP;
  const installedClis = v === 'status'
    ? (deps.installedClis ?? (() => installedAgentClis(deps.cliBinaryDeps ?? {})))()
    : undefined;
  // status alone also pays the git probe: `git --version` is the cheapest
  // proof every contribution path's first step — clone — can run, and the
  // only tool the sign-in and CLI probes do not already imply. A probe that
  // cannot run degrades to 'unknown', never a crash: status reports, it does
  // not gate. join and leave never spawn it. The probe's object form also
  // carries the `git --version` release — the documented `git switch` floor
  // (2.23) check the `gitVersion` field reports — while a stubbed bare
  // verdict string reports presence only and leaves it unreported, the same
  // absent-on-unparsed rule a `--version` output the parser rejects follows.
  const gitProbe = v === 'status'
    ? (deps.git ?? (() => probeGit(deps.cliBinaryDeps ?? {})))()
    : undefined;
  const git = gitProbe === undefined ? undefined
    : typeof gitProbe === 'string' ? gitProbe
    : gitProbe.verdict;
  const gitVersion = gitProbe !== undefined && typeof gitProbe === 'object' ? (gitProbe.version ?? undefined) : undefined;
  // status alone also pays the git-identity probe: presence is not
  // readiness — `git config --get user.name`/`user.email` is the identity
  // the first `git commit` needs, the one prerequisite clone, branch and
  // push never check, so every other probe can pass on a machine whose
  // commits die at "Author identity unknown" or attribute to an
  // auto-detected `user@host` ident. A probe that cannot run degrades to
  // 'unknown', never a crash: status reports, it does not gate. join and
  // leave never spawn it.
  const gitIdentity = v === 'status'
    ? (deps.gitIdentity ?? (() => probeGitIdentity(deps.cliBinaryDeps ?? {})))()
    : undefined;
  // status alone also pays the git-signing probe: the author identity is
  // not the only thing the first `git commit` needs — a `commit.gpgsign`
  // anywhere in the effective config routes it through gpg or ssh-keygen,
  // and a machine whose signing program or key is absent dies there after
  // clone, branch, install and every presence probe passed. The probe's
  // structured read projects through contributorGitSigningVerdict; a
  // probe that cannot run degrades to 'unknown', never a crash: status
  // reports, it does not gate. join and leave never spawn it.
  const gitSigning = v === 'status'
    ? (deps.gitSigning ?? (() => { try { return contributorGitSigningVerdict(probeGitSigning(spawnSync, deps.cliBinaryDeps ?? {})); } catch { return 'unknown' as ContributorGitSigningVerdict; } }))()
    : undefined;
  // status alone also pays the npm probe: the runtime verdict proves the
  // Node.js floor but not the package manager — a Node install without npm
  // (a distro `nodejs` package, a stripped container, a broken global
  // prefix) passes `runtime` and still dead-ends at the first `npm ci`,
  // `npm run dev` or `npx tsx`. A probe that cannot run degrades to
  // 'unknown', never a crash: status reports, it does not gate. join and
  // leave never spawn it.
  const npm = v === 'status'
    ? (deps.npm ?? (() => { try { return probeNpm(spawnSync, deps.cliBinaryDeps ?? {}); } catch { return 'unknown' as ContributorNpmVerdict; } }))()
    : undefined;
  // status alone also pays the pnpm probe: `npm run install:worktree` — the
  // documented install for several agents in parallel worktrees on one
  // machine — shells out to `pnpm install --frozen-lockfile` and refuses
  // "Install pnpm 10.28.2" when no pnpm resolves, yet every other verdict
  // (runtime, npm, the checkout and its deps) can pass on a machine with no
  // pnpm since `npm ci` never needs it. The verdict is advisory — it
  // reports presence for the optional path and never gates nextStep, the
  // same informational role gitVersion plays. A probe that cannot run
  // degrades to 'unknown', never a crash: status reports, it does not
  // gate. join and leave never spawn it. The probe's object form also
  // carries the `pnpm --version` release — the pinned-version read the
  // `pnpmVersion` field reports — while a stubbed bare verdict string
  // reports presence only and leaves it unreported, the same
  // absent-on-unparsed rule a `--version` output the parser rejects
  // follows.
  const pnpmProbe = v === 'status'
    ? (deps.pnpm ?? (() => { try { return probePnpm(spawnSync, deps.cliBinaryDeps ?? {}); } catch { return { verdict: 'unknown' as ContributorPnpmVerdict, version: null }; } }))()
    : undefined;
  const pnpm = pnpmProbe === undefined ? undefined
    : typeof pnpmProbe === 'string' ? pnpmProbe
    : pnpmProbe.verdict;
  const pnpmVersion = pnpmProbe !== undefined && typeof pnpmProbe === 'object' ? (pnpmProbe.version ?? undefined) : undefined;
  // status alone also pays the npm-registry probe: the npm verdict proves
  // the binary runs, but `npm ci`, `npm install -g @ashlr/phantom` and
  // every `npx`/`npm exec` fetch still need the configured registry's
  // route — the one network dependency in the documented flow the other
  // probes do not cover (ghFork's `gh api` hits api.github.com behind a
  // working gh sign-in the code path never needs). `npm ping` runs with
  // no --registry override so .npmrc/npm_config_registry resolve the same
  // endpoint the install would. A probe that cannot complete degrades to
  // 'unknown', never a crash: status reports, it does not gate. join and
  // leave never spawn it.
  const npmRegistry = v === 'status'
    ? await (deps.npmRegistry ?? (() => { try { return probeNpmRegistry(spawnSync, deps.cliBinaryDeps ?? {}); } catch { return 'unknown' as ContributorNpmRegistryVerdict; } }))()
    : undefined;
  // status alone also pays the github.com git-route probe: `git clone
  // https://github.com/ashlrai/phantom.git` — the documented flow's first
  // mutating step — and every `git fetch`/`git pull` on the upstream
  // remote and an https `git push` share this one host:443, which the
  // api.github.com verdict does not cover (different hosts a network can
  // route independently). Every other probe passes without it — git
  // proves the binary runs, the checkout proves a tree exists,
  // forkRemote and pushAuth prove a push target and credential — so a
  // machine behind a portal, DNS failure, proxy refusal or
  // SSL-inspection middlebox passes every tool check and still dies at
  // the clone or at fetch/push inside an existing checkout. An
  // unreachable route leads nextStep before the checkout fix it gates —
  // naming "clone" while the route is dead sends the contributor into
  // the same failure the probe measured. A probe that cannot complete
  // degrades to 'unknown', never a crash: status reports, it does not
  // gate. join and leave never fetch.
  const githubGit = githubGitP === undefined ? undefined : await githubGitP;
  // status alone also pays the api.github.com probe: the supply scan's
  // anonymous issue/PR reads — the work-discovery command every
  // contributor runs — and every `gh api` call ghAuth's own verification,
  // ghFork's fork read and `gh pr create` make share this one host, which
  // the github.com git route and the npm-registry verdict do not cover
  // (different hosts a network can route independently). An unreachable
  // route reads ghAuth 'unknown' — a check that could not complete, never
  // a blocker — so this verdict is what names the defect. A probe that
  // cannot complete degrades to 'unknown', never a crash: status reports,
  // it does not gate. join and leave never fetch.
  const githubApi = githubApiP === undefined ? undefined : await githubApiP;
  // status alone also pays the gh probe a join reports as ghAuth: the
  // fork pull-request path — the contribution route that needs no Phantom
  // install at all — dies at `gh pr create` without it, and the supply scan's
  // authenticated fallback shares the sign-in. probeGhAuth widens the join's
  // three-state verdict with 'absent' — no gh binary resolved on PATH or at
  // the checked install paths — so a machine that never installed gh reads
  // the install fix outright instead of 'unknown's could-not-check. A probe
  // that cannot run degrades to 'unknown', never a crash: status reports, it
  // does not gate. join and leave never spawn it.
  // `gh auth status` validates the credential against GitHub's API on every
  // call, and the ghScopes read below parses the same `--json hosts` body —
  // so when neither per-verdict seam is stubbed, ONE combined spawn answers
  // both instead of paying the API-validating call twice per status. A
  // stubbed ghAuth or ghScopes keeps its own seam (and its own probe for
  // the unstubbed sibling), exactly as before; the combined report's
  // scopes half is emitted only under the same ghAuth 'ok' gate ghScopes
  // always followed, so the fields and their gating are unchanged.
  const ghReport: GhAuthScopesReport | undefined = v === 'status' && deps.ghAuth === undefined && deps.ghScopes === undefined
    ? await (deps.ghAuthScopes ?? (async (): Promise<GhAuthScopesReport> => { try { return probeGhAuthScopes(spawnSync, deps.cliBinaryDeps ?? {}); } catch { return { auth: 'unknown' as GhAuthVerdict, scopes: 'unknown' as ContributorGhScopesVerdict }; } }))()
    : undefined;
  const ghAuth = v === 'status'
    ? ghReport !== undefined ? ghReport.auth
    : (deps.ghAuth ?? (() => { try { return probeGhAuth(); } catch { return 'unknown' as GhAuthVerdict; } }))()
    : undefined;
  // status alone also pays the fork read, gated on the gh verdict it just
  // reported: `gh repo fork ashlrai/phantom --clone=false` is the documented
  // step that creates the fork `git remote add fork`, `git push fork` and
  // `gh pr create` need, and every other probe can pass on an account that
  // never ran it — so the pull-request path's last precondition gets its
  // own verdict. Only 'ok' lets `gh api` answer: any other gh verdict
  // means gh cannot answer the question, so the field stays absent rather
  // than claiming a check that never ran — the same absent-on-absent-checkout
  // rule `deps` follows. A probe that cannot run degrades to 'unknown',
  // never a crash: status reports, it does not gate. join and leave never
  // spawn it.
  const fork = v === 'status' && ghAuth === 'ok'
    ? await (deps.fork ?? (() => probeGhFork(spawnSync, deps.cliBinaryDeps ?? {})))()
    : undefined;
  // status alone also pays the gh-scope probe, gated on the same ghAuth
  // 'ok' the fork read rides: `gh auth status` proves the credential
  // validates, not what it may do — a token without the `repo`/
  // `public_repo` scope dies at `gh repo fork` or `gh pr create` with a
  // permissions refusal while every other verdict stays green, and a
  // GH_TOKEN/GITHUB_TOKEN environment token shadows the stored login
  // whose scopes a naive read would report. probeGhScopes parses the
  // same `gh auth status --json hosts` document for the `active`
  // entry's scope list — the document the combined ghReport already read
  // once, so the default path emits its scopes half here rather than
  // spawning gh a second time. Only 'ok' lets gh answer what its
  // credential may do: any other gh verdict means gh cannot answer the
  // question, so the field stays absent — the same gate ghFork follows; a
  // probe that cannot run degrades to 'unknown', never a crash: status
  // reports, it does not gate. join and leave never spawn it.
  const ghScopes = v === 'status' && ghAuth === 'ok'
    ? ghReport !== undefined ? ghReport.scopes
    : await (deps.ghScopes ?? (() => { try { return probeGhScopes(spawnSync, deps.cliBinaryDeps ?? {}); } catch { return 'unknown' as ContributorGhScopesVerdict; } }))()
    : undefined;
  // status alone also pays the provider sign-in probe a bare join runs to
  // auto-advertise codex/claude lanes: a contributor previews which provider
  // lanes this machine could serve — and which need a login first — before
  // the mutating join names the same verdicts. A probe that cannot run
  // degrades every provider to 'unknown'; join and leave never spawn it.
  const providerSignIn = v === 'status'
    ? deps.providerSignIn !== undefined ? deps.providerSignIn() : await readProviderSignIn(deps.cliBinaryDeps ?? {})
    : undefined;
  // providerLogin is providerSignIn's action half for --json consumers: the
  // same login command providerSignInLine's text clause names inline, keyed
  // per reported provider so a scripted contributor fixes a 'signed-out' or
  // 'unknown' verdict without re-deriving the command (claude's is
  // `claude auth login`, not the `claude login` a guess would try). Emitted
  // only beside providerSignIn and only for the verdicts a login answers —
  // 'signed-out' (installed, refused) and 'unknown' (the check could not
  // complete) — since 'ok' needs none and 'absent' needs the install first.
  // Advisory like providerSignIn: it reports the fix, never gates nextStep.
  const providerLoginEntries = providerSignIn === undefined ? []
    : Object.entries(providerSignIn)
        .filter(([, verdict]) => verdict === 'signed-out' || verdict === 'unknown')
        .map(([provider]) => [provider, PROVIDER_LOGIN_COMMANDS[provider as NodeProvider] ?? `${provider} login`] as const);
  const providerLogin = providerLoginEntries.length === 0 ? undefined : Object.fromEntries(providerLoginEntries);
  // ghLogin is ghAuth's action half — the same `gh auth login` the join
  // reply's ghLogin field and ghAuthLine's text clause name — so a --json
  // consumer fixes a 'missing' or 'unknown' verdict without re-deriving the
  // command or scanning blockers for it, the same convenience providerLogin
  // gives each provider lane. 'absent' needs the gh install first and 'ok'
  // needs none, so neither carries it — the same verdicts a login answers
  // that providerLogin applies. Advisory like ghAuth: it reports the fix,
  // never gates nextStep. ghAuth is probed only for status, so the field
  // can only appear there.
  const ghLogin = ghAuth === 'missing' || ghAuth === 'unknown' ? 'gh auth login' : undefined;
  // status alone also pays the local-model lane probe a bare join runs to
  // merge omlx caps: local-lanes.json's plan — config parse, RAM class and
  // live headroom — plus, only when the plan advertises caps, the same
  // loopback oMLX endpoint check `phm node lanes` runs. localLaneReply
  // projects the join reply's own localLanes/localLaneInit pair, so the
  // readiness read names the one compute path needing no credential at
  // all: 'advertised' what the machine could serve and whether the
  // endpoint answers, 'held' why an enabled config backs off, 'invalid'
  // the broken file, and localLaneInit the `phm node lanes --init` that
  // enables the path on a supported machine with no file yet. Advisory
  // like pnpm — it reports, never gates nextStep. A probe that cannot run
  // reports nothing: the fields stay absent rather than claiming a check
  // that never ran. join and leave never run it.
  const lane = laneReplyP === undefined ? undefined : await laneReplyP;
  const laneReply = lane?.reply;
  const lanePlan = lane?.plan ?? null;
  // localNodes' provider-lane cross-check rides the providerSignIn verdicts
  // status already paid for: an advertised codex/claude/pack cap whose
  // provider now reads 'signed-out' cannot serve the jobs routing still
  // sends it — unverifiedCaps names a missing binary, this names a dead
  // sign-in. Applied to whatever localNodes resolved to — the real read or
  // an injected seam alike — so --json consumers and the text clause see
  // the same rows; 'ok'/'unknown'/'absent' providers and lanes that map to
  // no provider mark nothing, and a providerSignIn that never ran marks
  // nothing either.
  const localNodesOut = v === 'status' && localNodes !== undefined && localNodes !== null
    ? contributorSignedOutLanes(localNodes, providerSignIn)
    : localNodes;
  // localNodes' local-lane cross-check rides the same lane probe's plan:
  // caps are join-time state, so a node that advertised omlx lanes before
  // local-lanes.json changed or the plan backed off still claims them —
  // localLaneState names the 'differs'/'stale' verdict `phm node lanes`
  // prints per node. Applied to whatever localNodes resolved to — the real
  // read or an injected seam alike — so --json consumers and the text
  // clause see the same rows; a null plan (the probe could not run) marks
  // nothing, and join and leave never run it.
  const localNodesLaneChecked = v === 'status' && localNodesOut !== undefined && localNodesOut !== null
    ? contributorLocalLaneStaleness(localNodesOut, lanePlan)
    : localNodesOut;
  // localNodes' oMLX endpoint cross-check: the lane probe pays the loopback
  // GET only when the plan advertises caps, but a node can advertise
  // local-model caps the plan does not produce — an explicit --caps omlx, a
  // join that predates the config, or a transient hold keeping the
  // advertised set — and those caps claim the same endpoint. The reply's
  // own localLanes.endpoint is reused when the plan advertised (the same
  // probe, never paid twice for one read); otherwise the probe runs once
  // here, and only when a session-live node actually advertises a
  // local-model cap — a registry with none never pays it. 'down' attaches
  // localLaneEndpoint; 'up', 'unknown' and an unrun probe mark nothing —
  // unknown stays unknown, never a guessed dead lane. Applied to whatever
  // localNodes resolved to — the real read or an injected seam alike — so
  // --json consumers and the text clause see the same rows; join and leave
  // never run it.
  const localNodesEndpointChecked = v === 'status' && localNodesLaneChecked !== undefined && localNodesLaneChecked !== null
    ? contributorLocalLaneEndpoint(localNodesLaneChecked, await (async () => {
        if (laneReply?.localLanes?.state === 'advertised') return laneReply.localLanes.endpoint;
        const { localLaneCaps, probeOmlxEndpoint } = await import('../core/drive/nodes/local-model-caps.js');
        if (!localNodesLaneChecked.some(n => n.sessionLive && localLaneCaps(n.lanes).length > 0)) return undefined;
        try { return await probeOmlxEndpoint(deps.localLanes?.endpoint); } catch { return undefined; }
      })())
    : localNodesLaneChecked;
  // status alone also reads this machine's Node.js runtime — the engines
  // floor package.json declares and `phm node join` refuses below, which
  // `npm ci`, the test suites and every documented path assume. There is no
  // probe to run: process.version is the running runtime, so the verdict is
  // always known — supported or not, never 'unknown'. join and leave never
  // read it.
  const runtime = v === 'status'
    ? contributorRuntime((deps.nodeVersion ?? (() => process.version))())
    : undefined;
  // status alone also pays the checkout walk: whether the working directory
  // sits inside a phantom clone — the tree the fork pull-request flow works
  // in and the only place supply's checkout-local sources (ROADMAP.md, TODO
  // comments) resolve, anchored to cwd exactly as the supply command anchors
  // them — plus, on a present verdict, the checkout's dependency state: the
  // clone is necessary but not sufficient, since `npm ci` still has to run
  // before `npm test`, `npm run dev` or `npx tsx` resolve anything. A probe
  // that cannot run degrades to null — the field's unknown state, never a
  // guessed verdict; join and leave never run it.
  const checkout = checkoutP === undefined ? undefined : await checkoutP;
  // status alone also pays the checkout repo-access probe when the
  // checkout verdict resolved a present root: `git --version` and the
  // identity reads prove the binary and config, but "detected dubious
  // ownership" — the refusal container and multi-user filesystems raise
  // for a checkout owned by another uid — kills every repository command
  // inside the clone (`git remote add`, `git switch`, commit, push)
  // while every other probe stays green, so the pull-request path's first
  // in-repo step dead-ends without this verdict. An absent, null or
  // rootless checkout gives the probe no repository to run against, so
  // the field stays absent — the same absent-on-absent-checkout rule the
  // deps verdict follows; a probe that cannot run degrades to 'unknown',
  // never a crash: status reports, it does not gate. join and leave never
  // spawn it.
  const gitRepoRoot = checkout !== undefined && checkout !== null && checkout.present === true && checkout.root !== null ? checkout.root : null;
  const gitRepo = v === 'status' && gitRepoRoot !== null
    ? await (deps.gitRepo ?? (() => { try { return probeGitRepo(gitRepoRoot, spawnSync, deps.cliBinaryDeps ?? {}); } catch { return 'unknown' as ContributorGitRepoVerdict; } }))()
    : undefined;
  // status alone also pays the source-tree probe when the checkout verdict
  // resolved a present root AND gitRepo read 'ok': `checkout.deps` and
  // every tool verdict can pass on a partial working tree — a sparse
  // clone materializes only the paths its patterns name, so a contributor
  // who sparse-clones (the pattern examples/first-verified-change's README
  // teaches) gets a green status whose `npm ci` fix still cannot run
  // `npm run dev`, `npm test` or `node scripts/verify-changed.mjs`. The
  // probe stats the entries those commands run from and, when one is
  // absent, pays `git sparse-checkout list` to name sparse vs. the
  // unexplained partial tree. Every other gitRepo verdict means git cannot
  // be trusted to answer inside the checkout, so the field stays absent —
  // the same absent-on-absent-checkout rule the deps verdict follows; a
  // probe that cannot run degrades to 'unknown', never a crash: status
  // reports, it does not gate. join and leave never spawn it.
  const tree = v === 'status' && gitRepoRoot !== null && gitRepo === 'ok'
    ? await (deps.tree ?? (() => { try { return probeCheckoutTree(gitRepoRoot, spawnSync, deps.cliBinaryDeps ?? {}); } catch { return 'unknown' as ContributorTreeVerdict; } }))()
    : undefined;
  // status alone also pays the upstream-remote probe when the checkout
  // verdict resolved a present root AND gitRepo read 'ok': every
  // push-side verdict can pass on a checkout whose `origin` fetches the
  // fork instead of upstream — a fork-first clone, or the sibling repos'
  // taught layout — while `git fetch`/`git pull` and verify-changed's
  // `origin/master` diff base all read that one remote, so the fetch
  // half gets its own read beside forkRemote's push half. `git remote
  // -v` lists each remote's fetch and push urls and
  // contributorUpstreamRemote classifies the `(fetch)` lines for the
  // remote named `origin` against the canonical repo shape. Every other
  // gitRepo verdict means git cannot be trusted to answer inside the
  // checkout, so the field stays absent — the same
  // absent-on-absent-checkout rule the deps verdict follows; a probe
  // that cannot run degrades to 'unknown', never a crash: status
  // reports, it does not gate. join and leave never spawn it.
  const upstreamRemote = v === 'status' && gitRepoRoot !== null && gitRepo === 'ok'
    ? await (deps.upstreamRemote ?? (() => { try { return probeUpstreamRemote(gitRepoRoot, spawnSync, deps.cliBinaryDeps ?? {}); } catch { return 'unknown' as ContributorUpstreamRemoteVerdict; } }))()
    : undefined;
  // status alone also pays the fork-remote probe when the checkout verdict
  // resolved a present root AND gitRepo read 'ok': git presence, repo
  // access and the tracker-side fork (ghFork) can all pass on a checkout
  // that never ran the documented `git remote add fork` step — the one
  // prerequisite `git push fork` names — so the local remote gets its own
  // read. `git remote -v` lists each remote's push url (pushurl when set,
  // else fetch — exactly what `git push <remote>` targets) and
  // contributorForkRemote classifies them for the github.com/<owner>/
  // phantom fork shape. Every other gitRepo verdict means git cannot be
  // trusted to answer inside the checkout, so the field stays absent —
  // the same absent-on-absent-checkout rule the deps verdict follows; a
  // probe that cannot run degrades to 'unknown', never a crash: status
  // reports, it does not gate. join and leave never spawn it.
  const forkRemote = v === 'status' && gitRepoRoot !== null && gitRepo === 'ok'
    ? await (deps.forkRemote ?? (() => { try { return probeForkRemote(gitRepoRoot, spawnSync, deps.cliBinaryDeps ?? {}); } catch { return 'unknown' as ContributorForkRemoteVerdict; } }))()
    : undefined;
  // status alone also pays the push-auth probe when forkRemote read 'ok':
  // the remote's push url has the fork shape — url evidence, not access
  // proof — and `git push fork` is the one step every other verdict
  // cannot vouch for: https dies on "could not read Username" with no
  // credential, ssh on "Permission denied (publickey)" with no authorized
  // key, so an all-green status could still dead-end at the push. The
  // probe re-reads `git remote -v` for the push url's transport, then pays
  // that transport's own check — `git credential fill` for https, a
  // bounded BatchMode `ssh -T git@github.com` for ssh. Every other
  // forkRemote verdict means no fork push target exists to authenticate,
  // so the field stays absent — the same absent-on-absent rule the verdict
  // it extends follows; a probe that cannot run degrades to 'unknown',
  // never a crash: status reports, it does not gate. join and leave never
  // spawn it.
  const pushAuth = v === 'status' && gitRepoRoot !== null && forkRemote === 'ok'
    ? await (deps.pushAuth ?? (() => { try { return probePushAuth(gitRepoRoot, spawnSync, deps.cliBinaryDeps ?? {}); } catch { return 'unknown' as ContributorPushAuthVerdict; } }))()
    : undefined;
  // status alone also pays the origin-sync probe when the checkout verdict
  // resolved a present root AND gitRepo read 'ok': every remote verdict —
  // upstreamRemote's url shape, forkRemote's push target, pushAuth's
  // credential — is config or access evidence, and all of them can pass on
  // a clone nobody has fetched since it was made, while
  // `verify-changed.mjs`'s merge-base diff, its authority-drift "current
  // master" rerun and the doc's "rebase onto origin/master" advice all
  // anchor on the local `refs/remotes/origin/master` ref — a stale one
  // silently corrupts every check built on it. `git rev-parse` reads the
  // local tracking sha and `git ls-remote origin refs/heads/master` reads
  // the head the same remote `git fetch origin` would write; sha equality
  // is 'current', an absent or mismatched local ref is 'stale'. It is not
  // gated on upstreamRemote 'ok': a fork-first clone still has an
  // `origin/master` tracking ref to measure — upstreamRemote names the
  // wrong-repo defect first in nextStep, and this verdict still honestly
  // reports the tracking ref's freshness against whatever origin serves.
  // Every other gitRepo verdict means git cannot be trusted to answer
  // inside the checkout, so the field stays absent — the same
  // absent-on-absent-checkout rule the deps verdict follows; a probe that
  // cannot run degrades to 'unknown', never a crash: status reports, it
  // does not gate. join and leave never spawn it.
  const originSync = v === 'status' && gitRepoRoot !== null && gitRepo === 'ok'
    ? await (deps.originSync ?? (() => { try { return probeOriginSync(gitRepoRoot, spawnSync, deps.cliBinaryDeps ?? {}); } catch { return 'unknown' as ContributorOriginSyncVerdict; } }))()
    : undefined;
  // status alone also reads this build's own version against the resolved
  // checkout's declared package.json version: an outside contributor
  // installs @ashlr/phantom once while the docs they read track master, so
  // every other probe can pass on a stale CLI that still lacks commands the
  // docs name. The running leg needs no probe (localPhmVersion reads the
  // build's own package.json or the SEA shim's ASHLR_VERSION, degrading to
  // null — 'unreported' — when neither resolves); the checkout leg reuses
  // the checkout verdict's resolved root, so a null or absent checkout —
  // or one whose package.json cannot be read — leaves it null and drift
  // 'unknown', never a guessed 'current'. That same null is exactly the
  // first-run shape the checkout comparison cannot serve — a global
  // install on a machine that has not cloned — so the verdict then pays
  // one bounded registry read for the latest published release and
  // reports published/publishedDrift beside it; a resolved checkout
  // version never pays the read, since the checkout comparison already
  // answered the freshness question. join and leave never read it.
  const phmCheckoutVersion = v === 'status' && deps.phm === undefined && checkout !== undefined && checkout !== null && checkout.present && checkout.root !== null
    ? await checkoutPackageVersion(checkout.root)
    : null;
  const phm = v === 'status'
    ? deps.phm !== undefined ? await deps.phm()
    : contributorPhm(
        (deps.phmVersion ?? localPhmVersion)(),
        phmCheckoutVersion,
        phmCheckoutVersion === null ? await (deps.phmPublished ?? probePublishedPhmVersion)() : undefined)
    : undefined;
  // status alone also pays the disk probe: free space on the home
  // filesystem is the one resource every "works today" path consumes —
  // the clone, node_modules, npm's cache and test artifacts all land
  // there — yet every other verdict (git, gh, sign-ins, runtime, the
  // checkout and its deps) can pass on a machine whose disk is nearly
  // full, and below the pool's 20 GB floor a joined node would hold
  // disk-pressure on its next capacity sample anyway. The statfs read
  // cannot spawn-fail the way the tool probes can; a filesystem that
  // refuses the call degrades to null — the field's unknown state,
  // never a guessed verdict. join and leave never run it.
  const diskFreeBytes = v === 'status' ? (deps.disk ?? probeDiskFree)() : null;
  const disk = v === 'status' ? contributorDisk(diskFreeBytes) : undefined;
  // status alone also pays the memory probe: RAM headroom is the other
  // resource every "works today" path consumes — `npm ci`, the test
  // suites and verify-changed.mjs all allocate against it — yet every
  // other verdict (git, gh, sign-ins, runtime, the checkout and its deps)
  // can pass on a machine whose memory is exhausted, and above the pool's
  // admission floor a joined node would hold memory-pressure on its next
  // capacity sample anyway. The platform reader cannot spawn-fail the way
  // the tool probes can; a platform with no reader or telemetry that
  // cannot be read degrades to null — the field's unknown state, never a
  // guessed verdict. join and leave never run it.
  const memoryRead = v === 'status' ? (deps.memory ?? probeMemoryHeadroom)() : null;
  const memory = v === 'status' ? contributorMemory(memoryRead) : undefined;
  // status alone also reports the compute offer: assessNodeCapacity folds
  // this machine's RAM, the same memory-headroom and free-disk readings the
  // verdicts above already paid for and the same admission floors a joined
  // node's beats apply, into the {slots, ramBytes, held} a join starts
  // from — the "can this machine offer compute" answer the readiness read
  // otherwise leaves to `phm node measure`. It is the pre-lease offer:
  // shareNodeCapacity's host-slot registry is runtime lease state (and a
  // real-home write a read-only status must not mint), so `slots` never
  // subtracts slots a running worker holds — `phm node measure` reports
  // that lease-adjusted figure instead. Advisory like
  // gitVersion: offering compute is optional, so it stays out of
  // ContributorReadiness and never gates nextStep. join and leave never
  // run it.
  const capacity = v === 'status'
    ? (deps.capacity ?? (() => assessNodeCapacity(totalmem(), memoryRead, diskFreeBytes)))()
    : undefined;
  // status alone also derives the next step and the full blocker list:
  // contributorNextStep/contributorBlockers name from the same verdicts the
  // clauses report, in the order the documented fork pull-request path hits
  // them — the "fix this first" a first-time contributor's agent would
  // otherwise weigh every verdict to find, and the whole set it can fix in
  // one pass. join and leave never compute them.
  const readiness = v === 'status'
    ? ({
        ...(runtime === undefined ? {} : { runtime }),
        ...(git === undefined ? {} : { git }),
        ...(gitIdentity === undefined ? {} : { gitIdentity }),
        ...(gitSigning === undefined ? {} : { gitSigning }),
        ...(npm === undefined ? {} : { npm }),
        ...(npmRegistry === undefined ? {} : { npmRegistry }),
        ...(githubGit === undefined ? {} : { githubGit }),
        ...(githubApi === undefined ? {} : { githubApi }),
        ...(ghAuth === undefined ? {} : { ghAuth }),
        ...(ghScopes === undefined ? {} : { ghScopes }),
        ...(fork === undefined ? {} : { ghFork: fork }),
        ...(checkout === undefined ? {} : { checkout }),
        ...(gitRepo === undefined ? {} : { gitRepo }),
        ...(tree === undefined ? {} : { tree }),
        ...(upstreamRemote === undefined ? {} : { upstreamRemote }),
        ...(forkRemote === undefined ? {} : { forkRemote }),
        ...(pushAuth === undefined ? {} : { pushAuth }),
        ...(originSync === undefined ? {} : { originSync }),
        ...(memory === undefined ? {} : { memory }),
        ...(disk === undefined ? {} : { disk }),
        ...(phm === undefined ? {} : { phm }),
      } satisfies ContributorReadiness)
    : undefined;
  const nextStep = readiness === undefined ? undefined : contributorNextStep(readiness);
  const blockers = readiness === undefined ? undefined : contributorBlockers(readiness);
  // localNodes' build-drift read rides the phm verdict's running leg — the
  // same target phm.drift compares the checkout/published release to. Each
  // node's join-time phm-<version> cap is frozen there and beats never
  // re-stamp it, so a node that joined under an older build keeps advertising
  // that build after this install moved on: phm.drift stays green while the
  // node record is stale, the gap `phm node status`'s phm=<status> and
  // `phm node self-update` already close. contributorNodeDrift attaches
  // `drift` only for a confirmed different advertised build, applied to
  // whatever localNodes resolved to — the real read or an injected seam
  // alike — so --json and the text clause see the same rows.
  const localNodesFinal = v === 'status' && localNodesEndpointChecked !== undefined && localNodesEndpointChecked !== null
    ? contributorNodeDrift(localNodesEndpointChecked, phm?.running ?? null)
    : localNodesEndpointChecked;
  // status's capsHint is the --caps value that keeps this machine's current
  // advertisement and adds the installed community CLIs — the join reply's
  // field name and meaning — computed from verdicts status already paid for:
  // the joined nodes' lanes (or, with none, the sign-in lanes a bare join
  // auto-detects), providerSignIn, ghAuth and installedClis. An
  // unreportable registry (localNodes null) leaves it absent — the
  // joined-node keep-set is unknown, never guessed — and so does an empty
  // installedClis (nothing to add). autoCapsHint then names the keep-set
  // that never depended on the registry — the auto-detected lanes plus the
  // installed CLIs — so the --caps fallback can still keep them; it emits
  // only beside an absent capsHint, the same "no safe joined-node value"
  // rule. join and leave never compute either.
  const capsHint = v === 'status'
    ? contributorCapsHint(localNodesFinal ?? null, providerSignIn, ghAuth, installedClis ?? [])
    : undefined;
  const autoCapsHint = v === 'status' && capsHint === undefined
    ? contributorAutoCapsHint(providerSignIn, ghAuth, installedClis ?? [])
    : undefined;
  // status is the contributor readiness report — a pure read of this machine's
  // probes, local registry and checkout that enrolls, joins or writes nothing —
  // so its --json reply carries readOnly like the sibling node-fleet reports.
  // leave shares this envelope but mutates (it revokes the session), so the
  // marker is status-only.
  if (json) console.log(JSON.stringify({ schemaVersion: 1, command: 'contributor', ...answer,
    ...(v === 'status' ? { readOnly: true } : {}),
    ...(localNodesFinal === undefined ? {} : { localNodes: localNodesFinal === null ? null : [...localNodesFinal] }),
    // nodePool disambiguates localNodes' null: true means this machine is
    // configured into the team node pool — its nodes live on the primary's
    // witness, so the standalone registry correctly reports none — while an
    // absent field keeps null's other meaning (the store could not be
    // read). Emitted only on the confirmed config: existsSync is definitive
    // for "no pool", so absence is a verified negative, never an unmeasured
    // one, and a failed pool-module load reports nothing rather than guess.
    ...(nodePool === true ? { nodePool: true } : {}),
    // localNodesStore names the one localNodes null that is a failed read —
    // the store's own reason — where nodePool's true already names the pool
    // case and an absent field on a healthy read needs no verdict. Emitted
    // only on the confirmed failure: a missing store reads [] and a pool
    // witness reads the known null, so the field's presence is always a real
    // broken registry, never an unmeasured one.
    ...(localNodesStore === undefined ? {} : { localNodesStore }),
    ...(installedClis === undefined ? {} : { installedClis: [...installedClis] }),
    ...(capsHint === undefined ? {} : { capsHint }),
    ...(autoCapsHint === undefined ? {} : { autoCapsHint }),
    ...(laneReply?.localLanes === undefined ? {} : { localLanes: laneReply.localLanes }),
    ...(laneReply?.localLaneInit === undefined ? {} : { localLaneInit: laneReply.localLaneInit }),
    ...(git === undefined ? {} : { git }),
    ...(gitVersion === undefined ? {} : { gitVersion }),
    ...(gitIdentity === undefined ? {} : { gitIdentity }),
    ...(gitSigning === undefined ? {} : { gitSigning }),
    ...(npm === undefined ? {} : { npm }),
    ...(pnpm === undefined ? {} : { pnpm }),
    ...(pnpmVersion === undefined ? {} : { pnpmVersion }),
    ...(npmRegistry === undefined ? {} : { npmRegistry }),
    ...(githubGit === undefined ? {} : { githubGit }),
    ...(githubApi === undefined ? {} : { githubApi }),
    ...(ghAuth === undefined ? {} : { ghAuth }),
    ...(ghScopes === undefined ? {} : { ghScopes }),
    ...(fork === undefined ? {} : { ghFork: fork }),
    ...(ghLogin === undefined ? {} : { ghLogin }),
    ...(providerSignIn === undefined ? {} : { providerSignIn }),
    ...(providerLogin === undefined ? {} : { providerLogin }),
    ...(runtime === undefined ? {} : { runtime }),
    ...(phm === undefined ? {} : { phm }),
    ...(checkout === undefined ? {} : { checkout }),
    ...(gitRepo === undefined ? {} : { gitRepo }),
    ...(tree === undefined ? {} : { tree }),
    ...(upstreamRemote === undefined ? {} : { upstreamRemote }),
    ...(forkRemote === undefined ? {} : { forkRemote }),
    ...(pushAuth === undefined ? {} : { pushAuth }),
    ...(originSync === undefined ? {} : { originSync }),
    ...(memory === undefined ? {} : { memory }),
    ...(disk === undefined ? {} : { disk }),
    // `capacity` is the compute offer — advisory like gitVersion, so it
    // rides --json beside the verdicts but never enters `readiness` or
    // gates nextStep: offering compute is optional, and a held offer must
    // not read as a code-contribution blocker. A null probe leaves the
    // field unreported, the same "check never ran" an absent verdict keeps.
    ...(capacity === undefined || capacity === null ? {} : { capacity }),
    ...(nextStep === undefined ? {} : { nextStep }),
    // `blockers` is nextStep's full ordered set — every reported verdict that
    // blocks the documented path, not only the first — so a --json consumer
    // (a contributor's agent) fixes the whole prerequisite list in one pass
    // instead of re-running status after each fix. Emitted on every status,
    // empty when nothing blocks: the same "no blocker" nextStep's null reads.
    ...(blockers === undefined ? {} : { blockers }) }));
  // Status text prints one verdict clause per line — the plan's own layout —
  // so a first-run reader scans the readiness report instead of parsing one
  // paragraph; empty clauses drop out and the pointer footer closes it.
  else if (v === 'status') {
    // omlxEndpointFix words the proven-down endpoint's remedy — the lane
    // module is already loaded by the probe above, so this import is a
    // cache hit, not a new load on the status path.
    const { omlxEndpointFix } = await import('../core/drive/nodes/local-model-caps.js');
    // The broken-store clause names the store's real path — the same
    // home-contracted spelling the fleet verbs' store failures print — so
    // a relocated $ASHLR_HOME never sends the repair at ~/.ashlr. Resolved
    // only when a store failure was reported; a home that cannot resolve
    // keeps the default spelling rather than failing the report.
    let nodesDirLabel = '~/.ashlr/nodes';
    if (localNodesStore !== undefined) {
      try { nodesDirLabel = (await import('../core/cloud/store.js')).ashlrHomePath('nodes'); }
      catch { /* keep the default spelling */ }
    }
    console.log([
    'No contributor enrollment: the public broker is not deployed (enrolled:false).',
    runtimeLine(runtime), phmLine(phm), localNodesLine(localNodesFinal ?? null), nodePoolLine(nodePool === true), localNodesStoreLine(localNodesStore, nodesDirLabel), installedClisLine(installedClis, capsHint, autoCapsHint, (localNodesFinal?.length ?? 0) > 0), localLaneLine(laneReply, omlxEndpointFix),
    gitLine(git ?? 'unknown', gitVersion), gitIdentityLine(gitIdentity ?? 'unknown'), gitSigningLine(gitSigning ?? 'unknown'),
    npmLine(npm), pnpmLine(pnpm, pnpmVersion), npmRegistryLine(npmRegistry),
    githubGitLine(githubGit), githubApiLine(githubApi), ghAuthLine(ghAuth ?? 'unknown'), ghScopesLine(ghScopes),
    forkLine(fork), providerSignInLine(providerSignIn),
    checkoutLine(checkout), gitRepoLine(gitRepo, checkout), treeLine(tree, checkout), upstreamRemoteLine(upstreamRemote),
    forkRemoteLine(forkRemote), pushAuthLine(pushAuth), originSyncLine(originSync),
    memoryLine(memory), diskLine(disk), capacityLine(capacity), blockersLine(blockers), nextStepLine(nextStep),
  ].map(clause => clause.trim()).filter(clause => clause.length > 0)
    // A pool-configured Mac's compute offer is the pool path, not the
    // standalone keep-alive join the plan-level pointer spells — that
    // command is refused here, so the footer swaps in the pool verbs the
    // refusal itself names. Every other pointer stays: the code path,
    // readiness read and plan are unchanged by pool membership.
    .concat(nodePool === true
      ? JOIN_POINTERS.map(p => (p === NODE_JOIN_POINTER ? NODE_POOL_POINTER : p))
      : JOIN_POINTERS).join('\n'));
  }
  else console.log([`Nothing to revoke: no contributor session exists and the public broker is not deployed.${leaveLocalNodesClause(localNodes ?? null)}`, ...JOIN_POINTERS].join('\n'));
  return 0;
}
