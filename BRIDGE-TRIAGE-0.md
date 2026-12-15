# Bridge worktree triage, batch 0 of 4

GitHub records the auto-publish fix as merged at 2026-12-15 00:18:16 UTC, at commit `98396ea1a87e`. [ashlrai/phantom #13932](https://github.com/ashlrai/phantom/pull/13932)

**Blocker:** This lane received conflicting instructions to publish and to leave all changes uncommitted without publishing. The final no-publish instruction governs the two unpublished candidates. macOS denied access to `~/.ashlr-runs`, which prevented verification of additional fleet roots, the archive location and the armed reaper.

| Outcome | Count |
| --- | ---: |
| Batch 0 worktrees verified under the readable fleet root | 68 |
| Published PRs | 0 |
| Prunable, pending archive and reaper guard | 20 |
| Kept with local changes outside bridge notes | 46 |
| Kept with an unpublished commit | 2 |
| Worktrees pruned | 0 |
| Git bundles created | 0 |

Scanned the direct children of `~/Projects/ashlrai/wt` for a regular `BRIDGE_NOTES.md` or `BRIDGE_NOTES` file with a modification time between 2026-12-13 03:12:44 UTC and 2026-12-15 03:12:44 UTC. Of 285 matching directories, 68 had an absolute path whose SHA-1, interpreted as a hexadecimal integer, was divisible by four. All 68 resolved to Git worktrees. The count covers this readable root. The full fleet-wide count is unknown.

Cleanliness includes staged, unstaged, and non-ignored untracked changes outside the bridge note, following the bridge convention. Every prunable row requires a verified Git bundle in `~/.ashlr-runs/archive/worktrees-20261215/` and the armed reaper’s execution guard before removal. The bridge notes themselves are untracked and need separate preservation before removing a worktree.

| Worktree under `~/Projects/ashlrai/wt` | Repository | Outcome | Evidence or blocker |
| --- | --- | --- | --- |
| `FIXUP-CI-ashlr-md-original-md-0-5-linu-564052` | ashlr-md | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `FIXUP-CI-ashlr-md-publish-verified-rel-180892` | ashlr-md | Prunable | HEAD equals the current default branch tip. |
| `FIXUP-CI-ashlr-plugin-ci-056295` | ashlr-plugin | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `FIXUP-CI-ashlr-plugin-coverage-363256` | ashlr-plugin | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `FIXUP-CI-ashlr-stack-ci-708354` | ashlr-stack | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `FIXUP-CI-locus-ci-574359` | locus | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `FIXUP-CI-phantom-unrelated-pr-recover-657814` | phantom | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-DOT-PHX-4-MAC-BUS-CHECKPOINT-1210R2` | phantom | Prunable | HEAD is an ancestor of the current default branch tip. |
| `RQ-DOT-PHX-4-ONBOARD-NATIVE-FIXTURES-1211` | phantom | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-DOT-PHX-4-WIN-CAMPAIGN-REVIEW-FIXTURE-1211` | phantom | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-DOT-PHX-4-WIN-M23-PENDING-DIAG-1211` | phantom | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-EO-DRAIN-PS-1215` | phantom-secrets | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-FIXUP-CONFORMANCEQ8` | locus | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-LEXICON1A121319Q8` | lexicon | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-LEXICON2A121319Q8` | lexicon | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-LEXICON2A121323Q8` | lexicon | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-LEXICON3A121319Q8` | lexicon | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-LEXICON3A121323Q8` | lexicon | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-LEXICON5A121320Q8` | lexicon | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-LEXICON6A121320Q8` | lexicon | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-LEXICON6A121323Q8` | lexicon | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-LOCUS5A121023Q8` | locus | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-LOCUS5A121320Q8` | locus | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-MD3A121320Q8` | ashlr-md | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-MD4A121320Q8` | ashlr-md | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-MD6A121023Q8` | ashlr-md | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-MD6A121319Q8` | ashlr-md | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-MD6A121320Q8` | ashlr-md | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-MR-CONFLICT-DRIVERS-ashlr-md` | ashlr-md | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-MR-CONFLICT-DRIVERS-phantom-secrets` | phantom-secrets | Kept | Blocker: one unpublished commit with a real diff. No matching fork branch or open PR. Final job rules prohibit publication. |
| `RQ-PHX-RW2-9019-CL` | phantom | Prunable | HEAD is an ancestor of the current default branch tip. |
| `RQ-PHX-RW2-9034-CP` | phantom | Prunable | HEAD is an ancestor of the current default branch tip. |
| `RQ-PHX-RW2-9531-ZA` | phantom | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-PHX-RW2-9816-CP` | phantom | Prunable | HEAD is an ancestor of the current default branch tip. |
| `RQ-PHX-RW2-9972-DV` | phantom | Prunable | HEAD is an ancestor of the current default branch tip. |
| `RQ-PHX-RW3-13008-CL` | phantom | Prunable | HEAD is an ancestor of the current default branch tip. |
| `RQ-PHX-RW3-13218-CL` | phantom | Prunable | HEAD is an ancestor of the current default branch tip. |
| `RQ-PHX-RW3-13265-CL` | phantom | Prunable | HEAD is an ancestor of the current default branch tip. |
| `RQ-PHX-RW3-13287-CP` | phantom | Prunable | HEAD is an ancestor of the current default branch tip. |
| `RQ-PHX-RW3-13353-CL` | phantom | Prunable | HEAD is an ancestor of the current default branch tip. |
| `RQ-PHX-RW3-13435-ZA` | phantom | Prunable | HEAD is an ancestor of the current default branch tip. |
| `RQ-PHX-RW3-13489-ZA` | phantom | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-PHX-RW3-13547-CP` | phantom | Prunable | HEAD is an ancestor of the current default branch tip. |
| `RQ-PHX-RW3-13618-AG` | phantom | Prunable | HEAD is an ancestor of the current default branch tip. |
| `RQ-PHX-RW3-13677-CP` | phantom | Prunable | HEAD is an ancestor of the current default branch tip. |
| `RQ-PHX-RW3-13714-DV` | phantom | Prunable | HEAD is an ancestor of the current default branch tip. |
| `RQ-PLUGIN1A121023Q8` | ashlr-plugin | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-PLUGIN22A112207Q8` | ashlr-plugin | Prunable | HEAD is an ancestor of the current default branch tip. |
| `RQ-PLUGIN3A121323Q8` | ashlr-plugin | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-PLUGIN5A121023Q8` | ashlr-plugin | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-PLUGIN5A121320Q8` | ashlr-plugin | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-PLUGIN5A121323Q8` | ashlr-plugin | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-PLUGIN6A121023Q8` | ashlr-plugin | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-PLUGIN6A121319Q8` | ashlr-plugin | Prunable | HEAD is an ancestor of the current default branch tip. |
| `RQ-PLUGIN6A121323Q8` | ashlr-plugin | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-PS3A121320Q8` | phantom-secrets | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-PS5A121320Q8` | phantom-secrets | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-PS6A121320Q8` | phantom-secrets | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-STACK3A121319Q8` | ashlr-stack | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-STACK3A121320Q8` | ashlr-stack | Prunable | HEAD is an ancestor of the current default branch tip. |
| `RQ-STACK4A121319Q8` | ashlr-stack | Prunable | HEAD is an ancestor of the current default branch tip. |
| `RQ-STACK5A121023Q8` | ashlr-stack | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-STACK5A121323Q8` | ashlr-stack | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-STACK6A121320Q8` | ashlr-stack | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-UPKEEP-DOCS-ashlr-md-20261213` | ashlr-md | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-UPKEEP-DOCS-ashlr-plugin-20261213` | ashlr-plugin | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-UPKEEP-DOCS-lexicon-20261214` | lexicon | Kept | Local changes outside bridge notes. HEAD is on the default branch’s history. |
| `RQ-V4-DEAD-DEPS-1` | phantom-secrets | Kept | Blocker: one unpublished commit with a real diff. No matching fork branch or open PR. Final job rules prohibit publication. |

## Git evidence

Verified the current default-branch tips through the public GitHub API. Compared each HEAD against its repository’s verified tip using `git merge-base`, `git rev-list --count`, and `git diff --quiet`. For the eight worktrees where a shallow local clone blocked the comparison, fetched public history into temporary bare repositories and repeated the comparisons using local objects as alternates. The fetched tips matched the GitHub API tips.

- `phantom/master` at `98396ea1a87e`
- `ashlr-md/main` at `09d3f07b2829`
- `ashlr-plugin/main` at `eff31208dc99`
- `ashlr-stack/main` at `906761198c52`
- `lexicon/main` at `b90386144a47`
- `locus/main` at `157e59857371`
- `phantom-secrets/main` at `f700ede79937`

Checked all open PRs for these seven repositories for a matching job ID, head ref, or SHA. For the two unpublished commits, also checked the publishing fork’s 253 advertised branch heads and the 100 most recently updated closed PRs in `ashlrai/phantom-secrets`. Those checks found zero matches.
