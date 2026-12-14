# Fleet connector capability map

Status: proposal. Nothing here changes connector grants, shares credentials,
dispatches work, or performs any external action.

## What the fleet needs to know

Any suitable teammate can draft a LinkedIn post. Only a teammate with a
currently verified publishing integration for the intended LinkedIn page, and
approval to publish that exact post, should execute it. Treat Gmail search,
Gmail send, Calendar availability, Calendar invitations, GitHub repository
read, and GitHub PR creation as separate actions for the same reason.
A teammate with a model, a connector name, or a sandbox permission does not
automatically have access to every account or every action.

## Build on the existing sources

- The [capability registry](../CAPABILITY-REGISTRY.md) describes adapters,
  surfaces and account references. Treat these declarations as configuration,
  not evidence of live access.
- The [connector profile](../CONNECTORS.md) and
  [tool mesh](../../src/core/connectors/mesh.ts) provide local connector metadata
  and limited discovery. Executable presence and an unprobed endpoint are not
  authenticated access. A connector visible to a lane may be denied at execution.
- The [capability audit](../../src/core/fleet/capability-audit.ts) is a static
  catalog. Keep the new map separate from it.
- Keep [routing](../ROUTING.md), quota/admission, and execution authorization as
  separate checks. The map recommends candidates; it cannot override any of
  those checks or replace them when they are unavailable.

## Contract for the first, read-only cut

Show a service-by-action matrix. Each row represents one teammate or lane,
one connector identity, one action, and one scoped target (such as an approved
repository or page). Store the teammate ID, an opaque account/target identifier,
the action, evidence kind, a trusted observed timestamp, expiry, and one of
`configured`, `verified`, `unknown`, `stale`, or `unavailable`. For a
verified result, the approved host adapter must report both authenticated
identity and action-specific permission. If either cannot be verified without
sending, publishing, or otherwise changing external state, leave the write
capability unknown. Never issue a write as a health probe.

Report only minimally necessary metadata. No credentials, authorization URLs,
private content, message subjects, account emails or resource names go in the
shared projection. Show target-specific detail only to operators already
allowed to see it. The shared view and CLI/API should enforce the same policy
and return the same normalized states. Worker claims are not proof: only accept
trusted host-issued observations for the lane, connector, and binding they
attest. Missing or expired evidence must not be promoted by config, a cached
success, or another account's observation.

Start with GitHub, Gmail, Calendar and LinkedIn. Treat Copilot, Grokbot, Duet,
Dot, Instinct, CLI, MCP, and other hosts as independently observed entries;
do not enable connections or assert any integration is currently active from
this proposal. Probe off the hot path with bounded, coalesced refresh using
existing approved connector surfaces. Unsupported probes remain unknown.
Never let retries or discovery consume unbounded request or quota budgets.

## Routing and handoff after the map is verified

1. Represent drafting and execution as separate work items. Pick a drafting
   teammate based on task fit and verified available capacity, not on which
   account can post.
2. For a target-specific action, exclude stale, unknown, incompatible or
   unauthorized routes before ranking. Among eligible executors consider exact
   scope, availability, approved usage, and health. If none qualify, return a
   reason and keep the draft; do not silently expand permissions or switch
   accounts.
3. Send only the data needed for the handoff. Bind any approval to the action,
   content version, destination and permitted identity. Re-check authority and
   live permission at execution, even if the map was green. A capability
   advertisement or a task message is never an approval.
4. Claim one execution attempt. If the provider returns an ambiguous write
   outcome, reconcile via a provider receipt or review before any retry or
   capability fallback. Record completed, refused or unresolved only with
   appropriate evidence; do not report a post or message as sent on a timeout.

The first PR after this proposal should expose inventory and evidence states
only; no write routing. Subsequently test routing in shadow mode before any
existing execution path consumes the recommendation.

## Baseline for every engineering teammate

Make the default goal end-to-end engineering on a repository the teammate is
authorized to work in: read source and work items, edit an isolated branch,
run build/lint/tests, read CI results, and open or update a PR. Preserve
protected-branch, review and deployment gates. Verify the baseline with a
disposable, owner-approved test repository before marking a lane ready.
Connect the approved CLI, plugin, or MCP tool that fills a real gap; use the
same task contract across providers. Do not require every lane to use the same
connector or transfer credentials between teammates.

Publish a gap report that separates missing adapters, authentication or scope,
unavailable capacity, and failing smoke tests. A teammate may diagnose gaps,
prepare ordinary code or test fixes, and open scoped PRs through the normal
review flow. Enabling an integration, changing scopes, spending money, or
granting access is a separate action under the existing approval policy. The
fleet cannot change its own grants or approval rules in response to its findings.

Measure how many lanes can complete the baseline, how long it takes to recover
a failed handoff, and how often the map recommends a lane that cannot do the job.
Use those results to prioritize fixes over adding redundant integrations.

## Protected merge and release

Every engineering lane should be able to submit a protected merge or release
request for an enrolled repository. No particular bot should own the only path
to ship. The request uses a scoped identity and the repository's existing merge
queue or release workflow; it is not a grant of branch administration, signing
credentials, or independent authority to publish from an agent session.

- For a merge, bind the request to the repository, PR, and exact head. Changed
  heads require fresh applicable evidence. The protected queue, not the
  connector map, decides whether reviews and required checks are satisfied.
- For a release, bind the request to the protected-branch commit and version.
  The release service verifies the required executed checks and artifact
  provenance, uses its existing signing and publication path, and checks the
  target registry or feed before reporting success. It must not equate a green
  summary, a skipped job, or a tag with successful publication.
- Coalesce competing requests for the same release. If a publish attempt has
  an ambiguous result, reconcile against the canonical version and artifact
  receipts before retrying. A different teammate may continue from that
  receipt, not start a second publish.
- Agents can propose and test workflow improvements through normal protected
  PRs. No proposed improvement can activate itself, alter its own approvals,
  or weaken the independent release gate.

Acceptance: two teammates submitting the same eligible release produce one
publication; a stale merge head, a skipped required check, and a mismatched
artifact each produce a refusal rather than a success receipt. Prove this on
a disposable repository with a non-production publication target before
qualifying a production release route.

## Acceptance examples

| Scenario | Expected result |
| --- | --- |
| Two teammates can draft; only one verified publisher can post to an approved company page | Both draft candidates remain eligible; only the verified one is an execution candidate, still subject to approval |
| A GitHub token can read one repo; another repo or write action is requested | Its read result cannot qualify the new target or action |
| An authenticated Gmail identity has read scope but send permission is unknown | Search can be verified; send remains unavailable for recommendations |
| A connector is installed, testimony comes only from a worker, or a health receipt is stale | No verified route is produced |
| An owner revokes access after planning | The execution boundary refuses before any provider write |
| A send times out with no receipt | Leave the outcome unresolved; do not automatically retry on a second identity |
| Read-only caller queries shared map | No tokens, private connector targets or workspace metadata leak |
