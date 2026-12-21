# Start here: your first verified change

Phantom Workbench by Ashlr helps you coordinate coding agents and review their work. This sample is the
smallest version of that loop. It has one failing test. Your job is to fix it with the coding agent you
already use, then leave evidence that another person can check.

You need Node 18 or later and Git. You do not need Phantom, an account or any API key.

## 1. See the failure

```bash
git clone --depth 1 --filter=blob:none --sparse https://github.com/ashlrai/phantom.git
cd phantom
git sparse-checkout set examples/first-verified-change
cd examples/first-verified-change
npm test
```

The flags download only this sample folder — a few megabytes instead of the full repository history.
They need Git 2.25 or newer. On older Git, `git clone https://github.com/ashlrai/phantom.git` works the
same way, it just downloads more.

Two of the three tests fail. `slugify("  Ship it  ")` returns `--ship-it--`, but the test expects `ship-it`.

## 2. Ask your agent for the fix

Open this folder in your agent (Claude Code, Codex, Cursor, Copilot or any other) and give it this task:

> Make `npm test` pass in this folder. Change only `src/slugify.js`. Do not edit the tests.

## 3. Check the work

```bash
npm run verify
```

The check confirms three things:

- The test file is unchanged. An agent that edits the test to match the bug fails here.
- All tests pass.
- The change to `src/` is recorded as a diff.

On success, it writes `EVIDENCE.md` with the test result and the diff. Read the diff yourself before you
trust it: a passing test is evidence, not proof.

## 4. Share what happened

Post `EVIDENCE.md` on [Ashlr Engineering Lab](https://discord.gg/rtBcPuDJxG) Discord. Tell us where you got stuck,
even if you finished. Failed runs help us as much as wins. If you found a bug in the sample or these steps,
[open a GitHub issue](https://github.com/ashlrai/phantom/issues/new).

This clone holds only the sample folder. To contribute code to Phantom itself, clone the repository
normally and follow [Contribute with an agent](../../docs/CONTRIBUTE-WITH-AN-AGENT.md) — fork, one
focused branch, pull request through Merge Gate. `phm fleet supply --contributor` lists the open
starter issues you can pick up, read-only, and marks work an open pull request already claims.
To run the same task through Phantom to coordinate or review it in one place, the
[quickstart](../../docs/QUICKSTART.md) has the full setup.

## Notes for maintainers

- The failing test is intentional. `test/first-verified-change-sample.test.ts` checks that the sample stays
  broken and that the fix passes `npm run verify`.
- If you change `test/slugify.test.js`, update `TEST_SHA256` in `scripts/check-evidence.mjs`.
- `EVIDENCE.md` is ignored by Git, so a contributor's evidence does not get committed by mistake.
- The documented clone is shallow and sparse (`--depth 1 --filter=blob:none --sparse` plus
  `git sparse-checkout set`). `check-evidence.mjs` still finds a merge-base — in a depth-1 clone it
  resolves to the single commit, so the recorded diff is exactly the contributor's change. Do not
  "fix" that fallback; it is what makes the partial clone work.
- `git diff` never lists untracked files, so `check-evidence.mjs` runs `git add -N` on the
  untracked `src/` paths before diffing (gitignore still applies) and `git reset`s them right
  after — a fix that adds a helper module records its new-file hunks without leaving index
  entries behind.
