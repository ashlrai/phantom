#!/usr/bin/env node
/**
 * Publish-to-consumer surface contract verifier (read-only, zero credentials).
 * Distinguishes cryptographic digest/signature evidence from mere metadata.
 * NOTE: Exercising published 3.30.x artifacts does NOT qualify Phantom 4.0.0.
 */

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const CANONICAL_DESKTOP_PLATFORM = 'darwin-aarch64';
const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

export function parseContractCliArgs(argv) {
  const opts = { version: null, strict: false, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--strict') {
      opts.strict = true;
    } else if (arg === '--version') {
      const val = argv[++i];
      if (!val || !SEMVER_RE.test(val)) {
        throw new Error(`Invalid --version value: ${val || '(missing)'} (expected canonical x.y.z)`);
      }
      opts.version = val;
    } else if (arg === '--out') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) throw new Error('Missing value for --out');
      opts.out = val;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

export function resolveContractExitCode(contractCheck, opts) {
  if (!opts.strict) return 0;
  return contractCheck.ok ? 0 : 1;
}

export function evaluateConsumerSurfaceContract(observed, expected) {
  const failures = [];
  const targetVersion = expected.version;
  const requiredPlatform = expected.platform || CANONICAL_DESKTOP_PLATFORM;

  // 1. Stale latest (GitHub /releases/latest redirect, updater feed, or npm dist-tag)
  if (!observed.releasesLatestLocation?.endsWith(`/tag/v${targetVersion}`)) {
    failures.push(`stale-latest-redirect: expected /tag/v${targetVersion}, got ${observed.releasesLatestLocation || 'none'}`);
  }
  if (observed.npmLatestVersion !== targetVersion) {
    failures.push(`stale-npm-latest: expected ${targetVersion}, got ${observed.npmLatestVersion || 'none'}`);
  }
  if (observed.updater?.version !== targetVersion) {
    failures.push(`stale-updater-latest: expected ${targetVersion}, got ${observed.updater?.version || 'none'}`);
  }

  // 2. Absent architecture in updater feed
  const platEntry = observed.updater?.platforms?.[requiredPlatform];
  if (!platEntry) {
    failures.push(`absent-architecture: required platform ${requiredPlatform} missing from latest.json`);
  }

  // 3. Wrong asset version in updater URL or manifest filenames
  const expectedAppFilename = `Phantom_${targetVersion}_aarch64.app.tar.gz`;
  const expectedCliFilename = `ashlr-phantom-${targetVersion}.tgz`;
  const expectedAppUrl = `https://github.com/ashlrai/phantom/releases/download/v${targetVersion}/${expectedAppFilename}`;
  if (platEntry && platEntry.url !== expectedAppUrl) {
    failures.push(`wrong-asset-version: updater url ${platEntry.url} != ${expectedAppUrl}`);
  }
  if (platEntry && !platEntry.signature) {
    failures.push(`missing-updater-signature: empty signature for ${requiredPlatform}`);
  }
  if (observed.manifest?.app?.filename !== expectedAppFilename) {
    failures.push(`wrong-asset-version: manifest.app.filename ${observed.manifest?.app?.filename} != ${expectedAppFilename}`);
  }
  if (observed.manifest?.cli?.filename !== expectedCliFilename) {
    failures.push(`wrong-asset-version: manifest.cli.filename ${observed.manifest?.cli?.filename} != ${expectedCliFilename}`);
  }

  // 4. Mismatched manifest (version, byte length, or SHA-256 digest mismatch)
  if (observed.manifest?.version !== targetVersion) {
    failures.push(`mismatched-manifest-version: expected ${targetVersion}, got ${observed.manifest?.version || 'none'}`);
  }
  if (typeof observed.actualAppBytes === 'number' && observed.manifest?.app?.bytes !== observed.actualAppBytes) {
    failures.push(`mismatched-manifest-app-bytes: manifest=${observed.manifest?.app?.bytes} actual=${observed.actualAppBytes}`);
  }
  if (typeof observed.actualCliSha256 === 'string' && observed.manifest?.cli?.sha256 !== observed.actualCliSha256) {
    failures.push(`mismatched-manifest-cli-sha256: manifest=${observed.manifest?.cli?.sha256} actual=${observed.actualCliSha256}`);
  }
  if (!observed.manifestSigPresent) {
    failures.push('missing-manifest-signature: manifest.json.sig absent or empty');
  }

  return { ok: failures.length === 0, failures };
}

async function fetchJson(url) {
  const res = await globalThis.fetch(url, { headers: { 'User-Agent': 'phantom-consumer-contract/1' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return res.json();
}

async function fetchHead(url, follow = true) {
  const res = await globalThis.fetch(url, { method: 'HEAD', redirect: follow ? 'follow' : 'manual', headers: { 'User-Agent': 'phantom-consumer-contract/1' } });
  return {
    status: res.status,
    location: res.headers.get('location') || null,
    finalUrl: res.url,
    contentLength: Number(res.headers.get('content-length') || 0),
  };
}

async function main() {
  const opts = parseContractCliArgs(process.argv.slice(2));
  const outPath = opts.out;
  const observedAt = new Date().toISOString();

  const npmLatest = await fetchJson('https://registry.npmjs.org/@ashlr%2Fphantom/latest');
  const ver = opts.version || npmLatest.version;
  const latestHead = await fetchHead('https://github.com/ashlrai/phantom/releases/latest', false);
  const updater = await fetchJson('https://github.com/ashlrai/phantom/releases/latest/download/latest.json');
  const baseDl = `https://github.com/ashlrai/phantom/releases/download/v${ver}`;
  const manifest = await fetchJson(`${baseDl}/manifest.json`);
  const manifestSig = await fetchHead(`${baseDl}/manifest.json.sig`, true);
  const appHead = await fetchHead(`${baseDl}/Phantom_${ver}_aarch64.app.tar.gz`, true);
  const cliRes = await globalThis.fetch(`${baseDl}/ashlr-phantom-${ver}.tgz`, { headers: { 'User-Agent': 'phantom-consumer-contract/1' } });
  const cliBytes = Buffer.from(await cliRes.arrayBuffer());
  const actualCliSha256 = createHash('sha256').update(cliBytes).digest('hex');

  const npmTgzRes = await globalThis.fetch(npmLatest.dist.tarball, { headers: { 'User-Agent': 'phantom-consumer-contract/1' } });
  const npmTgzBytes = Buffer.from(await npmTgzRes.arrayBuffer());
  const npmSriActual = `sha512-${createHash('sha512').update(npmTgzBytes).digest('base64')}`;

  // Probe phm.dev, verse.ashlr.ai, and MCP Registry
  const phmHomeHtml = await (await globalThis.fetch('https://phm.dev/')).text();
  const phmMacMatch = phmHomeHtml.match(/https:\/\/github\.com\/ashlrai\/phantom\/releases\/download\/v([0-9.]+)\/Phantom_[0-9.]+_aarch64\.app\.tar\.gz/);
  const phmInstallSh = await fetchHead('https://phm.dev/install.sh', false);
  const phmInstallPs1 = await fetchHead('https://phm.dev/install.ps1', false);
  const phmLatestJson = await fetchHead('https://phm.dev/latest.json', false);
  const verseLlmsFull = await (await globalThis.fetch('https://verse.ashlr.ai/llms-full.txt')).text();
  const versePkgMatch = verseLlmsFull.match(/Package: `@ashlr\/phantom` v([0-9.]+)\./);
  const mcpReg = await fetchJson('https://registry.modelcontextprotocol.io/v0/servers?search=ashlrai/phantom');
  const phantomMcpEntry = (mcpReg.servers || []).find((s) => s.server?.name === 'io.github.ashlrai/phantom') || null;

  const contractCheck = evaluateConsumerSurfaceContract(
    {
      releasesLatestLocation: latestHead.location,
      npmLatestVersion: npmLatest.version,
      updater,
      manifest,
      actualAppBytes: appHead.contentLength,
      actualCliSha256,
      manifestSigPresent: manifestSig.status === 200 && manifestSig.contentLength > 0,
    },
    { version: ver, platform: CANONICAL_DESKTOP_PLATFORM }
  );

  const record = {
    schema: 'phantom.publish-to-consumer-surface-contract.v1',
    qualifiesPhantom40: false,
    observedAt,
    checkedInCanonicalChannels: {
      desktopNative: {
        supportedPlatforms: ['darwin-aarch64'],
        unsupportedPlatformsFallback: 'macOS x64, Linux, Windows use npm CLI (@ashlr/phantom) + browser workbench (phm verse); POSIX scripts/install-release.sh, Windows scripts/install.ps1',
        updaterEndpoint: 'https://github.com/ashlrai/phantom/releases/latest/download/latest.json',
        tauriPubkeyComment: 'minisign public key: AA4254FFF4C85B8B',
        sourceManifests: ['desktop/src-tauri/tauri.conf.json', 'src/core/desktop/update-manifest.ts'],
      },
      cliRegistry: { package: '@ashlr/phantom', distTag: 'latest', sourceManifest: 'package.json' },
      mcpRegistry: { serverName: 'io.github.ashlrai/phantom', sourceManifest: 'server.json' },
      websites: {
        phmDev: { url: 'https://phm.dev/', sourceRepo: 'ashlrai/phantom-secrets', sourceFile: 'apps/web/src/lib/workbench-release.json' },
        verseSite: { url: 'https://verse.ashlr.ai/', sourceRepo: 'ashlrai/phantom', sourceGenerator: 'scripts/generate-site-llms.mjs' },
      },
    },
    liveSurfaces: {
      npmLatest: {
        url: 'https://registry.npmjs.org/@ashlr/phantom/latest',
        expectedVersion: ver,
        observedVersion: npmLatest.version,
        evidenceClass: 'cryptographic-digest-and-attestation',
        shasum: npmLatest.dist.shasum,
        sriSha512Verified: npmSriActual === npmLatest.dist.integrity,
        hasAttestations: Boolean(npmLatest.dist.attestations),
      },
      githubReleaseAndManifest: {
        url: `https://github.com/ashlrai/phantom/releases/tag/v${ver}`,
        releasesLatestRedirect: latestHead.location,
        expectedVersion: ver,
        observedVersion: manifest.version,
        platform: CANONICAL_DESKTOP_PLATFORM,
        evidenceClass: 'cryptographic-digest-and-minisign-sig-presence',
        appBytesMatch: manifest.app?.bytes === appHead.contentLength,
        cliSha256Verified: manifest.cli?.sha256 === actualCliSha256,
        manifestSigPresent: manifestSig.status === 200 && manifestSig.contentLength > 0,
      },
      tauriUpdaterFeed: {
        url: 'https://github.com/ashlrai/phantom/releases/latest/download/latest.json',
        expectedVersion: ver,
        observedVersion: updater.version,
        platforms: Object.keys(updater.platforms || {}),
        evidenceClass: 'signed-updater-metadata',
        hasSignature: Boolean(updater.platforms?.['darwin-aarch64']?.signature),
      },
      phmDev: {
        url: 'https://phm.dev/',
        expectedVersion: ver,
        observedVersion: phmMacMatch ? phmMacMatch[1] : null,
        status: phmMacMatch?.[1] === ver ? 'in-sync' : 'stale-presentation',
        evidenceClass: 'metadata-only-html',
        exactSourceTrace: 'ashlrai/phantom-secrets:apps/web/src/lib/workbench-release.json (#1680 blocked on .gitleaksignore)',
        unsupportedOrRetiredRoutes: {
          'install.sh': { httpStatus: phmInstallSh.status, expected: 410, reason: 'Deliberate anti-pipe-to-shell refusal' },
          'install.ps1': { httpStatus: phmInstallPs1.status, expected: 410, reason: 'Deliberate anti-pipe-to-shell refusal' },
          'latest.json': { httpStatus: phmLatestJson.status, expected: 404, reason: 'Canonical updater feed lives on GitHub Releases' },
        },
      },
      verseAshlrAi: {
        url: 'https://verse.ashlr.ai/llms-full.txt',
        expectedPublishedVersion: ver,
        observedVersion: versePkgMatch ? versePkgMatch[1] : null,
        status: versePkgMatch?.[1] === ver ? 'in-sync' : 'ahead-of-published-source-version',
        evidenceClass: 'metadata-only-text',
        exactSourceTrace: 'ashlrai/phantom:scripts/generate-site-llms.mjs (prints package.json source version as Package: @ashlr/phantom v<ver>.)',
      },
      mcpRegistry: {
        url: 'https://registry.modelcontextprotocol.io/v0/servers?search=ashlrai/phantom',
        expectedServerName: 'io.github.ashlrai/phantom',
        observed: Boolean(phantomMcpEntry),
        status: phantomMcpEntry ? 'published' : 'not-yet-published',
        evidenceClass: 'registry-metadata',
        exactSourceTrace: 'ashlrai/phantom:server.json',
      },
    },
    corePublishToConsumerContract: contractCheck,
    ownershipBoundary: {
      prePublish: [
        'Release owner (@masonwyatt23): Windows install-smoke workflow PR, held PRs (#12821/#12742/#12751), Release-As: 4.0.0 commit',
        'GitHub Actions (auto-tag.yml + Attest CI build): exact-SHA v4.0.0 tag & build attestation',
      ],
      publishAndSign: [
        'Mac signing host (~/.ashlr-runs/bin/release-sign.sh): Apple Developer ID codesign/notarization + 7-asset upload + latest.json',
        'GitHub Actions (publish-canonical-npm.yml + finalize-github-release.yml): npm @latest promotion + /releases/latest cutover',
      ],
      postPublishAndWebsiteDeploy: [
        'Security owner / @masonwyatt23: prune unreachable .gitleaksignore commit 78fe79d677 in ashlrai/phantom-secrets -> merge #1681, refresh #1680 to 4.0.0, governed phm.dev deploy',
        'Release operator: run verify-consumer-surface-contract.mjs + rehearsal-release-acceptance.mjs --version 4.0.0 --rollback-version 3.30.135',
      ],
    },
  };

  const json = `${JSON.stringify(record, null, 2)}\n`;
  if (outPath) writeFileSync(outPath, json, 'utf8');
  process.stdout.write(json);
  process.exitCode = resolveContractExitCode(contractCheck, opts);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
