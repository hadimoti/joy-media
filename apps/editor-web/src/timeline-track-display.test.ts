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

  it('strips duplicated or conflicting leading lane prefixes from track names without corrupting normal names (BUG-P11-JC-10)', () => {
    const display = buildStableTimelineTrackDisplay([
      { id: 'track-v3', kind: 'video', name: 'V3 - Mode B Cards' },
      { id: 'track-v1', kind: 'video', name: 'Visual 1' },
      { id: 'track-a2', kind: 'audio', name: 'A2 - Foley' },
      { id: 'track-a1', kind: 'audio', name: 'A1 · Music & Ambience' },
      { id: 'track-a24', kind: 'audio', name: 'A24 Trailer Stem' },
      { id: 'track-dup', kind: 'audio', name: 'A4 A5 - Voiceover' },
      { id: 'track-empty-prefix', kind: 'audio', name: 'A6 - ' },
    ]);

    expect(display[0]!.code).toBe('V2');
    expect(display[0]!.customName).toBe('Mode B Cards');
    expect(display[0]!.displayLabel).toBe('V2 · Mode B Cards');

    expect(display[1]!.code).toBe('V1');
    expect(display[1]!.customName).toBeUndefined();
    expect(display[1]!.displayLabel).toBe('V1');

    expect(display[2]!.code).toBe('A1');
    expect(display[2]!.customName).toBe('Foley');
    expect(display[2]!.displayLabel).toBe('A1 · Foley');

    expect(display[3]!.code).toBe('A2');
    expect(display[3]!.customName).toBe('Music & Ambience');
    expect(display[3]!.displayLabel).toBe('A2 · Music & Ambience');

    // Non-delimiter names like "A24 Trailer Stem" must survive intact.
    expect(display[4]!.code).toBe('A3');
    expect(display[4]!.customName).toBe('A24 Trailer Stem');
    expect(display[4]!.displayLabel).toBe('A3 · A24 Trailer Stem');

    // Double-prefixed names collapse cleanly.
    expect(display[5]!.code).toBe('A4');
    expect(display[5]!.customName).toBe('Voiceover');
    expect(display[5]!.displayLabel).toBe('A4 · Voiceover');

    // Bare prefix with trailing separator falls back to code only.
    expect(display[6]!.code).toBe('A5');
    expect(display[6]!.customName).toBeUndefined();
    expect(display[6]!.displayLabel).toBe('A5');
  });
});
