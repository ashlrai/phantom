# Router catalog refresh

## Model defaults by task tier

These defaults use the exact IDs in [the verified registry](model-registry.json).
The Gemini API and Antigravity CLI have different model identifiers; a verified
API ID is not evidence that the Gemini CLI accepts it.

| Surface | Frontier | Work | Mid | Fast |
| --- | --- | --- | --- | --- |
| Codex | `gpt-6.2-astra` | `gpt-6.2-sol` | `gpt-6.2-sol` | `gpt-6-luna` |
| Claude coding | `claude-opus-5-5` | `claude-opus-5-5` | `claude-sonnet-5-5` | `claude-haiku-5-5` |
| Gemini API | `gemini-4-carbon` | `gemini-4-neon` | `gemini-4-hydrogen` | `gemini-3.5-flash-lite` |
| Antigravity launcher candidate | `gemini-4-carbon-high` | `gemini-4-neon-xhigh` | `gemini-4-hydrogen-high` | `gemini-4-hydrogen-medium` |

`claude-fable-5-2` is an explicit subscription planning and orchestration
option, subject to its existing role and quota gates. It is not a coding
default. The Gemini API's untiered path still defaults to Neon.
The Mac Gemini CLI lane keeps its existing fallback: the [official Gemini CLI README](https://github.com/google-gemini/gemini-cli/) says Pro/Ultra moved to Antigravity CLI and Gemini CLI is “Not optimized for Gemini 4+.”
The Mac launcher candidate requires Security review and re-pin before install.

Devin's existing defaults are unchanged. `swe-2-1` and `swe-2-1-lightning`
are unverified fallback-catalog entries: their exact IDs are only in the
[secondary model listing](https://providers.dev/providers/devin/).
Devin Fusion is documented as a picker feature, not as a headless model ID.
Cursor Composer 2.5's exact CLI ID and GLM-5.4's API ID are unverified.

`phm router catalog refresh --json` discovers models and writes a report and
unified patch under `~/.ashlr/router/catalog/`. This is a dry run by default.
Use `--out-dir DIR` to choose another artifact directory. `--apply` updates only
the generated `src/core/run/model-catalog-data.ts` in the installed package;
it does not update any routing logic or other source files.

Sources are Claude and Codex help, Devin's model listing, Cursor Agent's model
listing, Grok's model listing, Antigravity's `agy models`, and Ollama's loopback
tags endpoint. The Antigravity probe does not inherit metered API credentials
and reflects only the IDs the CLI lists, not API or desktop availability.
Missing CLIs,
timeouts, nonzero exits, empty/unparseable responses and HTTP errors are unknown,
not evidence that a model disappeared. `--include-seats` also uses the existing
account-bound gateway discovery without introducing credentials.

The hand-maintained pattern table is first-match-wins. Only lite and normal can
be assigned automatically. Ultra, fusion and invalid tiers are rejected and
reported; those discoveries remain unassigned. Unassigned models are stored
separately, return null from modelModeTier, and route nowhere. Existing tiers
never change during refresh.

When all owning sources succeed but omit a catalog model, its first missed
timestamp is retained as unseen-since. Unknown owning sources (or no owning
pattern) do not create unseen marks. Reappearing models clear their marks.
A refresh reports deprecation after 30 days and proposes removal after 90 days
only when all owning sources succeed and still omit the model in that refresh.
When ownership or source availability is unknown, the historical unseen mark
is preserved and both recommendations are withheld, so a later confirmed miss
still uses the first recorded timestamp. Refresh never removes models, including
with `--apply`.

`phm router catalog schedule --hour 3` prints weekly Monday launchd or systemd
user units. Add `--install` to install them as a regular user with a built CLI.

`phm router catalog status [--json]` reads the applied catalog state back:
tier counts, the unassigned models that route nowhere, and each unseen mark
with its age, the mode tier routing assigns it today, and the instants it
crosses the 30-day deprecation and 90-day proposed-removal horizons. It also
reports catalog consistency issues (an unseen mark on a model no longer in
the catalog, a model both tiered and unassigned, or a duplicated unassigned
entry). It is read-only and writes nothing.

For official provider documentation (rather than installed CLI discovery),
`phm models radar --fetch --propose --json` reports fresh model candidates,
retirements, renames and configured lane retirements, and files each finding
class as a pending inbox note with its evidence and unapplied registry patch
where one applies. `phm models radar schedule` previews the daily job; it runs only
after explicit installation. See [official-source model radar](RADAR.md#official-source-model-radar).
The scheduled command is `phm router catalog refresh --json`: it only writes
report and patch artifacts, never applies catalog changes. Installation does
not run discovery immediately.

## Resident lane auto

Set a per-lane model to `auto` in the resident daemon's isolated
`$ASHLR_RUNS_DIR/models.json`, for example `{"codex.work":"auto"}`. The
lookup order is lane+tier, lane, family+tier, family. An explicit pin still
takes precedence if it matches first. This setting is separate from gateway
`auto`, which selects a seat, and does not enable new seats or spending.

The resident daemon resolves the model before reserving a slot. It uses
the lane's provider, registry/catalog evidence, the seat's native model
list when available, and current subscription-only or local admission.
Deprecated, retired, historical and explicit-only entries are excluded.
Without native model-list evidence, only the existing tier default is
considered. Local execution is limited to its bound runtime default;
Devin's separate native admission is unchanged and its CLI auto is held.
If the default cannot be admitted and no ranked candidate qualifies,
the lane is held rather than switching providers or using metered capacity.

Ranking requires five resolved jobs per model in the same lane, tier and
recorded work class. Without a class recorded for the exact job, the
daemon uses the default instead of guessing a class. Ranking uses held
merges (reverts do not count). First-pass CI breaks a held-merge tie only
when every tied model has a recorded CI verdict for every resolved job in
its sample (incomplete CI coverage reports a null CI rate). Lower observed
USD per held merge breaks the remaining ties when all those costs are known.
If a tie remains, the tier default wins when eligible, followed by model ID order.
Unknown evidence stays unknown. The resident dispatch journal
(`~/.ashlr/fleet/runtime/runs.jsonl`) records an `autoModel` receipt with
the candidates, scores, sample counts, and `scored`, `threshold-fallback`,
or `held` reason. `phm route explain --json` folds those receipts into its
`lane_auto` field — a bounded `route.lane-auto-decisions.v1` digest of the
journal's current and rotated-predecessor tails — so the scorer's own
verdict stream is visible beside the other routing evidence.

Do not enable this in the Mac dispatcher's runs directory until Security
reviews and re-pins the launcher candidate. The re-pinned launcher uses
its existing lane/tier defaults, not the resident scorer, and holds
lanes with no non-metered concrete fallback. `phm models check` warns
when `auto` is present beside an installed Mac dispatcher.
