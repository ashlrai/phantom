import { spawnSync } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { Worker, isMainThread } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  opendirSync,
  readSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildRuntimeReleaseDependencyInventory } from '../dist/core/daemon/runtime-release-dependency-inventory.js';
import { assurePrivateStoragePath } from '../dist/core/util/private-storage.js';

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const outputPath = join(repositoryRoot, 'dist', 'release-dependency-inventory.json');

const MAX_NPM_CLI_BYTES = 4 * 1024 * 1024;
const MAX_NPM_PACKAGE_BYTES = 1024 * 1024;
const MAX_NPM_RUNTIME_FILE_BYTES = 128 * 1024 * 1024;
const MAX_NPM_RUNTIME_FILES = 20_000;
const MAX_NPM_RUNTIME_DIRECTORIES = 10_000;
const MAX_NPM_RUNTIME_ENTRIES = 40_000;
const MAX_NPM_RUNTIME_ENTRIES_PER_DIRECTORY = 10_000;
const MAX_NPM_RUNTIME_BYTES = 512 * 1024 * 1024;
const MAX_NPM_RUNTIME_DEPTH = 48;
const MAX_NPM_RUNTIME_SCAN_MS = 30_000;
// `npm pack --dry-run` still gzips the whole ~130 MB, ~16k-file package to
// report its integrity; it measured 60-215 s on a loaded macOS host, so the
// former 180 s cap killed healthy builds. The cap stays a hard bound.
const MAX_NPM_CLI_TIMEOUT_MS = 600_000;
const MAX_NPM_SNAPSHOT_CLEANUP_MS = 30_000;
const WINDOWS_NPM_SNAPSHOT_AUTHORITY_TIMEOUT_MS = 30_000;
const NPM_CLI_BOOTSTRAP = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const Module = require('node:module');",
  "const { fileURLToPath } = require('node:url');",
  'const filename = process.argv[1];',
  "const snapshotRoot = fs.realpathSync(process.env.ASHLR_NPM_SNAPSHOT_ROOT);",
  'delete process.env.ASHLR_NPM_SNAPSHOT_ROOT;',
  'const insideSnapshot = (candidate) => {',
  '  const nested = path.relative(snapshotRoot, candidate);',
  "  return nested === '' || (nested !== '..' && !nested.startsWith(`..${path.sep}`) && !path.isAbsolute(nested));",
  '};',
  "if (typeof Module.registerHooks !== 'function') throw new Error('Node 22.15 or newer is required');",
  'const confineModuleUrl = (url) => {',
  "  if (typeof url !== 'string') throw new Error('npm module escaped snapshot');",
  '  let candidate;',
  "  try { candidate = fileURLToPath(url); } catch { throw new Error('npm module escaped snapshot'); }",
  '  const canonical = fs.realpathSync(candidate);',
  "  if (canonical !== candidate || !insideSnapshot(canonical)) throw new Error('npm module escaped snapshot');",
  '};',
  'Module.registerHooks({',
  '  resolve(specifier, context, nextResolve) {',
  '    const resolved = nextResolve(specifier, context);',
  '    if (!Module.isBuiltin(specifier)) confineModuleUrl(resolved.url);',
  '    return resolved;',
  '  },',
  '});',
  "const source = fs.readFileSync(0, 'utf8');",
  'const npmCli = new Module(filename);',
  'npmCli.filename = filename;',
  'npmCli.paths = Module._nodeModulePaths(path.dirname(filename)).filter(insideSnapshot);',
  'npmCli._compile(source, filename);',
].join('\n');

function sameFileIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode &&
    left.nlink === right.nlink && left.size === right.size && left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs;
}

function fileIdentity(stat) {
  return {
    ctimeMs: stat.ctimeMs,
    dev: stat.dev,
    ino: stat.ino,
    mode: stat.mode,
    mtimeMs: stat.mtimeMs,
    nlink: stat.nlink,
    size: stat.size,
  };
}

function openStableRegularFile(path, label, maxBytes) {
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  const descriptor = openSync(path, constants.O_RDONLY | noFollow);
  try {
    const before = fstatSync(descriptor);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 ||
      before.size > maxBytes) {
      throw new Error(`${label} is not a bounded canonical regular file`);
    }
    const pathIdentity = lstatSync(path);
    const bytes = Buffer.alloc(before.size);
    const bytesRead = readSync(descriptor, bytes, 0, bytes.length, 0);
    const after = fstatSync(descriptor);
    if (!sameFileIdentity(before, pathIdentity) || !sameFileIdentity(before, after) ||
      bytesRead !== after.size) {
      throw new Error(`${label} changed during validation`);
    }
    return { bytes, descriptor, identity: before, label, path };
  } catch (error) {
    closeSync(descriptor);
    throw error;
  }
}

function assertOpenFileIsCurrent(opened) {
  let canonicalPath;
  try {
    canonicalPath = realpathSync(opened.path);
  } catch {
    throw new Error(`${opened.label} changed during execution`);
  }
  const current = lstatSync(opened.path);
  const descriptor = fstatSync(opened.descriptor);
  if (canonicalPath !== opened.path || !sameFileIdentity(opened.identity, current) ||
    !sameFileIdentity(opened.identity, descriptor)) {
    throw new Error(`${opened.label} changed during execution`);
  }
}

// Reading, hashing and snapshot-copying each closure file is independent, but
// the serial walk paid every filesystem round trip in turn. Hosted Windows
// spends tens of milliseconds per small file, so the copy scan of a partial
// npm closure (721 files) passed the fixed 30 s deadline (30382 ms, full CI
// run 49303129479). Regular-file reads now run on a small worker pool. The
// walk stays serial and consumes results in the same entry order, so every
// check, the record order, the digest and the reported error stay the same.
// Each worker repeats the stable-read checks of openStableRegularFile on its
// own descriptor, and the main thread re-checks every recorded identity
// against its path once the tree is walked, so a file replaced while or after
// its worker read it is still rejected.
const SCAN_WORKER_LIMIT = 8;
const SCAN_WORKER_PATH_BYTES = 32 * 1024;
const SCAN_WORKER_ERROR_BYTES = 4 * 1024;
const SCAN_WORKER_SOURCE = String.raw`
'use strict';
const { workerData } = require('node:worker_threads');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const control = new Int32Array(workerData.control);
const meta = new Float64Array(workerData.meta);
const pathBytes = new Uint8Array(workerData.paths);
const errorBytes = new Uint8Array(workerData.errors);
const { TextEncoder, TextDecoder } = require('node:util');
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
const same = (a, b) => a.dev === b.dev && a.ino === b.ino && a.mode === b.mode &&
  a.nlink === b.nlink && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
function readStable(path) {
  const descriptor = fs.openSync(path, fs.constants.O_RDONLY | noFollow);
  try {
    const before = fs.fstatSync(descriptor);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 ||
      before.size > workerData.maxBytes) {
      throw new Error('npm runtime file is not a bounded canonical regular file');
    }
    const pathIdentity = fs.lstatSync(path);
    const bytes = Buffer.alloc(before.size);
    const bytesRead = fs.readSync(descriptor, bytes, 0, bytes.length, 0);
    const after = fs.fstatSync(descriptor);
    if (!same(before, pathIdentity) || !same(before, after) || bytesRead !== after.size) {
      throw new Error('npm runtime file changed during validation');
    }
    return { bytes, identity: before };
  } finally {
    fs.closeSync(descriptor);
  }
}
for (;;) {
  Atomics.wait(control, 0, 0);
  const state = Atomics.load(control, 0);
  if (state === 3) break;
  if (state !== 1) continue;
  let outcome = 2;
  try {
    const source = decoder.decode(pathBytes.subarray(0, Atomics.load(control, 1)));
    const opened = readStable(source);
    if (Atomics.load(control, 3) === 1) {
      const target = decoder.decode(pathBytes.subarray(workerData.pathBytes,
        workerData.pathBytes + Atomics.load(control, 2)));
      fs.writeFileSync(target, opened.bytes, {
        flag: 'wx',
        mode: (opened.identity.mode & 0o111) === 0 ? 0o400 : 0o500,
      });
    }
    const identity = opened.identity;
    meta[0] = identity.ctimeMs;
    meta[1] = identity.dev;
    meta[2] = identity.ino;
    meta[3] = identity.mode;
    meta[4] = identity.mtimeMs;
    meta[5] = identity.nlink;
    meta[6] = identity.size;
    meta[7] = opened.bytes.length;
    const digest = createHash('sha256').update(opened.bytes).digest('hex');
    for (let i = 0; i < 64; i += 1) errorBytes[workerData.errorBytes + i] = digest.charCodeAt(i);
  } catch (error) {
    outcome = -1;
    const message = String(error && error.message !== undefined ? error.message : error);
    const encoded = encoder.encode(message).subarray(0, workerData.errorBytes);
    errorBytes.set(encoded, 0);
    Atomics.store(control, 4, encoded.length);
  }
  Atomics.store(control, 0, outcome);
  Atomics.notify(control, 0);
}
`;


let scanPool;

function createScanPool() {
  const size = Math.max(1, Math.min(SCAN_WORKER_LIMIT, availableParallelism() - 1));
  if (size < 2) return null;
  const workers = [];
  try {
    for (let i = 0; i < size; i += 1) {
      const control = new SharedArrayBuffer(5 * 4);
      const meta = new SharedArrayBuffer(8 * 8);
      const paths = new SharedArrayBuffer(2 * SCAN_WORKER_PATH_BYTES);
      const errors = new SharedArrayBuffer(SCAN_WORKER_ERROR_BYTES + 64);
      const worker = new Worker(SCAN_WORKER_SOURCE, {
        eval: true,
        // Workers need no environment; the closure scan reads only npm files.
        env: {},
        workerData: {
          control, meta, paths, errors,
          maxBytes: MAX_NPM_RUNTIME_FILE_BYTES,
          pathBytes: SCAN_WORKER_PATH_BYTES,
          errorBytes: SCAN_WORKER_ERROR_BYTES,
        },
      });
      worker.unref();
      const slot = {
        worker,
        control: new Int32Array(control),
        meta: new Float64Array(meta),
        paths: new Uint8Array(paths),
        errors: new Uint8Array(errors),
        task: null,
        broken: false,
      };
      worker.on('error', () => { slot.broken = true; Atomics.notify(slot.control, 0); });
      worker.on('exit', () => { slot.broken = true; Atomics.notify(slot.control, 0); });
      workers.push(slot);
    }
  } catch {
    for (const slot of workers) void slot.worker.terminate();
    return null;
  }
  return { workers, queue: [], encoder: { encode: (text) => Buffer.from(text, 'utf8') },
    decoder: { decode: (bytes) => Buffer.from(bytes).toString('utf8') } };
}

// Collects a finished task from its slot. Returns true when the slot was busy
// and is now free.
function scanPoolCollect(slot) {
  if (slot.task === null) return false;
  const state = Atomics.load(slot.control, 0);
  if (slot.broken && state !== 2 && state !== -1) {
    // A dead worker fails closed: its read is rerun inline with the serial checks.
    slot.task.inline = true;
    slot.task.done = true;
    slot.task = null;
    return true;
  }
  if (state !== 2 && state !== -1) return false;
  const task = slot.task;
  slot.task = null;
  if (state === -1) {
    const length = Atomics.load(slot.control, 4);
    task.error = new Error(scanPool.decoder.decode(slot.errors.subarray(0, length)));
  } else {
    const m = slot.meta;
    task.result = {
      identity: { ctimeMs: m[0], dev: m[1], ino: m[2], mode: m[3], mtimeMs: m[4], nlink: m[5], size: m[6] },
      sha256: scanPool.decoder.decode(slot.errors.subarray(SCAN_WORKER_ERROR_BYTES, SCAN_WORKER_ERROR_BYTES + 64)),
      size: m[7],
    };
  }
  task.done = true;
  Atomics.store(slot.control, 0, 0);
  return true;
}

function scanPoolDispatch() {
  for (const slot of scanPool.workers) {
    if (slot.broken) continue;
    scanPoolCollect(slot);
    if (slot.task !== null) continue;
    const task = scanPool.queue.shift();
    if (task === undefined) continue;
    const source = scanPool.encoder.encode(task.source);
    const target = task.target === undefined ? new Uint8Array(0) : scanPool.encoder.encode(task.target);
    if (source.length > SCAN_WORKER_PATH_BYTES || target.length > SCAN_WORKER_PATH_BYTES) {
      task.inline = true;
      task.done = true;
      continue;
    }
    slot.paths.set(source, 0);
    slot.paths.set(target, SCAN_WORKER_PATH_BYTES);
    Atomics.store(slot.control, 1, source.length);
    Atomics.store(slot.control, 2, target.length);
    Atomics.store(slot.control, 3, task.target === undefined ? 0 : 1);
    slot.task = task;
    Atomics.store(slot.control, 0, 1);
    Atomics.notify(slot.control, 0);
  }
}

function scanPoolSubmit(source, target) {
  const task = { source, target, done: false };
  scanPool.queue.push(task);
  return task;
}

function scanPoolInline(task) {
  const opened = openStableRegularFile(task.source, 'npm runtime file', MAX_NPM_RUNTIME_FILE_BYTES);
  try {
    if (task.target !== undefined) {
      writeFileSync(task.target, opened.bytes, {
        flag: 'wx',
        mode: (opened.identity.mode & 0o111) === 0 ? 0o400 : 0o500,
      });
    }
    return {
      identity: fileIdentity(opened.identity),
      sha256: createHash('sha256').update(opened.bytes).digest('hex'),
      size: opened.bytes.length,
    };
  } finally {
    closeSync(opened.descriptor);
  }
}

function scanPoolAwait(task, checkDeadline) {
  while (!task.done) {
    checkDeadline();
    scanPoolDispatch();
    if (task.done) break;
    const busy = scanPool.workers.find((slot) => slot.task === task);
    if (busy === undefined) {
      const alive = scanPool.workers.find((slot) => !slot.broken);
      if (alive === undefined || !scanPool.queue.includes(task)) {
        task.inline = true;
        task.done = true;
        break;
      }
      Atomics.wait(alive.control, 0, Atomics.load(alive.control, 0), 50);
      continue;
    }
    const state = Atomics.load(busy.control, 0);
    if (state === 1) Atomics.wait(busy.control, 0, 1, 50);
  }
  if (task.inline) return scanPoolInline(task);
  if (task.error !== undefined) throw task.error;
  return task.result;
}

function scanPoolDrain() {
  if (scanPool === undefined || scanPool === null) return;
  // Finish outstanding writes so no worker writes into a snapshot that is
  // about to be removed, and drop queued reads.
  scanPool.queue.length = 0;
  for (const slot of scanPool.workers) {
    const drainDeadline = process.hrtime.bigint() + BigInt(MAX_NPM_RUNTIME_SCAN_MS) * 1_000_000n;
    while (slot.task !== null && !slot.broken) {
      const state = Atomics.load(slot.control, 0);
      if (state === 2 || state === -1) break;
      if (process.hrtime.bigint() > drainDeadline) {
        // A worker that neither finishes nor exits must not hang the caller.
        slot.broken = true;
        void slot.worker.terminate();
        break;
      }
      Atomics.wait(slot.control, 0, state, 1000);
    }
    if (slot.task !== null) scanPoolCollect(slot);
    slot.task = null;
    if (!slot.broken) Atomics.store(slot.control, 0, 0);
  }
}

function scanPoolStop() {
  if (scanPool === undefined || scanPool === null) return;
  scanPoolDrain();
  for (const slot of scanPool.workers) {
    Atomics.store(slot.control, 0, 3);
    Atomics.notify(slot.control, 0);
    void slot.worker.terminate();
  }
  scanPool = null;
}

function observeNpmRuntimeClosure(npmRoot, snapshotRoot) {
  const records = [];
  const started = process.hrtime.bigint();
  const deadline = started + BigInt(MAX_NPM_RUNTIME_SCAN_MS) * 1_000_000n;
  let directoryCount = 0;
  let entryCount = 0;
  let fileCount = 0;
  let totalBytes = 0;

  const checkDeadline = () => {
    const now = process.hrtime.bigint();
    if (now > deadline) {
      // Progress makes a slow host distinguishable from an oversized closure.
      const elapsedMs = Number((now - started) / 1_000_000n);
      throw new Error(
        `npm runtime closure scan exceeded deadline (${snapshotRoot === undefined ? 'verify' : 'copy'}, ` +
        `${elapsedMs} ms, ${directoryCount} directories, ${fileCount} files, ${totalBytes} bytes)`,
      );
    }
  };

  const visit = (directory, depth, pooled = false, deferredChecks = []) => {
    checkDeadline();
    if (depth > MAX_NPM_RUNTIME_DEPTH) {
      throw new Error('npm runtime closure exceeds traversal depth');
    }
    directoryCount += 1;
    if (directoryCount > MAX_NPM_RUNTIME_DIRECTORIES) {
      throw new Error('npm runtime closure exceeds directory limit');
    }
    const before = lstatSync(directory);
    if (!before.isDirectory() || before.isSymbolicLink() || realpathSync(directory) !== directory) {
      throw new Error('npm runtime closure contains an unsafe directory');
    }
    const logicalDirectory = relative(npmRoot, directory);
    const snapshotDirectory = snapshotRoot === undefined
      ? undefined
      : logicalDirectory === ''
        ? snapshotRoot
        : join(snapshotRoot, logicalDirectory);
    if (snapshotDirectory !== undefined && logicalDirectory !== '') {
      mkdirSync(snapshotDirectory, { mode: 0o700 });
    }
    const entries = [];
    const handle = opendirSync(directory);
    try {
      for (;;) {
        checkDeadline();
        const entry = handle.readSync();
        if (entry === null) break;
        entries.push(entry);
        entryCount += 1;
        if (entries.length > MAX_NPM_RUNTIME_ENTRIES_PER_DIRECTORY ||
          entryCount > MAX_NPM_RUNTIME_ENTRIES) {
          throw new Error('npm runtime closure exceeds entry limit');
        }
      }
    } finally {
      handle.closeSync();
    }
    entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    const pending = new Map();
    if (pooled) {
      // Queue this directory's regular files before walking its entries in
      // order, so workers read ahead while the walk consumes results in order.
      for (const entry of entries) {
        if (entry.isSymbolicLink() || entry.isDirectory() || !entry.isFile()) continue;
        const path = join(directory, entry.name);
        pending.set(path, scanPoolSubmit(
          path,
          snapshotDirectory === undefined ? undefined : join(snapshotDirectory, entry.name),
        ));
      }
      scanPoolDispatch();
    }
    for (const entry of entries) {
      checkDeadline();
      const path = join(directory, entry.name);
      const logicalPath = relative(npmRoot, path).split(sep).join('/');
      if (entry.isSymbolicLink()) {
        // A blanket rejection here made the inventory impossible to build
        // against a stock npm: `npm/node_modules/.bin` ships 9 shims
        // (node-which, pacote, semver, node-gyp, ...) that are symlinks by
        // design, so every release build and all 79 tests in
        // m482.release-artifact-contract failed on an ordinary install.
        //
        // The property actually worth defending is that nothing OUTSIDE the
        // closure gets inventoried as if it were inside. So resolve the link
        // and enforce exactly that: an escape is still fatal, while a link
        // pointing within the closure is hashed at its own logical path. A
        // swapped shim therefore still changes the inventory and is still
        // caught, which a skip would not have achieved.
        let resolved;
        try {
          resolved = realpathSync(path);
        } catch {
          throw new Error('npm runtime closure contains an unresolvable symbolic link');
        }
        const inside = resolved === npmRoot || resolved.startsWith(npmRoot + sep);
        if (!inside) {
          throw new Error('npm runtime closure contains a symbolic link escaping the closure');
        }
        // Only file links are followed. A directory link could revisit a
        // subtree and is not something npm's own layout produces.
        if (!lstatSync(resolved).isFile()) {
          throw new Error('npm runtime closure contains a non-file symbolic link');
        }
        const linked = openStableRegularFile(resolved, 'npm runtime file', MAX_NPM_RUNTIME_FILE_BYTES);
        try {
          fileCount += 1;
          totalBytes += linked.bytes.length;
          if (fileCount > MAX_NPM_RUNTIME_FILES || totalBytes > MAX_NPM_RUNTIME_BYTES) {
            throw new Error('npm runtime closure exceeds resource limits');
          }
          records.push({
            identity: fileIdentity(linked.identity),
            path: logicalPath,
            sha256: createHash('sha256').update(linked.bytes).digest('hex'),
            size: linked.bytes.length,
            type: 'file',
          });
        } finally {
          closeSync(linked.descriptor);
        }
        continue;
      }
      if (entry.isDirectory()) {
        visit(path, depth + 1, pooled, deferredChecks);
        continue;
      }
      if (!entry.isFile()) throw new Error('npm runtime closure contains a non-file entry');
      if (pooled) {
        const task = pending.get(path);
        const result = scanPoolAwait(task, checkDeadline);
        fileCount += 1;
        totalBytes += result.size;
        if (fileCount > MAX_NPM_RUNTIME_FILES || totalBytes > MAX_NPM_RUNTIME_BYTES) {
          throw new Error('npm runtime closure exceeds resource limits');
        }
        records.push({
          identity: result.identity,
          path: logicalPath,
          sha256: result.sha256,
          size: result.size,
          type: 'file',
        });
        deferredChecks.push({ identity: result.identity, path });
        continue;
      }
      const opened = openStableRegularFile(path, 'npm runtime file', MAX_NPM_RUNTIME_FILE_BYTES);
      try {
        fileCount += 1;
        totalBytes += opened.bytes.length;
        if (fileCount > MAX_NPM_RUNTIME_FILES || totalBytes > MAX_NPM_RUNTIME_BYTES) {
          throw new Error('npm runtime closure exceeds resource limits');
        }
        records.push({
          identity: fileIdentity(opened.identity),
          path: logicalPath,
          sha256: createHash('sha256').update(opened.bytes).digest('hex'),
          size: opened.bytes.length,
          type: 'file',
        });
        if (snapshotDirectory !== undefined) {
          writeFileSync(join(snapshotDirectory, entry.name), opened.bytes, {
            flag: 'wx',
            mode: (opened.identity.mode & 0o111) === 0 ? 0o400 : 0o500,
          });
        }
      } finally {
        closeSync(opened.descriptor);
      }
    }
    const after = lstatSync(directory);
    if (!sameFileIdentity(before, after) || realpathSync(directory) !== directory) {
      throw new Error('npm runtime closure changed during validation');
    }
    records.push({
      identity: fileIdentity(after),
      path: relative(npmRoot, directory).split(sep).join('/') || '.',
      type: 'directory',
    });
    if (snapshotDirectory !== undefined) chmodSync(snapshotDirectory, 0o500);
  };

  const deferredChecks = [];
  // Only Windows pays the per-file latency that the pool hides; Linux and
  // macOS scans finish in well under a second serially, so they keep the
  // serial walk unchanged.
  const usePool = isMainThread && (process.platform === 'win32' || process.env.ASHLR_NPM_SCAN_POOL === '1');
  if (usePool && (scanPool === undefined || scanPool === null)) scanPool = createScanPool();
  const pooled = usePool && scanPool !== undefined && scanPool !== null;
  try {
    visit(npmRoot, 0, pooled, deferredChecks);
    // Post-walk revalidation: every pooled file must still carry the identity
    // its worker recorded, so a replacement after the worker read is caught.
    for (const check of deferredChecks) {
      checkDeadline();
      const current = lstatSync(check.path);
      if (!sameFileIdentity(check.identity, current)) {
        throw new Error('npm runtime closure changed during validation');
      }
    }
  } finally {
    if (pooled) scanPoolDrain();
  }
  return createHash('sha256')
    .update('ashlr:npm-runtime-closure:v1\n', 'utf8')
    .update(JSON.stringify(records), 'utf8')
    .digest('hex');
}

function prepareNpmRuntimeSnapshot(launch, snapshotContainer) {
  const snapshotRoot = join(snapshotContainer, 'runtime');
  mkdirSync(snapshotRoot, { mode: 0o700 });
  try {
    const copiedDigest = observeNpmRuntimeClosure(launch.npmRoot, snapshotRoot);
    if (copiedDigest !== launch.npmRuntimeClosureSha256) {
      throw new Error('npm runtime closure changed before snapshot');
    }
    if (JSON.stringify(observeNpmRuntimeAncestors(launch.npmRoot, launch.toolchainRoot)) !==
      JSON.stringify(launch.npmRuntimeAncestors)) {
      throw new Error('npm runtime ancestor changed before snapshot');
    }
    const snapshotClosureSha256 = observeNpmRuntimeClosure(snapshotRoot);
    return {
      npmCliPath: join(snapshotRoot, 'bin', 'npm-cli.js'),
      cleanupRoot: snapshotContainer,
      root: snapshotRoot,
      rootIdentity: lstatSync(snapshotRoot),
      snapshotClosureSha256,
    };
  } catch (error) {
    removeNpmRuntimeSnapshot(snapshotContainer);
    throw error;
  }
}

function removeNpmRuntimeSnapshot(snapshotRoot) {
  if (!existsSync(snapshotRoot)) return;
  const deadline = process.hrtime.bigint() + BigInt(MAX_NPM_SNAPSHOT_CLEANUP_MS) * 1_000_000n;
  let directoryCount = 0;
  let entryCount = 0;
  const checkDeadline = () => {
    if (process.hrtime.bigint() > deadline) throw new Error('npm snapshot cleanup exceeded deadline');
  };
  const retryRemoval = (operation) => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      checkDeadline();
      try {
        operation();
        return;
      } catch (error) {
        const code = error && typeof error === 'object' ? error.code : undefined;
        if (attempt === 3 || !['EBUSY', 'ENOTEMPTY', 'EPERM'].includes(code)) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * (attempt + 1));
      }
    }
  };
  const removeEntry = (path, depth) => {
    checkDeadline();
    if (depth > MAX_NPM_RUNTIME_DEPTH) throw new Error('npm snapshot cleanup exceeds traversal depth');
    const before = lstatSync(path);
    if (before.isSymbolicLink()) throw new Error('npm snapshot cleanup contains a reparse entry');
    if (before.isFile()) {
      if (before.nlink !== 1) throw new Error('npm snapshot cleanup contains a hard-linked file');
      if (process.platform === 'win32') {
        chmodSync(path, 0o600);
        const afterChmod = lstatSync(path);
        if (!afterChmod.isFile() || afterChmod.isSymbolicLink() || afterChmod.nlink !== 1 ||
          afterChmod.dev !== before.dev || afterChmod.ino !== before.ino) {
          throw new Error('npm snapshot cleanup file changed during removal');
        }
      }
      retryRemoval(() => unlinkSync(path));
      return;
    }
    if (!before.isDirectory() || realpathSync(path) !== path) {
      throw new Error('npm snapshot cleanup contains an unsafe directory');
    }
    directoryCount += 1;
    if (directoryCount > MAX_NPM_RUNTIME_DIRECTORIES) {
      throw new Error('npm snapshot cleanup exceeds directory limit');
    }
    chmodSync(path, 0o700);
    const entries = [];
    const handle = opendirSync(path);
    try {
      for (;;) {
        checkDeadline();
        const entry = handle.readSync();
        if (entry === null) break;
        entries.push(entry);
        entryCount += 1;
        if (entries.length > MAX_NPM_RUNTIME_ENTRIES_PER_DIRECTORY ||
          entryCount > MAX_NPM_RUNTIME_ENTRIES) {
          throw new Error('npm snapshot cleanup exceeds entry limit');
        }
      }
    } finally {
      handle.closeSync();
    }
    entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    for (const entry of entries) removeEntry(join(path, entry.name), depth + 1);
    const after = lstatSync(path);
    if (!after.isDirectory() || after.isSymbolicLink() ||
      after.dev !== before.dev || after.ino !== before.ino || realpathSync(path) !== path) {
      throw new Error('npm snapshot cleanup directory changed during traversal');
    }
    retryRemoval(() => rmdirSync(path));
  };
  removeEntry(snapshotRoot, 0);
}

function assertNpmSnapshotDirectory(path, identity, anchorPath) {
  const assurance = assurePrivateStoragePath(path, 'directory', 'inspect-existing', {
    anchorPath,
    timeoutMs: WINDOWS_NPM_SNAPSHOT_AUTHORITY_TIMEOUT_MS,
  });
  if (!assurance.ok) throw new Error(`npm snapshot storage changed: ${assurance.reason}`);
  const current = lstatSync(path);
  if (!current.isDirectory() || current.isSymbolicLink() ||
    current.dev !== identity.dev || current.ino !== identity.ino || realpathSync(path) !== path) {
    throw new Error('npm snapshot storage changed during execution');
  }
}

function assertNpmSnapshotDirectoryIdentity(path, identity) {
  const current = lstatSync(path);
  if (!current.isDirectory() || current.isSymbolicLink() ||
    current.dev !== identity.dev || current.ino !== identity.ino || realpathSync(path) !== path) {
    throw new Error('npm snapshot storage changed during execution');
  }
}

export function removeExactEmptySnapshotContainer(path, identity) {
  const current = lstatSync(path);
  if (!current.isDirectory() || current.isSymbolicLink() ||
    current.dev !== identity.dev || current.ino !== identity.ino || realpathSync(path) !== path) {
    throw new Error('unauthoritative npm snapshot container changed before refusal');
  }
  const handle = opendirSync(path);
  let entry;
  try {
    entry = handle.readSync();
  } finally {
    handle.closeSync();
  }
  if (entry !== null) throw new Error('unauthoritative npm snapshot container is not empty');
  chmodSync(path, 0o700);
  const after = lstatSync(path);
  if (!after.isDirectory() || after.isSymbolicLink() ||
    after.dev !== identity.dev || after.ino !== identity.ino || realpathSync(path) !== path) {
    throw new Error('unauthoritative npm snapshot container changed during refusal');
  }
  rmdirSync(path);
}

function createNpmRuntimeSnapshotContainer() {
  const parent = realpathSync(process.platform === 'win32' ? homedir() : tmpdir());
  const snapshotRoot = realpathSync(mkdtempSync(join(parent, '.ashlr-npm-runtime-')));
  const before = lstatSync(snapshotRoot);
  let authorityEstablished = false;
  try {
    chmodSync(snapshotRoot, 0o700);
    if (!before.isDirectory() || before.isSymbolicLink() || realpathSync(snapshotRoot) !== snapshotRoot) {
      throw new Error('npm snapshot container is unsafe');
    }
    const assurance = assurePrivateStoragePath(snapshotRoot, 'directory', 'secure-created', {
      anchorPath: parent,
      timeoutMs: WINDOWS_NPM_SNAPSHOT_AUTHORITY_TIMEOUT_MS,
    });
    if (!assurance.ok) throw new Error(`npm snapshot container is unsafe: ${assurance.reason}`);
    const after = lstatSync(snapshotRoot);
    if (!after.isDirectory() || after.isSymbolicLink() ||
      after.dev !== before.dev || after.ino !== before.ino || realpathSync(snapshotRoot) !== snapshotRoot) {
      throw new Error('npm snapshot container changed during storage assurance');
    }
    authorityEstablished = true;
    return snapshotRoot;
  } catch (error) {
    if (authorityEstablished) removeNpmRuntimeSnapshot(snapshotRoot);
    else removeExactEmptySnapshotContainer(snapshotRoot, before);
    throw error;
  }
}

function observeNpmRuntimeAncestors(npmRoot, toolchainRoot) {
  const ancestors = [];
  let current = npmRoot;
  for (;;) {
    const stat = lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(current) !== current) {
      throw new Error('npm runtime ancestor is not a canonical directory');
    }
    ancestors.push({ identity: fileIdentity(stat), path: current });
    if (current === toolchainRoot) break;
    const parent = dirname(current);
    if (parent === current) throw new Error('npm runtime is outside the Node toolchain root');
    current = parent;
  }
  return ancestors;
}

function trustedNodeToolchainRoot(execPath, platform) {
  const executableDirectory = dirname(realpathSync(execPath));
  return platform === 'win32' ? executableDirectory : dirname(executableDirectory);
}

function trustedNpmCliPath(execPath, platform) {
  const canonicalExecPath = realpathSync(execPath);
  const executableDirectory = dirname(canonicalExecPath);
  return platform === 'win32'
    ? join(executableDirectory, 'node_modules', 'npm', 'bin', 'npm-cli.js')
    : join(executableDirectory, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
}

/**
 * Looks for the npm that ships beside the running Node, found at run time from
 * `execPath` (never a cached install path). Returns the npm CLI path, or null
 * when this Node has no npm beside it (for example a Homebrew Node that moved
 * to a new Cellar version or no longer bundles npm).
 */
export function findToolchainNpmCli(execPath = process.execPath, platform = process.platform) {
  try {
    const cli = trustedNpmCliPath(execPath, platform);
    return existsSync(cli) ? cli : null;
  } catch {
    return null;
  }
}

export function resolveNpmCliLaunch(environment = process.env, runtime = {}) {
  const command = runtime.command ?? process.execPath;
  const platform = runtime.platform ?? process.platform;
  const execPath = runtime.execPath ?? process.execPath;
  const trustedCli = trustedNpmCliPath(execPath, platform);
  const toolchainRoot = trustedNodeToolchainRoot(execPath, platform);
  const canonicalCli = realpathSync(trustedCli);
  if (canonicalCli !== trustedCli || basename(canonicalCli) !== 'npm-cli.js' ||
    basename(dirname(canonicalCli)) !== 'bin') {
    throw new Error('trusted Node toolchain npm CLI path is invalid');
  }
  const npmExecPath = environment.npm_execpath;
  if (npmExecPath !== undefined) {
    if (typeof npmExecPath !== 'string' || npmExecPath.length === 0 || npmExecPath.length > 4096 ||
      /[\0\r\n]/u.test(npmExecPath) || !isAbsolute(npmExecPath) ||
      realpathSync(npmExecPath) !== canonicalCli) {
      throw new Error('npm_execpath does not match the trusted Node toolchain');
    }
  }
  const npmRoot = dirname(dirname(canonicalCli));
  if (basename(npmRoot) !== 'npm' || realpathSync(npmRoot) !== npmRoot) {
    throw new Error('trusted Node toolchain npm CLI is not rooted in an npm package');
  }
  const packageJsonPath = join(npmRoot, 'package.json');
  if (realpathSync(packageJsonPath) !== packageJsonPath) {
    throw new Error('npm package identity path is not canonical');
  }
  const npmCli = openStableRegularFile(canonicalCli, 'npm CLI', MAX_NPM_CLI_BYTES);
  let packageJson;
  try {
    packageJson = openStableRegularFile(
      packageJsonPath,
      'npm package identity',
      MAX_NPM_PACKAGE_BYTES,
    );
  } catch (error) {
    closeSync(npmCli.descriptor);
    throw error;
  }
  let packageIdentity;
  try {
    packageIdentity = JSON.parse(packageJson.bytes.toString('utf8'));
  } catch {
    closeSync(npmCli.descriptor);
    closeSync(packageJson.descriptor);
    throw new Error('npm package identity is invalid');
  }
  if (packageIdentity === null || typeof packageIdentity !== 'object' ||
    packageIdentity.name !== 'npm' || typeof packageIdentity.version !== 'string' ||
    !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(packageIdentity.version)) {
    closeSync(npmCli.descriptor);
    closeSync(packageJson.descriptor);
    throw new Error('npm package identity is invalid');
  }
  let npmRuntimeClosureSha256;
  let npmRuntimeAncestors;
  try {
    npmRuntimeAncestors = observeNpmRuntimeAncestors(npmRoot, toolchainRoot);
    npmRuntimeClosureSha256 = observeNpmRuntimeClosure(npmRoot);
  } catch (error) {
    closeSync(npmCli.descriptor);
    closeSync(packageJson.descriptor);
    throw error;
  }
  return {
    command,
    npmCli,
    npmCliPath: canonicalCli,
    npmRoot,
    npmRuntimeAncestors,
    npmRuntimeClosureSha256,
    packageJson,
    toolchainRoot,
  };
}

export function runTrustedNpmCli(args, options = {}, runtime = {}) {
  const {
    environment: launchEnvironment = process.env,
    env: requestedEnvironment = {},
    cwd: requestedWorkingDirectory,
    ...spawnOptions
  } = options;
  const timeout = spawnOptions.timeout ?? MAX_NPM_CLI_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > MAX_NPM_CLI_TIMEOUT_MS) {
    throw new Error('npm CLI timeout is invalid');
  }
  if (Object.keys(requestedEnvironment).length > 0) {
    throw new Error('npm CLI environment overrides are unsupported');
  }
  const workingDirectory = resolve(requestedWorkingDirectory ?? process.cwd());
  const snapshotContainer = createNpmRuntimeSnapshotContainer();
  const snapshotContainerIdentity = lstatSync(snapshotContainer);
  const childTemporaryRoot = join(snapshotContainer, 'tmp');
  mkdirSync(childTemporaryRoot, { mode: 0o700 });
  const childTemporaryIdentity = lstatSync(childTemporaryRoot);
  const childHome = join(childTemporaryRoot, 'home');
  const childCache = join(childTemporaryRoot, 'cache');
  const childWorkingRoot = join(childTemporaryRoot, 'work');
  const childUserConfig = join(childTemporaryRoot, 'user.npmrc');
  const childGlobalConfig = join(childTemporaryRoot, 'global.npmrc');
  mkdirSync(childHome, { mode: 0o700 });
  mkdirSync(childCache, { mode: 0o700 });
  mkdirSync(childWorkingRoot, { mode: 0o700 });
  writeFileSync(childUserConfig, '', { encoding: 'utf8', mode: 0o600 });
  writeFileSync(childGlobalConfig, '', { encoding: 'utf8', mode: 0o600 });
  let launch;
  let snapshot;
  try {
    launch = resolveNpmCliLaunch(launchEnvironment, runtime);
    snapshot = prepareNpmRuntimeSnapshot(launch, snapshotContainer);
    runtime.beforeSpawn?.(launch, snapshot);
    assertNpmSnapshotDirectory(snapshotContainer, snapshotContainerIdentity, dirname(snapshotContainer));
    assertNpmSnapshotDirectoryIdentity(snapshot.root, snapshot.rootIdentity);
    assertNpmSnapshotDirectoryIdentity(childTemporaryRoot, childTemporaryIdentity);
    if (observeNpmRuntimeClosure(snapshot.root) !== snapshot.snapshotClosureSha256) {
      throw new Error('npm snapshot changed before execution');
    }
    const controlledPathKey = process.platform === 'win32' ? 'Path' : 'PATH';
    const trustedNodeDirectory = dirname(realpathSync(launch.command));
    const environment = {
      ASHLR_NPM_SNAPSHOT_ROOT: snapshot.root,
      HOME: childHome,
      [controlledPathKey]: trustedNodeDirectory,
      TEMP: childTemporaryRoot,
      TMP: childTemporaryRoot,
      TMPDIR: childTemporaryRoot,
      USERPROFILE: childHome,
      npm_config_audit: 'false',
      npm_config_cache: childCache,
      npm_config_fund: 'false',
      npm_config_globalconfig: childGlobalConfig,
      npm_config_ignore_scripts: 'true',
      npm_config_loglevel: 'error',
      npm_config_update_notifier: 'false',
      npm_config_userconfig: childUserConfig,
      npm_execpath: snapshot.npmCliPath,
      npm_node_execpath: launch.command,
    };
    const result = spawnSync(
      launch.command,
      [
        '--eval',
        NPM_CLI_BOOTSTRAP,
        snapshot.npmCliPath,
        ...(args[0] === 'pack' && requestedWorkingDirectory !== undefined
          ? ['pack', workingDirectory, ...args.slice(1)]
          : args),
      ],
      {
        ...spawnOptions,
        cwd: childWorkingRoot,
        encoding: spawnOptions.encoding ?? 'utf8',
        env: environment,
        input: launch.npmCli.bytes,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout,
      },
    );
    if (observeNpmRuntimeClosure(snapshot.root) !== snapshot.snapshotClosureSha256) {
      throw new Error('npm snapshot changed during execution');
    }
    assertOpenFileIsCurrent(launch.npmCli);
    assertOpenFileIsCurrent(launch.packageJson);
    if (observeNpmRuntimeClosure(launch.npmRoot) !== launch.npmRuntimeClosureSha256) {
      throw new Error('npm runtime closure changed during execution');
    }
    if (JSON.stringify(observeNpmRuntimeAncestors(launch.npmRoot, launch.toolchainRoot)) !==
      JSON.stringify(launch.npmRuntimeAncestors)) {
      throw new Error('npm runtime ancestor changed during execution');
    }
    return result;
  } finally {
    try {
      if (launch !== undefined) {
        closeSync(launch.npmCli.descriptor);
        closeSync(launch.packageJson.descriptor);
      }
    } finally {
      if (snapshot !== undefined) removeNpmRuntimeSnapshot(snapshot.cleanupRoot);
      else if (launch === undefined) removeNpmRuntimeSnapshot(snapshotContainer);
    }
  }
}

/**
 * Why a trusted npm child did not succeed. A timeout or signal kill leaves
 * stderr empty, so name the spawn error, signal or exit status as well.
 */
export function describeNpmCliFailure(result) {
  const stderr = typeof result?.stderr === 'string' ? result.stderr.trim() : '';
  const cause = result?.error?.code === 'ETIMEDOUT'
    ? `timed out after ${MAX_NPM_CLI_TIMEOUT_MS} ms`
    : result?.error
      ? `spawn failed: ${result.error.code ?? result.error.message}`
      : result?.signal
        ? `killed by ${result.signal}`
        : `exited ${result?.status}`;
  return stderr ? `${cause}: ${stderr}` : cause;
}

export function buildReleaseDependencyInventory() {
  const packed = runTrustedNpmCli(
    ['pack', '--dry-run', '--ignore-scripts', '--json'],
    { cwd: repositoryRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  if (packed.status !== 0) {
    throw new Error(`release dependency inventory npm pack: ${describeNpmCliFailure(packed)}`);
  }
  const report = JSON.parse(packed.stdout);
  const packagedFiles = report[0]?.files;
  if (!Array.isArray(packagedFiles)) throw new Error('npm pack file report is missing');
  const built = buildRuntimeReleaseDependencyInventory(repositoryRoot, { packagedFiles });
  if (!built.ok) throw new Error(`release dependency inventory: ${built.reason}`);
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, built.canonicalJson, { encoding: 'utf8', mode: 0o644 });
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url && isMainThread) {
  try {
    if (findToolchainNpmCli() === null) {
      process.stderr.write('Skipping the release dependency inventory: this Node has no npm beside it.\n');
    } else {
      buildReleaseDependencyInventory();
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  } finally {
    scanPoolStop();
  }
}
