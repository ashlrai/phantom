import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const doc = read('docs/internal/PARITY.md');

describe('agent class tool parity guide', () => {
  it('covers the audited classes and distinguishes Slack evidence from live claims', () => {
    for (const agentClass of [
      'codex-cmp', 'codex-local', 'claude-api', 'zai', 'gemini', 'devin',
      'Sandboxed fleet engine', 'Node-pool workers', 'iMessage teammates',
      'Desktop apps', 'Interactive sessions',
    ]) {
      expect(doc).toContain(agentClass);
    }
    expect(doc).toContain('Confirm\nprocess startup, account authorization');
    expect(doc).toContain('A Slack receipt or claim notice records a posted message.');
    expect(doc).toContain('read claim and runtime state');
  });

  it('points to checked-in evidence and valid GitHub documentation anchors', () => {
    const paths = [...doc.matchAll(/`((?:\.[\w-]+|(?:src|contrib|docs|test)\/[\w./-]+)\.\w+)`/g)];
    expect(paths.length).toBeGreaterThan(0);
    for (const [, path] of paths) {
      expect(existsSync(new URL(`../${path}`, import.meta.url)), path).toBe(true);
    }

    const links = [...doc.matchAll(/\]\(([^)]+)\)/g)];
    expect(links.length).toBeGreaterThan(0);
    for (const [, link] of links) {
      const prefix = 'https://github.com/ashlrai/phantom/blob/master/';
      expect(link.startsWith(prefix), link).toBe(true);
      const [path, anchor] = link.slice(prefix.length).split('#');
      const target = read(path);
      if (anchor) {
        const headings = [...target.matchAll(/^#+ (.+)$/gm)]
          .map(([, title]) => title.toLowerCase().replace(/[^\w -]/g, '').replace(/ /g, '-'));
        expect(headings, link).toContain(anchor);
      }
    }
  });

  it('names CLI commands that still have dispatch and option support', () => {
    const commands = {
      'phm node complete': ['src/cli/node-fleet-usage.ts', /'complete'/],
      'phm wire claude': ['src/cli/wire.ts', /['"]claude['"]/],
      'phm mcp fleet': ['src/cli/mcp.ts', /sub === 'fleet'/],
      'phm tools parity --lane <lane> --json': ['src/cli/tools.ts', /phm tools parity \[--json\] \[--lane <lane>\]/],
      'phm inventory': ['src/cli/index.ts', /case 'inventory':/],
      'phm mcp doctor --json': ['src/cli/mcp.ts', /doctor \[--json\]/],
      'phm wire status --json': ['src/cli/wire.ts', /sub === 'status'/],
      'phm context --for-agent <lane> --json': ['src/cli/work-visibility.ts', /phm context --for-agent <lane> --json/],
    } as const;

    const documented = [...doc.matchAll(/`(phm [^`]+)`/g)].map(([, command]) => command);
    expect([...new Set(documented)].sort()).toEqual(Object.keys(commands).sort());
    for (const [command, [file, evidence]] of Object.entries(commands)) {
      expect(read(file), command).toMatch(evidence);
      if (command.endsWith('--json')) expect(read(file), command).toContain("'--json'");
    }
  });

  it('names registered MCP tools', () => {
    const tools = [...doc.matchAll(/`((?:fleet|phantom|phm)_[a-z_]+)`/g)];
    expect(tools.length).toBeGreaterThan(0);
    for (const [, tool] of tools) {
      const file = tool.startsWith('fleet_') ? 'src/mcp/fleet-server.ts' : 'src/core/mcp-native.ts';
      expect(read(file), tool).toContain(`name: '${tool}'`);
    }
  });
});
