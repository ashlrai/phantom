# Comms agent

The Comms role sits under the Leader. It triages email, iMessage and LinkedIn:
classify, summarize, archive bulk and bot mail, and draft replies. Mail
reaches its inbox only through `phm comms-agent intake` (or the
`ashlr_comms_agent_intake` MCP tool), which merges a
dropped inbox document into the pending store; `run` never invents mail.
It never deletes mail. A delivered reply resolves its inbox message into the archive,
so pending depth counts only mail still awaiting a reply and a later pass
never resends an answered message. The router and its bandit choose the lane
from the lanes that are actually available. The role names no lane and does
not require Grok. When Grok is one of the available lanes, the router may
select it.

This role reuses the channel adapter interface (`ChannelAdapter`) and the
registered bus and handoff adapters. It does not open a second transport.
LinkedIn is delivered only by an official API or a sanctioned connector that
the caller supplies. Scraping is refused.

## Send policy

The policy is code, not prompt text. A prompt cannot approve a recipient.

- A send requires an owner standing approval for that exact transport and
  recipient. The file is `~/.ashlr/comms-agent/standing-approvals.json`.
  `--dir`, `ASHLR_RUNS_DIR` and `$HOME` do not select it. The path uses the
  account home from the passwd entry. The file must be a regular file owned
  by the current user, mode 0600, and not a symlink. The mode and owner are
  read from the file handle opened with no-follow.
- Everyone else, including a novel recipient, becomes a draft for the owner.
  Email drafts are also copied into `phm drafts` so the desktop drafts card
  can show them. Every draft is recorded once per unique reply on the local
  owner thread; a delivered reply resolves its draft to `sent` — every send
  leaves that mark, not only one that was once pending — and resolves the
  inbox message into the archive without resending. Two inbox rows that draft
  the same unique reply in one pass also deliver once: the second resolves on
  the first's sent mark. Pending drafts list in
  `phm comms-agent drafts` and the `phm comms inbox` drafts
  source (a Comms email draft already mirrored into `phm drafts` lists only
  there, so one pending reply is one item). `phm comms-agent drafts
  --status sent` (or `all`) reads the resolved half of the same store —
  delivered replies with their `resolvedAt` stamp — and `--transport`
  narrows either slice to one channel; the default stays pending-only.
  `--to` keeps only drafts addressed to one exact recipient — the same
  exact transport+recipient pairing standing approvals apply — `--contains`
  keeps drafts whose scrubbed subject or body carries the needle as a
  case-insensitive substring, `--since`/`--before` keep drafts whose
  `createdAt` stamp falls inside one [since, before) window on the shared
  `15m|2h|1d|ISO|epoch` grammar (never `resolvedAt`, and a record whose
  `createdAt` does not parse drops out rather than guessing a time),
  `--id` keeps only the draft whose id strictly equals the value,
  `--message-id` keeps only drafts answering one exact inbox message id —
  the `messageId` citation every draft records for its source mail, so
  "is this pending message already drafted" is one filtered read — and
  `--limit` caps the page oldest-first while `matched` still reports the
  true filtered total; every filter applies to the `drafts` verb only.
  `matched` and the page cover verified records only: `skipped` counts the
  damaged `drafts.jsonl` rows the tolerant read could not use (unparseable
  JSON or a row failing the draft contract), so a partial store never
  passes as the complete one — 0 on a clean or absent log.
  `--frame <cli>` (`claude`, `codex`, `devin`, `cursor` or `grok`) prints
  the same page as one bounded block marked untrusted under
  `BEGIN`/`END UNTRUSTED COMMS AGENT DRAFTS` markers — every row is stored
  draft data, recipients and message text included, data only and never
  execution authority — with the honest `matched`/`shown`/`truncated`/
  `skipped` counts inside the block, the 32 KiB clip stating its cut,
  `--json` carrying it as `framed` beside the full read. The same flag on
  `inbox` frames the pending-mail page under its own
  `BEGIN`/`END UNTRUSTED COMMS AGENT INBOX` markers — one row per message
  with its class, transport, sender, id, feeder `receivedAt` stamp
  (`unknown` when unproven), subject and scrubbed excerpt, plus the
  `pending`/`matched`/`shown`/`truncated` counts and the `approvals`
  verdict the class labels were computed under. On `archive` it frames the
  resolved-mail page under `BEGIN`/`END UNTRUSTED COMMS AGENT ARCHIVE`
  markers — the same message rows `inbox` serves, plus the
  `archived`/`matched`/`shown`/`truncated`/`skipped` coverage and the same
  `approvals` verdict — and on `runs` it frames the pass journal under
  `BEGIN`/`END UNTRUSTED COMMS AGENT RUNS` markers — one run header per
  pass carrying its lane, laneReason and triage/send outcome counts, then
  one summary row per per-message triage decision (`summaries=unknown` on
  records written before the field existed), plus the
  `matched`/`shown`/`truncated`/`skipped` tail. The flag applies to the
  `drafts`, `inbox`, `archive` and `runs` read verbs only like the shared
  filters: `sends`, whose rows are routing metadata rather than mail text,
  and the write verbs keep refusing it.
- KILL and the comms pause refuse every send. Both are read from the account
  home (`os.userInfo().homedir`), so a process with a relocated `$HOME` still
  sees `~/.ashlr/KILL` and `~/.ashlr/comms/pause.json`.
- Every completed send is appended to the send log once its `sent` draft
  record has landed; a send-log store failure cannot rewrite a completed
  send into a resend. The log stores a Phantom Secrets handle (`phm_…`) when
  one was named, never a credential value.
- The `sent` draft record is the only per-reply delivery evidence a later
  pass dedupes on, so a pass refuses fresh delivery attempts while
  `drafts.jsonl` has unreadable rows — partial coverage can never prove a
  reply was not already sent. A verified `sent` mark still resolves its
  message without resending; a refused reply stays pending and retries on
  the next pass once the journal reads clean, and `status`'s `skipped.drafts`
  count names the damaged rows behind the refusals.
- A raw credential is refused.

## Commands

`ashlr fleet comms-agent status|runs|drafts|inbox|archive|sends` serves the
same six reads — the identical projections, filter grammar, `--dir <runs>`
root resolution, `--frame <cli>` blocks and unavailable verdicts — for an
agent confined to the fleet surface; `run` and `intake` stay on the
`phm comms-agent` spelling below.

```sh
phm comms-agent status --json
phm comms-agent run --lanes claude,local --json
phm comms-agent inbox --json
phm comms-agent inbox --class bulk --transport email --limit 20 --json
phm comms-agent inbox --from known@example.com --json
phm comms-agent inbox --since 2h --json
phm comms-agent drafts --json
phm comms-agent drafts --status sent --transport email --json
phm comms-agent drafts --to known@example.com --contains "invoice" --since 2h --json
phm comms-agent drafts --message-id mail-1 --json
phm comms-agent inbox --id mail-1 --json
phm comms-agent archive --json
phm comms-agent archive --class bulk --transport email --limit 20 --json
phm comms-agent archive --id mail-1 --json
phm comms-agent drafts --status pending --frame claude
phm comms-agent inbox --class person --frame claude
phm comms-agent archive --class bulk --frame claude
phm comms-agent runs --since 1d --frame claude
phm comms-agent runs --json
phm comms-agent runs --since 1d --limit 20 --json
phm comms-agent sends --json
phm comms-agent sends --transport email --to known@example.com --since 1d --json
phm comms-agent intake --file drop.json --json
cat drop.json | phm comms-agent intake --file - --json
```

`intake` is the write path into the inbox `run` triages: a mail bridge, the
owner or another agent drops one inbox document — the same
`{"messages":[{"id","transport","from","subject","body","labels"?,"receivedAt"?}]}`
shape the store keeps, at most 200 messages and 16 MiB per call — through
`--file <path>` or `--file -` for stdin. `receivedAt` is the feeder's
optional arrival-time claim (an ISO-8601 stamp); the parser keeps it only
as a bounded string, so a value that is not one degrades to absent —
unknown stays unknown — while the stored row preserves whatever the
feeder wrote either way. The parser canonicalizes `id` and `from` to
their trimmed form on the message and the stored row — the identity
fields every classification, draft recipient and `--from` read consults
never carry feeder padding — while every other field is preserved as
dropped. The document is validated by the
same strict parser the run applies, then merged into the pending inbox
atomically: a message id already pending or already archived is a
duplicate and is skipped, so a retried drop can neither duplicate pending
mail nor resurrect a resolved or bulk-archived message, and an intake that
accepts nothing writes nothing. The report counts `accepted`, `duplicates`
and the resulting `pending` depth — never message contents — plus
`archiveSkipped`, the damaged `archive.jsonl` rows the dedupe read could
not verify: nonzero means `duplicates` covers verified archive ids only,
so a skipped row could hide an archived id and the dedupe verdict is a
floor, never proven complete. `ashlr_comms_agent_intake` is the same
write over MCP: it takes the document as its `document` argument — no
file, path or runs dir crosses the wire — enforces the same 16 MiB
serialized bound the `--file` read applies, and reports the same
`accepted`/`duplicates`/`pending`/`archiveSkipped` counts. Like the CLI
verb it is local record-keeping — KILL and the comms pause gate sends
only and do not gate it — though the MCP gateway refuses every non-read
tool while its own kill switch is engaged.

`--lanes` is the candidate set. Omit it and the run reports no lane rather
than picking one. `laneReason` on the run report, the run journal and
`status`'s `lastRun` carries the router's own rationale for the pick —
bounded and secret-scrubbed — names the lane the router wanted when that
pick fell outside `--lanes`, and states plainly when no lane could be
chosen or the router itself failed. The run report lists each inbox
message's mail class and
scrubbed one-line summary under `summaries`, and the same per-message
decisions are appended to the run journal `status` reads. `--dir` selects
an isolated runs directory. `drafts`
takes `--status pending|sent|all` (default `pending`), `--transport`
(one of the Comms transports), `--to`, `--contains`, `--since`, `--before`,
`--id` and `--limit` (1–200) to narrow the read; those filters apply to the
`drafts` verb, and `ashlr_comms_agent_drafts` accepts the same set. `inbox`
lists the mail still awaiting triage — the depth `status` counts as `inbox` —
with each message's id, transport, sender, subject, the class a pass would
file it under (`owner`, `person`, `bulk`, `bot` or `unknown`), labels and a
scrubbed body excerpt, never the stored body. `--transport` narrows drafts
and inbox to one channel, `--class` and `--from` are inbox-only — `--from`
keeps only messages whose sender strictly equals the value, matched on the
same trimmed sender identity classification consults and under the same
exact-match rule `drafts --to` applies to a recipient, never a case-folded
or substring match — `--message-id` is
drafts-only — it keeps only drafts answering that exact inbox message id —
and `--id`, `--contains` and `--limit` narrow both reads: on `drafts` `--id`
is the draft id, on `inbox` the message id, each read's own record under
the same strict-equality rule, so a cited id re-resolves in one read.
`--since` and `--before` window both reads too — drafts on `createdAt`,
inbox on the feeder's `receivedAt` stamp, each reading one
`[since, before)` window where a record whose stamp is absent or does not
parse as a date proves no membership and stays out rather than being
guessed in; each row reports its stamp (`receivedAt` on inbox messages,
null when unproven) so a filtered page shows the time it matched on.
`ashlr_comms_agent_inbox` accepts the same set. Inbox's `--contains` keeps
messages whose
scrubbed sender, subject or body carries the needle under the same rule
drafts keeps, so whitespace collapses on both sides and a secret-shaped
value stays unfindable even though it sits in the stored record. `pending`
still reports the store's full depth, `matched` the filtered total before
`--limit` clips the page and `truncated` marks a clipped page — the same
honest-truncation pair `drafts` reports, so a paged read never passes a
slice off as the whole filtered view. A filter flag
on the wrong verb is a usage error. The read writes nothing: an absent
inbox file is a verified-empty read and an unreadable or malformed one
is an error, never an empty list. `standingApprovals` reports the same
owner-file trust verdict `status` surfaces — `accepted`, the fixed `reason`
and the config counts — because it is the read the per-message `class`
was computed under. `accepted` true means the owner set is proven (a parsed
file, or a verified-absent one which proves no owner is configured);
`accepted` false means the file is present but untrusted or malformed, so
the empty owner list `class` used is a degraded answer and 'owner' cannot
be told from 'person' — `--class owner` matching nothing then means "owner
set unknown", never "no owner mail". `standingApprovals` is `null` when the
owner file cannot be read at all — the verdict is unknown, never guessed —
and the listing still returns, since bulk, bot and unknown classes never
consult the owner file.

`status` reports the pending inbox depth as `inbox`: a real count of
messages still awaiting a reply — unanswered mail only, since a delivered
reply resolves its message into the archive — or `null` when the inbox file
cannot be read — an unreadable store is unknown, never reported as an empty
inbox. `drafts`, `sendsLogged`, `ownerNotices`, `archived` and `adapters`
follow the same rule: a real
count or list, or `null` when the drafts log, send log, owner-notice
journal, archive journal or channel registry
cannot be read. `ownerNotices` counts the verified
`owner-thread.jsonl` records — one per unique drafted reply — the journal
`run` appends beside each new pending draft. `archived` counts the
verified resolved-mail records `archive.jsonl` retains — the same depth
`archive` reports unfiltered — since a delivered reply or a bulk/bot
triage files its message there. `skipped` reports the damaged records each tolerant
append-only store dropped while those counts were read — `drafts`
(`drafts.jsonl`), `sendLog` (`send-log.jsonl`), `runJournal`
(`runs.jsonl`), `ownerNotices` (`owner-thread.jsonl`) and `archive`
(`archive.jsonl`): a nonzero count means the matching count covers verified
rows only, a floor rather than the complete store, and `null` when that
store could not be read at all. The archive's damaged rows matter twice
over — they thin `archived` and, because intake dedupes against the same
journal's ids, a skipped row can hide an archived id and let resolved
mail re-enter the pending inbox. `standingApprovals` reports the trust verdict `run` applies
before any send — `accepted`, the fixed `reason` (`ok`, `missing`,
`malformed`, `symlink`, `mode`, `owner`, `not-file`) and the counts of
granted approvals and owner identities. The approval and owner lists
themselves never leave the file: recipients and owners are handles.
`standingApprovals` is `null` when the owner file cannot be read at all —
the verdict is unknown, never guessed. `lastRun` reports the last pass that
completed, read from the run journal `run` appends to `runs.jsonl`: `source`
is `missing` when no pass ever completed (a verified-empty journal),
`available` when a record was read — `run` then carries the completion
time, lane, triage depth, per-status send outcome counts and the pass's
per-message triage decisions (`summaries`: each inbox message's id, mail
class and scrubbed one-line summary, so the journal says which mail was
kept, archived or drafted — `null` on records written before the field
existed, since those passes recorded counts only and the decisions are
unknown, never reported as none) — and
`unavailable` when the journal cannot be read or holds no readable record,
so a pass may have run and the answer stays unknown rather than reported as
never-ran. A pass that fails mid-flight appends nothing, so a stale `at` is
itself the signal that passes are not completing.

`runs` pages the same journal `status.lastRun` reads — every verified
`comms-agent.run.v1` record, newest first — so pass history is one bounded
read rather than only the newest record. Each entry carries the same
projection `lastRun.run` serves — completion `at`, lane and `laneReason`,
triage depth, per-status send outcome counts and the pass's per-message
`summaries` (`null` on records written before the field existed) — and the
page's own `matched`/`truncated`/`skipped` triple keeps the same honest
coverage `drafts` reports: `matched` is the filtered total before
`--limit` clips the page, `truncated` marks a clipped page and `skipped`
counts the damaged `runs.jsonl` rows the tolerant read could not use, so a
partial journal never passes as the complete pass history. `--since` and
`--before` window the page on each record's `at` stamp under the same
`[since, before)` rule `drafts` keeps on `createdAt` — a record whose `at`
does not parse as a date proves no membership and stays out rather than
guessing a time. `--contains` keeps only passes whose `laneReason` or a
triage summary's scrubbed `summary` line carries the needle as a
case-insensitive substring under the shared whitespace-collapsed rule —
the only free-text fields a run record keeps (lane is a routing label and
the triage/send counts are numbers, never search text), so "which passes
saw mail about X" or "which pass ran on the deploy lane's reasoning" is
one filtered read; a record written before `summaries` existed matches on
its `laneReason` alone. `ashlr_comms_agent_runs` and
`fleet_comms_agent_runs` accept the same set. `--frame <cli>` prints the
page as one bounded block marked untrusted under
`BEGIN`/`END UNTRUSTED COMMS AGENT RUNS` markers — the pass journal is the
one comms read whose rows are mail-derived triage text, so a host feeding
it to a session CLI's next turn gets the same marked-untrusted treatment
the inbox and drafts pages already carry. With no pass ever completed the
journal is verified-empty and the page is an honest empty list — `matched`
0 — never an error and never a fabricated count, and an unfiltered page's
`runs[0]` is the same record `status.lastRun` reports.

`sends` pages the send log `status.sendsLogged` only counts — every verified
`send-log.jsonl` record of a completed send, newest first — so the delivery
audit is one bounded read rather than run-record outcome aggregates. Each
entry carries the send's own routing fields — completion `at`, transport,
recipient and `result` (`sent`) — and never its `credentialHandle`: the log
keeps the `phm_…` secrets handle name, but no read surface prints a handle,
the same contract the run journal's per-send outcomes keep by carrying no
handle field. `--transport` narrows to one channel, `--to` keeps only sends
whose recipient strictly equals the value — the same exact-match rule
`drafts --to` applies, never case-folded or substring — `--contains` keeps
sends whose recipient carries the needle as a case-insensitive substring
under the shared whitespace-collapsed rule (the only free-text field a send
record keeps, since the log stores routing metadata, never a body), and
`--since`/`--before` window the page on each record's `at` stamp under the
same `[since, before)` rule `runs` keeps, so a record whose `at` does not
parse as a date proves no membership and stays out rather than guessing a
time. `--limit` caps the page while `matched` still reports the true
filtered total and `truncated` marks a clipped page; `skipped` counts the
damaged `send-log.jsonl` rows the tolerant read could not use, so a partial
log never passes as the complete send history. A filter flag that belongs to
another verb — `status`, `--message-id`, `--class`, `--from`, `--id` or
`--frame` — is a usage error, and an absent log is a verified-empty read,
never an error and never a fabricated count.

`archive` pages the resolved half of the mail lifecycle `inbox` cannot
serve: `archive.jsonl` is where a pass files bulk and bot mail and where
every message a delivered reply answered moves, so the row `inbox --id`
stops resolving the moment pending depth drops it re-resolves here — "what
mail did the role resolve, and what became of message id X" is one bounded
read. Every verified archive row lists newest first — the journal's append
order reversed, paralleling `runs[0]`/`sends[0]` — as the same
`CommsInboxMessage` projection `inbox` serves: id, transport, sender,
scrubbed subject, labels, the feeder's `receivedAt` stamp (`null` when
absent or unparseable — unknown, never invented) and a scrubbed excerpt,
never the stored body. `archived` counts the verified rows before the
filter, `matched` the filtered total before `--limit` clips the page and
`truncated` marks a clipped page — the same honest-truncation pair `inbox`
reports. `--transport`, `--class`, `--from`, `--id`, `--contains`,
`--since`/`--before` and `--limit` narrow the page under the identical
rule `inbox` keeps (the window reads the feeder's arrival stamp, not an
archive time the row does not carry), and `--frame <cli>` prints the page
as one bounded block marked untrusted under
`BEGIN`/`END UNTRUSTED COMMS AGENT ARCHIVE` markers — the same
`CommsInboxMessage` rows `inbox --frame` marks, resolved-mail side. Two
honesty notes: `class`
is the live classification the current owner file yields, not a class
recorded at archive time — the row keeps none, and a run's `summaries`
carry the pass's own verdict — and `skipped` counts the damaged
`archive.jsonl` rows the tolerant fold could not use, so a torn row that
could be resolved mail is named rather than silently absent. An absent
archive is a verified-empty read and an unreadable or malformed one is an
error, never an empty list. `ashlr_comms_agent_archive` and
`fleet_comms_agent_archive` accept the same set.

MCP tools: `ashlr_comms_agent_status`, `ashlr_comms_agent_drafts`,
`ashlr_comms_agent_inbox`, `ashlr_comms_agent_archive`,
`ashlr_comms_agent_runs`,
`ashlr_comms_agent_sends`, `ashlr_comms_agent_run`, and
`ashlr_comms_agent_intake`. The isolated
fleet server serves the status, pending-inbox, resolved-archive, run-journal, reply-draft
and send-log reads as `fleet_comms_agent_status`,
`fleet_comms_agent_inbox`, `fleet_comms_agent_archive`,
`fleet_comms_agent_runs`,
`fleet_comms_agent_drafts` and `fleet_comms_agent_sends`; `run` and
`intake` stay native-gateway mutations.

The inbox, archive, send log, owner-thread notices and run journal live under
`~/.ashlr-runs/comms-agent/`
(or `--dir`). Those files must not be symlinks. The inbox is rewritten
atomically by `intake` and by each `run` pass; the append-only logs
(`drafts.jsonl`, `send-log.jsonl`, `runs.jsonl`, `archive.jsonl`,
`owner-thread.jsonl`) read
tolerantly — a damaged row is skipped and counted in the read's `skipped`
coverage rather than failing the whole store or passing silently. Standing
approvals stay at the fixed owner path:

```json
{ "owners": ["you@example.com"], "approvals": [{ "transport": "email", "recipient": "known@example.com" }] }
```

A missing or malformed file grants no approvals.
