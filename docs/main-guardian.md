# Main Guardian

The main guardian keeps every repo's default branch green after merge.

## How it works

When a PR lands on main, the guardian enqueues a `FIXUP-MAIN` job. A loop
runs detached post-merge verification (CI checks) against that merge commit
and writes pass / fail / unknown results to a state file. Each state entry
is keyed so the next loop iteration skips already-verified work.

## CLI commands

Run `phm fleet status` for guardian freshness, launch service state, last exit
code and recent log error counts together. `phm fleet status --json` and
`phm fleet status-api --json` expose the same typed `guardian` evidence
(`age`, `service`, `log`, `level`, `reason`, `nextStep`). Stale or unavailable
evidence includes one next step; missing evidence stays unknown. This only
reads status, launchd and a bounded log tail; it never starts guardian jobs.

Run `phm fleet health-age --diagnose --json` for one health report. Its
`diagnosis.state` (also `guardian.state` in fleet status and status-api) is
`healthy`, `stale`, `unloaded`, `error`, or `unknown`. An unloaded service takes
priority, then a failed exit or recent log error, then stale status. All
underlying evidence and problems remain available when failures overlap.
Missing or unchecked evidence stays `unknown` unless another check proves a
failure. Healthy requires fresh status, a loaded service with exit code 0,
and a readable log without recent or undated errors.

| Command | Role |
|---------|------|
| `ashlr fleet guardian-verify` | Runs verification passes until all manifest entries are pass or fail |
| `ashlr fleet guardian-compact` | Prunes stale entries so the state file reflects only active manifests |
| `ashlr fleet guardian-retry` | Removes a failed entry so it can be re-verified |
| `ashlr fleet main-repair-time` | Measures how long each `FIXUP-MAIN` repair takes |
| `ashlr fleet stuck-fixes` | Lists `FIXUP-MAIN` jobs whose PR is still open past 20 minutes |
| `ashlr fleet guardian-stuck` | Reports repos red for over 60 minutes with no current job; use `--json` for the typed report |
| `ashlr fleet main-red-age` | Reports each repo's guardian state and minutes red from `~/.ashlr-runs/guardian/state.json` (read-only; `--state <file>` overrides) |

Exit codes: `0` pass, `1` fail, `2` invalid args, `3` unknown/cancelled,
`4` timeout, `5` another guardian already holds the state file (retry later).

## Repair escalation

For a read-only service and freshness check, run `phm fleet health-age --service`
on the guardian's macOS user session. Add `--json` for the typed report. Exit 0
requires a fresh status, a loaded service and a successful last exit; exit 1
includes stale or missing status, an unloaded service, a failed exit, or unknown
evidence. A loaded service without a recorded exit is unknown, not a success.
The check reads launchd without changing it or printing its raw output. Follow
the diagnostic in the report to inspect the service or its logs. Add `--diagnose` to run the status, service and log checks together and list
one repair per problem; it only reads, so it never repeats the guardian's own
fixups. The existing `phm fleet health-age` checks freshness alone. Add `--log` to count error,
failed, failure and exception lines in the last 24 hours of the bounded 256 KiB
log tail. The JSON `log` object reports source availability, recent errors and
error lines with missing, invalid or future timestamps separately; it never
prints log text. Missing logs or undated errors are unknown and exit 1. The
count is limited to the tail, not necessarily the entire 24-hour period.
Python traceback headers and common exception labels such as `ModuleNotFoundError:`
and `subprocess.TimeoutExpired:` count as error lines too. Undated traceback
lines remain unknown; they never borrow a timestamp from a nearby line.

To recover a stale, failing or unloaded guardian in one step, run
`phm fleet health-age --recover` (add `--json` for the typed `recovery` object:
`attempted`, `action`, `ok`, `reason`). It restarts the loaded service
(`launchctl kickstart -k`) or bootstraps your installed
`~/Library/LaunchAgents/ai.ashlr.main-guardian.plist` when unloaded. It does
nothing when healthy or when evidence is only unknown, never runs while the
`MAIN_GUARDIAN_OFF` kill switch exists, and edits no status, plist or guardian
file. A failed restart reports `ok: false` and exits 1; a successful restart
still exits 1 until the next pass writes a fresh status, so re-run the check.

1. **Compact** prunes old entries. Stale state (entries no longer in the
   manifest) is removed so the state file stays under 1 000 entries.
2. **Retry** drops a specific failed entry. The output state is then fed
   back into `guardian-verify`, which re-runs verification for that repo.
3. **Repair time** is tracked via `~/.ashlr/guardian.jsonl` and
   `~/.ashlr/jobs-finished.jsonl` so slow repairs surface in `main-health`.

## Revert behavior

Guardian failures do not auto-revert. A `fail` result records the reason
(`code-failure`, `verification-infrastructure`, `invalid-input`, etc.) and
the failure category (`code`, `infra`, `timeout`). An agent watches the
fleet lanes; red repos with no fix jobs surface through `main-health-needs-you`
as urgent items so a human or agent can act (manual revert, infra fix, or
retry).

## ashlr fleet main-health

`ashlr` exposes a `/api/verse/runs-history/main-health` endpoint that reports:

- Per-repo state: green, red, or unknown (with failing check and SHA).
- `stale` flag: the guardian has not written status recently.
- `guardianOff` flag: the kill-switch (`~/.ashlr-runs/queue/MAIN_GUARDIAN_OFF`)
  is active, pausing all guardian work.

Run the typed CLI to inspect:

```
ashlr fleet main-repair-time --json
```

Agents read this data to decide whether to enqueue a retry, investigate a
code failure, or flag infrastructure for a fleet member.

`main-health` reconciles listed repair jobs with the bounded tail of the
dispatcher ledger. A recorded launch followed by an empty finish no longer
counts as an active repair, even if the worker exited successfully. If the
branch is still red, the existing urgent “red with no fix job” alert applies.
A newer attempt, a published PR, or uncertain evidence retains the assignment;
only the guardian's observed CI state establishes recovery. This is read-only:
it does not retry jobs, bypass the kill switch, or change dispatch policy.

Each red repo in `ashlr fleet main-health --json` also carries `emptyAttempts`
(empty fix attempts for that failure since its last published fix or non-empty
finish; duplicate ledger rows count once) and `retryHold`. At two empty
attempts with no other active repair, `retryHold` is `true`: do not enqueue
the same fix again. Needs-you then says the branch is red after N empty
attempts and to fix or revert by hand. Counts are per repo, so one repo's
empty attempts never hold another's. `bin/main-guardian.py` is unchanged;
dispatchers read `retryHold` instead of guessing.

`guardian-stuck` reads `guardian/state.json` under `ASHLR_RUNS_DIR` (or
`~/.ashlr-runs` by default). It exits 1 for stuck entries or unread/invalid
state, 0 when none are found, and 2 for invalid arguments. Revert status is
unknown unless the state records `revert_status` or a boolean `reverted`.
