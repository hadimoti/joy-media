import { describe, expect, it } from 'vitest';
import {
  buildStableTimelineTrackDisplay,
  sliceVirtualizedTrackDisplay,
  type TimelineTrackDisplayInput,
} from './timeline-track-display.js';

describe('timeline-track-display (5C-02)', () => {
  it('numbers visual tracks bottom-up and audio tracks top-down before virtualization without altering IDs or order', () => {
    const fullStack: readonly TimelineTrackDisplayInput[] = [
      { id: 'track-top-v', kind: 'video', name: 'B-Roll' },
      { id: 'track-mid-v', kind: 'video', name: 'Video 2' },
      { id: 'track-bot-v', kind: 'video', name: 'V1' },
      { id: 'track-top-a', kind: 'audio', name: 'Dialogue' },
      { id: 'track-bot-a', kind: 'audio', name: 'Audio 2' },
    ];

    const display = buildStableTimelineTrackDisplay(fullStack);
    expect(display.map((d) => [d.id, d.code])).toEqual([
      ['track-top-v', 'V3'],
      ['track-mid-v', 'V2'],
      ['track-bot-v', 'V1'],
      ['track-top-a', 'A1'],
      ['track-bot-a', 'A2'],
    ]);

    // Virtualizing to a scrolled slice [1..4) preserves exact pre-virtualization codes.
    const visibleWindow = sliceVirtualizedTrackDisplay(display, 1, 4);
    expect(visibleWindow.map((d) => [d.id, d.code])).toEqual([
      ['track-mid-v', 'V2'],
      ['track-bot-v', 'V1'],
      ['track-top-a', 'A1'],
    ]);
  });

  it('shows default codes once while preserving custom EN/FA names', () => {
    const display = buildStableTimelineTrackDisplay([
      { id: 'v-custom', kind: 'video', name: 'تیتر اصلی' },
      { id: 'v-default', kind: 'video', name: 'V1' },
      { id: 'a-default', kind: 'audio', name: 'Audio 1' },
    ]);

    expect(display[0]!.customName).toBe('تیتر اصلی');
    expect(display[0]!.displayLabel).toBe('V2 · تیتر اصلی');

    expect(display[1]!.customName).toBeUndefined();
    expect(display[1]!.displayLabel).toBe('V1');

    expect(display[2]!.customName).toBeUndefined();
    expect(display[2]!.displayLabel).toBe('A1');
  });

  it('lights DSP indicator only for actual active non-bypassed DSP and emits truthful next-action labels', () => {
    const display = buildStableTimelineTrackDisplay([
      {
        id: 'v1',
        kind: 'video',
        visible: false,
        locked: true,
        dspEffects: [{ enabled: false }, { enabled: true, bypassed: true }],
      },
      {
        id: 'a1',
        kind: 'audio',
        muted: true,
        solo: false,
        dspEffects: [{ enabled: true, bypassed: false, active: true }],
      },
      {
        id: 'a2',
        kind: 'audio',
        muted: false,
        solo: true,
        dspEffects: [],
      },
    ]);

    expect(display[0]!.hasActiveDsp).toBe(false);
    expect(display[0]!.controls.find((c) => c.kind === 'visibility')).toEqual({
      kind: 'visibility',
      active: true,
      iconVariant: 'eye-off',
      nextActionLabel: 'Show track V1',
    });
    expect(display[0]!.controls.find((c) => c.kind === 'lock')).toEqual({
      kind: 'lock',
      active: true,
      iconVariant: 'lock-closed',
      nextActionLabel: 'Unlock track V1',
    });

    expect(display[1]!.hasActiveDsp).toBe(true);
    expect(display[1]!.activeDspCount).toBe(1);
    expect(display[1]!.controls.find((c) => c.kind === 'mute')?.nextActionLabel).toBe(
      'Unmute track A1',
    );
    expect(display[1]!.controls.find((c) => c.kind === 'solo')?.nextActionLabel).toBe(
      'Solo track A1',
    );

    expect(display[2]!.hasActiveDsp).toBe(false);
    expect(display[2]!.controls.find((c) => c.kind === 'solo')?.nextActionLabel).toBe(
      'Unsolo track A2',
    );
  });
});
