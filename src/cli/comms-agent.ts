/**
 * `phm comms-agent status|run|drafts [--status pending|sent|all] [--transport <transport>] [--to <recipient>] [--contains <text>] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--id <draft-id>] [--message-id <inbox-message-id>] [--limit <1..200>] [--json]`.
 * `phm comms-agent inbox [--transport <transport>] [--class <class>] [--from <sender>] [--id <message-id>] [--contains <text>] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--limit <n>] [--frame <cli>] [--json]`.
 * `phm comms-agent archive [--transport <transport>] [--class <class>] [--from <sender>] [--id <message-id>] [--contains <text>] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--limit <n>] [--frame <cli>] [--json]`.
 * `phm comms-agent runs [--contains <text>] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--limit <1..200>] [--frame <cli>] [--json]`.
 * `phm comms-agent sends [--transport <transport>] [--to <recipient>] [--contains <text>] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--limit <1..200>] [--dir <runs>] [--json]`.
 * `phm comms-agent intake --file <path|-> [--dir <runs>] [--json]`.
 * Thin handler. The role, triage, intake and send policy live in src/core/comms-agent/.
 */
import { dirname, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import {
  COMMS_DRAFTS_CONTAINS_MAX, COMMS_DRAFTS_LIMIT_MAX, COMMS_DRAFTS_TO_MAX, COMMS_DRAFT_STATUSES,
  COMMS_INBOX_FROM_MAX, COMMS_RUNS_LIMIT_MAX, COMMS_SENDS_LIMIT_MAX, commsArchive, commsDrafts, commsInbox, commsRuns, commsSends, commsStatus, runCommsAgent,
  type CommsDraftsFilter, type CommsDraftStatusFilter, type CommsInboxFilter, type CommsRunsFilter, type CommsSendsFilter,
} from '../core/comms-agent/run.js';
import { isCommsTransport } from '../core/comms-agent/policy.js';
import { MAIL_CLASSES, type MailClass } from '../core/comms-agent/triage.js';
import { commsRunsRoot } from '../core/comms-agent/store.js';
import { COMMS_INTAKE_MAX_FILE_BYTES, intakeCommsInbox } from '../core/comms-agent/intake.js';
import { parseSince } from '../core/fleet/agent-messages.js';
import { readStableRegularFile } from '../core/util/stable-file-read.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameCommsArchive, frameCommsDrafts, frameCommsInbox, frameCommsRuns } from '../core/agents/bus-cli-adapters.js';

const USAGE = `phm comms-agent status [--dir <runs>] [--json]
phm comms-agent run [--lanes <lane,lane>] [--dir <runs>] [--json]
phm comms-agent drafts [--status pending|sent|all] [--transport <transport>] [--to <recipient>] [--contains <text>] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--id <draft-id>] [--message-id <inbox-message-id>] [--limit <1..${COMMS_DRAFTS_LIMIT_MAX}>] [--frame <cli>] [--dir <runs>] [--json]
phm comms-agent inbox [--transport <transport>] [--class <class>] [--from <sender>] [--id <message-id>] [--contains <text>] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--limit <1..${COMMS_DRAFTS_LIMIT_MAX}>] [--frame <cli>] [--dir <runs>] [--json]
phm comms-agent archive [--transport <transport>] [--class <class>] [--from <sender>] [--id <message-id>] [--contains <text>] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--limit <1..${COMMS_DRAFTS_LIMIT_MAX}>] [--frame <cli>] [--dir <runs>] [--json]
phm comms-agent runs [--contains <text>] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--limit <1..${COMMS_RUNS_LIMIT_MAX}>] [--frame <cli>] [--dir <runs>] [--json]
phm comms-agent sends [--transport <transport>] [--to <recipient>] [--contains <text>] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--limit <1..${COMMS_SENDS_LIMIT_MAX}>] [--dir <runs>] [--json]
phm comms-agent intake --file <path|-> [--dir <runs>] [--json]
The Comms role is under the Leader. The router picks the lane; none is hard-coded.
Sends require an owner standing approval. See docs/COMMS-AGENT.md.
--frame <cli> (${BUS_CLIS.join(', ')}) prints the drafts, inbox, archive or runs page as one
bounded block marked untrusted under BEGIN/END UNTRUSTED COMMS AGENT DRAFTS,
BEGIN/END UNTRUSTED COMMS AGENT INBOX, BEGIN/END UNTRUSTED COMMS AGENT ARCHIVE or
BEGIN/END UNTRUSTED COMMS AGENT RUNS markers — data only, never execution
authority — with --json carrying it as framed beside the full read; it applies
to those four read verbs only.`;

const VERBS = ['status', 'run', 'drafts', 'inbox', 'archive', 'runs', 'sends', 'intake'] as const;

function emit(json: boolean, value: unknown): void {
  console.log(JSON.stringify(value, null, json ? undefined : 2));
}

function publicError(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (message.startsWith('Inbox file') || message.startsWith('Inbox intake') || message.startsWith('Comms agent directory') || message === 'Refusing a symlink.' || message === 'Approval overrides are refused.') return message;
  return 'Comms agent run failed.';
}

/** Bounded stdin read for `intake --file -`; undefined when the stream fails
 * or exceeds the intake document cap — never a partial document. */
async function readIntakeStdin(stream: Readable): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of stream) {
      if (typeof chunk !== 'string' && !(chunk instanceof Uint8Array)) return undefined;
      bytes += typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf8') : chunk.byteLength;
      if (bytes > COMMS_INTAKE_MAX_FILE_BYTES) return undefined;
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks, bytes).toString('utf8');
  } catch {
    return undefined;
  }
}

export async function cmdCommsAgent(args: string[], options: { stdin?: Readable } = {}): Promise<number> {
  const json = args.includes('--json');
  const help = args.includes('--help') || args.includes('-h');
  const valueOf = (flag: string): { ok: true; value?: string } | { ok: false } => {
    const index = args.indexOf(flag);
    if (index < 0) return { ok: true };
    const value = args[index + 1];
    if (!value || value.startsWith('-')) return { ok: false };
    return { ok: true, value };
  };
  const dir = valueOf('--dir');
  const lanesFlag = valueOf('--lanes');
  const statusFlag = valueOf('--status');
  const transportFlag = valueOf('--transport');
  const toFlag = valueOf('--to');
  const containsFlag = valueOf('--contains');
  const sinceFlag = valueOf('--since');
  const beforeFlag = valueOf('--before');
  const idFlag = valueOf('--id');
  const messageIdFlag = valueOf('--message-id');
  const limitFlag = valueOf('--limit');
  const frameFlag = valueOf('--frame');
  const classFlag = valueOf('--class');
  const fromFlag = valueOf('--from');
  // `--file` takes `-` for stdin, which the shared valueOf rule refuses, so
  // the intake document path parses on its own: a flag-looking or missing
  // value leaves intakeFile unset and the verb check fails it as usage.
  const fileIndex = args.indexOf('--file');
  const fileValue = fileIndex >= 0 ? args[fileIndex + 1] : undefined;
  const intakeFile = fileValue === '-' ? '-' : fileValue !== undefined && fileValue !== '' && !fileValue.startsWith('-') ? fileValue : undefined;
  if (!dir.ok || !lanesFlag.ok || !statusFlag.ok || !transportFlag.ok
      || !toFlag.ok || !containsFlag.ok || !sinceFlag.ok || !beforeFlag.ok || !idFlag.ok || !messageIdFlag.ok || !limitFlag.ok || !frameFlag.ok || !classFlag.ok || !fromFlag.ok) {
    emit(json, { ok: false, error: 'Missing value for flag. See phm comms-agent --help.' });
    return 2;
  }
  const consumed = new Set<number>();
  for (const flag of ['--dir', '--lanes', '--status', '--transport', '--to', '--contains', '--since', '--before', '--id', '--message-id', '--limit', '--file', '--frame', '--class', '--from']) {
    const index = args.indexOf(flag);
    if (index >= 0) { consumed.add(index); consumed.add(index + 1); }
  }
  const rest = args.filter((arg, index) => arg !== '--json' && arg !== '--help' && arg !== '-h' && !consumed.has(index));
  if (help) {
    if (json) emit(true, { usage: USAGE });
    else console.log(USAGE);
    return 0;
  }
  if (rest.length === 0) {
    emit(json, { ok: false, error: 'Use phm comms-agent status|run|drafts|inbox|archive|runs|sends|intake --json' });
    if (!json) console.error(USAGE);
    return 2;
  }
  const [verb, ...extra] = rest;
  const usageFail = (): number => {
    emit(json, { ok: false, error: 'Use phm comms-agent status|run|drafts|inbox|archive|runs|sends|intake --json' });
    if (!json) console.error(USAGE);
    return 2;
  };
  if (extra.length > 0 || !VERBS.includes(verb as typeof VERBS[number]) || rest.some(arg => arg.startsWith('-'))) {
    return usageFail();
  }
  // Drafts-only filters stay off every other verb. transport, contains,
  // limit and id also narrow inbox and archive — on those reads --id is the
  // message id, on drafts the draft id, each read's own record. --class and
  // --from narrow inbox and archive only — the triage class and the sender
  // identity — while --message-id is drafts-only; --since/--before window
  // the drafts, inbox, archive, runs and sends reads — drafts on createdAt,
  // inbox and archive on the feeder's receivedAt stamp, runs on the pass's
  // completion `at`, sends on the send's own `at`. --frame marks a read's
  // page untrusted, so it stays on the four reads whose rows carry
  // mail-derived or agent-authored text — drafts, inbox, archive and runs —
  // and off sends, whose rows are routing metadata only, and off the write
  // verbs. Runs narrows the run journal on the fields a pass record keeps —
  // --contains over the laneReason and per-message triage summary text, the
  // at window and --limit — and refuses every record-shaped selector
  // (status, message-id, class, from, id, transport), none of which a run
  // record carries. Sends narrows the send-log ledger on the fields a send
  // record keeps — transport, recipient (--to exact, --contains partial),
  // the at window and --limit — and refuses the
  // drafts/inbox/archive-only selectors (status, message-id, class, from,
  // id) and --frame, none of which a send record carries.
  const draftsOnlyFlags = [statusFlag, toFlag, messageIdFlag];
  const windowFlags = [sinceFlag, beforeFlag];
  const sharedReadFlags = [transportFlag, containsFlag, limitFlag, idFlag];
  const draftsFilter: CommsDraftsFilter = {};
  const inboxFilter: CommsInboxFilter = {};
  const runsFilter: CommsRunsFilter = {};
  const sendsFilter: CommsSendsFilter = {};
  if ((verb === 'status' || verb === 'run' || verb === 'intake')
      && [...draftsOnlyFlags, frameFlag, ...windowFlags, ...sharedReadFlags, classFlag, fromFlag].some(flag => flag.value !== undefined)) {
    return usageFail();
  }
  if (verb === 'runs'
      && [...draftsOnlyFlags, transportFlag, idFlag, classFlag, fromFlag].some(flag => flag.value !== undefined)) {
    return usageFail();
  }
  if (verb === 'sends'
      && [statusFlag, messageIdFlag, classFlag, fromFlag, idFlag, frameFlag].some(flag => flag.value !== undefined)) {
    return usageFail();
  }
  if (verb === 'drafts' && (classFlag.value !== undefined || fromFlag.value !== undefined)) return usageFail();
  if ((verb === 'inbox' || verb === 'archive') && draftsOnlyFlags.some(flag => flag.value !== undefined)) return usageFail();
  // --file feeds intake only, and intake cannot run without it: on the
  // other verbs it is a usage error rather than silently ignored input.
  if (verb !== 'intake' && fileIndex >= 0) return usageFail();
  if (verb === 'intake' && intakeFile === undefined) return usageFail();
  // --frame is a read-verb flag on drafts, inbox, archive and runs: one of
  // the five session CLIs, never a flag-looking or missing value — the same
  // rule every bus read applies.
  if (['drafts', 'inbox', 'archive', 'runs'].includes(verb) && frameFlag.value !== undefined
      && !(BUS_CLIS as readonly string[]).includes(frameFlag.value)) return usageFail();
  if (verb === 'drafts') {
    if (statusFlag.value !== undefined) {
      if (!(COMMS_DRAFT_STATUSES as readonly string[]).includes(statusFlag.value)) return usageFail();
      draftsFilter.status = statusFlag.value as CommsDraftStatusFilter;
    }
    if (transportFlag.value !== undefined) {
      if (!isCommsTransport(transportFlag.value)) return usageFail();
      draftsFilter.transport = transportFlag.value;
    }
    if (toFlag.value !== undefined) {
      const to = toFlag.value.trim();
      if (to === '' || to.length > COMMS_DRAFTS_TO_MAX) return usageFail();
      draftsFilter.to = to;
    }
    if (containsFlag.value !== undefined) {
      if (containsFlag.value.trim() === '' || containsFlag.value.length > COMMS_DRAFTS_CONTAINS_MAX) return usageFail();
      draftsFilter.contains = containsFlag.value;
    }
    if (sinceFlag.value !== undefined) {
      const since = parseSince(sinceFlag.value);
      if (since === null) return usageFail();
      draftsFilter.since = since;
    }
    if (beforeFlag.value !== undefined) {
      const before = parseSince(beforeFlag.value);
      if (before === null) return usageFail();
      draftsFilter.before = before;
    }
    if (idFlag.value !== undefined) {
      const id = idFlag.value.trim();
      if (id === '' || id.length > 128) return usageFail();
      draftsFilter.id = id;
    }
    if (messageIdFlag.value !== undefined) {
      const messageId = messageIdFlag.value.trim();
      if (messageId === '' || messageId.length > 128) return usageFail();
      draftsFilter.messageId = messageId;
    }
    if (limitFlag.value !== undefined) {
      if (!/^[0-9]+$/.test(limitFlag.value)) return usageFail();
      const limit = Number(limitFlag.value);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > COMMS_DRAFTS_LIMIT_MAX) return usageFail();
      draftsFilter.limit = limit;
    }
  }
  if (verb === 'inbox' || verb === 'archive') {
    if (transportFlag.value !== undefined) {
      if (!isCommsTransport(transportFlag.value)) return usageFail();
      inboxFilter.transport = transportFlag.value;
    }
    if (classFlag.value !== undefined) {
      if (!(MAIL_CLASSES as readonly string[]).includes(classFlag.value)) return usageFail();
      inboxFilter.class = classFlag.value as MailClass;
    }
    if (fromFlag.value !== undefined) {
      const from = fromFlag.value.trim();
      if (from === '' || from.length > COMMS_INBOX_FROM_MAX) return usageFail();
      inboxFilter.from = from;
    }
    if (idFlag.value !== undefined) {
      const id = idFlag.value.trim();
      if (id === '' || id.length > 128) return usageFail();
      inboxFilter.id = id;
    }
    if (containsFlag.value !== undefined) {
      if (containsFlag.value.trim() === '' || containsFlag.value.length > COMMS_DRAFTS_CONTAINS_MAX) return usageFail();
      inboxFilter.contains = containsFlag.value;
    }
    if (sinceFlag.value !== undefined) {
      const since = parseSince(sinceFlag.value);
      if (since === null) return usageFail();
      inboxFilter.since = since;
    }
    if (beforeFlag.value !== undefined) {
      const before = parseSince(beforeFlag.value);
      if (before === null) return usageFail();
      inboxFilter.before = before;
    }
    if (limitFlag.value !== undefined) {
      if (!/^[0-9]+$/.test(limitFlag.value)) return usageFail();
      const limit = Number(limitFlag.value);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > COMMS_DRAFTS_LIMIT_MAX) return usageFail();
      inboxFilter.limit = limit;
    }
  }
  if (verb === 'runs') {
    if (containsFlag.value !== undefined) {
      if (containsFlag.value.trim() === '' || containsFlag.value.length > COMMS_DRAFTS_CONTAINS_MAX) return usageFail();
      runsFilter.contains = containsFlag.value;
    }
    if (sinceFlag.value !== undefined) {
      const since = parseSince(sinceFlag.value);
      if (since === null) return usageFail();
      runsFilter.since = since;
    }
    if (beforeFlag.value !== undefined) {
      const before = parseSince(beforeFlag.value);
      if (before === null) return usageFail();
      runsFilter.before = before;
    }
    if (limitFlag.value !== undefined) {
      if (!/^[0-9]+$/.test(limitFlag.value)) return usageFail();
      const limit = Number(limitFlag.value);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > COMMS_RUNS_LIMIT_MAX) return usageFail();
      runsFilter.limit = limit;
    }
  }
  if (verb === 'sends') {
    if (transportFlag.value !== undefined) {
      if (!isCommsTransport(transportFlag.value)) return usageFail();
      sendsFilter.transport = transportFlag.value;
    }
    if (toFlag.value !== undefined) {
      const to = toFlag.value.trim();
      if (to === '' || to.length > COMMS_DRAFTS_TO_MAX) return usageFail();
      sendsFilter.to = to;
    }
    if (containsFlag.value !== undefined) {
      if (containsFlag.value.trim() === '' || containsFlag.value.length > COMMS_DRAFTS_CONTAINS_MAX) return usageFail();
      sendsFilter.contains = containsFlag.value;
    }
    if (sinceFlag.value !== undefined) {
      const since = parseSince(sinceFlag.value);
      if (since === null) return usageFail();
      sendsFilter.since = since;
    }
    if (beforeFlag.value !== undefined) {
      const before = parseSince(beforeFlag.value);
      if (before === null) return usageFail();
      sendsFilter.before = before;
    }
    if (limitFlag.value !== undefined) {
      if (!/^[0-9]+$/.test(limitFlag.value)) return usageFail();
      const limit = Number(limitFlag.value);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > COMMS_SENDS_LIMIT_MAX) return usageFail();
      sendsFilter.limit = limit;
    }
  }
  const runsDir = commsRunsRoot(dir.value);
  const lanes = lanesFlag.value ? lanesFlag.value.split(',').map(lane => lane.trim()).filter(Boolean) : [];
  try {
    if (verb === 'status') {
      emit(json, await commsStatus(runsDir));
      return 0;
    }
    if (verb === 'drafts') {
      const result = await commsDrafts(runsDir, draftsFilter);
      if (frameFlag.value !== undefined) {
        const framed = frameCommsDrafts(frameFlag.value as BusCli, result);
        if (json) emit(true, { ...result, framed });
        else console.log(framed);
        return 0;
      }
      emit(json, result);
      return 0;
    }
    if (verb === 'inbox') {
      const result = await commsInbox(runsDir, {}, inboxFilter);
      if (frameFlag.value !== undefined) {
        const framed = frameCommsInbox(frameFlag.value as BusCli, result);
        if (json) emit(true, { ...result, framed });
        else console.log(framed);
        return 0;
      }
      emit(json, result);
      return 0;
    }
    if (verb === 'archive') {
      const result = await commsArchive(runsDir, {}, inboxFilter);
      if (frameFlag.value !== undefined) {
        const framed = frameCommsArchive(frameFlag.value as BusCli, result);
        if (json) emit(true, { ...result, framed });
        else console.log(framed);
        return 0;
      }
      emit(json, result);
      return 0;
    }
    if (verb === 'runs') {
      const result = await commsRuns(runsDir, runsFilter);
      if (frameFlag.value !== undefined) {
        const framed = frameCommsRuns(frameFlag.value as BusCli, result);
        if (json) emit(true, { ...result, framed });
        else console.log(framed);
        return 0;
      }
      emit(json, result);
      return 0;
    }
    if (verb === 'sends') {
      emit(json, await commsSends(runsDir, sendsFilter));
      return 0;
    }
    if (verb === 'intake') {
      // intakeFile is proven set by the usage check above.
      let text: string | undefined;
      if (intakeFile === '-') {
        text = await readIntakeStdin(options.stdin ?? process.stdin);
      } else {
        const path = resolve(intakeFile!);
        const input = readStableRegularFile(path, {
          anchorPath: dirname(path),
          maxFileBytes: COMMS_INTAKE_MAX_FILE_BYTES,
          remainingBytes: COMMS_INTAKE_MAX_FILE_BYTES,
        });
        if (input.ok) text = input.text;
      }
      if (text === undefined) {
        emit(json, { ok: false, error: 'Inbox intake document is not readable.' });
        return 1;
      }
      let document: unknown;
      try { document = JSON.parse(text); }
      catch { emit(json, { ok: false, error: 'Inbox intake is not valid JSON.' }); return 1; }
      emit(json, { ok: true, schema: 'comms-agent.intake.v1', ...(await intakeCommsInbox(runsDir, document)) });
      return 0;
    }
    emit(json, await runCommsAgent({ runsDir, lanes }));
    return 0;
  } catch (error) {
    emit(json, { ok: false, error: publicError(error) });
    return 1;
  }
}
