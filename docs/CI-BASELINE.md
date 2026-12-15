# CI baseline analyzer

Use `phm fleet ci-nightly --repo owner/repo --json` to inspect scheduled
workflow timing by run attempt, job and step. Step durations require a
completed, non-skipped step with ordered timestamps inside its measured
job's execution window. Steps without that evidence report a null duration
and sort behind measured steps.

Run `phm ci baseline --json` to inspect open PRs in ashlrai/phantom. Use
`--repo owner/repo` for another repository with a master branch. Analysis is
read-only: it does not rerun jobs, change tests, merge PRs, or update branches.

The version 1 JSON report contains failure groups, per-PR freshness, master
evidence, unknown reasons, degraded evidence-read tallies, and proposed
update-branch commands.

An additive `repairShadow` object is a deterministic advisory sample for offline
repair-routing evaluation. Its first supported class, `refresh-generated-docs`,
covers the exact generated-doc assertions on Phantom across five surfaces
(`cli-docs`, `cli-reference`, `codemap`, `versioned-docs` and `docs-llms`); a
second class, `refresh-generated-adapters`, covers the two
`capabilities/generated` freshness assertions in `test/caps-registry.test.ts` as
the `caps-adapters` surface (the repair there is `phm caps generate`, not a docs
regen); a third class, `refresh-generated-manifest`, covers the clean-tree job's
`scripts/canonical-launcher-digests.json > (generated)` identity as the
`launcher-digests` surface (the repair is
`canonical-launcher-digests.mjs --write`, not a docs regen); and a fourth
class, `sync-candidate-version`, covers the build step's
`scripts/sync-candidate-version.mjs > (version-sync)` identity as the
`version-sync` surface (the check derives the expected version from
`package.json`, so the repair is the same script's write mode with that
version — a deterministic metadata sync, not a docs regen). The `docs-llms`
surface is the same `docs/llms.txt` drift seen through the clean-tree job's own
`(generated)` group identity rather than the docs-sync vitest assertion, and it
folds into the same `refresh-generated-docs` candidate. Each class emits its own
candidate when several drift at once. A candidate needs verified master
failure and at least two unaffected PRs on distinct exact heads per assertion.
It groups overlapping PRs once and returns at most eight example heads, without
logs, excerpts, or free-form text. It is not a queue entry, authorization, or a
command to run a model.

Every completed analysis also appends one bounded row to
`metrics/improve-ci-baseline.jsonl` under the runs dir (`$ASHLR_RUNS_DIR` else
`~/.ashlr-runs`): the group/freshness/master tallies plus the degraded-read
total, per-group `bg-<slug>`
and per-class `shadow-<class>` signal keys, the pass-level evidence signals
(`evidence-degraded` when the analyzer's `degradedReads` tallies are nonzero,
`master-unproven` when `master.known` is false, `prs-unverified` when every
freshness verdict reads `unknown`), and the `--queue`/`--apply` counts
(null when the flag was not passed). The journal is the analysis's durable
memory — `phm improve discover` folds signals that recur across days into
backlog items, so a master failure group or repair-shadow prediction that
keeps appearing becomes work instead of being re-derived from scratch. The
fold also derives one signal the writer never records: `master-unproven`
fires on completed rows whose `masterKnown` tally is 0 — analyses that
finished without being able to prove the master tip's checks — so a chronic
evidence gap (unreadable or incomplete job logs, runs that never complete at
the tip, or a failure shape the parsers do not recognize) becomes work
instead of silently degrading every master verdict. The writer records one
more signal the tallies cannot show: `pr-evidence-blind` fires when the
analyzer's open-PR list read fails outright (`open PRs unreadable` or
`invalid PR list` in the report's `errors`), leaving `prs` empty so every
PR-side tally reads empty while the pass still completes — recurring blind
analyses become work instead of a permanently clean-looking report. The
append is
best-effort: a journal write failure never changes the command's result.
backlog items, so a master failure group, repair-shadow prediction or a
sensor drifting dark becomes work instead of being re-derived from scratch or
reading `ok` forever. The
append is best-effort: a journal write failure never changes the command's
result.

Latest workflow runs are checked against the current head and full checkout SHA in job logs.
Master evidence queries GitHub Actions by both branch and current commit SHA
and verifies each returned run's own head_branch, so a newer run on another
branch at the same commit cannot replace a master run. Runs on other branches
at that SHA are excluded before selecting one run per workflow; if no master
runs remain, master evidence is unknown.
Runs of workflows that automate releases and operations rather than check the
ref's code (`release-please`, `release-prep`, `auto-tag`, `release-train`,
`full-suite-fixforward`, `ecosystem-stats`, `attest-ci-build`,
`publish-canonical-npm`, `preflight-fixer` and `pr-topology`, matched by workflow file
basename) are not master check evidence. `pr-topology` is shadow telemetry:
its dispatch runs check out the default branch by name, which resolves at
step time and can never prove the analyzed head. The release-automation set lands
on nearly every tip through push, schedule and workflow_run triggers,
checks out unpinned refs that can never satisfy the head-proof rule, and
prints no failure shape the parsers recognize — a red run there is
release-pipeline evidence carried by its own ledgers, not a
`shared-baseline` group. `preflight-fixer` is excluded for a different
reason: it checks out `ref: master`, which resolves at step time and can
land on a different commit than the run's head, so its checkout can never
prove the analyzed head — counted as evidence its runs (four crons a day
plus every auto-tag dispatch) could only mark masterKnown false, never
group. `pr-topology` shares that unverifiable-checkout reason: its
`workflow_dispatch` runs land on the default branch but check out
`ref: <default branch>` — a branch name, never the head SHA — into a
trusted-auditor directory, and the workflow is explicitly
non-authoritative shadow telemetry. Leaving them in would mark every open PR unknown on every tip and
leave probable-flake and update-branch readiness unreachable. The exclusion is deliberately narrow: a workflow that can
print a recognized failure on a provable checkout — or one the list has
never seen — still counts, so an unrecognized automation workflow fails
toward unknown, never toward clean.
The PR side applies the same idea one level down: runs of workflows whose
`pull_request` checkout can never prove the analyzed head are not
head-check evidence at all. `perf-budget.yml` and `install-smoke.yml`
check out `actions/checkout` with no `ref:` key, so on `pull_request` the
runner's default is the event merge commit — never the head — and every
their PR run reads unverifiable (`unknown`, or `stale` while the
advisory workflow's frozen `head_sha` trails the current head, since
perf-budget fires only on open, reopen and ready_for_review, never on
synchronize). Both are advisory, non-required checks whose merge-commit
smoke was never head evidence; their runs are dropped before the
per-workflow dedup and head comparison, and a branch left with no check
runs reads the same `missing-or-capped-runs` unknown as an unreadable
list. Their schedule, dispatch and master-push runs still count as
master evidence, where an unpinned checkout does resolve to the head.
Like the master set the exclusion is deliberately narrow: a workflow
that could prove the head — or one the list has never seen — still
counts, so an unrecognized advisory workflow fails toward unknown.
A job proves its checkout one of three ways: echoing `git log -1
--format=%H` followed by the head SHA; printing the `Bound candidate <sha>
to event tree|merge ...` receipt `.github/scripts/ci-source-binding.mjs`
emits after verifying `git rev-parse HEAD` equals the candidate revision;
or, for gate jobs that never run the binding script (secret-shape, quick,
clean-tree, authority-drift, fast-gate, secret-scan and the whole
dependency-audit job), recording `actions/checkout` steps whose resolved
`with: ref:` input is the analyzed head in every checkout group of the log.
Every Git SHA echo and source-binding receipt in the same job log must
identify the analyzed head, even when both forms of proof appear together.
A later conflicting receipt invalidates earlier matching proof. A checkout
step after a matching direct receipt requires fresh proof of the revision,
either a subsequent direct receipt or checkout ref echoes that pin every
checkout step to the analyzed head. For jobs
using checkout ref echoes as proof, the ref must equal the analyzed head exactly. An
unpinned checkout (which falls back to the event's merge commit on pull
requests), a non-SHA ref or a second checkout of anything else leaves the
job unverifiable -- with one exception: on `push`, `schedule` and
`workflow_dispatch` runs GITHUB_SHA is the run's head SHA by definition,
so a checkout step whose `with:` block carries no `ref:` key at all
resolves to the analyzed head and verifies without an echo. That is the
checkout form the scheduled ops workflows (companion-smoke,
install-smoke, perf-budget, unrelated-pr-recover, release-flow-metrics,
custody) use; on `pull_request`/`pull_request_target` the fallback is the
event merge commit or base ref, on `workflow_run` the triggering run's
context, and on a missing or unrecognized event nothing is provable, so
those keep requiring an explicit `ref:` echo or binding receipt. A `ref:`
key of any value still counts as pinned -- `ref: master` resolves at step
time and can land on a different commit than head_sha, so it never
verifies. One further exception: a `git log -1` receipt naming a different
SHA is excused when the same log shows the checkout resolved to the event
merge ref (`refs/remotes/pull/<n>/merge` or the merge queue's
`gh-readonly-queue` branch) -- actions/checkout's pull_request default.
ci.yml's OS aggregate gates are the only always-on jobs that take that
default; they run `ci-os-gate.mjs`, a pure needs-context reducer that
never reads the workspace, so their merge-tree logs drop from evidence
like the checkout-free aggregators, whether they passed or report a
derivative need failure. A binding receipt, a git-log echo of any other
ref, or consumable output (a recognizable failure or per-test pass) in a
merge-tree log keeps the run unknown. A log with a checkout step and no valid head proof keeps
freshness unknown even when it contains no recognizable failure or test pass.
Jobs that never check out the workspace (aggregators such
as Merge Gate) cannot emit any proof; their logs are dropped from evidence
only when they carry no parseable failure or per-test pass output. The
default reporter's green-module pass lines are expected from checkout jobs
that never bound a receipt, so they neither verify nor poison a run; any
other consumable evidence in an unverifiable log keeps the run unknown.
Unreadable, incomplete, capped, or unverified logs are unknown, never clean.
Because those degraded reads were previously silent — a `gh` outage, an API
shape change or parser drift could hold every freshness and master verdict at
`unknown` while the report still looked clean — the report tallies them in
`degradedReads`: `runsLists` counts workflow-runs lists that returned null,
`jobLogs` counts job-log evidence reads that returned null, `masterRef` is 1
when the `branches/master` read could not name the tip sha, and `failureLogs`
counts failure-conclusion logs that parsed zero baseline failures. A designed
absence — an empty runs list, an in-flight or cancelled check, a PR with no
head-verifiable workflow — is not a degraded read and stays uncounted.
Workflow-run and job lists must include a total count matching the number of
returned entries before the analyzer uses them. A partial list can hide a
failed check even when the reported total is inside the 100-entry cap.
A job whose conclusion is not a verdict — `cancelled`, `timed_out`,
`action_required`, `startup_failure` or `stale` — is incomplete evidence
even when its log is absent or empty: the run cannot prove the ref's
checks, so the PR reads `unknown` rather than `fresh` — freshness reason
`incomplete-check`, distinct from `unreadable-log-or-unverified-checkout` —
and master's known state drops. Failure parsing uses verified master job
logs from failed and incomplete jobs. Output from successful or neutral jobs
does not establish a master failure, while the run's verified job logs still
feed failure parsing. Job conclusions that are missing, null or unrecognized
also mark the run incomplete. If an incomplete job's log is unavailable, the
analyzer retains verified sibling logs. These same conclusions on the
workflow run itself mark it incomplete even when every listed job reached
a verdict; a run record with a missing, null, empty or unrecognized
conclusion is likewise incomplete. Verified master failures still contribute evidence. Master jobs
that conclude `success` can supply pass evidence and are excluded from
failure parsing because their logs can include failed attempts before the
final pass. A missing log for a job that reached a verdict still makes the
run's logs unusable. `skipped` and `neutral` conclusions are
deliberate non-verdicts; their logs are not read, so a missing log or
failure text in a neutral job neither hides sibling evidence nor becomes
a master failure. A run record that includes `run_attempt` is read at
`.../attempts/<n>/jobs` so a newer attempt cannot replace the observed
one; a missing attempt keeps the run-level job list, and an invalid
attempt reads unknown. When that attempt is a positive integer that can
name the following attempt, the failure group's run records it as
`runAttempt`. An omitted or non-recordable attempt leaves the field off. A workflow whose conclusion is `failure` is also
a verdict. Verified master failures still contribute evidence. A missing log for a job that
reached a verdict still makes the run's logs unusable. `skipped` and `neutral` conclusions are
deliberate non-verdicts. Jobs with either conclusion are omitted before
checkout verification and log retrieval, so their output cannot supply a
test verdict and missing logs do not invalidate sibling evidence.
A workflow whose conclusion is `failure` is also
deliberate non-verdicts. The analyzer skips their job logs, so neither log
output nor log availability affects failure evidence or freshness. A workflow
whose conclusion is `failure` is also
incomplete when it lists no failed job, including when it lists no jobs
at all. A passing job in such a workflow cannot supply master pass
evidence for a flake rerun.
A head-verified master job that concludes `failure` without a recognized
failure also makes master evidence incomplete. Recognized failures from
sibling jobs still count. Passing siblings cannot establish that a failed
PR test is a probable flake or that a branch update is ready.
The Vitest desktop project also emits named test, suite, pass, and qualification evidence under `desktop/`; those rows are parsed like the other supported suite roots.

Vitest FAIL lines -- including named-project labels such as `|unit|` or `|console|` --
identify tests under `test/` and `src/web-ui/`; AssertionError summaries are scrubbed
and capped at 2,000 characters per failure, with at most 100 failures per log.
A suite that fails to load (transform, parse, or collection error) prints
`FAIL <file> [ <file> ]` with no test name; these group under the
`<file> > (suite)` identity, capture the suite's error line, and count as
passing on master when the file shows any pass evidence -- the file loading
and running is what resolves a suite failure.
The `ci` job's qualification lanes wrap the suite runs in
`.github/scripts/ci-qualification-lane.mjs`, which re-reads each Vitest
JSON report and refuses a case that passed only after a retry -- the
default reporter shows it green, so the step's only failure output is
`Test case passed only after a failed attempt (flaky): <file> > <name>`
on stderr. `<file>` is the report's repo-relative module path under
`test/` or `src/web-ui/` and `<name>` is the JSON reporter's space-joined
ancestor titles plus the case title, not the default reporter's ` > `
chain, so the group keys on the identity the evidence itself printed.
When comparing master failures against pass evidence, the analyzer also
compares case titles with the nesting separators flattened to spaces.
A same-file match vetoes the pass and leaves the master verdict unknown
if the IDs differ. Flattened titles can match multiple cases, so this
comparison only blocks probable-flake reruns and update-branch readiness.
Because it names a real test, the usual dependency closure and pass
evidence apply: a green master module without case failures in any verified
master log for that file resolves a one-off flake on an
unaffected singleton to `probable-flake`/`rerun-failed`, while a flake
repeated across distinct unaffected PR heads -- or printed by master itself -- groups
`shared-baseline` for a stabilization fix. Verdicts naming paths outside
the suite roots, missing case names and near-miss wording stay unparsed,
so an unrecognized lane failure still reads unknown rather than guessed.
When verified master logs include a case failure in the same file, a
green module summary alone cannot establish a named test pass. Different
jobs may run different subsets or render the same case title differently.
TypeScript diagnostics from `tsc`/`tsgo` non-pretty output
(`src/core/foo.ts(41,9): error TS2322: ...`) group per file under a
`<file> > (typecheck)` identity: a typecheck or build break prints no vitest
FAIL lines, so without this shape a red master marked every open PR unknown
and queued no fix. Diagnostics without a repo-relative file path (global
errors such as TS2688), escaping paths and absolute paths stay unparsed, and
every diagnostic line for one file merges into a single failure excerpt. A
`(typecheck)` identity can never be resolved by a vitest pass line, so these
groups classify as `shared-baseline`, `pr-caused` or `unknown` -- never
`probable-flake`.

The `ci` job's "Lint" step on the ubuntu authority 3/3 shard runs
`npm run lint` (`eslint . && npm run lint:realio-lane && npm run
lint:verse-sync-io`). ESLint's stylish formatter prints each file with
messages as its absolute path followed by `line:col severity message
ruleId` rows and closes the run with a `✖ N problems (X errors, Y
warnings)` summary; a lint break prints no vitest, typecheck or TAP line,
so without this shape a red master marked every open PR unknown. Error
rows group per file under a `<file> > (lint)` identity -- warnings never
fail the step without `--max-warnings`, so warnings-only files emit
nothing -- and stylish's absolute `result.filePath` headers resolve
through the same `/<work>/<repo>/<repo>/` checkout marker as TAP
locations; runs without the summary line, paths outside the marker and
non-lintable paths stay unparsed. ESLint's rules are per-file, so the
dependency set is the failing file itself plus `eslint.config.js`,
`package.json` and `package-lock.json`: a file the failing source merely
imports does not count as touched, and the vitest harness ambient set
does not apply. Like `(typecheck)` it can never resolve through a vitest
pass line, so these groups classify `shared-baseline`, `pr-caused` or
`unknown` -- never `probable-flake`. The pass-line guard covers every
parenthesized gate identity, which also closes the hole where a
`(typecheck)` failure on a test path could read a green module line as a
master pass.

The same step's two trailing guards get the same per-file treatment.
`npm run lint:realio-lane`
(scripts/check-realio-lane-membership.mjs) prints
`[check-realio-lane-membership]` section headers followed by bare
repo-relative suite paths: unclassified real-io markers under a missing-members
header (each with its reason line), stale lane-manifest or
measured-fast-allowlist entries, real-I/O/serial-CPU overlaps, and
test-pattern files under `test/` no lane collects (`*.test.tsx`,
`*.spec.*` and other extensions outside the `*.test.ts` vitest lanes
and the `*.test.mjs` node:test lane — dead coverage), plus colocated
backend suites under `src/` (`.test.{ts,tsx}` outside `src/web-ui/`
and `src/raycast/`) that no `.test.ts` file under `test/` imports —
the registration-shim convention that is their only collection path.
Each named path groups under `<file> > (realio-lane)`; the
soft-signal advisory section prints the same path shape but never
fails the step and stays unparsed, as do the ok line, paths outside
the suite shape and sections cut off by a `##[` step boundary. `npm run
lint:verse-sync-io` (scripts/check-verse-sync-io.mjs) prints a
`verse-sync-io: N synchronous call(s)` count header then
`<file>:<line>  <call>(…)  → <hint>` rows for synchronous fs or
child-process calls in `src/core/verse/*-api.ts` route files; each
route file groups under `<file> > (verse-sync-io)`, with rows accepted
only between the header and the next step boundary. Both guards grep
source text and never read a file's imports, so their dependency sets
are closed input lists -- the realio checker plus its two lane
manifests, the measured-fast allowlist and the lane-inventory helper;
the verse checker script alone -- and the vitest harness ambient set
does not apply to either. Like `(lint)` they can never resolve through
a vitest pass line: `shared-baseline`, `pr-caused` or `unknown` --
never `probable-flake`.

The `.github/tests/*.test.mjs` contract suites run under `node --test`, which
prints TAP on the Node 22 CI image. `not ok N - name` results resolve their
file from the diagnostic block's absolute `location:` path through the
`/<work>/<repo>/<repo>/` Actions checkout marker, rebuild nested describe
paths as `suite > test > leaf`, skip derivative `cancelledByParent` and
`subtestsFailed` records, and group file-level load failures under the same
`<file> > (suite)` identity as Vitest suite loads, capturing the runner's `#`
comment diagnostic. Results with no resolvable checkout-scoped location, TAP
`ok` results (which carry no location), and runners on nonstandard work
directories stay unparsed. Because `ok` results carry no file attribution, a
node:test failure classifies as `shared-baseline`, `pr-caused` or `unknown`
only -- never `probable-flake` -- and `master` reads `fail` or `unknown`,
never `pass`.

`npm run check:docs` prints its verdict as one pretty-printed JSON document
(`{` and `}` at column 0) and exits 1 when `ok` is false; each `errors` entry
names the entrypoint file, the offending `href` (null for document-level
problems) and a reason. Errors group per file under a `<file> > (docs-check)`
identity with up to eight `href: reason` lines per excerpt. A broken doc link
on master fails the `ci` and `docs` jobs on every open PR, so without this
shape a red master marked every PR unknown; like `(typecheck)` it can never
resolve through a vitest pass line and classifies `shared-baseline`,
`pr-caused` or `unknown` -- never `probable-flake`. Passing reports
(`ok: true`, empty `errors`), malformed JSON blocks, escaping or absolute
paths, and unrelated JSON stay unparsed. Failure files that are not code
(`.md`, `.json`, assets) have no import closure: their dependency set is the
file itself, so import-looking prose in a document cannot fail the closure
closed.

The Merge Gate `clean-tree` job ("Check generated files") reruns the
tracked-file generators and fails on any dirty `git status --porcelain`
path, printing `generated files are stale; commit the regenerated tree:`
followed by porcelain rows; its `canonical-launcher-digests.mjs --check`
prints `current launcher digest <sha> is missing from the canonical
launcher digest list`, `canonical launcher digest list is invalid`, or the
`--check-history` differs line. Each stale path groups under a
`<file> > (generated)` identity and the digest failures under
`scripts/canonical-launcher-digests.json > (generated)`; rename rows resolve
to the new path and C-quoted paths are unescaped, while unparseable rows
stay unparsed. Generated artifacts have no import closure either, but their
staleness has a known input set: `docs/llms.txt` depends on
`docs/llms-source.txt`, `scripts/generate-docs-llms.mjs`,
`scripts/lib/docs-pages.mjs` and every public docs page (`docs/**/*.md`
minus `docs/internal/`, read once from the master tree listing -- an
unreadable or truncated listing fails the closure closed), and the digest
manifest depends on `bin/ashlr`. Like `(typecheck)` they can never resolve
through a vitest pass line, so they classify `shared-baseline`,
`pr-caused` or `unknown` -- never `probable-flake`.

`npm run build` opens with `npm run check:version`
(`scripts/sync-candidate-version.mjs --check`), the release-metadata gate:
a version bump that reached only some of the tracked files prints one
compact JSON drift report -- `{"version": ..., "changed": [...],
"matches": false, "check": true}` naming the stale files -- and exits 1,
while a structural break (missing file, renamed field, ambiguous URL)
prints `sync-candidate-version: <message>` instead. Both group under
`scripts/sync-candidate-version.mjs > (version-sync)`. The gate reads
exactly the script and the ten metadata files it rewrites, so the
dependency set is that closed input list (seeded as static inputs) and
the vitest harness ambient set does not apply; like the other non-test
identities it can never resolve through a vitest pass line and classifies
`shared-baseline`, `pr-caused` or `unknown` -- never `probable-flake`.
Passing reports (`matches: true`), write-mode results, empty or unknown
`changed` entries, non-semver versions, malformed or multi-line JSON, and
unrelated output stay unparsed.

After `tsc`, `npm run build` runs five node helpers and `vite build`
(ci.yml's Build step, and the `npm ci && npm run build` preambles in
perf-budget.yml and companion-smoke.yml). Each helper's failure output
names itself and groups under `<file> > (build)`: authority-surface
prints `authority-surface: <error>` on stderr (its success summary and
`roots not built yet` note stay unparsed), copy-assets prints
`[copy-assets] source not found:`, an uncaught throw in any chain script
prints node's `file://<abs>:<line>` code-frame header naming the script
(only the six chain scripts -- authority-surface, copy-assets,
build-preparation-builtin, build-identity,
build-release-dependency-inventory and sync-candidate-version -- are
attributed), and the release-dependency-inventory catch prints
`release dependency inventory` messages. Vite 8 (rolldown) diagnostics
print `[UNRESOLVED_IMPORT] Could not resolve '<spec>' in <importer>`
and its commonjs-external throw prints `[vite]: Rolldown failed to
resolve import "<spec>" from "<importer>"`; the importer resolves
repo-relative or through the same `/<repo>/<repo>/` checkout marker as
TAP locations, so the group keys on the real source file whose import
closure decides touched. Helper groups seed their direct data inputs as
static inputs (authority-surface's toolchain manifests, copy-assets'
web public assets and toolgraph manifest, build-preparation-builtin's
evaluator entries and trusted preparation sources, build-identity's
package.json); the release-dependency-inventory script imports compiled
dist modules so its closure cannot resolve and it uses a closed input
list instead. Like the other non-test identities these groups can never
resolve through a vitest pass line and classify `shared-baseline`,
`pr-caused` or `unknown` -- never `probable-flake`. Passing builds,
vite's `built in` summary, rolldown diagnostics whose file lives only
inside the code frame (PARSE_ERROR), node_modules or virtual-module
importers, OOM kills and unrelated output stay unparsed.

The advisory `perf-budget` workflow times the cold paths in
`perf/budgets.json` and prints one pretty-printed
`ashlr.perf-budget-report.v1` JSON document before exiting non-zero.
Each `fail` result
(median over baseline + tolerance) and each `error` result (preflight
break, command timeout, measurement failure) groups per target under
`<budgets file> > (perf-budget) <target id>` -- per-target identities keep
unrelated targets from merging into one group, and `skip` (absent
optional tools) and `pass` results carry no failure. The budgets file is
the unit a master fix restores (re-baseline with `--update-baseline` or
speed the path up); its dependency set is the budgets file plus the
gate's direct inputs -- `bin/ashlr`, `scripts/perf-budget.mjs` and
`scripts/perf-mcp-tools-list.mjs` -- while the measured CLI graph
(`src/**` built to `dist/`) has no enumerable closure, so deeper source
changes stay unattributed. Dependency manifests and toolchain configs
still count through the harness ambient set. Like the other non-test
identities it can never resolve through a vitest pass line and classifies
`shared-baseline`, `pr-caused` or `unknown` -- never `probable-flake`.
Passing reports (`ok: true` or only pass/skip results), other schemas,
malformed or multi-line blocks, absolute or escaping `budgets` paths,
unknown statuses and unrelated JSON stay unparsed.

The `Dependency Audit` workflow audits four npm graphs through
`scripts/npm-audit-with-osv-fallback.sh` -- root full, root production
(`--omit=dev`), Raycast full and Raycast production (`working-directory:
src/raycast`, invoked as `../../scripts/...`) -- and `cat`s npm's audit v2
JSON report into the job log on every attempt. Each vulnerable package
groups under `<lockfile> > (dependency-audit) <package>`: bumping the
dependency or adding a reviewed exception is the unit a master fix
restores. The step command echo before a report fixes its lockfile and
exception graph: non-omit audits consult
`.github/dependency-audit-exceptions.json` under graph `full`, the
Raycast production audit under `raycast-production`, and the root
production audit never consults exceptions at all. npm still lists
excepted advisories inside a failing report, so the parser replays the
gate script's exemption fixpoint -- a package stays exempt while every
`via` entry is an excepted advisory id or a still-exempt package name --
and emits only packages outside the exempt set; a report exempt end to
end passed its step and emits nothing. The analyzer reads the exception
file once from master: an absent file means no exceptions, while an
unreadable or malformed file leaves npm audit reports unparsed (unknown)
rather than risk a phantom group for an accepted advisory; exception
expiry is not re-checked because a completed run was governed by the
exceptions valid at run time. Each lockfile's dependency set is its
manifest, shrinkwrap, `.npmrc`, the lockfile itself, the shared exception
file and the audit script (seeded as static inputs), and the vitest
harness ambient set does not apply. Like the other non-test identities
these groups can never resolve through a vitest pass line and classify
`shared-baseline`, `pr-caused` or `unknown` -- never `probable-flake`.
Invalid reports (non-v2 schema, malformed severity counts), reports with
no preceding step echo, clean reports (`total: 0`) and unrelated JSON
stay unparsed.

When npm's transport fails all three bounded attempts the gate script
falls back to the pinned OSV-Scanner (`scan source --lockfile
<lockfile> --format table`), which prints a `Total N packages affected`
summary and a go-pretty table -- `| OSV URL | CVSS | Ecosystem | Package
| Version | Fixed Version | Source |` rows between `+`-ruled borders.
In the piped CI log the scanner renders its ASCII StyleDefault box (the
rounded unicode style only appears on a TTY and stays unparsed). Each
data row groups per package under the same `<lockfile> >
(dependency-audit) <package>` identity the npm reports use, since
bumping the dependency or adding a reviewed exception is the same unit
a master fix restores; a vuln group's alias ids continue onto
blank-cell rows and join the package's advisory list, ` (dev)` suffixes
come off to match the npm identity, and rows merge per package so one
group carries the printed advisory URLs (bounded). Rows are accepted only inside
a recognized step echo and only when the Source cell names the echoed
lockfile; the scanner's own `IgnoredVulns` config already filtered
excepted advisories, so these groups emit even when the exception file
is unreadable -- the npm fixpoint is the only audit shape that needs it.
Near-miss headers, other table shapes (license, deprecated, OS-package
summaries), wrong-arity rows, invalid package names and sources naming
another file stay unparsed, as do clean scans (the table only renders
when vulnerabilities exist).

The same job's last step audits `desktop/src-tauri/Cargo.lock` with the
pinned cargo-audit binary (`cargo-audit audit --file <lockfile>
--ignore <id>`, also spelled `cargo audit`). There is no machine report:
the tool prints human advisory blocks and ends with its own verdict
lines -- `error: N vulnerability found!` or `error: N vulnerabilities
found!` on exit 1, `warning: N allowed warnings found` for non-denied
advisories on exit 0. The `--ignore` list is applied inside the tool, so
every counted vulnerability is unexcepted and needs no exception
fixpoint -- the OSV leg's convention. Each failing run groups once as
`<lockfile> > (dependency-audit) cargo-audit`, with the verdict line and
the printed `ID: RUSTSEC-...` advisories as the excerpt. The lockfile,
its `Cargo.toml` manifest and the workflow carrying the pinned auditor
version and ignore list are the closed input set a master fix restores,
and the vitest harness ambient set does not apply. Advisory-fetch,
lockfile-parse and other `error:` diagnostics carry no vulnerability
verdict and stay unparsed, as do the pinned-archive `: FAILED` download
checks, warning summaries, verdicts with no preceding audit invocation,
unsafe `--file` values and verdicts echoed after the step's group
boundary.

The `ci` job's "Memory benchmark regression gate" step on the ubuntu
authority 3/3 shard runs `npm run --silent bench:memory -- --check >
/dev/null`, so the script's pretty-printed JSON report never reaches the
job log; only its stderr verdict does. Each governed-arm measurement that
falls below its floor in `src/core/local-eval/memory-benchmark-floors.ts`
prints one line indented two spaces under a `memory benchmark below
floor:` header -- case counts, passed counts vs floor, leak/step/waste
ceilings and open pending decisions -- and the step exits non-zero while
any stands. Violations group under the entry script as
`scripts/benchmark-memory.ts > (memory-benchmark)`: the gate's verdict is
binary, so one identity covers the whole block. The script's import
closure (the benchmark, its floors and the whole `src/core/memory`
implementation) plus `package.json`, `package-lock.json` and
`tsconfig.json` -- the toolchain files that shape how tsx compiles and
resolves it, seeded as static inputs -- is the dependency set a master
fix restores, and the vitest harness ambient set does not apply. Like
the other non-test identities these groups can never resolve through a
vitest pass line and classify `shared-baseline`, `pr-caused` or
`unknown` -- never `probable-flake`. The measurement run without
`--check`, the discarded JSON report, `MEMORY_BENCH_ARGUMENTS` usage
errors (exit 2 with no stderr), passing runs, a bare header with no
violation lines, non-indented or deeper-indented followers and unrelated
output stay unparsed.

The `ci` job's pack-smoke steps on the ubuntu authority 1/3 shard verify
the same-job build before the suites run and again in `Pack smoke
(exports map)`: `Capture pack smoke build snapshot` runs
`npm run check:pack-contracts` (node:test TAP, parsed above),
`ci-pack-smoke.mjs capture`, `check:first-paint:built` and
`ci-pack-smoke.mjs prepare`; the exports-map step reuses, verifies and
captures the retained snapshot through the same script and
`scripts/hosted-build-artifact.mjs` (also invoked by the
`attest-ci-build` workflow's `qualify` verb). Both scripts funnel every
refusal -- stale or mutated build output, a missing artifact, a drifted
source tree, an unexpected tarball -- through one stderr prefix:
`pack smoke refused: <assert message>` and
`hosted artifact refused: <assert message>`. Each script groups under its
own `<script> > (pack-smoke)` / `<script> > (hosted-artifact)` identity;
the prefixed header line is the failure identity, so multiline assert
continuations (a drift list under `source changed after build:`) stay
excerpt-free rather than minting second groups. The gate script plus the
repository inputs it reads directly is the unit a master fix restores:
`package.json` for the pack smoke (it verifies the packed name/version
against the manifest) and `package.json` plus `package-lock.json` for
the artifact gate (it hashes the tracked lockfile set it admits), seeded
as static inputs since the measured dist/ graph has no enumerable
closure; the vitest harness ambient set does not apply. Like the other
non-test identities these groups can never resolve through a vitest pass
line and classify `shared-baseline`, `pr-caused` or `unknown` -- never
`probable-flake`. Release-only refusals (`release smoke refused:`,
`isolated release tree refused:`, `same-runner release input refused:`,
`Offline partition comparison refused:`), empty messages, non-prefixed
assert output and unrelated lines stay unparsed.

The same `Capture pack smoke build snapshot` step then runs
`npm run check:first-paint:built` --
`scripts/check-first-paint-budget.mjs --no-build --out-dir
dist/core/web/public/next --budget-kb 354 --mobile-budget-kb 250` --
which walks the Vite manifest's static-import closure of each
first-paint root (`index.html` -> `main.tsx` -> the Verse apps and
their chat or home screens), sums the chunk bytes and prints one
verdict per arm: `OVER BUDGET: chat first-paint critical JS <kb> KB
(budget <kb> KB)` and `OVER BUDGET: phone (/verse/m) first-paint
critical JS <kb> KB (budget <kb> KB)`. Each over-budget verdict groups
per arm under `scripts/check-first-paint-budget.mjs > (first-paint)
chat` / `> (first-paint) phone` -- the arms measure different closures
against different budgets, so a phone regression never merges into
the chat group -- and the script's own `check-first-paint-budget:
<message>` error path (a renamed first-paint root, a manifest import
with no entry, a missing manifest) groups under `> (first-paint)
gate`. The measured dist/ graph has no enumerable closure -- the
web-ui static closure alone runs to hundreds of modules, past the
import walk's bound -- so each identity's dependency set is a closed
input list: the checker script, `vite.config.web.ts` (which folds
the first-paint chunks and names the presentation-format group
members), `package.json`, `package-lock.json`,
`src/web-ui/tsconfig.json`, `src/web-ui/index.html`,
`src/web-ui/main.tsx` and the arm's named manifest roots; the gate
identity takes the union of both arms. The vitest harness ambient set
does not apply. Like the other non-test identities these groups can
never resolve through a vitest pass line and classify
`shared-baseline`, `pr-caused` or `unknown` -- never
`probable-flake`. OK verdicts, the per-file `N.N KB  <file>` listing,
`--json` reports, npm lifecycle noise and unrelated output stay
unparsed.

The PR-visible trust gates fail with no vitest, typecheck or TAP line
naming them, so each gets its own count-or-verdict identity. The
`secret-shape` job pipes the candidate diff through the pinned
`.github/tests/secret-shape/scrub.pl --check --allow-fixtures`, which
prints only `<blocked> allowed=<n>` and never a matched value; a nonzero
blocked count groups under `.github/tests/secret-shape/scrub.pl >
(secret-shape)` and the count line is the whole excerpt. The
`secret-scan` job runs the pinned gitleaks binary with `--redact` and no
`-v`, so finding detail never reaches the log -- only the scanner's own
`WRN leaks found: <n>` summary -- and a nonzero count groups under
`.github/workflows/ci.yml > (secret-scan)`, the workflow that pins the
version and owns the invocation. The `quick` job's pull-request-only
`Require release-please provenance for version bumps` step fails a
version bump outside a same-repository `release-please--*` branch with
`::error::<changed carriers>. Only the release-please PR may change the
release version; ...`, or reports a gate malfunction as `release
version provenance check failed: <message>`; both group under
`.github/scripts/release-version-provenance.mjs > (version-provenance)`.
The diff and commit-range scans have no enumerable repo input -- any
diff line or scanned commit can carry the shape -- so the scanner groups
key on the gate definition itself and a shape carried inside a PR's own
diff stays unattributed rather than guessed at a file; only a PR
touching the scanner or workflow counts as `pr-caused`. The provenance
check reads exactly its script plus `package.json` and
`.release-please-manifest.json`, seeded as static inputs so a PR bumping
either carrier is `pr-caused`. Like the other non-test identities these
groups can never resolve through a vitest pass line and classify
`shared-baseline`, `pr-caused` or `unknown` -- never `probable-flake`.
Clean scans (`0 allowed=<n>`, `no leaks found`, `leaks found: 0`), the
provenance pass lines, unrelated `::error::` annotations and unrelated
lines stay unparsed.

Either scanner step can also fail before it prints a verdict, which used
to leave every open PR unknown because no count or summary line exists.
The `secret-shape` step's pinned-hash check prints
`.github/tests/secret-shape/scrub.pl: FAILED` (or `FAILED open or read`)
when the workflow pin and the script disagree, `secret-shape base is
missing` when the candidate base cannot be resolved, and perl's own fatal
diagnostics (`syntax error`, `aborted due to compilation errors`,
`BEGIN failed`, `requires explicit package name`, `Undefined subroutine`,
`Can't call method`, `Search pattern not terminated`,
`Unrecognized character`) when the script dies -- all grouped under
`.github/workflows/ci.yml > (secret-shape-gate)`. The `secret-scan` job's
pinned-archive check prints `<path>/gitleaks.tar.gz: FAILED` on a hash
mismatch and the scan step prints `secret scan refused an incomplete
commit range` when the range cannot be resolved -- grouped under
`.github/workflows/ci.yml > (secret-scan-gate)`. sha256sum's WARNING
summary line alone, `: OK` check lines, archives other workflows pin
(`cargo-audit.tgz`, `osv-scanner-download`), non-fatal perl warnings and
partial refusal text stay unparsed. A gate-bootstrap group's dependency
set is the closed list of repo files its step executes -- the workflow
itself plus `scrub.pl` for secret-shape and `ci-fetch-range.mjs` for
secret-scan's merge-group/push scan-base path -- with no vitest harness
ambient set, so a PR touching any of them is `pr-caused` and the rest
classify `shared-baseline`, `pr-caused` or `unknown` -- never
`probable-flake`.

The ci.yml helper gates under `.github/scripts/` fail with only the
script's `console.error` line plus the runner's
`##[error]Process completed with exit code` step marker -- no vitest,
TAP, typecheck or report shape names them. GitHub wraps each `run:`
step in a `##[group]Run <script>` block, so the analyzer attributes the
marker to the step's script when every script line is a `set` option
preamble, a `node --test` invocation or one whitelisted gate script,
all gate lines naming the
same file: `ci-fetch-range`, `ci-source-binding`, `ci-site-lane`,
`ci-mac-rotation`, `ci-dep-graph`, `ci-fast-select`, `ci-fast-inputs`,
`ci-green-reuse`, `ci-mcp-selection`, `ci-qualification-lane`, `ci-fast-run`,
`ci-os-paths` and `ci-os-typecheck` group under
`.github/scripts/<script> > (<gate>)`, and the weekly
release-flow-metrics schedule's pure
`node .github/scripts/ci-release-metrics.mjs --write ...` step groups
under `.github/scripts/ci-release-metrics.mjs > (release-metrics)`.
`ci-os-gate` is not listed: it only
runs in the OS aggregate gate jobs, whose pull_request logs drop as
merge-tree aggregators and whose verified failures always derive from a
`needs` result the upstream job's own log already reports. A `tsc`
diagnostic inside a gate step's output suppresses the gate group the same
way a vitest `FAIL`, TAP `not ok`, `[test-ci]`/`[test-ci:sharded]` watchdog,
or qualification flaky-case line does, because the owning parser handles it.
Mixed bash, `uses:` actions,
non-whitelisted scripts and ambiguous multi-script steps stay
unattributed, and a `not ok` or vitest `FAIL` line in the step's own
output means the companion test runner owns the failure -- the gate
group is suppressed. Each gate's inputs are the script, its import
closure and the workflow file that defines its step (`.github/workflows/ci.yml`
for the ci.yml gates, `.github/workflows/release-flow-metrics.yml` for
the metrics recorder), with no
vitest harness ambient set; `ci-os-typecheck` adds `package.json` and
its `PROJECTS` producers (`ci-fast-inputs` and `ci-dep-graph`), and
`ci-qualification-lane`'s import closure is node
builtins only, so its inputs are seeded with the report-shaping surface
instead (package/TypeScript manifests, vitest configs, `test-ci`/`test-ci-sharded`
wrappers and shard plan, progress reporter, tool-path module, lane-membership
and sequencer modules, setup files and duration table); `ci-fast-run` widens that
closed list with
the plan producer (`ci-fast-select`), the spawned test wrapper
(`scripts/test-ci.mjs` and the reporter/tool-path reads it loads) and
the vitest config/setup surface the affected-test and web shards
execute under, because a crash in any of them prints the same unnamed
step marker on the os_sensitive fast lanes. Like the other non-test
identities these groups classify `shared-baseline`, `pr-caused` or
`unknown` -- never `probable-flake`. The os_sensitive fast lanes emit
checkout-pinned job logs on pull requests, so their pure steps are
listed; scripts whose pure steps only appear in other macOS/Windows
lanes, in release pipelines outside the master run queries, or in
merge-group-only jobs stay unlisted. `preflight-fixer.mjs` is not
listed either: its report step exits 1 by design whenever predicted
reds exist, so step attribution would emit a phantom script group
beside the real per-file red groups -- its reds parse through the
progress-reporter shape below instead.

The `Install dependencies` steps run a bare `npm ci` (with or without
`--ignore-scripts`/`--no-audit`/`--no-fund`), so a broken manifest or
lockfile on master fails every fresh PR before any test runs and npm's
own `npm error <detail>` block is the only evidence. The analyzer
tracks the same `##[group]Run` step boundaries, but a step qualifies
only when every script line is a pure `npm ci` invocation: `npm ci &&
npm run build` preambles, `npm install` toolchain fetches, `uses:`
actions, mixed bash, `npm run` script steps (whose `npm error Lifecycle
script` blocks must not be claimed) and steps that die without an
`npm error` line stay unattributed. Failures group under
`package-lock.json > (install)`; the dependency set is the closed input
list -- `package.json`, `package-lock.json`, `npm-shrinkwrap.json`,
`.npmrc` and `.github/workflows/ci.yml`, the only workflow whose root
install runs on analyzed refs with a verifiable checkout -- with no
vitest harness ambient set, so a PR touching any of them is
`pr-caused` and the rest classify `shared-baseline`, `pr-caused` or
`unknown` -- never `probable-flake`.

The install-smoke jobs' "Install this commit" and "Install the
published release" steps run `node
.github/scripts/ci-install-smoke.mjs <verb>` on the linux lane whenever
a pull request or merge group trips the `xplat_install` path filter (and
on the daily schedule and dispatch). The script funnels every refusal --
an npm pack/install exit, a missing packed tarball or `phm` shim, a
version mismatch, a bad published-release checksum or download -- through
one `console.error` line plus the runner's step-failure marker, so the
analyzer tracks the same `##[group]Run` step boundaries and attributes
the marker when every script line is the same install-smoke invocation.
The two verbs are different gates with different closed input lists:
`commit` builds, packs and installs this checkout, so `package.json`
(version, files, bin), `package-lock.json`, the packed `bin/ashlr` shim
and `.github/workflows/ci.yml` count as inputs and group under
`.github/scripts/ci-install-smoke.mjs > (install-smoke-commit)`;
`release` fetches and installs the published npm artifact, which no diff
can change, so only the script and the workflow step count and failures
group under `> (install-smoke-release)`. Build diagnostics the step's own
`npm run build`/`npm pack` prints still belong to the typecheck and
build-step parsers. Mixed bash, `uses:` actions, other scripts,
ambiguous multi-command steps and cancelled steps stay unattributed, and
like the other non-test identities these groups can never resolve
through a vitest pass line: `shared-baseline`, `pr-caused` or `unknown`
-- never `probable-flake`.

The docs lane's "Run tests that read Markdown" step pipes
`.github/scripts/select-docs-markdown-tests.mjs` through `mapfile`,
refuses an empty selection with the guard's own `no Markdown-reading
tests found` line and only then runs `npm run test:ci` on the
survivors. A selector that exits nonzero -- zero Markdown readers after
a test rename, or a crash reading `test/` -- leaves stdout empty, so
the guard fires and the step fails before vitest runs: the marker line
plus the runner's exit-code marker are the only evidence, no vitest,
TAP, typecheck or report shape names it. The analyzer qualifies the
step only when every script line is one of the three pipeline lines and
all three appear, requires the selector's own marker line in the step
output (a `test:ci` infrastructure exit without a vitest or watchdog
shape stays `unknown`), and suppresses the group when a vitest `FAIL`,
suite `FAIL`, TAP `not ok` or test-runner verdict shows the selected
tests or the runner own the failure. Failures group under
`.github/scripts/select-docs-markdown-tests.mjs >
(docs-markdown-tests)`; the script reads `test/*.test.ts` and
`test/helpers/*.ts` as data, so the closed input list is the script and
`.github/workflows/ci.yml` -- a PR that removes the last
Markdown-reading test classifies `unknown` rather than guessing, and
like the other non-test identities these groups classify
`shared-baseline`, `pr-caused` or `unknown` -- never `probable-flake`.

The test runners' own watchdog verdicts get the same treatment.
`scripts/test-ci.mjs` wraps every `npm run test:ci` invocation -- the
fast-gate affected-test shards (through `ci-fast-run.mjs`), the quick
job's selected contract test and the full lanes' hermetic steps --
with a private HOME, an inactivity watchdog and a hard runtime cap,
and `scripts/test-ci-sharded.mjs` plans the complete partitions from
the measured duration table before spawning the same wrapper per
shard. When the wrapper itself fails -- Vitest hangs past the idle
window or the hard cap, dies by signal, cannot spawn, the Node floor
is unmet, or the shard plan cannot be built -- the step prints only
its bracketed verdict (`[test-ci] idle-timeout ...`, `[test-ci]
hard-runtime-cap ...`, `[test-ci] received SIGINT|SIGTERM ...`,
`[test-ci] failed to start Vitest: ...`, `[test-ci] Vitest exited
via signal ...`, `[test-ci] Node >=22.15.0 ...`, `[test-ci:sharded]
cannot plan balanced shards: ...`, `[test-ci:sharded] <shard> failed
to start: ...`) with no vitest FAIL, TAP, typecheck or report shape
naming it, so a stalled or crashed runner used to leave every open PR
unknown. Verdicts group under `scripts/test-ci.mjs > (test-ci)` and
`scripts/test-ci-sharded.mjs > (test-ci-sharded)`; each identity's
dependency set is a closed input list -- the runner scripts, the
type-stripped memory-policy module the wrapper reads as text, the
reporter and vitest config surface the spawned run executes under,
the shard plan's duration table and the wrapper the orchestrator
spawns, plus the toolchain manifests -- since the wrapper's computed
`data:` import gives no enumerable closure and the vitest harness
ambient set does not apply. A hang is usually caused by test content
the runner cannot name, so test files never count as touched: a
master stall still groups `shared-baseline` for a fix brief. Like the
other non-test identities these groups can never resolve through a
vitest pass line and classify `shared-baseline`, `pr-caused` or
`unknown` -- never `probable-flake`. Heartbeat, capacity-observer,
job-memory, lifecycle (`started`/`exited`), aggregate
(`FAIL (...)`/`PASS (...)`), usage and report-summary lines stay
unparsed: `exited` lines fire on ordinary test failures and on the
stop-others SIGTERM cascade, so they can never be runner identities.

The windows portability 1/3 shard's "Test native path and lifecycle
authority" step runs `node
scripts/test-native-path-lifecycle.mjs -- <files> -t <selector>`: the
wrapper validates its argv manifest against a closed file/selector
contract, then spawns `scripts/test-ci.mjs` once per group under one
aggregate hard-runtime cap. Its own verdicts -- `invalid native
path/lifecycle test manifest` on an argv/contract drift (exit 2,
before any test runs) and `[native-path-lifecycle] aggregate
hard-runtime-cap reached after <N>ms` on a cap kill -- are the step's
only failure output: a cap kill leaves the dot reporter's partial
progress plus the verdict line, so without this shape a drifted
manifest or a wedged run marked master evidence incomplete and left
every open PR freshness-unknown. Verdicts group under
`scripts/test-native-path-lifecycle.mjs > (native-path-lifecycle)`;
the dependency set is a closed input list -- the wrapper, the ci.yml
step whose argv is the manifest contract, the spawned `test-ci`
runner, the reporter and vitest config surface it executes under, the
lane-membership and sequencer modules, the setup files and the
toolchain manifests -- minus the shard plan and duration table this
step never runs, and test files never count as touched since a hang
cannot name its suite. Inner test-ci watchdog verdicts and vitest FAIL
lines still belong to their own parsers. Like the other non-test
identities these groups can never resolve through a vitest pass line:
`shared-baseline`, `pr-caused` or `unknown` -- never
`probable-flake`.

The scheduled companion smoke gets the same treatment.
`.github/workflows/companion-smoke.yml` builds the ref and runs
`node scripts/companion-workflow-smoke.mjs --published`, which prints
one `<mark> <check-id>: <detail>` row per companion seam -- `ok  `,
`warn`, `FAIL` or `skip` -- and closes with the tally `N pass, N
warn, N fail, N skip`; only FAIL rows fail the step. Rows group under
`scripts/companion-workflow-smoke.mjs > (companion-smoke)
<check-id>` -- the check id is the unit a master fix restores -- and
count only inside a log carrying the smoke's own tally whose fail
count equals the FAIL rows, so a truncated or interleaved log stays
unparsed. The dependency set is a closed input list (the script and
the workflow step that invokes it): the checks exercise published
companions plus the ref's built `dist/` graph, which has no enumerable
closure. Like the other non-test identities these groups can never
resolve through a vitest pass line: `shared-baseline`, `pr-caused` or
`unknown` -- never `probable-flake`.

The macOS Python suite gets the same treatment.
`.github/workflows/mac-python.yml` runs `python3 -B -m unittest
discover -v` in `contrib/mac/tests` on `pull_request` (contrib/mac
paths), master pushes to the same paths and dispatch. unittest `-v`
prints one `test (module.Class.test) ... ok|FAIL|ERROR|skipped` line
per case, then an errors section of `=` separator, `FAIL:`/`ERROR:`/
`UNEXPECTED SUCCESS:` header carrying the dotted id, `-` separator and
traceback body, closing with `Ran N tests` and a `FAILED (failures=…,
errors=…, unexpected successes=…)` tally. Blocks group under the
discovered test module as `contrib/mac/tests/<module path>.py >
(unittest) <Class> > <method>`; class-level setUpClass/tearDownClass
errors group under `(unittest) <Class>` and
`unittest.loader._FailedTest.<module>` import errors under
`(unittest)` alone. Blocks count only inside a log carrying exactly
one `Ran N tests` line and one `FAILED`/`OK`
summary whose failure, error and unexpected-success counts equal the
parsed blocks, so a truncated, interleaved or second-suite log and an
`OK` suite stay unparsed. The dependency set is the contrib/mac
machinery tree -- every regular file under `contrib/mac/` except
markdown docs and sibling `test*.py` modules, which are independent
unittest modules -- plus a closed list of the repo files the suite
reads outside contrib/mac (the workflow itself, `fleet/manifest.json`,
the two `test/fixtures/` files and the `src/cli/index.ts` entry its
phm stub execs), seeded from one recursive master tree listing; an
unreadable or truncated listing fails the set closed. Because the
suite prints no vitest pass-line shape these groups classify
`shared-baseline`, `pr-caused` or `unknown` -- never
`probable-flake`. The workflow's pull_request checkout is unpinned, so
PR runs resolve to the event merge commit and can never prove head
evidence; the parser's reach is master evidence, where a red
mac-python run used to mark `masterKnown` false and queue no fix.

The custody workflow's verify job gets the same step attribution.
`.github/workflows/custody.yml` runs three single-command gates on
macos-15 -- `swift test --package-path tools/custody`, `swift build -c
release --package-path tools/custody` and `bash -n
scripts/install-custody.sh` -- and each prints only its own tool's
diagnostics (swiftc `error:` lines, `** BUILD FAILED **`/`** TEST
FAILED **`, bash `line N: syntax error`) plus the runner's step-failure
marker, so a broken custody helper on master used to mark the whole tip
unknown. The analyzer attributes the marker when every script line in
the `##[group]Run` block is the same custody command; mixed steps,
other swift invocations, `uses:` actions, cancelled and passing steps
stay unattributed. Failures group per step kind under
`tools/custody/Package.swift > (custody-test)` and `> (custody-build)`
-- the package's Sources/Tests graph is Swift with no import closure
the analyzer can walk, so each group's closed inputs are the workflow
step definition and the package manifest -- and under
`scripts/install-custody.sh > (custody-installer)` for the installer
syntax check, whose inputs are the workflow and the script itself.
Because the workflow triggers on master pushes to the custody paths, a
weekly cron and dispatch -- never `pull_request` -- these groups are
always master-observed shared-baseline evidence that queues a master
fix, and like the other non-test identities they can never resolve
through a vitest pass line.

The mac-python workflow's pool-bridge gate gets the same treatment.
`.github/workflows/mac-python.yml` runs
`contrib/mac/host-integration/verify-pool-bridge.sh`, which exercises
the Seatbelt profiles and process-group cancellation offline and
prints one compact JSON verdict --
`{"schema":"mac-pool-bridge-verify.v1","mode":"macos","ok":false,
"profileSha256s":{...},"checks":{"zaiInside":true,...}}` -- exiting
nonzero when any check fails, or the schema-less
`{"ok":false,"checks":{"scratch":false},"profileSha256s":{}}` when its
mktemp fails before the harness runs. Each false check groups under
its own `contrib/mac/host-integration/verify-pool-bridge.sh >
(pool-bridge) <check>` identity so a master fix names the seam it
restores. A verdict counts only as the producer's closed contract --
the schema literal or the scratch-only variant, `ok` strictly false, a
non-empty checks map of bounded identifier names carrying booleans
with at least one false, and exactly one candidate verdict per log --
so passing verdicts, malformed or foreign JSON, a second verdict and
unrelated output stay unparsed. The dependency set is a closed input
list (the verify script, the two sandbox profiles it derives and
probes, the reservation-supervisor and evidence modules it imports,
and the workflow step that invokes it), so the vitest harness ambient
set cannot reach it. Like the other non-test identities these groups
classify `shared-baseline`, `pr-caused` or `unknown` -- never
`probable-flake`. The workflow's pull_request checkout is unpinned, so
PR runs resolve to the event merge commit and can never prove head
evidence; the parser's reach is master evidence, where a red
pool-bridge verdict used to mark `masterKnown` false and queue no fix.

The authority-surface-delta workflow gets the same step attribution.
`.github/workflows/authority-surface-delta.yml` runs on every
`pull_request` with checkout pinned to the pull request head SHA, so
its job log is head-verifiable PR evidence. Its one build step is
heterogeneous bash -- `set -euo pipefail`, a `build_one()` function
running `npm ci`, `npx tsc` and `node scripts/authority-surface.mjs`
twice (head, then a `git worktree add` base) and the closing `node
scripts/authority-surface-delta.mjs` comparison -- so no
every-line-is-X step qualification can claim it, and a failure that is
not a tsc diagnostic or an `authority-surface: <error>` line (the npm
ci resolves, the worktree add, the delta script's own usage or parse
errors, a shell error) left the run's only evidence as the bare
step-failure marker: every open PR read freshness-`unknown` with no
master fix queued. The analyzer qualifies the step when its echoed
script invokes the delta script -- a repository-unique signature no
other workflow prints -- and emits once under
`.github/workflows/authority-surface-delta.yml > (authority-delta)` on
the runner's exit-code marker unless a shape an earlier parser owns
appears in the step's own output: tsc diagnostics keep their
`(typecheck)` groups, `authority-surface: <error>` lines keep their
`(build)` group under `scripts/authority-surface.mjs`, and vitest/TAP
failure shapes suppress like the helper gates. The excerpt prefers the
step's `npm error` lines, then its last few non-empty lines, then the
marker itself. The closed input list names the workflow step, both
scripts it drives and the manifest/toolchain inputs `npm ci` and `tsc`
read. Because the workflow is `pull_request`-only these groups are PR
evidence -- `shared-baseline`, `pr-caused` or `unknown`, never
`probable-flake` -- and a singleton unaffected observation stays
`unknown` rather than guessing.

ci.yml's own native broker gate gets per-step-kind attribution. The
`native-macos-broker-foundation` job runs the desktop broker's Rust
checks on macos-latest only off `pull_request`, `push` and
`merge_group` heads -- the six-hourly master cron, non-release-gate
dispatch and the release verify's `workflow_call` -- with checkout
pinned to `ref: ${{ github.sha }}` plus the ci-source-binding receipt,
so its logs are verifiable master evidence. Its script steps print
only their own tool's diagnostics -- rustc `error[EXXXX]:` blocks with
`--> file:line:col` spans, clippy's `-D warnings` promotions,
rustfmt's `Diff in <file>:<line>:` hunks, cargo test's
`test result: FAILED` tallies, the fingerprint and cache-identity
heredocs' thrown
`Error:` lines, the fixture's `refusing unexpected` guards and the
cleanup's `test ! -e` probes -- plus the runner's step-failure marker:
no vitest FAIL, TAP `not ok`, typecheck or report shape names them, so
a broken broker crate or a drifted rustfmt file on master used to mark
`masterKnown` false and leave every open PR freshness-unknown. These
steps are multi-line bash and node-heredoc scripts, so a
`##[group]Run` block qualifies when its collected script lines hit
exactly one step signature -- the `cargo test|clippy|check
--manifest-path desktop/src-tauri/Cargo.toml` invocations, the rustfmt
file list, the fingerprint's `nativeInput` predicate, the cache
check's `EXPECTED_CARGO_CACHE_KEY` destructure, the fixture's
resources `mkdir -p` and the cleanup's `rmdir`; mixed or unrecognized
scripts, `uses:` actions (checkout, rust-toolchain, cache
restore/save), other cargo invocations, cancelled and passing steps
stay unattributed. Failures group per step kind under
`desktop/src-tauri/Cargo.toml > (native-test)`, `> (native-clippy)`
and `> (native-check)`, `desktop/src-tauri/src/lib.rs > (native-fmt)`,
`desktop/src-tauri/Cargo.toml > (native-fingerprint)`,
`.github/workflows/ci.yml > (native-cache-identity)`,
`desktop/src-tauri/tauri.conf.json > (native-sidecar-fixture)` and
`.github/workflows/ci.yml > (native-cleanup)`. Rust has no import
closure the analyzer can walk, so the cargo and fingerprint
identities share one closed input list -- the fingerprint step's own
`nativeInput` predicate: its explicit manifest/toolchain candidates
plus every tracked file under `src/`, `capabilities/` and `icons/` --
while the rustfmt gate lists its four named files and the env-only
cache check, fixture guard and cleanup list just the workflow step
definition (the fixture also reads `tauri.conf.json`'s resources
config). Because the job never runs on `pull_request` heads these are
always master-observed shared-baseline groups that queue a master
fix, and like the other non-test identities they can never resolve
through a vitest pass line.

ci.yml's native-platform lanes get the same step attribution for their
two repo-script gates. The `Clean disposable native launchd fixture`
step (`node scripts/cleanup-launchd-test.mjs`, `if: always()` on the
macos-latest shared-queue shard and the mac-general/mac-isolated jobs)
refuses with plain `error.message` lines -- a missing `RUNNER_TEMP`, a
malformed cleanup manifest, a `launchctl print` that fails the
exact-ownership check or cannot prove the service absent -- and the
`Test native path and lifecycle authority` step (`node
scripts/test-native-path-lifecycle.mjs -- <files> -t <selector>` on the
windows portability 1/3 shard) exits 2 on an invalid manifest, 124 on
its aggregate hard-runtime cap or 1 on a spawn error. No vitest FAIL,
TAP `not ok`, typecheck or report shape names these wrapper-level
failures, so a broken cleanup contract or a drifted manifest on master
used to mark `masterKnown` false and leave every open PR
freshness-unknown. The analyzer tracks the same `##[group]Run` step
boundaries, but the scripts live under `scripts/` rather than
`.github/scripts/`, so they get their own table: the cleanup step is a
bare no-argument invocation and anchors exactly, while the lifecycle
step's file list and `-t` selector vary with the suite so its match
anchors on the script path; every script line must invoke the same
gate, and mixed scripts, other commands, `uses:` actions, cancelled
and passing steps stay unattributed. The lifecycle wrapper propagates
its inner `test-ci` runs' exits, so a vitest `FAIL`, suite `FAIL`, TAP
`not ok` or `[test-ci]`/`[test-ci:sharded]` verdict in the step's own
output suppresses the wrapper group -- the dot reporter still prints
`FAIL <file> > <name>` summary lines -- while a wrapper verdict with
no owned shape groups under the script. Failures group under
`scripts/cleanup-launchd-test.mjs > (launchd-cleanup)` and
`scripts/test-native-path-lifecycle.mjs > (native-path-lifecycle)`.
The cleanup script consumes the manifest the m93 launchd integration
test writes under `RUNNER_TEMP` plus the launchd runtime contract
`generateServiceDefinition` emits, which its `exactRuntime` check
verifies against `launchctl print`, so its closed inputs are the
script, the three ci.yml step definitions, the manifest writer and
`src/core/daemon/service.ts`; the lifecycle wrapper validates the
workflow's file list and selector then spawns `scripts/test-ci.mjs`
per file group, so its inputs are the script, the spawned runner and
the step definition. Because these jobs never run on `pull_request`
heads the groups are always master-observed shared-baseline evidence
that queues a master fix, and like the other non-test identities they
can never resolve through a vitest pass line.


ci.yml's `site` job gets the same step attribution for its ecosystem
JavaScript syntax gate. The job runs only off `pull_request` and
`merge_group` heads -- master pushes whose classify lane is `site`,
the six-hourly schedule and dispatch -- with checkout pinned to
`ref: ${{ github.sha }}` plus the ci-source-binding receipt, so its
logs are verifiable master evidence. Its "Check ecosystem JavaScript
syntax" step runs `node --check site/assets/star-history.js && node
--check site/assets/ecosystem.js`, and a syntax error prints only
node's check output -- an absolute `<path>:<line>` header, blank
lines, then `SyntaxError: <message>` with node's internal stack and a
`Node.js v...` trailer -- plus the runner's step-failure marker: no
vitest FAIL, TAP `not ok`, typecheck or report shape names it, so a
broken site asset on master used to mark `masterKnown` false and
leave every open PR freshness-unknown. The `##[group]Run` block
qualifies only when its collected script is exactly the check
command; mixed steps, other node invocations, `uses:` actions,
cancelled and passing steps stay unattributed, node --test's own
SyntaxError diagnostics under a different step signature never reach
the parser, and the `&&` chain short-circuits so at most one file
reports per step. The absolute path resolves through the doubled
`<repo>/<repo>` checkout marker into a closed two-file vocabulary,
and each failure groups under `<file> > (site-js)` -- a syntax error
is a property of the file's own bytes, so each group's closed inputs
are the workflow step and the checked file itself. Because the job
never runs on `pull_request` heads these are always master-observed
shared-baseline groups that queue a master fix, and like the other
non-test identities they can never resolve through a vitest pass
line.

The weekly release-flow-metrics workflow joins the ci.yml helper gates
through the same `##[group]Run` step tracking.
`.github/workflows/release-flow-metrics.yml` runs on the Monday cron
and dispatch on master tips (never `pull_request`); its "Record the
window" step is a single `node
.github/scripts/ci-release-metrics.mjs --write
.github/metrics/release-flow.json` invocation whose assert and `gh api`
failures print only the script's `error.message` line plus the runner's
step-failure marker -- no vitest FAIL, TAP `not ok`, typecheck or
report shape names it, and the workflow is not excluded from master
evidence, so a broken metrics pass used to mark `masterKnown` false and
leave every open PR freshness-unknown until the next weekly run.
Whitelisting `ci-release-metrics.mjs` as `(release-metrics)` lets the
helper-gate parser attribute the marker: the "Test metrics math"
companion step's TAP failures stay TAP-owned under the test file,
`uses:` steps (checkout, setup-node, upload-artifact), mixed commands,
cancelled and passing steps stay unattributed, and a bare
`Process completed with exit code` marker with no script output still
groups under the script. The group's dependency set is the workflow
step definition plus the script's import closure (the repository
binding helper it calls); because the workflow never runs on
`pull_request` heads these are always master-observed shared-baseline
groups that queue a master fix, and like the other non-test identities
they can never resolve through a vitest pass line.

The Rust toolchain jobs get the same treatment. The
native-macos-broker-foundation job runs `rustfmt --check`, `cargo
check`, `cargo clippy --lib --locked -- -D warnings` and `cargo test
--lib --locked -- --nocapture` against `desktop/src-tauri`, and the
release-build job compiles the same crate through tauri; none of their
output carries a vitest, TAP, typecheck or lint shape, so a red master
in the native broker used to mark every open PR unknown. Three
identities cover the toolchain's own verdicts. rustc and clippy
`error[EXXXX]:`/`error:` headers own their `--> <path>:<line>:<col>`
primary spans -- crate-relative paths like `src/lib.rs` resolve under
`desktop/src-tauri/`, absolute runner paths resolve through the same
`/<repo>/<repo>/` checkout marker as TAP locations, and registry or
sysroot paths never match, so dependency diagnostics stay unparsed;
`warning:` spans never group, matching the eslint errors-only rule, and
a `main`-thread `panicked at` line (a build-script or harness-level
failure) groups under `(rust)` without a test verdict. cargo test
panics group per file under `(rust-test)` only when the run printed a
`test result: FAILED` verdict and the panicking thread is a test the
run reported `... FAILED` (or no per-test FAILED lines appeared at
all); `<unnamed>` threads and caught panics inside passing tests mint
no group. `rustfmt --check` `Diff in <path> at line <n>:` headers
group per file under `(rustfmt)`. Because the crate compiles as one
unit, every `.rs` failure's dependency set is the workflow's own
native-input fingerprint -- the exact files and
`desktop/src-tauri/{src,capabilities,icons}/` prefixes ci.yml's
cargo-inputs step hashes for the native cache key, enumerated once
from the master tree; an unreadable or truncated tree fails the
closure closed (unknown), never an empty set. Like the other
non-test identities these groups can never resolve through a vitest
pass line: `shared-baseline`, `pr-caused` or `unknown` -- never
`probable-flake`. Cargo's own `error: could not compile`/`error:
aborting` summaries, dependency diagnostics, doctest output and
passing runs stay unparsed.

Two more scheduled ops workflows get dedicated shapes. The
unrelated-pr-recover workflow (cron `*/20`) sparse-checks out
`.github/scripts/ci-unrelated-recover.mjs` and runs it under
`set -euo pipefail` -- a step shape the ci-script-gate parser
disqualifies on sight -- so the script's own verdict lines are the
evidence: `recover abort reason=<slug>` and `recover refuse
reason=<slug>` group per reason under `.github/scripts/
ci-unrelated-recover.mjs > (unrelated-recover) <slug>`, and
`recover result <kind> pr=<n> ok=false status=<s>` groups per status
as `> (unrelated-recover) mutation-<status>` only for the fatal set
the script itself applies (0, 401, 403, 5xx; 404 and 422 results are
logged but never fail the run). `recover skip`/`rerun`/`note`/`done`
lines are progress, not verdicts. The dependency set is a closed
input list (the script and its workflow step): the script is
REST-only, so no import closure reaches its real inputs.
A qualified "Test and recover" step (`set -euo pipefail`, the
`node --test` companion and the script) groups once as
`.github/scripts/ci-unrelated-recover.mjs > (unrelated-pr-recover)`;
the per-reason rows above stay the identity when that step tracker
does not qualify the block. The weekly metrics recorder's pure node
step stays `(release-metrics)` on its own, and groups as
`(release-flow-metrics)` when the same log also contains the recover
step.

The preflight-fixer workflow (cron `37 5,11,17,23`) runs its predicted
subset through `preflight-fixer.mjs run`, which spawns test-ci.mjs
with `--reporter=json --outputFile` -- deliberately not the default
reporter, so no vitest `FAIL` lines reach the job log. The only
per-module failure evidence is the private progress reporter's
`[test-ci-progress] end failed <file>` verdict, which counts only
inside a log carrying the run step's own closing `preflight run: red
<n>, unparsed <bool>` line -- the same progress lines appear in every
test-ci.mjs run across ci.yml, so without that verdict they are not
preflight evidence and a truncated or killed run stays unparsed. Each
failed module groups as `<file> > (preflight)` with the ordinary
vitest dependency set (the file's import closure plus the harness
ambient set): these are real suite reds observed on master, so like
other parenthesized identities they classify `shared-baseline`,
`pr-caused` or `unknown` -- never `probable-flake`. The
`case-completed state=failed <basename>` lines carry only a basename
and stay unparsed, as do the plan/skipped selection lines and the
report step's issue actions; a `preflight run: red 0, unparsed true`
verdict with no module evidence honestly stays unparsed.

The scheduled native broker lane gets the same treatment.
`native-macos-broker-foundation` in `.github/workflows/ci.yml` runs only
on the six-hourly master schedule and workflow dispatch -- never on PR
heads -- and drives the `desktop/src-tauri` crate through `rustfmt
--edition 2021 --check` on the crate's entry files (which follows `mod`
declarations into every reachable module), `cargo check --lib --locked`,
`cargo clippy --lib --locked -- -D warnings` and `cargo test --lib
--locked`, all with `--manifest-path desktop/src-tauri/Cargo.toml`.
Three identities cover the step outputs. rustfmt's
`Diff in <file> at line N:` (newer builds print `Diff at <file>:<N>:`)
and `Incorrect newline style in <file>` headers group per file under
`<file> > (rustfmt)`; its lines are self-evidencing and need no cargo
context. rustc diagnostics -- including clippy's, since `-D warnings`
promotes lints to `error:` headers -- group per file under `<file> >
(rust)` like `(typecheck)`, and `test <name> ... FAILED` lines group
under `<file> > (rust-test) <name>` by the `panicked at
<path>:<line>:<col>` inside that test's `---- <name> stdout|stderr ----`
capture block; a FAILED test with no recorded panic location stays
unparsed. Diagnostics and test verdicts require cargo execution context
in the same log (a `##[group]Run` step echo naming cargo/rustc/rustfmt,
cargo's progress words, `error: could not compile`, `test result:` or
`running N tests`), so quoted rustc-shaped text in another suite's
excerpt cannot mint a phantom group, and `warning:` diagnostics never
count. Locations resolve package-relative (`src/…`, `build.rs` mean
`desktop/src-tauri/…`), repo-relative, or absolute through the Actions
checkout marker; only `.rs` files under `desktop/src-tauri/` outside
`target/` count, so generated build-script output, registry and
toolchain paths stay unparsed. The dependency sets are closed input
lists: `(rustfmt)` reads the crate sources, the rustfmt config files
rustfmt discovers walking up from each source, and the workflow (the
edition flag and file list live there); `(rust)` and `(rust-test)` add
the manifests and lockfile, `build.rs`, the `.cargo`/`rust-toolchain`
files that can change flags or the compiler, and the tauri
config/capabilities/permissions `generate_context!` resolves at compile
time. Bundle-only inputs -- icons, plists, the linux config merge --
never reach the lib-only steps, so they stay out.
Like the other non-test identities these groups can never resolve
through a vitest pass line: `shared-baseline`, `pr-caused` or `unknown`
-- never `probable-flake`.

The unrelated-pr-recover workflow joins the helper gates through the
same `##[group]Run` step tracking.
`.github/workflows/unrelated-pr-recover.yml` runs on the */20 schedule
and dispatch on master tips (never `pull_request`); its "Test and
recover" step leads with `set -euo pipefail`, then pairs a `node
--test .github/tests/ci-unrelated-recover.test.mjs` companion with `node
.github/scripts/ci-unrelated-recover.mjs`. The script's abort paths
print a single `recover abort reason=<reason>` line and exit 1, and a
companion-test failure prints spec-reporter output (`✖`/`ℹ`, no TAP
`not ok` line) no failure shape owns, so without the group every failed
recovery pass marked `masterKnown` false and left every open PR
freshness-unknown until the next cron tick. Whitelisting
`ci-unrelated-recover.mjs` as `(unrelated-recover)` lets the
helper-gate parser attribute the marker: `uses:` steps (checkout,
cache), mixed commands, cancelled and passing steps stay
unattributed, a vitest `FAIL` line in the step's output still
suppresses the group, and the `set` preamble qualifies because it
invokes no command. The group's dependency set is the workflow step
definition plus the script's import closure (node builtins only); because
the workflow never runs on `pull_request` heads these are always
master-observed shared-baseline groups that queue a master fix, and
like the other non-test identities they can never resolve through a
vitest pass line.
Two unaffected fresh PRs at distinct head commits sharing a failure produce
`queue-master-fix` and a ready brief. Head SHAs compare case-insensitively.
PRs at the same commit remain visible in
the group but contribute only one head toward that threshold. One unaffected
PR is the same shared baseline when a checkout-verified master job concluded
`failure` for that test; a cancelled or other non-failure master log does not
corroborate it. Test/import
changes produce `pr-caused`. A singleton unaffected failure with an explicit
test pass on master's current run produces
`rerun-failed`. The same singleton is `shared-baseline` when a master job
whose conclusion is `failure` reports that test, including a qualification
retry-flake verdict from that failed job. Matching text in a successful,
timed-out, or neutral master job does not corroborate it. A suite-load
failure is cleared by a module summary only when at least one case ran.
All-skipped, all-todo, and invalid counts do not prove recovery. A suite-load
failure for the same file on master leaves a named case unresolved even
when another master job printed a green module line, and a named case
failure blocks the green-module summary from proving the other cases in
that file. A partial PR file list (`changedFiles` larger than the paths
returned, or duplicate or blank paths) still counts a positive path match
and withholds the negative match. `install-smoke.yml` and `perf-budget.yml`
runs are not PR head evidence on events where an unpinned checkout cannot
resolve to the head (`pull_request` and anything outside `push`, `schedule`
and `workflow_dispatch`); a missing event stays in the set and fails toward
unknown. `pr-topology.yml` is excluded from PR evidence on every event. A
branch left with only those runs reads unknown (`no-head-verifiable-runs`).
The same workflows' push, schedule and dispatch runs still count, including
on master. Per-OS gate jobs that only check out unpinned and run
`ci-os-gate.mjs` drop from evidence; a binding receipt, another step, or
parseable output keeps the run unknown. A failed job whose log was dropped
and that no sibling failure explains makes the run unknown, never fresh. A green Vitest module summary with skipped or todo cases
proves the suite loaded but leaves individual case outcomes unknown without
an explicit pass line for the case. A PR that adds a nearer `tsconfig.json`
or `jsconfig.json` along a suite's ancestor chain is `pr-caused` for that
suite even when master has no file at that path. Relative imports are followed
transitively from master (100-file cap) with bundler resolution: `.js`/`.jsx`
specifiers map to `.ts`/`.tsx` sources, extensionless specifiers try file then
directory `index`, `?raw`/`?url`/`?inline` queries and non-code files (`.css`,
`.json`, assets) join the closure as leaves without recursion, and package
imports track dependency manifests. Independence also unions the runner
harness a test's own imports never see: each `vitest.config.*`/`vitest.workspace.*`
file whose literal `include` globs cover the suite (a config with none governs
every suite), that config's import closure, its `setupFiles`/`globalSetup`
entries and their closures, the nearest `tsconfig.json`/`jsconfig.json`
walking up from the test file (including paths absent on master, so a PR
that adds a closer toolchain config is a harness change), and the dependency manifests (which also cover
suites running without bare imports). CommonJS `require()` of a literal
follows the same closure, preferring the literal path and then `.js`,
`.json` and `.node`; a computed or unresolvable `require` withholds
independence. A candidate that 404s before a lower-priority file resolves
stays in the closure, so a PR that adds that higher-priority path counts
as touching the failure. A later checkout in the same log clears earlier
direct proof until a new receipt names the head. A changed root Vitest config absent
from master has unknown collection scope. Any failure without another
observed dependency change stays unattributed for that PR, withholding its
evidence from flake reruns and shared-baseline corroboration. An unreadable governing config, an
unresolvable or globbed setup entry, or a failed harness probe yields
`unknown`, never independence. A candidate that 404s tries the next
resolution; any other fetch failure, unresolvable spec, alias, or computed
import prevents independence claims. Pass evidence comes in two shapes: a
verbose per-test line (`✓ file > suite > test`) resolves only the named
test, while the default reporter's green-module line (`✓ file (N tests)`)
clears a suite-load failure only when at least one case ran, and proves
a named test passed only when the module has a positive test count and
no result qualifiers. Other pass output does not establish a test
pass. The scan caps open PRs and jobs at 100 each and pages workflow-run
listings up to 500 runs (five 100-run pages), since scheduled ops runs can
put hundreds on one quiet tip. A run or job listing supplies evidence only
when its item count matches `total_count` and each item has a distinct,
valid ID. Workflow IDs must also be positive safe integers
before runs can be grouped; malformed rows leave that evidence unknown. Incomplete or capped listings leave that evidence unknown.
Master reproduction remains an explicit step in the fix brief.

Groups also come from master evidence alone. The observation groups
above require an open PR to reproduce a failure, but master runs at
the tip also carry scheduled and master-push workflows that never run
on PR heads -- the companion smoke, custody, the daily perf-budget
drift run, the six-hourly native broker gate, the weekly
release-flow-metrics record -- plus suite breaks
no open PR happens to hit. Each parsed master failure no open PR
reproduced still emits a group: empty
`prs`/`runs`/`unaffectedPrs`, `shared-baseline`, `queue-master-fix`,
`master: 'fail'`, and a brief naming the master-run provenance. A test
id an open PR did observe keeps its observation group -- the richer
evidence wins -- and each id emits once. These groups queue a master
fix through the same `--queue` path but never produce update-branch
plans (no unaffected PRs) or rerun proposals (no PR runs).

`phm ci baseline --queue --json` appends only master-fix briefs to
`~/.ashlr-runs/queue/router-queue.md`, at tier `work`, deduplicated by queue
state per repository and test id: an open row suppresses queueing, and when
every earlier fix generation for the same test reached DONE while the failure
is still observed on current evidence, the next `RQ-CIBASE-*-G<n>` generation
is queued (at most three attempts per test). `--queue-file /absolute/path`
overrides that file. Queueing is an explicit local write independent of
`--apply`; no other group is queued.

Update-branch commands are always plans by default. `--apply` executes them only
when the exact test explicitly passes on current master and a merged master PR
with the deterministic job id in its body has a merge commit reachable from
master. Missing provenance means skip. The API receives `expected_head_sha` so a
changed PR head is not silently updated. A passing master test alone is not proof
of a merged fix. Rerun proposals are never executed by this command.

## Resident reruns

Resident (not dry-run or once) daemon ticks can launch a single-flight
`ci-rerun` off-tick job with a five-minute deadline. Configure the top-level
`ciRerun` section in config.json, for example:

```json
{"ciRerun":{"enabled":true,"intervalMinutes":10,"repos":["ashlrai/phantom"],"maxPerHour":10}}
```

No configured repositories means no job. The default interval is ten minutes,
and the default global cap across repositories is ten attempts per hour.
Only `probable-flake` groups with action `rerun-failed` are rerun, using the
failed workflow run IDs and PR head SHAs in each group's `runs` evidence.
Other classifications are never rerun. Shared-baseline fixes use the existing
queue writer only while standing authority is effective and KILL is inactive;
unknown KILL state blocks queueing. These gates do not apply to flake reruns.

The append-only `ci-reruns/journal.jsonl` under ASHLR_HOME (default `~/.ashlr`)
records an attempt durably before calling GitHub, then records its outcome.
Attempt rows carry eligible failing test IDs that fit within 400 characters
and survive secret scrubbing unchanged. IDs that would need truncation or
redaction are omitted from recurrence evidence, and their presence on a run
withholds per-test attribution of its workflow verdict.
When multiple probable flakes share a workflow run, one attempt counts
toward each test's recurrence and consumes one slot in the hourly cap. A test that was
rerun-attempted on at least three distinct full commit SHAs within the last seven days is
a recurring flake: maintenance appends one `RQ-CIFLAKE-*`
stabilization brief (tier `work`) per (repository, test) to the router queue,
capped at ten new rows per repository per maintenance pass, under the same
standing-authority and KILL gates as shared-baseline fixes. Recurrence counts
40-character hexadecimal head SHAs case-insensitively and ignores attempt
and verdict rows with missing, abbreviated, or malformed heads. Suppressed
candidates do not consume the cap, so later eligible flakes can enter the
queue on subsequent passes. Deduplication is generation-aware like the
master fixes: an open row suppresses queueing, dropped or retired rows stay
suppressed, and a flake that keeps recurring after earlier stabilization
generations reached DONE re-queues as the next `RQ-CIFLAKE-*-G<n>` id (at
most three attempts per test) — a fix that did not hold becomes fresh work
instead of a permanently deduplicated row. The window keeps the signal honest — a fixed
flake stops producing attempts and ages out instead of being re-queued on stale
evidence, and journal rows written before the test field existed never count.
Both stabilization and `phm improve discover` use a seven-day recurrence
window that ends at the evaluation time. Future-dated rows contribute only
once their recorded time falls inside that window.
The repository and workflow run ID prevent repeated dispatches even after a
crash, a failed call, or a change in the reported head SHA. A new workflow
run remains eligible. When the baseline report assigns multiple heads to one
run, maintenance records a status error and skips dispatch for that run.
Reads tolerate malformed rows and
are bounded to the last 4 MiB, so deduplication, counts and recurrence cover
that retained read window. The reader discards a row cut off at the start
of the window and retains a complete row starting exactly at that boundary.
Rerun identity compares repository names
case-insensitively, so a configuration casing change preserves duplicate
protection, pending verdicts and the polling cursor. Raw journal entries
retain their recorded spelling. Recurring-flake groups combine attempt and
verdict evidence across repository casing changes, and stabilization job IDs
use the lowercase repository name. Test IDs retain their case.
`phm ci reruns --json` shows the latest 100 entries,
counts in that window, the last-hour attempt count, the recurring flakes and
the rerun verdicts. Reports and the hourly cap count rows through the
evaluation time, inclusive. Future-dated receipts still prevent duplicate
reruns and duplicate verdict writes.
Attempt totals, the hourly cap, and flake recurrence use the earliest
observed attempt receipt for each repository and run ID within
the retained journal. Ties use journal order. Replays leave the original
attempt time in effect, and recent entries still show each observed receipt.
If visible attempt receipts disagree on the head SHA or the set of triggering tests, the
attempt still consumes its hourly slot but supplies no per-test attempt
evidence to stabilization or discovery. Test order and duplicate test IDs
within a receipt do not affect the comparison.
Successful and failed call totals count one result per repository and run ID.
When visible receipts disagree on the head SHA or whether the call succeeded,
the result is unknown and excluded from both call totals and verdict polling. Recent entries retain the conflicting receipts.

## Rerun verdicts

An `ok` journal row only proves the `gh run rerun` call succeeded, not that the
flake passed. On each maintenance pass, after queueing work, the loop resolves
pending reruns from the successful-call receipt. When that receipt carries
`runAttempt` (the failed attempt baseline observed), the read is
`repos/<repo>/actions/runs/<runId>/attempts/<runAttempt+1>` and the payload's
`run_attempt` must equal that next attempt. A receipt with no observed attempt
uses `repos/<repo>/actions/runs/<runId>`. A completed attempt with conclusion
`success` journals a `pass` verdict, `failure` or `timed_out`
a `fail`, and any other reported conclusion (cancelled, skipped, neutral,
startup failure, stale) an `inconclusive` one. Verdicts require a matching run
ID and head SHA, a nonempty conclusion, and a `run_attempt` of at least two.
When a next attempt was requested, a different `run_attempt` — including the
failed attempt or a later rerun — stays pending. The journaled verdict keeps
the failed `runAttempt`, not the attempt that was polled.
The recorded `run_started_at` must be no earlier than one minute before the
successful rerun call was journaled, and `updated_at` must fall between
that start and the time Phantom observes the API response, inclusive.
This keeps an updated workflow record for an older attempt from
supplying a verdict. In-progress runs and incomplete, mismatched or stale
reads stay pending for a later pass. Attempts younger than five minutes are
given time to settle before polling;
unresolved attempts older than 24 hours stop being polled. Each pass performs
at most eight verdict reads per repository inside the same five-minute
deadline. Each repository resumes after its last checked rerun, wrapping
to the oldest eligible rerun when it reaches the end. The polling position
persists across restarts, so transient read failures leave reruns pending
for retry while later reruns still get checked.
For each repository and run ID, polling and the pending count
use the earliest visible successful-call receipt in the retained journal
for runs with a consistent call result. A recorded verdict reserves that run ID
against a second verdict, including when its head differs from the call receipt.
Later receipts cannot reset the settle or expiry clock. When these receipts
disagree on the triggering test, the workflow verdict still counts in the
overall tally and its per-test attribution is withheld.
When recording a verdict, a visible attempt must identify the same head SHA
and single test as the successful call to retain per-test attribution. Multiple tests,
conflicting attempt receipts, and mismatched test IDs yield a workflow-only
verdict. A successful call can still supply attribution when its attempt
receipt is absent from the retained journal.

`phm ci reruns --json` reports `verdicts` tallies over the retained journal
window: `pass`/`fail`/`inconclusive` counts, `pending` fired reruns still
awaiting an outcome inside 24 hours, and `resolutionRate` (pass over
pass+fail, null when nothing has resolved). Each repository and workflow run
ID contributes at most one verdict, using the earliest observed timestamp.
Disagreement on the head SHA or verdict withholds that run from the tallies.
Disagreement on the triggering test withholds only its per-test attribution.
The recent entries still show the raw receipts. Recurring-flake entries and
`RQ-CIFLAKE-*` briefs tally verdicts only when the retained journal has an
attempt for the same repository, head SHA and run ID within the recurrence
window, at or before the verdict time. The attempt must consistently name
the same single test as the verdict. The loop records a test on a verdict when the baseline report
identifies a single triggering test and records no other failures for that
workflow run. Other recorded failures include groups ineligible for a rerun,
such as PR-caused failures. A `fail` verdict is evidence the classification may be wrong, not proof;
rerun firing rules are unchanged. In recurring-failure briefs from
`phm improve discover`, a shared attempt counts once for each recorded
triggering test. The shared workflow verdict does not count toward any
test's recurring-failure threshold. Discovery requires the same matching
single-test attempt as stabilization, including its repository, head SHA,
workflow run ID and time ordering. A verdict whose attempt is missing,
expired or disputed remains eligible for the workflow-level tally.
Discovery counts per-test attempts and verdicts only for full 40-character
hexadecimal head SHAs. Case variants count as one distinct head.
Discovery counts one attempt per repository and workflow run ID,
and at most one verdict per repository and workflow run ID. The earliest
observed receipt sets each attempt or verdict's time in the recurrence
window, so a replay cannot bring expired evidence back into the window.
If an attempt carries both `test` and `tests`, both must identify the same
single test. A malformed test array or disagreement between fields withholds
per-test evidence while the receipt still counts as a workflow attempt.
If observed verdict receipts for a run disagree on its head, test
attribution, or verdict, that run provides no per-test verdict evidence.
For recurring call failures, discovery counts one call result per
repository and workflow run ID. The earliest observed receipt sets its time in
the recurrence window. Discovery uses the same conflict rules as the CLI
call totals.
`ci-reruns/status.json` contains the last
maintenance time, per-repository counts (including `recurringFlakes` detected,
`flakeFixesQueued` appended, `verdictsPending` and `verdictsResolved`), errors
and queue-blocked reason. A repository whose whole pass threw also records
`passError` — the scrubbed, capped error — while `errors` mixes that message
with the analyzer's own partial-input markers (`open PRs unreadable`,
`PR list capped at 100`), which never fail the pass;
`phm daemon status --json` exposes it as `ciReruns` (null before the first run).
Cancellation stops further GitHub calls and records status `aborted`.
The off-tick job settles `skipped` on an aborted pass and `degraded` naming
each `passError` repository, so a repo whose analyzer or maintenance keeps
failing reaches the tick-health backlog feed instead of recording `ok` on
every pass — the journal feed only sees rows a completed pass wrote.
Every completed pass also journals one bounded `{v:1, at, state, signals[],
detail}` row to `metrics/improve-ci-rerun.jsonl` under the runs dir
(`src/core/improve/ci-rerun-pass-journal.ts`) — healthy passes included, so
the journal doubles as the pass's heartbeat — carrying the summed per-repo
tallies and the pass's own signals: `repo-pass-error` when one or more
repos' whole maintenance threw into `passError`, `repo-errors` when a
repo whose pass completed recorded analyzer `errors[]` degraded-evidence
markers (gh API read failures, invalid metadata, incomplete pages,
unreadable or capped PR lists) — a throwing repo's `errors[]` also holds
its passError message, so it stays the `repo-pass-error` cell — while
every pass still reported ok, and `pass-error` when the pass
threw before reporting. `ci-rerun-pass-backlog.ts` folds recurring adverse
rows — across two UTC days, still inside the last day, no clean pass since —
into `improve discover`; there is no stall item, since the job launches only
while off-tick maintenance is enabled with `ciRerun.repos` configured and
the interval elapsed, so silence is a designed absence.

Master pass evidence is also withheld when a
checkout-verified master job fails without a parseable failure identity.

Parsed failures from other master jobs remain available.

A failed workflow also counts as incomplete when its job list
contains no failed job to account for the workflow verdict.

The analyzer ignores failure-shaped output from successful
and neutral jobs when determining whether a test failed on master.

Pass evidence comes in two shapes: a
verbose per-test line (`✓ file > suite > test`) resolves only the named
test, while the default reporter's green-module line (`✓ file (N tests)`)
proves the module loaded.

It also proves named tests passed when the
module has a positive test count and no result qualifiers such as skipped
or todo cases.

Successful and neutral jobs may print failure
text from expected failures or recovered attempts, so their text cannot
establish a master failure or override a recorded master pass.

The branch
update still requires evidence that the master fix landed.

One unaffected fresh PR is sufficient when verified logs for
the current master commit record the same failure identity.

A checkout step with an unverifiable ref leaves the run
unknown even when the job emits no recognizable check results.

Branch updates still require verified
master pass evidence and merge provenance.

PRs sharing a head SHA are
listed individually but count as one head for this threshold.

Every explicit checkout receipt in a job log must match the analyzed head,
including logs with repeated receipts or both explicit formats.

A checkout
command without its SHA also leaves the job unverifiable.

Every explicit
checkout SHA and source-binding receipt in a job log must match the
analyzed head, including when both formats appear.

The PR still
needs dependency evidence that its changes leave the failing check unaffected.

A partial summary alone leaves the named test
unknown on master, so it cannot justify a singleton rerun or mark a shared
failure ready for a branch update.

Because it names a real test, the usual dependency closure and pass
evidence apply: a qualifying master pass resolves a one-off flake on an
unaffected singleton to `probable-flake`/`rerun-failed`, while a flake
repeated across unaffected PRs -- or printed by master itself -- groups
`shared-baseline` for a stabilization fix.

Every explicit checkout receipt in a job log must identify the analyzed
head, including logs that contain both a `git log` echo and a source-binding
receipt.

When a log contains explicit checkout proofs, every source-binding receipt
and every echoed `git log -1 --format=%H` command must confirm the analyzed
head.

Runs of workflows that automate releases and operations rather than check the
ref's code (`release-please`, `release-prep`, `auto-tag`, `release-train`,
`full-suite-fixforward`, `ecosystem-stats`, `attest-ci-build`,
`publish-canonical-npm`, `preflight-fixer` and `finalize-github-release`,
matched by workflow file basename) are not master check evidence.

`publish-canonical-npm` and `attest-ci-build` pin
`ref: github.sha`, but their verdict is the pipeline's (admission,
attestation), not a check of the ref's code.

`finalize-github-release` is the
dispatch-only member: both jobs gate on `refs/heads/master`, so its runs
reach the head-SHA-plus-branch query only when someone dispatches it on the
current tip, but its steps print release-finalization evidence no parser
owns — the release-train KILL stop, the pinned npm-cli integrity check,
canonical-npm admission resolution, signed draft-asset provenance and the
protected PATCH — so a failed dispatch could only mark masterKnown false,
never group.
