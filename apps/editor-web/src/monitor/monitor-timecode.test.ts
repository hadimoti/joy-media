import { frameIndexAtUs, frameStartUs } from '@joy-media/project-schema';
import { describe, expect, it } from 'vitest';
import {
  MONITOR_DEFAULT_FPS,
  formatMonitorTimecode,
  monitorFps,
  parseMonitorTimecode,
  stepFrameUs,
} from './monitor-timecode.js';

const rateAt = (num: number) => ({ num, den: 1 });
const NTSC_RATES = [24_000, 30_000, 60_000].map((num) => ({ num, den: 1001 }));
const RATES = [24, 25, 30, 60] as const;

describe('monitorFps', () => {
  it('reads a rational rate and falls back for a missing or broken one', () => {
    expect(monitorFps({ num: 30, den: 1 })).toBe(30);
    expect(monitorFps({ num: 30000, den: 1001 })).toBeCloseTo(29.97, 2);
    expect(monitorFps(undefined)).toBe(MONITOR_DEFAULT_FPS);
    expect(monitorFps({ num: 0, den: 1 })).toBe(MONITOR_DEFAULT_FPS);
  });
});

describe('formatMonitorTimecode', () => {
  it('agrees with the Timeline on either side of the 11:15 frame boundary', () => {
    expect(formatMonitorTimecode(11_499_999, rateAt(30))).toBe('00:00:11:14');
    expect(formatMonitorTimecode(11_500_000, rateAt(30))).toBe('00:00:11:15');
  });

  it.each(RATES)('formats whole seconds and frames at %i fps', (fps) => {
    expect(formatMonitorTimecode(0, rateAt(fps))).toBe('00:00:00:00');
    expect(formatMonitorTimecode(1_000_000, rateAt(fps))).toBe('00:00:01:00');
    expect(formatMonitorTimecode(61_000_000, rateAt(fps))).toBe('00:01:01:00');
    expect(formatMonitorTimecode(3_600_000_000, rateAt(fps))).toBe('01:00:00:00');
  });

  it('shows the last frame of a second as the fraction counts it', () => {
    expect(formatMonitorTimecode(frameStartUs(23, rateAt(24)), rateAt(24))).toBe('00:00:00:23');
    expect(formatMonitorTimecode(frameStartUs(59, rateAt(60)), rateAt(60))).toBe('00:00:00:59');
    expect(formatMonitorTimecode(frameStartUs(29, rateAt(30)), rateAt(30))).toBe('00:00:00:29');
    expect(formatMonitorTimecode(frameStartUs(24, rateAt(25)), rateAt(25))).toBe('00:00:00:24');
  });
});

describe('parseMonitorTimecode', () => {
  it.each(NTSC_RATES)(
    'preserves labels and steps across rational frame starts at $num/$den',
    (rate) => {
      const nominal = Math.round(rate.num / rate.den);
      for (const index of [1, nominal, 60 * nominal, 3600 * nominal, 24 * 3600 * nominal]) {
        const start = frameStartUs(index, rate);
        const previous = frameStartUs(index - 1, rate);
        expect(parseMonitorTimecode(formatMonitorTimecode(start - 1, rate), rate)).toBe(previous);
        expect(parseMonitorTimecode(formatMonitorTimecode(start, rate), rate)).toBe(start);
        expect(parseMonitorTimecode(formatMonitorTimecode(start + 1, rate), rate)).toBe(start);
        expect(stepFrameUs(previous, 1, rate, start + 2)).toBe(start);
        expect(stepFrameUs(start, -1, rate, start + 2)).toBe(previous);
      }
    },
  );

  it('lands inside the entered NTSC frame, at its first integer microsecond', () => {
    expect(parseMonitorTimecode('00:00:11:14', { num: 30_000, den: 1001 })).toBe(11_478_134);
  });

  it.each(RATES)('reads mm:ss:ff and frame numbers at %i fps', (fps) => {
    expect(parseMonitorTimecode('00:01:00', rateAt(fps))).toBe(1_000_000);
    expect(parseMonitorTimecode('00:02:00', rateAt(fps))).toBe(2_000_000);
    expect(parseMonitorTimecode(`0:0:0:${fps - 1}`, rateAt(fps))).toBe(
      frameStartUs(fps - 1, rateAt(fps)),
    );
    expect(parseMonitorTimecode(String(fps), rateAt(fps))).toBe(1_000_000);
    expect(parseMonitorTimecode('01:00:00:00', rateAt(fps))).toBe(3_600_000_000);
  });

  it.each(RATES)('round-trips format and parse at %i fps', (fps) => {
    for (const us of [0, 1_000_000, 12_345_000, 61_500_000]) {
      const frame = frameIndexAtUs(us, rateAt(fps));
      const text = formatMonitorTimecode(us, rateAt(fps));
      expect(parseMonitorTimecode(text, rateAt(fps))).toBe(frameStartUs(frame, rateAt(fps)));
    }
  });

  it('refuses a frame at or above the frame count of one second', () => {
    expect(parseMonitorTimecode('00:00:00:24', rateAt(24))).toBeUndefined();
    expect(parseMonitorTimecode('00:00:00:30', rateAt(30))).toBeUndefined();
    expect(parseMonitorTimecode('00:00:00:60', rateAt(60))).toBeUndefined();
    expect(parseMonitorTimecode('00:00:00:25', rateAt(25))).toBeUndefined();
  });

  it('refuses seconds or hour minutes of 60 or more and malformed text', () => {
    expect(parseMonitorTimecode('00:60:00', rateAt(30))).toBeUndefined();
    expect(parseMonitorTimecode('01:60:00:00', rateAt(30))).toBeUndefined();
    expect(parseMonitorTimecode('abc', rateAt(30))).toBeUndefined();
    expect(parseMonitorTimecode('', rateAt(30))).toBeUndefined();
    expect(parseMonitorTimecode('1:2:3:4:5', rateAt(30))).toBeUndefined();
    expect(parseMonitorTimecode('-1', rateAt(30))).toBeUndefined();
    expect(parseMonitorTimecode('00:00:01.5', rateAt(30))).toBeUndefined();
    expect(parseMonitorTimecode('999999999999', rateAt(30))).toBeUndefined();
  });
});

describe('stepFrameUs', () => {
  it('moves exactly one second in 30 steps at 30 fps', () => {
    let position = 0;
    for (let step = 0; step < 30; step++)
      position = stepFrameUs(position, 1, rateAt(30), 10_000_000);
    expect(position).toBe(1_000_000);
    for (let step = 0; step < 30; step++)
      position = stepFrameUs(position, -1, rateAt(30), 10_000_000);
    expect(position).toBe(0);
  });

  it.each(RATES)('steps one frame at %i fps without drift', (fps) => {
    let position = 0;
    for (let step = 0; step < fps; step++)
      position = stepFrameUs(position, 1, rateAt(fps), 10_000_000);
    expect(position).toBe(1_000_000);
  });

  it('clamps at zero and at the timeline end', () => {
    expect(stepFrameUs(0, -1, rateAt(30), 2_000_000)).toBe(0);
    expect(stepFrameUs(2_000_000, 1, rateAt(30), 2_000_000)).toBe(2_000_000);
    expect(stepFrameUs(2_000_000, -1, rateAt(30), 2_000_000)).toBe(1_966_667);
    expect(stepFrameUs(1_020_000, -1, rateAt(30), 1_020_000)).toBe(1_000_000);
    expect(stepFrameUs(0, 1, rateAt(30), 0)).toBe(0);
  });
});
