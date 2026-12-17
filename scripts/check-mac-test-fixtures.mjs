#!/usr/bin/env node
/**
 * check-mac-test-fixtures.mjs
 *
 * Static lint for three test patterns that pass on Linux and fail only on the
 * macOS runners (see data/failure-library.json):
 *
 *   tmpdir-fixture   a test builds fixtures under os.tmpdir(). On macOS that is
 *                    /var/folders/..., outside the private HOME that the bus
 *                    checkpoint and private-storage checks trust, so the test
 *                    fails with "unsafe checkpoint directory" (#14355).
 *                    Flagged when the file also reaches that private-storage
 *                    code (directly or through a src import it names).
 *   probe-mock       a vi.mock of node:child_process replaces execFileSync or
 *                    spawnSync with a fixed answer. On darwin, production code
 *                    probes the host through the same functions (vm_stat and
 *                    sysctl for memory headroom, /bin/ls for the private-storage
 *                    ACL check); the mock's answer makes the probe fail and the
 *                    launch is held or the write refused (#14361, #14388).
 *                    Flagged unless the mock passes those probes through.
 *   short-wait       vi.waitFor(..., { timeout: N }) or vi.waitFor(..., N) with
 *                    N <= 1000 ms leaves no margin on a loaded Mac (#14360).
 *
 * Existing findings are listed in scripts/check-mac-test-fixtures-baseline.json
 * and reported as known; new findings fail. Baseline entries that no longer
 * match fail too, so the list only shrinks.
 *
 * Usage: node scripts/check-mac-test-fixtures.mjs [--dir test] [--json] [--no-baseline] [--write-baseline]
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE = join(ROOT, 'scripts/check-mac-test-fixtures-baseline.json');

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const dir = resolve(ROOT, opt('--dir', 'test'));
const json = args.includes('--json');
const useBaseline = !args.includes('--no-baseline');
const writeBaseline = args.includes('--write-baseline');

function walk(d, out = []) {
  for (const name of readdirSync(d)) {
    if (name === 'node_modules' || name === 'fixtures' || name === 'dist' || name.startsWith('.')) continue;
    const p = join(d, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.test\.(?:ts|mts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

const PRIVATE_MARKERS = /unsafe checkpoint directory|assurePrivateStoragePath|comms-bus-checkpoint|checkpoint-store|cutoff-observation-checkpoints|private-storage|bus checkpoint/;
const CHECKPOINT_CALL = /checkpoint|Checkpoint/;
const srcCache = new Map();
function reachesPrivateStorage(text, file) {
  if (PRIVATE_MARKERS.test(text)) return true;
  // Follow relative imports two hops: test -> cli module -> checkpoint module.
  let frontier = [[text, file]];
  const seen = new Set();
  for (let hop = 0; hop < 3; hop++) {
    const next = [];
    for (const [t, f] of frontier) {
      for (const m of t.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
        const base = resolve(dirname(f), m[1]).replace(/\.js$/, '');
        const c = [base + '.ts', base + '.mts', join(base, 'index.ts')].find(x => existsSync(x));
        if (!c || seen.has(c)) continue;
        seen.add(c);
        if (!srcCache.has(c)) srcCache.set(c, readFileSync(c, 'utf8'));
        const src = srcCache.get(c);
        if (PRIVATE_MARKERS.test(src)) return true;
        next.push([src, c]);
      }
    }
    frontier = next;
  }
  return false;
}

const DARWIN_PROBE_USERS = /host-headroom|checkHostHeadroom|spawnEngine|custody|assurePrivateStoragePath|private-storage|doctor|resource evidence|Resource evidence/i;
const PROBES = /vm_stat|sysctl|\/bin\/ls|hw\.memsize|'ls'|"ls"/;
const findings = [];
const add = (file, rule, line, detail) => findings.push({ file: relative(ROOT, file), rule, line, detail });

for (const file of walk(dir)) {
  const text = readFileSync(file, 'utf8');
  const lines = text.split('\n');

  // tmpdir fixtures that reach private-storage checks
  const tmpImport = /import\s*(?:\{[^}]*\btmpdir\b[^}]*\}|\*\s+as\s+os)\s*from\s*['"](?:node:)?os['"]/.test(text)
    || /(?:require\(['"](?:node:)?os['"]\)|\bos)\.tmpdir\b/.test(text);
  if (tmpImport && /\btmpdir\s*\(\s*\)/.test(text) && CHECKPOINT_CALL.test(text) && reachesPrivateStorage(text, file)) {
    const i = lines.findIndex(l => /\btmpdir\s*\(\s*\)/.test(l) && !/^\s*(?:\/\/|\*)/.test(l));
    add(file, 'tmpdir-fixture', i + 1, 'fixture under os.tmpdir() in a test that reaches private-storage checks; root it under homedir()');
  }

  // child_process mocks that replace execFileSync/spawnSync without passing probes through
  for (const m of text.matchAll(/vi\.mock\(\s*['"](?:node:)?child_process['"]/g)) {
    const start = m.index;
    // take the factory body up to a reasonable window; mocks are short
    const body = text.slice(start, start + 4000).split(/\n\}\)\s*;?/)[0];
    const replaces = /\b(execFileSync|spawnSync)\b/.test(body) && /(mockImplementation|mockReturnValue|mockResolvedValue|=>|\breturn\b)/.test(body);
    if (!replaces) continue;
    // The pass-through often lives in a helper declared above the mock.
    const passesThrough = PROBES.test(text);
    if (passesThrough || !DARWIN_PROBE_USERS.test(text)) continue;
    add(file, 'probe-mock', text.slice(0, start).split('\n').length, 'child_process mock replaces execFileSync/spawnSync without passing the macOS vm_stat, sysctl and /bin/ls probes to the real implementation');
  }

  // short vi.waitFor budgets
  lines.forEach((l, i) => {
    if (!/vi\.waitFor\s*\(/.test(l)) return;
    const window = lines.slice(i, i + 8).join('\n');
    const m = window.match(/timeout:\s*([\d_]+)/) || window.match(/vi\.waitFor\s*\(.*\)\s*,\s*([\d_]+)\s*\)/);
    const raw = m && m[1];
    if (raw && Number(raw.replace(/_/g, '')) <= 1000) add(file, 'short-wait', i + 1, 'vi.waitFor budget of ' + raw + ' ms; wait for the event with a budget well above the poll interval');
  });
}

const key = f => f.file + ' ' + f.rule;
let baseline = [];
if (useBaseline && existsSync(BASELINE)) baseline = JSON.parse(readFileSync(BASELINE, 'utf8')).known ?? [];
if (writeBaseline) {
  writeFileSync(BASELINE, JSON.stringify({ known: [...new Set(findings.map(key))].sort() }, null, 2) + '\n');
  console.log('wrote ' + findings.length + ' findings to baseline');
  process.exit(0);
}
const known = new Set(baseline);
const fresh = findings.filter(f => !known.has(key(f)));
const present = new Set(findings.map(key));
const stale = [...known].filter(k => !present.has(k));
if (json) console.log(JSON.stringify({ findings: findings.length, known: findings.length - fresh.length, fresh, stale }, null, 2));
else {
  for (const f of fresh) console.error(f.file + ':' + f.line + ' [' + f.rule + '] ' + f.detail);
  for (const k of stale) console.error('stale baseline entry (remove it): ' + k);
  console.log('check-mac-test-fixtures: ' + (fresh.length || stale.length ? 'FAIL' : 'OK') + ' (' + findings.length + ' findings, ' + (findings.length - fresh.length) + ' baseline-known, ' + fresh.length + ' new, ' + stale.length + ' stale)');
}
process.exit(fresh.length || stale.length ? 1 : 0);
