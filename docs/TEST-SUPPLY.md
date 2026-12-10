# Test supply corpus

The offline restock source for regression tests. `phm fleet test-restock`
reads `- <repo> | <test-file> | <case title> | <evidence>` bullets and, through
the DRIVER-3 seam (`src/core/driver/test-supply.ts` `generateTestSupply`
wrapped by `restockTestQueue`), mints bounded `RQ-TESTSUPPLY-<digest>` P1
queue lines — batches of 4-8 missing cases for one `.test.*` file.

Every entry must name its evidence after the third `|`: a review finding, a
coverage gap a reviewer verified, a CI flake record, a named doc section —
never an invented title. Entries without all four fields are malformed and
counted, never queued. Repo is the last path segment (`ashlrai/phantom` and
`phantom` are one repo); file is repo-relative and must end in `.test.` plus
a JS/TS extension; titles cannot contain `|` and are capped at 120 characters
by the seam. A file needs at least four declared novel cases before a batch
mints, and at most eight ride one line. The corpus starts empty: entries
are added only when a reviewer or agent can name the evidence for each
missing case.

## Entries

Declared cases go here as `- ` bullets, one per line, outside code fences
(format examples inside fences are ignored). The section starts empty.

## Restock contract

`restockTestQueue(input)` in `src/core/driver/restock.ts` is the DRIVER-3
integration seam: pass candidates (`{repo, file, title}` triples), the
repository's existing cases, files targeted by other active jobs, and a
fresh full-queue snapshot; it returns the appended queue for the caller to
persist under the queue lock. DRIVER-3 is absent in this checkout; this
module does not install a timer or dispatch jobs.

`phm fleet test-restock` is the in-repo consumer until the driver's restock
tick exists:

```sh
phm fleet test-restock --candidates docs/TEST-SUPPLY.md --json
phm fleet test-restock --candidates docs/TEST-SUPPLY.md --repo-root ~/Projects/ashlrai/phantom --apply
```

Dry-run is the default: it reads the corpus, scans the checkout for cases
already present in the candidate files (only files whose repo matches the
checkout's label — `--repo` overrides the label, default the
`package.json` name's last segment), plans against the queue and writes
nothing. `--apply` re-reads the queue under the shared
`<queue>.research-digest.lock`, re-plans against the fresh snapshot so the
id dedup stays exact, stamps each row with `enq=`, and appends atomically.
`--queue` defaults to `<runsDir>/queue/router-queue.md` (`$ASHLR_RUNS_DIR`
when absolute, else `~/.ashlr-runs`). Like the digest gate it installs no
timer and dispatches nothing: run it deliberately on a cadence, or leave
the tick to DRIVER-3. Minted rows are P1 dispatch work, so unattended
queueing is an owner decision — surface it rather than spending silently.

The existing-case scan is deliberately narrow: it reads only the test files
the corpus names, extracts `it(`/`test(`/`fit(`/`xit(` title literals
(direct calls and the `.each`/`.skipIf`/`.runIf`/`.repeat` collector form),
and is best-effort — a title it cannot see only weakens dedup, and the
queue's own `RQ-TESTSUPPLY-` id check is the hard guarantee against
re-queueing an identical batch. There is no honest source for per-file
claims outside the queue, so the consumer passes an empty `activeFiles`;
the seam's own READY/CLAIMED/RUNNING queue scan still blocks files the
queue already targets.
