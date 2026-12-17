/** Real private files/parsers/transaction, with inert GitHub and macOS command ports. No live admission claim. */
import {afterAll,afterEach,beforeAll,beforeEach,describe,expect,it,vi} from 'vitest';
import * as fs from 'node:fs';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {gzipSync} from 'node:zlib';
import {Header} from 'tar';
import {canonicalJson} from '../src/core/authority/canonical-json.js';
import {authoritySurfaceDigest,verifyAuthoritySurfaceAt} from '../src/core/authority/surface.js';
import {readPinnedRuntimeArchive,extractPinnedRuntimeArchive,extractPinnedRuntimeArchiveWithTiming} from '../src/core/local-runtime/archive.js';
import {verifyUpdateManifest,verifyCompatibleUpdateManifest,desktopUpdateProfileForPackage,getDesktopUpdateProfile,verifyMinisign,verifyUpdateBundleRecord} from '../src/core/desktop/update-manifest.js';
import {inspectSignedAppArchive,extractSignedAppArchive,verifyInstalledRuntimeArchive} from '../src/core/desktop/qualified-update.js';
import {qualifiedFixture} from '../.github/tests/helpers/hosted-artifact-fixture.mjs';
import {artifactInstallFailure,applyInspectedDesktopArtifacts,assertPairedHostedProof,inspectDesktopArtifactInstall,parseArtifactInstallArguments,readFinalizedDesktopArtifacts,runDesktopArtifactInstall,verifyManualDesktopSource,withArtifactInstallTiming} from '../scripts/install-desktop-artifacts.mjs';
import {censusExecutionLeases} from '../src/core/sandbox/execution-leases.js';
import {requireBuiltDist} from './helpers/require-built-dist.js';
import {startTsxChild} from './helpers/throughput-310b.js';
import type {CompatibleUpdateManifest,DesktopUpdateProfileName,UpdateTrust} from '../src/core/desktop/update-manifest.js';

const ownPorts=vi.hoisted(()=>({trust:null as any,dirty:false}));
const ports=vi.hoisted(()=>({verify:vi.fn(),audit:vi.fn(),source:vi.fn(),createIo:vi.fn(),spawn:vi.fn(),publication:vi.fn(),historical:vi.fn()}));
vi.mock('../scripts/hosted-build-artifact.mjs',async actual=>({...await actual<any>(),verifyArtifact:ports.verify,sourceBinding:ports.source,inspectCommissionedManualPublication:ports.publication,verifyPublishedManualArtifact:ports.historical}));
vi.mock('../scripts/finalize-desktop-update.mjs',async actual=>({...await actual<any>(),verifyUpdateAudit:ports.audit}));
vi.mock('../scripts/local-app-transaction.mjs',async actual=>({...await actual<any>(),createLocalAppTransactionIo:ports.createIo}));
vi.mock('node:child_process',async actual=>{const real=await actual<any>();return {...real,spawnSync:(bin:string,args:string[],options:any)=>bin==='git'?real.spawnSync(bin,args,options):ports.spawn(bin,args,options),execFileSync:(bin:string,args:string[],options:any)=>{
  if(bin==='git' && options?.cwd===resolve(import.meta.dirname,'..') && args[0]==='status')return ownPorts.dirty?' M synthetic-implementation-drift':'';
  return real.execFileSync(bin,args,options);
}};});
// Only the fixed implementation closure ports are inert. Candidate source,
// all fifteen roles, bytes, attestations and signature crypto remain real.
vi.mock('../.github/scripts/ci-pack-smoke.mjs',async actual=>{const real=await actual<any>();return {...real,observeBuild:(root:string,revision:string)=>root===resolve(import.meta.dirname,'..')?{fixture:'inert own compiled build port',revision}:real.observeBuild(root,revision)};});
vi.mock('../dist/core/desktop/update-trust.js',()=>({getDesktopUpdateTrust:()=>ownPorts.trust}));
const realHosted=await vi.importActual<any>('../scripts/hosted-build-artifact.mjs');
const finalizers:Array<()=>void>=[];
const originalTransaction=await vi.importActual<any>('../scripts/local-app-transaction.mjs');
const roots:string[]=[];
const hash=(b:Uint8Array)=>createHash('sha256').update(b).digest('hex');
const {publicKey,privateKey}=generateKeyPairSync('ed25519');
const keyId=Buffer.from('0102030405060708','hex');
const key=Buffer.from(`untrusted comment: disposable fixture key\n${Buffer.concat([Buffer.from('Ed'),keyId,publicKey.export({format:'der',type:'spki'}).subarray(-32)]).toString('base64')}\n`).toString('base64');
function signature(data:Uint8Array) {
  const s=sign(null,createHash('blake2b512').update(data).digest(),privateKey),comment='inert test fixture only';
  return Buffer.from(`untrusted comment: fixture\n${Buffer.concat([Buffer.from('ED'),keyId,s]).toString('base64')}\ntrusted comment: ${comment}\n${sign(null,Buffer.concat([s,Buffer.from(comment)]),privateKey).toString('base64')}\n`).toString('base64');
}
const trust:UpdateTrust={publicKey:key,repository:{fullName:'ashlrai/ashlr-hub',repositoryId:1263526319,repositoryNodeId:'R_kgDOS0_hrw',ownerLogin:'ashlrai',ownerId:258113726,ownerNodeId:'O_kgDOD2KAvg'},channel:'stable',platform:'darwin-aarch64'};
function tar(rows:{path:string;data:Buffer|string;mode?:number;directory?:boolean}[]) {
  const parts:Buffer[]=[];
  for(const row of rows) {
    const data=Buffer.from(row.data);const h=new Header({path:row.path,type:row.directory?'Directory':'File',size:data.length,mode:row.mode??0o644,uid:0,gid:0,mtime:new Date(0)});
    h.encode();parts.push(h.block!,data,Buffer.alloc((512-data.length%512)%512));
  }
  return gzipSync(Buffer.concat([...parts,Buffer.alloc(1024)]));
}
function write(path:string,data:Buffer|string,mode=0o600) {fs.mkdirSync(dirname(path),{recursive:true,mode:0o700});fs.writeFileSync(path,data,{mode});fs.chmodSync(path,mode);}
function fileIdentity(path:string) {const s=fs.lstatSync(path);return {dev:s.dev,ino:s.ino,ctimeMs:s.ctimeMs,mode:s.mode};}
beforeEach(()=>{for(const spy of Object.values(ports))spy.mockReset();ownPorts.dirty=false;});
afterEach(()=>{for(const fn of finalizers.splice(0).reverse())fn();vi.unstubAllEnvs();for(const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true});});

function fixture(profileName:DesktopUpdateProfileName='legacy-v1',currentPackageName='@ashlr/hub',archivePackageName?:string) {
  const profile=getDesktopUpdateProfile(profileName);
  const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'artifact-installer-')));fs.chmodSync(root,0o700);roots.push(root);
  const home=join(root,'home'),artifacts=join(root,'paired'),candidateRoot=join(root,'candidate'),bundle=join(root,'bundle');
  for(const path of [home,artifacts,candidateRoot,bundle])fs.mkdirSync(path,{mode:0o700});
  const revision='b'.repeat(40),tree='c'.repeat(40),version='3.25.2';
  const code=Buffer.from('throw new Error("candidate helpers must never execute");');
  const core={v:1 as const,roots:['dist/core/authority/fixture.js'],missingRoots:[],files:[{path:'dist/core/authority/fixture.js',sha256:hash(code),bytes:code.length}],packages:[],unresolved:[]};
  const surface={...core,digest:authoritySurfaceDigest(core)};
  const launcher=fs.readFileSync(resolve(import.meta.dirname,'../bin/ashlr'));
  const cli=tar([
    {path:'package/package.json',data:JSON.stringify({name:archivePackageName??profile.packageName,version,type:'module',bin:{ashlr:'bin/ashlr',phm:'bin/ashlr'}})},
    {path:'package/bin/ashlr',data:launcher,mode:0o755},
    {path:'package/dist/build-identity.json',data:JSON.stringify({schemaVersion:1,packageVersion:version,revision,dirty:false,provenance:'git'})},
    {path:'package/dist/cli/index.js',data:code},{path:'package/dist/core/universe/index.js',data:code},
    {path:'package/dist/core/authority/fixture.js',data:code},{path:'package/dist/authority-surface.json',data:JSON.stringify(surface)},
  ]);
  const make=(filename:string,data:Buffer)=>({filename,url:`https://github.com/${profile.repository}/releases/download/v${version}/${filename}`,bytes:data.length,sha256:hash(data),signature:signature(data)});
  const m={schemaVersion:profile.schemaVersion,kind:'phantom-paired-release',channel:'stable',platform:'darwin-aarch64',version,
    repository:{nameWithOwner:profile.repository,repositoryId:1263526319,repositoryNodeId:'R_kgDOS0_hrw',ownerId:258113726,ownerLogin:'ashlrai',defaultBranch:'master'},source:{revision,tree},authoritySurfaceDigest:surface.digest,
    cli:{...make(`${profile.archivePrefix}-${version}.tgz`,cli),packageName:profile.packageName,binName:'ashlr'},
    app:{...make(`Phantom_${version}_aarch64.app.tar.gz`,Buffer.from('pending')),bundleIdentifier:'ai.ashlr.desktop',executable:'ashlr-desktop',inventorySha256:'e'.repeat(64),signer:'F'.repeat(40)},
    qualification:{manifestSha256:'0'.repeat(64),archiveSha256:'1'.repeat(64),packageSha256:hash(cli),qualificationSha256:'2'.repeat(64),producer:{runId:10,runAttempt:1,eventSha:revision},attestor:{revision:'a'.repeat(40),runId:20,runAttempt:1},audit:{revision,runId:30,runAttempt:1}}} as CompatibleUpdateManifest;
  const marker=canonicalJson({schemaVersion:1,version,source:m.source,authoritySurfaceDigest:m.authoritySurfaceDigest,packageSha256:m.cli.sha256});
  const appRows=[...['Phantom.app','Phantom.app/Contents','Phantom.app/Contents/MacOS','Phantom.app/Contents/Resources'].map(path=>({path,data:'',mode:0o755,directory:true})),
    {path:'Phantom.app/Contents/Info.plist',data:JSON.stringify({CFBundleName:'Phantom',CFBundleDisplayName:'Phantom',CFBundleIdentifier:'ai.ashlr.desktop',CFBundleExecutable:'ashlr-desktop',CFBundleShortVersionString:version,CFBundleVersion:version})},
    {path:'Phantom.app/Contents/MacOS/ashlr-desktop',data:code,mode:0o755},{path:'Phantom.app/Contents/MacOS/ashlr',data:code,mode:0o755},
    {path:'Phantom.app/Contents/Resources/phantom-release.json',data:marker}];
  const app=tar(appRows);Object.assign(m.app,make(m.app.filename,app));
  const source=fs.mkdtempSync(join(root,'source-app-'));fs.chmodSync(source,0o700);
  const appRoot=extractSignedAppArchive(app,source);
  const base=originalTransaction.createLocalAppTransactionIo({packageRoot:resolve(import.meta.dirname,'..'),home});
  m.app.inventorySha256=base.appInventory(appRoot);
  const publish=()=> {
    const manifestText=canonicalJson(m),s=signature(Buffer.from(manifestText));
    write(join(artifacts,'manifest.json'),manifestText);write(join(artifacts,'manifest.json.sig'),s,0o644);
    write(join(artifacts,'latest.json'),canonicalJson({version,platforms:{'darwin-aarch64':{url:m.app.url,signature:m.app.signature}},phantom:{manifestText,signature:s}}));
  };
  for(const [a,data] of [[m.app,app],[m.cli,cli]] as const){write(join(artifacts,a.filename),data);write(join(artifacts,a.filename+'.sig'),a.signature,0o644);}
  fs.mkdirSync(join(artifacts,'tools'),{mode:0o700});fs.symlinkSync('/not/a/trusted/executable',join(artifacts,'tools','node'));publish();
  write(join(bundle,m.cli.filename),cli,0o644);
  const proof={source:m.source,manifestSha256:m.qualification.manifestSha256,archiveSha256:m.qualification.archiveSha256,packageSha256:m.cli.sha256,qualificationSha256:m.qualification.qualificationSha256,
    official:m.qualification.producer,attestor:m.qualification.attestor};
  ports.verify.mockImplementation(()=>structuredClone(proof));ports.audit.mockImplementation(()=>structuredClone(m.qualification.audit));
  ports.source.mockImplementation(()=>({revision,tree,tracked:[],inputs:[]}));
  const initialImplementation={source:'exact independently qualified installer',build:'fixed compiled snapshot'};
  const implementationSnapshot=vi.fn(async()=>structuredClone(initialImplementation));
  const primitives={verifyUpdateManifest,verifyCompatibleUpdateManifest,desktopUpdateProfileForPackage,verifyMinisign,verifyUpdateBundleRecord,inspectSignedAppArchive,extractSignedAppArchive,verifyInstalledRuntimeArchive,readPinnedRuntimeArchive,extractPinnedRuntimeArchive,extractPinnedRuntimeArchiveWithTiming,verifyAuthoritySurfaceAt,trust,appleSigner:m.app.signer};
  const deps={home,environment:{HOME:home,PATH:'/usr/bin:/bin',LANG:'C',LC_ALL:'C'},primitives,implementationSnapshot,initialImplementation,
    transport:{githubRead:vi.fn(()=>{throw new Error('live network forbidden');}),attestRun:vi.fn(()=>{throw new Error('live network forbidden');})}};
  const oldRevision='a'.repeat(40),old=join(home,'.local/share/ashlr/releases',oldRevision),current=join(home,'.local/share/ashlr/current');
  write(join(old,'package.json'),JSON.stringify({name:currentPackageName,version:'3.25.1'}),0o644);write(join(old,'bin/ashlr'),launcher,0o755);
  write(join(old,'dist/build-identity.json'),JSON.stringify({schemaVersion:1,provenance:'git',dirty:false,revision:oldRevision,packageVersion:'3.25.1'}),0o644);
  fs.symlinkSync(old,current);write(join(home,'.ashlr/KILL'),'');
  const applications=join(root,'Applications');fs.mkdirSync(applications,{mode:0o700});fs.cpSync(appRoot,join(applications,'Phantom.app'),{recursive:true,preserveTimestamps:true});
  const oldPlist=join(applications,'Phantom.app/Contents/Info.plist'),oldContents=JSON.parse(fs.readFileSync(oldPlist,'utf8'));oldContents.CFBundleVersion='3.25.1';oldContents.CFBundleShortVersionString='3.25.1';write(oldPlist,JSON.stringify(oldContents),0o644);
  const retained=join(applications,'.phantom-install-existing-held');write(join(retained,'transaction.json'),'old HELD evidence');write(join(retained,'previous-app.zip'),'old full backup');
  let now=0,live=false,health=true;const census={leases:[] as unknown[],unknown:0,reaped:0};
  const mapped=(path:string)=>path.startsWith('/Applications/')?join(applications,path.slice('/Applications/'.length)):path;
  const io={...base,platform:'darwin',clock:()=>now,sleep:async(ms:number)=>{now+=ms;},fetchStatus:vi.fn(async()=>health?200:503),log:vi.fn(),executionLeaseCensus:vi.fn(async()=>census)};
  for(const name of ['lstat','exists','appInventory','readBoundedFile']){const method=base[name].bind(base);io[name]=(path:string,...args:any[])=>method(mapped(path),...args);}
  const stages=new Map<string,ReturnType<typeof fileIdentity>>();
  io.makeInstallStage=()=>{const actual=fs.mkdtempSync(join(applications,'.phantom-install-')),logical='/Applications/'+basename(actual);stages.set(logical,fileIdentity(actual));return logical;};
  io.writeInstallJournal=(owner:string,value:unknown)=>{expect(fileIdentity(mapped(owner))).toMatchObject({dev:stages.get(owner)!.dev,ino:stages.get(owner)!.ino});write(join(mapped(owner),'transaction.json'),JSON.stringify(value));};
  io.renameExclusive=(from:string,to:string,expected:any)=>{const s=fs.lstatSync(mapped(from));expect({dev:s.dev,ino:s.ino}).toEqual({dev:expected.dev,ino:expected.ino});expect(fs.existsSync(mapped(to))).toBe(false);fs.renameSync(mapped(from),mapped(to));};
  io.removeInstallTree=(path:string,owner:string)=>{expect(dirname(path)).toBe(owner);expect(stages.has(owner)).toBe(true);fs.rmSync(mapped(path),{recursive:true,force:true});};
  ports.createIo.mockReturnValue(io);
  const archives=new Map<string,string>();
  ports.spawn.mockImplementation((bin:string,args:string[],options:any)=> {
    if(bin==='/usr/bin/python3'){
      expect(args.slice(0,3)).toEqual(['-I','-S','-c']);expect(args.at(-1)).toBe('check');
      expect(options.env).toEqual({PATH:'/usr/bin:/bin',LANG:'C',LC_ALL:'C'});return {status:0,stdout:''};
    }
    expect(options.env).toEqual(deps.environment);
    if(bin==='/usr/bin/plutil')return {status:0,stdout:JSON.parse(fs.readFileSync(mapped(args.at(-1)!),'utf8'))[args[1]]+'\n'};
    if(bin==='/usr/bin/codesign'){expect(args[0]).toBe('--verify');return {status:0,stdout:''};}
    if(bin==='/usr/bin/ditto') {
      if(args[0]==='-c'){const source=args.at(-2)!,archive=args.at(-1)!,saved=fs.mkdtempSync(join(root,'archive-copy-'));fs.cpSync(mapped(source),join(saved,basename(source)),{recursive:true,preserveTimestamps:true});archives.set(archive,saved);write(mapped(archive),'inert macOS zip port');}
      else if(args[0]==='-x'){fs.mkdirSync(mapped(args.at(-1)!),{mode:0o700});fs.cpSync(archives.get(args[2])!,mapped(args.at(-1)!),{recursive:true,preserveTimestamps:true});}
      else fs.cpSync(mapped(args[0]),mapped(args[1]),{recursive:true,preserveTimestamps:true});
      return {status:0,stdout:''};
    }
    if(bin==='/usr/bin/open') {live=true;write(join(home,'.ashlr/.desktop-sidecar.json'),JSON.stringify({desktopPid:100,sidecarPid:101,port:7777,sidecarPath:'/Applications/Phantom.app/Contents/MacOS/ashlr'}));return {status:0,stdout:''};}
    if(bin==='/bin/ps')return {status:0,stdout:live?'100 1 Thu Oct 8 00:00:00 2026 /Applications/Phantom.app/Contents/MacOS/ashlr-desktop\n101 100 Thu Oct 8 00:00:00 2026 /Applications/Phantom.app/Contents/MacOS/ashlr verse --port 7777 --no-open --json\n':''};
    if(bin==='/usr/sbin/lsof')return {status:0,stdout:health?'p101\nf8\n':'p999\nf8\n'};
    throw new Error(`unexpected inert command ${bin}`);
  });
  return {root,home,artifacts,candidateRoot,bundle,input:{candidateRoot,bundle,artifacts,apply:false},deps,m,cli,app,publish,proof,io,census,current,old,applications,retained,stages,setLive:(v:boolean)=>{live=v;},setHealth:(v:boolean)=>{health=v;}};
}

describe.skipIf(process.platform==='win32')('manual original paired artifact installer',()=> {
  it('requires exact data-directory flags and explicit apply, without URL/tool/proof overrides',()=> {
    expect(parseArtifactInstallArguments(['--candidate-source','/a','--bundle','/b','--artifacts','/c'])).toEqual({candidateRoot:'/a',bundle:'/b',artifacts:'/c',apply:false});
    expect(parseArtifactInstallArguments(['--apply','--candidate-source','/a','--bundle','/b','--artifacts','/c']).apply).toBe(true);
    for(const args of [['--force'],['--proof','/fake'],['--candidate-source','relative'],['--candidate-source','/a','--bundle','/a','--artifacts','/c'],['--apply','--apply']])expect(()=>parseArtifactInstallArguments(args)).toThrow();
  });
  it('published-release is an explicit duplicate-refusing manual flag, never a key/profile/proof override',()=> {
    expect(parseArtifactInstallArguments(['--published-release','--candidate-source','/a','--bundle','/b','--artifacts','/c']).publishedRelease).toBe(true);
    expect(()=>parseArtifactInstallArguments(['--published-release','--published-release'])).toThrow(/duplicate/);
    for(const flag of ['--trust','--public-key','--historical-proof','--profile'])expect(()=>parseArtifactInstallArguments([flag,'/fake'])).toThrow();
  });
  it('timings is opt-in and duplicate-refusing without changing input or apply admission',()=> {
    const args=['--candidate-source','/a','--bundle','/b','--artifacts','/c'];
    expect(parseArtifactInstallArguments([...args,'--timings'])).toEqual({...parseArtifactInstallArguments(args),timings:true});
    expect(()=>parseArtifactInstallArguments([...args,'--timings','--timings'])).toThrow(/duplicate/);
  });
  it('records separate nested and repeated monotonic spans without changing real install checks',async()=> {
    const f=fixture(),records:any[]=[];let clock=0;
    const result=await withArtifactInstallTiming(async()=> {
      const inspected=await inspectDesktopArtifactInstall(f.input,f.deps);
      return applyInspectedDesktopArtifacts(inspected);
    },{emit:(record:any)=>records.push(record),now:()=>++clock});
    expect(result).toMatchObject({state:'installed',installationPerformed:true,authorityResumed:false});
    expect(ports.verify).toHaveBeenCalledTimes(4);
    const summary=records.find(record=>record.kind==='artifact-runtime-extraction-timing');
    expect(summary).toMatchObject({schemaVersion:1,outcome:'returned'});
    expect(summary.buckets['leaf-fsync'].completed).toBe(summary.buckets['leaf-open'].completed);
    expect(summary.buckets['leaf-close'].completed).toBe(summary.buckets['leaf-open'].completed);
    expect(summary.durationMs).toBeGreaterThanOrEqual(0);
    expect(summary.unattributedMs).toBeGreaterThanOrEqual(0);
    expect(Object.keys(summary).sort()).toEqual(['schemaVersion','kind','sequence','parentSpanId','outcome','durationMs','unattributedMs','writtenBytes','buckets'].sort());
    for(const label of ['install-total','native-app-extraction','native-app-inspection']) {
      expect(records.filter(record=>record.event==='finished' && record.label===label)).toHaveLength(1);
    }
    const starts=records.filter(record=>record.event==='started'),finishes=records.filter(record=>record.event==='finished');
    expect(starts.length).toBeGreaterThan(20);expect(finishes).toHaveLength(starts.length);
    expect(new Set(starts.map(record=>record.spanId)).size).toBe(starts.length);
    expect(starts.some(record=>record.parentSpanId!==null)).toBe(true);
    expect(starts.find(record=>record.spanId===summary.parentSpanId)?.label).toBe('staging');
    expect(starts.filter(record=>record.label==='late-hosted-proof')).toHaveLength(3);
    for(const finish of finishes) {
      expect(finish).toMatchObject({schemaVersion:1,kind:'artifact-install-timing',outcome:'returned'});
      expect(finish.durationMs).toBeGreaterThanOrEqual(0);
      expect(starts.find(start=>start.spanId===finish.spanId)?.label).toBe(finish.label);
      if(finish.parentSpanId!==null)expect(starts.some(start=>start.spanId===finish.parentSpanId)).toBe(true);
      expect(Object.keys(finish).sort()).toEqual(['category','durationMs','event','kind','label','outcome','parentSpanId','schemaVersion','sequence','spanId']);
    }
    expect(records.map(record=>record.sequence)).toEqual(records.map((_,index)=>index+1));
    expect(JSON.stringify(records)).not.toContain(f.root);
    expect(JSON.stringify(records)).not.toMatch(/argv|ownerToken|credential|stdout|manifestText/);
  });
  it('retains synchronous and async failures without exposing private errors',async()=> {
    const f=fixture(),records:any[]=[];
    const privateError=new Error('/private/credential diagnostic payload');
    f.deps.implementationSnapshot.mockRejectedValueOnce(privateError);
    await expect(withArtifactInstallTiming(()=>inspectDesktopArtifactInstall(f.input,f.deps),{emit:(record:any)=>records.push(record)})).rejects.toBe(privateError);
    expect(records.find(record=>record.event==='finished' && record.label==='implementation')).toMatchObject({outcome:'threw'});
    expect(privateError).toHaveProperty('installerPhase','implementation');
    records.length=0;
    ports.source.mockImplementationOnce(()=>{throw privateError;});
    await expect(withArtifactInstallTiming(()=>inspectDesktopArtifactInstall(f.input,f.deps),{emit:(record:any)=>records.push(record)})).rejects.toBe(privateError);
    expect(records.find(record=>record.event==='finished' && record.label==='source')).toMatchObject({outcome:'threw'});
    expect(JSON.stringify(records)).not.toMatch(/private|credential|payload/);
  });
  it.each(['missing','throws','reversed'] as const)('keeps %s clock readings unknown rather than inventing zero durations',async kind=> {
    const f=fixture(),records:any[]=[];let clock=1000;
    const now=()=>{if(kind==='throws')throw Error('private clock');return kind==='missing'?NaN:--clock;};
    await withArtifactInstallTiming(()=>inspectDesktopArtifactInstall(f.input,f.deps),{emit:(record:any)=>records.push(record),now});
    const finishes=records.filter(record=>record.event==='finished');expect(finishes.length).toBeGreaterThan(0);
    for(const finish of finishes)expect(finish).toMatchObject({durationMs:null,unknownReason:kind==='reversed'?'clock-reversed':'clock-unavailable',outcome:'returned'});
  });
  it.each(['synchronous','asynchronous'] as const)('%s diagnostic sink failure cannot prevent installation or erase rollback evidence',async kind=> {
    const f=fixture(),emit=vi.fn(()=>{if(kind==='asynchronous')return Promise.reject(Error('/private/log sink failed'));throw Error('/private/log sink failed');});
    const inspected=await withArtifactInstallTiming(()=>inspectDesktopArtifactInstall(f.input,f.deps),{emit});
    f.setHealth(false);
    const error=await withArtifactInstallTiming(()=>applyInspectedDesktopArtifacts(inspected),{emit}).catch((error:unknown)=>error);
    expect(emit).toHaveBeenCalled();expect(error).toBeInstanceOf(Error);
    expect(artifactInstallFailure(error)).toEqual({state:'rollback-held',phase:'owned-health',installationAccepted:false,authorityResumed:false});
    expect([...f.stages.keys()].map(owner=>JSON.parse(fs.readFileSync(join(f.applications,basename(owner),'transaction.json'),'utf8')).phase)).toEqual(['rollback-held']);
  });
  it('keeps concurrent timing scopes independent and leaves later ordinary inspection untraced',async()=> {
    const first=fixture(),second=fixture(),a:any[]=[],b:any[]=[];
    await Promise.all([withArtifactInstallTiming(()=>inspectDesktopArtifactInstall(first.input,first.deps),{emit:(record:any)=>a.push(record)}),
      withArtifactInstallTiming(()=>inspectDesktopArtifactInstall(second.input,second.deps),{emit:(record:any)=>b.push(record)})]);
    for(const rows of [a,b])expect(rows.map(record=>record.sequence)).toEqual(rows.map((_,index)=>index+1));
    const count=a.length+b.length;
    await inspectDesktopArtifactInstall(second.input,second.deps);expect(a.length+b.length).toBe(count);
  });
  it('forwards public admission at all four real transaction boundaries without hosted adoption, clears no Stop and resumes no authority',async()=> {
    const f=fixture(),input={...f.input,publishedRelease:true},cap=Object.freeze({});
    ports.publication.mockImplementation(async envelope=>{verifyCompatibleUpdateManifest({manifestText:envelope.manifestText,signature:envelope.signature},trust);return cap;});
    ports.historical.mockImplementation((_input,token)=>{expect(token).toBe(cap);return structuredClone({...f.proof,publication:{digest:'stable original signed release'}});});
    const inspected=await inspectDesktopArtifactInstall(input,f.deps);
    expect(inspected).toMatchObject({verificationMode:'published-release',installationPerformed:false});
    expect(await applyInspectedDesktopArtifacts(inspected)).toMatchObject({state:'installed',authorityResumed:false});
    expect(ports.publication).toHaveBeenCalledTimes(4);expect(ports.historical).toHaveBeenCalledTimes(4);expect(ports.verify).not.toHaveBeenCalled();expect(ports.audit).toHaveBeenCalledTimes(4);
    expect(fs.existsSync(join(f.home,'.ashlr/KILL'))).toBe(true);
    expect(ports.publication.mock.calls.every(([envelope])=>Object.keys(envelope).sort().join(',')==='downloadRead,githubRead,manifestText,signature')).toBe(true);
  });
  it.each([3,4])('published fresh proof refusal at publication%d restores the original app and pointer with no resume',async contact=> {
    const f=fixture(),input={...f.input,publishedRelease:true},originalApp=f.io.appInventory('/Applications/Phantom.app');
    ports.publication.mockImplementation(async envelope=>{verifyCompatibleUpdateManifest({manifestText:envelope.manifestText,signature:envelope.signature},trust);return Object.freeze({});});
    ports.historical.mockImplementation(()=>{if(ports.historical.mock.calls.length===contact)throw new Error('fresh public ancestry/protection refused');return structuredClone({...f.proof,publication:{digest:'stable original signed release'}});});
    const inspected=await inspectDesktopArtifactInstall(input,f.deps);
    await expect(applyInspectedDesktopArtifacts(inspected)).rejects.toThrow(/fresh public ancestry/);
    expect(fs.readlinkSync(f.current)).toBe(f.old);expect(f.io.appInventory('/Applications/Phantom.app')).toBe(originalApp);
    expect([...f.stages.keys()].map(owner=>JSON.parse(fs.readFileSync(join(f.applications,basename(owner),'transaction.json'),'utf8')).phase)).toEqual(['rolled-back']);
    expect(fs.existsSync(join(f.home,'.ashlr/KILL'))).toBe(true);
  });
  it('uses direct normal verifier/Audit forwarding of signed run/source policy, not caller proof',async()=> {
    const f=fixture();await verifyManualDesktopSource({...f.input,policy:{runId:999},receipt:f.proof},f.m,f.deps.transport);
    expect(ports.verify).toHaveBeenCalledWith({root:f.candidateRoot,revision:f.m.source.revision,bundle:f.bundle,policy:{runId:10,runAttempt:1,attestorSha:'a'.repeat(40),attestorRun:20,attestorAttempt:1},githubRead:f.deps.transport.githubRead,attestRun:f.deps.transport.attestRun});
    expect(ports.audit).toHaveBeenCalledWith({root:f.candidateRoot,repository:'ashlrai/ashlr-hub',revision:f.m.source.revision,runId:30,runAttempt:1,read:f.deps.transport.githubRead});
  });
  it('default inspection verifies real signatures/archive/resource with public signature modes and unused tools, without stages/census or candidate execution',async()=> {
    const f=fixture(),before=fs.readdirSync(f.home).sort(),inputs=fs.readdirSync(f.artifacts).map(n=>[n,fileIdentity(join(f.artifacts,n))]);
    expect(await inspectDesktopArtifactInstall(f.input,f.deps)).toMatchObject({state:'verified-artifacts',version:'3.25.2',installationPerformed:false,authorityResumed:false});
    expect(ports.createIo).not.toHaveBeenCalled();expect(f.io.executionLeaseCensus).not.toHaveBeenCalled();expect(ports.spawn).not.toHaveBeenCalled();
    expect(fs.readdirSync(f.home).sort()).toEqual(before);expect(fs.readdirSync(f.artifacts).map(n=>[n,fileIdentity(join(f.artifacts,n))])).toEqual(inputs);
  });
  it.each(['stop','active-lease','unknown-lease','native','quota-pending','quota-lock'])('explicit apply holds %s before hosted proof or install effects',async kind=> {
    const f=fixture(),oldApp=f.io.appInventory('/Applications/Phantom.app'),held=fs.readFileSync(join(f.retained,'transaction.json'));
    if(kind==='stop')fs.unlinkSync(join(f.home,'.ashlr/KILL'));
    if(kind==='active-lease')f.census.leases.push({runId:'held'});
    if(kind==='unknown-lease')f.census.unknown=1;
    if(kind==='native')f.setLive(true);
    if(kind.startsWith('quota-'))write(join(f.home,'.ashlr/account-connections/ledger',kind==='quota-pending'?'.resource-quota-refresh-pending.json':'.resource-quota-refresh.lock'),'held');
    const error=await runDesktopArtifactInstall({...f.input,apply:true},f.deps).catch(error=>error);
    expect(artifactInstallFailure(error)).toEqual({state:'held',phase:'quiescence',installationAccepted:false,authorityResumed:false});
    expect(ports.verify).not.toHaveBeenCalled();expect(ports.audit).not.toHaveBeenCalled();expect(ports.publication).not.toHaveBeenCalled();
    expect(f.deps.transport.githubRead).not.toHaveBeenCalled();expect(f.deps.transport.attestRun).not.toHaveBeenCalled();
    if(kind==='native' || kind.startsWith('quota-'))expect(ports.spawn).toHaveBeenCalledWith('/bin/ps',['-axww','-o','pid=,ppid=,lstart=,args='],
      {cwd:resolve(import.meta.dirname,'..'),encoding:'utf8',timeout:120_000,maxBuffer:1024*1024,env:f.deps.environment});
    expect(f.stages.size).toBe(0);expect(fs.readlinkSync(f.current)).toBe(f.old);expect(f.io.appInventory('/Applications/Phantom.app')).toBe(oldApp);
    expect(fs.existsSync(join(f.home,'.local/share/ashlr/releases',f.m.source.revision))).toBe(false);
    for(const name of ['phm','ashlr'])expect(fs.existsSync(join(f.home,'.local/bin',name))).toBe(false);
    if(kind.startsWith('quota-'))expect(fs.readFileSync(join(f.home,'.ashlr/account-connections/ledger',kind==='quota-pending'?'.resource-quota-refresh-pending.json':'.resource-quota-refresh.lock'),'utf8')).toBe('held');
    expect(fs.readFileSync(join(f.retained,'transaction.json'))).toEqual(held);
  });
  it('orchestrated artifact inspection does not run quiescence or mutate local state',async()=> {
    const f=fixture(),before=fs.readdirSync(f.home).sort();
    expect(await runDesktopArtifactInstall(f.input,f.deps)).toMatchObject({state:'verified-artifacts',installationPerformed:false});
    expect(ports.createIo).not.toHaveBeenCalled();expect(f.io.executionLeaseCensus).not.toHaveBeenCalled();expect(fs.readdirSync(f.home).sort()).toEqual(before);
  });
  it('a lease appearing after the early check still blocks before staging',async()=> {
    const f=fixture();ports.verify.mockImplementation(()=>{f.census.leases.push({runId:'new-work'});return structuredClone(f.proof);});
    await expect(runDesktopArtifactInstall({...f.input,apply:true},f.deps)).rejects.toThrow();
    expect(ports.verify).toHaveBeenCalledTimes(1);expect(f.stages.size).toBe(0);expect(fs.readlinkSync(f.current)).toBe(f.old);
  });
  it('orchestrated valid published apply retains all four fresh hosted proofs',async()=> {
    const f=fixture(),cap=Object.freeze({});
    ports.publication.mockImplementation(async envelope=>{verifyCompatibleUpdateManifest({manifestText:envelope.manifestText,signature:envelope.signature},trust);return cap;});
    ports.historical.mockImplementation((_input,token)=>{expect(token).toBe(cap);return structuredClone({...f.proof,publication:{digest:'stable original signed release'}});});
    expect(await runDesktopArtifactInstall({...f.input,apply:true,publishedRelease:true},f.deps)).toMatchObject({state:'installed',installationPerformed:true,authorityResumed:false});
    expect(ports.publication).toHaveBeenCalledTimes(4);expect(ports.historical).toHaveBeenCalledTimes(4);expect(ports.audit).toHaveBeenCalledTimes(4);
  });
  it('real isolated census holds a live lease and reaps it only after its owner exits',async()=> {
    const f=fixture();vi.stubEnv('HOME',f.home);vi.stubEnv('USERPROFILE',f.home);
    const moduleUrl=(path:string)=>pathToFileURL(resolve(import.meta.dirname,'../src/core/sandbox',path)).href;
    const realHomeUrl=pathToFileURL(resolve(import.meta.dirname,'../src/core/real-home.ts')).href;
    const child=await startTsxChild(`import { useProcessHomeForTest } from ${JSON.stringify(realHomeUrl)};
      useProcessHomeForTest();
      import { acquireOutwardMutationFence, releaseOutwardMutationFence } from ${JSON.stringify(moduleUrl('mutation-fence.ts'))};
      import { registerExecutionLease } from ${JSON.stringify(moduleUrl('execution-leases.ts'))};
      const fence=acquireOutwardMutationFence(5000); const reg=registerExecutionLease(fence,{runId:'child',repoKey:'/fixture/repo',engine:'fixture'});
      releaseOutwardMutationFence(fence); if(!reg.ok)process.exit(3); console.log('LEASE-READY'); setInterval(()=>{},1000);`,f.home,'LEASE-READY');
    f.io.executionLeaseCensus.mockImplementation(async()=>censusExecutionLeases());
    try {
      await expect(runDesktopArtifactInstall({...f.input,apply:true},f.deps)).rejects.toThrow();
      expect(ports.verify).not.toHaveBeenCalled();expect(ports.audit).not.toHaveBeenCalled();
      const directory=join(f.home,'.ashlr/authority/leases');expect(fs.readdirSync(directory).filter(n=>n.startsWith('exec-'))).toHaveLength(1);
      await child.kill();
      ports.verify.mockImplementation(()=>{throw new Error('fixture proof stop after early census');});
      await expect(runDesktopArtifactInstall({...f.input,apply:true},f.deps)).rejects.toThrow('fixture proof stop');
      expect(f.io.log).toHaveBeenCalledWith(expect.stringContaining('reaped 1 proven-dead execution leases'));
      expect(fs.readdirSync(directory).filter(n=>n.startsWith('exec-'))).toHaveLength(0);
      ports.verify.mockClear();ports.audit.mockClear();
      const uncertain=join(directory,'exec-aaaaaaaaaaaaaaaa-uncertain.lock');fs.symlinkSync(join(f.root,'missing'),uncertain);
      await expect(runDesktopArtifactInstall({...f.input,apply:true},f.deps)).rejects.toThrow();
      expect(ports.verify).not.toHaveBeenCalled();expect(fs.lstatSync(uncertain).isSymbolicLink()).toBe(true);
    } finally {await child.kill();}
  },60_000);
  it.each(['manifest','archive','qualification','package','producer','attestor','audit','source'])('refuses mixed %s proof before IO',async kind=> {
    const f=fixture(),p=structuredClone(f.proof);
    if(kind==='producer')p.official.runId++;else if(kind==='attestor')p.attestor.runId++;else if(kind==='audit')ports.audit.mockReturnValue({...f.m.qualification.audit,runId:99});else if(kind==='source')p.source={...p.source,tree:'f'.repeat(40)};else p[`${kind}Sha256` as keyof typeof p]='f'.repeat(64) as never;
    ports.verify.mockReturnValue(p);await expect(inspectDesktopArtifactInstall(f.input,f.deps)).rejects.toThrow();expect(ports.createIo).not.toHaveBeenCalled();
  });
  it.each(['signature','app-byte','cli-byte','latest','extra','leaf-link','hardlink','writable-signature','ancestor-link'])('refuses %s finalized input without any installation',async kind=> {
    const f=fixture();
    if(kind==='signature')write(join(f.artifacts,'manifest.json.sig'),signature(Buffer.from('wrong')),0o644);
    if(kind==='app-byte')write(join(f.artifacts,f.m.app.filename),'wrong');
    if(kind==='cli-byte')write(join(f.artifacts,f.m.cli.filename),'wrong');
    if(kind==='latest')write(join(f.artifacts,'latest.json'),'{}');
    if(kind==='extra')write(join(f.artifacts,'extra.json'),'{}');
    if(kind==='leaf-link'){fs.renameSync(join(f.artifacts,f.m.cli.filename),join(f.root,'original'));fs.symlinkSync(join(f.root,'original'),join(f.artifacts,f.m.cli.filename));}
    if(kind==='hardlink')fs.linkSync(join(f.artifacts,'manifest.json'),join(f.root,'another-link'));
    if(kind==='writable-signature')fs.chmodSync(join(f.artifacts,'manifest.json.sig'),0o666);
    if(kind==='ancestor-link'){fs.renameSync(f.artifacts,f.artifacts+'-real');fs.symlinkSync(f.artifacts+'-real',f.artifacts);}
    await expect(inspectDesktopArtifactInstall(f.input,f.deps)).rejects.toThrow();expect(ports.createIo).not.toHaveBeenCalled();
  });
  it('rejects reused/saved admission and an implementation change after imported code was captured',async()=> {
    const f=fixture(),r=await inspectDesktopArtifactInstall(f.input,f.deps);
    await expect(applyInspectedDesktopArtifacts(JSON.parse(JSON.stringify(r)))).rejects.toThrow(/in-process/);
    f.deps.implementationSnapshot.mockResolvedValue({source:'changed',build:'fixed compiled snapshot'});
    await expect(inspectDesktopArtifactInstall(f.input,f.deps)).rejects.toThrow(/compiled imports/);
  });
  it.each(['stop','active-lease','unknown-lease','native','alias','old-version'])('refuses %s preflight before creating a release/journal',async kind=> {
    const f=fixture(),r=await inspectDesktopArtifactInstall(f.input,f.deps);
    if(kind==='stop')fs.unlinkSync(join(f.home,'.ashlr/KILL'));
    if(kind==='active-lease')f.census.leases.push({runId:'held'});
    if(kind==='unknown-lease')f.census.unknown=1;
    if(kind==='native')f.setLive(true);
    if(kind==='alias')write(join(f.home,'.local/bin/phm'),'unrelated user file');
    if(kind==='old-version'){
      write(join(f.old,'package.json'),JSON.stringify({name:'@ashlr/hub',version:'3.25.3'}));
      write(join(f.old,'dist/build-identity.json'),JSON.stringify({schemaVersion:1,provenance:'git',dirty:false,revision:'a'.repeat(40),packageVersion:'3.25.3'}),0o644);
    }
    await expect(applyInspectedDesktopArtifacts(r)).rejects.toThrow();expect(f.stages.size).toBe(0);expect(fs.existsSync(join(f.home,'.local/share/ashlr/releases',f.m.source.revision))).toBe(false);
  });
  it('runs the real preserveSigned transaction on inert macOS ports and original bytes, with four fresh proofs and actual owned health',async()=> {
    const f=fixture(),held=fs.readFileSync(join(f.retained,'transaction.json')),r=await inspectDesktopArtifactInstall(f.input,f.deps);
    expect(await applyInspectedDesktopArtifacts(r)).toMatchObject({state:'installed',installationPerformed:true,authorityResumed:false,requiresOperatorAuthorityReview:true});
    const destination=join(f.home,'.local/share/ashlr/releases',f.m.source.revision);
    expect(fs.readlinkSync(f.current)).toBe(destination);await verifyInstalledRuntimeArchive(destination,{artifactPath:join(f.artifacts,f.m.cli.filename),sha256:f.m.cli.sha256,revision:f.m.source.revision,version:f.m.version});
    expect(fs.readlinkSync(join(f.home,'.local/bin/phm'))).toBe(join(f.current,'bin/ashlr'));expect(fs.readlinkSync(join(f.home,'.local/bin/ashlr'))).toBe(join(f.current,'bin/ashlr'));
    expect(ports.verify).toHaveBeenCalledTimes(4);expect(fs.readFileSync(join(f.retained,'transaction.json'))).toEqual(held);expect(fs.existsSync(join(f.home,'.ashlr/KILL'))).toBe(true);
    expect(ports.spawn.mock.calls.every(([bin,args])=>!['npm','cargo','node','bun'].includes(bin) && !(bin==='/usr/bin/codesign' && args[0]!=='--verify') && !(bin==='/usr/bin/plutil' && args[0]!=='-extract'))).toBe(true);
    await expect(applyInspectedDesktopArtifacts(r)).rejects.toThrow(/replayed/);
  });
  it.each([3,4])('refuses actual candidate byte mutation during late proof%d, restores old app/current and preserves held evidence',async contact=> {
    const f=fixture(),r=await inspectDesktopArtifactInstall(f.input,f.deps),oldApp=f.io.appInventory('/Applications/Phantom.app');
    const original=ports.verify.getMockImplementation()!;ports.verify.mockImplementation((...args)=>{if(ports.verify.mock.calls.length===contact)write(join(f.home,'.local/share/ashlr/releases',f.m.source.revision,'dist/core/authority/fixture.js'),'changed');return original(...args);});
    await expect(applyInspectedDesktopArtifacts(r)).rejects.toThrow();expect(fs.readlinkSync(f.current)).toBe(f.old);expect(f.io.appInventory('/Applications/Phantom.app')).toBe(oldApp);
    expect([...f.stages.keys()].map(owner=>JSON.parse(fs.readFileSync(join(f.applications,basename(owner),'transaction.json'),'utf8')).phase)).toEqual(['rolled-back']);
    expect(fs.readFileSync(join(f.retained,'transaction.json'),'utf8')).toBe('old HELD evidence');
  });
  it.each(['hosted-proof','aliases','quiescence'])('reports the actual late %s boundary after the app move, preserving rollback and private errors',async kind=> {
    const f=fixture(),r=await inspectDesktopArtifactInstall(f.input,f.deps),oldApp=f.io.appInventory('/Applications/Phantom.app');
    const original=ports.verify.getMockImplementation()!;let refuseCensus=false;
    ports.verify.mockImplementation((...args)=>{
      if(ports.verify.mock.calls.length===4) {
        if(kind==='hosted-proof')throw new Error('private /account/credential/path and secret command output');
        if(kind==='aliases')write(join(f.home,'.local/bin/phm'),'unrelated appeared file');
        if(kind==='quiescence')refuseCensus=true;
      }
      return original(...args);
    });
    if(kind==='quiescence')f.io.executionLeaseCensus.mockImplementation(async()=>{
      if(refuseCensus){refuseCensus=false;return {leases:[],unknown:1,reaped:0};}return f.census;
    });
    const error=await applyInspectedDesktopArtifacts(r).catch(error=>error);
    expect(error).toBeInstanceOf(Error);
    expect(artifactInstallFailure(error)).toEqual({state:'rolled-back',phase:`late-${kind}`,installationAccepted:false,authorityResumed:false});
    expect(JSON.stringify(artifactInstallFailure(error))).not.toMatch(/private|credential|secret|\/account/);
    expect(f.io.appInventory('/Applications/Phantom.app')).toBe(oldApp);expect(fs.readlinkSync(f.current)).toBe(f.old);
    expect(fs.readFileSync(join(f.retained,'transaction.json'),'utf8')).toBe('old HELD evidence');
    const journal=join(f.applications,basename([...f.stages.keys()][0]!),'transaction.json');
    expect(JSON.parse(fs.readFileSync(journal,'utf8')).phase).toBe('rolled-back');
    expect(fs.existsSync(join(dirname(journal),'failed-bundle'))).toBe(true);
    expect(ports.spawn.mock.calls.some(([bin])=>bin==='/usr/bin/open')).toBe(false);
    await expect(applyInspectedDesktopArtifacts(r)).rejects.toThrow(/replayed/);
  });
  it('reports a refused launch without serializing child output and restores the unopened replacement',async()=> {
    const f=fixture(),r=await inspectDesktopArtifactInstall(f.input,f.deps),oldApp=f.io.appInventory('/Applications/Phantom.app');
    const original=ports.spawn.getMockImplementation()!;
    ports.spawn.mockImplementation((...args)=>args[0]==='/usr/bin/open'?{status:1,stdout:'private credential command output'}:original(...args));
    const error=await applyInspectedDesktopArtifacts(r).catch(error=>error);expect(error).toBeInstanceOf(Error);
    expect(artifactInstallFailure(error)).toEqual({state:'rolled-back',phase:'app-launch',installationAccepted:false,authorityResumed:false});
    expect(f.io.appInventory('/Applications/Phantom.app')).toBe(oldApp);expect(fs.readlinkSync(f.current)).toBe(f.old);
    expect(JSON.stringify(artifactInstallFailure(error))).not.toMatch(/private|credential|command output/);
  });
  it('does not serialize arbitrary errors, state or phase values into the CLI failure result',()=> {
    expect(artifactInstallFailure(Object.assign(new Error('/private/credential'),{installationState:'installed',installerPhase:'/private/credential',stdout:'secret'})))
      .toEqual({state:'held',phase:'preflight',installationAccepted:false,authorityResumed:false});
    expect(artifactInstallFailure(null)).toEqual({state:'held',phase:'preflight',installationAccepted:false,authorityResumed:false});
  });
  it('holds a failed live replacement without falsely restoring current/app or changing older HELD history',async()=> {
    const f=fixture(),r=await inspectDesktopArtifactInstall(f.input,f.deps);f.setHealth(false);
    const error=await applyInspectedDesktopArtifacts(r).catch(error=>error);expect(error).toBeInstanceOf(Error);
    expect(artifactInstallFailure(error)).toEqual({state:'rollback-held',phase:'owned-health',installationAccepted:false,authorityResumed:false});
    expect([...f.stages.keys()].map(owner=>JSON.parse(fs.readFileSync(join(f.applications,basename(owner),'transaction.json'),'utf8')).phase)).toEqual(['rollback-held']);
    expect(fs.readFileSync(join(f.retained,'transaction.json'),'utf8')).toBe('old HELD evidence');
  });
  it('refuses same-byte replacement after inspect and source/implementation drift before staging',async()=> {
    for(const change of ['same-bytes','candidate-source','implementation']) {
      const f=fixture(),r=await inspectDesktopArtifactInstall(f.input,f.deps);
      if(change==='same-bytes'){fs.renameSync(join(f.bundle,f.m.cli.filename),join(f.root,'retained-original.tgz'));write(join(f.bundle,f.m.cli.filename),f.cli,0o644);}
      if(change==='candidate-source')ports.source.mockReturnValue({revision:f.m.source.revision,tree:f.m.source.tree,tracked:[{changed:true}],inputs:[]});
      if(change==='implementation')f.deps.implementationSnapshot.mockResolvedValue({source:'changed',build:'fixed compiled snapshot'});
      await expect(applyInspectedDesktopArtifacts(r)).rejects.toThrow();expect(f.stages.size).toBe(0);
    }
  });
  it.each(['extra','missing','bytes','executable','directory-link','directory-mode','current'])('refuses retained %s release without overwriting it or creating a new app journal',async kind=> {
    const f=fixture(),dest=join(f.home,'.local/share/ashlr/releases',f.m.source.revision);
    const archive=await readPinnedRuntimeArchive({artifactPath:join(f.artifacts,f.m.cli.filename),sha256:f.m.cli.sha256,revision:f.m.source.revision,version:f.m.version});
    fs.mkdirSync(dest,{mode:0o700});extractPinnedRuntimeArchive(archive,dest);
    if(kind==='extra')write(join(dest,'foreign'),'preserve foreign bytes');
    if(kind==='missing')fs.unlinkSync(join(dest,'dist/cli/index.js'));
    if(kind==='bytes')write(join(dest,'dist/cli/index.js'),'preserve changed bytes',0o644);
    if(kind==='executable')fs.chmodSync(join(dest,'bin/ashlr'),0o644);
    if(kind==='directory-link'){fs.renameSync(dest,join(f.root,'original-release'));fs.symlinkSync(join(f.root,'original-release'),dest);}
    if(kind==='directory-mode')fs.chmodSync(dest,0o777);
    if(kind==='current'){
      write(join(dest,'package.json'),JSON.stringify({name:'@ashlr/hub',version:'3.25.1'}),0o644);
      write(join(dest,'dist/build-identity.json'),JSON.stringify({schemaVersion:1,provenance:'git',dirty:false,revision:f.m.source.revision,packageVersion:'3.25.1'}),0o644);
      fs.unlinkSync(f.current);fs.symlinkSync(dest,f.current);
    }
    const before=fileIdentity(dest),members=fs.readdirSync(dest).sort(),r=await inspectDesktopArtifactInstall(f.input,f.deps);
    await expect(applyInspectedDesktopArtifacts(r)).rejects.toThrow();
    expect(fileIdentity(dest)).toEqual(before);expect(fs.readdirSync(dest).sort()).toEqual(members);expect(f.stages.size).toBe(0);
    if(kind==='extra')expect(fs.readFileSync(join(dest,'foreign'),'utf8')).toBe('preserve foreign bytes');
    if(kind==='bytes')expect(fs.readFileSync(join(dest,'dist/cli/index.js'),'utf8')).toBe('preserve changed bytes');
    expect(fs.readFileSync(join(f.retained,'transaction.json'),'utf8')).toBe('old HELD evidence');
  });
  it.each([3,4])('refuses same-byte release directory replacement at late proof%d without removing either tree',async contact=> {
    const f=fixture(),r=await inspectDesktopArtifactInstall(f.input,f.deps),dest=join(f.home,'.local/share/ashlr/releases',f.m.source.revision),saved=join(f.root,'retained-release');
    const original=ports.verify.getMockImplementation()!;
    ports.verify.mockImplementation((...args)=>{if(ports.verify.mock.calls.length===contact){fs.renameSync(dest,saved);fs.cpSync(saved,dest,{recursive:true,preserveTimestamps:true});fs.chmodSync(dest,0o700);}return original(...args);});
    const error=await applyInspectedDesktopArtifacts(r).catch(error=>error);expect(error).toBeInstanceOf(Error);
    expect(artifactInstallFailure(error)).toMatchObject({state:'rolled-back',phase:'late-destination'});
    expect(fs.existsSync(saved)).toBe(true);expect(fs.existsSync(dest)).toBe(true);expect(fs.readlinkSync(f.current)).toBe(f.old);
    expect(fs.readFileSync(join(f.retained,'transaction.json'),'utf8')).toBe('old HELD evidence');
  });
  it.each([2,3])('refuses same-byte directory replacement after late package proof%d completes',async proof=> {
    const f=fixture(),r=await inspectDesktopArtifactInstall(f.input,f.deps),dest=join(f.home,'.local/share/ashlr/releases',f.m.source.revision),saved=join(f.root,'proof-retained-release');
    let calls=0;
    f.deps.primitives.verifyInstalledRuntimeArchive=async(root:string,pins:Parameters<typeof verifyInstalledRuntimeArchive>[1])=>{
      await verifyInstalledRuntimeArchive(root,pins);
      if(++calls===proof){fs.renameSync(dest,saved);fs.cpSync(saved,dest,{recursive:true,preserveTimestamps:true});fs.chmodSync(dest,0o700);}
    };
    const error=await applyInspectedDesktopArtifacts(r).catch(error=>error);expect(error).toBeInstanceOf(Error);
    expect(artifactInstallFailure(error)).toMatchObject({state:'rolled-back',phase:'late-destination'});
    expect(fs.existsSync(saved)).toBe(true);expect(fs.existsSync(dest)).toBe(true);expect(fs.readlinkSync(f.current)).toBe(f.old);
    expect(fs.readFileSync(join(f.retained,'transaction.json'),'utf8')).toBe('old HELD evidence');
  });
  it('freshly admits exact retained originals after rollback, creates a new transaction and preserves all previous evidence',async()=> {
    const f=fixture(),original=ports.verify.getMockImplementation()!,r=await inspectDesktopArtifactInstall(f.input,f.deps);
    ports.verify.mockImplementation((...args)=>{if(ports.verify.mock.calls.length===4)throw new Error('late original refusal');return original(...args);});
    await expect(applyInspectedDesktopArtifacts(r)).rejects.toThrow();
    const first=[...f.stages.keys()][0]!,journal=join(f.applications,basename(first),'transaction.json'),previousJournal=fs.readFileSync(journal);
    expect(JSON.parse(previousJournal.toString()).phase).toBe('rolled-back');
    const failed=join(dirname(journal),'failed-bundle'),failedInventory=f.io.appInventory(first+'/failed-bundle');
    expect(fs.existsSync(failed)).toBe(true);
    ports.verify.mockImplementation(original);ports.verify.mockClear();
    const fresh=await inspectDesktopArtifactInstall(f.input,f.deps);
    expect(await applyInspectedDesktopArtifacts(fresh)).toMatchObject({state:'installed',authorityResumed:false});
    expect(ports.verify).toHaveBeenCalledTimes(4);expect(f.stages.size).toBe(2);expect(fs.readFileSync(journal)).toEqual(previousJournal);
    expect(f.io.appInventory(first+'/failed-bundle')).toBe(failedInventory);expect(fs.readFileSync(join(f.retained,'transaction.json'),'utf8')).toBe('old HELD evidence');
    expect(fs.readlinkSync(f.current)).toBe(join(f.home,'.local/share/ashlr/releases',f.m.source.revision));
    await expect(applyInspectedDesktopArtifacts(fresh)).rejects.toThrow(/replayed/);
  });
  it('verifies admitted runtime entries larger than 16MiB and rejects changed lengths or bytes',async()=> {
    const f=fixture('canonical-v2');
    const original=await readPinnedRuntimeArchive({artifactPath:join(f.artifacts,f.m.cli.filename),sha256:f.m.cli.sha256,revision:f.m.source.revision,version:f.m.version,identityProfile:'canonical-v2'});
    const large=Buffer.alloc(16*1024*1024+1,0x5a);
    const leaf='dist/core/universe/builtins/preparation/preparation-bridge.mjs';
    const data=tar([...original.entries.map(entry=>({path:`package/${entry.path}`,data:entry.bytes,mode:entry.executable?0o755:0o644})),{path:`package/${leaf}`,data:large,mode:0o644}]);
    const artifactPath=join(f.root,'large-runtime.tgz');write(artifactPath,data);
    const pins={artifactPath,sha256:hash(data),revision:f.m.source.revision,version:f.m.version,identityProfile:'canonical-v2' as const};
    const archive=await readPinnedRuntimeArchive(pins);
    expect(archive.entries.find(entry=>entry.path===leaf)?.bytes.length).toBe(large.length);
    const pkg=join(f.root,'large-package');fs.mkdirSync(pkg,{mode:0o700});extractPinnedRuntimeArchive(archive,pkg);
    await verifyInstalledRuntimeArchive(pkg,pins);
    const path=join(pkg,leaf);
    write(path,large.subarray(0,-1));await expect(verifyInstalledRuntimeArchive(pkg,pins)).rejects.toThrow('installed-current-unverified');
    write(path,Buffer.concat([large,Buffer.from([0])]));await expect(verifyInstalledRuntimeArchive(pkg,pins)).rejects.toThrow('installed-current-unverified');
    const changed=Buffer.from(large);changed[changed.length-1]^=1;
    write(path,changed);await expect(verifyInstalledRuntimeArchive(pkg,pins)).rejects.toThrow('installed-current-unverified');
    write(path,large);await verifyInstalledRuntimeArchive(pkg,pins);
  });
  it('bounded extractor refuses nonempty/link destinations and original package verifier rejects added members and modes',async()=> {
    const f=fixture(),dest=join(f.root,'extract');fs.mkdirSync(dest,{mode:0o700});write(join(dest,'foreign'),'leave alone');
    expect(()=>extractSignedAppArchive(f.app,dest)).toThrow(/destination/);expect(fs.readFileSync(join(dest,'foreign'),'utf8')).toBe('leave alone');
    const archive=await readPinnedRuntimeArchive({artifactPath:join(f.artifacts,f.m.cli.filename),sha256:f.m.cli.sha256,revision:f.m.source.revision,version:f.m.version});
    const pkg=join(f.root,'package');fs.mkdirSync(pkg,{mode:0o700});extractPinnedRuntimeArchive(archive,pkg);
    const pins={artifactPath:join(f.artifacts,f.m.cli.filename),sha256:f.m.cli.sha256,revision:f.m.source.revision,version:f.m.version};await verifyInstalledRuntimeArchive(pkg,pins);
    write(join(pkg,'extra'),'not in original');await expect(verifyInstalledRuntimeArchive(pkg,pins)).rejects.toThrow();fs.unlinkSync(join(pkg,'extra'));
    fs.chmodSync(join(pkg,'bin/ashlr'),0o600);await expect(verifyInstalledRuntimeArchive(pkg,pins)).rejects.toThrow();
    expect(()=>assertPairedHostedProof(f.m,JSON.parse(JSON.stringify({...f.proof,source:{revision:'e'.repeat(40),tree:f.m.source.tree}})),f.m.qualification.audit)).toThrow();
    await readFinalizedDesktopArtifacts(f.artifacts,f.deps.primitives);
  });
});


describe.skipIf(process.platform==='win32')('manual closed identity bridge',()=> {
  it.each(['@ashlr/hub','@ashlr/phantom'])('admits genuine signed canonical originals from current %s without candidate execution',async currentName=> {
    const f=fixture('canonical-v2',currentName);
    const inspected=await inspectDesktopArtifactInstall(f.input,f.deps);
    expect(f.io.executionLeaseCensus).not.toHaveBeenCalled();expect(ports.spawn).not.toHaveBeenCalled();
    expect(await applyInspectedDesktopArtifacts(inspected)).toMatchObject({state:'installed',authorityResumed:false});
    const destination=join(f.home,'.local/share/ashlr/releases',f.m.source.revision);
    expect(JSON.parse(fs.readFileSync(join(destination,'package.json'),'utf8')).name).toBe('@ashlr/phantom');
    await verifyInstalledRuntimeArchive(destination,{artifactPath:join(f.artifacts,f.m.cli.filename),sha256:f.m.cli.sha256,revision:f.m.source.revision,version:f.m.version,identityProfile:'canonical-v2'});
    expect(ports.verify).toHaveBeenCalledTimes(4);expect(fs.readFileSync(join(f.retained,'transaction.json'),'utf8')).toBe('old HELD evidence');
  });
  it('holds canonical current to newer legacy candidate before staging or quiescence',async()=> {
    const f=fixture('legacy-v1','@ashlr/phantom'),inspected=await inspectDesktopArtifactInstall(f.input,f.deps);
    await expect(applyInspectedDesktopArtifacts(inspected)).rejects.toThrow(/candidate identity regresses/);
    expect(f.stages.size).toBe(0);expect(f.io.executionLeaseCensus).not.toHaveBeenCalled();expect(fs.readlinkSync(f.current)).toBe(f.old);
    expect(fs.readFileSync(join(f.retained,'transaction.json'),'utf8')).toBe('old HELD evidence');
  });
  it.each(['schema','repository','package','filename'])('refuses a signed canonical %s mixed tuple before any hosted proof',async kind=> {
    const f=fixture('canonical-v2');
    if(kind==='schema')f.m.schemaVersion=1;
    if(kind==='repository')f.m.repository.nameWithOwner='ashlrai/ashlr-hub';
    if(kind==='package')f.m.cli.packageName='@ashlr/hub';
    if(kind==='filename')f.m.cli.filename=`ashlr-hub-${f.m.version}.tgz`;
    f.publish();await expect(inspectDesktopArtifactInstall(f.input,f.deps)).rejects.toThrow();
    expect(ports.verify).not.toHaveBeenCalled();expect(ports.createIo).not.toHaveBeenCalled();
  });
  it('signed V2 metadata cannot admit a legacy package inside the canonical archive',async()=> {
    const f=fixture('canonical-v2','@ashlr/hub','@ashlr/hub');
    await expect(inspectDesktopArtifactInstall(f.input,f.deps)).rejects.toThrow(/local runtime archive: package name,/);
    expect(ports.verify).not.toHaveBeenCalled();expect(ports.createIo).not.toHaveBeenCalled();
  });
});

/** Read-only git/bundle/qualification base built once per suite so each test
 * gets fresh in-memory mocks and manifests without re-initializing git/tarballs. */
function publishedFixtureBase(suiteFinalizers: Array<() => void>) {
  const rootsBefore = roots.length;
  const f=fixture();
  for (const root of roots.splice(rootsBefore)) suiteFinalizers.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const hosted=qualifiedFixture({after:(fn:()=>void)=>suiteFinalizers.push(fn)});
  // A historical release is attested as the candidate commit. The live fixture's
  // synthetic master tip is a different sha, which the trusted-master lookup
  // correctly refuses once master moves. Align the attestor with the candidate
  // for the published proof only; hosted.options stays the unaligned tip so
  // default adoption still refuses that moved master.
  const candidate = hosted.options.revision as string;
  const historicalPolicy = { ...hosted.options.policy, attestorSha: candidate };
  const baseRead = hosted.options.githubRead as (endpoint: string) => unknown;
  const alignedRead = (endpoint: string) => {
    if (endpoint.endsWith('/branches/master')) return { name: 'master', protected: true, commit: { sha: candidate } };
    if (endpoint.includes('/runs/300/')) return { ...(baseRead(endpoint) as object), head_sha: candidate };
    return baseRead(endpoint);
  };
  const receipt=realHosted.verifyArtifact({ ...hosted.options, policy: historicalPolicy, githubRead: alignedRead });
  const original=JSON.parse(fs.readFileSync(join(hosted.out,'manifest.json'),'utf8'));
  const baseManifest=structuredClone(f.m);
  baseManifest.version='3.24.3';baseManifest.source=receipt.source;
  baseManifest.cli={...baseManifest.cli,filename:original.package.filename,url:`https://github.com/ashlrai/ashlr-hub/releases/download/v3.24.3/${original.package.filename}`,bytes:original.package.bytes,sha256:original.package.sha256};
  baseManifest.app.filename='Phantom_3.24.3_aarch64.app.tar.gz';baseManifest.app.url=`https://github.com/ashlrai/ashlr-hub/releases/download/v3.24.3/${baseManifest.app.filename}`;
  baseManifest.qualification={manifestSha256:receipt.manifestSha256,archiveSha256:receipt.archiveSha256,packageSha256:receipt.packageSha256,qualificationSha256:receipt.qualificationSha256,
    producer:{runId:100,runAttempt:1,eventSha:receipt.official.eventSha},attestor:receipt.attestor,audit:{runId:400,runAttempt:1,revision:baseManifest.source.revision}};
  const initialCalls=[...hosted.calls];
  return { f, hosted, baseManifest, receipt, historicalPolicy, initialCalls };
}

/** Original full hosted validator + genuine test-key signature, with only
 * official API/attestation and the fixed own implementation ports inert. */
function publishedFixture(base: ReturnType<typeof publishedFixtureBase>) {
  const { f, receipt, historicalPolicy } = base;
  const m=structuredClone(base.baseManifest);
  const calls=[...base.initialCalls];
  const attestRun=(...args: any[]) => {
    const before = base.hosted.calls.length;
    const out = base.hosted.options.attestRun(...args);
    for (const item of base.hosted.calls.slice(before)) calls.push(item);
    base.hosted.calls.length = before;
    return out;
  };
  const hosted={ ...base.hosted, calls, options: { ...base.hosted.options, attestRun } };
  let manifestText=canonicalJson(m), signed=signature(Buffer.from(manifestText)), master='d'.repeat(40);
  ownPorts.trust=trust;
  const rules=['pull_request','non_fast_forward','deletion'].map(type=>({type,ruleset_id:1,ruleset_source_type:'Repository',ruleset_source:'ashlrai/ashlr-hub',
    ...(type==='pull_request'?{parameters:{required_approving_review_count:0,dismiss_stale_reviews_on_push:true,require_code_owner_review:true,require_last_push_approval:false,required_review_thread_resolution:false}}:{})}));
  const assets=()=>['manifest.json','manifest.json.sig',m.app.filename,m.cli.filename].map((name,i)=>({id:i+1,name,state:'uploaded',
    size:name==='manifest.json'?Buffer.byteLength(manifestText):name==='manifest.json.sig'?Buffer.byteLength(signed):name===m.app.filename?m.app.bytes:m.cli.bytes,
    digest:`sha256:${name==='manifest.json'?hash(Buffer.from(manifestText)):name==='manifest.json.sig'?hash(Buffer.from(signed)):name===m.app.filename?m.app.sha256:m.cli.sha256}`,
    browser_download_url:`https://github.com/ashlrai/ashlr-hub/releases/download/v3.24.3/${name}`}));
  const release={id:500,tag_name:'v3.24.3',draft:false,prerelease:false,published_at:'2026-10-08T00:00:00Z'};
  const read=vi.fn((endpoint:string):any=> {
    if(endpoint.endsWith('/branches/master'))return {name:'master',protected:true,commit:{sha:master},protection:{required_status_checks:{contexts:['Merge Gate']}}};
    if(endpoint.includes('/check-runs'))return {total_count:1,check_runs:[{name:'Merge Gate',status:'completed',conclusion:'success',app:{id:15368}}]};
    if(endpoint.includes('/rules/branches/master?'))return rules;
    if(endpoint.includes('/compare/'))return {base_commit:{sha:receipt.attestor.revision},merge_base_commit:{sha:receipt.attestor.revision},status:'ahead',behind_by:0,ahead_by:1,total_commits:1};
    if(endpoint.includes('/releases/tags/'))return release;
    if(endpoint.includes('/releases/500/assets?'))return assets();
    if(endpoint.includes('/git/ref/tags/'))return {ref:'refs/tags/v3.24.3',object:{type:'commit',sha:m.source.revision}};
    if(endpoint.includes('/runs/300/'))return {...hosted.options.githubRead(endpoint),head_sha:receipt.attestor.revision};
    return hosted.options.githubRead(endpoint);
  });
  const download=vi.fn(async(url:string)=> {if(url.endsWith('/manifest.json'))return Buffer.from(manifestText);if(url.endsWith('/manifest.json.sig'))return Buffer.from(signed);throw new Error('unexpected fixture download');});
  const envelope=()=>({manifestText,signature:signed,githubRead:read,downloadRead:download});
  const historicalOptions={...hosted.options,policy:historicalPolicy};
  return {f,hosted,m,receipt,rules,release,read,download,envelope,historicalOptions,setMaster:(sha:string)=>{master=sha;},changeEnvelope:()=>{manifestText+='\n';signed=signature(Buffer.from(manifestText));}};
}

describe.skipIf(process.platform==='win32')('commissioned public historical manual proof',()=> {
  const suiteFinalizers: Array<() => void> = [];
  let sharedBase: ReturnType<typeof publishedFixtureBase>;
  let publicationFixture: ReturnType<typeof publishedFixture>;
  beforeAll(() => {
    requireBuiltDist(
      ['dist/authority-surface.json', 'dist/core/desktop/update-manifest.js', 'dist/core/desktop/qualified-update.js'],
      resolve(import.meta.dirname, '..'),
    );
    sharedBase = publishedFixtureBase(suiteFinalizers);
  }, 30_000);
  afterAll(() => { for (const fn of suiteFinalizers.splice(0).reverse()) fn(); });
  beforeEach(() => { publicationFixture=publishedFixture(sharedBase); },5_000);
  it('overlaps independent reads within fresh observation brackets and retains the synchronous third proof',async()=> {
    const p=publicationFixture,timings:any[]=[];let active=0,peak=0;
    const batch=vi.fn(async(endpoints:string[])=>Promise.all(endpoints.map(async endpoint=>{
      active++;peak=Math.max(peak,active);try {await new Promise(resolve=>setTimeout(resolve,5));return p.read(endpoint);} finally {active--;}
    })));
    const cap=await realHosted.inspectCommissionedManualPublication({...p.envelope(),githubReadMany:batch,onObservationTiming:(value:any)=>timings.push(value)});
    expect(peak).toBeGreaterThan(1);expect(peak).toBeLessThanOrEqual(3);expect(active).toBe(0);
    expect(timings).toHaveLength(2);expect(timings.every(row=>row.mode==='bounded' && row.outcome==='returned' && row.durationMs>=0)).toBe(true);
    const counts=new Map<string,number>();for(const endpoint of batch.mock.calls.flatMap(([endpoints])=>endpoints))counts.set(endpoint,(counts.get(endpoint)??0)+1);
    expect([...counts.values()].every(count=>count===2)).toBe(true);
    const before=batch.mock.calls.length;
    expect(realHosted.verifyPublishedManualArtifact({...p.historicalOptions,githubRead:p.read},cap).publication.tag).toBe(p.m.source.revision);
    expect(batch).toHaveBeenCalledTimes(before);
  },20_000);
  it('refuses movement between bounded observation brackets',async()=> {
    const p=publicationFixture;
    const batch=async(endpoints:string[])=>Promise.all(endpoints.map(async endpoint=>p.read(endpoint)));
    p.download.mockImplementation(async(url:string)=>{p.setMaster('e'.repeat(40));return Buffer.from(url.endsWith('/manifest.json')?p.envelope().manifestText:p.envelope().signature);});
    await expect(realHosted.inspectCommissionedManualPublication({...p.envelope(),githubReadMany:batch})).rejects.toThrow(/changed during observation/);
  },20_000);
  it('retains bounded pagination and fails closed before using malformed dependent identifiers',async()=> {
    const p=publicationFixture,original=p.read.getMockImplementation()!;
    p.read.mockImplementation((endpoint:string)=>endpoint.includes('/rules/branches/master?')
      ? endpoint.endsWith('page=1')?Array.from({length:100},()=>p.rules[0]):p.rules : original(endpoint));
    const batch=vi.fn(async(endpoints:string[])=>endpoints.map(endpoint=>p.read(endpoint)));
    expect((await realHosted.publicationObservationSnapshot(p.m,batch)).tag).toBe(p.m.source.revision);
    expect(batch.mock.calls.flatMap(([endpoints])=>endpoints).some(endpoint=>endpoint.includes('rules/branches/master?per_page=100&page=2'))).toBe(true);
    p.read.mockImplementation((endpoint:string)=>endpoint.includes('/rules/branches/master?')?Array.from({length:100},()=>p.rules[0]):original(endpoint));
    await expect(realHosted.publicationObservationSnapshot(p.m,batch)).rejects.toThrow(/pagination limit/);
    batch.mockClear();p.read.mockImplementation((endpoint:string)=>endpoint.endsWith('/branches/master')?{commit:{sha:'invalid'}}:original(endpoint));
    await expect(realHosted.publicationObservationSnapshot(p.m,batch)).rejects.toThrow();
    expect(batch.mock.calls.flatMap(([endpoints])=>endpoints).some(endpoint=>endpoint.includes('/compare/'))).toBe(false);
  },20_000);
  it.each(['rules','tag','asset'])('bounded snapshots retain the original %s validator',async kind=> {
    const p=publicationFixture;
    const batch=async(endpoints:string[])=>endpoints.map(endpoint=>{
      const value=p.read(endpoint);
      if(kind==='rules' && endpoint.includes('/rules/'))return p.rules.slice(1);
      if(kind==='tag' && endpoint.includes('/git/ref/'))return {...value,object:{type:'commit',sha:'f'.repeat(40)}};
      if(kind==='asset' && endpoint.includes('/assets?'))return value.slice(1);
      return value;
    });
    await expect(realHosted.inspectCommissionedManualPublication({...p.envelope(),githubReadMany:batch})).rejects.toThrow();
  },20_000);
  it.each(['valid','cycle','too-deep'])('bounded snapshot handles annotated tag chain: %s',async kind=> {
    const p=publicationFixture,original=p.read.getMockImplementation()!,sha=(n:number)=>n.toString(16).padStart(40,'0');
    p.read.mockImplementation((endpoint:string)=>{
      if(endpoint.includes('/git/ref/'))return {ref:'refs/tags/v3.24.3',object:{type:'tag',sha:sha(1)}};
      if(endpoint.includes('/git/tags/')) {
        const id=endpoint.split('/').at(-1)!,n=Number.parseInt(id,16);
        return {sha:id,object:kind==='cycle'?{type:'tag',sha:sha(1)}:kind==='too-deep'?{type:'tag',sha:sha(n+1)}:{type:'commit',sha:p.m.source.revision}};
      }
      return original(endpoint);
    });
    const batch=async(endpoints:string[])=>endpoints.map(endpoint=>p.read(endpoint));
    if(kind==='valid')expect((await realHosted.publicationObservationSnapshot(p.m,batch)).tag).toBe(p.m.source.revision);
    else await expect(realHosted.publicationObservationSnapshot(p.m,batch)).rejects.toThrow(/tag chain/);
  },20_000);
  it('drains sibling pagination before reporting a failed page',async()=> {
    const p=publicationFixture,original=p.read.getMockImplementation()!;let finish:(value:unknown[])=>void=()=>{};
    p.read.mockImplementation((endpoint:string)=>endpoint.includes('/rules/branches/master?') || endpoint.includes('/releases/500/assets?')
      ? Array.from({length:100},()=>({})) : original(endpoint));
    let settled=false;const batch=async(endpoints:string[])=>{
      if(endpoints[0]?.includes('/rules/branches/master?') && endpoints[0].endsWith('page=2'))throw new Error('page refused');
      if(endpoints[0]?.includes('/releases/500/assets?') && endpoints[0].endsWith('page=2'))return await new Promise<unknown[]>(resolve=>{finish=resolve;});
      return endpoints.map(endpoint=>p.read(endpoint));
    };
    const pending=realHosted.publicationObservationSnapshot(p.m,batch);pending.catch(()=>{settled=true;});
    await new Promise(resolve=>setTimeout(resolve,0));expect(settled).toBe(false);finish([[]]);
    await expect(pending).rejects.toThrow('page refused');
  },20_000);
  // Keep the two compound-proof cases' existing 20s bounds (CI 5.362s; local 14.106s).
  // Setup retains its explicit 5s bound. Other real filesystem/Git/signature proofs
  // inherit the real-I/O lane's 60s harness budget; they assert no elapsed-time SLO.
  it('runs genuine complete original evidence after master advances; historical success cannot authorize either hosted adopter or a replay',async()=> {
    const p=publicationFixture;
    const cap=await realHosted.inspectCommissionedManualPublication(p.envelope());
    const proof=realHosted.verifyPublishedManualArtifact({...p.historicalOptions,githubRead:p.read},cap);
    expect(proof.publication.tag).toBe(p.m.source.revision);expect(proof.source).toEqual(p.receipt.source);
    expect(()=>realHosted.adoptArtifact(proof)).toThrow(/live verified capability/);
    expect(()=>realHosted.validateAdoptedArtifact(proof)).toThrow(/live verified capability/);
    expect(()=>realHosted.verifyPublishedManualArtifact(p.historicalOptions,cap)).toThrow(/fresh commissioned capability/);
    expect(()=>realHosted.verifyArtifact({...p.hosted.options,githubRead:p.read})).toThrow(/not current trusted master/);
    expect(p.hosted.calls).toHaveLength(6);
  },20_000);
  it('retains the same immutable public proof after a fresh descendant anchor',async()=> {
    const p=publicationFixture;
    const cap=await realHosted.inspectCommissionedManualPublication(p.envelope());
    const proof=realHosted.verifyPublishedManualArtifact({...p.historicalOptions,githubRead:p.read},cap);
    // A fresh descendant anchor changes diagnostics, not immutable public proof.
    p.setMaster('e'.repeat(40));const fresh=await realHosted.inspectCommissionedManualPublication(p.envelope());
    expect(realHosted.verifyPublishedManualArtifact({...p.historicalOptions,githubRead:p.read},fresh)).toEqual(proof);
  },20_000);
  it.each(['tag','rules','compare','release','asset','signature','public-bytes','pagination','implementation'])('holds malformed/moved %s before issuing authority',async kind=> {
    const p=publicationFixture,read=p.read.getMockImplementation()!;
    p.read.mockImplementation((endpoint:string)=>{
      const value=read(endpoint);
      if(kind==='tag' && endpoint.includes('/git/ref/'))return {...value,object:{type:'commit',sha:'f'.repeat(40)}};
      if(kind==='rules' && endpoint.includes('/rules/'))return p.rules.slice(1);
      if(kind==='compare' && endpoint.includes('/compare/'))return {...value,merge_base_commit:{sha:'f'.repeat(40)}};
      if(kind==='release' && endpoint.includes('/releases/tags/'))return {...value,draft:true};
      if(kind==='asset' && endpoint.includes('/assets?'))return value.slice(1);
      if(kind==='pagination' && endpoint.includes('/rules/'))return Array.from({length:100},()=>p.rules[0]);
      return value;
    });
    if(kind==='public-bytes')p.download.mockResolvedValue(Buffer.from('changed'));
    if(kind==='implementation')p.download.mockImplementation(async()=>{ownPorts.dirty=true;return Buffer.from(p.envelope().manifestText);});
    const envelope=p.envelope();if(kind==='signature')envelope.signature='invalid';
    await expect(realHosted.inspectCommissionedManualPublication(envelope)).rejects.toThrow();
  });
  it('refuses current master movement within one public observation',async()=> {
    const p=publicationFixture;p.download.mockImplementation(async(url:string)=>{p.setMaster('e'.repeat(40));return Buffer.from(url.endsWith('/manifest.json')?p.envelope().manifestText:p.envelope().signature);});
    await expect(realHosted.inspectCommissionedManualPublication(p.envelope())).rejects.toThrow(/changed during observation/);
  });
  it('refuses expired original evidence even for a valid commissioned public release',async()=> {
    const q=publicationFixture,cap=await realHosted.inspectCommissionedManualPublication(q.envelope()),read=q.read.getMockImplementation()!;
    q.read.mockImplementation((endpoint:string)=>endpoint.includes('/artifacts/')?{...read(endpoint),expired:true}:read(endpoint));
    expect(()=>realHosted.verifyPublishedManualArtifact({...q.historicalOptions,githubRead:q.read},cap)).toThrow();
  });
  it('refuses current master movement during original attestation verification',async()=> {
    const r=publicationFixture,fresh=await realHosted.inspectCommissionedManualPublication(r.envelope()),attest=r.historicalOptions.attestRun;
    expect(()=>realHosted.verifyPublishedManualArtifact({...r.historicalOptions,githubRead:r.read,attestRun:(...args:any[])=>{const value=attest(...args);r.setMaster('e'.repeat(40));return value;}},fresh)).toThrow(/changed during original proof/);
  });
});
