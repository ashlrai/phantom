import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { buildProposalMarkdown } from '../src/cli/inbox.js';
import { compareLedgers, readLedgerBaseline } from '../src/cli/resource-ledger-diff.js';
import { classifyRepos } from '../src/cli/status.js';
import type { AshlrIndex, Proposal } from '../src/core/types.js';

const ROOT = resolve(import.meta.dirname, '..');
const CLI_DIR = join(ROOT, 'src', 'cli');
const CODEOWNERS_CLI_EXEMPTIONS = new Set(['src/cli/authority.ts']);

function listCliSources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) listCliSources(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.d\.ts$|\.test\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

const ESCAPE_CANDIDATE_RE = /\bany\b|\bas\s+unknown\b|@ts-(?:ignore|expect-error|nocheck)\b/;

function collectCliTypeEscapes(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  if (!ESCAPE_CANDIDATE_RE.test(text)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const rel = relative(ROOT, file).split('\\').join('/');
  const hits: string[] = [];

  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text);
  for (let tok = scanner.scan(); tok !== ts.SyntaxKind.EndOfFileToken; tok = scanner.scan()) {
    if (tok === ts.SyntaxKind.SingleLineCommentTrivia || tok === ts.SyntaxKind.MultiLineCommentTrivia) {
      const directives = scanner.getTokenText().match(/@ts-(?:ignore|expect-error|nocheck)\b/g);
      if (directives) {
        const { line } = source.getLineAndCharacterOfPosition(scanner.getTokenPos());
        hits.push(`${rel}:${line + 1}: ${directives.join(', ')}`);
      }
    }
  }

  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      hits.push(`${rel}:${line + 1}: explicit any`);
    } else if (ts.isAsExpression(node)) {
      const expr = ts.isParenthesizedExpression(node.expression) ? node.expression.expression : node.expression;
      if (ts.isAsExpression(expr) && expr.type.kind === ts.SyntaxKind.UnknownKeyword) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        hits.push(`${rel}:${line + 1}: as unknown as ${node.type.getText(source)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  return hits;
}

describe('src/cli typing contract', () => {
  it('non-CODEOWNERS CLI sources contain no explicit any, double casts, or @ts-* suppressions', { timeout: 15_000 }, () => {
    const files = listCliSources(CLI_DIR).filter((file) => {
      const rel = relative(ROOT, file).split('\\').join('/');
      return !CODEOWNERS_CLI_EXEMPTIONS.has(rel);
    });
    expect(files.length).toBeGreaterThan(50);
    const escapes = files.flatMap(collectCliTypeEscapes);
    expect(escapes).toEqual([]);
  });

  it('src/cli/index.ts lazyCmd loaders avoid erased `as Cmd` casts outside the H6-pinned cmdAudit check', () => {
    const src = readFileSync(join(CLI_DIR, 'index.ts'), 'utf8');
    const matches = [...src.matchAll(/m\.(\w+)\s+as\s+Cmd\b/g)].map((m) => m[1]);
    expect(matches).toEqual(['cmdAudit']);
  });
});

describe('typed CLI boundary helpers', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it('classifyRepos narrows repo items to carry git status directly', () => {
    const now = new Date().toISOString();
    const index: AshlrIndex = {
      version: 1,
      generatedAt: now,
      root: '/tmp/repos',
      items: [
        {
          id: 'dirty-repo',
          name: 'dirty-repo',
          path: '/tmp/repos/dirty',
          kind: 'repo',
          category: 'tools',
          description: null,
          org: null,
          remote: null,
          language: 'TypeScript',
          lastModified: now,
          active: true,
          git: { branch: 'main', dirty: 2, ahead: 0, behind: 0, lastCommit: now },
        },
        {
          id: 'plain-dir',
          name: 'plain-dir',
          path: '/tmp/repos/plain',
          kind: 'doc-folder',
          category: 'tools',
          description: null,
          org: null,
          remote: null,
          language: null,
          lastModified: now,
          active: true,
        },
      ],
    };
    const buckets = classifyRepos(index, 30);
    expect(buckets.dirty).toHaveLength(1);
    expect(buckets.dirty[0]!.git.branch).toBe('main');
    expect(buckets.dirty[0]!.git.dirty).toBe(2);
  });

  it('buildProposalMarkdown renders typed engineModel and engineTier metadata', () => {
    const proposal: Proposal = {
      id: 'prop-1',
      kind: 'patch',
      status: 'pending',
      origin: 'agent',
      title: 'Typed CLI dispatch',
      summary: 'Replace erased casts with generic loaders.',
      repo: '/tmp/repo',
      engineModel: 'gpt-5',
      engineTier: 'frontier',
      createdAt: '2026-12-15T00:00:00Z',
    };
    const md = buildProposalMarkdown(proposal);
    expect(md).toContain('| **Engine** | gpt-5 |');
    expect(md).toContain('| **Tier** | frontier |');
  });

  it('readLedgerBaseline validates strict source/window types and feeds compareLedgers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-typing-ledger-'));
    tempDirs.push(dir);
    const validPath = join(dir, 'baseline.json');
    const invalidPath = join(dir, 'invalid-source.json');
    const baselinePayload = {
      v: 1,
      generatedAt: '2026-12-15T10:00:00Z',
      sources: { status: 'healthy', apiSpend: 'healthy', jobs: 'healthy' },
      asOf: '2026-12-15T10:00:00Z',
      apiSpend: null,
      jobsMalformedRows: 0,
      lanes: [
        {
          lane: 'agy',
          window: 'weekly',
          usedPct: 20,
          creditsRemaining: null,
          running: 1,
          target: 3,
          held: false,
          resetAt: '2026-12-20T00:00:00Z',
          source: 'native',
        },
      ],
    };
    writeFileSync(validPath, JSON.stringify(baselinePayload), 'utf8');
    writeFileSync(
      invalidPath,
      JSON.stringify({ ...baselinePayload, sources: { status: ['healthy'], apiSpend: 'healthy', jobs: 'healthy' } }),
      'utf8',
    );

    const parsed = await readLedgerBaseline(validPath);
    expect(parsed.lanes[0]!.lane).toBe('agy');
    const diff = compareLedgers(
      parsed,
      {
        ...parsed,
        generatedAt: '2026-12-15T10:05:00Z',
        asOf: '2026-12-15T10:05:00Z',
        lanes: [{ ...parsed.lanes[0]!, usedPct: 35 }],
      },
      Date.parse('2026-12-15T10:05:00Z'),
    );
    expect(diff.lanes[0]!.usagePointDelta).toBe(15);
    await expect(readLedgerBaseline(invalidPath)).rejects.toThrow('baseline schema');
  });
});
