/**
 * The issue chooser config (.github/ISSUE_TEMPLATE/config.yml) is the only
 * thing steering a public "New issue" click: GitHub renders its contact links
 * and honors blank_issues_enabled, and a malformed file fails silently — the
 * chooser just loses its links. This suite pins the documented contract
 * (docs: issue #8581): blank issues off, every link absolute and on this
 * repository, and a security entry that routes reports to SECURITY.md instead
 * of a public issue. Reads repo files only; no network, no subprocesses.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const ROOT = new URL('..', import.meta.url).pathname;
const TEMPLATE_DIR = `${ROOT}.github/ISSUE_TEMPLATE`;

interface ContactLink { name?: unknown; url?: unknown; about?: unknown }
interface IssueTemplateConfig {
  blank_issues_enabled?: unknown;
  contact_links?: unknown;
}

const config = parse(readFileSync(`${TEMPLATE_DIR}/config.yml`, 'utf8')) as IssueTemplateConfig;
const links = (Array.isArray(config.contact_links) ? config.contact_links : []) as ContactLink[];

describe('issue template chooser config', () => {
  it('disables blank issues so every report picks a template or a contact link', () => {
    expect(config.blank_issues_enabled).toBe(false);
  });

  it('ships at least one well-formed contact link', () => {
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(typeof link.name, 'contact link name').toBe('string');
      expect((link.name as string).length).toBeGreaterThan(0);
      expect(typeof link.url, `${String(link.name)} url`).toBe('string');
      expect(typeof link.about, `${String(link.name)} about`).toBe('string');
      expect((link.about as string).length).toBeGreaterThan(0);
    }
  });

  it('keeps every contact link on an absolute github.com/ashlrai/phantom URL', () => {
    for (const link of links) {
      const url = link.url as string;
      expect(url, `${String(link.name)} must be an absolute URL`).toMatch(/^https:\/\//);
      expect(new URL(url).host, `${String(link.name)} must stay on github.com`).toBe('github.com');
      expect(url, `${String(link.name)} must point into this repository`).toContain('/ashlrai/phantom/');
      // Contact links never carry credentials or tokens.
      expect(url).not.toMatch(/token|secret|password|:[^/@\s]+@/i);
    }
  });

  it('routes vulnerability reports to SECURITY.md, not a public issue', () => {
    const security = links.find(link => /security|vulnerab/i.test(String(link.name)));
    expect(security, 'a security contact link must exist').toBeDefined();
    expect(String(security!.url)).toContain('/ashlrai/phantom/blob/master/SECURITY.md');
    expect(String(security!.about)).toMatch(/private/i);
  });

  it('points contributors at the starter-issue searches the labels already have', () => {
    const urls = links.map(link => String(link.url));
    expect(urls.some(url => url.includes('label%3A%22good%20first%20issue%22') || url.includes('label%3A%22good+first+issue%22'))).toBe(true);
  });

  it('leaves the directory templates the chooser offers in place', () => {
    for (const name of ['bug_report.md', 'feature_request.md', 'good_first_issue.md', 'feedback.yml']) {
      expect(existsSync(`${TEMPLATE_DIR}/${name}`), `${name} must exist for the chooser`).toBe(true);
    }
  });

  it('routes bug reports to private security reporting and asks for redacted evidence', () => {
    const bugReport = readFileSync(`${TEMPLATE_DIR}/bug_report.md`, 'utf8');
    expect(bugReport).toContain('Report vulnerabilities privately');
    expect(bugReport).toContain('https://github.com/ashlrai/phantom/blob/master/SECURITY.md');
    expect(bugReport).toContain('short redacted excerpt');
    expect(bugReport).toContain('`phm fleet status`');
    expect(bugReport).not.toContain('`phm enroll list`');
    expect(bugReport).toContain('install.sh');
    expect(bugReport).toContain('install.ps1');
    expect(bugReport).toContain('npm install -g @ashlr/phantom');
    expect(bugReport).toContain('source');
  });

  it('routes vulnerabilities to SECURITY.md across every issue template', () => {
    for (const name of ['bug_report.md', 'feature_request.md', 'good_first_issue.md', 'feedback.yml']) {
      const text = readFileSync(`${TEMPLATE_DIR}/${name}`, 'utf8');
      expect(text, name).toContain('https://github.com/ashlrai/phantom/blob/master/SECURITY.md');
    }
  });

  it('ships a valid feedback issue form YAML', () => {
    const feedback = parse(readFileSync(`${TEMPLATE_DIR}/feedback.yml`, 'utf8')) as {
      name?: unknown;
      description?: unknown;
      labels?: unknown;
      body?: Array<{ type?: unknown; id?: unknown; attributes?: { description?: unknown } }>;
    };
    expect(typeof feedback.name).toBe('string');
    expect(typeof feedback.description).toBe('string');
    expect(Array.isArray(feedback.labels)).toBe(true);
    expect(feedback.labels).toContain('needs-triage');
    expect(Array.isArray(feedback.body)).toBe(true);
    expect(feedback.body!.some(item => item.type === 'textarea' && item.id === 'feedback')).toBe(true);
    const versionField = feedback.body!.find(item => item.id === 'version');
    expect(String(versionField?.attributes?.description ?? '')).toContain('npm run dev -- --version');
  });

  it('applies needs-triage across bug, feature and feedback templates while leaving good_first_issue unlabelled', () => {
    const parseFrontmatter = (name: string): { labels?: unknown } => {
      const text = readFileSync(`${TEMPLATE_DIR}/${name}`, 'utf8');
      const fm = text.match(/^---\n([\s\S]*?)\n---\n/);
      expect(fm, `${name} frontmatter`).toBeTruthy();
      return parse(fm![1]!) as { labels?: unknown };
    };
    expect(String(parseFrontmatter('bug_report.md').labels ?? '')).toContain('needs-triage');
    expect(String(parseFrontmatter('feature_request.md').labels ?? '')).toContain('needs-triage');
    expect(String(parseFrontmatter('good_first_issue.md').labels ?? '').trim()).toBe('');
  });

  it('keeps the pull request template aligned with the contributor dev loop', () => {
    const prTemplate = readFileSync(`${ROOT}.github/PULL_REQUEST_TEMPLATE.md`, 'utf8');
    expect(prTemplate).toContain('CONTRIBUTING.md');
    expect(prTemplate).toContain('docs/CONTRIBUTE-WITH-AN-AGENT.md');
    expect(prTemplate).toContain('node scripts/verify-changed.mjs');
    expect(prTemplate).toContain('npm run test:ci');
    expect(prTemplate).toContain('`npm run test:web` if `src/web-ui/` or `desktop/` changed');
    expect(prTemplate).toContain('npm run check:docs');
    expect(prTemplate).toContain('npm run test:ci -- test/doc-facts.test.ts');
    expect(prTemplate).toContain('node scripts/generate-docs-llms.mjs --check');
    expect(prTemplate).toContain('npm run dev -- verify-safety');
  });

  it('ships valid frontmatter on markdown issue templates and resolvable template/agent links', () => {
    const slugify = (heading: string): string =>
      heading
        .toLowerCase()
        .trim()
        .replace(/[`*_~]/g, '')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/[^\p{L}\p{N}\s-]/gu, '')
        .replace(/\s+/g, '-');

    const headingsIn = (absPath: string): Set<string> => {
      const slugs = new Set<string>();
      for (const match of readFileSync(absPath, 'utf8').matchAll(/^#{1,6}\s+(.+)$/gm)) {
        slugs.add(slugify(match[1]!));
      }
      return slugs;
    };

    for (const name of ['bug_report.md', 'feature_request.md', 'good_first_issue.md']) {
      const text = readFileSync(`${TEMPLATE_DIR}/${name}`, 'utf8');
      const fm = text.match(/^---\n([\s\S]*?)\n---\n/);
      expect(fm, `${name} must start with YAML frontmatter`).toBeTruthy();
      const meta = parse(fm![1]!) as { name?: unknown; about?: unknown };
      expect(typeof meta.name === 'string' && meta.name.length > 0, `${name} frontmatter name`).toBe(true);
      expect(typeof meta.about === 'string' && meta.about.length > 0, `${name} frontmatter about`).toBe(true);
    }

    const blobPrefix = 'https://github.com/ashlrai/phantom/blob/master/';
    for (const rel of [
      '.github/PULL_REQUEST_TEMPLATE.md',
      '.github/ISSUE_TEMPLATE/bug_report.md',
      '.github/ISSUE_TEMPLATE/feature_request.md',
      '.github/ISSUE_TEMPLATE/good_first_issue.md',
      '.github/ISSUE_TEMPLATE/feedback.yml',
    ]) {
      const text = readFileSync(resolve(ROOT, rel), 'utf8');
      for (const match of text.matchAll(/https:\/\/github\.com\/ashlrai\/phantom\/blob\/master\/([^\s)>]+)/g)) {
        const [targetRel, anchor] = match[1]!.replace(/[.,;:]+$/, '').split('#');
        const absTarget = resolve(ROOT, targetRel!);
        expect(existsSync(absTarget), `${rel}: missing target ${blobPrefix}${match[1]}`).toBe(true);
        if (anchor && absTarget.endsWith('.md')) {
          expect(headingsIn(absTarget).has(anchor), `${rel}: missing anchor #${anchor} in ${targetRel}`).toBe(true);
        }
      }
    }

    for (const rel of [
      'CLAUDE.md',
      'GEMINI.md',
      '.github/copilot-instructions.md',
      '.cursor/rules/agents.mdc',
    ]) {
      const absFile = resolve(ROOT, rel);
      const text = readFileSync(absFile, 'utf8');
      for (const match of text.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)) {
        const href = match[1]!;
        if (/^[a-z][a-z\d+.-]*:/i.test(href) || href.startsWith('#')) continue;
        const [targetRel] = href.split('#');
        const absTarget = resolve(dirname(absFile), targetRel!);
        expect(existsSync(absTarget), `${rel}: broken relative link ${href}`).toBe(true);
      }
    }
  });
});
