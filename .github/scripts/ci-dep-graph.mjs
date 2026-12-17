#!/usr/bin/env node
/* global process, console */
// Incremental import graph for affected typecheck, lint, and test selection.
// An unknown module change fails closed to the full typecheck program.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCHEMA = 'phantom-dep-graph.v1';
// Bumped when specifier resolution or lexical import scanning changes. Older
// graphs are rebuilt, not reused.
export const RESOLVER = 3;
const CODE = /\.(?:[cm]?[jt]sx?)$/;
const REGEX_PREV_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete',
  'await', 'yield', 'new', 'else', 'do', 'export', 'default', 'extends', 'implements',
]);
const METHOD_MODIFIERS = new Set([
  'async', 'public', 'private', 'protected', 'static', 'override', 'abstract', 'declare', 'get', 'set', 'function',
]);
const TRACKED_WORDS = new Set([
  'import', 'export', 'require', 'from', 'type', 'as', 'satisfies',
  'const', 'let', 'var', 'class',
  ...REGEX_PREV_KEYWORDS,
  ...METHOD_MODIFIERS,
]);
const WORD_TOKENS = new Map([...TRACKED_WORDS].map((word) => [word, Object.freeze({ k: 'i', v: word })]));
const PUNCT_TOKENS = new Map(
  ['/', '{', '}', '(', ')', '[', ']', ';', ',', '.', '?.', ':', '?', '=', '*', '++', '--', '<', '>']
    .map((ch) => [ch, Object.freeze({ k: 'p', v: ch })]),
);
const TOK_IDENT = Object.freeze({ k: 'i', v: '' });
const TOK_NUM = Object.freeze({ k: 'n', v: '' });
const TOK_REGEX = Object.freeze({ k: 'r', v: '' });
const TOK_STR_OTHER = Object.freeze({ k: 's', v: '' });
const TOK_TPL_OTHER = Object.freeze({ k: 't0', v: '' });
const TOK_TPL_START = Object.freeze({ k: 't1', v: '' });
const TOK_TPL_END = Object.freeze({ k: 't2', v: '' });
const TOK_PUNCT_OTHER = Object.freeze({ k: 'p', v: '' });

const isIdStart = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
const isIdPart = (c) => isIdStart(c) || (c >= 48 && c <= 57);

function unescapeString(raw) {
  return raw.includes('\\') ? raw.replace(/\\(.)/g, '$1') : raw;
}

/**
 * Single-pass, dependency-free JS/TS lexical scanner for module specifiers and
 * computed `import(...)` expressions. Skips comments, regex literals, strings,
 * and template literal text (while still descending into `${...}` expressions)
 * so prose comments, fixture strings, regexes, and `.import()` / `async import()`
 * methods never poison the dependency graph.
 */
function scanSource(text) {
  const src = String(text);
  if (!src.includes('import') && !src.includes('export') && !src.includes('require')) {
    return { specs: [], dynamic: false };
  }
  const n = src.length;
  const specs = [];
  let dynamic = false;
  const tplBraces = [];
  let braceDepth = 0;
  let i = 0;

  let prevKind = 'p';
  let prevVal = ';';

  const canStartRegex = () => {
    if (prevKind === 'i') return prevVal !== '' && REGEX_PREV_KEYWORDS.has(prevVal);
    if (prevKind === 'n' || prevKind === 's' || prevKind === 't') return false;
    if (prevVal === ')' || prevVal === ']' || prevVal === '++' || prevVal === '--' || prevVal === '<') return false;
    return true;
  };

  // Single-token lookahead buffer so callers can peek without allocating an array of all tokens.
  const peeked = [];

  const scanToken = () => {
    while (i < n) {
      const c = src.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11) { i += 1; continue; }
      if (c === 47) { // /
        const next = src.charCodeAt(i + 1);
        if (next === 47) {
          i += 2;
          while (i < n && src.charCodeAt(i) !== 10) i += 1;
          continue;
        }
        if (next === 42) {
          i += 2;
          while (i < n && !(src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47)) i += 1;
          i += 2;
          continue;
        }
        if (next !== 62 && canStartRegex()) {
          let j = i + 1;
          let inClass = false;
          let closed = false;
          while (j < n) {
            const rc = src.charCodeAt(j);
            if (rc === 10 || rc === 13) break;
            if (rc === 92) { j += 2; continue; }
            if (rc === 91) inClass = true;
            else if (rc === 93) inClass = false;
            else if (rc === 47 && !inClass) { closed = true; j += 1; break; }
            j += 1;
          }
          if (closed) {
            while (j < n && isIdPart(src.charCodeAt(j))) j += 1;
            prevKind = 's';
            prevVal = '/';
            i = j;
            return TOK_REGEX;
          }
        }
        prevKind = 'p';
        prevVal = '/';
        i += 1;
        return PUNCT_TOKENS.get('/');
      }
      if (c === 39 || c === 34) { // ' or "
        const q = c;
        let j = i + 1;
        while (j < n) {
          const sc = src.charCodeAt(j);
          if (sc === 92) { j += 2; continue; }
          if (sc === q || sc === 10 || sc === 13) break;
          j += 1;
        }
        const isRel = j > i + 1 && src.charCodeAt(i + 1) === 46;
        const tok = isRel ? { k: 's', v: unescapeString(src.slice(i + 1, j)) } : TOK_STR_OTHER;
        prevKind = 's';
        prevVal = '';
        i = j < n ? j + 1 : n;
        return tok;
      }
      if (c === 96) { // `
        let j = i + 1;
        let hasExpr = false;
        while (j < n) {
          const tc = src.charCodeAt(j);
          if (tc === 92) { j += 2; continue; }
          if (tc === 96) break;
          if (tc === 36 && src.charCodeAt(j + 1) === 123) { hasExpr = true; break; }
          j += 1;
        }
        if (!hasExpr) {
          const isRel = j > i + 1 && src.charCodeAt(i + 1) === 46;
          const tok = isRel ? { k: 't0', v: unescapeString(src.slice(i + 1, j)) } : TOK_TPL_OTHER;
          prevKind = 't';
          prevVal = '';
          i = j < n ? j + 1 : n;
          return tok;
        }
        braceDepth += 1;
        tplBraces.push(braceDepth);
        prevKind = 'p';
        prevVal = '${';
        i = j + 2;
        return TOK_TPL_START;
      }
      if (c === 125) { // }
        if (tplBraces.length > 0 && tplBraces[tplBraces.length - 1] === braceDepth) {
          tplBraces.pop();
          braceDepth -= 1;
          let j = i + 1;
          let hasExpr = false;
          while (j < n) {
            const tc = src.charCodeAt(j);
            if (tc === 92) { j += 2; continue; }
            if (tc === 96) break;
            if (tc === 36 && src.charCodeAt(j + 1) === 123) { hasExpr = true; break; }
            j += 1;
          }
          if (hasExpr) {
            braceDepth += 1;
            tplBraces.push(braceDepth);
            prevKind = 'p';
            prevVal = '${';
            i = j + 2;
            continue;
          }
          prevKind = 't';
          prevVal = '';
          i = j < n ? j + 1 : n;
          return TOK_TPL_END;
        }
        braceDepth -= 1;
        prevKind = 'p';
        prevVal = '}';
        i += 1;
        return PUNCT_TOKENS.get('}');
      }
      if (c === 123) { // {
        braceDepth += 1;
        prevKind = 'p';
        prevVal = '{';
        i += 1;
        return PUNCT_TOKENS.get('{');
      }
      if (isIdStart(c)) {
        let j = i + 1;
        while (j < n && isIdPart(src.charCodeAt(j))) j += 1;
        const len = j - i;
        let tok = TOK_IDENT;
        if (len >= 2 && len <= 10) {
          const hit = WORD_TOKENS.get(src.slice(i, j));
          if (hit) tok = hit;
        }
        prevKind = 'i';
        prevVal = tok.v;
        i = j;
        return tok;
      }
      if (c >= 48 && c <= 57) {
        let j = i + 1;
        while (j < n && (isIdPart(src.charCodeAt(j)) || src.charCodeAt(j) === 46)) j += 1;
        prevKind = 'n';
        prevVal = '';
        i = j;
        return TOK_NUM;
      }
      const next = src.charCodeAt(i + 1);
      if ((c === 63 && next === 46) || (c === 43 && next === 43) || (c === 45 && next === 45)) {
        const pv = src.slice(i, i + 2);
        prevKind = 'p';
        prevVal = pv;
        i += 2;
        return PUNCT_TOKENS.get(pv);
      }
      const ch = src[i];
      const tok = PUNCT_TOKENS.get(ch) ?? TOK_PUNCT_OTHER;
      prevKind = 'p';
      prevVal = tok.v;
      i += 1;
      return tok;
    }
    return null;
  };

  const readNext = () => (peeked.length > 0 ? peeked.shift() : scanToken());

  const peek = (offset = 0) => {
    while (peeked.length <= offset) {
      const tok = scanToken();
      if (!tok) return null;
      peeked.push(tok);
    }
    return peeked[offset];
  };

  let lastTok = null;
  for (;;) {
    const tok = readNext();
    if (!tok) break;
    const prev = lastTok;
    lastTok = tok;
    if (tok.k !== 'i' || tok.v === '') continue;
    if (prev && (prev.v === '.' || prev.v === '?.')) continue;

    if (tok.v === 'import') {
      const next = peek(0);
      if (!next || next.v === '.') continue; // import.meta
      if (next.k === 's') {
        lastTok = readNext();
        if (next.v.startsWith('.')) specs.push(next.v);
        continue;
      }
      if (next.v === '(') {
        const arg = peek(1);
        if (!arg) continue;
        if (arg.k === 's' || arg.k === 't0') {
          const after = peek(2);
          if (after && (after.v === ')' || after.v === ',' || after.v === 'as' || after.v === 'satisfies')) {
            if (arg.v.startsWith('.')) specs.push(arg.v);
            continue;
          }
        }
        if (prev && prev.k === 'i' && prev.v !== '' && METHOD_MODIFIERS.has(prev.v)) continue;
        // Class/interface method signature: import(doc: Type) or import(doc?: Type)
        if (arg.k === 'i') {
          const p2 = peek(2);
          if (p2?.v === ':' || (p2?.v === '?' && peek(3)?.v === ':')) continue;
        }
        dynamic = true;
        continue;
      }
      if (prev && prev.k === 'i' && prev.v !== '' && METHOD_MODIFIERS.has(prev.v)) continue;
      // Static import-from clause
      let depth = 0;
      for (;;) {
        const t = peek(0);
        if (!t) break;
        if (t.v === '{' || t.v === '(' || t.v === '[') { depth += 1; lastTok = readNext(); continue; }
        if (t.v === '}' || t.v === ')' || t.v === ']') {
          if (depth > 0) { depth -= 1; lastTok = readNext(); continue; }
          break;
        }
        if (depth === 0) {
          if (t.v === ';' || t.v === '=') break;
          if (t.k === 'i' && t.v === 'from' && peek(1)?.k === 's') {
            readNext();
            const specTok = readNext();
            lastTok = specTok;
            if (specTok.v.startsWith('.')) specs.push(specTok.v);
            break;
          }
          if (t.k === 'i' && (t.v === 'import' || t.v === 'export' || t.v === 'const' || t.v === 'let' || t.v === 'var' || t.v === 'function' || t.v === 'class')) break;
        }
        lastTok = readNext();
      }
    } else if (tok.v === 'export') {
      let offset = 0;
      if (peek(offset)?.k === 'i' && peek(offset).v === 'type') offset += 1;
      const start = peek(offset);
      if (!start || (start.v !== '*' && start.v !== '{')) continue;
      for (let k = 0; k < offset; k += 1) lastTok = readNext();
      if (start.v === '*') {
        lastTok = readNext();
        if (peek(0)?.k === 'i' && peek(0).v === 'as' && peek(1)?.k === 'i') {
          readNext();
          lastTok = readNext();
        }
      } else {
        // Skip balanced `{ ... }`
        let depth = 0;
        for (;;) {
          const t = readNext();
          if (!t) break;
          lastTok = t;
          if (t.v === '{') depth += 1;
          else if (t.v === '}') {
            depth -= 1;
            if (depth <= 0) break;
          }
        }
      }
      if (peek(0)?.k === 'i' && peek(0).v === 'from' && peek(1)?.k === 's') {
        readNext();
        const specTok = readNext();
        lastTok = specTok;
        if (specTok.v.startsWith('.')) specs.push(specTok.v);
      }
    } else if (tok.v === 'require') {
      if (prev && prev.k === 'i' && prev.v === 'function') continue;
      if (peek(0)?.v === '(' && peek(1)?.k === 's' && peek(2)?.v === ')') {
        readNext();
        const specTok = readNext();
        lastTok = readNext();
        if (specTok.v.startsWith('.')) specs.push(specTok.v);
      }
    }
  }
  return { specs, dynamic };
}

export function parseImports(text) {
  return scanSource(text).specs;
}

function normalizeRelativePath(fromFile, spec) {
  const dir = fromFile.includes('/') ? fromFile.slice(0, fromFile.lastIndexOf('/')) : '';
  const joined = `${dir}/${spec}`.replace(/^\//, '');
  return joined.split('/').reduce((acc, part) => {
    if (part === '' || part === '.') return acc;
    if (part === '..') {
      const slash = acc.lastIndexOf('/');
      return slash === -1 ? '' : acc.slice(0, slash);
    }
    return acc ? `${acc}/${part}` : part;
  }, '');
}

export function resolveSpecifier(fromFile, spec, files) {
  const raw = normalizeRelativePath(fromFile, spec);
  const base = raw.replace(/\.(?:[cm]?js|[cm]?ts|tsx|jsx)$/, '');
  const exts = ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.jsx'];
  const candidates = [raw];
  for (const ext of exts) {
    candidates.push(base + ext, `${raw}/index${ext}`, `${base}/index${ext}`);
  }
  return candidates.find((candidate) => files.has(candidate)) ?? null;
}

function emptyGraph() {
  return { schema: SCHEMA, files: {} };
}

const COMMIT = /^[0-9a-f]{40}$/;

function commitOf(value) {
  return typeof value === 'string' && COMMIT.test(value) ? value : '';
}

/**
 * Exact HEAD pin, non-empty file map, current resolver. A #8574 cache file
 * has the commit pin and the hashes but not resolver 2, so it is rebuilt
 * once; the file update writes is what selection trusts.
 */
export function graphCoversCommit(graph, head) {
  return graph?.commit === head && COMMIT.test(head) && graph.resolver === RESOLVER
    && graph.files && Object.keys(graph.files).length > 0;
}

export function normalizeGraph(value) {
  if (!value || value.schema !== SCHEMA || !value.files || typeof value.files !== 'object' || Array.isArray(value.files)) return emptyGraph();
  const files = {};
  for (const [path, node] of Object.entries(value.files)) {
    if (!node || typeof node.hash !== 'string' || !Array.isArray(node.imports)) continue;
    const unresolved = Array.isArray(node.unresolved) ? node.unresolved.filter((item) => typeof item === 'string') : [];
    files[path] = {
      hash: node.hash,
      imports: node.imports.filter((item) => typeof item === 'string'),
      ...(unresolved.length ? { unresolved } : {}),
      ...(node.dynamic === true ? { dynamic: true } : {}),
      ...(validScan(node.scan) ? { scan: node.scan } : {}),
    };
  }
  const commit = commitOf(value.commit);
  const resolver = value.resolver === RESOLVER ? RESOLVER : 0;
  const unknown = Object.values(files).some((node) => node.unresolved?.length);
  return {
    schema: SCHEMA,
    files,
    ...(commit ? { commit } : {}),
    ...(resolver ? { resolver } : {}),
    ...(unknown ? { unknown: true } : {}),
  };
}

function validScan(scan) {
  const strings = (list) => Array.isArray(list) && list.every((item) => typeof item === 'string');
  return Boolean(scan) && strings(scan.specs) && strings(scan.refs) && typeof scan.dynamic === 'boolean';
}

const ASSET = /\.(?:css|scss|sass|less|svg|png|gif|webp|jpe?g|woff2?|mp3|mp4)$/i;

/** Content-only scan of one blob: relative specifiers, reference paths and
 * whether a non-literal import() exists. Depends on the bytes alone, so a
 * graph may carry it for any blob hash regardless of commit history. */
function scanBlob(text) {
  const scanned = scanSource(text);
  const refs = [...String(text).matchAll(/\/\/\/\s*<reference\s+path="(\.[^"]+)"/g)].map((match) => match[1]);
  return { specs: scanned.specs, refs, dynamic: scanned.dynamic };
}

function importEdges(text, from, files) {
  return resolveScan(scanBlob(text), from, files);
}

/** Resolve a blob scan against the current file set (cheap: set lookups). */
function resolveScan(scanned, from, files) {
  const imports = [];
  const unresolved = [];
  for (const spec of scanned.specs) {
    if (!spec.startsWith('.')) continue;
    const bare = spec.split('?')[0].split('#')[0];
    if (ASSET.test(bare)) continue;
    // Root config manifests (e.g. package.json imported by app-version.ts) are
    // already global inputs across typecheck, fast-gate selection, and policy
    // hashes; they are not missing code modules.
    if (TYPE_CONFIG.has(normalizeRelativePath(from, bare))) continue;
    const target = resolveSpecifier(from, bare, files);
    if (target && target !== from) imports.push(target);
    else if (!target) unresolved.push(spec);
  }
  // A non-literal import() (template or expression) has no static target.
  // String-literal import() is already resolved above. Kept off `unresolved`
  // so one dynamic file does not mark the whole graph unknown for typecheck.
  const dynamic = scanned.dynamic;
  for (const ref of scanned.refs) {
    if (!resolveSpecifier(from, ref, files)) unresolved.push(ref);
  }
  return { imports, unresolved, dynamic, scan: scanned };
}

/**
 * Rebuild edges for files whose blob hash changed. `listing` is the full
 * current file set. A changed file without text throws (fail closed).
 */
function nodeFor(entry, edges) {
  // src/ and desktop/ feed test selection; an edge they cannot resolve must
  // mark the graph unknown rather than silently drop a related suite.
  const selectable = entry.path.startsWith('src/') || entry.path.startsWith('desktop/');
  return {
    hash: entry.hash,
    imports: edges.imports,
    ...(selectable && edges.unresolved.length ? { unresolved: edges.unresolved } : {}),
    ...(selectable && edges.dynamic ? { dynamic: true } : {}),
    scan: edges.scan,
  };
}

/** A blob without a stored scan is reused as-is only within this history
 * (reresolve false); otherwise it is reparsed. */
export function updateGraph(previous, listing, { reresolve = false } = {}) {
  const prior = normalizeGraph(previous);
  const available = new Set(listing.map((entry) => entry.path));
  const files = {};
  let reparsed = 0;
  for (const entry of listing) {
    const old = prior.files[entry.path];
    if (old && old.hash === entry.hash && old.scan) {
      // Same bytes: reuse the content scan, but resolve it against this
      // listing, so the edges equal a fresh parse whatever commit the prior
      // graph was built at.
      files[entry.path] = nodeFor(entry, resolveScan(old.scan, entry.path, available));
      continue;
    }
    if (old && old.hash === entry.hash && !reresolve) {
      files[entry.path] = {
        hash: entry.hash,
        imports: old.imports.filter((item) => available.has(item)),
        ...(old.unresolved?.length ? { unresolved: old.unresolved } : {}),
        ...(old.dynamic === true ? { dynamic: true } : {}),
      };
      continue;
    }
    if (typeof entry.text !== 'string') throw new Error(`missing text for changed graph file ${entry.path}`);
    reparsed += 1;
    files[entry.path] = nodeFor(entry, importEdges(entry.text, entry.path, available));
  }
  const unknown = Object.values(files).some((node) => node.unresolved?.length);
  return { graph: { schema: SCHEMA, files, ...(unknown ? { unknown: true } : {}) }, reparsed };
}

const TYPE_CONFIG = new Set(['package.json', 'package-lock.json', 'tsconfig.json']);

function codeLike(path) {
  return CODE.test(path) || /\.(?:json|css)$/.test(path);
}

/** @returns {'web' | 'backend' | 'both' | 'none'} */
export function affectedProjects(changed, graph) {
  if (!Array.isArray(changed)) return 'both';
  if (changed.length === 0) return 'none';
  if (changed.some((path) => TYPE_CONFIG.has(path))) return 'both';
  const known = graph?.schema === SCHEMA ? graph : null;
  if (!known) return changed.some((path) => path.startsWith('src/') || path.startsWith('package') || path.endsWith('tsconfig.json')) ? 'both' : 'none';
  if (known.unknown) return 'both';
  let web = changed.some((path) => path === 'src/web-ui/tsconfig.json');
  let backend = false;
  const reverse = new Map();
  for (const [file, node] of Object.entries(known.files)) {
    for (const imported of node.imports) {
      const list = reverse.get(imported);
      if (list) list.push(file);
      else reverse.set(imported, [file]);
    }
  }
  const reachesWeb = (start) => {
    const seen = new Set();
    const stack = [start];
    while (stack.length) {
      const current = stack.pop();
      if (seen.has(current)) continue;
      seen.add(current);
      if (current.startsWith('src/web-ui/')) return true;
      for (const next of reverse.get(current) ?? []) stack.push(next);
    }
    return false;
  };
  for (const path of changed) {
    if (path.startsWith('src/web-ui/')) {
      if (codeLike(path) || path.endsWith('tsconfig.json')) web = true;
      continue;
    }
    if (path.startsWith('src/raycast/')) continue;
    if (path.startsWith('src/') && codeLike(path)) {
      if (!known.files[path] && CODE.test(path)) return 'both';
      backend = true;
      if (reachesWeb(path)) web = true;
      continue;
    }
    if (path.startsWith('docs/') || path.startsWith('.github/') || path.startsWith('scripts/') || path.startsWith('test/') || /\.(?:md|mdx|txt|svg|png|gif|webp|yml|yaml)$/.test(path)) continue;
    return 'both';
  }
  if (web && backend) return 'both';
  if (web) return 'web';
  if (backend) return 'backend';
  return 'none';
}

const LINTABLE = /\.(?:[cm]?[jt]sx?)$/;

/** Changed lintable files plus their direct importers. */
export function lintFiles(changed, graph) {
  const files = new Set(changed.filter((path) => LINTABLE.test(path)));
  if (graph?.schema === SCHEMA) {
    for (const [file, node] of Object.entries(graph.files)) {
      if (!LINTABLE.test(file)) continue;
      if (node.imports.some((imported) => files.has(imported) || changed.includes(imported))) files.add(file);
    }
  }
  return [...files].sort();
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function listing(cwd) {
  const out = git(cwd, ['ls-tree', '-r', '-z', 'HEAD', '--', 'src', 'test', 'scripts', 'desktop']);
  const entries = [];
  for (const record of out.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab === -1) continue;
    const path = record.slice(tab + 1);
    if (!CODE.test(path)) continue;
    const hash = record.slice(record.lastIndexOf(' ', tab) + 1, tab);
    entries.push({ path, hash });
  }
  return entries;
}

function ensureLocalBlobs(cwd, count) {
  // A partial clone fetches each missing blob on its own. A cold graph reads
  // every source file, so expand the checkout once and then read locally.
  if (count < 32) return;
  try {
    const sparse = execFileSync('git', ['config', '--bool', '--get', 'core.sparseCheckout'], { cwd, encoding: 'utf8' }).trim();
    if (sparse === 'true') execFileSync('git', ['sparse-checkout', 'disable'], { cwd, stdio: 'ignore' });
  } catch {
    // A full checkout has nothing to expand.
  }
}

function blobTexts(cwd, hashes) {
  if (hashes.length === 0) return new Map();
  const out = execFileSync('git', ['cat-file', '--batch'], {
    cwd, input: `${hashes.join('\n')}\n`, maxBuffer: 512 * 1024 * 1024,
  });
  const texts = new Map();
  let offset = 0;
  for (const hash of hashes) {
    const headerEnd = out.indexOf(0x0a, offset);
    const header = out.slice(offset, headerEnd).toString('utf8');
    const match = /^[0-9a-f]{40} blob (\d+)$/.exec(header);
    if (!match) throw new Error(`unexpected git object header: ${header}`);
    const size = Number(match[1]);
    const start = headerEnd + 1;
    texts.set(hash, out.slice(start, start + size).toString('utf8'));
    offset = start + size + 1;
  }
  return texts;
}

function headSha(cwd) {
  return git(cwd, ['rev-parse', 'HEAD']).trim();
}

function isAncestor(cwd, ancestor, descendant) {
  if (!/^[0-9a-f]{40}$/.test(ancestor) || !/^[0-9a-f]{40}$/.test(descendant)) return false;
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { cwd, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function updateFromGit(cwd, outPath) {
  let previous = emptyGraph();
  try { previous = normalizeGraph(JSON.parse(readFileSync(outPath, 'utf8'))); } catch { /* first build */ }
  const head = headSha(cwd);
  // Exact pin for this checkout skips the reparse (#8574). A master-published
  // graph from before resolver 2 is not an exact pin: its `..` edges from
  // test/*.test.ts are wrong, so it is rebuilt and then stamped.
  if (graphCoversCommit(previous, head)) {
    console.log(`dependency graph: reused ${Object.keys(previous.files).length} files at ${head}`);
    return previous;
  }
  const priorCommit = previous.commit ?? '';
  const sameHistory = priorCommit === head || isAncestor(cwd, priorCommit, head);
  if (previous.resolver !== RESOLVER) previous = emptyGraph();
  // A shallow CI checkout cannot prove the master-published graph's commit is
  // an ancestor. Stored content scans are history-free, so those blobs are
  // re-resolved against this listing; legacy nodes without a scan are reparsed.
  const reresolve = !sameHistory;
  const entries = listing(cwd);
  const prior = previous.files;
  const missing = entries.filter((entry) => prior[entry.path]?.hash !== entry.hash ||
    (reresolve && !prior[entry.path]?.scan));
  ensureLocalBlobs(cwd, missing.length);
  const texts = blobTexts(cwd, missing.map((entry) => entry.hash));
  for (const entry of missing) entry.text = texts.get(entry.hash) ?? '';
  const { graph, reparsed } = updateGraph(previous, entries, { reresolve });
  const stamped = { ...graph, commit: head, resolver: RESOLVER };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(stamped));
  console.log(`dependency graph: ${Object.keys(graph.files).length} files, ${reparsed} reparsed`);
  return stamped;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const command = process.argv[2];
  const cwd = process.cwd();
  const outFlag = process.argv.indexOf('--out');
  const outPath = outFlag === -1 ? '' : process.argv[outFlag + 1];
  try {
    if (command === 'update') {
      if (!outPath) throw new Error('update needs --out');
      updateFromGit(cwd, outPath);
    } else if (command === 'projects') {
      if (!outPath) throw new Error('projects needs --out');
      const graph = JSON.parse(readFileSync(outPath, 'utf8'));
      const list = process.argv.indexOf('--changed');
      const changed = list === -1 ? [] : process.argv[list + 1].split('\0').filter(Boolean);
      process.stdout.write(affectedProjects(changed, graph));
    } else {
      throw new Error('usage: ci-dep-graph.mjs update|projects --out <file>');
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
