import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkDocumentation } from '../scripts/check-documentation.mjs';

const root = resolve(__dirname, '..');
const guide = 'docs/CONTRIBUTE-WITH-AN-AGENT.md';
const indexes = ['docs/llms-source.txt', 'docs/llms.txt'];
const read = (file: string) => readFileSync(resolve(root, file), 'utf8');

describe('PR #10963 contribution guidance', () => {
  it('shows contributors how to offer compute and points them to the node guides', () => {
    const text = read(guide);
    const section = text.split("## 9. Offer this computer's compute\n")[1];
    // The keep-alive join is the offer that persists: a bare join's session
    // expires ~30 s after its last beat, so prescribing it alone would let a
    // contributor's compute lapse almost immediately. Every other surface
    // (`nodeJoin` on the contributor/supply/join replies, the status and
    // nodes fixes) names the --watch form; this section must too, and must
    // keep saying why.
    expect(section).toContain('`phm node join --owner <scope> --watch`');
    expect(section).not.toContain('`phm node join --owner <scope>`');
    expect(section).toContain('30 seconds');
    expect(section).toContain('/docs/add-a-computer.md)');
    expect(section).toContain('/docs/NODE-ROUTER.md)');

    for (const index of indexes) {
      const entries = read(index).split('\n').filter((line) => line.includes('](CONTRIBUTE-WITH-AN-AGENT.md)'));
      expect(entries, index).toHaveLength(1);
      expect(entries[0], index).toContain('`phm node join`');
    }
  });

  it.each([guide, ...indexes])('resolves links in %s against this checkout', (file) => {
    const result = checkDocumentation({ root, entrypoints: [file] });
    expect(result.localLinks).toBeGreaterThan(0);
    expect(result.errors).toEqual([]);
  });
});
