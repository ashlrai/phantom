# Community feedback loop

Tell us where Phantom gets in your way, what already works, or what you want
to build next. Feedback is useful whether you work by hand or use a hosted or
local coding agent.

## Where to send feedback

- [GitHub issue chooser](https://github.com/ashlrai/phantom/issues/new/choose):
  use Bug report for unexpected behavior, Feature request for a concrete
  proposal, and Feedback to share observations about the overall experience.
  Include the outcome you expected, the Phantom version, and a minimal example
  if you have one.
- [GitHub Discussions](https://github.com/ashlrai/phantom/discussions):
  ask questions, share projects, or discuss an idea before turning it into
  an issue.
- [Ashlr Engineering Lab](https://discord.gg/rtBcPuDJxG): talk with the community.
  File a GitHub issue when you want something tracked.
- [Security policy](https://github.com/ashlrai/phantom/blob/master/SECURITY.md):
  report vulnerabilities privately. Do not post secrets, tokens, or private
  logs in public issues, discussions, or chats.

## How feedback gets triaged

Bug reports, feature requests, and feedback start with `needs-triage`.
Search for related reports first. When two reports describe the same problem,
link to the existing issue so examples stay together. If a report is missing
details, use `needs-info` and say what would help. Apply `agent-ready` when
the expected outcome and a verification method are clear; use
`good first issue` when the work is also small and well scoped. An issue
carrying `agent-ready`, `good first issue` or `help wanted` is what
`phm fleet supply --contributor` lists for outside contributors' agents and
`phm fleet supply --lane <lane> --n <N>` suggests for an idle fleet lane —
the bare `phm fleet supply` prints the 24-hour supply report instead. For
the lane's READY-line suggestions the same marks rank rather than annotate:
an issue carrying any of them — assigned, locked, a triage hold or a
not-workable label — still suggests when cleaner supply runs short, but
trails verified-clean and possibly-landed candidates and its line names
the marks to verify first. The `--contributor` list applies the same
demotion: a marked issue still lists when cleaner supply runs short, but
behind verified-clean and possibly-landed items — its marks named on the
item and the flagged set reported under `flagged`.
Labels are independent marks, not a state: an issue can carry `agent-ready`
beside `needs-info` or `needs-triage` while it is being re-triaged or its
ready mark is stale. The `--contributor` list still shows such an issue but
marks it `triageHold` and prints a `triage hold:` line, so the contributor
checks the issue and its latest comments before investing. The same goes for
the tracker's close-out labels — `duplicate`, `invalid`, `question` or
`wontfix`: an issue carrying one beside a supply label may already have been
judged unpickable (or the mark may be stale), so the list marks it
`notWorkable` and prints a `not workable:` line — again, check the issue and
its latest comments before starting. An issue whose conversation the
tracker has locked is marked `locked`: commenting is disabled there, so you
cannot ask questions on it — read the issue and its comments before
starting. The list also marks work that is claimed or may already be done,
whatever the labels say: an issue an open pull request already closes
(`Fixes #N`-style reference) prints an `in flight` line naming the claiming
pull requests and their freshest verified update — a claim touched recently
is live work to check carefully, one untouched for months may be abandoned —
an issue the tracker itself has assigned prints
`assigned on the tracker`, and an issue a merged pull request referenced
without closing it prints `merged PR #N … references this issue` — related
work may already be on master, so verify the issue's acceptance criteria
before starting, or say so on the issue if they are already satisfied. An
issue a pull request referenced but that closed without merging prints
`unmerged PR #N … referenced this issue but closed without merging` — a
prior attempt that landed nothing through that PR, so the work either
arrived another way or was rejected; check master and the closed PR before
assuming untouched supply (the mark never reorders the list). An
issue whose landed-work check could not finish is named under
`mergedRefsUnknown` instead: for those, no `merged PR` line means
unverified, not clean. Each is a prompt to check the issue and its comments
before investing, not a reason to skip it.

When deciding what to work on, consider how many distinct people reported the
problem, whether it blocks installation or use, how broadly it applies, and
the effort to fix it. Treat votes as evidence, not a promise or a priority
override. A ranking formula, generated public roadmap, and Discord-to-issue
automation are proposals, not services you should rely on.

## Help close the loop

Follow the linked issue for updates. If you open a PR that resolves it, use
`Fixes #N` in the PR description. When someone asks where a fix shipped,
link the release that actually contains it, not just the merged PR. For help
contributing with any coding agent, see
[Contribute with an agent](CONTRIBUTE-WITH-AN-AGENT.md).
