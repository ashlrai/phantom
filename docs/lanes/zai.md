# Z.ai GLM Coding Lite lane

Phantom runs coding tasks on Z.ai models through the GLM Coding Lite lane.
The lane exposes two models, each mapped to a queue tier: **glm-5.3**
(`work`) and **glm-5.3-flash** (`fast`). The lane is part of the published
Phantom package. Tests use loopback fixtures, not live API credits.

## Models and tiers

| Model          | Tier   |
| -------------- | ------ |
| glm-5.3        | work   |
| glm-5.3-flash  | fast   |

A queue router maps `tier=work` to glm-5.3 and `tier=fast` to glm-5.3-flash.
Unknown tier values are rejected; `standard` is normalised to `work`.

## Credit formula

Credit consumption is calculated per request as:

- **glm-5.3:** `(inputTokens*6.9 + cacheReadTokens*1.7 + outputTokens*24) / 10000`
- **glm-5.3-flash:** `(inputTokens*2.3 + cacheReadTokens*0.56 + outputTokens*8) / 10000`

The pacer estimates usage in plan credits and applies a safety margin to the
usage reported by Claude Code. It charges the reservation when usage is missing.

## Included allowance

Each authenticated Z.ai account receives:

- **2 000 credits** every 5 hours (rolling window).
- **10 000 credits** per seven-day subscription window.

Both limits apply to each request. Running out of reservation headroom stops
new task admission. Existing tasks keep their reservations.

## Rolling-window pacing

The launcher checks a rolling five-hour credit counter and, until the account's
weekly anchor is confirmed and pinned, a conservative rolling seven-day counter.
The [provider's weekly window](https://docs.z.ai/devpack/faq) starts when the
subscription is activated. The Pools pane uses the deadline in the quota
publication, and the dispatcher gives eligible jobs priority when included
credits are likely to go unused. See [Account-aware resource pools](../RESOURCE-POOLS.md#zai-glm-coding-lite-lane).

## Lane identity and usage reading

`zai` is the one GLM Lite lane id. There is no second GLM lane; the Z.ai
GLM Coding Lite plan, its models and its key are all behind `zai` in
`slots.json`. dispatchd paces it with the use-before-reset allowlist, and
the "Every resource" usage panel reads its window from the `zai` row of
`<runsDir>/queue/resources.json` (`used_frac`, `reset_at`), the same row
`phm fleet resources` reports. A missing or invalid row is "no reading",
never 0%.

## Error classes

The lane emits three error classes:

| Code               | Meaning                                          | Recovery action                     |
| ------------------ | ------------------------------------------------- | ----------------------------------- |
| `quota_exhausted`  | Z.ai returned a quota or plan limit error. | Wait for the reported window to replenish or check the subscription. |
| `auth_failed`      | Z.ai rejected the credential. | Check the existing lane credential in the trusted terminal. |
| `rate_limited`     | Z.ai returned HTTP 429. | Wait for provider capacity. |

The pacer emits a fixed classifier for these errors. The launcher's normal
output goes through the pinned scrub gate.

## Secrets transport

The pinned macOS launcher uses the existing `~/.zai-lane/api_key` store. The
directory must be owned by the dispatcher user with mode `0700`, and the key
file must be a nonempty regular file owned by the same user with mode `0600`.
The launcher uses a private file descriptor to read the key into the isolated
Claude Code child's configuration. The command line and dispatcher status
carry no key. The child uses the fixed Z.ai Coding Plan endpoint and pinned
settings.

## Test fixtures

Fixture tests exercise quota display and dispatcher routing with temporary
homes, synthetic quota readings and an inert launcher.
