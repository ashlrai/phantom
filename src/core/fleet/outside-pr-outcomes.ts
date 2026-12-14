/**
 * outside-pr-outcomes.ts — outcome metrics for merged PRs that are NOT fleet work.
 *
 * Community-scale RSI: outside contributors and their agents open PRs on
 * fleet repos, but the fleet's own ledgers (jobs.jsonl, merge-events.jsonl,
 * work-market.jsonl) only see `codex-bridge/*` work — a merged outside PR
 * leaves no outcome evidence at all. This module lists recently-merged PRs
 * per fleet repo through the same `gh` seam outside-prs.ts uses, keeps the
 * rows outside-prs.ts's rules call outside work (head not `codex-bridge/*`,
 * author not the fleet App), and joins each `owner/name#N` against the
 * standing revert set (improve/revert-ledger.ts's scan journal plus the
 * authority ledger's chain-verified landing evidence) so a
 * merged-then-reverted community change is visible evidence instead of
 * silence.
 *
 * Honesty rules: gh exposes only the PR author login, head branch and
 * body — it never records which agent or model produced the change.
 * `agent` is therefore recorded-evidence attribution in precedence
 * order: first the head branch's first path segment against the agent
 * products' own branch namespaces (`devin/…`, `cursor/…-hash`,
 * `claude/…`, `copilot/…`), then a known agent-bot author login
 * (`devin-ai-integration[bot]`, …); when neither convention matches,
 * the PR body's own "Agent used:" declaration (the PR template's
 * optional line, read through the same bounded per-PR `gh pr view`
 * pass that fetches the check rollup — bodies stay out of the light
 * `pr list` read) is matched against a curated product table. A match
 * is recorded evidence the change came through that tool's convention
 * or declaration — never a claim about which model or runtime produced
 * the diff — and anything unmatched stays null, an honest unknown
 * rather than a guess: an unrecognized declaration, several distinct
 * declared products, or no declaration at all all read null. `model`
 * is the model label that same declaration records in parentheses —
 * "Agent used: Devin (SWE-2)", the template's own "local model (name
 * it)" example — author-declared evidence carried only when it
 * resolves to one distinct normalized label AND the body's declared
 * product set resolves to the same single product the row attributes
 * (a convention match the body contradicts, several declared products
 * or several distinct declared models all stay null). It is never a
 * gh-verified claim — gh records no model field — and it stays null
 * whenever the declaration is absent, ambiguous or inconsistent with
 * the attribution. The reverted verdict joins the standing revert set
 * from BOTH recorded sources that can name an outside PR: the
 * git-history scan journal (improve/revert-ledger.ts) and the
 * authority ledger's chain-verified `merge:landed`/`revert:landed`
 * evidence index (`authorityRevertedPrKeys`, the same join
 * improve/reverted.ts's revertedPrKeys applies) — a community PR
 * merged and reverted through the sanctioned pipeline is ledgered at
 * landing time, before any git-history scan can see it, on repos and
 * enrolled surfaces the mirror scan never covers and past the gh
 * lookback. The authority join can only ADD a standing revert (a
 * positive `revert:landed` record still reports 'yes' even when the
 * scan ledger is unreadable); it never clears one, and a thrown read
 * contributes nothing. Each row also carries
 * the merge's own timestamps and review evidence — `createdAt` (PR open
 * time, so open→merge latency is computable) and `reviews` (gh's
 * `latestReviews` count plus its computed `reviewDecision`, the same
 * fields cloud/tracker.ts reads for fleet task outcomes) — so a
 * community seat's outcome record covers more than the revert verdict.
 * `ci` carries the same check-rollup verdict cloud/tracker.ts reports
 * for fleet outcomes, read per surviving outside PR through a bounded
 * `gh pr view --json statusCheckRollup` pass (the light `pr list`
 * fields stay light — rollup data is ~10 KB per PR and would swamp the
 * merged-list read); null when gh returned no parseable rollup, an
 * honest unknown distinct from a real empty-rollup 'none'. The same
 * bounded pass asks for `body` on every surviving PR, so the declared
 * "Agent used:" line can attribute the silent bucket AND carry its
 * declared model label on convention-attributed rows too — a body that
 * pushes the response past the read cap degrades that PR's evidence to
 * the same honest nulls a failed read already reports. `diff`
 * carries gh's recorded merge size — `additions`, `deletions` and
 * `changedFiles`, three fields of the same merged-list read so they
 * cost no extra gh calls and are frozen at merge — or null when any of
 * the three is missing or malformed, an honest unknown never a guessed
 * zero. `areas` carries the surface labels gh's recorded file paths
 * name, derived through the same directory-prefix rule the fleet's
 * batch `area` label uses (metrics/pr-areas.ts prAreasFromPaths) from
 * the `files` field of the same bounded per-PR evidence read — gh caps
 * that list at 100 entries, so a larger diff records partial area
 * evidence, the same bounded honesty every field in this read carries;
 * null when the read failed, the PR sat past MAX_CI_READS or gh
 * returned no usable file paths, [] when the recorded paths named no
 * directory. `baseRefName`/`baseIsDefault` carry the merge's target
 * evidence: gh's merged list records the base branch each PR merged
 * into, and one bounded `gh api repos/{owner}/{name}` read per repo
 * with surviving outside merges records the repo's default branch —
 * the production ref the fleet convention names — so a merge into the
 * default branch reads baseIsDefault true, a merge into any other
 * recorded base (a stacked PR's feature branch) reads false, and
 * either side unrecorded reads null, an honest unknown rather than
 * the assumption that every outside merge reached production. An
 * absent `gh` reports
 * sourceState 'missing'; an unreadable revert ledger keeps every verdict
 * without positive authority-ledger evidence 'unknown' rather than
 * implying "not reverted"; a missing ledger
 * is a genuine empty evidence set. The per-author and per-agent rollups
 * keep the three standing verdicts distinct — `reverted`, `kept` (a
 * verifiable 'no') and `unknown` — through the journal folds' shared
 * outsidePrStandingVerdict rule, so merges whose verdict the ledger
 * cannot support — journaled 'unknown', or a recorded non-default base
 * the default-branch revert ledger cannot check — never read as held
 * work (reverted + kept + unknown === prs). Never throws;
 * malformed gh rows are
 * dropped, not defaulted.
 *
 * listOutsidePrClosures is the sibling read for the outcome the merged
 * scan cannot see: outside PRs closed WITHOUT merging (`gh pr list
 * --state closed`, windowed on closedAt). A contribution that never
 * landed leaves no merge, no revert and no fleet-ledger row, so a repo
 * whose outside PRs keep being closed unmerged was invisible to every
 * consumer. gh records no who-or-why on a close, so rows are honest
 * "closed without merging" evidence — never a rejection verdict.
 */
import { credentialExecFile as execFile } from '../integrations/secrets.js';
import { ledgerSnapshot } from '../authority/ledger.js';
import { prAreasFromPaths } from '../metrics/pr-areas.js';
import { authorityRevertedPrKeys, type RouterOutcomeEvidenceRow } from '../router/outcomes.js';
import { readEnrollmentRegistry } from '../sandbox/policy.js';
import { scrubSecrets } from '../util/scrub.js';
import { prKey } from '../improve/lesson-trial.js';
import { readRevertOutcomeRecords, standingRevertKeys } from '../improve/revert-ledger.js';
import { repoIdentityOfPath } from './repo-identity.js';
import { outsidePrStandingVerdict } from './outside-pr-outcome-ledger.js';
import {
  discoverFleetRepos,
  FLEET_BOT_LOGINS,
  FLEET_BRANCH_PREFIX,
  repoLabel,
  type FleetRepoDiscoveryOptions,
  type OutsidePrsGhRunner,
} from './outside-prs.js';

const GH_BIN = 'gh';
const GH_TIMEOUT_MS = 15_000;
const MAX_JSON_CHARS = 512 * 1024;
const MAX_TEXT_CHARS = 256;
const MAX_MERGED_PER_REPO = 200;
const MAX_REPOS = 10;
/** Enrolled checkout paths resolved per pass — the registry is already byte-bounded; this caps identity work. */
const ENROLLED_SCAN_MAX_PATHS = 256;
/** Rotation bucket: one hour, matching the cloud scheduler's hourly improve cadence. */
const ENROLLED_ROTATION_MS = 3_600_000;
const DEFAULT_WINDOW_DAYS = 30;
const MAX_WINDOW_DAYS = 365;
const MERGED_PR_FIELDS = 'number,title,author,mergedAt,headRefName,baseRefName,createdAt,latestReviews,reviewDecision,additions,deletions,changedFiles';
/**
 * The `gh pr list --state closed` field set for the closures read — the
 * merged list's fields with `closedAt` standing in for `mergedAt` (gh's
 * `closed` state is closed-without-merge; `merged` stays a separate
 * state, so the two scans never see the same PR).
 */
const CLOSED_PR_FIELDS = 'number,title,author,closedAt,headRefName,createdAt,latestReviews,reviewDecision,additions,deletions,changedFiles';
/** The `gh pr view --json` fields the bounded per-PR evidence read always asks for: the check rollup plus the recorded file paths the area labels derive from. */
const EVIDENCE_PR_FIELDS = 'statusCheckRollup,files';
/** The `gh pr view --json` field carrying the PR body — requested on every evidence read so the declared "Agent used:" line can attribute silent rows and carry its declared model label on attributed ones. */
const BODY_PR_FIELD = 'body';
/** Bound on file entries one evidence read parses — gh itself caps `files` at 100. */
const MAX_FILE_ENTRIES = 200;
/**
 * Global per-pass bound on `gh pr view` evidence reads across every
 * repo — surviving outside merges are rare, but a wide window on a
 * busy repo must not turn one outcomes read into a call storm. PRs
 * past the cap keep `ci: null` and convention-only attribution, the
 * honest unknowns, never guessed verdicts.
 */
const MAX_CI_READS = 120;

/**
 * Agent products whose default pushed-branch namespace is `<product>/…`
 * (lowercase first path segment → product name). Deliberately a curated
 * table of agentic coding tools, not a prefix match on any word: `fix/`,
 * `docs/`, `feat/` and friends are human conventions and stay
 * unattributed. `ashlr-devin/` is the fleet's own Devin delivery branch
 * (src/core/devin/types.ts DEVIN_BRANCH_PREFIX) — same agent product, so
 * it attributes to 'devin' like the public `devin/` namespace.
 */
const AGENT_BRANCH_PREFIXES: Readonly<Record<string, string>> = {
  'devin': 'devin',
  'ashlr-devin': 'devin',
  'cursor': 'cursor',
  'claude': 'claude',
  'codex': 'codex',
  'copilot': 'copilot',
  'gemini': 'gemini',
  'jules': 'jules',
  'droid': 'droid',
  'windsurf': 'windsurf',
  'augment': 'augment',
  'aider': 'aider',
  'opencode': 'opencode',
  'amp': 'amp',
  'goose': 'goose',
  'crush': 'crush',
  'kimi': 'kimi',
  'grok': 'grok',
  'qwen': 'qwen',
  'junie': 'junie',
  'kiro': 'kiro',
  'cline': 'cline',
  'trae': 'trae',
  'dependabot': 'dependabot',
  'renovate': 'renovate',
};

/**
 * Agent-bot author logins (lowercased `login` or `app/<slug>` spelling)
 * whose account IS the agent product — the strongest recorded signal,
 * since the app identity is what opened the PR. Human logins never
 * appear here: `masonwyatt23`-style accounts push agent work under their
 * own name, so a login alone cannot attribute them (the branch can).
 */
const AGENT_AUTHOR_LOGINS: Readonly<Record<string, string>> = {
  'devin-ai-integration[bot]': 'devin',
  'app/devin-ai-integration': 'devin',
  'chatgpt-codex-connector[bot]': 'codex',
  'app/chatgpt-codex-connector': 'codex',
  'claude[bot]': 'claude',
  'copilot-swe-agent[bot]': 'copilot',
  'app/copilot-swe-agent': 'copilot',
  'app/dependabot': 'dependabot',
  'dependabot[bot]': 'dependabot',
  'app/renovate': 'renovate',
  'renovate[bot]': 'renovate',
};

/**
 * The agent product an outside PR is attributed to, or null.
 *
 * Convention attribution only, in evidence order: the head branch's first
 * path segment against AGENT_BRANCH_PREFIXES (the tool's own namespace is
 * the stronger recorded signal — fleet data shows agent sessions push
 * `devin/<ts>-<slug>` and `cursor/<slug>-<hash>` under the operator's own
 * login), then a known agent-bot author login. Anything else — human
 * logins, unmatched branches, ghost authors — stays null: gh records no
 * agent field, so an unrecognized convention is an honest unknown, never
 * a guess. Pure; never throws.
 */
export function outsidePrAgentAttribution(head: string, author: string | null): string | null {
  try {
    const slash = head.indexOf('/');
    if (slash > 0) {
      const byBranch = AGENT_BRANCH_PREFIXES[head.slice(0, slash).trim().toLowerCase()];
      if (byBranch !== undefined) return byBranch;
    }
    if (author !== null) {
      const login = author.trim().toLowerCase();
      if (login !== '') {
        const byAuthor = AGENT_AUTHOR_LOGINS[login];
        if (byAuthor !== undefined) return byAuthor;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The PR template's optional declaration line — `Agent used: <product>`
 * (.github/PULL_REQUEST_TEMPLATE.md). Case-insensitive, tolerant of
 * markdown emphasis around the label, and matched anywhere in the body
 * because agents append their own summary sections beside the template.
 * The template's `## Agent used (optional)` heading never matches: it
 * carries no colon after "used". `(.*)` stops at the newline, so each
 * match is one declaration line's remainder.
 */
const AGENT_USED_LINE = /agent used[ \t]*:[ \t]*(.*)/gi;
/** One parenthesized aside inside a declaration line — the model slot by template convention. */
const PAREN_GROUP = /\(([^)]*)\)/g;
/** The bounded lowercase-label alphabet the journal's `agent`/`model` fields validate against. */
const DECLARED_MODEL_LABEL = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * Normalize one declared parenthesized aside into a model label, or
 * null: lowercase, every non-label run collapses to '-', edge
 * punctuation strips, and the result must fit the journal's bounded
 * label shape — "(SWE-2 Max)" records 'swe-2-max', "(via API)" records
 * 'via-api' as declared text, and anything unlabel-shaped stays null.
 */
function normalizeDeclaredModelLabel(raw: string): string | null {
  const label = raw.trim().toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[._-]+/, '')
    .replace(/[._-]+$/, '');
  return DECLARED_MODEL_LABEL.test(label) ? label : null;
}

/**
 * Curated alias → slug table for the declared "Agent used:" text,
 * keyed on normalized lowercase tokens (parenthesized asides stripped,
 * non-alphanumerics collapsed to single spaces). The slug set mirrors
 * AGENT_BRANCH_PREFIXES so a product attributes identically however it
 * was recorded, plus 'local-model' for the template's "local model"
 * example — an honest bucket for declared local inference, never a
 * model claim. Runtime-only names (ollama, lm studio) stay out: they
 * name where a model ran, not which agent product wrote the change.
 */
const DECLARED_AGENT_ALIASES: Readonly<Record<string, string>> = {
  'devin': 'devin', 'devin ai': 'devin', 'devinai': 'devin', 'devin cloud': 'devin',
  'claude': 'claude', 'claude code': 'claude',
  'codex': 'codex', 'openai codex': 'codex', 'chatgpt codex': 'codex', 'codex cli': 'codex',
  'cursor': 'cursor', 'cursor ide': 'cursor', 'cursor agent': 'cursor',
  'copilot': 'copilot', 'github copilot': 'copilot', 'copilot swe': 'copilot',
  'gemini': 'gemini', 'gemini cli': 'gemini',
  'grok': 'grok', 'grok cli': 'grok',
  'aider': 'aider',
  'windsurf': 'windsurf',
  'jules': 'jules',
  'droid': 'droid', 'factory droid': 'droid',
  'augment': 'augment', 'augment code': 'augment',
  'opencode': 'opencode',
  'amp': 'amp',
  'goose': 'goose', 'block goose': 'goose',
  'crush': 'crush',
  'kimi': 'kimi',
  'qwen': 'qwen', 'qwen code': 'qwen',
  'junie': 'junie',
  'kiro': 'kiro',
  'cline': 'cline',
  'trae': 'trae',
  'dependabot': 'dependabot',
  'renovate': 'renovate',
  'local model': 'local-model', 'local llm': 'local-model', 'local ai': 'local-model',
};

/**
 * Lowercase token normalization for declared text: parenthesized
 * asides are dropped first — "local model (qwen3)" declares the local
 * bucket, and the model name inside the parens is exactly the runtime
 * detail `model` stays null on — then every non-alphanumeric run
 * collapses to one space so "Claude-Code" and "claude code" match the
 * same alias.
 */
function normalizeDeclaredAgentText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Every product slug a normalized declaration names, or the empty set.
 * Aliases match as contiguous token sequences — 'devin' inside 'devin
 * cloud' and 'devin cloud' itself both resolve to 'devin', while
 * 'opencode' never fires inside 'open source' and 'qwen' never inside
 * 'qwen3'. One declaration naming two different products yields both
 * slugs; the caller decides whether that is still a clean attribution.
 */
function declaredAgentSlugs(normalized: string): Set<string> {
  const slugs = new Set<string>();
  if (normalized === '') return slugs;
  const tokens = normalized.split(' ');
  for (const [alias, slug] of Object.entries(DECLARED_AGENT_ALIASES)) {
    const aliasTokens = alias.split(' ');
    if (aliasTokens.length > tokens.length) continue;
    for (let i = 0; i + aliasTokens.length <= tokens.length; i++) {
      let hit = true;
      for (let j = 0; j < aliasTokens.length; j++) {
        if (tokens[i + j] !== aliasTokens[j]) { hit = false; break; }
      }
      if (hit) { slugs.add(slug); break; }
    }
  }
  return slugs;
}

/**
 * The agent product a PR body declares through its "Agent used:" line,
 * or null. All declaration lines in the body contribute their matched
 * slugs; exactly one distinct slug is a clean recorded attribution —
 * 'devin' from "Agent used: Devin (SWE-2)" or from the template line
 * repeated beside an agent-appended summary. Zero slugs (no line, an
 * empty line, or text naming no known product) and two or more
 * ("Devin and Cursor", or two lines naming different products) are
 * honest unknowns, never a guess at which one produced the change.
 * Pure; never throws.
 */
export function declaredOutsidePrAgent(body: unknown): string | null {
  return declaredOutsidePrAttribution(body).agent;
}

/**
 * The declared attribution one "Agent used:" body carries: `agent` is
 * the single distinct product slug (the declaredOutsidePrAgent rule),
 * `model` the single distinct normalized parenthesized label — but only
 * when `agent` resolved, since a model label is only interpretable as
 * "the model the declared product used". Parenthesized asides are the
 * declaration's model slot by template convention ("Devin (SWE-2)",
 * "local model (name it)"); each candidate normalizes to the same
 * bounded lowercase-label alphabet the journal's `agent`/`model` fields
 * validate against, and zero or several distinct candidates — or a
 * declaration whose product set stayed ambiguous — read null, an honest
 * unknown rather than a guess at which model ran. Declared evidence,
 * never a gh-verified claim. Pure; never throws.
 */
export function declaredOutsidePrAttribution(body: unknown): { agent: string | null; model: string | null } {
  try {
    if (typeof body !== 'string' || body.length === 0) return { agent: null, model: null };
    const slugs = new Set<string>();
    const models = new Set<string>();
    for (const match of body.matchAll(AGENT_USED_LINE)) {
      const remainder = match[1] ?? '';
      for (const slug of declaredAgentSlugs(normalizeDeclaredAgentText(remainder))) {
        slugs.add(slug);
      }
      for (const group of remainder.matchAll(PAREN_GROUP)) {
        const label = normalizeDeclaredModelLabel(group[1] ?? '');
        if (label !== null) models.add(label);
      }
    }
    const agent = slugs.size === 1 ? [...slugs][0]! : null;
    return { agent, model: agent !== null && models.size === 1 ? [...models][0]! : null };
  } catch {
    return { agent: null, model: null };
  }
}

/**
 * Resolve a user-facing agent filter value to the recorded slug the
 * agents rollup reports: product names and spellings go through the same
 * declared-agent alias table the body's "Agent used:" line uses ('Claude
 * Code' → 'claude', 'local model' and 'local-model' → 'local-model'), and
 * the literal 'unattributed' selects the null bucket. Returns the slug,
 * null for the unattributed bucket, or undefined when the value names no
 * single known product — the CLI turns that into a usage error rather
 * than silently matching nothing. Pure; never throws.
 */
export function outsidePrAgentFilterSlug(value: string): string | null | undefined {
  try {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'unattributed') return null;
    const slugs = declaredAgentSlugs(normalizeDeclaredAgentText(normalized));
    return slugs.size === 1 ? [...slugs][0]! : undefined;
  } catch {
    return undefined;
  }
}

export type OutsidePrRevertVerdict = 'yes' | 'no' | 'unknown';

/** GitHub's computed review decision on a merged PR (same vocabulary cloud/tracker.ts validates). */
export type OutsidePrReviewDecision = 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED';

/**
 * gh's review evidence for one merged PR: `decision` is gh's computed
 * reviewDecision (null when gh recorded none — never a guess), `latest`
 * the number of reviewers whose latest review stands (0 means gh
 * returned no reviews — a real "unreviewed" signal, distinct from
 * evidence never captured).
 */
export interface OutsidePrReviewEvidence {
  decision: OutsidePrReviewDecision | null;
  latest: number;
}

/**
 * CI verdict on the merge's head checks — the same vocabulary
 * cloud/tracker.ts's parseOutcome reports for fleet task outcomes:
 * 'success' every recorded check passed, 'failure' at least one failed,
 * 'pending' checks still incomplete, 'none' gh returned an empty rollup
 * (a real no-CI signal, distinct from evidence never captured). null
 * when gh returned no parseable rollup — the bounded per-PR read failed,
 * the PR sat past MAX_CI_READS, or the row predates the field.
 */
export type OutsidePrCiVerdict = 'success' | 'failure' | 'pending' | 'none';

/**
 * gh's recorded diff size for one merged PR: `additions` and
 * `deletions` are the merge's added/removed line counts and
 * `changedFiles` the number of files the diff touched — all three
 * recorded by the same `pr list` read, frozen at merge. Present only
 * when every field parsed as a nonnegative safe integer; a partial or
 * malformed record reads null, never a guessed zero.
 */
export interface OutsidePrDiffEvidence {
  additions: number;
  deletions: number;
  changedFiles: number;
}

export interface OutsidePrOutcomeV1 {
  repo: string; number: number; title: string;
  /** gh author login, or null when gh recorded none (ghost author). */
  author: string | null; head: string;
  /**
   * gh's recorded base branch the merge targeted — the ref the change
   * landed on, never the PR's own head; null when gh returned none.
   */
  baseRefName: string | null;
  /**
   * Whether `baseRefName` is the repo's recorded default branch — the
   * production-ref verdict the telemetry fold's deployedToProduction
   * stamp reads. true on a recorded match, false on a recorded
   * mismatch, null when either side was unrecorded (pre-field gh rows,
   * an absent or failed `gh api` read): unknown, never guessed.
   */
  baseIsDefault: boolean | null;
  mergedAt: string;
  /** When the PR opened (ISO), or null when gh recorded none — open→merge latency needs both stamps. */
  createdAt: string | null;
  /** gh's review evidence for the merge; null when gh returned no parseable review fields. */
  reviews: OutsidePrReviewEvidence | null;
  /** CI verdict on the merge's head checks; null when gh returned no parseable rollup. */
  ci: OutsidePrCiVerdict | null;
  /** gh's recorded diff size for the merge; null when any of the three fields was missing or malformed. */
  diff: OutsidePrDiffEvidence | null;
  /**
   * Area labels derived from gh's recorded file paths (the bounded
   * per-PR `files` read through prAreasFromPaths); null when the
   * evidence read failed, the PR sat past the read cap or gh returned
   * no usable file paths — [] when the recorded paths named no
   * directory surface.
   */
  areas: string[] | null;
  /** Agent product attributed by recorded evidence — branch/login convention first, else the body's declared "Agent used:" product; null = nothing recorded matched. */
  agent: string | null;
  /**
   * The model label the body's declared "Agent used:" line recorded in
   * parentheses, carried only when it resolves to one distinct label
   * consistent with the row's attributed product — author-declared
   * evidence, never a gh-verified claim; null when undeclared,
   * ambiguous or inconsistent.
   */
  model: string | null;
  reverted: OutsidePrRevertVerdict;
}

export interface OutsidePrOutcomeRepoV1 {
  repo: string; state: 'healthy' | 'degraded';
  /** Merged PR rows gh returned before window/author filtering — coverage honesty. */
  listed: number;
  /** True when gh's --limit may have cut the merged list short. */
  hitLimit: boolean;
  /**
   * The repo's default branch per one bounded `gh api repos/{owner}/{name}`
   * read — paid only when outside merges survived the window/author
   * filters; null when the read failed, gh is absent or nothing
   * survived, an honest unknown rather than a guessed production ref.
   */
  defaultBranch: string | null;
  prs: OutsidePrOutcomeV1[];
}

export interface OutsidePrAuthorOutcomeV1 {
  /** gh login, or null when gh recorded no author. */
  author: string | null;
  /**
   * Always null on the per-login rollup: one login pushes work for many
   * agents (fleet data: the operator's own account authors `devin/`,
   * `cursor/` and human branches alike), so a login alone cannot
   * attribute — the per-PR `agent` field and the `agents` rollup carry
   * the recorded attribution instead. `model` stays null the same way:
   * one login's PRs may declare different models (or none), so a single
   * label would be a guess — the per-PR `model` field carries the
   * declared label where recorded.
   */
  agent: null; model: null;
  prs: number;
  /** Merges carrying a standing revert verdict ('yes'). */
  reverted: number;
  /** Merges standing without a revert verdict whose journaled `baseIsDefault` is not false — a non-default-base merge's 'no' is unverifiable and tallies `unknown`. */
  kept: number;
  /**
   * Merges whose standing revert verdict is unverifiable — journaled
   * 'unknown', or a recorded non-default base the default-branch
   * revert ledger cannot check — never a kept merge.
   * reverted + kept + unknown === prs, so missing evidence can never
   * read as a clean record.
   */
  unknown: number;
}

export interface OutsidePrAgentOutcomeV1 {
  /**
   * Agent product the recorded attribution (branch/login convention,
   * else the body's declared "Agent used:" line) attributes the PRs
   * to; null is the unattributed bucket — no recorded evidence
   * matched, an honest unknown rather than a guess.
   */
  agent: string | null;
  /**
   * Always null on the rollup: one agent's PRs may declare different
   * models (or none), so a single label would be a guess — the per-PR
   * `model` field carries the declared label where recorded.
   */
  model: null;
  prs: number;
  /** Merges carrying a standing revert verdict ('yes'). */
  reverted: number;
  /** Merges standing without a revert verdict whose journaled `baseIsDefault` is not false — a non-default-base merge's 'no' is unverifiable and tallies `unknown`. */
  kept: number;
  /**
   * Merges whose standing revert verdict is unverifiable — journaled
   * 'unknown', or a recorded non-default base the default-branch
   * revert ledger cannot check — never a kept merge.
   * reverted + kept + unknown === prs, so missing evidence can never
   * read as a clean record.
   */
  unknown: number;
}

export interface OutsidePrOutcomesV1 {
  v: 1; generatedAt: string;
  sourceState: 'healthy' | 'missing' | 'degraded';
  windowDays: number; since: string;
  /**
   * Standing revert-scan ledger state; 'unreadable' means no verdict can
   * rest on the scan alone — a positive authority-ledger revert record
   * still reports 'yes', every other verdict stays 'unknown'.
   */
  revertLedger: 'read' | 'missing' | 'unreadable';
  repos: OutsidePrOutcomeRepoV1[];
  authors: OutsidePrAuthorOutcomeV1[];
  /** Per attributed-agent rollup — the community-seat outcome evidence. */
  agents: OutsidePrAgentOutcomeV1[];
  /**
   * The active row filters, echoed so a --json reader never has to infer
   * scope from the request: `author` is the gh login (lowercased), `agent`
   * the recorded slug — `agent: null` means unattributed-only. A key is
   * absent when that filter is off; the object itself is absent when the
   * read was unfiltered.
   */
  filter?: { author?: string; agent?: string | null };
}

/** The standing enrolled checkout surface — repos fleet work is chartered for, busy or idle. */
export interface EnrolledRepoSurface {
  /** Enrolled checkout paths in registry order (lensed); [] when none are enrolled. */
  repos: readonly string[];
  /** True when the enrollment registry could not be fully read — the standing surface is unknown. */
  degraded: boolean;
}

export interface ListOutsidePrOutcomesOptions extends FleetRepoDiscoveryOptions {
  gh?: OutsidePrsGhRunner;
  /** Outcome window in days (default 30, clamped to 1..365). */
  days?: number;
  /**
   * gh author login filter, matched case-insensitively. Rows by other
   * logins — and ghost-author rows, which carry no login to match — drop
   * before the bounded per-PR evidence reads, so a filtered read never
   * pays `gh pr view` calls for work it will not report.
   */
  author?: string;
  /**
   * Recorded-agent filter: a product slug or spelling the declared-agent
   * alias table resolves (devin, 'Claude Code' → claude, 'local model' →
   * local-model, …), 'unattributed', or null — the last two keep only
   * rows with no recorded agent (`agent: null`). Applied after the
   * evidence pass — the declared "Agent used:" fill decides final
   * attribution — so the per-author and per-agent rollups always tally
   * the filtered set. Undefined keeps every row; a spelling that resolves
   * to no known product matches literally and honestly reports empty.
   */
  agent?: string | null;
  /** gh --limit per repo (default 100, capped at MAX_MERGED_PER_REPO). */
  limit?: number;
  /** Revert-outcomes ledger path. Default: the improve/revert-outcomes.jsonl under ashlr home. */
  revertLedgerPath?: string;
  /**
   * Authority-ledger evidence index read; defaults to the chain-verified
   * `ledgerSnapshot('cached').index.evidence` (a broken chain contributes
   * only its hash-verified prefix, a thrown read nothing — the same
   * partial-trust rule improve/reverted.ts's revertedPrKeys applies). Its
   * `merge:landed`/`revert:landed` join (`authorityRevertedPrKeys`) unions
   * into the standing revert set: a community PR merged and reverted
   * through the sanctioned pipeline is ledgered at landing time, ahead of
   * any git-history scan and on repos the mirror scan never covers.
   */
  authorityEvidence?: () => readonly RouterOutcomeEvidenceRow[];
  /**
   * Standing enrolled checkout surface scanned beside the active
   * job/workspace set. Default: the enrollment registry
   * (sandbox/policy.ts readEnrollmentRegistry). An injected source is
   * taken as recorded — `degraded` still marks the pass degraded.
   */
  enrolledRepos?: () => EnrolledRepoSurface;
  now?: () => Date;
}

/**
 * The authority ledger's verified evidence index, read synchronously —
 * `ledgerSnapshot('cached')` re-verifies only bytes appended since the
 * last read and never throws; a broken chain still yields its
 * hash-verified prefix, the same partial-trust read
 * improve/reverted.ts's liveAuthorityEvidenceRows applies. An absent or
 * empty ledger reads as no evidence; a thrown read contributes nothing.
 */
function liveAuthorityEvidenceRows(): readonly RouterOutcomeEvidenceRow[] {
  try {
    return ledgerSnapshot('cached').index.evidence;
  } catch {
    return [];
  }
}

/** Same spawn shape as outside-prs.ts's realGh: no shell, array args, tight timeout. */
const realGh: OutsidePrsGhRunner = (cwd, args) =>
  new Promise((resolveOut) => {
    try {
      execFile(GH_BIN, [...args], {
        cwd, timeout: GH_TIMEOUT_MS, encoding: 'utf8', maxBuffer: MAX_JSON_CHARS * 2, windowsHide: true,
        env: { ...process.env, GH_HOST: 'github.com', GH_NO_UPDATE_NOTIFIER: '1', GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
      }, (err, stdout) => resolveOut(err || typeof stdout !== 'string' ? null : stdout.trim()));
    } catch {
      resolveOut(null);
    }
  });

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function safeJson(raw: string | null): unknown {
  if (!raw || raw.length > MAX_JSON_CHARS) return null;
  try { return JSON.parse(raw) as unknown; } catch { return null; }
}

function text(value: unknown, max = MAX_TEXT_CHARS): string | null {
  if (typeof value !== 'string') return null;
  const clean = scrubSecrets(value.trim());
  return clean.length === 0 || clean.length > max ? null : clean;
}

function authorLogin(value: unknown): string | null {
  const raw = typeof value === 'string' ? value : isRecord(value) && typeof value['login'] === 'string' ? value['login'] : null;
  if (raw === null) return null;
  const clean = scrubSecrets(raw.trim());
  return clean.length === 0 || clean.length > 128 ? null : clean;
}

function isoTime(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 64) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

interface RawMergedPr { number: number; title: string; author: string | null; head: string; baseRefName: string | null; mergedAt: string; createdAt: string | null; reviews: OutsidePrReviewEvidence | null; diff: OutsidePrDiffEvidence | null }

const REVIEW_DECISIONS: ReadonlySet<string> = new Set(['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED']);
/** Check conclusions/states that mark a failed head check — the same set cloud/tracker.ts's parseOutcome applies. */
const FAILED_CHECK_VERDICTS: ReadonlySet<string> = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR']);

/**
 * gh's review evidence for one PR row, or null when the bounded review
 * list was not returned — partial evidence is an honest unknown, never a
 * guessed zero. `latestReviews` must be an array for the row to count as
 * recorded (empty is a real "no reviews"); an out-of-vocabulary
 * reviewDecision reads as null, matching cloud/tracker.ts's validation.
 */
function parseReviewEvidence(raw: Record<string, unknown>): OutsidePrReviewEvidence | null {
  const latest = raw['latestReviews'];
  if (!Array.isArray(latest)) return null;
  const d = raw['reviewDecision'];
  const decision = typeof d === 'string' && REVIEW_DECISIONS.has(d) ? d as OutsidePrReviewDecision : null;
  return { decision, latest: latest.length };
}

/**
 * The CI verdict for one `statusCheckRollup` array, or null when the
 * value is not an array — mirrors cloud/tracker.ts's parseOutcome: a
 * failed conclusion marks 'failure', an incomplete status or
 * PENDING/EXPECTED verdict marks 'pending', an empty rollup is the real
 * 'none' signal, anything else 'success'. Unlike tracker this keeps no
 * check names, so a failed verdict counts on its own rather than
 * needing a recorded name — the conservative direction for a merge
 * that landed on red checks.
 */
function parseCheckRollupCi(rollup: unknown): OutsidePrCiVerdict | null {
  if (!Array.isArray(rollup)) return null;
  let pending = false;
  let failed = false;
  for (const item of rollup) {
    if (!isRecord(item)) continue;
    const verdict = String(item['conclusion'] ?? item['state'] ?? '');
    if (FAILED_CHECK_VERDICTS.has(verdict)) { failed = true; continue; }
    if ((item['status'] !== undefined && item['status'] !== 'COMPLETED') || verdict === 'PENDING' || verdict === 'EXPECTED') pending = true;
  }
  if (failed) return 'failure';
  if (pending) return 'pending';
  return rollup.length === 0 ? 'none' : 'success';
}

/**
 * gh's recorded diff size for one PR row, or null when any of the three
 * fields is missing or not a nonnegative safe integer — a partial record
 * is an honest unknown, never a guessed zero. The fields are frozen at
 * merge, so a parsed value never needs re-reading.
 */
function parseDiffEvidence(raw: Record<string, unknown>): OutsidePrDiffEvidence | null {
  const additions = raw['additions'];
  const deletions = raw['deletions'];
  const changedFiles = raw['changedFiles'];
  const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  if (!count(additions) || !count(deletions) || !count(changedFiles)) return null;
  return { additions, deletions, changedFiles };
}

/**
 * gh's recorded file paths for one PR as area labels, or null when gh
 * returned no parseable `files` list — or a non-empty list carrying no
 * usable path strings, which is malformed evidence, never a guessed
 * empty set. An empty `files` array is gh's own "no files" answer and
 * derives to []; paths that name no directory (root-level files)
 * contribute nothing, so a real list of only those derives to [] too.
 * gh caps `files` at 100 entries, so a larger diff records partial
 * area evidence — bounded honesty, same as every field in this read.
 */
function parseFileAreas(files: unknown): string[] | null {
  if (!Array.isArray(files)) return null;
  const paths: string[] = [];
  for (const entry of files.slice(0, MAX_FILE_ENTRIES)) {
    if (isRecord(entry) && typeof entry['path'] === 'string') paths.push(entry['path']);
  }
  if (files.length > 0 && paths.length === 0) return null;
  return prAreasFromPaths(paths);
}

/**
 * One bounded `gh pr view` evidence read per surviving outside PR:
 * the check-rollup verdict, the recorded file paths the area labels
 * derive from and the body, whose declared "Agent used:" line supplies
 * the product attribution (filling only the convention-silent bucket —
 * a convention match keeps precedence) and, when it resolves to one
 * product consistent with that attribution, the declared model label.
 * `body` rides every read: a convention-attributed PR can still declare
 * its model, and gh offers no cheaper partial-body field. `body` stays
 * out of the `pr list` read either way: bodies are unbounded text and
 * would swamp the merged/closed list payload. Null fields on any
 * gh/parse failure; declared attribution null when no clean
 * single-product declaration was recorded; areas null when no usable
 * file-path evidence arrived.
 */
async function readPrEvidence(
  gh: OutsidePrsGhRunner, cwd: string, repo: string, number: number,
): Promise<{ ci: OutsidePrCiVerdict | null; declaredAgent: string | null; declaredModel: string | null; areas: string[] | null }> {
  const raw = safeJson(await gh(cwd, ['pr', 'view', String(number), '--repo', repo, '--json', `${EVIDENCE_PR_FIELDS},${BODY_PR_FIELD}`]));
  if (!isRecord(raw)) return { ci: null, declaredAgent: null, declaredModel: null, areas: null };
  const declared = declaredOutsidePrAttribution(raw['body']);
  return {
    ci: parseCheckRollupCi(raw['statusCheckRollup']),
    declaredAgent: declared.agent,
    declaredModel: declared.model,
    areas: parseFileAreas(raw['files']),
  };
}

/** Parse `gh pr list --state merged --json <MERGED_PR_FIELDS>`; malformed entries are dropped. */
function parseMergedList(parsed: unknown): RawMergedPr[] {
  if (!Array.isArray(parsed)) return [];
  const out: RawMergedPr[] = [];
  for (const raw of parsed) {
    if (!isRecord(raw)) continue;
    const n = typeof raw['number'] === 'number' && Number.isSafeInteger(raw['number']) && raw['number'] > 0 ? raw['number'] : null;
    const title = text(raw['title']);
    const head = text(raw['headRefName']);
    const mergedAt = isoTime(raw['mergedAt']);
    if (n === null || title === null || head === null || mergedAt === null) continue;
    out.push({
      number: n, title, author: authorLogin(raw['author']), head, mergedAt,
      baseRefName: text(raw['baseRefName']),
      createdAt: isoTime(raw['createdAt']), reviews: parseReviewEvidence(raw), diff: parseDiffEvidence(raw),
    });
  }
  return out;
}

async function mapConcurrent<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length) as R[];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  }));
  return out;
}

/** The live enrolled surface: the registry's lensed checkout paths, or degraded when unreadable. */
function defaultEnrolledRepoSurface(): EnrolledRepoSurface {
  try {
    const snapshot = readEnrollmentRegistry();
    if (snapshot.state !== 'ready') return { repos: [], degraded: true };
    return { repos: snapshot.repos, degraded: false };
  } catch {
    return { repos: [], degraded: true };
  }
}

/**
 * Enrolled checkouts → `owner/name` scan entries, deduped against the
 * discovered set (an active job/worktree checkout keeps its slot) and
 * within the surface itself — first path per repo wins. A path that
 * cannot prove its repo is skipped, never guessed; only the scrubbed
 * `owner/name` label leaves, same as every other fleet read.
 */
function enrolledRepoCwds(
  surface: EnrolledRepoSurface,
  discovered: ReadonlyMap<string, string>,
  opts: ListOutsidePrOutcomesOptions,
): Array<readonly [string, string]> {
  const identityOf = (path: string): string | null => {
    try { return repoLabel((opts.repoIdentity ?? repoIdentityOfPath)(path)); } catch { return null; }
  };
  const out: Array<readonly [string, string]> = [];
  const seen = new Set(discovered.keys());
  const paths = Array.isArray(surface.repos) ? surface.repos : [];
  for (const path of paths.slice(0, ENROLLED_SCAN_MAX_PATHS)) {
    if (typeof path !== 'string' || path === '') continue;
    const repo = identityOf(path);
    if (repo === null || seen.has(repo)) continue;
    seen.add(repo);
    out.push([repo, path]);
  }
  return out;
}

/**
 * The enrolled window for this pass: when the extras exceed `slots`,
 * they split into `ceil(len/slots)` disjoint chunks and the pass scans
 * the chunk its hour bucket selects — every enrolled repo is covered
 * once per chunk cycle instead of the first `slots` repos forever. The
 * last chunk may be short; deterministic in `now`, so a rerun in the
 * same hour rescans the same window.
 */
function enrolledRotationWindow(
  entries: ReadonlyArray<readonly [string, string]>,
  slots: number,
  now: Date,
): Array<readonly [string, string]> {
  if (entries.length <= slots) return [...entries];
  const chunks = Math.ceil(entries.length / slots);
  const chunk = Math.floor(now.getTime() / ENROLLED_ROTATION_MS) % chunks;
  return entries.slice(chunk * slots, chunk * slots + slots);
}

/**
 * Merged outside PRs on the repos fleet work touches (the same repo set
 * outside-prs.ts scans) plus the standing enrolled surface — community
 * merges land on enrolled repos whether or not a job is running, so the
 * outcome fold scans enrolled checkouts in the budget the active set
 * leaves, rotated across passes — each joined to the standing revert
 * set. Never throws and emits no path, URL, token or hostname — repos
 * leave as `owner/name` only.
 */
async function computeOutsidePrOutcomes(opts: ListOutsidePrOutcomesOptions): Promise<OutsidePrOutcomesV1> {
  const gh = opts.gh ?? realGh;
  const now = opts.now ?? (() => new Date());
  const generatedAt = now();
  const days = Math.min(MAX_WINDOW_DAYS, Math.max(1, Math.floor(opts.days ?? DEFAULT_WINDOW_DAYS) || DEFAULT_WINDOW_DAYS));
  const sinceMs = generatedAt.getTime() - days * 86_400_000;
  const limit = Math.min(MAX_MERGED_PER_REPO, Math.max(1, Math.floor(opts.limit ?? 100) || 100));
  const authorFilter = typeof opts.author === 'string' ? opts.author.trim().toLowerCase() : '';
  const authorWanted = authorFilter === '' ? null : authorFilter;
  // Agent filter: undefined = no filter; null = unattributed rows only;
  // a slug = that product only. Friendly spellings resolve through the
  // same alias table the "Agent used:" line uses; 'unattributed' maps to
  // the null bucket; an unresolvable spelling stays literal — it can only
  // match a same-spelled slug (none today) and honestly reports empty.
  let agentWanted: string | null | undefined;
  if (opts.agent === undefined) agentWanted = undefined;
  else if (opts.agent === null) agentWanted = null;
  else {
    const raw = typeof opts.agent === 'string' ? opts.agent.trim().toLowerCase() : '';
    if (raw === '') agentWanted = undefined;
    else if (raw === 'unattributed') agentWanted = null;
    else {
      const resolved = outsidePrAgentFilterSlug(raw);
      agentWanted = resolved === undefined ? raw : resolved;
    }
  }
  const workspaceDir = opts.workspaceDir ?? process.cwd();
  const result: OutsidePrOutcomesV1 = {
    v: 1, generatedAt: generatedAt.toISOString(), sourceState: 'healthy',
    windowDays: days, since: new Date(sinceMs).toISOString(),
    revertLedger: 'missing', repos: [], authors: [], agents: [],
  };
  const degrade = () => { if (result.sourceState === 'healthy') result.sourceState = 'degraded'; };

  const ledgerRead = readRevertOutcomeRecords(opts.revertLedgerPath);
  result.revertLedger = ledgerRead.state;
  const revertKnown = ledgerRead.state !== 'unreadable';
  const scanRevertedKeys = revertKnown && ledgerRead.state === 'read' ? standingRevertKeys(ledgerRead.records) : new Set<string>();
  // The authority ledger's chain-verified merge:landed/revert:landed
  // index is the second standing-revert source an outside PR can appear
  // in: the merge pipeline ledgers a community PR's landing (and a
  // pipeline-landed revert of it) at landing time — evidence the
  // git-history scan reaches only for in-window merges on scanned
  // mirrors. The join can only ADD standing reverts, the same rule
  // improve/reverted.ts's revertedPrKeys applies; a thrown read
  // contributes nothing.
  let authorityKeys = new Set<string>();
  try {
    authorityKeys = authorityRevertedPrKeys((opts.authorityEvidence ?? liveAuthorityEvidenceRows)());
  } catch { /* an unreadable authority read contributes no evidence */ }
  const revertedKeys = new Set<string>([...scanRevertedKeys, ...authorityKeys]);

  // `gh --version` needs no auth and no network: a null answer means the
  // binary itself is absent, and the whole read is honestly 'missing'.
  if ((await gh(workspaceDir, ['--version'])) === null) {
    result.sourceState = 'missing';
    return result;
  }

  const discovery = await discoverFleetRepos({
    runsDir: opts.runsDir, homeDir: opts.homeDir, workspaceDir,
    runningJobs: opts.runningJobs, jobWorktree: opts.jobWorktree, repoIdentity: opts.repoIdentity,
  });
  if (discovery.degraded) degrade();

  // The standing enrolled surface: outside merges land on enrolled repos
  // whether or not a job is running, so the fold scans enrolled checkouts
  // in the budget the active set leaves — rotated across passes so every
  // enrolled repo is covered over time, never just the first N. Discovered
  // repos keep their slots; an enrolled path already discovered is not
  // scanned twice.
  let enrolledSurface: EnrolledRepoSurface = { repos: [], degraded: false };
  try {
    const read = (opts.enrolledRepos ?? defaultEnrolledRepoSurface)();
    enrolledSurface = read !== null && typeof read === 'object'
      ? { repos: Array.isArray(read.repos) ? read.repos : [], degraded: read.degraded === true }
      : { repos: [], degraded: true };
  } catch {
    enrolledSurface = { repos: [], degraded: true };
  }
  if (enrolledSurface.degraded) degrade();
  const discoveredEntries = [...discovery.repoCwds.entries()].slice(0, MAX_REPOS);
  const enrolledSlots = MAX_REPOS - discoveredEntries.length;
  const enrolledEntries = enrolledSlots > 0
    ? enrolledRotationWindow(enrolledRepoCwds(enrolledSurface, discovery.repoCwds, opts), enrolledSlots, generatedAt)
    : [];
  const scanEntries: Array<readonly [string, string]> = [...discoveredEntries, ...enrolledEntries];
  const scanCwdByRepo = new Map(scanEntries);

  const authorCounts = new Map<string | null, { prs: number; reverted: number; kept: number; unknown: number }>();
  const agentCounts = new Map<string | null, { prs: number; reverted: number; kept: number; unknown: number }>();
  result.repos = await mapConcurrent(scanEntries, 4, async ([repo, cwd]) => {
    const listed = safeJson(await gh(cwd, ['pr', 'list', '--state', 'merged', '--limit', String(limit), '--json', MERGED_PR_FIELDS]));
    if (!Array.isArray(listed)) return { repo, state: 'degraded' as const, listed: 0, hitLimit: false, defaultBranch: null, prs: [] };
    const rows = parseMergedList(listed);
    const outside = rows.filter(
      (pr) => !pr.head.startsWith(FLEET_BRANCH_PREFIX) && !FLEET_BOT_LOGINS.has((pr.author ?? '').toLowerCase()));
    const surviving = outside
      .filter((pr) => Date.parse(pr.mergedAt) >= sinceMs
        && (authorWanted === null || (pr.author ?? '').toLowerCase() === authorWanted))
      .sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt) || b.number - a.number);
    // gh's merged list records each PR's base ref but not which ref is the
    // repo's production branch. One bounded `gh api` read per repo with
    // surviving outside merges supplies the default branch, so the
    // journaled baseIsDefault verdict — and the deployedToProduction
    // stamp it feeds — rests on recorded evidence instead of the fleet
    // convention's blind assumption. An absent or unparseable read
    // stays null: unknown, never a guessed production ref.
    let defaultBranch: string | null = null;
    if (surviving.length > 0) {
      const info = safeJson(await gh(cwd, ['api', `repos/${repo}`]));
      if (isRecord(info)) defaultBranch = text(info['default_branch']);
    }
    const prs: OutsidePrOutcomeV1[] = surviving.map((pr) => {
      // A positive standing-revert record from either source reports
      // 'yes' even when the scan ledger is unreadable — recorded
      // evidence is not a guess; only the 'no'/'unknown' split needs a
      // readable scan ledger.
      const key = prKey(repo, pr.number);
      const reverted: OutsidePrRevertVerdict = revertedKeys.has(key) ? 'yes' : revertKnown ? 'no' : 'unknown';
      return {
        repo, number: pr.number, title: pr.title, author: pr.author, head: pr.head, mergedAt: pr.mergedAt,
        baseRefName: pr.baseRefName,
        baseIsDefault: pr.baseRefName !== null && defaultBranch !== null ? pr.baseRefName === defaultBranch : null,
        createdAt: pr.createdAt, reviews: pr.reviews, ci: null, diff: pr.diff, areas: null,
        agent: outsidePrAgentAttribution(pr.head, pr.author), model: null, reverted,
      };
    });
    return { repo, state: 'healthy' as const, listed: rows.length, hitLimit: rows.length >= limit, defaultBranch, prs };
  });
  if (result.repos.some((repo) => repo.state === 'degraded')) degrade();

  // Bounded per-PR evidence reads: one `gh pr view` per surviving
  // outside merge, capped globally at MAX_CI_READS so a wide window
  // cannot turn the read into a call storm. Each read fetches the CI
  // rollup, the recorded file paths the area labels derive from and the
  // body — the declared "Agent used:" line fills the convention-silent
  // bucket (a convention match keeps precedence) and, when it resolves
  // to the row's attributed product, carries the declared model label.
  // PRs past the cap keep ci:null, areas:null and convention-only
  // attribution — the honest unknowns — and a failed read degrades
  // nothing: this evidence is additive, never a reason to mark the repo
  // read unhealthy.
  const evidenceTargets: Array<{ cwd: string; repo: string; pr: OutsidePrOutcomeV1 }> = [];
  for (const repoRow of result.repos) {
    const cwd = scanCwdByRepo.get(repoRow.repo);
    if (cwd === undefined) continue;
    for (const pr of repoRow.prs) {
      evidenceTargets.push({ cwd, repo: repoRow.repo, pr });
    }
  }
  await mapConcurrent(evidenceTargets.slice(0, MAX_CI_READS), 6, async (target) => {
    const evidence = await readPrEvidence(gh, target.cwd, target.repo, target.pr.number);
    target.pr.ci = evidence.ci;
    target.pr.areas = evidence.areas;
    if (target.pr.agent === null) target.pr.agent = evidence.declaredAgent;
    // The declared model counts only when the body's declared product
    // resolves to the row's final attribution — a convention match the
    // body contradicts, or an ambiguous declaration, keeps model null.
    if (evidence.declaredAgent !== null && evidence.declaredAgent === target.pr.agent) {
      target.pr.model = evidence.declaredModel;
    }
  });

  // The agent filter resolves only now: a declared "Agent used:" fill can
  // still move a convention-silent row into the wanted bucket, so filtering
  // before the evidence pass would drop true matches. `null` keeps only
  // unattributed rows; a slug keeps only that product.
  if (agentWanted !== undefined) {
    for (const repoRow of result.repos) {
      repoRow.prs = repoRow.prs.filter((pr) => agentWanted === null ? pr.agent === null : pr.agent === agentWanted);
    }
  }

  // Author/agent rollups tally the FINAL per-PR rows — after the
  // evidence pass, so a declared-agent fill lands in the right agent
  // bucket rather than the unattributed one.
  for (const repoRow of result.repos) {
    for (const pr of repoRow.prs) {
      // The standing classification is the journal folds' shared rule:
      // a merge recorded baseIsDefault false left its 'no' unverifiable
      // against the default-branch revert ledger, so it tallies
      // 'unknown' here exactly as it does in every sibling fold.
      const standing = outsidePrStandingVerdict(pr);
      const cell = authorCounts.get(pr.author) ?? { prs: 0, reverted: 0, kept: 0, unknown: 0 };
      cell.prs += 1;
      cell[standing] += 1;
      authorCounts.set(pr.author, cell);
      const agentCell = agentCounts.get(pr.agent) ?? { prs: 0, reverted: 0, kept: 0, unknown: 0 };
      agentCell.prs += 1;
      agentCell[standing] += 1;
      agentCounts.set(pr.agent, agentCell);
    }
  }

  result.authors = [...authorCounts.entries()]
    .map(([author, c]) => ({ author, agent: null, model: null, prs: c.prs, reverted: c.reverted, kept: c.kept, unknown: c.unknown }))
    .sort((a, b) => b.prs - a.prs || (a.author ?? '').localeCompare(b.author ?? ''));
  result.agents = [...agentCounts.entries()]
    .map(([agent, c]) => ({ agent, model: null, prs: c.prs, reverted: c.reverted, kept: c.kept, unknown: c.unknown }))
    .sort((a, b) => b.prs - a.prs || (a.agent ?? '').localeCompare(b.agent ?? ''));
  const filter: { author?: string; agent?: string | null } = {};
  if (authorWanted !== null) filter.author = scrubSecrets(authorWanted);
  if (agentWanted !== undefined) filter.agent = agentWanted;
  if (Object.keys(filter).length > 0) result.filter = filter;
  return result;
}

/** Read-only entry point; every call computes live so injected seams never see a stale cache. */
export function listOutsidePrOutcomes(opts: ListOutsidePrOutcomesOptions = {}): Promise<OutsidePrOutcomesV1> {
  return computeOutsidePrOutcomes(opts);
}

/**
 * One outside PR closed without merging inside the window. Same evidence
 * fields the merged rows carry — open/close timestamps, gh's review
 * evidence, the bounded check-rollup verdict, recorded diff size and
 * recorded agent attribution —
 * minus the merge-only fields (mergedAt, reverted): a PR that never
 * landed has no merge stamp and nothing to revert. `closedAt` is gh's
 * recorded close time; gh never records WHO closed the PR or why, so a
 * row is honest "closed without merging" evidence — author-withdrawn,
 * duplicate, superseded and maintainer-closed all read the same, and no
 * consumer may call it a rejection.
 */
export interface OutsidePrClosureV1 {
  repo: string; number: number; title: string;
  /** gh author login, or null when gh recorded none (ghost author). */
  author: string | null; head: string; closedAt: string;
  /** When the PR opened (ISO), or null when gh recorded none — open→close latency needs both stamps. */
  createdAt: string | null;
  /** gh's review evidence at close; null when gh returned no parseable review fields. */
  reviews: OutsidePrReviewEvidence | null;
  /** CI verdict on the closed head checks; null when gh returned no parseable rollup. */
  ci: OutsidePrCiVerdict | null;
  /** gh's recorded diff size; null when any of the three fields was missing or malformed. */
  diff: OutsidePrDiffEvidence | null;
  /**
   * Area labels derived from gh's recorded file paths — the same
   * evidence the merged rows carry; null under the same rules.
   */
  areas: string[] | null;
  /** Agent product attributed by recorded evidence — branch/login convention first, else the body's declared "Agent used:" product; null = nothing recorded matched. */
  agent: string | null;
  /** Declared model label consistent with the attributed product; null when undeclared, ambiguous or inconsistent — author-declared evidence, never a gh-verified claim. */
  model: string | null;
}

export interface OutsidePrClosuresRepoV1 {
  repo: string; state: 'healthy' | 'degraded';
  /** Closed PR rows gh returned before window/author filtering — coverage honesty. */
  listed: number;
  /** True when gh's --limit may have cut the closed list short. */
  hitLimit: boolean;
  prs: OutsidePrClosureV1[];
}

export interface OutsidePrClosuresV1 {
  v: 1; generatedAt: string;
  sourceState: 'healthy' | 'missing' | 'degraded';
  windowDays: number; since: string;
  repos: OutsidePrClosuresRepoV1[];
}

export interface ListOutsidePrClosuresOptions extends FleetRepoDiscoveryOptions {
  gh?: OutsidePrsGhRunner;
  /** Outcome window in days (default 30, clamped to 1..365) — same window the merged read applies. */
  days?: number;
  /** gh --limit per repo (default 100, capped at MAX_MERGED_PER_REPO). */
  limit?: number;
  now?: () => Date;
}

interface RawClosedPr { number: number; title: string; author: string | null; head: string; closedAt: string; createdAt: string | null; reviews: OutsidePrReviewEvidence | null; diff: OutsidePrDiffEvidence | null }

/** Parse `gh pr list --state closed --json <CLOSED_PR_FIELDS>`; malformed entries are dropped. */
function parseClosedList(parsed: unknown): RawClosedPr[] {
  if (!Array.isArray(parsed)) return [];
  const out: RawClosedPr[] = [];
  for (const raw of parsed) {
    if (!isRecord(raw)) continue;
    const n = typeof raw['number'] === 'number' && Number.isSafeInteger(raw['number']) && raw['number'] > 0 ? raw['number'] : null;
    const title = text(raw['title']);
    const head = text(raw['headRefName']);
    const closedAt = isoTime(raw['closedAt']);
    if (n === null || title === null || head === null || closedAt === null) continue;
    out.push({
      number: n, title, author: authorLogin(raw['author']), head, closedAt,
      createdAt: isoTime(raw['createdAt']), reviews: parseReviewEvidence(raw), diff: parseDiffEvidence(raw),
    });
  }
  return out;
}

/**
 * Outside PRs closed without merging on the repos fleet work touches —
 * the outcome evidence the merged-only read cannot see: a community
 * contribution that never landed leaves no merge, no revert and no
 * jobs-ledger row, so a repo whose outside PRs keep being closed
 * unmerged was invisible to every consumer. Same repo set, outside
 * filter, recorded attribution and bounded per-PR evidence read as the
 * merged pass; never throws and emits no path, URL, token or hostname.
 */
async function computeOutsidePrClosures(opts: ListOutsidePrClosuresOptions): Promise<OutsidePrClosuresV1> {
  const gh = opts.gh ?? realGh;
  const now = opts.now ?? (() => new Date());
  const generatedAt = now();
  const days = Math.min(MAX_WINDOW_DAYS, Math.max(1, Math.floor(opts.days ?? DEFAULT_WINDOW_DAYS) || DEFAULT_WINDOW_DAYS));
  const sinceMs = generatedAt.getTime() - days * 86_400_000;
  const limit = Math.min(MAX_MERGED_PER_REPO, Math.max(1, Math.floor(opts.limit ?? 100) || 100));
  const workspaceDir = opts.workspaceDir ?? process.cwd();
  const result: OutsidePrClosuresV1 = {
    v: 1, generatedAt: generatedAt.toISOString(), sourceState: 'healthy',
    windowDays: days, since: new Date(sinceMs).toISOString(), repos: [],
  };
  const degrade = () => { if (result.sourceState === 'healthy') result.sourceState = 'degraded'; };

  // `gh --version` needs no auth and no network: a null answer means the
  // binary itself is absent, and the whole read is honestly 'missing'.
  if ((await gh(workspaceDir, ['--version'])) === null) {
    result.sourceState = 'missing';
    return result;
  }

  const discovery = await discoverFleetRepos({
    runsDir: opts.runsDir, homeDir: opts.homeDir, workspaceDir,
    runningJobs: opts.runningJobs, jobWorktree: opts.jobWorktree, repoIdentity: opts.repoIdentity,
  });
  if (discovery.degraded) degrade();

  result.repos = await mapConcurrent([...discovery.repoCwds.entries()].slice(0, MAX_REPOS), 4, async ([repo, cwd]) => {
    const listed = safeJson(await gh(cwd, ['pr', 'list', '--state', 'closed', '--limit', String(limit), '--json', CLOSED_PR_FIELDS]));
    if (!Array.isArray(listed)) return { repo, state: 'degraded' as const, listed: 0, hitLimit: false, prs: [] };
    const rows = parseClosedList(listed);
    const outside = rows.filter(
      (pr) => !pr.head.startsWith(FLEET_BRANCH_PREFIX) && !FLEET_BOT_LOGINS.has((pr.author ?? '').toLowerCase()));
    const prs: OutsidePrClosureV1[] = outside
      .filter((pr) => Date.parse(pr.closedAt) >= sinceMs)
      .sort((a, b) => Date.parse(b.closedAt) - Date.parse(a.closedAt) || b.number - a.number)
      .map((pr) => ({
        repo, number: pr.number, title: pr.title, author: pr.author, head: pr.head, closedAt: pr.closedAt,
        createdAt: pr.createdAt, reviews: pr.reviews, ci: null, diff: pr.diff, areas: null,
        agent: outsidePrAgentAttribution(pr.head, pr.author), model: null,
      }));
    return { repo, state: 'healthy' as const, listed: rows.length, hitLimit: rows.length >= limit, prs };
  });
  if (result.repos.some((repo) => repo.state === 'degraded')) degrade();

  // Bounded per-PR evidence reads, the same cap and fields the merged
  // pass applies — a closed PR's head-check verdict at close is the
  // same rollup read, its files list the same area evidence, and the
  // body carries the same declared "Agent used:" line (attribution fill
  // plus the consistent declared model label). PRs past the cap keep
  // ci:null, areas:null and convention-only attribution, the honest
  // unknowns.
  const evidenceTargets: Array<{ cwd: string; repo: string; pr: OutsidePrClosureV1 }> = [];
  for (const repoRow of result.repos) {
    const cwd = discovery.repoCwds.get(repoRow.repo);
    if (cwd === undefined) continue;
    for (const pr of repoRow.prs) {
      evidenceTargets.push({ cwd, repo: repoRow.repo, pr });
    }
  }
  await mapConcurrent(evidenceTargets.slice(0, MAX_CI_READS), 6, async (target) => {
    const evidence = await readPrEvidence(gh, target.cwd, target.repo, target.pr.number);
    target.pr.ci = evidence.ci;
    target.pr.areas = evidence.areas;
    if (target.pr.agent === null) target.pr.agent = evidence.declaredAgent;
    if (evidence.declaredAgent !== null && evidence.declaredAgent === target.pr.agent) {
      target.pr.model = evidence.declaredModel;
    }
  });
  return result;
}

/** Read-only entry point; every call computes live so injected seams never see a stale cache. */
export function listOutsidePrClosures(opts: ListOutsidePrClosuresOptions = {}): Promise<OutsidePrClosuresV1> {
  return computeOutsidePrClosures(opts);
}
