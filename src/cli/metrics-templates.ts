import { parseRouterFeed, rankTemplates, type RouterFeed } from '../core/metrics/templates.js';

const USAGE = 'Usage: phm metrics templates [--stdin] [--json]';
const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const NO_SNAPSHOT: RouterFeed = { schemaVersion: 1, available: false, jobs: [] };

interface TemplateIo {
  out: (line: string) => void;
  /** Human-mode refusals go here so stdout carries only the report; --json keeps its error object on stdout. */
  err: (line: string) => void;
  stdin?: AsyncIterable<string | Uint8Array>;
}

async function readSnapshot(input: AsyncIterable<string | Uint8Array>): Promise<RouterFeed> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_INPUT_BYTES) throw new Error('Router snapshot exceeds 16 MiB');
    chunks.push(bytes);
  }
  return parseRouterFeed(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

export async function cmdMetricsTemplates(args: string[], io: TemplateIo): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    io.out(USAGE + '\nRank template outcomes from a version 1 router snapshot on stdin.');
    return 0;
  }

  const json = args.includes('--json');
  function invalid(error: string): number {
    if (json) io.out(JSON.stringify({ error }));
    else io.err(error);
    return 2;
  }
  if (new Set(args).size !== args.length || args.some(arg => arg !== '--json' && arg !== '--stdin')) {
    return invalid(USAGE);
  }

  let feed = NO_SNAPSHOT;
  if (args.includes('--stdin')) {
    try {
      feed = await readSnapshot(io.stdin ?? process.stdin);
    } catch {
      return invalid('Invalid router snapshot');
    }
  }
  const report = rankTemplates(feed);
  if (json) {
    io.out(JSON.stringify(report, null, 2));
  } else if (!feed.available) {
    io.out('Template metrics unavailable. Pipe a router snapshot into phm metrics templates --stdin.');
  } else {
    const rows = report.templates.map(row =>
      `${row.template}  ${row.merged}/${row.completed} merged, ${row.empty} empty, ${row.incomplete} incomplete, ${row.failed} failed, ${row.pending} pending (${row.recommendation})`);
    const rankings = [
      ['Merged impact per million tokens', report.rankings.mergedImpactPerToken],
      ['Merge rate', report.rankings.mergeRate],
      ['Empty or incomplete rate', report.rankings.emptyOrIncompleteRate],
    ] as const;
    io.out([
      `Template metrics (at least ${report.minimumCompletedJobs} completed jobs to rank)`,
      ...rows,
      ...rankings.map(([label, names]) => `${label}: ${names.join(', ') || 'unavailable'}`),
    ].join('\n'));
  }
  return 0;
}
