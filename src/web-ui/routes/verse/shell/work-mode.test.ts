import { describe, expect, it } from 'vitest';
import { workModeForSection } from './work-mode.js';

describe('work intent navigation', () => {
  it('groups interactive chats and autonomous work without changing section identities', () => {
    expect(workModeForSection('chat')).toBe('with-me');
    for (const section of ['fleet', 'agents', 'command', 'mind', 'growth'] as const) {
      expect(workModeForSection(section)).toBe('for-me');
    }
  });

  it('does not imply an intent or permission change for shared tools', () => {
    for (const section of ['apps', 'usage', 'wiki', 'playbooks', 'automations', 'ops', 'settings'] as const) {
      expect(workModeForSection(section)).toBeNull();
    }
  });
});
