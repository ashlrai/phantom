/**
 * Startup import budgets for the bare CLI entry (what every `phm` command,
 * `--version` and internal re-entry helper loads first) and the two heaviest
 * common paths: the MCP gateway (`phm mcp`, started by every editor session)
 * and `phm doctor` / `phm init`.
 *
 * Startup time there is module loading: a profile of the gateway showed about
 * three quarters of `initialize` in resolve, stat, read, compile and link. So
 * this suite walks the STATIC import graph (what Node must load before the
 * first line of the command runs) and fails when a heavy graph that is only
 * needed by a later call becomes reachable again. Literal `import()` calls
 * are not followed: they are the fix, not the cost.
 *
 * Pure: parses source files, spawns nothing.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Static import and re-export specifiers that survive compilation. */
function staticSpecifiers(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, false);
  const out: string[] = [];
  for (const node of source.statements) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const named = clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)
        ? clause.namedBindings.elements : null;
      if (clause?.isTypeOnly || (named && named.length > 0 && named.every(element => element.isTypeOnly))) continue;
      out.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const named = node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause.elements : null;
      if (node.isTypeOnly || (named && named.length > 0 && named.every(element => element.isTypeOnly))) continue;
      out.push(node.moduleSpecifier.text);
    }
  }
  return out;
}

function resolveLocal(from: string, specifier: string): string | null {
  const base = resolve(dirname(from), specifier);
  for (const candidate of [base.replace(/\.js$/, '.ts'), base.replace(/\.js$/, '.tsx'), base.replace(/\.mjs$/, '.mts')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** Source files and bare packages Node loads before any code in `roots` runs. */
function startupClosure(roots: string[]): { files: Set<string>; packages: Set<string> } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const stack = roots.map(root => resolve(ROOT, root));
  while (stack.length > 0) {
    const file = stack.pop()!;
    const rel = relative(ROOT, file).split('\\').join('/');
    if (files.has(rel)) continue;
    files.add(rel);
    for (const specifier of staticSpecifiers(file)) {
      if (!specifier.startsWith('.')) {
        if (!specifier.startsWith('node:')) packages.add(specifier);
        continue;
      }
      const target = resolveLocal(file, specifier);
      if (target) stack.push(target);
    }
  }
  return { files, packages };
}

describe('startup import graph', { timeout: 120_000 }, () => {
  it('keeps the config store and desktop index off the bare CLI entry', () => {
    // Every command pays for src/cli/index.ts's static graph before dispatch.
    // Only index/go/status/ls/open/tidy/config need these; they load on demand.
    const { files } = startupClosure(['src/cli/index.ts']);
    for (const onDemand of [
      'src/core/config.ts', // pulls the local store lock, private storage and secret scrubbing
      'src/core/index-engine.ts',
      'src/core/tidy.ts',
      'src/cli/open.ts',
      'src/cli/picker.ts',
      'src/cli/status.ts',
    ]) {
      expect(files, `${onDemand} is loaded by every phm command again`).not.toContain(onDemand);
    }
    // 29 source modules while those were static imports, 12 after.
    expect(files.size).toBeLessThan(20);
  });

  it('keeps call-time graphs off MCP gateway startup', () => {
    // What `phm mcp` loads before it can answer initialize and tools/list.
    const { files } = startupClosure([
      'src/cli/index.ts', 'src/cli/mcp.ts', 'src/core/mcp-gateway.ts', 'src/core/mcp-native-fleet.ts', 'src/core/mcp-registry.ts',
    ]);
    expect(files).toContain('src/core/mcp-native.ts');
    for (const callTime of [
      'src/core/comms/unified-inbox.ts', // 250+ modules; installed before the first tool call
      'src/core/comms/owner-channel.ts', // owner-thread tools
      'src/core/devin/service.ts', // agent roster's Devin probe
      'src/core/mcp-firm-resources.ts', // resources/list and resources/read
      'src/core/fleet/family-yield.ts', // family-named drop-job writes
      'src/core/fleet/stray-slots.ts',
    ]) {
      expect(files, `${callTime} is loaded at gateway startup again`).not.toContain(callTime);
    }
    // 794 source modules before these graphs became call-time imports, 174 after.
    expect(files.size).toBeLessThan(230);
  });

  it('keeps the drop-job writer graph and zod off phm doctor', () => {
    const { files, packages } = startupClosure(['src/cli/index.ts', 'src/cli/doctor-init.ts']);
    expect(files).toContain('src/core/doctor.ts');
    expect(files).not.toContain('src/core/fleet/drop-job-writer.ts');
    expect(files).not.toContain('src/core/fleet/family-yield.ts');
    expect([...packages]).not.toContain('zod');
    // 163 source modules while ingest-drift read its constants through the writer, 68 after.
    expect(files.size).toBeLessThan(100);
  });
});
