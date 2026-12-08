<a id="quickstart--ashlr-verse"></a>

# Quickstart — Phantom

With Node.js 22.15+ and Git installed, the [console setup](#open-verse) takes a few minutes. Provider installation and sign-in may take longer. Then [make your first useful turn](#make-your-first-useful-turn).



Phantom by AshlrAI is the everyday coding-agent workbench, formerly Ashlr Verse.
The Universe experiment kernel is a separate, bounded source-checkout path below.
Installing Phantom, enrolling a repo, starting a resident fleet and publishing
its work are distinct steps.

The primary CLI is `phm`; `ashlr` remains compatible. Current source uses
`@ashlr/phantom` in `ashlrai/phantom`. Find the current qualified release at
[GitHub releases](https://github.com/ashlrai/phantom/releases/latest).
This source tree targets version 3.30.135; check canonical release availability and exact matching assets before installation.
The verified 3.25.3 compatibility release remains `@ashlr/hub`.
Local routes remain `/verse/`, and the published macOS app is `Phantom.app`. See
[the product naming guide](PHANTOM-BRAND.md).

[phm.dev](https://phm.dev) introduces the Phantom workbench;
[phm.dev/secrets](https://phm.dev/secrets) introduces Phantom Secrets.
Use the qualified workbench release links below to install. Website availability
does not establish installed fleet or hosted-service readiness.

## From public Connect to your first local session

If you arrived through the public **Connect** experience, continue with the
local workbench installation below. A public page or a selected provider does
not verify local installation, account sign-in, model access or available quota.
If an advertised resource is unavailable, use another eligible resource or
finish its setup before sending work; no working hosted session is implied.

1. Install a qualified release, check `phm --version`, then run `phm verse`
   to open the local workbench. `phm doctor` checks this machine; it does not
   establish provider readiness or authorize unattended work.
2. In **Resources**, inspect the account you intend to use and its chat readiness.
   Sign in through that provider's own CLI, configure an API resource, or start
   a tool-capable local model. Missing or stale usage remains unknown, and a
   saved account or model listing does not prove entitlement or usable capacity.
   Keep subscription allowances, API credits and local hardware separate.
3. Choose **Work with me** → **New chat** and select a scratch project or a
   public repository you can edit. Confirm the selected folder before sending;
   saving a project does not enroll it for unattended fleet work.
4. Start with a small task, for example: “Fix one typo in README.md, show the
   diff and report the checks you ran. Leave the change uncommitted.” Review the
   diff and actual verification results before accepting the result. If a turn
   is held, inspect the resource's reason; connection alone is not readiness.

Use **Automatic** for an eligible resource, or **Advanced** to choose an account
or model explicitly. No eligible resource means setup is still incomplete.
Fleet activation is a separate, optional step after this first interactive task.
See the [first-session guide](VERSE.md#first-local-session) for the same checklist.
To lend a computer's compute to the fleet, see
[Add a computer in 60 seconds](https://github.com/ashlrai/phantom/blob/master/docs/add-a-computer.md): each machine joins with its
own sign-in and jobs carry secret names, never values.
To contribute code to Phantom itself — a fork, one focused branch, a pull
request through Merge Gate — the workbench tour above is not needed at all:
[Contribute with an agent](https://github.com/ashlrai/phantom/blob/master/docs/CONTRIBUTE-WITH-AN-AGENT.md)
walks the path from clone to auto-merge, `phm node contributor status --json`
reports whether this machine is ready for it and `phm fleet supply --contributor`
lists the open starter work to pick from.

<a id="open-verse"></a>

## Open Phantom

### CLI on macOS, Linux or Windows

Install Node.js 22.15+ and Git, then install the canonical package's promoted release:

```sh
node --version  # must print v22.15.0 or newer; npm only warns on older Node
npm install -g @ashlr/phantom
phm --version   # report the installed version
phm verse
```

On Windows, one PowerShell command installs per user (no Administrator prompt), checks the package the same way the POSIX installer does, runs `phm doctor`, and registers the logon task:

```powershell
irm https://raw.githubusercontent.com/ashlrai/phantom/master/scripts/install.ps1 | iex
```

On Linux or macOS, the matching command is:

```sh
curl -fsSL https://raw.githubusercontent.com/ashlrai/phantom/master/scripts/install-release.sh | sh
```

Register the per-user daemon after install:

The installers default to the complete npm package and verify the staged
payload before installing it. See [platform installation](https://github.com/ashlrai/phantom/blob/master/docs/CROSS-PLATFORM.md)
for version pins, native CLI assets and service troubleshooting.

| OS | Service | Command |
| --- | --- | --- |
| macOS | launchd | `phm authority resident start` |
| Linux | systemd --user | `phm daemon install` |
| Windows | schtasks logon task | `phm daemon install` |

Phantom opens at `http://127.0.0.1:7777/verse/` and binds to loopback. The CLI
prints a read token for the browser and asks for a separate mutation token
before your first chat or other change. Keep both tokens private. Confirm
the installed version with `phm --version`. Browse
[GitHub releases](https://github.com/ashlrai/phantom/releases/latest) and select
that same version before using desktop installer artifacts.
Use `npm install -g @ashlr/phantom@latest` for current installation. To reproduce
a particular release, pin a published version and use its matching desktop
artifacts; the source candidate is not proof of publication. Package
installation, desktop installation and fleet activation are separate steps.

<!-- fresh:begin install-snippet -->
Source tree targets `3.30.135` (latest dated changelog entry: `3.30.135`, 2026-12-08; verify promoted package availability before pinning an exact version):

```sh
npm install -g @ashlr/phantom@latest
phm --version
```
<!-- fresh:end -->

### Desktop app on Apple silicon Mac

Qualified releases from 3.29.8 support `phm desktop install [--apply]` for a new
Apple silicon Mac installation. Check `phm --version` and use its matching
public release. See the [consumer installation notes](https://github.com/ashlrai/phantom/blob/master/desktop/README.md#consumer-first-install).
Clean-Mac acceptance remains unverified; command publication does not establish
that acceptance.

The [current qualified macOS release](https://github.com/ashlrai/phantom/releases/latest)
provides the signed `Phantom_<version>_aarch64.app.tar.gz` archive and paired
[`latest.json`](https://github.com/ashlrai/phantom/releases/latest/download/latest.json),
rather than a DMG. Match these artifacts to the installed CLI version.
Use the qualified signed-update flow in an eligible installed app, or the
maintainer artifact path in the
[desktop installation guide](https://github.com/ashlrai/phantom/blob/master/desktop/README.md#install).
Downloading or unpacking the archive alone is not qualified installation.
The [3.27.0 DMG](https://github.com/ashlrai/phantom/releases/download/v3.27.0/Phantom_3.27.0_aarch64.dmg)
remains a historical download. The app inside the DMG is
locally signed; the DMG is unsigned. Neither is Apple Developer ID notarized.
Do not install the old 3.25.2 DMG, whose updater
client reproduced a startup abort. Publication and installed startup acceptance
remain separate. The desktop includes the CLI and the same console. The current
app is locally signed, not Apple Developer ID notarized;
macOS may require **Open Anyway** on first launch.
For a source build and local signing, follow [Releasing locally](https://github.com/ashlrai/phantom/blob/master/docs/RELEASING-LOCALLY.md).
There is no Linux or Windows desktop package in this release; use the CLI above.

### Complete your first readiness check

1. Open **Resources** in `phm verse` and connect an account or configure a local
   model. Check **chat readiness**: a connected badge alone does not mean the
   resource is usable. Resolve signed-out, unknown usage, exhausted quota or
   capacity holds before starting; follow the resource's displayed recovery step.
2. Select your project and workspace. Confirm the repository path so the task
   uses the project you intended.
3. In **Work with me**, ask: “Read the README and name one test command with its
   source path. Do not change files.” Verify the cited file and command in your
   project. This is done when the answer checks out; a waiting task or connection
   alone does not pass. If it waits, return to Resources and resolve the hold.

`phm doctor` checks the machine and `phm onboard` checks activation prerequisites;
neither result proves a connected resource can complete your task. Check **fleet
readiness** separately before unattended work: a successful chat does not establish
fleet authority. The first task above does not require enrolling the repository.

### Read the workbench before starting work

- In the desktop top bar, expand **Automatic awake** to inspect the idle-sleep
  request and choose **Automatic during local work**. A browser reports host
  power unavailable; display sleep, locking and lid closure remain separate.
- Expand **Resources** for dated usage and Devin organization consumption.
  Consumed ACUs are distinct from the tracked budget and do not show remaining
  subscription or purchased credits.
- Subscription allowances, API credits and local hardware are separate readings.
  Saved Grok Bot profiles do not inherit Grok Build usage. Promotional API credits
  remain held until their balance, expiry and funding boundary are verified;
  purchased credits are excluded from automatic reset spending. Read
  [resource evidence](RESOURCE-EVIDENCE.md) for context, slot and speed provenance.
- Open **Growth** for source-qualified adoption readings. Retrievals, traffic
  and downloads use different windows and do not count active engineers.
- In Fleet or Resources, inspect **Use allowance before resets**. Saving On
  does not establish execution eligibility. Current unbound producers retain
  the saved reserve; Off disables both reset priority and reserve shrinking.
  Read [the reset guide](RESET-AWARE-SCHEDULING.md) before changing the setting.

### Choose how to work

**Work with me** is a conversation you steer: Automatic picks an eligible
resource; Advanced pins an explicit account or model. Choose **Manager** in the
Auto seat menu when you want planning, delegation and review in one conversation.
It uses the resident fleet and its existing authority.

**Work for me** is a durable outcome: the Leader refines priorities and ready
tasks, while you inspect progress and answer decisions in Phantom or configured
Telegram. Enabling a Manager on an outcome adds its coordination and review path.
Saving an outcome or changing workspaces does not start the fleet.

Supported CLI accounts, configured APIs and tool-capable local models share the
workbench, but keep their own billing and limits. In **Resources**, check both
chat and fleet readiness. Signed out, missing usage, exhausted quota, reserved
capacity or missing authority can hold work; connection alone is not readiness.
See [Automatic work](AUTOMATIC-OUTCOMES.md) for resource boundaries and recovery.

To give Claude Code, Codex or Cursor the tools of Phantom Secrets, Locus and
Ashlr MD through one MCP connection, see
[One connection for every agent](COMPANIONS.md#one-connection-for-every-agent).

### Troubleshoot account setup and return to the tour

- If no account appears, open **Apps & Accounts** under the gear. Sign in to
  the supported provider's own CLI, or start Ollama for local models. For
  separate native accounts, follow [seat commissioning](RESOURCE-POOLS.md#commission-native-accounts-and-local-capacity);
  preparing a profile alone does not sign in or enroll it.
- If a seat is signed out, choose **Reconnect** where offered and finish the
  provider's sign-in in Terminal. Opening sign-in from Phantom is supported on
  macOS; otherwise use the provider's own CLI. Choose **Check again** where
  offered to refresh health. For a spent or unavailable seat, inspect its
  reported reason and reset in **Resources**; a connection does not guarantee
  available quota or permission to run.
- If you closed or skipped the tour, open **Settings → Onboarding** and choose
  **Replay**. Closing the tour card folds it back to its chip; **Skip setup**
  or the chip's × dismisses it. Opening Settings does not complete the tour.
- If the workbench itself is closed, run `phm verse` to open it again. Keep
  the printed tokens private. See [Automatic work](AUTOMATIC-OUTCOMES.md) for
  readiness and recovery, and [the Phantom guide](VERSE.md) for the interface.

### Make your first useful turn

1. Choose **Work with me**, open **New chat** and choose a scratch project or
   public repository for your first task. Saving a folder as a project does not
   enroll it for unattended fleet work.
2. Use provider CLIs you are already signed in to, or start Ollama with
   a tool-capable local model. **Automatic** chooses an eligible resource;
   open **Advanced** if you want to pin an account or model. For separate Claude Code, Codex and Grok accounts,
   follow [seat commissioning](RESOURCE-POOLS.md#commission-native-accounts-and-local-capacity).
   Each vendor signs in through its own CLI; Phantom does not take its password.
   Providers may have their own costs; check the selected resource and budget
   before starting the turn.
3. Ask for a small, checkable change. Inspect reported tools, context and
   sources, then review the diff and verification results before accepting it.
   When sharing setup feedback, include the task and checks, and keep private
   code, credentials and unredacted logs out of the report.
   Usage can be reported, estimated or unknown; a producer's success message
   alone does not prove delivery. Use **⌘K** to find actions and **⌘J** for
   **Needs you**. The full interface is in the [Phantom guide](https://github.com/ashlrai/phantom/blob/master/docs/VERSE.md).

Choose **Work for me**, open Fleet and select **New outcome**. Describe the
result, select enrolled repositories and add observable acceptance criteria.
The Leader refines the work; expand its tasks to inspect runs, proposals and
verified merge evidence. Edit, pause or resume the outcome as it evolves.
See [Automatic work](AUTOMATIC-OUTCOMES.md). Standing instructions also guide
the Leader's fleet planning. Changing workspaces only navigates; it does not start the fleet or
change your permission mode. Optional planning, CI and spend settings are under
**Options** when creating an agent.

Several available seats can receive the same task, each in its own workspace.
There is no preset six-seat fan-out ceiling. Workspace retention defaults to
25; `ASHLR_VERSE_AGENT_CAP=none` disables retention-driven automatic archiving,
or use a positive safe-integer count. Capacity and provider quotas still govern
execution. This environment setting applies when the Phantom process starts and
does not widen fleet authority.

The optional phone gateway is a separate, Access-protected and Mac-approved
surface; [set it up](REMOTE-PHONE.md) rather than exposing the main loopback
console. The per-user daemon starts dormant. Register it with `phm daemon install` on Linux (systemd --user) or Windows (schtasks), or with `phm authority resident start` on macOS (launchd) after a signed grant. Inspect the
**installed** release with `ashlr authority status` and
`ashlr authority setup --dry-run --json`, then use the
[autonomy setup guide](https://github.com/ashlrai/phantom/blob/master/docs/AUTONOMY-SETUP.md) if you want to sign a standing grant.
A source checkout or a static guide cannot establish the current service state
on your Mac.

## Run a bounded Universe experiment

This path is for evaluating the local experiment kernel from a trusted source
checkout. Source commands may differ from the published npm package; confirm
with the [release record](https://github.com/ashlrai/phantom/blob/master/docs/RELEASING.md) and your selected binary's help.

| What you want to do | Supported path |
|--------------------|----------------|
| Run reproducible code experiments without model credentials | [Current Universe kernel](#run-the-current-universe-kernel) |
| Inspect one experiment store and its evidence graph | [Scoped Universe console](ASHLR-UNIVERSE.md#observe-one-universe-store) |
| Run explicitly configured Codex, Claude Code or local workers | [Resource Pool commissioning](RESOURCE-POOLS.md#commission-native-accounts-and-local-capacity) |
| View worker assignments, capacity and a controllable foreground queue | [Resource operations console](RESOURCE-POOLS.md#operate-the-resource-console) |
| Run independently of a mutable source checkout | [Pinned local runtime](ASHLR-UNIVERSE.md#install-a-pinned-local-runtime) |

## Run the current Universe kernel

Prerequisites: a trusted source checkout, Git and Node.js 22.15+. Current Universe
experiment execution additionally requires macOS `sandbox-exec`; Linux isolation
and Windows execution are not yet supported for that path. Building the CLI and
reading supported console evidence are separate from executing experiments.

1. In the repository root, install the locked dependencies and build the CLI and
   web assets. Installation and build execute trusted repository scripts locally:

   ```sh
   npm ci
   npm run build
   node bin/ashlr universe help
   ```

2. Choose a new absolute private experiment root, outside the source checkout,
   with an existing physical parent. Run the demonstration only in that selected
   root; it creates a seed repository and performs bounded local code execution:

   ```sh
   node bin/ashlr universe demo --root /absolute/private/experiments --json
   ```

   Expect tested code variants, rejected candidates and later-generation parent
   references. This deterministic example proves the experiment mechanism, not
   model capability or accepted product value. No provider account is required.

3. Inspect the same root without starting another experiment:

   ```sh
   node bin/ashlr universe status --root /absolute/private/experiments --json
   node bin/ashlr universe archive --root /absolute/private/experiments --json
   ```

4. Start its foreground, read-only loopback console:

   ```sh
   node bin/ashlr universe console --root /absolute/private/experiments --json
   ```

   Open the printed URL, enter its private read token and inspect campaigns,
   trials and the evidence graph. Keep the terminal running; Ctrl-C stops this
   console. Never share its startup token or put it in a URL. If records appear
   missing, compare the console's displayed root with the command above before
   creating more state. See the [operator guide](ASHLR-UNIVERSE.md) for failure
   recovery and campaign controls.

The demonstration can be replaced with explicitly configured local-model
generation or the opt-in [resource generation bridge](ASHLR-UNIVERSE.md#generate-candidates-through-an-enrolled-resource-pool).
The bridge uses enrolled native or local workers through Resource Pools; it needs
an explicit private runtime binding, fresh observations and resource limits
before dispatch. The fleet map does not create accounts or evidence. Follow the
commissioning guide above before authorizing generation.

<a id="general-hub-and-legacy-fleet-setup"></a>

## General Phantom and legacy fleet setup

`ashlr init`, `ashlr serve`, `ashlr enroll` and `ashlr daemon` remain compatibility
surfaces beneath the workbench. For their command and safety contracts, use the
[Phantom reference](https://github.com/ashlrai/phantom/blob/master/docs/HUB-REFERENCE.md). The current first-run console is
`ashlr verse` at `/verse/`; older `/` and `/next/` dashboard guidance should not
be used as a Phantom onboarding path.

To inspect resident authority, use the **installed** binary, not an unbuilt
source checkout:

```sh
ashlr authority status
ashlr authority setup --dry-run --json
ashlr authority resident status --json
```

A grant, service installation and live resident process each require their own
verification. The [autonomy setup guide](https://github.com/ashlrai/phantom/blob/master/docs/AUTONOMY-SETUP.md) covers signing,
starting, stopping and scope. The [phone guide](REMOTE-PHONE.md) covers the
separate protected gateway. Neither path makes the main loopback server public.

Workspace retention does not reserve infinite hardware. Creation refuses an exhausted dedicated-port range before archiving or creating a workspace; restore refuses an occupied original range. Create and restore admissions serialize across repositories in the owning Phantom process. Separate Phantom processes do not share that reservation lock. A repository needing no dedicated ports may configure `ports: 0` in `.ashlr/verse/workspace.json`.
