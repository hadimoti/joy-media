import { describe, expect, it } from 'vitest';
import { effectiveTrackSolo } from './timeline-track-solo.js';

describe('effectiveTrackSolo', () => {
  it('uses Deck, Creative, then Classic authority while preserving explicit false', () => {
    expect(
      effectiveTrackSolo({
        deck: { solo: false },
        creative: { solo: true },
        classic: { solo: true },
      }),
    ).toBe(false);
    expect(
      effectiveTrackSolo({
        creative: { solo: false },
        classic: { solo: true },
      }),
    ).toBe(false);
    expect(effectiveTrackSolo({ classic: { solo: true } })).toBe(true);
  });
});
