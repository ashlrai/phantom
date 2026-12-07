#!/usr/bin/env node
/**
 * Union-merge the ci-baseline hotspot.
 *
 * src/core/fleet/ci-baseline.ts, test/ci-baseline.test.ts and docs/CI-BASELINE.md
 * are hand-edited. Nothing in the repo generates them. Each open PR adds
 * entries (a set/array/record member, a top-level binding, a parser dispatch
 * call, a vitest `it` block, or a doc line) on top of an older copy of the
 * same text, so a textual merge conflicts even when the entries are distinct.
 *
 * Resolution rule: union entries. Dedupe by key, keep each side's unique
 * entries, and insert collection members in sorted order. The same key keeps
 * the integration-branch body (callers already have the later formulation).
 * Edits that only rewrite an existing entry are not new keys; they are left
 * on the branch side and reported as superseded.
 *
 *   node scripts/integ/resolve-ci-baseline.mjs            # index stages during a merge
 *   node scripts/integ/resolve-ci-baseline.mjs --dry-run <pr> [<pr>...]
 *   node scripts/integ/resolve-ci-baseline.mjs --self-test
 *
 * Exit 0 when every hotspot file resolved. Exit 2 when a result is
 * structurally invalid (unbalanced delimiters, duplicate binding, conflict
 * marker). Writes the resolved files in index mode; dry-run only prints.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const HOT = [
  'src/core/fleet/ci-baseline.ts',
  'test/ci-baseline.test.ts',
  'docs/CI-BASELINE.md',
];

const REGEX_KEYWORDS = new Set([
  'return', 'throw', 'typeof', 'case', 'void', 'delete', 'await', 'yield',
  'of', 'in', 'do', 'else', 'new', 'extends', 'instanceof',
]);

function git(args, okStatuses = [0]) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    const stdout = error && typeof error === 'object' && 'stdout' in error ? String(error.stdout ?? '') : '';
    if (okStatuses.includes(error && error.status) && stdout) return stdout;
    throw error;
  }
}

function tokenize(src) {
  const tokens = [];
  let i = 0;
  const n = src.length;
  let prev = 'start';
  const push = (type, from, to, value) => {
    tokens.push({ type, from, to, value });
  };
  while (i < n) {
    const c = src[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i++; continue; }
    if (c === '/' && src[i + 1] === '/') {
      const from = i;
      i += 2;
      while (i < n && src[i] !== '\n') i++;
      push('comment', from, i, src.slice(from, i));
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const from = i;
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i = Math.min(n, i + 2);
      push('comment', from, i, src.slice(from, i));
      continue;
    }
    if (c === '\'' || c === '"') {
      const from = i;
      const q = c;
      i++;
      while (i < n && src[i] !== q) {
        if (src[i] === '\\') i += 2;
        else i++;
      }
      i = Math.min(n, i + 1);
      const raw = src.slice(from + 1, i - 1);
      push('string', from, i, raw);
      prev = 'term';
      continue;
    }
    if (c === '`') {
      const from = i;
      i++;
      while (i < n && src[i] !== '`') {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === '$' && src[i + 1] === '{') {
          i += 2;
          let depth = 1;
          while (i < n && depth > 0) {
            if (src[i] === '\\') { i += 2; continue; }
            if (src[i] === '\'' || src[i] === '"' || src[i] === '`') {
              const q = src[i++];
              while (i < n && src[i] !== q) {
                if (src[i] === '\\') i += 2;
                else i++;
              }
              i = Math.min(n, i + 1);
              continue;
            }
            if (src[i] === '{') depth++;
            else if (src[i] === '}') depth--;
            if (depth > 0) i++;
          }
          if (src[i] === '}') i++;
          continue;
        }
        i++;
      }
      i = Math.min(n, i + 1);
      push('template', from, i, src.slice(from, i));
      prev = 'term';
      continue;
    }
    const regexOk = prev !== 'term' && (prev !== 'ident' || REGEX_KEYWORDS.has(prev));
    if (c === '/' && regexOk) {
      const from = i;
      i++;
      let inClass = false;
      while (i < n && src[i] !== '\n') {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === '[') inClass = true;
        else if (src[i] === ']') inClass = false;
        else if (src[i] === '/' && !inClass) { i++; break; }
        i++;
      }
      while (i < n && /[a-z]/i.test(src[i])) i++;
      push('regex', from, i, src.slice(from, i));
      prev = 'term';
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      const from = i;
      i++;
      while (i < n && /[A-Za-z0-9_$]/.test(src[i])) i++;
      const value = src.slice(from, i);
      push('ident', from, i, value);
      prev = REGEX_KEYWORDS.has(value) ? value : 'ident';
      continue;
    }
    if (c >= '0' && c <= '9') {
      const from = i;
      i++;
      while (i < n && /[0-9a-fxA-F_.]/.test(src[i])) i++;
      push('number', from, i, src.slice(from, i));
      prev = 'term';
      continue;
    }
    const three = src.slice(i, i + 3);
    const two = src.slice(i, i + 2);
    const multi = ['===', '!==', '**=', '>>>', '&&=', '||=', '??='].includes(three) ? 3
      : ['=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '**', '<<', '>>', '...'].includes(two) ? 2
        : 1;
    const value = src.slice(i, i + multi);
    push('punct', i, i + multi, value);
    i += multi;
    prev = (value === ')' || value === ']' || value === '}') ? 'term' : 'op';
  }
  return tokens;
}

function significant(tokens) {
  return tokens.filter(t => t.type !== 'comment');
}

function statementEnd(tokens, start, kind) {
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let seenBrace = false;
  const funcLike = kind === 'function' || kind === 'class' || kind === 'interface';
  for (let k = start; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.type !== 'punct') continue;
    const v = t.value;
    if (v === '(') paren++;
    else if (v === ')') paren--;
    else if (v === '{') { brace++; seenBrace = true; }
    else if (v === '}') {
      brace--;
      if (funcLike && seenBrace && brace === 0 && paren === 0 && bracket === 0) return t.to;
    } else if (v === '[') bracket++;
    else if (v === ']') bracket--;
    else if (v === ';' && paren === 0 && brace === 0 && bracket === 0) return t.to;
    if (brace < 0 || paren < 0) break;
  }
  return tokens.at(-1)?.to ?? 0;
}

function kindOf(tokens, index) {
  const t = tokens[index];
  if (!t || t.type !== 'ident') return null;
  if (t.value === 'export') {
    let k = index + 1;
    while (tokens[k]?.type === 'comment') k++;
    if (tokens[k]?.value === 'async') return 'function';
    if (tokens[k]?.value === 'default') return null;
    if (tokens[k]?.value === 'type') return 'type';
    if (['function', 'class', 'interface', 'enum', 'const', 'let', 'var'].includes(tokens[k]?.value)) {
      return tokens[k].value === 'function' ? 'function' : tokens[k].value;
    }
    return null;
  }
  if (t.value === 'async') return 'function';
  if (['function', 'class', 'interface', 'enum', 'const', 'let', 'var', 'type'].includes(t.value)) return t.value;
  return null;
}

function bindingsIn(tokens, start, end, kind) {
  const names = [];
  if (kind === 'function' || kind === 'class' || kind === 'interface' || kind === 'enum' || kind === 'type') {
    for (let k = start; k < tokens.length && tokens[k].from < end; k++) {
      const t = tokens[k];
      if (t.type === 'ident' && !['export', 'async', 'function', 'class', 'interface', 'enum', 'type', 'abstract', 'declare'].includes(t.value)) {
        names.push(t.value);
        break;
      }
    }
    return names;
  }
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let expect = false;
  let seenEq = false;
  for (let k = start; k < tokens.length && tokens[k].from < end; k++) {
    const t = tokens[k];
    if (t.type === 'ident' && ['const', 'let', 'var'].includes(t.value) && paren === 0 && brace === 0 && bracket === 0) {
      expect = true;
      continue;
    }
    if (t.type === 'punct') {
      if (t.value === '(') paren++;
      else if (t.value === ')') paren--;
      else if (t.value === '{') brace++;
      else if (t.value === '}') brace--;
      else if (t.value === '[') bracket++;
      else if (t.value === ']') bracket--;
      else if (t.value === '=' && paren === 0 && brace === 0 && bracket === 0) {
        seenEq = true;
        expect = false;
      } else if (t.value === ',' && paren === 0 && brace === 0 && bracket === 0 && seenEq) {
        expect = true;
        seenEq = false;
      }
      continue;
    }
    if (expect && t.type === 'ident' && paren === 0 && brace === 0 && bracket === 0) {
      names.push(t.value);
      expect = false;
    }
  }
  return names;
}

function declarations(src) {
  const tokens = tokenize(src);
  const decls = [];
  let cursor = 0;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (paren === 0 && brace === 0 && bracket === 0) {
      const kind = kindOf(tokens, i);
      if (kind) {
        const end = statementEnd(tokens, i, kind);
        if (end > t.from) {
          const names = bindingsIn(tokens, i, end, kind);
          const leadFrom = leadStart(src, cursor, t.from);
          decls.push({ names, kind, from: t.from, to: end, leadFrom, text: src.slice(leadFrom, end) });
          cursor = end;
          while (i + 1 < tokens.length && tokens[i + 1].from < end) i++;
          continue;
        }
      }
    }
    if (t.type !== 'punct') continue;
    if (t.value === '(') paren++;
    else if (t.value === ')') paren--;
    else if (t.value === '{') brace++;
    else if (t.value === '}') brace--;
    else if (t.value === '[') bracket++;
    else if (t.value === ']') bracket--;
  }
  return decls;
}

function leadStart(src, prevEnd, from) {
  const gap = src.slice(prevEnd, from);
  const lines = gap.split('\n');
  let keep = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const s = lines[i].trim();
    if (s === '' || s.startsWith('//') || s.startsWith('*') || s.startsWith('/*') || s.startsWith('*/')) keep++;
    else break;
  }
  if (keep === 0) return from;
  const dropped = lines.slice(0, lines.length - keep).join('\n');
  return prevEnd + dropped.length + (dropped.length ? 1 : 0);
}

function boundNames(src) {
  const names = new Set();
  for (const decl of declarations(src)) for (const name of decl.names) names.add(name);
  return names;
}

function referencedIn(src, name) {
  return tokenize(src).some(t => t.type === 'ident' && t.value === name);
}

function balance(src) {
  const tokens = tokenize(src);
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  for (const t of tokens) {
    if (t.type !== 'punct') continue;
    if (t.value === '(') paren++;
    else if (t.value === ')') paren--;
    else if (t.value === '{') brace++;
    else if (t.value === '}') brace--;
    else if (t.value === '[') bracket++;
    else if (t.value === ']') bracket--;
    if (paren < 0 || brace < 0 || bracket < 0) return false;
  }
  return paren === 0 && brace === 0 && bracket === 0;
}

function forLoopEnd(tokens, index) {
  let paren = 0;
  let brace = 0;
  let header = false;
  let body = false;
  for (let k = index; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.type !== 'punct') continue;
    if (t.value === '(') { paren++; header = true; }
    else if (t.value === ')') paren--;
    else if (t.value === '{') {
      if (header && paren === 0) body = true;
      if (body) brace++;
    } else if (t.value === '}') {
      if (body) {
        brace--;
        if (brace === 0) return t.to;
      }
    }
  }
  return null;
}

function dispatchCalls(src) {
  const tokens = significant(tokenize(src));
  const calls = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].value !== 'for') continue;
    const seq = [];
    for (let k = i; k < tokens.length && seq.length < 8; k++) seq.push(tokens[k]);
    if (seq[1]?.value !== '(' || seq[2]?.value !== 'const' || seq[4]?.value !== 'of') continue;
    if (seq[5]?.type !== 'ident' || !seq[5].value.startsWith('parse') || seq[6]?.value !== '(') continue;
    const end = forLoopEnd(tokens, i);
    if (end == null) continue;
    calls.push({ name: seq[5].value, from: tokens[i].from, to: end });
  }
  return calls;
}

function callEntryText(src, calls, index) {
  const call = calls[index];
  const prev = index === 0 ? call.from : calls[index - 1].to;
  const gap = src.slice(prev, call.from);
  const gapLines = gap.split('\n');
  const commentTail = [];
  for (let i = gapLines.length - 1; i >= 0; i--) {
    const s = gapLines[i].trim();
    if (s === '' || s.startsWith('//') || s.startsWith('*') || s.startsWith('/*')) commentTail.push(gapLines[i]);
    else break;
  }
  commentTail.reverse();
  const prefix = commentTail.length ? `${commentTail.join('\n')}\n` : '';
  return `${prefix}${src.slice(call.from, call.to)}`;
}

function insertAfter(src, index, text) {
  const nl = src[index - 1] === '\n' || index === 0 ? '' : '\n';
  const pad = text.endsWith('\n') ? '' : '\n';
  return src.slice(0, index) + nl + text + pad + src.slice(index);
}

function unionDispatch(result, base, theirs, added) {
  const have = new Set(dispatchCalls(result).map(c => c.name));
  const baseNames = new Set(dispatchCalls(base).map(c => c.name));
  const calls = dispatchCalls(theirs);
  const host = declarations(theirs).find(decl => decl.names.includes('parseBaselineFailures'));
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i];
    if (call.name === 'parseBaselineFailures' || have.has(call.name) || baseNames.has(call.name)) continue;
    if (!host || call.from < host.from || call.to > host.to) continue;
    const text = callEntryText(theirs, calls, i);
    if (!text.includes('result.push')) continue;
    const current = dispatchCalls(result);
    const currentNames = new Set(current.map(c => c.name));
    let anchor = null;
    for (let p = i - 1; p >= 0; p--) {
      if (currentNames.has(calls[p].name)) {
        anchor = current.find(c => c.name === calls[p].name);
        break;
      }
    }
    let at;
    if (anchor) at = anchor.to;
    else {
      const next = calls.slice(i + 1).find(c => currentNames.has(c.name));
      const nextIn = next ? current.find(c => c.name === next.name) : null;
      at = nextIn ? nextIn.from : null;
    }
    if (at == null) {
      const marker = result.lastIndexOf('\n  return result;');
      at = marker === -1 ? result.length : marker + 1;
    }
    result = insertAfter(result, at, text.trimEnd());
    have.add(call.name);
    added.push(`dispatch ${call.name}`);
  }
  return result;
}

function unionDeclarations(result, base, theirs, added) {
  const baseNames = new Set(declarations(base).flatMap(d => d.names));
  let guard = 0;
  while (guard++ < 64) {
    const bound = boundNames(result);
    const theirsDecls = declarations(theirs);
    let progressed = false;
    for (const decl of theirsDecls) {
      if (decl.names.length === 0) continue;
      if (decl.names.every(name => bound.has(name))) continue;
      if (decl.names.some(name => bound.has(name))) continue;
      const introduced = decl.names.some(name => !baseNames.has(name));
      if (!introduced) continue;
      const referenced = decl.names.some(name => referencedIn(result, name));
      if (!referenced) continue;
      const anchorName = previousBoundName(theirsDecls, decl, bound);
      const host = declarations(result);
      let at = 0;
      if (anchorName) {
        const anchor = [...host].reverse().find(d => d.names.includes(anchorName));
        at = anchor ? anchor.to : 0;
      }
      if (at === 0) {
        const lastImport = result.lastIndexOf('\nimport ');
        if (lastImport !== -1) {
          const lineEnd = result.indexOf('\n', lastImport + 1);
          at = lineEnd === -1 ? result.length : lineEnd;
        }
      }
      result = insertAfter(result, at, decl.text.trim());
      added.push(`decl ${decl.names.join(',')}`);
      progressed = true;
      break;
    }
    if (!progressed) break;
  }
  return result;
}

function previousBoundName(decls, decl, bound) {
  const index = decls.indexOf(decl);
  for (let i = index - 1; i >= 0; i--) {
    const name = decls[i].names.find(n => bound.has(n));
    if (name) return name;
  }
  return null;
}

function collectionOf(src, decl) {
  const tokens = significant(tokenize(decl.text));
  const eq = tokens.findIndex(t => t.value === '=' && t.type === 'punct');
  if (eq === -1) return null;
  let k = eq + 1;
  const abs = (rel) => rel == null ? null : decl.leadFrom + rel;
  if (tokens[k]?.value === 'new' && tokens[k + 1]?.value === 'Set' && tokens[k + 2]?.value === '(' && tokens[k + 3]?.value === '[') {
    return { kind: 'list', name: decl.names[0], open: decl.leadFrom + tokens[k + 3].from, close: abs(matchClose(decl.text, tokens[k + 3].from, '[', ']')) };
  }
  if (tokens[k]?.value === '[') {
    return { kind: 'list', name: decl.names[0], open: decl.leadFrom + tokens[k].from, close: abs(matchClose(decl.text, tokens[k].from, '[', ']')) };
  }
  if (tokens[k]?.value === '{') {
    return { kind: 'record', name: decl.names[0], open: decl.leadFrom + tokens[k].from, close: abs(matchClose(decl.text, tokens[k].from, '{', '}')) };
  }
  return null;
}

function matchClose(text, openRel, openCh, closeCh) {
  const tokens = tokenize(text.slice(openRel));
  let depth = 0;
  for (const t of tokens) {
    if (t.type !== 'punct') continue;
    if (t.value === openCh) depth++;
    else if (t.value === closeCh) {
      depth--;
      if (depth === 0) return openRel + t.to - 1;
    }
  }
  return null;
}

function listValues(text) {
  const tokens = significant(tokenize(text));
  let depth = 0;
  const values = [];
  for (const t of tokens) {
    if (t.type === 'punct' && (t.value === '[' || t.value === '{' || t.value === '(')) depth++;
    else if (t.type === 'punct' && (t.value === ']' || t.value === '}' || t.value === ')')) depth--;
    else if (depth === 1 && t.type === 'string') values.push(t.value);
  }
  return values;
}

function recordProps(text) {
  const tokens = tokenize(text);
  const sig = significant(tokens);
  const props = [];
  let depth = 0;
  for (let i = 0; i < sig.length; i++) {
    const t = sig[i];
    if (t.type === 'punct' && (t.value === '{' || t.value === '[' || t.value === '(')) {
      depth++;
      continue;
    }
    if (t.type === 'punct' && (t.value === '}' || t.value === ']' || t.value === ')')) {
      depth--;
      continue;
    }
    if (depth === 1 && t.type === 'string' && sig[i + 1]?.value === ':') {
      const key = t.value;
      let end = sig[i + 2];
      let d = 0;
      for (let k = i + 2; k < sig.length; k++) {
        const v = sig[k];
        if (v.type === 'punct' && (v.value === '{' || v.value === '[' || v.value === '(')) d++;
        else if (v.type === 'punct' && (v.value === '}' || v.value === ']' || v.value === ')')) {
          if (d === 0) { end = v; break; }
          d--;
        } else if (v.value === ',' && d === 0) { end = v; break; }
      }
      const from = t.from;
      const to = end ? end.to : text.length;
      props.push({ key, text: text.slice(from, to).replace(/,\s*$/, '') });
      i++;
    }
  }
  return props;
}

function collections(src) {
  const out = [];
  for (const decl of declarations(src)) {
    if (decl.names.length !== 1) continue;
    const col = collectionOf(src, decl);
    if (!col || col.close == null) continue;
    const body = src.slice(col.open, col.close + 1);
    if (col.kind === 'list') out.push({ ...col, values: listValues(body) });
    else out.push({ ...col, props: recordProps(body) });
  }
  return out;
}

function unionCollections(result, base, theirs, added) {
  const oursCols = new Map(collections(result).map(c => [c.name, c]));
  const baseCols = new Map(collections(base).map(c => [c.name, c]));
  const theirCols = collections(theirs);
  const insertions = [];
  for (const col of theirCols) {
    const host = oursCols.get(col.name);
    if (!host || host.kind !== col.kind) continue;
    const baseCol = baseCols.get(col.name);
    if (col.kind === 'list') {
      const have = new Set(host.values);
      const had = new Set(baseCol?.values ?? []);
      for (const value of col.values) {
        if (have.has(value) || had.has(value)) continue;
        insertions.push({ name: col.name, kind: 'list', value });
        have.add(value);
        added.push(`lit ${col.name}:${value}`);
      }
    } else {
      const have = new Set(host.props.map(p => p.key));
      const had = new Set((baseCol?.props ?? []).map(p => p.key));
      for (const prop of col.props) {
        if (have.has(prop.key) || had.has(prop.key)) continue;
        insertions.push({ name: col.name, kind: 'record', key: prop.key, text: prop.text });
        have.add(prop.key);
        added.push(`key ${col.name}:${prop.key}`);
      }
    }
  }
  for (const item of insertions) result = insertCollectionItem(result, item);
  return result;
}

function insertCollectionItem(src, item) {
  const decl = declarations(src).find(d => d.names.length === 1 && d.names[0] === item.name);
  if (!decl) return src;
  const col = collectionOf(src, decl);
  if (!col || col.close == null) return src;
  const body = src.slice(col.open, col.close + 1);
  if (item.kind === 'list') {
    const values = listValues(body);
    const indent = body.match(/\n(\s+)'/)?.[1] ?? '  ';
    const line = `\n${indent}'${item.value.replaceAll('\\', '\\\\').replaceAll('\'', '\\\'')}',`;
    const idx = values.findIndex(v => v.localeCompare(item.value) > 0);
    if (idx === -1) return src.slice(0, col.close) + line + src.slice(col.close);
    const tokens = significant(tokenize(body));
    let depth = 0;
    let seen = 0;
    for (const t of tokens) {
      if (t.type === 'punct' && (t.value === '[' || t.value === '{' || t.value === '(')) depth++;
      else if (t.type === 'punct' && (t.value === ']' || t.value === '}' || t.value === ')')) depth--;
      else if (depth === 1 && t.type === 'string') {
        if (seen === idx) {
          const at = col.open + t.from;
          const lineStart = src.lastIndexOf('\n', at) + 1;
          return src.slice(0, lineStart) + line.slice(1) + '\n' + src.slice(lineStart);
        }
        seen++;
      }
    }
    return src.slice(0, col.close) + line + src.slice(col.close);
  }
  const props = recordProps(body);
  const indent = body.match(/\n(\s+)'/)?.[1] ?? '  ';
  const line = `\n${indent}${item.text},`;
  const idx = props.findIndex(p => p.key.localeCompare(item.key) > 0);
  if (idx === -1) return src.slice(0, col.close) + line + src.slice(col.close);
  const at = col.open + body.indexOf(props[idx].text);
  const lineStart = src.lastIndexOf('\n', at) + 1;
  return src.slice(0, lineStart) + line.slice(1) + '\n' + src.slice(lineStart);
}

function testBlocks(src) {
  const tokens = tokenize(src);
  const blocks = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== 'ident' || t.value !== 'it') continue;
    const lineStart = src.lastIndexOf('\n', t.from - 1) + 1;
    const before = src.slice(lineStart, t.from);
    if (!/^[ \t]*$/.test(before)) continue;
    const end = statementEnd(tokens, i, 'const');
    if (end <= t.from) continue;
    const text = src.slice(lineStart, end);
    const title = testTitle(text);
    if (title) blocks.push({ title, from: lineStart, to: end, text });
    while (i + 1 < tokens.length && tokens[i + 1].from < end) i++;
  }
  return blocks;
}

function testTitle(text) {
  const tokens = significant(tokenize(text));
  if (tokens[0]?.value !== 'it') return null;
  if (tokens[1]?.value === '.' && tokens[2]?.value === 'each') {
    let depth = 0;
    let closed = false;
    for (let i = 3; i < tokens.length; i++) {
      const t = tokens[i];
      if (!closed) {
        if (t.value === '(') depth++;
        else if (t.value === ')') {
          depth--;
          if (depth === 0) closed = true;
        }
        continue;
      }
      if (t.type === 'string') return t.value;
      if (t.value === '{' || t.value === '=>') break;
    }
    return null;
  }
  return tokens.find(t => t.type === 'string')?.value ?? null;
}

function unionTests(result, base, theirs, added) {
  const have = new Set(testBlocks(result).map(b => b.title));
  const had = new Set(testBlocks(base).map(b => b.title));
  const blocks = testBlocks(theirs);
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (have.has(block.title) || had.has(block.title)) continue;
    const current = testBlocks(result);
    const titles = new Set(current.map(b => b.title));
    let at = null;
    for (let p = i - 1; p >= 0; p--) {
      if (titles.has(blocks[p].title)) {
        at = current.find(b => b.title === blocks[p].title)?.to ?? null;
        break;
      }
    }
    if (at == null) {
      for (let n = i + 1; n < blocks.length; n++) {
        if (titles.has(blocks[n].title)) {
          at = current.find(b => b.title === blocks[n].title)?.from ?? null;
          break;
        }
      }
    }
    if (at == null && current.length) at = current.at(-1).to;
    if (at == null) continue;
    result = insertAfter(result, at, block.text.trimEnd());
    have.add(block.title);
    added.push(`test ${block.title}`);
  }
  return result;
}

function normLine(line) {
  return line.replace(/\s+/g, ' ').trim();
}

function wordSet(line) {
  return new Set(normLine(line).toLowerCase().split(/[^a-z0-9.+_-]+/).filter(w => w.length > 3));
}

function jaccard(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / (a.size + b.size - inter);
}

function paragraphsOf(text) {
  return text.split(/\n\n+/).map(paragraph => paragraph.trim()).filter(Boolean);
}

function freshWords(text, known) {
  return [...wordSet(text)].filter(word => word.length > 6 && !known.has(word));
}

function unionDoc(ours, base, theirs, added) {
  const baseParas = new Set(paragraphsOf(base).map(normLine));
  const result = paragraphsOf(ours);
  const known = wordSet(ours);
  let anchor = result.length;
  for (const paragraph of paragraphsOf(theirs)) {
    const norm = normLine(paragraph);
    const existing = result.findIndex(item => normLine(item) === norm);
    if (existing >= 0) { anchor = existing + 1; continue; }
    if (baseParas.has(norm)) continue;
    const fresh = freshWords(paragraph, known);
    if (fresh.length === 0) continue;
    let host = -1;
    let best = 0;
    const words = wordSet(paragraph);
    for (let i = 0; i < result.length; i++) {
      const score = jaccard(words, wordSet(result[i]));
      if (score > best) { best = score; host = i; }
    }
    let block = paragraph;
    if (best >= 0.45 && host >= 0) {
      const sentences = paragraph.split(/(?<=[.!?])\s+/).filter(sentence => freshWords(sentence, known).length > 0);
      if (sentences.length === 0) continue;
      block = sentences.join(' ');
      anchor = host + 1;
    }
    result.splice(anchor, 0, block.trim());
    for (const word of freshWords(block, known)) known.add(word);
    added.push(`doc ${normLine(block).slice(0, 80)}`);
    anchor++;
  }
  const text = `${result.join('\n\n')}\n`;
  return ours.endsWith('\n') ? text : text.replace(/\n$/, '');
}

function cleanResolve(path, ours, base, theirs) {
  if (path.endsWith('.md')) {
    const added = [];
    const text = unionDoc(ours, base, theirs, added);
    if (text.includes('<<<<<<<')) return { error: 'conflict marker survived', added, text: ours };
    return { text, added, error: null };
  }
  const added = [];
  let text = ours;
  if (path.endsWith('.ts')) {
    text = unionDispatch(text, base, theirs, added);
    text = unionDeclarations(text, base, theirs, added);
    text = unionCollections(text, base, theirs, added);
    if (path.endsWith('.test.ts')) text = unionTests(text, base, theirs, added);
  }
  if (!text.endsWith('\n')) text += '\n';
  if (text.includes('<<<<<<<') || text.includes('>>>>>>>')) return { error: 'conflict marker survived', added, text: ours };
  if (!balance(text)) return { error: 'unbalanced delimiters', added, text: ours };
  const seen = new Set();
  for (const decl of declarations(text)) {
    for (const name of decl.names) {
      if (seen.has(name)) return { error: `duplicate binding ${name}`, added, text: ours };
      seen.add(name);
    }
  }
  return { text, added, error: null };
}

function unmerged() {
  const rows = git(['ls-files', '-u']).split('\n').filter(Boolean);
  const files = new Map();
  for (const row of rows) {
    const match = row.match(/^\d+ ([0-9a-f]{40}) ([123])\t(.+)$/);
    if (!match) continue;
    const file = files.get(match[3]) ?? { path: match[3] };
    file[['base', 'ours', 'theirs'][Number(match[2]) - 1]] = match[1];
    files.set(match[3], file);
  }
  return [...files.values()];
}

function show(oid) {
  return git(['cat-file', '-p', oid]);
}

function applyIndex() {
  const files = unmerged().filter(f => HOT.includes(f.path));
  if (files.length === 0) {
    console.log('no hotspot conflicts');
    return;
  }
  let failed = false;
  for (const file of files) {
    if (!file.base || !file.ours || !file.theirs) {
      console.error(`unresolved ${file.path}: missing a merge stage`);
      failed = true;
      continue;
    }
    const resolved = cleanResolve(file.path, show(file.ours), show(file.base), show(file.theirs));
    if (resolved.error) {
      console.error(`unresolved ${file.path}: ${resolved.error}`);
      for (const item of resolved.added) console.error(`  + ${item}`);
      failed = true;
      continue;
    }
    writeFileSync(file.path, resolved.text);
    console.log(`resolved ${file.path} entries=${resolved.added.length}`);
    for (const item of resolved.added) console.log(`  + ${item}`);
  }
  if (failed) process.exit(2);
}

function mergeTreeStages(pr) {
  const out = git(['merge-tree', 'HEAD', `refs/pr/${pr}`], [0, 1]);
  const files = new Map();
  for (const line of out.split('\n')) {
    const match = line.match(/^100644 ([0-9a-f]{40}) ([123])\t(.+)$/);
    if (!match) continue;
    const file = files.get(match[3]) ?? { path: match[3] };
    file[['base', 'ours', 'theirs'][Number(match[2]) - 1]] = match[1];
    files.set(match[3], file);
  }
  return [...files.values()];
}

function dryRun(prs) {
  for (const pr of prs) {
    console.log(`\nPR ${pr}`);
    const files = mergeTreeStages(pr);
    for (const file of files) {
      if (!HOT.includes(file.path)) {
        console.log(`  other ${file.path} stages=${['base', 'ours', 'theirs'].filter(k => file[k]).join(',')}`);
        continue;
      }
      if (!file.base || !file.ours || !file.theirs) {
        console.log(`  ${file.path}: incomplete stages`);
        continue;
      }
      const resolved = cleanResolve(file.path, show(file.ours), show(file.base), show(file.theirs));
      const mark = resolved.error ? `ERROR ${resolved.error}` : `ok entries=${resolved.added.length} changed=${resolved.text !== show(file.ours)}`;
      console.log(`  ${file.path}: ${mark}`);
      for (const item of resolved.added.slice(0, 8)) console.log(`    + ${item}`);
      if (process.env.DUMP === '1' && !resolved.error && resolved.text !== show(file.ours)) {
        writeFileSync(`/tmp/resolved-${pr}-${file.path.split('/').pop()}`, resolved.text);
      }
    }
  }
}

function selfTest() {
  const src = readFileSync('src/core/fleet/ci-baseline.ts', 'utf8');
  const test = readFileSync('test/ci-baseline.test.ts', 'utf8');
  if (!balance(src) || !balance(test)) throw new Error('balance failed on HEAD');
  const names = boundNames(src);
  for (const required of ['parseBaselineFailures', 'analyzeCiBaseline', 'NON_CHECK_MASTER_WORKFLOWS', 'parseRustFailures']) {
    if (!names.has(required)) throw new Error(`missing decl ${required}`);
  }
  const calls = new Set(dispatchCalls(src).map(c => c.name));
  if (!calls.has('parseRustFailures') || !calls.has('parseInstallSmokeFailures')) throw new Error(`dispatch ${[...calls].join(',')}`);
  const cols = collections(src);
  const workflows = cols.find(c => c.name === 'NON_CHECK_MASTER_WORKFLOWS');
  if (!workflows?.values.includes('pr-topology.yml')) throw new Error('workflow set parse failed');
  const tests = testBlocks(test);
  if (tests.length < 50) throw new Error(`only ${tests.length} tests`);
  console.log(`self-test ok decls=${names.size} dispatch=${calls.size} tests=${tests.length} collections=${cols.length}`);
}

const args = process.argv.slice(2);
if (args[0] === '--self-test') selfTest();
else if (args[0] === '--dry-run') dryRun(args.slice(1));
else applyIndex();
