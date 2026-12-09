import { describe, expect, it } from 'vitest';
import {
  CANONICAL_DESKTOP_PLATFORM,
  evaluateConsumerSurfaceContract,
} from '../scripts/verify-consumer-surface-contract.mjs';

function validObserved(version = '4.0.0') {
  return {
    releasesLatestLocation: `https://github.com/ashlrai/phantom/releases/tag/v${version}`,
    npmLatestVersion: version,
    updater: {
      version,
      platforms: {
        'darwin-aarch64': {
          url: `https://github.com/ashlrai/phantom/releases/download/v${version}/Phantom_${version}_aarch64.app.tar.gz`,
          signature: 'dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZQ==',
        },
      },
    },
    manifest: {
      version,
      app: { filename: `Phantom_${version}_aarch64.app.tar.gz`, bytes: 85_000_000 },
      cli: { filename: `ashlr-phantom-${version}.tgz`, sha256: 'a'.repeat(64) },
    },
    actualAppBytes: 85_000_000,
    actualCliSha256: 'a'.repeat(64),
    manifestSigPresent: true,
  };
}

describe('publish-to-consumer surface contract', () => {
  it('passes on a coherent synthetic public-release contract', () => {
    const res = evaluateConsumerSurfaceContract(validObserved('4.0.0'), {
      version: '4.0.0',
      platform: CANONICAL_DESKTOP_PLATFORM,
    });
    expect(res).toEqual({ ok: true, failures: [] });
  });

  it('fails closed on stale latest redirect, npm dist-tag, or updater feed version', () => {
    const obs = validObserved('4.0.0');
    obs.releasesLatestLocation = 'https://github.com/ashlrai/phantom/releases/tag/v3.30.135';
    obs.npmLatestVersion = '3.30.135';
    obs.updater.version = '3.30.135';
    const res = evaluateConsumerSurfaceContract(obs, { version: '4.0.0' });
    expect(res.ok).toBe(false);
    expect(res.failures.some((f: string) => f.startsWith('stale-latest-redirect:'))).toBe(true);
    expect(res.failures.some((f: string) => f.startsWith('stale-npm-latest:'))).toBe(true);
    expect(res.failures.some((f: string) => f.startsWith('stale-updater-latest:'))).toBe(true);
  });

  it('fails closed on absent architecture in updater feed', () => {
    const res = evaluateConsumerSurfaceContract(validObserved('4.0.0'), {
      version: '4.0.0',
      platform: 'linux-x86_64',
    });
    expect(res.ok).toBe(false);
    expect(res.failures.some((f: string) => f.startsWith('absent-architecture:'))).toBe(true);
  });

  it('fails closed on wrong asset version in updater URL and manifest filenames', () => {
    const obs = validObserved('4.0.0');
    obs.updater.platforms['darwin-aarch64'].url =
      'https://github.com/ashlrai/phantom/releases/download/v3.30.135/Phantom_3.30.135_aarch64.app.tar.gz';
    obs.manifest.app.filename = 'Phantom_3.30.135_aarch64.app.tar.gz';
    obs.manifest.cli.filename = 'ashlr-phantom-3.30.135.tgz';
    const res = evaluateConsumerSurfaceContract(obs, { version: '4.0.0' });
    expect(res.ok).toBe(false);
    expect(res.failures.filter((f: string) => f.startsWith('wrong-asset-version:'))).toHaveLength(3);
  });

  it('fails closed on mismatched manifest version, byte size, SHA-256, or missing .sig', () => {
    const obs = validObserved('4.0.0');
    obs.manifest.version = '3.30.135';
    obs.actualAppBytes = 99_999_999;
    obs.actualCliSha256 = 'b'.repeat(64);
    obs.manifestSigPresent = false;
    const res = evaluateConsumerSurfaceContract(obs, { version: '4.0.0' });
    expect(res.ok).toBe(false);
    expect(res.failures.some((f: string) => f.startsWith('mismatched-manifest-version:'))).toBe(true);
    expect(res.failures.some((f: string) => f.startsWith('mismatched-manifest-app-bytes:'))).toBe(true);
    expect(res.failures.some((f: string) => f.startsWith('mismatched-manifest-cli-sha256:'))).toBe(true);
    expect(res.failures.some((f: string) => f.startsWith('missing-manifest-signature:'))).toBe(true);
  });
});

describe('consumer surface contract CLI options and strict exit code', () => {
  it('defaults to advisory mode with exit 0 even when contract fails', async () => {
    const { parseContractCliArgs, resolveContractExitCode } = await import(
      '../scripts/verify-consumer-surface-contract.mjs'
    );
    const opts = parseContractCliArgs([]);
    expect(opts).toEqual({ version: null, strict: false, out: null });
    expect(resolveContractExitCode({ ok: false, failures: ['stale-npm-latest: expected 4.0.0, got 3.30.135'] }, opts)).toBe(0);
  });

  it('supports explicit --version target with --strict returning exit 1 on mismatch and 0 on match', async () => {
    const { parseContractCliArgs, resolveContractExitCode } = await import(
      '../scripts/verify-consumer-surface-contract.mjs'
    );
    const opts = parseContractCliArgs(['--version', '4.0.0', '--strict', '--out', 'proof.json']);
    expect(opts).toEqual({ version: '4.0.0', strict: true, out: 'proof.json' });
    const mismatch = evaluateConsumerSurfaceContract(validObserved('3.30.135'), { version: '4.0.0' });
    expect(mismatch.ok).toBe(false);
    expect(resolveContractExitCode(mismatch, opts)).toBe(1);
    const match = evaluateConsumerSurfaceContract(validObserved('4.0.0'), { version: '4.0.0' });
    expect(match.ok).toBe(true);
    expect(resolveContractExitCode(match, opts)).toBe(0);
  });

  it('rejects malformed --version values and unknown flags before network access', async () => {
    const { parseContractCliArgs } = await import('../scripts/verify-consumer-surface-contract.mjs');
    expect(() => parseContractCliArgs(['--version', 'v4.0.0'])).toThrow(/Invalid --version/);
    expect(() => parseContractCliArgs(['--version', '4.0'])).toThrow(/Invalid --version/);
    expect(() => parseContractCliArgs(['--bogus'])).toThrow(/Unknown argument/);
    expect(() => parseContractCliArgs(['--out'])).toThrow(/Missing value for --out/);
    expect(() => parseContractCliArgs(['--out', '--strict'])).toThrow(/Missing value for --out/);
    expect(() => parseContractCliArgs(['--out', '--version', '4.0.0'])).toThrow(/Missing value for --out/);
  });
});
