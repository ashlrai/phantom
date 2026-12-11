import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { binaryCandidates, executableFile, type ProviderBinaryDeps } from '../drive/nodes/provider-binary.js';

const execFileAsync = promisify(execFile);

export interface SupplyCandidate {
  title: string;
  source: string;
  /**
   * The data class the work provably carries, stamped onto the emitted READY
   * line's attrs. Only the public issue scan sets it: issue text comes from
   * the public tracker, so the suggestion is public-class work — the
   * classification the public contributor path requires (unclassified work
   * fails closed there). Checkout-local sources stay unclassified: their
   * privacy depends on which checkout they were read from, and
   * phantomCheckoutRoot cannot prove that is the public remote.
   */
  dataClass?: 'public';
  /**
   * Optional closing sentence appended to the emitted Acceptance clause — a
   * pointer to the doc that governs the work plus any per-candidate
   * instruction the worker needs. Issue-sourced lines need the doc pointer:
   * "GitHub issue #N" names no file, so without a concrete path the line
   * fails restock lint's no-file-path admission and never reaches the queue.
   * The same clause carries the issue's own "Fixes #N" reference so a merged
   * pull request closes the issue — without it fleet-completed work lands
   * through PRs that never name the issue, the issue stays open, and the
   * contributor supply keeps listing work that already shipped.
   */
  guidance?: string;
  /**
   * The issue body's opening, whitespace-flattened and bounded — the preview
   * a contributor or their agent reads to judge the work without fetching
   * the issue page first. Only the issue scan sets it; checkout-local
   * sources carry no tracker body. Emitted on contributor items only — the
   * READY queue lines planSupply emits never read it.
   */
  excerpt?: string;
  /**
   * The issue's own label names, cleaned, deduplicated and sorted — public
   * tracker metadata the contributor view surfaces so the maintainer-applied
   * curation ('good first issue', 'help wanted', 'agent-ready') stays visible
   * on the item instead of hiding behind the admission check. Only the issue
   * scan sets it; checkout-local sources carry no labels. Emitted on
   * contributor items only — the READY queue lines planSupply emits never
   * carry it; planSupply reads it to order the suggestions, promoting
   * maintainer-marked starter work ahead of scan order and demoting
   * candidates whose triage-hold or not-workable labels flag them as
   * possibly-unready or unpickable supply.
   */
  labels?: string[];
  /**
   * The issue's tracker activity triple — when it was filed (`created_at`),
   * when it was last touched (`updated_at`, which every comment, label and
   * cross-reference bumps) and how many comments it carries (`comments`).
   * Only the issue scan sets them, straight off the row the search already
   * returned; the contributor item surfaces them so an outside contributor
   * can weigh a fresh, discussed issue against one untouched since it was
   * filed — the staleness signal an open-issue listing otherwise hides.
   * Absent stays absent: a malformed timestamp or count is dropped, never
   * guessed, and checkout-local sources carry none.
   */
  createdAt?: string;
  updatedAt?: string;
  commentCount?: number;
  /**
   * True when the issue row named at least one assignee — the tracker's own
   * "someone owns this" mark, the claim signal `inFlight` and `mergedRefs`
   * cover for pull requests but neither can see: an assigned issue is owned
   * work before any PR exists, exactly the duplicate-work window a community
   * picking from this list would otherwise hit. Only the issue scan sets it;
   * checkout-local sources carry no tracker assignment. Emitted on
   * contributor items only — the READY queue lines planSupply emits never
   * carry it; planSupply reads it to flag the candidate as possibly-owned
   * supply, demoting its READY line behind verified-clean and
   * possibly-landed work with a verify-first note.
   */
  assigned?: boolean;
  /**
   * True when the tracker row reports the issue's conversation locked —
   * GitHub's `locked` flag, set when a maintainer disables commenting.
   * The signal `inFlight`, `assigned` and the label marks cannot see:
   * locked work still lists as open supply, but a contributor cannot ask
   * clarifying questions or report problems on the issue itself, so the
   * check-before-investing caveat matters more, not less. Only the issue
   * scan sets it; checkout-local sources carry no tracker lock state.
   * Emitted on contributor items only — the READY queue lines planSupply
   * emits never carry it; planSupply reads it to flag the candidate as
   * possibly-frozen supply, demoting its READY line behind verified-clean
   * and possibly-landed work with a verify-first note.
   */
  locked?: boolean;
  /**
   * The issue author's association with the repository — GitHub's
   * `author_association` value, reported only when it is one of the
   * documented spellings (OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR,
   * FIRST_TIMER, FIRST_TIME_CONTRIBUTOR, NONE, MANNEQUIN). The provenance
   * half of the trust signals the item already carries: `labels` and
   * `triageHold` say how the work was vetted, this says who filed it —
   * maintainer-filed specs and community-filed reports that earned the
   * supply marks read differently to a contributor deciding where to
   * invest. Only the issue scan sets it; checkout-local sources carry no
   * tracker author. Emitted on contributor items only — the READY queue
   * lines planSupply emits never read it.
   */
  authorAssociation?: string;
  /**
   * The issue's tracker reaction total — `reactions.total_count`, the
   * community-interest signal docs/COMMUNITY.md names when picking work:
   * how many people reacted to the report is evidence about demand, not a
   * priority override. Only the issue scan sets it; checkout-local sources
   * carry no tracker reactions. Emitted on contributor items only — the
   * READY queue lines planSupply emits never read it.
   */
  reactionCount?: number;
  /**
   * The merged pull requests that referenced this issue without closing it —
   * the landed-work evidence --contributor surfaces as `mergedRefs` marks.
   * Only the --lane command sets it, from the same per-issue timeline read:
   * a merged PR that mentioned the issue leaves it open and unclaimed, so
   * the open-PR scan cannot see the possible landed work but the timeline
   * records the reference. planSupply reads it two ways: candidates carrying
   * refs rank behind verified-clean supply and ahead of tracker-flagged
   * supply (a merged-PR mention is weaker than an open closing claim, so
   * nothing is dropped — when clean supply runs short the line still
   * suggests), and an emitted landed line appends
   * a verify-first note naming the PRs so the worker checks what remains on
   * master before implementing. A candidate whose timeline check did not
   * complete carries none — unknown stays unknown, never a guessed verdict.
   * The contributor item path reads it for ranking only: supplyContributorItems
   * demotes landed items behind verified-clean supply the same way, while the
   * command repeats the references on the emitted item as `landedRefs` and
   * keeps the report-wide `mergedRefs` coverage for checked candidates the
   * page bound kept off the list.
   */
  landedRefs?: readonly number[];
  /**
   * The pull requests that referenced this issue and closed without merging —
   * the prior-attempt evidence --contributor surfaces as `unmergedRefs`
   * marks. Only the --lane command sets it, from the same per-issue timeline
   * read: a closed-unmerged reference is a completed attempt that landed
   * nothing through that PR, so for a still-open issue the work either
   * arrived another way or the approach was rejected — check-first evidence,
   * never a demotion (nothing landed, so the candidate keeps its tier).
   * planSupply reads it for the emitted line's in-band note only: a line
   * naming the PRs appends a prior-attempt note so the worker checks master
   * and the closed PR before assuming untouched supply. A candidate whose
   * timeline check did not complete carries none — unknown stays unknown,
   * never a guessed verdict. The contributor item path does not read the
   * field: supplyContributorItems never emits it — the command repeats the
   * references on the emitted item as `unmergedRefs` and keeps the
   * report-wide `unmergedRefs` coverage for checked candidates the page
   * bound kept off the list.
   */
  unmergedRefs?: readonly number[];
  /**
   * The repo-relative paths the issue body names — backtick-quoted spans and
   * markdown link targets that validate as checkout paths, normalized
   * (a trailing `:line` or `#fragment` a docs pointer carries is dropped),
   * deduplicated in document order and bounded. Only the issue scan sets
   * it; checkout-local sources carry no tracker body. The field never
   * reaches an emitted item directly: the --contributor command reads it
   * to stamp `pathsChanged`/`pathsCheckUnknown` on the items it checks —
   * the staleness evidence no PR reference can carry, since work
   * satisfied by commits that never mentioned the issue leaves it open,
   * unclaimed and unmarked while the named files still show the churn.
   */
  namedPaths?: string[];
}
export type SupplySource = {
  status: 'ok' | 'unknown';
  count: number | null;
  /** Present only when status is 'unknown': what would let the scan read —
   *  a bare "unknown" leaves a fresh machine guessing broken-versus-empty. */
  fix?: string;
  /** Present only when status is 'ok': the scan's coverage is incomplete,
   *  so the count — and every item, mark or exclusion derived from it — is
   *  a lower bound on the matching set, never proof of coverage. The scan
   *  still returned real rows; it just cannot vouch that it saw all of
   *  them. Two causes set it: the tracker flagged a GitHub search scan's
   *  results incomplete (`incomplete_results`), and the per-issue timeline
   *  reads named issues under `mergedRefsUnknown` — unreadable or cut off
   *  at the page bound — so the landed-work marks derived from them are a
   *  lower bound on the references that exist. */
  partial?: true;
  /** Present only on a GitHub-search source whose response carried a usable
   *  `total_count`: the tracker's own reported total for the scanned query —
   *  for `issues`, every open issue on the tracker the client-side supply
   *  filter narrowed `count` down from, so "5 of 847" reads as thin labeling
   *  on a large tracker rather than a small one. Reported verbatim even when
   *  it disagrees with the rows read — it is what the tracker said, and a
   *  `partial` source already marks that coverage as a lower bound. Absent
   *  when the response carried no usable total — unknown stays absent,
   *  never a guessed 0. */
  total?: number;
};

/** The published package name that identifies a phantom checkout. Exported
 *  for status's elsewhere-checkout probe, which applies the same identity
 *  test to conventional-location candidates the ancestor walk never sees. */
export const PHANTOM_PACKAGE_NAME = '@ashlr/phantom';
/** Defensive bound on the ancestor walk; real checkouts sit far shallower. */
const CHECKOUT_MAX_DEPTH = 64;

/**
 * The phantom checkout containing `startDir`: the nearest ancestor directory
 * whose package.json names @ashlr/phantom. Nested packages inside the repo
 * (desktop/, src/raycast/, test fixtures) carry their own package names and
 * are walked past, so running from a subdirectory still resolves the checkout.
 * A foreign repository's checkout — or no checkout at all — yields null:
 * supply's emitted lines are stamped repo=phantom, so its checkout-local
 * sources must never read another project's ROADMAP.md or src/ tree.
 */
export async function phantomCheckoutRoot(startDir: string): Promise<string | null> {
  let dir = resolve(startDir);
  for (let depth = 0; depth < CHECKOUT_MAX_DEPTH; depth++) {
    try {
      const pkg: unknown = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
      if (pkg !== null && typeof pkg === 'object' && !Array.isArray(pkg) &&
          (pkg as Record<string, unknown>)['name'] === PHANTOM_PACKAGE_NAME) return dir;
    } catch { /* no readable package.json at this level — keep walking */ }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

/** The directories a first-run `git clone https://github.com/ashlrai/phantom.git`
 *  plausibly lands in — a `phantom` child of the home folder's usual project
 *  parents, an `ashlrai/phantom` org-nested child (the layout a clone under an
 *  org account produces), and a `phantom` sibling of the directory the caller
 *  ran from. The two nested parents are the OS-default clone roots a flat
 *  project-dir list cannot spell: Visual Studio's Windows `source/repos`
 *  and GitHub Desktop's `Documents/GitHub`. Best-effort coverage of the
 *  conventional spots, not a filesystem census: a clone outside these
 *  parents simply reports no find — the same absent-checkout answer the
 *  ancestor walk gave — and every candidate is one bounded package.json
 *  read plus, only for a name match, one `.git` stat, never a recursive
 *  walk. Shared by status's foundElsewhere hint and the supply command's
 *  unknown-source fix. */
export function checkoutElsewhereCandidates(home: string, cwd: string): string[] {
  const parents = [
    home,
    join(home, 'Desktop'), join(home, 'Documents'), join(home, 'Downloads'),
    join(home, 'Projects'), join(home, 'projects'),
    join(home, 'code'), join(home, 'Code'), join(home, 'dev'), join(home, 'Dev'),
    join(home, 'src'), join(home, 'repos'), join(home, 'work'), join(home, 'git'),
    join(home, 'source'), join(home, 'GitHub'), join(home, 'github'), join(home, 'gh'),
    join(home, 'workspace'), join(home, 'workspaces'),
    join(home, 'oss'), join(home, 'opensource'), join(home, 'Developer'),
    join(home, 'source', 'repos'), join(home, 'Documents', 'GitHub'),
    dirname(cwd),
  ];
  const dirs = new Set<string>();
  for (const parent of parents) {
    dirs.add(join(parent, 'phantom'));
    dirs.add(join(parent, 'ashlrai', 'phantom'));
  }
  return [...dirs];
}

/** The conventional-location phantom-checkout probe: the ancestor walk
 *  (phantomCheckoutRoot) proves whether the working directory sits inside a
 *  phantom clone, but the common first-run split is a clone that exists —
 *  just not at or above the directory the command ran from. An agent session
 *  rooted at ~, or a shell left in another project, reads absent there and
 *  the fix prescribes `git clone` — a second copy of a tree the machine
 *  already has — when the real fix is `cd` into the existing one. On an
 *  absent ancestor verdict this bounded candidate read applies the same
 *  identity test the walk uses — a package.json naming @ashlr/phantom — over
 *  checkoutElsewhereCandidates and reports the first match, preferring a
 *  candidate git can operate in over a bare source tree, sorted by its
 *  canonical (realpath'd) path so case-variant spellings of one clone on
 *  a case-insensitive filesystem collapse to a single find. Every
 *  candidate failure (missing dir, unreadable or unparseable
 *  package.json, a foreign package name) is a non-match, never a verdict;
 *  no match returns null so the clone fix stands exactly as before. The
 *  find is a hint layered on the absent verdict — supply's checkout-local
 *  sources stay unknown either way — never a substitute read and never a
 *  verdict of its own. */
export async function probeCheckoutElsewhere(home: string, cwd: string = process.cwd()): Promise<string | null> {
  const seen = new Set<string>();
  const found: { dir: string; checkout: boolean }[] = [];
  for (const dir of checkoutElsewhereCandidates(home, cwd)) {
    try {
      const pkg: unknown = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
      if (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg) ||
          (pkg as Record<string, unknown>)['name'] !== PHANTOM_PACKAGE_NAME) continue;
      // Case-variant parents ('code'/'Code') resolve the same directory on
      // a case-insensitive filesystem — dedupe by realpath so one clone
      // reports once, under its canonical spelling; a realpath failure
      // keeps the candidate spelling rather than dropping the find.
      let real = dir;
      try { real = await realpath(dir); } catch { /* keep the candidate spelling */ }
      if (seen.has(real)) continue;
      seen.add(real);
      // The package.json match proves a phantom tree, not a clone: a tarball
      // extraction or copied directory carries the manifest but no `.git`,
      // and every step the hint exists to shortcut — `git switch`,
      // `git remote add`, commit, push — dead-ends there (`gitRepo` reads
      // 'no-repo' once the contributor cd's in). The `.git` stat runs only
      // on a name match — matches are rare — and covers the file form a
      // worktree or submodule carries as well as a clone's directory. A
      // stat failure is a bare tree, never a dropped find: when no
      // candidate has `.git` the package.json match still names the tree
      // that exists, exactly as before.
      let checkout = false;
      try { await stat(join(dir, '.git')); checkout = true; } catch { /* no .git entry — a bare tree */ }
      found.push({ dir: real, checkout });
    } catch { /* not a readable phantom checkout at this candidate — keep looking */ }
  }
  // Git-bearing matches lead, each tier sorted by canonical path in the
  // same code-unit order the plain string sort used, so the reported find
  // is the most usable clone the machine already has; a lone bare tree
  // still answers when it is the only phantom shape present.
  found.sort((a, b) => Number(b.checkout) - Number(a.checkout) ||
    (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
  return found[0]?.dir ?? null;
}

const clean = (s: string) => Array.from(s, c => { const code = c.charCodeAt(0); return code < 32 || code === 127 ? ' ' : c; }).join('').replace(/\s+/g, ' ').trim();
export function titleHash(title: string): string {
  return createHash('sha256').update(clean(title).toLowerCase().replace(/[.!?]+$/, '')).digest('hex').slice(0, 16);
}

/** The deduped, sorted, positive-integer merged-PR numbers a candidate's
 *  landedRefs carries — the landed-work verdict both suggestion rankings
 *  share: an absent or empty refs list is no landed verdict, and entries
 *  that are not positive integers never count, so unknown stays unknown
 *  rather than a guessed demotion. */
function landedPrs(candidate: SupplyCandidate): number[] {
  const refs = candidate.landedRefs;
  if (refs === undefined) return [];
  return [...new Set(refs.filter(pr => Number.isInteger(pr) && pr > 0))].sort((a, b) => a - b);
}

/** The deduped, sorted, positive-integer closed-unmerged PR numbers a
 *  candidate's unmergedRefs carries — the prior-attempt evidence the
 *  emitted-line note reads, under the same validation landedPrs applies:
 *  an absent or empty list is no attempt verdict and entries that are not
 *  positive integers never count, so unknown stays unknown rather than a
 *  guessed note. */
function unmergedPrs(candidate: SupplyCandidate): number[] {
  const refs = candidate.unmergedRefs;
  if (refs === undefined) return [];
  return [...new Set(refs.filter(pr => Number.isInteger(pr) && pr > 0))].sort((a, b) => a - b);
}

export function planSupply(candidates: SupplyCandidate[], queue: string, lane: string, n: number) {
  const seen = new Set<string>();
  for (const line of queue.split(/\r?\n/)) {
    const id = line.match(/\bRQ-SUPPLY-([a-f0-9]{16})\b/i);
    if (id) seen.add(id[1]!.toLowerCase());
    const body = line.match(/^\s*-\s+\w+\s+RQ-[^\s]+\s+\([^\n]*?\):\s*(.+)$/i)?.[1];
    if (body) {
      const title = body.split(/\s+Acceptance:\s*/i)[0]!;
      seen.add(titleHash(title));
      seen.add(titleHash(title.split(/(?<=[.!?])\s/)[0]!));
    }
  }
  const lines: string[] = [];
  // pool= is restock's capacity tag and its [a-z-]+ capture cannot carry digits:
  // a digit lane there would truncate to a different pool, and a leading digit
  // dies as invalid-requirements. The market's own preferred_lane= hint accepts
  // the full lane id, so a digit lane rides it with an honest pool=any.
  const laneAttrs = /^[a-z][a-z-]*$/.test(lane) ? `pool=${lane}` : `preferred_lane=${lane}, pool=any`;
  // Candidates carrying the maintainer's 'good first issue' mark suggest
  // ahead of scan order — the same starter promotion the contributor page
  // applies — so bounded, well-scoped tracker work is not crowded off the
  // page by whichever issues the search happened to rank first. The
  // partition is stable and the n bound applies after it, the same
  // ranking-then-bound order supplyContributorItems keeps; candidates with
  // no labels (checkout-local sources, hand-built rows) keep scan order
  // behind the promoted tier. `promoted` counts every emitted starter
  // line — the mark reached the page inside whatever tier it landed in —
  // while `promotedLeading` counts only the leading tier's: "suggested
  // first" is a claim about the front of the page, so the text notice
  // reads the count that can only be nonzero when a starter actually
  // leads, never a landed or flagged starter suggesting last.
  //
  // Landed-work evidence ranks behind it: a candidate whose issue a merged
  // pull request already referenced (landedRefs, set by the command's
  // per-issue timeline check) may be partly or fully on master, so it
  // trails every verified-clean candidate — the starter mark says the work
  // is small and well-scoped, never that it is still undone. Nothing is
  // dropped: a merged-PR mention is weaker than an open closing claim, so
  // when clean supply runs short the landed candidate still emits, last,
  // carrying the verify-first note the worker needs. The two partitions
  // compose — clean supply keeps starter-first order, then landed supply
  // keeps it again — so a landed starter never outranks clean ordinary
  // work. A candidate whose timeline check did not complete carries no
  // landedRefs and stays in the clean tier: unknown is never demoted on a
  // check that never finished.
  //
  // Tracker vetting marks rank behind both: the same check-first evidence
  // --contributor reports — `assigned`, `locked`, the triage-hold labels
  // and the not-workable labels — flags an issue that may be owned,
  // frozen, not ready or already judged unpickable. The marks can be
  // stale, so flagged candidates demote rather than drop — but they are
  // the strongest supply doubt short of an open closing claim, so they
  // trail even possibly-landed work and a flagged+landed candidate lands
  // in the flagged tier. An emitted flagged line appends a verify-first
  // note naming the marks, the same in-band evidence the landed note
  // carries. The three partitions compose the same way — each tier keeps
  // starter-first order — so a flagged starter never outranks clean or
  // landed ordinary work.
  const isStarter = (candidate: SupplyCandidate) => hasGoodFirstIssueLabel(candidate.labels);
  const isLanded = (candidate: SupplyCandidate) => landedPrs(candidate).length > 0;
  const isFlagged = (candidate: SupplyCandidate) => supplyVettingMarks(candidate) !== null;
  const tiered = (list: SupplyCandidate[]) => [...list.filter(isStarter), ...list.filter(candidate => !isStarter(candidate))];
  const ranked = [
    ...tiered(candidates.filter(candidate => !isLanded(candidate) && !isFlagged(candidate))),
    ...tiered(candidates.filter(candidate => isLanded(candidate) && !isFlagged(candidate))),
    ...tiered(candidates.filter(isFlagged)),
  ];
  let promoted = 0;
  let promotedLeading = 0;
  for (const candidate of ranked) {
    const title = clean(candidate.title).replace(/\s*Acceptance\s*:/ig, ' -');
    if (!title) continue;
    const hash = titleHash(title);
    if (seen.has(hash)) continue;
    seen.add(hash);
    const dataClass = candidate.dataClass === 'public' ? ', data_class=public' : '';
    const guidance = candidate.guidance ? ` ${clean(candidate.guidance)}` : '';
    // An emitted landed line carries its evidence in-band: the merged PRs
    // that referenced the issue, capped like the contributor mark's link
    // list, and the verify-first instruction — related work may already be
    // on master, so the worker checks what remains before implementing.
    const landed = landedPrs(candidate);
    const landedNote = landed.length === 0 ? ''
      : ` Note: merged pull request${landed.length === 1 ? '' : 's'} ${landed.slice(0, 3).map(pr => `#${pr}`).join(', ')}${landed.length > 3 ? ` +${landed.length - 3} more` : ''} referenced this issue — related work may already be on master; verify the remaining scope before implementing.`;
    // An emitted flagged line names its marks in-band the same way: the
    // vetting evidence can be stale, so the worker verifies the issue is
    // still open, unowned and workable before implementing rather than
    // reading the READY line as untouched supply.
    const marks = supplyVettingMarks(candidate);
    const flaggedNote = marks === null ? ''
      : ` Note: tracker vetting marks (${vettingMarksSummary(marks)}) may be stale — verify the issue is still open, unowned and workable before implementing.`;
    // An emitted prior-attempt line names its evidence in-band the same
    // way: pull requests that referenced the issue and closed without
    // merging are completed attempts that landed nothing through them —
    // check-first evidence, never a demotion, so the candidate keeps its
    // tier and the note tells the worker to check whether the work landed
    // another way or the approach was rejected before implementing.
    const attempted = unmergedPrs(candidate);
    const unmergedNote = attempted.length === 0 ? ''
      : ` Note: pull request${attempted.length === 1 ? '' : 's'} ${attempted.slice(0, 3).map(pr => `#${pr}`).join(', ')}${attempted.length > 3 ? ` +${attempted.length - 3} more` : ''} referenced this issue but closed without merging — a prior attempt that landed nothing; check whether the work landed another way or was rejected before implementing.`;
    lines.push(`- READY RQ-SUPPLY-${hash} (P1, ${laneAttrs}, tier=work, repo=phantom${dataClass}, size<=200): ${title} Acceptance: Complete the work described in ${clean(candidate.source)} and add or update relevant tests.${guidance}${landedNote}${flaggedNote}${unmergedNote}`);
    if (isStarter(candidate)) {
      promoted++;
      // The leading tier is the unlanded, unflagged partition `ranked`
      // opens with: a starter emitted from the landed or flagged tier
      // still counts under `promoted` — the mark reached the page — but
      // it suggests behind verified supply, so only this count may back
      // a "suggested first" claim.
      if (!isLanded(candidate) && !isFlagged(candidate)) promotedLeading++;
    }
    if (lines.length === n) break;
  }
  return { lines, promoted, promotedLeading };
}

export async function readRoadmap(root: string): Promise<SupplyCandidate[]> {
  let text: string;
  try {
    text = await readFile(join(root, 'ROADMAP.md'), 'utf8');
  } catch (error) {
    // An absent ROADMAP.md is a positive read — the checkout has no roadmap
    // items — so the source reports ok with count 0, the same missing-vs-
    // degraded split the queue file gets. Any other failure (permissions, a
    // directory at the path) still leaves the count unverifiable: unknown.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return text.split(/\r?\n/).flatMap((line, i) => {
    const match = line.match(/^\s*[-*]\s+\[ \]\s+(.+?)\s*$/);
    return match ? [{ title: match[1]!, source: `ROADMAP.md:${i + 1}` }] : [];
  });
}

/** Bound on the marker prefilter's git call: it returns file names only —
 *  a few hundred bytes even on a tree where every source file carries the
 *  marker — so the same 8 MiB ceiling the gh transport uses is generous,
 *  and the 10 s spawn bound keeps a wedged git from holding the scan. */
const TODO_GREP_TIMEOUT_MS = 10_000;
const TODO_GREP_MAX_BUFFER = 8 * 1024 * 1024;

/** readTodos' file prefilter: one bounded `git grep -l` names every file
 *  under src/ that even contains the literal `TODO(` — a necessary
 *  substring of the TODO(owner) line pattern, so a file it does not list
 *  can never match — collapsing the ~80 MB tree read to the handful of
 *  files worth opening. `--untracked --no-exclude-standard` keeps the
 *  candidate set equal to the directory walk's file set (committed, new
 *  and ignored files alike), and `-z` keeps unusual filenames unquoted.
 *  Returns the candidates as root-relative '/'-separated paths — the
 *  spelling relative() produces once separators normalize — or null when
 *  git cannot answer (no binary, a checkout outside any worktree, a grep
 *  error), whereupon the caller reads every file exactly as before. An
 *  empty set is a positive "no file holds the marker" read: git grep's
 *  no-match exit arrives as a rejection carrying code 1, told apart from
 *  real failures (fatal repo errors exit 128, spawn failures carry an
 *  errno string) which all degrade to the full walk. */
async function todoMarkerFiles(root: string): Promise<Set<string> | null> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', root, 'grep', '-l', '-z', '--untracked', '--no-exclude-standard', '-F', 'TODO(', '--', 'src/'],
      { timeout: TODO_GREP_TIMEOUT_MS, maxBuffer: TODO_GREP_MAX_BUFFER });
    const files = new Set<string>();
    for (const path of stdout.split('\0')) if (path !== '') files.add(path);
    return files;
  } catch (error) {
    return (error as { code?: unknown }).code === 1 ? new Set<string>() : null;
  }
}

export async function readTodos(root: string): Promise<SupplyCandidate[]> {
  const results: SupplyCandidate[] = [];
  // The marker prefilter names the only files that can match; null means
  // git could not answer and every file is read — the scan this function
  // ran before the prefilter existed.
  const markers = await todoMarkerFiles(root);
  async function visit(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { await visit(path); continue; }
      if (!entry.isFile() || !/\.[cm]?[jt]sx?$/.test(entry.name)) continue;
      // A file the marker set does not name cannot contain the TODO(
      // substring the line pattern requires, so its read is skipped. The
      // traversal itself is unchanged — same order, same candidates.
      if (markers !== null && !markers.has(relative(root, path).split(sep).join('/'))) continue;
      const text = await readFile(path, 'utf8');
      text.split(/\r?\n/).forEach((line, i) => {
        const match = line.match(/^\s*\/\/\s*TODO\([^)]+\)\s*:?\s*(.+?)\s*$/);
        if (match) results.push({ title: match[1]!, source: `${relative(root, path)}:${i + 1}` });
      });
    }
  }
  await visit(join(root, 'src'));
  return results;
}

/**
 * The maintainer- or triage-applied labels that mark agent-pickable work on
 * the public tracker. `good first issue` and `help wanted` are the starter
 * queue CONTRIBUTING.md names for new contributors — small, well-scoped work.
 * `agent-ready` is the triage lane's mark (docs/COMMUNITY.md): a clear expected
 * outcome and a way to verify it, at any size — the signal the fleet pulls
 * first. All three mark vetted work an agent can pick up through
 * `phm fleet supply`. Matched on the label name only (trimmed,
 * case-insensitive), never the title — an issue merely discussing one of the
 * phrases is not a signal.
 */
const COMMUNITY_ISSUE_LABELS: ReadonlySet<string> = new Set(['good first issue', 'help wanted', 'agent-ready']);

/**
 * True when an open GitHub issue is fleet-supply work: a TODO marker in the
 * title or a label name, or one of the project's agent-pickable community
 * labels — the starter-queue marks ('good first issue', 'help wanted') or the
 * triage lane's 'agent-ready'. Pull requests and malformed rows never match —
 * the issues API returns PRs with a `pull_request` key and labels as objects
 * carrying `name`.
 */
export function isSupplyIssue(issue: unknown): issue is { title: string; number: number } {
  if (issue === null || typeof issue !== 'object' || Array.isArray(issue)) return false;
  const row = issue as Record<string, unknown>;
  if (row['pull_request']) return false;
  const title = row['title'];
  const number = row['number'];
  const labels = row['labels'];
  if (typeof title !== 'string' || typeof number !== 'number' || !Array.isArray(labels)) return false;
  if (/\bTODO\b/i.test(title)) return true;
  return labels.some((label) => {
    if (label === null || typeof label !== 'object') return false;
    const name = (label as Record<string, unknown>)['name'];
    return typeof name === 'string' &&
      (/\bTODO\b/i.test(name) || COMMUNITY_ISSUE_LABELS.has(name.trim().toLowerCase()));
  });
}

/**
 * The label names an issue row carries, cleaned, deduplicated and sorted —
 * the public metadata the contributor item surfaces. Only string `name`
 * fields count, the same shape isSupplyIssue matches on; string labels and
 * malformed entries are dropped rather than emitted raw. Sorted so the
 * printed list reads the same on every run.
 */
function issueLabelNames(issue: unknown): string[] {
  if (issue === null || typeof issue !== 'object' || Array.isArray(issue)) return [];
  const labels = (issue as Record<string, unknown>)['labels'];
  if (!Array.isArray(labels)) return [];
  const names = new Set<string>();
  for (const label of labels) {
    if (label === null || typeof label !== 'object') continue;
    const name = (label as Record<string, unknown>)['name'];
    if (typeof name !== 'string') continue;
    const cleaned = clean(name);
    if (cleaned) names.add(cleaned);
  }
  return [...names].sort();
}

/** GitHub's ISO-8601 timestamp shape (`2026-12-02T03:01:14Z`). Date.parse
 *  alone accepts prose dates, so the wire shape is checked before parsing —
 *  a value that is not this shape is not a tracker timestamp. */
const ACTIVITY_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;
function activityTimestamp(value: unknown): string | undefined {
  return typeof value === 'string' && ACTIVITY_TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value)) ? value : undefined;
}
/** A tracker counter is a non-negative safe integer; anything else is not a count. */
function activityCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** The freshness triple an issue item carries — filed-at, last-touched and
 *  comment count — with each field present only when it passed validation. */
export interface SupplyActivity {
  createdAt?: string;
  updatedAt?: string;
  commentCount?: number;
}

/** The issue row's activity triple, read off the same untrusted search item
 *  isSupplyIssue matched on. Only fields that pass their checks come back;
 *  a malformed timestamp or count is dropped, never emitted raw. */
function issueActivity(issue: unknown): SupplyActivity {
  if (issue === null || typeof issue !== 'object' || Array.isArray(issue)) return {};
  const row = issue as Record<string, unknown>;
  const createdAt = activityTimestamp(row['created_at']);
  const updatedAt = activityTimestamp(row['updated_at']);
  const comments = activityCount(row['comments']);
  return {
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(comments === undefined ? {} : { commentCount: comments }),
  };
}

/** The candidate's activity triple re-validated for the emitted item:
 *  SupplyCandidate is an internal contract, but a hand-built candidate can
 *  still carry a malformed value — the item emits only what passes. The
 *  --contributor command reuses it for the named-path check's `since`
 *  baseline, so a malformed filed-at timestamp degrades to the same
 *  unknown mark rather than reaching the commits endpoint. */
export function candidateActivity(candidate: SupplyCandidate): SupplyActivity {
  const createdAt = activityTimestamp(candidate.createdAt);
  const updatedAt = activityTimestamp(candidate.updatedAt);
  const comments = activityCount(candidate.commentCount);
  return {
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(comments === undefined ? {} : { commentCount: comments }),
  };
}

/** The issue row's assignment verdict: GitHub's search returns `assignees`
 *  (the full list) and the legacy `assignee` (the first assignee or null).
 *  A non-empty `assignees` array is authoritative — empty means unassigned —
 *  and `assignee` is consulted only when `assignees` is not an array at all.
 *  Only a positive read marks: a missing or malformed field is not proof of
 *  "unassigned" either, so the item simply carries no mark and the
 *  contributor checks the issue page — the same drop-never-guess rule the
 *  activity triple follows. Assignee identities themselves are never read
 *  out: the mark is a boolean, so no tracker handle reaches the report. */
function issueAssigned(issue: unknown): boolean {
  if (issue === null || typeof issue !== 'object' || Array.isArray(issue)) return false;
  const row = issue as Record<string, unknown>;
  const assignees = row['assignees'];
  if (Array.isArray(assignees)) return assignees.length > 0;
  const assignee = row['assignee'];
  return assignee !== null && typeof assignee === 'object' && !Array.isArray(assignee);
}

/** The issue row's lock verdict: GitHub's search returns `locked` — true
 *  when a maintainer has disabled commenting on the issue. Only a positive
 *  true marks: a missing, non-boolean or false field carries no mark — the
 *  same drop-never-guess rule the assignment verdict follows. The lock
 *  reason (`active_lock_reason`) is not read: the mark is a boolean, so no
 *  tracker enum spelling reaches the candidate. */
function issueLocked(issue: unknown): boolean {
  if (issue === null || typeof issue !== 'object' || Array.isArray(issue)) return false;
  return (issue as Record<string, unknown>)['locked'] === true;
}

/** GitHub's documented `author_association` vocabulary for issue and pull
 *  request rows — how the author relates to the repository, from OWNER down
 *  to NONE. The set is the contract: a value outside it is not a tracker
 *  association, so it is dropped rather than emitted as item text. */
const AUTHOR_ASSOCIATIONS: ReadonlySet<string> = new Set([
  'OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR',
  'FIRST_TIMER', 'FIRST_TIME_CONTRIBUTOR', 'NONE', 'MANNEQUIN',
]);

/** The issue row's author-association verdict: GitHub's search returns
 *  `author_association` on every item — the provenance signal that says
 *  whether the spec came from the project itself (OWNER, MEMBER,
 *  COLLABORATOR) or from a community report triage still had to vet
 *  (CONTRIBUTOR, FIRST_TIMER, FIRST_TIME_CONTRIBUTOR, NONE). Only a
 *  documented spelling survives: a missing or unrecognized value carries
 *  no field rather than emitting unvalidated tracker text — the same
 *  drop-never-guess rule the activity triple and assignment verdict
 *  follow. */
function issueAuthorAssociation(issue: unknown): string | undefined {
  if (issue === null || typeof issue !== 'object' || Array.isArray(issue)) return undefined;
  const value = (issue as Record<string, unknown>)['author_association'];
  return typeof value === 'string' && AUTHOR_ASSOCIATIONS.has(value) ? value : undefined;
}

/** The issue row's reaction total: GitHub's search returns `reactions` —
 *  an object whose `total_count` sums every reaction type (+1, heart,
 *  rocket, eyes, ...). The count is the community-interest half of the
 *  trust signals the item already carries: `labels` and `triageHold` say
 *  how the work was vetted, `authorAssociation` who filed it, and this
 *  how many people reacted — the "votes as evidence" docs/COMMUNITY.md
 *  names when deciding what to work on. Only a non-negative safe-integer
 *  `total_count` survives: a missing, non-object or malformed reactions
 *  field emits nothing rather than a guessed 0 — the same
 *  drop-never-guess rule the activity triple follows. */
function issueReactionCount(issue: unknown): number | undefined {
  if (issue === null || typeof issue !== 'object' || Array.isArray(issue)) return undefined;
  const reactions = (issue as Record<string, unknown>)['reactions'];
  if (reactions === null || typeof reactions !== 'object' || Array.isArray(reactions)) return undefined;
  return activityCount((reactions as Record<string, unknown>)['total_count']);
}

/** The most characters a contributor item's issue excerpt carries — enough
 *  of the opening to judge the work, bounded so a long body never floods the
 *  report; the item's `url` still resolves the full text. */
const SUPPLY_EXCERPT_MAX = 280;

/** A tracker body reduced to its bounded one-line preview: control
 *  characters stripped and whitespace flattened by the same `clean` every
 *  emitted field passes, then capped at SUPPLY_EXCERPT_MAX code points with
 *  an ellipsis marking the cut — a body that fits emits verbatim, an empty
 *  or non-string body emits nothing (absent stays absent, never a guessed
 *  ""). Re-running it on an already-excerpted value is a no-op — the cut
 *  ellipsis sits one code point past the bound, so the emit-time
 *  re-validation of a hand-built candidate's excerpt applies the same
 *  transform the scan did. */
function boundExcerpt(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = clean(value);
  if (text === '') return undefined;
  const chars = Array.from(text);
  return chars.length <= SUPPLY_EXCERPT_MAX ? text : `${chars.slice(0, SUPPLY_EXCERPT_MAX).join('')}…`;
}

/** The issue row's body reduced to the bounded preview the contributor item
 *  surfaces — the opening the contributor or their agent reads before
 *  deciding whether the issue page is worth fetching. */
function issueExcerpt(issue: unknown): string | undefined {
  if (issue === null || typeof issue !== 'object' || Array.isArray(issue)) return undefined;
  return boundExcerpt((issue as Record<string, unknown>)['body']);
}

/** The most repo paths one issue's namedPaths carries — the Context and
 *  Pointers sections of a well-formed issue name a handful of files, and
 *  bounding the list keeps a path-listing body from turning the per-item
 *  commit check into an unbounded fan-out. */
const NAMED_PATHS_MAX = 4;
/** The longest token the path validator accepts — a repo-relative file
 *  path past this is prose or a paste artifact, not a pointer. */
const NAMED_PATH_MAX_LENGTH = 200;
/** Characters a repo-relative path segment can carry in this repository's
 *  conventions: word characters plus the `.`, `/`, `@`, `~`, `+` and `-`
 *  real paths use (scoped names like `@scope/pkg`, tilde branches aside).
 *  Whitespace, `:`, `#`, `?`, `%` and friends never appear, so URLs,
 *  `file:line` suffixes before normalization and flag-like tokens all
 *  fail the class outright. */
const REPO_PATH_CHARS = /^[A-Za-z0-9_@~.+/-]+$/;
/** A token that ends in a dotted extension (`CONTRIBUTING.md`,
 *  `src/core/x.ts`) or names a directory depth (`docs/guide`) reads as a
 *  path; a bare word (`Makefile`, `TODO`) does not — precision over
 *  recall, since a missed path only loses a hint while a wrong one spends
 *  a commits read. */
const REPO_PATH_SHAPE = /(?:\/[^/]+|\.[A-Za-z0-9]{1,10})$/;
/** Pure version strings (`v3.30.71`, `1.2.3`) satisfy the extension shape
 *  but name a release, not a file — excluded before the shape check. */
const VERSION_TOKEN = /^v?\d+(?:\.\d+)+$/;

/** One candidate path token reduced to its canonical repo-relative
 *  spelling, or undefined when it is not one. Strips the decorations issue
 *  text puts on pointers — a trailing `#fragment`, a trailing `:line` —
 *  then a leading `./`, and rejects anything the commits endpoint could
 *  not address as a repository path: empty or overlong tokens, characters
 *  outside REPO_PATH_CHARS, absolute or parent-escaping spellings
 *  (`/x`, `../x`, `a/../b`), trailing slashes, and tokens with no file
 *  shape. The result always re-validates identically, so the command can
 *  re-run it on stored candidates without drift. */
function repoPathToken(raw: string): string | undefined {
  let token = raw.trim().replace(/#.*$/, '').replace(/:\d+$/, '').trim();
  if (token.startsWith('./')) token = token.slice(2);
  if (token === '' || token.length > NAMED_PATH_MAX_LENGTH) return undefined;
  if (!REPO_PATH_CHARS.test(token) || VERSION_TOKEN.test(token)) return undefined;
  if (token.startsWith('/') || token.endsWith('/') || token.startsWith('-')) return undefined;
  const segments = token.split('/');
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) return undefined;
  if (!REPO_PATH_SHAPE.test(token)) return undefined;
  return token;
}

/** The backtick spans and markdown link targets an issue body carries, in
 *  document order — the two spellings issue authors use to mark a token as
 *  a literal path or destination rather than prose. A single alternation
 *  keeps interleaved spans in reading order; each captured candidate runs
 *  through repoPathToken, which rejects URLs, anchors, flags and prose. */
const BODY_PATH_TOKEN = /`([^`\n]+)`|\]\(\s*([^)\s]+)/g;

/** The repo-relative paths an issue body names, deduplicated and bounded
 *  to NAMED_PATHS_MAX — the pointers the --contributor named-path commit
 *  check measures churn against. Only string bodies scan; anything else
 *  yields none, and tokens that fail repoPathToken are dropped rather
 *  than guessed at.
 *
 *  Two token classes qualify, and they do not rank equally: a path with a
 *  directory (`docs/CONTRIBUTE-WITH-AN-AGENT.md`,
 *  `.github/ISSUE_TEMPLATE/config.yml`) unambiguously names one file,
 *  while a bare filename (`CONTRIBUTING.md`, `bug_report.md`) may name a
 *  root file or merely abbreviate a nested one the body also spells out
 *  — issue #8581 writes `bug_report.md` for
 *  `.github/ISSUE_TEMPLATE/bug_report.md`. Qualified paths therefore list
 *  first, and a bare token duplicating a qualified path's basename is
 *  dropped: the qualified spelling already covers the file, and checking
 *  the bare root spelling would spend a commits read proving a path that
 *  is not there. What remains — qualified paths, then the bare names no
 *  qualified path explains — keeps document order inside each class and
 *  caps at NAMED_PATHS_MAX, so a path-listing body cannot turn the
 *  per-item check into an unbounded fan-out. */
function issueNamedPaths(issue: unknown): string[] {
  if (issue === null || typeof issue !== 'object' || Array.isArray(issue)) return [];
  const body = (issue as Record<string, unknown>)['body'];
  if (typeof body !== 'string' || body === '') return [];
  const qualified = new Set<string>();
  const bare = new Set<string>();
  for (const match of body.matchAll(BODY_PATH_TOKEN)) {
    const token = repoPathToken(match[1] ?? match[2] ?? '');
    if (token === undefined) continue;
    (token.includes('/') ? qualified : bare).add(token);
  }
  const qualifiedBasenames = new Set([...qualified].map(path => path.slice(path.lastIndexOf('/') + 1)));
  return [...qualified, ...[...bare].filter(name => !qualifiedBasenames.has(name))].slice(0, NAMED_PATHS_MAX);
}

/** The public tracker every supply scan reads; issue and pull URLs share it. */
export const ISSUES_REPO = 'ashlrai/phantom';
/** The repository's HTTPS URL — the base every fetchable contributor link
 *  resolves against: the issue pages items already link, the blob URLs
 *  checkout-local items now carry, and the report's `repoUrl`/`guideUrl`
 *  fields. The contributor report names it so a --json consumer on a machine
 *  with no clone resolves the repo-relative `guide` and item refs against the
 *  tracker instead of guessing which repository they belong to — the same
 *  repo/repoUrl pair the contributor plan carries for its doc paths. */
export const SUPPLY_REPO_URL = `https://github.com/${ISSUES_REPO}`;
// The issue-search endpoint, not /repos/.../issues: that listing mixes pull
// requests into the same pages, and this repo's open pull requests alone
// exceed the ten-page scan bound, so the real issues were never reached.
// `is:issue` keeps only issues, so a short page actually ends the scan. The
// encoded q value is shared verbatim by the fetch URL and the `gh api`
// endpoint — both transports decode it the same.
const ISSUES_QUERY = `q=${encodeURIComponent(`repo:${ISSUES_REPO} is:issue is:open`)}`;
// The same search endpoint scoped to pull requests: `is:pr` keeps only PRs,
// so a short page ends the scan the same way. The contributor view reads it
// for closing references — an issue an open PR already claims is in-flight
// work, not open supply.
const PRS_QUERY = `q=${encodeURIComponent(`repo:${ISSUES_REPO} is:pr is:open`)}`;
const ISSUES_API = 'https://api.github.com/search/issues';
const ISSUES_ENDPOINT = 'search/issues';

/** One item `phm fleet supply --contributor` lists: open work an outside
 * contributor can pick up, rendered from the same candidates the queue
 * suggestion emits — never queue syntax. */
export interface SupplyContributorItem {
  /** Which scan produced it: a public issue, a ROADMAP.md checkbox or a TODO comment. */
  kind: 'issue' | 'roadmap' | 'todo';
  /** Where the work lives: 'GitHub issue #N', 'ROADMAP.md:N' or a repo file:line. */
  ref: string;
  title: string;
  /** Where the work lives, fetchable without a clone: the issue's page on
   *  the tracker the scan read for issue items, the file's blob URL on the
   *  repository's default branch — `#L<n>` anchored to the ref's line — for
   *  checkout-local items whose ref parses as a repo path AND whose scan
   *  proved the checkout tracks the canonical repo (the command withholds
   *  the link when the checkout's git remotes name only other repositories,
   *  since the blob URL would point at upstream content the local read may
   *  not match). Absent when the source attached no fetchable location: a
   *  checkout-local ref that does not end in `:<line>` stays a bare pointer,
   *  and a non-canonical checkout's local items keep only their `ref`. */
  url?: string;
  /** Issue items only: the issue body's opening, whitespace-flattened to one
   *  line and bounded to SUPPLY_EXCERPT_MAX characters with an ellipsis
   *  marking the cut — the preview the contributor or their agent reads to
   *  judge the work before opening the issue page, which still carries the
   *  full text. Absent when the body is empty or failed validation;
   *  checkout-local items never carry it. */
  excerpt?: string;
  /** The producing scan's instruction for whoever works the item, carried
   * verbatim — today only issue items carry one: the "Fixes #N" PR-body
   * reference that closes the issue on merge. Absent when the scan attached
   * none. */
  guidance?: string;
  /** The producing scan's label names, cleaned and sorted — today only issue
   * items carry them: the issue's own tracker labels, so the maintainer-
   * applied curation the admission check matched on ('good first issue',
   * 'help wanted', 'agent-ready') stays visible to the contributor picking
   * work. Absent when the source attached none. */
  labels?: string[];
  /** Issue items only: the issue's tracker activity — `createdAt` when it was
   * filed, `updatedAt` when it was last touched (every comment, label and
   * cross-reference bumps it) and `commentCount` how many comments it
   * carries — so the contributor can weigh a fresh, discussed issue against
   * one untouched since it was filed. Absent when the scan attached none or
   * a value failed validation; checkout-local items never carry them. */
  createdAt?: string;
  updatedAt?: string;
  commentCount?: number;
  /** Issue items only: true when the tracker row named at least one assignee
   *  — the issue's own "someone owns this" mark, the claim signal the
   *  in-flight and merged-refs marks cover for pull requests but neither can
   *  see before a PR exists. An assigned issue may already have an owner, so
   *  the contributor checks the issue and its comments before starting
   *  rather than reading it as untouched supply. A boolean only — assignee
   *  identities never reach the report. Absent when the scan attached no
   *  assignment or the field failed validation; checkout-local items never
   *  carry it. */
  assigned?: boolean;
  /** Issue items only: true when the tracker reports the issue's
   *  conversation locked — commenting disabled, so the contributor cannot
   *  ask clarifying questions or report problems on the issue and must
   *  judge the work from the issue text and its existing comments alone.
   *  The mark is a boolean only — the lock reason stays on the issue page.
   *  Absent when the scan attached no lock state or the field failed
   *  validation; checkout-local items never carry it. */
  locked?: boolean;
  /** True when the item's cleaned label names carry the maintainer's
   *  'good first issue' mark — docs/COMMUNITY.md's label for small,
   *  well-scoped starter work, and the same case-insensitive match
   *  (`hasGoodFirstIssueLabel`) the item's ranking used to list it ahead of
   *  scan order. Emitted as the ranking verdict itself rather than left for
   *  a --json consumer to re-derive from `labels`, whose spellings keep
   *  tracker casing: 'Good First Issue' promotes identically but a
   *  case-sensitive `labels` check would miss it and read the item as
   *  ordinary supply. The mark follows the item's own labels whatever the
   *  kind — real scans never label checkout-local work — so it can never
   *  diverge from the ranking partition. Present only when the mark
   *  matched; an item with no matching label emits no field. */
  goodFirstIssue?: true;
  /** Issue items only: the triage hold labels the issue carries —
   *  'needs-info' or 'needs-triage', docs/COMMUNITY.md's "not ready yet"
   *  half of the supply vocabulary — as canonical sorted spellings.
   *  Labels are independent marks, not a state machine, so a hold label
   *  can sit beside a supply label: the ready marks may be stale, or the
   *  report is being re-triaged, and either way the contributor checks
   *  the issue and its latest comments before investing — the same
   *  check-first caveat `assigned` carries. Present only when a hold
   *  label matched; checkout-local items never carry it. */
  triageHold?: string[];
  /** Issue items only: the not-workable labels the issue carries —
   *  'duplicate', 'invalid', 'question' or 'wontfix', the close-out half
   *  of the tracker's own label vocabulary — as canonical sorted
   *  spellings. Labels are independent marks, so one can sit stale
   *  beside a supply label: the ready marks may be stale, the negative
   *  mark may be, or the work may genuinely be unpickable — either way
   *  the contributor checks the issue and its latest comments before
   *  investing, the same check-first caveat `triageHold` and `assigned`
   *  carry. Present only when a not-workable label matched;
   *  checkout-local items never carry it. */
  notWorkable?: string[];
  /** Issue items only: the issue author's association with the repository —
   *  GitHub's `author_association` value, reported verbatim when it is one
   *  of the documented spellings (OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR,
   *  FIRST_TIMER, FIRST_TIME_CONTRIBUTOR, NONE, MANNEQUIN). The provenance
   *  half of the trust signals the item already carries: `labels` and
   *  `triageHold` say how the work was vetted, this says who filed it —
   *  maintainer-filed specs and community-filed reports that earned the
   *  supply marks read differently to a contributor deciding where to
   *  invest. A missing or unrecognized value emits no field rather than a
   *  guessed association; checkout-local items never carry it. */
  authorAssociation?: string;
  /** Issue items only: the issue's tracker reaction total —
   *  `reactions.total_count`, the community-interest signal
   *  docs/COMMUNITY.md names when deciding what to work on — reported
   *  verbatim when the tracker value validated as a non-negative integer
   *  (a verified 0 is real data and stays in the JSON; text mode prints
   *  the count only when positive, since zero reactions is the
   *  unremarkable default). A missing or malformed reactions object
   *  carries no field rather than a guessed count; checkout-local items
   *  never carry it. */
  reactionCount?: number;
  /** Issue items only: the open pull requests whose closing reference
   *  already claims this issue — the in-flight evidence the report's
   *  `inFlight` entries carry keyed by issue number, repeated on the item
   *  so a --json consumer reads the claim off the item itself instead of
   *  parsing `ref` back into a number and joining the report array.
   *  Sorted positive integers, exactly the report entry's `prs`; absent
   *  when the PR scan could not read or named no claim — unknown stays
   *  unknown, never an empty list. Checkout-local items never carry it. */
  inFlightPrs?: number[];
  /** Issue items only: the freshest `updated_at` among the claiming pull
   *  requests the scan verified — the claim's freshness read, the same
   *  value the report's `inFlight` entry carries as `claimActivity`.
   *  Present only beside `inFlightPrs` when the scan verified a timestamp;
   *  a timestamp-less scan emits no field rather than a guessed date.
   *  Checkout-local items never carry it. */
  claimActivity?: string;
  /** Issue items only: the merged pull requests that referenced this
   *  issue without closing it — possibly-landed work the ranking demotes
   *  behind verified-clean supply, repeated from the report's `mergedRefs`
   *  entry so the item carries its own verify-first evidence. Sorted
   *  positive integers; absent when the timeline check found no merged
   *  reference or did not complete — unknown stays unknown, never a
   *  guessed empty verdict. Checkout-local items never carry it. */
  landedRefs?: number[];
  /** Issue items only: true when this issue's merged-reference timeline
   *  check did not complete — the timeline was unreadable or the walk hit
   *  its page bound — so related merged work can be neither confirmed nor
   *  ruled out; the report's `mergedRefsUnknown` membership repeated on
   *  the item. An absent `landedRefs` beside this mark is an unrun check,
   *  never verified-clean. Checkout-local items never carry it. */
  mergedRefsUnknown?: true;
  /** Issue items only: the pull requests that referenced this issue and
   *  closed without merging — completed attempts that did not land through
   *  that PR, repeated from the report's `unmergedRefs` entry so the item
   *  carries its own check-first evidence. For a still-open issue such a
   *  reference means the work either landed another way or the approach was
   *  rejected, so the contributor verifies what remains on master before
   *  assuming untouched supply — the same check-first reading `landedRefs`
   *  carries, weaker evidence so it never demotes the item. Sorted positive
   *  integers; absent when the timeline check found no closed-unmerged
   *  reference or did not complete — unknown stays unknown, never a guessed
   *  empty verdict. Checkout-local items never carry it. */
  unmergedRefs?: number[];
  /** Issue items only: the repo-relative paths the issue body named that
   *  have commits on the default branch after the issue was filed — the
   *  staleness evidence no PR reference can carry: work satisfied by
   *  commits that never mentioned the issue leaves it open, unclaimed and
   *  unmarked, but the named files still show the churn. Sorted; present
   *  only when the per-path commit check completed and found at least
   *  one — an absent field is "no flagged path", never proof the ask
   *  still stands. The mark never demotes: file churn is weaker evidence
   *  than a merged-PR reference, so it is check-first evidence only.
   *  Checkout-local items never carry it. */
  pathsChanged?: string[];
  /** Issue items only: true when this item's named-path commit check
   *  could not complete — a commits read failed, or the issue carried
   *  named paths but no usable filed-at timestamp to measure "since"
   *  against — so an absent `pathsChanged` beside this mark is an unrun
   *  check, never verified-clean. The same unknown-stays-unknown contract
   *  `mergedRefsUnknown` keeps. Checkout-local items never carry it. */
  pathsCheckUnknown?: true;
}

/** readIssues' source spelling; the captured number builds the issue URL. */
const ISSUE_REF = /^GitHub issue #(\d+)$/;

/** The issue number a contributor item's `GitHub issue #N` ref names, or
 * null for checkout-local refs (ROADMAP.md lines, file:line pointers). The
 * command layer uses it to join emitted items to the open-PR closing
 * references readOpenPrIssueRefs reports. */
export function supplyIssueNumber(ref: string): number | null {
  const match = ISSUE_REF.exec(ref);
  return match ? Number(match[1]) : null;
}

/** The starter-queue label whose meaning includes scope: docs/COMMUNITY.md
 *  applies 'good first issue' only when the work is also small and well
 *  scoped, so it is the contributor list's start-here mark — the one label
 *  whose promotion is the label's own meaning rather than an invented
 *  ranking. Matched on the emitted label names case-insensitively, the same
 *  normalization isSupplyIssue's admission check uses. */
const GOOD_FIRST_ISSUE_LABEL = 'good first issue';

/** True when a label list — a supply candidate's or an emitted contributor
 *  item's, both already cleaned — carries the maintainer's 'good first
 *  issue' mark. Matched case-insensitively, the same normalization
 *  isSupplyIssue's admission check and isGoodFirstIssueItem use, so a
 *  tracker label spelled 'Good First Issue' promotes identically. The one
 *  predicate both suggestion paths share: planSupply orders READY lines by
 *  it and supplyContributorItems partitions the contributor page by it. */
function hasGoodFirstIssueLabel(labels: readonly string[] | undefined): boolean {
  return labels?.some(label => label.trim().toLowerCase() === GOOD_FIRST_ISSUE_LABEL) ?? false;
}

/** True when an emitted contributor item carries the maintainer's
 *  'good first issue' mark — the starter-queue label docs/COMMUNITY.md
 *  applies only to small, well-scoped work. Matched on the item's cleaned
 *  label names case-insensitively, the same normalization isSupplyIssue's
 *  admission check uses. The command layer reuses it to name the ranking
 *  once in text mode. */
export function isGoodFirstIssueItem(item: SupplyContributorItem): boolean {
  return hasGoodFirstIssueLabel(item.labels);
}

/** True when an emitted contributor item carries tracker vetting marks —
 *  the `assigned`/`locked` booleans or a non-empty `triageHold`/
 *  `notWorkable` list, the same check-first evidence supplyVettingMarks
 *  reads on the candidate, re-emitted on the item itself (issue items
 *  only: the emit gates every mark on the issue row, so checkout-local
 *  items never flag). supplyContributorItems' flagged tier and the
 *  command's starter-leads check share it, so an item's rank always
 *  agrees with the marks a --json consumer sees on it: an item lands in
 *  the flagged tier iff it carries at least one mark. */
export function contributorItemFlagged(item: SupplyContributorItem): boolean {
  // An empty mark list carries no mark — the same `.length > 0` reading
  // supplyVettingMarks applies to the candidate's derived fields, so the
  // item-level verdict can never diverge from the candidate-level one on a
  // hand-built or future-emitted `triageHold: []`/`notWorkable: []`.
  return item.assigned === true || item.locked === true ||
    (item.triageHold?.length ?? 0) > 0 || (item.notWorkable?.length ?? 0) > 0;
}

/** The triage hold labels docs/COMMUNITY.md names for work that is "not
 *  ready yet": 'needs-info' asks the reporter for detail before triage can
 *  proceed and 'needs-triage' says nobody has triaged the report yet. Labels
 *  are independent marks rather than a state machine, so a hold label can
 *  sit beside a supply label — the ready marks may be stale, or the report
 *  is being re-triaged — and the contributor checks the issue and its
 *  latest comments before investing, the same check-first caveat `assigned`
 *  carries. Matched on the cleaned label names case-insensitively, the same
 *  normalization the admission check and the starter-queue promotion use. */
const TRIAGE_HOLD_LABELS = new Set(['needs-info', 'needs-triage']);

/** The canonical sorted hold-label spellings an issue item's cleaned label
 *  list carries, or an empty object when none matched — the emit-time
 *  re-validation `assigned` and the activity triple get, applied to the
 *  label names the item already emits. */
function triageHoldField(labels: readonly string[]): { triageHold?: string[] } {
  const hold = [...new Set(labels.map(label => label.trim().toLowerCase()).filter(label => TRIAGE_HOLD_LABELS.has(label)))].sort();
  return hold.length > 0 ? { triageHold: hold } : {};
}

/** GitHub's default close-out labels — the tracker's own "this is
 *  probably not workable code" vocabulary: 'duplicate' names work
 *  already covered by another issue, 'invalid' says the report is not
 *  a real problem, 'question' marks a Q&A rather than a change request
 *  and 'wontfix' is the maintainer's "this will not be worked" verdict.
 *  Labels are independent marks, so one can sit stale beside a supply
 *  label — 'agent-ready' next to 'wontfix' reads as vetted starter work
 *  while the tracker itself may already have judged it unpickable — and
 *  the contributor checks the issue and its latest comments before
 *  investing, the same check-first caveat `triageHold` carries. Matched
 *  on the cleaned label names case-insensitively, the same
 *  normalization the admission check, the starter-queue promotion and
 *  the other marks use. */
const NOT_WORKABLE_LABELS = new Set(['duplicate', 'invalid', 'question', 'wontfix']);

/** The canonical sorted not-workable-label spellings an issue item's
 *  cleaned label list carries, or an empty object when none matched —
 *  the emit-time re-validation `triageHold` and `assigned` get, applied
 *  to the label names the item already emits. */
function notWorkableField(labels: readonly string[]): { notWorkable?: string[] } {
  const marks = [...new Set(labels.map(label => label.trim().toLowerCase()).filter(label => NOT_WORKABLE_LABELS.has(label)))].sort();
  return marks.length > 0 ? { notWorkable: marks } : {};
}

/** The tracker vetting marks that flag an issue candidate as weaker supply
 *  for the READY-line path — the same check-first evidence the contributor
 *  item emits for a person to judge: `assigned` (the tracker's own "someone
 *  owns this"), `locked` (commenting disabled), the triage-hold labels
 *  ('needs-info', 'needs-triage' — "not ready yet") and the not-workable
 *  labels ('duplicate', 'invalid', 'question', 'wontfix' — the tracker's
 *  "probably unpickable" verdict). Field names and spellings match the
 *  contributor item's marks exactly so a --json consumer reads one
 *  vocabulary across both views. */
export interface SupplyVettingMarks {
  assigned?: true;
  locked?: true;
  triageHold?: string[];
  notWorkable?: string[];
}

/** The vetting marks a supply candidate carries, or null when it carries
 *  none — the flag planSupply's third tier and both modes' report `flagged`
 *  lists read. Only positive evidence flags: `assigned` and
 *  `locked` count on `=== true` and the label marks derive through the same
 *  canonicalization the contributor item emit applies, so a hand-built
 *  candidate with absent or unvalidated fields reads clean rather than
 *  guessing doubt. Checkout-local candidates never carry tracker marks —
 *  they have no issue row — so ROADMAP and TODO suggestions stay
 *  unflagged. */
export function supplyVettingMarks(candidate: SupplyCandidate): SupplyVettingMarks | null {
  const marks: SupplyVettingMarks = {
    ...(candidate.assigned === true ? { assigned: true as const } : {}),
    ...(candidate.locked === true ? { locked: true as const } : {}),
    ...triageHoldField(candidate.labels ?? []),
    ...notWorkableField(candidate.labels ?? []),
  };
  return marks.assigned === true || marks.locked === true ||
    (marks.triageHold?.length ?? 0) > 0 || (marks.notWorkable?.length ?? 0) > 0 ? marks : null;
}

/** The compact mark list a flagged verdict prints — the same words the
 *  contributor item's text marks use, joined for a note or report line:
 *  'assigned on the tracker', 'conversation locked', 'triage hold:
 *  needs-info', 'not workable: wontfix'. planSupply appends it to an
 *  emitted flagged READY line and the command names it per issue in text
 *  mode, so the worker sees which marks to verify rather than a bare
 *  "flagged". */
export function vettingMarksSummary(marks: SupplyVettingMarks): string {
  const parts: string[] = [];
  if (marks.assigned === true) parts.push('assigned on the tracker');
  if (marks.locked === true) parts.push('conversation locked');
  if (marks.triageHold !== undefined) parts.push(`triage hold: ${marks.triageHold.join(', ')}`);
  if (marks.notWorkable !== undefined) parts.push(`not workable: ${marks.notWorkable.join(', ')}`);
  return parts.join('; ');
}

/** The fetchable blob URL for a checkout-local ref on the repository's
 *  default branch — `<repo path>:<line>` becomes `.../blob/master/<path>#L<line>`,
 *  the same resolution the contributor plan's `url` fields give doc paths,
 *  extended to the file:line pointers ROADMAP/TODO sources emit. Only refs
 *  spelled like repo paths earn a link: the character class admits the
 *  letters, digits, `_`, `.`, `/`, `\` and `-` real checkout paths carry and
 *  rejects anything with spaces or `#`, so a malformed ref gets no url rather
 *  than a fabricated link. Windows `\` separators normalize to `/` in the
 *  URL while `ref` keeps its emitted spelling, and each path segment is
 *  percent-encoded. */
function checkoutItemUrl(ref: string): string | undefined {
  const match = /^([\w./\\-]+):(\d+)$/.exec(ref);
  if (match === null) return undefined;
  const path = match[1]!.replace(/\\/g, '/');
  return `${SUPPLY_REPO_URL}/blob/master/${path.split('/').map(encodeURIComponent).join('/')}#L${match[2]}`;
}

/**
 * The contributor view of the supply candidates, deduped for a human picking
 * work on the tracker rather than a lane queueing READY lines. The two
 * candidate kinds carry different identities, so they dedupe differently:
 * an issue item's identity is its tracker row — `GitHub issue #N` — and the
 * issue scan can never emit the same row twice, so issue items dedupe by
 * number. Two open issues that share a title are two distinct tracker
 * entities, each with its own labels, activity triple and claim marks;
 * collapsing them on title would hide real supply from the page and make
 * `available` undercount it. A checkout-local item's only identity is its
 * title — a ROADMAP line and a TODO comment can describe the same task —
 * so local items keep planSupply's one-item-per-title rule, checked
 * against every title already emitted: a local item matching an issue's
 * title still collapses into the issue, which carries the richer tracker
 * metadata. There is no queue to hint and no lane to name — an outside
 * contributor picks work on the tracker, so items name their source
 * instead of emitting READY lines. Issue refs carry the issue's URL, the
 * producing scan's guidance verbatim — the "Fixes #N" closing instruction a
 * merged pull request needs, the same clause READY lines append — and the
 * issue body's bounded opening as `excerpt`, so the item itself teaches the
 * convention that keeps finished work from being re-listed as open supply
 * and shows enough of the ask to judge the work before the issue page is
 * worth fetching. Checkout-local refs stay file:line pointers into
 * the phantom checkout and now carry the file's blob URL beside them, so
 * every emitted item resolves on the report's named repo without a clone.
 * In-flight pull-request marks live on the command's report (`inFlight`),
 * not on the items; the tracker's own assignment mark rides the item as
 * `assigned`, since it arrives on the same issue row the scan already read,
 * and the triage hold labels the row carries ride it as `triageHold` —
 * 'needs-info' or 'needs-triage' beside a supply label means the ready
 * marks may be stale or the report is being re-triaged, so the contributor
 * checks the issue first rather than reading it as untouched supply.
 * The tracker's close-out labels ride it as `notWorkable` — 'duplicate',
 * 'invalid', 'question' or 'wontfix' beside a supply label means the
 * tracker itself may already have judged the work unpickable, so the
 * contributor checks the issue and its latest comments before investing.
 *
 * `options.checkoutItemUrls === false` withholds the canonical blob URL
 * from checkout-local items only — issue items keep their tracker link
 * either way, since that URL names the issue page the scan actually read.
 * The command sets it when the checkout's git remotes prove the local
 * sources were read from a repository that does not track ashlrai/phantom:
 * the blob URL resolves on the named repo's default branch, so a fork-only
 * checkout's `ref` would pair local content with an upstream link that may
 * not carry it — the item keeps its honest `ref` pointer instead.
 *
 * Items carrying the maintainer's 'good first issue' mark list first within
 * their tier — the label names small, well-scoped starter work, which is
 * exactly what a first-time contributor should see at the top of the page.
 * The other starter signals ('help wanted', 'agent-ready') and the
 * unlabeled checkout-local items carry no scope order, so inventing one
 * would be editorial: they keep scan order behind the promoted tier. Items
 * whose issue a merged pull request referenced (landedRefs) rank behind
 * every verified-clean item regardless of marks — possibly-landed work
 * never leads the page — and the starter promotion composes inside each
 * tier, so a landed starter never outranks clean ordinary work; the
 * per-item merged-PR caveat the command prints carries the evidence.
 * Tracker vetting marks rank behind both tiers, the same demotion
 * planSupply applies to READY lines: an item carrying `assigned`, `locked`,
 * a triage-hold or a not-workable mark may be owned, frozen, not ready or
 * already judged unpickable — possibly-stale marks, so flagged items
 * demote rather than drop, trailing even possibly-landed work, and a
 * flagged+landed item lands in the flagged tier. contributorItemFlagged
 * reads the item's own emitted marks, so an item's tier always agrees
 * with the fields a --json consumer sees on it. The partitions are stable
 * and the page bound applies after ranking, so a starter item that scanned
 * past position n still makes the emitted page instead of reading as
 * absent supply, and a flagged item emits last rather than dropping when
 * cleaner supply runs short.
 */
export function supplyContributorItems(candidates: SupplyCandidate[], n: number,
  options?: { checkoutItemUrls?: boolean }): SupplyContributorItem[] {
  const seenTitles = new Set<string>();
  const seenIssues = new Set<number>();
  // Landed-work evidence and tracker vetting marks split the emitted items
  // into three tiers, the same demotions planSupply applies to READY lines:
  // an item whose issue a merged pull request referenced (landedRefs, set
  // by the command's per-issue timeline check) may be partly or fully on
  // master, so it trails every verified-clean item — the starter mark says
  // the work is small and well-scoped, never that it is still undone — and
  // an item carrying vetting marks (assigned, locked, a triage hold or a
  // not-workable label) may be owned, frozen, not ready or already judged
  // unpickable, so it trails even possibly-landed work: the marks can be
  // stale, but they are the strongest supply doubt short of an open
  // closing claim. contributorItemFlagged reads the item's own emitted
  // marks — the same fields a --json consumer sees — so an item lands in
  // the flagged tier iff it carries at least one, and a flagged+landed
  // item lands in the flagged tier. Nothing is dropped: when cleaner
  // supply runs short the doubtful item still emits, last. Dedupe runs on
  // the single scan-order pass above exactly as before — the tier split
  // happens only at emit, so a landed issue and a clean checkout-local
  // item sharing a title still collapse the local item into whichever
  // emitted first in scan order, never listing the same work twice.
  const cleanItems: SupplyContributorItem[] = [];
  const landedItems: SupplyContributorItem[] = [];
  const flaggedItems: SupplyContributorItem[] = [];
  // Checkout-local blob URLs resolve on the canonical repo's default branch;
  // the command withholds them (checkoutItemUrls:false) when the checkout's
  // remotes prove the local read came from a repository that does not track
  // it, so a fork-only checkout never pairs local content with an upstream
  // link that may not carry it. Issue links are unaffected — they name the
  // tracker page the scan read, not the checkout.
  const checkoutUrls = options?.checkoutItemUrls !== false;
  // Issue items are the authoritative tracker rows: they dedupe on their
  // number and always emit, while a checkout-local item carrying the same
  // title names the same work and collapses into the issue. That collapse
  // must not depend on scan order — the candidate gather happens to emit
  // issues first, but a caller-built list could place a ROADMAP line or
  // TODO comment ahead of its issue twin, where a single forward pass would
  // list the same work twice (once as the local item, once as the issue).
  // Collect every issue candidate's title hash up front so the local item's
  // title check sees the whole issue set, emitted or not; only the local
  // side consults it, since issues still dedupe on number alone.
  const issueTitleHashes = new Set<string>();
  for (const candidate of candidates) {
    if (ISSUE_REF.exec(clean(candidate.source)) === null) continue;
    const title = clean(candidate.title);
    if (title) issueTitleHashes.add(titleHash(title));
  }
  for (const candidate of candidates) {
    const title = clean(candidate.title);
    if (!title) continue;
    const ref = clean(candidate.source);
    const issue = ISSUE_REF.exec(ref);
    const issueNumber = issue === null ? null : Number(issue[1]);
    const hash = titleHash(title);
    // Issue items dedupe on their tracker number — the scan never emits the
    // same row twice, so only a hand-built list can repeat one — while
    // checkout-local items dedupe on title against every emitted item and
    // every issue candidate, so a ROADMAP line or TODO comment matching an
    // issue's (or another local item's) title still collapses into the work
    // already listed, whichever side scanned first.
    if (issueNumber === null ? seenTitles.has(hash) || issueTitleHashes.has(hash) : seenIssues.has(issueNumber)) continue;
    seenTitles.add(hash);
    if (issueNumber !== null) seenIssues.add(issueNumber);
    const guidance = candidate.guidance ? clean(candidate.guidance) : '';
    // Every emitted item names a fetchable location on the report's named
    // repo: issue items link the tracker's issue page, checkout-local items
    // link the file's blob URL when the ref carries a line and the scan
    // vouched the checkout tracks that repo — a --json consumer with no
    // clone never holds a bare repo-relative pointer it cannot resolve.
    const url = issue ? `${SUPPLY_REPO_URL}/issues/${issue[1]}` : checkoutUrls ? checkoutItemUrl(ref) : undefined;
    // Label names pass through cleaned like title and ref — a control
    // character or blank entry never reaches the printed item — and sorted
    // so the emitted list reads the same however the candidate was built.
    const labels = candidate.labels === undefined
      ? []
      : [...new Set(candidate.labels.map(clean).filter(l => l.length > 0))].sort();
    const reactionCount = issue ? activityCount(candidate.reactionCount) : undefined;
    const excerpt = issue ? boundExcerpt(candidate.excerpt) : undefined;
    const item: SupplyContributorItem = {
      kind: issue ? 'issue' : ref.startsWith('ROADMAP.md:') ? 'roadmap' : 'todo',
      ref,
      title,
      ...(url === undefined ? {} : { url }),
      // The body opening is tracker content too — issue items only, and only
      // a bounded cleaned string: a hand-built candidate carrying anything
      // else emits no field rather than unvalidated tracker text, the same
      // re-validation the activity triple gets.
      ...(excerpt === undefined ? {} : { excerpt }),
      ...(guidance ? { guidance } : {}),
      ...(labels.length > 0 ? { labels } : {}),
      // The assignment mark is tracker metadata too — issue items only, and
      // only a positive true: a hand-built candidate carrying anything else
      // emits no mark rather than a guessed "unassigned".
      ...(issue && candidate.assigned === true ? { assigned: true } : {}),
      // The lock mark is tracker state too — issue items only, and only a
      // positive true: a hand-built candidate carrying anything else emits
      // no mark rather than a guessed "unlocked".
      ...(issue && candidate.locked === true ? { locked: true } : {}),
      // The starter mark is the ranking verdict itself — the same
      // case-insensitive label match isGoodFirstIssueItem applies when it
      // partitions the page — emitted for any item whose cleaned labels
      // carry it, whatever the kind, so a --json consumer reads the mark
      // the ranking applied instead of re-deriving it from tracker-cased
      // label names. Real scans never label checkout-local work, but the
      // emit follows the item's own labels rather than gating on `issue`,
      // so it can never diverge from the partition.
      ...(hasGoodFirstIssueLabel(labels) ? { goodFirstIssue: true as const } : {}),
      // The triage hold mark derives from the cleaned label names the item
      // already emits — issue items only, and only when a hold label
      // actually matched.
      ...(issue ? triageHoldField(labels) : {}),
      // The not-workable mark derives from the same cleaned label names —
      // issue items only, and only when a close-out label actually
      // matched.
      ...(issue ? notWorkableField(labels) : {}),
      // The activity triple is tracker metadata — issue items only; the URL
      // every item kind can carry is not. Checkout-local candidates carry
      // no tracker activity and emit none.
      ...(issue ? candidateActivity(candidate) : {}),
      // The author association is tracker provenance too — issue items
      // only, and only a documented spelling: a hand-built candidate
      // carrying anything else emits no field rather than unvalidated
      // tracker text, the same re-validation assigned gets.
      ...(issue && candidate.authorAssociation !== undefined && AUTHOR_ASSOCIATIONS.has(candidate.authorAssociation)
        ? { authorAssociation: candidate.authorAssociation } : {}),
      // The reaction total is tracker metadata too — issue items only, and
      // only a validated count: a hand-built candidate carrying anything
      // else emits no field rather than an unvalidated tracker number, the
      // same re-validation the activity triple gets.
      ...(reactionCount === undefined ? {} : { reactionCount }),
    };
    (contributorItemFlagged(item) ? flaggedItems
      : landedPrs(candidate).length > 0 ? landedItems : cleanItems).push(item);
  }
  // Within each tier the maintainer's 'good first issue' mark still
  // promotes — a landed or flagged starter leads its own block but never
  // outranks cleaner ordinary work, the same tiered composition
  // planSupply applies.
  const tiered = (list: SupplyContributorItem[]) => [
    ...list.filter(isGoodFirstIssueItem),
    ...list.filter(item => !isGoodFirstIssueItem(item)),
  ];
  return [...tiered(cleanItems), ...tiered(landedItems), ...tiered(flaggedItems)].slice(0, Math.max(0, n));
}

const GH_TIMEOUT_MS = 15_000;
const GH_MAX_BUFFER = 8 * 1024 * 1024;

/**
 * Transport seams for the open-issue scan. Tests substitute both; production
 * uses the anonymous REST read and, only when that fails, an authenticated
 * `gh api` call. The issue-search API meters anonymous callers per IP — far
 * tighter than an authenticated token's budget and shared across every agent
 * behind one NAT address — which is the failure this exists for. A machine
 * with no gh, or a signed-out gh, fails the same way the anonymous read did:
 * the source reports `unknown`, never a partial or fabricated count.
 */
export interface SupplyIssueScanDeps {
  fetchImpl?: typeof fetch;
  /** Runs `gh api <endpoint>` and resolves its stdout; rejects when gh is absent, signed out or the call fails. */
  ghApi?: (endpoint: string) => Promise<string>;
  /** Optional out-latch the scans set when any search page reports GitHub's
   *  `incomplete_results` flag — the caller learns the result set is partial
   *  without the scans' return shapes changing. Pass a fresh `{ value: false }`
   *  per scan; a stubbed reader that ignores deps simply never sets it, which
   *  is honest — a stub defines the complete scan. */
  incomplete?: { value: boolean };
  /** Optional out-latch the scans set to the tracker's reported `total_count`
   *  — the query's full match count, identical on every page of one scan.
   *  Pass a fresh `{ value: null }` per scan; a stubbed reader that ignores
   *  deps leaves it null and the report omits the total rather than guessing
   *  one. Only a page whose `total_count` validated as a non-negative safe
   *  integer writes the latch — a missing or malformed total on a later page
   *  never erases an earlier real reading. */
  total?: { value: number | null };
}

/** The real gh path: one bounded `gh api` call whose stdout is the response body. */
async function ghApiDefault(endpoint: string): Promise<string> {
  const { stdout } = await execFileAsync('gh', ['api', endpoint], { timeout: GH_TIMEOUT_MS, maxBuffer: GH_MAX_BUFFER });
  return stdout;
}

/** This machine's gh presence verdict for the contributor report's
 * unknown-source fix: 'ok' an executable gh answered `--version` — or sits
 * at an allowlisted install path a PATH-stripped session cannot see —
 * 'absent' no gh was found on PATH or at those locations, 'unknown' the
 * check itself could not complete, never a verdict either way. The spawn
 * resolves gh through this process's PATH exactly like `gh api` itself
 * does; an ENOENT — PATH found no gh — falls back to the allowlist before
 * 'absent' is claimed, the same order the node git probe gives git, so a
 * session whose PATH strips gh's directory does not misreport an installed
 * binary as absent. */
export type SupplyGhPresence = 'ok' | 'absent' | 'unknown';
export function probeGhPresence(run: typeof spawnSync = spawnSync, deps: ProviderBinaryDeps = {}): SupplyGhPresence {
  try {
    const r = run('gh', ['--version'], { stdio: 'ignore', timeout: 5_000 });
    if (r.error === undefined) return r.status === 0 ? 'ok' : 'unknown';
    if ((r.error as NodeJS.ErrnoException).code !== 'ENOENT') return 'unknown';
    const executable = deps.executable ?? executableFile;
    return binaryCandidates('gh', deps).some(executable) ? 'ok' : 'absent';
  } catch { return 'unknown'; }
}

/** The search response wraps its page in `{ total_count, incomplete_results, items }`.
 *  GitHub flags a timed-out or overloaded search with `incomplete_results: true`:
 *  the items are real rows, but the matching set is larger than what came back —
 *  so the page carries the flag beside the rows and the caller decides how to
 *  report the partial coverage. A non-boolean flag is not a search response at
 *  all — the same strictness fleet-truth's merge search applies. `total_count`
 *  gets the field-level tolerance the activity triple gets instead: it is
 *  report metadata, not scan input, so a missing or malformed total drops to
 *  null — the scan still reads — rather than failing a page whose rows and
 *  completeness flag are sound. */
function issuePage(data: unknown): { items: unknown[]; incomplete: boolean; total: number | null } {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid issues response');
  const row = data as Record<string, unknown>;
  const items = row['items'];
  const incomplete = row['incomplete_results'];
  const totalCount = row['total_count'];
  if (!Array.isArray(items) || typeof incomplete !== 'boolean') throw new Error('Invalid issues response');
  const total = typeof totalCount === 'number' && Number.isSafeInteger(totalCount) && totalCount >= 0 ? totalCount : null;
  return { items, incomplete, total };
}

/**
 * One page of search rows for `query` (an already-encoded `q=...` value).
 * The anonymous fetch stays the fast path; the first failure latches
 * `anonymousDown` so later pages go straight to gh instead of spending a
 * doomed request each. gh failure propagates — there is no third transport.
 */
async function searchPage(query: string, page: number, deps: SupplyIssueScanDeps, anonymousDown: { value: boolean }): Promise<{ items: unknown[]; incomplete: boolean; total: number | null }> {
  const q = `${query}&per_page=100&page=${page}`;
  let result: { items: unknown[]; incomplete: boolean; total: number | null } | null = null;
  if (!anonymousDown.value) {
    try {
      const fetchImpl = deps.fetchImpl ?? fetch;
      const response = await fetchImpl(`${ISSUES_API}?${q}`, {
        headers: { 'User-Agent': 'phantom-fleet-supply', Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error('GitHub issues unavailable');
      result = issuePage(await response.json());
    } catch {
      anonymousDown.value = true;
    }
  }
  if (result === null) {
    const ghApi = deps.ghApi ?? ghApiDefault;
    result = issuePage(JSON.parse(await ghApi(`${ISSUES_ENDPOINT}?${q}`)));
  }
  // The tracker's own completeness flag rides every page either transport
  // served: one flagged page makes the whole scan's coverage a lower bound.
  if (result.incomplete && deps.incomplete !== undefined) deps.incomplete.value = true;
  // The reported total is the query's match count — identical on every page —
  // so each page's write is the same value; only a validated total writes,
  // so a malformed later page never erases an earlier real reading.
  if (result.total !== null && deps.total !== undefined) deps.total.value = result.total;
  return result;
}

export async function readIssues(deps: SupplyIssueScanDeps = {}): Promise<SupplyCandidate[]> {
  const results: SupplyCandidate[] = [];
  const anonymousDown = { value: false };
  for (let page = 1; page <= 10; page++) {
    const { items: data } = await searchPage(ISSUES_QUERY, page, deps, anonymousDown);
    for (const issue of data) {
      if (isSupplyIssue(issue)) {
        const labels = issueLabelNames(issue);
        const authorAssociation = issueAuthorAssociation(issue);
        const reactionCount = issueReactionCount(issue);
        const excerpt = issueExcerpt(issue);
        const namedPaths = issueNamedPaths(issue);
        results.push({
          title: issue.title,
          source: `GitHub issue #${issue.number}`,
          dataClass: 'public',
          // The issue's own labels ride the candidate so the contributor
          // item can show the maintainer-applied curation the admission
          // check matched on; absent when the issue carries none.
          ...(labels.length > 0 ? { labels } : {}),
          // And its body opening: the bounded preview the contributor item
          // surfaces so the work can be judged without fetching the issue
          // page first — absent when the body is empty or unreadable.
          ...(excerpt === undefined ? {} : { excerpt }),
          // And the repo paths its body names: the pointers the
          // --contributor named-path commit check measures churn against —
          // absent when the body names none that validate as paths.
          ...(namedPaths.length > 0 ? { namedPaths } : {}),
          // The row's activity triple rides the same way: filed-at,
          // last-touched and comment count, each only when it validated —
          // the freshness signal the contributor item surfaces.
          ...issueActivity(issue),
          // And its assignment verdict: a tracker-named owner is claimed
          // work before any PR exists — the mark the contributor item
          // carries so picked supply never silently duplicates it.
          ...(issueAssigned(issue) ? { assigned: true } : {}),
          // And its lock verdict: a conversation-locked issue still lists
          // as open supply but takes no new comments — the mark the
          // contributor item carries so picked work never silently asks
          // questions nobody can answer there.
          ...(issueLocked(issue) ? { locked: true } : {}),
          // And its author association: whether the spec came from the
          // project or a community report — the provenance signal the
          // contributor item surfaces beside the vetting marks.
          ...(authorAssociation === undefined ? {} : { authorAssociation }),
          // And its reaction total: how many people reacted to the report
          // — the community-interest signal the contributor item surfaces
          // beside the vetting and provenance marks.
          ...(reactionCount === undefined ? {} : { reactionCount }),
          // The worker that lands this work must name the issue in its pull
          // request — the same "Fixes #N" convention the improve loop's issue
          // prompts already use — or the merge leaves the issue open and the
          // next contributor supply lists finished work as still available.
          guidance: `Reference "Fixes #${issue.number}" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.`,
        });
      }
    }
    if (data.length < 100) return results;
  }
  throw new Error('GitHub issue scan exceeded its page limit');
}

/** What readOpenPrIssueRefs reports: how many open pull requests the scan
 * read and which issues each one's closing references claim. */
export interface OpenPrIssueRefs {
  /** Open PRs the scan read across all pages. */
  scanned: number;
  /** Issue number → the open PR numbers whose title or body closes it, ascending. */
  refs: ReadonlyMap<number, readonly number[]>;
  /** Issue number → the most recent `updated_at` among its claiming PRs that
   *  reported a valid timestamp — the freshness half of the in-flight mark:
   *  a claim touched yesterday is live work to check carefully, one
   *  untouched for months reads as possibly abandoned. Only issues with at
   *  least one claiming PR carrying a valid timestamp appear; an absent
   *  entry means no claim reported one (or the reader never probed
   *  activity), never a guessed date. The value is a lower bound on true
   *  freshness — a claiming PR whose row lacked a valid timestamp could be
   *  newer than the reported one. */
  claimActivity?: ReadonlyMap<number, string>;
}

/**
 * GitHub's closing keywords — the same set that auto-closes an issue on
 * merge, with the optional colon separator the docs allow (`Closes: #10`)
 * — followed by this repo's issue reference in any spelling that names it:
 * a bare `#N` (which on an ashlrai/phantom pull request always means this
 * repo's issue N), the explicit `ashlrai/phantom#N` spelling, or the
 * issue's URL (`https://github.com/ashlrai/phantom/issues/N`, scheme
 * optional). A `#N` or URL with no closing keyword is a mention, not a
 * claim, and an `owner/repo#N` or URL for another repo never matches:
 * only positive closing intent marks an item in-flight. `\b` keeps
 * "prefixes"/"suffixes"-style substrings from reading as keywords, and the
 * URL alternative's `ashlrai/phantom/issues/` path anchor keeps
 * `github.com` lookalikes (`mygithub.com`, `phantom-fork`) from claiming.
 */
const CLOSING_ISSUE_REF = /\b(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?):?\s+(?:ashlrai\/phantom#|#|(?:https?:\/\/)?github\.com\/ashlrai\/phantom\/issues\/)(\d+)/gi;

/** The PR row's number, the text its closing references are read from —
 * title and body, since a one-line PR can carry the reference in either —
 * and its last-activity timestamp. Anything without a numeric PR number or
 * the `pull_request` marker the `is:pr` search guarantees is skipped rather
 * than trusted; a malformed `updated_at` drops the timestamp field, never
 * the row — the claim still counts, it just carries no freshness read. */
function prRefText(item: unknown): { pr: number; text: string; updatedAt?: string } | null {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
  const row = item as Record<string, unknown>;
  if (row['pull_request'] === null || typeof row['pull_request'] !== 'object') return null;
  const pr = row['number'];
  if (typeof pr !== 'number' || !Number.isInteger(pr) || pr <= 0) return null;
  const title = typeof row['title'] === 'string' ? row['title'] : '';
  const body = typeof row['body'] === 'string' ? row['body'] : '';
  const updatedAt = activityTimestamp(row['updated_at']);
  return { pr, text: `${title}\n${body}`, ...(updatedAt === undefined ? {} : { updatedAt }) };
}

/**
 * Scan the repo's open pull requests for closing references to its issues —
 * the in-flight half of the contributor supply view. An issue a `Fixes #N`-
 * style PR already claims is work somebody is doing, so the contributor
 * list marks it instead of presenting it as untouched. Shares readIssues'
 * transports and page bound; any transport failure propagates so the caller
 * reports the source unknown rather than guessing "nothing in flight".
 */
export async function readOpenPrIssueRefs(deps: SupplyIssueScanDeps = {}): Promise<OpenPrIssueRefs> {
  const byIssue = new Map<number, Set<number>>();
  // PR number → its validated `updated_at`, kept flat so each issue's claim
  // freshness is the max over exactly the PRs claiming it — a PR claiming
  // several issues contributes the same timestamp to each.
  const updatedByPr = new Map<number, string>();
  let scanned = 0;
  const anonymousDown = { value: false };
  for (let page = 1; page <= 10; page++) {
    const { items: data } = await searchPage(PRS_QUERY, page, deps, anonymousDown);
    for (const item of data) {
      const pr = prRefText(item);
      if (pr === null) continue;
      scanned++;
      if (pr.updatedAt !== undefined) updatedByPr.set(pr.pr, pr.updatedAt);
      for (const match of pr.text.matchAll(CLOSING_ISSUE_REF)) {
        const issue = Number(match[1]);
        let prs = byIssue.get(issue);
        if (prs === undefined) { prs = new Set(); byIssue.set(issue, prs); }
        prs.add(pr.pr);
      }
    }
    if (data.length < 100) {
      const refs = new Map<number, readonly number[]>();
      const claimActivity = new Map<number, string>();
      for (const [issue, prs] of byIssue) {
        const sorted = [...prs].sort((a, b) => a - b);
        refs.set(issue, sorted);
        // The freshest update any claiming PR reported: timestamps compare
        // as instants (ISO offsets differ), and a PR whose row lacked a
        // valid updated_at contributes nothing — the issue's entry is the
        // max over reported values, a lower bound on true claim activity.
        let latest: string | undefined;
        for (const n of sorted) {
          const u = updatedByPr.get(n);
          if (u !== undefined && (latest === undefined || Date.parse(u) > Date.parse(latest))) latest = u;
        }
        if (latest !== undefined) claimActivity.set(issue, latest);
      }
      return { scanned, refs, claimActivity };
    }
  }
  throw new Error('GitHub PR scan exceeded its page limit');
}

/** Defensive bound on one issue's timeline walk; a hot issue's earliest
 *  cross-references can sit past it, so coverage is a hint, never a claim
 *  that no merged PR ever referenced the issue. A walk that ends on a full
 *  page at the bound reports `truncated` — the found refs are a lower
 *  bound, not the reference set. */
const TIMELINE_MAX_PAGES = 5;

/**
 * One timeline page's pull-request references, split by outcome. Only a
 * `cross-referenced` event whose source is a pull request counts at all:
 * GitHub records every `#N` mention there. A merged PR (`merged_at` stamped)
 * is landed-work evidence; a PR whose state is `closed` with no `merged_at`
 * is a completed attempt that did not land — a prior fix closed unmerged,
 * which for a still-open issue means the work either landed another way or
 * was rejected, so the contributor checks before assuming untouched supply.
 * An open PR's passing mention is neither: it is still in flight (the
 * open-PR closing scan owns that verdict) and proves nothing about landing.
 * Issue-to-issue sources carry no `pull_request` key and never match.
 */
function timelinePrRefs(events: unknown[]): { merged: number[]; unmerged: number[] } {
  const merged = new Set<number>();
  const unmerged = new Set<number>();
  for (const event of events) {
    if (event === null || typeof event !== 'object' || Array.isArray(event)) continue;
    const row = event as Record<string, unknown>;
    if (row['event'] !== 'cross-referenced') continue;
    const source = row['source'];
    if (source === null || typeof source !== 'object' || Array.isArray(source)) continue;
    const ref = (source as Record<string, unknown>)['issue'];
    if (ref === null || typeof ref !== 'object' || Array.isArray(ref)) continue;
    const subject = ref as Record<string, unknown>;
    const pr = subject['pull_request'];
    if (pr === null || typeof pr !== 'object' || Array.isArray(pr)) continue;
    const number = subject['number'];
    if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) continue;
    const mergedAt = (pr as Record<string, unknown>)['merged_at'];
    if (typeof mergedAt === 'string' && mergedAt !== '') { merged.add(number); continue; }
    // Only a proven-closed state marks an unmerged attempt: a missing or
    // unrecognized state cannot vouch the reference's PR ended, so it emits
    // no mark rather than guessing "attempted".
    if (subject['state'] === 'closed') unmerged.add(number);
  }
  return { merged: [...merged], unmerged: [...unmerged] };
}

/**
 * One timeline page for `issue`, through the same two transports the scans
 * share: anonymous REST first, `gh api` once anonymous is down. The endpoint
 * is core API, not search, so it meters against the ordinary rate budget —
 * but the per-issue fan-out still latches onto gh so a refused anonymous
 * read is not retried for every remaining issue.
 */
async function timelinePage(issue: number, page: number, deps: SupplyIssueScanDeps, anonymousDown: { value: boolean }): Promise<unknown[]> {
  const path = `repos/${ISSUES_REPO}/issues/${issue}/timeline`;
  const q = `per_page=100&page=${page}`;
  if (!anonymousDown.value) {
    try {
      const fetchImpl = deps.fetchImpl ?? fetch;
      const response = await fetchImpl(`https://api.github.com/${path}?${q}`, {
        headers: { 'User-Agent': 'phantom-fleet-supply', Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error('GitHub timeline unavailable');
      const data: unknown = await response.json();
      if (!Array.isArray(data)) throw new Error('Invalid timeline response');
      return data;
    } catch {
      anonymousDown.value = true;
    }
  }
  const ghApi = deps.ghApi ?? ghApiDefault;
  const data: unknown = JSON.parse(await ghApi(`${path}?${q}`));
  if (!Array.isArray(data)) throw new Error('Invalid timeline response');
  return data;
}

/**
 * What one issue's merged-reference read reports: the sorted merged PR
 * numbers found inside the page bound, and whether the walk finished.
 * `truncated` means every allowed page came back full, so later pages were
 * never read — `refs` is then a lower bound on the reference set, not the
 * set itself, and the caller must keep the issue's landed-work verdict
 * open rather than reading it as verified-clean.
 */
export interface IssueMergedRefs {
  refs: readonly number[];
  truncated: boolean;
  /** The closed-unmerged pull requests that referenced the issue in the same
   *  walk — completed attempts that did not land through that PR. Present
   *  only when the walk found at least one; absent means none were found
   *  inside the pages read (or the walk never completed, which
   *  `mergedRefsUnknown` already reports), never a guessed empty verdict.
   *  Like `refs`, a `truncated` walk's list is a lower bound on the attempts
   *  that exist. */
  unmerged?: readonly number[];
}

/**
 * The pull requests that reference one issue, split by outcome — the
 * landed-work half of the contributor supply marks in `refs`, plus the
 * closed-unmerged attempts `unmerged` reports. An issue stays open whenever
 * its work arrived through a reference that was not a closing keyword (a
 * `#N` mention, a `part of` note, a PR merged before the Fixes convention),
 * so the open-PR scan cannot see it; the issue's own timeline can. Returns
 * the found PR numbers with the walk's completeness, or null when any page
 * of the timeline cannot be read — a partial walk cannot prove the
 * reference set, so the caller reports the mark unknown rather than
 * guessing "nothing merged". A walk stopped at the page bound is partial
 * too: it returns its finds flagged `truncated`, never as a complete set.
 */
export async function readIssueMergedRefs(
  issue: number,
  deps: SupplyIssueScanDeps = {},
  anonymousDown: { value: boolean } = { value: false },
): Promise<IssueMergedRefs | null> {
  if (!Number.isInteger(issue) || issue <= 0) return null;
  const found = new Set<number>();
  const attempted = new Set<number>();
  try {
    for (let page = 1; page <= TIMELINE_MAX_PAGES; page++) {
      const events = await timelinePage(issue, page, deps, anonymousDown);
      const refs = timelinePrRefs(events);
      for (const n of refs.merged) found.add(n);
      for (const n of refs.unmerged) attempted.add(n);
      // A short page ends the walk — every event was read, so the found
      // sets are complete. Only a full page at the bound falls through to
      // the truncated return below.
      if (events.length < 100) {
        return {
          refs: [...found].sort((a, b) => a - b), truncated: false,
          ...(attempted.size === 0 ? {} : { unmerged: [...attempted].sort((a, b) => a - b) }),
        };
      }
    }
  } catch { return null; }
  return {
    refs: [...found].sort((a, b) => a - b), truncated: true,
    ...(attempted.size === 0 ? {} : { unmerged: [...attempted].sort((a, b) => a - b) }),
  };
}

/** What one named-path commit read reports: 'changed' when the default
 *  branch carries at least one commit touching the path after `since`,
 *  'clean' when the read completed and found none — a verified-empty
 *  answer, real data — and null when the read cannot complete, the same
 *  unknown-stays-unknown contract readIssueMergedRefs keeps. */
export type SupplyPathActivity = 'changed' | 'clean' | null;

/**
 * One commits-list page for `path` since `since`, through the same two
 * transports the other GitHub reads share: anonymous REST first, `gh api`
 * once anonymous is down — the endpoint is core API like the timeline
 * read, metering against the ordinary rate budget rather than search's.
 * `per_page=1` is enough: the verdict is existence, not history, so the
 * page carries a single commit row at most. A non-array body is not a
 * commits response at all and fails the same strictness issuePage applies.
 */
async function commitsActivityPage(path: string, since: string, deps: SupplyIssueScanDeps, anonymousDown: { value: boolean }): Promise<'changed' | 'clean'> {
  const q = `path=${encodeURIComponent(path)}&since=${encodeURIComponent(since)}&per_page=1`;
  const endpoint = `repos/${ISSUES_REPO}/commits`;
  if (!anonymousDown.value) {
    try {
      const fetchImpl = deps.fetchImpl ?? fetch;
      const response = await fetchImpl(`https://api.github.com/${endpoint}?${q}`, {
        headers: { 'User-Agent': 'phantom-fleet-supply', Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error('GitHub commits unavailable');
      const data: unknown = await response.json();
      if (!Array.isArray(data)) throw new Error('Invalid commits response');
      return data.length > 0 ? 'changed' : 'clean';
    } catch {
      anonymousDown.value = true;
    }
  }
  const ghApi = deps.ghApi ?? ghApiDefault;
  const data: unknown = JSON.parse(await ghApi(`${endpoint}?${q}`));
  if (!Array.isArray(data)) throw new Error('Invalid commits response');
  return data.length > 0 ? 'changed' : 'clean';
}

/**
 * Whether the repository's default branch has commits touching `path`
 * after `since` — the named-path half of the contributor supply staleness
 * evidence. Both inputs re-validate here rather than trusting the
 * caller: `path` runs back through repoPathToken (a stored candidate or a
 * hand-built one can carry anything) and `since` through the same
 * activityTimestamp gate the activity triple uses, so a malformed input
 * answers null — the check could not run — instead of querying the
 * tracker with garbage. Any transport or parse failure propagates to the
 * caller's catch as null: an unreadable commits page is unknown, never a
 * guessed "clean".
 */
export async function readPathActivity(
  path: string,
  since: string,
  deps: SupplyIssueScanDeps = {},
  anonymousDown: { value: boolean } = { value: false },
): Promise<SupplyPathActivity> {
  const token = repoPathToken(path);
  const filed = activityTimestamp(since);
  if (token === undefined || filed === undefined) return null;
  try {
    return await commitsActivityPage(token, filed, deps, anonymousDown);
  } catch { return null; }
}
