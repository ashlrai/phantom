# Learned skills

When a PR merges and its verification stays green through the post-merge
observation window, Phantom writes one reusable skill card from the outcome
(`learnFromApplied` in `src/core/fleet/skill-library.ts`). Cards are
metadata-only: task kind, command kinds and a short summary. They never hold
diffs, prompts, process output or secret values, and every text field is
scrubbed and capped at 240 characters. One proposal yields at most one card,
and later revisions of the same skill replace earlier ones in the list.

## Shadow recovery candidates

On the same self-improvement cadence as the reward-signal sync, the resident
daemon's `skill-nudge` off-tick job folds the tail of the fleet jobs ledger
(`<runs>/metrics/jobs.jsonl`) into candidate skill cards
(`syncSkillNudgesFromJobsLedger` in `src/core/fleet/skill-nudge.ts`). The fold
uses only recorded evidence: launch and batch-claim attempts, bounded
launch-failure receipts, finish-row failure classifications, recut-admission
decisions, revert evidence, terminal outcome phases (MERGED, CLOSED,
DONE-NOOP, CANCELLED), and the dispatchd terminal receipts the sibling
outcome folds already count — a finish row resolves `failed` on failure
evidence (a nonzero exit status or a recorded cause label), and an
`empty: true` finish resolves `empty` only on the proven `no_diff` no-op
(`error`/`unknown` empty classes stay `failed`); a `launch_failed`
`give_up` receipt resolves `failed`, and a publish receipt resolves
`failed` only on the station's refusal classes (`denied`, `abort_*`).
The sync also folds the termination evidence jobs.jsonl never gets —
the runs-root dispatch event log's watchdog reap-kill verdicts and the
stray-stop reaper's `queue/job-stops.jsonl`/`queue/stuck-jobs.jsonl`
audit rows — synthesized into the same outcome-row dialect
`learn propose`'s failure clusters fold
(`src/core/fleet/jobs-ledger-dialect.ts`) and placed ahead of the
jobs tail so a recorded jobs.jsonl verdict stays authoritative. A
synthesized `job_terminated` row resolves `failed`, and its fixed
reason (`reap_timeout`, `stuck-kill`, `ghost-closed`) becomes the
failure class.
Batch members contribute their own job evidence.
Batch session wrappers and node-pool attempt telemetry are excluded from
recovery evidence. The fold reads the fleet jobs-ledger dialect the
sibling outcome readers share — job ids `job|job_id|jobId|id`, lanes
`lane|pool|arm`, events `event|type|kind` (`published` folds to `publish`),
terminal phases `phase|state|outcome|status|result|conclusion`, and
`merged`/`closed`/`revert`/`reverted` event names when no phase field
resolves. Receipt verdicts apply only when neither a phase field nor a
verdict event name resolves, so recorded phases stay authoritative; a
later phase verdict supersedes an earlier receipt resolution in ledger
order. Other event names leave the standing terminal verdict and its
evidence intact unless the row carries a recognized terminal phase.
An explicit ledger revert with one PR reference applies to that PR. A
delayed standalone revert for an older PR leaves the recovery verdict and
execution evidence for the current PR intact. A standalone revert with
conflicting PR references supplies no verdict. Reverts without a PR
reference retain job-wide attribution.
Reverted also covers the
standing revert set the daemon supplies (`revertedPrKeys` — outcome-ledger,
cloud-task, revert-outcomes-ledger detections, the daemon's
post-merge observation ledger and the authority ledger's revert:landed
evidence): a merged job whose
standing verdict row identifies a PR claimed by exactly that job and whose
lowercase `owner/repo#n` key stands in the set counts as reverted, the same
unambiguous-claim rule the outcome learners apply. The fold checks every
supported URL field (`url`, `pr_url`, `prUrl`, `pr`, and `html_url`).
Repository case and a trailing slash do not distinguish claims on the same
PR. A verdict with links to multiple PRs cannot establish which PR was
reverted, and each link still counts when checking whether another job
uniquely claims that PR. A parallel breakage set (`breakagePrKeys` — the
red-master journal's recorded culprit PRs, `metrics/red-master.jsonl`
folded by `redMasterBreakageKeys` under both repository labels) joins the
same way and marks the job `brokeMaster`: the merge is recorded as having
broken the default branch, the post-merge failure mode a later revert
cannot see. The marks stay distinct when a PR stands in both sets, and a
merged, non-reverted, unbroken job that needed a retry, a
recut, or recovered a failure class seen on three earlier failed jobs seeds
one bounded draft card.
Each draft lists up to 16 source job IDs and always includes the latest
qualifying merge for that draft, even when earlier failures fill the list.
For recurrence, Phantom orders jobs by their latest terminal outcome row in
the retained ledger. Exact replays of timestamped terminal rows keep their
original position and evidence snapshot, including rows dated only by a
merge or close timestamp. Later bookkeeping rows do not change that order.
For each resolved job, the learner uses the lane, retries, recuts and
failure class recorded through that terminal row in ledger order.
Subsequent execution evidence becomes eligible when a newer terminal row
resolves the job.
The fold anchors evidence to the start of the sync and excludes receipts dated
after that time, including terminal receipts whose merge or close timestamp
is still in the future. An explicit revert timestamp takes effect when the
sync reaches that time. Until then, a standalone revert receipt is ignored
and a merge receipt carrying future revert metadata still supplies its merge
verdict. Receipts without a parseable timestamp retain their ledger order.
Exact replays of timestamped dispatch receipts count once and cannot consume
a later recut admission. Dispatch receipts without a parseable timestamp
retain their ledger order.
Timestamped launch reservations (`claim` with `launch_dedupe: true`) can
supply lane context for failures that omit the lane. Exact replays keep the
reservation's original position, so they cannot overwrite a later attempt's
lane or clear its failure classification.
Exact replays of timestamped `launch_failed`, `launch_terminal`, and `finish`
receipts keep their original position. They contribute retry evidence once
and cannot overwrite a later lane or failure classification. Receipts without
a parseable timestamp retain their ledger order.
A recut requires a `ready` recut admission followed by a dispatch attempt
for the same job before its terminal outcome. Repeated readiness checks
count once per dispatch. A later defer or skip clears pending readiness.
Exact replays of timestamped admission receipts cannot re-arm consumed or
cleared readiness or cancel a newer ready decision. Admissions without a
parseable timestamp retain their ledger order.
For timestamped receipts covered by replay detection, reserializing the same
JSON fields with different key order or whitespace still counts as a replay.
The learner uses the first identifier-safe classification on a row, skipping
case-insensitive `unknown` values. A row with no usable classification leaves
the last observed class intact while the lane stays the same. When the
ledger changes from one known lane to another, the learner clears the
previous failure class before reading any classification on that row.
Without a class for the new lane, recorded retries or recuts can still
seed a generic recovery draft.
Recovery drafts require an observed lane. A terminal row can supply that
lane even when it has no event name. The learner takes the first usable
`lane`, `pool` or `arm` value on an eligible row, skipping case-insensitive
`unknown` values. Queue-arrival rows (`enqueue`, `enqueued`, `queued`)
leave the last observed lane intact. Jobs without an observed lane supply
neither recurrence evidence nor recovery drafts.
Receipts explicitly marked `launched: false` can resolve the lifecycle
verdict. They preserve the last observed lane and failure class and supply
neither an attempt nor a retry. Only a dispatch without that marker can
consume recut readiness as a dispatched recut.

These cards are `candidate`/`imported` shadow records: they persist to the
same card ledger, are deduplicated by skill id across ticks, and stay out
of verified selection until a human or a verified pathway promotes them.
Dedup is not freeze: each pass re-derives a draft's `sourceJobIds` from the
whole retained job history, so when the stored newest revision is still the
unattested shadow candidate this job wrote and the job set moved, the moved
set persists as the card's next revision. Cards that were verified,
deprecated, revoked, attested or otherwise touched outside this shadow path
are never rewritten. Unresolved outcomes, degraded corpora and unreadable
ledgers produce no cards — unknown stays unknown.

The sync reports each evidence ledger's own read state
(`SkillNudgeSyncResult.sources`: `metrics/jobs.jsonl`, the runs-root
`dispatch-events.log`, `queue/job-stops.jsonl` and
`queue/stuck-jobs.jsonl`), so a dark termination journal no longer folds
as the same null a healthy empty one gave. Every completed daemon pass
also journals one bounded `{v:1, at, state, signals[], detail}` row to
`<runs>/metrics/improve-skill-nudge.jsonl`
(`src/core/improve/skill-nudge-pass-journal.ts`) — healthy passes
included, so the journal doubles as the pass's heartbeat — and
`skill-nudge-pass-backlog.ts` folds recurring adverse signals (a ledger
reporting `unreadable`/`not-file`, `src-jobs-*` on the primary ledger, an
`empty-fold` over readable sources, `pass-error`) into
`phm improve discover`: three adverse rows across two UTC days, still
seen inside the last day, with no clean pass since. A `missing`
termination journal is a designed absence — the reaper never fired or
dispatchd never wrote a verdict — and emits no signal, and there is no
stall item because the job launches only while self-improvement is armed
on the cadence.

## See what was learned

```bash
phm skills list --json
phm skills list --status verified --limit 10
phm skills list --outcomes --json
phm skills list --jobs --json
```

One obvious path: `list` is read-only and needs no setup. It prints the newest
revision of each skill, newest first.

To see every skill fleet agents have — the user skill directories of each
agent tool (Claude Code, Codex, Devin, Cursor, GitHub Copilot, Windsurf,
Kiro, Antigravity and the shared agents dir) plus these learned cards — run
`phm skills list --all --json`. The desktop Skills pane shows the same list.
A source that cannot be read says `unknown`.

```json
{
  "schemaVersion": 1,
  "matched": 1,
  "returned": 1,
  "total": 1,
  "corpus": "healthy",
  "invalidRows": 0,
  "skills": [
    {
      "skillId": "skill.proposal.p-123",
      "revision": 1,
      "name": "Verified bug-fix workflow",
      "summary": "Evidence-bound bug-fix workflow verified with test, typecheck commands at low risk.",
      "status": "verified",
      "source": "verified-proposal",
      "updatedAt": "2026-11-02T08:00:00.000Z",
      "taskKinds": ["bug-fix"],
      "commandKinds": ["test", "typecheck"],
      "verificationPassed": true,
      "evidenceCount": 6,
      "proposalId": "p-123",
      "attestationPresent": true
    }
  ]
}
```

Fields Phantom could not measure read `"unknown"`, never a guess. `matched` is
the count after `--status`, `returned` is after `--limit` (default 50, max
200), `total` is every distinct skill. `attestationPresent` only says a
signature field exists; selection for future runs still verifies it.

An empty corpus is normal on a fresh install: the plain-text output says
"No skills yet", and `--json` returns `"total": 0`.

## Withdraw a skill

```bash
phm skills deprecate <skill-id> [--json]
phm skills revoke <skill-id> [--json]
```

Cards are append-only revisions — nothing edits a row in place. Both verbs
append ONE successor revision that preserves every content and provenance
field and changes only `revision`, `ts` and `status` to `deprecated` or
`revoked`. `deprecated` is the ordinary withdrawal; `revoked` is the
stronger verdict. Retrieval keys on the newest revision, so the successor
immediately takes the card out of verified selection — it never falls back
to the older live revision.

When the live revision verifies (a `verified` card retrieval can see), the
successor is re-signed through the same attestation boundary the mint path
uses, because an unsigned successor would be invisible to retrieval and the
"withdrawal" would suppress nothing. If the successor cannot be attested —
a verified card missing `proposalId` or `verification.diffHash` — the
transition refuses and writes nothing. A live revision that never verified
(candidate/imported drafts) was never retrieval-visible, so its successor
is appended unsigned and the report says `attested: false`.

```json
{
  "schemaVersion": 1,
  "status": "deprecated",
  "state": "applied",
  "skillId": "skill.proposal.p-123",
  "fromRevision": 1,
  "fromStatus": "verified",
  "toRevision": 2,
  "attested": true,
  "detail": "appended attested revision 2 with status 'deprecated'"
}
```

`state` is `applied` (successor appended and confirmed by read-back),
`unchanged` (the live revision already carries the target status — a
repeat is a no-op), `not-found`, `corpus-missing`, `corpus-degraded`
(refuses rather than supersede a revision it cannot prove), `unattestable`
(see above), `write-unverified` (the append was attempted but the read-back
could not confirm it — the write may or may not have landed) or `refused`.
There is no path back: `deprecated`/`revoked` → `verified` would need the
full verification and credit-release evidence chain re-proven, which is the
mint path's job, not a status flip.

## Did a skill help?

Eligible verified skills are consumed, not only observed. When the fleet
daemon assembles a producer goal for a real launch, it runs the same
`selectVerifiedSkills` ranking used for shadow telemetry and, when the
selection is non-empty, appends a bounded `## Verified learned skills for
this task` block (card name and summary only — no diff, prompt or reasoning
text, capped at 2 KiB) to the goal. Each injected skill records an
`active`/`injected` skill-use event against the dispatch identity, so the
trajectory join measures skills that actually steered a run alongside the
`shadow`/`selected` association events. Manager-candidate previews and
read-only launches never inject and never record.

Eligibility stays fail-closed: only the newest revision of a `verified`,
`verified-proposal` card with passing verification evidence, a signed
post-merge credit release token that verifies and no tainting can inject —
the same gate shadow selection applies. `parseCard` sets `creditReleased`
only when `hasReleasedPostMergeCredit` verifies the card's `labelBasis`
release token (the same ops gate that mints the tokens also gates their
verification), so caller-supplied labels and tags never count as release
proof. Today the release protocol is report-only pending its remaining
proofs, so no card carries a verifiable token, the selection is empty, the
prompt is byte-identical and no events are written; the wiring activates
automatically when release proof exists.

Shadow skill selections are observe-only, but their outcomes are recorded:
`phm fleet status --json` exposes `trajectoryLearning.skillOutcomes`, which
attributes each trajectory's resolved terminal outcome (and deterministic
post-merge realized outcome) back to the skill revisions selected on it.
Only skill-use receipts timestamped within the reporting window, including
both endpoints, contribute to the join or its coverage threshold.
Skill-use partitions dated after the report day do not occupy file slots.
Within scanned partitions, receipts timestamped after the report time do
not count toward row limits or cause event-ID conflicts.
Improvement discovery uses the same upper time bound when checking skill-use
ledger health, so future partitions and receipts cannot queue a ledger repair.
Dispatch receipts dated after report time cannot supply production
trajectories for that sample or contribute to dispatch join diagnostics.
Direct trajectory reads also exclude future UTC dispatch partitions from
the file cap and future dispatches from the event cap. Physical scan limits
still apply to every selected file.
Agent-action receipts also use the report cutoff for timeline evidence and
join counts. Future UTC action partitions leave dated file slots available,
and valid future actions in selected files leave event slots available.
Proposal snapshots whose creation timestamps fall after report time cannot
supply trajectory outcomes or enter trajectory join diagnostics.
Proposal decisions contribute trajectory coverage, metadata and terminal outcomes
when their recorded timestamps are at or before report time. Evidence packs
contribute verification and trajectory metadata only when their generation
timestamp is parseable and at or before report time. The same cutoff applies
to evidence packs in the proposal-to-verification join diagnostic.
When a proposal's latest recorded activity is after report time, the join
diagnostic checks its retained timestamps for activity inside the report
window. Future activity alone cannot pull a historical proposal into join
counts.
The skill-outcome report anchors its ledger read and trajectory join to one
report time, so time spent reading the ledger cannot shift either boundary.
The trajectory timeline, join diagnostics and outcome tallies use only
post-merge receipts whose observation timestamps fall within the reporting
window, including its start and report time. A skill-use receipt contributes
to coverage and outcome tallies only once its event time is at or before the
snapshot, and a selection time after that snapshot is ignored.
Per-skill rows count distinct trajectories per skill revision with sparse
outcome tallies — for example how many selections ended `merged`, `rejected`
or `failed`, and how many merged selections were later `reverted` or
`regressed`. Lifecycle stages of one use collapse into a single selection,
and unjoined or conflicting skill rows never enter the tally.
A receipt that resolves to one trajectory still conflicts if it gives a
different identifier of a kind already recorded for that trajectory, even
when the different identifier does not resolve elsewhere. An identifier of
a kind the trajectory has never recorded can accompany a matching one.
When joined production receipts carry distinct content hashes for the same skill
ID and revision, the report omits that revision from per-skill results and
aggregate skill outcome counts. Other revisions retain their tallies. This
also prevents improvement discovery from using outcomes pooled across
different card contents.

`phm skills list --outcomes` joins the same projection onto the learned-skill
list. A card receives an `outcomes` object when the recorded skill ID,
revision and content digest match the newest card in a healthy corpus.
If records for that revision disagree on the digest or status, its tallies
are omitted. Tallies without a recorded digest remain available as
historical evidence in the trajectory projection. The report's
`outcomeState` (`"observed"` or `"withheld"`) describes whether that
projection is available. A missing card tally represents unknown
attribution. Plain-text output prints the tallies under each matched skill.

`phm skills list --jobs` joins the other outcome evidence the corpus
actually carries while the pipeline is dormant. Shadow skill-nudge drafts
record up to sixteen `sourceJobIds` — the failed jobs whose recurring
class (or retry/recut) met the drafting bar plus the latest qualifying
merge — and the sync keeps that set current: a recurring pattern's moved
evidence persists as the card's next revision, so the tally always folds
the newest revision's full cohort rather than the first drafting pass's.
The flag folds the same jobs-ledger tail the daemon's
`skill-nudge` job reads (`<runs>/metrics/jobs.jsonl`, bounded to its
newest bytes, `--runs-dir` overrides the runs dir) through the same
`skillNudgeJobsFromLedger`, including the termination journals'
synthesized outcome rows, the standing revert-set join and the red-master
breakage join (the same `metrics/red-master.jsonl` culprit set the daemon's
sync reads). Each
card that recorded source jobs receives a `jobs` tally: `cited` distinct
ids, `resolved` terminal outcomes partitioned into `held` merges,
`reverted` merges, `brokeMaster` merges (merged, un-reverted and recorded
as a red-master culprit — held-merge evidence that did not hold),
`failed`, `empty` and `cancelled`, plus `pending`
jobs with no terminal outcome yet and `unseen` ids the retained tail
never saw — coverage, not failure, so `cited` always equals
`resolved + pending + unseen`. The report's `jobsLedger` records the
ledger read's own state (`read`, `missing`, `unreadable`, `not-file`)
and whether the tail was truncated; tallies exist only on `read`, and a
card without recorded source jobs keeps `jobs` absent — unmeasured,
never zero. This is the per-draft evidence check: whether the jobs a
shadow skill was distilled from merged, held or were reverted since.

Per-skill outcome counts require at least `MIN_SKILL_OBSERVED_TRAJECTORIES` (3)
learning-eligible production trajectories with skill-use coverage.
`skillObservation` measures receipt coverage across observed production
trajectories, including incomplete trajectories. The outcome section is
withheld when the skill-use ledger is degraded. Skill-use receipts require a
positive safe integer revision. The writer drops invalid revisions, and an
invalid revision already in the scanned ledger degrades the sample.
A bounded read also marks
the sample degraded if the file cap omits a daily partition that can contain
events in the requested window, a partition exceeds the 4 MiB tail read cap,
its row scan runs out of room, or the number of distinct events exceeds
the requested result limit. Exact replays within
the scan budget count as a single event. Below the gate the field is
absent — unknown stays unknown, never a zero.

Recurring adverse tallies do not stay report-only:
`phm improve discover` reads the same projection and queues a priority-3
backlog item for `ashlrai/phantom` (case-insensitive, with bare `phantom`
also accepted as shorthand) when one live card revision records
at least three reverted + regressed + followed-up realized outcomes inside
the 7-day window. The trajectory join and skill-use diagnostics allow up to
eight daily ledger partitions for that window, including both UTC date
boundaries. Existing record and byte limits still apply. Only the corpus's newest revision in a `candidate` or
`verified` status qualifies. If records for that revision disagree on its
status or content hash, discovery withholds its brief regardless of their
timestamps. Discovery also requires the recorded outcome digest to match the
current card. Selections without a recorded content hash can contribute
historical tallies but those tallies cannot trigger a brief. A conflict on a
superseded revision does not affect a newer revision.
The items keep the association-not-causation framing since
shadow selections never steered those runs. Withdrawing or rewriting a card
itself remains an owner-only act on the host-signed ledger.

The jobs tally does not stay report-only either. While the pipeline is
dormant it is the only outcome evidence the corpus carries, so
`phm improve discover` reads the same `readSkillJobsEvidence` fold and
queues a priority-3 backlog item for `ashlrai/phantom` (same repository
gate as the trajectory feed) when a live card revision's cited merge
evidence has fully collapsed — `held` at zero with at least one recorded
`reverted` or `brokeMaster` merge. Failed, empty and cancelled finishes
are the drafting
evidence itself and never count toward the bar; `pending` and `unseen`
coverage is quoted in the item, never counted. Only the corpus's newest
revision in a `candidate` or `verified` status qualifies, a non-`read`
jobs-ledger state or a non-healthy corpus yields no items, and a card
whose evidence later shows a held merge simply stops re-adding because
the item id is stable per skill and revision.

Discovery also surfaces the learned-skills pipeline's deliberate dormancy
as work rather than silence: on a healthy card corpus that records rows
while the retrieval fold's eligible count stays zero — the post-merge
credit release hold means no verified-proposal card is ever minted and the
`creditReleased` parse gate (the verified `labelBasis` release token, kept
false for every card while the ops flag is closed) keeps every attested
card unselectable — a
priority-3 item names the release flag, the parse gate and the empty
use-event stream, so skills distilled from merged outcomes stop being
invisible to routing and dispatch.

The dormancy item's own exit is watched too: once eligible cards exist
but the bounded use-event read still returns zero events on a clean
window, a priority-3 item reports the selectable-but-unobserved
verdict. `observeShadowSkills` records a selection only when every
selected skill is backed by a current release proof
(`verifiedSkillReleaseProofs` in `src/core/fleet/skill-retrieval.ts` —
the same eligibility fold the selector applies, re-derived from the
cards the observer was given), so while the release gate stays closed
every real selection still fails closed into the dormant result and a
fleet whose release proofs opened records verified selections
automatically; zero events with eligible cards then reads as nothing
dispatched, queries no card matched, or silent persistence failure —
never a guessed event.

Skill-evidence ledger and trajectory evidence-gap repair briefs from
`phm improve discover` also target `ashlrai/phantom` or the bare `phantom`
shorthand, matching case-insensitively.

## Exit codes

`0` listed or transitioned (`unchanged` counts as success), `1` a transition
that could not be proven (`not-found`, `corpus-*`, `unattestable`,
`write-unverified`, `refused`), `2` bad usage (unknown flag, bad
`--status`, `--limit` outside 1-200, missing or extra `<skill-id>`). With
`--json`, usage errors and transition reports are JSON too.
