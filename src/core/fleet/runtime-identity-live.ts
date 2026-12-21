/**
 * core/fleet/runtime-identity-live.ts: the live readers behind
 * `readRuntimeIdentity`. Kept apart from runtime-identity.ts because
 * `readInstalledBundleVersion` lives in app-update-status.ts, whose static
 * graph is the desktop update inspector (about 150 modules). Thirty modules
 * import runtime-identity.ts only for `UNKNOWN`, `sanitizeIdentityText` or
 * `execTailscaleAware`; with this split `phm fleet tailnet-peers` loads 4
 * source modules instead of 158 and the inbox and work-mine verbs about 77
 * fewer.
 */
import { readFileSync, statSync } from 'node:fs';
import { homedir, hostname, platform } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readInstalledBundleVersion } from '../app-update-status.js';
import { defaultStatePath } from './main-red-age.js';
import { execTailscaleAware, type RuntimeIdentityDeps } from './runtime-identity.js';

/** Live dependencies: read-only stat/read plus `tailscale status --json` only. */
export function defaultRuntimeIdentityDeps(): RuntimeIdentityDeps {
  return {
    hostname: () => hostname(),
    platform: () => platform(),
    now: () => new Date(),
    homeDir: () => homedir(),
    statePath: () => defaultStatePath(),
    statMtimeMs: path => statSync(path).mtimeMs,
    // src/core/fleet and dist/core/fleet both sit three levels under the package root.
    readSourcePackageJson: () => readFileSync(join(fileURLToPath(new URL('../../../', import.meta.url)), 'package.json'), 'utf8'),
    installedVersion: readInstalledBundleVersion,
    // tailscale resolves PATH, then the known install locations (the macOS
    // app bundle and the fixed bin dirs); anything else is a plain exec.
    exec: (cmd, args) => execTailscaleAware(cmd, args),
  };
}
