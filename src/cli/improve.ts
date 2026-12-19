/**
 * `phm improve` — self-improvement loop.
 *   propose  [--team t] [--open-pr --repo <dir>] [--json]   evidence-backed proposals, ranked by realized leverage; draft PRs
 *   register <proposal.json>                                 record a proposal's hypothesis and deterministic metric
 *   measure  <id> --repo <dir> [--repeat N]                  measure the metric at the PR's exact merge base and head
 *   outcomes [--json]                                        measured outcomes, proposer comparison vs the deterministic baseline, delivery cost joined onto backlog pick-order evidence, opened proposal PRs' journaled GitHub states
 *   sync-backlog                                             register cloud backlog PRs whose item declares a metric and record checkout-free merge/revert observations
 *   observe  --repo <dir>                                    record merges of registered PRs and reverts that undo them
 *   discover [--repo owner/name] [--dry-run] [--json]        add backlog items from member issues, a red default branch and proposals
 *   promote  <id> --repo <dir> [--queue-merge] [--json]      evaluate the promotion gate; --queue-merge queues auto-merge when admitted
 *   lessons  [--json]                                        lessons trial: cloud runs with lessons vs the holdout without them
 *   knowledge [--json] [--limit <1-200>]                     read-only report of the learned-knowledge store: notes, injection hits, trajectory outcomes, holdout trial
 *   nightly  [--json] [--limit <1-200>]                      read-only report of the nightly self-improvement state
 *   learning [--json] [--limit <1-200>]                      read-only harness learning-state report (the /api/verse/learning projection)
 *   experiment <verb> [args] [--json]                        runtime-policy experiment journal (improve.experiment.v1)
 *   proposal-prs [--repo <dir>] [--limit <n>] [--json]       opened proposal PRs' live states and per-kind tallies
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { appendProposalPr, gatherProposals, latestProposalPrs, openProposalPr, proposalPrState, readProposalPrs, renderProposal } from '../core/improve/loop.js';
import type { ProposalKindCost } from '../core/improve/proposal-cost.js';
import type { ExperimentObserveReport } from '../core/improve/experiment-observe.js';
import { formatExperimentArmReview } from '../core/router/experiment-arms.js';
import { defaultStewardPolicy, runSteward } from '../core/steward/disk.js';
import { rejectUnknownOptions } from './args.js';
import { cliErrorMessage, reportCliError } from './errors.js';
import type { NightlyReport } from '../core/learn/retro/store.js';

const USAGE = `Usage:
  phm improve propose [--team <id>] [--open-pr --repo <dir>] [--json]
  phm improve register <proposal.json>
  phm improve measure <id> --repo <dir> [--repeat <1-5>]
  phm improve outcomes [--json]
  phm improve sync-backlog
  phm improve discover [--repo <owner/name>] [--dry-run] [--json]
  phm improve observe --repo <dir>
  phm improve promote <id> --repo <dir> [--queue-merge] [--json]
  phm improve lessons [--json]
  phm improve knowledge [--json] [--limit <1-200>]
  phm improve nightly [--json] [--limit <1-200>]
  phm improve learning [--json] [--limit <1-200>]
  phm improve experiment <status|plan|register|advance|activate|assign|observe|stamp|apply|policy|report> [args] [--json]
  phm improve proposal-prs [--repo <dir>] [--limit <n>] [--json]`;

export async function cmdImprove(argv: string[]): Promise<number> {
  const args = [...argv];
  const val = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  // --help / -h print usage on stdout and exit 0 without running the verb.
  // README points at `phm improve propose`; its `--help` used to exit 2.
  if (args.includes('--help') || args.includes('-h')) {
    const usage = { experiment: EXPERIMENT_USAGE, knowledge: KNOWLEDGE_USAGE, nightly: NIGHTLY_USAGE, learning: LEARNING_USAGE }[args[0] ?? ''];
    console.log(usage ?? USAGE);
    return 0;
  }
  switch (args[0]) {
    case 'propose': return propose(args, val);
    case 'register': return register(args[1]);
    case 'measure': return measure(args[1], val('--repo'), val('--repeat'));
    case 'outcomes': return outcomes(args.includes('--json'));
    case 'sync-backlog': return syncBacklog();
    case 'observe': return observe(val('--repo'));
    case 'discover': return discover(val('--repo'), args.includes('--dry-run'), args.includes('--json'));
    case 'promote': return promote(args[1], val('--repo'), !args.includes('--queue-merge'), args.includes('--json'));
    case 'lessons': return lessons(args.includes('--json'));
    case 'knowledge': return knowledge(args.slice(1));
    case 'nightly': return nightly(args.slice(1));
    case 'learning': return learning(args.slice(1));
    case 'experiment': return experiment(args.slice(1));
    case 'proposal-prs': return proposalPrs(args, val);
    default: console.error(USAGE); return 2;
  }
}

async function propose(args: string[], val: (n: string) => string | undefined): Promise<number> {
  // Refuse an option propose does not read before the steward runs: a typo like
  // `--open-p` used to fall through to a normal proposal run.
  const bad = rejectUnknownOptions(args.slice(1), { flags: ['--json', '--open-pr', '--auto-merge'], values: ['--team', '--repo'] });
  if (bad) {
    if (args.includes('--json') && args.includes('--open-pr')) console.log(JSON.stringify({ opened: [], error: bad.message }, null, 2));
    else { console.error(bad.message); console.error(USAGE); }
    return 2;
  }
  if (args.includes('--auto-merge')) { console.error('Draft proposals cannot request auto-merge. Promotion is `phm improve promote`, gated by green checks and a measured metric improvement.'); return 2; }
  const gathered = gatherProposals(val('--team') ?? 'default', runSteward(defaultStewardPolicy()));
  const { readLedger, scoreOutcomes, rankByLeverage } = await import('../core/improve/outcomes.js');
  const proposals = rankByLeverage(gathered, scoreOutcomes(readLedger().records));
  // The opened-PR journal is the only durable record of which proposals
  // already carry a draft PR: it annotates the listing and lets --open-pr
  // skip proposals whose recorded PR GitHub still reports open or merged.
  const recordedPrs = latestProposalPrs(readProposalPrs());
  if (!args.includes('--open-pr')) {
    if (args.includes('--json')) console.log(JSON.stringify(proposals.map((p) => {
      const pr = recordedPrs.get(p.id);
      return pr ? { ...p, openedPr: pr.url } : p;
    }), null, 2));
    else console.log(proposals.length ? proposals.map((p) => {
      const rendered = renderProposal(p, { includeLocal: true });
      const pr = recordedPrs.get(p.id);
      return pr ? `${rendered}\n\nDraft PR already opened: ${pr.url}` : rendered;
    }).join('\n---\n') : 'No proposals: no qualifying evidence yet.');
    return 0;
  }
  // --json with --open-pr: stdout carries one JSON object, never bare PR lines or human errors.
  const json = args.includes('--json');
  const repo = val('--repo');
  if (!repo) {
    if (json) console.log(JSON.stringify({ opened: [], skipped: [], error: '--open-pr needs --repo <checkout>' }, null, 2));
    else console.error('--open-pr needs --repo <checkout>');
    return 2;
  }
  const opened: Array<{ id: string; pr: string }> = [];
  const skipped: Array<{ id: string; pr: string; state: string }> = [];
  for (const p of proposals) {
    const prior = recordedPrs.get(p.id);
    if (prior) {
      const state = proposalPrState(prior.url, repo);
      if (state === 'open' || state === 'merged') {
        skipped.push({ id: p.id, pr: prior.url, state });
        if (!json) console.log(`skip ${p.id}: recorded PR ${prior.url} is ${state}`);
        continue;
      }
    }
    try {
      const pr = openProposalPr(p, repo);
      appendProposalPr({ proposalId: p.id, url: pr, title: p.title, kind: p.kind ?? null });
      if (json) opened.push({ id: p.id, pr });
      else console.log(pr);
    } catch (err) {
      const error = `${p.id}: ${cliErrorMessage(err)}`;
      if (json) console.log(JSON.stringify({ opened, skipped, error }, null, 2));
      else reportCliError(
        `Could not open a PR for proposal ${p.id} (${cliErrorMessage(err)}). ` +
        `Check \`gh auth status\` and that ${repo} is a checkout of the right repository, then retry.`,
        err,
      );
      return 1;
    }
  }
  if (json) console.log(JSON.stringify({ opened, skipped }, null, 2));
  return 0;
}

async function register(file: string | undefined): Promise<number> {
  if (!file) { console.error('Usage: phm improve register <proposal.json>'); return 2; }
  const { appendLedger, kindOf, readLedger } = await import('../core/improve/outcomes.js');
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const title = String(raw.title ?? '');
    const proposalId = typeof raw.id === 'string' ? raw.id : createHash('sha256').update(title).digest('hex').slice(0, 10);
    const registered = { type: 'registered' as const, proposalId, title,
      proposalKind: kindOf(String(raw.kind ?? '')), source: raw.source as never,
      metric: raw.metric as never, predictedDelta: raw.predictedDelta === undefined ? null : Number(raw.predictedDelta) };
    const pr = raw.pr as { repository?: unknown; number?: unknown } | undefined;
    const prEvent = pr === undefined ? null : { type: 'pr' as const, proposalId, repository: String(pr.repository), number: Number(pr.number) };
    // The outcome ledger's producer contract — the same one recordProposal
    // (improve/api.ts) and backlog-sync apply: kinds normalize through
    // kindOf, so a display label like 'CI Fix' groups as 'ci-fix' in
    // leverage ranking instead of dying on the ledger's NAME check, and
    // content the ledger already carries appends nothing. scoreOutcomes'
    // last-wins fold made identical re-registration pure noise; a changed
    // file still appends, so a corrected metric or a new PR updates the
    // proposal exactly as before.
    const mine = readLedger().records.filter((r) => r.proposalId === proposalId);
    const lastReg = mine.filter((r) => r.type === 'registered').at(-1);
    const unchanged = lastReg?.type === 'registered' && isDeepStrictEqual(
      { title: lastReg.title, proposalKind: lastReg.proposalKind, source: lastReg.source, metric: lastReg.metric, predictedDelta: lastReg.predictedDelta },
      { title: registered.title, proposalKind: registered.proposalKind, source: registered.source, metric: registered.metric, predictedDelta: registered.predictedDelta });
    if (!unchanged) appendLedger(registered);
    if (prEvent && !mine.some((r) => r.type === 'pr' && r.repository === prEvent.repository && r.number === prEvent.number)) appendLedger(prEvent);
    console.log(`ok registered ${proposalId}`);
    return 0;
  } catch (err) {
    reportCliError(
      `Could not register the proposal (${cliErrorMessage(err)}). ` +
      `Check ${file} is readable proposal JSON, then retry.`,
      err,
    );
    return 1;
  }
}

async function outcomeFor(id: string | undefined) {
  const { readLedger, scoreOutcomes } = await import('../core/improve/outcomes.js');
  const read = readLedger();
  return { read, outcome: scoreOutcomes(read.records).find((o) => o.proposalId === id) };
}

async function measure(id: string | undefined, repo: string | undefined, repeatArg: string | undefined): Promise<number> {
  const repeat = repeatArg === undefined ? 2 : Number(repeatArg);
  if (!id || !repo || !Number.isInteger(repeat) || repeat < 1 || repeat > 5) { console.error('Usage: phm improve measure <id> --repo <dir> [--repeat <1-5>]'); return 2; }
  const { read, outcome } = await outcomeFor(id);
  if (!read.intact) { console.error(`! outcome ledger is not intact: ${read.reasons.join(', ')}`); return 1; }
  if (!outcome?.pr) { console.error('! register the proposal with its PR first (phm improve register)'); return 1; }
  const { appendLedger } = await import('../core/improve/outcomes.js');
  const { measureAt, standingMetricConfinement } = await import('../core/improve/measure.js');
  const { readPr, defaultBranchOf, assertOriginIs, prMergeBase } = await import('../core/improve/promote.js');
  try {
    assertOriginIs(outcome.pr.repository, repo);
    const pr = readPr(outcome.pr.repository, outcome.pr.number, repo);
    const base = prMergeBase(repo, pr, defaultBranchOf(outcome.pr.repository, repo));
    for (const [phase, sha] of [['base', base], ['head', pr.headRefOid]] as const) {
      for (let i = 0; i < repeat; i++) {
        const m = await measureAt(repo, sha, outcome.metric, undefined, standingMetricConfinement);
        appendLedger({ type: 'measured', proposalId: id, phase, sha, value: m.value, reason: m.reason });
        console.log(`-> ${phase} ${sha.slice(0, 12)} ${outcome.metric.name} = ${m.value ?? `unknown (${m.reason})`}`);
        if (m.value === null) break;
      }
    }
  } catch (err) {
    reportCliError(
      `Could not measure proposal ${id} (${cliErrorMessage(err)}). ` +
      `Check \`gh auth status\` and the checkout at ${repo}, then retry.`,
      err,
    );
    return 1;
  }
  const after = await outcomeFor(id);
  console.log(`ok ${after.outcome?.status ?? 'unknown'}${after.outcome?.effect != null ? ` (effect ${after.outcome.effect})` : ''}`);
  return 0;
}

async function syncBacklog(): Promise<number> {
  try {
    const { syncCloudBacklogOutcomes } = await import('../core/improve/backlog-sync.js');
    const res = syncCloudBacklogOutcomes();
    if (!res.intact) { console.error(`! outcome ledger is not intact: ${res.reasons.join(', ')}`); return 1; }
    if (res.reason === 'append-failed') { console.error('! could not append to the outcome ledger'); return 1; }
    if (res.reason === 'source-unavailable') { console.error('! could not read the cloud task store, backlog or outcome ledger'); return 1; }
    const { syncCloudOutcomeObservations } = await import('../core/improve/observe-sync.js');
    const obs = syncCloudOutcomeObservations();
    if (!obs.intact) { console.error(`! outcome ledger is not intact: ${obs.reasons.join(', ')}`); return 1; }
    if (obs.reason === 'append-failed') { console.error('! could not append to the outcome ledger'); return 1; }
    if (obs.reason === 'source-unavailable') { console.error('! could not read the cloud task store or outcome ledger'); return 1; }
    console.log(res.registered ? `ok registered ${res.registered} cloud backlog PR(s); measure them with phm improve measure <id> --repo <dir>` : 'No new cloud backlog PRs with a declared metric.');
    if (obs.appended > 0) console.log(`ok recorded ${obs.appended} post-merge observation(s) (${obs.merged} merged, ${obs.reverted} reverted, ${obs.brokeMaster} broke-master)`);
    return 0;
  } catch (err) {
    reportCliError(
      `Could not sync the outcomes backlog (${cliErrorMessage(err)}). ` +
      'Check the cloud task store and outcome ledger with `phm doctor`, then retry.',
      err,
    );
    return 1;
  }
}

async function observe(repo: string | undefined): Promise<number> {
  if (!repo) { console.error('Usage: phm improve observe --repo <dir>'); return 2; }
  const { appendLedger, readLedger, scoreOutcomes } = await import('../core/improve/outcomes.js');
  const { observeCloudReverts, observeOutcomes } = await import('../core/improve/observe.js');
  const { defaultBranchOf, assertOriginIs } = await import('../core/improve/promote.js');
  const read = readLedger();
  if (!read.intact) { console.error(`! outcome ledger is not intact: ${read.reasons.join(', ')}`); return 1; }
  try {
    // Only registered PRs and cloud tasks whose PR lives in this checkout's origin repository.
    const { listCloudTasks, readCloudTask, writeCloudTask } = await import('../core/cloud/store.js');
    const all = scoreOutcomes(read.records).filter((o) => o.pr);
    const tasks = listCloudTasks(Number.MAX_SAFE_INTEGER);
    const candidates = [...new Set([...all.map((o) => o.pr!.repository), ...tasks.filter((t) => t.state === 'merged').map((t) => t.repo)])];
    const repository = candidates.find((r) => { try { assertOriginIs(r, repo); return true; } catch { return false; } });
    if (!repository) { console.log('No registered PRs or merged cloud tasks belong to this checkout\'s origin.'); return 0; }
    const branch = defaultBranchOf(repository, repo);
    const mine = all.filter((o) => o.pr!.repository.toLowerCase() === repository.toLowerCase());
    const res = observeOutcomes(mine, repo, branch);
    for (const e of res.events) appendLedger(e);
    for (const e of res.errors) console.log(`warn ${e}`);
    const reverts = res.events.filter((e) => e.type === 'observed' && e.observation === 'reverted').length;
    console.log(`ok ${res.events.length - reverts} merge(s) and ${reverts} revert(s) recorded`);
    const cloud = observeCloudReverts(tasks, repository, repo, branch);
    let written = 0;
    for (const c of cloud.changes) {
      const t = readCloudTask(c.taskId);
      if (!t?.outcome) continue;
      writeCloudTask({ ...t, outcome: { ...t.outcome, revertedBy: c.revertedBy } });
      written += 1;
    }
    for (const e of cloud.errors) console.log(`warn ${e}`);
    const cloudReverts = cloud.changes.filter((c) => c.revertedBy).length;
    console.log(`ok ${cloudReverts} cloud task revert(s) and ${written - cloudReverts} re-land(s) recorded`);
    return 0;
  } catch (err) {
    reportCliError(
      `Could not observe outcomes in ${repo} (${cliErrorMessage(err)}). ` +
      `Check \`gh auth status\` and that ${repo} is a clean checkout, then retry.`,
      err,
    );
    return 1;
  }
}

async function discover(repoArg: string | undefined, dryRun: boolean, json: boolean): Promise<number> {
  const { discoverBacklog } = await import('../core/improve/discover.js');
  const { appendUserBacklogItems, validBacklogItem } = await import('../core/cloud/backlog.js');
  const { readCloudBudget, CLOUD_REPO_PATTERN } = await import('../core/cloud/store.js');
  const repo = repoArg ?? readCloudBudget().selfImprove.repo;
  if (!CLOUD_REPO_PATTERN.test(repo)) { console.error('--repo must be owner/name'); return 2; }
  const res = await discoverBacklog(repo, { proposals: gatherProposals('default', runSteward(defaultStewardPolicy())) });
  const items = res.items.filter((i) => validBacklogItem(i) !== null);
  const added = dryRun ? 0 : appendUserBacklogItems(items);
  if (json) console.log(JSON.stringify({ repo, dryRun, found: items.length, added, items, errors: res.errors }, null, 2));
  else {
    for (const i of items) console.log(`${i.id.padEnd(28)} p${i.priority} ${i.area.padEnd(12)} ${i.title}`);
    for (const e of res.errors) console.log(`warn ${e}`);
    console.log(dryRun ? `-> ${items.length} item(s) found; dry run, nothing added` : `ok ${added} new backlog item(s) added (${items.length} found)`);
  }
  return res.errors.length && !items.length ? 1 : 0;
}

async function outcomes(json: boolean): Promise<number> {
  const { readLedger, scoreOutcomes, summarizeBySource, kindLeverage } = await import('../core/improve/outcomes.js');
  const { proposalDeliveryCosts, summarizeProposalCosts, joinKindCosts } = await import('../core/improve/proposal-cost.js');
  const { backlogAreaOutcomes, kindPickOrder } = await import('../core/improve/area-outcomes.js');
  const { BUILTIN_IMPROVEMENT_BACKLOG } = await import('../core/cloud/improvement-backlog.js');
  const { readUserBacklogItems } = await import('../core/cloud/backlog.js');
  const read = readLedger();
  const scored = scoreOutcomes(read.records);
  const sources = summarizeBySource(scored);
  // Delivery-cost evidence joins each scored proposal to its backlog task
  // record; an unreadable store degrades to "no cost evidence", never a throw.
  const [cloudTasks, devinTasks] = await Promise.all([
    import('../core/cloud/store.js').then((m) => { try { return m.listCloudTasks(Number.MAX_SAFE_INTEGER); } catch { return []; } }),
    import('../core/devin/store.js').then((m) => { try { return m.listDevinTasks(Number.MAX_SAFE_INTEGER); } catch { return []; } }),
  ]);
  const costs = summarizeProposalCosts(scored, proposalDeliveryCosts({ cloud: cloudTasks, devin: devinTasks }));
  // The pick-order evidence cloud/backlog.ts ranks items on: measured
  // per-kind leverage plus the merge/revert cells covering kinds the
  // metric ledger never sees. Both inputs fail closed to "no evidence"
  // exactly like the ordering's own reads — an unmeasured kind stays
  // unmeasured here too, never a zeroed row.
  const leverage = read.intact ? kindLeverage(scored) : new Map<string, number | null>();
  let cells: ReturnType<typeof backlogAreaOutcomes> = new Map();
  try {
    cells = backlogAreaOutcomes([...cloudTasks, ...devinTasks], [...BUILTIN_IMPROVEMENT_BACKLOG, ...readUserBacklogItems()]);
  } catch { /* unreadable sources contribute no cells */ }
  const pickOrder = joinKindCosts(kindPickOrder(leverage, cells), costs);
  // The draft-proposal loop's only outcome signal: opened proposal PRs
  // joined to the states journal the scheduled sync keeps. Total — an
  // unreadable opened journal reports null evidence, never a throw.
  const { proposalPrOutcomeReport } = await import('../core/improve/proposal-pr-states.js');
  const proposalPrs = await proposalPrOutcomeReport();
  if (json) { console.log(JSON.stringify({ intact: read.intact, reasons: read.reasons, outcomes: scored, sources, costs, pickOrder, proposalPrs }, null, 2)); return 0; }
  const pct = (v: number | null) => v === null ? 'unknown' : `${Math.round(v * 100)}%`;
  const fmtAcu = (v: number | null) => v === null ? 'unknown' : `${Math.round(v * 100) / 100} ACU`;
  const fmtUsd = (v: number | null) => v === null ? 'unknown' : `$${v.toFixed(2)}`;
  // The per-kind cost figures both the cost section and the pick-order
  // table print — per-lane units stay separate, unknown stays absent.
  const costBits = (k: ProposalKindCost): string[] => {
    const bits: string[] = [];
    if (k.acusKnown > 0) bits.push(`${fmtAcu(k.acusTotal)} across ${k.acusKnown} devin${k.acusPerNetImprovement !== null ? ` (${fmtAcu(k.acusPerNetImprovement)} per net improvement)` : ''}`);
    if (k.estUsdKnown > 0) bits.push(`${fmtUsd(k.estUsdTotal)} launch-estimate across ${k.estUsdKnown} cloud${k.estUsdPerNetImprovement !== null ? ` (${fmtUsd(k.estUsdPerNetImprovement)} per net improvement)` : ''}`);
    const unfigured = k.priced - k.acusKnown - k.estUsdKnown;
    if (unfigured > 0) bits.push(`${unfigured} priced without a recorded figure`);
    return bits;
  };
  // Compact cost cell for one pick-order row: the kind's priced coverage
  // plus the same figures the cost section details; '-' when the kind has
  // no scored outcome at all (cost evidence unknown, never zeroed).
  const pickCostText = (c: ProposalKindCost | null): string => {
    if (c === null) return '-';
    return [`${c.priced}/${c.outcomes} priced`, ...costBits(c)].join('; ');
  };
  const printPickOrder = () => {
    if (!pickOrder.length) return;
    const tierLabel = ['proven', 'unmeasured', 'last'] as const;
    console.log('');
    console.log('backlog pick order — per-kind evidence the picker ranks on (proven measured kinds first, unmeasured next, flat/negative-or-reverted last); cost is delivery evidence, not a ranking input:');
    for (const row of pickOrder) {
      const lev = row.leverage === null ? 'unmeasured' : `${row.leverage > 0 ? '+' : ''}${row.leverage.toFixed(3)}`;
      const merges = row.held === null ? '-' : `${row.held} held / ${row.reverted} reverted`;
      console.log(`  ${row.kind.padEnd(24)} ${tierLabel[row.tier].padEnd(11)} leverage ${lev.padEnd(10)} merges ${merges}  cost ${pickCostText(row.cost)}`);
    }
  };
  // The draft-proposal loop's lifecycle evidence: every PR `improve
  // propose --open-pr` recorded, joined to the newest scheduled GitHub
  // state read. Quiet when nothing was ever opened; a warning when the
  // opened journal itself cannot be read.
  const printProposalPrs = () => {
    if (proposalPrs.opened.state === 'unreadable') {
      console.log('warn proposal-PR journal unreadable — opened draft PRs cannot be reported');
      return;
    }
    const byState = proposalPrs.byState;
    if (proposalPrs.opened.rows === 0 || byState === null) return;
    console.log('');
    console.log(`proposal PRs — ${proposalPrs.opened.rows} recorded draft PR(s); state is the newest scheduled GitHub read joined to the standing revert set (merged = accepted and held, reverted = merged then reverted, closed = rejected):`);
    console.log(`  ${byState.merged} merged, ${byState.reverted} reverted, ${byState.closed} closed, ${byState.open} open, ${byState.unresolved} unresolved`);
    for (const k of proposalPrs.byKind ?? []) {
      console.log(`  ${k.kind.padEnd(24)} ${k.opened} opened — ${k.merged} merged, ${k.reverted} reverted, ${k.closed} closed, ${k.open} open, ${k.unresolved} unresolved`);
    }
  };
  if (!read.intact) console.log(`warn ledger not intact: ${read.reasons.join(', ')}`);
  if (!scored.length) { console.log('No registered proposals yet.'); printPickOrder(); printProposalPrs(); return 0; }
  for (const o of scored) console.log(`${o.proposalId}  ${o.status.padEnd(9)} ${o.metric.name}${o.effect !== null ? ` ${o.effect > 0 ? '+' : ''}${o.effect}` : ''}  ${o.title}`);
  console.log('');
  for (const s of sources) console.log(`${s.key}: ${s.measured} measured, ${s.unknown} unknown, improvement rate ${pct(s.improvementRate)}${s.key === 'deterministic' ? ' (baseline)' : `, vs deterministic ${s.versusDeterministic === null ? 'unknown' : `${s.versusDeterministic > 0 ? '+' : ''}${Math.round(s.versusDeterministic * 100)} pts`}`}`);
  console.log('');
  console.log('delivery cost (recorded figures only — Devin ACUs are measured session spend, cloud figures are launch-time estimates, never measured spend):');
  console.log(`  ${costs.priced} of ${scored.length} scored proposals joined to a backlog delivery task`);
  for (const k of costs.kinds) {
    if (k.priced === 0) continue;
    console.log(`  ${k.kind.padEnd(24)} ${k.priced}/${k.outcomes} priced — ${costBits(k).join('; ') || 'no recorded cost figure'}`);
  }
  printPickOrder();
  printProposalPrs();
  return 0;
}

async function promote(id: string | undefined, repo: string | undefined, dryRun: boolean, json: boolean): Promise<number> {
  if (!id || !repo) { console.error('Usage: phm improve promote <id> --repo <dir> [--queue-merge] [--json]'); return 2; }
  const { read, outcome } = await outcomeFor(id);
  if (!outcome?.pr) { console.error('! register the proposal with its PR first (phm improve register)'); return 1; }
  const repository = outcome.pr.repository;
  const { appendLedger } = await import('../core/improve/outcomes.js');
  const { measureAt, standingMetricConfinement } = await import('../core/improve/measure.js');
  const { readPr, defaultBranchOf, assertOriginIs, prMergeBase, prDiff, evaluatePromotion, queueMerge, confirmQueued, NOT_REMEASURED, npmMetricFiles, readFileAt } = await import('../core/improve/promote.js');
  const guards = async () => {
    const [{ killSwitchOn }, { isPaused }] = await Promise.all([import('../core/sandbox/policy.js'), import('../core/comms/pause.js')]);
    return { killSwitch: killSwitchOn(), paused: isPaused() };
  };
  try {
    assertOriginIs(repository, repo);
    const pr = readPr(repository, outcome.pr.number, repo);
    const defaultBranch = defaultBranchOf(repository, repo);
    const mergeBase = prMergeBase(repo, pr, defaultBranch);
    const facts = { outcome, pr, defaultBranch, mergeBase, ledgerIntact: read.intact, diff: prDiff(repo, mergeBase, pr.headRefOid),
      npmMetricFiles: outcome.metric.runner.kind === 'npm' ? npmMetricFiles(readFileAt(repo, mergeBase, 'package.json'), outcome.metric.runner.script) : undefined };
    let decision = evaluatePromotion({ ...facts, guards: await guards() });
    // Measuring runs the PR's code; only spend it on a PR that passes every other gate.
    if (decision.reasons.length === 1 && decision.reasons[0] === NOT_REMEASURED) {
      const base = await measureAt(repo, mergeBase, outcome.metric, undefined, standingMetricConfinement);
      const head = await measureAt(repo, pr.headRefOid, outcome.metric, undefined, standingMetricConfinement);
      const remeasured = { base: base.value, head: head.value, reasons: [base.reason, head.reason].filter((r): r is string => !!r) };
      // Measuring takes minutes: Stop/Pause and the PR itself are read again right before acting.
      const now = readPr(repository, outcome.pr.number, repo);
      decision = evaluatePromotion({ ...facts, pr: now, guards: await guards(), remeasured });
      if (now.headRefOid !== pr.headRefOid || now.baseRefName !== pr.baseRefName) decision = { admit: false, reasons: [...decision.reasons, 'the PR changed while the gate measured it; run promote again'] };
    }
    let drift: string[] = [];
    if (decision.admit && !dryRun) {
      queueMerge(repository, pr, repo);
      drift = confirmQueued(repository, pr, repo);
      if (drift.length) decision = { admit: false, reasons: [`auto-merge disabled again: ${drift.join(', ')}`] };
    }
    if (!dryRun && /^[0-9a-f]{40}$/.test(pr.headRefOid)) {
      appendLedger({ type: 'promotion', proposalId: id, headSha: pr.headRefOid, decision: decision.admit ? 'merge-queued' : 'refused', reasons: decision.reasons });
    }
    if (json) console.log(JSON.stringify({ ...decision, dryRun, headSha: pr.headRefOid }, null, 2));
    else if (decision.admit) console.log(dryRun ? 'ok gate admits; pass --queue-merge to queue auto-merge' : `ok auto-merge queued for ${repository}#${pr.number} at ${pr.headRefOid.slice(0, 12)}`);
    else console.log(['! not promoted:', ...decision.reasons.map((r) => `  - ${r}`)].join('\n'));
    return decision.admit ? 0 : 1;
  } catch (err) {
    reportCliError(
      `Could not promote proposal ${id} (${cliErrorMessage(err)}). ` +
      `Check \`gh auth status\` and the checkout at ${repo}, then retry.`,
      err,
    );
    return 1;
  }
}

async function lessons(json: boolean): Promise<number> {
  const [{ listCloudTasks }, { revertedPrKeys }, trial] = await Promise.all([
    import('../core/cloud/store.js'), import('../core/improve/reverted.js'), import('../core/improve/lesson-trial.js')]);
  const tasks = listCloudTasks(Number.MAX_SAFE_INTEGER);
  const report = trial.lessonTrial(tasks, revertedPrKeys(tasks));
  if (json) { console.log(JSON.stringify(report, null, 2)); return 0; }
  console.log(`Lessons trial (holdout ${Math.round(report.holdout * 100)}% of eligible cloud launches run without lessons)`);
  console.log(trial.renderLessonEffect(report.overall));
  for (const e of report.byNote) console.log(`  ${trial.renderLessonEffect(e)}`);
  if (report.excluded.launchFailed || report.excluded.unfinished) console.log(`Not counted: ${report.excluded.launchFailed} launch failure(s), ${report.excluded.unfinished} still running.`);
  console.log(trial.renderFamilyPromotion(report.byFamily));
  return 0;
}

const KNOWLEDGE_USAGE = 'Usage: phm improve knowledge [--json] [--limit <1-200>]';

/**
 * `phm improve knowledge` — the learned-knowledge store as a report. Reads
 * the same buildLessonsState projection GET /api/verse/learning/lessons
 * serves (knowledge notes with their injection hits, the trajectory outcome
 * tallies and cloud-holdout trial each note carries, recurring causes and
 * the playbook veto lessons) so an agent can inspect what the fleet has
 * learned and whether injected lessons correlate with runs that hold —
 * evidence that previously reached only the Verse web panel and the
 * adverse-only discover backlog folds. Read-only: nothing is written.
 */
async function knowledge(args: string[]): Promise<number> {
  const bad = rejectUnknownOptions(args, { flags: ['--json'], values: ['--limit'] });
  const limitRaw = args.includes('--limit') ? args[args.indexOf('--limit') + 1] : undefined;
  const limit = limitRaw === undefined ? undefined : Number(limitRaw);
  if (bad) { console.error(bad.message); console.error(KNOWLEDGE_USAGE); return 2; }
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)) {
    console.error(KNOWLEDGE_USAGE);
    return 2;
  }
  const { buildLessonsState, lessonsStateLines } = await import('../core/learn/retro/knowledge.js');
  let state;
  try {
    state = await buildLessonsState(Date.now());
  } catch {
    console.error('! could not read the learned-knowledge state');
    return 1;
  }
  if (args.includes('--json')) { console.log(JSON.stringify(state, null, 2)); return 0; }
  console.log(lessonsStateLines(state, limit === undefined ? {} : { limit }).join('\n'));
  return 0;
}

const NIGHTLY_USAGE = 'Usage: phm improve nightly [--json] [--limit <1-200>]';

async function nightly(args: string[]): Promise<number> {
  const bad = rejectUnknownOptions(args, { flags: ['--json'], values: ['--limit'] });
  const limitRaw = args.includes('--limit') ? args[args.indexOf('--limit') + 1] : undefined;
  const limit = limitRaw === undefined ? undefined : Number(limitRaw);
  if (bad) { console.error(bad.message); console.error(NIGHTLY_USAGE); return 2; }
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)) {
    console.error(NIGHTLY_USAGE);
    return 2;
  }
  const { readNightlyReport } = await import('../core/learn/retro/store.js');
  const report = await readNightlyReport(limit);
  if (args.includes('--json')) { console.log(JSON.stringify(report, null, 2)); return report.state === 'unreadable' ? 1 : 0; }
  console.log(nightlyLines(report).join('\n'));
  return report.state === 'unreadable' ? 1 : 0;
}

function nightlyLines(report: NightlyReport): string[] {
  if (report.state !== 'read') {
    return report.state === 'missing'
      ? ['nightly self-improvement: no completed run yet', `state ${report.path} absent; the first eligible nightly tick has not completed`]
      : ['nightly self-improvement: state unreadable or unsafe', `state ${report.path}; last completed night unknown`];
  }
  const c = report.counts!;
  const lines = [
    `nightly self-improvement completed=${report.completedNight} advisory-only`,
    `state ${report.path}`,
    `jobs=${c.jobs} reviews=${c.reviews} priors=${c.priors} lessons=${c.lessons} proposals=${c.proposals}`,
  ];
  if (c.proposals > 0) {
    lines.push(`proposals (${c.proposals}):`);
    for (const p of report.proposals) {
      lines.push(`  [${p.status}] ${p.title} (${p.repo})`);
      lines.push(`    id=${p.id} lesson=${p.lessonId}`);
      lines.push(`    prompt=${p.prompt}`);
      lines.push(`    evaluation=${p.evaluation}`);
      lines.push(`    metric=${p.metric}`);
    }
    if (c.proposals > report.proposals.length) lines.push(`  … ${c.proposals - report.proposals.length} more (raise --limit or --json)`);
  }
  if (c.lessons > 0) {
    lines.push(`lessons (${c.lessons} pending):`);
    for (const l of report.lessons) {
      lines.push(`  [${l.cause}] ${l.repo}${l.playbook ? ` playbook=${l.playbook}` : ''} — ${l.text}`);
      lines.push(`    id=${l.id} evidence=${l.evidence.join(', ') || 'none'}`);
    }
    if (c.lessons > report.lessons.length) lines.push(`  … ${c.lessons - report.lessons.length} more (raise --limit or --json)`);
  }
  if (c.priors > 0) {
    lines.push(`priors (${c.priors}):`);
    for (const p of report.priors) lines.push(`  ${p.repo} / ${p.arm}: successes=${p.successes} failures=${p.failures} alpha=${p.alpha} beta=${p.beta}`);
    if (c.priors > report.priors.length) lines.push(`  … ${c.priors - report.priors.length} more (raise --limit or --json)`);
  }
  return lines;
}

const LEARNING_USAGE = 'Usage: phm improve learning [--json] [--limit <1-200>]';

async function learning(args: string[]): Promise<number> {
  const bad = rejectUnknownOptions(args, { flags: ['--json'], values: ['--limit'] });
  const limitRaw = args.includes('--limit') ? args[args.indexOf('--limit') + 1] : undefined;
  const limit = limitRaw === undefined ? undefined : Number(limitRaw);
  if (bad) { console.error(bad.message); console.error(LEARNING_USAGE); return 2; }
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)) {
    console.error(LEARNING_USAGE);
    return 2;
  }
  const { readHarnessLearning, harnessLearningLines } = await import('../core/learn/learning-report.js');
  const report = await readHarnessLearning().catch(() => null);
  if (report === null) {
    console.error('! could not read the harness learning state');
    return 1;
  }
  // --json emits the LearningStateV1 contract verbatim — the same document
  // GET /api/verse/learning serves — so the CLI and the Growth panel can
  // never disagree. --limit shapes only the text report.
  if (args.includes('--json')) console.log(JSON.stringify(report.state, null, 2));
  else console.log(harnessLearningLines(report, limit === undefined ? {} : { limit }).join('\n'));
  // An unreadable store collapses to the baseline on every read path; the
  // report says so on stderr and exits nonzero rather than pass the collapse
  // off as the fleet's learning history.
  if (!report.store.ok) {
    console.error(`warn harness store unreadable: ${report.store.reason}`);
    return 1;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// phm improve experiment — the improve.experiment.v1 operator surface.
// Thin dispatch over src/core/improve/experiments.ts,
// src/core/improve/activation.ts, src/core/improve/experiment-stamp.ts and
// src/core/improve/experiment-policy-apply.ts:
// status/plan/assign and the dry runs are read-only; register journals a proposed
// record; advance previews a guarded transition by default and writes only
// with --apply (Stop/Pause freezes exposure-increasing transitions);
// activate publishes the active-policy pointer for an expanded experiment;
// assign reports the deterministic arm (and ab=/arm= dispatch labels) a
// task id draws under live exposure; observe folds the jobs-ledger
// outcome window into per-arm completion and standing tallies for one
// experiment — the completedPerArm evidence expand needs; stamp resolves
// arms for queued tasks and stamps the labels onto router-queue.md
// lines — dry-run by default, --apply rewrites the queue under ready.lock;
// apply resolves each stamped job's arm policyDigest through the
// policy-document store and applies the arm's policy before launch —
// 'prompt' fragments append to the job's dispatch prompt file,
// 'routing' lane hints write onto the job's preferred_lane queue
// surfaces — dry-run by default, --apply writes.
// ---------------------------------------------------------------------------

const EXPERIMENT_USAGE = `Usage:
  phm improve experiment status [--json]
  phm improve experiment plan <record.json> [--json]
  phm improve experiment register <record.json> [--json]
  phm improve experiment advance <id> --event <event.json> [--apply] [--json]
  phm improve experiment activate <id> --actor <who> [--json]
  phm improve experiment assign <id> (--task <taskId> | --tasks <task-ids.json>) [--json]
  phm improve experiment observe <id> [--runs-dir <dir>] [--json]
  phm improve experiment stamp [--apply] [--runs-dir <dir>] [--json]
  phm improve experiment apply [--apply] [--runs-dir <dir>] [--json]
  phm improve experiment policy put <doc.json> [--json]
  phm improve experiment policy list [--json]
  phm improve experiment policy get <digest> [--json]
  phm improve experiment policy resolve <id> [--json]
  phm improve experiment report [--runs-dir <dir>] [--json]`;

function experimentUsageError(message?: string): number {
  if (message) console.error(message);
  console.error(EXPERIMENT_USAGE);
  return 2;
}

/** --json failures print one JSON object on stdout; human failures use the `! ` stderr convention. */
function experimentFail(json: boolean, error: string, code: number): number {
  if (json) console.log(JSON.stringify({ ok: false, error }, null, 2));
  else console.error(`! ${error}`);
  return code;
}

/** Positional args with boolean flags and each value-flag's argument removed. */
function experimentPositionals(args: string[], valueFlags: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--') break;
    if (valueFlags.includes(token)) { i++; continue; }
    if (token.startsWith('-')) continue;
    out.push(token);
  }
  return out;
}

function experimentFlagValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function readExperimentJson(file: string): { ok: true; raw: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, raw: JSON.parse(readFileSync(file, 'utf8')) as unknown };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Stop/Pause as the experiment guards see it: KILL or soft-pause freezes exposure-increasing transitions. */
async function experimentStopGuards(): Promise<{ stopped: boolean }> {
  const [{ killSwitchOn }, { isPaused }] = await Promise.all([
    import('../core/sandbox/policy.js'),
    import('../core/comms/pause.js'),
  ]);
  return { stopped: killSwitchOn() || isPaused() };
}

async function experiment(args: string[]): Promise<number> {
  const [verb, ...rest] = args;
  switch (verb) {
    case 'status': return experimentStatusCmd(rest);
    case 'plan': return experimentPlanCmd(rest);
    case 'register': return experimentRegisterCmd(rest);
    case 'advance': return experimentAdvanceCmd(rest);
    case 'activate': return experimentActivateCmd(rest);
    case 'assign': return experimentAssignCmd(rest);
    case 'observe': return experimentObserveCmd(rest);
    case 'stamp': return experimentStampCmd(rest);
    case 'apply': return experimentApplyCmd(rest);
    case 'policy': return experimentPolicyCmd(rest);
    case 'report': return experimentReportCmd(rest);
    default: return experimentUsageError(verb ? `unknown experiment verb: ${verb}` : undefined);
  }
}

async function experimentStatusCmd(args: string[]): Promise<number> {
  const json = args.includes('--json');
  const bad = rejectUnknownOptions(args, { flags: ['--json'] });
  if (bad) return experimentUsageError(bad.message);
  const { readExperimentStatusWithPolicyDocuments } = await import('../core/improve/policy-documents.js');
  const report = readExperimentStatusWithPolicyDocuments();
  if (json) { console.log(JSON.stringify(report, null, 2)); }
  else {
    const j = report.journal;
    console.log(`journal ${j.state} rows=${j.rows} ${j.path}${j.head ? ` head=${j.head.slice(0, 12)}` : ''}`);
    const p = report.pointer;
    console.log(`pointer file=${p.file} verified=${p.verified}${p.experimentId ? ` experiment=${p.experimentId} by=${p.activatedBy}` : ''} ${p.path}`);
    const s = report.policy_document_store;
    console.log(`policy-documents ${s.state} docs=${s.documents} corrupt=${s.corrupt} ${s.path}`);
    if (!report.experiments.length) console.log('no experiments');
    for (const e of report.experiments) {
      const basis = e.policy_documents.assessment.policy_effect_basis;
      console.log(`  ${e.id} ${e.state} ${e.kind} permille=${e.candidatePermille} eval=${e.evalBound ? 'bound' : 'unbound'} digest=${e.digest.slice(0, 12)} rows=${e.journalRows} policy=${e.policy_documents.base.state}/${e.policy_documents.candidate.state} basis=${basis === null ? 'unknown' : basis ? 'yes' : 'no'}`);
    }
  }
  return ['missing', 'read'].includes(report.journal.state) ? 0 : 1;
}

async function experimentPlanCmd(args: string[]): Promise<number> {
  const json = args.includes('--json');
  const bad = rejectUnknownOptions(args, { flags: ['--json'] });
  if (bad) return experimentUsageError(bad.message);
  const positional = experimentPositionals(args, []);
  if (positional.length !== 1) return experimentUsageError('Usage: phm improve experiment plan <record.json> [--json]');
  const input = readExperimentJson(positional[0]!);
  if (!input.ok) return experimentFail(json, input.error, 1);
  const { planExperimentRegistration, experimentJournalPath } = await import('../core/improve/experiments.js');
  const plan = planExperimentRegistration(experimentJournalPath(), input.raw);
  if (!plan.ok) return experimentFail(json, plan.reason, 1);
  if (json) { console.log(JSON.stringify(plan, null, 2)); return 0; }
  console.log(`ok ${plan.record.id} validates as '${plan.record.state}' (${plan.record.kind}, metric ${plan.record.metric.name})`);
  console.log(`  digest=${plan.digest.slice(0, 12)} journal=${plan.journalState}${plan.alreadyRegistered ? ' already-registered=experiment-exists' : ''}`);
  return 0;
}

async function experimentRegisterCmd(args: string[]): Promise<number> {
  const json = args.includes('--json');
  const bad = rejectUnknownOptions(args, { flags: ['--json'] });
  if (bad) return experimentUsageError(bad.message);
  const positional = experimentPositionals(args, []);
  if (positional.length !== 1) return experimentUsageError('Usage: phm improve experiment register <record.json> [--json]');
  const input = readExperimentJson(positional[0]!);
  if (!input.ok) return experimentFail(json, input.error, 1);
  const { registerExperiment, experimentJournalPath, experimentRecordDigest } = await import('../core/improve/experiments.js');
  const res = registerExperiment(experimentJournalPath(), input.raw);
  if (!res.ok) return experimentFail(json, res.reason, 1);
  const digest = experimentRecordDigest(res.record);
  if (json) console.log(JSON.stringify({ ok: true, id: res.record.id, state: res.record.state, digest }, null, 2));
  else console.log(`ok registered ${res.record.id} (${res.record.state}) digest=${digest.slice(0, 12)}`);
  return 0;
}

async function experimentAdvanceCmd(args: string[]): Promise<number> {
  const json = args.includes('--json');
  const apply = args.includes('--apply');
  const bad = rejectUnknownOptions(args, { flags: ['--apply', '--json'], values: ['--event'] });
  if (bad) return experimentUsageError(bad.message);
  const positional = experimentPositionals(args, ['--event']);
  const eventFile = experimentFlagValue(args, '--event');
  if (positional.length !== 1 || !eventFile) {
    return experimentUsageError('Usage: phm improve experiment advance <id> --event <event.json> [--apply] [--json]');
  }
  const id = positional[0]!;
  const input = readExperimentJson(eventFile);
  if (!input.ok) return experimentFail(json, input.error, 1);
  const { advanceExperimentEvent, planExperimentAdvance, experimentJournalPath, experimentRecordDigest } =
    await import('../core/improve/experiments.js');
  const guards = await experimentStopGuards();
  const journalPath = experimentJournalPath();
  if (!apply) {
    const plan = planExperimentAdvance(journalPath, id, input.raw, guards);
    if (!plan.ok) return experimentFail(json, plan.reason, 1);
    if (json) {
      console.log(JSON.stringify({ ok: true, applied: false, from: plan.from, to: plan.to, record: plan.record }, null, 2));
      return 0;
    }
    console.log(`-> ${plan.from} => ${plan.to} for ${id} (dry run; pass --apply to journal)`);
    return 0;
  }
  const res = advanceExperimentEvent(journalPath, id, input.raw, { guards });
  if (!res.ok) return experimentFail(json, res.reason, 1);
  if (json) {
    console.log(JSON.stringify({
      ok: true, applied: true, id, state: res.record.state,
      replayed: res.replayed === true, digest: experimentRecordDigest(res.record),
    }, null, 2));
  } else {
    console.log(`ok ${id} -> ${res.record.state}${res.replayed ? ' (replayed)' : ''}`);
  }
  return 0;
}

async function experimentActivateCmd(args: string[]): Promise<number> {
  const json = args.includes('--json');
  const bad = rejectUnknownOptions(args, { flags: ['--json'], values: ['--actor'] });
  if (bad) return experimentUsageError(bad.message);
  const positional = experimentPositionals(args, ['--actor']);
  const actor = experimentFlagValue(args, '--actor');
  if (positional.length !== 1 || !actor) {
    return experimentUsageError('Usage: phm improve experiment activate <id> --actor <who> [--json]');
  }
  const id = positional[0]!;
  const { writeActivePolicy, experimentJournalPath, activePolicyPath } = await import('../core/improve/experiments.js');
  const res = writeActivePolicy(activePolicyPath(), experimentJournalPath(), id, actor);
  if (!res.ok || !res.pointer) return experimentFail(json, res.reason ?? 'activation refused', 1);
  if (json) console.log(JSON.stringify({ ok: true, pointer: res.pointer }, null, 2));
  else console.log(`ok activated ${id} policy=${res.pointer.policyDigest.slice(0, 12)} by ${res.pointer.activatedBy}`);
  return 0;
}

/**
 * Read-only arm assignment (src/core/improve/activation.ts): which arm the
 * journaled experiment's live exposure draws for one task id, or a cohort
 * plan over a JSON array of task ids. Emits the ab=/arm= labels dispatch
 * stamps; writes nothing.
 */
async function experimentAssignCmd(args: string[]): Promise<number> {
  const json = args.includes('--json');
  const bad = rejectUnknownOptions(args, { flags: ['--json'], values: ['--task', '--tasks'] });
  if (bad) return experimentUsageError(bad.message);
  const positional = experimentPositionals(args, ['--task', '--tasks']);
  const task = experimentFlagValue(args, '--task');
  const tasksFile = experimentFlagValue(args, '--tasks');
  if (positional.length !== 1 || (task === undefined) === (tasksFile === undefined)) {
    return experimentUsageError('Usage: phm improve experiment assign <id> (--task <taskId> | --tasks <task-ids.json>) [--json]');
  }
  const id = positional[0]!;
  const { experimentJournalPath } = await import('../core/improve/experiments.js');
  const journalPath = experimentJournalPath();
  if (task !== undefined) {
    const { readExperimentAssignment } = await import('../core/improve/activation.js');
    const res = readExperimentAssignment({ journalPath, id, taskId: task });
    if (res.state !== 'read') return experimentFail(json, res.reason, 1);
    const a = res.assignment;
    if (json) { console.log(JSON.stringify(res, null, 2)); return 0; }
    console.log(`${a.experimentId} ${a.state} ${a.kind} task=${a.taskId} arm=${a.arm} bucket=${a.bucket} candidatePermille=${a.candidatePermille}`);
    console.log(`  labels=${a.labels ? `ab=${a.labels.ab} arm=${a.labels.arm}` : 'none (no live exposure)'} record=${a.recordDigest.slice(0, 12)}`);
    return 0;
  }
  const input = readExperimentJson(tasksFile!);
  if (!input.ok) return experimentFail(json, input.error, 1);
  if (!Array.isArray(input.raw)) return experimentFail(json, 'tasks file must contain a JSON array of task ids', 1);
  const { readExperimentAssignmentPlan } = await import('../core/improve/activation.js');
  const res = readExperimentAssignmentPlan({ journalPath, id, taskIds: input.raw as string[] });
  if (res.state !== 'read') return experimentFail(json, res.reason, 1);
  const p = res.plan;
  if (json) { console.log(JSON.stringify(res, null, 2)); return 0; }
  console.log(`${p.experimentId} ${p.state} ${p.kind} candidatePermille=${p.candidatePermille} total=${p.total}`);
  console.log(`  counts candidate=${p.counts.candidate} control=${p.counts.control} none=${p.counts.none} record=${p.recordDigest.slice(0, 12)}`);
  return 0;
}

/**
 * Read states that mean an observe evidence read degraded rather than came
 * back absent: the same verdict the jobs-ledger check always applied,
 * extended to every read the report's columns join through — the queue
 * file behind queue_stamps and the side ledgers behind the arm tallies'
 * merge/revert/CI/cost/wall columns. 'missing' and 'skipped' are designed
 * absences (no ledger yet, a join not attempted), never degradation;
 * 'broken' is the authority chain's verified-prefix cutoff — partial
 * evidence, so it fails like an unreadable ledger.
 */
const OBSERVE_DEGRADED_STATES: ReadonlySet<string> = new Set([
  'unreadable', 'not-file', 'too-large', 'error', 'broken',
]);

function observeEvidenceDegraded(report: ExperimentObserveReport): boolean {
  const d = (s: string): boolean => OBSERVE_DEGRADED_STATES.has(s);
  const src = report.evidence.sources;
  return d(report.evidence.jobs_state)
    || d(report.evidence.queue_stamps.queue_state)
    || d(report.policy_documents.store_state)
    || d(src.merge_events_state)
    || d(src.revert_ledger_state)
    || d(src.authority_state)
    || d(src.spend_state)
    || d(src.reward_state);
}

/**
 * Per-experiment arm-outcome evidence (src/core/improve/experiment-observe.ts):
 * folds the jobs-ledger outcome window down to the rows stamped ab=<id>
 * and reports each declared arm's completed count against the record's
 * minCompletedPerArm floor plus the standing outcome tallies —
 * the completedPerArm/observedDelta evidence an expand event needs,
 * including each measured column's candidate-minus-control difference so
 * the caller picks the column rather than doing the arithmetic by hand.
 * Read-only; writes nothing.
 */
async function experimentObserveCmd(args: string[]): Promise<number> {
  const json = args.includes('--json');
  const bad = rejectUnknownOptions(args, { flags: ['--json'], values: ['--runs-dir'] });
  if (bad) return experimentUsageError(bad.message);
  const positional = experimentPositionals(args, ['--runs-dir']);
  const runsDir = experimentFlagValue(args, '--runs-dir');
  if (positional.length !== 1 || (runsDir !== undefined && runsDir.trim() === '')) {
    return experimentUsageError('Usage: phm improve experiment observe <id> [--runs-dir <dir>] [--json]');
  }
  const id = positional[0]!;
  const { observeExperiment } = await import('../core/improve/experiment-observe.js');
  const res = await observeExperiment({ id, ...(runsDir !== undefined ? { runsDir } : {}) });
  if (res.state !== 'read') return experimentFail(json, res.reason, 1);
  const r = res.report;
  if (json) {
    console.log(JSON.stringify(r, null, 2));
    return observeEvidenceDegraded(r) ? 1 : 0;
  }
  const e = r.experiment;
  console.log(`${e.id} ${e.state} ${e.kind} permille=${e.candidatePermille} digest=${e.digest.slice(0, 12)} rows=${e.journalRows}`);
  if (!e.jobSurface) console.log(`  note: kind '${e.kind}' has no per-job dispatch surface — ab=/arm= labels are never stamped, so arm tallies stay empty by construction`);
  else if (!e.hasPolicyConsumer) console.log(`  note: kind '${e.kind}' is stamped and measured but no consumer applies its arm policy — both arms run identical behavior, so the arm deltas below are task-mix noise, not a policy effect`);
  console.log(`  metric=${e.metric.name} ${e.metric.direction} predictedDelta=${e.metric.predictedDelta} column=${e.metric_column ?? 'unresolved'} floor=${e.allocation.minCompletedPerArm}/arm`);
  const pd = r.policy_documents;
  const policyCell = (a: { state: string; kind?: string; surface?: string }): string =>
    a.state === 'stored' ? `stored:${a.kind ?? 'unknown'}/${a.surface ?? 'unknown'}` : a.state;
  console.log(`  policy docs store=${pd.store_state}${pd.corrupt > 0 ? ` corrupt=${pd.corrupt}` : ''} base=${policyCell(pd.base)} candidate=${policyCell(pd.candidate)}`);
  const assess = pd.assessment;
  const basis = assess.policy_effect_basis === null ? 'unknown' : assess.policy_effect_basis ? 'yes' : 'no';
  console.log(`  policy assessment kind=${assess.kind} mismatch=[${assess.kind_mismatch.join(',')}] surface_match=${assess.surface_match === null ? 'unknown' : assess.surface_match} policy_effect_basis=${basis}`);
  if (assess.kind_mismatch.length > 0) {
    console.log(`  note: ${assess.kind_mismatch.join('/')} document kind(s) differ from experiment kind '${e.kind}' — the resolved pair cannot underwrite a policy-effect reading of the deltas`);
  }
  console.log(`  evidence jobs=${r.evidence.jobs_state}${r.evidence.jobs_truncated ? ' (truncated)' : ''} outcomes=${r.evidence.outcomes} labeled=${r.evidence.labeled_outcomes}`);
  const foldBits = [
    r.evidence.malformed_rows > 0 ? `malformed=${r.evidence.malformed_rows}` : null,
    r.evidence.unattached_rows > 0 ? `unattached=${r.evidence.unattached_rows}` : null,
    r.evidence.ambiguous_urls > 0 ? `ambiguous_urls=${r.evidence.ambiguous_urls}` : null,
    r.evidence.session_rows > 0 ? `session_rows=${r.evidence.session_rows}` : null,
  ].filter((b): b is string => b !== null);
  if (foldBits.length > 0) console.log(`  fold ${foldBits.join(' ')}`);
  const src = r.evidence.sources;
  const truncatedSrc = [
    src.merge_events_truncated ? 'merge_events' : null,
    src.spend_truncated ? 'spend' : null,
    src.reward_truncated ? 'reward' : null,
  ].filter((s): s is string => s !== null);
  console.log(`  sources merge_events=${src.merge_events_state} revert_ledger=${src.revert_ledger_state} authority=${src.authority_state} spend=${src.spend_state} reward=${src.reward_state}${truncatedSrc.length > 0 ? ` (truncated: ${truncatedSrc.join(', ')})` : ''}`);
  const qs = r.evidence.queue_stamps;
  const stampCell = (v: number | null): string => v === null ? 'unknown' : String(v);
  if (qs.queue_state === 'read') {
    console.log(`  queue stamps lines=${stampCell(qs.stamped_lines)} jobs=${stampCell(qs.stamped_jobs)} dispatched=${stampCell(qs.dispatched_jobs)} labeled=${stampCell(qs.labeled_jobs)} unlabeled_dispatched=${stampCell(qs.unlabeled_dispatched)}`);
  } else {
    console.log(`  queue stamps unavailable — router-queue.md ${qs.queue_state}`);
  }
  if (r.arms === null) {
    console.log(`  arms unavailable — jobs ledger ${r.evidence.jobs_state}`);
  } else {
    for (const arm of ['candidate', 'control'] as const) {
      const a = r.arms[arm];
      console.log([
        `  ${arm}: jobs=${a.jobs} completed=${a.completed} unfinished=${a.unfinished} meets_floor=${a.meets_min_completed}`,
        `resolved=${a.resolved} held=${a.held} reverted=${a.reverted} merge_rate=${a.merge_rate ?? 'unknown'}`,
        `ci=${a.ci_first_pass_rate ?? 'unknown'} cost_mean=${a.cost_usd_mean ?? 'unknown'} wall_mean=${a.wall_s_mean ?? 'unknown'}`,
        `launch_fail=${a.launch_fail_rate ?? 'unknown'} launch_retry=${a.launch_retry_rate ?? 'unknown'} launch_give_up=${a.launch_give_up_rate ?? 'unknown'}`,
        `revert_rate=${a.revert_rate ?? 'unknown'}`,
        formatExperimentArmReview(a),
      ].join(' '));
    }
    for (const d of r.arms.deltas) {
      console.log(`  delta ${d.column}: candidate=${d.candidate ?? 'unknown'} control=${d.control ?? 'unknown'} diff=${d.delta ?? 'unknown'} (n=${d.candidate_n}/${d.control_n})`);
    }
    if (e.metric_column !== null) {
      const md = r.arms.metric_delta;
      const diff = md === null || md.delta === null ? 'unknown' : String(md.delta);
      const ns = md === null ? 'unknown/unknown' : `${md.candidate_n}/${md.control_n}`;
      console.log(`  observedDelta candidate (${e.metric_column}): ${diff} (n=${ns}) — windowComplete/guardrailBreaches stay caller-supplied`);
    }
    for (const c of r.arms.other) {
      console.log(`  other arm=${c.arm ?? 'null'}: jobs=${c.jobs} resolved=${c.resolved} ${formatExperimentArmReview(c)}`);
    }
  }
  const degraded = observeEvidenceDegraded(r);
  return degraded ? 1 : 0;
}

/**
 * Fleet-wide experiment report (src/core/improve/experiment-report.ts):
 * the "publish prediction error, experiment yield and negative results"
 * surface — folds the whole verified journal's yield plus each
 * experiment's journaled and currently-measured prediction error.
 * Read-only.
 */
async function experimentReportCmd(args: string[]): Promise<number> {
  const json = args.includes('--json');
  const bad = rejectUnknownOptions(args, { flags: ['--json'], values: ['--runs-dir'] });
  if (bad) return experimentUsageError(bad.message);
  const positional = experimentPositionals(args, ['--runs-dir']);
  const runsDir = experimentFlagValue(args, '--runs-dir');
  if (positional.length !== 0 || (runsDir !== undefined && runsDir.trim() === '')) {
    return experimentUsageError('Usage: phm improve experiment report [--runs-dir <dir>] [--json]');
  }
  const { experimentFleetReport } = await import('../core/improve/experiment-report.js');
  const report = await experimentFleetReport({ ...(runsDir !== undefined ? { runsDir } : {}) });
  const j = report.journal;
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`journal ${j.state} rows=${j.rows} ${j.path}${j.head ? ` head=${j.head.slice(0, 12)}` : ''}`);
    const y = report.yield;
    console.log(`experiments=${y.experiments} by_state=${JSON.stringify(y.by_state)} ever_reached=${JSON.stringify(y.ever_reached)}`);
    console.log(`measured cohort=${y.with_measured_cohort} journaled outcomes=${y.with_journaled_outcome} metric-unresolved=${y.metric_column_unresolved.length}`);
    console.log(`prediction journaled=${y.prediction.journaled.bound_met}met/${y.prediction.journaled.bound_missed}missed-of-${y.prediction.journaled.measured} measured=${y.prediction.measured.bound_met}met/${y.prediction.measured.bound_missed}missed-of-${y.prediction.measured.measured}`);
    for (const e of report.experiments) {
      const md = e.prediction.measured;
      const mdText = md === null ? 'unmeasured' : md.observed_delta === null ? `${md.column}:no-evidence` : `${md.column}:${md.observed_delta}(${md.bound_met === null ? 'unknown' : md.bound_met ? 'met' : 'missed'})`;
      console.log(`  ${e.id} ${e.state} ${e.kind} permille=${e.candidate_permille} metric=${e.metric.name} pred=${e.metric.predictedDelta} journaled=${e.prediction.journaled === null ? 'none' : `${e.prediction.journaled.observed_delta}(${e.prediction.journaled.bound_met ? 'met' : 'missed'})`} measured=${mdText}${e.measurement_note !== null ? ` note=${e.measurement_note}` : ''}`);
    }
    if (report.evidence.jobs_states.length > 0) console.log(`jobs evidence: ${report.evidence.jobs_states.join(', ')}`);
  }
  return ['missing', 'read'].includes(j.state) ? 0 : 1;
}

/**
 * Queue arm stamping (src/core/improve/experiment-stamp.ts): the writer
 * activation.ts names as the remaining consumer — resolves each queued
 * task's arm for the journal's live-exposure experiments and stamps the
 * ab=/arm= labels dispatch copies onto jobs.jsonl rows. Read-only plan by
 * default; --apply rewrites router-queue.md under ready.lock.
 */
async function experimentStampCmd(args: string[]): Promise<number> {
  const json = args.includes('--json');
  const apply = args.includes('--apply');
  const bad = rejectUnknownOptions(args, { flags: ['--apply', '--json'], values: ['--runs-dir'] });
  if (bad) return experimentUsageError(bad.message);
  const positional = experimentPositionals(args, ['--runs-dir']);
  const runsDir = experimentFlagValue(args, '--runs-dir');
  if (positional.length !== 0 || (runsDir !== undefined && runsDir.trim() === '')) {
    return experimentUsageError('Usage: phm improve experiment stamp [--apply] [--runs-dir <dir>] [--json]');
  }
  const { syncExperimentStamps } = await import('../core/improve/experiment-stamp.js');
  const res = await syncExperimentStamps({ apply, ...(runsDir !== undefined ? { runsDir } : {}) });
  const degraded = ['unreadable', 'not-file', 'too-large', 'error'].includes(res.queueState) ||
    ['unreadable', 'not-file', 'error'].includes(res.jobsState);
  if (json) {
    console.log(JSON.stringify(res, null, 2));
    return res.error !== undefined || degraded ? 1 : 0;
  }
  const j = res.journalState;
  console.log(`journal=${j} live=${res.liveExperiments} queue=${res.queueState} jobs=${res.jobsState}${res.jobsTruncated ? ' (truncated)' : ''}`);
  if (res.plan === null) {
    if (j === 'missing') console.log('no experiment journal — nothing to allocate');
    else if (j !== 'read') console.log(`journal ${j} — unverifiable exposure stamps nothing`);
    else if (res.liveExperiments === 0) console.log('no live exposure — nothing to stamp');
    else console.log(`queue=${res.queueState} — nothing to stamp`);
  } else {
    const c = res.plan.counts;
    console.log(`  candidates=${c.candidates} stamped=${c.stamped} alreadyLabeled=${c.alreadyLabeled} executed=${c.executed} running=${c.running}${res.plan.noJobSurfaceExperiments > 0 ? ` noSurface=${res.plan.noJobSurfaceExperiments}` : ''}${res.plan.editsTruncated ? ' (edit cap reached; rerun to continue)' : ''}`);
    for (const e of res.plan.experiments) console.log(`  live ${e.id} ${e.state} ${e.kind} candidatePermille=${e.candidatePermille}${e.jobSurface ? '' : ' (no per-job surface — not stamped)'}`);
    for (const edit of res.plan.edits.slice(0, 20)) {
      console.log(`  ${edit.status} ${edit.jobId} -> ${edit.experimentId} arm=${edit.arm} bucket=${edit.bucket} (line ${edit.line + 1})`);
    }
    if (res.plan.edits.length > 20) console.log(`  … ${res.plan.edits.length - 20} more`);
    console.log(apply ? `applied=${res.applied} attempts=${res.attempts}` : 'dry run — pass --apply to stamp router-queue.md');
  }
  if (res.error !== undefined) console.error(`! ${res.error}`);
  return res.error !== undefined || degraded ? 1 : 0;
}

/**
 * Per-job policy application (src/core/improve/experiment-policy-apply.ts):
 * the consumer the stamp labels were missing — resolves each stamped
 * job's arm policyDigest through the policy-document store and applies
 * the arm's policy before launch: 'prompt' fragments append to the
 * job's dispatch prompt file, 'routing' lane hints write onto the
 * job's preferred_lane queue surfaces, for live per-job-kind
 * experiments. Read-only plan by default; --apply writes the overlays
 * (prompt tmp+rename, queue surfaces under ready.lock; idempotent).
 */
async function experimentApplyCmd(args: string[]): Promise<number> {
  const json = args.includes('--json');
  const apply = args.includes('--apply');
  const bad = rejectUnknownOptions(args, { flags: ['--apply', '--json'], values: ['--runs-dir'] });
  if (bad) return experimentUsageError(bad.message);
  const positional = experimentPositionals(args, ['--runs-dir']);
  const runsDir = experimentFlagValue(args, '--runs-dir');
  if (positional.length !== 0 || (runsDir !== undefined && runsDir.trim() === '')) {
    return experimentUsageError('Usage: phm improve experiment apply [--apply] [--runs-dir <dir>] [--json]');
  }
  const { syncExperimentPolicyApply } = await import('../core/improve/experiment-policy-apply.js');
  const res = await syncExperimentPolicyApply({ apply, ...(runsDir !== undefined ? { runsDir } : {}) });
  const degraded = ['corrupt', 'unreadable', 'not-file', 'too-large', 'error'].includes(res.journalState) ||
    ['unreadable', 'not-file', 'too-large', 'error'].includes(res.queueState) ||
    ['unreadable', 'not-file', 'error'].includes(res.jobsState) ||
    ['unreadable', 'not-file', 'too-large', 'error'].includes(res.readyState) ||
    ['unreadable', 'not-file', 'too-large'].includes(res.storeState);
  if (json) {
    console.log(JSON.stringify(res, null, 2));
    return res.error !== undefined || degraded ? 1 : 0;
  }
  console.log(`journal=${res.journalState} live=${res.liveExperiments} prompt=${res.livePromptExperiments} routing=${res.liveRoutingExperiments} store=${res.storeState}${res.storeCorrupt ? ` corrupt=${res.storeCorrupt}` : ''} queue=${res.queueState} jobs=${res.jobsState}${res.jobsTruncated ? ' (truncated)' : ''} ready=${res.readyState}`);
  if (res.plan === null && res.routingPlan === null) {
    if (res.journalState === 'missing') console.log('no experiment journal — nothing to apply');
    else if (res.journalState !== 'read') console.log(`journal ${res.journalState} — unverifiable exposure applies nothing`);
    else if (res.livePromptExperiments === 0 && res.liveRoutingExperiments === 0) console.log('no live per-job-kind exposure — nothing to apply');
    else console.log(`queue=${res.queueState} — nothing to apply`);
  } else {
    if (res.plan !== null) {
      const c = res.plan.counts;
      console.log(`  prompt labeled=${c.labeled} planned=${c.planned} foreign=${c.foreignExperiment} badArm=${c.badArm} executed=${c.executed} default=${c.policyDefault} unknown=${c.policyUnknown} mismatch=${c.policyMismatch} invalid=${c.policyInvalid}${res.plan.overlaysTruncated ? ' (overlay cap reached; rerun to continue)' : ''}`);
      for (const e of res.plan.experiments) {
        console.log(`  live ${e.id} ${e.state} permille=${e.candidatePermille} base=${e.base.resolution} candidate=${e.candidate.resolution}`);
      }
      for (const o of res.plan.overlays.slice(0, 20)) {
        console.log(`  ${o.status} ${o.jobId} -> ${o.experimentId} arm=${o.arm} surface=${o.surface}`);
      }
      if (res.plan.overlays.length > 20) console.log(`  … ${res.plan.overlays.length - 20} more`);
    }
    if (res.routingPlan !== null) {
      const c = res.routingPlan.counts;
      console.log(`  routing labeled=${c.labeled} resolved=${c.resolved} planned=${c.planned} covered=${c.alreadyCovered} uncovered=${c.uncovered} queueEdits=${c.queueEdits} readyEdits=${c.readyEdits} noRow=${c.readyNoRow} invalidCell=${c.readyInvalid}${res.routingPlan.editsTruncated ? ' (edit cap reached; rerun to continue)' : ''}`);
      for (const e of res.routingPlan.experiments) {
        console.log(`  live ${e.id} ${e.state} permille=${e.candidatePermille} base=${e.base.resolution} candidate=${e.candidate.resolution}`);
      }
      for (const o of [...res.routingPlan.queueEdits, ...res.routingPlan.readyEdits].slice(0, 20)) {
        console.log(`  ${o.jobId} -> ${o.experimentId} arm=${o.arm} preferred_lane=${o.preferredLane}`);
      }
      const routingEditCount = res.routingPlan.queueEdits.length + res.routingPlan.readyEdits.length;
      if (routingEditCount > 20) console.log(`  … ${routingEditCount - 20} more`);
    }
    if (res.files !== null) {
      const f = res.files;
      console.log(`  prompt files applied=${f.applied} already=${f.alreadyApplied} missing=${f.promptMissing} unsafe=${f.promptUnsafe} tooLarge=${f.promptTooLarge} failed=${f.writeFailed}`);
    }
    if (res.routingFiles !== null) {
      const f = res.routingFiles;
      console.log(`  queue surfaces attempts=${f.attempts} queueWrites=${f.queueWrites} readyWrites=${f.readyWrites} pending=${f.pending} failed=${f.writeFailed}`);
    }
    if (res.files === null && res.routingFiles === null) {
      console.log('dry run — pass --apply to write overlays');
    }
  }
  if (res.error !== undefined) console.error(`! ${res.error}`);
  return res.error !== undefined || degraded ? 1 : 0;
}

/**
 * Policy documents (src/core/improve/policy-documents.ts): the
 * content-addressed store the experiment plane's policyDigest fields
 * name. put publishes an improve.policy-document.v1 document and prints
 * its digest — the value a record's base/candidate policyDigest or the
 * active-policy pointer pins; list/get inspect stored documents;
 * resolve reports which arm policies a journaled experiment's digests
 * actually resolve to. put is the only writer; the rest are read-only.
 */
async function experimentPolicyCmd(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  const json = rest.includes('--json');
  switch (sub) {
    case 'put': {
      const bad = rejectUnknownOptions(rest, { flags: ['--json'] });
      if (bad) return experimentUsageError(bad.message);
      const positional = experimentPositionals(rest, []);
      if (positional.length !== 1) return experimentUsageError('Usage: phm improve experiment policy put <doc.json> [--json]');
      const input = readExperimentJson(positional[0]!);
      if (!input.ok) return experimentFail(json, input.error, 1);
      const { putPolicyDocument } = await import('../core/improve/policy-documents.js');
      const res = putPolicyDocument(input.raw);
      if (!res.ok) return experimentFail(json, res.reason, 1);
      if (json) {
        console.log(JSON.stringify({ ok: true, digest: res.digest, stored: res.stored, corrupt: res.corrupt, document: res.document }, null, 2));
      } else {
        console.log(`${res.stored ? 'stored' : 'already stored'} ${res.document.kind}/${res.document.surface} rev=${res.document.revision} digest=${res.digest.slice(0, 12)}${res.corrupt ? ` corrupt-lines=${res.corrupt}` : ''}`);
      }
      return 0;
    }
    case 'list': {
      const bad = rejectUnknownOptions(rest, { flags: ['--json'] });
      if (bad) return experimentUsageError(bad.message);
      const positional = experimentPositionals(rest, []);
      if (positional.length !== 0) return experimentUsageError('Usage: phm improve experiment policy list [--json]');
      const { readPolicyDocumentStore } = await import('../core/improve/policy-documents.js');
      const store = readPolicyDocumentStore();
      if (json) {
        console.log(JSON.stringify({
          state: store.state, path: store.path, corrupt: store.corrupt,
          documents: store.entries.map((e) => ({
            digest: e.digest, at: e.at,
            kind: e.document.kind, surface: e.document.surface, revision: e.document.revision,
          })),
        }, null, 2));
      } else if (store.state !== 'read') {
        console.log(`store ${store.state} ${store.path}`);
      } else {
        console.log(`store read documents=${store.entries.length}${store.corrupt ? ` corrupt-lines=${store.corrupt}` : ''} ${store.path}`);
        for (const e of store.entries) {
          console.log(`  ${e.digest.slice(0, 12)} ${e.document.kind}/${e.document.surface} rev=${e.document.revision} at=${e.at}`);
        }
      }
      return store.state === 'read' || store.state === 'missing' ? 0 : 1;
    }
    case 'get': {
      const bad = rejectUnknownOptions(rest, { flags: ['--json'] });
      if (bad) return experimentUsageError(bad.message);
      const positional = experimentPositionals(rest, []);
      if (positional.length !== 1) return experimentUsageError('Usage: phm improve experiment policy get <digest> [--json]');
      const { readPolicyDocument } = await import('../core/improve/policy-documents.js');
      const res = readPolicyDocument(positional[0]!);
      if (res.state !== 'read') return experimentFail(json, `policy document ${res.state}`, 1);
      if (json) {
        console.log(JSON.stringify({ digest: res.digest, at: res.at, document: res.document }, null, 2));
      } else {
        console.log(`${res.digest.slice(0, 12)} ${res.document.kind}/${res.document.surface} rev=${res.document.revision} at=${res.at}`);
        console.log(JSON.stringify(res.document.content));
      }
      return 0;
    }
    case 'resolve': {
      const bad = rejectUnknownOptions(rest, { flags: ['--json'] });
      if (bad) return experimentUsageError(bad.message);
      const positional = experimentPositionals(rest, []);
      if (positional.length !== 1) return experimentUsageError('Usage: phm improve experiment policy resolve <id> [--json]');
      const { experimentPolicyResolution } = await import('../core/improve/policy-documents.js');
      const res = experimentPolicyResolution(positional[0]!);
      if (!res.ok) return experimentFail(json, res.reason, 1);
      const r = res.resolution;
      if (json) { console.log(JSON.stringify(r, null, 2)); }
      else {
        console.log(`${r.experimentId} ${r.state} ${r.kind} journal=read/${r.journal.rows} store=${r.store.state}${r.store.corrupt ? ` corrupt=${r.store.corrupt}` : ''}`);
        for (const arm of ['base', 'candidate'] as const) {
          const a = r[arm];
          console.log(`  ${arm}: ${a.state} ${a.policyDigest.slice(0, 12)}${a.state === 'stored' ? ` ${a.kind}/${a.surface} rev=${a.revision}` : ''}`);
        }
        const assess = r.assessment;
        const basis = assess.policy_effect_basis === null ? 'unknown' : assess.policy_effect_basis ? 'yes' : 'no';
        console.log(`  assessment kind=${assess.kind} mismatch=[${assess.kind_mismatch.join(',')}] surface_match=${assess.surface_match === null ? 'unknown' : assess.surface_match} policy_effect_basis=${basis}`);
      }
      return 0;
    }
    default:
      return experimentUsageError(sub ? `unknown experiment policy verb: ${sub}` : 'Usage: phm improve experiment policy put|list|get|resolve ...');
  }
}

async function proposalPrs(args: string[], val: (n: string) => string | undefined): Promise<number> {
  const bad = rejectUnknownOptions(args.slice(1), { flags: ['--json'], values: ['--repo', '--limit'] });
  if (bad) { console.error(bad.message); console.error(USAGE); return 2; }
  const limitArg = val('--limit');
  let limit: number | undefined;
  if (limitArg !== undefined) {
    limit = Number(limitArg);
    if (!Number.isInteger(limit) || limit < 0) { console.error('--limit must be a non-negative integer'); return 2; }
  }
  const { buildProposalPrReport } = await import('../core/improve/proposal-pr-report.js');
  const repo = val('--repo');
  const report = buildProposalPrReport({
    ...(repo ? { repoDir: repo } : {}),
    ...(limit !== undefined ? { limit } : {}),
  });
  if (args.includes('--json')) { console.log(JSON.stringify(report, null, 2)); return report.journal === 'unreadable' ? 1 : 0; }
  if (report.journal === 'missing') {
    console.log('No opened proposal PRs recorded — the journal is missing (propose --open-pr has never run here).');
    return 0;
  }
  if (report.journal === 'unreadable') {
    console.error('! proposal PR journal is unreadable — recorded PRs and their states are unknown');
    return 1;
  }
  console.log(`proposal PRs — ${report.proposals} recorded, ${report.resolution.resolved} state(s) resolved live (limit ${report.resolution.limit})`);
  for (const row of report.rows) {
    const title = row.title ? `  ${row.title.length > 60 ? `${row.title.slice(0, 57)}...` : row.title}` : '';
    console.log(`  ${row.state.padEnd(11)} ${(row.kind ?? 'unclassified').padEnd(22)} ${row.proposalId} ${row.url}${title}`);
  }
  const t = report.tallies;
  console.log(`tallies: open ${t.open} · merged ${t.merged} · closed ${t.closed} · unknown ${t.unknown} · unresolved ${t.unresolved}`);
  for (const k of report.byKind) {
    console.log(`  ${k.kind.padEnd(24)} total ${k.total} — open ${k.open}, merged ${k.merged}, closed ${k.closed}, unknown ${k.unknown}, unresolved ${k.unresolved}`);
  }
  return 0;
}
