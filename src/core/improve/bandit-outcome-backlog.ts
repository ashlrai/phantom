/**
 * Bandit sampler live on the Comms lane with an outcome-less arm registry
 * → self-improvement backlog item.
 *
 * `phm comms-agent run` picks its lane through routeCommsLane
 * (src/core/comms-agent/route.ts), which calls routeTask — and when the
 * fleet config sets `router.bandit` exactly true, routeTask tries the
 * contextual Thompson sampler first (routeTaskBandit in
 * src/core/run/router.ts). A bandit decision's reason is the sampler's
 * own receipt — `bandit[<tier>/<repo>/<diffClass>] sampled
 * <provider>:<model> (merge a=.. b=.., cost s=.. r=.., score=..)` —
 * and selectCommsLane carries it, scrubbed and length-capped, into the
 * pass record's `laneReason` field. Every completed pass appends one
 * comms-agent.run.v1 record to runs.jsonl under the comms-agent
 * directory of the runs root ($ASHLR_RUNS_DIR when set, else
 * ~/.ashlr-runs — commsRunsRoot()'s own resolution in
 * src/core/comms-agent/store.ts).
 *
 * The sampler reads its posteriors from ~/.ashlr/routing/arms.json
 * through loadArmRegistry (src/core/routing/arms.ts, resolved under
 * the OS home independent of ASHLR_HOME — the same convention
 * pick-accuracy-backlog's grades journal follows). That registry is
 * write-only-in-tests today: recordOutcome is the only mutator and
 * saveArmRegistry the only writer, and neither has a production caller
 * — docs/router/censored-reward.md already records the gap ("nothing
 * records an outcome until a caller does"). Until now the journal's
 * laneReason field had no reader beyond commsStatus's last-pass
 * display and the send-outcome fold (both point-in-time or
 * different-field answers, never a trend on the sampler), and the
 * registry's only reader was the sampler itself — so a sampler that
 * kept choosing lanes while its registry stayed frozen looked like
 * ordinary quiet operation, never work.
 *
 * banditOutcomeBacklogItems carries the recurring evidence into
 * discoverBacklog: bandit-sampled passes inside the window AND an arm
 * registry that shows no recorded outcome — absent, unreadable, or
 * every stored posterior still the uninformative flat prior. A registry
 * holding even one posterior that departs from armPrior()'s
 * {merge:{alpha:1,beta:1},cost:{shape:1,rate:1}} suppresses the item:
 * recorded outcomes and persisted seed priors are indistinguishable
 * here, and either way the fold's claim no longer verifies. The deeper
 * gap the item names is honest about itself — even a wired recorder
 * needs a reward the comms lane choice does not produce (the spec is
 * merged-PR × impact / plan-allowance spent), while the fleet's real
 * outcome loop already closes through outcome-learning.ts and
 * learned-router's recommendRoute on the dispatch log.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. runs.jsonl is read once through readLedgerTail's
 *    bounded no-follow tail; arms.json is read once through
 *    readPrivateFileCapped at the producer's own 1 MiB bound after an
 *    lstat distinguishes a verified-absent file. Nothing is written
 *    and no network is touched. A missing, unreadable or non-file
 *    journal yields no items; a truncated tail still folds the
 *    retained records with the prompt stating the counts as lower
 *    bounds.
 *  - Records count only under the producer's contract — the run
 *    schema, a parseable in-window non-future completion timestamp,
 *    the lane field (string or null) and a laneReason string. A
 *    'bandit[' laneReason is the sampler's
 *    own reason prefix; no other producer emits it, and the fold
 *    never quotes the recorded text (provider and model ids are
 *    catalog names, but the reason is still producer free text at the
 *    boundary). Malformed lines are skipped, never guessed.
 *  - Recurring means recorded across passes and days: the item emits
 *    only at BANDIT_OUTCOME_MIN_PICKS bandit-sampled passes across
 *    BANDIT_OUTCOME_MIN_DAYS distinct UTC days inside the window, so
 *    one pass's pick and one bad day never queue a session.
 *  - Fleet machinery only: both evidence surfaces describe this
 *    install's routing machinery, so items emit only when the backlog
 *    target's repository name is 'phantom' — the same last-segment
 *    rule the sibling fleet-evidence sources apply.
 *  - Dedup is downstream: the item id hashes the cell identity — the
 *    severed loop is singular, not per-context — never counts,
 *    timestamps or registry contents, so a refresh re-derives the same
 *    id while the evidence holds, and a wired or retired bandit simply
 *    stops re-adding.
 */
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { parseLedgerTs } from '../metrics/loop.js';
import { readLedgerTail } from '../router/outcomes.js';
import { readPrivateFileCapped } from '../verse/preferences.js';

/** One item: the severed outcome loop is a single architectural cell, not a per-context family. */
export const BANDIT_OUTCOME_MAX_ITEMS = 1;
const BANDIT_OUTCOME_ITEM_HARD_MAX = 25;
/** Bandit-sampled passes required inside the window before the loop counts as recurring. */
export const BANDIT_OUTCOME_MIN_PICKS = 3;
/** Distinct UTC days those picks must span. */
export const BANDIT_OUTCOME_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const BANDIT_OUTCOME_WINDOW_HOURS = 168;
/** Newest-bytes bound on the run journal; same bound the comms-run fold applies. */
const BANDIT_OUTCOME_TAIL_BYTES = 1024 * 1024;
/** Journal path under the runs root: commsDir(runsDir)/runs.jsonl in the producer's own layout. */
const BANDIT_OUTCOME_JOURNAL_RELATIVE = join('comms-agent', 'runs.jsonl');
/**
 * The registry path under the OS home — armRegistryPath() resolves
 * homedir()/.ashlr/routing/arms.json independent of ASHLR_HOME, so the
 * fold mirrors that resolution rather than the runs-dir precedence.
 */
const BANDIT_OUTCOME_REGISTRY_RELATIVE = join('.ashlr', 'routing', 'arms.json');
/**
 * Must match MAX_BYTES in src/core/routing/arms.ts — the producer's own
 * read bound. Duplicated rather than imported so this fold does not pull
 * the router's config and learned-router chain into the Tier-1 authority
 * import closure; test/improve-bandit-outcome-backlog.test.ts asserts
 * the pair stays equal.
 */
export const BANDIT_OUTCOME_REGISTRY_MAX_BYTES = 1024 * 1024;
/** The producer's record schema literal (CommsRunRecord.schema in store.ts), inlined for the same reason. */
const COMMS_RUN_SCHEMA = 'comms-agent.run.v1';
/** The sampler's reason prefix — routeTaskBandit's own template opener in run/router.ts. */
const BANDIT_REASON_MARK = 'bandit[';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: bandit evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

export interface BanditOutcomeItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding comms-agent/runs.jsonl; $ASHLR_RUNS_DIR wins when set, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Journal override (default: join(runsDir, 'comms-agent', 'runs.jsonl'), the producer's own layout). */
  journalPath?: string;
  /** Registry override (default: <home>/.ashlr/routing/arms.json, armRegistryPath()'s own resolution). */
  registryPath?: string;
  /** Home for the default runs dir and registry dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default BANDIT_OUTCOME_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default BANDIT_OUTCOME_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** One validated run record: a completed pass and whether the bandit sampled its lane. */
export interface BanditOutcomePass {
  atMs: number;
  bandit: boolean;
}

/**
 * What the arm registry shows about recorded outcomes. 'recorded'
 * suppresses the item — posteriors departing from the flat prior are
 * evidence this fold cannot distinguish from a wired outcome channel
 * (or persisted seed priors), so the severed-loop claim stops
 * verifying. Every other state is consistent with "no outcome was
 * ever recorded" and emits with the state named in the prompt.
 */
export type ArmRegistryObservation =
  | { kind: 'absent' }
  | { kind: 'prior-only'; entries: number }
  | { kind: 'recorded'; entries: number; learned: number }
  | { kind: 'unreadable'; detail: string };

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** armPrior()'s uninformative posterior, inlined so this fold never imports the router chain. */
function isFlatPrior(posterior: unknown): boolean {
  if (posterior === null || typeof posterior !== 'object' || Array.isArray(posterior)) return false;
  const p = posterior as Record<string, unknown>;
  const merge = p['merge'];
  const cost = p['cost'];
  if (merge === null || typeof merge !== 'object' || Array.isArray(merge)) return false;
  if (cost === null || typeof cost !== 'object' || Array.isArray(cost)) return false;
  const m = merge as Record<string, unknown>;
  const c = cost as Record<string, unknown>;
  return m['alpha'] === 1 && m['beta'] === 1 && c['shape'] === 1 && c['rate'] === 1;
}

/** validPosterior's shape check, inlined for the same no-import reason. */
function isPosteriorShape(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  const merge = p['merge'];
  const cost = p['cost'];
  if (merge === null || typeof merge !== 'object' || Array.isArray(merge)) return false;
  if (cost === null || typeof cost !== 'object' || Array.isArray(cost)) return false;
  const m = merge as Record<string, unknown>;
  const c = cost as Record<string, unknown>;
  return positive(m['alpha']) && positive(m['beta']) && positive(c['shape']) && positive(c['rate']);
}

/**
 * Pure: validate one run-journal tail into completed passes. A record
 * counts only under the producer's contract — schema
 * 'comms-agent.run.v1', an in-window non-future completion timestamp,
 * a lane field (string or null per CommsRunRecord) and a laneReason
 * string. `bandit` marks the sampler's own reason prefix; foreign
 * schemas, malformed JSON, untimestamped and future-stamped records
 * and records without the lane fields are all skipped, never guessed.
 */
export function parseBanditOutcomePasses(text: string, cutoffMs: number, nowMs: number): BanditOutcomePass[] {
  const passes: BanditOutcomePass[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    // Cheap prefilter: every valid record names the run schema.
    if (!line.includes(COMMS_RUN_SCHEMA)) continue;
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; }
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue;
    const r = row as Record<string, unknown>;
    if (r['schema'] !== COMMS_RUN_SCHEMA) continue;
    const atMs = parseLedgerTs(r['at']);
    if (atMs === null || atMs > nowMs || atMs < cutoffMs) continue;
    const lane = r['lane'];
    const laneReason = r['laneReason'];
    if ((typeof lane !== 'string' && lane !== null) || typeof laneReason !== 'string') continue;
    passes.push({ atMs, bandit: laneReason.includes(BANDIT_REASON_MARK) });
  }
  return passes;
}

/**
 * Read the arm registry the way loadArmRegistry would see it, without
 * importing the router chain: lstat distinguishes a verified-absent
 * file, readPrivateFileCapped applies the producer's own byte bound
 * and no-follow rules, and the {v:1, arms:[[key, posterior]]} shape is
 * checked entry by entry. 'recorded' means at least one stored
 * posterior departs from the flat prior — the only state that
 * suppresses the item.
 */
export function inspectArmRegistry(path: string): ArmRegistryObservation {
  try {
    lstatSync(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { kind: 'absent' }
      : { kind: 'unreadable', detail: 'the registry path could not be inspected' };
  }
  const read = readPrivateFileCapped(path, BANDIT_OUTCOME_REGISTRY_MAX_BYTES);
  if (read === null) return { kind: 'unreadable', detail: 'the registry file could not be read' };
  if (read.truncated) return { kind: 'unreadable', detail: 'the registry exceeds the reader byte bound' };
  let raw: unknown;
  try { raw = JSON.parse(read.text); } catch { return { kind: 'unreadable', detail: 'the registry is not valid JSON' }; }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { kind: 'unreadable', detail: 'the registry is not a JSON object' };
  }
  const data = raw as Record<string, unknown>;
  if (data['v'] !== 1 || !Array.isArray(data['arms'])) {
    return { kind: 'unreadable', detail: 'the registry is not a v1 arms registry' };
  }
  let learned = 0;
  for (const entry of data['arms'] as unknown[]) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || !isPosteriorShape(entry[1])) {
      return { kind: 'unreadable', detail: 'the registry holds a malformed entry' };
    }
    if (!isFlatPrior(entry[1])) learned += 1;
  }
  const entries = (data['arms'] as unknown[]).length;
  return learned > 0
    ? { kind: 'recorded', entries, learned }
    : { kind: 'prior-only', entries };
}

function registryText(o: ArmRegistryObservation): string {
  switch (o.kind) {
    case 'absent':
      return 'the registry file does not exist — loadArmRegistry reads it as an empty map, so every arm has always drawn the uninformative prior';
    case 'prior-only':
      return `the registry holds ${o.entries} arm posterior(s), every one still the flat uninformative prior — no outcome has ever moved one`;
    case 'recorded':
      return `the registry holds ${o.entries} arm posterior(s), ${o.learned} of them departed from the flat prior`;
    case 'unreadable':
      return `the registry could not be read as a valid arm registry (${o.detail}) — a state in which no recorded outcome is visible either`;
  }
}

const NO_CHANGE = 'If the window has rolled forward, `router.bandit` is off again (the bandit[ reasons stop appearing), the registry now shows posteriors that depart from the flat prior (a recorder was wired), the severed loop was already fixed or the flag path deliberately retired, or the cause is owner-side config — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the journal's and registry's writers and their only prior readers are named so the session can reproduce the fold. */
const EVIDENCE = 'The pass evidence is runs.jsonl under the comms-agent directory of the runs root (<runsDir>/comms-agent/runs.jsonl — $ASHLR_RUNS_DIR when set, else ~/.ashlr-runs; commsRunsRoot() in src/core/comms-agent/store.ts resolves it): every completed `phm comms-agent run` appends one comms-agent.run.v1 record — {at, lane, laneReason, triage, sends, summaries?} — through appendRunRecord at the end of runCommsAgent in src/core/comms-agent/run.ts, and laneReason carries the router\'s scrubbed, length-capped reason text. A \'bandit[\' laneReason is routeTaskBandit\'s own receipt in src/core/run/router.ts: when cfg.router.bandit === true the sampler runs before the static policy and its reason records the sampled arm and the posterior it drew from. Until this feed the journal\'s only reader was readRunJournal → commsStatus\'s last-pass display — a point-in-time answer, never a trend. The registry evidence is ~/.ashlr/routing/arms.json under the OS home (armRegistryPath() in src/core/routing/arms.ts resolves homedir() independent of ASHLR_HOME): {v:1, arms:[[key, posterior]]} written only by saveArmRegistry, whose sole mutator is recordOutcome in src/core/routing/bandit.ts — and neither has a production caller; docs/router/censored-reward.md already records that the bandit store has no outcome channel. `phm comms-agent status --json` shows the same last-pass lane/laneReason the journal holds.';

/** What this repository owns on the bandit path, stated once. */
const OWNERSHIP = 'The whole path is this repository\'s own: routeTaskBandit and the bandit gate in src/core/run/router.ts, the sampler and registry contract in src/core/routing/bandit.ts and arms.ts, the lane pick in src/core/comms-agent/route.ts, the run journal in src/core/comms-agent/store.ts and run.ts, and the fleet config\'s router.bandit flag. What this repository does not own is the pinned ops-side dispatcher (contrib/mac/) and whatever host state an operator set — the flag\'s config value is evidence to read, never something a session flips as the fix.';

function seenText(firstSeen: string | null, lastSeen: string | null): string {
  if (firstSeen === null || lastSeen === null) return '';
  return firstSeen === lastSeen
    ? ` Recorded ${firstSeen}.`
    : ` Recorded ${firstSeen} through ${lastSeen}.`;
}

function boundText(lowerBound: boolean): string {
  return lowerBound ? ' The journal tail was truncated, so these counts are a lower bound.' : '';
}

function banditOutcomePrompt(stats: {
  banditPasses: number;
  totalPasses: number;
  days: number;
  firstSeen: string | null;
  lastSeen: string | null;
  lowerBound: boolean;
}, registry: ArmRegistryObservation): string {
  return [
    `Phantom's routing bandit is sampling the Comms lane but its arm registry has never recorded an outcome — ${stats.banditPasses} of ${stats.totalPasses} completed comms pass(es) inside the window carry the 'bandit[' lane reason across ${stats.days} distinct UTC day(s), while ${registryText(registry)}.`,
    '',
    `Every 'bandit[' laneReason is the sampler's own receipt: with cfg.router.bandit === true, routeTask tries the contextual Thompson sampler before the static policy, and the decision reason records the arm it sampled and the posterior it drew from. The sampler reads ~/.ashlr/routing/arms.json through loadArmRegistry — a store only saveArmRegistry writes, mutated only by recordOutcome — and in this tree neither has a production caller, so every pick draws a frozen prior: 'learning' that cannot learn.${seenText(stats.firstSeen, stats.lastSeen)}${boundText(stats.lowerBound)}`,
    '',
    EVIDENCE,
    '',
    OWNERSHIP,
    '',
    `The deeper gap is honest about itself: even a wired recorder needs a reward the comms lane choice does not produce — the bandit's spec is merged-PR × impact / plan-allowance spent, a signal this decision never sees — while the fleet's real outcome loop already closes through outcome-learning.ts folding the dispatch log into the posteriors recommendRoute in learned-router.ts reads. Find which side owns the dead end before changing anything: read the journal rows and the registry directly, check whether router.bandit is still set and whether any outcome channel has since been wired. The work this repository could own is connecting recordOutcome/saveArmRegistry to a domain that produces real merge/allowance outcomes, giving the comms pick a reward it can actually earn, or retiring the flag path so routeTask stops sampling a store that cannot learn — decide which the evidence supports. ${NO_CHANGE}`,
  ].join('\n');
}

function banditOutcomeItem(stats: {
  banditPasses: number;
  totalPasses: number;
  days: number;
  firstSeen: string | null;
  lastSeen: string | null;
  lowerBound: boolean;
}, registry: ArmRegistryObservation, repo: string): CloudBacklogItem {
  const id = `fleet-bandit-outcome-${createHash('sha256').update('bandit-outcome:comms-lane-registry').digest('hex').slice(0, 16)}`;
  const title = `Bandit samples Comms lanes (${stats.banditPasses} picks) but the arm registry never records outcomes`.slice(0, MAX_TITLE_CHARS);
  return {
    id,
    title,
    prompt: banditOutcomePrompt(stats, registry),
    area: 'bandit-routing',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog item for the bandit sampler running live on the Comms lane
 * while its arm registry shows no recorded outcome. Total: any read or
 * fold failure yields no items rather than throwing into discovery.
 */
export async function banditOutcomeBacklogItems(opts: BanditOutcomeItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit
    // dir, then a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs — an
    // empty env value is no dir at all, never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const journalPath = opts.journalPath ?? join(runsDir, BANDIT_OUTCOME_JOURNAL_RELATIVE);
    const registryPath = opts.registryPath ?? join(home, BANDIT_OUTCOME_REGISTRY_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const cutoffMs = nowMs - (opts.windowHours ?? BANDIT_OUTCOME_WINDOW_HOURS) * 3_600_000;
    const tail = await readLedgerTail(journalPath, BANDIT_OUTCOME_TAIL_BYTES);
    const passes = tail.state === 'read' ? parseBanditOutcomePasses(tail.text, cutoffMs, nowMs) : [];
    if (passes.length === 0) return [];
    const banditPasses = passes.filter((p) => p.bandit);
    if (banditPasses.length < BANDIT_OUTCOME_MIN_PICKS) return [];
    const days = new Set(banditPasses.map((p) => new Date(p.atMs).toISOString().slice(0, 10))).size;
    if (days < BANDIT_OUTCOME_MIN_DAYS) return [];
    const registry = inspectArmRegistry(registryPath);
    if (registry.kind === 'recorded') return [];
    const firstMs = Math.min(...banditPasses.map((p) => p.atMs));
    const lastMs = Math.max(...banditPasses.map((p) => p.atMs));
    const limit = Math.max(1, Math.min(opts.limit ?? BANDIT_OUTCOME_MAX_ITEMS, BANDIT_OUTCOME_ITEM_HARD_MAX));
    return [banditOutcomeItem({
      banditPasses: banditPasses.length,
      totalPasses: passes.length,
      days,
      firstSeen: new Date(firstMs).toISOString(),
      lastSeen: new Date(lastMs).toISOString(),
      lowerBound: tail.state === 'read' && tail.truncated === true,
    }, registry, repo)].slice(0, limit);
  } catch {
    return [];
  }
}
