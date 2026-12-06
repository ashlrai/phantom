/**
 * fleet-needs-you.ts — the fleet's "needs you" fold, shared by every surface
 * that lists what only Mason can clear.
 *
 * `needsYouFrom` is the pure projection the Verse fleet-live strip serves
 * (`buildFleetLiveSnapshot` in core/verse/fleet-live-api.ts): repo holds
 * (`fleet/quarantine.ts` `listRepoHolds`) folded with the authority ledger's
 * landing/revert/PR rows into `NeedsYouItem`s — owner-hold and quarantine
 * holds, reverts landed in the last 24 h, and open owner-lane PRs. It moved
 * here unchanged so the unified comms inbox can serve the SAME items from the
 * same stores through the same fold — the surfaces can never disagree about
 * what the fleet is waiting on.
 *
 * `FLEET_NEEDS_YOU_LEDGER_KINDS` / `FLEET_NEEDS_YOU_LEDGER_WINDOW_MS` are the
 * ledger read the fold needs: every `row.kind` `needsYouFrom` branches on,
 * over the same 30-day window the fleet-live snapshot reads (an owner-lane
 * PR opened before the window is outside what either surface can prove —
 * the strip's own bound, kept identical on purpose).
 */
import type { NeedsYouItem } from '../verse/workbench-types.js';
import type { LedgerEntry, LedgerReadOptions } from '../authority/types.js';
import { VERSE_FLEET_LIVE_PATH, type RepoHold, type RepoHoldKind } from './fleet-types.js';
import { scrubSecrets } from '../util/scrub.js';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** Reverts list as needs-you items for one day after landing (the strip's bound). */
const REVERT_NEEDS_YOU_MS = DAY_MS;

/**
 * The authority-ledger kinds `needsYouFrom` reads — `pr:opened`/`pr:closed`
 * bound the open owner-lane PR set, `merge:landed`/`revert:landed` close it
 * and feed the revert items, `post-merge:result` supplies the red verdict
 * behind a revert. The fleet-live snapshot reads a wider set for its funnel
 * and repo table; this is the needs-you subset, exported so every consumer
 * reads exactly what the fold consumes.
 */
export const FLEET_NEEDS_YOU_LEDGER_KINDS: NonNullable<LedgerReadOptions['kinds']> = [
  'pr:opened',
  'pr:closed',
  'merge:landed',
  'revert:landed',
  'post-merge:result',
];

/** The ledger window the fold is proven over — the fleet-live snapshot's own 30 days. */
export const FLEET_NEEDS_YOU_LEDGER_WINDOW_MS = 30 * DAY_MS;

function clip(text: string, max: number): string {
  const clean = scrubSecrets(text).replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function msOf(at: string | null | undefined): number {
  if (!at) return Number.NaN;
  return Date.parse(at);
}

function prUrl(repo: string, number: number): string {
  return `https://github.com/${repo}/pull/${number}`;
}

function resumeAction(repo: string, kind: RepoHoldKind, label: string, body: string): NeedsYouItem['actions'][number] {
  return {
    kind: 'resume',
    label,
    request: { method: 'POST', path: VERSE_FLEET_LIVE_PATH, body: { action: 'resume-repo', repo, kind } },
    confirm: { title: `Resume ${repo}?`, body, confirmLabel: 'Resume' },
    destructive: false,
  };
}

/** Pure: the fleet's Needs-you items from holds and ledger rows. */
export function needsYouFrom(holds: readonly RepoHold[], rows: readonly LedgerEntry[], nowMs: number): NeedsYouItem[] {
  const items: NeedsYouItem[] = [];
  const subject = (repo: string, pr: number | null = null): NeedsYouItem['subject'] => ({
    repo,
    pr,
    seatId: null,
    sessionId: null,
    engine: null,
  });
  for (const hold of holds) {
    if (hold.kind === 'owner-hold') {
      items.push({
        id: `fleet:owner-hold:${hold.repo}`,
        source: 'fleet',
        kind: 'owner-hold',
        severity: 'high',
        title: clip(`${hold.repo} is on owner-hold — the fleet will not touch it until you resume it`, 120),
        detail: clip(hold.reason, 400),
        since: hold.since,
        expiresAt: hold.until,
        subject: subject(hold.repo),
        target: { kind: 'section', section: 'fleet', anchor: `repo:${hold.repo}` },
        actions: [resumeAction(hold.repo, 'owner-hold', 'Resume repo',
          'Clears the owner-hold. The fleet may produce and merge there again, within the grant.')],
      });
    } else if (hold.kind === 'quarantine') {
      items.push({
        id: `fleet:quarantine:${hold.repo}`,
        source: 'fleet',
        kind: 'quarantine',
        severity: 'warn',
        title: clip(`${hold.repo} is quarantined after a red post-merge check${hold.until ? ` (until ${new Date(msOf(hold.until)).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })})` : ''}`, 120),
        detail: clip(hold.reason, 400),
        since: hold.since,
        expiresAt: hold.until,
        subject: subject(hold.repo),
        target: { kind: 'section', section: 'fleet', anchor: `repo:${hold.repo}` },
        actions: [resumeAction(hold.repo, 'quarantine', 'Resume early',
          'Ends the quarantine now instead of at its expiry. Do this only if you know the red check is fixed.')],
      });
    }
  }
  // Reverts in the last 24 h, with the verdict that caused them when known.
  const resultByLanding = new Map<string, string>();
  for (const row of rows) {
    if (row.kind === 'post-merge:result' && row.data.verdict === 'red') resultByLanding.set(row.data.landingId, row.data.detail);
  }
  for (const row of rows) {
    if (row.kind !== 'revert:landed') continue;
    const r = row.data;
    const at = msOf(r.landedAt);
    if (!(nowMs - at <= REVERT_NEEDS_YOU_MS)) continue;
    const why = r.revertsLandingId ? resultByLanding.get(r.revertsLandingId) ?? null : null;
    items.push({
      id: `fleet:revert:${r.id}`,
      source: 'fleet',
      kind: 'revert',
      severity: 'warn',
      title: clip(`A fleet merge on ${r.repo} was reverted (revert PR #${r.prNumber})`, 120),
      detail: why ? clip(why, 400) : null,
      since: r.landedAt,
      expiresAt: iso(at + REVERT_NEEDS_YOU_MS),
      subject: subject(r.repo, r.prNumber),
      target: { kind: 'url', url: prUrl(r.repo, r.prNumber) },
      actions: [],
    });
  }
  // Open owner-lane PRs.
  const open = new Map<string, { repo: string; number: number; at: string; ownerLane: boolean }>();
  for (const row of rows) {
    if (row.kind === 'pr:opened' && row.data.kind === 'change') {
      open.set(`${row.data.repo.toLowerCase()}#${row.data.number}`, { repo: row.data.repo, number: row.data.number, at: row.data.at, ownerLane: row.data.ownerLane });
    } else if (row.kind === 'pr:closed') {
      open.delete(`${row.data.repo.toLowerCase()}#${row.data.number}`);
    } else if (row.kind === 'merge:landed' || row.kind === 'revert:landed') {
      open.delete(`${row.data.repo.toLowerCase()}#${row.data.prNumber}`);
    }
  }
  for (const pr of open.values()) {
    if (!pr.ownerLane) continue;
    items.push({
      id: `fleet:owner-lane-pr:${pr.repo}#${pr.number}`,
      source: 'fleet',
      kind: 'owner-lane-pr',
      severity: 'info',
      title: clip(`Owner-lane PR #${pr.number} on ${pr.repo} waits for your review`, 120),
      detail: 'It touches a protected path, so the fleet will never merge it — only you can.',
      since: pr.at,
      expiresAt: null,
      subject: subject(pr.repo, pr.number),
      target: { kind: 'url', url: prUrl(pr.repo, pr.number) },
      actions: [],
    });
  }
  const rank = { high: 0, warn: 1, info: 2 } as const;
  return items.sort((a, b) => rank[a.severity] - rank[b.severity] || msOf(b.since) - msOf(a.since));
}
