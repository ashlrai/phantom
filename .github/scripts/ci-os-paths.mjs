#!/usr/bin/env node
/* global process, console */
// Decide whether a diff can behave differently on Linux, Windows and macOS.
// Docs-only and unrelated source changes stay on the Linux fast gate.
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { changedPaths } from './ci-changed-paths.mjs';

const SCRIPT = /\.(?:sh|bash|zsh|ps1|bat|cmd)$/i;
const MANIFEST = /(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|Cargo\.toml|Cargo\.lock|pnpm-lock\.yaml|yarn\.lock|bun\.lockb)$/;
const WORKFLOW = /^\.github\/(?:workflows|tests)\//;
const INSTALLER = /(?:^|\/)[^/]*install[^/]*$/i;
const BIN = /(?:^|\/)bin\//;
const PATH_CODE = /(?:^|\/)[^/]*path[^/]*\.(?:ts|tsx|js|mjs|cjs)$/i;
const OS_TREE = /^(?:desktop|contrib)\//;

// Regression suites that need native coverage even on test-only revisions.
export const WINDOWS_FAST_TESTS = Object.freeze([
  'test/authority-cli-310b.test.ts',
  'test/devin-engine-identity-315.test.ts',
  'test/fleet-profile.test.ts',
  'test/fleet-unfed.test.ts',
  'test/m22.backlog.test.ts',
  'test/m250.resource-control.test.ts',
  'test/pool-pace-stops.test.ts',
  'test/queue-order.test.ts',
  'test/queue-replace-text.test.ts',
  'test/recut-loop.test.ts',
  'test/desktop-interject-bus.test.ts',
  'test/desktop-interject-e2e.test.ts',
]);

// Narrow OS-dependent source and regression suites (symlinks/O_NOFOLLOW,
// POSIX mode bits, macOS/Windows HOME trust-anchor paths) that require native
// Windows and macOS fast-gate coverage when modified.
const OS_SENSITIVE_FILES = Object.freeze([
  'src/core/fleet/coordination.ts',
  'src/core/fleet/pace-stops.ts',
  'src/core/queue/dedupe.ts',
  'src/core/verse/preferences.ts',
  'test/comms-bus-contains-filter.test.ts',
  'test/fleet-coordination-board-filters.test.ts',
  'test/fleet-coordination-windows-ledger.test.ts',
  'test/improve-claim-notice-state-backlog.test.ts',
  'test/verse-composer-engine-310.test.ts',
]);

export function pathIsOsSensitive(file) {
  const name = String(file).replace(/\\/g, '/');
  return SCRIPT.test(name)
    || MANIFEST.test(name)
    || WORKFLOW.test(name)
    || INSTALLER.test(name)
    || BIN.test(name)
    || PATH_CODE.test(name)
    || OS_TREE.test(name)
    || OS_SENSITIVE_FILES.includes(name)
    || WINDOWS_FAST_TESTS.includes(name);
}

export function diffNeedsOsLegs(paths) {
  return paths.some(pathIsOsSensitive);
}

/** release-please opens version PRs on this prefix. The bot author is github-actions[bot]. */
export const RELEASE_PLEASE_PREFIX = 'release-please--';

export function isReleasePleaseRef(ref) {
  const name = String(ref ?? '').replace(/^refs\/heads\//, '');
  return name.startsWith(RELEASE_PLEASE_PREFIX);
}

// What `install smoke (windows)` actually exercises: npm ci, npm pack (prepack
// build), the published bin, and the release manifest. Not the broad macOS
// xplat_install filter.
const WINDOWS_INSTALL_EXACT = new Set([
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'install.sh',
  'install.ps1',
  'scripts/install.ps1',
  'scripts/install-release.sh',
  'scripts/install-desktop-artifacts.mjs',
  'scripts/install-custody.sh',
  '.github/scripts/ci-install-smoke.mjs',
  'release-please-config.json',
  '.release-please-manifest.json',
]);

export function pathNeedsWindowsInstall(file) {
  const name = String(file).replace(/\\/g, '/');
  return name.startsWith('bin/') || WINDOWS_INSTALL_EXACT.has(name);
}

export function diffNeedsWindowsInstall(paths) {
  return paths.some(pathNeedsWindowsInstall);
}

function writeOutputs({ osSensitive, releasePr, windowsInstall }) {
  const body = `os_sensitive=${osSensitive}\nrelease_pr=${releasePr}\nwindows_install=${windowsInstall}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, body);
  console.log(body.trimEnd());
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const event = process.env.EVENT_NAME ?? '';
  if (process.argv[2] === '--windows-tests') {
    console.log(WINDOWS_FAST_TESTS.join('\n'));
  } else {
    const releasePr = event === 'pull_request' && isReleasePleaseRef(process.env.HEAD_REF);
    if (event !== 'pull_request' && event !== 'merge_group') {
      writeOutputs({ osSensitive: false, releasePr: false, windowsInstall: false });
    } else {
      try {
        const paths = changedPaths({
          base: process.env.ASHLR_CI_BASE_SHA,
          head: process.env.ASHLR_CI_HEAD_SHA,
          cwd: process.cwd(),
        });
        writeOutputs({
          osSensitive: diffNeedsOsLegs(paths),
          releasePr,
          windowsInstall: releasePr || diffNeedsWindowsInstall(paths),
        });
      } catch (error) {
        if (releasePr) {
          writeOutputs({ osSensitive: true, releasePr: true, windowsInstall: true });
        } else {
          console.error(error.message);
          process.exitCode = 1;
        }
      }
    }
  }
}
