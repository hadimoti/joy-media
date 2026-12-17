import { describe, expect, it } from 'vitest';
import {
  formatRationalTimecode,
  mapNestedTimeToParent,
  mapParentTimeToNested,
  parseRationalTimecode,
  resolveTimelineRangeShortcut,
} from './timeline-range-receiver.js';

describe('5E.1-07 / 5E.2-03: Canonical range marks, HH:MM:SS:FF timecode & scoped shortcuts', () => {
  const fps30 = { num: 30, den: 1 };
  const ntsc = { num: 30_000, den: 1001 };

  it('round-trips canonical HH:MM:SS:FF at integer and 29.97 rational rates and preserves Frame 1 = 33,334us', () => {
    expect(formatRationalTimecode(33_334, fps30)).toBe('00:00:00:01');
    expect(parseRationalTimecode('00:00:00:01', fps30, 10_000_000)).toBe(33_334);
    expect(parseRationalTimecode('00:00:02:15', fps30, 10_000_000)).toBe(2_500_000);
    expect(formatRationalTimecode(2_500_000, fps30)).toBe('00:00:02:15');

    // 29.97 rational round-trip
    const frame10Ntsc = parseRationalTimecode('00:00:00:10', ntsc, 10_000_000)!;
    expect(formatRationalTimecode(frame10Ntsc, ntsc)).toBe('00:00:00:10');

    // Invalid input cancels safely (undefined)
    expect(parseRationalTimecode('00:99:00:00', fps30, 10_000_000)).toBeUndefined();
    expect(parseRationalTimecode('bad', fps30, 10_000_000)).toBeUndefined();
  });

  it('sets inclusive In and exclusive Out on the active composition and yields to IME, text inputs, and open menus', () => {
    const base = { compositionId: 'root' };
    const ctx = {
      activeCompositionId: 'root',
      playheadUs: 1_000_000,
      durationUs: 10_000_000,
      frameRate: fps30,
      isComposingIme: false,
    };

    const setIn = resolveTimelineRangeShortcut(base, 'i', ctx);
    expect(setIn.handled).toBe(true);
    expect(setIn.nextMarks).toEqual({ compositionId: 'root', inUs: 1_000_000 });

    // Setting Out at 2_000_000 sets exclusive Out = frame(61) = 2_033_334 so frame 60 is included!
    const setOut = resolveTimelineRangeShortcut(setIn.nextMarks!, 'o', {
      ...ctx,
      playheadUs: 2_000_000,
    });
    expect(setOut.handled).toBe(true);
    expect(setOut.nextMarks).toEqual({
      compositionId: 'root',
      inUs: 1_000_000,
      outUs: 2_033_334,
    });

    const cleared = resolveTimelineRangeShortcut(setOut.nextMarks!, 'clear-range', ctx);
    expect(cleared.nextMarks).toEqual({ compositionId: 'root' });

    // IME, text entry, and open menus must never be hijacked by I/O/M shortcuts
    expect(resolveTimelineRangeShortcut(base, 'i', { ...ctx, isComposingIme: true })).toEqual({
      handled: false,
      reason: 'ime-active',
    });
    expect(resolveTimelineRangeShortcut(base, 'o', { ...ctx, targetTagName: 'TEXTAREA' })).toEqual({
      handled: false,
      reason: 'text-entry',
    });
    expect(resolveTimelineRangeShortcut(base, 'm', { ...ctx, menuOpen: true })).toEqual({
      handled: false,
      reason: 'dialog-or-menu-open',
    });
  });

  it('keeps Monitor and Timeline labels aligned across nested composition offsets', () => {
    const clock = { parentStartUs: 2_000_000, childOffsetUs: 500_000, playbackRate: 1 };
    const childTime = mapParentTimeToNested(3_000_000, clock);
    expect(childTime).toBe(1_500_000);
    expect(mapNestedTimeToParent(childTime, clock)).toBe(3_000_000);
  });
});
