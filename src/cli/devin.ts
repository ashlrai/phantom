/**
 * `ashlr devin` — the 3.15 Devin lane: connect a Devin (Cognition) API key,
 * launch Devin sessions that deliver a PR through the standing gates, track
 * them, and keep ACU spend inside the budget.
 *
 *   ashlr devin connect [--org org-…]      hidden prompt; key → macOS Keychain; lane on
 *   ashlr devin disconnect                 remove the key and the connection
 *   ashlr devin enable | disable           the `devin.enabled` switch
 *   ashlr devin fleet on | off             may the fleet launch Devin sessions itself
 *   ashlr devin status [--json]
 *   ashlr devin launch "<task>" [--repo owner/name] [--base branch] [--title t] [--json]
 *   ashlr devin list [--all] [--json]
 *   ashlr devin refresh [--json]
 *   ashlr devin review <pr-url|#n> [--repo owner/name] [--head sha] [--apply] [--dry-run] [--json]
 *   ashlr devin signals [--json]
 *   ashlr devin message <task-id> "<text>"
 *   ashlr devin budget [--acu N] [--spent N] [--per-session N] [--per-day N] [--reserve N]
 *                      [--pause-at PCT] [--usd-per-acu N] [--max-concurrent N] [--max-per-day N]
 *                      [--fleet-concurrent N] [--fleet-per-day N] [--json]
 *
 * In-process (src/core/devin/*), never through the Verse server, and never
 * imports devin-api.ts (that module starts the background refresher). The key
 * is only ever typed at a hidden prompt — never an argument, never an env
 * var — and goes straight to the Keychain. Output is for people; `--json`
 * prints the service's shapes. Exit codes: 0 ok, 1 error / refused, 2 usage.
 */
import {
  formatDevinAcu as acu,
  redactDevinKeys,
  type DevinBudgetUpdate,
  type DevinBudgetV1,
  type DevinBudgetView,
  type DevinLaunchRequest,
  type DevinLaunchResponse,
  type DevinRefreshResult,
  type DevinStatus,
  type DevinTaskSourceState,
  type DevinTaskState,
  type DevinTaskV1,
} from '../core/devin/types.js';
import type { DevinConnectResult, DevinMessageResult } from '../core/devin/service.js';
import type { DevinTaskInventory } from '../core/devin/store.js';
import { localWhen, readOriginRepo } from './cloud.js';
import { isTty } from './ui.js';
import { rejectUnknownOptions } from './args.js';
import type { DevinBusRequest } from '../core/fleet/bus-adapters/devin.js';
import type { DevinLandRequest, DevinLandResult } from '../core/devin/land.js';
import type { DevinReviewSignalReport } from '../core/improve/devin-review-signal-report.js';
import type { DevinAutolandRequest, DevinAutolandResult } from '../core/devin/autoland.js';

const USAGE = `ashlr devin — Devin (Cognition) sessions that deliver PRs through the standing gates

Usage:
  ashlr devin connect [--org org-…]
      Paste your Devin API key (cog_…, hidden). Verified with Devin, stored in the macOS Keychain, lane turned on.
      Create a key at app.devin.ai: Settings > Devin API (a service user with the Member role, or a personal access token).
  ashlr devin disconnect
      Remove the key from the Keychain and forget the connection.
  ashlr devin seat --email you@example.com
      Select a direct human organization member for future service-user sessions. The API key remains a service-user key.
      Devin must grant that service user ImpersonateOrgSessions; this does not prove plan allowance or credit balance.
  ashlr devin enable | disable
      Turn the Devin lane on or off (the key stays).
  ashlr devin fleet on | off
      Let the fleet launch Devin on well-scoped backlog work (default off). Also needs a standing grant
      that names Devin (\`ashlr authority draft\` includes it once this is on). On an elite model (SWE-2,
      GPT-6) under an elite-direct grant Devin PRs land on green tests; otherwise they merge only
      when two judges from different families ship them.
  ashlr devin status [--json]
  ashlr devin launch "<task>" [--repo owner/name] [--base branch] [--title "short title"] [--json]
      Start a Devin session. The repo defaults to this folder's GitHub origin; the base to its default branch.
  ashlr devin list [--all] [--json]
  ashlr devin refresh [--json]
      Read each live session's status and ACUs, and ask GitHub for its PR.
  ashlr devin review <pr-url|#n> [--repo owner/name] [--head sha] [--apply] [--dry-run] [--json]
      Plan a Devin Review (default), or request an advisory review with --apply.
  ashlr devin signals [--json]
      Aggregate the merge-autopilot's review-observation journal (review-signals.jsonl):
      per-producer and per-repo Devin review findings load, gate refusals and fetch failures.
  ashlr devin message <task-id> "<text>"
      Reply to a Devin session that is waiting for you.
  ashlr devin land --session <devin-session-id> [--repo phantom] [--base branch] [--job id] [--bundle name] [--apply] [--json]
      Land a session's attached <slug>.bundle and <slug>.pr.md through ~/.ashlr-runs/bin/publish.sh (fork-only PR),
      then turn on auto-merge unless publish.sh withheld it. Dry run by default; --apply acts. publish.sh's repos only.
  ashlr devin autoland [--apply] [--cap N] [--json]
  ashlr devin autoland pause|resume [--json]
      Land finished sessions owned by the connected key, or pause/resume resident passes.
  ashlr devin bus --inbox <file> --outbox <file> [--cwd <dir>] [--model <id>]
                  [--stall-window-ms <ms>] [--timeout-ms <ms>]
      Reply to one untrusted inbox using the local Devin CLI. Requires current native free-model admission.
      Only a successful reply replaces the outbox. This does not enroll or dispatch a fleet lane.
      Select a currently qualified free model with --model; historical SWE-2 promotion IDs do not admit execution.
  ashlr devin budget [--acu N] [--spent N] [--per-session N] [--per-day N] [--reserve N] [--pause-at PCT]
                     [--usd-per-acu N] [--max-concurrent N] [--max-per-day N]
                     [--fleet-concurrent N] [--fleet-per-day N] [--json]
      Show ACU use and limits; any flag updates them first.

Dollar figures are estimates; ACUs come from Devin's own readings.`;

// ---------------------------------------------------------------------------
// Dependencies (injectable for tests)
// ---------------------------------------------------------------------------

export interface DevinCliDeps {
  autoland?: (request: DevinAutolandRequest) => Promise<DevinAutolandResult>;
  land?: (request: DevinLandRequest) => Promise<DevinLandResult>;
  runBus?: (request: DevinBusRequest) => Promise<{ bytes: number }>;
  connect: (input: { key: string; orgId: string | null }) => Promise<DevinConnectResult>;
  disconnect: () => Promise<{ removedKey: boolean }>;
  selectHumanSeat?: (email: string) => Promise<{ email: string; selectedAt: string }>;
  setConfig: (patch: { enabled?: boolean; fleet?: boolean }) => void;
  status: () => Promise<DevinStatus>;
  launch: (req: DevinLaunchRequest) => Promise<DevinLaunchResponse>;
  listTasks: (limit?: number) => DevinTaskV1[];
  refresh: () => Promise<DevinRefreshResult>;
  taskInventory?: () => DevinTaskInventory;
  message: (taskId: string, text: string) => Promise<DevinMessageResult>;
  readBudget: () => DevinBudgetV1;
  updateBudget: (update: DevinBudgetUpdate) => DevinBudgetV1;
  budgetView: (tasks: readonly DevinTaskV1[], budget: DevinBudgetV1, now: Date, sourceState?: DevinTaskSourceState) => DevinBudgetView;
  /** Hidden terminal input (raw mode, no echo). */
  readSecret: (prompt: string) => Promise<string>;
  /** Review-signal journal aggregate; tests inject a fixture, production lazy-loads the reader. */
  reviewSignals?: () => Promise<DevinReviewSignalReport>;
  /** Host platform; the Devin key store (core/devin/secret.ts) is macOS Keychain only. */
  platform?: NodeJS.Platform;
  originRepo: (cwd: string) => string | null;
  cwd: () => string;
  now: () => Date;
  out: (line: string) => void;
  err: (line: string) => void;
}

async function defaultDeps(): Promise<DevinCliDeps> {
  const [service, store, budget, tracker] = await Promise.all([
    import('../core/devin/service.js'),
    import('../core/devin/store.js'),
    import('../core/devin/budget.js'),
    import('../core/devin/tracker.js'),
  ]);
  return {
    land: async (request) => (await import('../core/devin/land.js')).landDevinSession(request),
    autoland: async (request) => (await import('../core/devin/autoland.js')).runDevinAutoland(request),
    runBus: async (request) => (await import('../core/fleet/bus-adapters/devin.js')).runDevinBusAdapter(request),
    connect: (input) => service.connectDevin(input),
    disconnect: () => service.disconnectDevin(),
    selectHumanSeat: (email) => service.selectDevinHumanSeat(email),
    setConfig: (patch) => { service.updateDevinConfig(patch); },
    status: () => service.devinStatus(),
    launch: (req) => service.launchDevinTask(req),
    listTasks: (limit) => store.listDevinTasks(limit),
    refresh: () => tracker.refreshDevinTasks(),
    taskInventory: () => store.readDevinTaskInventory(),
    message: (taskId, text) => service.messageDevinTask(taskId, text),
    readBudget: () => store.readDevinBudget(),
    updateBudget: (update) => store.updateDevinBudget(update),
    budgetView: (tasks, b, now, sourceState) => budget.devinBudgetView(tasks, b, now, sourceState),
    readSecret: readHiddenLine,
    originRepo: readOriginRepo,
    cwd: () => process.cwd(),
    now: () => new Date(),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  };
}

/**
 * Hidden input: raw mode, nothing echoed, Ctrl-C cancels, backspace works.
 * The same technique as `ashlr authority` (cli/authority.ts realReadSecret),
 * kept separate so the Devin lane adds nothing to the authority CLI.
 */
export async function readHiddenLine(prompt: string, what = 'the Devin key'): Promise<string> {
  if (!process.stdin.isTTY || !isTty()) throw new Error(`${what} can only be entered in an interactive terminal`);
  process.stdout.write(prompt);
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding('utf8');
  try {
    return await new Promise<string>((done, fail) => {
      let value = '';
      const onData = (chunk: string): void => {
        for (const ch of chunk) {
          if (ch === '\r' || ch === '\n') {
            stdin.off('data', onData);
            process.stdout.write('\n');
            done(value);
            return;
          }
          if (ch === '\u0003') {
            stdin.off('data', onData);
            process.stdout.write('\n');
            fail(new Error('cancelled'));
            return;
          }
          if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
          else value += ch;
        }
      };
      stdin.on('data', onData);
    });
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

class UsageError extends Error {}

function takeFlag(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  if (i === -1) return false;
  args.splice(i, 1);
  return true;
}

function takeOption(args: string[], name: string): string | null {
  const i = args.indexOf(name);
  if (i === -1) return null;
  const value = args[i + 1];
  if (value === undefined || value.startsWith('--')) throw new UsageError(`${name} needs a value.`);
  args.splice(i, 2);
  return value;
}

function takeNumber(args: string[], name: string, opts: { whole?: boolean; safe?: boolean } = {}): number | null {
  const raw = takeOption(args, name);
  if (raw === null) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new UsageError(`${name} must be a number of 0 or more.`);
  if (opts.whole && !Number.isInteger(value)) throw new UsageError(`${name} must be a whole number.`);
  if (opts.safe && !Number.isSafeInteger(value)) throw new UsageError(`${name} must be a safe whole number.`);
  return value;
}

function rejectLeftovers(args: string[]): void {
  if (args.length > 0) throw new UsageError(`Unexpected ${args[0]!.startsWith('--') ? 'option' : 'argument'} ${args[0]}.`);
}

function json(deps: DevinCliDeps, value: unknown): void {
  deps.out(JSON.stringify(value, null, 2));
}

const STATE_WORDS: Readonly<Record<DevinTaskState, string>> = {
  queued: 'queued',
  launching: 'starting',
  running: 'working',
  blocked: 'waiting for you',
  'pr-open': 'PR open',
  merged: 'merged',
  closed: 'closed',
  failed: 'failed',
  expired: 'no PR',
};

/** Recent or unfinished tasks unless `all`. */
function devinTasksToList(tasks: readonly DevinTaskV1[], now: Date, all: boolean): DevinTaskV1[] {
  if (all) return [...tasks];
  const cutoff = now.getTime() - 3 * 24 * 60 * 60 * 1000;
  return tasks.filter((task) => !['merged', 'closed', 'failed', 'expired'].includes(task.state) || Date.parse(task.updatedAt) >= cutoff);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function cmdConnect(deps: DevinCliDeps, args: string[]): Promise<number> {
  const org = takeOption(args, '--org');
  rejectLeftovers(args);
  // The key is kept only in the macOS Keychain (core/devin/secret.ts). Refuse
  // before asking for a secret this machine cannot store.
  const platform = deps.platform ?? process.platform;
  if (platform !== 'darwin') {
    deps.err(`Devin connect stores the API key in the macOS Keychain, which this machine (${platform}) does not have. Connect Devin from a Mac; nothing was asked for or stored.`);
    return 1;
  }
  deps.out('Paste your Devin API key (cog_…). It is not shown, never stored in a file, and goes to the macOS Keychain.');
  let key: string;
  try {
    key = (await deps.readSecret('Devin API key: ')).trim();
  } catch (err) {
    deps.err(err instanceof Error && err.message === 'cancelled' ? 'Cancelled.' : `Could not read the key: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  if (key === '') {
    deps.err('No key entered.');
    return 1;
  }
  const result = await deps.connect({ key, orgId: org });
  deps.setConfig({ enabled: true });
  const who = result.principal === 'service_user' ? 'service user' : result.principal === 'pat_user' ? 'personal access token' : 'key';
  deps.out(`Connected to Devin as ${result.principalName ? `${result.principalName} (${who})` : `a ${who}`} in ${result.orgId}.`);
  deps.out('The Devin lane is on. Set its ACU budget with: ashlr devin budget --acu <n>');
  deps.out('Devin needs its GitHub integration installed on the repos it works on (app.devin.ai: Settings > Integrations).');
  return 0;
}

async function cmdDisconnect(deps: DevinCliDeps, args: string[]): Promise<number> {
  rejectLeftovers(args);
  const { removedKey } = await deps.disconnect();
  deps.setConfig({ enabled: false, fleet: false });
  deps.out(removedKey ? 'Disconnected: the Devin key was removed from the Keychain and the lane is off.' : 'Disconnected: no key was in the Keychain; the lane is off.');
  return 0;
}

async function cmdSeat(deps: DevinCliDeps, args: string[]): Promise<number> {
  const email = takeOption(args, '--email');
  rejectLeftovers(args);
  if (!email) throw new UsageError('Pass the direct Devin member email with --email.');
  if (!deps.selectHumanSeat) throw new Error('Devin human-seat selection is unavailable.');
  const selected = await deps.selectHumanSeat(email);
  deps.out(`Future service-user sessions will request attribution to ${selected.email}. Devin verifies the permission on create; this selection does not prove remaining plan allowance or a zero-cash boundary.`);
  return 0;
}

function cmdSwitch(deps: DevinCliDeps, enabled: boolean, args: string[]): number {
  rejectLeftovers(args);
  deps.setConfig(enabled ? { enabled: true } : { enabled: false });
  deps.out(enabled ? 'The Devin lane is on.' : 'The Devin lane is off. Running sessions keep going on Devin; nothing new starts.');
  return 0;
}

function cmdFleet(deps: DevinCliDeps, args: string[]): number {
  const value = args.shift();
  rejectLeftovers(args);
  if (value !== 'on' && value !== 'off') throw new UsageError('Say `ashlr devin fleet on` or `ashlr devin fleet off`.');
  deps.setConfig({ fleet: value === 'on' });
  deps.out(value === 'on'
    ? 'The fleet may launch Devin on well-scoped backlog work — within the ACU budget, its reserve and the fleet caps, under a standing grant that names Devin (run `ashlr authority draft` to include it). On an elite model (SWE-2, GPT-6) under an elite-direct grant its PRs land on green tests; otherwise they merge only when two judges from different families ship them.'
    : 'The fleet will not launch Devin sessions.');
  return 0;
}

function currentBudgetView(deps: DevinCliDeps, budget: DevinBudgetV1): DevinBudgetView {
  const inventory = deps.taskInventory?.();
  return deps.budgetView(inventory?.tasks ?? deps.listTasks(Number.MAX_SAFE_INTEGER), budget, deps.now(), inventory?.sourceState);
}

async function cmdStatus(deps: DevinCliDeps, args: string[]): Promise<number> {
  const asJson = takeFlag(args, '--json');
  rejectLeftovers(args);
  const status = await deps.status();
  const view = currentBudgetView(deps, deps.readBudget());
  if (asJson) {
    json(deps, { status, budget: view });
    return 0;
  }
  deps.out(`Devin: ${status.state === 'ready' ? 'ready' : status.state.replace('-', ' ')} — ${status.reason}`);
  if (status.orgId) deps.out(`  Organization: ${status.orgId}${status.principalName ? ` · ${status.principalName}` : ''} · key in the ${status.keyStore === 'keychain' ? 'macOS Keychain' : 'custody helper'}`);
  if (status.attribution) deps.out(status.attribution.kind === 'human-seat'
    ? `  Session attribution: selected human member ${status.attribution.email} (verify it on each new session; allowance and cash exposure remain unknown).`
    : status.attribution.kind === 'personal'
      ? '  Session attribution: the personal token owner.'
      : '  Session attribution: the service user. Select a human seat with `ashlr devin seat --email <address>` to use included human usage.');
  deps.out(`  ${status.chatLine}`);
  deps.out(`  ${status.fleetLine}`);
  if (view.accountingState && view.accountingState !== 'ready') {
    deps.out('  Local budget capacity is unknown: task evidence is unavailable.');
    return 0;
  }
  deps.out(`  ACUs: ${acu(view.acuUsed)} of ${acu(view.acuBudgetTotal)} accounted for · ${acu(view.acuToday)} today, used or held · ${view.running} running`);
  if (view.reportedAcuUsed !== undefined && view.unconfirmedAcuExposure !== undefined) {
    deps.out(`  ${acu(view.reportedAcuUsed)} reported usage + adjustment · ${acu(view.unconfirmedAcuExposure)} held exposure · ≈ $${view.estimatedUsdUsed} for recorded usage (estimate)`);
  } else deps.out('  Usage and reservations are not separated; recorded cost coverage is unavailable.');
  if (!view.canLaunch.ok) deps.out(`  Launches refused: ${view.canLaunch.reason}`);
  return 0;
}

async function cmdLaunch(deps: DevinCliDeps, args: string[]): Promise<number> {
  const asJson = takeFlag(args, '--json');
  const repoFlag = takeOption(args, '--repo');
  const base = takeOption(args, '--base');
  const title = takeOption(args, '--title');
  const unknown = args.find((a) => a.startsWith('--'));
  if (unknown) throw new UsageError(`Unknown option ${unknown}.`);
  const prompt = args.join(' ').trim();
  if (!prompt) throw new UsageError('Describe the task: ashlr devin launch "<task>".');
  const repo = repoFlag ?? deps.originRepo(deps.cwd());
  if (!repo) {
    deps.err('This folder has no GitHub origin. Pass --repo owner/name.');
    return 2;
  }
  const req: DevinLaunchRequest = { repo, prompt, origin: 'cli' };
  if (base !== null) req.baseBranch = base;
  if (title !== null) req.title = title;
  const result = await deps.launch(req);
  if (asJson) {
    json(deps, result);
    return result.ok ? 0 : 1;
  }
  if (!result.ok || !result.task) {
    deps.err(`Not launched: ${result.error ?? 'the Devin session could not be started.'}`);
    return 1;
  }
  const task = result.task;
  deps.out(`Launched Devin task: ${task.title}`);
  if (task.sessionUrl) deps.out(`  Open in Devin: ${task.sessionUrl}`);
  deps.out(`  It delivers a PR from branch ${task.branch} into ${task.baseBranch} on ${task.repo}; capped at ${acu(task.maxAcu)}.`);
  deps.out('  Track it with: ashlr devin list');
  return 0;
}

async function cmdLand(deps: DevinCliDeps, args: string[]): Promise<number> {
  const asJson = takeFlag(args, '--json');
  const apply = takeFlag(args, '--apply');
  const sessionId = takeOption(args, '--session');
  const repo = takeOption(args, '--repo');
  const base = takeOption(args, '--base');
  const job = takeOption(args, '--job');
  const bundle = takeOption(args, '--bundle');
  rejectLeftovers(args);
  if (!sessionId) throw new UsageError('Name the session: ashlr devin land --session <devin-session-id>.');
  if (!deps.land) throw new Error('Landing is unavailable in this build.');
  const req: DevinLandRequest = { sessionId, apply };
  if (repo !== null) req.repo = repo;
  if (base !== null) req.base = base;
  if (job !== null) req.job = job;
  if (bundle !== null) req.bundle = bundle;
  const result = await deps.land(req);
  if (asJson) {
    json(deps, JSON.parse(clean(JSON.stringify(result))));
    return result.ok ? 0 : 1;
  }
  const say = (line: string) => deps.out(clean(line));
  if (result.bundle && result.base) {
    say(`Session ${result.sessionId}: ${result.commitCount} commit${result.commitCount === 1 ? '' : 's'} in ${result.bundle.name} on top of origin/${result.base.branch} (merge-base ${result.mergeBase?.slice(0, 12)}).`);
    for (const commit of result.commits ?? []) say(`  ${commit.sha.slice(0, 12)} ${commit.subject}`);
  }
  if (result.prMd) say(`PR title: ${result.prMd.title}`);
  say(result.mode === 'dry-run' ? (result.ok ? 'Dry run. With --apply this would:' : 'Dry run.') : 'Did:');
  for (const step of result.steps) say(`  - ${step}`);
  if (result.publish) say(`publish.sh: ${result.publish.result || 'no RESULT line'}`);
  if (result.publish?.pr) say(`PR: ${result.publish.pr}`);
  if (result.autoMerge) say(`Auto-merge: ${result.autoMerge.armed ? 'on' : 'off'} (${result.autoMerge.detail})`);
  if (!result.ok) {
    deps.err(`Not landed: ${clean(result.error ?? 'the landing failed.')}`);
    return 1;
  }
  return 0;
}

async function cmdReview(deps: DevinCliDeps, args: string[]): Promise<number> {
  const asJson = takeFlag(args, '--json');
  const apply = takeFlag(args, '--apply');
  const dry = takeFlag(args, '--dry-run');
  const repo = takeOption(args, '--repo') ?? deps.originRepo(deps.cwd());
  let head = takeOption(args, '--head');
  if ((apply && dry) || args.length !== 1 || args[0]!.startsWith('--')) throw new UsageError('Expected one PR reference and valid review options.');
  const review = await import('../core/devin/pr-review.js');
  const ref = review.parseDevinPrRef(args[0]!, repo);
  if (!ref) { deps.err('invalid-pr'); return 1; }
  if (!apply) {
    json(deps, review.planDevinPrReview(ref, null));
    return 0;
  }
  if (!head) {
    const host = await import('../core/fleet/host-merge.js');
    const pr = await host.readPr(ref.repo, ref.number, host.defaultHostMergeDeps());
    if (typeof pr === 'string') { deps.err('invalid-pr'); return 1; }
    head = pr.headSha;
  }
  const result = await review.triggerDevinPrReviewOnce({ ...ref, headSha: head, origin: 'cli' });
  if (asJson) json(deps, result); else deps.out(result.ok ? 'triggered' : `${result.reason}: ${result.detail}`);
  return result.ok ? 0 : 1;
}

/** 'unknown' for a null producer/reason field — the record carried no attribution. */
const signalField = (value: string | null): string => value === null ? 'unknown' : value;

const signalProducerLabel = (p: { engine: string | null; model: string | null; family: string | null; seatId: string | null }): string =>
  [p.engine, p.model, p.family, p.seatId].map(signalField).join('/');

const SIGNAL_TEXT_GROUPS = 5;

async function cmdSignals(deps: DevinCliDeps, args: string[]): Promise<number> {
  const asJson = takeFlag(args, '--json');
  rejectLeftovers(args);
  const read = deps.reviewSignals ?? (await import('../core/improve/devin-review-signal-report.js')).readDevinReviewSignalReport;
  const report = await read();
  if (asJson) {
    json(deps, report);
    return 0;
  }
  const journal = report.journal;
  if (journal.state !== 'read' || report.totals === null) {
    deps.out(`Devin review signals: ${journal.state} — the review-observation journal could not be read.`);
    return 0;
  }
  const t = report.totals;
  const span = t.firstSeen !== null && t.lastSeen !== null
    ? t.firstSeen === t.lastSeen ? ` on ${t.firstSeen.slice(0, 10)}` : ` ${t.firstSeen.slice(0, 10)} → ${t.lastSeen.slice(0, 10)}`
    : '';
  deps.out(`Devin review signals — ${t.observations} observation(s)${span}: ${t.triggered} triggered, ${t.refused} refused.`);
  const flags: string[] = [];
  if (journal.truncated) flags.push('journal truncated — counts are a lower bound over the retained tail');
  if (journal.invalidRows > 0) flags.push(`${journal.invalidRows} off-contract line(s) skipped`);
  if (flags.length > 0) deps.out(`  ${flags.join(' · ')}`);
  deps.out(`  Findings: ${t.findingsRows} head(s) with devin-bot findings (${t.findingsTotal} items recorded) · ${t.clean} clean · ${t.findingsUnknown} findings fetch(es) failed.`);
  if (report.refusals.length > 0) {
    deps.out(`  Refusals: ${report.refusals.map((r) => `${signalField(r.reason)} ×${r.rows}`).join(', ')}`);
  }
  if (report.producers.length > 0) {
    deps.out('  Producers (findings evidence first):');
    for (const p of report.producers.slice(0, SIGNAL_TEXT_GROUPS)) {
      deps.out(`    ${signalProducerLabel(p)} — ${p.observations} obs · ${p.findingsRows} findings · ${p.findingsTotal} items · ${p.prs} PR(s)${p.findingsUnknown > 0 ? ` · ${p.findingsUnknown} fetch failed` : ''}`);
    }
    if (report.producerTotal > SIGNAL_TEXT_GROUPS) deps.out(`    … ${report.producerTotal - SIGNAL_TEXT_GROUPS} more producer(s) in --json`);
  }
  if (report.repos.length > 0) {
    deps.out('  Repos:');
    for (const r of report.repos.slice(0, SIGNAL_TEXT_GROUPS)) {
      deps.out(`    ${r.repo} — ${r.observations} obs · ${r.findingsRows} findings · ${r.findingsTotal} items · ${r.prs} PR(s)`);
    }
    if (report.repoTotal > SIGNAL_TEXT_GROUPS) deps.out(`    … ${report.repoTotal - SIGNAL_TEXT_GROUPS} more repo(s) in --json`);
  }
  return 0;
}

function cmdList(deps: DevinCliDeps, args: string[]): number {
  const asJson = takeFlag(args, '--json');
  const all = takeFlag(args, '--all');
  rejectLeftovers(args);
  const now = deps.now();
  const tasks = devinTasksToList(deps.listTasks(all ? 500 : undefined), now, all);
  if (asJson) {
    json(deps, tasks);
    return 0;
  }
  if (tasks.length === 0) {
    deps.out(all ? 'No Devin tasks yet.' : 'No Devin tasks in flight or finished in the last 3 days. Use --all for older ones.');
    return 0;
  }
  for (const task of tasks) {
    const used = task.session?.acusConsumed;
    deps.out(`${task.id}  ${STATE_WORDS[task.state].padEnd(15)} ${task.repo}  ${task.title}`);
    const bits = [localWhen(task.launchedAt ?? task.createdAt, now), typeof used === 'number' ? `${acu(used)} of ${acu(task.maxAcu)}` : `cap ${acu(task.maxAcu)}`];
    if (task.pr) bits.push(`PR #${task.pr.number} ${task.pr.url}`);
    else if (task.sessionUrl) bits.push(task.sessionUrl);
    deps.out(`    ${bits.join(' · ')}`);
    if (task.stateReason) deps.out(`    ${task.stateReason}`);
  }
  return 0;
}

async function cmdRefresh(deps: DevinCliDeps, args: string[]): Promise<number> {
  const asJson = takeFlag(args, '--json');
  rejectLeftovers(args);
  const result = await deps.refresh();
  if (asJson) json(deps, result);
  else {
    deps.out(`Checked ${result.checked} Devin task(s); ${result.updated} changed.`);
    const diagnostic = result.diagnostics;
    if (diagnostic && diagnostic.sourceState !== 'ready') deps.out('Task evidence is unavailable; skipped legacy exposure is unknown.');
    else if (diagnostic && typeof diagnostic.legacyUnboundCount === 'number' && diagnostic.legacyUnboundCount > 0 && typeof diagnostic.legacyUnboundAcu === 'number') {
      deps.out(`Skipped ${diagnostic.legacyUnboundCount} legacy launches: ${acu(diagnostic.legacyUnboundAcu)} held; original account evidence is missing.`);
    }
  }
  return 0;
}

/**
 * `message` reads no options. A dash token before a `--` separator is a typo
 * that used to be glued into the text and sent to the session.
 */
function unknownMessageOption(args: string[]): string | null {
  return rejectUnknownOptions(args, {})?.token ?? null;
}

async function cmdMessage(deps: DevinCliDeps, args: string[]): Promise<number> {
  const unknown = unknownMessageOption(args);
  if (unknown) throw new UsageError(`Unknown option ${unknown}.`);
  const separator = args.indexOf('--');
  if (separator !== -1) args.splice(separator, 1);
  const id = args.shift();
  const text = args.join(' ').trim();
  if (!id || !text) throw new UsageError('Say which task and what to tell it: ashlr devin message <task-id> "<text>".');
  const result = await deps.message(id, text);
  if (!result.ok) {
    deps.err(`Not sent: ${result.error}`);
    return 1;
  }
  deps.out('Sent. Devin picks it up in the session.');
  return 0;
}

function cmdBudget(deps: DevinCliDeps, args: string[]): number {
  const asJson = takeFlag(args, '--json');
  const update: DevinBudgetUpdate = {};
  const set = <K extends keyof DevinBudgetUpdate>(key: K, value: number | null): void => {
    if (value !== null) update[key] = value as DevinBudgetUpdate[K];
  };
  set('acuBudgetTotal', takeNumber(args, '--acu'));
  set('acuSpentAdjustment', takeNumber(args, '--spent'));
  set('maxAcuPerSession', takeNumber(args, '--per-session', { whole: true }));
  set('maxAcuPerDay', takeNumber(args, '--per-day'));
  set('reserveAcu', takeNumber(args, '--reserve'));
  const pauseAt = takeNumber(args, '--pause-at');
  if (pauseAt !== null) update.pauseAtFraction = pauseAt > 1 ? pauseAt / 100 : pauseAt;
  set('usdPerAcu', takeNumber(args, '--usd-per-acu'));
  set('maxConcurrent', takeNumber(args, '--max-concurrent', { whole: true, safe: true }));
  set('maxSessionsPerDay', takeNumber(args, '--max-per-day', { whole: true, safe: true }));
  set('fleetMaxConcurrent', takeNumber(args, '--fleet-concurrent', { whole: true, safe: true }));
  set('fleetMaxSessionsPerDay', takeNumber(args, '--fleet-per-day', { whole: true, safe: true }));
  rejectLeftovers(args);
  const budget = Object.keys(update).length > 0 ? deps.updateBudget(update) : deps.readBudget();
  const view = currentBudgetView(deps, budget);
  if (asJson) {
    json(deps, view);
    return 0;
  }
  if (view.accountingState && view.accountingState !== 'ready') {
    deps.out('Devin local budget capacity is unknown: task evidence is unavailable. Launches refused.');
    return 0;
  }
  deps.out(`Devin budget: ${acu(view.acuUsed)} of ${acu(view.acuBudgetTotal)} accounted for · ${acu(view.acuRemaining)} left before in-flight reservations${view.paused ? ' · PAUSED' : ''}`);
  deps.out(`  Today: ${acu(view.acuToday)} of ${acu(budget.maxAcuPerDay)} (used + unresolved exposure) · ${view.sessionsToday} of ${budget.maxSessionsPerDay} sessions`);
  deps.out(`  Each session capped at ${acu(budget.maxAcuPerSession)} · ${view.running} of ${budget.maxConcurrent} running · reserve ${acu(budget.reserveAcu)} kept for you · pauses at ${Math.round(budget.pauseAtFraction * 100)}%`);
  deps.out(`  Fleet: ${view.fleetRunning} of ${budget.fleetMaxConcurrent} running · ${view.fleetSessionsToday} of ${budget.fleetMaxSessionsPerDay} today · ${view.canFleetLaunch.ok ? 'fleet launches allowed' : `fleet launches refused: ${view.canFleetLaunch.reason}`}`);
  if (view.reportedAcuUsed !== undefined && view.unconfirmedAcuExposure !== undefined) {
    deps.out(`  ${acu(view.reportedAcuUsed)} reported usage + adjustment · ${acu(view.unconfirmedAcuExposure)} held exposure`);
    deps.out(`  ≈ $${view.estimatedUsdUsed} for recorded usage at $${budget.usdPerAcu}/ACU (estimate).`);
  } else deps.out('  Usage and reservations are not separated; recorded cost coverage is unavailable.');
  deps.out(`  ${view.canLaunch.ok ? 'Launches allowed.' : `Launches refused: ${view.canLaunch.reason}`}`);
  return 0;
}

async function cmdBus(deps: DevinCliDeps, args: string[]): Promise<number> {
  const inboxPath = takeOption(args, '--inbox');
  const outboxPath = takeOption(args, '--outbox');
  const cwd = takeOption(args, '--cwd') ?? deps.cwd();
  const model = takeOption(args, '--model');
  const stallWindowMs = takeNumber(args, '--stall-window-ms', { whole: true, safe: true });
  const timeoutMs = takeNumber(args, '--timeout-ms', { whole: true, safe: true });
  rejectLeftovers(args);
  if (!inboxPath || !outboxPath) throw new UsageError('Pass --inbox <file> and --outbox <file>.');
  if (stallWindowMs === 0 || timeoutMs === 0 ||
    (stallWindowMs !== null && stallWindowMs > 2_147_483_647) ||
    (timeoutMs !== null && timeoutMs > 2_147_483_647) ||
    (model !== null && !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(model))) throw new UsageError('Invalid model or timeout.');
  const request: DevinBusRequest = {
    inboxPath, outboxPath, cwd,
    ...(model !== null ? { model } : {}),
    ...(stallWindowMs !== null ? { stallWindowMs } : {}),
    ...(timeoutMs !== null ? { timeoutMs } : {}),
  };
  const run = deps.runBus ?? (await import('../core/fleet/bus-adapters/devin.js')).runDevinBusAdapter;
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const { bytes } = await run({ ...request, signal: controller.signal });
    deps.out(`Devin bus reply delivered (${bytes} bytes).`);
    return 0;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const DEP_KEYS: readonly (keyof DevinCliDeps)[] = [
  'connect', 'disconnect', 'setConfig', 'status', 'launch', 'listTasks', 'refresh', 'message',
  'readBudget', 'updateBudget', 'budgetView', 'readSecret', 'originRepo', 'cwd', 'now', 'out', 'err',
];

function isComplete(deps: Partial<DevinCliDeps>): deps is DevinCliDeps {
  return DEP_KEYS.every((key) => deps[key] !== undefined);
}

/** No absolute home paths and no key-shaped text in output. */
function clean(text: string): string {
  const home = process.env['HOME'];
  const noHome = home && home.length > 1 ? text.split(home).join('~') : text;
  return redactDevinKeys(noHome);
}

const HELP_VALUE_OPTIONS = new Set([
  '--acu', '--fleet-concurrent', '--fleet-per-day', '--max-concurrent', '--max-per-day', '--pause-at', '--per-day',
  '--per-session', '--reserve', '--spent', '--usd-per-acu', '--base', '--email', '--org', '--repo', '--title',
  '--inbox', '--outbox', '--cwd', '--model', '--stall-window-ms', '--timeout-ms',
  '--session', '--job', '--bundle', '--head',
]);

function wantsHelp(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (HELP_VALUE_OPTIONS.has(arg)) { i += 1; continue; }
    if (arg === '--help' || arg === '-h') return true;
  }
  return false;
}

export async function runDevinCli(argv: string[], injected?: Partial<DevinCliDeps>): Promise<number> {
  const args = [...argv];
  const sub = args.shift();
  const print = injected?.out ?? ((line: string) => console.log(line));
  const printErr = injected?.err ?? ((line: string) => console.error(line));
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    (sub ? print : printErr)(USAGE);
    return sub ? 0 : 2;
  }
  const known = ['connect', 'disconnect', 'seat', 'enable', 'disable', 'fleet', 'status', 'launch', 'list', 'ls', 'refresh', 'message', 'budget', 'bus', 'land', 'autoland', 'review', 'signals'];
  if (!known.includes(sub)) {
    printErr(`Unknown devin command "${sub}".\n\n${USAGE}`);
    return 2;
  }
  // `devin <verb> --help` / `-h` explains itself before any deps load: `devin
  // launch -h` took "-h" as the task and resolved the git origin to launch a
  // session. A value of a value-taking option is an operand.
  if (wantsHelp(args)) {
    print(USAGE);
    return 0;
  }
  // Before the dependencies load: a refused message must not touch any state.
  if (sub === 'message') {
    const unknown = unknownMessageOption(args);
    if (unknown) {
      printErr(`Unknown option ${unknown}.\n\n${USAGE}`);
      return 2;
    }
  }
  const deps: DevinCliDeps = injected && isComplete(injected) ? injected : { ...(await defaultDeps()), ...injected };
  try {
    switch (sub) {
      case 'review': return await cmdReview(deps, args);
      case 'signals': return await cmdSignals(deps, args);
      case 'bus': return await cmdBus(deps, args);
      case 'connect': return await cmdConnect(deps, args);
      case 'disconnect': return await cmdDisconnect(deps, args);
      case 'seat': return await cmdSeat(deps, args);
      case 'enable': return cmdSwitch(deps, true, args);
      case 'disable': return cmdSwitch(deps, false, args);
      case 'fleet': return cmdFleet(deps, args);
      case 'status': return await cmdStatus(deps, args);
      case 'launch': return await cmdLaunch(deps, args);
      case 'land': return await cmdLand(deps, args);
      case 'autoland': {
        const asJson = takeFlag(args, '--json');
        if (args[0] === 'pause' || args[0] === 'resume') {
          const paused = args.shift() === 'pause';
          rejectLeftovers(args);
          (await import('../core/devin/autoland.js')).setDevinAutolandPaused(paused);
          if (asJson) json(deps, { ok: true, paused }); else deps.out(paused ? 'Autoland paused.' : 'Autoland resumed.');
          return 0;
        }
        const apply = takeFlag(args, '--apply');
        const cap = takeOption(args, '--cap');
        rejectLeftovers(args);
        if (!deps.autoland) throw new Error('Autoland is unavailable in this build.');
        const result = await deps.autoland({ apply, ...(cap !== null ? { cap: Number(cap) } : {}) });
        if (asJson) json(deps, result);
        else for (const row of result.decisions) deps.out(clean(`${row.sessionId ?? 'Pass'}: ${row.decision} — ${row.reason}${row.commitCount !== undefined ? ` (${row.commitCount} commits)` : ''}${row.pr ? ` ${row.pr}` : ''}`));
        return result.ok ? 0 : 1;
      }
      case 'list':
      case 'ls': return cmdList(deps, args);
      case 'refresh': return await cmdRefresh(deps, args);
      case 'message': return await cmdMessage(deps, args);
      default: return cmdBudget(deps, args);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      deps.err(`${err.message}\n\n${USAGE}`);
      return 2;
    }
    deps.err(`devin ${sub} failed: ${clean(err instanceof Error ? err.message : String(err))}`);
    return 1;
  }
}
