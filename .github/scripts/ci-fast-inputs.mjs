#!/usr/bin/env node
/* global process, console */
// Hashes the inputs of the fast jobs. The hash is a git tree listing, so it
// does not need every blob materialized in a sparse checkout.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { hashParts } from './ci-green-reuse.mjs';
import { changedPaths } from './ci-changed-paths.mjs';
import { SCHEMA, affectedProjects } from './ci-dep-graph.mjs';

const CODE = /\.(?:[cm]?[jt]sx?)$/;

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function output(name, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  console.log(`${name}=${value}`);
}

function matchesPrefix(path, prefix) {
  const normalized = prefix.replace(/\/+$/, '');
  if (!normalized || normalized === '.') return true;
  return path === normalized || path.startsWith(`${normalized}/`);
}

function recordsByPrefix(cwd, prefixes) {
  const buckets = new Map(prefixes.map((prefix) => [prefix, []]));
  if (prefixes.length === 0) return buckets;
  const out = git(cwd, ['ls-tree', '-r', '-z', 'HEAD', '--', ...prefixes]);
  for (const record of out.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab === -1) continue;
    const path = record.slice(tab + 1);
    const oid = record.slice(record.lastIndexOf(' ', tab) + 1, tab);
    for (const prefix of prefixes) {
      if (matchesPrefix(path, prefix)) {
        buckets.get(prefix).push(`${oid} ${path}`);
        break;
      }
    }
  }
  for (const list of buckets.values()) list.sort();
  return buckets;
}

function records(cwd, prefix) {
  return recordsByPrefix(cwd, [prefix]).get(prefix);
}

function blobs(cwd, paths) {
  const unique = [...new Set(paths)];
  const map = new Map();
  if (unique.length === 0) return map;
  const out = git(cwd, ['rev-parse', ...unique.map((path) => `HEAD:${path}`)]);
  const hashes = out.trim().split(/\r?\n/);
  if (hashes.length !== unique.length) {
    throw new Error(`git rev-parse returned ${hashes.length} hashes for ${unique.length} paths`);
  }
  for (let i = 0; i < unique.length; i += 1) {
    map.set(unique[i], hashes[i].trim());
  }
  return map;
}

function loadGraph(path) {
  if (!path) return null;
  try {
    const graph = JSON.parse(readFileSync(path, 'utf8'));
    return graph?.schema === SCHEMA ? graph : null;
  } catch {
    return null;
  }
}

function pathOf(line) {
  return line.slice(line.indexOf(' ') + 1);
}

export const POLICY_FILES = Object.freeze([
  '.github/workflows/ci.yml',
  'package-lock.json',
  'package.json',
  'tsconfig.json',
  'src/web-ui/tsconfig.json',
  'vitest.config.ts',
  'vitest.config.mock-compat.ts',
  'vitest.config.web.ts',
]);

export function policyRecords(cwd, precomputed = null) {
  const blobMap = precomputed?.blobs ?? blobs(cwd, POLICY_FILES);
  const scripts = precomputed?.scripts ?? records(cwd, '.github/scripts');
  const lines = POLICY_FILES.map((path) => `${blobMap.get(path)} ${path}`);
  lines.push(...scripts);
  return lines.sort();
}

function webClosure(graph, webLines, backendLines) {
  if (graph?.unknown) return null;
  const backendFiles = backendLines.map(pathOf).filter((path) => CODE.test(path));
  if (!graph?.files || backendFiles.some((path) => !graph.files[path])) return null;
  const seen = new Set(webLines.map(pathOf));
  const stack = [...seen].filter((path) => graph.files[path]);
  while (stack.length) {
    const current = stack.pop();
    for (const imported of graph.files[current]?.imports ?? []) {
      if (seen.has(imported)) continue;
      seen.add(imported);
      if (graph.files[imported]) stack.push(imported);
    }
  }
  return seen;
}

export function typecheckHashes(cwd, graph, precomputed = null) {
  const trees = precomputed?.trees ?? recordsByPrefix(cwd, ['src', '.github/scripts']);
  const src = precomputed?.src ?? trees.get('src');
  const blobMap = precomputed?.blobs ?? blobs(cwd, POLICY_FILES);
  const policy = precomputed?.policy ?? policyRecords(cwd, { blobs: blobMap, scripts: trees.get('.github/scripts') });
  const backend = src.filter((line) => {
    const path = pathOf(line);
    return path.startsWith('src/') && !path.startsWith('src/web-ui/') && !path.startsWith('src/raycast/');
  });
  const web = src.filter((line) => pathOf(line).startsWith('src/web-ui/'));
  const lock = blobMap.get('package-lock.json');
  const pkg = blobMap.get('package.json');
  const rootConfig = blobMap.get('tsconfig.json');
  const webConfig = blobMap.get('src/web-ui/tsconfig.json');
  const closure = webClosure(graph, web, backend);
  const webLines = closure
    ? src.filter((line) => closure.has(pathOf(line)) || !CODE.test(pathOf(line)))
    : src;
  return {
    backend: hashParts(['backend', ...backend, lock, pkg, rootConfig, ...policy]),
    web: hashParts(['web', ...webLines, lock, pkg, webConfig, ...policy]),
  };
}

export function testsHash(cwd, planBytes, precomputed = null) {
  const trees = precomputed?.trees ?? recordsByPrefix(cwd, ['src', 'test', '.github/scripts']);
  const src = precomputed?.src ?? trees.get('src');
  const test = precomputed?.test ?? trees.get('test');
  const policy = precomputed?.policy ?? policyRecords(cwd, { scripts: trees.get('.github/scripts') });
  return hashParts(['fast-tests', planBytes, ...src, ...test, ...policy]);
}

export function authorityHash(cwd) {
  const blobMap = blobs(cwd, ['src', 'test', 'scripts', '.github/CODEOWNERS', ...POLICY_FILES]);
  const policy = policyRecords(cwd, { blobs: blobMap });
  return hashParts([
    'authority-drift',
    blobMap.get('src'),
    blobMap.get('test'),
    blobMap.get('scripts'),
    blobMap.get('.github/CODEOWNERS'),
    ...policy,
  ]);
}

const CLEAN_TREE_RUNTIME_INPUTS = Object.freeze([
  'bin/ashlr',
  'scripts/generate-docs-llms.mjs',
  'scripts/lib/docs-pages.mjs',
  'scripts/canonical-launcher-digests.mjs',
  'scripts/canonical-launcher-digests.json',
  '.github/tests/canonical-launcher-digests.test.mjs',
]);

function cleanTreeRecords(blobMap) {
  return [
    `${blobMap.get('docs')} docs`,
    ...CLEAN_TREE_RUNTIME_INPUTS.map((path) => `${blobMap.get(path)} ${path}`),
  ].sort();
}

export function cleanTreeHash(cwd) {
  const blobMap = blobs(cwd, ['docs', ...CLEAN_TREE_RUNTIME_INPUTS, ...POLICY_FILES]);
  const policy = policyRecords(cwd, { blobs: blobMap });
  return hashParts([
    'clean-tree',
    ...cleanTreeRecords(blobMap),
    ...policy,
  ]);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const command = process.argv[2];
  const cwd = process.cwd();
  try {
    if (command === 'plan' || command === 'changed') {
      const testsFlag = process.argv.indexOf('--tests', 3);
      const planPath = testsFlag === -1 ? '' : process.argv[testsFlag + 1];
      if (testsFlag !== -1 && !planPath) throw new Error('--tests needs the plan file');
      const paths = changedPaths({
        base: process.env.ASHLR_CI_BASE_SHA,
        head: process.env.ASHLR_CI_HEAD_SHA,
        cwd,
      });
      output('count', String(paths.length));
      const graph = loadGraph(process.env.CI_DEP_GRAPH);
      output('projects', affectedProjects(paths, graph));
      if (process.env.CI_CHANGED_LIST) writeFileSync(process.env.CI_CHANGED_LIST, `${paths.join('\n')}\n`);
      const prefixes = planPath ? ['src', 'test', '.github/scripts'] : ['src', '.github/scripts'];
      const trees = recordsByPrefix(cwd, prefixes);
      const blobMap = blobs(cwd, POLICY_FILES);
      const policy = policyRecords(cwd, { blobs: blobMap, scripts: trees.get('.github/scripts') });
      const shared = { trees, blobs: blobMap, policy };
      const hashes = typecheckHashes(cwd, graph, shared);
      output('backend', hashes.backend);
      output('web', hashes.web);
      if (planPath) output('hash', testsHash(cwd, readFileSync(planPath), shared));
    } else if (command === 'typecheck') {
      const hashes = typecheckHashes(cwd, loadGraph(process.env.CI_DEP_GRAPH));
      output('backend', hashes.backend);
      output('web', hashes.web);
    } else if (command === 'tests') {
      const planPath = process.argv[3];
      if (!planPath) throw new Error('tests needs the plan file');
      output('hash', testsHash(cwd, readFileSync(planPath)));
    } else if (command === 'authority') {
      output('hash', authorityHash(cwd));
    } else if (command === 'clean-tree') {
      output('hash', cleanTreeHash(cwd));
    } else if (command === 'paths') {
      const prefix = process.argv[3];
      if (!prefix) throw new Error('paths needs a tree prefix');
      output('hash', hashParts(records(cwd, prefix)));
    } else {
      throw new Error('usage: ci-fast-inputs.mjs plan [--tests <plan>]|changed|typecheck|tests <plan>|authority|clean-tree|paths <prefix>');
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
