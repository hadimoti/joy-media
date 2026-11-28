import { describe, expect, it } from 'vitest';
import { isDecodedPreviewClipVisible } from './preview-frame-helpers.js';

describe('decoded preview frame visibility', () => {
  it('drops the retained frame of an available clip after seeking into offline clips', () => {
    const unavailable = new Set(['red', 'green']);
    expect(isDecodedPreviewClipVisible('blue', new Set(['blue']), unavailable, undefined)).toBe(
      true,
    );
    for (const clipId of unavailable) {
      const visible = new Set([clipId]);
      expect(isDecodedPreviewClipVisible('blue', visible, unavailable, undefined)).toBe(false);
      expect(isDecodedPreviewClipVisible(clipId, visible, unavailable, undefined)).toBe(false);
    }
  });

  it('still allows an overlapping clip or a valid transition partner', () => {
    const unavailable = new Set(['red']);
    expect(
      isDecodedPreviewClipVisible('blue', new Set(['blue', 'red']), unavailable, undefined),
    ).toBe(true);
    const transition = { leftClipId: 'blue', rightClipId: 'yellow' };
    expect(isDecodedPreviewClipVisible('blue', new Set(['yellow']), unavailable, transition)).toBe(
      true,
    );
    expect(isDecodedPreviewClipVisible('red', new Set(), unavailable, undefined)).toBe(false);
  });
});
