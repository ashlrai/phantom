/**
 * `ashlr inbox` — Approval Inbox CLI (M23).
 *
 * The single human control plane for every proposed outward action. PENDING
 * proposals NEVER auto-apply. The ONLY path to applyProposal is the explicit
 * `inbox approve <id> [--yes]` subcommand, with a confirm gate.
 *
 * Subcommands:
 *   inbox                    List PENDING proposals + counts by status.
 *   inbox show <id>          Full detail of one proposal incl. diff (read-only).
 *   inbox approve <id>       Confirm gate, setStatus approved, then applyProposal.
 *   inbox approve <id> --yes Skip interactive prompt (requires TTY check; non-TTY
 *                            with no --yes refuses — no silent auto-approve).
 *   inbox submit <id>        Confirm, freshly verify, and open one protected PR.
 *                            Never merges the default branch or calls a model.
 *   inbox reject <id>        Mark rejected; applies nothing.
 *
 * Flags:
 *   --yes    Skip interactive confirm prompt (approve only; non-TTY w/o --yes refuses).
 *   --json   Emit JSON for list / show / approve / submit / automerge results.
 *   --frame  Print the list or show read as one bounded block marked untrusted
 *            (claude, codex, devin, cursor, grok; read verbs only).
 *
 * Non-TTY: approve without --yes refuses (no auto-approve, ever).
 * READ-ONLY except for approve and submit. Submit routes through the existing
 * signed protected-remote handoff transaction and cannot select local main.
 */

import { makeColors, pad } from './ui.js';
import { parsePositiveInt } from './args.js';
import { cliErrorMessage } from './errors.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameInboxProposals } from '../core/agents/bus-cli-adapters.js';
import type { Proposal, ProposalStatus } from '../core/types.js';

// ---------------------------------------------------------------------------
// M70: ashlr-md render seam (lazy — degrades when ashlr-md not installed)
// ---------------------------------------------------------------------------

type PresentMarkdownFn = (
  title: string,
  body: string,
) => { rendered: boolean; path?: string; detail: string };

let _presentMarkdown: PresentMarkdownFn | null | undefined;

async function loadMarkdownModule(): Promise<PresentMarkdownFn | null> {
  if (_presentMarkdown === undefined) {
    try {
      const mod = await import('../core/integrations/markdown.js') as {
        presentMarkdown: PresentMarkdownFn;
      };
      _presentMarkdown = mod.presentMarkdown;
    } catch {
      _presentMarkdown = null;
    }
  }
  return _presentMarkdown ?? null;
}

/**
 * Build a clean Markdown document for a proposal.
 * Pure function — no side effects, safe to unit-test directly.
 */
export function buildProposalMarkdown(p: Proposal): string {
  const lines: string[] = [];

  lines.push(`## Metadata\n`);
  lines.push(`| Field | Value |`);
  lines.push(`|-------|-------|`);
  lines.push(`| **Title** | ${p.title} |`);
  lines.push(`| **ID** | \`${p.id}\` |`);
  lines.push(`| **Kind** | ${p.kind} |`);
  lines.push(`| **Status** | ${p.status} |`);
  lines.push(`| **Origin** | ${p.origin} |`);
  if (p.repo) lines.push(`| **Repo** | ${p.repo} |`);
  if (p.engineModel) {
    lines.push(`| **Engine** | ${p.engineModel} |`);
  }
  if (p.engineTier) {
    lines.push(`| **Tier** | ${p.engineTier} |`);
  }
  lines.push(`| **Created** | ${p.createdAt} |`);
  if (p.decidedAt) lines.push(`| **Decided** | ${p.decidedAt} |`);
  if (p.sandboxId) lines.push(`| **Sandbox** | \`${p.sandboxId}\` |`);

  lines.push(``);
  lines.push(`## Summary\n`);
  lines.push(p.summary);

  if (p.diff) {
    lines.push(``);
    lines.push(`## Diff\n`);
    lines.push('```diff');
    lines.push(p.diff);
    lines.push('```');
  }

  if (p.status === 'pending') {
    lines.push(``);
    lines.push(`## Actions\n`);
    lines.push(`- Approve: \`ashlr inbox approve ${p.id.slice(0, 12)}\``);
    lines.push(`- Reject:  \`ashlr inbox reject ${p.id.slice(0, 12)}\``);
  }

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Lazy loaders — degrade gracefully if inbox modules not yet built
// ---------------------------------------------------------------------------

type ListProposalsFn  = (filter?: { status?: ProposalStatus }) => Proposal[];
type LoadProposalFn   = (id: string) => Proposal | null;
type SetStatusFn      = (id: string, status: ProposalStatus, result?: string) => boolean | void;
type ApplyProposalFn  = (id: string, opts: { confirmed: boolean }) => Promise<import('../core/types.js').ApplyResult>;
type AutoMergeResult  = {
  ok: boolean;
  merged: boolean;
  handoff?: boolean;
  observedExisting?: boolean;
  verificationFresh?: boolean;
  reason: string;
  prUrl?: string;
};
type AutoMergeFn      = (id: string, cfg: import('../core/types.js').AshlrConfig) => Promise<AutoMergeResult>;
type SubmitProtectedPrFn = (
  id: string,
  cfg: import('../core/types.js').AshlrConfig,
  opts: { confirmed: boolean },
) => Promise<AutoMergeResult>;

let _listProposals:  ListProposalsFn  | null | undefined;
let _loadProposal:   LoadProposalFn   | null | undefined;
let _setStatus:      SetStatusFn      | null | undefined;
let _applyProposal:  ApplyProposalFn  | null | undefined;
let _autoMerge:      AutoMergeFn      | null | undefined;
let _submitProtectedPr: SubmitProtectedPrFn | null | undefined;

async function loadStoreModule(): Promise<boolean> {
  if (_listProposals === undefined) {
    try {
      const mod = await import('../core/inbox/store.js') as {
        listProposals:  ListProposalsFn;
        loadProposal:   LoadProposalFn;
        setStatus:      SetStatusFn;
      };
      _listProposals = mod.listProposals;
      _loadProposal  = mod.loadProposal;
      _setStatus     = mod.setStatus;
    } catch {
      _listProposals = null;
      _loadProposal  = null;
      _setStatus     = null;
    }
  }
  return _listProposals !== null;
}

async function loadInboxConfig(
  jsonMode: boolean,
  col: ReturnType<typeof makeColors>,
): Promise<import('../core/types.js').AshlrConfig | null> {
  try {
    const { loadConfig } = await import('../core/config.js') as {
      loadConfig: () => import('../core/types.js').AshlrConfig;
    };
    return loadConfig();
  } catch (err) {
    refuse(jsonMode, col, `Could not load Phantom configuration (${cliErrorMessage(err)}).`,
      'Fix or move aside ~/.ashlr/config.json (under $ASHLR_HOME when set), then check it with `phm config list`.');
    return null;
  }
}

async function loadApplyModule(): Promise<boolean> {
  if (_applyProposal === undefined) {
    try {
      const mod = await import('../core/inbox/apply.js') as {
        applyProposal: ApplyProposalFn;
      };
      _applyProposal = mod.applyProposal;
    } catch {
      _applyProposal = null;
    }
  }
  return _applyProposal !== null;
}

async function loadMergeModule(): Promise<boolean> {
  if (_autoMerge === undefined) {
    try {
      const mod = await import('../core/inbox/merge.js') as {
        autoMergeProposal: AutoMergeFn;
        submitVerifiedProtectedPr: SubmitProtectedPrFn;
      };
      _autoMerge = mod.autoMergeProposal;
      _submitProtectedPr = mod.submitVerifiedProtectedPr;
    } catch {
      _autoMerge = null;
      _submitProtectedPr = null;
    }
  }
  return _autoMerge !== null && _submitProtectedPr !== null;
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

const STATUS_LABELS: Record<ProposalStatus, string> = {
  pending:  'pending',
  approved: 'approved',
  rejected: 'rejected',
  'awaiting-host-merge': 'host-pr',
  applied:  'applied',
  failed:   'failed',
};

type ColKey = 'bold' | 'dim' | 'red' | 'green' | 'yellow' | 'blue' | 'cyan' | 'magenta' | 'gray';

const STATUS_COLORS: Record<ProposalStatus, ColKey> = {
  pending:  'yellow',
  approved: 'cyan',
  rejected: 'dim',
  'awaiting-host-merge': 'magenta',
  applied:  'green',
  failed:   'red',
};

const KIND_COLORS: Record<string, ColKey> = {
  patch:  'blue',
  pr:     'cyan',
  deploy: 'magenta',
  note:   'gray',
};

/** Relative age string from an ISO timestamp. */
function relAge(iso: string): string {
  try {
    const ms = Date.now() - new Date(iso).getTime();
    if (ms < 60_000)        return 'just now';
    if (ms < 3_600_000)     return `${Math.floor(ms / 60_000)}m ago`;
    if (ms < 86_400_000)    return `${Math.floor(ms / 3_600_000)}h ago`;
    return `${Math.floor(ms / 86_400_000)}d ago`;
  } catch {
    return iso;
  }
}

/** Shorten an absolute repo path for display. */
function shortRepo(repo: string | null): string {
  if (!repo) return '(none)';
  const home = process.env['HOME'] ?? '';
  const s = home ? repo.replace(home, '~') : repo;
  const parts = s.split('/');
  return parts.length > 3 ? '…/' + parts.slice(-2).join('/') : s;
}

/** Describe what approve will do, for the confirm gate. */
function describeApplyAction(p: Proposal): string {
  switch (p.kind) {
    case 'patch':
      return `apply a patch on a NEW local branch in ${shortRepo(p.repo)} (no push, local only)`;
    case 'pr':
      return `create a branch + commit, then open a PR in ${shortRepo(p.repo)} via gh CLI`;
    case 'deploy':
      return `run the gated ship/deploy path for ${shortRepo(p.repo)}`;
    case 'note':
      return 'record a note (no-op, no repo mutation)';
    case 'desktop-action': {
      const da = p.action?.type !== 'browser-task' ? p.action : undefined;
      return `open ${da?.target ?? shortRepo(p.repo)} in your ${da?.type?.replace('open-', '') ?? 'desktop'} (local, no repo mutation)`;
    }
    case 'browser-action': {
      const ba = p.action?.type === 'browser-task' ? p.action : undefined;
      const urlPart = ba?.url ? ` at ${ba.url}` : '';
      return `run a gated browser task${urlPart} via Claude-in-Chrome MCP (requires approval)`;
    }
  }
}

/** Print a table of proposals. */
function printTable(proposals: Proposal[], tty: boolean): void {
  const col = makeColors(tty);

  if (proposals.length === 0) {
    console.log(col.dim('  (no proposals)'));
    return;
  }

  const idW     = 12;  // first 12 chars of id
  const kindW   = 7;   // 'deploy' = 6
  const statusW = 8;   // 'approved' = 8
  const repoW   = Math.min(28, Math.max(8, ...proposals.map(p => shortRepo(p.repo).length)));
  const ageW    = 10;
  const titleW  = Math.min(55, Math.max(10, ...proposals.map(p => p.title.length)));

  const hdr = [
    col.bold(pad('ID',     idW)),
    col.bold(pad('KIND',   kindW)),
    col.bold(pad('STATUS', statusW)),
    col.bold(pad('REPO',   repoW)),
    col.bold(pad('AGE',    ageW)),
    col.bold('TITLE'),
  ].join('  ');

  console.log('');
  console.log('  ' + hdr);
  console.log('  ' + col.dim('─'.repeat(idW + kindW + statusW + repoW + ageW + titleW + 10)));

  for (const p of proposals) {
    const kindColor  = KIND_COLORS[p.kind]   ?? 'cyan';
    const statColor  = STATUS_COLORS[p.status] ?? 'dim';
    const kindFn     = col[kindColor]  as (s: string) => string;
    const statFn     = col[statColor]  as (s: string) => string;

    const idShort = p.id.slice(0, idW);
    const age     = relAge(p.createdAt);
    const title   = p.title.length > titleW
      ? p.title.slice(0, titleW - 1) + '…'
      : p.title;

    const row = [
      col.dim(pad(idShort, idW)),
      kindFn(pad(p.kind, kindW)),
      statFn(pad(STATUS_LABELS[p.status] ?? p.status, statusW)),
      col.dim(pad(shortRepo(p.repo), repoW)),
      col.dim(pad(age, ageW)),
      title,
    ].join('  ');

    console.log('  ' + row);
  }
  console.log('');
}

/** Print a status summary line: counts by status. */
function printStatusCounts(proposals: Proposal[], tty: boolean): void {
  const col = makeColors(tty);
  const counts = buildCounts(proposals);

  const all: ProposalStatus[] = ['pending', 'approved', 'rejected', 'awaiting-host-merge', 'applied', 'failed'];
  const parts = all
    .filter(s => counts[s] > 0)
    .map(s => {
      const n = counts[s];
      const colorFn = col[STATUS_COLORS[s]] as (s: string) => string;
      return colorFn(`${n} ${s}`);
    });

  if (parts.length === 0) {
    console.log(col.dim('  Inbox is empty.'));
  } else {
    console.log('  ' + col.bold('Counts:') + '  ' + parts.join(col.dim('  ·  ')));
  }
  console.log('');
}

// ---------------------------------------------------------------------------
// --frame read lines: the same fields the human reads print, one row each,
// pre-clipped so a single stored line can never fill the shared 32 KiB block.
// ---------------------------------------------------------------------------

/** Per-line clip for proposal free text inside a frame row. */
const INBOX_FRAME_LINE_MAX = 2000;
/** Title clip inside a frame row — wider than the table's 55-char column. */
const INBOX_FRAME_TITLE_MAX = 500;

function frameClip(line: string, max: number): string {
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
}

const INBOX_COUNT_ORDER: readonly ProposalStatus[] =
  ['pending', 'approved', 'rejected', 'awaiting-host-merge', 'applied', 'failed'];

/** `inbox list` frame rows: honest filter/total head, one row per shown
 * proposal, then the whole-store status counts — the same facts the human
 * read prints, with matched/shown/total kept distinct so a --limit cut is
 * never mistaken for the store's size. */
function inboxListFrameLines(
  shown: Proposal[], matchedCount: number, all: Proposal[],
  effectiveStatus: ProposalStatus | 'all', opts: InboxListOptions,
): string[] {
  const lines = [
    `inbox list status=${effectiveStatus} since=${opts.sinceRaw ?? '-'} ` +
      `limit=${opts.limit ?? '-'} shown=${shown.length} matched=${matchedCount} total=${all.length}`,
  ];
  for (const p of shown) {
    lines.push(`[${p.id.slice(0, 12)}] ${p.kind} ${p.status} ${shortRepo(p.repo)} ` +
      `${relAge(p.createdAt)} — ${frameClip(p.title, INBOX_FRAME_TITLE_MAX)}`);
  }
  const counts = buildCounts(all);
  lines.push(`counts ${INBOX_COUNT_ORDER.map(s => `${s}=${counts[s]}`).join(' ')}`);
  return lines;
}

/** `inbox show` frame rows: the proposal card fields the human read prints
 * (plus the decision reason and engine provenance an agent needs to weigh
 * the candidate), then summary and diff line by line. */
function inboxShowFrameLines(p: Proposal): string[] {
  const lines = [
    `proposal ${p.id} kind=${p.kind} status=${p.status} origin=${p.origin}` +
      ` repo=${shortRepo(p.repo)} created=${p.createdAt} (${relAge(p.createdAt)})` +
      (p.isPartial === true ? ' partial=yes' : ''),
    `title: ${frameClip(p.title, INBOX_FRAME_TITLE_MAX)}`,
  ];
  if (p.engineModel !== undefined || p.engineTier !== undefined) {
    lines.push(`engine: ${p.engineModel ?? '-'} tier=${p.engineTier ?? '-'}`);
  }
  if (p.decidedAt !== undefined) {
    lines.push(`decided: ${p.decidedAt} (${relAge(p.decidedAt)})`);
  }
  if (p.sandboxId !== undefined) lines.push(`sandbox: ${p.sandboxId}`);
  if (p.result) lines.push(`result: ${frameClip(p.result, INBOX_FRAME_LINE_MAX)}`);
  if (p.decisionReason) {
    lines.push(`decision: ${frameClip(p.decisionReason, INBOX_FRAME_LINE_MAX)}`);
  }
  lines.push('summary:');
  for (const line of p.summary.split('\n')) {
    lines.push(frameClip(line, INBOX_FRAME_LINE_MAX));
  }
  if (p.diff !== undefined && p.diff !== '') {
    lines.push('diff:');
    for (const line of p.diff.split('\n')) {
      lines.push(frameClip(line, INBOX_FRAME_LINE_MAX));
    }
  } else {
    lines.push('(no diff attached)');
  }
  return lines;
}

/** Interactive readline confirm (y/N). Resolves false if stdin is not a TTY. */
async function promptConfirmAsync(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    return false;
  }
  const readline = await import('node:readline');
  return new Promise<boolean>((resolve) => {
    const rl = readline.createInterface({
      input:  process.stdin,
      output: process.stdout,
    });
    rl.question(question + ' [y/N] ', (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() === 'y');
    });
  });
}

// ---------------------------------------------------------------------------
// Subcommand: list (default)
// ---------------------------------------------------------------------------

const INBOX_STATUS_FILTERS = new Set<ProposalStatus | 'all'>([
  'pending', 'approved', 'rejected', 'awaiting-host-merge', 'applied', 'failed', 'all',
]);

/** Options accepted by `ashlr inbox [list]` — see cmdInbox's flag parsing. */
interface InboxListOptions {
  /** Explicit --status filter. Omitted → default (pending, unless --since narrows to history). */
  status?: ProposalStatus | 'all';
  /** Epoch-ms lower bound from --since (records with createdAt < this are dropped). */
  sinceMs?: number;
  /** The raw --since value, echoed back in --json output for traceability. */
  sinceRaw?: string;
  /** --limit N, applied AFTER filtering (newest-N-matching, mirrors `ashlr audit`). */
  limit?: number;
  /** --frame <cli>: print the read as one bounded block marked untrusted. */
  frame?: BusCli;
  json: boolean;
}

async function cmdInboxList(opts: InboxListOptions): Promise<number> {
  const tty = process.stdout.isTTY === true;
  const col = makeColors(tty);

  const storeOk = await loadStoreModule();
  if (!storeOk || !_listProposals) {
    return refuseIncompleteInstall(opts.json, col, 'its proposal store');
  }

  const all = _listProposals();

  // Default (no --status/--since given): preserve the original pending-only view
  // exactly, for backward compatibility. Any explicit filter switches into the
  // "history" view — the operator affordance this flag set exists to provide.
  const filtering = opts.status !== undefined || opts.sinceMs !== undefined;
  const effectiveStatus: ProposalStatus | 'all' =
    opts.status ?? (opts.sinceMs !== undefined ? 'all' : 'pending');

  let matched = effectiveStatus === 'all' ? all : all.filter((p) => p.status === effectiveStatus);
  if (opts.sinceMs !== undefined) {
    const floor = opts.sinceMs;
    matched = matched.filter((p) => {
      const t = Date.parse(p.createdAt);
      return !isNaN(t) && t >= floor;
    });
  }
  const shown = opts.limit !== undefined ? matched.slice(0, opts.limit) : matched;

  const framed = opts.frame === undefined ? undefined
    : frameInboxProposals(opts.frame,
      inboxListFrameLines(shown, matched.length, all, effectiveStatus, opts));

  if (opts.json) {
    console.log(JSON.stringify({
      proposals: shown,
      counts: buildCounts(all),
      filters: {
        status: effectiveStatus,
        since: opts.sinceRaw ?? null,
        limit: opts.limit ?? null,
      },
      ...(framed === undefined ? {} : { framed }),
    }, null, 2));
    return 0;
  }

  if (framed !== undefined) {
    console.log(framed);
    return 0;
  }

  console.log('');

  if (!filtering) {
    const pendingN = shown.length;
    console.log(
      col.bold('  ashlr inbox') +
      col.dim(` — ${pendingN} pending proposal${pendingN !== 1 ? 's' : ''}` +
        `  ·  ${all.length} total`),
    );

    if (pendingN === 0) {
      printStatusCounts(all, tty);
      console.log(col.dim('  No pending proposals.'));
      console.log(col.dim('  Proposals are created here by the autonomous org (M24+) or `ashlr backlog`.'));
      console.log(col.dim('  See history: `ashlr inbox --status <status>` or `--since <date>` (e.g. --status rejected).'));
      console.log('');
      return 0;
    }

    printTable(shown, tty);
    printStatusCounts(all, tty);
    console.log(col.dim('  Use `ashlr inbox show <id>` for full detail.  Add --open to view in ashlr-md.'));
    console.log(col.dim('  Use `ashlr inbox approve <id>` to approve and apply.'));
    console.log(col.dim('  Use `ashlr inbox reject <id>` to discard.'));
    console.log(col.dim('  See history: `ashlr inbox --status <status>` or `--since <date>`.'));
    console.log('');
    return 0;
  }

  // ── Filtered / history view ────────────────────────────────────────────
  const filterDesc = [
    `status=${effectiveStatus}`,
    opts.sinceRaw ? `since=${opts.sinceRaw}` : undefined,
    opts.limit !== undefined ? `limit=${opts.limit}` : undefined,
  ].filter(Boolean).join(', ');
  console.log(
    col.bold('  ashlr inbox') +
    col.dim(` — ${shown.length} matching (${filterDesc})  ·  ${all.length} total`),
  );

  if (shown.length === 0) {
    console.log(col.dim('  No proposals match the given filters.'));
    console.log('');
    return 0;
  }

  printTable(shown, tty);
  console.log(col.dim('  Use `ashlr inbox show <id>` for full detail.'));
  console.log('');

  return 0;
}

function buildCounts(proposals: Proposal[]): Record<ProposalStatus, number> {
  const counts: Record<ProposalStatus, number> = {
    pending: 0, approved: 0, rejected: 0, 'awaiting-host-merge': 0, applied: 0, failed: 0,
  };
  for (const p of proposals) {
    counts[p.status] = (counts[p.status] ?? 0) + 1;
  }
  return counts;
}

// ---------------------------------------------------------------------------
// Subcommand: show <id>
// ---------------------------------------------------------------------------

async function cmdInboxShow(id: string, jsonMode: boolean, openMd: boolean, frame?: BusCli): Promise<number> {
  const tty = process.stdout.isTTY === true;
  const col = makeColors(tty);

  const storeOk = await loadStoreModule();
  if (!storeOk || !_loadProposal) {
    return refuseIncompleteInstall(jsonMode, col, 'its proposal store');
  }

  if (!id) {
    const msg = 'Usage: ashlr inbox show <id> [--open] [--json]';
    if (jsonMode) console.log(JSON.stringify({ ok: false, error: msg }));
    else console.error(col.red('error: ') + msg);
    return 2;
  }

  // Resolve by prefix (mirrors approve/reject)
  const p = resolveProposal(id);
  if (!p) {
    // Same JSON refusal shape as approve / reject / automerge / submit.
    reportProposalNotFound(id, jsonMode, col);
    return 1;
  }

  const framed = frame === undefined ? undefined
    : frameInboxProposals(frame, inboxShowFrameLines(p));

  if (jsonMode) {
    console.log(JSON.stringify(framed === undefined ? p : { ...p, framed }, null, 2));
    return 0;
  }

  if (framed !== undefined) {
    console.log(framed);
    return 0;
  }

  // ── M70: open in ashlr-md viewer when --open / --md is set ──────────────
  if (openMd) {
    const presentFn = await loadMarkdownModule();
    if (presentFn) {
      const mdBody = buildProposalMarkdown(p);
      const result = presentFn(p.title, mdBody);
      if (result.rendered && result.path) {
        console.log(col.cyan('  opened in ashlr-md: ') + result.path);
        return 0;
      }
      process.stderr.write(col.dim(`  ashlr-md: ${result.detail} — showing in terminal`) + '\n');
      // rendered:false → fall through to terminal rendering below
    }
    // markdown module unavailable or viewer not installed → terminal fallback
  }

  const kindColor = KIND_COLORS[p.kind]    ?? 'cyan';
  const statColor = STATUS_COLORS[p.status] ?? 'dim';
  const kindFn    = col[kindColor]  as (s: string) => string;
  const statFn    = col[statColor]  as (s: string) => string;

  console.log('');
  console.log(col.bold('  Proposal: ') + col.dim(p.id));
  console.log('  ' + col.bold('Title:   ') + p.title);
  console.log('  ' + col.bold('Kind:    ') + kindFn(p.kind));
  console.log('  ' + col.bold('Status:  ') + statFn(p.status));
  console.log('  ' + col.bold('Origin:  ') + p.origin);
  console.log('  ' + col.bold('Repo:    ') + col.dim(shortRepo(p.repo)));
  console.log('  ' + col.bold('Created: ') + col.dim(p.createdAt + '  (' + relAge(p.createdAt) + ')'));
  if (p.decidedAt) {
    console.log('  ' + col.bold('Decided: ') + col.dim(p.decidedAt + '  (' + relAge(p.decidedAt) + ')'));
  }
  if (p.sandboxId) {
    console.log('  ' + col.bold('Sandbox: ') + col.dim(p.sandboxId));
  }
  if (p.result) {
    console.log('  ' + col.bold('Result:  ') + p.result);
  }
  console.log('');
  console.log('  ' + col.bold('Summary:'));
  for (const line of p.summary.split('\n')) {
    console.log('    ' + line);
  }
  console.log('');

  if (p.diff) {
    console.log('  ' + col.bold('Diff:'));
    // Print diff with simple coloring: + lines green, - lines red, @@ cyan.
    for (const line of p.diff.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) {
        process.stdout.write('    ' + col.green(line) + '\n');
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        process.stdout.write('    ' + col.red(line) + '\n');
      } else if (line.startsWith('@@')) {
        process.stdout.write('    ' + col.cyan(line) + '\n');
      } else {
        process.stdout.write('    ' + col.dim(line) + '\n');
      }
    }
    console.log('');
  } else {
    console.log('  ' + col.dim('(no diff attached)'));
    console.log('');
  }

  if (p.status === 'pending') {
    console.log(col.dim('  Approve: ') + col.cyan(`ashlr inbox approve ${p.id.slice(0, 12)}`));
    console.log(col.dim('  Submit:  ') + col.cyan(`ashlr inbox submit  ${p.id.slice(0, 12)}`) +
      col.dim('  (caller-confirmed verify + protected PR; never merges main)'));
    console.log(col.dim('  Reject:  ') + col.cyan(`ashlr inbox reject  ${p.id.slice(0, 12)}`));
    console.log('');
  }

  return 0;
}

// ---------------------------------------------------------------------------
// Subcommand: submit <id> [--yes]
// ---------------------------------------------------------------------------

async function cmdInboxSubmit(id: string, yes: boolean, jsonMode: boolean): Promise<number> {
  const tty = process.stdout.isTTY === true;
  const col = makeColors(tty);

  if (!tty && !yes) return refuseNeedsYes('submit', id, jsonMode, col);
  if (!id) {
    const msg = 'Usage: ashlr inbox submit <id> [--yes] [--json]';
    if (jsonMode) console.log(JSON.stringify({ ok: false, error: msg }));
    else console.error(col.red('error: ') + msg);
    return 2;
  }

  const storeOk = await loadStoreModule();
  if (!storeOk || !_loadProposal || !_listProposals) {
    return refuseIncompleteInstall(jsonMode, col, 'its proposal store');
  }
  const proposal = resolveProposal(id);
  if (!proposal) {
    reportProposalNotFound(id, jsonMode, col);
    return 1;
  }
  if (proposal.status !== 'pending' && proposal.status !== 'awaiting-host-merge') {
    refuse(jsonMode, col,
      `Proposal ${proposal.id.slice(0, 12)} is ${proposal.status}; submit requires pending or an existing authenticated host handoff.`,
      otherStateNext(proposal), proposal.status);
    return 1;
  }
  if (proposal.isPartial === true) {
    const msg = `Proposal ${proposal.id.slice(0, 12)} is partial review evidence and cannot be submitted.`;
    if (jsonMode) console.log(JSON.stringify({ ok: false, error: msg, status: proposal.status }));
    else console.error(col.yellow('warning: ') + msg);
    return 1;
  }

  const observingExisting = proposal.status === 'awaiting-host-merge';
  if (!jsonMode) {
    console.log('');
    console.log(col.bold(observingExisting
      ? '  Observe existing protected PR handoff:'
      : '  Prepare protected PR handoff:'));
    console.log('    ' + col.bold('ID:     ') + col.dim(proposal.id.slice(0, 12)));
    console.log('    ' + col.bold('Title:  ') + proposal.title);
    console.log('    ' + col.bold('Repo:   ') + col.dim(shortRepo(proposal.repo)));
    console.log('');
    console.log('  ' + col.yellow(observingExisting
      ? 'This rechecks the current base, origin, exact PR identity, and live protection. It does not reverify or create another PR.'
      : 'This runs fresh verification, pushes one staging branch, and opens a protected PR. It never merges main.'));
    console.log('  ' + col.dim(
      '--yes records caller intent; it is not an authenticated human identity or durable approval receipt.',
    ));
    console.log('');
  }
  if (!yes) {
    const confirmed = await promptConfirmAsync(observingExisting
      ? '  Observe this existing protected PR handoff against current host state?'
      : '  Verify and submit this proposal for protected host review?');
    if (!confirmed) {
      if (jsonMode) console.log(JSON.stringify({ ok: false, error: 'aborted by user' }));
      else console.log(col.dim(observingExisting
        ? '  Aborted — existing handoff was not re-observed.'
        : '  Aborted — proposal remains pending.'));
      return 0;
    }
  }

  const mergeOk = await loadMergeModule();
  if (!mergeOk || !_submitProtectedPr) {
    return refuseIncompleteInstall(jsonMode, col, 'the protected PR handoff, so nothing was submitted');
  }

  const cfg = await loadInboxConfig(jsonMode, col);
  if (!cfg) return 1;

  if (!jsonMode) process.stdout.write(col.dim(observingExisting
    ? '  Rechecking existing protected PR handoff…'
    : '  Verifying and preparing protected PR handoff…') + (tty ? '\r' : '\n'));
  const result = await _submitProtectedPr(proposal.id, cfg, { confirmed: true });
  if (tty && !jsonMode) process.stdout.write('\x1b[2K\r');

  if (jsonMode) {
    console.log(JSON.stringify(result, null, 2));
    return result.ok && result.handoff === true && result.merged === false ? 0 : 1;
  }
  if (result.ok && result.handoff === true && result.merged === false) {
    console.log(col.green(result.observedExisting
      ? '  ✓ Existing protected PR observed: '
      : '  ✓ Protected PR handed off: ') + result.reason);
    if (result.prUrl) console.log(col.dim('    PR: ') + result.prUrl);
    console.log('');
    return 0;
  }
  console.error(col.yellow(result.handoff === true
    ? '  ✗ Protected PR handoff is uncertain; a PR exists or may exist: '
    : '  ✗ PR not submitted: ') + result.reason);
  if (result.prUrl) console.log(col.dim('    PR: ') + result.prUrl);
  console.log('');
  return 1;
}

// ---------------------------------------------------------------------------
// Subcommand: approve <id> [--yes]
// ---------------------------------------------------------------------------

async function cmdInboxApprove(id: string, yes: boolean, jsonMode: boolean): Promise<number> {
  const tty = process.stdout.isTTY === true;
  const col = makeColors(tty);

  // Guard: non-TTY without --yes refuses
  if (!tty && !yes) return refuseNeedsYes('approve', id, jsonMode, col);

  if (!id) {
    const msg = 'Usage: ashlr inbox approve <id> [--yes] [--json]';
    if (jsonMode) console.log(JSON.stringify({ ok: false, error: msg }));
    else console.error(col.red('error: ') + msg);
    return 2;
  }

  const storeOk = await loadStoreModule();
  if (!storeOk || !_loadProposal || !_setStatus) {
    return refuseIncompleteInstall(jsonMode, col, 'its proposal store');
  }

  // Load proposal — resolve by prefix if needed
  const p = resolveProposal(id);
  if (!p) {
    reportProposalNotFound(id, jsonMode, col);
    return 1;
  }

  // Must be pending OR already-approved (not yet applied) to proceed.
  // A proposal already in 'approved' state (e.g. approved earlier but not yet
  // applied) can still be applied — we skip the re-decision but run the gate.
  // Refuse only terminal/rejected states: rejected / applied / failed.
  if (p.status !== 'pending' && p.status !== 'approved') {
    refuse(jsonMode, col, `Proposal ${p.id.slice(0, 12)} is ${p.status}, not pending — nothing to approve.`,
      otherStateNext(p), p.status);
    return p.status === 'applied' ? 0 : 1;
  }

  if (p.isPartial === true) {
    const msg = `Proposal ${p.id.slice(0, 12)} is partial review evidence and cannot be approved or applied.`;
    if (jsonMode) {
      console.log(JSON.stringify({ ok: false, error: msg, status: p.status }));
    } else {
      console.error(col.yellow('warning: ') + msg);
    }
    return 1;
  }

  // ── Confirm gate ──────────────────────────────────────────────────────────
  if (!jsonMode) {
    const kindColor = KIND_COLORS[p.kind] ?? 'cyan';
    const kindFn    = col[kindColor] as (s: string) => string;
    console.log('');
    console.log(col.bold('  Approve proposal:'));
    console.log('    ' + col.bold('ID:     ') + col.dim(p.id.slice(0, 12)));
    console.log('    ' + col.bold('Kind:   ') + kindFn(p.kind));
    console.log('    ' + col.bold('Title:  ') + p.title);
    console.log('    ' + col.bold('Action: ') + describeApplyAction(p));
    if (p.repo) {
      console.log('    ' + col.bold('Repo:   ') + col.dim(shortRepo(p.repo)));
    }
    console.log('');
    if (p.kind === 'patch') {
      console.log('  ' + col.yellow('Note: a new local branch will be created. No push, no PR. Local only.'));
    } else if (p.kind === 'pr') {
      console.log('  ' + col.yellow('Note: this will create a PR via gh CLI (outward action).'));
    } else if (p.kind === 'deploy') {
      console.log('  ' + col.yellow('Note: this will trigger the ship/deploy gate (outward action).'));
    }
    console.log('');
  }

  if (!yes) {
    const confirmed = await promptConfirmAsync(
      `  Approve and apply this ${p.kind} proposal?`,
    );
    if (!confirmed) {
      if (!jsonMode) {
        console.log(col.dim('  Aborted — proposal remains pending.'));
        console.log('');
      } else {
        console.log(JSON.stringify({ ok: false, error: 'aborted by user' }));
      }
      return 0;
    }
  }

  // ── Transition status to approved ────────────────────────────────────────
  _setStatus(p.id, 'approved');

  // ── Load apply module and run ─────────────────────────────────────────────
  const applyOk = await loadApplyModule();
  if (!applyOk || !_applyProposal) {
    // apply module not built yet — mark back to pending + report
    _setStatus(p.id, 'pending'); // revert
    return refuseIncompleteInstall(jsonMode, col, 'the apply step, so nothing was applied and the proposal is pending again');
  }

  if (!jsonMode) {
    process.stdout.write(col.dim('  Applying…') + (tty ? '\r' : '\n'));
  }

  const result = await _applyProposal(p.id, { confirmed: true });

  if (tty && !jsonMode) {
    process.stdout.write('\x1b[2K\r');
  }

  if (jsonMode) {
    console.log(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }

  if (result.ok) {
    console.log(col.green('  ✓ Applied: ') + result.detail);
    console.log('');
  } else {
    console.error(col.red('  ✗ Failed: ') + result.detail);
    console.log('');
    return 1;
  }

  return 0;
}

// ---------------------------------------------------------------------------
// Subcommand: reject <id>
// ---------------------------------------------------------------------------

async function cmdInboxReject(id: string, jsonMode: boolean): Promise<number> {
  const tty = process.stdout.isTTY === true;
  const col = makeColors(tty);

  if (!id) {
    const msg = 'Usage: ashlr inbox reject <id> [--json]';
    if (jsonMode) console.log(JSON.stringify({ ok: false, error: msg }));
    else console.error(col.red('error: ') + msg);
    return 2;
  }

  const storeOk = await loadStoreModule();
  if (!storeOk || !_setStatus) {
    return refuseIncompleteInstall(jsonMode, col, 'its proposal store');
  }

  const p = resolveProposal(id);
  if (!p) {
    reportProposalNotFound(id, jsonMode, col);
    return 1;
  }

  if (p.status !== 'pending') {
    refuse(jsonMode, col, `Proposal ${p.id.slice(0, 12)} is already ${p.status}, so there is nothing to reject.`,
      otherStateNext(p), p.status);
    return 1;
  }

  if (_setStatus(p.id, 'rejected') === false) {
    const msg = `Proposal ${p.id.slice(0, 12)} could not be rejected because recovery revocation is unavailable.`;
    if (jsonMode) console.log(JSON.stringify({ ok: false, error: msg }));
    else console.error(col.red('error: ') + msg);
    return 1;
  }

  if (jsonMode) {
    console.log(JSON.stringify({ ok: true, id: p.id, status: 'rejected' }));
  } else {
    console.log(col.dim('  Proposal ') + col.bold(p.id.slice(0, 12)) + col.dim(' rejected.'));
    console.log('');
  }

  return 0;
}

// ---------------------------------------------------------------------------
// Subcommand: automerge <id> (M47 — tiered-trust merge-to-main gate)
// ---------------------------------------------------------------------------

/**
 * `ashlr inbox automerge <id>` — attempt an autonomous merge of a frontier
 * proposal to the default branch. This is a thin shell: every safety gate
 * (enabled, frontier merge-authority, risk ≤ maxRisk, full verification, kill
 * switch, enrollment) is enforced inside autoMergeProposal, which NEVER throws
 * and mutates NOTHING on any refusal. No bypass flag is offered here.
 */
async function cmdInboxAutoMerge(id: string, jsonMode: boolean): Promise<number> {
  const tty = process.stdout.isTTY === true;
  const col = makeColors(tty);

  if (!id) {
    const msg = 'Usage: ashlr inbox automerge <id> [--json]';
    if (jsonMode) console.log(JSON.stringify({ ok: false, error: msg }));
    else console.error(col.red('error: ') + msg);
    return 2;
  }

  const storeOk = await loadStoreModule();
  if (!storeOk || !_loadProposal || !_listProposals) {
    return refuseIncompleteInstall(jsonMode, col, 'its proposal store');
  }

  const p = resolveProposal(id);
  if (!p) {
    reportProposalNotFound(id, jsonMode, col);
    return 1;
  }

  const mergeOk = await loadMergeModule();
  if (!mergeOk || !_autoMerge) {
    return refuseIncompleteInstall(jsonMode, col, 'the auto-merge gate, so nothing was merged');
  }

  // Load the active config so the gate can read cfg.foundry.autoMerge / mergeAuthority.
  const cfg = await loadInboxConfig(jsonMode, col);
  if (!cfg) return 1;

  if (!jsonMode) {
    process.stdout.write(col.dim('  Evaluating auto-merge gates…') + (tty ? '\r' : '\n'));
  }

  const result = await _autoMerge(p.id, cfg);

  if (tty && !jsonMode) {
    process.stdout.write('\x1b[2K\r');
  }

  if (jsonMode) {
    console.log(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }

  if (result.merged) {
    console.log(col.green('  ✓ Auto-merged: ') + result.reason);
    if (result.prUrl) console.log(col.dim('    PR: ') + result.prUrl);
    console.log('');
    return 0;
  }

  if (result.handoff) {
    console.log(col.green('  ✓ PR handed off: ') + result.reason);
    if (result.prUrl) console.log(col.dim('    PR: ') + result.prUrl);
    console.log('');
    return 0;
  }

  console.error(col.yellow('  ✗ Not merged: ') + result.reason);
  console.log('');
  return 1;
}

// ---------------------------------------------------------------------------
// ID resolution — accept full id or an unambiguous prefix
// ---------------------------------------------------------------------------

const PROPOSAL_NOT_FOUND_NEXT = 'List proposal ids with `phm inbox --status all`; an id prefix must match exactly one proposal.';

const otherStateNext = (p: Proposal): string =>
  `List what is still pending with \`phm inbox\`, or see this one with \`phm inbox show ${p.id.slice(0, 12)}\`.`;
const REINSTALL_NEXT = 'Reinstall with `npm i -g @ashlr/phantom` (source checkout: `npm ci && npm run build`), then retry.';

/**
 * One refusal shape for every inbox verb: what happened, then the command
 * that fixes it. JSON callers get both on stdout as `error` and `next`; a
 * `status` marks a proposal that is simply in another state (a warning).
 */
function refuse(
  jsonMode: boolean,
  col: ReturnType<typeof makeColors>,
  error: string,
  next: string,
  status?: ProposalStatus,
): void {
  if (jsonMode) console.log(JSON.stringify({ ok: false, error, ...(status ? { status } : {}), next }));
  else console.error((status ? col.yellow('warning: ') : col.red('error: ')) + error + '\n' + next);
}

/** A lazily loaded inbox module is missing: the install is broken, not the user's input. */
function refuseIncompleteInstall(jsonMode: boolean, col: ReturnType<typeof makeColors>, what: string): number {
  refuse(jsonMode, col, `\`phm inbox\` could not load ${what}. This Phantom install is incomplete or out of date.`, REINSTALL_NEXT);
  return 1;
}

/** approve and submit act outward, so without a terminal to confirm on they need an explicit --yes. */
function refuseNeedsYes(
  verb: 'approve' | 'submit',
  id: string,
  jsonMode: boolean,
  col: ReturnType<typeof makeColors>,
): number {
  refuse(jsonMode, col,
    `\`phm inbox ${verb}\` asks for confirmation, and this shell is not interactive, so nothing was ${verb === 'approve' ? 'approved' : 'submitted'}.`,
    `Re-run as \`phm inbox ${verb} ${id || '<id>'} --yes\` to confirm without a prompt.`);
  return 2;
}

/** One refusal for an unknown or ambiguous id across show/approve/submit/reject/automerge. */
function reportProposalNotFound(id: string, jsonMode: boolean, col: ReturnType<typeof makeColors>): void {
  const matches = _listProposals?.().filter(p => p.id.startsWith(id)) ?? [];
  if (matches.length > 1) {
    refuse(jsonMode, col, `Id prefix "${id}" matches ${matches.length} proposals, so Phantom cannot tell which one you mean.`,
      `Use more characters of the id. Matching ids: ${matches.slice(0, 5).map(p => p.id).join(', ')}${matches.length > 5 ? ', …' : ''}`);
    return;
  }
  refuse(jsonMode, col, `Proposal not found: ${id}`, PROPOSAL_NOT_FOUND_NEXT);
}

function resolveProposal(idOrPrefix: string): Proposal | null {
  if (!_loadProposal || !_listProposals) return null;

  // Try exact match first
  const exact = _loadProposal(idOrPrefix);
  if (exact) return exact;

  // A prefix must match exactly one proposal; reportProposalNotFound names the ambiguous case.
  const matches = _listProposals().filter(p => p.id.startsWith(idOrPrefix));
  return matches.length === 1 ? matches[0] ?? null : null;
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

const INBOX_USAGE: Record<'list' | 'show' | 'approve' | 'submit' | 'reject' | 'automerge', string> = {
  list: 'Usage: ashlr inbox [list] [--status <pending|approved|rejected|awaiting-host-merge|applied|failed|all>]\n' +
    '                    [--since <ISO|YYYY-MM-DD>] [--limit N] [--frame <cli>] [--json]',
  show: 'Usage: ashlr inbox show <id> [--open] [--frame <cli>] [--json]',
  approve: 'Usage: ashlr inbox approve <id> [--yes] [--json]',
  submit: 'Usage: ashlr inbox submit <id> [--yes] [--json]',
  reject: 'Usage: ashlr inbox reject <id> [--json]',
  automerge: 'Usage: ashlr inbox automerge <id> [--json]',
};

const FRAME_REQUIRES = `--frame requires one of: ${BUS_CLIS.join(', ')}`;
const FRAME_EXAMPLE = 'Example: `phm inbox --frame claude`';

const INBOX_TOP_LEVEL_USAGE = `Usage: ashlr inbox [subcommand] [flags]

Subcommands:
  (none) / list   List proposals. Default: pending only. --status/--since for history.
  show <id>       Full detail of one proposal incl. diff (read-only)
  approve <id>    Confirm gate, then apply (the ONLY outward path)
  submit <id>     Submit the proposal upstream
  reject <id>     Mark rejected; applies nothing
  automerge <id>  Attempt a gated autonomous merge (M47)

Flags:
  --status <s>    Filter by status (list only); "all" for every status
  --since <when>  Filter to proposals created on/after this ISO/YYYY-MM-DD date (list only)
  --limit N       Cap to the newest N matching proposals (list only)
  --yes           Skip interactive confirm (approve only)
  --open, --md    Open in the ashlr-md viewer (show only)
  --frame <cli>   Print the list/show read as one bounded block marked untrusted
                  (claude, codex, devin, cursor, grok; list and show only)
  --json          Emit raw JSON

Run \`ashlr inbox <subcommand> --help\` for subcommand usage.`;

/**
 * `ashlr inbox [show|approve|submit|reject|automerge] [id] [--yes] [--json] [--status] [--since] [--limit]`
 *
 * Returns a process exit code (0 = success, non-zero = error/usage).
 */
export async function cmdInbox(args: string[]): Promise<number> {
  // `phm inbox acks` is the plain-words door to `phm fleet inbox-acks`.
  if (args[0] === 'acks') return (await import('./fleet-inbox-acks.js')).cmdFleetInboxAcks(args.slice(1));
  const col = makeColors(process.stdout.isTTY === true);

  // ── Parse args ─────────────────────────────────────────────────────────
  let subcmd: keyof typeof INBOX_USAGE = 'list';
  let targetId = '';
  let yes = false;
  let jsonMode = false;
  let openMd = false;
  let wantsHelp = false;
  let statusFilter: ProposalStatus | 'all' | undefined;
  let sinceMs: number | undefined;
  let sinceRaw: string | undefined;
  let limit: number | undefined;
  let frameArg: string | undefined;
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--yes') {
      yes = true;
    } else if (a === '--json') {
      jsonMode = true;
    } else if (a === '--help' || a === '-h') {
      wantsHelp = true;
    } else if (a === '--open' || a === '--md') {
      // M70: open proposal in ashlr-md viewer (show subcommand only)
      openMd = true;
    } else if (a === '--status') {
      const v = args[++i];
      if (!v || !INBOX_STATUS_FILTERS.has(v as ProposalStatus | 'all')) {
        refuse(false, col,
          `--status requires one of: pending, approved, rejected, awaiting-host-merge, applied, failed, all; got: ${v ?? '(missing)'}`,
          'Example: `phm inbox --status all`');
        return 2;
      }
      statusFilter = v as ProposalStatus | 'all';
    } else if (a === '--since') {
      const v = args[++i];
      const ms = v !== undefined ? Date.parse(v) : NaN;
      if (v === undefined || isNaN(ms)) {
        refuse(false, col, `--since requires an ISO timestamp or YYYY-MM-DD, got: ${v ?? '(missing)'}`,
          'Example: `phm inbox --since 2026-01-31`');
        return 2;
      }
      sinceMs = ms;
      sinceRaw = v;
    } else if (a === '--limit') {
      const parsed = parsePositiveInt('limit', args[++i]);
      if ('error' in parsed) {
        refuse(false, col, parsed.error, 'Example: `phm inbox --limit 20`');
        return 2;
      }
      limit = parsed.n;
    } else if (a === '--frame' || a?.startsWith('--frame=')) {
      const v = a === '--frame' ? args[++i] : a.slice('--frame='.length);
      if (frameArg !== undefined || v === undefined || v === '' || v.startsWith('--')) {
        refuse(false, col, FRAME_REQUIRES, FRAME_EXAMPLE);
        return 2;
      }
      frameArg = v;
    } else if (a?.startsWith('-')) {
      refuse(false, col, `Unknown flag: ${a}`, 'See the flags `phm inbox` accepts with `phm inbox --help`.');
      return 2;
    } else {
      positionals.push(a);
    }
  }

  if (positionals.length > 0) {
    const first = positionals[0];
    if (first === 'show' || first === 'approve' || first === 'submit' || first === 'reject' ||
      first === 'automerge' || first === 'list') {
      subcmd    = first;
      targetId  = positionals[1] ?? '';
    } else {
      // Treat bare positional as an id for show (convenience)
      subcmd   = 'show';
      targetId = first;
    }
  }

  if (wantsHelp) {
    console.log(subcmd === 'list' && positionals[0] !== 'list'
      ? INBOX_TOP_LEVEL_USAGE
      : INBOX_USAGE[subcmd]);
    return 0;
  }

  // --frame is a read flag: it names one of the session CLIs and applies to
  // the list and show reads only — the same rule every bus read's --frame
  // enforces, so a write verb or an unknown CLI is an argument error.
  if (frameArg !== undefined) {
    if (!(BUS_CLIS as readonly string[]).includes(frameArg)) {
      refuse(false, col, `${FRAME_REQUIRES}; got: ${frameArg}`, FRAME_EXAMPLE);
      return 2;
    }
    if (subcmd !== 'list' && subcmd !== 'show') {
      refuse(false, col, `--frame applies to the list and show reads only, not \`phm inbox ${subcmd}\`.`,
        `Drop --frame, or read the proposal framed with \`phm inbox show ${targetId || '<id>'} --frame ${frameArg}\`.`);
      return 2;
    }
  }
  const frame = frameArg as BusCli | undefined;

  switch (subcmd) {
    case 'list':
      return cmdInboxList({ status: statusFilter, sinceMs, sinceRaw, limit, frame, json: jsonMode });
    case 'show':
      return cmdInboxShow(targetId, jsonMode, openMd, frame);
    case 'approve':
      return cmdInboxApprove(targetId, yes, jsonMode);
    case 'submit':
      return cmdInboxSubmit(targetId, yes, jsonMode);
    case 'reject':
      return cmdInboxReject(targetId, jsonMode);
    case 'automerge':
      return cmdInboxAutoMerge(targetId, jsonMode);
  }
}
