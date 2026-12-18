import { isAbsolute } from 'node:path';
import { sanitizePublicJson } from '../core/util/public-json.js';
import { scrubSecrets } from '../core/util/scrub.js';
import {
  POOL_NAME_PATTERN,
  showPoolReadings,
  type PoolReadingView,
} from '../core/usage/pool-reading.js';

const usage = 'Usage: phm fleet pool-readings [<pool>] [--runs-dir <absolute-path>] [--max-age-seconds <seconds>] [--json]';
const HELP = `${usage}
Reports the last measured usage sample recorded per pool: used percent, record
age, provider reset time and source label. READ-ONLY: recorded metadata is
opened without following links, never refreshed, re-measured or mutated, and an
old or expired record stays an explicitly stale measurement. Absent or invalid
records report unknown; a measured zero is a measured zero. Nothing here
changes lanes, holds or reserves, and nothing infers remaining entitlement.
--runs-dir <absolute-path> reads that runs directory instead of this host's
ASHLR_RUNS_DIR or ~/.ashlr-runs — a standby snapshot or a copy from another
machine — under the same read-only rules. It must be one absolute path outside
~/.codex, and the path itself is never echoed in output or errors.
--max-age-seconds <seconds> requires every reading to be no older than the
positive integer budget; empty, unknown or stale evidence fails.
--json prints one document: schema "fleet.pool-readings.v1" and readOnly true
always, plus readings and staleAfterSeconds when read or error when refused.
Exit 0 for fresh readings or an empty inventory; 1 for unreadable, missing or
stale evidence (including a requested pool with no row); 2 on bad usage.`;

/** The reading reader, injectable so tests never read the real runs directory. */
export type FleetPoolReadingsReader = (pool?: string, root?: string) =>
  Promise<{ readings: PoolReadingView[]; staleAfterSeconds: number }>;
const readReadings: FleetPoolReadingsReader = (pool, root) => showPoolReadings(pool, root);

/** A runs directory may never sit inside ~/.codex, the same boundary resources plan draws for its --runs-dir. */
const CODEX_SEGMENT = /(?:^|[/\\])\.codex[^/\\]*(?:[/\\]|$)/;

/** Recorded pool names, source labels and error text are externally supplied: strip control/format characters, collapse whitespace, scrub secrets, cap length. */
function oneLine(value: string): string {
  return scrubSecrets(value.replace(/[\p{Cc}\p{Cf}]/gu, ' ')).replace(/\s+/g, ' ').trim().slice(0, 200);
}

export async function cmdFleetPoolReadings(args: string[], read: FleetPoolReadingsReader = readReadings): Promise<number> {
  let json = false;
  let pool: string | undefined;
  let runsDir: string | undefined;
  let maxAgeSeconds: number | undefined;
  // --json can sit after the flag that fails, so the usage refusal reads it
  // off raw argv — the same rule fleet supply's work mode follows. The report
  // envelope is the one the readings-read failure already emits.
  const usageFail = (reason: string, stderrText: string): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: 'fleet.pool-readings.v1', readOnly: true, error: reason }));
    console.error(stderrText);
    return 2;
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    // Help answers only a standalone invocation; beside a status probe, pool
    // or another flag it is the same usage refusal as any bad argv, so a
    // failed probe can never hide behind a successful help exit.
    if (arg === '--help' || arg === '-h') {
      if (args.length === 1) { console.log(HELP); return 0; }
      const reason = 'help must be the only argument';
      return usageFail(reason, `error: ${reason}\n${usage}`);
    }
    if (arg === '--json') { if (json) return usageFail('duplicate --json', usage); json = true; continue; }
    // --runs-dir names a private path, so every refusal states the rule and
    // never repeats the supplied value; the --runs-dir=<text> spelling is
    // refused outright for the same reason before unknown-option could echo it.
    if (arg === '--max-age-seconds') {
      if (maxAgeSeconds !== undefined) return usageFail('duplicate --max-age-seconds', usage);
      const value = args[i + 1];
      const parsed = value === undefined || !/^[0-9]+$/.test(value) ? NaN : Number(value);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) return usageFail('--max-age-seconds requires a positive safe integer', usage);
      maxAgeSeconds = parsed;
      i += 1;
      continue;
    }
    if (arg.startsWith('--max-age-seconds=')) return usageFail('--max-age-seconds takes a separate argument', usage);
    if (arg === '--runs-dir') {
      if (runsDir !== undefined) { const reason = 'duplicate --runs-dir'; return usageFail(reason, `error: ${reason}\n${usage}`); }
      const value = args[i + 1];
      if (value === undefined || value.startsWith('-') || !isAbsolute(value)) {
        const reason = '--runs-dir requires an absolute path';
        return usageFail(reason, `error: ${reason}\n${usage}`);
      }
      if (CODEX_SEGMENT.test(value)) {
        const reason = '--runs-dir must not point inside ~/.codex';
        return usageFail(reason, `error: ${reason}\n${usage}`);
      }
      runsDir = value;
      i += 1;
      continue;
    }
    if (arg.startsWith('--runs-dir=')) {
      const reason = '--runs-dir takes its path as a separate argument';
      return usageFail(reason, `error: ${reason}\n${usage}`);
    }
    if (arg.startsWith('-')) { const reason = `unknown option ${oneLine(arg)}`; return usageFail(reason, `error: ${reason}\n${usage}`); }
    if (pool !== undefined) { const reason = `expected at most one pool, got ${oneLine(pool)} and ${oneLine(arg)}`; return usageFail(reason, `error: ${reason}\n${usage}`); }
    pool = arg;
  }
  if (pool !== undefined && !POOL_NAME_PATTERN.test(pool)) {
    const reason = 'pool name must be 1-40 lowercase letters, digits or hyphens';
    return usageFail(reason, `error: ${reason}\n${usage}`);
  }
  let result: { readings: PoolReadingView[]; staleAfterSeconds: number };
  // --json still answers with the report envelope so a script never parses
  // prose on stderr for the failure verdict; reader detail never crosses.
  const unavailable = (): number => {
    if (json) console.log(JSON.stringify({ schema: 'fleet.pool-readings.v1', readOnly: true, error: 'pool readings unavailable' }));
    console.error('error: pool readings unavailable');
    return 1;
  };
  try {
    // An explicit --runs-dir forwards verbatim; without it the one-argument
    // call keeps the reader's own default root (ASHLR_RUNS_DIR, then
    // ~/.ashlr-runs) untouched.
    result = await (runsDir === undefined ? read(pool) : read(pool, runsDir));
  } catch {
    return unavailable();
  }
  // A named pool binds the receipt to that exact identifier: only rows
  // carrying it may stand as selected evidence, so a reader that answers
  // with a different pool's fresh row can never satisfy this probe, and an
  // unrelated row's garbage metadata can never fail it either. Two or more
  // matching rows are ambiguous evidence — the unavailable receipt rather
  // than a silently chosen authoritative row — while zero matching rows is
  // the empty-evidence exit the envelope reports below.
  if (pool !== undefined) {
    const selected = result.readings.filter(view => view.pool === pool);
    if (selected.length > 1) return unavailable();
    result = { ...result, readings: selected };
  }
  // The evidence boundary refuses stale-age metadata that cannot survive the
  // receipt: JSON.stringify renders a nonfinite age or threshold as null —
  // the same shape as the legitimate missing-reading age — while the fresh
  // verdict trusts view.stale alone. A measured zero age and a null
  // missing-reading age stay valid.
  if (!Number.isFinite(result.staleAfterSeconds) || result.staleAfterSeconds <= 0
    || result.readings.some(view => view.ageSeconds !== null
      && (!Number.isFinite(view.ageSeconds) || view.ageSeconds < 0))) {
    return unavailable();
  }
  const freshness = maxAgeSeconds === undefined ? undefined : {
    maxAgeSeconds,
    satisfied: result.readings.length > 0 && result.readings.every(view =>
      !!view.reading && !view.stale && view.ageSeconds !== null && view.ageSeconds <= maxAgeSeconds),
    rows: result.readings.map(view => ({
      pool: oneLine(view.pool),
      satisfied: !!view.reading && !view.stale && view.ageSeconds !== null && view.ageSeconds <= maxAgeSeconds,
      ageSeconds: view.ageSeconds,
    })),
  };
  const exitCode = (freshness !== undefined && !freshness.satisfied) || (pool !== undefined && result.readings.length === 0)
    || result.readings.some(view => !view.reading || view.stale) ? 1 : 0;
  if (json) {
    const body = sanitizePublicJson(result) as typeof result;
    // The same versioned read-only receipt family as the refusals above, so a
    // bus consumer recognizes success without guessing from payload keys. Only
    // the two contract payload keys cross the boundary — extra top-level reader
    // properties can never forge the markers or leak into the public envelope.
    console.log(JSON.stringify({
      schema: 'fleet.pool-readings.v1', readOnly: true,
      readings: body.readings, staleAfterSeconds: body.staleAfterSeconds,
      ...(freshness === undefined ? {} : { freshness }),
    }));
    return exitCode;
  }
  const lines = result.readings.map(view => {
    const label = view.reading
      ? `${view.reading.pct}% used · age ${view.ageSeconds}s · reset ${view.reading.reset_at} (Unix seconds) · ${oneLine(view.reading.src)}`
      : `${oneLine(view.error ?? 'reading unavailable')} · age unknown`;
    return `${oneLine(view.pool)}: ${label} · ${view.stale ? 'stale' : 'fresh'} (stale after ${result.staleAfterSeconds / 3600}h)`;
  });
  if (freshness !== undefined) lines.push(`Age budget ${freshness.maxAgeSeconds}s: ${freshness.satisfied ? 'satisfied' : 'not satisfied'}.`);
  console.log(lines.join('\n') || 'No readings recorded.');
  return exitCode;
}
