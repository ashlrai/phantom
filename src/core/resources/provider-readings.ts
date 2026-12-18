/**
 * Extra readings for the provider-grouped Resources rows, taken from readers
 * the app already runs (never a new probe, never a credential read):
 *
 *   Codex CLI   - the personal session reader (`collectCodexSessionUsages`, the
 *                 same call /api/verse/fleet/runs makes for `codexPersonal`;
 *                 it reads only session rollout files, never auth), and the
 *                 resource-live sidecar's verified `codex-personal` readings.
 *   Claude Max  - metrics/claude-quota.json through `usableClaudeWeekly`, the
 *                 resource-live `claude-weekly` reading, and the account
 *                 collector's routing/capacity.json seat through `capacitySource`.
 *   Burn        - state/resource-live-history.json through `summarizeHistory`,
 *                 the same measured burn the drawer's lane cards use.
 *   Dot         - the iMessage teammate log (`readTeammateLatency`, newest text
 *                 from Dot) and the ack journal (`readImessageAckEvidence`, newest
 *                 reply). Timestamps only; message text never leaves the reader.
 *
 * WHY. pool-usage.json had no verified Codex reading ("reader-1 ... known=False")
 * while these readers did, so the provider row said "Awaiting first reading"
 * next to a live number under the evidence disclosure. Every reader here is
 * file-only, bounded and never throws; a failure drops that one candidate.
 * The CLI probes that WRITE these files (codex app-server, `claude` usage) are
 * deliberately not called from here.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { LaneHistory, ResourceHistoryPoint } from '../usage/resource-live/types.js';

/** One verified usage window from an existing reader. */
export interface WindowReading {
  usedPercent: number;
  resetsAt: string | null;
  observedAt: string;
  /** When this reading stops being current, from its source's own rule. */
  staleAfter: string;
  /** Human words for the tooltip ("Codex session logs"), never a path with a home directory. */
  source: string;
  window: 'weekly' | '5h';
}

export interface DotCommsEvidence {
  /** Newest text from Dot in the teammate log. */
  lastInboundAt: string | null;
  /** Newest reply acknowledged on the iMessage channel. */
  lastReplyAt: string | null;
}

/**
 * A measured burn for one resource-live allowance, from its recorded history
 * (`summarizeHistory`: at least fifteen minutes of contiguous readings within
 * six hours, in one reset window). Percent of the allowance per hour.
 */
export interface BurnReading {
  allowance: string;
  pctPerHour: number;
  /** The reset window the burn was measured in: the newest history point's reset_at. */
  resetsAt: string | null;
  /** The first and last readings the rate spans. */
  from: string;
  to: string;
}

export interface ProviderReadings {
  codex: WindowReading[];
  claude: WindowReading[];
  dot: DotCommsEvidence | null;
  /** Measured burn per allowance id; absent or empty = no measured burn (older callers, pure builds). */
  burn?: Readonly<Record<string, BurnReading>>;
}

export const EMPTY_PROVIDER_READINGS: ProviderReadings = { codex: [], claude: [], dot: null, burn: {} };

/** Allowances whose history can pace a provider row (provider-resources.ts maps rows onto these ids). */
export const BURN_ALLOWANCES = ['codex-personal', 'claude-weekly', 'devin', 'glm-lite', 'grok-bot', 'openai-api'] as const;
/** A burn whose newest reading is older than this describes another moment: the sensor rows' one-hour bound. */
export const BURN_FRESH_MS = 60 * 60_000;

/** A session-log reading stays current this long; the reading is the provider's own header at that instant. */
const SESSION_READING_FRESH_MS = 30 * 60_000;
/** claude-quota.json is refreshed by the fleet's quota pass; past this the row shows the number as stale. */
const CLAUDE_QUOTA_FRESH_MS = 30 * 60_000;
/** Matches the web DotResource card: Dot is live while its newest message or reply is this recent. */
export const DOT_LIVE_WINDOW_MS = 60 * 60_000;
/** Readers below re-run at most this often per runs directory (the sidebar polls every minute). */
const MEMO_MS = 20_000;

const finiteIso = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};
const pct = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(100, value) : null;
const plus = (at: string, ms: number): string => new Date(Date.parse(at) + ms).toISOString();

async function attempt<T>(read: () => T | Promise<T>, fallback: T): Promise<T> {
  try { return await read(); } catch { return fallback; }
}

/* ── Codex ─────────────────────────────────────────────────────────────── */

/** The personal Codex account's newest weekly and 5-hour windows from its session logs. */
export async function readCodexSessionWindows(nowMs: number, home = homedir()): Promise<WindowReading[]> {
  const { collectCodexSessionUsages, buildCodexResourceReport } = await import('../fleet/codex-session-usage.js');
  const usages = collectCodexSessionUsages({ env: { CODEX_HOME: process.env['CODEX_HOME'], CODEX_HOME_ALT: join(home, '.codex-2') }, homeDir: home });
  const report = buildCodexResourceReport(usages.map(usage => ({ ...usage, accountId: 'codex-personal', slot: 'secondary' as const })), [], nowMs);
  const out: WindowReading[] = [];
  for (const account of report.resources) {
    const observedAt = finiteIso(account.observedAt);
    if (account.state !== 'current' || !observedAt || Date.parse(observedAt) > nowMs) continue;
    for (const window of [account.weekly, account.session]) {
      const used = pct(window?.usedPct);
      if (!window || used === null) continue;
      out.push({ usedPercent: used, resetsAt: finiteIso(window.resetsAt), observedAt, staleAfter: plus(observedAt, SESSION_READING_FRESH_MS),
        source: 'Codex session logs (personal account)', window: window.kind === 'weekly' ? 'weekly' : '5h' });
    }
  }
  return out;
}

/* ── resource-live sidecar (verified readings only) ────────────────────── */

const RESOURCE_LIVE_IDS: Record<string, { provider: 'codex' | 'claude'; window: WindowReading['window'] }> = {
  'codex-personal': { provider: 'codex', window: 'weekly' },
  'codex-personal-5h': { provider: 'codex', window: '5h' },
  'claude-weekly': { provider: 'claude', window: 'weekly' },
};

export async function readResourceLiveWindows(runsDir: string): Promise<{ codex: WindowReading[]; claude: WindowReading[] }> {
  const [{ parseResourceLiveSidecar, readResourceLiveFile, usable }, { RESOURCE_LIVE_STALE_MS }] = await Promise.all([
    import('../usage/resource-live/store.js'), import('../usage/resource-live/types.js'),
  ]);
  const sidecar = parseResourceLiveSidecar(await readResourceLiveFile(runsDir));
  const out = { codex: [] as WindowReading[], claude: [] as WindowReading[] };
  for (const row of sidecar.readings) {
    const meta = RESOURCE_LIVE_IDS[row.id];
    if (!meta || !usable(row) || row.used === null || row.limit === null || row.limit <= 0) continue;
    const observedAt = finiteIso(row.observed_at);
    if (!observedAt) continue;
    const bound = Date.parse(observedAt) + RESOURCE_LIVE_STALE_MS;
    const stated = row.stale_after ? Date.parse(row.stale_after) : Infinity;
    out[meta.provider].push({ usedPercent: Math.min(100, Math.max(0, row.used / row.limit * 100)), resetsAt: finiteIso(row.reset_at), observedAt,
      staleAfter: new Date(Math.min(bound, Number.isFinite(stated) ? stated : bound)).toISOString(),
      source: 'state/resource-live.json (verified reading)', window: meta.window });
  }
  return out;
}

/* ── Claude ────────────────────────────────────────────────────────────── */

export async function readClaudeQuotaWindow(runsDir: string, nowMs: number): Promise<WindowReading[]> {
  const { readClaudeQuotaReading, usableClaudeWeekly } = await import('../fleet/claude-quota-reading.js');
  const usable = usableClaudeWeekly(await readClaudeQuotaReading(runsDir), nowMs);
  const used = pct(usable?.weekly.usedPct);
  const observedAt = finiteIso(usable?.observedAt);
  if (!usable || used === null || !observedAt) return [];
  return [{ usedPercent: used, resetsAt: finiteIso(usable.weekly.resetAt), observedAt, staleAfter: plus(observedAt, CLAUDE_QUOTA_FRESH_MS),
    source: 'metrics/claude-quota.json (Claude account usage)', window: 'weekly' }];
}

/** The account collector's persisted seat reading (routing/capacity.json); the collector itself is never started here. */
export async function readClaudeCapacityWindow(nowMs: number, read?: () => import('../routing/budget-store.js').CapacitySnapshot | null): Promise<WindowReading[]> {
  const { capacitySource } = await import('../usage/resource-live/capacity-source.js');
  const result = await (read ? capacitySource('claude-weekly', {}, read) : capacitySource('claude-weekly')).read(nowMs);
  const reading = result && 'observed_at' in result ? result : null;
  const observedAt = finiteIso(reading?.observed_at);
  const used = pct(reading?.used);
  const staleAfter = finiteIso(reading?.stale_after);
  if (!reading || !observedAt || used === null || !staleAfter) return [];
  return [{ usedPercent: used, resetsAt: finiteIso(reading.reset_at), observedAt, staleAfter, source: 'routing/capacity.json (account seat)', window: 'weekly' }];
}

/* ── Dot ───────────────────────────────────────────────────────────────── */

export async function readDotComms(runsDir: string, nowMs: number): Promise<DotCommsEvidence | null> {
  const [{ readTeammateLatency }, { readImessageAckEvidence }] = await Promise.all([
    import('../comms/teammate-reply-latency.js'), import('../comms/imessage-ack-evidence.js'),
  ]);
  const teammate = readTeammateLatency({ runsDir, now: () => nowMs });
  const acks = await attempt(() => readImessageAckEvidence(64, runsDir), null);
  const lastInboundAt = teammate.sourceState === 'healthy' ? finiteIso(teammate.latestTextAt) : null;
  const replies = (acks?.sourceState === 'ok' ? acks.rows : []).map(row => finiteIso(row.timestamp)).filter((at): at is string => at !== null).sort();
  const lastReplyAt = replies.at(-1) ?? null;
  return lastInboundAt === null && lastReplyAt === null ? null : { lastInboundAt, lastReplyAt };
}

/* ── measured burn (resource-live history) ─────────────────────────────── */

/**
 * Measured burn per allowance from state/resource-live-history.json. Only a
 * burn whose newest reading is under an hour old and whose limit is known is
 * kept; anything else is absent, so the row says its pace is unknown.
 */
export async function readResourceBurn(runsDir: string, nowMs: number): Promise<Record<string, BurnReading>> {
  const [{ parseResourceHistory, readResourceHistoryFile }, { summarizeHistory }] = await Promise.all([
    import('../usage/resource-live/store.js'), import('../usage/resource-live/history.js'),
  ]);
  return burnFromHistory(parseResourceHistory(await readResourceHistoryFile(runsDir), nowMs).allowances, nowMs, summarizeHistory);
}

/** Pure half of readResourceBurn (exported for tests). */
export function burnFromHistory(
  allowances: Readonly<Record<string, readonly ResourceHistoryPoint[] | undefined>>,
  nowMs: number,
  summarize: (points: readonly ResourceHistoryPoint[], nowMs: number) => LaneHistory,
): Record<string, BurnReading> {
  const out: Record<string, BurnReading> = {};
  for (const id of BURN_ALLOWANCES) {
    const points = allowances[id];
    const latest = points?.at(-1);
    if (!points?.length || !latest || !(latest.limit > 0)) continue;
    const { burn, resetAt } = summarize(points, nowMs);
    const to = burn ? Date.parse(burn.to) : NaN;
    if (!burn || !Number.isFinite(burn.perHour) || burn.perHour < 0 || !Number.isFinite(to) || to > nowMs + 60_000 || nowMs - to > BURN_FRESH_MS) continue;
    const from = finiteIso(burn.from);
    const last = finiteIso(burn.to);
    if (!from || !last) continue;
    out[id] = { allowance: id, pctPerHour: burn.perHour / latest.limit * 100, resetsAt: finiteIso(resetAt), from, to: last };
  }
  return out;
}

/* ── all together ──────────────────────────────────────────────────────── */

export interface ProviderReadingDeps {
  codexSessions?: (nowMs: number) => Promise<WindowReading[]>;
  resourceLive?: (runsDir: string) => Promise<{ codex: WindowReading[]; claude: WindowReading[] }>;
  claudeQuota?: (runsDir: string, nowMs: number) => Promise<WindowReading[]>;
  claudeCapacity?: (nowMs: number) => Promise<WindowReading[]>;
  dot?: (runsDir: string, nowMs: number) => Promise<DotCommsEvidence | null>;
  burn?: (runsDir: string, nowMs: number) => Promise<Record<string, BurnReading>>;
}

/** Every reader in parallel; each failure only drops its own candidates. */
export async function readProviderReadings(runsDir: string, nowMs: number, deps: ProviderReadingDeps = {}): Promise<ProviderReadings> {
  const [codexSessions, live, claudeQuota, claudeCapacity, dot, burn] = await Promise.all([
    attempt(() => (deps.codexSessions ?? readCodexSessionWindows)(nowMs), []),
    attempt(() => (deps.resourceLive ?? readResourceLiveWindows)(runsDir), { codex: [], claude: [] }),
    attempt(() => (deps.claudeQuota ?? readClaudeQuotaWindow)(runsDir, nowMs), []),
    attempt(() => (deps.claudeCapacity ?? readClaudeCapacityWindow)(nowMs), []),
    attempt(() => (deps.dot ?? readDotComms)(runsDir, nowMs), null),
    attempt(() => (deps.burn ?? readResourceBurn)(runsDir, nowMs), {}),
  ]);
  return { codex: [...codexSessions, ...live.codex], claude: [...claudeQuota, ...live.claude, ...claudeCapacity], dot, burn };
}

const memo = new Map<string, { at: number; value: Promise<ProviderReadings> }>();

/** readProviderReadings, shared for MEMO_MS per runs directory so a busy sidebar never re-tails the logs per request. */
export function readProviderReadingsShared(runsDir: string, nowMs: number): Promise<ProviderReadings> {
  const hit = memo.get(runsDir);
  if (hit && nowMs >= hit.at && nowMs - hit.at < MEMO_MS) return hit.value;
  const value = readProviderReadings(runsDir, nowMs);
  memo.set(runsDir, { at: nowMs, value });
  if (memo.size > 8) memo.delete(memo.keys().next().value!);
  return value;
}
