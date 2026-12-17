import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkDocumentation, inspectMarkdown, OPERATOR_DOCUMENTATION } from '../scripts/check-documentation.mjs';

const roots: string[] = [];
function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'ashlr-docs-'));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('operator documentation navigation', () => {
  const swarmResearch = 'docs/research/agent-swarms-rsi.md';

  it('keeps the node scale path and its references navigable', () => {
    const index = readFileSync(join(process.cwd(), 'docs/README.md'), 'utf8');
    expect(index).toContain('docs/architecture/scale-path.md');
    expect(checkDocumentation({ root: process.cwd(), entrypoints: ['docs/architecture/scale-path.md'] }))
      .toMatchObject({ ok: true, errors: [], externalRequests: 0 });
  });

  it('resolves the swarm research implementation references in the source checkout', () => {
    const result = checkDocumentation({ root: process.cwd(), entrypoints: [swarmResearch] });
    expect(result).toMatchObject({ ok: true, errors: [], externalRequests: 0 });
    expect(result.localLinks).toBeGreaterThan(0);
    expect(result.externalLinks).toBeGreaterThan(0);
  });

  it('detects a stale implementation reference in the swarm research report', () => {
    const source = readFileSync(join(process.cwd(), swarmResearch), 'utf8');
    const target = '../../src/core/swarm/planner.ts';
    expect(source).toContain(target);
    const files: Record<string, string> = { [swarmResearch]: source };
    for (const href of inspectMarkdown(source).links as string[]) {
      if (href.startsWith('../../src/')) files[join(dirname(swarmResearch), href)] = '// implementation fixture\n';
    }
    const root = fixture(files);
    expect(checkDocumentation({ root, entrypoints: [swarmResearch] }).ok).toBe(true);
    writeFileSync(join(root, swarmResearch), source.replace(target, '../../src/core/swarm/missing.ts'));
    const result = checkDocumentation({ root, entrypoints: [swarmResearch] });
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: swarmResearch, href: '../../src/core/swarm/missing.ts' }),
    ]));
  });

  it('checks reference links, nested links, duplicate heading anchors and explicit anchors', () => {
    const root = fixture({
      'README.md': '[Install][guide]\n\n[guide]: docs/guide.md#hello-world-1\n\n- [Named](docs/guide.md#named)\n\n![Image](docs/icon.svg)',
      'docs/guide.md': '# Hello **world**\n\n## Hello `world`\n\n<a id="named"></a>\n',
      'docs/icon.svg': '<svg/>',
    });
    expect(checkDocumentation({ root, entrypoints: ['README.md'] })).toMatchObject({
      ok: true, localLinks: 3, errors: [], externalRequests: 0,
    });
  });

  it('excludes fenced examples and decodes encoded paths and fragments', () => {
    const root = fixture({ 'README.md': '```md\n[not real](missing.md)\n```\n\n[Guide](docs/A%20B.md#caf%C3%A9--tea)',
      'docs/A B.md': '# Café &amp; tea' });
    expect(checkDocumentation({ root, entrypoints: ['README.md'] }).ok).toBe(true);
    expect(inspectMarkdown('# Hello\n\n# Hello-1\n\n# Hello').anchors)
      .toEqual(new Set(['hello', 'hello-1', 'hello-2']));
  });

  it('reports missing files and missing heading fragments independently', () => {
    const root = fixture({ 'README.md': '[Missing](gone.md) [Anchor](guide.md#missing)', 'guide.md': '# Present' });
    const result = checkDocumentation({ root, entrypoints: ['README.md'] });
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(2);
    expect(result.errors[1]).toMatchObject({ href: 'guide.md#missing', reason: expect.stringContaining('#missing') });
  });

  it.each(['ashlr-hub', 'phantom'])('checks %s source links locally only in source mode and never fetches URLs', (repository) => {
    const root = fixture({ 'README.md': `[Source](https://github.com/ashlrai/${repository}/blob/master/docs/source.md#overview) [Web](https://example.invalid/path) [Other repo](https://github.com/ashlrai/phantom-extra/blob/master/missing.md)` });
    expect(checkDocumentation({ root, entrypoints: ['README.md'] }).ok).toBe(false);
    expect(checkDocumentation({ root, mode: 'package', entrypoints: ['README.md'] })).toMatchObject({
      ok: true, sourceLinks: 1, externalLinks: 2, externalRequests: 0,
    });
    mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, 'docs/source.md'), '# Overview');
    expect(checkDocumentation({ root, entrypoints: ['README.md'] })).toMatchObject({ ok: true, sourceLinks: 1, externalRequests: 0 });
    writeFileSync(join(root, 'docs/source.md'), '# Changed heading');
    expect(checkDocumentation({ root, entrypoints: ['README.md'] }).errors[0].reason).toContain('#overview');
  });

  it('still rejects missing relative targets in package mode', () => {
    const root = fixture({ 'README.md': '[Unbundled](docs/source.md)' });
    expect(checkDocumentation({ root, mode: 'package', entrypoints: ['README.md'] }).ok).toBe(false);
  });

  it('checks the Fleet API source references in a checkout, while allowing them in the package', () => {
    const root = fixture({ 'docs/FLEET-API.md': '[Source](../src/core/fleet.ts)' });
    const entrypoints = ['docs/FLEET-API.md'];
    expect(checkDocumentation({ root, entrypoints }).ok).toBe(false);
    expect(checkDocumentation({ root, mode: 'package', entrypoints }).ok).toBe(true);
    mkdirSync(join(root, 'src/core'), { recursive: true });
    writeFileSync(join(root, 'src/core/fleet.ts'), '// source\n');
    expect(checkDocumentation({ root, entrypoints }).ok).toBe(true);
    writeFileSync(join(root, 'docs/FLEET-API.md'), '[Escape](../src/../../outside.ts)');
    expect(checkDocumentation({ root, mode: 'package', entrypoints }).ok).toBe(false);
  });

  it.each(['<a href=missing.md>Broken</a>', '<A HREF="missing.md">Broken</A>',
    '<img src="missing.png">', '<a title="quoted > text" href=missing.md>Broken</a>'])(
    'does not silently omit raw HTML file navigation: %s', (html) => {
      const root = fixture({ 'README.md': html });
      const result = checkDocumentation({ root, mode: 'package', entrypoints: ['README.md'] });
      expect(result.ok).toBe(false);
      expect(result.errors).toHaveLength(1);
      expect(result.localLinks).toBe(1);
    },
  );

  it('accepts exact HTML anchors and quoted/unquoted attributes without treating data attributes or comments as anchors', () => {
    const root = fixture({
      'README.md': '[One](guide.md#explicit) [Two](guide.md#legacy) [Three](guide.md#numeric)',
      'guide.md': '<DIV ID=explicit></DIV>\n\n<A NAME="legacy"></A>\n\n<a id="num&#101;ric"></a>\n\n<!-- <a id="comment" href="missing.md"> -->\n\n<div data-id="data" title=\'id="title"\'></div>',
    });
    expect(checkDocumentation({ root, entrypoints: ['README.md', 'guide.md'] }).ok).toBe(true);
    const inspected = inspectMarkdown(readFileSync(join(root, 'guide.md'), 'utf8'));
    expect(inspected.anchors).toEqual(new Set(['explicit', 'legacy', 'numeric']));
    expect(inspected.links).toEqual([]);
    expect(inspected.errors).toEqual([]);
  });

  it('keeps comments inside quoted attributes as literal values', () => {
    expect(inspectMarkdown('<a href="<!--missing.md-->">Broken</a>').links).toEqual(['<!--missing.md-->']);
  });

  it.each(['<a id="first" id="second"></a>', '<a href="guide&copy;.md">Unsupported entity</a>'])(
    'refuses ambiguous unsupported HTML rather than claiming a valid check: %s', (html) => {
      const root = fixture({ 'README.md': html });
      const result = checkDocumentation({ root, entrypoints: ['README.md'] });
      expect(result.ok).toBe(false);
      expect(result.errors[0].href).toBeNull();
      expect(result.errors[0].reason).toMatch(/duplicate|unsupported/);
    },
  );

  it('refuses links outside the requested root, including symlink targets', () => {
    const root = fixture({ 'README.md': '[Traversal](../private.md) [Symlink](linked/private.md)' });
    const outside = fixture({ 'private.md': '# Private' });
    // A directory junction also exercises the boundary on Windows without symlink privileges.
    symlinkSync(outside, join(root, 'linked'), 'junction');
    const result = checkDocumentation({ root, entrypoints: ['README.md'] });
    expect(result.errors).toHaveLength(2);
    expect(result.errors[0].reason).toContain('escapes');
    expect(result.errors[1].reason).toContain('outside');
  });

  it('requires every operator entrypoint in the curated npm file list', () => {
    const manifest = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as { files: string[] };
    for (const path of OPERATOR_DOCUMENTATION as string[]) {
      if (path !== 'README.md') expect(manifest.files).toContain(path);
    }
    expect(manifest.files).not.toContain('docs');
    expect(manifest.files).not.toContain('src');
    expect(OPERATOR_DOCUMENTATION).toEqual(expect.arrayContaining([
      'docs/PHANTOM-BRAND.md', 'docs/VERSE.md', 'docs/AUTONOMY-SETUP.md', 'docs/RESIDENT-RUNTIME.md', 'docs/DEVIN.md',
      'docs/RESOURCE-POOL-COMMISSIONING-CHECK.md',
      'docs/LEADER-NETWORK.md', 'docs/DISK-MAINT.md',
    ]));
  });

  function packagedDocumentation(): string {
    const source = process.cwd();
    const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')) as { files: string[] };
    // Simulate only the actual declared Markdown/schema payload, without npm
    // lifecycle scripts, a build, or copying source-only development references.
    const files: Record<string, string> = { 'README.md': readFileSync(join(source, 'README.md'), 'utf8'),
      LICENSE: readFileSync(join(source, 'LICENSE'), 'utf8') };
    for (const path of manifest.files.filter(path => path.endsWith('.md'))) {
      files[path] = readFileSync(join(source, path), 'utf8');
    }
    const root = fixture(files);
    expect(manifest.files).toContain('schema');
    cpSync(join(source, 'schema'), join(root, 'schema'), { recursive: true });
    return root;
  }

  it('keeps operator navigation complete in the exact curated package documentation payload', () => {
    const root = packagedDocumentation();
    const result = checkDocumentation({ root, mode: 'package' });
    expect(result).toMatchObject({ ok: true, errors: [], externalRequests: 0 });
    expect(result.sourceLinks).toBeGreaterThan(0);
    for (const excluded of ['src', 'artifacts', 'desktop', 'docs/VERSE-CONTRACT-V1.md', 'docs/HUB-REFERENCE.md', 'docs/BRIDGE-WORKTREES.md']) {
      expect(existsSync(join(root, excluded))).toBe(false);
    }
  });

  it.each(['BOTS.md', 'PR-CONFLICT-RESOLVER.md', 'SUBAGENTS.md', 'fleet-health.md', 'VERIFY-CHANGE.md', 'ROUTING.md'])(
    'links the source-only %s guide from the packaged documentation index', (guide) => {
      const root = packagedDocumentation();
      const index = readFileSync(join(root, 'docs/README.md'), 'utf8');
      expect(index).toContain(`https://github.com/ashlrai/phantom/blob/master/docs/${guide}`);
      expect(checkDocumentation({ root, mode: 'package', entrypoints: ['docs/README.md'] }).errors).toEqual([]);
    },
  );

  it('links the bundled model inventory guide from the packaged documentation index', () => {
    const root = packagedDocumentation();
    const index = readFileSync(join(root, 'docs/README.md'), 'utf8');
    const entrypoints = ['docs/README.md', 'docs/MODEL-INVENTORY.md'];
    expect(index).toContain('[Local model inventory](MODEL-INVENTORY.md)');
    expect(checkDocumentation({ root, mode: 'package', entrypoints })).toMatchObject({
      ok: true, errors: [], externalRequests: 0,
    });
    expect(checkDocumentation({ root: process.cwd(), entrypoints }).errors).toEqual([]);
    rmSync(join(root, 'docs/MODEL-INVENTORY.md'));
    expect(checkDocumentation({ root, mode: 'package', entrypoints: ['docs/README.md'] }).errors).toEqual([
      expect.objectContaining({ file: 'docs/README.md', href: 'MODEL-INVENTORY.md' }),
    ]);
  });

  it('links the source-only Phantom Bots guide from packaged Devin documentation', () => {
    const root = packagedDocumentation();
    const devin = readFileSync(join(root, 'docs/DEVIN.md'), 'utf8');
    expect(devin).toContain('https://github.com/ashlrai/phantom/blob/master/docs/BOTS.md');
    expect(checkDocumentation({ root, mode: 'package', entrypoints: ['docs/DEVIN.md'] }).errors).toEqual([]);
  });

  it('links the source-only desktop install guide from packaged runtime documentation', () => {
    const root = packagedDocumentation();
    const runtime = readFileSync(join(root, 'docs/RESIDENT-RUNTIME.md'), 'utf8');
    expect(runtime).toContain('https://github.com/ashlrai/phantom/blob/master/desktop/README.md#upgrade-an-existing-managed-install');
    expect(checkDocumentation({ root, mode: 'package', entrypoints: ['docs/RESIDENT-RUNTIME.md'] }).errors).toEqual([]);
    expect(checkDocumentation({ root: process.cwd(), entrypoints: ['docs/RESIDENT-RUNTIME.md'] }).errors).toEqual([]);
  });

  it('keeps the source-only vision reachable from packaged guides without a missing package-relative target', () => {
    const source = process.cwd();
    const root = packagedDocumentation();
    const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')) as { files: string[] };
    const visionLinks = manifest.files.filter(file => file.endsWith('.md')).flatMap(file => {
      const { links } = inspectMarkdown(readFileSync(join(source, file), 'utf8')) as { links: string[] };
      return links.filter(href => /(?:^|\/)VISION\.md(?:#|$)/.test(href));
    });
    expect(visionLinks.length).toBeGreaterThan(0);
    expect(existsSync(join(root, 'docs/VISION.md'))).toBe(false);
    // Use the real navigation targets: package mode must retain source URLs,
    // while checkout mode must validate that the page and its anchors exist.
    writeFileSync(join(root, 'README.md'), visionLinks.map(href => `[Vision](${href})`).join('\n'));
    expect(checkDocumentation({ root, mode: 'package', entrypoints: ['README.md'] }))
      .toMatchObject({ ok: true, errors: [], externalRequests: 0 });
    expect(checkDocumentation({ root, entrypoints: ['README.md'] }).ok).toBe(false);
    // The preserved historical notice links the current agent constitution.
    cpSync(join(source, 'AGENTS.md'), join(root, 'AGENTS.md'));
    cpSync(join(source, 'docs/VISION.md'), join(root, 'docs/VISION.md'));
    expect(checkDocumentation({ root, entrypoints: ['README.md', 'docs/VISION.md'] }))
      .toMatchObject({ ok: true, errors: [], externalRequests: 0 });
    const staleAnchor = `${visionLinks[0]!.split('#')[0]}#missing-vision-heading`;
    writeFileSync(join(root, 'README.md'), `[Vision](${staleAnchor})`);
    expect(checkDocumentation({ root, entrypoints: ['README.md'] }).errors)
      .toEqual([expect.objectContaining({ href: staleAnchor })]);
  });

  it.each(['RESIDENT-RUNTIME', 'DEVIN'])('refuses an omitted %s operator guide in the package', (guide) => {
    const root = packagedDocumentation();
    rmSync(join(root, 'docs', `${guide}.md`));
    const result = checkDocumentation({ root, mode: 'package' });
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: 'docs/AUTONOMY-SETUP.md', href: expect.stringContaining(`${guide}.md`) }),
    ]));
  });

  it('refuses an omitted commissioning guide as both an entrypoint and linked navigation', () => {
    const root = packagedDocumentation();
    rmSync(join(root, 'docs/RESOURCE-POOL-COMMISSIONING-CHECK.md'));
    const result = checkDocumentation({ root, mode: 'package' });
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: 'docs/RESOURCE-POOL-COMMISSIONING-CHECK.md', href: null }),
      expect.objectContaining({ file: 'docs/RESOURCE-POOLS.md', href: 'RESOURCE-POOL-COMMISSIONING-CHECK.md' }),
    ]));
  });

  it('exempts only the frozen 3.3.0 CHANGELOG link to the removed activation guide', () => {
    const frozen = '[guide](docs/RUNTIME-FLEET-ACTIVATION.md)\n';
    const changelog = fixture({ 'CHANGELOG.md': frozen });
    expect(checkDocumentation({ root: changelog, entrypoints: ['CHANGELOG.md'] }).errors).toEqual([]);

    const other = fixture({ 'CHANGELOG.md': '[guide](docs/MISSING.md)\n', 'NOTES.md': frozen });
    const result = checkDocumentation({ root: other, entrypoints: ['CHANGELOG.md', 'NOTES.md'] });
    expect(result.errors).toEqual([
      expect.objectContaining({ file: 'CHANGELOG.md', href: 'docs/MISSING.md' }),
      expect.objectContaining({ file: 'NOTES.md', href: 'docs/RUNTIME-FLEET-ACTIVATION.md' }),
    ]);
  });

  it('keeps checked source entrypoints and their heading targets navigable', () => {
    const result = checkDocumentation({ root: process.cwd() });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.externalRequests).toBe(0);
  });

  it('keeps examples/quickstart.md and ARCHITECTURE.md links navigable in the checkout', () => {
    const result = checkDocumentation({ root: process.cwd(), entrypoints: ['examples/quickstart.md', 'ARCHITECTURE.md'] });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.externalRequests).toBe(0);
  });

  it('walks table cells, nested lists, formatted headings and large documents linearly', () => {
    const tableAndLists = [
      '# Section with **bold** and `code`',
      '',
      '| [Header Link](a.md) | Notes |',
      '| --- | --- |',
      '| [Cell Link](b.md) | ![Icon](c.svg) |',
      '',
      '- Outer [One](d.md)',
      '  - Nested [Two](e.md) and <a id="inline-anchor"></a>',
    ].join('\n');
    const parsed = inspectMarkdown(tableAndLists);
    expect(parsed.links).toEqual(['a.md', 'b.md', 'c.svg', 'd.md', 'e.md']);
    expect(parsed.anchors).toEqual(new Set(['section-with-bold-and-code', 'inline-anchor']));
    expect(parsed.errors).toEqual([]);

    const sections: string[] = [];
    for (let i = 0; i < 40; i++) {
      sections.push(`## [4.0.${i}] - 2026-12-15\n`);
      for (let j = 0; j < 50; j++) {
        sections.push(`- Change ${i}.${j} ([#${i * 50 + j}](https://example.invalid/pr/${i * 50 + j}))`);
      }
      sections.push('');
    }
    const large = inspectMarkdown(sections.join('\n'));
    expect(large.links).toHaveLength(2000);
    expect(large.anchors.size).toBe(40);
    expect(large.errors).toEqual([]);
  });
});
