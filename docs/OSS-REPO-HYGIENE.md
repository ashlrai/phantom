# Public repository hygiene

`scripts/oss-repo-hygiene.mjs` reviews every public repository of a GitHub
organisation in one pass: which branches are finished, which tags deserve a
second look and what a newcomer or an agent would miss at the front door. It is
a maintainer tool run from this source checkout; it is not part of the `phm` CLI.

## Read-only plan

```sh
node scripts/oss-repo-hygiene.mjs plan --cache /tmp/oss-hygiene --out plan.json --md plan.md
```

`plan` reads public git refs through treeless bare clones and the GitHub REST
API. It needs no token; with `GH_TOKEN` or `GITHUB_TOKEN` set it uses that
token's quota instead of the anonymous one. API responses are cached under
`--cache`, so a run that stops on the rate limit resumes when rerun with the
same directory. Use a fresh cache directory to reread API data. `--org <name>` selects
another organisation (default `ashlrai`) and `--repo <name>`, repeatable, limits
the run.

### Branch rules

The report lists candidate branch heads for review. Keep rules are checked first, in this order:

| Verdict | Reason | Meaning |
| --- | --- | --- |
| keep | `default` | The default branch. |
| keep | `protected` | A branch protection rule covers it. |
| keep | `reserved` | `release`, `releases`, `release/*`, `releases/*`, or `gh-pages`. |
| keep | `open-pr` | It is the head of an open pull request. |
| keep | `open-pr-base` | An open pull request targets it; deleting it would close that pull request. |
| review | `merged` | Every commit is on the default branch. |
| review | `pr-merged` | Its exact head is the head of a merged pull request (squash and rebase merges). |
| keep | `recent-unmerged` | Unmerged, and the head commit is 14 days old or newer. |
| review | `pr-closed` | Its exact head is the head of a closed pull request and the head commit is older than 14 days. |
| keep | `stale-no-pr` | Unmerged, older than 14 days and held by no pull request. Left for its owner. |

For `pr-merged` and `pr-closed` candidates, the head is also reachable at
`refs/pull/<n>/head`. A branch that received commits after its pull request
closed no longer matches that pull request and is kept. Archived repositories
are skipped because they are read-only, and forks are skipped because their
extra branches mirror the upstream.

### Tags

The plan flags tags that point to Git objects other than commits and
pre-release version tags (`-rc`, `-alpha`, `-beta` and similar) without a
GitHub Release. It excludes `archive/*` restore points.

### Front door

For each repository the plan names what is missing: description, topics, a
README whose top section (everything before the third `##` heading) carries a
one-command install, a docs link and a pointer for agents, `CONTRIBUTING.md`,
`AGENTS.md`, issue templates, a pull request template and the
`good first issue` label. A community file that the organisation's `.github`
repository supplies as a default is marked as such.
