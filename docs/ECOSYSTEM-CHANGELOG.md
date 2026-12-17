# Ecosystem changelog

`phm ecosystem changelog` renders one cross-repository changelog for the seven
Ashlr.AI roster repositories (`ashlrai/phantom`, `phantom-secrets`, `locus`,
`lexicon`, `ashlr-md`, `ashlr-stack`, `ashlr-plugin`, in strategic tier order).

Evidence sources per repository, all read-only:

- the local `CHANGELOG.md` found under the sibling checkout directory,
- published GitHub releases (drafts excluded),
- merged pull requests (closed-unmerged excluded).

Cross-repo pull request links (`owner/repo#123` and
`https://github.com/owner/repo/pull/123` in titles and bodies, plus curated
pairs in `src/core/ecosystem/changelog-links.ts`) are resolved symmetrically
and surfaced as `cross-repo` annotations.

## Outputs

| Artifact | Form |
| --- | --- |
| `ECOSYSTEM_CHANGELOG.md` | llms-style Markdown: header totals, a fixed "Last 14 days" summary, pending (undated) release notes, then per-repository listings. |
| `docs/ecosystem-changelog.json` | The `ecosystem-changelog.v1` document, registered in [schemas/registry.json](../schemas/registry.json); validates against [schemas/ecosystem-changelog.v1.schema.json](../schemas/ecosystem-changelog.v1.schema.json). |
| stdout | Markdown by default, the same JSON document with `--json`. |

`window.since` records the `--since` cutoff applied to dated changes; undated
changelog sections always pass the filter. `recent14d` summarizes the last 14
days of dated activity inside the emitted document, so every count is
derivable from `repositories[].changes`. `complete` is true only
when every source of every repository collected completely; degraded sources
stay visible under `sources` with fixed reason codes, and the command exits 1.

## Usage

```sh
phm ecosystem changelog                          # Markdown to stdout
phm ecosystem changelog --since 7d --json        # windowed JSON document
phm ecosystem changelog --since 14d --as-of 2026-10-28T12:00:00Z
phm ecosystem changelog --write                  # write both artifacts
phm ecosystem changelog --root ~/Projects/ashlrai --max-pages 40 --write
```

- `--root <dir>` names the directory holding the sibling checkouts; it
  defaults to the parent of the current repository, matching
  `phm ecosystem doctor`.
- `--since` accepts `<N>d`, `<N>h`, or an ISO date/datetime.
- `--as-of` pins the anchor instant for `--since` and `generatedAt` (default:
  now) so runs can be reproduced exactly.
- `--max-pages` bounds GitHub pagination per source and repository (1-100,
  default 10); an exhausted bound is reported as `truncated (page-limit)`, not
  hidden.
- `--write` writes `ECOSYSTEM_CHANGELOG.md` and
  `docs/ecosystem-changelog.json` into the nearest repository root and reports
  the paths on stderr.

## Refreshing the checked-in artifacts

The committed artifacts are regenerated snapshots, not hand-maintained files.
From a checkout where `gh` is installed and authenticated for the public API:

```sh
phm ecosystem changelog --root /path/to/ashlrai --max-pages 40 --write
```

GitHub reads go through `gh api --hostname github.com --method GET` only;
no token is created, printed or persisted by the command. Repositories that
are private, renamed, or unverifiable contribute no content.

## Offline generator

Run from the Phantom checkout with Node 22.15 or newer:

```sh
node scripts/generate-ecosystem-changelog.mjs /path/to/repos
```

The input root must contain all seven sibling directories, each with a
`CHANGELOG.md`: phantom; phantom-secrets and locus; ashlr-md, ashlr-stack,
lexicon and ashlr-plugin. These are rendered as tiers 1, 2 and 3 in that exact
order. All release sections are included in source order, including Unreleased.
Each input must have a level-two release heading and release content. Introductory
text is omitted; fenced code is preserved. Em dashes become ASCII hyphens.

The default output is `ECOSYSTEM_CHANGELOG.md` in the current directory. An
optional second argument selects a different output file. Generation reads all
inputs and validates them before writing. It makes no network requests, reads no
credentials, and does not publish or tag anything. It rejects an output path that resolves to an input changelog.

Bare `#123` references become PR links in the current repo. `locus#123` and
`ashlrai/locus#123` become links in that repo. Existing Markdown links, URLs and
inline or fenced code remain intact. Bare numbers are treated as PR references;
use an explicit Markdown issue link for issues. An entry receives `[cross-repo]`
when it references another of the seven repos using a qualified number or GitHub
URL. Authors may also mark coordinated changes explicitly with `[cross-repo]`.
This flag records a changelog statement, not dependency analysis or approval.

The representative fixtures are offline examples, not live release claims:

```sh
node scripts/generate-ecosystem-changelog.mjs test/fixtures/ecosystem-changelog /tmp/ECOSYSTEM_CHANGELOG.md
HOME=$(mktemp -d) npm run test:ci -- test/ecosystem-changelog-generator.test.ts
```

The checked-in expected fixture establishes byte-for-byte formatting, ordering,
PR and repo links. No timestamp, filesystem ordering or Git metadata enters output.
