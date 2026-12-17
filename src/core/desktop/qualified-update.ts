/** Installed, signed paired-update consumer. Metadata never substitutes for fresh host admission. */
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { Header } from 'tar';
import { decideDeploy, recordDeployDeferral } from '../authority/deploy-gate.js';
import { evaluateStandingAuthority } from '../authority/effective-config.js';
import {canonicalJson} from '../authority/canonical-json.js';
import { configuredDeployWindowOpen } from '../authority/grant-bounds.js';
import {standingGrantEnvelopeDigest} from '../authority/standing-grant.js';
import type {SignedDesktopUpdateApproval} from '../authority/custody-client.js';
import type {ConsumerApprovalAuthority, ConsumerApprovalRequest} from './consumer-approval.js';
import { recordReleaseAttestation, runningPackageRoot, verifyAuthoritySurfaceAt } from '../authority/surface.js';
import { loadConfigReadOnly } from '../config.js';
import { censusExecutionLeases } from '../sandbox/execution-leases.js';
import { readKillSwitch } from '../sandbox/policy.js';
import { readPinnedRuntimeArchive, extractPinnedRuntimeArchive, type PinnedRuntimeArchiveOptions } from '../local-runtime/archive.js';
import { parseBuildIdentity } from '../build-identity.js';
import { fsyncDirectory } from '../util/durability.js';
import { readDesktopUpdateResident, resumeDesktopUpdateResident, type ServiceInstallOptions } from '../daemon/service.js';
import { daemonServiceInstallOptions } from '../daemon/service-config.js';
import { loadConfigReadOnlyStrict } from '../config.js';
import { inspectManagedResidentRuntime } from './managed-resident-runtime.js';
import { beginDesktopUpdateInterlock, beginDesktopUpdateLocalReleasePause, desktopUpdateInterlockPresent, ownsDesktopUpdateInterlock, releaseDesktopUpdateInterlock, type DesktopUpdateInterlock } from './update-interlock.js';
import { getDesktopUpdateTrust, getDesktopUpdateTrustForProfile } from './update-trust.js';
import { readDesktopHostInterlockCensus, type DesktopHostInterlockCensus } from './host-update-interlock.js';
import { verifyCompatibleUpdateManifest, desktopUpdateProfileForPackage, verifyMinisign, verifyUpdateBundleRecord, type UpdateTrust, type CompatibleUpdateManifest, type UpdateArtifact, type UpdateEnvelope } from './update-manifest.js';

export type DesktopUpdateState = 'waiting-native-exit' | 'ready' | 'blocked' | 'applied' | 'rollback-held' | 'rolled-back';
export interface DesktopUpdateResult {
  schema: 'phantom-desktop-update-result/v1'; state: DesktopUpdateState;
  version: string | null; reason: string | null; requiresReapproval: boolean;
}
export interface UpdateAdmission {
  grantId: string | null; envelopeDigest: string | null; surfaceDigest: string | null;
  active: boolean; stop: boolean; leaseCount: number; unknownLeases: number;
  grantState?: string;
  /** The grant's surfacePolicy is `signed-release`: a publisher-signed candidate keeps it (no re-approval). */
  carriesSignedReleases?: boolean;
}
export interface NativeUpdateParent { pid: number; ppid: number; started: string; executable: string }
export interface DesktopUpdateDependencies {
  home: string; platform: NodeJS.Platform; architecture: string; packageRoot: string | null; trust: UpdateTrust | null;
  admission(surface?: 'installed'): UpdateAdmission;
  hostCensus?(timeoutMs?: number): DesktopHostInterlockCensus;
  queuedWork?(): boolean | null;
  monotonicNow?(): number;
  currentPackageRoot(): string | null;
  captureParent(): NativeUpdateParent | null;
  /** Absent means the authority window is closed. */
  authorityWindowOpen?(): boolean;
  verifyParent(parent: NativeUpdateParent, manifest: CompatibleUpdateManifest): Promise<boolean>;
  parentState(parent: NativeUpdateParent): 'same' | 'gone' | 'changed' | 'unknown';
  now(): number; sleep(ms: number): Promise<void>;
  download(url: string, maximum: number): Promise<Buffer>;
  residentQuiescent?(): Promise<boolean>;
  ownedResident?(): UpdateResident | null;
  operatorStop?(): 'active' | 'inactive' | 'unknown';
  resumeOwned?(capability: unknown, consume: (value: unknown) => UpdateResume | null): Promise<boolean>;
  /** Internal test seam; the CLI never accepts an alternate implementation. */
  transaction?(): Promise<TransactionModule>;
}

type UpdateResident = NonNullable<ReturnType<typeof readDesktopUpdateResident>> & { previous: ServiceInstallOptions };
interface UpdateResume extends Pick<UpdateResident, 'previous' | 'dev' | 'ino' | 'ctimeMs'> {
  readonly next: ServiceInstallOptions;
  readonly pid: number;
  readonly processStart: string;
  check(): boolean;
  release(): boolean;
}
const updateResumes = new WeakMap<object, UpdateResume>();
const productionDeps = new WeakSet<DesktopUpdateDependencies>();

function consumeResume(capabilities: WeakMap<object, UpdateResume>, capability: unknown): UpdateResume | null {
  if (typeof capability !== 'object' || !capability) return null;
  const resume = capabilities.get(capability);
  capabilities.delete(capability);
  return resume?.check() ? resume : null;
}

export function consumeDesktopUpdateResume(capability: unknown): UpdateResume | null {
  return consumeResume(updateResumes, capability);
}

function supportsOwnedPause(deps: DesktopUpdateDependencies, admission: UpdateAdmission, host = deps.hostCensus?.(), approved = false): boolean {
  if (deps.platform !== 'darwin' || !deps.ownedResident || deps.operatorStop?.() !== 'inactive' || desktopUpdateInterlockPresent(deps.home) ||
      admission.stop || !admission.surfaceDigest || (!approved && (!admission.active || !admission.grantId || !admission.envelopeDigest))) return false;
  return host?.state === 'absent' || host?.state === 'supported';
}
const ACTIVITY_MAX_DEFER_MS = 5 * 60_000;
const OWNED_PAUSE_CAP_MS = 30_000;
const SWITCH_RESERVE_MS = 10_000;
const ID = /^[a-f0-9]{32}$/;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
class Held extends Error { constructor(readonly reason: string) { super(reason); } }
function hold(reason: string): never { throw new Held(reason); }
const result = (state: DesktopUpdateState, version: string | null, reason: string | null, requiresReapproval = false): DesktopUpdateResult =>
  ({schema: 'phantom-desktop-update-result/v1', state, version, reason, requiresReapproval});

/** Opaque IDs only; caller paths and HOME environment variables are never admitted. */
export function desktopUpdateStagePath(home: string, stageId: string): string {
  if (!ID.test(stageId) || resolve(home) !== home) hold('invalid-stage');
  return join(home, '.ashlr', 'updates', 'staged', stageId);
}
function directory(path: string, privateMode = true): fs.Stats {
  const stat = fs.lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() ||
      (stat.mode & 0o022) !== 0 || privateMode && (stat.mode & 0o077) !== 0) hold('unsafe-stage');
  return stat;
}
function safeAncestors(home: string, path: string): void {
  if (!path.startsWith(home + '/')) hold('unsafe-stage');
  directory(home, false);
  let at = home;
  for (const part of path.slice(home.length + 1).split('/')) { at = join(at, part); directory(at); }
}
function same(a: fs.Stats, b: fs.Stats): boolean {
  return ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeMs', 'ctimeMs'].every(key => a[key as keyof fs.Stats] === b[key as keyof fs.Stats]);
}
function readOwnedBytes(path: string, maximum: number, allowEmpty: boolean, privateMode: boolean): Buffer {
  const named = fs.lstatSync(path);
  if (!named.isFile() || named.nlink !== 1 || named.uid !== process.getuid?.() ||
      named.size < (allowEmpty ? 0 : 1) || named.size > maximum || (named.mode & (privateMode ? 0o077 : 0o022)) !== 0) hold(privateMode ? 'unsafe-stage' : 'installed-current-unverified');
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!same(named, fs.fstatSync(fd))) hold(privateMode ? 'stage-changed' : 'installed-current-unverified');
    const data = fs.readFileSync(fd);
    if (data.length !== named.size || !same(named, fs.fstatSync(fd)) || !same(named, fs.lstatSync(path))) hold(privateMode ? 'stage-changed' : 'installed-current-unverified');
    return data;
  } finally { fs.closeSync(fd); }
}
// Stage bytes remain private0600. Existing installed npm files can be0644 or
// executable0755, while ownership, no-follow, nonwritable and stability checks stay strict.
const bytes = (path: string, maximum: number, allowEmpty = false) => readOwnedBytes(path, maximum, allowEmpty, true);
const installedBytes = (path: string, maximum: number, allowEmpty = false) => readOwnedBytes(path, maximum, allowEmpty, false);
/**
 * Keep the signed manifest beside the release so a signed-release grant
 * carries to it after the resident restarts. Best effort: without the record
 * the grant pauses on the new release (fail closed), it never widens.
 */
export function keepReleaseRecord(destination: string, envelope: UpdateEnvelope | undefined):void {
  if (!envelope) return;
  try { recordReleaseAttestation(destination, envelope); } catch { /* fail closed: the grant pauses instead */ }
}
function validateArtifact(data: Buffer, artifact: UpdateArtifact, trust: UpdateTrust): void {
  if (data.length !== artifact.bytes || sha(data) !== artifact.sha256) hold('artifact-mismatch');
  verifyMinisign(data, artifact.signature, trust.publicKey);
}
function readStage(stageId: string, deps: DesktopUpdateDependencies, consumer = false): {stage: string; manifest: CompatibleUpdateManifest; digest: string; envelope: UpdateEnvelope; app: Buffer; entries: readonly AppEntry[]; identity: fs.Stats; consumer: boolean} {
  if (!deps.trust) hold('trust-not-commissioned');
  if (deps.platform !== 'darwin' || deps.architecture !== 'arm64' || !deps.packageRoot) hold('unsupported-installed-runtime');
  const nativeStage = desktopUpdateStagePath(deps.home, stageId);
  const stage = consumer ? join(deps.home, '.ashlr', 'updates', 'consumer-staging', `upgrade-${stageId}`) : nativeStage;
  safeAncestors(deps.home, stage); const identity = directory(stage);
  const encoded = bytes(join(stage, 'manifest.json'), 64 * 1024);
  const text = encoded.toString('utf8'); if (!Buffer.from(text).equals(encoded)) hold('verification-failed');
  const signature = bytes(join(stage, 'manifest.sig'), 8192).toString('utf8');
  const verified = verifyCompatibleUpdateManifest({manifestText: text, signature}, deps.trust);
  const app = bytes(join(stage, 'app.tar.gz'), verified.manifest.app.bytes);
  validateArtifact(app, verified.manifest.app, deps.trust);
  const entries = inspectSignedAppArchive(app);
  const record = entries.find(entry => entry.path === 'Phantom.app/Contents/Resources/phantom-release.json' && !entry.directory);
  if (!record || record.data.length > 8192) hold('app-source-unverified');
  try {verifyUpdateBundleRecord(record.data.toString('utf8'), verified.manifest);} catch {hold('app-source-unverified');}
  safeAncestors(deps.home, stage);
  if (!same(identity, directory(stage))) hold('stage-changed');
  return {stage, manifest: verified.manifest, digest: verified.digest, envelope: {manifestText: text, signature}, app, entries, identity, consumer};
}
/** The installed consumer rejects stale stages independently of native discovery. */
function updateMode(deps: DesktopUpdateDependencies, candidate: CompatibleUpdateManifest): 'paired'|'app-only' {
  const root = deps.packageRoot;
  if (!root || deps.currentPackageRoot() !== root) hold('running-current-mismatch');
  const identity = parseBuildIdentity(installedBytes(join(root, 'dist', 'build-identity.json'), 64 * 1024).toString('utf8'));
  if (!identity || identity.dirty || identity.provenance !== 'git' || !identity.packageVersion || !/^\d+\.\d+\.\d+$/.test(identity.packageVersion)) hold('current-version-unverified');
  let currentProfile: ReturnType<typeof desktopUpdateProfileForPackage>;
  try {
    const pkg = JSON.parse(installedBytes(join(root, 'package.json'), 1024 * 1024).toString('utf8')) as {name?: unknown; version?: unknown; type?: unknown; bin?: {ashlr?: unknown}};
    if (pkg.version !== identity.packageVersion || pkg.type !== 'module' || pkg.bin?.ashlr !== 'bin/ashlr') hold('installed-current-unverified');
    currentProfile = desktopUpdateProfileForPackage(pkg.name);
  } catch {hold('installed-current-unverified');}
  if (currentProfile.name === 'canonical-v2' && candidate.schemaVersion === 1) hold('candidate-identity-regression');
  const old = identity.packageVersion.split('.').map(BigInt), next = candidate.version.split('.').map(BigInt);
  const first = next.findIndex((part, i) => part !== old[i]);
  if (first < 0) {
    if (identity.revision !== candidate.source.revision) hold('candidate-not-newer');
    return 'app-only';
  }
  if (next[first]! < old[first]!) hold('candidate-not-newer');
  return 'paired';
}
/**
 * Grant and authority-window check. No installed grant is not permission:
 * consumer upgrade used to become ready in that case, and this check blocks.
 * A closed or unreadable window queues a surface change; it never installs it.
 */
function deployAdmissionReason(a: UpdateAdmission, surface: string | undefined, windowOpen: boolean): string | null {
  if (surface === undefined) return null;
  if (!a.active || !a.grantId || !a.envelopeDigest || !a.surfaceDigest) return 'grant-unavailable';
  // Every candidate here comes from a publisher-signed, verified manifest (readStage).
  const decision = decideDeploy({ candidateDigest: surface, grantDigest: a.surfaceDigest, windowOpen, carries: a.carriesSignedReleases === true });
  if (decision.action === 'queue') {
    recordDeployDeferral({ grantId: a.grantId, candidateDigest: surface, grantDigest: a.surfaceDigest });
    return 'authority-bump-queued';
  }
  return null;
}
function admissionReason(a: UpdateAdmission, surface?: string, windowOpen = false): string | null {
  const deploy = deployAdmissionReason(a, surface, windowOpen);
  if (deploy) return deploy;
  if (!a.stop) return 'stop-required';
  if (a.unknownLeases !== 0 || a.leaseCount !== 0) return 'work-active-or-unknown';
  return null;
}
function workAdmissionReason(deps: DesktopUpdateDependencies, admission: UpdateAdmission, host = deps.hostCensus?.()): string | null {
  const reason = admissionReason(admission);
  if (reason) return reason;
  return host?.state === 'supported' && (host.activeJobs !== 0 || host.unknown !== 0) ? 'work-active-or-unknown' : null;
}
function ownedActivityReason(deps: DesktopUpdateDependencies, staged: ReturnType<typeof readStage>,
  admission: UpdateAdmission, host: DesktopHostInterlockCensus | undefined, approvedAt?: number, approvedSurface?: string): string | null {
  // A signed consumer approval for this candidate surface is the re-approve.
  // Without one, a missing grant or a closed window still blocks.
  if (approvedSurface !== staged.manifest.authoritySurfaceDigest) {
    const deploy = deployAdmissionReason(admission, staged.manifest.authoritySurfaceDigest, deps.authorityWindowOpen?.() ?? false);
    if (deploy) return deploy;
  }
  const work = workAdmissionReason(deps, {...admission, stop:true}, host);
  if (work) return work;
  const age = deps.now() - (approvedAt ?? staged.identity.birthtimeMs);
  return deps.queuedWork && age < ACTIVITY_MAX_DEFER_MS && deps.queuedWork() !== false ?
    'waiting-for-low-activity' : null;
}

function queuedDesktopWork(home: string): boolean | null {
  try {
    const root = join(home, '.ashlr-runs');
    if (!fs.lstatSync(root, {throwIfNoEntry:false})) return false;
    directory(root, false);
    const queue = join(root, 'queue');
    directory(queue, false);
    return ['ready.tsv', 'desktop-update-requeue.tsv'].some(name => {
      try { return Boolean(installedBytes(join(queue, name), 1024 * 1024, true).toString('utf8').trim()); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
    });
  } catch { return null; }
}
function freshAdmission(deps: DesktopUpdateDependencies, expected?: UpdateAdmission, surface?: string): void {
  const now = deps.admission();
  const deploy = deployAdmissionReason(now, surface, deps.authorityWindowOpen?.() ?? false);
  if (deploy) hold(deploy);
  const reason = workAdmissionReason(deps, now);
  if (reason) hold(reason);
  if (expected && (now.grantId !== expected.grantId || now.envelopeDigest !== expected.envelopeDigest || now.surfaceDigest !== expected.surfaceDigest)) hold('authority-changed');
}

export function inspectQualifiedDesktopUpdate(stageId: string, deps: DesktopUpdateDependencies): DesktopUpdateResult {
  let version: string | null = null;
  try {
    const staged = readStage(stageId, deps); version = staged.manifest.version;
    try {bytes(join(staged.stage, 'consumer-attempt.json'), 8192); return result('blocked', version, 'update-attempt-already-recorded');}
    catch (error) {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;}
    updateMode(deps, staged.manifest);
    const windowOpen = deps.authorityWindowOpen?.() ?? false;
    const admission = deps.admission();
    const host = deps.hostCensus?.();
    const surface = staged.manifest.authoritySurfaceDigest;
    const automatic = supportsOwnedPause(deps, admission, host) && Boolean(deps.ownedResident?.()?.runtime.pid);
    const reason = automatic ? ownedActivityReason(deps, staged, admission, host) :
      deployAdmissionReason(admission, surface, windowOpen)
        ?? (!admission.stop ? 'drain-interlock-unsupported' : workAdmissionReason(deps, admission, host));
    const reapprove = windowOpen && admission.surfaceDigest !== surface && admission.carriesSignedReleases !== true;
    return result(reason ? 'blocked' : 'ready', version, reason, reason === 'authority-bump-queued' || reason === 'grant-unavailable' || reapprove);
  } catch (error) { return result('blocked', version, error instanceof Held ? error.reason : 'verification-failed'); }
}

/** Wait only for the exact normally closing native parent; reuse/unknown is a hold, never a kill. */
export async function waitForNativeUpdateParent(parent: NativeUpdateParent, deps: DesktopUpdateDependencies): Promise<void> {
  const deadline = deps.now() + 30_000;
  while (true) {
    const state = deps.parentState(parent);
    if (state === 'gone') return;
    if (state !== 'same') hold('native-parent-changed-or-unknown');
    if (deps.now() >= deadline) hold('native-parent-still-running');
    await deps.sleep(250);
  }
}

interface AppEntry { path: string; mode: number; directory: boolean; data: Buffer }
/** Strict USTAR and file/directory-only interpretation. No PAX, links, devices or system tar. */
export function inspectSignedAppArchive(compressed: Buffer): readonly AppEntry[] {
  const expanded = gunzipSync(compressed, {maxOutputLength: 512 * 1024 * 1024});
  if (expanded.length % 512) hold('unsafe-app-archive');
  const entries: AppEntry[] = []; const names = new Map<string, boolean>(); const spellings = new Map<string, string>(); let at = 0;
  while (at + 512 <= expanded.length) {
    const block = expanded.subarray(at, at + 512); at += 512;
    if (block.every(n => n === 0)) {
      if (expanded.length - at < 512 || !expanded.subarray(at).every(n => n === 0) || !entries.length) hold('unsafe-app-archive');
      for (const required of ['Phantom.app/Contents/Info.plist', 'Phantom.app/Contents/MacOS/ashlr-desktop', 'Phantom.app/Contents/MacOS/ashlr']) if (!names.has(required.toLowerCase()) || names.get(required.toLowerCase())) hold('incomplete-app-archive');
      return entries;
    }
    const h = new Header(block); const name = h.path?.replace(/\/$/, '');
    const isDirectory = h.type === 'Directory';
    if (!h.cksumValid || block.subarray(257, 265).toString('ascii') !== 'ustar\u000000' || h.linkpath ||
        !['File', 'Directory'].includes(h.type ?? '') || !name || name.length > 1024 ||
        !/^Phantom\.app(?:\/[A-Za-z0-9_@+ .-]+)*$/.test(name) || name.split('/').some(p => ['.', '..'].includes(p) || /[. ]$/.test(p)) ||
        !Number.isSafeInteger(h.mode) || (h.mode! & ~0o777) !== 0 || (h.mode! & 0o022) !== 0 ||
        !Number.isSafeInteger(h.size) || h.size! < 0 || h.size! > 256 * 1024 * 1024 || isDirectory && h.size !== 0) hold('unsafe-app-archive');
    const segments = name.split('/');
    for (let i = 1; i <= segments.length; i++) {
      const prefix = segments.slice(0, i).join('/'), folded = prefix.toLowerCase();
      if (spellings.has(folded) && spellings.get(folded) !== prefix) hold('unsafe-app-archive');
      spellings.set(folded, prefix);
    }
    const key = name.toLowerCase();
    if (names.has(key)) hold('unsafe-app-archive');
    for (const [prior, directory] of names) if (key.startsWith(prior + '/') && !directory || prior.startsWith(key + '/') && !isDirectory) hold('unsafe-app-archive');
    names.set(key, isDirectory);
    const end = at + Math.ceil(h.size! / 512) * 512;
    if (end > expanded.length || !expanded.subarray(at + h.size!, end).every(n => n === 0)) hold('unsafe-app-archive');
    entries.push({path: name, mode: h.mode!, directory: isDirectory, data: expanded.subarray(at, at + h.size!)}); at = end;
    if (entries.length > 20_000) hold('unsafe-app-archive');
  }
  hold('unsafe-app-archive');
}
function writeExclusive(path: string, data: Buffer, mode = 0o600): void {
  const fd = fs.openSync(path, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, mode);
  try { fs.writeFileSync(fd, data); fs.fchmodSync(fd, mode); fs.fsyncSync(fd); } finally {fs.closeSync(fd);}
}
function extractApp(entries: readonly AppEntry[], dest: string): string {
  const dirs = new Set([dest]);
  for (const entry of entries) {
    const file = join(dest, entry.path); const parts = entry.path.split('/'); let parent = dest;
    for (const part of parts.slice(0, entry.directory ? undefined : -1)) {
      parent = join(parent, part);
      if (!dirs.has(parent)) { fs.mkdirSync(parent, {mode: 0o700}); dirs.add(parent); }
      directory(parent);
    }
    if (!entry.directory) writeExclusive(file, entry.data, entry.mode);
  }
  // Restore signed inventory modes only after the private tree is complete.
  for (const entry of [...entries].reverse()) if (entry.directory) fs.chmodSync(join(dest, entry.path), entry.mode);
  for (const path of [...dirs].reverse()) fsyncDirectory(path);
  return join(dest, 'Phantom.app');
}

/** Manual maintainer staging shares the installed parser; caller entry arrays are never trusted. */
export function extractSignedAppArchive(compressed: Buffer, destination: string): string {
  directory(destination);
  if (fs.realpathSync(destination) !== destination || fs.readdirSync(destination).length !== 0) hold('unsafe-app-destination');
  return extractApp(inspectSignedAppArchive(compressed), destination);
}

export async function downloadQualifiedUpdateArtifact(url: string, maximum: number): Promise<Buffer> {
  let next = new URL(url);
  for (let redirects = 0; redirects <= 3; redirects++) {
    if (next.protocol !== 'https:' || next.username || next.password || !['github.com', 'release-assets.githubusercontent.com'].includes(next.hostname)) hold('download-origin-refused');
    const response = await fetch(next, {redirect: 'manual', signal: AbortSignal.timeout(120_000), credentials: 'omit'});
    if ([301,302,303,307,308].includes(response.status)) {
      const location = response.headers.get('location'); await response.body?.cancel();
      if (!location) hold('download-failed'); next = new URL(location, next); continue;
    }
    if (!response.ok || !response.body) hold('download-failed');
    const declared = Number(response.headers.get('content-length'));
    if (declared > maximum) {await response.body.cancel(); hold('artifact-size-refused');}
    const chunks: Buffer[] = []; let size = 0; const reader = response.body.getReader();
    try { while (true) { const {value,done} = await reader.read(); if (done) break;
      size += value.length; if (size > maximum) hold('artifact-size-refused'); chunks.push(Buffer.from(value));
    } } finally {await reader.cancel();}
    return Buffer.concat(chunks);
  }
  hold('download-failed');
}

interface Pointer {target: string; [key: string]: unknown}
export interface AppProof {path: string; inventory: string; dev: number; ino: number; signer: string}
interface TransactionIo {
  home: string; clock(): number; sleep(ms: number): Promise<void>; fetchStatus(url: string): Promise<number | null>;
  readCurrentPointer(path: string): Pointer | null; switchCurrentPointer(path: string, before: Pointer | null, target: string): Pointer;
  restoreCurrentPointer(path: string, before: Pointer | null, expected: Pointer): void;
  writeInstallJournal(owner: string, value: {phase: string}): void;
  readBoundedFile(path: string, maximum: number): string;
  exec(bin: string, argv: string[]): {status: number; stdout: string};
  [key: string]: unknown;
}
function requireOlderNativeApp(path: string, target: string, io: TransactionIo): void {
  const read = io.exec('/usr/bin/plutil', ['-extract','CFBundleShortVersionString','raw','-o','-',join(path,'Contents/Info.plist')]);
  const observed = read.stdout.trim();
  if (read.status !== 0 || !/^\d+\.\d+\.\d+$/.test(observed)) hold('app-version-unverified');
  const candidate = target.split('.').map(BigInt), installed = observed.split('.').map(BigInt);
  const first = candidate.findIndex((part,i)=>part!==installed[i]);
  if (first < 0 || candidate[first]! < installed[first]!) hold('candidate-not-newer');
}
interface TransactionModule {
  createLocalAppTransactionIo(options: {packageRoot: string; home: string}): TransactionIo;
  inspectLocalApp(path: string, signer: string, io: TransactionIo): AppProof;
  selectLocalApp(signer: string, io: TransactionIo): AppProof | null;
  installLocalApp(input: Record<string, unknown>, io: TransactionIo): Promise<unknown>;
  inspectLocalAliases(io: TransactionIo): unknown[]; createLocalAliases(aliases: unknown[], io: TransactionIo): unknown[];
  removeCreatedAliases(aliases: unknown[], io: TransactionIo): void;
  launchedAppIsOwned(io: TransactionIo): boolean;
  requireLocalAppQuiescence?(io: TransactionIo): void;
}
/** Load only this installed Node package's disk helper; a SEA has no package root. */
export async function loadInstalledDesktopTransaction(root: string): Promise<TransactionModule> {
  if (!root || root !== runningPackageRoot()) hold('unsupported-installed-runtime');
  return await import(pathToFileURL(join(root, 'scripts', 'local-app-transaction.mjs')).href) as TransactionModule;
}
function privateParents(home: string, path: string): void {
  if (!path.startsWith(home + '/')) hold('unsafe-installation-path');
  directory(home, false); let at = home;
  for (const part of path.slice(home.length + 1).split('/')) {
    at = join(at, part);
    try { directory(at, false); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      fs.mkdirSync(at, {mode: 0o700}); directory(at); fsyncDirectory(dirname(at));
    }
  }
}
function verifyAppReleaseRecord(appRoot: string, manifest: CompatibleUpdateManifest, read?: (path: string, maximum: number) => string): void {
  const recordPath = join(appRoot, 'Contents', 'Resources', 'phantom-release.json');
  let text: string;
  if (read) text = read(recordPath, 8192);
  else {
    const stat = fs.lstatSync(recordPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 8192) hold('app-source-unverified');
    text = fs.readFileSync(recordPath, 'utf8');
  }
  if (Buffer.byteLength(text) > 8192) hold('app-source-unverified');
  try {verifyUpdateBundleRecord(text, manifest);} catch {hold('app-source-unverified');}
}
async function readPairedArchive(path: string, manifest: CompatibleUpdateManifest) {
  const archive = await readPinnedRuntimeArchive({artifactPath: path, sha256: manifest.cli.sha256,
    revision: manifest.source.revision, version: manifest.version,
    identityProfile: manifest.schemaVersion === 1 ? 'legacy-v1' : 'canonical-v2'}).catch(() => hold('package-archive-refused'));
  if (archive.pins.size !== manifest.cli.bytes) hold('artifact-mismatch');
  return archive;
}

async function preparePairedArchive(staged: ReturnType<typeof readStage>, deps: DesktopUpdateDependencies) {
  const { stage, manifest } = staged;
  const original = join(stage, 'package.tgz');
  try {
    validateArtifact(bytes(original, manifest.cli.bytes), manifest.cli, deps.trust!);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const data = await deps.download(manifest.cli.url, manifest.cli.bytes);
    validateArtifact(data, manifest.cli, deps.trust!);
    safeAncestors(deps.home, stage);
    const current = directory(stage);
    if (staged.identity.dev !== current.dev || staged.identity.ino !== current.ino) hold('stage-changed');
    const temporary = join(stage, `package-${randomBytes(16).toString('hex')}.tmp`);
    writeExclusive(temporary, data);
    try {
      await readPairedArchive(temporary, manifest);
      try { fs.linkSync(temporary, original); }
      catch (linkError) { if ((linkError as NodeJS.ErrnoException).code !== 'EEXIST') throw linkError; }
    } finally { fs.unlinkSync(temporary); fsyncDirectory(stage); }
    validateArtifact(bytes(original, manifest.cli.bytes), manifest.cli, deps.trust!);
  }
  return readPairedArchive(original, manifest);
}

/** Admit both signed downloads before Stop, without changing the installed app or runtime. */
export async function prepareQualifiedDesktopUpdate(stageId: string, deps: DesktopUpdateDependencies): Promise<DesktopUpdateResult> {
  let version: string | null = null;
  try {
    const staged = readStage(stageId, deps); version = staged.manifest.version;
    updateMode(deps, staged.manifest);
    const archive = await preparePairedArchive(staged, deps);
    const helper = deps.transaction ? await deps.transaction() : await loadInstalledDesktopTransaction(deps.packageRoot!);
    const io = helper.createLocalAppTransactionIo({packageRoot: deps.packageRoot!, home: deps.home});
    const scratch = fs.mkdtempSync(join(staged.stage, 'verify-pair-'));
    try {
      const runtime = join(scratch, 'runtime');
      fs.mkdirSync(runtime, {mode: 0o700});
      extractPinnedRuntimeArchive(archive, runtime);
      const surface = verifyAuthoritySurfaceAt(runtime, 'installed', {fresh: true});
      if (!surface.ok || surface.digest !== staged.manifest.authoritySurfaceDigest) hold('candidate-surface-unverified');
      const app = extractApp(staged.entries, scratch);
      verifyAppReleaseRecord(app, staged.manifest);
      if (helper.inspectLocalApp(app, staged.manifest.app.signer, io).inventory !== staged.manifest.app.inventorySha256) hold('app-inventory-mismatch');
    } finally { fs.rmSync(scratch, {recursive: true}); }
    if (readStage(stageId, deps).digest !== staged.digest) hold('stage-changed');
    return result('ready', version, null);
  } catch (error) { return result('blocked', version, error instanceof Held ? error.reason : 'update-unavailable'); }
}

type ConsumerCoverage = {grantId: string; surfaceDigest: string; transaction: string};
export interface ConsumerOwnedUpdatePlan {
  readonly coveredBy: ConsumerCoverage;
  readonly envelopeDigest: string;
  readonly releaseDigest: string;
  readonly app: AppProof;
}
export interface ApprovedConsumerUpdate {
  readonly request: ConsumerApprovalRequest;
  readonly value: SignedDesktopUpdateApproval;
  readonly authority: ConsumerApprovalAuthority;
  readonly approvedAt: number;
}
interface ConsumerOwnedRun {
  plan: ConsumerOwnedUpdatePlan;
  quit(path: string): boolean;
  resumed: boolean;
  installed: boolean;
  crossedSwitch: boolean;
  approval?: ApprovedConsumerUpdate;
  candidate?: {root: string; identity: fs.Stats; previous: string};
}
function consumerRunAuthorized(run: ConsumerOwnedRun, deps: DesktopUpdateDependencies, admission: UpdateAdmission): boolean {
  if (!run.approval) return consumerGrantMatches(run.plan, admission);
  const {authority, request, value} = run.approval;
  return Boolean(admission.surfaceDigest && deps.currentPackageRoot() === request.previous &&
    authority.verify(request, value, deps.now()));
}
export function planApprovedConsumerUpdate(deps: DesktopUpdateDependencies, approval: ApprovedConsumerUpdate):
  ConsumerOwnedUpdatePlan & {candidate:{version:string;release:string}} {
  const {request, value, authority} = approval;
  const {transaction, releaseDigest, surfaceDigest} = request.binding;
  const staged = readStage(transaction, deps, true);
  updateMode(deps, staged.manifest);
  if (staged.digest !== releaseDigest || staged.manifest.authoritySurfaceDigest !== surfaceDigest ||
      deps.currentPackageRoot() !== request.previous || !authority.verify(request, value, deps.now())) hold('update-approval-unverified');
  return {releaseDigest, candidate:{version:staged.manifest.version,release:staged.manifest.source.revision},
    coveredBy:{transaction, surfaceDigest, grantId:value.grant.payload.grantId},
    envelopeDigest:standingGrantEnvelopeDigest(value.grant), app:request.app};
}
export function verifyConsumerApprovalStage(deps: DesktopUpdateDependencies, request: ConsumerApprovalRequest): boolean {
  const staged = readStage(request.binding.transaction, deps, true);
  updateMode(deps, staged.manifest);
  return staged.digest === request.binding.releaseDigest && staged.manifest.authoritySurfaceDigest === request.binding.surfaceDigest &&
    deps.currentPackageRoot() === request.previous;
}
function consumerGrantMatches(plan: ConsumerOwnedUpdatePlan, admission: UpdateAdmission): boolean {
  return admission.active && admission.grantId === plan.coveredBy.grantId &&
    admission.surfaceDigest === plan.coveredBy.surfaceDigest && admission.envelopeDigest === plan.envelopeDigest;
}
export function planConsumerOwnedUpdate(stageId: string, deps: DesktopUpdateDependencies, app: AppProof): ConsumerOwnedUpdatePlan | null {
  const staged = readStage(stageId, deps, true);
  updateMode(deps, staged.manifest);
  const admission = deps.admission();
  if ((admission.surfaceDigest !== staged.manifest.authoritySurfaceDigest && admission.carriesSignedReleases !== true) || !supportsOwnedPause(deps, admission) ||
      !deps.ownedResident?.()?.runtime.pid) return null;
  return Object.freeze({
    coveredBy: Object.freeze({grantId: admission.grantId!, surfaceDigest: admission.surfaceDigest!, transaction: stageId}),
    envelopeDigest: admission.envelopeDigest!, releaseDigest: staged.digest, app: Object.freeze({...app}),
  });
}

export async function applyConsumerOwnedUpdate(plan: ConsumerOwnedUpdatePlan, deps: DesktopUpdateDependencies, quit: (path: string) => boolean,
  approval?: ApprovedConsumerUpdate):
  Promise<{outcome: DesktopUpdateResult; resumed: boolean; installed: boolean}> {
  const run: ConsumerOwnedRun = {plan, quit, resumed: false, installed: false, crossedSwitch: false, approval};
  const observation = (outcome: DesktopUpdateResult) => ({outcome, resumed: run.resumed, installed: run.installed});
  const stageId = plan.coveredBy.transaction;
  let version: string | null = null;
  let lock: string | undefined;
  try {
    const staged = readStage(stageId, deps, true); version = staged.manifest.version;
    if (staged.digest !== plan.releaseDigest || staged.manifest.authoritySurfaceDigest !== plan.coveredBy.surfaceDigest) hold('stage-changed');
    const mode = updateMode(deps, staged.manifest);
    const deadline = (deps.monotonicNow ?? deps.now)() + ACTIVITY_MAX_DEFER_MS;
    for (;;) {
      const admission = deps.admission(), host = deps.hostCensus?.();
      if (!consumerRunAuthorized(run, deps, admission)) hold(approval ? 'update-approval-unverified' : 'resume-grant-changed');
      if (!supportsOwnedPause(deps, admission, host, Boolean(approval))) hold(host?.state === 'unsupported' ? 'drain-interlock-unsupported' : 'resume-ownership-lost');
      const reason = ownedActivityReason(deps, staged, admission, host, approval?.approvedAt, approval?.request.binding.surfaceDigest);
      if (!reason) break;
      if (approval) hold(reason);
      const remaining = deadline - (deps.monotonicNow ?? deps.now)();
      if (remaining <= 0) hold(reason);
      await deps.sleep(Math.min(30_000, remaining));
    }
    const claim = join(staged.stage, 'consumer-lock');
    try {fs.mkdirSync(claim, {mode: 0o700});}
    catch (error) {if ((error as NodeJS.ErrnoException).code==='EEXIST') hold('update-attempt-busy');throw error;}
    lock = claim; fsyncDirectory(staged.stage);
    if (fs.lstatSync(join(staged.stage, 'consumer-attempt.json'), {throwIfNoEntry:false})) hold('update-attempt-already-recorded');
    const installed = await installPairedUpdate(stageId, staged, deps, mode, true, run);
    const outcome = typeof installed === 'string' ? result(installed, version, 'installation-recovery-required') : installed;
    try { saveConsumerResult(staged.stage, outcome, deps); }
    catch { return observation(result('rollback-held', version, 'result-persistence-unknown')); }
    return observation(outcome);
  } catch (error) {
    const outcome = result('blocked', version, error instanceof Held ? error.reason : 'update-unavailable');
    if (lock) {
      const stage = dirname(lock);
      if (outcome.reason !== 'update-attempt-already-recorded' && fs.existsSync(join(stage, 'consumer-attempt.json'))) {
        try { saveConsumerResult(stage, outcome, deps); } catch { /* Keep the existing durable attempt or result. */ }
      }
    }
    return observation(outcome);
  } finally {
    if (run.candidate && (!run.crossedSwitch || run.resumed && !run.installed)) {
      const {root, identity, previous} = run.candidate;
      try {
        const current = directory(root);
        if (current.dev === identity.dev && current.ino === identity.ino && deps.currentPackageRoot() === previous) {
          fs.rmSync(root, {recursive:true}); fsyncDirectory(dirname(root));
        }
      } catch { /* Preserve uncertain candidate ownership. */ }
    }
    if (lock) { try { fs.rmdirSync(lock); fsyncDirectory(dirname(lock)); } catch { /* uncertain claims are preserved */ } }
  }
}

async function installPairedUpdate(stageId: string, staged: ReturnType<typeof readStage>, deps: DesktopUpdateDependencies,
  mode: ReturnType<typeof updateMode>, automatic = false, consumer?: ConsumerOwnedRun): Promise<DesktopUpdateState | DesktopUpdateResult> {
  const root = deps.packageRoot!;
  // Only the already-running compiled package supplies the transaction implementation.
  const helper = deps.transaction ? await deps.transaction() : await loadInstalledDesktopTransaction(root);
  const io = helper.createLocalAppTransactionIo({packageRoot: root, home: deps.home});
  io.log = () => {}; // native receives only bounded typed progress/results, never private paths
  const current = join(deps.home, '.local', 'share', 'ashlr', 'current');
  const previous = io.readCurrentPointer(current);
  if (!previous || fs.realpathSync(previous.target) !== fs.realpathSync(root)) hold('running-current-mismatch');
  const selected = helper.selectLocalApp(staged.manifest.app.signer, io);
  if (!selected) hold('installed-app-unavailable');
  if (consumer && canonicalJson(selected) !== canonicalJson(consumer.plan.app)) hold('app-identity-changed');
  if (mode === 'app-only') {
    if (selected.inventory === staged.manifest.app.inventorySha256) hold('candidate-not-newer');
    requireOlderNativeApp(selected.path, staged.manifest.version, io);
  }
  const aliases = helper.inspectLocalAliases(io);
  const archive = await preparePairedArchive(staged, deps);
  const entries = staged.entries;
  const releases = join(deps.home, '.local', 'share', 'ashlr', 'releases'); privateParents(deps.home, releases);
  const destination = join(releases, staged.manifest.source.revision);
  if (mode === 'paired') {
    fs.mkdirSync(destination, {mode: 0o700}); // never overwrite an existing release
    if (consumer) consumer.candidate = {root:destination, identity:directory(destination), previous:previous.target};
    fsyncDirectory(releases); extractPinnedRuntimeArchive(archive, destination);
  } else {
    if (destination !== root || previous.target !== destination) hold('installed-current-unverified');
    await verifyInstalledPackage(destination, staged, deps);
  }
  const surface = verifyAuthoritySurfaceAt(destination, 'installed', {fresh: true});
  if (!surface.ok || surface.digest !== staged.manifest.authoritySurfaceDigest) hold('candidate-surface-unverified');
  keepReleaseRecord(destination, staged.envelope);
  const appStage = fs.mkdtempSync(join(staged.stage, 'verified-app-')); fs.chmodSync(appStage, 0o700);
  const appRoot = extractApp(entries, appStage); verifyAppReleaseRecord(appRoot, staged.manifest);
  const app = helper.inspectLocalApp(appRoot, staged.manifest.app.signer, io);
  if (app.inventory !== staged.manifest.app.inventorySha256) hold('app-inventory-mismatch');
  if (readStage(stageId, deps, staged.consumer).digest !== staged.digest) hold('stage-changed');
  if (!automatic) freshAdmission(deps, undefined, staged.manifest.authoritySurfaceDigest);
  else if (consumer?.approval?.request.binding.surfaceDigest !== staged.manifest.authoritySurfaceDigest) {
    const deploy = deployAdmissionReason(deps.admission(), staged.manifest.authoritySurfaceDigest, deps.authorityWindowOpen?.() ?? false);
    if (deploy) hold(deploy);
  }
  const attempted = join(staged.stage, 'consumer-attempt.json');
  writeExclusive(attempted, Buffer.from(JSON.stringify({schemaVersion: 1, manifestDigest: staged.digest, state: 'installation-attempted',
    ...(consumer?.approval && {approvalDigest:sha(Buffer.from(consumer.approval.value.approvalSignature, 'base64'))}),
  }) + '\n'));
  fsyncDirectory(staged.stage);
  const tick = deps.monotonicNow ?? deps.now;
  const pausePath = join(staged.stage, 'resident-pause.json');
  let beforePause: UpdateAdmission;
  let resident: UpdateResident | null | undefined;
  let owned: DesktopUpdateInterlock | null = null;
  let localPause: ReturnType<typeof beginDesktopUpdateLocalReleasePause> | undefined;
  let pauseDeadline = 0;
  let boundary = false;
  let pauseRecord: string | undefined;
  let restoredPointer: Pointer | null = null;
  const ownsPause = () => {
    try {
      return Boolean(owned && deps.operatorStop?.() === 'inactive' &&
        ownsDesktopUpdateInterlock(deps.home, owned) && bytes(pausePath, 16_384).toString('utf8') === pauseRecord);
    } catch { return false; }
  };
  const admissionAtSwitch = () => {
    if (!owned) return freshAdmission(deps, undefined, staged.manifest.authoritySurfaceDigest);
    if (!ownsPause()) hold('resume-ownership-lost');
    if (!boundary) checkCap(pauseDeadline);
    const host = deps.hostCensus?.(boundary ? undefined : pauseDeadline - tick());
    if (!host || host.state === 'unsupported') hold('drain-interlock-unsupported');
    const verdict = pausedWork(host);
    if (!boundary) checkCap(pauseDeadline);
    if (verdict) hold(verdict);
  };
  const terminal = async (installed: boolean): Promise<DesktopUpdateResult> => {
    const version = staged.manifest.version;
    const blocked = (reason: string) => result('rollback-held', version, reason, reason === 'resume-surface-changed');
    try {
      if (!ownsPause()) return blocked('resume-ownership-lost');
      if (readStage(stageId, deps, staged.consumer).digest !== staged.digest) return blocked('resume-ownership-lost');
      const nextRoot = installed ? destination : root;
      if (deps.currentPackageRoot() !== nextRoot) return blocked(installed ? 'resume-install-unverified' : 'resume-abort-unverified');
      const actualApp = helper.selectLocalApp(staged.manifest.app.signer, io);
      if (installed) {
        await verifyInstalledPackage(nextRoot, staged, deps);
        if (!actualApp || actualApp.path !== '/Applications/Phantom.app' ||
            actualApp.inventory !== staged.manifest.app.inventorySha256) return blocked('resume-install-unverified');
        verifyAppReleaseRecord(actualApp.path, staged.manifest, io.readBoundedFile.bind(io));
      } else if (!actualApp || JSON.stringify(actualApp) !== JSON.stringify(selected) ||
          JSON.stringify(io.readCurrentPointer(current)) !== JSON.stringify(restoredPointer ?? previous)) return blocked('resume-abort-unverified');
      const approval = consumer?.approval;
      const approvedInstall = installed && approval;
      const authorityCheck = () => {
        if (!ownsPause() || deps.currentPackageRoot() !== nextRoot) return 'resume-ownership-lost';
        const surface = verifyAuthoritySurfaceAt(nextRoot, 'installed', {fresh: true});
        if (!surface.ok || surface.digest !== (approvedInstall ? approval.request.binding.surfaceDigest : beforePause.surfaceDigest)) return 'resume-surface-changed';
        const now = deps.admission(approvedInstall ? 'installed' : undefined);
        if (approval && !installed) {
          if (approval.authority.snapshot() !== approval.request.authority) return 'resume-grant-changed';
        } else if (!now.active || now.grantId !== (approvedInstall ? consumer.plan.coveredBy.grantId : beforePause.grantId) ||
          now.envelopeDigest !== (approvedInstall ? consumer.plan.envelopeDigest : beforePause.envelopeDigest)) return 'resume-grant-changed';
        if (productionDeps.has(deps)) {
          const managed = inspectManagedResidentRuntime(deps.home);
          if (managed.state !== 'verified' || managed.root !== nextRoot || managed.launcher !== join(nextRoot, 'bin', 'ashlr'))
            return 'resume-resident-unverified';
        }
        return null;
      };
      const terminalPath = join(staged.stage, 'resident-terminal.json');
      const proof = JSON.stringify({stageId, manifest: staged.digest, nonce: owned!.nonce, state: installed ? 'installed' : 'aborted', nextRoot});
      writeExclusive(terminalPath, Buffer.from(proof));
      fsyncDirectory(staged.stage);
      if (approvedInstall && (!ownsPause() ||
          !approval.authority.accept(approval.request, approval.value, deps.now()))) return blocked('update-grant-acceptance-unverified');
      const reason = authorityCheck();
      if (reason) return blocked(reason);
      const check = () => {
        try { return authorityCheck() === null && bytes(terminalPath, 8192).toString('utf8') === proof; }
        catch { return false; }
      };
      let released = false;
      let localRestoreFailed = false;
      const release = () => {
        if (released || !check()) return false;
        if (!localPause?.restore()) {
          localRestoreFailed = true;
          return false;
        }
        released = ownsPause() && releaseDesktopUpdateInterlock(deps.home, owned!);
        return released && deps.operatorStop?.() === 'inactive';
      };
      if (!resident!.runtime.pid) {
        if (!release()) return blocked(localRestoreFailed ? 'resume-local-pause-unverified' : 'resume-ownership-lost');
        return result(installed ? 'applied' : 'blocked', version, installed ? 'applied' :
          capExpired ? 'owned-pause-cap-expired' : 'owned-pause-aborted');
      }
      const resume: UpdateResume = Object.freeze({
        previous: resident!.previous, dev: resident!.dev, ino: resident!.ino, ctimeMs: resident!.ctimeMs,
        pid: resident!.runtime.pid!, processStart: resident!.processStart!,
        next: Object.freeze({...resident!.previous, binPath: join(nextRoot, 'bin', 'ashlr')}),
        check, release,
      });
      const production = productionDeps.has(deps);
      const capabilities = production ? updateResumes : new WeakMap<object, UpdateResume>();
      const capability = Object.freeze({transaction: stageId});
      capabilities.set(capability, resume);
      let resumed = false;
      try {
        resumed = production ? await resumeDesktopUpdateResident(capability) :
          await deps.resumeOwned?.(capability, value => consumeResume(capabilities, value)) === true;
      } finally { capabilities.delete(capability); }
      if (deps.operatorStop?.() !== 'inactive') return blocked('resume-ownership-lost');
      if (localRestoreFailed) return blocked('resume-local-pause-unverified');
      if (!resumed) return blocked((released ? null : authorityCheck()) ?? 'resume-resident-unverified');
      if (consumer) consumer.resumed = true;
      return result(installed ? 'applied' : 'blocked', version, installed ? 'applied' :
        capExpired ? 'owned-pause-cap-expired' : 'owned-pause-aborted');
    } catch { return blocked(installed ? 'resume-install-unverified' : 'resume-abort-unverified'); }
  };
  let phase: string | null = null;
  const writeJournal = io.writeInstallJournal.bind(io);
  io.writeInstallJournal = (owner, value) => {writeJournal(owner, value); phase = value.phase;};
  // Slow bundle preparation cannot leave candidate package bytes trusted from
  // an earlier observation. Recheck both immutable original membership and the
  // signed authority closure at each publication boundary, then authority last.
  const candidateReady = async () => {
    await verifyInstalledPackage(destination, staged, deps);
    const observed = verifyAuthoritySurfaceAt(destination, 'installed', {fresh: true});
    if (!observed.ok || observed.digest !== staged.manifest.authoritySurfaceDigest) hold('candidate-surface-unverified');
    if (updateMode(deps, staged.manifest) !== mode) hold('current-or-stage-changed');
    if (JSON.stringify(io.readCurrentPointer(current)) !== JSON.stringify(previous) || readStage(stageId, deps, staged.consumer).digest !== staged.digest) hold('current-or-stage-changed');
    if (!automatic) freshAdmission(deps, undefined, staged.manifest.authoritySurfaceDigest);
    else if (consumer?.approval?.request.binding.surfaceDigest !== staged.manifest.authoritySurfaceDigest) {
      const deploy = deployAdmissionReason(deps.admission(), staged.manifest.authoritySurfaceDigest, deps.authorityWindowOpen?.() ?? false);
      if (deploy) hold(deploy);
    }
  };
  let capExpired = false;
  const checkCap = (deadline: number) => {
    if (tick() >= deadline) {
      capExpired = true;
      hold('owned-pause-cap-expired');
    }
  };
  const pausedWork = (census: DesktopHostInterlockCensus) => {
    if (productionDeps.has(deps)) {
      const leases = censusExecutionLeases();
      return leases.leases.length || leases.unknown || census.activeJobs || census.unknown ? 'work-active-or-unknown' : null;
    }
    return workAdmissionReason(deps, {...deps.admission(), stop:true}, census);
  };
  const beginPause = async () => {
    await candidateReady();
    if (consumer) {
      if (!helper.requireLocalAppQuiescence) hold('app-quit-unverified');
      const beforeQuit = deps.admission(), host = deps.hostCensus?.();
      if (!consumerRunAuthorized(consumer, deps, beforeQuit)) hold(consumer.approval ? 'update-approval-unverified' : 'resume-grant-changed');
      if (!supportsOwnedPause(deps, beforeQuit, host, Boolean(consumer.approval))) hold(host?.state === 'unsupported' ? 'drain-interlock-unsupported' : 'resume-ownership-lost');
      const beforeQuitResident=deps.ownedResident?.();
      if (!beforeQuitResident?.runtime.loaded || (!beforeQuitResident.runtime.pid && !consumer.approval)) hold('resume-resident-unverified');
      if (JSON.stringify(helper.selectLocalApp(staged.manifest.app.signer, io)) !== JSON.stringify(selected)) hold('app-identity-changed');
      if (!consumer.quit(selected.path)) hold('app-quit-unverified');
      const quitBy = tick() + 30_000;
      for (;;) {
        try { helper.requireLocalAppQuiescence(io); break; }
        catch (error) {
          const code = (error as {code?: unknown})?.code;
          if (code !== 'app-running' && code !== 'sidecar-live') hold('app-quit-unverified');
        }
        const remaining = quitBy - tick();
        if (remaining <= 0) hold('app-quit-unverified');
        await deps.sleep(Math.min(100, remaining));
      }
      await candidateReady();
    }
    beforePause = deps.admission();
    if (consumer && !consumerRunAuthorized(consumer, deps, beforePause)) hold(consumer.approval ? 'update-approval-unverified' : 'resume-grant-changed');
    const host = deps.hostCensus?.();
    resident = supportsOwnedPause(deps, beforePause, host, Boolean(consumer?.approval)) ? deps.ownedResident?.() : null;
    if (!resident?.runtime.loaded || (!resident.runtime.pid && !consumer?.approval)) hold('drain-interlock-unsupported');
    pauseDeadline = tick() + OWNED_PAUSE_CAP_MS;
    const drainBy = pauseDeadline - SWITCH_RESERVE_MS;
    let localPauseFailed = false;
    owned = beginDesktopUpdateInterlock(deps.home, stageId, staged.digest, deps.now() + OWNED_PAUSE_CAP_MS, marker => {
      if (deps.operatorStop?.() !== 'inactive') hold('resume-ownership-lost');
      try { localPause = beginDesktopUpdateLocalReleasePause(deps.home, marker); }
      catch { localPauseFailed = true; hold('resume-local-pause-unverified'); }
      pauseRecord = JSON.stringify({owned:marker, resident, grantId:beforePause.grantId,
        envelopeDigest:beforePause.envelopeDigest, surface:beforePause.surfaceDigest, previous, destination, localReleaseTrain:localPause.prior});
      writeExclusive(pausePath, Buffer.from(pauseRecord));
      fsyncDirectory(staged.stage);
      if (deps.operatorStop?.() !== 'inactive') hold('resume-ownership-lost');
    });
    if (!owned) {
      if (localPauseFailed || localPause && !localPause.restore()) hold('resume-local-pause-unverified');
      hold('resume-ownership-lost');
    }
    io.updatePause = owned;
    io.ownsUpdatePause = ownsPause;
    io.preSwitchTimeout = () => {
      if (boundary) return undefined;
      checkCap(pauseDeadline);
      return Math.max(1, Math.floor(pauseDeadline - tick()));
    };
    for (;;) {
      checkCap(drainBy);
      if (!ownsPause()) hold('resume-ownership-lost');
      const claim = productionDeps.has(deps) ? readDesktopUpdateResident(resident.previous) : deps.ownedResident?.();
      checkCap(drainBy);
      if (!claim || !claim.runtime.loaded || claim.dev !== resident.dev || claim.ino !== resident.ino || claim.ctimeMs !== resident.ctimeMs ||
          claim.runtime.pid !== undefined && (claim.runtime.pid !== resident.runtime.pid || claim.processStart !== resident.processStart))
        hold('resume-resident-unverified');
      if (!claim.runtime.pid) {
        const census = deps.hostCensus?.(drainBy - tick());
        if (!census || census.state === 'unsupported') hold('drain-interlock-unsupported');
        const work = pausedWork(census);
        checkCap(drainBy);
        if (!work) return;
      }
      await deps.sleep(Math.min(100, Math.max(0, drainBy - tick())));
    }
  };
  let switched: Pointer | null = null; let created: unknown[] = [];
  try {
    await helper.installLocalApp({selected, source: appRoot, sourceProof: app, signer: staged.manifest.app.signer,
      version: staged.manifest.version, native: true, preserveSigned: true, previousCurrent: previous.target,
      ...(automatic && {beginUpdatePause:beginPause}),
      beforeSwitch: async () => {
        if (!automatic) await candidateReady();
        admissionAtSwitch();
      },
      atSwitch: () => {
        if (automatic) {
          checkCap(pauseDeadline);
          if (!ownsPause()) hold('resume-ownership-lost');
          if (consumer && !consumerRunAuthorized(consumer, deps, deps.admission())) hold(consumer.approval ? 'update-approval-unverified' : 'resume-grant-changed');
          checkCap(pauseDeadline);
        }
        boundary = true;
        if (consumer) consumer.crossedSwitch = true;
      },
      commitPointer: async () => {
        await candidateReady();
        admissionAtSwitch();
        if (mode === 'paired') {
          switched = io.switchCurrentPointer(current, previous, destination);
          created = helper.createLocalAliases(aliases, io);
        }
      },
      rollbackPointer: async () => {
        helper.removeCreatedAliases(created, io);
        if (!switched) {
          if (JSON.stringify(io.readCurrentPointer(current)) !== JSON.stringify(previous)) hold('pointer-recovery-unknown');
          return; // the fresh guard refused before any current-pointer mutation
        }
        io.restoreCurrentPointer(current, previous, switched);
        const restored = io.readCurrentPointer(current);
        if (restored?.target !== previous.target) hold('pointer-recovery-unknown');
        restoredPointer = restored;
      },
      health: async () => {
        const deadline = io.clock() + 30_000;
        while (io.clock() < deadline) {
          if (helper.launchedAppIsOwned(io) && await io.fetchStatus('http://127.0.0.1:7777/verse/') === 200) {
            if (JSON.stringify(io.readCurrentPointer(current)) !== JSON.stringify(switched ?? previous)) hold('current-or-stage-changed');
            await verifyInstalledPackage(destination, staged, deps);
            return true;
          }
          await io.sleep(1000);
        }
        return false;
      },
    }, io);
    if (consumer) consumer.installed = true;
    return owned ? terminal(true) : 'applied';
  } catch (error) {
    if (owned) {
      io.preSwitchTimeout = undefined;
      if (error instanceof Held && error.reason === 'resume-resident-unverified')
        return result('rollback-held', staged.manifest.version, error.reason);
      if (!boundary || phase === 'rolled-back') {
        if (!boundary && tick() >= pauseDeadline) capExpired = true;
        return terminal(false);
      }
      return result('rollback-held', staged.manifest.version, phase === 'rollback-held' ? 'resume-abort-unverified' : 'resume-install-unverified');
    }
    if (automatic && error instanceof Held) return result('blocked', staged.manifest.version, error.reason);
    return phase === 'rolled-back' ? 'rolled-back' : 'rollback-held';
  }
}

async function verifyInstalledPackage(root: string, staged: ReturnType<typeof readStage>, deps: DesktopUpdateDependencies): Promise<void> {
  const original = join(staged.stage, 'package.tgz');
  validateArtifact(bytes(original, staged.manifest.cli.bytes), staged.manifest.cli, deps.trust!);
  await verifyInstalledRuntimeArchive(root, {artifactPath: original, sha256: staged.manifest.cli.sha256,
    revision: staged.manifest.source.revision, version: staged.manifest.version, identityProfile: staged.manifest.schemaVersion === 1 ? 'legacy-v1' : 'canonical-v2'});
}

/** Original archive membership, bytes and executable modes; this is data proof, never installation authority. */
export async function verifyInstalledRuntimeArchive(root: string, pins: PinnedRuntimeArchiveOptions): Promise<void> {
  const archive = await readPinnedRuntimeArchive(pins).catch(() => hold('package-archive-refused'));
  const expected = new Set<string>();
  const parents = new Set<string>(['']);
  for (const entry of archive.entries) {
    expected.add(entry.path); const path = join(root, entry.path);
    // The admitted archive already bounds each entry; installed bytes must fit
    // that exact entry length, including legitimate large compiled bundles.
    if (fs.realpathSync(path) !== path || !installedBytes(path, entry.bytes.length, true).equals(entry.bytes) || Boolean(fs.lstatSync(path).mode & 0o111) !== entry.executable) hold('installed-current-unverified');
    const parts = entry.path.split('/'); for (let i=1;i<parts.length;i++) parents.add(parts.slice(0,i).join('/'));
  }
  const scan = (relative: string) => {
    const at=join(root,relative); const stat=fs.lstatSync(at);
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      if (!parents.has(relative)) hold('installed-current-unverified');
      for (const name of fs.readdirSync(at)) scan(relative ? `${relative}/${name}` : name);
    } else if (!stat.isFile() || stat.isSymbolicLink() || !expected.has(relative)) hold('installed-current-unverified');
  };
  scan('');
}

/** A prior result is historical data until the actual current CLI/app bytes agree again. */
export async function readQualifiedDesktopUpdateResult(stageId: string, deps: DesktopUpdateDependencies): Promise<DesktopUpdateResult> {
  let version: string | null = null;
  try {
    const staged = readStage(stageId, deps); const manifest = staged.manifest; version = manifest.version;
    const attempt = JSON.parse(bytes(join(staged.stage, 'consumer-attempt.json'), 8192).toString('utf8')) as Record<string, unknown>;
    if (attempt.schemaVersion !== 1 || attempt.manifestDigest !== staged.digest || attempt.state !== 'installation-attempted' || Object.keys(attempt).length !== 3) hold('update-result-unverified');
    const saved = JSON.parse(bytes(join(staged.stage, 'consumer-result.json'), 8192).toString('utf8')) as Record<string, unknown>;
    if (Object.keys(saved).sort().join() !== ['schema','state','version','reason','requiresReapproval'].sort().join() || saved.schema !== 'phantom-desktop-update-result/v1' || saved.version !== version ||
        saved.requiresReapproval !== (saved.state === 'rollback-held' && saved.reason === 'resume-surface-changed')) hold('update-result-unverified');
    if (saved.state === 'rollback-held' || saved.state === 'rolled-back') return result(saved.state, version,
      typeof saved.reason === 'string' && updateResumeHoldReasons.has(saved.reason) ? saved.reason : 'installation-recovery-required', saved.requiresReapproval === true);
    if (saved.state === 'blocked' && (saved.reason === 'owned-pause-aborted' || saved.reason === 'owned-pause-cap-expired' ||
        saved.reason === 'drain-interlock-unsupported' || saved.reason === 'resume-ownership-lost' || saved.reason === 'resume-local-pause-unverified'))
      return result('blocked', version, saved.reason);
    if (saved.state !== 'applied' || (saved.reason !== 'operator-restart-required' && saved.reason !== 'applied')) hold('update-result-unverified');
    const root = deps.packageRoot;
    if (!root || deps.currentPackageRoot() !== root) hold('installed-current-unverified');
    await verifyInstalledPackage(root, staged, deps);
    const identity = parseBuildIdentity(installedBytes(join(root, 'dist', 'build-identity.json'), 64 * 1024).toString('utf8'));
    const surface = verifyAuthoritySurfaceAt(root, 'installed', {fresh: true});
    if (!identity || identity.dirty || identity.provenance !== 'git' || identity.revision !== manifest.source.revision || identity.packageVersion !== version || !surface.ok || surface.digest !== manifest.authoritySurfaceDigest) hold('installed-current-unverified');
    const helper = deps.transaction ? await deps.transaction() : await loadInstalledDesktopTransaction(root);
    const io = helper.createLocalAppTransactionIo({packageRoot: root, home: deps.home});
    const app = helper.selectLocalApp(manifest.app.signer, io);
    if (!app || app.path !== '/Applications/Phantom.app' || app.inventory !== manifest.app.inventorySha256) hold('installed-app-unverified');
    verifyAppReleaseRecord(app.path, manifest, io.readBoundedFile.bind(io));
    const recheck = helper.inspectLocalApp(app.path, manifest.app.signer, io);
    if (recheck.inventory !== app.inventory || recheck.dev !== app.dev || recheck.ino !== app.ino || deps.currentPackageRoot() !== root) hold('installed-app-unverified');
    return result('applied', version, saved.reason);
  } catch (error) {return result('blocked', version, error instanceof Held ? error.reason : 'update-result-unverified');}
}

const updateResumeHoldReasons = new Set([
  'resume-grant-changed', 'resume-surface-changed', 'resume-ownership-lost', 'resume-install-unverified',
  'resume-abort-unverified', 'resume-local-pause-unverified', 'resume-resident-unverified',
]);

function saveConsumerResult(stage: string, value: DesktopUpdateResult, deps: DesktopUpdateDependencies): void {
  safeAncestors(deps.home, stage);
  const temporary = join(stage, `result-${randomBytes(16).toString('hex')}.tmp`);
  writeExclusive(temporary, Buffer.from(JSON.stringify(value) + '\n'));
  try {safeAncestors(deps.home, stage); fs.renameSync(temporary, join(stage, 'consumer-result.json')); fsyncDirectory(stage);}
  catch (error) {try {fs.unlinkSync(temporary);} catch { /* retain uncertain temporary ownership */ } throw error;}
}

export async function applyQualifiedDesktopUpdate(stageId: string, deps: DesktopUpdateDependencies,
  install: typeof installPairedUpdate = installPairedUpdate,
  progress: (value: DesktopUpdateResult) => void | Promise<void> = () => {}): Promise<DesktopUpdateResult> {
  let version: string | null = null; let lock: string | null = null;
  try {
    const staged = readStage(stageId, deps); version = staged.manifest.version;
    const windowOpen = deps.authorityWindowOpen?.() ?? false;
    const expected = deps.admission();
    const surface = staged.manifest.authoritySurfaceDigest;
    const initialCensus = deps.hostCensus?.();
    const automatic = supportsOwnedPause(deps, expected, initialCensus) && Boolean(deps.ownedResident?.()?.runtime.pid);
    const fresh = () => {
      const now = deps.admission();
      const deploy = deployAdmissionReason(now, surface, deps.authorityWindowOpen?.() ?? false);
      if (deploy) hold(deploy);
      if (!automatic) return freshAdmission(deps, expected, undefined);
      const host = deps.hostCensus?.();
      if (!supportsOwnedPause(deps, now, host)) hold('resume-ownership-lost');
      const reason = ownedActivityReason(deps, staged, now, host);
      if (reason) hold(reason);
    };
    const opened = deployAdmissionReason(expected, surface, windowOpen);
    if (opened) return result('blocked', version, opened, opened === 'authority-bump-queued' || opened === 'grant-unavailable');
    if (!automatic) {
      const reason = workAdmissionReason(deps, expected);
      if (reason) return result('blocked', version, reason, false);
    } else {
      const activity = ownedActivityReason(deps, staged, expected, initialCensus);
      if (activity && activity !== 'authority-bump-queued' && activity !== 'grant-unavailable') return result('blocked', version, activity, false);
    }
    const mode = updateMode(deps, staged.manifest);
    const parent = deps.captureParent(); if (!parent) hold('native-parent-unverified');
    const ackDeadline = deps.now() + 9000;
    if (!await deps.verifyParent(parent, staged.manifest)) hold('native-parent-unverified');
    if (deps.now() >= ackDeadline) hold('native-parent-proof-timeout');
    fresh();
    if (!automatic && deps.residentQuiescent && !await deps.residentQuiescent()) hold('resident-stop-failed');
    if (deps.now() >= ackDeadline) hold('native-parent-proof-timeout');
    fresh();
    await progress(result('waiting-native-exit', version, null));
    await waitForNativeUpdateParent(parent, deps);
    if (!automatic && deps.residentQuiescent && !await deps.residentQuiescent()) hold('resident-stop-failed');
    fresh();
    // Exclusive claim; uncertain/crashed attempt files remain a durable no-replay fence.
    const claim = join(staged.stage, 'consumer-lock'); fs.mkdirSync(claim, {mode: 0o700}); lock = claim; fsyncDirectory(staged.stage);
    try { fs.lstatSync(join(staged.stage, 'consumer-attempt.json')); hold('update-attempt-already-recorded'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const phase = await install(stageId, staged, deps, mode, automatic);
    const observed = typeof phase === 'string'
      ? result(phase, version, phase === 'applied' ? 'operator-restart-required' : 'installation-recovery-required')
      : phase;
    try {saveConsumerResult(staged.stage, observed, deps);} catch {return result('rollback-held', version, 'result-persistence-unknown');}
    return observed;
  } catch (error) { return result('blocked', version, error instanceof Held ? error.reason : 'update-unavailable'); }
  finally { if (lock) { try {fs.rmdirSync(lock); fsyncDirectory(dirname(lock));} catch { /* uncertain claims are preserved */ } } }
}

function parentObservation(pid: number): NativeUpdateParent | null {
  const output = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'pid=,ppid=,lstart=,args='],
    {encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024, env: {PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C'}});
  if (output.error || output.status !== 0) return null;
  const match = /^\s*(\d+)\s+(\d+)\s+((?:\S+\s+){4}\S+)\s+(\/Applications\/(?:Phantom|Ashlr)\.app\/Contents\/MacOS\/ashlr-desktop)\s*$/.exec(output.stdout);
  return match ? {pid: Number(match[1]), ppid: Number(match[2]), started: match[3]!, executable: match[4]!} : null;
}
export function createDesktopUpdateDependencies(trust: UpdateTrust | null, coordinator: 'native' | 'consumer' = 'native'): DesktopUpdateDependencies {
  const root = runningPackageRoot();
  const home = userInfo().homedir;
  const deps: DesktopUpdateDependencies = {
    home: userInfo().homedir, platform: process.platform, architecture: process.arch, packageRoot: root, trust,
    authorityWindowOpen: () => {
      try { return configuredDeployWindowOpen(loadConfigReadOnly()); } catch { return false; }
    },
    admission: surface => {
      const evaluated = evaluateStandingAuthority({mode: 'fresh', surface: surface ?? 'running'}); const leases = censusExecutionLeases();
      return {grantId: evaluated.grant?.grantId ?? null, envelopeDigest: evaluated.envelopeDigest,
        surfaceDigest: evaluated.surface.ok ? evaluated.surface.digest : null,
        active: evaluated.grantState === 'active' && evaluated.ledger.chain === 'ok', grantState:evaluated.grantState, stop: readKillSwitch().state === 'active',
        carriesSignedReleases: evaluated.grantState === 'active' && evaluated.grant?.surfacePolicy === 'signed-release',
        leaseCount: leases.leases.length, unknownLeases: leases.unknown};
    },
    currentPackageRoot: () => {try {return fs.realpathSync(join(userInfo().homedir, '.local', 'share', 'ashlr', 'current'));} catch {return null;}},
    ...(process.platform === 'darwin' && {
      hostCensus: (timeoutMs?: number) => readDesktopHostInterlockCensus(home, undefined, timeoutMs),
      queuedWork: () => queuedDesktopWork(home),
    }),
    operatorStop: () => readKillSwitch().state,
    ...(process.platform === 'darwin' && (coordinator === 'consumer' ? trust === getDesktopUpdateTrustForProfile('canonical-v2') :
      trust === getDesktopUpdateTrust() && process.env['PHANTOM_NATIVE_UPDATE_INTERLOCK'] === 'phantom.desktop-update-interlock.v1') && {ownedResident: () => {
      try {
        const managed = inspectManagedResidentRuntime(home);
        if (managed.state !== 'verified' || managed.root !== root) return null;
        const previous = Object.freeze(daemonServiceInstallOptions(loadConfigReadOnlyStrict(), {
          platform: 'darwin', homeDir: home, binPath: managed.launcher, autostart: true,
        }));
        const proof = readDesktopUpdateResident(previous);
        return proof?.runtime.loaded ? {...proof, previous} : null;
      } catch { return null; }
    }}),
    residentQuiescent: async () => {
      try {
        const { serviceStatus } = await import('../daemon/service.js');
        const home = userInfo().homedir;
        const managed = inspectManagedResidentRuntime(home);
        if (managed.state !== 'verified' || managed.root !== root) return false;
        const status = serviceStatus(daemonServiceInstallOptions(loadConfigReadOnlyStrict(), {
          platform: 'darwin', homeDir: home, binPath: managed.launcher,
        }));
        return status.registrationState !== 'unknown' &&
          (status.runtimeState === 'stopped' || status.runtimeState === 'ready');
      } catch { return false; }
    },
    captureParent: () => parentObservation(process.ppid),
    verifyParent: async (parent, manifest) => {
      if (!root) return false;
      // The actual executable is inspected separately from argv, then its sole
      // installed bundle is verified by the already-running trusted helper.
      const executable = spawnSync('/bin/ps', ['-p', String(parent.pid), '-o', 'comm='],
        {encoding: 'utf8', timeout: 2000, maxBuffer: 16 * 1024, env: {PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C'}});
      if (executable.error || executable.status !== 0 || executable.stdout.trim() !== parent.executable) return false;
      const helper = await loadInstalledDesktopTransaction(root);
      const io = helper.createLocalAppTransactionIo({packageRoot: root, home: userInfo().homedir});
      const deadline = Date.now() + 6500;
      io.exec = (command: string, argv: string[]) => {
        const remaining = deadline - Date.now();
        if (!['/usr/bin/plutil', '/usr/bin/codesign'].includes(command) || remaining < 1) hold('native-parent-proof-timeout');
        const observed = spawnSync(command, argv, {cwd: root, encoding: 'utf8', timeout: remaining, maxBuffer: 64 * 1024,
          env: {PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C'}});
        return {status: observed.error ? 1 : observed.status ?? 1, stdout: observed.stdout ?? '', stderr: ''};
      };
      const app = helper.selectLocalApp(manifest.app.signer, io);
      return Boolean(app && join(app.path, 'Contents', 'MacOS', 'ashlr-desktop') === parent.executable &&
        JSON.stringify(parentObservation(parent.pid)) === JSON.stringify(parent));
    },
    parentState: (expected) => {
      const observed = parentObservation(expected.pid);
      if (observed) return JSON.stringify(observed) === JSON.stringify(expected) ? 'same' : 'changed';
      try {process.kill(expected.pid, 0); return 'unknown';}
      catch (error) {return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone' : 'unknown';}
    },
    now: Date.now, monotonicNow: () => performance.now(), sleep: delay, download: downloadQualifiedUpdateArtifact,
  };
  productionDeps.add(deps);
  return Object.freeze(deps);
}
