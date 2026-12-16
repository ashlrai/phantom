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
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE_DIR = resolve(ROOT, '.github/ISSUE_TEMPLATE');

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
      expect(existsSync(resolve(TEMPLATE_DIR, name)), `${name} must exist for the chooser`).toBe(true);
    }
  });
});

interface MarkdownIssueTemplate {
  name?: unknown;
  about?: unknown;
}

interface FeedbackFormTemplate {
  name?: unknown;
  description?: unknown;
  labels?: unknown;
  body?: Array<{ type?: unknown; attributes?: { value?: unknown; label?: unknown }; validations?: { required?: unknown } }>;
}

function parseFrontmatter(content: string): MarkdownIssueTemplate {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  expect(match, 'markdown issue template must begin with YAML frontmatter').not.toBeNull();
  return parse(match![1]!) as MarkdownIssueTemplate;
}

describe('issue templates', () => {
  it.each(['bug_report.md', 'feature_request.md', 'good_first_issue.md'])(
    '%s has valid frontmatter and keeps security reports out of public issues',
    (name) => {
      const content = readFileSync(resolve(TEMPLATE_DIR, name), 'utf8');
      const frontmatter = parseFrontmatter(content);
      expect(typeof frontmatter.name, `${name} name`).toBe('string');
      expect((frontmatter.name as string).trim().length, `${name} non-empty name`).toBeGreaterThan(0);
      expect(typeof frontmatter.about, `${name} about`).toBe('string');
      expect((frontmatter.about as string).trim().length, `${name} non-empty about`).toBeGreaterThan(0);
      expect(content, `${name} must remind reporters to keep secrets out`).toMatch(/secret/i);
      expect(content, `${name} must route security vulnerabilities to SECURITY.md`).toContain('SECURITY.md');
    },
  );

  it('feedback.yml parses as a valid GitHub issue form with SECURITY.md guidance', () => {
    const form = parse(readFileSync(resolve(TEMPLATE_DIR, 'feedback.yml'), 'utf8')) as FeedbackFormTemplate;
    expect(typeof form.name).toBe('string');
    expect(typeof form.description).toBe('string');
    expect(Array.isArray(form.labels)).toBe(true);
    expect(Array.isArray(form.body)).toBe(true);
    expect(form.body!.some((item) => item.validations?.required === true)).toBe(true);
    expect(
      form.body!.some((item) => typeof item.attributes?.value === 'string' && item.attributes.value.includes('SECURITY.md')),
      'feedback.yml must point security reports at SECURITY.md',
    ).toBe(true);
  });
});

describe('pull request template', () => {
  const prTemplatePath = resolve(ROOT, '.github/PULL_REQUEST_TEMPLATE.md');
  const prTemplate = readFileSync(prTemplatePath, 'utf8');
  const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };

  it('references existing npm scripts and repository helper scripts', () => {
    const npmScripts = [...prTemplate.matchAll(/npm run ([a-z0-9:_-]+)/g)].map((m) => m[1]!);
    expect(npmScripts.length).toBeGreaterThan(0);
    for (const script of npmScripts) {
      expect(Object.hasOwn(pkg.scripts, script), `npm run ${script} must exist in package.json`).toBe(true);
    }
    const scriptFiles = [...prTemplate.matchAll(/node (scripts\/[a-z0-9._/-]+\.m?js)/g)].map((m) => m[1]!);
    expect(scriptFiles.length).toBeGreaterThan(0);
    for (const rel of scriptFiles) {
      expect(existsSync(resolve(ROOT, rel)), `${rel} must exist`).toBe(true);
    }
  });

  it('keeps every GitHub blob link pointed at an existing file in this repository', () => {
    const blobLinks = [...prTemplate.matchAll(/https:\/\/github\.com\/ashlrai\/phantom\/blob\/master\/([^\s)#>]+)/g)]
      .map((m) => m[1]!);
    expect(blobLinks.length).toBeGreaterThan(0);
    for (const rel of blobLinks) {
      expect(existsSync(resolve(ROOT, rel)), `linked file ${rel} must exist`).toBe(true);
    }
  });

  it('covers web + desktop tests, source-runnable safety check, secrets hygiene and optional agent attribution', () => {
    expect(prTemplate).toContain('`npm run test:web` if `src/web-ui/` or `desktop/` changed');
    expect(prTemplate).toContain('`npm run dev -- verify-safety`');
    expect(prTemplate).toContain('No secret values');
    expect(prTemplate).toContain('Agent used:');
  });
});
