/**
 * Every Codex seat that loads Verse's MCP tools starts `ashlr verse-mcp-stdio`
 * through verseMcpStdioArgv (core/verse/verse-mcp-stdio-invocation.ts). It has
 * three runtimes: tsx in a checkout, `node <dist .js>` from npm, and the Bun
 * binary re-entering itself. Only the tsx branch ever ran under test, and
 * only indirectly; a wrong argv drops the seat's Verse tools without an error.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

import { VERSE_MCP_STDIO_COMMAND, verseMcpStdioArgv } from '../src/core/verse/verse-mcp-stdio-invocation.js';

const ROOT = join(__dirname, '..');

describe('Verse MCP stdio invocation', () => {
  it('from a source checkout runs node with tsx on the real sibling process module', () => {
    const argv = verseMcpStdioArgv();
    expect(argv.slice(0, 3)).toEqual([process.execPath, '--input-type=module', '--eval']);
    expect(argv).toHaveLength(4);
    const imports = [...argv[3]!.matchAll(/(?:from|import\() ?("[^"]+")/g)].map(m => JSON.parse(m[1]!) as string);
    expect(imports).toHaveLength(2);
    const [loader, source] = imports;
    expect(existsSync(fileURLToPath(loader!))).toBe(true);
    expect(source).toBe(pathToFileURL(join(ROOT, 'src/core/verse/verse-mcp-stdio-process.ts')).href);
    expect(existsSync(fileURLToPath(source!))).toBe(true);
  });

  it('from npm dist runs node on the compiled sibling and carries nothing else', () => {
    expect(verseMcpStdioArgv('file:///opt/lib/node_modules/@ashlr/phantom/dist/core/verse/verse-mcp-stdio-invocation.js'))
      .toEqual([process.execPath, '/opt/lib/node_modules/@ashlr/phantom/dist/core/verse/verse-mcp-stdio-process.js']);
  });

  it('inside the Bun binary re-enters the binary on the operand-free subcommand', () => {
    expect(verseMcpStdioArgv('file:///$bunfs/root/ashlr')).toEqual([process.execPath, VERSE_MCP_STDIO_COMMAND]);
    expect(verseMcpStdioArgv('file:///B:/~BUN/root/ashlr.exe')).toEqual([process.execPath, VERSE_MCP_STDIO_COMMAND]);
  });

  it('the CLI dispatches the shared constant only as the entire argv', () => {
    const cli = readFileSync(join(ROOT, 'src', 'cli', 'index.ts'), 'utf8');
    expect(cli).toContain("import { VERSE_MCP_STDIO_COMMAND } from '../core/verse/verse-mcp-stdio-invocation.js';");
    const guard = cli.indexOf('if (argv.length === 1) {');
    const dispatch = cli.search(/if \(argv\[0\] === VERSE_MCP_STDIO_COMMAND\) \{\s*await import\('\.\.\/core\/verse\/verse-mcp-stdio-process\.js'\);/);
    expect(guard).toBeGreaterThan(-1);
    expect(dispatch).toBeGreaterThan(guard);
    expect(cli).not.toContain(`'${VERSE_MCP_STDIO_COMMAND}'`);
  });
});
