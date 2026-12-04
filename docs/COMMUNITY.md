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
- [The Dev Shack](https://discord.gg/jBQrSU6XeD): talk with the community.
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
the bare `phm fleet supply` prints the 24-hour supply report instead.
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
starting.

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
