// Regenerate the tool rows in docs/FLEET-MCP-TOOLS.md from the live fleet
// MCP tools/list, so the catalog contract tests stay in sync with the server.
//
// Usage:
//   npx tsx scripts/fleet-mcp-tools-doc.ts          # rewrite the table rows
//   npx tsx scripts/fleet-mcp-tools-doc.ts --check  # exit 1 if it would change
import { readFileSync, writeFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer } from '../src/mcp/fleet-server.js';

const docUrl = new URL('../docs/FLEET-MCP-TOOLS.md', import.meta.url);

export function renderRow(name: string, description: string): string {
  return `| \`${name}\` | ${JSON.stringify(description).slice(1, -1).replace(/\|/g, '\\|')} |`;
}

export function rewriteCatalog(doc: string, tools: { name: string; description?: string }[]): string {
  const lines = doc.split('\n');
  const isRow = (line: string) => /^\| `[^`]+` \| .* \|$/.test(line);
  const first = lines.findIndex(isRow);
  if (first < 0) throw new Error('no tool rows in docs/FLEET-MCP-TOOLS.md');
  let end = first;
  while (end < lines.length && isRow(lines[end]!)) end += 1;
  const rows = tools.map((tool) => renderRow(tool.name, tool.description ?? ''));
  return [...lines.slice(0, first), ...rows, ...lines.slice(end)].join('\n');
}

async function listTools() {
  const server = createFleetServer({ status: async () => ({}), loop: async () => ({}) });
  const client = new Client({ name: 'fleet-catalog-doc', version: '1' });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const tools: { name: string; description?: string }[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : {});
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    return tools;
  } finally {
    await Promise.all([client.close(), server.close(), serverTransport.close(), clientTransport.close()]);
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop()!)) {
  const current = readFileSync(docUrl, 'utf8');
  const next = rewriteCatalog(current, await listTools());
  if (process.argv.includes('--check')) {
    if (current !== next) {
      console.error('docs/FLEET-MCP-TOOLS.md is stale; run `npx tsx scripts/fleet-mcp-tools-doc.ts`');
      process.exit(1);
    }
    console.log('docs/FLEET-MCP-TOOLS.md is current');
  } else {
    writeFileSync(docUrl, next);
    console.log('wrote docs/FLEET-MCP-TOOLS.md');
  }
  process.exit(0);
}
