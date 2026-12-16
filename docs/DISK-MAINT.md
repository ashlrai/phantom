# Standing disk maintenance (phm disk-maint)

`phm disk-maint` is the standing disk-maintenance job for a fleet host. It
reclaims rebuildable bytes so free space stays comfortably above the
DISKGUARD reuse line (`DISK_REUSE_ONLY_GB`, 100 GB, reported for context and
never changed). It is a dry run unless you pass `--apply`, and every path it
plans or touches must pass the protect-list below.

Copy-paste:

```sh
phm disk-maint --json            # plan only: bytes reclaimable per class
phm disk-maint --apply           # reclaim, then print bytes freed per class
phm disk-maint --only run-logs,agent-sessions
phm disk-maint --apply --allow venvs --allow hub-claude
phm disk-maint schedule          # print the daily launchd/systemd units
phm disk-maint schedule --install --hour 4   # install the daily job (report-only)
phm disk-maint schedule --worktrees         # print a separate 30-minute worktree timer
```

## Reclaim classes

Each class is rebuildable-only by construction; the plan's `classes[].bytes`
and the apply report's `freedBytes` attribute every byte to one of:

- `run-logs`: `~/.ashlr-runs` rolling logs and per-job sidecars (`JOB.log`,
  `.launch`, `.out`, `.err`). Live logs over 50 MB are rotated and gzipped;
  sidecars for jobs with a terminal `jobs.jsonl` outcome are compressed at 7
  days and deleted at 45; unclaimed files use the conservative orphan ages
  (30/90 days). `queue/*.log` is read non-recursively the same way.
- `agent-sessions`: `~/.ashlr/native-profiles/*/native-state` session stores
  (Codex rollouts, Claude projects, Grok sessions) under `sessions`, `logs`,
  `history` and friends: compress at 14 days, delete at 60.
- `ashlr-logs`: `~/.ashlr/agent-logs`, `crashes`, `run-streams`,
  `session-history`, `test-watch-sessions` and root-level `*.log*` files.
- `recovery-dirs`: `*-recovery-*` native-profile copies, `*-backup-drill-*`
  and `*-bridge-*` dirs, and root-level `*.bak*` files older than 30 days.
- `staging`: update staging children (`updates/staged`, `consumer-staging`,
  `manual-staging`), `cloud/checkouts` clones and `vwt|mwt|wt-*` crash
  leftovers under `~/.ashlr/tmp` older than 7 days.
- `caches`: `summary-cache/` entries and `genome-index-*.cache` files older
  than 14 days.
- `worktrees-runs`: job worktrees under `~/.ashlr-runs/wt`.
- `worktrees-jobs`: job and publisher worktrees under `~/Projects/ashlrai/wt`.
  Both classes use terminal metrics ledger outcomes (including outcome-only
  reconciler rows). A dispatcher `publish` row's PR `url` is terminal only when
  GitHub reports it closed or merged. Older empty or nonzero-exit `finish` rows
  qualify after 24 hours by default (`--worktree-failed-hours N`); an
  `abort_secret_shape` publish stays protected for supervisor review.
  Without a ledger row, an exact bridge job in local `origin/master` history or
  a merged bridge PR can establish completion. Inbox bundles and PR drafts
  alone are not proof of completion. A merged commit or PR URL alone is not
  proof the worktree's current HEAD was pushed. The reaper requires
  HEAD to match a verified PR head or be reachable from a local
  remote-tracking ref. It protects queued, leased, live, pinned, and unknown
  trees. Git refuses dirty worktrees, and disk-maint refuses worktrees with
  protected local payloads even when Git ignores them. Committed copies of
  repository files whose names match a protection pattern are not local payloads.
  The leader's cloud publisher is not shipped here; the worktree timer is the
  repository-side cleanup path after closure or merge, not a post-push hook
  in the installed publisher.
- `job-artifacts`: archived dispatcher results (`JOB.publish.prev-<timestamp>`)
  older than 45 days for jobs whose latest attempt finished and merged. A
  surviving workspace, base, dispatch or reap marker keeps the artifact;
  completion and activity are checked again before deletion. Missing or
  damaged ledger evidence keeps it too. Current publish results are retained.
- `bridge-targets`: `~/.ashlr-runs/repos/<key>/target` build output quiet
  for 30 days.
- `venvs` (gated): side-project `.venv` trees with `pyvenv.cfg` quiet for 14
  days. Off unless `--allow venvs`.
- `hub-claude` (gated): `ashlr-hub/.claude` session caches older than 30
  days. Off unless `--allow hub-claude`.

`--only <class>` (repeatable or comma list) narrows the plan; `--compress-days`
and `--prune-days` override the 7/45-day log policy. Root overrides
(`--home`, `--runs-dir`, `--ashlr-dir`, `--wt-dir`, `--side-projects`,
`--hub-dir`) take absolute paths for tests and relocated homes.

For the ops-side cloud publisher: after a successful PR push, write the
`publish` receipt (job id, PR URL, timestamp, and pushed `headSha`) to
`metrics/jobs.jsonl`, release the job's lease, and run from outside the
worktree once the publisher has stopped using it:

```sh
phm disk-maint --worktree "$J" --only worktrees-jobs --apply --json
```

Without `--apply` this previews the job only. Without `--only`, it checks
both worktree roots for that exact job id. A head-bearing receipt alone no
longer bypasses the PR verdict or the normal one-hour grace period. All
process, lease, payload, and Git checks still apply. Check the JSON result
before assuming cleanup succeeded. This command does not delete local or
remote branches or bundles.

## The protect-list

Refused unconditionally, at plan time and again at apply time; no flag
unprotects them:

- `~/.codex*` (CMP and every real Codex home discovered under HOME)
- Model weights: `~/.cache/huggingface`, `~/.cache/omlx`, `~/.cache/lm-studio`,
  `~/.lmstudio`, `~/.ollama`, any `models`/`checkpoints` directory component,
  and any `.gguf`/`.safetensors`/`.ckpt`/`.onnx`/`.coreml` file
- Docker: `~/.docker` (and `~/Library` is protected wholesale, which covers
  Docker's container volumes too)
- `~/Documents` and the named Desktop client trees (`dhs*`, `rde*`,
  `client*work*`), including `hle-solver/models`
- Git internals (`.git` components, refs, stashes: worktrees leave through
  `git worktree remove`, which itself refuses dirty worktrees)
- Auth and secrets: `.ssh`, `.gnupg`, `.aws`, `.kube`, `.env*`, `netrc`,
  keychains, `secrets`/`credentials`/`tokens` names, `auth.json`,
  `config.toml`, key/cert extensions, plus `~/.phantom`, `~/.ashlr` secret
  stores, and the runs `quarantine`, `bin`, `metrics`, `drafts`, `leader`,
  `selector` directories
- `*.keep` marker files anywhere

Refusals are reported in the plan's `refused` list as evidence. An unreadable
`jobs.jsonl` fails closed: worktrees stay kept and logs fall back to orphan
ages. Symlinks are never followed; a candidate changed since the plan is
refused at apply. Compressed files are hash-verified before the original is
removed. Apply reports `done`, `refused` or `failed` per path and exit 1 on
any failure.

## Schedule

`phm disk-maint schedule` prints the per-user units; `--install` writes them
(exclusive creates, 0600, private log, activation failure reported) for a
daily run at minute 43 of the chosen hour (03:43 by default). The installed
job runs `phm disk-maint --json`; add `--apply` at install time for the
applying variant. It never carries `--allow`: gated classes stay off in the
scheduled job. Use `phm disk-maint schedule --worktrees --install --apply`
for the separate 30-minute worktree-only job. Preview without `--install`;
`--worktrees` and `--hour` cannot be combined. Uninstall by deleting the printed unit paths and running the
printed activation commands' disable forms (`launchctl bootout` /
`systemctl --user disable --now`).

## JSON shape

`phm disk-maint --json` prints `disk-maint.v1`: `roots`, `freeGb`,
`diskguardReuseOnlyGb`, `jobsSource`, per-class `candidates`/`bytes`, worktree
counts `scanned`, `reapable`, and `protected` for each worktree root, and
separate `reapReasons` and `protectReasons` maps. Each worktree class also
breaks these totals and reasons down by `prefixes`, with trailing numeric
and `-N<digits>` segments removed from job names. Each scanned worktree
contributes to exactly one reason; the maps sum to `reapable` and
`protected` respectively. The JSON also includes plan
`totals`, and the `refused` evidence list. With `--apply` the same object
gains `results` (per-class per-path status and `freedBytes`), updates `freeGb`
from the runs volume after the sweep, and adds
`totals.freedBytes`/`failures`. Paths are home-relative sanitized.

Both roots share one bounded GitHub request per sweep for uncached PRs.
`disk-maint-pulls.json` under the runs root holds verdicts for five minutes;
missing or expired verdicts protect the worktree if the lookup fails.
`disk-maint-bridges.json` caches the last 20,000 first-parent commits' exact
bridge matches keyed by the local `origin/master` SHA. Disk-maint does not
fetch Git refs. These evidence caches may be written during a dry run; no
worktree or Git ref is changed. The GitHub request also checks the latest
100 merged PRs in Phantom for exact bridge titles or bridge head names.

Dry runs also return typed `reclaimAdvice`, printed in the human view. It
compares free space with a 150 GB review target, without changing DISKGUARD.
Only listed, inactive, completed-job archived results contribute to
`candidateBytes`; compression inputs and age-only directory totals do not.
`neededBytes` and `estimatedShortfallBytes` expose the gap. `insufficient`
means this known shortlist cannot cover it, not that all host cleanup was
assessed. `review` means logical sizes cover the gap; physical savings remain
unverified. Missing free-space evidence or an unscanned class is `unknown`.
After apply, `reclaimAdvice` is null; run a new preview for current advice.

To investigate a drop in free space, compare the time-matched directory deltas
in `queue/disk-growth.json` with `queue/disk-growth-history.json`, produced by
`contrib/mac/disk-growth.py`. Large folders today do not establish the cause of
an earlier drop. Missing history leaves attribution unknown; preserve active
work and protected files while collecting evidence.

For the separate lightweight retention guardrail, `phm steward disk` only
sweeps the bounded supervisor log root under `~/.ashlr-runs/supervisor`; it
never treats `~/.ashlr-runs` as a whole delete target, so worktrees, queue
state, metrics and other protected run-state stay outside that generic
retention pass.

### Forecast the 150 GB free-space line

Run `phm fleet disk-forecast --json` for a read-only, typed
`fleet.disk-forecast.v1` report. Omit `--json` for the same forecast in plain
language. The forecast uses up to 12 hours of `queue/disk-growth-history.json`
ending at the latest sample. It prefers the last hour when it has three readings
over at least 20 minutes, and resets the window after free space recovers by
at least 1 GB between readings. The estimated time to 150 GB starts at the
latest reading. A flat or rising trend reports `not-falling`, a reading at or
below 150 GB reports `reached`, and insufficient history reports `unknown`.

High confidence requires four or more readings over at least 30 minutes, gaps
of at most 30 minutes, a latest reading within 30 minutes, and a consistent
rate. Sparse, stale or uneven readings give low confidence when a rate can be
calculated. `growthByCategory` reports net decimal GB/h using fixed category
names and directories measured at both ends of the interval. Null means no
comparable sizes. Launch counts cover that interval and require a readable ledger.
Use `--storage <path>` and `--jobs <path>` to select other records.
