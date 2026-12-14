/** `ashlr fleet orchestration-read` — the leader orchestration journal on the
 * fleet surface: the same `readOrchestrationJournal` projection the
 * `fleet_orchestration_read` MCP tool, `phm fleet orchestrate`'s journal and
 * the improve lane's orchestration backlog read, so the surfaces can never
 * disagree. An agent confined to `ashlr fleet` no longer has to reach for an
 * MCP server or shell out to read "which specialist was assigned which job,
 * which reservations are still unresolved": the read answers with every
 * receipt newest `assignedAt` first, the global per-status counts over the
 * whole journal and the uncapped `unresolved` reserved list — a filtered or
 * capped page never passes as the whole journal. `--status`, `--job` and
 * `--limit` apply the identical bounds the MCP arguments enforce (status one
 * of reserved|admitted|complete, job at most 64 chars, limit 1–100 default
 * 25), validated before any store read. The roster directory stays
 * server-owned at `~/.ashlr-runs/queue/specialists` — no `--root`, `--dir`,
 * path, cwd or clock retarget exists here any more than it does on the MCP
 * tool. Output is the orchestration-read document verbatim —
 * `schemaVersion`, `authority: 'none'`, `source` (`missing` is a
 * verified-empty journal, `ok` a read one), `total`, `truncated`, `counts`,
 * `unresolved` and the `receipts` page — so `--json` prints it compact and
 * the default prints it pretty; a present-but-corrupt or schema-invalid
 * journal answers unavailable on stderr (the standard `--json` command
 * envelope on stdout) and exits 1, never an invented empty page. Receipts
 * are routing metadata — job, lane, specialist and delivery refs, never
 * message bodies — and the read writes nothing, locks nothing and grants no
 * assignment, dispatch or delivery authority. Exit 0 read, 1 unavailable,
 * 2 usage. */
import {
  DEFAULT_ORCHESTRATION_READ_LIMIT, MAX_ORCHESTRATION_READ_LIMIT,
  ORCHESTRATION_READ_STATUSES,
  type OrchestrationJournalRead, type OrchestrationReadStatus,
} from '../core/fleet/orchestration-journal.js';
import { readOrchestrationJournal, type OrchestrationJournalReadDeps } from '../core/fleet/orchestration-read.js';

const usage = `Usage: ashlr fleet orchestration-read [--status <${ORCHESTRATION_READ_STATUSES.join('|')}>] [--job <id>] [--limit <1-${MAX_ORCHESTRATION_READ_LIMIT}>] [--json] [--help]
Read the leader orchestration journal — specialist assignment receipts newest
assignedAt first, with global status counts and every unresolved reserved
receipt. Missing state reports source:missing; a corrupt journal is
unavailable, never an invented empty page. Read-only; writes nothing.`;

/** The job-id bound the MCP schema and writer schema share. */
const JOB_MAX = 64;

export async function cmdFleetOrchestrationRead(
  args: string[], deps: OrchestrationJournalReadDeps = {},
): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  const json = args.includes('--json');
  const fail = (code: 'usage' | 'unavailable', message: string, fix: string): number => {
    if (json) console.log(JSON.stringify({ schemaVersion: 1, command: 'orchestration-read', readOnly: true,
      error: { code, message, fix } }));
    console.error(message);
    return code === 'usage' ? 2 : 1;
  };
  const usageFail = (): number => fail('usage', usage, 'Run: ashlr fleet orchestration-read --help');
  let status: OrchestrationReadStatus | undefined;
  let job: string | undefined;
  let limit = DEFAULT_ORCHESTRATION_READ_LIMIT;
  let limitSeen = false, statusSeen = false, jobSeen = false, jsonSeen = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') { if (jsonSeen) return usageFail(); jsonSeen = true; continue; }
    if (!arg.startsWith('-')) return usageFail();
    const value = args[++i];
    if (value === undefined || value.startsWith('--')) return usageFail();
    if (arg === '--status' && !statusSeen) {
      statusSeen = true;
      if (!ORCHESTRATION_READ_STATUSES.includes(value as OrchestrationReadStatus)) return usageFail();
      status = value as OrchestrationReadStatus;
    } else if (arg === '--job' && !jobSeen) {
      jobSeen = true;
      if (value.length > JOB_MAX) return usageFail();
      job = value;
    } else if (arg === '--limit' && !limitSeen && /^[0-9]+$/.test(value)) {
      limitSeen = true;
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_ORCHESTRATION_READ_LIMIT) return usageFail();
      limit = parsed;
    } else return usageFail();
  }
  let result: OrchestrationJournalRead;
  try {
    result = await readOrchestrationJournal({ limit, ...(status === undefined ? {} : { status }), ...(job === undefined ? {} : { job }) }, deps);
  } catch {
    return fail('unavailable', 'Orchestration journal unavailable; inspect the specialist roster store.',
      'Run: ashlr fleet orchestration-read --help');
  }
  console.log(json ? JSON.stringify(result) : JSON.stringify(result, null, 2));
  return 0;
}
