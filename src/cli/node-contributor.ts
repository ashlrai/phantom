/** `phm node contributor [join|status|leave] [--json]`: planned public compute enrollment. Thin: core/drive/nodes/contributor.ts holds the plan; status and leave read this machine's local-registry nodes. */
import { CONTRIBUTOR_PLAN_COMMAND, CONTRIBUTOR_SPEC, CONTRIBUTOR_VERBS, contributorLocalNodes, contributorPlan, contributorVerbAnswer, type ContributorLocalNode, type ContributorVerb } from '../core/drive/nodes/contributor.js';

export const CONTRIBUTOR_USAGE = `Usage: phm node contributor [join|status|leave] [--json]

Planned open contributor fleet: outside machines enroll a short-lived, revocable
grant (node key, owner scope, caps, job limit, max data class) and pull
public-only jobs over outbound authenticated connections. No public broker is
deployed yet, so the surface is a plan, not a service:

  (no verb)     Print the enrollment plan: broker status, tiers, data boundary,
                custody rules, the proposed verbs and the paths that work today.
  join          Cannot enroll: the broker is not deployed (exit 1).
  status        Reports enrolled:false while no broker exists (exit 0).
  leave         Reports left:false: there is no contributor session to revoke, and
                names this machine's local-registry nodes it does not touch (exit 0).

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
  /** Test seam for status and leave's local-registry read: this machine's standalone
   *  node records, or null when the registry does not report them — a
   *  pool-configured Mac keeps its nodes on the primary's witness, and an
   *  unreadable store is unknown, never an empty list. */
  localNodes?: () => Promise<readonly ContributorLocalNode[] | null>;
}

/** status and leave's real read: the node records this machine holds in the standalone
 *  registry — the compute it already contributes through the path that works
 *  today. Mirrors `phm node lanes`' registry check: a pool Mac's nodes live on
 *  the primary's witness (null — this store is not their authority), a missing
 *  nodes.json is a positive "never joined" (`[]`, and the existsSync guard
 *  keeps the probe from creating the store since every transaction writes it
 *  back), and any read failure degrades to null — unknown stays unknown. */
async function readLocalNodes(): Promise<readonly ContributorLocalNode[] | null> {
  try {
    const [{ hasNodePool }, { DriveNodes, LocalNodesStore }, { ashlrHome },
      { canonicalPath, privateDirectory }, { join }, { existsSync }] = await Promise.all([
      import('./node-pool.js'), import('../core/drive/nodes/index.js'), import('../core/cloud/store.js'),
      import('../core/universe/artifacts.js'), import('node:path'), import('node:fs')]);
    if (hasNodePool()) return null;
    if (!existsSync(join(ashlrHome(), 'nodes', 'nodes.json'))) return [];
    const store = new LocalNodesStore(privateDirectory(canonicalPath(join(ashlrHome(), 'nodes'))));
    const state = new DriveNodes(store).snapshot();
    // A pool witness store's nodes are remote workers, not this machine's joins.
    if (state.pool !== undefined) return null;
    return contributorLocalNodes(state);
  } catch { return null; }
}

/** The status verb's local-registry clause: names each joined node with its
 *  owners, lanes, session state and the admission truth `phm node status`
 *  carries — a live session is not proof the router feeds the node, so a
 *  heartbeat-stale session, a measured hold, a zero advertised bound, open
 *  work in scope or a fenced gh auth each earn their own qualifier. A node
 *  advertising no work lanes says what that means — the same verdict join's
 *  reply gives — so "lanes none" never reads as a broken node. An unheld,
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
    const lanes = n.lanes.length === 0 ? 'none — only jobs with no --requires can route to it' : n.lanes.join(', ');
    return `${n.nodeId} (owner ${n.owners.join(', ') || 'none'}, lanes ${lanes}) ${session}${held}${slots}${open}${auth}`;
  });
  return ` This machine's local registry holds ${localNodes.length === 1 ? 'a node' : `${localNodes.length} nodes`}: ${nodes.join('; ')} — the compute path that works today; docs/add-a-computer.md has the keep-alive and rejoin.`;
}

/** leave's local-registry clause: "stop contributing" is the question leave
 *  answers, and a bare "nothing to revoke" would leave a still-live local
 *  node unmentioned — the contributor fleet and the standalone registry are
 *  separate enrollments, so the clause names the nodes this command does not
 *  touch and the `phm node leave` that retires them. Unlike status it speaks
 *  only when nodes exist: an empty or unreported registry adds nothing to a
 *  leave answer. A single node gets its exact retire command; several get
 *  the flag form since each record's session number differs. */
function leaveLocalNodesClause(localNodes: readonly ContributorLocalNode[] | null): string {
  if (localNodes === null || localNodes.length === 0) return '';
  const nodes = localNodes.map(n => `${n.nodeId} (session ${n.session} ${n.sessionLive ? 'live' : 'expired'})`);
  const retire = localNodes.length === 1
    ? `retire it with \`phm node leave --node ${localNodes[0]!.nodeId} --session ${localNodes[0]!.session}\``
    : 'retire one with `phm node leave --node <id> --session <n>`';
  return ` This machine's local registry still holds ${localNodes.length === 1 ? 'a node' : `${localNodes.length} nodes`} this leave does not touch: ${nodes.join('; ')} — ${retire} (docs/add-a-computer.md).`;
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
  // status and leave report this machine's local-registry nodes: join is
  // about the public session, which does not exist — but "what compute does
  // this machine already contribute" is what status answers, and leave's
  // "stop contributing" answer is incomplete while a live local node goes
  // unmentioned. The standalone registry is the only contribution path
  // deployed today. The field is always present on both verbs: an array
  // (possibly empty — a positive read) or null when the registry could not
  // be reported.
  const localNodes = v === 'status' || v === 'leave' ? await (deps.localNodes ?? readLocalNodes)() : undefined;
  if (json) console.log(JSON.stringify({ schemaVersion: 1, command: 'contributor', ...answer,
    ...(localNodes === undefined ? {} : { localNodes: localNodes === null ? null : [...localNodes] }) }));
  else if (v === 'status') console.log(`No contributor enrollment: the public broker is not deployed (enrolled:false).${localNodesLine(localNodes ?? null)} ${JOIN_FIX}`);
  else console.log(`Nothing to revoke: no contributor session exists and the public broker is not deployed.${leaveLocalNodesClause(localNodes ?? null)} ${JOIN_FIX}`);
  return 0;
}
