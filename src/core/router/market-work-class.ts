/**
 * market-work-class.ts — the work-market route_decision → work_class fold.
 *
 * The dispatcher's work market journals one `work-market.v1`
 * `route_decision` row per re-decided waiting job on every tick
 * (contrib/mac/work_market.py through market_metric()). jobs.jsonl rows
 * never carry work_class, so every consumer that needs the market's task
 * classification — the router outcome fold, session lifecycle reads and
 * the fleet eval report's byWorkClass rollup — resolves it from the
 * job's newest route_decision receipt through this one fold.
 *
 * This module is a leaf on purpose: it imports nothing, so report
 * builders that must not pull in the router outcomes closure
 * (src/core/fleet/eval-report.ts keeps that boundary) can still join
 * the recorded class. src/core/router/outcomes.ts re-exports
 * foldRouteDecisionWorkClasses for its existing callers.
 */

/** work_class joins only values shaped like the route identifiers weight proposals group on. */
const WORK_CLASS_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function recordedWorkClass(value: unknown): string | null {
  return typeof value === 'string' && WORK_CLASS_ID.test(value) && value.toLowerCase() !== 'unknown'
    ? value : null;
}

function parseJsonObjectLine(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/**
 * Folds work-market.jsonl route_decision rows into each job's latest recorded
 * decision's work_class. The dispatcher re-decides every waiting job each tick, so rows
 * collapse to the newest timestamp per job — the same latest-decision rule
 * the unfed report applies. Only work-market.v1 route_decision rows with a
 * bounded job id and a finite epoch-seconds ts compete. If the winning row
 * lacks a route-identifier-shaped work_class, or receipts at that timestamp
 * disagree on the class, the job stays unclassified. The class is
 * the market's own classification of the job (declared or derived from its
 * requirements), recorded whether or not a lane was chosen.
 */
export function foldRouteDecisionWorkClasses(text: string, throughEpochSeconds = Infinity): Map<string, string> {
  const latest = new Map<string, { workClass: string | null; ts: number }>();
  for (const line of text.split('\n')) {
    // Cheap prefilter: route decisions are the bulk of the file.
    if (!line.includes('"route_decision"')) continue;
    const row = parseJsonObjectLine(line);
    if (row === null) continue;
    if (row['schema'] !== 'work-market.v1' || row['event'] !== 'route_decision') continue;
    const job = row['job'];
    if (typeof job !== 'string' || job.length === 0 || job.length > 200) continue;
    const ts = row['ts'];
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts > throughEpochSeconds) continue;
    const prev = latest.get(job);
    if (prev !== undefined && prev.ts > ts) continue;
    const workClass = recordedWorkClass(row['work_class']);
    if (prev?.ts === ts) {
      if (prev.workClass !== workClass) prev.workClass = null;
    } else {
      latest.set(job, { workClass, ts });
    }
  }
  const classes = new Map<string, string>();
  for (const [job, { workClass }] of latest) {
    if (workClass !== null) classes.set(job, workClass);
  }
  return classes;
}
