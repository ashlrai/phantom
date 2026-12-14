import { GENERATOR_YIELD_GENERATION_TAIL_BYTES, GENERATOR_YIELD_JOBS_TAIL_BYTES, readGeneratorYield, type GeneratorYieldReport } from '../core/queue/generator-yield.js';
import { queueFail } from './queue-envelope.js';

const HELP = 'Usage: phm queue yield [--since 24h] [--json]';

const mib = (bytes: number): string => `${bytes / (1024 * 1024)} MiB`;

/** One coverage line per journal whose retained tail was cut, so partial
 * window counts are never read as the whole history (the same disclosure
 * phm lanes yield prints as ledgerTruncated). */
function coverageNotes(report: GeneratorYieldReport): string[] {
  const notes: string[] = [];
  if (report.jobsTruncated) notes.push(`Job history covered only the newest ${mib(GENERATOR_YIELD_JOBS_TAIL_BYTES)} of metrics/jobs.jsonl; older rows were not counted.`);
  if (report.generationTruncated) notes.push(`Generation decisions covered only the newest ${mib(GENERATOR_YIELD_GENERATION_TAIL_BYTES)} of metrics/generation.jsonl; older rows were not counted.`);
  return notes;
}

export async function cmdQueueYield(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { console.log(HELP); return 0; }
  // --json is order-independent: a bad flag before it must still answer the
  // typed envelope, so detection is hoisted above the parse loop.
  const json = args.includes('--json');
  const usage = (message: string): number => queueFail(json, { command: 'yield', code: 'usage', message, readOnly: true });
  let hours = 24, seenSince = false, jsonSeen = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') {
      // A doubled --json is the same doubled-flag mistake every verb parser
      // refuses — never a silently accepted second spelling.
      if (jsonSeen) return usage(HELP);
      jsonSeen = true; continue;
    }
    else if (args[i] === '--since' && !seenSince) {
      seenSince = true;
      const match = /^(\d+(?:\.\d+)?)(h|d)$/.exec(args[++i] ?? '');
      if (!match) return usage('Use --since with hours or days, such as 24h.');
      hours = Number(match[1]) * (match[2] === 'd' ? 24 : 1);
    } else return usage(HELP);
  }
  if (!Number.isFinite(hours) || hours <= 0) return usage('Since must be positive.');
  const report = await readGeneratorYield(undefined, hours);
  if (json) console.log(JSON.stringify(report));
  else if (!report.known) console.log('Generator yield: unknown (job metrics unavailable).');
  else {
    if (!report.generationKnown) console.log('Draft and rejection evidence unavailable.');
    if (!report.jobsKnown) console.log('Launch and PR evidence unavailable.');
    for (const note of coverageNotes(report)) console.log(note);
    console.log('Generator\tDrafted\tRejected\tLaunched\tJobs\tPRs\tMerged\tEmpty rate\tMedian diff lines\tTokens per merged PR');
    for (const r of report.generators) console.log(`${r.generator}\t${r.drafted}\t${r.rejected}\t${r.launched}\t${r.jobs}\t${r.prs}\t${r.merged}\t${r.emptyRate === null ? 'unknown' : `${(r.emptyRate * 100).toFixed(1)}%`}\t${r.medianDiffLines ?? 'unknown'}\t${r.tokensPerMergedPr ?? 'unknown'}`);
    console.log(`Malformed lines skipped: ${report.malformedLines}`);
  }
  return 0;
}
