import { describe, expect, it } from 'vitest';
import { chooseLastmod, committedLastmods } from '../scripts/build-site-sitemap.mjs';

const today = '2026-12-15';

describe('sitemap lastmod under shallow CI checkouts', () => {
  it('reads the lastmod each committed url records', () => {
    const xml = [
      '<urlset>',
      '  <url><loc>https://verse.ashlr.ai/</loc><lastmod>2026-12-14</lastmod></url>',
      '  <url><loc>https://verse.ashlr.ai/connect</loc><lastmod>2026-11-09</lastmod></url>',
      '</urlset>',
    ].join('\n');
    expect([...committedLastmods(xml)]).toEqual([
      ['https://verse.ashlr.ai/', '2026-12-14'],
      ['https://verse.ashlr.ai/connect', '2026-11-09'],
    ]);
  });

  it('keeps the recorded date when a shallow clone grafts every page onto HEAD', () => {
    expect(chooseLastmod({ committed: today, dirty: false, shallow: true, recorded: '2026-10-28', today })).toBe('2026-10-28');
  });

  it('uses the git date with full history, even if the sitemap recorded another', () => {
    expect(chooseLastmod({ committed: '2026-11-22', dirty: false, shallow: false, recorded: '2026-10-28', today })).toBe('2026-11-22');
  });

  it('never keeps a recorded date newer than the commit and dates new or dirty pages today', () => {
    expect(chooseLastmod({ committed: '2026-11-01', dirty: false, shallow: true, recorded: '2026-11-30', today })).toBe('2026-11-01');
    expect(chooseLastmod({ committed: '2026-11-01', dirty: false, shallow: true, recorded: undefined, today })).toBe('2026-11-01');
    expect(chooseLastmod({ committed: '2026-11-01', dirty: true, shallow: true, recorded: '2026-10-28', today })).toBe(today);
    expect(chooseLastmod({ committed: '', dirty: false, shallow: false, recorded: undefined, today })).toBe(today);
  });
});
