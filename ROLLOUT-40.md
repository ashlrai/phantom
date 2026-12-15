# ROLLOUT-40 — 4.0.0 rollout readiness: Air and muse

Job `RQ-EO-ROLLOUT-40-1215` (devin lane) · checked 2026-12-14 22:11 EST (2026-12-15T03:11Z)

**Intended location: `~/.ashlr-runs/queue/ROLLOUT-40.md`.** That path is hidden by
this session's sandbox deny rules (same class as `~/.ssh`); mid-session scope
grants cannot lift a session-frozen deny. Copy this file there from any
unsandboxed terminal: `cp ROLLOUT-40.md ~/.ashlr-runs/queue/ROLLOUT-40.md`.

Method: read-only only — Tailscale MagicDNS + ping, TCP banner probe on :22, the
live node-pool mirror (`~/.ashlr/node-pool/primary-mirror.json`, refreshed
seconds-old), and `phm` read verbs. No sudo, no Touch ID, no grant, no secrets
read. Direct ssh *auth* is unavailable inside this agent context (the credential
directory is session-hidden — correct boundary); remote-shell numbers are marked
**unverified** wherever the fleet did not already record them. The host's own
pool channel to air is healthy and in active use — that is the "ssh that already
works".

## Anchor state: macbook-pro (pool primary, this host)

- Managed phm: **4.0.0** — `~/.local/bin/phm` → `~/.local/share/ashlr/current` →
  `releases/ab8a926c9ff7c604847e8c1f3554c339513dfe5d`
- npm phm (bootstrap copy): 3.30.75 (`/opt/homebrew/bin/phm`) — not the managed CLI
- Phantom.app: **4.0.0** (`CFBundleShortVersionString` + `CFBundleVersion`)
- mbp workers advertise `phm-4.0.0`; latest release tag v4.0.0 (2026-12-14).
- Pool: `{"role":"primary","node":"macbook-pro","owner":"ashlr","primary":"macbook-pro","backup":"air"}`;
  mirror shows pool `active: backup` — air is currently the active witness.

## air — `georges-macbook-air.tail3c3d2c.ts.net` (100.122.70.124)

Pool backup / current active witness. SSH alias: `air` (→ `georges-macbook-air`).

- Reachability: **up** — ping 0% loss (~24 ms); sshd answers
  `SSH-2.0-OpenSSH_10.2` on :22; live bidirectional ssh sessions with this host
  (pool witness heartbeats + worker registrations).
- Fleet evidence: worker `air-w2` live (session 373187, heartbeat <5 min old,
  2 slots); workers `air-w1/w3/w4` also seen today.
- Installed phm: **unverified — "unreported" in fleet terms.** air's workers
  advertise caps `claude,codex` with **no `phm-x.y.z` version cap**. Every phm
  that contains version-cap reporting stamps it at join (mbp → `phm-4.0.0`,
  muse → `phm-3.30.40`), so air's build either predates that feature or joined
  with an explicit `--caps` list. It is **not verified at 4.0.0** — treat as
  needing rollout.
- Phantom.app: **unknown** — no remote read surface exists; the on-node check
  below answers it.
- `phm desktop install --upgrade --require-app --apply` readiness: **the
  inspection is runnable now; `--apply` is gated on inspect output.** Two holds
  it reports by name: `not-installed`/`unmanaged-current` if air has no managed
  install (npm-only phm — then the correct verb is plain `phm desktop install
  --apply`, the first-managed-install path, which runs only while the app, the
  `current` pointer and managed links are all absent), and `app-needs-owner` if
  no compatible Phantom.app exists (`--require-app` holds by design — installing
  the app is Mason's call).

### Command sequence on air (no sudo; grant/Touch ID = Mason)

```sh
ssh air
phm --version                                   # managed phm on PATH
plutil -extract CFBundleShortVersionString raw -o - /Applications/Phantom.app/Contents/Info.plist
phm desktop install --upgrade --require-app     # INSPECT ONLY: prints state + app.state; stages verified artifacts, mutates nothing
phm desktop install --upgrade --require-app --apply   # only when inspect reports "state":"ready"
# If held:not-installed / unmanaged-current (no managed install present):
phm desktop install --apply                     # first managed install (app/current/links all absent)
# If app.state == "absent": install Phantom.app 4.0.0 first (Mason), keep --require-app.
phm authority resident start                    # upgrade stops the resident; restart is owner's. If the report's
                                                # daemon.restart.reason names a surface change: phm authority grant
                                                # (Touch ID — Mason) first, then resident start.
phm node join --json                            # re-stamp caps → air advertises phm-4.0.0; verify via `phm nodes`
```

## muse — `muse.tail3c3d2c.ts.net` (100.112.187.12)

8 GB worker node (owner `ashlr`, node `muse`; workers muse-w2/w4/w5/w6/w7).

- Reachability: **down** — 100% ping loss, :22 connect timeout; all workers'
  last heartbeat 2026-11-19 ~12:33–12:34 (fleet: "offline since Nov 19";
  doctor: "not reachable. Wake it and check it is on Tailscale").
- Installed phm: **3.30.40 (last verified)** — advertised cap `phm-3.30.40` at
  its last join Nov 19; current state unverifiable while offline.
- Phantom.app: **unknown** (offline).
- `phm desktop install --upgrade --require-app --apply` readiness: **not ready —
  the node is offline.** Wake it, confirm Tailscale + sshd
  (`nc -w5 100.112.187.12 22` answers `SSH-2.0-…`), let workers rejoin, then run
  the same sequence as air. Expected gap 3.30.40 → 4.0.0, so `--upgrade` (not
  plain install) is the right verb **if** muse has a managed install; the
  inspect reports `held:not-installed` otherwise.

### Command sequence on muse (once back online; grant/Touch ID = Mason)

```sh
ssh muse
phm --version
plutil -extract CFBundleShortVersionString raw -o - /Applications/Phantom.app/Contents/Info.plist
phm desktop install --upgrade --require-app     # INSPECT ONLY
phm desktop install --upgrade --require-app --apply
phm authority resident start                    # grant (Touch ID — Mason) first if surface changed
phm node join --json                            # re-advertises phm-4.0.0
```

## Verified vs. unverified summary

| Node | Reachable | Installed phm | Phantom.app | Upgrade ready |
| --- | --- | --- | --- | --- |
| macbook-pro (anchor) | local | **4.0.0 managed** (3.30.75 npm bootstrap) | **4.0.0** | already at 4.0.0 |
| air | yes (~24 ms, OpenSSH_10.2, live pool witness) | unreported (no phm cap; not 4.0.0-verified) | unknown (remote check blocked) | inspect runnable now; `--apply` gated on inspect (expect `not-installed` if npm-only phm, or `app-needs-owner` if no app) |
| muse | no (offline since Nov 19) | 3.30.40 last verified | unknown | no — wake node + Tailscale first |

## What the inspect answers on each node

`phm desktop install --upgrade --require-app` (no `--apply`) is the sanctioned
readiness probe: verifies darwin/arm64, the managed `current` pointer + managed
phm/ashlr links, discovers the signed 4.0.0 manifest, checks app pairing
(`--require-app` ⇒ `app-needs-owner` hold when Phantom.app is absent), detects
authority-surface drift (whether Mason's Touch ID `phm authority grant` will be
needed before `resident start`), and stages only verified artifacts — no
mutation. `--apply` then stops the resident, switches
`~/.local/share/ashlr/current` to the 4.0.0 release, pairs the signed app, and
leaves restart to the owner.
