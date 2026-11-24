import { describe, expect, it } from 'vitest';
import { joyCodeRunConversationId } from './joy-code-run-scope.js';

describe('Joy Code run scope IDs', () => {
  it('preserves existing protocol-safe session IDs', () => {
    expect(joyCodeRunConversationId('session-123')).toBe('session-123');
  });

  it('deterministically maps legacy Unicode and spaced IDs without changing their stored value', () => {
    const legacy = 'جلسه A 1';
    const mapped = joyCodeRunConversationId(legacy);
    expect(mapped).toMatch(/^legacy-session-[a-f0-9]{64}$/);
    expect(joyCodeRunConversationId(legacy)).toBe(mapped);
    expect(joyCodeRunConversationId('جلسه A 2')).not.toBe(mapped);
    expect(legacy).toBe('جلسه A 1');
    expect(joyCodeRunConversationId(mapped)).not.toBe(mapped);
    expect(joyCodeRunConversationId('\ud800')).not.toBe(joyCodeRunConversationId('�'));
  });
});
