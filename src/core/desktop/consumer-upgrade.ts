import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import {randomBytes} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {posix} from 'node:path';
import {canonicalJson} from '../authority/canonical-json.js';
import {decideDeploy, recordDeployDeferral} from '../authority/deploy-gate.js';
import {configuredDeployWindowOpen} from '../authority/grant-bounds.js';
import {readInstalledGrant} from '../authority/standing-grant.js';
import {grantExpiryMs} from '../authority/types.js';
import {verifyAuthoritySurfaceAt} from '../authority/surface.js';
import {loadConfigReadOnly} from '../config.js';
import {readPinnedRuntimeArchive, extractPinnedRuntimeArchive, type PinnedRuntimeArchiveOptions} from '../local-runtime/archive.js';
import {fsyncDirectory} from '../util/durability.js';
import {appendBusInbox} from '../fleet/bus-inbox.js';
import {validateBusEnvelope, type BusEnvelope} from '../fleet/bus-envelope.js';
import {ConsumerInstallHeld, checkConsumerQuiescence, quiescenceHold, createConsumerInstallDependencies, directory, parents, owned, regular, write, sha, ioRead, packageReady,
  type ConsumerInstallDependencies, type ConsumerInstallIo, type ConsumerTransaction} from './consumer-install.js';
import {applyConsumerOwnedUpdate, createDesktopUpdateDependencies, extractSignedAppArchive, keepReleaseRecord, planConsumerOwnedUpdate,
  planApprovedConsumerUpdate, verifyConsumerApprovalStage,
  type ConsumerOwnedUpdatePlan, type DesktopUpdateDependencies} from './qualified-update.js';
import {confirmOwnerUpgrade, consumerApprovalAuthority, ownerUpgradeConfirmation,
  type ConsumerApprovalAuthority, type ConsumerApprovalRequest, type OwnerUpgradeConfirmation} from './consumer-approval.js';
import {verifyCompatibleUpdateManifest, verifyMinisign, verifyUpdateBundleRecord, type CompatibleUpdateManifest, type UpdateEnvelope} from './update-manifest.js';

const {basename, join}=posix;

export interface ConsumerUpgradeDependencies extends ConsumerInstallDependencies {
  smokeVersion(launcher: string): Promise<string|null>;
  residentStop(): Promise<{ok:boolean; reason?:string}>;
  ownedUpdate?: {
    dependencies: DesktopUpdateDependencies;
    quit(path:string):boolean;
    post?: typeof appendBusInbox;
    authority?: ConsumerApprovalAuthority;
  };
  ownerConfirm?: OwnerUpgradeConfirmation;
}
/** ownerConfirm: `--owner-confirm`, a Touch ID approval for one manual upgrade on a grant-less or worker host. */
export interface ConsumerUpgradeOptions {mode:'upgrade'|'rollback'; apply:boolean; requireApp:boolean; to?:string; ownerConfirm?:boolean}
type Release = {version:string; release:string};
export interface ConsumerUpgradeResult {
  schema:'desktop-upgrade.v1'; mode:'upgrade'|'rollback';
  state:'ready'|'current'|'upgraded'|'reverted'|'rolled-back'|'held'; reason:string|null;
  applied:boolean; authorityResumed:boolean; installed:Release|null; candidate:Release|null; previous:Release|null;
  busAudit?: 'posted' | 'duplicate' | 'unavailable';
  ownerAction?: {reason:string; command:string; touchId:true};
  /** This manual upgrade alone was approved with Touch ID. No grant was installed and authority stays where it was. */
  ownerConfirmed?: {keyId:string; transaction:string; expiresAtMs:number};
  scheduleHint?: 'next-low-activity-window';
  path?: string; remedyCommand?: string; tightenedPaths?: readonly string[];
  app:{state:'current'|'update-available'|'needs-owner'|'absent'|'unknown'; reason:string|null};
  stop:{engaged:boolean|null; drained:boolean|null; reason:string|null; command:'phm authority stop'};
  daemon:{stop:{command:'phm authority resident stop'; performed:boolean; confirmation:'none'};
    restart:{command:'phm authority resident start'; performed:boolean; ownerConfirmation:boolean; touchId:boolean|'unknown'; reason:string|null;
      coveredBy?: ConsumerOwnedUpdatePlan['coveredBy']}};
  steps:string[];
}
const semver=/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const releasePattern=/^[a-f0-9]{40}$/;
const stagePattern=/^[a-f0-9]{32}$/;
const approvalLifetime=30*60_000;
const requestFile='approval-request.json';
const signedFile='approval.json';
const attemptFile='consumer-attempt.json';
const approvalClosedFile='approval-closed.json';
const consumerStaging=(home:string)=>join(home,'.ashlr/updates/consumer-staging');
const consumerStage=(home:string,id:string)=>join(consumerStaging(home),`upgrade-${id}`);
class Held extends Error {}
function need(value:unknown,reason:string):asserts value {if(!value)throw new Held(reason);}
function heldReason(error:unknown,r:ConsumerUpgradeResult):string|null {
  if(error instanceof ConsumerInstallHeld) {
    if(error.path)r.path=error.path;
    if(error.remedyCommand)r.remedyCommand=error.remedyCommand;
    return error.reason;
  }
  if(error instanceof Held)return error.message;
  return null;
}
function versionAt(root:string):string {
  const pkg=JSON.parse(regular(join(root,'package.json'),65536).data.toString());
  need(pkg.name==='@ashlr/phantom' && typeof pkg.version==='string' && semver.test(pkg.version),'unmanaged-current');return pkg.version;
}
function compare(a:string,b:string):number {
  const x=a.split('.').map(BigInt),y=b.split('.').map(BigInt);
  for(let i=0;i<3;i++) {if(x[i]!==y[i])return x[i]!>y[i]!?1:-1;}return 0;
}
type Pointer=NonNullable<ReturnType<ConsumerInstallIo['readCurrentPointer']>>;
interface Admission {
  deps:ConsumerUpgradeDependencies; helper:ConsumerTransaction; io:ConsumerInstallIo; before:Pointer;
  aliases:ReturnType<ConsumerTransaction['inspectLocalAliases']>; destination:string; manifest?:CompatibleUpdateManifest;
  pins?:PinnedRuntimeArchiveOptions; journal?:Journal; attempted:boolean;
  /** The verified signed manifest envelope, kept beside the installed release for signed-release grants. */
  envelope?:UpdateEnvelope;
  selected?:NonNullable<ReturnType<ConsumerTransaction['selectLocalApp']>>;
  source?:ReturnType<ConsumerTransaction['inspectLocalApp']>;
  ownedPlan?: ConsumerOwnedUpdatePlan;
  /** Expiry of an owner-confirmed (Touch ID) approval for this manual transaction. */
  ownerConfirmedUntil?: number;
  retryCommand:string;
}
const appPaths=['/Applications/Phantom.app','/Applications/Ashlr.app'];
function appPresent(io:ConsumerInstallIo):boolean {
  return appPaths.some(path=>io.exists(path));
}
function requireOlderApp(selected:NonNullable<Admission['selected']>, version:string, io:ConsumerInstallIo):void {
  const read=io.exec('/usr/bin/plutil',['-extract','CFBundleShortVersionString','raw','-o','-',join(selected.path,'Contents/Info.plist')]);
  const installed=read.stdout.trim();
  need(read.status===0&&semver.test(installed),'app-version-unverified');
  need(compare(installed,version)<0,'app-not-older');
}
type Journal={schema:'desktop-upgrade-journal.v1'; previous:Release; current:Release};
const admissions=new WeakMap<ConsumerUpgradeResult,Admission>();
function freeze(r:ConsumerUpgradeResult):ConsumerUpgradeResult {
  for(const value of Object.values(r))if(value && typeof value==='object')Object.freeze(value);
  if(r.daemon.restart.coveredBy)Object.freeze(r.daemon.restart.coveredBy);
  Object.freeze(r.daemon.stop);Object.freeze(r.daemon.restart);return Object.freeze(r);
}
function initial(mode:ConsumerUpgradeOptions['mode']):ConsumerUpgradeResult {
  return {schema:'desktop-upgrade.v1',mode,state:'held',reason:null,applied:false,authorityResumed:false,installed:null,candidate:null,previous:null,
    app:{state:'unknown',reason:null},stop:{engaged:null,drained:null,reason:null,command:'phm authority stop'},
    daemon:{stop:{command:'phm authority resident stop',performed:false,confirmation:'none'},restart:{command:'phm authority resident start',performed:false,ownerConfirmation:true,touchId:'unknown',reason:null}},steps:[]};
}
export function unsupportedConsumerDesktopUpgrade(mode:ConsumerUpgradeOptions['mode']):ConsumerUpgradeResult {
  return freeze({...initial(mode),reason:'unsupported-platform'});
}
async function quiescence(a:Admission,r:ConsumerUpgradeResult,recover=false):Promise<void> {
  try {const s=fs.lstatSync(join(a.deps.home,'.ashlr/KILL'));r.stop.engaged=s.isFile()&&!s.isSymbolicLink();}catch {r.stop.engaged=false;}
  try {await checkConsumerQuiescence(a.helper,a.io,recover);r.stop.drained=true;r.stop.reason=null;delete r.remedyCommand;}
  catch(error) {
    const hold=quiescenceHold(error,a.retryCommand)??new ConsumerInstallHeld('quiescence-unavailable',undefined,a.retryCommand);
    r.stop.drained=false;r.stop.reason=hold.reason;r.remedyCommand=hold.remedyCommand;
    throw hold;
  }
}
function deployWindowOpen(): boolean {
  try { return configuredDeployWindowOpen(loadConfigReadOnly()); } catch { return false; }
}
/** `signed`: the candidate's digest comes from a publisher-signed manifest verified in this inspection. */
function enforceGrantDeployGate(candidateDigest: string, r: ConsumerUpgradeResult, signed: boolean): void {
  const installed = readInstalledGrant();
  if (installed.state !== 'ok') return;
  const grantDigest = installed.envelope.payload.authoritySurfaceDigest;
  const carries = signed && installed.envelope.payload.surfacePolicy === 'signed-release';
  const decision = decideDeploy({ candidateDigest, grantDigest, windowOpen: deployWindowOpen(), carries });
  if (decision.action === 'queue') {
    recordDeployDeferral({ grantId: installed.envelope.payload.grantId, candidateDigest, grantDigest });
    throw new Held('authority-bump-queued');
  }
  if (!decision.reapprove) {
    r.daemon.restart.touchId = false;
    r.daemon.restart.reason = null;
  }
}
function touchId(r:ConsumerUpgradeResult,root:string,digest:string,signed:boolean):void {
  try {const old=verifyAuthoritySurfaceAt(root,'installed',{fresh:true});if(old.ok)r.daemon.restart.touchId=old.digest!==digest;}catch { /* Unknown remains unknown. */ }
  r.daemon.restart.reason=r.daemon.restart.touchId===true?'authority-surface-changed: the standing grant does not carry to this release; run phm authority grant (Touch ID) before resident start':null;
  enforceGrantDeployGate(digest, r, signed);
}
/** Inspection writes only private staged public artifacts. Admission cannot be serialized or replayed. */
export async function inspectConsumerDesktopUpgrade(input:ConsumerUpgradeDependencies,options:ConsumerUpgradeOptions):Promise<ConsumerUpgradeResult> {
  const deps=Object.freeze({...input,trust:Object.freeze({...input.trust,repository:Object.freeze({...input.trust.repository})})}),r=initial(options.mode);
  const tightenedPaths=options.apply?[] as string[]:undefined;
  if(tightenedPaths)r.tightenedPaths=tightenedPaths;
  try {
    need(deps.platform==='darwin'&&deps.architecture==='arm64','unsupported-platform');deps.assertRunning();
    const helper=await deps.transaction(),io=helper.createLocalAppTransactionIo({home:deps.home,packageRoot:deps.packageRoot});io.log=()=>{};
    const releases=join(deps.home,'.local/share/ashlr/releases');
    parents(deps.home,releases,false,tightenedPaths,true);
    const current=join(deps.home,'.local/share/ashlr/current');let before:Pointer|null;
    try {before=io.readCurrentPointer(current);}catch {throw new Held('unmanaged-current');}
    need(before,'not-installed');need(releasePattern.test(basename(before.target)),'unmanaged-current');
    let aliases:Admission['aliases'];try {aliases=helper.inspectLocalAliases(io);need(aliases.length===2&&aliases.every(x=>x.identity!==null),'unmanaged-links');}catch {throw new Held('unmanaged-links');}
    parents(deps.home,before.target,false,tightenedPaths);
    r.installed={version:versionAt(before.target),release:basename(before.target)};
    const a:Admission={deps,helper,io,before,aliases,destination:'',attempted:false,
      retryCommand:`phm desktop install --${options.mode}${options.to&&semver.test(options.to)?' --to '+options.to:''}${options.requireApp?' --require-app':''} --apply${options.ownerConfirm?' --owner-confirm':''}`};
    if(options.mode==='rollback') {
      need(!appPresent(io),'paired-rollback-required');
      let journal:Journal;
      try {journal=JSON.parse(owned(join(deps.home,'.local/share/ashlr/upgrade.json'),8192).data.toString());}catch {throw new Held('no-rollback');}
      need(journal.schema==='desktop-upgrade-journal.v1' && [journal.previous,journal.current].every(x=>x&&releasePattern.test(x.release)&&semver.test(x.version)),'no-rollback');
      need(before.target===join(releases,journal.current.release)&&r.installed.version===journal.current.version,'current-changed');
      a.destination=join(releases,journal.previous.release);parents(deps.home,a.destination,false,tightenedPaths);directory(a.destination);
      need(versionAt(a.destination)===journal.previous.version,'no-rollback');
      need(io.isCanonicalLauncher(join(a.destination,'bin/ashlr')),'launcher-identity');
      need(await deps.smokeVersion(join(a.destination,'bin/ashlr'))===journal.previous.version,'smoke-failed');
      a.journal=journal;r.candidate={version:journal.previous.version,release:journal.previous.release};r.previous={version:journal.current.version,release:journal.current.release};
      const surface=verifyAuthoritySurfaceAt(a.destination,'installed',{fresh:true});if(surface.ok)touchId(r,before.target,surface.digest!,false);
    } else {
      need(options.to===undefined||semver.test(options.to),'invalid-version');
      const url=options.to?`https://github.com/ashlrai/phantom/releases/download/v${options.to}/latest.json`:'https://github.com/ashlrai/phantom/releases/latest/download/latest.json';
      const raw=await deps.download(url,128*1024);need(raw.length<=128*1024,'discovery-size');const latest=JSON.parse(raw.toString());
      const {manifest:m,digest}=verifyCompatibleUpdateManifest(latest.phantom,deps.trust);
      need(m.schemaVersion===2 && (!options.to||m.version===options.to),'release-mismatch');
      need(canonicalJson(latest)===canonicalJson({version:m.version,platforms:{'darwin-aarch64':{url:m.app.url,signature:m.app.signature}},phantom:latest.phantom}),'discovery-mismatch');
      r.candidate={version:m.version,release:m.source.revision};r.previous=r.installed;
      const order=compare(m.version,r.installed.version);need(order>=0,'downgrade-refused');
      try {
        const selected=helper.selectLocalApp(m.app.signer,io);
        if(selected) {
          a.selected=selected;
          r.app=selected.inventory===m.app.inventorySha256?{state:'current',reason:null}:{state:'update-available',reason:'native-signed-update'};
        } else r.app={state:'absent',reason:null};
      } catch {r.app={state:'needs-owner',reason:'app-identity-unverified'};}
      need(r.app.state!=='needs-owner'&&(!options.requireApp||r.app.state!=='absent'),'app-needs-owner');
      if(r.app.state==='update-available')requireOlderApp(a.selected!,m.version,io);
      if(order===0&&r.app.state==='absent'){r.state='current';r.reason='already-current';return freeze(r);}
      a.destination=join(releases,m.source.revision);
      if(order===0) need(a.destination===before.target,'installed-current-unverified');
      else try {fs.lstatSync(a.destination);throw new Held('release-exists');}catch(error) {if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      const ownedUpdate = deps.ownedUpdate;
      const ownedDeps = ownedUpdate?.dependencies;
      const host = ownedDeps?.hostCensus?.();
      const admission = ownedDeps?.admission();
      const auto = Boolean(a.selected && r.app.state==='update-available' && admission?.surfaceDigest && ownedDeps?.ownedResident &&
        (host?.state==='absent' || host?.state==='supported') && ownedDeps.operatorStop?.()==='inactive');
      const askReason = auto && (admission!.grantState==='none' ? 'update-grant-missing' :
        admission!.grantState==='expired' ? 'update-grant-expired' :
        admission!.surfaceDigest!==m.authoritySurfaceDigest && admission!.carriesSignedReleases!==true ? 'update-surface-changed' :
        !admission!.active ? 'update-grant-unavailable' : null);
      const authority = askReason && ownedUpdate?.authority ? ownedUpdate.authority : null;
      const authoritySnapshot = authority?.snapshot();
      const now = ownedDeps?.now() ?? Date.now();
      const expiresAtMs = (Math.floor(now / approvalLifetime) + 1) * approvalLifetime;
      const stageId = authoritySnapshot === undefined ? randomBytes(16).toString('hex') :
        sha(Buffer.from(canonicalJson({digest, previous:before.target, authoritySnapshot, expiresAtMs}))).slice(0,32);
      const stage = consumerStage(deps.home,stageId), staging = consumerStaging(deps.home);
      parents(deps.home,staging,true,tightenedPaths);
      if (authority && fs.existsSync(stage)) {
        const request = readApprovalRequest(deps.home,stageId);
        need(request.authority===authoritySnapshot && request.previous===before.target &&
          request.binding.releaseDigest===digest && request.binding.expiresAtMs>now,'update-stage-unverified');
        if (fs.existsSync(join(stage,attemptFile))) {r.reason='update-attempt-already-recorded';return freeze(r);}
        if (fs.existsSync(join(stage,signedFile))) {
          r.reason='update-approved';r.scheduleHint='next-low-activity-window';return freeze(r);
        }
        return reportApprovalRequest(r,request,askReason as string,ownedUpdate?.post);
      }
      const downloaded=await Promise.all([deps.download(m.app.url,m.app.bytes),deps.download(m.cli.url,m.cli.bytes)]);
      for(const [i,artifact] of [m.app,m.cli].entries()) {
        try {need(downloaded[i]!.length===artifact.bytes&&sha(downloaded[i]!)===artifact.sha256,'artifact-mismatch');verifyMinisign(downloaded[i]!,artifact.signature,deps.trust.publicKey);}catch {throw new Held('artifact-mismatch');}
      }
      fs.mkdirSync(stage,{mode:0o700});
      write(join(stage,'app.tar.gz'),downloaded[0]!);write(join(stage,'package.tgz'),downloaded[1]!);
      try {
        const appStage=join(stage,'app');fs.mkdirSync(appStage,{mode:0o700});const appRoot=extractSignedAppArchive(downloaded[0]!,appStage);
        const source=helper.inspectLocalApp(appRoot,m.app.signer,io);
        need(source.inventory===m.app.inventorySha256,'app-artifact');verifyUpdateBundleRecord(ioRead(appRoot),m);a.source=source;
      }catch {throw new Held('app-artifact');}
      const pins:PinnedRuntimeArchiveOptions={artifactPath:join(stage,'package.tgz'),sha256:m.cli.sha256,revision:m.source.revision,version:m.version,identityProfile:'canonical-v2'};
      const archive=await readPinnedRuntimeArchive(pins),pkg=order===0?before.target:join(stage,'package');
      if(order>0){fs.mkdirSync(pkg,{mode:0o700});extractPinnedRuntimeArchive(archive,pkg);}
      await packageReady(pkg,{pins,manifest:m});
      need(regular(join(pkg,'bin/ashlr'),65536).data.equals(regular(join(deps.packageRoot,'bin/ashlr'),65536).data),'launcher-identity');a.pins=pins;a.manifest=m;a.envelope={manifestText:latest.phantom.manifestText,signature:latest.phantom.signature};
      if(r.app.state==='current')verifyUpdateBundleRecord(io.readBoundedFile(join(a.selected!.path,'Contents/Resources/phantom-release.json'),8192),m);
      if(order===0&&r.app.state==='current'){r.state='current';r.reason='already-current';return freeze(r);}
      touchId(r,before.target,m.authoritySurfaceDigest,true);
      if (ownedDeps && a.selected && r.app.state === 'update-available') {
        if (host?.state === 'unsupported') r.daemon.restart.reason='drain-interlock-unsupported';
        if (auto) {
          write(join(stage,'manifest.json'),Buffer.from(latest.phantom.manifestText));
          write(join(stage,'manifest.sig'),Buffer.from(latest.phantom.signature));
          fsyncDirectory(stage); fsyncDirectory(staging);
          if (askReason) {
            need(authority && authoritySnapshot!==undefined,'update-grant-unavailable');
            const grant = await authority.draft(m.authoritySurfaceDigest,now);
            const request:ConsumerApprovalRequest = {
              binding:{transaction:stageId, releaseDigest:digest, surfaceDigest:m.authoritySurfaceDigest,
                expiresAtMs:Math.min(expiresAtMs,grantExpiryMs(grant.expiresAt))},
              previous:before.target, authority:authoritySnapshot, grant, app:a.selected,
            };
            need(authority.snapshot()===authoritySnapshot && verifyConsumerApprovalStage(ownedDeps,request),'update-stage-unverified');
            write(join(stage,requestFile),Buffer.from(canonicalJson(request)));fsyncDirectory(stage);
            return reportApprovalRequest(r,request,askReason,ownedUpdate?.post);
          }
          const plan = planConsumerOwnedUpdate(stageId, ownedDeps, a.selected);
          need(plan, 'resume-resident-unverified'); a.ownedPlan = plan;
          r.daemon.restart = {...r.daemon.restart, ownerConfirmation:false, touchId:false, reason:null, coveredBy:plan.coveredBy};
          r.steps=['Wait for a low-activity window','Quit the verified Phantom app and verify sidecar exit','Pause and drain local work',
            'Install the paired signed CLI and Phantom.app','Resume the same resident under the active standing grant'];
          r.state='ready';const observed=freeze(r);admissions.set(observed,a);return observed;
        }
      }
      // No installed grant is not permission. qualified-update blocks that case
      // with grant-unavailable; this fall-through used to become ready. A snapshot
      // that shows no grant blocks. No admission reader stays on the owner-confirmed
      // steps, because there is no grant evidence to contradict.
      if (admission && (admission.grantState === 'none' || !admission.active || !admission.grantId || !admission.envelopeDigest || !admission.surfaceDigest)) {
        // A host with no grant to carry, or a node-pool worker that may never hold
        // one, can still take this one manual upgrade with the owner's Touch ID.
        // Paused, expired and revoked grants keep the hold: re-approve on that host.
        let worker = false;
        try { worker = deps.ownerConfirm?.worker() === true; } catch { worker = false; }
        const confirmable = admission.grantState === 'none' || worker;
        if (confirmable && options.ownerConfirm) {
          await confirmManualUpgrade(a, r, options, deps.ownerConfirm, {stageId, digest, surface:m.authoritySurfaceDigest,
            now:()=>ownedDeps?.now() ?? Date.now()});
          return await manualPlan(a, r, options);
        }
        r.state = 'held'; r.reason = 'update-grant-unavailable';
        if (confirmable) r.remedyCommand = `${a.retryCommand} --owner-confirm`;
        if (r.app.state === 'update-available') {
          r.steps = [
            'A signed desktop update is available but was not applied.',
            host?.state === 'unsupported'
              ? 'This host cannot drain unattended. Keep Phantom running until an owner can coordinate a manual maintenance window.'
              : 'Keep Phantom running until an owner verifies update authorization.',
            'Review local authority status before retrying. Stop alone does not resolve a missing or unverified grant.',
            'Do not quit Phantom or replace the app while work is active or cannot be verified.',
          ];
        }
        if (confirmable) r.steps.push(`To upgrade this host without a standing grant, engage Stop, quit Phantom, then run ${r.remedyCommand} from a terminal on this Mac (Touch ID).`);
        return freeze(r);
      }
    }
    return await manualPlan(a,r,options);
  }catch(error){r.reason=heldReason(error,r)??'inspection-unavailable';if(r.reason==='not-installed')r.steps=['phm desktop install'];return freeze(r);}
}
async function manualPlan(a:Admission,r:ConsumerUpgradeResult,options:ConsumerUpgradeOptions):Promise<ConsumerUpgradeResult> {
  try {await quiescence(a,r,options.apply);}catch(error) {if(options.apply)throw error;}
  r.steps=['phm authority stop','Close Phantom normally and drain work','phm authority resident stop','Switch managed CLI release; keep previous release'];
  if(r.app.state==='update-available')r.steps.push('Install the paired signed Phantom.app');
  if(r.daemon.restart.touchId===true)r.steps.push('phm authority grant (Touch ID)');
  r.steps.push('phm authority resident start (owner confirmation)');
  r.state='ready';const observed=freeze(r);admissions.set(observed,a);return observed;
}
const ownerConfirmRemedy:Record<string,string>={
  'owner-confirmation-required':'Run the upgrade with --apply --owner-confirm from an interactive terminal on this Mac. Unattended runs never approve an upgrade.',
  'owner-confirmation-unavailable':'Install or update the ashlr-custody helper on this Mac (phm authority setup), then retry. No grant was installed.',
  'owner-confirmation-unverified':'The Touch ID approval did not verify against a compiled trust root for this Mac and this release. Nothing was changed.',
};
/**
 * Touch ID for exactly this staged release, before anything is replaced. Stop and
 * quiescence are checked first so the owner is not asked for a plan that would
 * hold anyway. The carrier grant is signed but never installed, the resident is
 * never resumed, and the approval covers only this inspection's transaction.
 */
async function confirmManualUpgrade(a:Admission,r:ConsumerUpgradeResult,options:ConsumerUpgradeOptions,confirm:OwnerUpgradeConfirmation|undefined,
  candidate:{stageId:string; digest:string; surface:string; now:()=>number}):Promise<void> {
  const hold=(reason:keyof typeof ownerConfirmRemedy):never=>{r.steps=[ownerConfirmRemedy[reason]!];throw new Held(reason);};
  if(!confirm)return hold('owner-confirmation-unavailable');
  let interactive=false;
  try {interactive=confirm.interactive()===true;} catch {interactive=false;}
  if(!options.apply||!interactive)hold('owner-confirmation-required');
  await quiescence(a,r,true);
  const now=candidate.now();
  let grant:Awaited<ReturnType<OwnerUpgradeConfirmation['draft']>>;
  try {grant=await confirm.draft(candidate.surface,now);}catch {return hold('owner-confirmation-unavailable');}
  const binding={transaction:candidate.stageId,releaseDigest:candidate.digest,surfaceDigest:candidate.surface,
    expiresAtMs:Math.min(now+approvalLifetime,grantExpiryMs(grant.expiresAt))};
  const outcome=await confirmOwnerUpgrade(binding,grant,candidate.now);
  if(!outcome.ok)hold(outcome.reason);
  a.ownerConfirmedUntil=binding.expiresAtMs;
  r.ownerConfirmed={keyId:(outcome as {keyId:string}).keyId,transaction:binding.transaction,expiresAtMs:binding.expiresAtMs};
}
function writeJournal(home:string,journal:Journal):void {
  const root=join(home,'.local/share/ashlr');parents(home,root,false);const temp=join(root,`.upgrade-${randomBytes(12).toString('hex')}`);
  write(temp,Buffer.from(JSON.stringify(journal)));fs.renameSync(temp,join(root,'upgrade.json'));fsyncDirectory(root);
}
function auditUpgrade(result: ConsumerUpgradeResult, transaction:string, event:string, post:typeof appendBusInbox, detail:Record<string,unknown>): void {
  const checked=validateBusEnvelope({
    id:`desktop-update:${transaction}:${event}`, from:'desktop-update', to:'leaders', priority:'P2', ttl:86_400_000,
    body:{kind:`desktop.update.${event}`, transaction, version:result.candidate?.version??null, reason:result.reason, ...detail},
  } satisfies BusEnvelope);
  try {
    const status=checked.ok ? post(checked.value).status : 'unavailable';
    if (status !== 'posted' && status !== 'duplicate') result.busAudit='unavailable';
    else result.busAudit??=status;
  } catch {result.busAudit='unavailable';}
}
function auditOwnedUpdate(result: ConsumerUpgradeResult, plan: ConsumerOwnedUpdatePlan, post: typeof appendBusInbox): void {
  const events = [...(result.authorityResumed ? ['resume'] : []), ...(result.reason ? ['hold'] : [])];
  for (const event of events) auditUpgrade(result,plan.coveredBy.transaction,event,post,{...plan.coveredBy,reason:event==='hold'?result.reason:null});
}
function readApprovalRequest(home:string,id:string):ConsumerApprovalRequest {
  need(stagePattern.test(id),'invalid-update-stage');
  const stage = consumerStage(home,id);
  parents(home,stage,false);
  const request=JSON.parse(owned(join(stage,requestFile),256*1024).data.toString()) as ConsumerApprovalRequest;
  need(request.binding?.transaction===id,'update-stage-unverified');
  return request;
}
function reportApprovalRequest(r:ConsumerUpgradeResult,request:ConsumerApprovalRequest,reason:string,post=appendBusInbox):ConsumerUpgradeResult {
  const id=request.binding.transaction;
  r.scheduleHint='next-low-activity-window';
  r.reason=reason;
  r.daemon.restart={...r.daemon.restart,ownerConfirmation:true,touchId:true,reason};
  r.ownerAction={reason,command:`phm desktop update sign-desktop-update --stage ${id}`,touchId:true};
  r.steps=[r.ownerAction.command,'Retry the approved paired install in the next low-activity window'];
  auditUpgrade(r,id,'owner-action',post,{ownerAction:r.ownerAction,scheduleHint:r.scheduleHint});
  return freeze(r);
}
export async function approveConsumerDesktopUpdate(deps:ConsumerUpgradeDependencies,id:string):Promise<ConsumerUpgradeResult> {
  const r=initial('upgrade');
  let lock:string|undefined;
  try {
    deps.assertRunning();
    const ownedUpdate=deps.ownedUpdate, authority=ownedUpdate?.authority;
    need(ownedUpdate && authority,'update-approval-unavailable');
    const request=readApprovalRequest(deps.home,id), stage=consumerStage(deps.home,id);
    const claim=join(stage,'approval-lock');
    fs.mkdirSync(claim,{mode:0o700});lock=claim;fsyncDirectory(stage);
    const current=()=>request.binding.expiresAtMs>ownedUpdate.dependencies.now() &&
      authority.snapshot()===request.authority && verifyConsumerApprovalStage(ownedUpdate.dependencies,request) &&
      !fs.existsSync(join(stage,attemptFile));
    need(!fs.existsSync(join(stage,approvalClosedFile)) && current(),'update-approval-unverified');
    if (!fs.existsSync(join(stage,signedFile))) {
      const signed=await authority.sign(request);
      need(current() && authority.verify(request,signed,ownedUpdate.dependencies.now()),'update-approval-unverified');
      write(join(stage,signedFile),Buffer.from(canonicalJson(signed)));fsyncDirectory(stage);
    }
    return await retryApprovedConsumerDesktopUpdate(deps,id) ?? freeze({...r,reason:'update-approved',scheduleHint:'next-low-activity-window'});
  } catch(error) {
    r.reason=heldReason(error,r)??'update-approval-unavailable';
    return freeze(r);
  } finally {
    if(lock) {try {fs.rmdirSync(lock);fsyncDirectory(consumerStage(deps.home,id));}catch { /* Preserve an uncertain approval lock. */ }}
  }
}

export async function retryApprovedConsumerDesktopUpdate(deps:ConsumerUpgradeDependencies,id?:string):Promise<ConsumerUpgradeResult|null> {
  const ownedUpdate=deps.ownedUpdate,authority=ownedUpdate?.authority;
  if (!ownedUpdate || !authority) return null;
  const {dependencies,quit,post=appendBusInbox}=ownedUpdate;
  deps.assertRunning();
  const home=deps.home,staging=consumerStaging(home);
  try {parents(home,staging,false);}catch {return null;}
  const ids=id?[id]:fs.readdirSync(staging).filter(name=>name.startsWith('upgrade-')).map(name=>name.slice(8));
  for (const transaction of ids) {
    if (!stagePattern.test(transaction)) continue;
    const stage=consumerStage(home,transaction);
    if (!fs.existsSync(join(stage,signedFile)) || fs.existsSync(join(stage,attemptFile)) ||
      fs.existsSync(join(stage,approvalClosedFile))) continue;
    const r=initial('upgrade');
    try {
      const request=readApprovalRequest(home,transaction);
      const file=owned(join(stage,signedFile),256*1024);
      const signed:unknown=JSON.parse(file.data.toString());
      need(authority.verify(request,signed,dependencies.now()),'update-approval-unverified');
      const approval={request,value:signed,authority,approvedAt:file.identity.mtimeMs};
      const plan=planApprovedConsumerUpdate(dependencies,approval);
      const {outcome,resumed,installed}=await applyConsumerOwnedUpdate(plan,dependencies,quit,approval);
      if (outcome.reason==='update-attempt-busy' || outcome.reason==='update-attempt-already-recorded') return null;
      r.state=outcome.state==='applied'?'upgraded':outcome.state==='rolled-back'?'rolled-back':'held';
      r.applied=installed;r.authorityResumed=resumed;r.reason=outcome.state==='applied'?null:outcome.reason;
      r.candidate=plan.candidate;
      r.previous=r.installed={version:versionAt(request.previous),release:basename(request.previous)};
      if (installed) {
        r.app={state:'current',reason:null};
        if (r.previous.release!==r.candidate.release) {
          try {writeJournal(home,{schema:'desktop-upgrade-journal.v1',previous:r.previous,current:r.candidate});}
          catch {r.reason??='journal-failed';}
        }
      }
      r.daemon.restart={...r.daemon.restart,performed:resumed,ownerConfirmation:false,touchId:false,coveredBy:plan.coveredBy,reason:r.reason};
      if (!fs.existsSync(join(stage,attemptFile)) &&
        (r.reason==='waiting-for-low-activity' || r.reason==='work-active-or-unknown' || r.reason==='resume-ownership-lost'))
        r.scheduleHint='next-low-activity-window';
      if (!r.scheduleHint) {
        auditUpgrade(r,transaction,'outcome',post,{state:r.state,applied:installed,resumed,...plan.coveredBy});
        closeApproval(stage,r);
      }
      else auditUpgrade(r,transaction,'hold',post,{state:r.state,scheduleHint:r.scheduleHint});
      return freeze(r);
    } catch(error) {
      r.reason=heldReason(error,r)??'update-approval-unverified';
      auditUpgrade(r,transaction,'outcome',post,{state:r.state});
      try {parents(home,stage,false);closeApproval(stage,r);} catch { /* Unverified stage paths remain untouched. */ }
      if (id) return freeze(r);
    }
  }
  return null;
}
function closeApproval(stage:string,result:ConsumerUpgradeResult):void {
  try {write(join(stage,approvalClosedFile),Buffer.from(canonicalJson(result)));fsyncDirectory(stage);}
  catch { /* An existing close or attempt prevents replay. */ }
}
/** Consume a fresh inspection once, lowering resident authority before the atomic switch. */
export async function applyConsumerDesktopUpgrade(observed:ConsumerUpgradeResult):Promise<ConsumerUpgradeResult> {
  const a=admissions.get(observed),r:ConsumerUpgradeResult=structuredClone(observed);
  if(!a||a.attempted||observed.state!=='ready')return freeze({...r,state:'held',reason:'inspection-required'});a.attempted=true;
  const {deps,helper,io}=a,current=join(deps.home,'.local/share/ashlr/current');let created:fs.Stats|undefined,switched:Pointer|undefined;
  const repair=a.destination===a.before.target;
  const tightenedPaths=[...(r.tightenedPaths??[])];r.tightenedPaths=tightenedPaths;
  if (a.ownedPlan && deps.ownedUpdate) {
    const {dependencies,quit,post=appendBusInbox} = deps.ownedUpdate;
    try {
      deps.assertRunning();
      const {outcome,resumed,installed} = await applyConsumerOwnedUpdate(a.ownedPlan, dependencies, quit);
      r.authorityResumed = resumed; r.daemon.restart.performed = resumed;
      r.state = outcome.state === 'applied' ? 'upgraded' : outcome.state === 'rolled-back' ? 'rolled-back' : 'held';
      r.applied = installed; r.reason = outcome.state === 'applied' ? null : outcome.reason;
      r.stop.reason = r.reason; r.stop.drained = r.applied;
      if (r.applied) {
        r.app = {state:'current',reason:null};
        if (!repair) {
          try {writeJournal(deps.home,{schema:'desktop-upgrade-journal.v1',previous:r.installed!,current:r.candidate!});}
          catch {r.reason??='journal-failed';}
        }
      }
    } catch (error) { r.state='held';r.reason=heldReason(error,r)??'upgrade-unavailable'; }
    auditOwnedUpdate(r,a.ownedPlan,post);
    return freeze(r);
  }
  try {
    deps.assertRunning();
    if(a.ownerConfirmedUntil!==undefined)need((deps.ownedUpdate?.dependencies.now()??Date.now())<a.ownerConfirmedUntil,'owner-confirmation-expired');
    await quiescence(a,r,true);
    need(canonicalJson(io.readCurrentPointer(current))===canonicalJson(a.before),'current-changed');assert.deepEqual(helper.inspectLocalAliases(io),a.aliases);
    if(a.manifest&&a.pins) {
      const archive=await readPinnedRuntimeArchive(a.pins);parents(deps.home,join(deps.home,'.local/share/ashlr/releases'),false,tightenedPaths);
      if(!repair){fs.mkdirSync(a.destination,{mode:0o700});created=directory(a.destination);extractPinnedRuntimeArchive(archive,a.destination);}
      await packageReady(a.destination,{pins:a.pins,manifest:a.manifest});
      keepReleaseRecord(a.destination,a.envelope);
    } else {
      parents(deps.home,a.destination,false,tightenedPaths);need(versionAt(a.destination)===r.candidate!.version,'no-rollback');
      need(io.isCanonicalLauncher(join(a.destination,'bin/ashlr')),'launcher-identity');
      need(canonicalJson(JSON.parse(owned(join(deps.home,'.local/share/ashlr/upgrade.json'),8192).data.toString()))===canonicalJson(a.journal),'current-changed');
    }
    try {need(await deps.smokeVersion(join(a.destination,'bin/ashlr'))===r.candidate!.version,'smoke-failed');}catch {throw new Held('smoke-failed');}
    await quiescence(a,r);deps.assertRunning();assert.deepEqual(io.readCurrentPointer(current),a.before);assert.deepEqual(helper.inspectLocalAliases(io),a.aliases);
    try {need((await deps.residentStop()).ok,'resident-stop-failed');}catch {throw new Held('resident-stop-failed');}r.daemon.stop.performed=true;
    await quiescence(a,r);assert.deepEqual(io.readCurrentPointer(current),a.before);
    if(a.manifest&&a.pins&&a.source&&a.selected&&r.app.state==='update-available') {
      const {manifest,pins,source,selected}=a;
      let phase:string|undefined;
      const writeInstallJournal=io.writeInstallJournal.bind(io);
      const installIo={...io,writeInstallJournal:(owner:string,value:{phase:string})=>{writeInstallJournal(owner,value);phase=value.phase;}};
      const before=async(afterAppMove:boolean)=> {
        deps.assertRunning();await packageReady(a.destination,{pins,manifest});
        assert.deepEqual(io.readCurrentPointer(current),a.before);assert.deepEqual(helper.inspectLocalAliases(io),a.aliases);
        assert.deepEqual(helper.inspectLocalApp(source.path,manifest.app.signer,io),source);verifyUpdateBundleRecord(ioRead(source.path),manifest);
        const active=helper.selectLocalApp(manifest.app.signer,io);
        if(afterAppMove) need(active?.inventory===source.inventory,'installed-app-changed');
        else {assert.deepEqual(active,selected);requireOlderApp(selected,manifest.version,io);}
        await quiescence(a,r);
      };
      try {
        await helper.installLocalApp({selected,source:source.path,sourceProof:source,signer:manifest.app.signer,version:manifest.version,native:true,preserveSigned:true,previousCurrent:a.before.target,
          beforeSwitch:()=>before(false),
          commitPointer:async()=>{await before(true);if(!repair)switched=io.switchCurrentPointer(current,a.before,a.destination);},
          rollbackPointer:async()=>{
            if(switched){io.restoreCurrentPointer(current,a.before,switched);switched=undefined;}
            else assert.deepEqual(io.readCurrentPointer(current),a.before);
          },
          health:async()=>{
            const deadline=io.clock()+30_000;
            while(io.clock()<deadline) {
              if(helper.launchedAppIsOwned(io)&&await io.fetchStatus('http://127.0.0.1:7777/verse/')===200) {
                await packageReady(a.destination,{pins,manifest});assert.deepEqual(io.readCurrentPointer(current),switched??a.before);
                need(await deps.smokeVersion(join(current,'bin/ashlr'))===manifest.version,'post-switch-smoke');return true;
              }
              await io.sleep(1000);
            }
            return false;
          }},installIo);
      } catch(error) {
        const hold=quiescenceHold(error,a.retryCommand);
        if(hold) {
          if(hold.reason==='stop-not-engaged')r.stop.engaged=false;
          r.stop.drained=false;r.stop.reason=hold.reason;
          heldReason(hold,r);
        }
        if(phase==='rollback-held'){created=undefined;throw new Held('rollback-held');}
        if(phase==='rolled-back'){r.state='rolled-back';r.reason=heldReason(hold??error,r)??'app-install-failed';}
        throw hold??error;
      }
      r.app={state:'current',reason:null};
      if(!repair) {
        try {writeJournal(deps.home,{schema:'desktop-upgrade-journal.v1',previous:r.installed!,current:r.candidate!});}
        catch {r.state='upgraded';r.applied=true;r.reason='journal-failed';return freeze(r);}
      }
      r.state='upgraded';r.applied=true;r.reason=null;return freeze(r);
    }
    if(a.manifest) {
      if(a.selected) assert.deepEqual(helper.selectLocalApp(a.manifest.app.signer,io),a.selected);
      else need(!appPresent(io),'app-identity-changed');
    } else need(!appPresent(io),'paired-rollback-required');
    switched=io.switchCurrentPointer(current,a.before,a.destination);
    try {assert.deepEqual(helper.inspectLocalAliases(io),a.aliases);need(await deps.smokeVersion(join(current,'bin/ashlr'))===r.candidate!.version,'post-switch-smoke');}
    catch {
      try {io.restoreCurrentPointer(current,a.before,switched);}catch {throw new Held('rollback-held');}
      r.state='rolled-back';r.reason='post-switch-smoke';return freeze(r);
    }
    try {writeJournal(deps.home,{schema:'desktop-upgrade-journal.v1',previous:r.installed!,current:r.candidate!});}
    catch {
      try {io.restoreCurrentPointer(current,a.before,switched);}catch {throw new Held('rollback-held');}
      throw new Held('journal-failed');
    }
    r.state=r.mode==='rollback'?'reverted':'upgraded';r.applied=true;r.reason=null;return freeze(r);
  }catch(error) {
    if(created&&!switched) {
      try {const now=directory(a.destination);if(now.dev===created.dev&&now.ino===created.ino)fs.rmSync(a.destination,{recursive:true,force:true});}catch { /* Preserve uncertain ownership. */ }
    }
    if(r.state==='rolled-back')return freeze(r);
    r.state='held';r.reason=heldReason(error,r)??'upgrade-unavailable';return freeze(r);
  }
}
export function createConsumerUpgradeDependencies():ConsumerUpgradeDependencies {
  const deps=createConsumerInstallDependencies();return {...deps,
    ownedUpdate: {dependencies:createDesktopUpdateDependencies(deps.trust,'consumer'), quit:quitVerifiedPhantom, authority:consumerApprovalAuthority},
    ownerConfirm: ownerUpgradeConfirmation,
    smokeVersion:async launcher=> {
      const child=spawnSync(process.execPath,[launcher,'--version'],{encoding:'utf8',timeout:5000,maxBuffer:1024,env:{HOME:deps.home,PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'C',LC_ALL:'C'}});
      const version=child.stdout?.trim();return !child.error&&child.status===0&&version&&semver.test(version)?version:null;
    },residentStop:async()=> {
      try {const service=await import('../daemon/service.js');await service.uninstall({});}catch {return {ok:false,reason:'resident-stop-failed'};}
      try {const {appendLedger}=await import('../authority/ledger.js');appendLedger({kind:'note',actor:'mason',grantId:null,repo:null,data:{topic:'resident-service:stop',detail:'Resident service stopped for desktop upgrade'}});}catch { /* Lowering does not depend on the ledger. */ }
      return {ok:true};
    }};
}

const QUIT_PHANTOM = `
ObjC.import('AppKit');
function run(argv) {
  const path = argv[0];
  const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier('ai.ashlr.desktop');
  if (apps.count === 0) return 'accepted';
  if (apps.count !== 1) return 'unverified';
  const app = apps.objectAtIndex(0);
  if (ObjC.unwrap(app.bundleURL.path) !== path ||
      ObjC.unwrap(app.executableURL.path) !== path + '/Contents/MacOS/ashlr-desktop') return 'unverified';
  return app.terminate ? 'accepted' : 'unverified';
}
`;
function quitVerifiedPhantom(path:string):boolean {
  if (!appPaths.includes(path)) return false;
  const child=spawnSync('/usr/bin/osascript',['-l','JavaScript','-e',QUIT_PHANTOM,path],
    {encoding:'utf8',timeout:5000,maxBuffer:1024,env:{PATH:'/usr/bin:/bin',LANG:'C',LC_ALL:'C'}});
  return !child.error&&child.status===0&&child.stdout.trim()==='accepted';
}
