import { describe, expect, it } from 'vitest';
import {
  ECOSYSTEM_BRANDS,
  ecosystemBrand,
  ecosystemCapabilityBrand,
  ecosystemConnectorBrand,
} from '../src/core/brand/ecosystem.js';

describe('ecosystem brand lookups', () => {
  it('resolves ids case-insensitively', () => {
    expect(ecosystemBrand('Phantom-Secrets')).toBe(ECOSYSTEM_BRANDS['phantom-secrets']);
    expect(ecosystemBrand('ASHLRCODE')?.label).toBe('AshlrCode');
  });

  it('never resolves inherited object keys or unknown ids', () => {
    for (const id of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'nope', '']) {
      expect(ecosystemBrand(id)).toBeUndefined();
      expect(ecosystemConnectorBrand(id)).toBeUndefined();
    }
  });

  it('maps capability ids to their owning brand and ignores everything else', () => {
    expect(ecosystemCapabilityBrand('vault')).toBe(ECOSYSTEM_BRANDS['phantom-secrets']);
    expect(ecosystemCapabilityBrand('plugin')).toBe(ECOSYSTEM_BRANDS['ashlr-plugin']);
    expect(ecosystemCapabilityBrand('stack')).toBe(ECOSYSTEM_BRANDS['ashlr-stack']);
    for (const id of ['locus', 'lexicon', 'ashlr-md'] as const) {
      expect(ecosystemCapabilityBrand(id)).toBe(ECOSYSTEM_BRANDS[id]);
    }
    expect(ecosystemCapabilityBrand('cortex')).toBeUndefined();
    expect(ecosystemCapabilityBrand('constructor')).toBeUndefined();
  });

  it('maps connector names, including aliases, case-insensitively', () => {
    expect(ecosystemConnectorBrand('ashlr')).toBe(ECOSYSTEM_BRANDS['ashlr-plugin']);
    expect(ecosystemConnectorBrand('Ashlr-MCP')).toBe(ECOSYSTEM_BRANDS['ashlr-plugin']);
    expect(ecosystemConnectorBrand('STACK')).toBe(ECOSYSTEM_BRANDS['ashlr-stack']);
    expect(ecosystemConnectorBrand('locus')).toBe(ECOSYSTEM_BRANDS.locus);
  });

  it('every brand has a label, svg logo and https url', () => {
    for (const brand of Object.values(ECOSYSTEM_BRANDS)) {
      expect(brand.label.length).toBeGreaterThan(0);
      expect(brand.logo).toMatch(/\.svg$/);
      expect(brand.url).toMatch(/^https:\/\//);
    }
  });
});
