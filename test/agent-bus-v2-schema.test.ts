import { beforeAll, describe, expect, it } from 'vitest';
import {
  AGENT_BUS_V2_VERSION, BODY_KINDS, PROVIDERS, busBodyClaimKeys, busBodyClaimKeyMatch, busBodySchema,
  busV2ContractSummary, canonClaimPath, claimKeysOverlap,
  claimSchema, findClaimConflict, globMatches, literalPrefix, mayMutateClaim, parseClaimKey,
  participantSchema, workJobSchema, type Claim,
} from '../src/core/agents/bus-v2-schema.js';
import { runAgentsCli } from '../src/cli/agents-bus-contract.js';

const TOKEN = 'a'.repeat(64);
const claim = (claimKey: string, leaseUntil = 2000, owner = 'dot-main'): Claim =>
  ({ claimKey, owner, leaseMs: 1000, token: TOKEN, leaseUntil });

describe('participants', () => {
  const ok = { participantId: 'dot-main', provider: 'openai-dot', displayName: 'Dot', capabilities: ['review'],
    wake: { kind: 'poll', target: 'dot-poll' }, status: 'active' };
  it('accepts every provider', () => {
    for (const provider of PROVIDERS) expect(participantSchema.safeParse({ ...ok, provider }).success).toBe(true);
  });
  it.each([
    ['unknown provider', { provider: 'gpt' }],
    ['url wake target', { wake: { kind: 'webhook', target: 'https://x.example/hook?t=1' } }],
    ['secret-shaped wake target', { wake: { kind: 'webhook', target: 'FAKETOKEN'.repeat(5) } }],
    ['bad wake kind', { wake: { kind: 'sms', target: 'x' } }],
    ['extra field', { secret: 'FAKE-TOKEN' }],
    ['bad status', { status: 'busy' }],
    ['label newline', { participantId: 'dot-main\n' }],
    ['capability newline', { capabilities: ['review\n'] }],
    ['wake target newline', { wake: { kind: 'poll', target: 'dot-poll\n' } }],
  ])('rejects %s', (_n, patch) => {
    expect(participantSchema.safeParse({ ...ok, ...patch }).success).toBe(false);
  });
});

describe('claim keys and overlap', () => {
  it('parses the four forms and rejects junk', () => {
    expect(parseClaimKey('repo:AshlrAI/Phantom')).toEqual({ kind: 'repo', repo: 'ashlrai/phantom' });
    expect(parseClaimKey('path:a/b:src/**')).toEqual({ kind: 'path', repo: 'a/b', glob: 'src/**' });
    expect(parseClaimKey('queue:q-1')).toEqual({ kind: 'queue', queue: 'q-1' });
    expect(parseClaimKey('pr:a/b#12')).toEqual({ kind: 'pr', repo: 'a/b', number: 12 });
    for (const bad of ['repo:nope', 'pr:a/b#0', 'pr:a/b#x', 'path:a/b:../x', 'path:a/b:/abs', 'queue:', 'x:y'])
      expect(parseClaimKey(bad), bad).toBeUndefined();
  });
  it.each(['repo:a/b', 'path:a/b:src/**', 'queue:q', 'pr:a/b#1'])('refuses control suffixes on %s', key => {
    for (const suffix of ['\n', '\r', '\u007f', '\u2028', '\u2029']) {
      expect(parseClaimKey(key + suffix)).toBeUndefined();
      expect(claimKeysOverlap(key, key + suffix)).toBe(false);
    }
  });
  it('computes literal prefixes and globs', () => {
    expect(literalPrefix('src/core/*.ts')).toBe('src/core/');
    expect(literalPrefix('docs/a.md')).toBe('docs/a.md');
    // `[`/`{` are literal under globMatches, never wildcard characters.
    expect(literalPrefix('src/[id]/*.tsx')).toBe('src/[id]/');
    expect(literalPrefix('src/{gen}/**')).toBe('src/{gen}/');
    expect(globMatches('src/*.ts', 'src/a.ts')).toBe(true);
    expect(globMatches('src/*.ts', 'src/a/b.ts')).toBe(false);
    expect(globMatches('src/**', 'src/a/b.ts')).toBe(true);
  });
  it.each([
    ['repo:a/b', 'repo:A/B', true],
    ['repo:a/b', 'path:a/b:x/y.ts', true],
    ['path:a/b:x/y.ts', 'repo:a/b', true],
    ['repo:a/b', 'path:a/c:x', false],
    ['repo:a/b', 'pr:a/b#1', false],
    ['path:a/b:src/**', 'path:a/b:src/core/x.ts', true],
    ['path:a/b:src/core/x.ts', 'path:a/b:src/**', true],
    ['path:a/b:src/*.ts', 'path:a/b:src/core/**', false],
    ['path:a/b:docs/**', 'path:a/b:src/**', false],
    ['path:a/b:src/**', 'path:a/c:src/**', false],
    // Wildcard-vs-wildcard intersections the literal-prefix heuristic missed:
    // each pair shares at least one concrete path.
    ['path:a/b:**/*.ts', 'path:a/b:src/*.ts', true],
    ['path:a/b:src/**', 'path:a/b:**/x.ts', true],
    ['path:a/b:docs/**', 'path:a/b:**/*.md', true],
    ['path:a/b:a/*/c.ts', 'path:a/b:a/b/**', true],
    ['path:a/b:**/*.test.ts', 'path:a/b:src/**', true],
    ['path:a/b:**/foo.ts', 'path:a/b:src/bar/**', true],
    ['path:a/b:src/*', 'path:a/b:**/x.ts', true],
    ['path:a/b:*/x.ts', 'path:a/b:src/*.ts', true],
    // Provable disjointness still holds under exact intersection.
    ['path:a/b:**/*.ts', 'path:a/b:docs/*.md', false],
    ['path:a/b:a/*/c.ts', 'path:a/b:a/b/d/**', false],
    ['path:a/b:src/*.ts', 'path:a/b:src/core/*.test.ts', false],
    // A literal path that is only a prefix of the other's pattern is not a
    // shared path: 'src/' matches nothing 'src/*.ts' matches.
    ['path:a/b:src/', 'path:a/b:src/*.ts', false],
    ['path:a/b:*.md', 'path:a/b:*.md', true],
    // `.` segments and empty segments name the same files on disk, so claim
    // globs differing only by them cover identical scopes.
    ['path:a/b:src/./core/**', 'path:a/b:src/core/**', true],
    ['path:a/b:src//core/**', 'path:a/b:src/core/**', true],
    ['path:a/b:./src/**', 'path:a/b:src/**', true],
    ['path:a/b:src/core/./x.ts', 'path:a/b:src/core/*.ts', true],
    ['path:a/b:src//*.ts', 'path:a/b:src/*.ts', true],
    ['path:a/b:src/./docs/**', 'path:a/b:src/core/**', false],
    // A glob canonicalizing to nothing names only the root entry `.` — a
    // wildcard-free side must be tested against `.`, not the empty string,
    // or globs covering `.` (like `?` or `.*`) would read as disjoint.
    ['path:a/b:.', 'path:a/b:?', true],
    ['path:a/b:./', 'path:a/b:.*', true],
    ['path:a/b:.', 'path:a/b:*', true],
    ['path:a/b:.', 'path:a/b:**', true],
    ['path:a/b:.', 'path:a/b:x', false],
    ['path:a/b:.', 'path:a/b:src/**', false],
    // A concrete directory claim conflicts with every glob covering the
    // directory itself: `src/*`/`src/**` match the `src/` spelling, which
    // canonizes to the same `src` scope — a miss here would let two live
    // claims cover overlapping files undetected.
    ['path:a/b:src', 'path:a/b:src/**', true],
    ['path:a/b:src', 'path:a/b:src/*', true],
    ['path:a/b:src/', 'path:a/b:src/*', true],
    ['path:a/b:src/', 'path:a/b:src/**', true],
    ['path:a/b:src/core', 'path:a/b:src/**', true],
    ['path:a/b:a*', 'path:a/b:a/*', true],
    // The same directory coverage never widens past the dir: a glob that
    // cannot match the `<dir>/` spelling stays disjoint, and a sibling
    // prefix is not the directory.
    ['path:a/b:src', 'path:a/b:src/*.ts', false],
    ['path:a/b:src', 'path:a/b:src2/*', false],
    ['path:a/b:src', 'path:a/b:other/**', false],
    ['path:a/b:src/x.ts', 'path:a/b:src/*.ts', true],
    // A glob covering any canonical spelling of a concrete subject
    // conflicts: `//`, `.` segments, leading `./`/`/` runs and trailing
    // `/` all canonize to the same files, so `a/**/b` covers `a/b`
    // through its `a//b` spelling even though neither `a/b` nor `a/b/`
    // matches — testing only those two strings would read the pair
    // disjoint, a miss the contract forbids.
    ['path:a/b:src/**/x', 'path:a/b:src//x', true],
    ['path:a/b:src/*/x', 'path:a/b:src//x', true],
    ['path:a/b:src/**/x', 'path:a/b:src/./x', true],
    ['path:a/b:a/**/b', 'path:a/b:a//b', true],
    ['path:a/b:a/*/b', 'path:a/b:a//b', true],
    ['path:a/b:a/?/b', 'path:a/b:a/./b', true],
    ['path:a/b:a/**/b', 'path:a/b:a/./b', true],
    ['path:a/b:**/x', 'path:a/b:./x', true],
    ['path:a/b:**', 'path:a/b:.//', true],
    ['path:a/b:a/**', 'path:a/b:a/.', true],
    ['path:a/b:a/*/b', 'path:a/b:a/b', true],
    // Spellings that canonize to a different subject stay disjoint.
    ['path:a/b:a/**/b', 'path:a/b:a/b/c', false],
    ['path:a/b:**/y', 'path:a/b:a//b', false],
    ['path:a/b:a/**/c', 'path:a/b:a//b', false],
    ['path:a/b:src/*', 'path:a/b:src2//x', false],
    ['path:a/b:src/**/x', 'path:a/b:src/x.ts', false],
    ['path:a/b:a/*/b', 'path:a/b:a/b/c', false],
    ['queue:q1', 'queue:q1', true],
    ['queue:q1', 'queue:q2', false],
    ['pr:a/b#1', 'pr:a/b#1', true],
    ['pr:a/b#1', 'pr:a/b#2', false],
    ['queue:q1', 'repo:a/b', false],
    ['bogus', 'repo:a/b', false],
  ])('%s vs %s -> %s (symmetric)', (a, b, want) => {
    expect(claimKeysOverlap(a, b)).toBe(want);
    expect(claimKeysOverlap(b, a)).toBe(want);
  });
  it('never reads two path globs sharing a concrete path as disjoint', () => {
    // Exhaustive check over a bounded alphabet: every glob up to length 4
    // over {a,/,*,?} plus canonicalization edge spellings, deduped to
    // distinct canonical forms, crossed with concrete subjects — '.', every
    // wildcard-free canonical form (the literal-file case), and paths over
    // {a,b,x} to depth 3. A glob covers a subject when it matches the
    // subject or its directory spelling `subject/`, the same coverage
    // globLanguagesIntersect's dir-accept positions implement for
    // wildcard-vs-wildcard pairs; a canonical-empty glob is the root
    // subject `.` itself. For pairs with a wildcard-free side the oracle
    // widens to every bounded spelling of the subject — `//`, `.`
    // segments, leading `./`/`/` runs and trailing `/` — the coverage
    // globLanguageIntersectsSpellings implements exactly. For every pair
    // whose covered sets intersect under the applicable oracle,
    // claimKeysOverlap must answer true in both directions — the
    // coordination table treats false as proof of disjoint scopes, so a
    // miss lets two live claims cover the same files. False positives
    // stay allowed and unasserted.
    const alpha = ['a', '/', '*', '?'];
    const raws: string[] = [];
    for (const a of alpha) raws.push(a);
    for (const a of alpha) for (const b of alpha) raws.push(a + b);
    for (const a of alpha) for (const b of alpha) for (const c of alpha) raws.push(a + b + c);
    for (const a of alpha) for (const b of alpha) for (const c of alpha) for (const d of alpha) raws.push(a + b + c + d);
    raws.push('.', './', 'a/.', 'a//b', './a', 'a/', '*/', '**/', 'a/**', '**/a', 'a/*/', '**',
      'a/**/b', '**//**', 'a/**/**/b', '?/?/?', 'a/?/b', '*/**/*');

    const byCanon = new Map<string, string>();
    for (const raw of raws) {
      if (parseClaimKey(`path:o/r:${raw}`) === undefined) continue;
      const canon = canonClaimPath(raw);
      if (!byCanon.has(canon)) byCanon.set(canon, raw);
    }
    expect(byCanon.size).toBeGreaterThan(150);

    const subjects = new Set<string>(['.']);
    for (const canon of byCanon.keys()) {
      if (!/[*?]/.test(canon) && canon !== '') subjects.add(canon);
    }
    const segs = ['a', 'b', 'x'];
    for (const s of segs) subjects.add(s);
    for (const s of segs) for (const t of segs) subjects.add(`${s}/${t}`);
    for (const s of segs) for (const t of segs) for (const u of segs) subjects.add(`${s}/${t}/${u}`);
    const subjectList = [...subjects];
    expect(subjectList.length).toBeGreaterThan(40);

    // Bounded spellings of a canonical subject: the subject itself, its
    // directory spelling, removable segments (`//`, `.`) inserted at one
    // or two interior gaps, and leading/trailing removable runs — enough
    // to witness every canonicalization the overlap rule merges.
    const spellingsOf = (s: string): string[] => {
      if (s === '.') return ['', '.', './', '/', '/.', '/./', './/', '/./.', './/.', '//'];
      const parts = s.split('/');
      const out = new Set<string>([s, `${s}/`]);
      const seps = ['//', '/./', '//./', '/.//', '/././'];
      const edges = ['./', '/.', '//', '/./', './/'];
      const tails = ['/', '/.', '/./', '//', '/./.', '/.//', '//.'];
      for (const e of edges) { const p = e + s; if (canonClaimPath(p) === s) out.add(p); }
      for (const t of tails) { const p = s + t; if (canonClaimPath(p) === s) out.add(p); }
      for (let g = 0; g + 1 < parts.length; g += 1) {
        for (const sep of seps) {
          const p = `${parts.slice(0, g + 1).join('/')}${sep}${parts.slice(g + 1).join('/')}`;
          if (canonClaimPath(p) === s) out.add(p);
        }
      }
      for (let g = 0; g + 2 < parts.length; g += 1) {
        for (const s1 of seps) for (const s2 of seps) {
          const p = `${parts[0]}/${s1}${parts[1]}/${s2}${parts.slice(2).join('/')}`;
          if (canonClaimPath(p) === s) out.add(p);
        }
      }
      return [...out];
    };
    const spelled: { subject: number; path: string }[] = [];
    subjectList.forEach((s, i) => { for (const p of spellingsOf(s)) spelled.push({ subject: i, path: p }); });

    const covers = (canon: string): Set<number> => {
      const covered = new Set<number>();
      if (canon === '') { covered.add(subjectList.indexOf('.')); return covered; }
      for (let i = 0; i < subjectList.length; i += 1) {
        const s = subjectList[i]!;
        if (globMatches(canon, s) || globMatches(canon, `${s}/`)) covered.add(i);
      }
      return covered;
    };
    const coversSpellings = (canon: string): Set<number> => {
      const covered = new Set<number>();
      if (canon === '') { covered.add(subjectList.indexOf('.')); return covered; }
      for (const { subject, path } of spelled) {
        if (globMatches(canon, path)) covered.add(subject);
      }
      return covered;
    };
    const canons = [...byCanon.keys()];
    const coverage = canons.map(covers);
    const coverageSpelled = canons.map(coversSpellings);
    const wildcardFree = canons.map(c => !/[*?]/.test(c));
    let provenPairs = 0;
    for (let i = 0; i < canons.length; i += 1) {
      for (let j = i + 1; j < canons.length; j += 1) {
        // Pairs with a wildcard-free side are checked under the full
        // spelling coverage; wildcard-vs-wildcard pairs stay on the
        // common-spelling coverage globLanguagesIntersect proves.
        const sets = wildcardFree[i] || wildcardFree[j]
          ? [coverageSpelled[i]!, coverageSpelled[j]!]
          : [coverage[i]!, coverage[j]!];
        const smaller = sets[0]!.size <= sets[1]!.size ? sets[0]! : sets[1]!;
        let shared = false;
        for (const s of smaller) {
          if ((sets[0]!.has(s) && sets[1]!.has(s))) { shared = true; break; }
        }
        if (!shared) continue;
        provenPairs += 1;
        const keyA = `path:o/r:${byCanon.get(canons[i]!)!}`;
        const keyB = `path:o/r:${byCanon.get(canons[j]!)!}`;
        expect(claimKeysOverlap(keyA, keyB), `${keyA} vs ${keyB}`).toBe(true);
        expect(claimKeysOverlap(keyB, keyA), `${keyB} vs ${keyA}`).toBe(true);
      }
    }
    expect(provenPairs).toBeGreaterThan(5000);
  });
  it('reads the claim keys a body declares and matches them under claimKeysOverlap', () => {
    // work.post declares the claimKeys list; claim/result/release declare
    // their own claimKey; every other kind and shape declares nothing.
    expect(busBodyClaimKeys({ kind: 'work.post', claimKeys: ['repo:a/b', 'path:a/b:src/**'] }))
      .toEqual(['repo:a/b', 'path:a/b:src/**']);
    expect(busBodyClaimKeys({ kind: 'work.post', claimKeys: 'repo:a/b' })).toEqual([]);
    expect(busBodyClaimKeys({ kind: 'work.post', claimKeys: ['repo:a/b', 42, null] }))
      .toEqual(['repo:a/b']);
    for (const kind of ['work.claim', 'work.release', 'work.result']) {
      expect(busBodyClaimKeys({ kind, claimKey: 'queue:q1' })).toEqual(['queue:q1']);
      expect(busBodyClaimKeys({ kind, claimKey: '' })).toEqual([]);
      expect(busBodyClaimKeys({ kind })).toEqual([]);
    }
    for (const body of [
      { kind: 'work.status', jobId: 'j1', status: 'open' },
      { kind: 'note', text: 'hi' }, { kind: 'wake', target: 'x', reason: 'r' },
      { text: 'v1 body' }, 'just text', null, 42, [],
    ]) expect(busBodyClaimKeys(body)).toEqual([]);

    // The match verdict is claimKeysOverlap over the declared list: a repo:
    // query covers declared path: keys in that repo, malformed declared keys
    // never overlap, and a body declaring no key never matches.
    const post = { kind: 'work.post', claimKeys: ['repo:a/b', 'path:a/c:src/**'] };
    expect(busBodyClaimKeyMatch(post, 'repo:a/b')).toBe(true);
    expect(busBodyClaimKeyMatch(post, 'path:a/b:anything/**')).toBe(true);
    expect(busBodyClaimKeyMatch(post, 'path:a/c:src/x.ts')).toBe(true);
    expect(busBodyClaimKeyMatch(post, 'queue:q1')).toBe(false);
    expect(busBodyClaimKeyMatch(post, 'repo:a/c')).toBe(true); // declared path:a/c:src/** overlaps the repo claim
    expect(busBodyClaimKeyMatch({ kind: 'work.post', claimKeys: ['bogus'] }, 'repo:a/b')).toBe(false);
    expect(busBodyClaimKeyMatch({ kind: 'work.status', jobId: 'j1' }, 'repo:a/b')).toBe(false);
    expect(busBodyClaimKeyMatch('not a body', 'repo:a/b')).toBe(false);
  });
});

describe('claims', () => {
  it('validates claim fields and lease bounds', () => {
    expect(claimSchema.safeParse(claim('repo:a/b')).success).toBe(true);
    expect(claimSchema.safeParse({ ...claim('repo:a/b'), leaseMs: 0 }).success).toBe(false);
    expect(claimSchema.safeParse({ ...claim('repo:a/b'), leaseMs: 3_600_001 }).success).toBe(false);
    expect(claimSchema.safeParse({ ...claim('repo:a/b'), leaseMs: 3_600_000 }).success).toBe(true);
    expect(claimSchema.safeParse({ ...claim('repo:a/b'), token: 'short' }).success).toBe(false);
    expect(claimSchema.safeParse(claim('nonsense')).success).toBe(false);
  });
  it('reports the live overlapping holder without a token, and frees expired claims', () => {
    const held = [claim('repo:a/b', 2000, 'holder')];
    const holder = findClaimConflict(held, 'path:a/b:src/**', 1999);
    expect(holder).toEqual({ owner: 'holder', claimKey: 'repo:a/b', leaseUntil: 2000 });
    expect(holder).not.toHaveProperty('token');
    expect(findClaimConflict(held, 'path:a/b:src/**', 2000)).toBeUndefined();
    expect(findClaimConflict(held, 'queue:q', 1)).toBeUndefined();
  });
  it('lets only the live token holder mutate', () => {
    const c = claim('repo:a/b');
    expect(mayMutateClaim(c, TOKEN, 1999)).toBe(true);
    expect(mayMutateClaim(c, 'b'.repeat(64), 1999)).toBe(false);
    expect(mayMutateClaim(c, 'short', 1999)).toBe(false);
    expect(mayMutateClaim(c, TOKEN, 2000)).toBe(false);
  });
});

describe('body kinds and work feed', () => {
  const valid: Record<string, unknown>[] = [
    { kind: 'note', text: 'hi', refs: ['pr:1'] },
    { kind: 'note', text: 're: hi', inReplyTo: 'msg-1' },
    { kind: 'context', text: 'ctx', thread: 't1' },
    { kind: 'context', text: 'ctx', inReplyTo: 'msg-9' },
    { kind: 'work.post', jobId: 'j1', title: 'Fix', repo: 'a/b', claimKeys: ['repo:a/b'] },
    { kind: 'work.post', jobId: 'j2', title: 'Fix', repo: 'a/b', claimKeys: ['repo:a/b'],
      dispatch: { tier: 'work', scope: 'the scope', acceptance: 'the check' } },
    { kind: 'work.claim', op: 'acquire', claimKey: 'queue:q', owner: 'dot-main', leaseMs: 1000 },
    { kind: 'work.claim', op: 'renew', claimKey: 'queue:q', token: TOKEN, leaseMs: 1000 },
    { kind: 'work.status', jobId: 'j1', status: 'rescheduled' },
    { kind: 'work.result', jobId: 'j1', claimKey: 'queue:q', queueId: 'peer-work-' + 'a'.repeat(32),
      receiptId: 'pw-' + 'a'.repeat(32), outcome: 'admitted' },
    { kind: 'work.release', claimKey: 'queue:q', token: TOKEN, outcome: 'completed' },
    { kind: 'wake', target: 'dot-main', reason: 'new work' },
  ];
  it('covers every declared kind', () => {
    expect(new Set(valid.map((v) => v.kind))).toEqual(new Set(BODY_KINDS));
    for (const v of valid) expect(busBodySchema.parse(JSON.parse(JSON.stringify(v)))).toEqual(v);
  });
  it.each([
    { kind: 'note' },
    { kind: 'note', text: 'x', extra: 1 },
    { kind: 'note', text: 'x', inReplyTo: 'has space' },
    { kind: 'note', text: 'x', inReplyTo: 'x'.repeat(129) },
    { kind: 'note', text: 'x', inReplyTo: 42 },
    { kind: 'context', text: 'x', inReplyTo: 'line\nbreak' },
    { kind: 'work.status', jobId: 'j', status: 'paused' },
    { kind: 'work.claim', op: 'acquire', claimKey: 'queue:q', owner: 'o', leaseMs: 3_600_001 },
    { kind: 'work.claim', op: 'acquire', claimKey: 'queue:q', owner: 'o', leaseMs: 1, token: TOKEN },
    { kind: 'work.release', claimKey: 'queue:q', token: TOKEN, outcome: 'stolen' },
    { kind: 'work.post', jobId: 'j', title: 't', repo: 'nope', claimKeys: [] },
    { kind: 'work.post', jobId: 'j', title: 't', repo: 'a/b', claimKeys: [],
      dispatch: { tier: 'bogus', scope: 's', acceptance: 'a' } },
    { kind: 'work.post', jobId: 'j', title: 't', repo: 'a/b', claimKeys: [],
      dispatch: { tier: 'work', scope: 's' } },
    { kind: 'unknown', text: 'x' },
    { kind: 'work.post', jobId: 'j', title: 't', repo: 'a/b\n', claimKeys: [] },
    { kind: 'work.release', claimKey: 'queue:q', token: TOKEN + '\n', outcome: 'released' },
  ])('rejects %j', (body) => {
    expect(busBodySchema.safeParse(body).success).toBe(false);
  });
  it('validates work jobs', () => {
    const job = { id: 'j1', owner: 'dot-main', to: 'leaders', provider: 'devin', repo: 'a/b', title: 'Fix it',
      claimKeys: ['repo:a/b'], status: 'running', updatedAt: 5 };
    expect(workJobSchema.safeParse(job).success).toBe(true);
    expect(workJobSchema.safeParse({ ...job, status: 'paused' }).success).toBe(false);
    expect(workJobSchema.safeParse({ ...job, updatedAt: -1 }).success).toBe(false);
    expect(workJobSchema.safeParse({ ...job, to: 'two words' }).success).toBe(false);
    const { to: _to, ...withoutTo } = job;
    expect(workJobSchema.safeParse(withoutTo).success).toBe(false);
    // The job keeps the announcement's title and optional dispatch spec.
    const { title: _title, ...withoutTitle } = job;
    expect(workJobSchema.safeParse(withoutTitle).success).toBe(false);
    expect(workJobSchema.safeParse({ ...job, title: '' }).success).toBe(false);
    expect(workJobSchema.safeParse({ ...job,
      dispatch: { tier: 'frontier', scope: 's', acceptance: 'a' } }).success).toBe(true);
    expect(workJobSchema.safeParse({ ...job,
      dispatch: { tier: 'bogus', scope: 's', acceptance: 'a' } }).success).toBe(false);
    expect(workJobSchema.safeParse({ ...job,
      dispatch: { tier: 'work', scope: 's', acceptance: 'a', extra: 1 } }).success).toBe(false);
    // The announcement's P0..P3 band rides the job when present; anything
    // outside the enum is rejected like every other closed vocabulary.
    expect(workJobSchema.safeParse({ ...job, priority: 'P0' }).success).toBe(true);
    expect(workJobSchema.safeParse({ ...job, priority: 'P3' }).success).toBe(true);
    expect(workJobSchema.safeParse({ ...job, priority: 'P4' }).success).toBe(false);
    expect(workJobSchema.safeParse({ ...job, priority: 'high' }).success).toBe(false);
  });
});

describe('ashlr agents bus contract', () => {
  // The dispatcher loads the bus router on demand (help text and bus verbs);
  // pay that one-time module load here, not inside the first 5 s test.
  beforeAll(async () => { await import('../src/cli/agents-bus-unified.js'); }, 120_000);

  const run = async (args: string[]) => {
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsCli(args, (s) => out.push(s), (s) => err.push(s));
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  it('prints JSON with version and kinds', async () => {
    const r = await run(['bus', 'contract', '--json']);
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out);
    expect(j.schemaVersion).toBe(AGENT_BUS_V2_VERSION);
    expect(j).toEqual(JSON.parse(JSON.stringify(busV2ContractSummary())));
    expect(j.bodyKinds).toEqual([...BODY_KINDS]);
    expect(j.workTiers).toEqual(['fast', 'mid', 'work', 'frontier']);
  });
  it('lists registered adapters and refuses channels that have none', async () => {
    const listed = JSON.parse((await run(['bus', 'channels', 'list', '--json'])).out);
    expect(listed.channels.map((c: { id: string }) => c.id)).toEqual(['bus', 'slack', 'imessage', 'email', 'telegram', 'handoff']);
    expect(listed.channels.filter((c: { adapterRegistered: boolean }) => c.adapterRegistered).map((c: { id: string }) => c.id)).toEqual(['bus', 'handoff']);
    expect(JSON.parse((await run(['bus', 'channels', 'test', 'email', '--json'])).out)).toMatchObject({ dryRun: true, status: 'refused' });
    expect((await run(['bus', 'channels', 'test', 'unknown', '--json'])).code).toBe(2);
  });
  it('prints plain text and help, and rejects bad usage', async () => {
    expect((await run(['bus', 'contract'])).out).toContain(AGENT_BUS_V2_VERSION);
    expect((await run([])).code).toBe(0);
    expect((await run(['bus', 'nope'])).code).toBe(2);
    expect((await run(['bus', 'contract', '--json', '--json'])).code).toBe(2);
    expect(JSON.parse((await run(['x', '--json'])).err)).toEqual({ error: 'invalid-argument' });
  });
  it('routes profile output and failures through the CLI callbacks', async () => {
    const listed = await run(['list', '--json']);
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.out)).toEqual({ profiles: [] });
    expect(listed.err).toBe('');

    const invalid = await run(['show', '../outside', '--json']);
    expect(invalid.code).toBe(2);
    expect(invalid.out).toBe('');
    expect(JSON.parse(invalid.err)).toMatchObject({ ok: false });
  });
  it.each(['list', 'show', 'validate', 'versions'])('shows %s help before reading profile metadata', async (verb) => {
    for (const flag of ['--help', '-h']) {
      const result = await run([verb, flag]);
      expect(result.code).toBe(0);
      expect(result.out).toContain('phm agents list|show <id>');
      expect(result.err).toBe('');
    }
  });
  it.each([
    ['bus', '--help'],
    ['bus', '-h'],
    ['bus', 'contract', '--help'],
    ['bus', 'channels', 'list', '--help'],
    ['edges', '--help'],
    ['edges', '-h'],
    ['mesh', '--help'],
    ['mesh', 'status', '--help'],
    ['mesh', 'status', '-h'],
    ['chat', 'list', '--help'],
  ])('answers %j with usage and exit 0 (row %#)', async (...args) => {
    const result = await run(args);
    expect(result.code).toBe(0);
    // The contract/help texts name the agents surface (`ashlr agents …`,
    // `phm agents chat …`); chat's scoped help is covered in agent-chat.test.ts.
    expect(result.out).toContain('agents');
    expect(result.err).toBe('');
  });
});
