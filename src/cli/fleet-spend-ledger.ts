/** phm fleet spend-ledger: read-only view of a recorded coding-pool spend ledger. */
import { isAbsolute } from 'node:path';
import { sanitizePublicJson } from '../core/util/public-json.js';
import { scrubSecrets } from '../core/util/scrub.js';
import {
  readSpendLedger,
  SPEND_LEDGER_MAX_BYTES,
  SPEND_LEDGER_MAX_ROWS,
  type SpendDecision,
  type SpendLedgerRead,
} from '../core/providers/coding-cli/ledger.js';

export const FLEET_SPEND_LEDGER_SCHEMA = 'fleet.spend-ledger.v1';

function oneLine(value: string): string {
  return scrubSecrets(value.replace(/[\p{Cc}\p{Cf}]/gu, ' ')).replace(/\s+/g, ' ').trim().slice(0, 200);
}

const USAGE = `Usage: phm fleet spend-ledger --file <absolute-jsonl-path> [--json]
Optional: --pool <id> selects an exact, case-sensitive pool ID (1-128 ASCII letters, digits, dot, underscore or hyphen; starts with a letter or digit).
Read recorded coding-pool spend decisions from one explicit local JSONL file. Read-only:
it never appends, reweights, routes, calls the network or grants spending permission.
Shows verification, CI, merge, quota and cost as recorded; a null quota or cost stays unknown.
Cost is in the pool's own unit: it is not converted to dollars and no remaining percentage is inferred.
Account identifiers and malformed lines are never printed; invalid lines are only counted.
Ceilings: reads the first ${SPEND_LEDGER_MAX_BYTES} bytes and lists the first ${SPEND_LEDGER_MAX_ROWS} valid rows; truncation is reported.
Exit 1 when the selected pool has no listed observation; 2 on bad usage or when the file is missing or unreadable (unavailable).
An empty readable file is valid: status "empty".`;

const sum = (values: Array<number | null>) => {
  const known = values.filter((v): v is number => v !== null);
  const total = known.length ? known.reduce((a, b) => a + b, 0) : null;
  return total !== null && !Number.isFinite(total)
    ? { known: known.length, unknown: values.length - known.length, total: null, reason: 'overflow' as const }
    : { known: known.length, unknown: values.length - known.length, total };
};

/** Public row: account identifiers are dropped. */
const publicRow = (r: SpendDecision) => ({
  ts: r.ts, ...(r.repo !== undefined ? { repo: r.repo, pr: r.pr } : {}), poolId: r.poolId, billing: r.billing,
  balanceKnown: r.balanceKnown, expiryKnown: r.expiryKnown, complexity: r.complexity, risk: r.risk,
  backend: r.backend, model: r.model, escalations: r.escalations, verification: r.verification, ci: r.ci,
  merged: r.merged, timeMs: r.timeMs, quota: r.quota, cost: r.cost,
});

export function buildSpendLedgerReport(file: string, read: SpendLedgerRead, pool?: string) {
  const rows = pool === undefined ? read.rows : read.rows.filter((r) => r.poolId === pool);
  const groups = new Map<string, SpendDecision[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.poolId, row.billing]);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const pools = [...groups.values()].map((group) => ({
    poolId: group[0]!.poolId, billing: group[0]!.billing,
    quota: sum(group.map((r) => r.quota)), cost: sum(group.map((r) => r.cost)),
  })).sort((a, b) => a.poolId < b.poolId ? -1 : a.poolId > b.poolId ? 1 : a.billing < b.billing ? -1 : a.billing > b.billing ? 1 : 0);
  const total = (values: Array<number | null>) => {
    const result = sum(values);
    return pools.length > 1 ? { ...result, total: null, reason: 'mixed-pool-units' as const } : result;
  };
  return {
    schema: FLEET_SPEND_LEDGER_SCHEMA,
    readOnly: true as const,
    status: read.fileBytes === 0 ? 'empty' as const : 'ok' as const,
    source: { path: file, asOf: new Date(read.mtimeMs).toISOString(), fileBytes: read.fileBytes, bytesRead: read.bytesRead },
    limits: { maxBytes: SPEND_LEDGER_MAX_BYTES, maxRows: SPEND_LEDGER_MAX_ROWS },
    truncated: { bytes: read.bytesTruncated, rows: read.rowsTruncated },
    evidence: read.invalidRows > 0 || read.bytesTruncated || read.rowsTruncated ? 'degraded' as const : 'complete' as const,
    counts: { valid: read.validRows, invalid: read.invalidRows, listed: read.rows.length },
    ...(pool === undefined ? {} : { selection: { pool, matched: rows.length, listed: rows.length,
      observation: rows.length ? 'observed' as const : 'unknown' as const,
      coverage: read.bytesTruncated || read.rowsTruncated ? 'inconclusive' as const : 'listed' as const } }),
    measured: {
      merged: rows.filter((r) => r.merged).length,
      verificationPassed: rows.filter((r) => r.verification === 'passed').length,
      ciPassed: rows.filter((r) => r.ci === 'passed').length,
      basis: 'listed-rows' as const,
      quota: total(rows.map((r) => r.quota)),
      cost: total(rows.map((r) => r.cost)),
      pools,
    },
    rows: rows.map(publicRow),
  };
}

export async function cmdFleetSpendLedger(args: string[]): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { console.log(USAGE); return 0; }
  let file: string | undefined;
  let pool: string | undefined;
  let json = false;
  // --json can sit after the flag that fails, so the usage refusal reads it
  // off raw argv — the same rule the unfed/lane-starve report family
  // follows. The report envelope is the one the sibling read reports emit.
  const usageFail = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: FLEET_SPEND_LEDGER_SCHEMA, readOnly: true, error: USAGE.split('\n')[0] }));
    console.error(USAGE);
    return 2;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--json') json = true;
    else if (a === '--file' && file === undefined && args[i + 1] !== undefined) file = args[++i];
    else if (a === '--pool' && pool === undefined && args[i + 1] !== undefined) pool = args[++i];
    else if (a.startsWith('--file=') && file === undefined) file = a.slice('--file='.length);
    else return usageFail();
  }
  if (pool !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(pool)) return usageFail();
  if (!file || !isAbsolute(file)) return usageFail();
  let read: SpendLedgerRead;
  try {
    read = readSpendLedger(file);
  } catch {
    const message = 'Spend ledger is unavailable: the file is missing or unreadable.';
    if (json) console.log(JSON.stringify(sanitizePublicJson({ schema: FLEET_SPEND_LEDGER_SCHEMA, readOnly: true, status: 'unavailable', source: { path: file }, error: message })));
    else console.error(message);
    return 2;
  }
  const report = buildSpendLedgerReport(file, read, pool);
  const exitCode = pool !== undefined && report.rows.length === 0 ? 1 : 0;
  if (json) { console.log(JSON.stringify(sanitizePublicJson(report))); return exitCode; }
  const show = (n: number | null) => (n === null ? 'unknown' : String(n));
  console.log(`Spend ledger ${oneLine(file)} (as of ${report.source.asOf}): ${report.status}`);
  console.log(`Evidence: ${report.evidence}.`);
  console.log(`${report.counts.valid} valid, ${report.counts.invalid} invalid lines, ${report.counts.listed} listed.`);
  if (report.truncated.bytes) console.log(`Truncated: read ${report.source.bytesRead} of ${report.source.fileBytes} bytes.`);
  if (report.truncated.rows) console.log(`Truncated: listing the first ${SPEND_LEDGER_MAX_ROWS} valid rows.`);
  if (report.selection) {
    console.log(`Pool ${oneLine(report.selection.pool)}: ${report.selection.listed} listed observations; ${report.selection.observation}.`);
    if (report.selection.coverage === 'inconclusive') console.log('Selection is inconclusive: the source was truncated.');
  }
  if (report.status === 'empty' && pool === undefined) console.log('The file is empty: no spend recorded.');
  for (const r of report.rows) {
    const id = r.repo !== undefined ? ` ${oneLine(r.repo)}#${r.pr}` : '';
    console.log(`${oneLine(r.ts)}${id} ${oneLine(r.poolId)} ${r.billing} verify=${r.verification} ci=${r.ci} merged=${r.merged} quota=${show(r.quota)} cost=${show(r.cost)} (pool unit)`);
  }
  return exitCode;
}
