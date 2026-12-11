/**
 * Self-improvement proposal loop: turn evidence into proposals and open them as
 * draft PRs. Merging remains on the existing protected approval path. It
 * never pushes to the default branch, never uses --admin and never tags/deploys.
 */
import { credentialExecFileSync as execFileSync } from '../integrations/secrets.js';
import { appendFileSync, fchmodSync, mkdirSync, mkdtempSync, readSync, statSync, writeFileSync,
  lstatSync, realpathSync, rmdirSync, openSync, closeSync, fstatSync, readFileSync, constants, type Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { ashlrHome } from '../cloud/store.js';
import { observeGitSync } from '../fleet/git-observations.js';
import { listContext, teamState } from '../teams/index.js';
import { scrubSecrets } from '../util/scrub.js';
import type { StewardReport } from '../steward/disk.js';
import { readTelemetry } from '../metrics/telemetry.js';
import { rollup } from '../metrics/scoring.js';

export interface Evidence { ref: string; summary: string }
/**
 * `title`/`rationale`/`evidence` are PUBLIC: they are the only fields that can
 * reach a draft PR branch, title or body. Private feedback, team context and
 * handoff text live in `local` and are only shown on the owner's terminal.
 */
export interface Proposal { id: string; title: string; rationale: string; evidence: Evidence[]; evalPlan: string; metric: string; local?: { title: string; rationale: string; evidence: Evidence[] };
  /** Deterministic rule that produced it; outcome ranking groups realized leverage by this kind. */
  kind?: string }

function evidenceRepository(ref: string): string | null {
  const match = /^https:\/\/github\.com\/([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9_.-]+)\/(issues|pull|commit|discussions|actions\/runs)\/[\w-]+(#[\w-]+)?$/i.exec(ref);
  return match && !['.', '..'].includes(match[2]!) ? `${match[1]}/${match[2]}` : null;
}

/** URL syntax alone cannot prove visibility; an unverified reference is private. */
export function isPublicEvidenceRef(ref: string, publicRepositories: ReadonlySet<string> = new Set()): boolean {
  const repo = evidenceRepository(ref);
  return repo !== null && publicRepositories.has(repo.toLowerCase());
}
function publicEvidence(ev: Evidence[], publicRepositories: ReadonlySet<string> = new Set()): Evidence[] {
  const pub = ev.filter((e) => isPublicEvidenceRef(e.ref, publicRepositories)).map((e) => ({ ref: e.ref, summary: 'public evidence' }));
  const withheld = ev.length - pub.length;
  return withheld ? [...pub, { ref: 'local-only', summary: `${withheld} private evidence item(s) withheld; view locally with \`phm improve\`` }] : pub;
}

const pid = (title: string) => createHash('sha256').update(title).digest('hex').slice(0, 10);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

export function gatherProposals(team: string, steward?: StewardReport): Proposal[] {
  const out: Proposal[] = [];
  const st = teamState(team);
  const declined = st.handoffs.filter((h) => h.state === 'declined');
  if (declined.length >= 2) {
    const title = `Reduce declined handoffs (${declined.length})`;
    const ev = declined.slice(0, 10).map((h) => ({ ref: `team:${team}/handoff/${h.id}`, summary: h.title }));
    const rationale = 'Repeated declined handoffs suggest routing to the wrong agent or missing capabilities.';
    out.push({ id: pid(title), kind: 'declined-handoffs', title, rationale, evidence: publicEvidence(ev), local: { title, rationale, evidence: ev }, evalPlan: 'Replay the declined handoffs against capability-aware routing in a fixture team.', metric: 'handoff decline rate' });
  }
  for (const r of steward?.roots ?? []) {
    if (!r.overQuota) continue;
    const title = `Native retention for ${r.id}`;
    const rationale = `${r.id} is over its quota (${Math.round(r.bytes / 1048576)} MB).`;
    const evidence = [{ ref: `steward:${r.id}`, summary: `${r.files} files, reclaimable ${Math.round(r.reclaimable.bytes / 1048576)} MB` }];
    out.push({ id: pid(title), kind: 'steward-retention', title, rationale: 'An allowlisted agent-log root exceeds its configured quota (local measurements withheld).', evidence: publicEvidence(evidence), local: { title, rationale, evidence }, evalPlan: 'Steward fixture shows the root stays under quota for 30 simulated days.', metric: 'agent log disk usage' });
  }
  const feedback = listContext(team).filter((e) => e.tags.some((t) => t === 'feedback' || t === 'bug' || t === 'feature-request'));
  for (const f of feedback.slice(0, 10)) {
    const localTitle = `Address: ${f.title}`;
    const id = pid(localTitle);
    const ev = [{ ref: f.source, summary: f.title }];
    out.push({ id, kind: 'team-feedback', title: `Address feedback item ${id}`, rationale: 'A team feedback/bug report (private; details withheld from the PR).', evidence: publicEvidence(ev), local: { title: localTitle, rationale: f.text.slice(0, 600), evidence: ev }, evalPlan: 'Add a failing test or eval reproducing the report, then make it pass.', metric: 'task success rate on the reported workflow' });
  }
  // metrics/events.jsonl self-compacts on append (recordEvent keeps the
  // newest ~16 MiB once the file passes 32 MiB), but a journal grown past
  // the 64 MiB bound by a foreign writer — or any other read failure —
  // still blinds this gather: an unguarded read would take every proposal
  // kind down with it. A degraded read means agent quality is unknown —
  // the metrics-quality proposals stay silent and the blind spot itself
  // becomes the proposal.
  let agents: ReturnType<typeof rollup>['byAgent'] | null = null;
  let telemetryError: string | null = null;
  try {
    agents = rollup(readTelemetry()).byAgent;
  } catch (err) {
    telemetryError = err instanceof Error ? err.message : String(err);
  }
  if (agents === null) {
    const title = 'Bound the telemetry journal read';
    const rationale = 'The local telemetry journal cannot be read back, so agent-quality outcomes are unmeasurable and the metrics-quality signal is blind.';
    const evidence = [{ ref: 'metrics:telemetry/events.jsonl', summary: `telemetry read failed: ${telemetryError ?? 'unknown'}` }];
    out.push({ id: pid(title), kind: 'telemetry-read', title, rationale,
      evidence: publicEvidence(evidence),
      local: { title, rationale: `${rationale} (${telemetryError ?? 'unknown error'})`, evidence },
      evalPlan: 'With a telemetry journal past the read bound, gatherProposals still emits the other evidence kinds and exactly one telemetry-read proposal; with a readable journal it emits none.',
      metric: 'telemetry journal readability' });
  } else {
    for (const a of agents) {
      if (a.prsShipped < 3 || a.avgQuality === null || a.avgQuality >= 0.5) continue;
      // Attribution and scores remain local, like team feedback and steward data.
      const localTitle = `Improve PR quality for ${a.key}`;
      const id = pid(localTitle);
      const evidence = [{ ref: `metrics:agent/${a.key}`, summary: `value/1M tok ${a.valuePerMTok ?? 'unknown'}` }];
      out.push({ id, kind: 'metrics-quality', title: `Improve PR quality for agent ${id}`,
        rationale: 'Local telemetry indicates repeated low-quality PR outcomes (private details withheld).',
        evidence: publicEvidence(evidence), local: { title: localTitle,
          rationale: `${a.key} shipped ${a.prsShipped} PRs with mean quality ${a.avgQuality}.`, evidence },
        evalPlan: 'Compare quality on the next 10 tasks of the same type with a revised strategy.', metric: 'mean PR quality score' });
    }
  }
  return out;
}

/** Local terminal view; includes private detail. Never pass this to git/gh. */
export function renderProposal(p: Proposal, opts: { includeLocal?: boolean } = {}): string {
  if (opts.includeLocal && p.local) p = { ...p, ...p.local };
  return [`# Proposal ${p.id}: ${p.title}`, '', `_Opened by Phantom's self-improvement loop under CONSTITUTION.md. Draft only; a human approves merges and deploys._`, '', '## Why', p.rationale, '', '## Evidence', ...p.evidence.map((e) => `- ${e.summary} (${e.ref})`), '', '## Eval', p.evalPlan, '', '## Metric to move', p.metric, ''].join('\n');
}

/** Local render does not authorize publishing URLs: visibility remains unknown. */
export function renderPublicProposal(p: Proposal): string {
  return publicBody(p, new Set());
}
function publicBody(p: Proposal, publicRepositories: ReadonlySet<string>): string {
  return scrubSecrets(renderProposal({ ...p, local: undefined,
    evidence: publicEvidence(p.local?.evidence ?? p.evidence, publicRepositories) }));
}

export type Exec = (cmd: string, args: string[], cwd: string) => string;
const realExec: Exec = (cmd, args, cwd) => {
  const run = () => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return cmd === 'git' ? observeGitSync('improve', args, run, cwd) : run();
};

/** Drafts only. This loop has no standing-policy/protected-merge admission. */
export interface OpenPrOptions { /** Refused before any effect; use the existing protected merge process. */ autoMerge?: boolean }

function assertProposal(p: Proposal): void {
  if (!p || typeof p.id !== 'string' || !/^[a-f0-9]{10}$/.test(p.id)) throw new Error('Invalid proposal id.');
  if (p.kind !== undefined && (typeof p.kind !== 'string' || !/^[a-z0-9][a-z0-9:._-]{0,63}$/.test(p.kind))) throw new Error('Invalid proposal kind.');
  for (const key of ['title', 'rationale', 'evalPlan', 'metric'] as const) {
    if (typeof p[key] !== 'string' || !p[key].trim() || p[key].length > (key === 'title' ? 200 : 4000)) throw new Error('Invalid public proposal field.');
  }
  for (const evidence of [p.evidence, ...(p.local ? [p.local.evidence] : [])]) {
    if (!Array.isArray(evidence) || evidence.length > 100 || evidence.some((e) =>
      !e || typeof e.ref !== 'string' || e.ref.length > 500 || typeof e.summary !== 'string' || e.summary.length > 1000)) throw new Error('Invalid proposal evidence.');
  }
}

function publicRepositories(p: Proposal, repoDir: string, exec: Exec): Set<string> {
  const verified = new Set<string>();
  const candidates = new Set((p.local?.evidence ?? p.evidence).map((e) => evidenceRepository(e.ref)).filter((r): r is string => r !== null));
  for (const repo of candidates) {
    try {
      // Read only public-status fields: never return repository settings or credentials.
      const result = JSON.parse(exec('gh', ['api', `repos/${repo}`, '--jq', '{full_name, private, visibility}'], repoDir)) as Record<string, unknown>;
      if (result && typeof result.full_name === 'string' && result.full_name.toLowerCase() === repo.toLowerCase() &&
          result.private === false && result.visibility === 'public') verified.add(repo.toLowerCase());
    } catch { /* Unknown visibility is not public evidence. */ }
  }
  return verified;
}

const sameDirectory = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.mode === b.mode;
function pinDirectory(path: string): Stats {
  const st = lstatSync(path);
  if (!st.isDirectory() || st.isSymbolicLink() || realpathSync(path) !== path ||
      (process.getuid && st.uid !== process.getuid()) || (process.platform !== 'win32' && (st.mode & 0o022) !== 0)) throw new Error('Proposal directory custody changed.');
  return st;
}
function assertDirectory(path: string, pinned: Stats): void {
  if (!sameDirectory(pinDirectory(path), pinned)) throw new Error('Proposal directory custody changed.');
}

/** Open a draft from a unique worktree owned by this invocation. */
export function openProposalPr(p: Proposal, repoDir: string, exec: Exec = realExec, opts: OpenPrOptions = {}): string {
  if (opts.autoMerge) throw new Error('Self-improvement auto-merge lacks protected-policy admission. Open a draft and use the existing protected merge process.');
  assertProposal(p); // Before any filesystem or subprocess operation.
  // Snapshot the admitted data; callbacks cannot replace ids or evidence mid-effect.
  p = { ...p, evidence: p.evidence.map((e) => ({ ...e })),
    ...(p.local ? { local: { ...p.local, evidence: p.local.evidence.map((e) => ({ ...e })) } } : {}) };
  const title = scrubSecrets(p.title);
  const remoteHead = exec('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], repoDir).trim();
  const base = remoteHead.startsWith('origin/') ? remoteHead.slice('origin/'.length) : '';
  if (!base || base.startsWith('-')) throw new Error('An exact valid origin default branch is required.');
  exec('git', ['check-ref-format', `refs/heads/${base}`], repoDir);
  const branch = `improve/${p.id}-${slug(title)}`;
  if (branch === base) throw new Error('Refusing to write to the default branch.');
  const parent = realpathSync(tmpdir());
  const container = mkdtempSync(join(parent, 'phm-improve-'));
  const containerPin = pinDirectory(container);
  // POSIX modes are checked where meaningful; Windows ACLs are not inferred from mode bits.
  if (process.platform !== 'win32' && (containerPin.mode & 0o777) !== 0o700) throw new Error('Proposal scratch directory must be private.');
  const wt = join(container, 'checkout');
  let addAttempted = false;
  let worktreePin: Stats | undefined;
  const directories = new Map<string, Stats>([[container, containerPin]]);
  let artifact: { path: string; stat: Stats; body: string } | undefined;
  const current = () => {
    assertProposal(p);
    for (const [path, pin] of directories) assertDirectory(path, pin);
    if (artifact) {
      const st = lstatSync(artifact.path);
      if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.dev !== artifact.stat.dev || st.ino !== artifact.stat.ino ||
          st.size !== artifact.stat.size || st.mtimeMs !== artifact.stat.mtimeMs || st.ctimeMs !== artifact.stat.ctimeMs) throw new Error('Proposal artifact custody changed.');
      const fd = openSync(artifact.path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const opened = fstatSync(fd);
        if (opened.dev !== st.dev || opened.ino !== st.ino || readFileSync(fd, 'utf8') !== artifact.body) throw new Error('Proposal artifact custody changed.');
      } finally { closeSync(fd); }
    }
  };
  const run = (cmd: string, args: string[]) => { current(); return exec(cmd, args, wt); };
  try {
    assertDirectory(container, containerPin);
    exec('git', ['fetch', 'origin', base], repoDir);
    assertDirectory(container, containerPin);
    addAttempted = true;
    exec('git', ['worktree', 'add', '-b', branch, wt, `origin/${base}`], repoDir);
    worktreePin = pinDirectory(wt);
    directories.set(wt, worktreePin);
    let path = wt;
    for (const component of ['workplans', 'proposals']) {
      current();
      path = join(path, component);
      try { lstatSync(path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        mkdirSync(path, { mode: 0o700 });
      }
      directories.set(path, pinDirectory(path));
    }
    current();
    const readVisibility = () => publicRepositories(p, wt, (cmd, args, cwd) => { current(); return exec(cmd, args, cwd); });
    const body = publicBody({ ...p, title }, readVisibility());
    const visibilityCurrent = () => {
      // Visibility is mutable: re-read before each public effect, not a durable grant.
      if (publicBody({ ...p, title }, readVisibility()) !== body) throw new Error('Evidence visibility changed before publication.');
    };
    current();
    const file = join(path, `${p.id}.md`);
    const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, body); artifact = { path: file, stat: fstatSync(fd), body }; }
    finally { closeSync(fd); }
    current();
    run('git', ['add', `workplans/proposals/${p.id}.md`]);
    run('git', ['commit', '-m', `proposal: ${title}`]);
    visibilityCurrent();
    run('git', ['push', '-u', 'origin', branch]);
    visibilityCurrent();
    return run('gh', ['pr', 'create', '--draft', '--base', base, '--head', branch,
      '--title', `proposal: ${title}`, '--body', body]).trim();
  } finally {
    try {
      assertDirectory(container, containerPin);
      if (worktreePin) {
        assertDirectory(wt, worktreePin);
        // Git refuses dirty/locked worktrees; do not force away newer work.
        exec('git', ['worktree', 'remove', wt], repoDir);
      }
      if (worktreePin || !addAttempted) {
        assertDirectory(container, containerPin);
        rmdirSync(container); // Empty acquired container only; never recursive cleanup.
      } // Uncertain worktree-add state is retained, even when it looks empty.
    } catch { /* Retain uncertain or changed state for explicit inspection. */ }
  }
}

export type ProposalPrState = 'open' | 'merged' | 'closed' | 'unknown';

/**
 * GitHub's current state for a recorded proposal PR, asked once per
 * journaled row before `propose --open-pr` decides to open another. The
 * journal records what this loop opened; only GitHub knows whether that
 * PR still awaits review, already merged, or closed unmerged — so the
 * skip decision reads live state, never the journal alone. 'unknown' on
 * any failure: an unverifiable PR is treated as openable, exactly the
 * pre-journal behavior, and the open attempt's own error reporting
 * applies.
 */
export function proposalPrState(url: string, repoDir: string, exec: Exec = realExec): ProposalPrState {
  try {
    const state = exec('gh', ['pr', 'view', url, '--json', 'state', '--jq', '.state'], repoDir).trim().toUpperCase();
    if (state === 'OPEN') return 'open';
    if (state === 'MERGED') return 'merged';
    if (state === 'CLOSED') return 'closed';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * proposal-prs.jsonl — the durable record of draft PRs this loop opened.
 *
 * WHY THIS JOURNAL. openProposalPr returns the new PR's URL on stdout and
 * nothing else keeps it: the outcome ledger cannot carry these proposals
 * (their `metric` is prose, not a runnable MetricSpec, so `phm improve
 * measure` can never score them), and no other pass reads
 * workplans/proposals/*.md back. Without a record the loop cannot answer
 * "which proposals already have a draft PR open?" — a second --open-pr
 * run rediscovers them only by crashing on the existing improve/* branch,
 * and an operator reading `phm improve propose` cannot tell a proposed
 * idea from one already awaiting review. Each row below is one opened-PR
 * fact; the latest row per proposalId is the proposal's current recorded
 * PR.
 *
 * Row contract (v:1):
 *
 *   {v:1, at, proposalId, repo, number, url, title, kind}
 *
 *   - proposalId is the 10-hex pid() gatherProposals assigns; repo and
 *     number are parsed from the PR URL and stay null when the URL does
 *     not carry them (unknown stays null, never guessed).
 *   - title and kind are bounded public labels or null; the row never
 *     carries rationale, evidence or local detail.
 *
 * Honesty rules, same as every sibling journal:
 *  - Append-only evidence capture. The writer never throws into the
 *    propose pass: every failure path returns false and the CLI continues.
 *  - Soft bound: past PROPOSAL_PR_JOURNAL_MAX_BYTES appends are skipped
 *    rather than growing an unbound file. The verb is human-invoked and
 *    rare, so the bound is generous — the retained file always fits any
 *    bounded read a consumer performs.
 *  - Reads are bounded and total: an unreadable or missing journal is an
 *    empty record set, never a throw, so `propose` degrades to exactly
 *    its pre-journal behavior.
 *  - No lock: rows are small single appendFileSync writes and the writer
 *    never reads-then-writes.
 */

/** The journal's on-disk name under ashlrHome()/improve/, beside outcomes.jsonl. */
export function proposalPrJournalPath(): string {
  return join(ashlrHome(), 'improve', 'proposal-prs.jsonl');
}

/** Generous bound: --open-pr is a rare human verb; ~2 MiB holds thousands of rows. */
export const PROPOSAL_PR_JOURNAL_MAX_BYTES = 2 * 1024 * 1024;

const PROPOSAL_PR_FIELD_MAX = 200;
const PROPOSAL_PR_URL_MAX = 500;

/** One journaled opened-PR row — the wire shape the reader validates against. */
export interface ProposalPrRecord {
  v: 1;
  at: string;
  proposalId: string;
  repo: string | null;
  number: number | null;
  url: string;
  title: string | null;
  kind: string | null;
}

export interface AppendProposalPrInput {
  proposalId: string;
  /** The PR URL openProposalPr returned (gh pr create output). */
  url: string;
  title?: string | null;
  kind?: string | null;
}

export interface ProposalPrJournalOptions {
  /** Journal override (default: proposalPrJournalPath()). */
  journalPath?: string;
  /** Timestamp source (default: now). */
  now?: Date;
}

/** Bounded clean text or null — journal fields never carry control characters. */
function boundedJournalField(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > max) return null;
  for (const char of trimmed) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127) return null;
  }
  return trimmed;
}

/**
 * owner/repo and number out of a PR URL, or nulls when it does not carry
 * them. Matches the last two path segments before /pull/<n> on any host,
 * so GitHub Enterprise remotes parse the same as github.com.
 */
export function parsePullRequestUrl(url: string): { repo: string | null; number: number | null } {
  const match = /\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)\b/.exec(url);
  if (!match) return { repo: null, number: null };
  const number = Number(match[3]);
  return { repo: `${match[1]}/${match[2]}`, number: Number.isSafeInteger(number) && number > 0 ? number : null };
}

function journalFileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * Append one opened-PR row. Returns true when a row landed; false on any
 * skip (off-contract identity, oversize bound) or failure — evidence
 * capture must never break the propose pass.
 */
export function appendProposalPr(input: AppendProposalPrInput, opts: ProposalPrJournalOptions = {}): boolean {
  try {
    if (typeof input.proposalId !== 'string' || !/^[a-f0-9]{10}$/.test(input.proposalId)) return false;
    const url = boundedJournalField(input.url, PROPOSAL_PR_URL_MAX);
    if (url === null) return false;
    const { repo, number } = parsePullRequestUrl(url);
    const row: ProposalPrRecord = {
      v: 1,
      at: (opts.now ?? new Date()).toISOString(),
      proposalId: input.proposalId,
      repo,
      number,
      url,
      title: boundedJournalField(input.title, PROPOSAL_PR_FIELD_MAX),
      kind: boundedJournalField(input.kind, 80),
    };
    const path = opts.journalPath ?? proposalPrJournalPath();
    if (journalFileSize(path) > PROPOSAL_PR_JOURNAL_MAX_BYTES) return false;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const fd = openSync(path, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try {
      fchmodSync(fd, 0o600);
      appendFileSync(fd, JSON.stringify(row) + '\n');
    } finally {
      closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}

function validProposalPrRecord(value: unknown): value is ProposalPrRecord {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  return r.v === 1
    && typeof r.at === 'string'
    && typeof r.proposalId === 'string' && /^[a-f0-9]{10}$/.test(r.proposalId)
    && (r.repo === null || typeof r.repo === 'string')
    && (r.number === null || (typeof r.number === 'number' && Number.isSafeInteger(r.number)))
    && typeof r.url === 'string' && r.url.length > 0 && r.url.length <= PROPOSAL_PR_URL_MAX
    && (r.title === null || typeof r.title === 'string')
    && (r.kind === null || typeof r.kind === 'string');
}

/**
 * Every well-formed row in the journal, oldest first. Bounded: past the
 * byte cap only the retained tail is read and the first partial line is
 * dropped, so a truncated read still yields the NEWEST complete rows —
 * exactly what last-wins consumers need. Missing, unreadable or foreign
 * content yields rows it can validate and nothing else; it never throws.
 */
export function readProposalPrs(opts: ProposalPrJournalOptions = {}): ProposalPrRecord[] {
  try {
    const path = opts.journalPath ?? proposalPrJournalPath();
    const size = journalFileSize(path);
    if (size === 0) return [];
    const start = size > PROPOSAL_PR_JOURNAL_MAX_BYTES ? size - PROPOSAL_PR_JOURNAL_MAX_BYTES : 0;
    const length = size - start;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const buf = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const bytesRead = readSync(fd, buf, offset, length - offset, start + offset);
        if (!bytesRead) return [];
        offset += bytesRead;
      }
      const text = buf.toString('utf8');
      const firstNewline = start > 0 ? text.indexOf('\n') : -1;
      const body = firstNewline >= 0 ? text.slice(firstNewline + 1) : start > 0 ? '' : text;
      const rows: ProposalPrRecord[] = [];
      for (const line of body.split('\n')) {
        if (line.trim() === '') continue;
        try {
          const parsed: unknown = JSON.parse(line);
          if (validProposalPrRecord(parsed)) rows.push(parsed);
        } catch { /* a malformed line is skipped, never fatal */ }
      }
      return rows;
    } finally {
      closeSync(fd);
    }
  } catch {
    return [];
  }
}

/**
 * proposalId → its most recently journaled PR row (last row wins). Pure:
 * the caller supplies the rows, normally readProposalPrs().
 */
export function latestProposalPrs(records: readonly ProposalPrRecord[]): Map<string, ProposalPrRecord> {
  const latest = new Map<string, ProposalPrRecord>();
  for (const row of records) latest.set(row.proposalId, row);
  return latest;
}
