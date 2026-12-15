# Public repository hygiene

`scripts/oss-repo-hygiene.mjs` reviews every public repository of a GitHub
organisation in one pass: which branches are finished, which tags deserve a
second look and what a newcomer or an agent would miss at the front door. It is
a maintainer tool run from this source checkout; it is not part of the `phm` CLI.

## Plan (read-only)

```sh
node scripts/oss-repo-hygiene.mjs plan --cache /tmp/oss-hygiene --out plan.json --md plan.md
```

`plan` reads public git refs through treeless bare clones and the GitHub REST
API. It needs no token; with `GH_TOKEN` or `GITHUB_TOKEN` set it uses that
token's quota instead of the anonymous one. API responses are cached under
`--cache`, so a run that stops on the rate limit resumes when rerun with the
same directory. Delete the directory to read fresh data. `--org <name>` selects
another organisation (default `ashlrai`) and `--repo <name>`, repeatable, limits
the run.

### Branch rules

Keep rules are checked first, in this order:

| Verdict | Reason | Meaning |
| --- | --- | --- |
| keep | `default` | The default branch. |
| keep | `protected` | A branch protection rule covers it. |
| keep | `reserved` | `release/*` or `gh-pages`. |
| keep | `open-pr` | It is the head of an open pull request. |
| keep | `open-pr-base` | An open pull request targets it; deleting it would close that pull request. |
| delete | `merged` | Every commit is on the default branch. |
| delete | `pr-merged` | Its exact head is the head of a merged pull request (squash and rebase merges). |
| keep | `recent-unmerged` | Unmerged, and the head commit is 14 days old or newer. |
| delete | `pr-closed` | Its exact head is the head of a closed pull request and the head commit is older than 14 days. |
| keep | `stale-no-pr` | Unmerged, older than 14 days and held by no pull request. Left for its owner. |

A branch deleted as `pr-merged` or `pr-closed` stays reachable at
`refs/pull/<n>/head`. A branch that received commits after its pull request
closed no longer matches that pull request and is kept. Archived repositories
are skipped because they are read-only, and forks are skipped because their
extra branches mirror the upstream.

### Tags

The tool never deletes a tag. The plan lists, for an owner to review, tags that
do not point at a commit and pre-release version tags (`-rc`, `-alpha`, `-beta`
and similar) that have no GitHub Release. Before removing one by hand, confirm
that no npm version, Homebrew formula or install script refers to it.
`archive/*` tags are restore points left by earlier branch cleanups and are
never listed.

### Front door

For each repository the plan names what is missing: description, topics, a
README whose top section (everything before the third `##` heading) carries a
one-command install, a docs link and a pointer for agents, `CONTRIBUTING.md`,
`AGENTS.md`, issue templates, a pull request template and the
`good first issue` label. A community file that the organisation's `.github`
repository supplies as a default is marked as such.

## Apply (deletes branches)

```sh
GH_TOKEN=... node scripts/oss-repo-hygiene.mjs apply --plan plan.json --ledger deleted.tsv
```

`apply` needs a token that may delete refs and refuses a plan older than 24
hours. It deletes only the branches the plan marks `delete`, one at a time.
Before each deletion it reads the branch again and skips it when the head moved
or the branch became the head or base of an open pull request. It never force
pushes and never rewrites history. Each deletion is appended to the ledger
(time, repository, branch, head SHA, reason) before the request is sent.

Restore a branch from its ledger row:

```sh
git push origin <sha>:refs/heads/<branch>
```

If the commit is no longer in your clone, fetch it first with
`git fetch origin <sha>` or `git fetch origin refs/pull/<n>/head`.
