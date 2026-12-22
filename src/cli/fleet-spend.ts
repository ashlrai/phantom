/** Same as phm spend [--json]: is every pool spent before it resets or expires. */
import { sanitizePublicJson } from '../core/util/public-json.js';
import { refuseUsage } from './errors.js';
import { readUsageSpend, spendLabel, USAGE_SPEND_SCHEMA, type SpendRow, type SpendSnapshot } from '../core/usage/spend.js';

const usage = `Usage: phm spend [--json]
Are we spending every pool before it resets or expires? One sentence, then one line per pool:
status (on-pace, behind, exhausted or unknown), used, burn per hour, projected unused, time left.
The pool that will waste the most comes first. Unknown stays unknown. Read-only.
Same command: phm usage spend [--json] and phm fleet spend [--json].
--json prints usage.spend.v1 {schema,v,asOf,headline,pools:[{pool,unit,status,usedPercent,resetAt,hoursLeft,burnPerHour,projectedUnusedPercent,remainingUsd,projectedUnusedUsd,reason}]}`;
const show = (n: number | null, unit: string): string => n === null ? 'unknown' : `${Math.round(n * 100) / 100}${unit}`;

/** One plain line per pool: status word, then used, burn per hour, projected unused, countdown and reset time when measured. */
export function spendLine(row: SpendRow): string {
  const gift = row.unit === 'usd';
  const status = row.status === 'behind' ? 'behind (will waste)' : row.reason !== null ? `${row.status} (${row.reason})` : row.status;
  // Nothing measured: the status word and its reason are the whole line.
  if (row.usedPercent === null && row.remainingUsd === null && row.resetsIn === null) return `${spendLabel(row)}: ${status}`;
  const used = gift && row.remainingUsd !== null ? `${row.remainingUsd} USD left (${show(row.usedPercent, '%')} used)` : `${show(row.usedPercent, '%')} used`;
  const unused = gift ? show(row.projectedUnusedUsd, ' USD') : show(row.projectedUnusedPercent, '%');
  const when = row.resetsIn === null ? 'unknown' : `in ${row.resetsIn} (${row.resetAt})`;
  return `${spendLabel(row)}: ${status} · ${used} · burn ${show(row.burnPerHour, gift ? ' USD/h' : '%/h')}`
    + ` · ${unused} unused at ${gift ? 'expiry' : 'reset'} · ${gift ? 'expires' : 'resets'} ${when}`;
}

export async function cmdFleetSpend(args: string[], read: () => Promise<SpendSnapshot> = () => readUsageSpend()): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { console.log(usage); return 0; }
  // --json still answers with the report envelope — read off raw argv since
  // the refusal can fire before a later --json token is consumed — so a
  // --json consumer never parses the stderr usage text for the verdict. The
  // report schema is shared by `phm spend`, `phm usage spend` and
  // `phm fleet spend`, so the envelope names no command spelling.
  if (args.length > 1 || (args[0] !== undefined && args[0] !== '--json')) {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: USAGE_SPEND_SCHEMA, readOnly: true, error: usage.split('\n')[0] }));
    return refuseUsage('spend', args, usage);
  }
  let spend: SpendSnapshot;
  try {
    spend = await read();
  } catch {
    // A rejected read is a failed receipt, not a crash: answer unavailable in
    // the same envelope shape as the usage refusal. The thrown error is
    // dropped on purpose — its message can carry paths or account identifiers.
    const message = 'Spend report unavailable: the usage read failed.';
    if (args[0] === '--json') console.log(JSON.stringify({ schema: USAGE_SPEND_SCHEMA, readOnly: true, error: message }));
    else console.error(message);
    return 2;
  }
  const publicSpend = sanitizePublicJson(spend) as SpendSnapshot;
  if (args[0] === '--json') console.log(JSON.stringify(publicSpend, null, 2));
  else for (const line of [publicSpend.headline, ...publicSpend.pools.map(spendLine)]) {
    console.log(line.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' '));
  }
  return 0;
}
