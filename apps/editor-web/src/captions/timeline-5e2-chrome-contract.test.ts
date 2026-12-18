import { describe, expect, it } from 'vitest';
import {
  TIMELINE_5E2_ADD_MENU_CONTRACT,
  TIMELINE_5E2_DRAWER_CONTRACT,
  listVisibleTimelineToolbarActions,
  resolveQuietGapSelection,
  resolveTimelinePointerSpaceHandoff,
  resolveTimelineTimecodeKey,
} from './timeline-5e2-chrome-contract.js';

describe('5E.2 timeline toolbar, quiet gap selection, timecode, Add menu, and Space handoff', () => {
  it('5E.2-01: keeps one canonical SVG action per group and gates Rate Stretch behind 4C.4 qualification', () => {
    const gated = listVisibleTimelineToolbarActions({ rateStretch4C4Qualified: false });
    expect(gated.some((a) => a.id === 'tool.rate-stretch')).toBe(false);
    expect(gated.every((a) => a.iconOnly && a.tooltip.length > 0)).toBe(true);

    const qualified = listVisibleTimelineToolbarActions({ rateStretch4C4Qualified: true });
    expect(qualified.some((a) => a.id === 'tool.rate-stretch')).toBe(true);
  });

  it('5E.2-02 & 5E.2-03: renders quiet gaps at rest, enables subtle Ripple Delete Gap on selection, and handles timecode Enter/Escape', () => {
    const gap = { trackId: 'v1', startUs: 1_000_000, endUs: 3_000_000 };
    expect(resolveQuietGapSelection({ gap, interaction: 'rest' })).toEqual({
      showPermanentHatching: false,
      showSubtleAffordance: false,
      canRippleDelete: false,
      durationUs: 2_000_000,
    });
    expect(resolveQuietGapSelection({ gap, interaction: 'pointer-select' })).toEqual({
      showPermanentHatching: false,
      showSubtleAffordance: true,
      canRippleDelete: true,
      durationUs: 2_000_000,
    });
    expect(
      resolveQuietGapSelection({ gap, interaction: 'pointer-select', trackLocked: true })
        .canRippleDelete,
    ).toBe(false);

    expect(
      resolveTimelineTimecodeKey({
        key: 'Enter',
        draftText: '00:00:02:15',
        currentFormatted: '00:00:00:00',
      }),
    ).toEqual({ action: 'commit', nextDraft: '00:00:02:15' });
    expect(
      resolveTimelineTimecodeKey({
        key: 'Escape',
        draftText: '99:99',
        currentFormatted: '00:00:01:00',
      }),
    ).toEqual({ action: 'cancel', nextDraft: '00:00:01:00' });
  });

  it('5E.2-04..08: reuses 2B-06 adjustment authority, keeps drawers closed by default, and hands pointer-clicked Space to transport once', () => {
    expect(TIMELINE_5E2_ADD_MENU_CONTRACT.secondAdjustmentMutationAuthority).toBe(false);
    expect(TIMELINE_5E2_ADD_MENU_CONTRACT.menuDismissalPushesHistory).toBe(false);
    expect(TIMELINE_5E2_DRAWER_CONTRACT).toEqual({
      curvesClosedByDefault: true,
      captionsClosedByDefault: true,
      captionsStylingOwnedByInspector: true,
      duplicateCaptionStylePanelMounted: false,
      emptyAnimatedPropertiesRowRetired: true,
    });

    expect(
      resolveTimelinePointerSpaceHandoff({
        key: ' ',
        focusedTag: 'BUTTON',
        focusedViaPointerClick: true,
      }),
    ).toBe('toggle-transport-once');
    expect(
      resolveTimelinePointerSpaceHandoff({
        key: ' ',
        repeat: true,
        focusedTag: 'BUTTON',
        focusedViaPointerClick: true,
      }),
    ).toBe('ignore');
    expect(
      resolveTimelinePointerSpaceHandoff({
        key: ' ',
        focusedTag: 'TEXTAREA',
      }),
    ).toBe('native-control');
  });
});
