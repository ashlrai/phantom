/**
 * Release notes from merged pull requests (`phm release notes --repo <name>`).
 *
 * Agent commit subjects are all `bridge(RQ-...)`, so git history says little. The
 * plain-words description lives in each PR's title and body, so this reads those.
 * The GitHub call sits behind `PrSource`; tests pass fixtures, the CLI passes `ghPrSource`.
 */
import { runGhAsync, runGhAsyncOutcome, type GhRunFailure } from '../integrations/github.js';
import { asReleaseRecord, isValidReleaseDate, releaseCount } from './cadence.js';
import { escapeReleaseMarkdown, internal } from './notes.js';

export const PR_NOTES_SCHEMA = 'phantom.release-notes-prs.v1';
export type NoteSectionName = 'Added' | 'Changed' | 'Fixed' | 'Security';
const NOTE_SECTIONS: readonly NoteSectionName[] = ['Added', 'Changed', 'Fixed', 'Security'];
export const NOTHING_TO_RELEASE = 'Nothing to release.';
/** Shown when a PR has no readable title or body. Never guessed; also listed under `unknown`. */
export const UNKNOWN_CHANGE = 'Change details unknown';

/** One merged PR as read from GitHub. `files` is absent when the source could not list them. */
export interface MergedPr { number: number; title: string; body: string; mergedAt?: string; files?: string[] }
/** Result of a read. `complete` is false when the source hit a page limit. */
export interface MergedPrs { prs: MergedPr[]; complete: boolean }
export interface PrSource {
  /** Merged PRs after tag or YYYY-MM-DD date `since` in `repo` (`owner/name`, or the current repository when undefined). */
  mergedSince(repo: string | undefined, since: string): Promise<MergedPrs>;
}
export interface PrNoteLine { text: string; prs: number[] }
export interface PrReleaseNotes {
  schema: typeof PR_NOTES_SCHEMA;
  repo: string | null;
  since: string;
  summary: string;
  sections: Record<NoteSectionName, PrNoteLine[]>;
  /** PRs dropped as internal-only (tests, CI, bridge bookkeeping). */
  skipped: number[];
  /** PRs whose title and body gave no readable change. They still appear as "Change details unknown". */
  unknown: number[];
  /** False when the PR list was cut off, so notes may be missing changes. */
  complete: boolean;
}

const KINDS = 'feat|fix|perf|refactor|docs|test|chore|ci|build|style|revert|security';
/** Remove transport labels: `bridge(RQ-X):`, `RQ-X:`, `feat(scope):`, a trailing `(#12)`. Returns the kind too. */
function cleanTitle(title: string): { text: string; kind?: string } {
  let text = title.replace(/\s+/g, ' ').trim().replace(/\s*\(#\d+\)\s*$/, '');
  let kind: string | undefined;
  for (let i = 0; i < 4; i++) {
    const before = text;
    const typed = text.match(new RegExp(`^(${KINDS})(?:\\([^)]*\\))?!?:\\s*`, 'i'));
    if (typed) { kind ??= typed[1]!.toLowerCase(); text = text.slice(typed[0].length); }
    text = text.replace(/^(?:bridge|codex-bridge)(?:\([^)]*\))?\s*:\s*/i, '').replace(/^RQ-[A-Z0-9-]+\b\s*[:—-]?\s*/i, '').trim();
    if (text === before) break;
  }
  return { text, kind };
}

/** First readable sentence from a "Summary", "What changed" or BRIDGE_NOTES section of a PR body. */
function bodyLine(body: string): string | undefined {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const heading = /^#{1,4}\s*(?:summary|what(?:'s| has)? changed|what's new|release notes?|bridge[_ ]notes)\b/i;
  for (let i = 0; i < lines.length; i++) {
    if (!heading.test(lines[i]!)) continue;
    for (const raw of lines.slice(i + 1)) {
      if (/^#{1,6}\s/.test(raw)) break;
      const line = plain(raw.replace(/^\s*(?:[-*+]|\d+\.)\s+/, ''));
      if (line && !/:$/.test(line) && !/^RQ-[A-Z0-9-]+$/i.test(line) && /[a-z]{3}/i.test(line)) return line;
    }
  }
  return undefined;
}

/** One reader-facing line: no job ids, PR numbers, hashes or markdown marks. */
function plain(text: string): string {
  let out = text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[`*_>]/g, '').replace(/#\d+|\bRQ-[A-Z0-9-]+|\b[a-f0-9]{9,40}\b/gi, ' ')
    .replace(/\p{Cc}/gu, ' ').replace(/\(\s*\)/g, ' ').replace(/\s+/g, ' ').trim();
  if (out.length > 140) out = out.slice(0, 140).replace(/\s+\S*$/, '');
  out = out.replace(/[\s.,;:-]+$/, '');
  return out ? out.charAt(0).toUpperCase() + out.slice(1) : '';
}

const BOOKKEEPING = /^(?:BRIDGE_NOTES\b|FIXUP-CI\b|hand-?off\b|supersedes\b|recut\b)/i;
const SECURITY = /\b(?:security|vulnerab\w*|CVE-\d+|XSS|SSRF|CSRF|injection|path traversal|exploit\w*|leak(?:s|ed|ing)?|redact\w*|privilege escalation|credential\w*)\b/i;
const FIX = /^(?:fix|repair|prevent|restore|correct|stop|resolve|handle)\b/i;
const ADD = /^(?:add|introduce|enable|new|support|ship)\b/i;

/** Internal-only: tests, CI, build bookkeeping or bridge notes. User-visible changes are kept. */
function isInternal(pr: MergedPr, text: string, kind?: string): boolean {
  if (kind && /^(?:test|ci|build|chore|style)$/.test(kind)) return true;
  if (BOOKKEEPING.test(text)) return true;
  return !!pr.files?.length && pr.files.every(internal);
}

function sectionOf(text: string, kind: string | undefined): NoteSectionName {
  if (kind === 'security' || SECURITY.test(text)) return 'Security';
  if (kind === 'fix' || FIX.test(text)) return 'Fixed';
  if (kind === 'feat' || ADD.test(text)) return 'Added';
  return 'Changed';
}

/** Turn merged PRs into grouped plain-words notes. Pure: no network, no clock. */
export function buildPrNotes(repo: string | undefined, since: string, source: MergedPrs): PrReleaseNotes {
  const sections: PrReleaseNotes['sections'] = { Added: [], Changed: [], Fixed: [], Security: [] };
  const skipped: number[] = [], unknown: number[] = [];
  const lines = new Map<string, PrNoteLine>();
  for (const pr of [...source.prs].sort((a, b) => a.number - b.number)) {
    const title = cleanTitle(pr.title);
    if (isInternal(pr, title.text, title.kind)) { skipped.push(pr.number); continue; }
    // The body's own summary is the better wording; the cleaned title is the fallback.
    let text = bodyLine(pr.body) ?? plain(title.text);
    if (!text) { text = UNKNOWN_CHANGE; unknown.push(pr.number); }
    const section = text === UNKNOWN_CHANGE ? 'Changed' : sectionOf(text, title.kind);
    const key = `${section}\0${text.toLowerCase()}`;
    const line = lines.get(key);
    if (line) line.prs.push(pr.number);
    else { const created = { text, prs: [pr.number] }; lines.set(key, created); sections[section].push(created); }
  }
  const count = NOTE_SECTIONS.reduce((sum, name) => sum + sections[name].length, 0);
  const summary = count ? `${releaseCount(count, 'change')} since ${since}.` : NOTHING_TO_RELEASE;
  return { schema: PR_NOTES_SCHEMA, repo: repo ?? null, since, summary, sections, skipped, unknown, complete: source.complete };
}

/** A CHANGELOG.md section ready to paste. Unknown wording is marked, never guessed. */
export function formatPrNotesMarkdown(notes: PrReleaseNotes): string {
  if (notes.summary === NOTHING_TO_RELEASE) return `${NOTHING_TO_RELEASE}\n`;
  const out = ['## Unreleased'];
  for (const name of NOTE_SECTIONS) {
    if (!notes.sections[name].length) continue;
    out.push('', `### ${name}`, '');
    for (const line of notes.sections[name]) out.push(`- ${escapeReleaseMarkdown(line.text)} (${line.prs.map(pr => `#${pr}`).join(', ')})`);
  }
  if (!notes.complete) out.push('', '<!-- The PR list was cut off; some changes may be missing. -->');
  return `${out.join('\n')}\n`;
}

const REPO = /^(?:[A-Za-z0-9][A-Za-z0-9-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/;
const TAG = /^[\w][\w./-]*$/;
/** The date grammar the local path's `git log --since` reads; on this path a
 *  date is already the `merged:>=` bound the PR search takes, so it needs no
 *  ref lookup at all. */
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_OWNER = 'ashlrai';
const PAGE = 200;
/** REST search/issues page size; two pages cover the same 200-PR cap `gh pr list` uses. */
const SEARCH_PAGE = 100;
/** Every gh read in this command shares one budget. The tag-stamp read is the
 * first gh call of the command, so it can run on a cold CLI (token refresh,
 * first-run notices) that legitimately passes the 8 s default — and a timeout
 * there is then reported as a missing tag for a tag that exists. The
 * files-bearing PR list also runs past the default at the page cap. A missing
 * ref still fails fast on its 404, so the longer ceiling only bounds slow
 * reads and a timeout can no longer masquerade as an absent tag or repo. */
const GH_READ_TIMEOUT_MS = 60_000;

/** `phantom` means `ashlrai/phantom`; `owner/name` is used as given. */
export function resolveRepo(name: string): string {
  if (!REPO.test(name)) throw new Error('Invalid repo name; use <name> or <owner>/<name>');
  return name.includes('/') ? name : `${DEFAULT_OWNER}/${name}`;
}

/** Merged PRs through the REST `search/issues` read — the path `gh pr list`
 *  cannot take, because `gh pr list` speaks GraphQL and GraphQL always needs a
 *  token, even for public repos. Search results carry no per-PR files, so the
 *  internal-only file filter stays off on this path (`files` is already
 *  optional on `MergedPr`). Returns null when any page fails; `complete` is
 *  true only when every match was fetched. */
async function mergedPrsViaSearch(cwd: string, slug: string, stamp: string): Promise<{ items: unknown[]; complete: boolean } | null> {
  // `slug` is the {owner}/{repo} placeholder when the caller runs inside a
  // clone; search needs a concrete owner/name, so resolve it first.
  let owner = slug;
  if (owner.includes('{')) {
    const name = await runGhAsync(cwd, ['api', 'repos/{owner}/{repo}', '--jq', '.full_name'], undefined, GH_READ_TIMEOUT_MS);
    if (typeof name !== 'string' || !name.includes('/')) return null;
    owner = name;
  }
  const q = `repo:${owner} is:pr merged:>=${stamp.slice(0, 10)}`;
  const items: unknown[] = [];
  let total: number | null = null;
  for (let page = 1; items.length < PAGE; page++) {
    const raw = await runGhAsync(cwd, ['api', `search/issues?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=${SEARCH_PAGE}&page=${page}`,
      '--jq', '{total_count, items: [.items[] | {number, title, body, mergedAt: .pull_request.merged_at}]}'], undefined, GH_READ_TIMEOUT_MS);
    if (raw === null) return null;
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return null; }
    const rec = asReleaseRecord(parsed);
    const batch = rec && Array.isArray(rec.items) ? rec.items : null;
    const reported = rec?.total_count;
    const count = typeof reported === 'number' && Number.isSafeInteger(reported) ? reported : null;
    if (batch === null || count === null) return null;
    total = count;
    items.push(...batch);
    if (batch.length < SEARCH_PAGE || items.length >= total) break;
  }
  return { items, complete: total !== null && items.length >= total };
}

/** Short honest reason a gh read produced no answer, for error text. Names the
 *  failure kind and gh's HTTP status when it gave one — never raw stderr. */
function describeGhReadFailure(failure: GhRunFailure): string {
  switch (failure.kind) {
    case 'timeout': return 'the gh read timed out';
    case 'spawn': return 'gh could not start (is it installed?)';
    case 'signal': return 'the gh read was aborted';
    case 'exit': {
      const http = /HTTP (\d{3})/.exec(failure.stderr)?.[1];
      return http ? `gh answered HTTP ${http}` : `gh exited ${failure.status ?? 'with an error'}`;
    }
  }
}

/** The real reader: the `gh` CLI, which owns its own credentials. Read-only. */
export const ghPrSource: PrSource = {
  async mergedSince(repo, since) {
    if (!TAG.test(since)) throw new Error('Invalid release tag');
    const cwd = process.cwd();
    const slug = repo ?? '{owner}/{repo}';
    // A YYYY-MM-DD date is the merged bound itself — the same grammar the
    // local path's `git log --since` reads — so it skips the commits lookup
    // entirely: no gh call can fail for a ref that was never a ref, and an
    // impossible date is refused before any read rather than surfacing as an
    // unreadable tag. Every other value resolves as a git ref (tag or
    // branch) through the commits endpoint.
    let stamp: string | null;
    // Why the tag lookup produced no date, kept only for the error path:
    // `absent` is gh's own "not found" answer (an HTTP 404 exit); `why`
    // describes every other way the read failed.
    let tagRead: { absent: boolean; why: string } | null = null;
    if (DATE_ONLY.test(since)) {
      if (Number.isNaN(Date.parse(since))) throw new Error('Invalid date; use YYYY-MM-DD');
      stamp = since;
    } else {
      const tagOutcome = await runGhAsyncOutcome(cwd, ['api', `repos/${slug}/commits/${since}`, '--jq', '.commit.committer.date'], undefined, GH_READ_TIMEOUT_MS);
      stamp = tagOutcome.ok ? tagOutcome.stdout : null;
      if (!isValidReleaseDate(stamp)) {
        tagRead = tagOutcome.ok
          ? { absent: false, why: 'gh returned no commit date' }
          : {
              // Only a gh 'exit' carrying a 404 is an answer about the ref. A
              // timeout, spawn or abort means gh never answered, and a
              // non-404 exit (rate limit, 5xx) is a read failure — none of
              // them may be reported as a missing tag.
              absent: tagOutcome.failure.kind === 'exit' && /HTTP 404|\bNot Found\b/i.test(tagOutcome.failure.stderr),
              why: describeGhReadFailure(tagOutcome.failure),
            };
      }
    }
    if (!isValidReleaseDate(stamp)) {
      // A missing stamp conflates "gh cannot run or read" with "the ref is
      // missing". Probe the repo itself: an unreadable repo means the gh
      // transport failed (missing binary, sign-in, network), while a readable
      // repo narrows it to the tag read — absent only when gh answered 404.
      const repoProbe = await runGhAsync(cwd, ['api', `repos/${slug}`, '--jq', '.full_name'], undefined, GH_READ_TIMEOUT_MS);
      if (repoProbe === null) throw new Error('Cannot reach the repo through gh; check that gh is installed, signed in (`gh auth status`) and the repo is readable');
      if (tagRead?.absent) throw new Error('Cannot read the release tag from GitHub; check the repo and tag');
      throw new Error(`Cannot read the release tag from GitHub; the repo is readable but ${tagRead?.why ?? 'the tag lookup failed'} — retry, or check the repo and tag`);
    }
    const raw = await runGhAsync(cwd, ['pr', 'list', ...(repo ? ['--repo', repo] : []), '--state', 'merged', '--search', `merged:>=${stamp.slice(0, 10)}`, '--limit', String(PAGE), '--json', 'number,title,body,mergedAt,files'], undefined, GH_READ_TIMEOUT_MS);
    let list: unknown;
    try { list = raw === null ? null : JSON.parse(raw); } catch { list = null; }
    let items: unknown[];
    let complete: boolean;
    if (Array.isArray(list)) {
      items = list;
      complete = list.length < PAGE;
    } else {
      // `gh pr list` needs a signed-in gh even for public repos; the REST
      // search read does not, so a contributor with no gh account still gets
      // notes — just without the per-PR files that sharpen the internal-only
      // filter. Only when both reads fail does the command error out, and the
      // auth probe keeps "signed out" distinct from a genuine read failure.
      const search = await mergedPrsViaSearch(cwd, slug, stamp);
      if (search === null) {
        const who = await runGhAsync(cwd, ['api', 'user', '--jq', '.login'], undefined, GH_READ_TIMEOUT_MS);
        if (who === null) throw new Error('gh cannot reach GitHub — it is not installed, not signed in, offline, or its token was rejected; install gh from https://cli.github.com, then run `gh auth login` or set GH_TOKEN');
        throw new Error('Cannot read merged PRs from GitHub');
      }
      items = search.items;
      complete = search.complete;
    }
    const cut = Date.parse(stamp);
    const prs: MergedPr[] = [];
    for (const item of items) {
      const row = asReleaseRecord(item);
      if (!row) continue;
      if (!Number.isSafeInteger(row.number) || typeof row.title !== 'string') continue;
      if (typeof row.mergedAt === 'string' && Date.parse(row.mergedAt) <= cut) continue;
      const files = Array.isArray(row.files) ? row.files.flatMap(file => file && typeof (file as { path?: unknown }).path === 'string' ? [(file as { path: string }).path] : []) : undefined;
      prs.push({ number: Number(row.number), title: row.title, body: typeof row.body === 'string' ? row.body : '', mergedAt: typeof row.mergedAt === 'string' ? row.mergedAt : undefined, files });
    }
    return { prs, complete };
  },
};
