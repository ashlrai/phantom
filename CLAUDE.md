# Phantom: Claude Code guide

Phantom (`@ashlr/phantom`) is a TypeScript (Node `>=22.15.0`, ESM) engineering
agent workbench. Its CLI ships as `phm`, with `ashlr` as a compatible alias.

Read first, in this order:
- [AGENTS.md](AGENTS.md): the agent constitution (what agents may do, what is
  reserved for the owner) and its "Working in this repository" section.
- [docs/AGENT-OPERATIONS.md](docs/AGENT-OPERATIONS.md): setup and operation.
- [CONTRIBUTING.md](CONTRIBUTING.md): conventions, tests, contracts.
- [CONSTITUTION.md](CONSTITUTION.md).
- [docs/CONTRIBUTE-WITH-AN-AGENT.md](docs/CONTRIBUTE-WITH-AN-AGENT.md): for
  outside contributors, the path from clone to auto-merge (upstream as
  `origin`, push to your fork, what `Merge Gate` requires).

## Commands

```bash
npm ci                    # install
npm run build             # full build to dist/
npm run dev -- <command>  # run the CLI from source (npx tsx src/cli/index.ts <command> for clean --json stdout)
node scripts/verify-changed.mjs # automated workers: run once, foreground, do not poll
npm run typecheck         # optional full backend + web + desktop tsgo check for humans
npm run typecheck:fast    # single-command tsgo check over the same projects; what gate phase A runs
npm run lint              # optional full ESLint + lane lints for humans
npm run check:docs        # documentation link and anchor check
npx vitest run test/<file>.test.ts   # one backend suite
npm run test:web          # src/web-ui + desktop suites
npm run test:ci           # backend lanes with isolated HOME/ASHLR_HOME
npm run gate              # build, static checks and related tests together
```

Before a PR, automated workers run `node scripts/verify-changed.mjs` once in
the foreground instead of full lint and typecheck; do not poll it. Also run the
documentation check and affected tests. Local checks do not replace Merge Gate,
the one required hosted check; on a pull request it runs the fast gate, and the
full suites run on the scheduled `master` run. Run local lint and documentation
checks; PR checks do not run ESLint or `check:docs`.

## Companion tools

The repo config `.mcp.json` declares `phantom-secrets`, `locus`, `lexicon`,
`stack`, `context7`, `ashlr`. These are companion servers, distinct from the Phantom MCP
gateway started by `phm mcp`. See [the toolchain guide](docs/AGENT-TOOLCHAIN.md)
for limits and approval requirements. Server registration does not prove readiness.

## Rules

- Tests are hermetic: never read, write or assert against the real home
  directory or real model endpoints. Use temp dirs, injected config and
  `test/fixtures/`. `test/setup/home.ts` relocates HOME and ASHLR_HOME, and
  `test/setup/home-isolation-guard.ts` fails any test that writes under the
  real `~/.ashlr`.
- `src/cli/` handlers stay thin (parse argv, delegate) and logic lives in
  `src/core/`. Relative imports end in `.js` (NodeNext).
- Contract first: changing an exported signature means updating `CONTRACT.md`
  or the matching `docs/contracts/CONTRACT-M<N>.md` in the same change.
- Do not add runtime dependencies casually (see CONTRIBUTING.md).
- `test/doc-facts.test.ts` checks every `phm`/`ashlr` command, verb and flag
  shown in README, the ecosystem map and the agent docs against the CLI. When
  you rename or drop one, fix the doc line it names. It also compares companion
  server lists with `.mcp.json`, documented npm scripts with `package.json`,
  and every `node <path>` script the docs name against the checkout
  (`dist/` build output exempt).
- When running the CLI by hand, prefer `--help` with HOME set to a scratch
  directory; many commands act on `~/.ashlr`. On Windows also set
  USERPROFILE to that directory: Node's `homedir()` ignores HOME there, and
  `ASHLR_HOME` alone does not relocate config or the KILL switch. `--help` and `-h` print usage
  without acting and exit 0; a few strict-grammar commands (`phm skills`,
  `phm improve`, `phm signals`, `phm owner-live`) print usage and exit 2
  instead. For parseable output use `--json` where a command
  offers it, and set `NO_COLOR=1` to drop ANSI codes from human output.
