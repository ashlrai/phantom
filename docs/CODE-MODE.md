# Code mode

Code mode turns recurring fleet jobs into versioned, replayable scripts. When a
job type succeeds the same way often enough, Phantom records the deterministic
part (the read-only probes agents kept running by hand, plus the decision those
probes settle) as a script. Later jobs of that type replay the script directly,
with no model call. A model runs only for what the script cannot settle, and
any probe failure or drift falls back to the full agent run.

## Why

Real dispatch history (`metrics/jobs.jsonl`, Dec 8–15 2026) shows that much of
the fleet's agent time goes to jobs that end empty after a few lookups. For
example, an agent spent 4–12 minutes on `RQ-DRAIN-phantom-1010-R2` only to
conclude "PR #1010 is already closed". Over 14 days:

| Family | Job ids | Agent runs | Ended empty | Median empty-run wall | Median empty-run tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| `pr-drain` | `RQ-DRAIN-<repo>-<n>` | 40 | 24 | 386 s | 58,920 (12 runs logged tokens) |
| `ci-fixup` | `FIXUP-CI-<repo>-<workflow>-<run>` | 139 | 22 | 243 s | logged by 6 runs only |
| `pr-rewrite` | `RQ-PHX-RW<k>-<n>-<lane>` | 107 | 64 | 270 s | 80,509 (29 runs logged tokens) |

Token counts are whatever the lane logged (`tokens_total`, or input + output +
cached input), so they include cached input. Lanes that log no tokens count as
unknown, never as zero.

## How it works

1. **Script.** A script (`phantom.codemode-script/v1`) is data. It holds
   argv templates for read-only probes (`gh pr view|list`, `gh run view|list`,
   `git log|cat-file|ls-tree|merge-base|rev-parse`) and a decision table.
   Any other command is refused at compile time and again at replay. Templates
   live in `src/core/codemode/builtin.ts`.
2. **Compile** (`phm codemode compile`). For each family, compile reads the
   finish rows and each successful run's own log. It counts the runs whose log
   shows the agent running the first probe by hand, and it records
   empty-run wall and token baselines. A family is `promoted` once at least
   `--min-runs` (default 3) real runs show the probe. Until then it stays a
   `candidate`, which replays only with `--force`. Each compile writes
   `<runs>/state/codemode/scripts/<family>.json` plus an immutable
   `<family>.v<N>.json`. The version goes up when the template changes or
   when drift demoted the previous version.
3. **Replay** (`phm codemode replay --job <id>`, or the dispatch host's
   `contrib/mac/code_mode.py`). Probes run in order with no shell and a hard
   timeout. After each probe, the first rule whose probes have all run settles
   the job (exit 0, a `noop` receipt such as `pr_1010_closed`). If no rule
   settles it, replay falls back (exit 20) and hands the probe outputs to the
   agent as facts. A failed or unreadable probe counts as **drift**. Three
   drifted replays in a row demote that version until the next compile.
4. **Ledger.** Each replay appends to `<runs>/metrics/codemode.jsonl`: the
   verdict, reason, replay wall time and the family's empty-run baseline.
   `phm codemode savings` sums agent time and tokens not spent over settled
   replays only.
5. **Routing leftovers.** On fallback, replay reads the lane roster that
   dispatchd writes into every prompt. It names the cheapest lane with a free
   slot: local models (`codex-local`) first, then subscriptions, then org
   credits (`claude-api`, `openai-api`).

On the dispatch host, dispatchd never imports the replayer. It runs one literal
command, `/usr/bin/python3 -I <runs>/bin/code_mode.py replay <job>`, with a hard timeout of 30 s and a
fixed environment (HOME, USER, LOGNAME, TMPDIR, LANG, `PATH=/usr/bin:/bin:/opt/homebrew/bin`,
`GIT_TERMINAL_PROMPT=0`), and reads one JSON object of at most 64 KB from stdout. A non-zero
exit, a timeout, or bad or oversized output means the job launches as before.
The entry point reads `queue/prompts/<job>.md` itself (job id checked, no symlinks, size
capped) and runs `/opt/homebrew/bin/gh` and `/usr/bin/git` by absolute path. Its probes are
checked again before they run: no NUL or line breaks, no git option that can run
code or write a file (`-c`, `--output`, `--ext-diff`, `--textconv`, `--exec`, `--upload-pack`, `--git-dir`, `--work-tree`, `--config` and similar), no gh browser
mode, and `-R`/`--repo` must be exactly OWNER/REPO. The receipt reason is stripped of control characters and capped at
200 characters before it is written anywhere. A probe timeout falls back but is not counted as drift.

Both replayers interpret the same JSON. `test/codemode.test.ts` pins the
Python fixture to the TypeScript template.

## Families in this slice

- **`pr-drain`** (promoted). Rebase-PR jobs. They settle when the PR is
  merged, when a later carry PR naming it merged, or when the PR is closed (no
  rebase target is left). `RQ-DRAINPH<n>` jobs are left out: they rework a
  closed PR fresh, so a closed PR is their input, not a noop.
- **`ci-fixup`** (promoted). Red-workflow jobs. They settle when a newer
  completed run of the same workflow on the same branch passed (the red is
  already gone).
- **`pr-rewrite`** (candidate). Settles when the original PR merged or a
  sibling rewrite merged. Recent agent logs rarely show these probes (1 of 60),
  and a replay over the last 15 jobs settled none. It stays a candidate until
  a better probe earns promotion. The next probe to try: the old PR's test
  paths already exist on master.

## Measured (Dec 15 2026, main dispatch host)

Before means the real agent runs. After means `replay` on the same job ids.
Replays ran on current GitHub state.

- `pr-drain`: we replayed the last 5 `RQ-DRAIN-phantom-*-R2` jobs. All 5
  settled as `pr_<n>_closed` in 0.37–0.48 s each, and all 5 agent runs had
  ended empty with the same conclusion. Agent wall time for those runs was
  138 s, 265 s, 346 s, 747 s and 26,719 s. The one run that logged usage
  (`RQ-DRAIN-phantom-997-R2`, claude-api) spent 121,604 tokens and $0.46.
- `ci-fixup`: of 15 recent jobs, 9 replays found a later green run. In only
  1 of those (`FIXUP-CI-ashlr-md-assemble-verified-md-429600R2`) was the green
  run created before the agent started. That agent still spent 233 s and
  59,768 tokens. The other 8 heals came after launch (often from the agent's
  own fix), so a launch-time replay would correctly have fallen back.
  That one pre-launch heal was an R2 job. R2 jobs recover or retry finished work
  (a pushed branch with no PR), so a green run says nothing about them. The
  family now matches only original jobs (id ends in digits) and reads the run id
  from the "failed on <branch> at <sha> (run <url>)" sentence, not any run URL in
  the prompt. 600 of 603 original FIXUP-CI prompts on the host carry that sentence.

## Operating

- `phm codemode status|compile|replay|savings|candidates [--json]`.
  `candidates` ranks the next job types by runs, empty runs and wall time.
- Touch `<runs>/queue/CODEMODE_OFF` to stop the dispatch-host replayer. Jobs
  then launch exactly as before.
- Every failure path is fail-open: no script, a demoted script, an error or a
  timeout all mean the job launches as before.
