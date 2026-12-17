# Contribute with an agent

Phantom is built mostly by coding agents, with the human owner as a passive
board member. Outside contributors use the same path as the fleet: one focused
branch, local checks run once, a pull request, and the same required hosted
check (`Merge Gate`). This page is the short version. [CONTRIBUTING.md](https://github.com/ashlrai/phantom/blob/master/CONTRIBUTING.md)
has the full conventions and [AGENTS.md](https://github.com/ashlrai/phantom/blob/master/AGENTS.md)
the rules agents follow.

## First PR in 10 minutes

The shortest route to a first pull request is a small docs fix: it needs no
build and no secrets, and `verify-changed` checks it in one pass. Ten minutes
is a budget, not a benchmark; a cold `npm ci` is the slowest step. Each step
links to the section with the detail and recovery.

1. **Sign in once** (`gh auth login`, `gh auth setup-git`, `gh repo fork ashlrai/phantom --clone=false`), then
   `git clone https://github.com/ashlrai/phantom.git && cd phantom`,
   `git remote add fork https://github.com/<you>/phantom.git` and
   `git switch -c docs/<topic>`. Keep `origin` on upstream ([section 2](#2-clone-and-install)).
2. **Install:** `npm ci` (Node 22.15 or newer).
3. **Pick one thing** nobody is on: `npx tsx src/cli/index.ts fleet supply --contributor`
   lists starter issues, or fix a stale command or dead link you hit. Search
   open pull requests for the file first ([section 3](#3-make-one-change)).
4. **Edit, then verify once** in the foreground: `node scripts/verify-changed.mjs`.
   If your docs name a `phm` command, flag or npm script, also run
   `npm run test:ci -- test/doc-facts.test.ts`; if you touched a docs page, run
   `node scripts/generate-docs-llms.mjs` and commit the regenerated `docs/llms.txt`
   ([section 4](#4-verify-locally-once)).
5. **Push and open the pull request:** `git push fork docs/<topic>`, then
   `gh pr create --repo ashlrai/phantom --base master --head <you>:docs/<topic>` with a
   conventional title such as `docs: fix stale flag in X` ([section 5](#5-push-to-your-fork-and-open-the-pull-request)).
   `Merge Gate` is the one required check ([section 6](#6-what-ci-requires)).

Paths in [CODEOWNERS](https://github.com/ashlrai/phantom/blob/master/.github/CODEOWNERS) also wait for the owner, so a first change there will not auto-merge
([Protected paths](#protected-paths-wait-for-the-owner)).

## 1. Point your agent at the rules

Before your agent edits anything, have it read, in this order:

1. [AGENTS.md](https://github.com/ashlrai/phantom/blob/master/AGENTS.md), especially "Working in this repository".
2. [CLAUDE.md](https://github.com/ashlrai/phantom/blob/master/CLAUDE.md) (short command list; also useful for non-Claude agents).
3. [CONTRIBUTING.md](https://github.com/ashlrai/phantom/blob/master/CONTRIBUTING.md), including the safety invariants no change may weaken.

Claude Code reads `CLAUDE.md` on its own; Codex, Cursor and other agents read
`AGENTS.md`. The repository's `.mcp.json` declares optional companion MCP
servers; none is needed to build or test. See the [agent toolchain](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-TOOLCHAIN.md).

## 2. Clone and install

Clone the upstream repository as `origin` and add your fork as a second remote.
`node scripts/verify-changed.mjs` diffs against `origin/master`, so `origin`
must be `ashlrai/phantom`, not your fork.

One-time GitHub setup on this machine — a person runs it once and every agent
on the machine reuses the sign-in. The `gh` commands below and `git push fork`
both need it, and the fork must exist before the remote can push. When `gh` is
not on PATH yet, install the GitHub CLI first —
[cli.github.com](https://cli.github.com) has the installers for every
platform:

```sh
gh auth login                              # sign in to GitHub on this machine
gh auth setup-git                          # git push uses the gh sign-in (safe to re-run)
gh repo fork ashlrai/phantom --clone=false # creates github.com/<you>/phantom if missing
```

Skip `gh repo fork` once your fork exists. Prefer SSH for pushes? Keep
`git remote add fork` pointed at `git@github.com:<you>/phantom.git` with your
own deploy key instead of running `gh auth setup-git`; the `gh` commands still
need the sign-in above.

The same once-per-machine setup covers the git author identity the first
`git commit` needs — clone, branch and push never check it, so a machine can
reach the commit step with none configured and die on "Author identity
unknown", or worse, author an auto-detected `user@host` ident GitHub cannot
tie to your account:

```sh
git config --global user.name "<your name>"
git config --global user.email "<your GitHub account's email>"
```

Use the email your GitHub account knows — or the `@users.noreply.github.com`
address GitHub offers under Settings → Emails — so your commits attribute to
you. An agent that may not write the global config can export
`GIT_AUTHOR_NAME`/`GIT_AUTHOR_EMAIL`/`GIT_COMMITTER_NAME`/
`GIT_COMMITTER_EMAIL` for its shell instead. `phm node contributor status`
reports the verdict as `gitIdentity` and names this fix when it is the top
blocker; if your git config asks commits to be signed (`commit.gpgsign`),
the signing program and key must work too — Phantom pull requests do not
require signed commits, so `git config --global commit.gpgsign false` is the
way out, and `gitSigning` reports that verdict the same way.

```sh
git clone https://github.com/ashlrai/phantom.git
cd phantom
git remote add fork https://github.com/<you>/phantom.git
git switch -c <topic-branch>
npm ci
```

Requires Node 22.15 or newer, git 2.23+ (`git switch`; on older git
`git checkout -b` does the same), and the GitHub CLI (`gh`, installed from
[cli.github.com](https://cli.github.com)) signed in to the GitHub
account that owns your fork — run `gh auth login` once; every `gh` step below
(the issue and pull-request searches, `pr create`, `pr merge --auto`) goes
through it. If you run several agents in parallel
worktrees on one machine, use `npm run install:worktree` instead of `npm ci`
in each worktree: it needs pnpm 10.28.2 and shares one dependency store
across worktrees (details in [CONTRIBUTING.md](https://github.com/ashlrai/phantom/blob/master/CONTRIBUTING.md#shared-installs-for-trusted-local-worktrees)).
Run the CLI from source with `npm run dev -- --help`. For `--json` output
piped to a parser use `npx tsx src/cli/index.ts <command>` instead — `npm run`
prints its own banner on stdout, which breaks JSON parsing. To open the web
console from source (`npm run dev -- verse`), build the console UI assets once
with `npm run build:web` (or `npm run build`).

## 3. Make one change

Before your agent writes code, check that nobody is already on it. Fleet
agents open pull requests around the clock, so search open pull requests and
issues for the area you plan to touch:

```sh
gh pr list --repo ashlrai/phantom --state open --search "<keyword or path>"
gh issue list --repo ashlrai/phantom --state open --search "<keyword>"
```

Have no area in mind yet? From inside your clone,
`npx tsx src/cli/index.ts fleet supply --contributor` lists the open
starter work as pickable items — `good first issue`, `help wanted` and
`agent-ready` issues with their URLs, unchecked `ROADMAP.md`/`docs/ROADMAP*.md` items and
`TODO` comments —
read-only, writing nothing (`phm fleet supply --contributor` is the same
command once Phantom is installed; the `npx tsx` spelling keeps `--json`
output clean, since `npm run` prints its own banner ahead of it). `--json`
prints the same list typed for an agent. The report names the repository it
scanned — `repo`/`repoUrl` — `guideUrl` fetches this contribution flow
directly, `readiness` names the `phm node contributor status --json`
command that reports this machine's contributor-readiness verdicts (the same
pointer the plan, the verb answers and `phm node join`'s reply carry), and
`nodeJoin` names the `phm node join --owner <scope> --watch` works-today
compute enrollment — the other self-serve contribution, offering this
machine's compute beside the code path the items list (text mode's footer
names both commands too) — while
every item carries a fetchable `url` (the issue's page for
tracker items, the file's `blob/master` URL anchored to its line for
checkout-local ones), so nothing repo-relative dead-ends on a machine with
no clone. Issue items also carry `excerpt` — the issue body's opening,
flattened to one bounded line — so you or your agent can judge the work
before opening the issue page, which still has the full text. Items an issue carries the
`good first issue` label on list first within their tier — the
maintainer's mark for small, well-scoped starter work — with every other
item of the same tier behind them in scan order; an item a merged pull
request already referenced (the `mergedRefs` mark below) ranks behind all
verified-clean items, and an item carrying a vetting mark — `assigned`,
`locked`, `triageHold` or `notWorkable` below — ranks behind both, so
possibly-landed and tracker-flagged work never leads the list. In
`--json` that starter mark is carried as `goodFirstIssue` — the ranking's
own case-insensitive verdict rather than a spelling a consumer must
re-derive from `labels`, which keeps tracker casing: an issue labelled
`Good First Issue` promotes identically, and a case-sensitive label check
would miss it.
Each issue item also carries its tracker activity — when it was opened,
when it was last touched and how many comments it has — so a fresh,
discussed issue reads differently from one untouched since it was filed;
check that signal before investing in older-looking items. It also carries
`authorAssociation`, the issue author's GitHub association verbatim
(`OWNER`, `MEMBER`, `COLLABORATOR`, `CONTRIBUTOR`, `FIRST_TIMER`,
`FIRST_TIME_CONTRIBUTOR`, `NONE` or `MANNEQUIN`): the provenance half of
the trust signals — the labels say how the work was vetted, this says who
filed it, so a maintainer-filed spec and a community-filed report that
earned the supply marks read differently when you decide where to invest.
An item an open
pull request already closes (`Fixes #N`-style reference) is marked
`in flight` with the claiming PRs, so claimed work does not read as
untouched supply — still check for in-flight work yourself before starting,
since the mark only sees closing references. An item the tracker itself has
assigned already has an owner before any PR exists — the mark neither PR
scan can see — so it carries `assigned` (a boolean; assignee identities
stay on the issue page) and text mode prints an `assigned on the tracker`
line: check the assignee and comments before starting. An issue whose
conversation the tracker has locked takes no new comments — you cannot
ask clarifying questions or report problems on it — so it carries
`locked` (a boolean; the lock reason stays on the issue page) and text
mode prints a `conversation locked on the tracker` line: read the issue
and its comments before starting. An issue still
carrying a triage hold label — `needs-info` or `needs-triage`, the "not
ready yet" half of the
[triage vocabulary](https://github.com/ashlrai/phantom/blob/master/docs/COMMUNITY.md#how-feedback-gets-triaged)
— beside a supply label may not be ready: the ready marks can be stale or
the report is being re-triaged, so it carries `triageHold` naming the hold
labels and text mode prints a `triage hold:` line: check the issue and its
latest comments before starting. An issue still carrying a close-out label —
`duplicate`, `invalid`, `question` or `wontfix`, the tracker's own
"probably not workable" vocabulary — beside a supply label may already have
been judged unpickable or the mark may be stale, so it carries `notWorkable`
naming the labels and text mode prints a `not workable:` line: check the
issue and its latest comments before starting. Any of these vetting marks —
`assigned`, `locked`, `triageHold` or `notWorkable` — also demotes the item
behind verified-clean and possibly-landed supply, trailing even a landed
starter: the marks can be stale, so the item still lists when cleaner work
runs short, never dropped, and the report's `flagged` list names every
checked issue carrying them. An item a merged pull request
referenced without closing it is marked `mergedRefs`: related work may
already be on master, so verify the issue's acceptance criteria against
current `master` before starting — and if they are already satisfied, say
so on the issue instead of redoing the work. An item whose landed-work
check cannot run to completion — the timeline read failed, or the walk
hit its scan's page bound — is named under `mergedRefsUnknown` instead:
for those, no mark means unverified, not clean, and a `mergedRefs` entry
flagged `truncated` (printed `partial` in text mode) is a lower bound on
the references found, not the whole set — check `master` yourself before
starting. An item a pull request referenced but that closed without
merging is marked `unmergedRefs` and named in the report's `unmergedRefs`
list: a completed attempt that landed nothing through that PR, so the
work either arrived another way or the approach was rejected — check
`master` and the closed PR before assuming untouched supply. Unlike
`mergedRefs` it never reorders the list, since nothing landed through
that PR. In `--json` each emitted issue item carries these vetting marks
itself — `inFlightPrs` (with `claimActivity`) for an open-PR claim,
`landedRefs` for merged references, `unmergedRefs` for closed-unmerged
references, `mergedRefsUnknown` when the
landed-work check did not complete — so a consumer need not join the
report's `inFlight`, `mergedRefs`, `unmergedRefs` and
`mergedRefsUnknown` arrays by
parsing each item's `ref`; those arrays still cover every checked
candidate, including issues the page bound kept off the list. A source
that cannot be read reports `unknown` — never zero —
with a `fix` naming what would let it read; for the GitHub scans that is
`gh auth login`, naming an install of gh first when this machine has none
(or a retry once an anonymous rate limit resets), and for the
checkout-local scans it is running inside the clone — or, when a phantom
clone already exists at a conventional location but not at or above the
directory the command ran from, the fix names that path (`checkoutElsewhere`
on the JSON report carries it too) so the next step is `cd` into the clone
the machine already has rather than a second `git clone`. A source whose
GitHub search the tracker flagged incomplete reports `partial` beside its
`ok` count — the rows are real but the matching set may be larger, so
counts and marks are lower bounds; a retry can return the full set.
The list is one page of the pickable supply, not all of it: `--n <N>`
bounds how many items emit (20 by default) and `--skip <n>` reads the
next window of the same ranked order. The `--json` report's
`requested`/`skip`/`emitted`/`available`/`gap` fields say how much of
the supply the page covered — `available` is every item the scan ranked
pickable across all pages, `gap` how many short of `requested` this
page fell, and `nextSkip` names the `--skip` offset that reads the next
window when `available` runs past this page (text mode prints the same
"re-run with --skip" hint), so supply ranked past the first page stays
reachable instead of reading as all there is.

For a bug fix or a small docs change, go straight to a pull request. For a new
feature or a larger change, open an issue first with the feature request or bug
report template so the direction is agreed before the work. Feedback that is
not a concrete change — questions, ideas, or where Phantom gets in your way —
goes through the issue chooser, Discussions or the community chat; the
[community feedback loop](https://github.com/ashlrai/phantom/blob/master/docs/COMMUNITY.md)
lists the channels and how reports get triaged into `agent-ready` work.
Report security
problems privately as [SECURITY.md](https://github.com/ashlrai/phantom/blob/master/SECURITY.md)
describes, never in a public issue or pull request. If the change lands on a
protected path, it waits for the owner's review; see
[Protected paths wait for the owner](#protected-paths-wait-for-the-owner).

- One coherent outcome per pull request. Keep the diff reviewable.
- `src/cli/` handlers stay thin; logic goes in `src/core/`. Relative imports end in `.js`.
- Changing an exported signature means updating `CONTRACT.md` or the matching
  `docs/contracts/CONTRACT-M<N>.md` in the same change.
- Tests are hermetic: temp directories and fixtures, never your real home
  directory or a real model endpoint.
- No secret values, tokens or personal absolute paths anywhere.
- No new runtime dependency without updating the dependency boundary in CONTRIBUTING.md.

## 4. Verify locally, once

Run these in the foreground and wait for each to finish:

```sh
node scripts/verify-changed.mjs           # lint of changed files, one type check, changed and related-import vitest suites (unit and web lanes) run through the hermetic runner, orphaned test suites run when their inputs change, docs check when docs/deletions changed, doc-facts when doc/CLI inputs changed, generated-file freshness when index/launcher/caps inputs changed, version-sync check when metadata inputs changed, quarantine check when tests/ledger changed, syntax check of changed files by type (table below)
npm run test:ci -- test/<file>.test.ts    # affected backend suites, isolated HOME
npm run test:web                          # only if src/web-ui/ or desktop/ changed
npm run check:docs                        # if docs changed (verify-changed already ran it when the diff touched markdown or deleted files)
npm run test:ci -- test/doc-facts.test.ts # verify-changed already runs this when its inputs changed; run it yourself for an early verdict
npm run build                             # before suites that run dist/ (below), or if build, packaging or CLI wiring changed
npm run dev -- verify-safety              # if safety-relevant code changed; read-only, changes nothing
```

Some backend suites test the compiled CLI in `dist/`, not `src/`: they import
`test/helpers/require-built-dist.ts` or spawn `dist/cli/index.js`, and stop
with "run npm run build first" (or a similar message) when `dist/` is
missing. Run `npm run build` before them, and again after each source change,
or they test stale output. The fast gate leaves suites that import the helper
to the scheduled `master` run, so a green pull request does not cover them.

These match the "How it was verified" checklist in the pull request template
(`phm verify-safety` there is the installed form of the last line), so tick
what you ran and say what you skipped.

`verify-changed` records a pass for the current tree, so a repeat run on an
unchanged tree prints `SKIP verify-changed`; pass `--force` to rerun.
[docs/verify-changed.md](verify-changed.md) is the full reference: each step
in order, the environment variables, the pass record and the type-check slots
shared across worktrees.
`npm run gate` runs the build, static checks and related tests together if you
prefer one command. If authority drift fails, run `npm run authority:regen` and
list each new Tier-1 root in the pull request body.

If you added, renamed or deleted a page under `docs/`, or changed a page's
`#` title or first sentence, run `node scripts/generate-docs-llms.mjs` and
commit the updated `docs/llms.txt`. Its page index lists each page's title and
first sentence, and the required `Check generated files` job reruns the
generator and fails if any tracked file changes. If you changed `bin/ashlr`,
commit it, then run `npm run canonical-launcher-digests:regen` (it reads the
launcher's git history) and commit `scripts/canonical-launcher-digests.json`.
`npm run docs:sync` regenerates every generated surface (version blocks, site
pages, CODEMAP, the CLI references) and can also rewrite files you did not
touch; keep only the output your change caused.

### Reading `verify-changed` output

`verify-changed` prints one `PASS`, `SKIP`, `WARN` or `FAIL` line per step.
The first four steps stop the run when they fail; the rest all run and the
exit code is non-zero if any of them failed.

| Step | Runs when | If it fails |
| --- | --- | --- |
| File selection | Always | Without a merge base with `origin/master` (missing remote branch or shallow clone) the script first fetches what it needs — the master tracking ref, then staged `--deepen` of the remote branches on HEAD's ancestry in a shallow clone — and only prints `WARN no merge base` when that still fails, checking just uncommitted changes against `HEAD` so committed work goes unchecked. If you see the WARN, run `git fetch --unshallow origin`, then `node scripts/verify-changed.mjs --force`. |
| Empty test check | Always | Every new test file needs at least one test. |
| Stray backup file check | Always | A changed file whose name is an editor or patch leftover fails: a `.orig`, `.rej`, `.bak`, `.backup`, `.save`, `.swp`, `.swo`, `.swn`, `.tmp`, `.temp` or `.old` ending, a trailing `~`, or a dotted extension tagged `-<letter>` like `foo.test.ts-E`. No lint, typecheck or syntax check reads those names, so the file would ship silently — delete or rename it. `test/fixtures/` payloads are exempt and deletions pass. |
| Fleet registry | A `src/cli/fleet-*.ts` file changed | Run `node scripts/gen-fleet-registry.mjs` and commit the result. |
| Authority drift | The diff touches `src/`, `test/`, `scripts/` or `.github/CODEOWNERS` | Review the drift, run `npm run authority:regen` and list each new Tier-1 root in the pull request body. When `origin/master` changed drift-relevant paths since you branched, the step reruns as `authority drift on current master` on your changed files laid over `origin/master`; if that fails, rebase onto `origin/master`, then regenerate. |
| Docs check | A markdown file changed or a path was deleted | Fix the link or anchor it reports. |
| Doc facts | A `docs/` markdown or text page, a root markdown file, a `site/` page or README, `.mcp.json`, `package.json`, `test/doc-facts.test.ts` or any `.ts`/`.tsx`/`.mjs`/`.js` file under `src/` changed | `test/doc-facts.test.ts` holds the agent-facing docs to the real CLI: every `phm`/`ashlr` command, verb and `--flag` a listed doc or site page shows must exist, companion server names must match `.mcp.json`, documented `npm run` scripts must exist in `package.json`, and every `node <path>` script the docs name must exist in the checkout (`dist/` build output exempt). Fix the doc line the failure names, or restore the flag — a flag whose last `src/` spelling an unrelated edit removed fails here instead of on the scheduled `master` run. |
| Generated-file freshness | A `docs/` page, `docs/llms-source.txt`, `docs/llms.txt` or the llms generator/page-model changed; `bin/ashlr`, `scripts/canonical-launcher-digests.json` or `scripts/canonical-launcher-digests.mjs` changed; a `docs-sync` input (`package.json`, `CHANGELOG.md`, `README.md`, `.mcp.json`, `docs/`, `examples/`, `site/`, `src/`, `schema/config.schema.json` or its generators) changed; or `capabilities/registry.v1.json`, `capabilities/generated/`, `src/core/caps/` or its outside imports (`src/core/connectors/profile.ts`, `src/core/run/engine-registry.ts`, `src/core/run/model-catalog.ts`) changed | Runs the same read-only checks Merge Gate's "Check generated files" job runs, plus `node scripts/docs-sync.mjs --check --local` and `test/caps-registry.test.ts`. A stale `docs/llms.txt`: run `node scripts/generate-docs-llms.mjs` and commit the result. A missing launcher digest: run `npm run canonical-launcher-digests:regen`. Stale freshness blocks, `docs/CODEMAP.md`, `docs/CONFIG-REFERENCE.md` or site `llms*.txt`: run `npm run docs:sync`. Stale `capabilities/generated/` adapters: run `npm run dev -- caps generate` (or `phm caps generate`) in the repo and commit the result, or revert the input change. |
| Version sync check | `package.json`, `package-lock.json`, `desktop/package.json`, `desktop/src-tauri/tauri.conf.json`, `desktop/src-tauri/Cargo.toml`, `desktop/src-tauri/Cargo.lock`, `server.json`, `desktop/README.md`, `README.md`, `docs/QUICKSTART.md` or `scripts/sync-candidate-version.mjs` changed | The same read-only `--check` `npm run build` opens with (`check:version`), which every CI build job runs. A version bump that reached only some tracked files fails here with the drift JSON instead of at the CI build step — the `(version-sync)` failure the baseline analyzer groups. Sync every file with `node scripts/sync-candidate-version.mjs X.Y.Z` and commit the result. |
| Lockfile consistency check | `package.json` or `package-lock.json` changed (deletions count) | `npm ci` refuses to install when the manifest and lock are out of sync; the lock's `packages['']` root mirrors the manifest's declared dependency specifiers, and this step compares them — a dependency edit that never ran `npm install` fails here naming each drifted `section.name` instead of at the first CI `npm ci`. Fix by running `npm install` (or `npm install <pkg>@<spec>`) and committing the regenerated lockfile; never hand-edit `package-lock.json`. |
| GitHub contract tests & repo node tests | A `.github/` path, a `scripts/` path or a repo `*.test.mjs` suite (outside `test/contracts/`) changed | Runs the selected `.github/tests/*.test.mjs` suites and repo `*.test.mjs` node:test suites through `node --test` (the same contract suites Merge Gate's fast gate selects). Fix the reported contract assertion or script regression. |
| Changed vitest suites | A `.test.ts` file under `test/` at any depth changed (excluding the real-I/O and serial-CPU lane members), a `.test.{ts,tsx}` file under `src/web-ui/` or `desktop/` changed, a colocated backend suite (`.test.{ts,tsx}` under `src/` outside `src/web-ui/` and `src/raycast/`) changed, or any changed `src/`/`test/`/`desktop/` source file (the related-import picks below) | The changed suites run through `scripts/test-ci.mjs`, the same hermetic runner Merge Gate's related-test step uses — a local test verdict instead of only a typecheck, which vitest's transpile-only load never gives. The same step also runs Merge Gate's related-test selection for changed sources — `selectRelated` from `.github/scripts/ci-fast-select.mjs` on its no-graph path: `<stem>.test.ts` name matches and direct test-file importers found by git grep (the same pick the preflight fixer uses), plus the colocated `src/web-ui/`/`desktop/` `<stem>.test.{ts,tsx}` beside a changed web implementation. verify-changed builds no dependency graph, so direct importers are the floor — transitive reach, the distance-ranked order and the versioned smoke set stay with Merge Gate; real-I/O, serial-CPU and dist-bound picks stay deferred to their lanes, only suites with a file on disk join the run, and a selection error warns and continues. Before this a changed source with no touched suite got only a typecheck locally. A colocated backend suite runs only through the `test/` suites whose imports resolve to it (the registration-shim convention), so its change runs those unit-lane registrars in the same step — resolved through the same import index the real-I/O lane lint applies; real-I/O and serial-CPU registrars stay with Merge Gate, and a deleted suite still resolves its registrars so a dangling import fails here. The web lane runs with `--config vitest.config.web.ts`, the invocation the prepush gate and Merge Gate's fast gate already use for the `web` bucket. At most 25 files run per invocation per lane (the fast gate's own cap); beyond that a `WARN` names the overflow and the rest stay with Merge Gate's import-graph selection. Real-I/O and serial-CPU members never run here — their real git/npm/fs cost and flake profile belong to the sharded hosted gate — and `test/contracts/` `.test.mjs` files sit outside the unit lane's include. With no installed `node_modules/vitest/vitest.mjs` the step prints `SKIP`. |
| Orphaned test suites | A changed path matches a suite's inputs in the frozen `ORPHANED_TEST_SUITES` table — today the router supervisor's `node:test` suite (top-level `contrib/router/*.ts`), the router bash suite (every other `contrib/router/` path), the Mac bridge suite (`bridge.test.mjs`, `pr-create.sh`, `worktree-add.sh`), the root-level `contrib/mac` python unittest files and their modules, the release-autorun guard script, the cruise suite (every `contrib/cruise/` path) and the fleet sync suite (`fleet/sync.py`, `fleet/manifest.json`, `contrib/mac/install.sh` and the contrib/mac machinery namespace holding every manifest `src`) | These suites have no lane anywhere — vitest collects only `test/`/`src/web-ui/`/`desktop/`, the `.test.mjs` node:test selection covers `scripts/`/`tests/`/`test/`, and `mac-python.yml`'s unittest discover starts inside `contrib/mac/tests/` — so this step is their only automated verdict, locally or on the gate. Each suite runs whole under a scratch `HOME`/`TMPDIR`/`ASHLR_HOME` with its own timeout and prints its own `PASS`/`FAIL`/`SKIP <name>` line; the tsx suite prints `SKIP` when `node_modules/tsx` is absent and a `python3`/`bash` suite prints `SKIP` when its interpreter is unavailable; a `SKIP` is honest that the diff gets no test verdict anywhere. A deleted suite file selects nothing; a deleted input still selects it. `contrib/mac/sandbox/test-sb17-osa.sh` stays out — it is a live-environment Seatbelt probe, not a suite. |
| ESLint | A JavaScript or TypeScript file changed | Fix the reported lines. |
| Python syntax check | A `.py` file or an extensionless script with a python shebang changed | Fix the reported `SyntaxError`. The files are compiled with `python3` without writing bytecode; with no working `python3` the step prints `SKIP`. |
| Shell syntax check | A `.sh` file or an extensionless script with a `sh`/`bash`/`dash` shebang changed | Fix the parse error `bash -n` reports. With no working `bash` the step prints `SKIP`. |
| Perl syntax check | A `.pl` file or an extensionless script with a `perl` shebang changed | Fix the compile error `perl -c` reports; `perl -c` compiles the script without running its body — the same check CI's secret-shape job applies to `scrub.pl`. With no working `perl` the step prints `SKIP`. |
| PowerShell syntax check | A `.ps1`, `.psm1` or `.psd1` file changed | Fix the `path:line:column` parse error `System.Management.Automation.Language.Parser.ParseFile` reports — parse only, the script never executes (this covers `scripts/install.ps1`, the shipped Windows installer). `pwsh` is probed first, then `powershell`; with neither host the step prints `SKIP`. |
| Node syntax check | An extensionless script with a `node` shebang, or a `.js`/`.mjs`/`.cjs` file outside `src/raycast/`, `examples/universe-site/`, `workplans/`, `undefined/` and `test/fixtures/`, changed | Fix the parse error `node --check` reports; launchers like `bin/ashlr` carry no extension, so the shebang decides, and dotted JS names join the same bucket so the grammar verdict survives an incomplete install that would `SKIP` ESLint (the detached trees keep their own parser check, scratch and fixture payloads stay exempt). The check runs under the same node runtime, so it never prints `SKIP`. |
| Bats syntax check | A `.bats` file outside `test/fixtures/` changed | Fix the parse error `bash -n` reports on the bash bats' own `bats-preprocess` emits for the suite — the `@test` DSL is transformed first and the suite itself never runs (`bats --count` and test runs evaluate top-level code, so neither is a parse-only check). With no working `bats`, or no `bats-preprocess` beside it, the step prints `SKIP`. |
| Detached script syntax check | A script file under `src/raycast/` or `examples/universe-site/` changed | Fix the `path:line:column` parse error the bundled `typescript` parser reports; those trees own their toolchains, so ESLint and the root type check never read them. With no installed `typescript` package the step prints `SKIP`. |
| TypeScript script syntax check | An extensionless script whose shebang names a TypeScript runner changed — `tsx`, `ts-node`/`ts-node-esm`, `vite-node`, `bun` or `deno` directly, or through an `npx`/`bunx` package executor (`#!/usr/bin/env -S npx tsx`) | Fix the `path:line:column` parse error the bundled `typescript` parser reports; the shebang buckets only see dotless basenames, so no `.ts` file ever lands here, and other shebangs (`npm`/`pnpm`/`yarn` exec forms, `zsh`, unknown package bins) stay unchecked exactly as before. With no installed `typescript` package the step prints `SKIP`. |
| JSON syntax check | A `.json`, `.webmanifest` or `.tsbuildinfo` file changed | Fix the parse error `JSON.parse` reports; every failing file is named. The check needs no external tool, so it never prints `SKIP` for a changed `.json`, `.webmanifest` or `.tsbuildinfo` file. |
| JSONL syntax check | A `.jsonl` file changed | Fix the parse error `JSON.parse` reports on the named `file:line`; each non-blank line must be one complete JSON value and blank lines carry no record. The check needs no external tool, so it never prints `SKIP`. |
| Encoded payload check | A `.b64` or `.hex` file changed | Fix the payload so it satisfies its encoding grammar — `.b64` must be canonical base64 (ASCII whitespace stripped first since the decoder skips it, then the decode must re-encode to itself, the round-trip the strictest fixture readers assert) and `.hex` a contiguous even-length run of hexadecimal digits (the hex decoder stops at the first non-hex byte, so whitespace there is corruption). The check needs no external tool, so it never prints `SKIP`. |
| SHA256SUMS manifest check | A `SHA256SUMS` file changed | Fix malformed lines so every non-blank, non-`#` record carries a 64-hex digest, one space, a mode character (` ` or `*`) and a non-whitespace filename, with at least one record. The check needs no external tool, so it never prints `SKIP`. |
| XML syntax check | A `.xml`, `.plist`, `.plist.in` or `.svg` file changed | Fix the parse error `xml.etree.ElementTree` reports. Binary and ASCII `.plist` encodings skip the parser (`.plist.in` launchd templates always parse); with no working `python3` the step prints `SKIP`. |
| Rust syntax check | A `.rs` file changed | Fix the parse error `rustfmt` reports; with no working `rustfmt` the step prints `SKIP`. |
| Swift syntax check | A `.swift` file changed | Fix the parse error `swiftc -parse` reports; with no working `swiftc` the step prints `SKIP`. |
| Custody package compile check | A `tools/custody/` package input changed — `Package.swift`, or any path under `Sources/` or `Tests/` (deletions count) | Fix the `error:` diagnostics `swift build` reports — the check compiles the whole package plus its test bundle (`swift build --build-tests`: `CustodyCore`, `CustodySecurity`, the `ashlr-custody` executable and `CustodyCoreTests`), the same compile custody.yml's `swift test` lane performs before executing tests. `swiftc -parse` proves only syntax, so a type or API break used to reach the scheduled lane before any verdict; test execution itself stays with custody.yml because the suite asserts live Keychain/Security framework behavior whose verdict differs by host OS and SDK. Prints `SKIP` off macOS, without `tools/custody/Package.swift`, or without a working `swift` toolchain. |
| YAML syntax check | A `.yml`, `.yaml` or `.cff` file changed | Fix the parse error the bundled `yaml` package reports; every document of a multi-document file is checked and duplicate keys are errors. `.cff` is the Citation File Format (`CITATION.cff`), which is YAML. With no installed `yaml` package the step prints `SKIP`. |
| Workflow run-block check | A `.github/workflows/*.{yml,yaml}` or `.github/actions/**/action.{yml,yaml}` file changed | Runs `scripts/workflow-run-check.mjs` to parse each `run:` block under its resolved shell (`bash -n` or PowerShell's `Language.Parser.ParseFile`, with `${{ … }}` masked). Fix the reported shell syntax error; ambiguous shells print `SKIP`. |
| TOML syntax check | A `.toml` file or a `Cargo.lock` manifest at any depth changed | Fix the parse error the bundled `smol-toml` package reports; `Cargo.lock` is TOML, e.g. `desktop/src-tauri/Cargo.lock`. With no installed `smol-toml` package the step prints `SKIP`. |
| CSS syntax check | A `.css` file changed | Fix the `path:line:column` parse error `lightningcss` reports; it is the CSS parser Vite bundles for the web-ui build, so it applies the grammar the build does. When vite or `lightningcss` cannot be resolved under `node_modules`, the step prints `SKIP`. |
| Snapshot syntax check | A Vitest `.snap` file changed | Fix the `path:line` parse error node's script parser reports, often a hand edit or a leftover merge-conflict marker; ESLint and the type check never read `.snap` files. The parser runs in-process, so the step never prints `SKIP`. A changed module under `__snapshots__/` also selects the suite it snapshots for the changed-suite run — a parseable snapshot can still be semantically stale. |
| Patch syntax check | A `.patch` or `.diff` file changed | Fix the parse error `git apply --stat` reports; it checks the unified-diff grammar without requiring the patch to apply in this checkout, so staged proposals against other revisions still verify. Git is already required to collect the changed set, so the step never prints `SKIP`. |
| HTML payload syntax check | A `.html` or `.htm` file outside `test/fixtures/` changed | Fix the parse error reported for the named file and embedded block — an inline `<script>` (classic or `type="module"`), a JSON script type (`ld+json`, `importmap`, `speculationrules`, `+json`) or a `<style>` rule. External `src` scripts, inert `type` values, empty bodies and `<noscript>` scripts are skipped and `<template>` content is checked. With no installed `jsdom` package the step prints `SKIP`; `<style>` payloads warn-skip when `lightningcss` cannot be resolved through vite. |
| Seatbelt syntax check | A `.sb` file changed | Fix the `path:line:column` structural error reported — `.sb` files are macOS Seatbelt sandbox profiles (the GATES-v3 confinement boundary under `contrib/mac/`), parsed in-process as s-expressions: balanced parentheses, terminated string and `#"..."` regex literals, and every top-level form a list headed by an atom. Operation names stay unchecked so new SBPL forms are never rejected. The parse needs no external tool, so the step never prints `SKIP`. |
| MDC frontmatter syntax check | A `.mdc` file changed | Fix the parse error the bundled `yaml` package reports for the file's `---`-fenced frontmatter — a leading fence promises frontmatter, an unterminated fence or a rejected block fails; files without one are plain markdown. With no installed `yaml` package the step prints `SKIP`. |
| Binary asset check | A `.png`, `.jpg`/`.jpeg`, `.webp`, `.ico`/`.cur`, `.icns`, `.ttf`/`.otf`/`.ttc`, `.woff`/`.woff2` or `.gz` file outside `test/fixtures/` changed | Fix the structural error the in-process parser reports for the file's container format — PNG chunk walk with CRC32, JPEG marker walk through scan data to EOI, RIFF/WEBP chunk walk, ICO/CUR directory whose entries carry PNG or DIB payloads, ICNS element walk, sfnt/TTC table directory, WOFF/WOFF2 headers (the WOFF2 brotli stream must decompress to its declared size) or gzip via `gunzipSync`. These binary assets are the file types no text grammar reads, so they used to ship unverified; the parse needs no external tool, so the step never prints `SKIP`. |
| Conflict marker check | Any changed file still on disk | A `path:line: <marker>` hit means a line starts with a git conflict marker (`<<<<<<<`, `|||||||` or `>>>>>>>`); finish the resolution and delete the leftover marker lines. Only column 0 counts — markers inside strings, comments, docstrings or indented examples are content, not leftovers — and binary files plus `test/fixtures/` payloads (which may legitimately embed marker text as test input) are exempt. The check needs no external tool, so it never prints `SKIP`. |
| Quarantine ledger | A `*.test.*` or `*.spec.*` file or `queue/quarantine.tsv` changed | An added skip marker or `.only`, or a stale or expired ledger row; see [Skipping a flaky test](#skipping-a-flaky-test). |
| Real-I/O lane lint | A `test/**` test-pattern file (`*.test.*`/`*.spec.*` in the js/ts extensions, deletions included), a colocated backend suite (`.test.{ts,tsx}` under `src/` outside `src/web-ui/` and `src/raycast/`), or a lane input changed: `test/config/realio-lane-membership.mjs`, `test/config/serial-cpu-lane-membership.mjs`, `scripts/realio-lane-inventory.mjs`, `scripts/realio-lane-known-fast-spawns.mjs` or `scripts/check-realio-lane-membership.mjs` | A changed test that spawns processes or does real I/O must be listed in `test/config/realio-lane-membership.mjs` (a protected path), or carry a comment near the match saying why it is safe in the fast lane. A changed test-pattern file no lane collects (`*.test.tsx`, `*.spec.*`, … under `test/` — only `*.test.ts` vitest and `*.test.mjs` node:test suites run) must move under `src/web-ui/`/`desktop/`, be renamed, or be deleted. A colocated backend suite no `.test.ts` file under `test/` imports must gain a registering suite (a thin `test/` file carrying `import '../src/…/<name>.test.js'`) or move under `test/` with its imports rewritten. Files you did not change only print a `WARN`. |
| Verse sync-I/O lint | A `src/core/verse/**/*-api.ts` file or `scripts/check-verse-sync-io.mjs` changed | No new synchronous filesystem or child-process call in a Verse route file (`src/core/verse/**/*-api.ts`) unless a `// sync-io-ok: <reason>` comment explains it. |
| Contrib, scripts, test, examples and root TS checks | A `.ts`-family file under `contrib/`, `scripts/`, `test/`, `examples/` (outside `examples/universe-site/`), `benchmarks/` or the repo root changed (plus `src/core/authority/protected-paths.ts` for `contrib/`, backend `src/` for `scripts/`, or `package.json`/`package-lock.json`) | Runs `tsc --noEmit` file-list checks for `contrib/` and `scripts/`, and file-scoped `tsc --noEmit` checks for changed `test/`, `examples/`/`benchmarks/` and root `.ts` config files (no `tsconfig` project covers those trees). Fix the reported `path:line:col` diagnostics; with no installed `typescript` package the step prints `SKIP`. |
| Type check | Backend project (`tsconfig.json`) when the diff touches a root `tsconfig*.json`, `src/` (outside `src/web-ui/` and `src/raycast/`), `test/` or `scripts/`; web project (`src/web-ui/tsconfig.json`) when it touches `src/web-ui/`; desktop project (`desktop/tsconfig.json`) when it touches `desktop/` or `src/web-ui/tsconfig.json`; all three when `package.json` or `package-lock.json` changed. Docs-only diffs skip it. Runs incrementally with `tsgo`, falling back to `tsc`. When an earlier check already failed the tree, the lane prints `SKIP typecheck` instead — the run cannot pass, so the shared type-check slot stays free for a tree that can; fix and rerun | Fix the reported errors. With many parallel worktrees, `FAIL tsc slot wait` means no type-check slot freed in time (`PHANTOM_TSC_TIMEOUT_SECONDS`, default 900). |

`SKIP eslint`, `SKIP docs check` or `SKIP css syntax check` with "run npm ci to restore it" means the
install is incomplete; run `npm ci` and then `node scripts/verify-changed.mjs --force`.
Do not rely on the "Merge Gate lints on CI" hint in that line: on a pull
request Merge Gate runs no ESLint (see step 6), so a skipped local lint means
the change merges unlinted.

### Skipping a flaky test

A test may be silenced only through the quarantine ledger,
`queue/quarantine.tsv`. Every `.skip`, `.todo` or `x`-prefixed marker your
diff adds needs a live row there: four tab-separated columns (`test`, `repo`,
`lead`, `expiry`), where `test` is the file or `<file> > <full test name>` and
`expiry` is at most seven days out. Remove the row and the marker together.
The verifier also refuses an added `.only`, a skip on a test that was never
running (quarantine retires a running test; it does not land a disabled one),
and any row that no longer covers a marker. The file header and
`scripts/check-quarantine-ledger.mjs` list every rule.

`verify-changed` and `npm run gate` run this check; the hosted `Merge Gate`
does not, so run it yourself when you skip a test:

```sh
npm run check:quarantine -- --base origin/master
```

## 5. Push to your fork and open the pull request

```sh
git push fork <topic-branch>
gh pr create --repo ashlrai/phantom --base master --head <you>:<topic-branch>
```

Fill in the [pull request template](https://github.com/ashlrai/phantom/blob/master/.github/PULL_REQUEST_TEMPLATE.md):
what changed, the exact commands you ran, and anything you skipped. Nobody
pushes directly to `master`. Pull requests land as squash commits, so your pull
request title becomes the commit subject on `master`; give it a conventional
type prefix such as `fix:` or `docs:` so release-please files it under the
right `CHANGELOG.md` section (see
[Commit style](https://github.com/ashlrai/phantom/blob/master/CONTRIBUTING.md#commit-style)).

Fleet agents push only to forks as well. Their publisher pushes a
`codex-bridge/<job>` branch, opens the pull request titled
`bridge(<job>): <subject>` (the subjects you see in `git log`), and arms
auto-merge with `gh pr merge --auto --squash --match-head-commit <sha>`. If a
publish pushed the branch but stopped before opening the pull request,
`phm publish orphans` lists such branches from the last 48 hours and
`phm publish resume --branch <job>` finishes the job. Both act only on
`codex-bridge/` branches of the signed-in user's own fork, for the seven
ecosystem repositories.

## 6. What CI requires

`Merge Gate` is the single required check. On a pull request it passes only
when these jobs succeed:

| Job | What it checks |
| --- | --- |
| Secret-shape scan | Added lines contain nothing token-shaped outside fake test fixtures. |
| Secret scan (diff) | A second secret scan over the diff. |
| Classify | Picks the lane (site, docs or full) for the change. |
| Check generated files | `node scripts/generate-docs-llms.mjs` leaves every tracked file unchanged, and the `bin/ashlr` digest is listed in `scripts/canonical-launcher-digests.json`. |
| Fast gate (typecheck + affected tests) | Ubuntu typecheck, real-I/O lane membership (`npm run lint:realio-lane`), and a bounded set of tests selected from your diff (below). |

Quick typecheck and `Check authority drift (hermetic)` also run but are
advisory. CI runs Linux install smoke tests for cross-platform installer
changes and extra macOS and Windows checks for release pull requests. The
scheduled `master` jobs run the full suites, and failures there are fixed
forward. `npm run lint` and `npm run check:docs` do not run on pull requests.
Run both locally before pushing. Check the hosted results for your commit.
GitHub may ask a maintainer to approve workflow
runs for a first-time contributor.

### Which tests the fast gate runs

`.github/scripts/ci-fast-select.mjs` picks the tests from the changed paths,
and the fast gate never skips tests silently:

- **Docs-only diff** (every path is under `docs/` or ends in `.md`):
  `test/docs-repo-links.test.ts` always runs, plus each test whose source
  names a changed file by its path or its bare file name, even in a comment,
  up to the same related cap. A page no test names runs only the link suite; a
  docs-only diff never takes the fallback set below.
- **Code diff, fresh graph**: the dependency graph for this commit
  (schema `phantom-dep-graph.v1`, `commit` equal to `HEAD` or an ancestor of
  the base, blob hashes matching) selects tests by transitive reverse-import
  reachability, nearest first, up to the related cap in
  `.github/fast-gate-budget.json` (25 in the measured file). Name-matched
  `test/**/<stem>.test.ts` files fill in after that closure. A web test that
  reaches a changed file, the colocated `src/web-ui/**/*.test.ts` or
  `*.test.tsx` for a changed web file (the same pairing covers `desktop/**`,
  whose component tests run in the same web lane), and every sibling web test
  in the same `src/web-ui/` directory as a changed web file (pinned outside the
  cap) run under `vitest.config.web.ts`
  (`npm run test:web -- <files>`). The fast gate also runs `npm run lint:realio-lane`
  on every pull request and merge-queue commit. Changed test files always run. Named tests:
  - `.github/CODEOWNERS`, `src/core/authority/`, a `test/authority-*310b*`
    suite or `.github/tests/secret-shape/` adds the two
    `test/authority-*-310b.test.ts` suites.
  - A file in the recorded Tier-1 import closure
    (`test/fixtures/authority/tier1-closure.json`), that snapshot itself, or a
    new file under a closure root such as `src/core/memory/` or
    `src/core/routing/` adds `test/authority-tier1-closure-310b.test.ts`.
  - `src/cli/index.ts`, `src/cli/help.ts` or `src/cli/completions.ts` adds
    `test/cli-registry-drift.test.ts`.
  - `.github/workflows/ci.yml` adds `test/m30.ci.test.ts`.
  - A changed `.github/scripts/<name>.mjs` adds its
    `.github/tests/<name>.test.mjs`.
  - A changed `.github/` path or repo `scripts/` path also adds every
    `.github/tests` suite covering it — named through a relative
    `../<dir>/…`, `./<module>/…` or `../../scripts/…` specifier in the
    suite source, or transitively through the contract modules
    (`.github/tests` helpers/fixtures, `.github/scripts/*.mjs`,
    `scripts/**`) a reached suite or script imports; a suite that scans a
    directory covers every file under it.
  - A changed path under `scripts/` or `.github/scripts/`, or a changed
    repo `*.test.mjs` suite, adds every `scripts/**/*.test.mjs`,
    `tests/**/*.test.mjs` and `test/**/*.test.mjs` node:test suite outside
    `test/contracts/` — they guard the repo scripts but no stem maps a
    suite to its script and vitest never collects them, so the whole set
    runs.
  A changed `.github/tests/secret-shape/` path is one of the Tier-1 paths
  above, so those two authority suites stay in the selection. The
  secret-shape scan itself is a separate required job and is not selected
  here.
- **No importers**: a changed source the fresh graph shows with no importers
  and no colocated test runs the versioned smoke set in
  `.github/fast-gate-smoke.json` (`phantom-fast-gate-smoke.v1`) instead
  of a stride sample. The two Tier-1 authority suites are always in that set.
- **Fallback**: a change to `package.json` or `package-lock.json`, a
  `tsconfig*.json`, a Vite or Vitest config, `test/setup/`, `test/config/` or
  `scripts/test-ci*.mjs`, a missing, unparsable, or stale graph (its `commit`
  is not `HEAD` and not an ancestor of the base), a changed file with a
  dynamic import or other specifier the graph cannot resolve, a docs diff
  that maps to no test, or a selection error runs an even spread of the
  fallback budget in `.github/fast-gate-budget.json` (three shards of 40 in
  the measured file) that always
  includes the two authority suites. A `package.json` change also adds
  `test/package-files-allowlist.test.ts`. Uncertain inputs run this broader
  set, never a smaller one.

Tests that need the built `dist/`, and the slow real-I/O and serial suites
picked up indirectly, are left to the scheduled `master` run. The selector
recognizes a dist-bound test by its `require-built-dist` helper import. Tests
that run the compiled CLI or read `dist/` must call `requireBuiltDist()` from
`test/helpers/require-built-dist.js`, because the fast gate never builds.
Without that marker, a test can fail the fast gate when a pull request changes
a file it names, even in a comment. `npm run check:docs` is not part of the pull
request gate, so run it yourself whenever you touch markdown.

To see the plan for your branch, commit and run:

```sh
graph="$(mktemp)"
node .github/scripts/ci-dep-graph.mjs update --out "$graph"
RUNNER_TEMP="$(mktemp -d)" CI_DEP_GRAPH="$graph" \
  ASHLR_CI_BASE_SHA="$(git rev-parse origin/master)" \
  ASHLR_CI_HEAD_SHA="$(git rev-parse HEAD)" \
  node .github/scripts/ci-fast-select.mjs
```

It prints the mode and test counts and writes the list to
`$RUNNER_TEMP/fast-gate-plan.json`. Run the vitest files with
`npm run test:ci -- <files>` and any `src/web-ui` or `desktop` tests with
`npm run test:web -- <files>` before you push.

## 7. Auto-merge

The repository merges through GitHub's merge queue with auto-merge. Agents with
write access arm it with `gh pr merge --auto`; from a fork you cannot, so a
maintainer or fleet agent arms it for you. Once armed, the pull request merges
as soon as `Merge Gate` passes in the queue, with no separate manual merge
step. Being behind `master` is fine: the queue tests your change merged onto
the current base. If `master` moves and your branch conflicts, rebase onto
`origin/master`, rerun the checks in step 4, and push again.

### When a check fails for a reason outside your change

If `Merge Gate` or the fast gate fails and `master`'s own run of that check
is red too, the failure is probably not yours. For pull requests whose branch
lives in `ashlrai/phantom` itself, the scheduled `Unrelated PR recovery`
workflow (`.github/scripts/ci-unrelated-recover.mjs`) reruns the failed jobs
once per head commit when auto-merge is armed. It skips pull requests from
forks, drafts, and failures in the secret scans or `Check generated files`.
From a fork, wait until `master` is green again, then rebase onto
`origin/master` and push, or ask a maintainer to rerun the failed jobs.

Other workflows you may see around your pull request are not required and
do not block auto-merge:

- `Perf budget (advisory, non-required)` runs when a pull request is opened,
  reopened or marked ready, not on later pushes. It times the cold CLI paths
  in `perf/budgets.json` and fails when a median exceeds its baseline plus
  the file's tolerance (20% unless a target sets its own). A red result means your change may have slowed startup, or the
  shared runner was slow; look before you dismiss it.
- `Dependency audit (root + Raycast)` runs only when a manifest, lockfile or
  audit configuration changes. Dependency manifests and lockfiles are protected;
  other audit inputs need not be. See
  [docs/DEPENDENCY-SECURITY.md](DEPENDENCY-SECURITY.md).
- `PR topology observation (non-authoritative)` is telemetry, and the
  `Merge Queue Reaper` only cancels queue runs whose queue entry is gone.

### Protected paths wait for the owner

A passing `Merge Gate` is enough only when the diff stays off the protected
(Tier-1) paths. [`.github/CODEOWNERS`](https://github.com/ashlrai/phantom/blob/master/.github/CODEOWNERS)
assigns those paths to the repository owner and GitHub requires the owner's
review on them, so a pull request that touches one waits for that review even
with auto-merge armed. Fleet agents follow the same rule; the fleet's GitHub
App is never a code owner. The protected set includes:

- CI configuration (`.github/**`) and `CODEOWNERS` itself.
- Manifests and lockfiles (every `package.json`, `pnpm-lock.yaml` and similar),
  so any new or changed dependency needs the owner.
- Build, hook and verify configuration (`tsconfig*.json`, `Dockerfile`,
  `Makefile`, `.husky/**`) and release tooling (`scripts/release*`,
  `scripts/build*`).
- Test infrastructure (`test/setup/**`, `test/config/**`, `vitest.config*`) and
  the tests that guard Tier-1 code, listed by name.
- Authority code and docs (`src/core/authority/**`, `docs/**/*AUTHORITY*`),
  memory (`src/core/memory/**`), desktop custody and secret material.

The file is generated from `src/core/authority/protected-paths.ts`, so treat it
as the source of truth rather than this summary. Before you start, check
whether your change lands on a protected path:

```sh
grep -n "<path or directory>" .github/CODEOWNERS
```

If it does, keep the change and say in the pull request body why it needs the
protected path, or split it so the unprotected part can merge on its own.
Never edit `CODEOWNERS` by hand: `npm run authority:regen` regenerates it, and
`test/authority-codeowners-310b.test.ts` fails on drift.

Nothing in this flow weakens a test, bypasses a ruleset or uses an admin
override; changes that try are refused. See the
[safety invariants](https://github.com/ashlrai/phantom/blob/master/CONTRIBUTING.md#safety-invariants-contributors-must-never-weaken).

## 8. The other ecosystem repositories

Phantom is one of seven repositories the fleet works on. Each of the other six
is a separate repository with its own `CONTRIBUTING.md` (setup, tests, checks)
and `AGENTS.md` (agent rules). Point your agent at those two files first, the
same way as step 1. The default branch of each is `main`, not `master`, so open
pull requests with `--base main`.

| Repository | What it is | Read first |
| --- | --- | --- |
| [phantom-secrets](https://github.com/ashlrai/phantom-secrets) | Local vault, placeholders and a proxy for supported API credential use. | [CONTRIBUTING.md](https://github.com/ashlrai/phantom-secrets/blob/main/CONTRIBUTING.md), [AGENTS.md](https://github.com/ashlrai/phantom-secrets/blob/main/AGENTS.md) |
| [locus](https://github.com/ashlrai/locus) | Account and tenant bindings for agent tools. | [CONTRIBUTING.md](https://github.com/ashlrai/locus/blob/main/CONTRIBUTING.md), [AGENTS.md](https://github.com/ashlrai/locus/blob/main/AGENTS.md) |
| [ashlr-plugin](https://github.com/ashlrai/ashlr-plugin) | Compact tool results and a local usage ledger. | [CONTRIBUTING.md](https://github.com/ashlrai/ashlr-plugin/blob/main/CONTRIBUTING.md), [AGENTS.md](https://github.com/ashlrai/ashlr-plugin/blob/main/AGENTS.md) |
| [lexicon](https://github.com/ashlrai/lexicon) | Correct recurring speech-to-text errors before agents read them. | [CONTRIBUTING.md](https://github.com/ashlrai/lexicon/blob/main/CONTRIBUTING.md), [AGENTS.md](https://github.com/ashlrai/lexicon/blob/main/AGENTS.md) |
| [ashlr-md](https://github.com/ashlrai/ashlr-md) | Markdown editing with CLI and MCP interfaces. | [CONTRIBUTING.md](https://github.com/ashlrai/ashlr-md/blob/main/CONTRIBUTING.md), [AGENTS.md](https://github.com/ashlrai/ashlr-md/blob/main/AGENTS.md) |
| [ashlr-stack](https://github.com/ashlrai/ashlr-stack) | Configure supported development services through CLI and MCP. | [CONTRIBUTING.md](https://github.com/ashlrai/ashlr-stack/blob/main/CONTRIBUTING.md), [AGENTS.md](https://github.com/ashlrai/ashlr-stack/blob/main/AGENTS.md) |

The shape of the work carries over: one focused branch pushed to your fork, the
repository's own checks run once, a pull request with a conventional title.
The specifics on this page do not: `scripts/verify-changed.mjs`, `npm run test:ci`,
the `Merge Gate` job list, the fast-gate selection and the protected-path list
belong to Phantom. Each repository's `CONTRIBUTING.md` has its own "contribute
with an agent" section. This table summarizes the parts that differ most:

| Repository | Toolchain | Check before you push | Required check |
| --- | --- | --- | --- |
| [phantom-secrets](https://github.com/ashlrai/phantom-secrets/blob/main/CONTRIBUTING.md#contribute-with-an-agent) | Rust (pinned by `rust-toolchain.toml`), Node.js, Perl | `scripts/fast-check.sh upstream/main`, then the full Cargo test, fmt and clippy gate (pull request CI does not run the Rust tests) | `CI Gate` |
| [locus](https://github.com/ashlrai/locus/blob/main/CONTRIBUTING.md#contribute-with-an-agent) | Rust stable | `bash scripts/fast-check.sh` | `CI Gate` |
| [ashlr-plugin](https://github.com/ashlrai/ashlr-plugin/blob/main/CONTRIBUTING.md#contribute-from-a-fork-with-your-own-agent) | Bun 1.4.4 or newer, Node.js | `bun scripts/premerge-local.ts upstream/main`, plus the secret-shape scan | `CI Gate` |
| [lexicon](https://github.com/ashlrai/lexicon/blob/main/CONTRIBUTING.md#contribute-with-an-agent) | Node.js 20 or newer | its `typecheck`, `build` and `check:crypto` npm scripts, then `npm test` | `CI Gate` |
| [ashlr-md](https://github.com/ashlrai/ashlr-md/blob/main/CONTRIBUTING.md#contribute-with-an-agent) | Rust, Bun, Node.js, Python 3, Perl | `scripts/ci-local.sh upstream/main`, plus the fast-job steps it skips | `Check (Linux)` |
| [ashlr-stack](https://github.com/ashlrai/ashlr-stack/blob/main/CONTRIBUTING.md#contribute-with-an-agent) | Bun 1.4.4 or newer, Node.js 20 or newer | `bash scripts/fast-check.sh` and `scripts/affected-tests origin/main` | `CI Gate` |

Two differences from Phantom trip agents up. First, the remotes are the other
way round: those guides clone your fork as `origin` and add `ashlrai/<repo>`
as `upstream`, so local checks compare against `upstream/main` (or a fork
`main` you keep in sync with it), not `origin/master` as in
[step 2](#2-clone-and-install). Follow each repository's own layout. Second,
GitHub lets only accounts with write access arm auto-merge, so on a fork pull
request a maintainer or fleet agent arms it once the required check is green.
Take each repository's exact commands, required checks and `CODEOWNERS` from
its own files; they win if this table is older. The fleet publisher and
`phm publish orphans`/`phm publish resume` cover all seven repositories.

## 9. Offer this computer's compute

A pull request is not the only way to contribute. You can also offer this
computer's compute by joining the node router: run
`phm node join --owner <scope> --watch` on the computer you want to add and
leave it running — `--watch` repeats the heartbeat that keeps the session
live, while a bare join's session expires about 30 seconds after the last
beat. The same Phantom install then advertises the agent CLIs and local
models it finds on the machine — file presence and exit-code sign-in checks
only, no credential value is read or sent — and the node pulls queued jobs
for the owner scopes it declares. Use your own owner scope for a standalone
node; for a shared fleet, get the scope and enrollment setup from the fleet
owner.

If you omit `--caps`, Phantom uses exit-code checks for supported local
sign-ins and lists other installed agent CLIs as capability candidates. It
also advertises enabled local model capabilities. Jobs name the secrets
they need and require a manual pull; each node resolves those names from
its own sign-ins, so credentials never pool or travel.

[Add a computer in 60 seconds](https://github.com/ashlrai/phantom/blob/master/docs/add-a-computer.md)
walks through joining, keeping the node live and pulling a job. The
[node router guide](https://github.com/ashlrai/phantom/blob/master/docs/NODE-ROUTER.md)
explains capabilities, leases and owner scopes.

`phm node contributor` is the planned enrollment surface for the public,
open compute fleet: a short-lived, revocable, public-only grant once its
broker ships. No broker is deployed, so the command prints the plan
(`--json` emits it as one object) and `join` exits 1 naming the paths
above — scripts never mistake the stub for a live enrollment. `status`
reports this machine's readiness for those paths: `runtime` (the Node.js
verdict — `supported:false` names the stable 22.15.0+ floor upgrade every
path assumes), `phm` (this build's own version and its drift against the
checkout's declared package.json version — `{running, checkout, drift}`
in the `current`/`behind`/`ahead`/`unreported`/`unknown` vocabulary `phm
node self-update` reports, `checkout` null when no comparable target
exists; when no checkout version exists to compare — a global install on
a machine that has not cloned — the verdict adds `published` (the latest
@ashlr/phantom release on registry.npmjs.org, null when the read cannot
resolve one) and `publishedDrift` (this build's drift against it), so a
stale global install still gets its freshness verdict; a stale install
passes every other probe yet still lacks
commands the docs on master name, so `behind` — on either drift leg —
names the reinstall fix in text), `localNodes` (the compute
it already offers), `installedClis` (the agent CLIs `--caps` could
advertise), `capsHint` (the `--caps` value that keeps this machine's
current advertisement while adding the `installedClis` — the joined
nodes' advertised lanes minus the plan-owned local-model caps the join
re-derives, or the lanes a bare join auto-detects when the registry
proves no joined node, unioned with `installedClis` and sorted; absent
when no community CLI is installed or the registry cannot be reported),
`autoCapsHint` (the `--caps` fallback for the unreportable-registry case
`capsHint` stays absent on — the lanes a bare join auto-detects, which
never read the registry, unioned with `installedClis` and sorted; emitted
only beside an absent `capsHint` and a non-empty `installedClis`, so a
`--caps` paste still keeps the auto-detected lanes while "plus any lanes
to keep" covers the joined lanes that stay unknown),
`localLanes`/`localLaneInit` (the local-model lane state —
the sign-in-free compute path: `localLaneInit` names `phm node lanes
--init` on a supported machine with no local-lanes.json yet,
`localLanes` a configured file's `invalid`/`advertised`/`held` state
with the same loopback oMLX `endpoint` verdict on `advertised` — plus
`cli`, the `omlx` binary verdict paid only on `down`, which upgrades
the named fix to install-then-serve when the CLI itself is absent;
advisory
like `pnpm`, never a `nextStep` blocker), `git` (the git verdict every path needs first — `missing`
names the install fix in text), `gitVersion` (the `git --version`
release the same probe reads, emitted only beside a `git` `ok` whose
output parsed — `{version, supportsSwitch}` where `supportsSwitch`
says whether the release meets the documented `git switch` floor of
2.23; `false` means the flow's `git switch -c` spelling fails on this
install and `git checkout -b` — the doc's named equivalent — is the
branch command to use, informational and never a blocker), `gitIdentity` (the git author-identity
verdict the first `git commit` needs — `missing` names the `git config
--global user.name`/`user.email` fix in text), `gitSigning` (the
commit-signing verdict the same first `git commit` needs when
`commit.gpgsign` requires a signature — the effective config can demand
gpg or ssh-keygen signing on a machine whose program or key is absent,
and the commit then dies at signing after every presence probe passed;
`ok` means signing is not required or was proven to work, `missing`
names the `user.signingkey`/`gpg.format` fix or `git config --global
commit.gpgsign false` in text — Phantom pull requests do not require
signed commits — and `unknown` is a check that could not complete,
covering the x509 keyring the probe does not read and agent-held ssh
keys it cannot list), `npm` (the package-manager
verdict every post-clone step needs — `npm ci`, `npm run dev`, `npx tsx`,
the test suites — in the same `ok`/`missing`/`unknown` vocabulary;
`runtime` proves the Node.js floor but a Node install without npm still
passes it, so `missing` names the install fix in text), `pnpm` (the
package-manager verdict the documented parallel-worktree install needs —
`npm run install:worktree` shells out to `pnpm install --frozen-lockfile`
and refuses "Install pnpm 10.28.2" when no pnpm resolves, while `npm ci`
needs none, so the verdict is advisory and never gates `nextStep` —
`ok`/`missing`/`unknown`, `missing` names the pnpm 10.28.2 install fix
in text), `pnpmVersion` (the `pnpm --version` release the same probe
reads, emitted only beside a `pnpm` `ok` whose output parsed —
`{version, pinned, supported}` where `supported` says whether the
release passes `npm run install:worktree`'s exact pin compare; `false`
means pnpm is installed but not the pinned release and text names the
`npm install -g pnpm@10.28.2` fix, informational and never a blocker),
`npmRegistry`
(the configured registry's route verdict — whether `npm ping` completes
against the endpoint `.npmrc`/`npm_config_registry` resolve, the route
`npm ci`, `npm install -g` and `npx` fetch through — `ok`,
`unreachable` or `unknown`; `unreachable` names the network, proxy,
SSL-inspection and registry-override fix in text), `githubGit` (the
github.com git-route verdict — whether an unauthenticated `GET
<repo>.git/info/refs?service=git-upload-pack`, the front door `git
clone`, `git fetch`/`git pull` and an https `git push` share, returns
git's smart-HTTP service advertisement — `ok`, `unreachable` or
`unknown`; `unreachable` names the network, proxy, SSL-inspection and
DNS fix in text), `githubApi` (the
api.github.com route verdict — whether an unauthenticated
`GET /rate_limit` comes back carrying GitHub's `X-GitHub-Request-Id`,
the host `phm fleet supply --contributor`'s anonymous issue/PR reads
and every `gh api`/`gh pr create` call share — `ok`, `unreachable` or
`unknown`; `unreachable` names the network, proxy, SSL-inspection and
DNS fix in text), `ghAuth` (the GitHub CLI
verdict — `ok`,
`missing`, `unknown` or `absent`, the join's sign-in states plus "no gh
binary installed", each naming its fix in text), `ghScopes` (the gh
credential's OAuth-scope verdict — whether the credential gh resolves
for github.com carries the `repo`/`public_repo` scope `gh repo fork`,
`gh pr create` and gh-helper pushes need, the authorization half
`ghAuth`'s "the token validates" cannot see; the deciding credential is
the `active` entry `gh auth status --json hosts` reports, so a
GH_TOKEN/GITHUB_TOKEN environment token that shadows the stored login
is the one measured — `ok`, `missing` or `unknown`, reported only when
`ghAuth` reads `ok`; `missing` names the env-token shadow and the
re-login fix in text, `unknown` is the fine-grained-token shape whose
permissions stay unproven rather than guessed), `ghFork` (whether the
gh-signed-in account already holds the fork `gh repo fork
ashlrai/phantom --clone=false` creates — `git remote add fork`, `git
push fork` and `gh pr create` all need it — `present`/`absent`/`unknown`,
reported only when `ghAuth` reads `ok`; `absent` names the fork command
in text), `ghLogin` (the gh sign-in command — `gh auth login` — emitted
only for the `missing`/`unknown` `ghAuth` verdicts a login answers,
`absent` waits on the gh install and `ok` needs none; the same action
field the join reply's `ghLogin` carries, the gh counterpart of
`providerLogin`),
`providerSignIn` (the codex/claude sign-in verdicts a bare join advertises
lanes from — `ok`/`signed-out`/`unknown`/`absent` per provider, with the
login fix in text) and `providerLogin` (the same login command keyed per
provider, emitted only for the `signed-out`/`unknown` verdicts a login
answers — `ok` needs none and `absent` needs the install first — so a
`--json` consumer fixes the verdict without re-deriving the command, and
absent when no reported provider needs one) and `checkout` (whether the
working directory sits
inside a phantom clone — `{present, root}` naming the resolved checkout,
`root` null when absent — the same ancestor walk `fleet supply
--contributor` uses for its checkout-local sources, so the verdict answers
"would those sources resolve from here"; a present checkout also carries
`deps`, its dependency-install state — `installed` on a recognized
`node_modules` marker whose lockfile is not newer, `stale` when the
lockfile (package-lock.json, pnpm-lock.yaml or yarn.lock) postdates the
install marker — the `git pull`/rebase case where `npm test` dies on
packages node_modules no longer matches, fix text names the re-install —
`missing` when no `node_modules` exists (the `npm ci` fix text names),
`unknown` when none can be proven — since the clone is necessary but not
sufficient before `npm test` or `npm run dev` run; absent names the
`git clone` fix), `gitRepo` (whether git can run
repository commands inside that checkout — `ok`, `unsafe`, `no-repo`,
`blocked` or `unknown`, emitted only beside a present checkout since
there is no repository to probe otherwise; `unsafe` is the "detected
dubious ownership" refusal container and multi-user filesystems raise
and names the scoped `git config --global --add safe.directory
<path>` fix in text, `no-repo` a checkout tree with no `.git`),
`tree` (whether the checkout's working tree carries the `src/`,
`test/`, `scripts/`, `docs/`, `site/` and `queue/` directories plus the
root files the documented commands cannot run without —
`package.json`, `package-lock.json`, `pnpm-lock.yaml`,
`pnpm-workspace.yaml`, `tsconfig.json`,
`vitest.config.ts`, `vitest.config.mock-compat.ts`,
`vitest.config.web.ts`, `vite.config.web.ts`,
`eslint.config.js` and `.mcp.json` —
the layer `checkout.deps` sits above, since a sparse or partial clone
installs dependencies fine but still dead-ends at `npm ci`,
`npm run dev`/`npx tsx`, `npm test`, `npm run test:web`,
`npm run build:web` and `node scripts/verify-changed.mjs` — `complete`,
`sparse`, `partial` or `unknown`, emitted only beside a present
checkout whose `gitRepo` reads `ok`; `sparse` means a required
entry is absent and `git sparse-checkout list` proves
sparse-checkout active, naming the `git sparse-checkout disable` fix
in text, `partial` means one is absent and sparse-checkout does not
explain it — a tarball, copied directory or deleted files — naming
the re-clone fix, `unknown` the presence question could not be
answered), `upstreamRemote` (whether the checkout's `origin` remote fetches the
canonical repository — the fetch half of the remote pair `forkRemote`'s
push half complements, and the one remote `git fetch`/`git pull` and
`verify-changed.mjs`'s `origin/master` diff base all read, which is why
step 2 makes `origin` ashlrai/phantom rather than the fork — `ok`,
`missing` or `unknown`, emitted only beside a present checkout whose
`gitRepo` reads `ok`; `missing` covers a fork-first clone — GitHub's
default — the sibling repositories' taught fork-`origin` layout (their
canonical remote sits under `upstream`, which still leaves `origin/master`
the fork's), a canonical remote under another name and a remote-less
checkout alike, and names the `git remote -v`-guided fix in text —
`git remote rename origin fork && git remote add origin
https://github.com/ashlrai/phantom.git` when `origin` is your fork,
`git remote rename <that-remote> origin` when another remote already
fetches ashlrai/phantom, `git remote set-url origin
https://github.com/ashlrai/phantom.git` when `origin` fetches an unrelated
repo or `git remote add origin https://github.com/ashlrai/phantom.git`
with no remotes), `forkRemote` (whether a configured remote in that checkout pushes to a
GitHub fork of ashlrai/phantom — the local half of the artifact `ghFork`
proves tracker-side, and the remote `git push fork` names — `ok`,
`missing` or `unknown`, emitted only beside a present checkout whose
`gitRepo` reads `ok` since every other state has no repository git will
operate in; `missing` names the doc's `git remote add fork
https://github.com/<you>/phantom.git` fix in text), `pushAuth` (whether
git can authenticate a push to that fork remote — the access proof
`forkRemote`'s url shape cannot give, since `git push fork` dies on
"could not read Username" for an https remote with no credential or
"Permission denied (publickey)" for an ssh remote with no authorized
key — `ok`, `missing` or `unknown`, emitted only beside a `forkRemote`
`ok` since every other state has no fork push target to authenticate;
`ok` is the transport's own check answering — `git credential fill`
returning a stored github.com password for https, a bounded BatchMode
`ssh -T git@github.com` reporting a successful authentication for ssh —
and `missing` names both documented fixes in text: `gh auth setup-git`
for https, an ssh-agent or deploy key for ssh), `originSync` (whether
the checkout's `origin/master` tracking ref matches the master head
`git ls-remote origin refs/heads/master` advertises — the freshness
every remote verdict can pass stale, since `verify-changed.mjs`'s
merge-base diff, its authority-drift "current master" rerun and the
"rebase onto `origin/master`" advice in steps 4 and 7 all read that one
local ref — `current`, `stale` or `unknown`, emitted only beside a
present checkout whose `gitRepo` reads `ok`; `stale` covers an absent
tracking ref — a clone that never fetched master — and a mismatch alike
and names the `git fetch origin` fix in text) and `disk` (free space on the home
filesystem — `{freeBytes, verdict}` where `verdict` is `ok` at or above
the 20 GB floor the node pool holds jobs under, `low` below it and
`unknown` when the measurement could not run; every other probe can pass
on a nearly-full disk that still dead-ends at `npm ci` or a clone, so
`low` names the free-space fix in text), `memory` (the platform
memory-headroom verdict — `{freePercent, pressureLevel, verdict}`
projected through the node pool's own `assessHostHeadroom` floor, the
same admission `phm node capacity` pays, so `ok` at pressure level 1,
`pressure` at the held levels 2 and 4 and `unknown` when telemetry
cannot be read; every other probe can pass on a thrashing machine that
still dead-ends at `npm ci`, a test run or `verify-changed.mjs`, so
`pressure` names the close-apps fix in text), `capacity` (the compute
offer — `{slots, ramBytes, held}` from the node pool's own
`assessNodeCapacity` admission read over this machine's RAM and the same
memory and disk readings the verdicts above already pay for, so the field
costs no third probe; `held` is `null` when the machine can offer slots —
the count a `phm node join` starts from — and one of the admission hold
codes (`memory-pressure`, `disk-unmeasured`, `cpu-pressure`,
`host-slots-exhausted`, ...) when it cannot, the pre-lease offer
`phm node measure` refines with live host-slot leases; advisory like
`gitVersion` — offering compute is optional, so it never enters
`nextStep`/`blockers` and text mode prints the same offer or hold as a
clause), `nextStep` (the single
highest-priority missing prerequisite the same verdicts imply, in the
order the fork pull-request path hits them — a fix string, or `null`
when no reported verdict names a blocker and text mode stays silent;
`unknown` verdicts never produce one, since a check that could not run
is not a defect to fix) and `blockers` (the full ordered list behind
`nextStep` — every reported verdict that blocks the documented path, in
the same priority order, each as `{verdict, fix}` where `verdict` names
the readiness field that produced it, so an agent fixes the whole
prerequisite set in one pass and re-checks once instead of discovering
each blocker only after re-running status; an empty array when nothing
blocks, the same "no blocker" `nextStep`'s `null` reads; text mode
prints the same verdict order as a `Blocking, in fix order:` clause
when more than one verdict blocks — a single blocker needs no list
since `Next:` already names it). The plan's JSON output also
includes `workDiscovery`, `readiness`, `nodeJoin` and `guide`/`guideUrl` —
the same runnable pointers the verb answers below enumerate.
Every verb's `--json` answer carries `plan` (the command that prints this
plan), `workDiscovery` (`phm fleet supply --contributor
--json`, the read-only command that lists the pickable starter work),
`readiness` (`phm node contributor status --json`, the read-only command that
reports this machine's contributor-readiness verdicts and `nextStep` — the
"can this machine contribute" check that runs today while every verb stays
not-deployed), `nodeJoin` (`phm node join --owner <scope> --watch`, the
works-today compute enrollment — this machine joins the standalone node
registry it creates itself and keeps the session live; single-host,
credentials never pooled, the team pool staying by invitation) and
`guide`/`guideUrl` (this document's repo-relative path and its fetchable URL
on the default branch — the same `guide`/`guideUrl` pairing `phm node join`'s
reply and the supply report carry), so a
scripted first run lands on the work, the readiness check, the compute join
and the
walkthrough, not only the
enrollment contract. The
plan
names its repository (`repo`/`repoUrl`, with a Repository line in text)
and every `today` path and the enrollment spec carry their fetchable
`url`/`specUrl` on the default branch, so an agent on a machine with no
clone resolves them directly. The
[node router guide](https://github.com/ashlrai/phantom/blob/master/docs/NODE-ROUTER.md)
has the contract.
