/** Read-only report; never edits queue state or launches jobs. */
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { queueDeadHeads, ledgerDeadHeadSkips } from '../core/fleet/queue-dead-heads.js';
import { parseReadyTsv } from '../core/fleet/lane-console.js';
import { jobsTailNote, readJobsTail } from '../core/fleet/report-ledger.js';

const usage = `ashlr fleet dead-heads [--json] [--root PATH] [--cap N]
Read-only skip evidence; positions are one-based per lane. Default cap: 4 launchable lines. Default root: ASHLR_RUNS_DIR or ~/.ashlr-runs.
Reads only the newest 2 MiB of metrics/jobs.jsonl for ledger skip verdicts and reports ledgerTruncated when older rows were cut.`;

/** router-queue.md is append-mostly Markdown history; same 32 MiB bound the other market readers use. */
const ROUTER_QUEUE_MAX_BYTES = 32 * 1024 * 1024;
/** The jobs-ledger verdict fold reads the same retained tail report-ledger defaults to. */
const LEDGER_TAIL_BYTES = 2 * 1024 * 1024;

async function readText(path: string, limit: number): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error('unavailable');
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > limit) throw new Error('unavailable');
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally { await file.close(); }
}

export async function cmdFleetDeadHeads(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(usage);
    return 0;
  }
  let root = process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs');
  let cap = 4;
  let json = false;
  // --json can sit after the flag that fails, so the usage refusal reads it
  // off raw argv — the same rule fleet supply's work mode follows. The report
  // envelope is the one the queue-read failure already emits; text mode keeps
  // the exit-2 contract but now names the usage like every sibling report.
  const usageFail = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: 'fleet.dead-heads.v1', readOnly: true, error: usage.split('\n')[0] }));
    console.error(usage);
    return 2;
  };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json' && !json) json = true;
    else if (args[i] === '--root' && args[i + 1] && !args[i + 1]!.startsWith('--')) root = resolve(args[++i]!);
    else if (args[i] === '--cap' && /^[1-9]\d*$/.test(args[i + 1] ?? '')) cap = Number(args[++i]);
    else return usageFail();
  }
  if (!Number.isSafeInteger(cap)) return usageFail();
  try {
    for (const dir of [root, join(root, 'queue'), join(root, 'queue/run')]) {
      if (!(await lstat(dir)).isDirectory()) throw new Error('unavailable');
    }
    const [ready, routerQueue] = await Promise.all([
      readText(join(root, 'queue/ready.tsv'), 2 * 1024 * 1024),
      readText(join(root, 'queue/router-queue.md'), ROUTER_QUEUE_MAX_BYTES).catch(() => ''),
    ]);
    const reasons = new Map<string, string>();
    for (const row of parseReadyTsv(ready, routerQueue).rows) {
      if (!row.id || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(row.id) || /^PARKED-/i.test(row.pool) || reasons.has(row.id)) continue;
      try { reasons.set(row.id, await readText(join(root, 'queue/run', `${row.id}.skipped-empty`), 4096)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    // The live dispatcher records empty-gate skips as jobs.jsonl events, not
    // marker files; its newest verdict per job overrides (or vetoes) markers.
    const ledger = await readJobsTail(join(root, 'metrics', 'jobs.jsonl'), LEDGER_TAIL_BYTES);
    if (ledger.text !== null) {
      for (const [id, verdict] of ledgerDeadHeadSkips(ledger.text)) {
        if (verdict.dead) reasons.set(id, verdict.reason ?? 'skipped_empty');
        else reasons.delete(id);
      }
    }
    const result = { schema: 'fleet.dead-heads.v1', perLaneCap: cap, ledgerTruncated: ledger.truncated, lanes: queueDeadHeads(ready, reasons, cap, routerQueue) };
    const note = jobsTailNote(ledger.truncated, LEDGER_TAIL_BYTES);
    console.log(json ? JSON.stringify(result) : [
      ...(note === null ? [] : [note]),
      ...result.lanes.map(lane =>
        `${lane.lane}: ${lane.deadLines.length} dead lines; first launchable ${lane.firstLaunchablePosition ?? 'none'}; ${lane.roundsLost} rounds lost\n` +
        lane.deadLines.map(line => `  ${line.position}. ${line.job}: ${line.reason}`).join('\n')),
    ].join('\n'));
    return 0;
  } catch {
    // --json still answers with the report envelope: no lanes key, an error
    // reason, exit 1 — the same shape the unfed/lane-starve family uses.
    if (json) console.log(JSON.stringify({ schema: 'fleet.dead-heads.v1', readOnly: true, error: 'queue evidence unavailable' }));
    console.error('fleet dead-heads: queue evidence unavailable');
    return 1;
  }
}
