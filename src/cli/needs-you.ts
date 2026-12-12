/**
 * `phm needs-you`: the short list of what truly waits on Mason, and one verb
 * that lets the fleet clear everything else. Thin: logic in core/needs-you.
 */
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameNeedsYouList } from '../core/agents/bus-cli-adapters.js';
import {
  batchNeedsYou, listNeedsYou, NEEDS_YOU_LIMIT_MAX, needsYouContains, readNeedsYouAudit, resolveAutoNeedsYou,
  type NeedsYouItem, type NeedsYouList, type NeedsYouListFilter, type NeedsYouOptions,
} from '../core/needs-you/index.js';

export const NEEDS_YOU_USAGE = `Usage: phm needs-you [--class hard_limit|auto] [--contains <text>] [--id <nm-id|ref>] [--limit <1-${NEEDS_YOU_LIMIT_MAX}>] [--frame <cli>] [--json] [--runs-dir DIR]
       phm needs-you resolve --auto [--dry-run] [--json] [--runs-dir DIR]
       phm needs-you batch [--frame <cli>] [--json] [--runs-dir DIR]
       phm needs-you log [--frame <cli>] [--json]
  Lists open items with their class: hard_limit (secrets, money, a send outside
  the team, deleting data, or a password/2FA/device approval) waits on you;
  auto is ordinary work. The list read alone takes the item filters — they
  compose conjunctively like every other bus and comms read: --class keeps one
  bucket, --contains keeps items whose id, ref, title, reason, forward action
  or answer command carry the text as a case-insensitive substring, --id keeps
  the one item whose ledger id or short ref strictly equals it, and --limit
  caps each bucket; counts always report the unfiltered open totals, so a
  filtered read never passes a slice off as the whole set. resolve --auto takes
  each auto item's forward action and writes an audit record; --dry-run shows
  the same records and changes nothing. batch puts every item that needs you
  into one message with a one-word reply each. log lists the audit records.
  --frame <cli> (${BUS_CLIS.join(', ')}) prints the list, batch or log read as
  one bounded block marked untrusted under BEGIN/END UNTRUSTED NEEDS-YOU LIST
  markers — data only, never execution authority — with --json carrying it as
  framed beside the full read; it applies to the reads only, never resolve.`;

export interface NeedsYouCliDeps extends Pick<NeedsYouOptions, 'now' | 'resolve' | 'bus'> {
  output?: (text: string) => void;
  error?: (text: string) => void;
}

export async function cmdNeedsYou(args: string[], deps: NeedsYouCliDeps = {}): Promise<number> {
  const output = deps.output ?? ((text: string) => console.log(text));
  const error = deps.error ?? ((text: string) => { process.stderr.write(`${text}\n`); });
  if (args.some(arg => arg === '--help' || arg === '-h')) { output(NEEDS_YOU_USAGE); return 0; }
  const verb = args[0] === 'resolve' || args[0] === 'log' || args[0] === 'batch' ? args[0] : 'list';
  const flags = new Set<string>();
  let runsDir: string | undefined;
  let frameValue: string | undefined;
  let filter: NeedsYouListFilter | undefined;
  for (let i = verb === 'list' ? 0 : 1; i < args.length; i++) {
    const arg = args[i]!, next = args[i + 1];
    if (arg === '--runs-dir' && runsDir === undefined && next && !next.startsWith('-')) { runsDir = next; i++; continue; }
    if (arg === '--frame' && verb !== 'resolve' && frameValue === undefined && next && !next.startsWith('-')) { frameValue = next; i++; continue; }
    // The item filters belong to the list read alone — resolve, batch and log
    // must always see the whole open set, so they fall through to `allowed`
    // and are refused there like any other unknown flag.
    if (verb === 'list' && next !== undefined && !next.startsWith('-')) {
      if (arg === '--class' && filter?.cls === undefined) {
        if (next === 'hard_limit' || next === 'auto') { filter = { ...filter, cls: next }; i++; continue; }
        error(NEEDS_YOU_USAGE); return 2;
      }
      if (arg === '--contains' && filter?.contains === undefined) {
        const needle = needsYouContains(next);
        if (needle === null || needle === undefined) { error(NEEDS_YOU_USAGE); return 2; }
        filter = { ...filter, contains: needle }; i++; continue;
      }
      if (arg === '--id' && filter?.id === undefined) {
        if (next.trim() === '' || next.length > 128) { error(NEEDS_YOU_USAGE); return 2; }
        filter = { ...filter, id: next }; i++; continue;
      }
      if (arg === '--limit' && filter?.limit === undefined) {
        const n = /^\d+$/.test(next) ? Number(next) : NaN;
        if (!(n >= 1 && n <= NEEDS_YOU_LIMIT_MAX)) { error(NEEDS_YOU_USAGE); return 2; }
        filter = { ...filter, limit: n }; i++; continue;
      }
    }
    const allowed = verb === 'resolve' ? ['--json', '--auto', '--dry-run'] : ['--json'];
    if (!allowed.includes(arg) || flags.has(arg)) { error(NEEDS_YOU_USAGE); return 2; }
    flags.add(arg);
  }
  const frame = frameValue !== undefined && (BUS_CLIS as readonly string[]).includes(frameValue)
    ? frameValue as BusCli : undefined;
  if (frameValue !== undefined && frame === undefined) { error(NEEDS_YOU_USAGE); return 2; }
  const json = flags.has('--json');
  const options: NeedsYouOptions = { runsDir, now: deps.now, resolve: deps.resolve, bus: deps.bus };

  if (verb === 'resolve') {
    if (!flags.has('--auto')) { error('Say --auto: only auto items resolve without you.'); return 2; }
    const report = resolveAutoNeedsYou({ ...options, dryRun: flags.has('--dry-run') });
    if (json) output(JSON.stringify(report));
    else if (report.ledger === 'unavailable') error('The needs-you list could not be read.');
    else output([
      ...report.resolved.map(r => `${report.dryRun ? 'would' : 'done'}: ${r.action} — ${r.item.title}`),
      ...report.failed.map(f => `failed: ${f.id} — ${f.error}`),
      `${report.resolved.length} ${report.dryRun ? 'would resolve' : 'resolved'}, ${report.failed.length} failed, ${report.hardLimit} still need you.`,
    ].join('\n'));
    return report.ledger === 'unavailable' || report.failed.length ? 1 : 0;
  }

  if (verb === 'batch') {
    const batch = batchNeedsYou(options);
    // An unavailable ledger is the read's own error: no framed block, never
    // an invented empty batch — the same rule every other bus read's
    // --frame applies to a read that cannot complete.
    const framed = frame !== undefined && batch.ledger !== 'unavailable'
      ? frameNeedsYouList(frame, [`needs-you batch ledger=${batch.ledger} count=${batch.count}`,
        ...(batch.message ? batch.message.split('\n') : ['Nothing needs you.'])])
      : undefined;
    if (json) output(JSON.stringify(framed === undefined ? batch : { ...batch, framed }));
    else if (batch.ledger === 'unavailable') error('The needs-you list could not be read.');
    else output(framed ?? (batch.message || 'Nothing needs you.'));
    return batch.ledger === 'unavailable' ? 1 : 0;
  }

  if (verb === 'log') {
    const records = readNeedsYouAudit(options);
    const lines = records.length ? records.map(r => r.result === 'failed'
      ? `${r.at}  FAILED ${r.action} — ${r.item.title}${r.error ? ` (${r.error})` : ''}`
      : `${r.at}  ${r.action} — ${r.item.title}`) : ['Nothing resolved automatically yet.'];
    const framed = frame !== undefined
      ? frameNeedsYouList(frame, [`needs-you audit records=${records.length}`, ...lines])
      : undefined;
    if (json) output(JSON.stringify(framed === undefined
      ? { schema: 'phantom.needs-you.log.v1', count: records.length, records }
      : { schema: 'phantom.needs-you.log.v1', count: records.length, records, framed }));
    else output(framed ?? lines.join('\n'));
    return 0;
  }

  const list = listNeedsYou(options, filter);
  const framed = frame !== undefined && list.ledger !== 'unavailable'
    ? frameNeedsYouList(frame, needsYouListFrameLines(list))
    : undefined;
  if (json) { output(JSON.stringify(framed === undefined ? list : { ...list, framed })); return list.ledger === 'unavailable' ? 1 : 0; }
  if (list.ledger === 'unavailable') { error('The needs-you list could not be read.'); return 1; }
  if (framed !== undefined) { output(framed); return 0; }
  output(needsYouItemLines(list).join('\n'));
  return 0;
}

/** `class=auto contains="x" id=nm-… limit=5` — the filter spec a filtered read
 *  names on its head line and inside the --frame block. */
function needsYouFilterSpec(filter: NeedsYouListFilter): string {
  return [
    filter.cls === undefined ? null : `class=${filter.cls}`,
    filter.contains === undefined ? null : `contains="${filter.contains}"`,
    filter.id === undefined ? null : `id=${filter.id}`,
    filter.limit === undefined ? null : `limit=${filter.limit}`,
  ].filter((s): s is string => s !== null).join(' ');
}

const needsYouItemLine = (item: NeedsYouItem, n: number): string =>
  `  ${n + 1}. ${item.title} (${item.reason}) — ${item.answers.join(' / ')}: ${item.answer}`;

/** The rows the human read and the --frame block share. Unfiltered keeps the
 *  original short list — hard-limit items with answers, auto items as a count
 *  only. A filtered read names the filter and the honest match totals first,
 *  then each bucket's matched items; an empty bucket names its open count
 *  rather than claiming nothing is open. */
function needsYouItemLines(list: NeedsYouList): string[] {
  if (list.filter === undefined) {
    const lines = list.hardLimit.length
      ? [`${list.hardLimit.length} need you:`, ...list.hardLimit.map(needsYouItemLine)]
      : ['Nothing needs you.'];
    if (list.auto.length) lines.push(`${list.auto.length} the fleet can handle: phm needs-you resolve --auto`);
    return lines;
  }
  const openTotal = list.counts.hardLimit + list.counts.auto;
  const lines = [`needs-you ${needsYouFilterSpec(list.filter)} — ${list.matched ?? 0} of ${openTotal} open items match` +
    `${(list.omitted ?? 0) > 0 ? `, ${list.omitted} omitted by --limit` : ''}.`];
  if (openTotal === 0) { lines.push('Nothing needs you.'); return lines; }
  if (list.hardLimit.length) {
    lines.push(`${list.hardLimit.length} of ${list.counts.hardLimit} hard-limit items match:`);
    lines.push(...list.hardLimit.map(needsYouItemLine));
  } else if (list.counts.hardLimit > 0) {
    lines.push(`No hard-limit items match the filter (${list.counts.hardLimit} open).`);
  }
  if (list.auto.length) {
    lines.push(`${list.auto.length} of ${list.counts.auto} auto items match:`);
    lines.push(...list.auto.map(needsYouItemLine));
  } else if (list.counts.auto > 0) {
    lines.push(`No auto items match the filter (${list.counts.auto} open).`);
  }
  return lines;
}

/** The framed list read: a ledger-state head, then the same rows the human read prints. */
function needsYouListFrameLines(list: NeedsYouList): string[] {
  const filterSpec = list.filter === undefined ? '' : ` filter=${needsYouFilterSpec(list.filter)}`;
  const matchSpec = list.filter === undefined ? '' : ` matched=${list.matched ?? 0} omitted=${list.omitted ?? 0}`;
  return [`needs-you ledger=${list.ledger} hardLimit=${list.counts.hardLimit} auto=${list.counts.auto}${filterSpec}${matchSpec}`, ...needsYouItemLines(list)];
}
