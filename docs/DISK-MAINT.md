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
phm disk-maint floor                         # this node: plan to keep free disk above its floor
phm disk-maint floor --apply                 # reclaim tier by tier until back above the floor
phm disk-maint schedule --floor --apply      # print the 30-minute floor timer (add --install)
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
- `build-outputs`: `dist`, `build`, `.next`, `target`, `coverage` and
  `node_modules` (up to three levels deep) inside worktrees that no process,
  queue row, keep pin or lease holds, quiet for an hour. A path git tracks is
  never listed; apply re-checks the worktree is still idle.
- `pkg-caches`: npm, bun, pnpm, pip, uv, cargo registry and Homebrew caches of
  50 MB or more. Each is cleaned by the tool's own command (`npm cache clean`,
  `uv cache clean`, `brew cleanup --prune=all`, ...) or, for cargo, by removing
  its one fixed directory; no path is read from disk.
- `models` (gated, `--allow models`): Ollama manifests (removed with
  `ollama rm`, which keeps shared layers) and LM Studio model folders
  untouched for 30 days. The protect-list refuses model roots by design, so
  this class has its own exact-path guard and is only ever allowed by
  `floor` on a node that does not host models.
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

### Forecast the 150 GB free-space line

Run `phm fleet disk-forecast --json` for a read-only, typed
`fleet.disk-forecast.v1` report. It uses the first and last valid samples in
`queue/disk-growth-history.json` (decimal GB), and counts distinct launches in
`metrics/jobs.jsonl` during that interval. `--storage <path>` and `--jobs <path>`
select other records. The projection extends the observed net consumption rate
from the last sample; cleanup and other activity affect it, and the job count
is context, not an attribution. A missing or insufficient history reports
`unknown`; a flat or rising free-space trend reports `not-falling`. A single
sample at or below 150 GB reports `reached`. An unreadable job ledger gives a
null job count. Old samples describe their own interval, not current disk space.

## Node disk floor (`phm disk-maint floor`)

Each Mac of the pool runs its own floor cycle, so one full disk cannot starve
the others. A cycle probes free disk and, only while it is under the node's
floor, reclaims in this order until free space is back above the floor plus a
small headroom (10 percent, at least 5 GB):

1. `worktrees`: merged or closed job worktrees, through the existing reaper
   (nothing here reimplements it). A worktree with commits not on a remote is
   never removed; the plan reports how many were held so they can be pushed.
2. `build-outputs`: build output in idle worktrees and quiet bridge targets.
3. `package-caches`: `pkg-caches` and `caches`.
4. `logs`: run logs, artifacts and sessions past the compress age (7 days,
   compressed first). This tier is plain hygiene and also runs above the floor.
5. `models`: idle models, only on a node that is not meant to host them.

Default floors: `main` 150 GB, `air` 30 GB, `muse` 40 GB, any other node 20 GB
with models kept. The node comes from `--node`, then `~/.ashlr/disk-floor.json`,
then the hostname. The file is optional:

```json
{ "node": "air", "floorGb": 30, "hostsModels": false, "archiveLabel": "Mason Backup" }
```

When free space cannot be read, only the log tier runs. Every cycle, dry run
or not, writes `~/.ashlr/disk-floor/plan-<time>.json` (the newest 20 are kept)
and appends to `~/.ashlr/disk-floor/audit.jsonl` (one line per cycle, tier and
action). Overlapping cycles skip each other through a lock file.

**Archive tier.** When a volume named like `archiveLabel` (or, unset, any
`*backup*` volume) is mounted, run logs, archived job results and model
folders move to `<volume>/PhantomArchive/<node>/<date>/<class>/` instead of
being deleted. Each copy is verified (hash for files, file count and bytes for
folders), indexed in `PhantomArchive/<node>/index.jsonl` and only then removed
from the node; a volume without room keeps the original. Re-pullable Ollama
models are removed, not archived.

The protect-list now also covers `~/Pictures`, `~/Music`, `~/Movies`,
`~/Downloads` and everything on `~/Desktop` except `github/`. Schedule it with
`phm disk-maint schedule --floor --apply --install` (every 30 minutes).
