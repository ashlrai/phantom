/** `phm node contributor [join|status|leave] [--json]`: planned public compute enrollment. Thin: core/drive/nodes/contributor.ts holds the plan; status alone reads this machine's local-registry nodes, installed agent CLIs and gh sign-in verdict. */
import { CONTRIBUTOR_PLAN_COMMAND, CONTRIBUTOR_SPEC, CONTRIBUTOR_VERBS, contributorLocalNodes, contributorPlan, contributorVerbAnswer, type ContributorLocalNode, type ContributorVerb } from '../core/drive/nodes/contributor.js';
import { installedAgentClis, type ProviderBinaryDeps } from '../core/drive/nodes/provider-binary.js';
import { probeLocalAuth } from '../core/drive/nodes/auth-probe.js';
import type { NodeAuth } from '../core/drive/nodes/state.js';

export const CONTRIBUTOR_USAGE = `Usage: phm node contributor [join|status|leave] [--json]

Planned open contributor fleet: outside machines enroll a short-lived, revocable
grant (node key, owner scope, caps, job limit, max data class) and pull
public-only jobs over outbound authenticated connections. No public broker is
deployed yet, so the surface is a plan, not a service:

  (no verb)     Print the enrollment plan: broker status, tiers, data boundary,
                custody rules, the proposed verbs and the paths that work today.
  join          Cannot enroll: the broker is not deployed (exit 1).
  status        Reports enrolled:false while no broker exists, plus this
                machine's local-registry nodes, installed agent CLIs and gh
                sign-in verdict (exit 0).
  leave         Reports left:false: there is no contributor session to revoke (exit 0).

What works today instead: code via fork pull request (docs/CONTRIBUTE-WITH-AN-AGENT.md),
this machine as a local node (docs/add-a-computer.md), the team pool by invitation
(docs/NODES.md). Spec: ${CONTRIBUTOR_SPEC}`;

const VERB_SET = new Set<string>(CONTRIBUTOR_VERBS);

function usageError(json: boolean, message: string): number {
  if (json) console.log(JSON.stringify({ schemaVersion: 1, command: 'contributor',
    error: { code: 'usage', message, fix: 'Run: phm node contributor --help' } }));
  else console.error(`${message}\n${CONTRIBUTOR_USAGE}`);
  return 2;
}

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
    'When the broker ships:',
    ...plan.steps.map((s, i) => `  ${i + 1}. ${s}`),
  ].join('\n');
}

/** The contribution paths that work today while the public broker is absent.
 *  join's refusal names them, and status/leave name them too, so whichever
 *  verb a first-time contributor tries first lands on the same real next step
 *  instead of dead-ending on "broker not deployed". */
const TODAY_PATHS = 'Contribute code via a fork pull request (docs/CONTRIBUTE-WITH-AN-AGENT.md), '
  + 'run this machine as a local node (docs/add-a-computer.md), or join the team pool by invitation (docs/NODES.md).';
const PLAN_POINTER = `The full plan: ${CONTRIBUTOR_PLAN_COMMAND}`;
const JOIN_FIX = `${TODAY_PATHS} ${PLAN_POINTER}`;

export interface ContributorDeps {
  /** Test seam for status's local-registry read: this machine's standalone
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
  /** Test seam for status's gh sign-in probe — the same exit-code-only
   *  `gh auth status` verdict `phm node join` reports as ghAuth. Default:
   *  probeLocalAuth, with a probe that cannot run degrading to 'unknown'.
   *  Status-only: join and leave never spawn it. */
  ghAuth?: () => NodeAuth;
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

/** status's real read: the node records this machine holds in the standalone
 *  registry — the compute it already contributes through the path that works
 *  today. Mirrors `phm node lanes`' registry check: a pool Mac's nodes live on
 *  the primary's witness (null — this store is not their authority), a missing
 *  nodes.json is a positive "never joined" (`[]`, and the existsSync guard
 *  keeps the probe from creating the store since every transaction writes it
 *  back), and any read failure degrades to null — unknown stays unknown. */
async function readLocalNodes(binaryDeps: ProviderBinaryDeps = {}): Promise<readonly ContributorLocalNode[] | null> {
  try {
    const [{ hasNodePool }, { DriveNodes, LocalNodesStore }, { ashlrHome },
      { canonicalPath, privateDirectory }, { join }, { existsSync },
      { unverifiedCliCaps }] = await Promise.all([
      import('./node-pool.js'), import('../core/drive/nodes/index.js'), import('../core/cloud/store.js'),
      import('../core/universe/artifacts.js'), import('node:path'), import('node:fs'),
      import('../core/drive/nodes/provider-binary.js')]);
    if (hasNodePool()) return null;
    if (!existsSync(join(ashlrHome(), 'nodes', 'nodes.json'))) return [];
    const store = new LocalNodesStore(privateDirectory(canonicalPath(join(ashlrHome(), 'nodes'))));
    const state = new DriveNodes(store).snapshot();
    // A pool witness store's nodes are remote workers, not this machine's joins.
    if (state.pool !== undefined) return null;
    return withUnverifiedCaps(contributorLocalNodes(state), binaryDeps, unverifiedCliCaps);
  } catch { return null; }
}

/** The status verb's local-registry clause: names each joined node with its
 *  owners, lanes, session state and the admission truth `phm node status`
 *  carries — a live session is not proof the router feeds the node, so a
 *  heartbeat-stale session, a measured hold, a zero advertised bound, open
 *  work in scope, a fenced gh auth or an advertised agent-CLI cap with no
 *  binary on this machine each earn their own qualifier. An unheld,
 *  unbounded node with an empty scope stays one clause. null means the
 *  registry was not reported — the clause stays silent rather than claiming
 *  "no nodes" it cannot prove. */
function localNodesLine(localNodes: readonly ContributorLocalNode[] | null): string {
  if (localNodes === null) return '';
  if (localNodes.length === 0) {
    return ' This machine has no local-registry nodes — `phm node join --owner <scope>` adds one (docs/add-a-computer.md).';
  }
  const nodes = localNodes.map(n => {
    const session = `session ${n.session} ${n.sessionLive ? (n.routingLive ? 'live' : 'live (heartbeat stale)') : 'expired'}`;
    const held = typeof n.held === 'string' ? `, held ${n.held}` : '';
    const slots = n.slots === 0 ? ', slots 0' : '';
    const open = n.openJobs > 0 ? `, ${n.openJobs} open ${n.openJobs === 1 ? 'job' : 'jobs'} in scope` : '';
    const auth = n.auth !== undefined && n.auth !== 'ok' && n.lanes.includes('gh') ? `, gh auth ${n.auth}` : '';
    // The same unverified-caps verdict node status and phm nodes print: an
    // advertised agent-CLI cap with no binary at the checked install paths
    // would otherwise read as a ready lane here too.
    const unverified = n.unverifiedCaps !== undefined && n.unverifiedCaps.length > 0
      ? `, unverified-caps=${n.unverifiedCaps.join(',')}` : '';
    return `${n.nodeId} (owner ${n.owners.join(', ') || 'none'}, lanes ${n.lanes.join(', ') || 'none'}) ${session}${held}${slots}${open}${auth}${unverified}`;
  });
  return ` This machine's local registry holds ${localNodes.length === 1 ? 'a node' : `${localNodes.length} nodes`}: ${nodes.join('; ')} — the compute path that works today; docs/add-a-computer.md has the keep-alive and rejoin.`;
}

/** status's installed-CLI clause: the community agent CLIs on this machine
 *  that `phm node join --caps` could advertise — the read-only counterpart
 *  to the join reply's installedClis, so a contributor previews what compute
 *  the machine could offer before the mutating join names it. File presence
 *  only: installed is never signed in, and each CLI still needs its own
 *  login before it can serve, so the clause says so rather than reading the
 *  list as ready lanes. An empty list adds nothing — "no community CLIs
 *  installed" is not worth a clause on every status. */
function installedClisLine(installedClis: readonly string[] | undefined): string {
  if (installedClis === undefined || installedClis.length === 0) return '';
  return ` Agent CLIs installed on this machine that \`phm node join --caps\` could advertise: ${installedClis.join(', ')} — installed is not signed in; each CLI still needs its own login.`;
}

/** status's gh clause: the GitHub CLI sign-in every "works today" code path
 *  shares — `gh repo fork`, `gh pr create` and the supply scan's authenticated
 *  fallback all need it, and `gh auth login` is the one-time setup
 *  CONTRIBUTING names. The verdict is probeLocalAuth's, the same
 *  ok/missing/unknown a join reports as ghAuth: 'missing' means gh ran and
 *  reported no login, 'unknown' means the check itself could not complete —
 *  gh absent or the probe failed — never a verdict either way. */
function ghAuthLine(ghAuth: NodeAuth): string {
  if (ghAuth === 'ok') return ' GitHub CLI (gh) is signed in on this machine — the fork pull-request path\'s GitHub setup is done.';
  if (ghAuth === 'missing') return ' GitHub CLI (gh) is installed but not signed in — run `gh auth login` once on this machine to unlock `gh pr create` and the supply scan\'s authenticated reads.';
  return ' GitHub CLI (gh) could not be checked — install it if it is missing and run `gh auth login`; the fork pull-request path and the supply scan\'s authenticated fallback need it.';
}

export async function cmdNodeContributor(args: string[], deps: ContributorDeps = {}): Promise<number> {
  // Help never acts; cmdNode's dispatcher-level --help normally answers first.
  if (args.includes('--help') || args.includes('-h')) { console.log(CONTRIBUTOR_USAGE); return 0; }
  const json = args.includes('--json');
  const rest = args.filter(a => a !== '--json');
  const verb = rest.length === 1 ? rest[0]! : undefined;
  const bad = args.filter(a => a === '--json').length > 1 || rest.length > 1 ||
    rest.some(a => a.startsWith('-')) || (verb !== undefined && !VERB_SET.has(verb));
  if (bad) return usageError(json, `Invalid contributor arguments${verb !== undefined && !VERB_SET.has(verb) ? `: unknown verb '${verb}'` : ''}.`);
  if (verb === undefined) {
    if (json) console.log(JSON.stringify({ command: 'contributor', ...contributorPlan() }));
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
  // status alone reports this machine's local-registry nodes and installed
  // agent CLIs: join and leave are about the public session, which does not
  // exist — but "what compute does this machine already contribute, and what
  // could it offer" is exactly what status answers, and the standalone
  // registry plus the local CLI presence probe are the only contribution
  // signals deployed today. localNodes is always present on status: an array
  // (possibly empty — a positive read) or null when the registry could not
  // be reported. installedClis is the community-CLI caps --caps could
  // advertise, always an array (possibly empty) since the file-presence
  // probe cannot fail — a miss is "not installed", never "unknown".
  const localNodes = v === 'status' ? await (deps.localNodes ?? (() => readLocalNodes(deps.cliBinaryDeps ?? {})))() : undefined;
  const installedClis = v === 'status'
    ? (deps.installedClis ?? (() => installedAgentClis(deps.cliBinaryDeps ?? {})))()
    : undefined;
  // status alone also pays the gh sign-in probe a join reports as ghAuth: the
  // fork pull-request path — the contribution route that needs no Phantom
  // install at all — dies at `gh pr create` without it, and the supply scan's
  // authenticated fallback shares the sign-in. A probe that cannot run
  // degrades to 'unknown', never a crash: status reports, it does not gate.
  // join and leave never spawn it.
  const ghAuth = v === 'status'
    ? (deps.ghAuth ?? (() => { try { return probeLocalAuth(); } catch { return 'unknown' as NodeAuth; } }))()
    : undefined;
  if (json) console.log(JSON.stringify({ schemaVersion: 1, command: 'contributor', ...answer,
    ...(localNodes === undefined ? {} : { localNodes: localNodes === null ? null : [...localNodes] }),
    ...(installedClis === undefined ? {} : { installedClis: [...installedClis] }),
    ...(ghAuth === undefined ? {} : { ghAuth }) }));
  else if (v === 'status') console.log(`No contributor enrollment: the public broker is not deployed (enrolled:false).${localNodesLine(localNodes ?? null)}${installedClisLine(installedClis)}${ghAuthLine(ghAuth ?? 'unknown')} ${JOIN_FIX}`);
  else console.log(`Nothing to revoke: no contributor session exists and the public broker is not deployed. ${JOIN_FIX}`);
  return 0;
}
