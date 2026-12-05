/** PR significance/quality scoring, value attribution and allocation. */
import type { PrRef, TelemetryEvent } from './telemetry.js';
import { percentile } from './loop.js';

/**
 * 0..10, upside-weighted: bigger, bolder, user-facing and core changes score
 * higher. Size and risk are never penalties (high risk tolerance).
 */
export function significance(pr: PrRef): number {
  // Total churn lines, best recorded measure first: the exact
  // additions+deletions split when both halves exist, else the jobs
  // ledger's diff_lines total (fleet PRs never record the split), else a
  // lone recorded half — a partial split is a lower bound, not a total.
  const churn = pr.additions !== undefined && pr.deletions !== undefined
    ? pr.additions + pr.deletions
    : pr.diffLines ?? (pr.additions ?? 0) + (pr.deletions ?? 0);
  const size = Math.log10(1 + churn) * 1.4; // grows without a penalty cap
  const bold = pr.risk === 'high' ? 2 : pr.risk === 'medium' ? 1 : 0.3;
  const user = pr.userFacing ? 2.5 : 0.5;
  const area = (pr.areas ?? []).some((a) => /security|auth|secrets|release|billing|core|infra/i.test(a)) ? 1.5 : 0.5;
  return Math.round(Math.min(10, size + bold + user + area) * 100) / 100;
}

/**
 * 0..1. Lightweight and non-blocking: only real regressions lower it
 * (follow-up fixes, reverts). CI retries and review comments are normal
 * iteration and are not penalized; first-try green adds a small bonus.
 * Ratings (async, sampled) blend in when present. coverageDelta stays an
 * accepted optional PrRef field but carries no scored term: no coverage
 * evidence source feeds the journal, so a term here could never fire —
 * the dead scored schema the field-level backlog feed documented was
 * retired rather than left waiting on a producer that cannot exist.
 */
export function quality(pr: PrRef, ratings: number[] = [], reverted = false): number {
  if (reverted) return 0;
  let q = 0.75;
  if (pr.ciPassedFirstTry === true) q += 0.1;
  q -= Math.min(0.5, (pr.followUpFixes ?? 0) * 0.15);
  q = Math.max(0, Math.min(1, q));
  if (ratings.length) q = 0.7 * q + 0.3 * ((ratings.reduce((a, b) => a + b, 0) / ratings.length - 1) / 4);
  return Math.round(q * 1000) / 1000;
}

/**
 * Efficiency ratios are null when the group recorded no denominator
 * evidence — an agent whose sessions report no tokens has an unmeasured
 * value per token, not a zero one, the same unknown-stays-unknown rule
 * valuePerUsd already follows for missing cost.
 */
export interface ArmStats { key: string; sessions: number; successes: number; prsShipped: number; value: number; tokens: number; wallMs: number; costUsd: number; valuePerMTok: number | null; valuePerHour: number | null; valuePerUsd: number | null; avgQuality: number | null; openToMergeP50Minutes: number | null }
export interface Rollup { totals: ArmStats; byAgent: ArmStats[]; byModel: ArmStats[]; byStrategy: ArmStats[]; byTaskType: ArmStats[]; byRepo: ArmStats[]; byDay: { day: string; prs: number; value: number; tokens: number; costUsd: number }[]; prs: { repo: string; number: number; significance: number; quality: number; value: number; agent: string; strategy?: string; openToMergeMinutes?: number }[]; openToMerge: { samples: number; p50Minutes: number | null; p90Minutes: number | null } | null }

const prKey = (p: PrRef) => `${p.repo.toLowerCase()}#${p.number}`;
const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * The token measure a usage row recorded: the complete input/output split
 * when both halves are present, else the recorded total — never both summed.
 * A partial split beside a total still counts the total, the only complete
 * measure on the row.
 */
function usageTokens(e: Extract<TelemetryEvent, { kind: 'usage' }>): number {
  return e.inputTokens !== undefined && e.outputTokens !== undefined
    ? e.inputTokens + e.outputTokens
    : e.totalTokens ?? 0;
}

/** Value = significance × quality, credited to the session that merged a PR shipped to production. */
export function rollup(events: TelemetryEvent[]): Rollup {
  // Replayed receipts must not inflate either usage or delivered value.
  events = [...new Map(events.map((event) => [event.id, event])).values()];
  const shipped = new Set<string>();
  const sess = new Map<string, { agent: string; model?: string; strategy?: string; taskType?: string; repo?: string; tokens: number; wallMs: number; usageWallMs: number; endedWallMs: number; cost: number; success: boolean; value: number; prs: number; q: number[]; otm: number[] }>();
  const s = (e: TelemetryEvent) => { let x = sess.get(e.sessionId); if (!x) { x = { agent: e.agent, model: e.model, strategy: e.strategy, taskType: e.taskType, repo: e.repo, tokens: 0, wallMs: 0, usageWallMs: 0, endedWallMs: 0, cost: 0, success: false, value: 0, prs: 0, q: [], otm: [] }; sess.set(e.sessionId, x); } x.model ??= e.model; x.strategy ??= e.strategy; x.taskType ??= e.taskType; x.repo ??= e.repo; return x; };
  const ratings = new Map<string, number[]>(); const reverted = new Set<string>();
  // pr.opened rows observe a PR's open stamp — earliest recorded wins per
  // repo#number, the same key shipped merges dedupe on.
  const openedAt = new Map<string, number>();
  for (const e of events) {
    if (e.kind === 'pr.rated') ratings.set(prKey(e.pr), [...(ratings.get(prKey(e.pr)) ?? []), e.rating]);
    if (e.kind === 'pr.reverted') reverted.add(prKey(e.pr));
    if (e.kind === 'pr.opened') {
      const ms = Date.parse(e.ts);
      if (Number.isFinite(ms)) {
        const k = prKey(e.pr);
        const prev = openedAt.get(k);
        if (prev === undefined || ms < prev) openedAt.set(k, ms);
      }
    }
  }
  const prs: Rollup['prs'] = []; const days = new Map<string, Rollup['byDay'][number]>();
  const otmAll: number[] = [];
  const day = (ts: string) => { const d = ts.slice(0, 10); let x = days.get(d); if (!x) { x = { day: d, prs: 0, value: 0, tokens: 0, costUsd: 0 }; days.set(d, x); } return x; };
  for (const e of events) {
    // A rating, revert or open observes a PR rather than attempting a task, and a decision is one typed answer; none is a session attempt.
    if (e.kind === 'pr.rated' || e.kind === 'pr.reverted' || e.kind === 'pr.opened' || e.kind === 'decision') continue;
    const x = s(e);
    if (e.kind === 'usage') { const t = usageTokens(e); x.tokens += t; x.cost += e.costUsd ?? 0; x.usageWallMs += e.wallMs ?? 0; x.wallMs = Math.max(x.usageWallMs, x.endedWallMs); day(e.ts).tokens += t; day(e.ts).costUsd += e.costUsd ?? 0; }
    // One session.ended row is one recorded end — the fleet producer emits
    // one per finish, so a retried job's session carries an ended wall per
    // attempt. Like tokens and cost it accumulates; keeping only the
    // longest attempt would overstate value per hour for retried work.
    if (e.kind === 'session.ended') { x.endedWallMs += e.wallMs; x.wallMs = Math.max(x.usageWallMs, x.endedWallMs); x.success = e.outcome === 'success'; }
    if (e.kind === 'pr.merged' && e.pr.deployedToProduction === true && !shipped.has(prKey(e.pr))) {
      shipped.add(prKey(e.pr));
      const sig = significance(e.pr); const q = quality(e.pr, ratings.get(prKey(e.pr)), reverted.has(prKey(e.pr)));
      const value = Math.round(sig * q * 100) / 100;
      // Open→merge minutes need both recorded stamps in order; a missing
      // or inverted pair stays unknown rather than guessed.
      const openedMs = openedAt.get(prKey(e.pr));
      const mergedMs = Date.parse(e.ts);
      const otm = openedMs !== undefined && Number.isFinite(mergedMs) && mergedMs >= openedMs
        ? round1((mergedMs - openedMs) / 60_000) : undefined;
      x.value += value; x.prs++; x.q.push(q); if (otm !== undefined) { x.otm.push(otm); otmAll.push(otm); } day(e.ts).prs++; day(e.ts).value += value;
      prs.push({ repo: e.pr.repo, number: e.pr.number, significance: sig, quality: q, value, agent: e.agent, ...(e.strategy ? { strategy: e.strategy } : {}), ...(otm !== undefined ? { openToMergeMinutes: otm } : {}) });
    }
  }
  const group = (keyOf: (v: typeof sess extends Map<string, infer V> ? V : never) => string | undefined): ArmStats[] => {
    const m = new Map<string, ArmStats & { qs: number[]; otms: number[] }>();
    for (const v of sess.values()) {
      const k = keyOf(v) ?? 'unknown';
      const a = m.get(k) ?? { key: k, sessions: 0, successes: 0, prsShipped: 0, value: 0, tokens: 0, wallMs: 0, costUsd: 0, valuePerMTok: null, valuePerHour: null, valuePerUsd: null, avgQuality: null, openToMergeP50Minutes: null, qs: [], otms: [] };
      a.sessions++; a.successes += v.success || v.prs > 0 ? 1 : 0; a.prsShipped += v.prs; a.value += v.value; a.tokens += v.tokens; a.wallMs += v.wallMs; a.costUsd += v.cost; a.qs.push(...v.q); a.otms.push(...v.otm);
      m.set(k, a);
    }
    // Leaderboards rank measured efficiency; an unmeasured ratio sorts last rather than posing as zero.
    return [...m.values()].map(({ qs, otms, ...a }) => ({ ...a, value: Math.round(a.value * 100) / 100, valuePerMTok: a.tokens ? Math.round((a.value / a.tokens) * 1e6 * 100) / 100 : null, valuePerHour: a.wallMs ? Math.round((a.value / (a.wallMs / 3.6e6)) * 100) / 100 : null, valuePerUsd: a.costUsd ? Math.round((a.value / a.costUsd) * 100) / 100 : null, avgQuality: qs.length ? Math.round((qs.reduce((p, c) => p + c, 0) / qs.length) * 1000) / 1000 : null, openToMergeP50Minutes: otms.length ? round1(percentile(otms, 0.5)!) : null })).sort((a, b) => (b.valuePerMTok ?? -1) - (a.valuePerMTok ?? -1));
  };
  const empty: ArmStats = { key: 'all', sessions: 0, successes: 0, prsShipped: 0, value: 0, tokens: 0, wallMs: 0, costUsd: 0, valuePerMTok: null, valuePerHour: null, valuePerUsd: null, avgQuality: null, openToMergeP50Minutes: null };
  const p50 = otmAll.length ? percentile(otmAll, 0.5) : null;
  const p90 = otmAll.length ? percentile(otmAll, 0.9) : null;
  return { totals: group(() => 'all')[0] ?? empty, byAgent: group((v) => v.agent), byModel: group((v) => v.model), byStrategy: group((v) => v.strategy), byTaskType: group((v) => v.taskType), byRepo: group((v) => v.repo), byDay: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)), prs, openToMerge: otmAll.length ? { samples: otmAll.length, p50Minutes: p50 === null ? null : round1(p50), p90Minutes: p90 === null ? null : round1(p90) } : null };
}

/**
 * UCB1 allocator: per task type, recommend the arm (agent|strategy) with the
 * best upper confidence bound on value per million tokens. Unseen arms first.
 */
export function recommend(events: TelemetryEvent[], taskType: string, arms: string[]): { arm: string; reason: string; scores: Record<string, number> } {
  if (!taskType.trim() || !arms.length || arms.some((arm) => !arm.trim())) throw new Error('A task type and at least one nonempty arm are required.');
  arms = [...new Set(arms)];
  // Attribution commonly appears only on session.started. Retain the whole
  // session so the denominator includes its usage and its outcome.
  const taskSessions = new Set(events.filter((e) => e.taskType === taskType).map((e) => e.sessionId));
  const scoped = events.filter((e) => taskSessions.has(e.sessionId));
  const sessionsOfArm = (arm: string) => {
    const ids = new Set(scoped.filter((e) => `${e.agent}|${e.strategy ?? 'default'}` === arm || e.agent === arm).map((e) => e.sessionId));
    const selected = scoped.filter((e) => ids.has(e.sessionId));
    const prs = new Set(selected.flatMap((e) => e.kind === 'pr.merged' ? [prKey(e.pr)] : []));
    return [...selected, ...events.filter((e) => (e.kind === 'pr.rated' || e.kind === 'pr.reverted') && prs.has(prKey(e.pr)))];
  };
  // An arm with sessions but no recorded token evidence has an unmeasured
  // efficiency, not a zero one: it contributes no mean term and is not a
  // zero-reward arm — its score is the exploration bonus alone, so it is
  // tried while under-sampled and loses to measured arms as evidence lands.
  const stats = arms.map((arm) => { const r = rollup(sessionsOfArm(arm)); return { arm, n: r.totals.sessions, mean: r.totals.valuePerMTok }; });
  const N = stats.reduce((a, b) => a + b.n, 0);
  const unseen = stats.find((x) => x.n === 0);
  const maxMean = Math.max(1, ...stats.map((x) => x.mean ?? 0));
  const scores = Object.fromEntries(stats.map((x) => [x.arm, x.n ? Math.round(((x.mean ?? 0) / maxMean + Math.sqrt((2 * Math.log(Math.max(N, 1))) / x.n)) * 1000) / 1000 : Infinity]));
  if (unseen) return { arm: unseen.arm, reason: 'explore: no evidence yet for this arm', scores };
  const best = stats.reduce((a, b) => (scores[b.arm]! > scores[a.arm]! ? b : a));
  return { arm: best.arm, reason: `UCB1 over value per 1M tokens (n=${best.n}, mean=${best.mean ?? 'unmeasured'})`, scores };
}
