import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

it('links to the community feedback guide from the packaged docs index', () => {
  const readme = readFileSync(resolve(import.meta.dirname, '../docs/README.md'), 'utf8');
  expect(readme).not.toContain('](COMMUNITY.md)');
  expect(readme).toContain('](https://github.com/ashlrai/phantom/blob/master/docs/COMMUNITY.md)');
});

it('links to the backlog source from the packaged cloud guide', () => {
  const cloud = readFileSync(resolve(import.meta.dirname, '../docs/CLOUD.md'), 'utf8');
  expect(cloud).not.toContain('](../src/core/improve/ci-metrics-backlog.ts)');
  expect(cloud).toContain('](https://github.com/ashlrai/phantom/blob/master/src/core/improve/ci-metrics-backlog.ts)');
});
