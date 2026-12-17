/**
 * Durable fleet grant (Mason, 2026-12-14): a `signed-release` standing grant
 * keeps working across publisher-signed updates and nothing else.
 *
 * The release record is the signed update manifest kept beside a managed
 * release (`<base>/release-records/<rev>.json`). These tests cover that only
 * a record which verifies against the updater key AND names the release's own
 * revision, version and freshly re-hashed authority surface ever attests it;
 * that the deploy gate lets a signed candidate install without a
 * re-approval; and that the ledger records each carry once and turns its
 * version into a floor.
 *
 * The commissioned updater key's private half is not available to tests, so
 * update-trust.js is replaced by a disposable in-memory key. Nothing here
 * reads or writes the real home directory.
 */
import { createHash, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const testKeyReady = vi.hoisted(async () => {
  // In-memory, test-only minisign key; never the commissioned publisher key.
  const crypto = await import('node:crypto');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const keyId = Buffer.from('0123456789abcdef', 'hex');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const encoded = Buffer.concat([Buffer.from('Ed'), keyId, raw]).toString('base64');
  return { privateKey, keyId, publicKey: Buffer.from(`untrusted comment: disposable test key\n${encoded}\n`).toString('base64') };
});

vi.mock('../src/core/desktop/update-trust.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/core/desktop/update-trust.js')>();
  const key = await testKeyReady;
  return {
    ...original,
    getDesktopUpdateTrustForProfile: (name: Parameters<typeof original.getDesktopUpdateTrustForProfile>[0]) => ({
      ...original.getDesktopUpdateTrustForProfile(name),
      publicKey: key.publicKey,
    }),
  };
});

import { canonicalJson } from '../src/core/authority/canonical-json.js';
import { decideDeploy } from '../src/core/authority/deploy-gate.js';
import { recordStandingTransitions, type StandingEvaluation } from '../src/core/authority/effective-config.js';
import { appendLedger, ledgerSnapshot, resetLedgerCachesForTest } from '../src/core/authority/ledger.js';
import {
  recordReleaseAttestation,
  releaseRecordPath,
  resetSurfaceCachesForTest,
  verifyAuthoritySurfaceAt,
  verifyReleaseAttestation,
  type AuthoritySurfaceManifestV1,
} from '../src/core/authority/surface.js';
import { grantExpiryMs, grantLiveAt } from '../src/core/authority/types.js';
import { makeGrant, withTempHome } from './helpers/authority-310b.js';

interface SurfaceScript {
  computeAuthoritySurface(opts: { packageRoot: string; roots?: readonly string[]; ts?: typeof ts }): Promise<AuthoritySurfaceManifestV1>;
}
const script = (await import(pathToFileURL(join(import.meta.dirname, '..', 'scripts', 'authority-surface.mjs')).href)) as SurfaceScript;

const testKey = await testKeyReady;
const REVISION = 'a'.repeat(40);
const VERSION = '4.1.0';

function minisign(data: Uint8Array, comment = 'test-only signature'): string {
  const signed = sign(null, createHash('blake2b512').update(data).digest(), testKey.privateKey);
  const global = sign(null, Buffer.concat([signed, Buffer.from(comment)]), testKey.privateKey);
  return Buffer.from(`untrusted comment: test only\n${Buffer.concat([Buffer.from('ED'), testKey.keyId, signed]).toString('base64')}\ntrusted comment: ${comment}\n${global.toString('base64')}\n`).toString('base64');
}

/** A canonical-v2 paired manifest (the shape the release workflow signs). */
function manifestText(over: { version?: string; revision?: string; surface: string }): string {
  const version = over.version ?? VERSION;
  const bytes = Buffer.from('test-only artifact');
  const sha = createHash('sha256').update(bytes).digest('hex');
  const artifact = { bytes: bytes.length, sha256: sha, signature: minisign(bytes) };
  const url = (name: string) => `https://github.com/ashlrai/phantom/releases/download/v${version}/${name}`;
  const app = `Phantom_${version}_aarch64.app.tar.gz`;
  const cli = `ashlr-phantom-${version}.tgz`;
  return canonicalJson({
    schemaVersion: 2, kind: 'phantom-paired-release', channel: 'stable', platform: 'darwin-aarch64', version,
    repository: { nameWithOwner: 'ashlrai/phantom', repositoryId: 1263526319, repositoryNodeId: 'R_kgDOS0_hrw', ownerId: 258113726, ownerLogin: 'ashlrai', defaultBranch: 'master' },
    source: { revision: over.revision ?? REVISION, tree: 'b'.repeat(40) }, authoritySurfaceDigest: over.surface,
    app: { ...artifact, filename: app, url: url(app), bundleIdentifier: 'ai.ashlr.desktop', executable: 'ashlr-desktop', inventorySha256: 'd'.repeat(64), signer: 'E'.repeat(40) },
    cli: { ...artifact, filename: cli, url: url(cli), packageName: '@ashlr/phantom', binName: 'ashlr' },
    qualification: {
      manifestSha256: 'e'.repeat(64), archiveSha256: 'f'.repeat(64), packageSha256: sha, qualificationSha256: '1'.repeat(64),
      producer: { runId: 10, runAttempt: 1, eventSha: 'f'.repeat(40) },
      attestor: { revision: 'c'.repeat(40), runId: 11, runAttempt: 1 },
      audit: { revision: over.revision ?? REVISION, runId: 12, runAttempt: 1 },
    },
  });
}

function envelope(over: { version?: string; revision?: string; surface: string }) {
  const text = manifestText(over);
  return { manifestText: text, signature: minisign(Buffer.from(text)) };
}

let base: string;
let release: string;
let home: { restore: () => void } | null = null;

function put(rel: string, text: string): void {
  const path = join(release, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

async function buildSurface(): Promise<string> {
  const built = await script.computeAuthoritySurface({ packageRoot: release, roots: ['dist/core/authority/standing-grant.js'], ts });
  writeFileSync(join(release, 'dist', 'authority-surface.json'), `${JSON.stringify(built, null, 2)}\n`);
  return built.digest;
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'signed-release-')));
  release = join(base, 'releases', REVISION);
  mkdirSync(release, { recursive: true });
  put('package.json', `{"name":"@ashlr/phantom","version":"${VERSION}"}\n`);
  put('dist/core/authority/standing-grant.js', 'export const grant = 1;\n');
  resetSurfaceCachesForTest();
  resetLedgerCachesForTest();
  home = withTempHome('signed-release-home-');
});

afterEach(() => {
  resetLedgerCachesForTest();
  resetSurfaceCachesForTest();
  home?.restore();
  home = null;
  rmSync(base, { recursive: true, force: true });
});

describe('release records: only a signed statement about exactly this release', () => {
  it('keeps the record beside the release and attests revision, version and surface', async () => {
    const surface = await buildSurface();
    expect(releaseRecordPath(release)).toBe(join(base, 'release-records', `${REVISION}.json`));
    const recorded = recordReleaseAttestation(release, envelope({ surface }));
    expect(recorded).toEqual({ surfaceDigest: surface, version: VERSION, revision: REVISION });
    expect(JSON.parse(readFileSync(releaseRecordPath(release)!, 'utf8'))).toEqual({ manifestText: manifestText({ surface }), signature: expect.any(String) });
    expect(verifyReleaseAttestation(release, surface)).toEqual(recorded);
    // The caller's digest is the one it just re-derived: any other digest is no attestation.
    expect(verifyReleaseAttestation(release, 'e'.repeat(64))).toBeNull();
  });

  it('writes nothing for a record that does not verify', async () => {
    const surface = await buildSurface();
    const good = envelope({ surface });
    const refused = [
      { ...good, signature: minisign(Buffer.from(`${good.manifestText} `)) }, // signature over other bytes
      envelope({ surface: 'e'.repeat(64) }), // other authority code
      envelope({ surface, revision: 'c'.repeat(40) }), // another release's record
      envelope({ surface, version: '4.2.0' }), // version the package does not carry
    ];
    for (const record of refused) expect(recordReleaseAttestation(release, record)).toBeNull();
    expect(existsSync(releaseRecordPath(release)!)).toBe(false);
  });

  it('a local edit to the authority code voids the record', async () => {
    const surface = await buildSurface();
    expect(recordReleaseAttestation(release, envelope({ surface }))).not.toBeNull();
    put('dist/core/authority/standing-grant.js', 'export const grant = 2;\n');
    expect(verifyAuthoritySurfaceAt(release, 'running', { fresh: true })).toMatchObject({ ok: false, code: 'file-changed' });
    // Re-signing the manifest step is impossible without the key, and the rebuilt digest is not the signed one.
    const rebuilt = await buildSurface();
    expect(rebuilt).not.toBe(surface);
    expect(verifyReleaseAttestation(release, rebuilt)).toBeNull();
  });

  it('a hand-written or tampered record is no attestation', async () => {
    const surface = await buildSurface();
    const path = join(base, 'release-records', `${REVISION}.json`);
    mkdirSync(dirname(path), { recursive: true });
    const text = manifestText({ surface });
    writeFileSync(path, JSON.stringify({ manifestText: text, signature: minisign(Buffer.from(text)), extra: true }));
    expect(verifyReleaseAttestation(release, surface)).toBeNull();
    writeFileSync(path, JSON.stringify({ manifestText: text.replace(VERSION, '4.1.1'), signature: minisign(Buffer.from(text)) }));
    expect(verifyReleaseAttestation(release, surface)).toBeNull();
    writeFileSync(path, 'not json');
    expect(verifyReleaseAttestation(release, surface)).toBeNull();
  });

  it('only managed releases have records (npm global installs and checkouts stay surface-bound)', async () => {
    const unmanaged = join(base, 'lib', 'node_modules', '@ashlr', 'phantom');
    expect(releaseRecordPath(unmanaged)).toBeNull();
    expect(releaseRecordPath(join(base, 'releases', 'not-a-revision'))).toBeNull();
    const surface = await buildSurface();
    expect(verifyReleaseAttestation(unmanaged, surface)).toBeNull();
  });
});

describe('deploy gate and ledger', () => {
  it('a signed candidate under a signed-release grant installs with no re-approval; nothing else changes', () => {
    const different = { candidateDigest: 'a'.repeat(64), grantDigest: 'b'.repeat(64) };
    expect(decideDeploy({ ...different, windowOpen: false, carries: true })).toEqual({ action: 'install', reapprove: false });
    expect(decideDeploy({ ...different, windowOpen: false })).toEqual({ action: 'queue', code: 'authority-bump' });
    expect(decideDeploy({ ...different, windowOpen: true, carries: false })).toEqual({ action: 'install', reapprove: true });
  });

  it('records each carry once and makes its version the floor; a new acceptance resets it', () => {
    const grant = makeGrant({ expiresAt: null, surfacePolicy: 'signed-release' });
    const evaluation = (version: string, digest: string) => ({
      grant,
      grantState: 'active',
      carried: { surfaceDigest: digest, version, revision: REVISION },
      ledger: { chain: 'ok', head: null, brokenAtSeq: null, reason: null },
    }) as unknown as StandingEvaluation;
    recordStandingTransitions(evaluation('4.1.0', 'c'.repeat(64)));
    recordStandingTransitions(evaluation('4.1.0', 'c'.repeat(64)));
    recordStandingTransitions(evaluation('4.2.0', 'd'.repeat(64)));
    const carried = ledgerSnapshot('prefix').index.carried.get(grant.grantId);
    expect(carried?.versions).toEqual(['4.1.0', '4.2.0']);
    expect([...(carried?.digests ?? [])]).toEqual(['c'.repeat(64), 'd'.repeat(64)]);
    // A durable grant never writes grant:expired.
    recordStandingTransitions({ ...evaluation('4.2.0', 'd'.repeat(64)), grantState: 'expired' } as StandingEvaluation);
    expect(ledgerSnapshot('prefix').index.expiredGrantIds.has(grant.grantId)).toBe(false);
    // Accepting the grant (again) on a signed release seeds the floor with that release.
    appendLedger({
      kind: 'grant:accepted', actor: 'mason', grantId: grant.grantId, repo: null,
      data: {
        grantId: grant.grantId, grantSeq: grant.grantSeq, keyId: grant.keyId, issuedAt: grant.issuedAt, expiresAt: null,
        authoritySurfaceDigest: grant.authoritySurfaceDigest, stageIds: grant.rollout.stages.map((s) => s.id),
        envelopeDigest: 'f'.repeat(64), releaseVersion: '4.3.0',
      },
    });
    const accepted = ledgerSnapshot('prefix').index;
    expect(accepted.carried.get(grant.grantId)?.versions).toEqual(['4.3.0']);
    expect(accepted.accepted.get(grant.grantId)?.expiresAt).toBeNull();
  });

  it('expiry helpers: null is until revoked, unreadable is never valid', () => {
    expect(grantExpiryMs(null)).toBe(Number.POSITIVE_INFINITY);
    expect(grantLiveAt(null, Date.parse('2099-01-01T00:00:00.000Z'))).toBe(true);
    expect(grantLiveAt('2026-12-14T00:00:00.000Z', Date.parse('2026-12-15T00:00:00.000Z'))).toBe(false);
    expect(grantLiveAt('garbage', 0)).toBe(false);
  });
});

// Keep the disposable key honest: it is not the commissioned key.
it('the test key is not the commissioned updater key', async () => {
  const { UPDATER_PUBLIC_KEY } = await vi.importActual<typeof import('../src/core/desktop/update-trust.js')>('../src/core/desktop/update-trust.js');
  expect(testKey.publicKey).not.toBe(UPDATER_PUBLIC_KEY);
});
