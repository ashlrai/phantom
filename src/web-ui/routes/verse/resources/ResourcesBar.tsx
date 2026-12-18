/**
 * routes/verse/resources/ResourcesBar.tsx — the always-on resource bar in the
 * rail foot (3.11.1).
 *
 * One row per resource the operator runs on — each paid account (provider
 * mark + the shared WindowBar showing how much of its binding window is USED,
 * with the reserve and the time gone where they are known), the local
 * models (a readiness dot: they are not metered), and recorded credit grants. Supporting session logs, estimates and
 * tracked budgets are available under their own disclosure. Hover (or keyboard focus) shows the detail: every
 * window with its reset, the reserve kept for Mason, the account's state.
 * Native and credit rows open the Resources drawer; saved Bot profiles open
 * Proactive agents and report no inferred allowance. The whole bar can be switched
 * off ("Hide resource bar" in ⌘K or the drawer), which brings back the rail's
 * single capacity ring.
 *
 * Loaded with the Resources chrome chunk, never on the chat first-paint path.
 * It reads the same app-wide seat + health caches the rail already keeps warm
 * plus the budget view (useCapacityData, as the drawer does) and the
 * drawer's cloud read, so it adds no poll of its own for accounts.
 */
import { codexCreditsAvailable } from '../../../../core/resources/codex-credits.js';
import { estimatedCreditValue, formatNativeCreditUnits, nativeCreditBalanceTitle } from './codex-credit-value.js';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { WindowBar } from '../../../components/primitives/WindowBar.js';
import { elapsedWords, leadWords, windowPace } from '../fleet-usage/window-pace-model.js';
import { railBar, railMetered, type RailBar, type RailLevel } from './rail-bar.js';
import { formatMetric } from '../../../components/charts/format-metric.js';
import { BrandMark } from '../../../components/primitives/BrandMark.js';
import { IconChevronDown, IconChevronUp } from '../../../components/primitives/icons.js';
import { Tooltip } from '../../../components/primitives/Tooltip.js';
import { getQuerySnapshot, subscribeQuery } from '../../../data/cache.js';
import { useQuery, useRefetch } from '../../../data/hooks.js';
import { usedPercentText } from '../percent-text.js';
import { historicalLeftPercent } from './resource-usage-history.js';
import { useCapacityClock, useCapacityData } from '../usage/CapacityStrip.js';
import { useDocumentVisible, usePollWhileVisible, useSectionVisible } from '../shell/section-visibility.js';
import { personalReader } from '../usage/codex-burn-queries.js';
import { pacePerHour, readings, recordReading } from '../usage/codex-burn-model.js';
import { personalRunwayText } from './personal-runway-text.js';
import { personalSessionCurrent, personalSessionExpiresAt } from './personal-session-freshness.js';
import { opsRunsQuery } from '../ops/ops-runs-queries.js';
import { personalLaneFacts } from './personal-lane-facts.js';
import { formatResetInstant } from '../seat-subscription.js';
import { bindingLeftPercent } from '../usage/binding-left.js';
import { buildCapacityRows, type AccountStatus, type CapacityRow } from '../usage/capacity-strip-model.js';
import { formatUsd, localObservationAge } from './resources-model.js';
import { observeQuery } from '../fleet-observe/observe-queries.js';
import { cloudCreditsQuery } from './resources-queries.js';
import { applySensorHeadroom } from './sensor-headroom.js';
import { creditPoolsQuery } from './credit-pools-query.js';
import { apiGrantDisplay } from './credit-pool-model.js';
import { devinConsumptionEvidence, devinUsageEvidence, formatAcu } from '../devin/devin-model.js';
import { DEVIN_POLL_MS, devinQuery } from '../devin/devin-queries.js';
import { closeResources, openResources, setResourcesCompact, useResourcesUi } from './resources-store.js';
import { WorldLaneRows } from './WorldLaneRows.js';
import { ProviderResourceRows } from './ProviderResourceRows.js';
import { NodeProfileRows } from './NodeProfileRows.js';
import { ModelPoolRows } from './ModelPoolRows.js';
import { moveResource, orderedResources, useResourceOrder } from './resource-order.js';
import { proactiveProfilesQuery } from '../proactive/proactive-queries.js';
import { setVerseSection } from '../verse-ui-store.js';
import styles from './ResourcesBar.module.css';
import type { ProviderResourceDescriptor } from '../../../../core/resources/provider-aggregation-types.js';
import { readingAge } from './reading-age.js';
import { projectResourceDisplay, type ResourceDisplayView } from './resource-display-model.js';
import { LazyProviderResourceGroups } from './useResourceDisplayClock.js';
import { firstReadSession, markFirstReadAttempted, shouldAutoCheck } from './first-read.js';
import { refreshAccountReading } from '../useSeatsRefresh.js';
import { commandShortcut } from '../shell/command-keys.js';

type Level = RailLevel;

// Match the Codex seat's binding-window thresholds for a measured percentage.
function personalLevel(left: number | null): Level {
  return left === null ? 'unknown' : left === 0 ? 'out' : left < 20 ? 'low' : 'ok';
}

export interface BarRow {
  key: string;
  engine: 'claude' | 'codex' | 'grok' | 'local' | 'devin';
  name: string;
  /** 0–100 left in the binding window; null when there is no reading. */
  leftPercent: number | null;
  level: Level;
  /** Subscription usage or qualified organization consumption; never a credit balance. */
  value: string;
  /** Independent Codex credit reading, including unknown/unconfirmed states. */
  creditLabel?: string;
  creditHeld?: boolean;
  /** Raw provider reading retained here; display metadata formats it at render. */
  exactCreditBalance?: string;
  display?: ResourceDisplayView;
  /** The binding window's reserve and time gone, only from a current reading; absent = neither is known. */
  window?: { kept: number | null; elapsed: number | null; pace: string | null };
  /** Exact future deadline of the binding window, only with current quota evidence. */
  currentReset?: { at: string; windowLabel: string; text: string };
  /** Spoken + hover summary. */
  summary: string;
  detail: string[];
}

const LEVEL_OF_STATUS: Readonly<Record<AccountStatus['kind'], Level>> = {
  usable: 'ok',
  low: 'low',
  spent: 'out',
  'signed-out': 'out',
  unavailable: 'unknown',
  checking: 'unknown',
  'not-checked': 'unknown',
};

/**
 * The app session's first-read queue: each never-read seat gets one bounded
 * usage check, fired one at a time with no retries. Module scope, like the
 * attempted set itself — a remounted bar joins the same sequence instead of
 * starting a second one beside it.
 */
const firstReadQueue: { ids: string[]; running: boolean } = { ids: [], running: false };

async function drainFirstReadQueue(): Promise<void> {
  if (firstReadQueue.running) return;
  firstReadQueue.running = true;
  try {
    for (let id = firstReadQueue.ids.shift(); id !== undefined; id = firstReadQueue.ids.shift()) {
      try {
        // The same bounded request "Check again" sends. A thrown check — no
        // mutation token held, a refused or interrupted read — leaves the row
        // showing its own reason; nothing here retries in a loop.
        await refreshAccountReading(id);
      } catch { /* one bounded attempt per seat per session */ }
    }
  } finally {
    firstReadQueue.running = false;
  }
}

/** Pure: capacity rows → bar rows (exported for tests). */
export function barRows(rows: readonly CapacityRow[], opts: { healthRead: boolean; now: number; maxAgeMs?: number; localReadFailed?: boolean; pendingSeatIds?: readonly string[]; devinConsumption?: unknown }): BarRow[] {
  const out: BarRow[] = [];
  for (const row of rows) {
    const surfaceLabel = row.engine === 'grok' && row.label !== 'Grok Build' ? ' · Grok Build' : '';
    if (row.engine === 'devin' && row.seatId === 'devin') {
      const consumption = devinConsumptionEvidence(opts.devinConsumption, opts.now);
      out.push({ key: row.seatId, engine: 'devin', name: row.label, leftPercent: null, level: 'unknown',
        value: consumption?.value ?? 'consumption not reported',
        summary: `${row.label}: ${consumption?.value ?? 'consumption not reported'} · remaining quota unknown`,
        detail: consumption?.lines ?? ['Organization consumption is not reported by this server. Balance, subscription limits and resets are unknown.'] });
      continue;
    }
    if (row.kind === 'local') {
      out.push({
        key: 'local',
        engine: 'local',
        name: row.localCount > 1 ? `Local models (${formatMetric(row.localCount)})` : 'Local model',
        leftPercent: null,
        // An unread runtime is not "ready": the readiness dot must say what the
        // hover summary does ("readiness not reported"), as Command's strip does.
        level: opts.localReadFailed ? 'unknown' : row.cls === 'blocked' ? 'out' : row.cls === 'unread' ? 'unknown' : 'idle',
        value: row.cls === 'unread' ? 'not reported' : `${opts.localReadFailed ? 'last ' : ''}${row.cls === 'blocked' ? 'offline' : 'ready'}`,
        summary: `${row.label}: ${opts.localReadFailed ? 'Last readiness · latest refresh failed' : row.summary}`,
        detail: ['No metered usage — runs on this Mac.', `Readiness observation · ${localObservationAge(row.checkedAt, opts.now)}`, ...(opts.localReadFailed ? ['Retained readiness; current availability is unconfirmed.'] : []), ...row.notes],
      });
      continue;
    }
    const display = projectResourceDisplay(row, { nowMs: opts.now, healthRead: opts.healthRead, maxAgeMs: opts.maxAgeMs });
    const status = display.status;
    // Quota history does not determine freshness of the independent credit read.
    const currentCredits = display.credit.current;
    const creditValue = currentCredits && (row.creditState === 'none' || row.credits !== null) ? estimatedCreditValue(row.creditBalance, row.plan) : null;
    const priorCredit = row.engine === 'codex' && !row.signedOut &&
      (!currentCredits || row.creditState === 'unknown') ? row.historicalCredits : null;
    const priorValue = priorCredit ? estimatedCreditValue(priorCredit.reading.balance, priorCredit.planType) : null;
    let priorLabel: string | null = null;
    if (priorCredit) {
      const formattedBalance = formatNativeCreditUnits(priorCredit.reading.balance);
      const units = priorCredit.reading.unlimited ? 'unlimited'
        : formattedBalance === null ? 'reported' : `${formattedBalance} units`;
      priorLabel = codexCreditsAvailable(priorCredit.reading)
        ? `Credits ${priorValue === null ? units : `≈${priorValue}`} · last` : 'No credits reported · last';
    }
    const unknownCreditReason = !display.credit.observedAt ? 'Credits: no reading yet'
      : row.creditState === 'unknown' ? 'Credits: not reported by this plan'
      : `Credits: last ${readingAge(display.credit.observedAt, opts.now)}`;
    const creditLabel = row.engine !== 'codex' ? undefined : priorLabel !== null ? priorLabel : !currentCredits ? unknownCreditReason
      : row.credits !== null ? creditValue === null ? row.credits : `Credits ≈${creditValue}`
      : row.creditState === 'none' ? 'No credits reported' : 'Credits not reported';
    const creditHeld = row.engine === 'codex' && currentCredits && row.creditSpendControlReached === true;
    const creditSummary = creditLabel ? ` · ${creditLabel}${creditHeld ? ' · credit spending held' : ''}` : '';
    const exactBalance = priorCredit ? priorCredit.reading.balance : (currentCredits ? row.creditBalance : null);
    const exactCreditBalance = formatNativeCreditUnits(exactBalance) === null ? undefined : exactBalance ?? undefined;
    const creditDetail: string[] = priorCredit ? [`Credits recorded ${new Date(priorCredit.observedAt).toLocaleString()}`,
      'Prior credit reading; current balance and availability are unconfirmed.'] : [];
    if (row.engine === 'codex' && !currentCredits && !priorCredit) creditDetail.push(`${unknownCreditReason}. Current credit balance is unknown.`);
    if (row.credits !== null && currentCredits) creditDetail.push(row.credits, 'Credit units are independent of subscription usage; autonomous credit spending is not admitted.');
    if (row.engine === 'codex' && currentCredits && row.creditState === 'none') creditDetail.push('Native provider reports no available credits.');
    if (priorValue !== null) creditDetail.push(`Prior estimated credit value ${priorValue} · personal-plan $0.04/credit reference; not attributed spend.`);
    if (creditValue !== null) creditDetail.push(`Estimated credit value ${creditValue} · personal-plan $0.04/credit reference; not attributed spend.`);
    const history = row.windows.length === 0 && !row.signedOut ? row.historicalUsage : null;
    if (history) {
      const recordedLeft = historicalLeftPercent(history);
      const historicalUsed = history.windows.reduce<number | null>((most, window) => window.usedPercent === null
        ? most : Math.max(most ?? 0, window.usedPercent), null);
      // Cached limit flags may carry a sentinel 100, which is not a measured percent.
      const historicalValue = history.windows.some(window => window.limitReached) ? 'limit was reached · last'
        : historicalUsed === null ? 'last reading' : `${usedPercentText(historicalUsed)} used · last`;
      out.push({ key: row.seatId, engine: row.engine, name: row.label, leftPercent: recordedLeft, level: 'unknown',
        value: row.engine === 'codex' ? historicalValue : recordedLeft === null ? 'last reading' : `${usedPercentText(recordedLeft)} left · last`,
        ...(creditLabel === undefined ? {} : { creditLabel, creditHeld }),
        ...(exactCreditBalance === undefined ? {} : { exactCreditBalance }),
        summary: `${row.label}${surfaceLabel}: last known usage · current usage unconfirmed${creditSummary}`,
        detail: [`Recorded ${new Date(history.observedAt).toLocaleString()}`, 'Historical reading; current availability and resets are unconfirmed.',
          ...(row.engine === 'grok' ? ['Grok Build · native CLI; on The X Subscription, Grok Bot, Grok Build and the Grok apps draw from the same weekly usage pool.'] : []),
          ...history.windows.map(window => `${window.id}: ${window.limitReached ? 'limit was flagged' : window.usedPercent === null ? 'usage unknown' : `${usedPercentText(window.usedPercent)} used`}${window.resetsAt ? ` · recorded reset ${new Date(window.resetsAt).toLocaleString()}` : ''}`), ...creditDetail],
      });
      continue;
    }
    const left = bindingLeftPercent(row);
    // Match binding-left's selected window, but a limit flag is not a measured
    // percentage: keep its reported percent (if any) separate from blocked access.
    const measured = row.windows.filter(window => window.usedPercent !== null || window.limitReached);
    const binding = measured.find(window => window.binding) ?? (measured.length === 0 ? null
      : measured.reduce((a, b) => (b.usedPercent ?? 100) > (a.usedPercent ?? 100) ? b : a));
    const resetAt = display.usage.current ? binding?.resetsAt : null;
    const resetMs = resetAt ? Date.parse(resetAt) : NaN;
    const resetText = resetAt && resetMs > opts.now && new Date(resetMs).toISOString() === resetAt
      ? formatResetInstant(resetAt, opts.now) : null;
    const currentReset = resetAt && binding && resetText ? { at: resetAt, windowLabel: binding.label, text: resetText } : null;
    const subscriptionUsed = binding?.usedPercent;
    const subscriptionValue = subscriptionUsed !== null && subscriptionUsed !== undefined
      ? `${usedPercentText(subscriptionUsed)} used${binding?.limitReached && subscriptionUsed < 100 ? ' · limit reached' : ''}`
      : binding?.limitReached ? 'limit reached' : null;
    // Credit availability/holds do not change the subscription bar's state.
    const level = row.kind === 'subscription' && !display.usage.current && !row.signedOut ? 'unknown' : row.engine === 'codex' && !row.lastReading && !row.signedOut
      ? left === null ? 'unknown' : left === 0 ? 'out' : left < 20 ? 'low' : 'ok' : LEVEL_OF_STATUS[status.kind] ?? 'unknown';
    const value = !display.usage.current && subscriptionValue !== null && !row.signedOut ? `${subscriptionValue} · last` : row.engine === 'codex' && subscriptionValue !== null && !row.signedOut
      ? `${subscriptionValue}${row.lastReading || row.quotaCurrent === false ? ' · last' : ''}`
      : level === 'out' ? (status.kind === 'spent' ? 'spent' : status.label.toLowerCase())
      : left === null ? (opts.pendingSeatIds?.includes(row.seatId) ? 'reading…' : status.kind === 'unavailable' ? 'unavailable' : 'no usage') : `${usedPercentText(left)} left${!display.usage.current ? ' · last' : ''}`;
    const detail = row.windows.map((w) => {
      const used = w.limitReached ? 'limit reached' : w.usedPercent === null ? 'no reading' : `${usedPercentText(w.usedPercent)} used`;
      // The accounts model already words it "resets Fri 2:25 PM"; don't say it twice.
      const reset = w.resetText ? w.resetText.replace(/^resets\s+/i, '') : '';
      return `${w.label.charAt(0).toUpperCase()}${w.label.slice(1)}: ${used}${reset ? ` · ${!display.usage.current ? 'recorded reset' : 'resets'} ${reset}` : ''}`;
    });
    detail.push(...creditDetail);
    if (row.engine === 'grok') detail.push('Grok Build · native CLI; on The X Subscription, Grok Bot, Grok Build and the Grok apps draw from the same weekly usage pool.');
    if (row.windows.length === 0) detail.push('Usage is not reported by this resource.');
    if (row.lastReading) detail.push('Last known usage · latest check failed.');
    if (row.reserve) detail.push(row.reserve.label);
    // Time gone is read only against a current reading: a retained one may describe an earlier window.
    const pace = binding && display.usage.current ? windowPace({ usedPercent: binding.usedPercent, resetsAt: binding.resetsAt, limitReached: binding.limitReached, measured: binding.usedPercent !== null, period: binding.period }, opts.now) : null;
    const paceText = pace ? [elapsedWords(pace), leadWords(pace)].filter(Boolean).join(' · ') : null;
    if (paceText) detail.push(`${binding!.label.charAt(0).toUpperCase()}${binding!.label.slice(1)}: ${paceText}`);
    const kept = binding?.binding && row.reserve?.percent ? row.reserve.percent : null;
    if (row.quotaCurrent === false) detail.push('Last known usage · current usage and resets unconfirmed.');
    if (status.usableAgain) detail.push(`Usable again ${status.usableAgain}`);
    out.push({
      key: row.seatId,
      engine: row.engine,
      name: row.label,
      leftPercent: row.signedOut ? null : row.engine === 'codex' ? left : row.windows.some((w) => w.binding && w.limitReached) || status.kind === 'spent' ? 0 : left,
      level: left === null && level === 'ok' ? 'unknown' : level,
      value,
      ...(pace || kept !== null ? { window: { kept, elapsed: pace?.elapsedPct ?? null, pace: paceText } } : {}),
      ...(currentReset ? { currentReset } : {}),
      ...(creditLabel === undefined ? {} : { creditLabel, creditHeld }),
        ...(exactCreditBalance === undefined ? {} : { exactCreditBalance }),
      summary: `${row.label}${surfaceLabel}: ${status.label}${status.detail ? ` · ${status.detail}` : ''}${row.engine === 'codex' ? ` · subscription ${value}` : ''}${creditSummary}${creditValue !== null ? ` · estimated credit value ${creditValue}` : ''}`,
      detail,
    });
  }
  // Keep roster order: a new reading must never move the resource under a pointer.
  // The projection emits exactly one row per input; keep provenance paired
  // by position rather than allowing duplicate IDs to alias a later reading.
  return out.map((row, index) => {
    const source = rows[index];
    // Organization consumption has its own qualified source/asOf projection;
    // it is not this native subscription usage observation.
    if (!source || source.engine === 'devin' && source.seatId === 'devin') return row;
    const display = projectResourceDisplay(source, { nowMs: opts.now, healthRead: opts.healthRead, maxAgeMs: opts.maxAgeMs });
    const unconfirmed = !display.usage.current && source.kind === 'subscription';
    const stamp = display.usage.observedAt ? `Usage observed ${new Date(display.usage.observedAt).toLocaleString()}` : 'Usage observation time unavailable';
    const value = source.kind === 'subscription' && ['retained', 'historical'].includes(display.usage.state) && !row.value.includes('last') ? `${row.value} · last` : row.value;
    const summary = source.kind === 'subscription' && !display.usage.current ? `${row.name}: ${display.usage.label} · ${value}${row.creditLabel ? ` · ${row.creditLabel}` : ''}` : row.summary;
    const detail = unconfirmed ? row.detail.filter(line => !/Usable again|Usable now|running low/i.test(line)).map(line => line.replace(/ · resets /g, ' · recorded reset ')) : row.detail;
    return { ...row, value, summary, display, level: source.kind === 'subscription' && unconfirmed ? 'unknown' as const : row.level,
      detail: [...detail, ...(display.connection.checkedAt && source.connection ? [`Connection: ${source.connection.word}`] : []), ...(display.connection.checkedAt ? [`Connection checked ${new Date(display.connection.checkedAt).toLocaleString()}`] : []), display.usage.label, ...(unconfirmed && display.status.detail ? [display.status.detail] : []), ...(source.kind === 'subscription' ? [stamp] : [])] };
  });
}

/** One row's usage on the shared bar: a full bar beside the value in the labelled rail, a hairline under the mark when collapsed. */
function RailMeter({ label, text, bar, expanded }: { label: string; text: string; bar: RailBar; expanded: boolean }) {
  return <WindowBar className={styles.meter} label={label} valueText={text} valueNow={bar.valueNow} used={bar.used} more={bar.more}
    kept={bar.kept} elapsed={expanded ? bar.elapsed : null} size={expanded ? 'bar' : 'edge'} ending={bar.ending} />;
}

/** An account row: its binding window on the bar, or a readiness dot for a resource that is not metered. */
function AccountMeter({ row, expanded }: { row: BarRow; expanded: boolean }) {
  if (!railMetered(row.engine)) return <i className={styles.ready} data-ready={row.level} aria-hidden="true" />;
  const bar = railBar({ left: row.leftPercent, level: row.level, current: row.display?.usage.current !== false, kept: row.window?.kept, elapsed: row.window?.elapsed });
  return <RailMeter label={`${row.name} used`} text={bar.ending !== 'unread' && row.window?.pace ? `${row.value}, ${row.window.pace}` : row.value} bar={bar} expanded={expanded} />;
}

function RowTip({ row }: { row: BarRow }) {
  return (
    <div className={styles.tip}>
      <div className={styles.tipHead}>
        <BrandMark brand={row.engine} size={14} />
        <strong>{row.name}</strong>
      </div>
      <div className={styles.tipSummary} title={nativeCreditBalanceTitle(row.exactCreditBalance) ?? undefined}>{row.summary.slice(row.name.length + 2)}</div>
      {row.detail.map((line) => (
        <div key={line} className={styles.tipLine}>{line}</div>
      ))}
      <div className={styles.tipHint}>Click for Resources · {commandShortcut('resources.toggle')}</div>
    </div>
  );
}

export function ResourcesBar({ expanded, now: fixedNow }: { expanded: boolean; now?: number }) {
  // With the budget view, like the drawer: for seats like Claude and Grok the
  // window readings arrive through it, so without it the bars read as no reading.
  const data = useCapacityData();
  const cloudRead = useQuery(cloudCreditsQuery);
  const devinRead = useQuery(devinQuery);
  const refreshDevin = useRefetch(devinQuery);
  const resources = useResourcesUi();
  const [worldLive, setWorldLive] = useState(false);
  const onWorldLive = useCallback((live: boolean) => {
    setWorldLive((prev) => (prev === live ? prev : live));
  }, []);
  // The provider-grouped glance (GET /api/verse/resources/providers). While it
  // has rows it replaces the world-lane glance, whose resource-live source only
  // refreshes while the daemon runs, and the account rows become evidence.
  const [providersLive, setProvidersLive] = useState(false);
  const onProvidersLive = useCallback((live: boolean) => {
    setProvidersLive((prev) => (prev === live ? prev : live));
  }, []);
  const sectionVisible = useSectionVisible();
  const documentVisible = useDocumentVisible();
  const [personalQuery] = useState(() => {
    const read = personalReader();
    return { key: 'verse-codex-personal-sessions', fetch: (signal?: AbortSignal) => read(signal ?? new AbortController().signal) };
  });
  const personalRead = useQuery(personalQuery, { enabled: resources.bar && sectionVisible && documentVisible, freshMs: 30_000 });
  const refreshPersonal = useRefetch(personalQuery);
  // The personal reader hits the same endpoint. Once another surface warms the
  // shared fleet snapshot, subscribe and refresh it without a second cold read.
  const runsWarm = useSyncExternalStore(
    useCallback((listener: () => void) => subscribeQuery(opsRunsQuery.key, listener), []),
    () => getQuerySnapshot(opsRunsQuery.key).data !== undefined,
    () => false,
  );
  const runs = useQuery(opsRunsQuery, { enabled: resources.bar && sectionVisible && documentVisible && runsWarm, freshMs: 30_000 });
  const refreshRuns = useRefetch(opsRunsQuery);
  usePollWhileVisible(() => { refreshPersonal(); if (runsWarm) refreshRuns(); }, 30_000, { enabled: resources.bar && !personalRead.data?.missing });
  const proactiveRead = useQuery(proactiveProfilesQuery, { enabled: resources.bar });
  const creditRead = useQuery(creditPoolsQuery, { enabled: resources.bar, freshMs: 15_000 });
  const observeRead = useQuery(observeQuery, { enabled: resources.bar, freshMs: 60_000 });
  const usageWindows = observeRead.data?.usage?.windows;
  const observationsAvailable = Array.isArray(usageWindows) && usageWindows.every(window => window && typeof window.lane === 'string');
  const refreshCredits = useRefetch(creditPoolsQuery);
  const devin = devinRead.data?.value ?? null;
  const [coldStartedAt] = useState(() => Date.now());
  const creditValue = creditRead.error === undefined ? creditRead.data?.value : null;
  // The first local file read may still be warming. Stop fast polling as soon
  // as the API view arrives, independently of other native credit pools.
  const coldCredits = creditValue?.state === 'warming'
    && !(creditValue.v === 2 && creditValue.apiGrants.state === 'healthy')
    && Date.now() - coldStartedAt < 30_000;
  usePollWhileVisible(refreshCredits, coldCredits ? 2_000 : 15_000, { enabled: resources.bar && !resources.open });
  const consumption = devin?.consumption;
  // Catch the server's startup collection promptly, but only for real pending
  // metadata and for the first minute. GET never starts a provider request.
  const coldPending = devin?.status.connected && devin.status.enabled && devinRead.error === undefined
    && consumption?.source === 'devin-v3-organization-daily' && consumption.scope === 'organization'
    && consumption.report === null && (consumption.state === 'not-checked' || consumption.state === 'reading')
    && Date.now() - coldStartedAt < DEVIN_POLL_MS;
  // The drawer owns this cadence while open; hidden bars/windows do not poll.
  usePollWhileVisible(refreshDevin, coldPending ? 5_000 : DEVIN_POLL_MS, { enabled: resources.bar && !resources.open });
  const savedOrder = useResourceOrder();
  // 0: ordinary; 1: provider pending/unavailable; 2: provider ready.
  const [providerView, setProviderView] = useState(0);
  const [showEvidence, setShowEvidence] = useState(false);
  const [showUnreadAccounts, setShowUnreadAccounts] = useState(false);
  const [dragged, setDragged] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  // The poll triggers expiry renders; query arrivals use the actual render time,
  // so a freshly retrieved reading is not rejected by an older clock tick.
  const personal = personalRead.error === undefined && personalRead.data?.sourceState === 'healthy' ? personalRead.data.reading : null;
  const now = useCapacityClock(fixedNow, [...data.seats.map(seat => seat.capacity), {
    expiresAt: personalSessionExpiresAt(personal, data.budget?.readingMaxAgeMs),
    windows: [{ resetsAt: personal?.resetsAt }],
  }]);
  const capacityRows = useMemo(
    () => (data.loading ? [] : buildCapacityRows(data.seats, { health: data.health, budget: data.budget, local: 'collapse', now })),
    [data.loading, data.seats, data.health, data.budget, now],
  );
  // First open after install or upgrade: start one bounded usage check per
  // never-read resource so the rows fill with real readings instead of
  // "No current usage reading · Check now". Attempted seats are remembered in
  // session memory, so each resource is checked once, never in a retry loop.
  useEffect(() => {
    if (data.loading || !documentVisible) return;
    const ids = shouldAutoCheck(capacityRows, firstReadSession());
    for (const id of ids) markFirstReadAttempted(id);
    if (ids.length === 0) return;
    firstReadQueue.ids.push(...ids);
    void drainFirstReadQueue();
  }, [capacityRows, data.loading, documentVisible]);
  const rows = useMemo(
    () => applySensorHeadroom(barRows(capacityRows, { healthRead: data.health !== null, now, maxAgeMs: data.budget?.readingMaxAgeMs, localReadFailed: data.localReadFailed, pendingSeatIds: data.pendingSeatIds, devinConsumption: devin?.consumption }), observationsAvailable ? usageWindows : null),
    [capacityRows, data.health, data.budget, data.localReadFailed, data.pendingSeatIds, now, devin?.consumption, observationsAvailable, usageWindows],
  );
  const cloud = cloudRead.data?.credits ?? null;
  const cloudLeft = cloud && cloud.totalUsd > 0 ? (cloud.remainingUsd / cloud.totalUsd) * 100 : null;
  const cloudLevel: Level = !cloud ? 'unknown' : cloud.remainingUsd <= 0 ? 'out' : (cloudLeft ?? 0) < 20 ? 'low' : 'ok';
  const cloudBar = railBar({ left: cloudLeft, level: cloudLevel });
  const cloudText = cloud ? `about ${formatUsd(cloud.remainingUsd)} of ${formatUsd(cloud.totalUsd)} left, an estimate` : 'no estimate';
  // 3.15: Devin joins the bar only once it is connected and turned on.
  const devinShown = devin !== null && devin.status.enabled && devin.status.connected;
  const devinAccountingKnown = devin !== null && (devin.budget.accountingState === undefined || devin.budget.accountingState === 'ready');
  const devinUsage = devin ? devinUsageEvidence(devin.budget) : null;
  const devinAvailable = devinUsage?.free ?? (devin ? Math.max(0, devin.budget.acuRemaining - Math.max(0, devin.budget.acuInFlight)) : 0);
  const devinLeft = devinAccountingKnown && devin && devin.budget.acuBudgetTotal > 0 ? (devinAvailable / devin.budget.acuBudgetTotal) * 100 : null;
  // Held exposure reduces available capacity but is not observed usage.
  const devinReported = devinUsage?.reported ?? devin?.budget.acuUsed;
  const devinUsed = devinAccountingKnown && devin && Number.isFinite(devinReported) && devinReported !== undefined && devin.budget.acuBudgetTotal > 0
    ? Math.min(100, Math.max(0, devinReported / devin.budget.acuBudgetTotal * 100)) : null;
  const devinLevel: Level = !devinAccountingKnown ? 'unknown' : devin.budget.paused || devinAvailable <= 0 ? 'out' : (devinLeft ?? 0) < 20 ? 'low' : 'ok';
  // On the bar the held exposure is drawn lighter after the reported use; it is never added to it.
  const devinHeld = devinAccountingKnown && devin && devinUsage && devin.budget.acuBudgetTotal > 0 ? devinUsage.held / devin.budget.acuBudgetTotal * 100 : null;
  const devinBar = railBar({ left: devinLeft, level: devinLevel, held: devinHeld });
  const devinBarLabel = `Devin tracked budget used${devinUsage ? ' or held' : ''}`;
  const devinBarText = devinAccountingKnown && devin
    ? `${formatAcu(devinAvailable)} of ${formatAcu(devin.budget.acuBudgetTotal)} ${devinUsage ? `available, ${formatAcu(devinUsage.reported)} reported used, ${formatAcu(devinUsage.held)} held` : 'left'}`
    : 'capacity unknown';
  // Admission is separate from tracked capacity and from provider quota readings.
  const devinNewChatPause = devin?.budget.canLaunch?.ok === false
    ? devin.budget.canLaunch.reason ?? 'The Devin budget refused another session.' : null;

  const entries: { key: string; name: string; content: ReactNode }[] = rows.map((row) => ({
    key: `account:${row.key}`, name: row.name,
    content: (
        <Tooltip content={<RowTip row={row} />} placement="right">
          <button
            type="button"
            className={styles.row}
            data-level={row.level}
            data-account-row
            data-usage-state={row.display?.usage.state}
            data-usage-observed-at={row.display?.usage.observedAt ?? undefined}
            aria-describedby={expanded && row.display ? `usage-stamp-${row.key}${row.currentReset ? ` quota-reset-${row.key}` : ''}` : undefined}
            aria-label={`${row.summary}. Open Resources`}
            title={nativeCreditBalanceTitle(row.exactCreditBalance) ?? undefined}
            onClick={() => openResources()}
          >
            {expanded ? (
              <>
                <span className={styles.line}>
                  <BrandMark brand={row.engine} size={14} className={styles.logo} />
                  <span className={styles.name}>{row.engine === 'grok' && row.name === 'Grok' ? 'Grok Build' : row.name}</span>
                </span>
                <span className={styles.line}>
                  <AccountMeter row={row} expanded />
                  <span className={styles.value}>{row.value}</span>
                </span>
                {row.display ? <span id={`usage-stamp-${row.key}`} className={styles.usageStamp}>{row.display.usage.label}
                  {row.display.usage.observedAt ? <> · <time dateTime={row.display.usage.observedAt} title={row.display.usage.observedAt}>{readingAge(row.display.usage.observedAt)}</time></> : <> · {readingAge(null)}</>}</span> : null}
                {row.currentReset ? <span id={`quota-reset-${row.key}`} className={styles.usageStamp}>
                  {row.currentReset.windowLabel.charAt(0).toUpperCase()}{row.currentReset.windowLabel.slice(1)}{' '}
                  <time data-quota-reset dateTime={row.currentReset.at} title={row.currentReset.at}>{row.currentReset.text}</time>
                </span> : null}
                {row.creditLabel ? <span className={styles.credits}>
                  <span title={row.creditLabel.startsWith('Credits:') ? `${row.creditLabel}. Current credit balance is unknown.` : row.creditLabel}>{row.creditLabel}</span>
                  {row.creditHeld ? <span className={styles.creditHold}>Held</span> : null}
                </span> : null}
              </>
            ) : (
              <>
                <BrandMark brand={row.engine} size={14} className={styles.logo} />
                <AccountMeter row={row} expanded={false} />
              </>
            )}
          </button>
        </Tooltip>
    ),
  }));
  const lastPersonalAsOf = useRef<string | null>(null);
  const [personalHistory, setPersonalHistory] = useState(readings);
  useEffect(() => {
    if (!personal || personal.usedPct === null || personal.asOf === null || personal.asOf === lastPersonalAsOf.current) return;
    recordReading(personal, Date.now());
    lastPersonalAsOf.current = personal.asOf;
    setPersonalHistory(readings());
  }, [personal]);
  const personalLeft = personal?.usedPct == null ? null : 100 - personal.usedPct;
  const personalCurrent = personalSessionCurrent(personal, now, data.budget?.readingMaxAgeMs);
  const personalAge = localObservationAge(personal?.asOf, now);
  const personalPace = pacePerHour(personalHistory, now);
  const personalRunway = personalCurrent ? personalRunwayText({ usedPct: personal?.usedPct ?? null, pacePerHour: personalPace, nowMs: now }) : null;
  const personalPaceStatus = personalRunway ?? (personalPace === null ? 'pace unknown yet' : null);
  const personalStatus = personal
    ? `${personalCurrent ? 'Personal Codex weekly' : 'Last session reading · current usage unconfirmed'} · ${personal.usedPct === null ? 'usage unknown' : `${usedPercentText(personal.usedPct)} used`} · ${personal.resetsAt ? `${personalCurrent ? '' : 'recorded '}${formatResetInstant(personal.resetsAt, now) ?? 'reset unknown'}` : 'reset unknown'} · as of ${personalAge === 'just measured' ? 'just now' : personalAge} · from this Mac's session logs${personalCurrent && personalPaceStatus ? ` · ${personalPaceStatus}` : ''}`
    : `no session-log reading yet · source ${personalRead.error !== undefined ? 'unavailable' : personalRead.data?.sourceState ?? 'unknown'}`;
  const laneFacts = personalLaneFacts(runs.data?.lanes);
  const personalRow: BarRow = { key: 'codex-personal:sessions', engine: 'codex', name: 'Codex personal · session logs',
    leftPercent: personalLeft, level: personalCurrent ? personalLevel(personalLeft) : 'unknown', value: personal?.usedPct == null ? 'No reading' : `${usedPercentText(personal.usedPct)} used${personalCurrent ? '' : ' · last'}${personalRunway ? ` · ${personalRunway.split(' at ')[0]}` : ''}`,
    summary: `Codex personal · session logs: ${personalStatus}`, detail: runs.error && laneFacts.length ? [...laneFacts, 'Last known lane facts · latest refresh failed.'] : laneFacts };
  entries.push({ key: personalRow.key, name: personalRow.name, content: (
    <Tooltip content={<RowTip row={personalRow} />} placement="right">
      <button type="button" className={styles.row} data-level={personalRow.level}
        aria-label={`${personalRow.summary}. Open Resources`} onClick={() => openResources()}>
        <span className={styles.line}><BrandMark brand="codex" size={14} className={styles.logo} />
          {expanded ? <span className={styles.name}>{personalRow.name}</span> : null}</span>
        <span className={styles.line}><RailMeter label="Codex personal weekly used" text={personalRow.value} bar={railBar({ left: personalLeft, level: personalRow.level, current: personalCurrent })} expanded={expanded} />
          {expanded ? <span className={styles.value}>{personalRow.value}</span> : null}</span>
      </button>
    </Tooltip>
  ) });
  // Saved Bot identities are metadata, never native seats or allowance readings.
  // Keep each profile distinct: matching declared accounts do not prove billing binding.
  for (const profile of proactiveRead.error === undefined ? proactiveRead.data?.profiles ?? [] : []) {
    if (profile.identity.provider !== 'grok-bot') continue;
    const name = `${profile.displayName} · Grok Bot`;
    const preference = profile.enabled ? 'Configured' : 'Preference off';
    entries.push({ key: `proactive:${profile.id}`, name, content: (
      <Tooltip placement="right" content={
        <div className={styles.tip}>
          <div className={styles.tipHead}><BrandMark brand="grok" size={14} /><strong>{name}</strong></div>
          <div className={styles.tipSummary}>{preference} · usage unknown</div>
          <div className={styles.tipLine}>Weekly Bot allowance and reset unknown. On The X Subscription, Bot usage shares the weekly pool with Grok Build and the Grok apps; xAI API credits are metered separately.</div>
          <div className={styles.tipLine}>Saved account: {profile.identity.accountId} · agent: {profile.identity.agentId}. Provider binding unverified.</div>
          <div className={styles.tipLine}>Bots may share their account's allowance. Dispatch not verified.</div>
          <div className={styles.tipHint}>Open Proactive agents</div>
        </div>
      }>
        <button type="button" className={styles.row} data-level="unknown"
          aria-label={`${name}: ${preference.toLowerCase()}, usage and reset unknown. Open Proactive agents`}
          onClick={() => { closeResources(); setVerseSection('agents', 'proactive-agents'); }}>
          <span className={styles.line}>
            <BrandMark brand="grok" size={14} className={styles.logo} />
            {expanded ? <span className={styles.name}>{name}</span> : null}
          </span>
          {expanded ? <span className={styles.credits}>{resources.compact ? 'Unknown' : `${preference} · usage unknown`}</span> : null}
        </button>
      </Tooltip>
    ) });
  }
  // Recorded API money is not subscription capacity, a seat, or permission to spend.
  const apiGrants = creditValue?.v === 2 && creditValue.apiGrants.state === 'healthy'
    ? creditValue.apiGrants.rows : [];
  if (apiGrants.length) {
    const single = apiGrants.length === 1 ? apiGrants[0]! : null;
    const amount = single ? apiGrantDisplay(single).amountText : `${formatMetric(apiGrants.length)} records`;
    const compactAmount = single?.remainingUsdMicros === null ? 'Unknown'
      : amount.replace(' last recorded', '');
    const recordedTitle = single?.remainingUsdMicros != null
      ? `Recorded balance: ${compactAmount}` : undefined;
    entries.push({ key: 'budget:claude-api-promotions', name: 'Claude API promotion', content: (
      <Tooltip placement="right" content={
        <div className={styles.tip}>
          <div className={styles.tipHead}><BrandMark brand="claude" size={14} /><strong>Claude API promotion</strong></div>
          {apiGrants.map((grant, index) => {
            const display = apiGrantDisplay(grant);
            return <div key={index}>
              <div className={styles.tipSummary}>{display.amountText}</div>
              <div className={styles.tipLine}>{display.expiryText}</div>
              {grant.capturedAt ? <div className={styles.tipLine}>Recorded <time dateTime={grant.capturedAt}>{new Date(grant.capturedAt).toLocaleString()}</time></div> : null}
            </div>;
          })}
          <div className={styles.tipLine}>Automatic use held · billing, account binding and signed API authority need verification.</div>
          <div className={styles.tipHint}>Click for Resources · {commandShortcut('resources.toggle')}</div>
        </div>
      }>
        <button type="button" className={styles.row} data-level="unknown"
          aria-label={`Claude API promotion: ${amount}. Automatic use held. Open Resources`}
          title={recordedTitle} onClick={() => openResources()}>
          <span className={styles.line}>
            <BrandMark brand="claude" size={14} className={styles.logo} />
            {expanded ? <span className={styles.name}>Claude API promotion</span> : null}
          </span>
          <span className={styles.credits}>
            <span>{expanded ? amount : compactAmount}</span><span className={styles.creditHold}>Held</span>
          </span>
        </button>
      </Tooltip>
    ) });
  }
  if (cloud) entries.push({ key: 'budget:cloud', name: 'Cloud estimate', content: (
        <Tooltip
          content={
            <div className={styles.tip}>
              <div className={styles.tipHead}><BrandMark brand="claude" size={14} /><strong>Cloud estimate</strong></div>
              <div className={styles.tipSummary}>{formatUsd(cloud.remainingUsd)} of {formatUsd(cloud.totalUsd)} left · estimate</div>
              <div className={styles.tipLine}>{formatMetric(cloud.running)} running · {formatMetric(cloud.sessionsToday)} today</div>
              <div className={styles.tipHint}>Click for Resources · {commandShortcut('resources.toggle')}</div>
            </div>
          }
          placement="right"
        >
          <button
            type="button"
            className={styles.row}
            data-level={cloudLevel}
            aria-label={`Cloud estimate: about ${formatUsd(cloud.remainingUsd)} of ${formatUsd(cloud.totalUsd)} left. Open Resources`}
            onClick={() => openResources()}
          >
            {expanded ? (
              <>
                <span className={styles.line}>
                  <span className={styles.cloudLogo}><BrandMark brand="claude" size={14} className={styles.logo} /></span>
                  <span className={styles.name}>Cloud estimate</span>
                </span>
                <span className={styles.line}>
                  <RailMeter label="Cloud estimate spent" text={cloudText} bar={cloudBar} expanded />
                  <span className={styles.value}>{formatUsd(cloud.remainingUsd)} est.</span>
                </span>
              </>
            ) : (
              <>
                <span className={styles.cloudLogo}><BrandMark brand="claude" size={14} className={styles.logo} /></span>
                <RailMeter label="Cloud estimate spent" text={cloudText} bar={cloudBar} expanded={false} />
              </>
            )}
          </button>
        </Tooltip>
  ) });
  if (devinShown && devin) entries.push({ key: 'budget:devin', name: 'Devin tracked budget', content: (
        <Tooltip
          content={
            <div className={styles.tip}>
              <div className={styles.tipHead}><BrandMark brand="devin" size={14} className={styles.logo} /><strong>Devin budget</strong></div>
              <div className={styles.tipSummary}>{devinAccountingKnown ? <>{formatAcu(devinAvailable)} of {formatAcu(devin.budget.acuBudgetTotal)} {devinUsage ? 'available' : 'left'} · tracked budget{devin.budget.paused ? ' · paused' : ''}</> : 'Local budget capacity unknown · task evidence unavailable'}</div>
              {devinUsage ? <div className={styles.tipLine}>{formatAcu(devinUsage.reported)} reported usage + adjustment · {formatAcu(devinUsage.held)} held exposure</div> : null}
              {devinAccountingKnown ? <div className={styles.tipLine}>{formatMetric(devin.budget.running)} running · {formatMetric(devin.budget.sessionsToday)} today</div> : null}
              {devinNewChatPause ? <div className={styles.tipLine}>New chats paused: {devinNewChatPause}</div> : null}
              <div className={styles.tipHint}>Click for Resources · {commandShortcut('resources.toggle')}</div>
            </div>
          }
          placement="right"
        >
          <button
            type="button"
            className={styles.row}
            data-level={devinLevel}
            data-resource="devin"
            aria-label={devinAccountingKnown ? `Devin tracked budget: ${formatAcu(devinAvailable)} of ${formatAcu(devin.budget.acuBudgetTotal)} ${devinUsage ? 'available' : 'left'}${devinUsage ? `, ${formatAcu(devinUsage.held)} held exposure` : ''}${devinNewChatPause ? `. New chats paused: ${devinNewChatPause}` : ''}. Open Resources` : 'Devin tracked budget capacity unknown: task evidence unavailable. Open Resources'}
            onClick={() => openResources()}
          >
            {expanded ? (
              <>
                <span className={styles.line}>
                  <BrandMark brand="devin" size={14} className={styles.logo} />
                  <span className={styles.name}>Devin budget</span>
                </span>
                <span className={styles.line}>
                  <RailMeter label={devinBarLabel} text={devinBarText} bar={devinBar} expanded />
                  <span className={styles.value}>{devinAccountingKnown ? `${formatAcu(devinAvailable)} budget` : 'Capacity unknown'}</span>
                </span>
                {devinUsed !== null ? <span className={styles.line}><span className={styles.value}>{usedPercentText(devinUsed)} of tracked budget used</span></span> : null}
                {devinNewChatPause ? <span className={styles.line}><span className={styles.value}>New chats paused</span></span> : null}
              </>
            ) : (
              <>
                <BrandMark brand="devin" size={14} className={styles.logo} />
                <RailMeter label={devinBarLabel} text={devinBarText} bar={devinBar} expanded={false} />
              </>
            )}
          </button>
        </Tooltip>
  ) });
  const ordered = orderedResources(entries, savedOrder);
  // Unbound session evidence, estimates and declared agents remain accessible,
  // without presenting them as additional accounts or merging their allowances.
  const primaryIds = new Set(rows.map(row => `account:${row.key}`));
  // Recorded API funding is a distinct resource, unlike a session-log view or estimate.
  // The provider glance already shows the org promo grant from its admin-API read.
  if (!providersLive) primaryIds.add('budget:claude-api-promotions');
  // Once the world snapshot is in hand, subscription bars are evidence.
  // The glance is one world-model lane per row.
  const demotedAccount = (key: string) => (worldLive || providersLive) && key.startsWith('account:');
  const evidenceCount = ordered.filter(entry => demotedAccount(entry.key) || !primaryIds.has(entry.key)).length;
  // In the collapsed rail (icons only), an account with no usage reading yet
  // folds behind one "+N" control, as the lane rows do, so a new install's rail
  // is not a column of empty meters. The expanded bar names every row and keeps them all.
  const unreadAccounts = new Set(expanded ? [] : rows.filter(row => row.engine !== 'local' && row.level === 'unknown' && !row.display?.usage.current).map(row => `account:${row.key}`));
  const foldedUnread = (key: string) => !showUnreadAccounts && !demotedAccount(key) && unreadAccounts.has(key);
  const unreadAccountCount = ordered.filter(entry => !demotedAccount(entry.key) && unreadAccounts.has(entry.key)).length;
  const unreadAccountLabel = `${showUnreadAccounts ? 'Hide' : 'Show'} ${unreadAccountCount} ${unreadAccountCount === 1 ? 'account' : 'accounts'} with no usage reading yet`;
  const visible = ordered.filter(entry => !foldedUnread(entry.key) && (demotedAccount(entry.key) ? expanded && showEvidence : primaryIds.has(entry.key) || !expanded || showEvidence));
  const ids = visible.map(entry => entry.key);
  const providerOf = (engine: string) => engine === 'codex' ? 'openai' : engine === 'claude' ? 'anthropic' : engine === 'grok' ? 'xai' : engine === 'devin' ? 'devin' : 'local';
  const descriptors: ProviderResourceDescriptor[] = ordered.map(entry => {
    const native = rows.find(row => `account:${row.key}` === entry.key);
    const seat = native ? data.seats.find(seat => seat.id === native.key) : undefined;
    const profile = proactiveRead.data?.profiles.find(profile => `proactive:${profile.id}` === entry.key);
    return { resourceId: entry.key, provider: native ? providerOf(native.engine) : profile ? profile.identity.provider : entry.key === personalRow.key ? 'openai' : entry.key === 'budget:devin' ? 'devin' : 'anthropic',
      accountId: seat?.accountId ?? profile?.identity.accountId ?? null, label: entry.name,
      resourceKind: native ? native.engine === 'local' ? 'local-readiness' : 'native-account' : profile ? 'declared-agent' : entry.key === personalRow.key ? 'personal-session-usage' : 'funding-or-budget',
      readingState: native?.display?.usage.current ? 'current' : native?.display?.usage.freshness === 'stale' ? 'stale' : 'unknown', observedAt: native?.display?.usage.observedAt ?? null };
  });
  const entryByKey = new Map(ordered.map(entry => [entry.key, entry]));

  const move = (source: string, target: string) => {
    if (moveResource(ids, source, target)) {
      const name = entries.find(entry => entry.key === source)?.name ?? 'Resource';
      setAnnouncement(`${name} moved to position ${ids.indexOf(target) + 1} of ${ids.length}.`);
    }
  };
  const ordinaryRows = ordered.map((entry) => {
    const index = ids.indexOf(entry.key);
    return (
    <div key={entry.key} className={styles.orderItem} data-resource-id={entry.key}
      hidden={index === -1}
      data-dragging={dragged === entry.key || undefined} data-drop-target={dropTarget === entry.key || undefined}
      draggable
      onDragStart={(event) => {
        setDragged(entry.key);
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('application/x-ashlr-resource', entry.key);
      }}
      onDragOver={(event) => {
        if (dragged !== null && ids.includes(dragged) && dragged !== entry.key) {
          event.preventDefault(); event.dataTransfer.dropEffect = 'move'; setDropTarget(entry.key);
        }
      }}
      onDrop={(event) => {
        if (dragged !== null && ids.includes(dragged)) { event.preventDefault(); move(dragged, entry.key); }
        setDragged(null); setDropTarget(null);
      }}
      onDragEnd={() => { setDragged(null); setDropTarget(null); }}
    >
      {entry.content}
      <span className={styles.moveControls}>
        <Tooltip label={`Move ${entry.name} up`}><button type="button" aria-label={`Move ${entry.name} up`}
          disabled={index === 0} onClick={() => move(entry.key, ids[index - 1]!)}><span aria-hidden="true">↑</span></button></Tooltip>
        <Tooltip label={`Move ${entry.name} down`}><button type="button" aria-label={`Move ${entry.name} down`}
          disabled={index === ids.length - 1} onClick={() => move(entry.key, ids[index + 1]!)}><span aria-hidden="true">↓</span></button></Tooltip>
      </span>
    </div>
  ); });

  if (ordered.length === 0) return null;
  return (
    <div className={styles.bar} data-expanded={expanded || undefined} data-compact={expanded && resources.compact || undefined} role="group" aria-label="Resources at a glance" aria-busy={data.refreshing || undefined}>
      {expanded ? <Tooltip label={resources.compact ? 'Expand resource details' : 'Compact resources; hover or focus for details'} placement="bottom"><button type="button" className={styles.densityToggle}
        aria-label="Compact resources" aria-pressed={resources.compact}
        onClick={() => setResourcesCompact(!resources.compact)}>
        <span>Resources</span>{resources.compact ? <IconChevronDown /> : <IconChevronUp />}
      </button></Tooltip> : null}
      {expanded ? <button type="button" className={styles.densityToggle} aria-pressed={providerView !== 0} onClick={() => setProviderView(value => value ? 0 : 1)}>
        {providerView ? 'Show account view' : 'Group by provider'}
      </button> : null}
      <span className={styles.visuallyHidden} role="status">{announcement}</span>
      {(observeRead.data !== undefined || observeRead.error) && !observationsAvailable ? <span role="status">Usage observations unavailable.</span> : null}
      <ProviderResourceRows expanded={expanded} compact={resources.compact} enabled={resources.bar} now={fixedNow} onLive={onProvidersLive} />
      {providersLive ? null : <WorldLaneRows expanded={expanded} enabled={resources.bar} now={fixedNow} onLive={onWorldLive} />}
      <NodeProfileRows enabled={resources.bar} expanded={expanded} />
      <ModelPoolRows enabled={resources.bar} expanded={expanded} />
      {providerView && expanded ? <Suspense fallback={null}>
        <LazyProviderResourceGroups resources={descriptors} nowMs={now} maxAgeMs={data.budget?.readingMaxAgeMs} kind="bar" ready={providerView === 2} onReady={setProviderView}
          classes={{ group: styles.providerGroup, account: styles.accountGroup, note: styles.coverageNote }}
          renderResource={resource => <div data-resource-id={resource.resourceId}>{entryByKey.get(resource.resourceId)?.content}</div>} />
      </Suspense> : null}
      {providerView === 2 && expanded ? null : ordinaryRows}
      {providerView === 2 && expanded || unreadAccountCount === 0 ? null : (
        <Tooltip label={unreadAccountLabel} placement="right" disabled={expanded}>
          <button type="button" className={styles.unreadToggle} data-unread-accounts aria-expanded={showUnreadAccounts}
            aria-label={unreadAccountLabel} onClick={() => setShowUnreadAccounts(value => !value)}>
            {expanded
              ? `${showUnreadAccounts ? 'Hide' : 'Show'} not measured yet (${unreadAccountCount})`
              : showUnreadAccounts ? '−' : `+${unreadAccountCount}`}
          </button>
        </Tooltip>
      )}
      {expanded && providerView !== 2 && evidenceCount > 0 ? <button type="button" className={styles.densityToggle}
        aria-expanded={showEvidence} onClick={() => setShowEvidence(value => !value)}>
        <span>Usage sources and budgets ({evidenceCount})</span>{showEvidence ? <IconChevronUp /> : <IconChevronDown />}
      </button> : null}
    </div>
  );
}
