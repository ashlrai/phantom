# Pool balances

`phm usage pools` reads every router pool and atomically writes
`pools-balance.v1` for the shared-pool router. The wire format is the
contract in [pull request 12542](https://github.com/ashlrai/phantom/pull/12542),
file `contrib/mac/POOLS-BALANCE.md` on that branch. This command does not
change dispatchd, slots, or memguard, and it does not spend.

## File

Default path: `~/.ashlr-runs/state/pools-balance.json` (the state directory,
next to `resource-pool.json`). `ASHLR_RUNS_DIR` moves the runs root.
`ASHLR_POOLS_BALANCE` overrides the file path. The same override is what
`pool_balance.py` reads.

`generated_at` is when this command wrote the file. Each row's `read_at` is
when that pool was measured. Every row includes `expires_at` (ISO-8601 with a
numeric offset, or null when the pool has no known end). The router stops a
pool at `expires_at`. The router also treats a file or a row older than 900
seconds as stale, so the reading has to be rewritten at least that often.

## Handoff from the interim writer

Core's interim writer fills the two promo rows until this reader takes the
file. The first write creates `~/.ashlr-runs/state/pools-balance.reader-owns`
and only then writes `pools-balance.json`. The interim writer exits within 5
minutes of seeing that marker. After that, this command is the writer. The
marker is not deleted. `ASHLR_RUNS_DIR` moves the state directory the marker
lives in.

```text
phm usage pools --json
phm usage pools --runs-dir /absolute/runs --json
```

## Schedule

`contrib/mac/com.ashlr.pools-balance.plist.in` is a launchd template.
`StartInterval` is 900 seconds and `RunAtLoad` is true. Render `__NODE__`,
`__PHM_CLI__`, `__HOME__` and `__PATH__`, then install it as a user agent.
The template does not contain credential values. Put keychain items in the
login keychain, or export the env var names below into the agent environment.

## Rows

| pool | router lane | what is read |
| --- | --- | --- |
| `anthropic-org-promo` | `claude-api` | Anthropic Admin analytics cost report. Promo kind. |
| `openai-org-promo` | `codex-api` | OpenAI organization Costs and spend limit. Promo kind. |
| `claude` | `claude` | Claude CLI `rate_limit_event` store under `~/.ashlr/fabric`. |
| `codex-personal` | `codex-personal` | Codex app-server `account/rateLimits/read` on `PHANTOM_SENSOR_CODEX_PERSONAL_HOME`. |
| `devin` | `devin` | Devin organization consumption API through the existing usage worker. |
| `gemini` | `gemini` | No sanctioned non-interactive reader. |
| `zai` | `zai` | Local `queue/resources.json` `zai` row when present, otherwise unmeasured. GLM Lite's router lane is `zai`. |
| `cursor` | `cursor` | Same file as `grok`. cursor-ultra and grok are one subscription. |
| `grok` | `grok` | `queue/ultra.reading.json` from the Grok Bot subscription check: `{pct, ts, reset_at, src}` with epoch seconds. `remaining` is `100 - pct` in unit `pct`. A `ts` older than 900 seconds is stale. Nothing else is scraped. |

Lane names match `dispatchd.py` `configured_floors` and `router.py` on pull
request 12542. A non-promo `pool` equals the lane. Promo rows set `kind` to
`promo` and `lane` to `claude-api` or `codex-api`.

`hard_limit_confirmed` is true only when this read's provider response shows
either no payment method on file, or an enforced hard spend limit at or below
the remaining balance in that same response. A cached flag or an owner-stated
figure never sets it true. If a later read cannot verify that, the flag goes
back to false.

The published admin calls do not expose payment-method status:

- OpenAI `GET /v1/organization/costs` and `GET /v1/organization/spend_limit` return spend and a spend-limit object. They do not say whether a card is on file, and they do not return remaining promo credit. That check needs the billing overview: [OpenAI billing](https://platform.openai.com/settings/organization/billing/overview).
- Anthropic `GET /v1/organizations/analytics/cost_report` returns spend in fractional cents. It does not return a payment method, remaining credit, or a spend limit. That check needs [Anthropic billing](https://console.anthropic.com/settings/billing).

Until one of those surfaces is a read-only API this process can call, both promo rows stay `hard_limit_confirmed: false`. The owner-stated terms are still written so the router can stop them at `expires_at`: OpenAI free-trial credit 200.00 USD through the end of 2026-12-31 US Eastern (`2026-12-31T23:59:59-05:00`); Anthropic "API credit (Ultra)" 200.00 USD expiring `2026-12-23T19:00:00-05:00`, with an owner-stated 500.00 USD monthly spend limit (above the credit, so it would not confirm even if the API returned it).

`source`, `confidence` (`verified`, `stale`, `user_stated`, `not_measurable`)
and `reason` are extra keys. The router ignores them.

Operator Codex homes are not read. `~/.codex`, `~/.codex-2` and any
`~/.codex*` path are refused. A missing credential does not throw. The row
stays unmeasured and `reason` is `credential <NAME> not configured`.

## Credentials Mason sets up

Names are env vars. On macOS the same string is the login-keychain generic
password service. The reader never prints the value.

| name | pool | where to create it | scope |
| --- | --- | --- | --- |
| `ANTHROPIC_ADMIN_KEY` | `anthropic-org-promo` | [Admin keys](https://console.anthropic.com/settings/admin-keys) | `read:analytics` on `GET /v1/organizations/analytics/cost_report`. Human balance page: [billing](https://console.anthropic.com/settings/billing). |
| `OPENAI_ADMIN_KEY` | `openai-org-promo` | [Organization admin keys](https://platform.openai.com/settings/organization/admin-keys) | Admin key limited to `GET /v1/organization/costs` and `GET /v1/organization/spend_limit`. The API reference does not name a narrower scope. Human balance page: [billing overview](https://platform.openai.com/settings/organization/billing/overview). |
| `PHANTOM_SENSOR_CODEX_PERSONAL_HOME` | `codex-personal` | An absolute directory that is not `~/.codex` or `~/.codex*`. Sign in to the personal ChatGPT account inside that home. | No API key. Usage page: [Codex usage](https://chatgpt.com/codex/settings/usage). |
| `DEVIN_API_KEY` | `devin` | Devin service-user key already used by `phantom exec` (`cog_` key). | Read organization consumption only: cycles, org ACU limit, and daily consumption. |
| `DEVIN_ORG_ID` | `devin` | The organization id paired with that key (`org-...`). | Same read. Human page: [Devin billing](https://app.devin.ai/settings/billing). |

These pools have no admin key to create. A person reads the page. The row
stays `not_measurable` until a sanctioned reader exists.

| pool | page |
| --- | --- |
| `claude` | [claude.ai Settings, Usage](https://claude.ai/settings/usage). The Claude CLI already records `rate_limit_event` into `~/.ashlr/fabric`. No new key. |
| `gemini` | [Google AI Ultra](https://one.google.com/ai) |
| `zai` | [z.ai subscription](https://z.ai/manage-apikey/subscription) |
| `grok` and `cursor` | No key. The Grok Bot writes `queue/ultra.reading.json`. |
