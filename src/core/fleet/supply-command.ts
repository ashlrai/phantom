import { homedir } from 'node:os';
import { join } from 'node:path';
import { defaultRunsDir } from './landed-closes-read.js';
import { checkoutRemoteRepos as readCheckoutRemoteRepos } from './repo-identity.js';
import { readSource } from './runs-parked-queue.js';
import { ISSUES_REPO, SUPPLY_REPO_URL, SUPPLY_SPARSE_EXCLUDED, contributorItemFlagged, hasGoodFirstIssueLabel, isGoodFirstIssueItem, phantomCheckoutRoot, planSupply, probeCheckoutElsewhere, probeGhPresence, readIssueMergedRefs, readIssues, readOpenPrIssueRefs, readRoadmap, readTodos, supplyContributorItems, supplyIssueNumber, supplyVettingMarks, vettingMarksSummary, type IssueMergedRefs, type SupplyCandidate, type SupplyContributorItem, type SupplyGhPresence, type SupplyIssueScanDeps, type SupplySource, type SupplyVettingMarks } from './supply.js';
import { CONTRIBUTOR_GUIDE, CONTRIBUTOR_NODE_JOIN_COMMAND, CONTRIBUTOR_READINESS_COMMAND } from '../drive/nodes/contributor.js';
import { FLEET_SUPPLY_DESCRIPTION } from './supply-help.js';

const usage = 'Usage: phm fleet supply --lane <lane> --n <1-100> [--json]\n'
  + '       phm fleet supply --contributor [--n <1-100>] [--skip <n>] [--good-first] [--json]';
// router-queue.md is append-mostly Markdown history; the same 32 MiB bound the
// unfed report and the queue order read it under — over it, dedupe cannot be
// verified and the queue reports unknown rather than suggesting queued work.
const ROUTER_QUEUE_MAX_BYTES = 32 * 1024 * 1024;
// --contributor's default page when --n is absent: enough of the starter
// signals to choose from without dumping the whole scan.
const CONTRIBUTOR_DEFAULT_N = 20;
// The per-issue timeline reads behind mergedRefs run in small parallel
// batches: independent issues, but a full --n page should not open a hundred
// tracker calls at once.
const TIMELINE_CONCURRENCY = 8;

/** The production mergedRefs reader: one anonymous-failure latch shared by
 *  every issue on the page, so a refused anonymous read moves the rest of
 *  the fan-out onto gh instead of spending a doomed request per issue. */
function defaultMergedRefsReader(): (issue: number) => Promise<IssueMergedRefs | null> {
  const anonymousDown = { value: false };
  const scanDeps: SupplyIssueScanDeps = {};
  return issue => readIssueMergedRefs(issue, scanDeps, anonymousDown);
}

/** Name what would let each unknown source read — on the JSON entry's `fix`
 *  field and in the text fix block both work modes print. An unknown source
 *  is a scan that could not be read — never an empty one — so a bare
 *  "unknown" leaves a fresh machine guessing broken-versus-empty. The
 *  GitHub scans share one fix, picked once: the gh-presence probe that
 *  tells "sign in to gh" apart from "install gh first" runs lazily, only
 *  when a GitHub source actually failed, and a probe that cannot complete
 *  keeps the generic fix rather than claiming an absence it cannot prove.
 *  The checkout-local scans split on where they ran: outside a phantom
 *  checkout they never ran at all (the fix is to run inside the clone),
 *  inside one a failed read is a file problem, not a location problem.
 *  Sources outside both sets — the queue file in --lane mode — keep no fix:
 *  their unknown already names a local read the operator can inspect.
 *  A sparse-coded reader rejection arrives with its fix already set —
 *  gatherSupplyCandidates stamps SPARSE_SOURCE_FIX because the cause is
 *  proven, not guessed — and the ??= below leaves it alone rather than
 *  overwriting it with the generic wording. */
function applySourceFixes(sources: Record<string, SupplySource>, checkout: string | null, elsewhere: string | null, deps: SupplyWorkDeps): void {
  const githubUnknown = [...GITHUB_SOURCES].some(name => sources[name]?.status === 'unknown');
  let githubFix = GITHUB_SOURCE_FIX;
  if (githubUnknown) {
    let presence: SupplyGhPresence = 'unknown';
    try { presence = (deps.ghPresence ?? probeGhPresence)(); } catch { /* stays unknown */ }
    if (presence === 'absent') githubFix = GITHUB_SOURCE_FIX_GH_ABSENT;
  }
  for (const [name, source] of Object.entries(sources)) {
    if (source.status !== 'unknown') continue;
    if (GITHUB_SOURCES.has(name)) { source.fix = githubFix; continue; }
    if (name === 'roadmap' || name === 'todos') {
      const what = name === 'roadmap' ? 'the roadmap files (ROADMAP.md or docs/ROADMAP*.md)' : 'the src/ TODO comments';
      // checkout===null means the ancestor walk found no phantom checkout at
      // or above the working directory — but the elsewhere probe may still
      // have found a conventional-location clone, and naming it beats a
      // generic "run from the clone" that sends the reader hunting (or
      // cloning a second copy) for a tree the machine already has. A
      // pre-set fix — the sparse-coded rejection's proven cause — wins.
      source.fix ??= checkout === null
        ? elsewhere !== null
          ? `reads ${what} inside the phantom checkout — a clone exists at ${elsewhere}; run the command from inside it`
          : `reads ${what} inside the phantom checkout — run the command from the clone`
        : `could not read ${what} inside the phantom checkout — check it is readable`;
    }
  }
}

/** The remediation lines both work modes print under their source list —
 *  one per unknown source carrying a fix, matching the JSON entries. */
function unknownSourceFixLines(sources: Record<string, SupplySource>): string[] {
  return Object.entries(sources).flatMap(([name, s]) =>
    s.status === 'unknown' && s.fix !== undefined ? [`  ${name}: ${s.fix}`] : []);
}

/** One source's status line in the text report — `name: count`, `unknown`
 *  when the scan could not read, `available` when a source reports no
 *  count. A GitHub-search source that reported the tracker's `total_count`
 *  adds `of <total> open` after the count: the issues count is only the
 *  supply-marked subset the client-side filter kept, so "5 of 847 open"
 *  reads as thin labeling on a large tracker where a bare "5" would read
 *  as a tiny one. `(partial)` rides last — the same lower-bound marker the
 *  JSON `partial` field carries. */
function sourceStatusLine(name: string, source: SupplySource): string {
  const value = source.status === 'unknown' ? 'unknown' : source.count ?? 'available';
  const total = source.total === undefined ? '' : ` of ${source.total} open`;
  return `${name}: ${value}${total}${source.partial === true ? ' (partial)' : ''}`;
}
// CONTRIBUTOR_GUIDE and CONTRIBUTOR_READINESS_COMMAND come from
// drive/nodes/contributor.ts — the canonical contributor-surface constants —
// so this report names the same walkthrough doc and readiness command the
// contributor plan, every verb answer and `phm node join`'s reply carry,
// never a drifted copy.
// The remediation an unknown GitHub-backed source names: every one of them
// reads through the same two transports — the anonymous REST read, then
// `gh api` — so a single fix covers issues, prs and timelines. Signing in
// is the durable fix; a retry covers a rate-limit window that resets.
const GITHUB_SOURCE_FIX = 'the GitHub scan could not be read — it uses the anonymous REST read or `gh api` under `gh auth login`; retry, or sign in to gh';
// The same remediation when the gh probe proves the binary is not installed
// at all: "sign in to gh" is impossible advice there, so the fix names the
// install before the login. The retry stays — the anonymous REST read needs
// no gh, and its rate-limit window still resets.
const GITHUB_SOURCE_FIX_GH_ABSENT = 'the GitHub scan could not be read — it uses the anonymous REST read or `gh api` under `gh auth login`; gh is not installed on this machine — install gh from https://cli.github.com and run `gh auth login`, or retry once an anonymous rate-limit window resets';
const GITHUB_SOURCES = new Set(['issues', 'prs', 'timelines']);
// The remediation a checkout-local source names when its reader rejected
// with SUPPLY_SPARSE_EXCLUDED: git's index marks the scanned files
// skip-worktree, so they exist in the repo but sparse-checkout (or a
// manual `git update-index --skip-worktree`) never wrote them to this
// disk — "check it is readable" would misdiagnose, since nothing is
// unreadable, the files are absent. `git sparse-checkout disable` is the
// materialize fix the contributor tree verdict already names; re-cloning
// without --sparse covers a stale index or manual bits the same way.
const SPARSE_SOURCE_FIX: Record<string, string> = {
  roadmap: 'the roadmap files (ROADMAP.md or docs/ROADMAP*.md) are marked skip-worktree in this checkout\'s index — sparse-checkout or a manual exclusion keeps them off disk, so the scan cannot verify them; run `git sparse-checkout disable` inside the checkout or re-clone without --sparse, then re-run',
  todos: 'the src/ files carrying TODO markers are marked skip-worktree in this checkout\'s index — sparse-checkout or a manual exclusion keeps them off disk, so the scan cannot verify them; run `git sparse-checkout disable` inside the checkout or re-clone without --sparse, then re-run',
};
// The remediation a checkout whose remotes prove no upstream tracking needs
// named once on the report: the same divergence that withholds
// checkout-local blob URLs also means this checkout cannot be the
// contribution clone — the flow's verify-changed step diffs against
// origin/master, and the documented layout pins origin to the upstream
// repo, not the fork a first-time contributor naturally clones. The fix
// names the doc carrying that layout so a --json consumer need not infer
// it from checkoutRemotes alone.
const CHECKOUT_REMOTE_FIX = `no remote tracks ${ISSUES_REPO} — the contribution flow needs origin to be https://github.com/${ISSUES_REPO}.git because \`node scripts/verify-changed.mjs\` diffs against origin/master; clone upstream as origin per ${CONTRIBUTOR_GUIDE}`;

interface SupplyWorkDeps {
  /** Runs root holding queue/router-queue.md. Default: ASHLR_RUNS_DIR, else ~/.ashlr-runs. */
  runsDir?: string;
  readIssues?: typeof readIssues;
  readRoadmap?: typeof readRoadmap;
  readTodos?: typeof readTodos;
  /** The open-PR closing-reference scan behind both modes' in-flight verdicts: --contributor marks claimed issues on its items, --lane excludes them from the READY lines it suggests. The caller's deps.total latch carries the tracker's reported open-PR total_count onto sources.prs.total the same way deps.incomplete carries partial. Default: readOpenPrIssueRefs(). */
  readPrRefs?: typeof readOpenPrIssueRefs;
  /** Per-issue merged-PR reference read behind both modes' landed-work verdicts: --contributor marks the emitted page's issues mergedRefs, --lane reads every open issue candidate's timeline to demote possibly-landed work behind verified-clean supply. The issue number in, the merged PRs that cross-referenced it plus whether the timeline walk finished inside its page bound, or null when the timeline cannot be read. Default: readIssueMergedRefs over the live transports, one shared anonymous-failure latch across the reads. */
  readMergedRefs?: (issue: number) => Promise<IssueMergedRefs | null>;
  /** This machine's gh presence verdict, read only when a GitHub-backed source reports unknown: 'ok' installed, 'absent' provably not, 'unknown' the check could not complete — which keeps the generic fix rather than claiming an absence it cannot prove. Default: probeGhPresence(). */
  ghPresence?: () => SupplyGhPresence;
  /** Resolves the phantom checkout containing the working directory; null outside one. Default: phantomCheckoutRoot(process.cwd()). */
  checkoutRoot?: (startDir: string) => Promise<string | null>;
  /** The conventional-location phantom-checkout probe, run only when checkoutRoot resolves none: the same bounded candidate read `phm node contributor status` applies for its foundElsewhere hint. Its find never changes a source verdict — the unknown-source fix only names the path — so a missing or failed probe degrades to the generic fix, never a guessed location. Default: probeCheckoutElsewhere over the real home and cwd. */
  checkoutElsewhere?: (home: string, cwd: string) => Promise<string | null>;
  /** The GitHub `owner/name`s the resolved checkout's git remotes point at — every remote's fetch and push url, deduped. --contributor reads it to decide whether checkout-local items may carry the canonical blob URL: a checkout whose remotes name only other repositories (a fork-only clone) would pair local file:line content with an upstream link that may not carry it, so those items keep only their `ref` and the report names the remotes under `checkoutRemotes`. An empty list — no .git, unreadable config, or no GitHub remote — is "no canonical evidence either way", not proof of divergence, so the links stay. Default: checkoutRemoteRepos (a bounded .git/config read, never a git subprocess). */
  checkoutRemoteRepos?: (root: string) => string[] | Promise<string[]>;
}

/** The three supply scans every mode shares: open starter issues plus the
 * checkout-local ROADMAP/TODO sources, which report unknown outside a
 * phantom checkout. Every emitted line is stamped repo=phantom, so the
 * checkout-local sources may only read a phantom tree: the working directory
 * can sit inside the checkout at any depth, or inside a foreign repository
 * entirely — work borrowed from another project's ROADMAP.md or src/ tree
 * would be mislabeled repo=phantom. */
async function gatherSupplyCandidates(deps: SupplyWorkDeps): Promise<{ sources: Record<string, SupplySource>; candidates: SupplyCandidate[]; checkout: string | null; checkoutElsewhere: string | null }> {
  const sources: Record<string, SupplySource> = {};
  const candidates: SupplyCandidate[] = [];
  const checkout = await (deps.checkoutRoot ?? phantomCheckoutRoot)(process.cwd());
  // The elsewhere probe runs only on the absent ancestor verdict — the same
  // boundary status's foundElsewhere keeps — and its find is a fix-text hint,
  // never a substitute read: checkout-local sources stay unknown outside a
  // checkout either way. A probe failure degrades to no hint rather than
  // sinking the scan.
  let checkoutElsewhere: string | null = null;
  if (checkout === null) {
    try {
      checkoutElsewhere = await (deps.checkoutElsewhere ?? probeCheckoutElsewhere)(homedir(), process.cwd());
    } catch { checkoutElsewhere = null; }
  }
  const outside = () => Promise.reject<SupplyCandidate[]>(new Error('cwd is outside a phantom checkout'));
  // The issues scan's completeness latch: GitHub flags a timed-out search
  // with incomplete_results, and the report must say the returned rows are
  // a lower bound on the matching set rather than proof of coverage. A
  // stubbed reader never sets it — a stub defines the complete scan.
  const issuesIncomplete = { value: false };
  // The same scan's reported-total latch: the tracker's total_count is the
  // whole open-issue count the client-side supply filter narrowed `count`
  // down from, so the report can say "5 of 847" instead of letting a thin
  // supply list read as a tiny tracker. Only the issues query gets the
  // latch — the other sources have no tracker total to report.
  const issuesTotal = { value: null as number | null };
  const scans = await Promise.allSettled([
    (deps.readIssues ?? readIssues)({ incomplete: issuesIncomplete, total: issuesTotal }),
    checkout === null ? outside() : (deps.readRoadmap ?? readRoadmap)(checkout),
    checkout === null ? outside() : (deps.readTodos ?? readTodos)(checkout),
  ]);
  for (const [i, name] of ['issues', 'roadmap', 'todos'].entries()) {
    const scan = scans[i]!;
    // A reader that rejected with SUPPLY_SPARSE_EXCLUDED proved its cause —
    // the scanned files are skip-worktree, present in the repo but never
    // materialized on this disk — so the source carries the sparse fix
    // now; applySourceFixes' ??= leaves it in place. Every other rejection
    // keeps no fix here and takes the generic wording there.
    const sparseFix = scan.status === 'rejected' &&
      (scan.reason as NodeJS.ErrnoException | null)?.code === SUPPLY_SPARSE_EXCLUDED
      ? SPARSE_SOURCE_FIX[name] : undefined;
    sources[name] = scan.status === 'fulfilled'
      ? { status: 'ok', count: scan.value.length,
          ...(name === 'issues' && issuesTotal.value !== null ? { total: issuesTotal.value } : {}),
          ...(name === 'issues' && issuesIncomplete.value ? { partial: true as const } : {}) }
      : { status: 'unknown', count: null, ...(sparseFix === undefined ? {} : { fix: sparseFix }) };
    if (scan.status === 'fulfilled') candidates.push(...scan.value);
  }
  return { sources, candidates, checkout, checkoutElsewhere };
}

/** --json answers every usage failure with the standard command envelope on
 *  stdout — the same {schemaVersion, command, error:{code,message,fix}}
 *  shape the node, org, fleet-usage and capacity verbs print — so a --json
 *  consumer never parses prose on stderr for the failure verdict. This
 *  command is the work-discovery surface an outside contributor's agent
 *  runs first, so a malformed flag must still answer typed. `message` is
 *  the same refusal text stderr prints — the usage plus any flag-conflict
 *  note — the fleet-usage/capacity precedent of carrying the usage in
 *  `message`, with `fix` naming the --help that prints it; text mode and
 *  every exit code are unchanged. The command is read-only in every mode,
 *  so the envelope carries the same readOnly marker the success reports
 *  do. */
function supplyUsageFail(json: boolean, message: string): number {
  if (json) console.log(JSON.stringify({ schemaVersion: 1, command: 'supply', readOnly: true,
    error: { code: 'usage', message, fix: 'Run: phm fleet supply --help' } }));
  else console.error(message);
  return 2;
}

export async function cmdFleetSupplyWork(args: string[], deps: SupplyWorkDeps = {}): Promise<number> {
  // --help/-h print usage and exit 0 wherever they appear — the same help
  // contract every other verb keeps (`phm node contributor status --help`,
  // `phm org show --help`, ...). Only the sole-argument form was honored
  // here, so `phm fleet supply --contributor --help` — the work-discovery
  // command the contributor plan and report footer point an outside
  // contributor's agent at — read as a usage error instead of help. The
  // flag can never be a legitimate value: lane ids and --n spellings both
  // reject it, so an exact-token match wins in any position, before or
  // after the mode flags. A valued spelling (--help=x) stays an argument
  // error in the loop below. The work usage leads, then the same full
  // description `phm fleet supply --help` prints — a bare two-line skeleton
  // left the contributor's agent guessing what --contributor, --skip and the
  // report fields mean, so the shared reference answers it instead.
  if (args.includes('--help') || args.includes('-h')) { console.log(`${usage}\n${FLEET_SUPPLY_DESCRIPTION}`); return 0; }
  let lane = '', n = 0, json = false, contributor = false, laneSeen = false, skip = -1, goodFirst = false;
  // The --json request is read off raw argv, not the loop's `json`: a bad
  // --n/--skip value or an unknown flag fails validation before a later
  // --json token is ever consumed, and the usage envelope must still answer
  // for the caller that asked for JSON. On the success path the two reads
  // agree — a second bare --json is itself a usage error.
  const jsonAsked = args.includes('--json');
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    // --flag=value spells the same flag as --flag value — the form the node,
    // org, nodes, pool and unfed parsers already take (fleet-unfed.ts). A
    // valued flag keeps its space form too, so mixed spellings in one
    // invocation parse identically.
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    if (name === '--json' && inline === undefined && !json) json = true;
    else if (name === '--contributor' && inline === undefined && !contributor) contributor = true;
    else if (name === '--good-first' && inline === undefined && !goodFirst) goodFirst = true;
    else if (name === '--lane' && !laneSeen) { laneSeen = true; lane = inline ?? args[++i] ?? ''; }
    else if (name === '--n' && !n) {
      const raw = inline ?? args[i + 1];
      if (raw === undefined || !/^[1-9]\d{0,2}$/.test(raw)) return supplyUsageFail(jsonAsked, usage);
      n = Number(raw);
      if (inline === undefined) i++;
    }
    else if (name === '--skip' && skip === -1) {
      // --skip pages the --contributor ranked list: a non-negative offset
      // into the same order --n bounds, so `--skip 20 --n 20` reads items
      // 21-40 of the identical ranking the first page showed. 0 is a valid
      // explicit first page; the six-digit bound keeps the offset an
      // index, never a page number or a byte count.
      const raw = inline ?? args[i + 1];
      if (raw === undefined || !/^(0|[1-9]\d{0,5})$/.test(raw)) return supplyUsageFail(jsonAsked, usage);
      skip = Number(raw);
      if (inline === undefined) i++;
    }
    else return supplyUsageFail(jsonAsked, usage);
  }
  if (contributor) {
    // --contributor lists work for an outside contributor: there is no fleet
    // lane to hint, so --lane has no meaning beside it and is refused rather
    // than silently ignored. --n is optional here (it bounds the lane mode's
    // emitted lines); absent means the default page.
    if (laneSeen) {
      return supplyUsageFail(jsonAsked, `${usage}\n--contributor lists open work for an outside contributor; it takes no --lane.`);
    }
    if (n > 100) return supplyUsageFail(jsonAsked, usage);
    const limit = n === 0 ? CONTRIBUTOR_DEFAULT_N : n;
    // --skip offsets the same ranked page --n bounds: the first page is the
    // default (skip 0), and a later --skip reads the next window of the
    // identical order, so a contributor reaches supply ranked past the
    // first --n items instead of `available` naming work no flag emitted.
    const pageSkip = skip === -1 ? 0 : skip;
    // The PR scan runs beside the candidate gather: an issue an open pull
    // request already closes is claimed work, so the report marks it in-flight
    // rather than letting the next contributor start a duplicate. A failed
    // scan degrades the same way every supply source does — sources.prs
    // reports unknown and no item carries a mark it cannot prove. A scan
    // GitHub flagged incomplete still returns real rows, so it reports ok
    // with partial — the in-flight marks are a lower bound on the claims.
    const prsIncomplete = { value: false };
    // The same reported-total latch the issues scan carries, fresh per scan:
    // the PR query's total_count is the tracker's open-PR count, so a partial
    // or row-skipping scan reads "57 of 340 open" — how much of the in-flight
    // check the marks could miss — instead of a bare count that looks like
    // full coverage. A stubbed reader that ignores deps leaves it null and
    // the field stays absent, never a guessed total.
    const prsTotal = { value: null as number | null };
    const [gathered, prRefs] = await Promise.all([
      gatherSupplyCandidates(deps),
      (deps.readPrRefs ?? readOpenPrIssueRefs)({ incomplete: prsIncomplete, total: prsTotal }).catch((): null => null),
    ]);
    const { sources, candidates: scanned, checkout, checkoutElsewhere } = gathered;
    // --good-first narrows the whole scan to the maintainer's starter mark before
    // any ranking or marking: only issue candidates carrying the label survive
    // (roadmap/TODO suggestions carry no labels), so timeline reads, marks, the
    // page and available/emitted/gap all describe the filtered pool. Source
    // counts stay the unfiltered scan's.
    const candidates = goodFirst ? scanned.filter(candidate => hasGoodFirstIssueLabel(candidate.labels)) : scanned;
    sources.prs = prRefs === null
      ? { status: 'unknown', count: null }
      : { status: 'ok', count: prRefs.scanned,
          ...(prsTotal.value !== null ? { total: prsTotal.value } : {}),
          ...(prsIncomplete.value ? { partial: true as const } : {}) };
    // Dedupe and rank the whole candidate set once — items can never outnumber
    // candidates, so candidates.length is already an unbounded page — then take
    // the requested slice. `available` is the full pickable supply: without it a
    // page that fills --n reads identically whether the scan found exactly that
    // many items or many more, and a contributor cannot tell --n 100 would show
    // work this page hid.
    //
    // Checkout-local items link the file's blob URL on the named repo — but
    // that link resolves on ashlrai/phantom@master, so it is only honest when
    // the checkout the local sources read from actually tracks that repo. A
    // fork-only clone passes phantomCheckoutRoot's package.json test while its
    // ROADMAP/TODO content may diverge from upstream, so its remotes naming
    // only other repositories withhold the link: the item keeps its `ref`
    // pointer and the report names the remotes under `checkoutRemotes`. An
    // empty remote read — no .git, unreadable config, or no GitHub remote —
    // is no canonical evidence either way, not proof of divergence, so the
    // links stay exactly as before. The read is a bounded .git/config parse,
    // never a git subprocess, and a failure degrades to the same empty list.
    const checkoutRemotes = checkout === null ? undefined
      : await Promise.resolve((deps.checkoutRemoteRepos ?? readCheckoutRemoteRepos)(checkout)).catch(() => [] as string[]);
    // Withheld only on positive divergence evidence: the checkout's remotes
    // resolved to GitHub repos and none is the canonical one. An empty read
    // (no .git, unreadable config, no GitHub remote) is no evidence either
    // way, so it keeps the links.
    const checkoutUrlsWithheld = checkoutRemotes !== undefined && checkoutRemotes.length > 0 &&
      !checkoutRemotes.some(repo => repo.toLowerCase() === ISSUES_REPO);
    // The landed-work half of the vetting — the same per-issue timeline read
    // --lane runs before its page bound, here covering every issue candidate
    // because the ranking needs the verdict before items are ordered: an
    // issue whose work arrived through a reference that was never a closing
    // keyword stays open and unclaimed, so the open-PR scan cannot see it —
    // but its timeline records every merged PR that mentioned it.
    // Candidates carrying refs demote behind verified-clean supply in
    // supplyContributorItems and keep their per-item merged-PR caveat — a
    // merged-PR mention is weaker evidence than an open closing claim, so
    // nothing drops: when clean supply runs short the landed item still
    // lists, last. Reads run in the same small parallel batches; an
    // unreadable or page-bound-truncated timeline leaves the candidate
    // unmarked — unknown stays unknown, never a guessed verdict — and names
    // the issue under mergedRefsUnknown so an absent mark never reads as
    // verified-clean.
    const issueNumbers = [...new Set(candidates.map(candidate => supplyIssueNumber(candidate.source)).filter((n): n is number => n !== null))];
    const readMerged = deps.readMergedRefs ?? defaultMergedRefsReader();
    const mergedByIssue = new Map<number, IssueMergedRefs>();
    const mergedUnknown: number[] = [];
    let timelinesRead = 0;
    for (let i = 0; i < issueNumbers.length; i += TIMELINE_CONCURRENCY) {
      await Promise.all(issueNumbers.slice(i, i + TIMELINE_CONCURRENCY).map(async issue => {
        const res = await readMerged(issue).catch(() => null);
        if (res === null) { mergedUnknown.push(issue); return; }
        timelinesRead++;
        mergedByIssue.set(issue, res);
        // A truncated walk still found real merged references — they demote —
        // but pages past the bound were never read, so the issue's
        // landed-work verdict stays open alongside the unreadable ones.
        if (res.truncated) mergedUnknown.push(issue);
      }));
    }
    // Every checked issue's timeline read cleanly → ok with the count read;
    // none could be read → unknown, never a guessed "nothing merged". A
    // partial read still reports ok with the real count of reads that
    // returned — mergedRefsUnknown names the issues whose check did not
    // complete (unreadable, or cut off at the page bound), so a missing
    // mergedRefs entry is never mistaken for a verified-clean one. That same
    // non-empty unknown set marks the source partial: the landedRefs
    // demotion and mergedRefs marks derived from it are a lower bound on the
    // references that exist, the same lower-bound reading a partial issues
    // or prs scan carries — the per-issue names stay on mergedRefsUnknown,
    // the flag is the aggregate.
    sources.timelines = issueNumbers.length === 0 || timelinesRead > 0
      ? { status: 'ok', count: timelinesRead,
          ...(mergedUnknown.length > 0 ? { partial: true as const } : {}) }
      : { status: 'unknown', count: null };
    applySourceFixes(sources, checkout, checkoutElsewhere, deps);
    const supply = candidates.map(candidate => {
      const issue = supplyIssueNumber(candidate.source);
      if (issue === null) return candidate;
      const res = mergedByIssue.get(issue);
      return res !== undefined && res.refs.length > 0 ? { ...candidate, landedRefs: res.refs } : candidate;
    });
    const ranked = supplyContributorItems(supply, supply.length, { checkoutItemUrls: !checkoutUrlsWithheld });
    const items = ranked.slice(pageSkip, pageSkip + limit);
    // The window this page covers ends at pageSkip + emitted; when ranked
    // supply runs past it, nextSkip names the --skip that reads the
    // following window — the JSON half of the text footer's paging hint, so
    // a --json consumer pages the same ranked list without re-deriving the
    // offset arithmetic. Absent on the last page (and on an empty page
    // skipped past the end), where no further window exists.
    const pageEnd = pageSkip + items.length;
    const moreAvailable = ranked.length > pageEnd;
    // Only the emitted page can be marked: an in-flight issue beyond --n is
    // not listed, so its refs would be noise. Issue numbers join through the
    // same `GitHub issue #N` ref spelling supplyContributorItems emits.
    // `claimActivity` rides each entry when the scan verified a claiming
    // PR's `updated_at`: the freshest update among them is the claim's
    // freshness read — a live claim to check carefully versus one untouched
    // for months that reads as possibly abandoned. Absent stays absent: a
    // stubbed or timestamp-less scan reports no recency, never a guessed date.
    const inFlight = prRefs === null ? [] : items.flatMap(item => {
      const issue = supplyIssueNumber(item.ref);
      const prs = issue === null ? undefined : prRefs.refs.get(issue);
      if (issue === null || prs === undefined || prs.length === 0) return [];
      const claimActivity = prRefs.claimActivity?.get(issue);
      return [{ issue, prs: [...prs].sort((a, b) => a - b),
        ...(claimActivity === undefined ? {} : { claimActivity }) }];
    });
    // The mergedRefs report names every checked candidate found with merged
    // references — the same coverage --lane reports — so the demotion's
    // evidence stays inspectable even for issues the page bound kept off
    // the list; each entry's `truncated` flag admits a page-bound walk
    // found only part of the reference set, and mergedRefsUnknown names the
    // checked issues whose timeline did not complete.
    const mergedRefs = [...mergedByIssue.entries()].flatMap(([issue, res]) => res.refs.length === 0 ? [] : [{
      issue, prs: [...res.refs].sort((a, b) => a - b),
      ...(res.truncated ? { truncated: true as const } : {}),
    }]).sort((a, b) => a.issue - b.issue);
    // The same timeline walk's closed-unmerged half: a pull request that
    // referenced the issue and closed without merging is a completed attempt
    // that did not land — for a still-open issue the work either arrived
    // another way or the approach was rejected, so it is check-first
    // evidence, never a landed-work verdict and never a demotion. The
    // report names every checked candidate carrying one under `unmergedRefs`
    // — the same coverage mergedRefs keeps — so the attempt evidence stays
    // inspectable even for issues the page bound kept off the list; each
    // entry's `truncated` flag admits a page-bound walk found only part of
    // the reference set.
    const unmergedRefs = [...mergedByIssue.entries()].flatMap(([issue, res]) =>
      res.unmerged === undefined || res.unmerged.length === 0 ? [] : [{
        issue, prs: [...res.unmerged].sort((a, b) => a - b),
        ...(res.truncated ? { truncated: true as const } : {}),
      }]).sort((a, b) => a.issue - b.issue);
    const mergedUnknownSorted = [...new Set(mergedUnknown)].sort((a, b) => a - b);
    // The tracker vetting marks --lane demotes behind verified supply also
    // rank the contributor page: an issue the tracker has assigned, locked,
    // triage-held or labelled not-workable is weaker supply than
    // verified-clean or possibly-landed work — the marks can be stale, so
    // supplyContributorItems demotes rather than drops, trailing even
    // landed items, and the item's own mark fields carry the evidence. The
    // report names every checked issue candidate carrying marks under
    // `flagged` — the same coverage mergedRefs keeps for checks the page
    // bound held off the list — so the held-back doubt stays visible
    // instead of reading as a silent shrink of `available`. Only issue
    // refs can carry tracker marks; checkout-local candidates have no
    // issue row.
    const flaggedByIssue = new Map<number, SupplyVettingMarks>();
    for (const candidate of supply) {
      const issue = supplyIssueNumber(candidate.source);
      if (issue === null) continue;
      const marks = supplyVettingMarks(candidate);
      if (marks !== null) flaggedByIssue.set(issue, marks);
    }
    const flagged = [...flaggedByIssue.entries()].sort((a, b) => a[0] - b[0])
      .map(([issue, marks]) => ({ issue, ...marks }));
    // The per-item marks: the same vetting evidence the report-level
    // inFlight, mergedRefs and mergedRefsUnknown arrays carry keyed by
    // issue number, repeated on each emitted item so a --json consumer
    // reads claimed, possibly-landed and check-incomplete straight off
    // the item instead of parsing `ref` back into a number and joining
    // three report arrays — the joins text mode prints inline for free.
    // Only emitted items are stamped: an issue past the page bound lists
    // nowhere, so its marks would be noise (the report arrays still cover
    // every checked candidate). Checkout-local items have no issue number
    // and never carry them; a failed PR scan leaves inFlight empty, so its
    // items carry no claim marks — unknown stays unknown, never a guessed
    // clean bill.
    const inFlightByIssue = new Map(inFlight.map(entry => [entry.issue, entry]));
    const landedByIssue = new Map(mergedRefs.map(entry => [entry.issue, entry]));
    const unmergedByIssue = new Map(unmergedRefs.map(entry => [entry.issue, entry]));
    const unknownByIssue = new Set(mergedUnknownSorted);
    // The whole-supply verdict the per-item marks cannot state: when every
    // ranked candidate sits in a doubt set — possibly-landed, tracker-
    // flagged, or carrying an unfinished merged-reference check — no
    // verified-clean item exists anywhere in the supply, so the page reads
    // as exhausted clean work rather than a list of equal options. Doubt
    // matches the tier partition exactly: contributorItemFlagged is the
    // flagged verdict supplyContributorItems applied, a mergedRefs entry
    // holding at least one positive PR number is the landed verdict (the
    // same filter landedPrs applies to candidate.landedRefs), and an issue
    // under mergedRefsUnknown has no finished landed-work check, so its
    // clean-tier slot is unverified rather than verified-clean. A
    // checkout-local item carries no issue row and reads clean-tier, so
    // local supply keeps the verdict off whenever it exists.
    const noCleanSupply = ranked.length > 0 && ranked.every(item => {
      const issue = supplyIssueNumber(item.ref);
      if (issue === null) return false;
      if (contributorItemFlagged(item) || unknownByIssue.has(issue)) return true;
      const landed = landedByIssue.get(issue);
      return landed !== undefined && landed.prs.some(pr => Number.isInteger(pr) && pr > 0);
    });
    const markedItems: SupplyContributorItem[] = items.map(item => {
      const issue = supplyIssueNumber(item.ref);
      if (issue === null) return item;
      const flight = inFlightByIssue.get(issue);
      const landed = landedByIssue.get(issue);
      const attempted = unmergedByIssue.get(issue);
      const unknown = unknownByIssue.has(issue);
      if (flight === undefined && landed === undefined && attempted === undefined && !unknown) return item;
      return {
        ...item,
        ...(flight === undefined ? {} : {
          inFlightPrs: flight.prs,
          ...(flight.claimActivity === undefined ? {} : { claimActivity: flight.claimActivity }),
        }),
        ...(landed === undefined ? {} : { landedRefs: landed.prs }),
        // The closed-unmerged attempts ride beside the landed marks the same
        // way: repeated from the report's unmergedRefs entry so a --json
        // consumer reads the prior-attempt evidence off the item itself.
        // Unlike landedRefs it never demotes — a PR closed unmerged landed
        // nothing, so the item keeps its tier and the mark is check-first
        // evidence only.
        ...(attempted === undefined ? {} : { unmergedRefs: attempted.prs }),
        ...(unknown ? { mergedRefsUnknown: true as const } : {}),
      };
    });
    // The report names the tracker every repo-relative string in it resolves
    // against — `guide`, and any consumer-built path from an item's `ref` —
    // the same repo/repoUrl pair the contributor plan carries for its doc
    // paths, so a --json reader on a machine with no clone never guesses
    // which repository the pointers belong to. `guideUrl` is `guide`'s
    // fetchable URL on the default branch, the specUrl/url pairing the plan's
    // paths carry.
    // `checkoutElsewhere` rides only when the working directory sits outside
    // every phantom checkout but the conventional-location probe still found
    // a clone: the checkout-local sources stayed unknown (they read only a
    // checkout containing cwd), and this names the existing clone the
    // unknown-source fix points at — the same foundElsewhere hint
    // `phm node contributor status` reports, so a --json consumer need not
    // parse fix prose to learn where to `cd`.
    // `checkoutRemotes` names the GitHub repos the checkout's git remotes
    // resolve to, present whenever the local sources ran (checkout !== null)
    // — the evidence behind the blob-URL decision: a list naming only other
    // repositories is why checkout-local items carry no `url`, while a list
    // containing ashlrai/phantom or empty (no GitHub remote proven) is why
    // they do. Absent only when no checkout-local source ran.
    const report = { schema: 'fleet.supply-contributor.v1', readOnly: true, repo: ISSUES_REPO, repoUrl: SUPPLY_REPO_URL,
      guide: CONTRIBUTOR_GUIDE, guideUrl: `${SUPPLY_REPO_URL}/blob/master/${CONTRIBUTOR_GUIDE}`,
      // `readiness` names the read-only command that reports this machine's
      // contributor-readiness verdicts — the "is my machine ready" check the
      // contributor plan, every verb answer and `phm node join`'s reply all
      // carry as `readiness`. This report is the work-discovery surface a
      // contributor lands on, so it names the readiness read back the same
      // way it names `guide`: a --json consumer that stops here still gets
      // the runnable pointer instead of discovering `status` by running it.
      readiness: CONTRIBUTOR_READINESS_COMMAND,
      // `nodeJoin` names the works-today compute enrollment — the standalone
      // node join every contributor --json surface carries as `nodeJoin`
      // (CONTRIBUTOR_NODE_JOIN_COMMAND). This report lists the code
      // contribution path but said nothing about the other self-serve
      // contribution a contributor can make — offering this machine's
      // compute — so a --json consumer that stops here got the work list,
      // the walkthrough and the readiness read, yet no runnable "join as a
      // node" pointer until it ran the contributor plan. Naming it here
      // keeps the report's pointer set the same one every other surface
      // answers with.
      nodeJoin: CONTRIBUTOR_NODE_JOIN_COMMAND,
      ...(checkoutElsewhere === null ? {} : { checkoutElsewhere }),
      ...(checkoutRemotes === undefined ? {} : { checkoutRemotes }),
      // `checkoutRemoteFix` rides only the withheld verdict: the same
      // remotes that prove no upstream tracking also mean this checkout
      // cannot be the contribution clone (verify-changed diffs against
      // origin/master), so the report names the remediation the way an
      // unknown source's `fix` does — absent on every other remote read,
      // where no divergence was proven.
      ...(checkoutUrlsWithheld ? { checkoutRemoteFix: CHECKOUT_REMOTE_FIX } : {}),
      requested: limit, skip: pageSkip, emitted: items.length, available: ranked.length, gap: limit - items.length,
      // goodFirst echoes the filter so a consumer reads the counts as the marked
      // pool's; absent on the unfiltered report.
      ...(goodFirst ? { goodFirst: true as const } : {}),
      // nextSkip rides only when a further window exists: skip+emitted is
      // the offset the next page starts at, absent on the last page so an
      // empty/absent field never reads as "page again from zero".
      ...(moreAvailable ? { nextSkip: pageEnd } : {}),
      sources, items: markedItems, inFlight, mergedRefs, mergedRefsUnknown: mergedUnknownSorted, unmergedRefs, flagged };
    if (json) { console.log(JSON.stringify(report)); return 0; }
    for (const item of markedItems) {
      console.log(`${item.ref} — ${item.title}`);
      if (item.url !== undefined) console.log(`  ${item.url}`);
      // The issue's opening rides under its URL: the bounded preview the
      // contributor or their agent reads to judge the work before fetching
      // the full issue page — real tracker text, cut honestly with '…'.
      if (item.excerpt !== undefined) console.log(`  ${item.excerpt}`);
      // The issue's own labels print under the URL: the maintainer-applied
      // starter curation ('good first issue', 'help wanted') is what the
      // contributor weighs when picking work, so it stays visible on the item.
      if (item.labels !== undefined && item.labels.length > 0) console.log(`  labels: ${item.labels.join(', ')}`);
      // The activity triple prints under the labels: filed-at, last-touched
      // and comment count are the freshness signal that separates live work
      // from an issue untouched since it was filed — real tracker data the
      // scan already read, printed only for the fields that validated. The
      // reaction count rides the same line but only when positive: it is
      // the community-interest signal ("votes as evidence"), and zero
      // reactions is the unremarkable default every unloved issue shares,
      // while a positive total is worth a reader's eye.
      if (item.createdAt !== undefined || item.updatedAt !== undefined || item.commentCount !== undefined
        || (item.reactionCount !== undefined && item.reactionCount > 0)) {
        const parts: string[] = [];
        if (item.createdAt !== undefined) parts.push(`opened ${item.createdAt.slice(0, 10)}`);
        if (item.updatedAt !== undefined) parts.push(`last activity ${item.updatedAt.slice(0, 10)}`);
        if (item.commentCount !== undefined) parts.push(`${item.commentCount} comment${item.commentCount === 1 ? '' : 's'}`);
        if (item.reactionCount !== undefined && item.reactionCount > 0) parts.push(`${item.reactionCount} reaction${item.reactionCount === 1 ? '' : 's'}`);
        console.log(`  ${parts.join(', ')}`);
      }
      // The author association prints beside the descriptive metadata:
      // who filed the issue — a project member or a community report — is
      // the provenance half of the trust signals, real tracker data the
      // scan already read, printed only when it validated.
      if (item.authorAssociation !== undefined) {
        console.log(`  author association: ${item.authorAssociation}`);
      }
      // The scan's instruction rides the item verbatim — the "Fixes #N"
      // closing reference a merged pull request needs — printed before the
      // in-flight caveat so the mark still closes the item block.
      if (item.guidance !== undefined) console.log(`  ${item.guidance}`);
      // Printed after the issue URL so the mark reads as a caveat on the
      // finished item block, not part of the title line. At most three PR
      // links show; the JSON report always carries the full list. The
      // claim's verified last-activity date rides the mark as a
      // parenthetical — the freshness half of "check before duplicate
      // work": a live claim and a possibly abandoned one stop reading
      // identically.
      const issue = supplyIssueNumber(item.ref);
      const flight = issue === null ? undefined : inFlightByIssue.get(issue);
      if (flight !== undefined) {
        const shown = flight.prs.slice(0, 3);
        const claimActivity = flight.claimActivity;
        console.log(`  in flight: ${shown.map(pr => `PR #${pr} https://github.com/${ISSUES_REPO}/pull/${pr}`).join(', ')}${flight.prs.length > shown.length ? ` +${flight.prs.length - shown.length} more` : ''}${claimActivity === undefined ? '' : ` (claim activity ${claimActivity.slice(0, 10)})`} — an open pull request already claims this issue; check it before starting duplicate work`);
      }
      // The assignment mark prints with the claimed-work caveats: the tracker
      // itself names an owner, so the issue may already be taken — the
      // assignee identities stay on the issue page (the mark is a boolean,
      // never a handle in the report), and the contributor checks the issue
      // and its comments before starting.
      if (item.assigned === true) {
        console.log('  assigned on the tracker — someone may already own this issue; check the assignee and comments before starting');
      }
      // The lock mark prints with the tracker-state caveats: the
      // conversation is closed to new comments, so the contributor cannot
      // ask clarifying questions or report problems on the issue — the
      // issue text and its existing comments are all the information
      // there is, and they are read before starting, not after.
      if (item.locked === true) {
        console.log('  conversation locked on the tracker — commenting is disabled, so you cannot ask questions there; read the issue and its comments before starting');
      }
      // The triage hold mark prints with the readiness caveats: a hold label
      // ('needs-info', 'needs-triage') beside a supply label means the ready
      // marks may be stale or the report is being re-triaged, so the
      // contributor checks the issue and its latest comments before
      // investing — the same check-first reading `assigned` carries.
      if (item.triageHold !== undefined && item.triageHold.length > 0) {
        console.log(`  triage hold: ${item.triageHold.join(', ')} — this issue may not be ready yet; check it and its latest comments before starting`);
      }
      // The not-workable mark prints with the readiness caveats: a close-out
      // label ('duplicate', 'invalid', 'question', 'wontfix') beside a supply
      // label means the tracker itself may already have judged this issue
      // unpickable — the ready marks can be stale or the negative mark can
      // be, and either way the contributor checks before investing, the
      // same check-first reading `triageHold` carries.
      if (item.notWorkable !== undefined && item.notWorkable.length > 0) {
        console.log(`  not workable: ${item.notWorkable.join(', ')} — the tracker may already have judged this issue unpickable; check it and its latest comments before starting`);
      }
      // The landed-work mark prints last: merged PRs that referenced the
      // issue without closing it mean related work may already be on master,
      // so the contributor verifies what remains instead of redoing it. A
      // page-bound-truncated walk found only part of the timeline, so its
      // list is a lower bound — the unknown caveat below says so.
      const landed = issue === null ? undefined : landedByIssue.get(issue);
      if (landed !== undefined) {
        const shown = landed.prs.slice(0, 3);
        console.log(`  merged PR ${shown.map(pr => `#${pr} https://github.com/${ISSUES_REPO}/pull/${pr}`).join(', ')}${landed.prs.length > shown.length ? ` +${landed.prs.length - shown.length} more` : ''} references this issue${landed.truncated === true ? ' (partial — the timeline check hit its page bound)' : ''} — related work may already be on master; verify the acceptance criteria before starting`);
      }
      // The prior-attempt mark prints beside the landed-work mark: a pull
      // request that referenced the issue and closed without merging is a
      // completed attempt that did not land through it — the work either
      // arrived another way or the approach was rejected, so the
      // contributor checks master and the closed PR before assuming
      // untouched supply. It never demotes: nothing landed through that
      // PR, so the item keeps its tier and this stays check-first evidence.
      const attempted = issue === null ? undefined : unmergedByIssue.get(issue);
      if (attempted !== undefined) {
        const shown = attempted.prs.slice(0, 3);
        console.log(`  unmerged PR ${shown.map(pr => `#${pr} https://github.com/${ISSUES_REPO}/pull/${pr}`).join(', ')}${attempted.prs.length > shown.length ? ` +${attempted.prs.length - shown.length} more` : ''} referenced this issue but closed without merging${attempted.truncated === true ? ' (partial — the timeline check hit its page bound)' : ''} — a prior attempt; check whether the work landed another way or was rejected before starting`);
      }
      // A timeline check that did not complete — unreadable, or cut off at
      // the page bound — prints its own caveat after the marks: the issue's
      // landed-work verdict stays open, so merged work can neither be ruled
      // out nor confirmed — the contributor checks master themselves rather
      // than trusting an absent or partial mark.
      if (issue !== null && unknownByIssue.has(issue)) {
        console.log('  merged-refs unknown: this issue\'s timeline check did not complete, so related merged work can be neither confirmed nor ruled out — check master before starting');
      }
    }
    // The landed-work ranking is named once, the same notice --lane prints:
    // possibly-landed items demote behind verified-clean supply rather than
    // dropping, so "found" still counts them when they emit — last, with
    // the referencing PRs named on the item itself. The report's mergedRefs
    // covers every checked candidate, so the notice can name issues the
    // page bound kept off the list too. At most three entries show; the
    // JSON report always carries the full list.
    if (mergedRefs.length > 0) {
      const shown = mergedRefs.slice(0, 3)
        .map(e => `issue #${e.issue} (PR${e.prs.length === 1 ? '' : 's'} ${e.prs.slice(0, 3).join(', ')}${e.prs.length > 3 ? ` +${e.prs.length - 3} more` : ''})`)
        .join(', ');
      console.log(`Possibly-landed work ranks last, never dropped — ${mergedRefs.length} issue candidate${mergedRefs.length === 1 ? '' : 's'} a merged pull request referenced: ${shown}${mergedRefs.length > 3 ? ` +${mergedRefs.length - 3} more` : ''}. Verify what remains on master before starting.`);
    }
    // The prior-attempt evidence is named once the same way: unmergedRefs
    // covers every checked candidate, so the notice can name issues the
    // page bound kept off the list too. Unlike the landed set it changes
    // no ranking — a closed-unmerged reference is check-first evidence, so
    // the notice says what it is rather than claiming a demotion. At most
    // three entries show; the JSON report always carries the full list.
    if (unmergedRefs.length > 0) {
      const shown = unmergedRefs.slice(0, 3)
        .map(e => `issue #${e.issue} (PR${e.prs.length === 1 ? '' : 's'} ${e.prs.slice(0, 3).join(', ')}${e.prs.length > 3 ? ` +${e.prs.length - 3} more` : ''})`)
        .join(', ');
      console.log(`Prior attempts closed unmerged — ${unmergedRefs.length} issue candidate${unmergedRefs.length === 1 ? '' : 's'} a pull request referenced but closed without merging: ${shown}${unmergedRefs.length > 3 ? ` +${unmergedRefs.length - 3} more` : ''}. The work may have landed another way or still be needed — check master and the closed PRs before starting.`);
    }
    // And the check that could not finish is named the same way --lane
    // names it: mergedRefsUnknown covers every checked candidate, so an
    // absent mark on a listed item is an unrun check, not verified-clean —
    // the per-item caveats name which listed items are affected.
    if (mergedUnknownSorted.length > 0) {
      console.log(`The merged-reference check did not complete for ${mergedUnknownSorted.length} issue candidate${mergedUnknownSorted.length === 1 ? '' : 's'} — related merged work can be neither confirmed nor ruled out; the per-item caveats name which listed items are affected.`);
    }
    // The vetting-mark demotion is named the same way --lane names it:
    // flagged items rank behind verified and landed supply rather than
    // dropping, so "found" still counts them when they emit — last, with
    // the marks named on the item itself. The report's flagged covers
    // every checked candidate, so the notice can name issues the page
    // bound kept off the list too. At most three entries show; the JSON
    // report always carries the full list.
    if (flagged.length > 0) {
      const shown = flagged.slice(0, 3)
        .map(e => `issue #${e.issue} (${vettingMarksSummary(e)})`)
        .join(', ');
      console.log(`Tracker-flagged supply ranks last, never dropped — ${flagged.length} issue candidate${flagged.length === 1 ? '' : 's'} carry vetting marks (assigned, locked, triage hold or not-workable labels): ${shown}${flagged.length > 3 ? ` +${flagged.length - 3} more` : ''}. Listed items carry the marks to check.`);
    }
    // Name the ranking once when the page's leading tier carries the
    // maintainer's start-here mark: the per-item labels line shows the
    // mark itself, but a reader scanning refs should know the front of
    // the list is curated order, not scan order. supplyContributorItems
    // promotes the mark within each tier, so "list first" is only true of
    // an item with no merged-PR refs and no vetting marks — a page whose
    // marked items all landed or flagged lists them last, and claiming
    // starter-first order there would contradict the landed and flagged
    // notices above. contributorItemFlagged is the same verdict the
    // flagged partition read and landedByIssue the same verdict the
    // landed partition read; checkout-local items have no issue row and
    // never landed or flagged.
    const starterLeads = items.some(item => {
      if (!isGoodFirstIssueItem(item)) return false;
      if (contributorItemFlagged(item)) return false;
      const issue = supplyIssueNumber(item.ref);
      return issue === null || !landedByIssue.has(issue);
    });
    if (starterLeads) {
      console.log('Items labelled "good first issue" list first — the maintainer\'s mark for small, well-scoped starter work.');
    }
    // When the checkout's remotes prove it does not track the canonical repo,
    // checkout-local items printed no blob URL — name why once, with the
    // remotes the report's checkoutRemotes field carries, so a bare missing
    // link never reads as a scan gap. Issue items are unaffected. The same
    // divergence also means this checkout cannot serve the contribution
    // flow's diff base — verify-changed reads origin/master, which must
    // track the upstream repo — so the fix prints under the same
    // `  name: fix` shape the unknown-source block uses, carrying the JSON
    // report's checkoutRemoteFix string verbatim.
    if (checkoutUrlsWithheld) {
      console.log(`Checkout-local items carry no blob URL — this checkout's remotes track ${checkoutRemotes!.join(', ')}, not ${ISSUES_REPO}; their refs are file:line pointers into that checkout.`);
      console.log(`  checkout remotes: ${CHECKOUT_REMOTE_FIX}.`);
    }
    // `found` is the emitted page; `available` is the whole deduplicated
    // supply, so a full page reads "20 of 137 available" rather than looking
    // like the scan found only twenty items. The same numbers the JSON
    // report's requested/skip/emitted/available/gap fields carry — and when
    // supply runs past this page, nextSkip's --skip spelling, so a reader
    // who wants the rest of the list has the flag that reaches it instead
    // of a count that only says more exists.
    if (goodFirst) console.log(`'good first issue' label only - ${candidates.length} of ${scanned.length} scanned items carry the maintainer's starter mark; the rest dropped out before ranking.`);
    console.log(`Requested ${limit}${pageSkip > 0 ? ` after skipping ${pageSkip}` : ''}; found ${items.length} of ${ranked.length} available; gap ${limit - items.length}.${moreAvailable ? ` More supply remains — re-run with --skip ${pageEnd} for the next page.` : ''}`);
    for (const [name, source] of Object.entries(sources)) console.log(sourceStatusLine(name, source));
    // Each unknown source already carries its fix in the JSON entry; print
    // the same remediation here so a human reading the text report sees the
    // next step instead of a bare "unknown" that reads as empty.
    const fixLines = unknownSourceFixLines(sources);
    if (fixLines.length > 0) {
      console.log('A source that reports unknown could not be read — it is not empty:');
      for (const line of fixLines) console.log(line);
    }
    // A partial tracker scan returned real rows but GitHub flagged the
    // result set incomplete: every count, mark and exclusion derived from
    // it is a lower bound on the matching set, so the reader knows which
    // verdict to doubt — and that a retry can return the full set.
    if (sources.prs?.partial === true) {
      console.log('The open pull-request scan reported incomplete results — an issue may be claimed by a pull request it missed; check the issue and its comments before starting.');
    }
    if (sources.issues?.partial === true) {
      console.log('The issue scan reported incomplete results — the item list and available count are a lower bound on open supply; a retry may return the full set.');
    }
    // The timeline scan's partial mark is the same lower-bound reading: the
    // mergedRefs and unmergedRefs entries it did return are a lower bound
    // on the references that exist, and mergedRefsUnknown names the issues
    // whose check did not finish — an absent mark there is unverified, not
    // clean.
    if (sources.timelines?.partial === true) {
      console.log('The merged-reference check completed for only some issues — merged and unmerged PR marks are a lower bound on possibly-landed work and prior attempts; an issue with no mark may still have either; the per-item caveats name which checks did not finish.');
    }
    // An empty page is the moment a first-time contributor decides whether
    // the project has pickable work at all, so a verified-empty tracker scan
    // names the path that creates supply instead of leaving "found 0 of 0"
    // silent. The claim needs a complete, non-partial issues read with zero
    // supply candidates and no emitted items — an unknown or partial scan
    // already printed its own fix or caveat above and cannot vouch the
    // tracker is empty, and local items mean the list was never empty. The
    // tracker's reported open-issue total sharpens the read when the scan
    // carried one: zero open issues means file the first; a nonzero total
    // means open work exists but none carries a supply mark, so labeling a
    // well-scoped existing issue is the faster route than filing a new one.
    // An unreported total keeps the scan-only wording — unknown stays
    // unknown, never a guessed tracker size.
    const issuesSource = sources.issues;
    if (ranked.length === 0 && issuesSource !== undefined && issuesSource.status === 'ok' &&
        issuesSource.count === 0 && issuesSource.partial !== true) {
      const total = issuesSource.total;
      const scope = total === undefined
        ? 'the tracker scan found no open issue carrying the supply labels (agent-ready, good first issue, help wanted)'
        : total === 0
          ? 'the tracker reports no open issues'
          : `the tracker reports ${total} open issues and none carries the supply labels (agent-ready, good first issue, help wanted)`;
      const route = typeof total === 'number' && total > 0
        ? 'ask for the agent-ready label on a well-scoped open issue — or file a bug or feature request and ask for the label'
        : 'file a bug or feature request and ask for the agent-ready label';
      console.log(`No pickable items — ${scope}. To put work on this list, ${route} once the expected outcome and a way to verify it are clear; triage details: docs/COMMUNITY.md#how-feedback-gets-triaged.`);
    }
    // The all-doubtful verdict, named once the way the empty-supply note
    // names its own: when the whole ranked supply sits in a doubt set the
    // scan found no verified-clean candidate, so every listed item is
    // verify-first work — possibly-landed, tracker-flagged or unfinished-
    // check — rather than untouched supply. The per-item marks and the
    // landed/flagged/unknown notices above name which doubt each item
    // carries; this line names the aggregate so an all-doubtful page does
    // not read as five equally-good options. The route to cleaner work is
    // the same triage path the empty note names: well-scoped issues that
    // verify cleanly.
    if (noCleanSupply) {
      console.log('No verified-clean supply — every candidate the scan found is possibly-landed, tracker-flagged or carries an unfinished merged-reference check, so each listed item is verify-first work. To put cleaner work on this list, file a well-scoped bug or feature request and ask for the agent-ready label once the expected outcome and a way to verify it are clear; triage details: docs/COMMUNITY.md#how-feedback-gets-triaged.');
    }
    // The footer names the tracker, the flow doc's fetchable URL, the
    // readiness command and the compute join, not only the repo-relative
    // path: this command is the work-discovery surface a contributor runs
    // before cloning, so a text reader with no checkout still gets a link
    // that resolves, the same "is my machine ready" pointer the JSON
    // report's `readiness` field and every other contributor surface carry,
    // and the same works-today compute join the JSON report's `nodeJoin`
    // field and every other contributor --json surface carry — code via a
    // fork pull request and compute via node join are the two self-serve
    // contributions, and the footer names both. The repo-relative `guide`
    // path stays in the JSON report for consumers inside a clone.
    console.log(`Open work for a contributor — pick an item and work it on a fork of ${SUPPLY_REPO_URL}; the contribution flow: ${SUPPLY_REPO_URL}/blob/master/${CONTRIBUTOR_GUIDE}; contributor readiness: ${CONTRIBUTOR_READINESS_COMMAND}; offer this machine's compute: ${CONTRIBUTOR_NODE_JOIN_COMMAND}. Suggestions only — nothing was written.`);
    return 0;
  }
  // --skip pages only the --contributor ranked list: the --lane suggestion
  // path emits READY lines bounded by --n with no ranked window to skip
  // into, so a skip there is refused rather than silently ignored — the
  // same fail-loud contract --contributor applies to --lane.
  if (skip !== -1) {
    return supplyUsageFail(jsonAsked, `${usage}\n--skip pages the --contributor work list; it takes no meaning without --contributor.`);
  }
  // --good-first filters only the --contributor list; refused elsewhere like --skip.
  if (goodFirst) {
    return supplyUsageFail(jsonAsked, `${usage}\n--good-first limits the --contributor work list to issues carrying the 'good first issue' label; it takes no meaning without --contributor.`);
  }
  // --n bounds a mode's page — the --lane suggestion count or the
  // --contributor ranked window. The --contributor branch already returned,
  // so a surviving --n with no --lane has nothing to bound: name the missing
  // mode flag rather than letting the lane-id check read a --lane the
  // caller never typed as malformed.
  if (n > 0 && !laneSeen) {
    return supplyUsageFail(jsonAsked, `${usage}\n--n bounds the --lane suggestion count or the --contributor page; it needs --lane <lane> or --contributor.`);
  }
  // The lane id is the work market's: a leading letter, then letters, digits
  // and hyphens. Embedded digits are fine — planSupply emits those as
  // preferred_lane= because the queue's pool= tag cannot carry them; a leading
  // digit is no lane id at all and is refused here.
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(lane)) {
    return supplyUsageFail(jsonAsked, `--lane must be a lane id (leading letter, then letters, digits and hyphens): ${usage}`);
  }
  if (n < 1 || n > 100) return supplyUsageFail(jsonAsked, usage);
  const queuePath = join(deps.runsDir ?? defaultRunsDir(), 'queue', 'router-queue.md');
  // Three independent reads run together: the candidate scans, the open-PR
  // closing-reference scan and the queue file dedupe reads.
  const prsIncomplete = { value: false };
  // The same reported-total latch --contributor's PR scan carries: the
  // tracker's open-PR total_count rides sources.prs.total so the source line
  // reads "57 of 340 open" — the in-flight exclusion's coverage made
  // visible — rather than a bare scanned count.
  const prsTotal = { value: null as number | null };
  const [{ sources, candidates, checkout, checkoutElsewhere }, prRefs, queueSource] = await Promise.all([
    gatherSupplyCandidates(deps),
    (deps.readPrRefs ?? readOpenPrIssueRefs)({ incomplete: prsIncomplete, total: prsTotal }).catch((): null => null),
    readSource(queuePath, ROUTER_QUEUE_MAX_BYTES, false),
  ]);
  // The PR scan is the in-flight half of supply, the same verdict the
  // contributor view marks on its items: an issue an open pull request
  // already closes is claimed work — somebody is doing it, fleet or
  // community — so a READY line for it would queue a duplicate. A failed
  // scan degrades like every supply source: sources.prs reports unknown
  // and no candidate is excluded on a check that never ran. A scan GitHub
  // flagged incomplete still excludes on the claims it did find, but
  // reports partial — the exclusion set is a lower bound on the claims.
  sources.prs = prRefs === null
    ? { status: 'unknown', count: null }
    : { status: 'ok', count: prRefs.scanned,
        ...(prsTotal.value !== null ? { total: prsTotal.value } : {}),
        ...(prsIncomplete.value ? { partial: true as const } : {}) };
  // 'missing' is a positive read — the file is absent, so the queue holds no
  // proposals and the dedupe set is verifiably empty (a first run emits its
  // candidates). 'degraded' means the file exists but cannot be read within
  // the bound, so dedupe cannot be verified and no lines are suggested.
  const queue = queueSource.state === 'healthy' ? queueSource.text
    : queueSource.state === 'missing' ? ''
    : null;
  sources.queue = { status: queue === null ? 'unknown' : 'ok', count: null };
  // Claimed issue candidates leave before planSupply: READY lines are work
  // orders, so unlike the contributor items — which list claimed work with
  // its mark for a human to judge — the suggestion path drops them and
  // names the skip under inFlight, so "found" never silently shrinks. Only
  // issue refs can carry a closing reference; checkout-local candidates
  // have no tracker claim to check.
  const inFlight = new Map<number, number[]>();
  if (prRefs !== null) {
    for (const candidate of candidates) {
      const issue = supplyIssueNumber(candidate.source);
      if (issue === null) continue;
      const prs = prRefs.refs.get(issue);
      if (prs !== undefined && prs.length > 0) inFlight.set(issue, [...prs].sort((a, b) => a - b));
    }
  }
  const open = prRefs === null ? candidates : candidates.filter(candidate => {
    const issue = supplyIssueNumber(candidate.source);
    return issue === null || !inFlight.has(issue);
  });
  // `claimActivity` rides each entry when the scan verified a claiming PR's
  // `updated_at` — the same freshness read --contributor's marks carry, so a
  // held-back candidate's claim reads live or possibly abandoned, not just
  // claimed. Absent stays absent: no verified timestamp, no guessed date.
  const inFlightList = [...inFlight.entries()].sort((a, b) => a[0] - b[0]).map(([issue, prs]) => {
    const claimActivity = prRefs?.claimActivity?.get(issue);
    return { issue, prs, ...(claimActivity === undefined ? {} : { claimActivity }) };
  });
  // The landed-work half of the vetting — the same per-issue timeline read
  // --contributor runs on its emitted page, here covering every open issue
  // candidate because ranking needs the verdict before the page bound. An
  // issue a merged pull request referenced without a closing keyword stays
  // open and unclaimed, so the open-PR scan above cannot see possibly-
  // landed work; the timeline still records the reference. Candidates
  // carrying refs demote behind verified-clean supply in planSupply and
  // emit a verify-first note — a merged-PR mention is weaker evidence than
  // an open closing claim, so nothing drops: when clean supply runs short
  // the landed candidate still suggests, last. Reads run in the same small
  // parallel batches; an unreadable or page-bound-truncated timeline leaves
  // the candidate unmarked — unknown stays unknown, never a guessed verdict
  // — and names the issue under mergedRefsUnknown so an absent mark never
  // reads as verified-clean.
  const issueNumbers = [...new Set(open.map(candidate => supplyIssueNumber(candidate.source)).filter((n): n is number => n !== null))];
  const readMerged = deps.readMergedRefs ?? defaultMergedRefsReader();
  const mergedByIssue = new Map<number, IssueMergedRefs>();
  const mergedUnknown: number[] = [];
  let timelinesRead = 0;
  for (let i = 0; i < issueNumbers.length; i += TIMELINE_CONCURRENCY) {
    await Promise.all(issueNumbers.slice(i, i + TIMELINE_CONCURRENCY).map(async issue => {
      const res = await readMerged(issue).catch(() => null);
      if (res === null) { mergedUnknown.push(issue); return; }
      timelinesRead++;
      mergedByIssue.set(issue, res);
      // A truncated walk still found real merged references — they demote —
      // but pages past the bound were never read, so the issue's
      // landed-work verdict stays open alongside the unreadable ones.
      if (res.truncated) mergedUnknown.push(issue);
    }));
  }
  // Every checked issue's timeline read cleanly → ok with the count read;
  // none could be read → unknown, never a guessed "nothing merged". A
  // partial read still reports ok with the real count of reads that
  // returned — mergedRefsUnknown names the issues whose check did not
  // complete, so a missing mergedRefs entry is never mistaken for a
  // verified-clean one. That same non-empty unknown set marks the source
  // partial: the landedRefs demotion and mergedRefs marks derived from it
  // are lower bounds on the references that exist — the same lower-bound
  // reading a partial issues or prs scan carries, with the per-issue names
  // staying on mergedRefsUnknown.
  sources.timelines = issueNumbers.length === 0 || timelinesRead > 0
    ? { status: 'ok', count: timelinesRead,
        ...(mergedUnknown.length > 0 ? { partial: true as const } : {}) }
    : { status: 'unknown', count: null };
  const supply = open.map(candidate => {
    const issue = supplyIssueNumber(candidate.source);
    if (issue === null) return candidate;
    const res = mergedByIssue.get(issue);
    // Both timeline halves project onto the candidate: merged references
    // become landedRefs (the demotion evidence) and closed-unmerged
    // references become unmergedRefs (the prior-attempt evidence the
    // emitted line's in-band note reads). Neither changes the candidate's
    // tier by itself — planSupply ranks on landedRefs alone, and
    // unmergedRefs only annotates the line.
    if (res === undefined || (res.refs.length === 0 && (res.unmerged?.length ?? 0) === 0)) return candidate;
    return {
      ...candidate,
      ...(res.refs.length > 0 ? { landedRefs: res.refs } : {}),
      ...(res.unmerged !== undefined && res.unmerged.length > 0 ? { unmergedRefs: res.unmerged } : {}),
    };
  });
  applySourceFixes(sources, checkout, checkoutElsewhere, deps);
  const mergedRefs = [...mergedByIssue.entries()].flatMap(([issue, res]) => res.refs.length === 0 ? [] : [{
    issue, prs: [...res.refs].sort((a, b) => a - b),
    // The walk hit its page bound: these PRs are the ones found inside it,
    // a lower bound on what referenced the issue — the issue is also named
    // under mergedRefsUnknown so the partial set is never read as whole.
    ...(res.truncated ? { truncated: true as const } : {}),
  }]).sort((a, b) => a.issue - b.issue);
  const mergedRefsUnknown = [...new Set(mergedUnknown)].sort((a, b) => a - b);
  // The same timeline walk's closed-unmerged half --contributor reports as
  // unmergedRefs: a pull request that referenced the issue and closed
  // without merging is a completed attempt that landed nothing — for a
  // still-open issue the work either arrived another way or the approach
  // was rejected, so it is check-first evidence, never a landed-work
  // verdict and never a demotion. The report names every checked candidate
  // carrying one under `unmergedRefs` — the same coverage mergedRefs
  // keeps — so the attempt evidence stays inspectable even for issues
  // planSupply's page bound kept off the lines; each entry's `truncated`
  // flag admits a page-bound walk found only part of the reference set.
  const unmergedRefs = [...mergedByIssue.entries()].flatMap(([issue, res]) =>
    res.unmerged === undefined || res.unmerged.length === 0 ? [] : [{
      issue, prs: [...res.unmerged].sort((a, b) => a - b),
      ...(res.truncated ? { truncated: true as const } : {}),
    }]).sort((a, b) => a.issue - b.issue);
  // The tracker vetting marks --contributor reports also vet the lane
  // suggestions: an issue the tracker has assigned, locked, triage-held or
  // labelled not-workable is weaker supply than verified-clean or
  // possibly-landed work — the marks can be stale, so planSupply demotes
  // rather than drops, and the emitted line names them for the worker to
  // verify. The report names every checked issue candidate carrying marks
  // under `flagged` — the same coverage mergedRefs keeps for checks the
  // page bound held off the list — so the held-back doubt stays visible
  // instead of reading as a silent shrink of `found`. Only issue refs can
  // carry tracker marks; checkout-local candidates have no issue row.
  const flaggedByIssue = new Map<number, SupplyVettingMarks>();
  for (const candidate of supply) {
    const issue = supplyIssueNumber(candidate.source);
    if (issue === null) continue;
    const marks = supplyVettingMarks(candidate);
    if (marks !== null) flaggedByIssue.set(issue, marks);
  }
  const flagged = [...flaggedByIssue.entries()].sort((a, b) => a[0] - b[0])
    .map(([issue, marks]) => ({ issue, ...marks }));
  // planSupply ranks before it bounds: candidates carrying the maintainer's
  // 'good first issue' mark emit ahead of scan order within each landed
  // tier, `promoted` counts the starter lines the page produced — zero
  // when every marked candidate was already queued or deduped away — and
  // `promotedLeading` counts only the leading tier's, the count the
  // "suggested first" text notice may claim. The JSON report carries both:
  // `lines` are READY queue rows with no per-line starter mark, so
  // `promoted` alone cannot tell a page led by starter work from one whose
  // marked candidates all emitted from the landed or flagged tiers — the
  // same first-place verdict the text notice gates on.
  const planned = queue === null ? { lines: [] as string[], promoted: 0, promotedLeading: 0 } : planSupply(supply, queue, lane, n);
  const lines = planned.lines;
  // `checkoutElsewhere` rides only when cwd sits outside every phantom
  // checkout but the conventional-location probe found a clone — the same
  // hint --contributor's report carries, naming where the unknown
  // checkout-local sources could have been read from.
  const report = { schema: 'fleet.supply-work.v1', readOnly: true, requested: n, emitted: lines.length, gap: n - lines.length,
    promoted: planned.promoted, promotedLeading: planned.promotedLeading,
    ...(checkoutElsewhere === null ? {} : { checkoutElsewhere }), sources, lines, inFlight: inFlightList,
    mergedRefs, mergedRefsUnknown, unmergedRefs, flagged };
  if (json) console.log(JSON.stringify(report));
  else {
    for (const line of lines) console.log(line);
    // The claim check's skip is named before the counts: "found" already
    // excludes in-flight candidates, so the notice says what was held back
    // and why — claimed work is not open supply. At most three entries
    // show; the JSON report always carries the full list.
    if (inFlightList.length > 0) {
      const shown = inFlightList.slice(0, 3)
        .map(e => `issue #${e.issue} (PR${e.prs.length === 1 ? '' : 's'} ${e.prs.slice(0, 3).join(', ')}${e.prs.length > 3 ? ` +${e.prs.length - 3} more` : ''}${e.claimActivity === undefined ? '' : `; claim activity ${e.claimActivity.slice(0, 10)}`})`)
        .join(', ');
      console.log(`Skipped ${inFlightList.length} issue candidate${inFlightList.length === 1 ? '' : 's'} an open pull request already closes — claimed work, not open supply: ${shown}${inFlightList.length > 3 ? ` +${inFlightList.length - 3} more` : ''}.`);
    }
    // The landed-work ranking is named once, like the in-flight skips:
    // possibly-landed candidates demote behind verified-clean supply
    // rather than dropping, so "found" still counts them when they emit —
    // last, with the referencing PRs named on the line itself. At most
    // three entries show; the JSON report always carries the full list.
    if (mergedRefs.length > 0) {
      const shown = mergedRefs.slice(0, 3)
        .map(e => `issue #${e.issue} (PR${e.prs.length === 1 ? '' : 's'} ${e.prs.slice(0, 3).join(', ')}${e.prs.length > 3 ? ` +${e.prs.length - 3} more` : ''})`)
        .join(', ');
      console.log(`Possibly-landed work ranks last, never dropped — ${mergedRefs.length} issue candidate${mergedRefs.length === 1 ? '' : 's'} a merged pull request referenced: ${shown}${mergedRefs.length > 3 ? ` +${mergedRefs.length - 3} more` : ''}. Emitted lines name the PRs to verify against.`);
    }
    // The prior-attempt evidence is named once the same way --contributor
    // names it: unmergedRefs covers every checked candidate, so the notice
    // can name issues the page bound kept off the lines too. Unlike the
    // landed set it changes no ranking — a closed-unmerged reference is
    // check-first evidence — and emitted lines carry the note in-band.
    if (unmergedRefs.length > 0) {
      const shown = unmergedRefs.slice(0, 3)
        .map(e => `issue #${e.issue} (PR${e.prs.length === 1 ? '' : 's'} ${e.prs.slice(0, 3).join(', ')}${e.prs.length > 3 ? ` +${e.prs.length - 3} more` : ''})`)
        .join(', ');
      console.log(`Prior attempts closed unmerged — ${unmergedRefs.length} issue candidate${unmergedRefs.length === 1 ? '' : 's'} a pull request referenced but closed without merging: ${shown}${unmergedRefs.length > 3 ? ` +${unmergedRefs.length - 3} more` : ''}. Emitted lines name the PRs to check — nothing landed through them, so they never demote.`);
    }
    // And the check that could not finish is named the same way
    // --contributor names it: an absent mergedRefs entry for these issues
    // is an unrun check, not a verified-clean one.
    if (mergedRefsUnknown.length > 0) {
      console.log(`The merged-reference check did not complete for ${mergedRefsUnknown.length} issue candidate${mergedRefsUnknown.length === 1 ? '' : 's'} — related merged work can be neither confirmed nor ruled out.`);
    }
    // The vetting-mark demotion is named the same way: flagged candidates
    // rank behind verified supply rather than dropping, so "found" still
    // counts them when they emit — last, with the marks named on the line
    // itself. At most three entries show; the JSON report always carries
    // the full list.
    if (flagged.length > 0) {
      const shown = flagged.slice(0, 3)
        .map(e => `issue #${e.issue} (${vettingMarksSummary(e)})`)
        .join(', ');
      console.log(`Tracker-flagged supply ranks last, never dropped — ${flagged.length} issue candidate${flagged.length === 1 ? '' : 's'} carry vetting marks (assigned, locked, triage hold or not-workable labels): ${shown}${flagged.length > 3 ? ` +${flagged.length - 3} more` : ''}. Emitted lines name the marks to verify.`);
    }
    // The same ranking --contributor names once: the maintainer's
    // 'good first issue' mark promoted those candidates ahead of scan
    // order. Printed only when an emitted line actually carries the mark
    // in the leading tier — promotedLeading counts clean-tier starters
    // alone, so a page whose marked candidates were all queued, deduped
    // away or left suggesting from the landed/flagged tiers makes no
    // first-place claim the page did not carry.
    if (planned.promotedLeading > 0) {
      console.log('Candidates labelled "good first issue" are suggested first — the maintainer\'s mark for small, well-scoped starter work.');
    }
    console.log(`Requested ${n}; found ${lines.length}; gap ${n - lines.length}.`);
    for (const [name, source] of Object.entries(sources)) console.log(sourceStatusLine(name, source));
    // The same remediation block --contributor prints: every unknown source
    // already carries its fix in the JSON entry, and a human reading text
    // mode sees the next step instead of a bare "unknown" that reads empty.
    const fixLines = unknownSourceFixLines(sources);
    if (fixLines.length > 0) {
      console.log('A source that reports unknown could not be read — it is not empty:');
      for (const line of fixLines) console.log(line);
    }
    // The same partial-scan caveats --contributor prints: GitHub flagged
    // the result set incomplete, so counts, marks and in-flight exclusions
    // are lower bounds — a suggested line can still duplicate claimed work.
    if (sources.prs?.partial === true) {
      console.log('The open pull-request scan reported incomplete results — in-flight exclusions may miss claims, so a suggested line can duplicate work somebody already claimed.');
    }
    if (sources.issues?.partial === true) {
      console.log('The issue scan reported incomplete results — the candidate pool may be larger than reported; a retry may return the full set.');
    }
    // The same partial coverage the mergedRefsUnknown count above names:
    // the landed-work demotion and merged PR marks, and the prior-attempt
    // marks, are lower bounds when some timelines could not be fully read.
    if (sources.timelines?.partial === true) {
      console.log('The merged-reference check completed for only some issues — landed-work marks and demotions, and prior-attempt marks, are a lower bound; a candidate with no mark may still carry landed work or a closed-unmerged attempt.');
    }
    console.log(`Suggestions only — nothing was written. Paste READY lines into ${queuePath} to queue them.`);
  }
  return 0;
}
