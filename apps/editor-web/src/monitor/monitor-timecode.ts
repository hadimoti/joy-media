/**
 * Monitor timecode (T-M10): frame-accurate maths for the playhead. Pure
 * functions. A frame index is the source of truth; microseconds are derived
 * from it, so stepping never accumulates rounding error.
 */

import { frameIndexAtUs, frameStartUs, type Rational } from '@joy-media/project-schema';

/** Frame rate used when a composition declares none (the editor default). */
export const MONITOR_DEFAULT_FPS = 30;
const DEFAULT_FRAME_RATE = { num: MONITOR_DEFAULT_FPS, den: 1 };

export function monitorFrameRate(rate: Rational | undefined): Rational {
  if (
    rate === undefined ||
    !Number.isSafeInteger(rate.num) ||
    !Number.isSafeInteger(rate.den) ||
    rate.num <= 0 ||
    rate.den <= 0
  ) {
    return DEFAULT_FRAME_RATE;
  }
  return rate;
}

/** Frames per second from a rational rate; the default for a missing or broken rate. */
export function monitorFps(rate: Rational | undefined): number {
  const { num, den } = monitorFrameRate(rate);
  return num / den;
}

/** The whole-frame count a timecode counts in (29.97 counts in 30). */
function nominalFrames(fps: number): number {
  return Math.max(1, Math.round(fps));
}

/** `hh:mm:ss:ff` for the frame that contains `us`. */
export function formatMonitorTimecode(us: number, rate: Rational | number): string {
  const nominal = nominalFrames(typeof rate === 'number' ? rate : rate.num / rate.den);
  const timeUs = Math.max(0, us);
  // The missing-media export prompt still supplies a numeric FPS for its clip labels.
  const frames =
    typeof rate === 'number'
      ? Math.round((timeUs * rate) / 1_000_000)
      : frameIndexAtUs(timeUs, rate);
  const frame = frames % nominal;
  const totalSeconds = Math.floor(frames / nominal);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [hours, minutes, seconds, frame].map((part) => part.toString().padStart(2, '0')).join(':');
}

/**
 * Reads a typed position: `hh:mm:ss:ff`, `mm:ss:ff`, `ss:ff`, or a plain
 * frame number. Returns undefined when the text is not a valid position
 * (non-digits, seconds or minutes of 60 or more after the first field, or a
 * frame number at or above the frame count of one second).
 */
export function parseMonitorTimecode(text: string, rate: Rational): number | undefined {
  const trimmed = text.trim();
  if (!/^\d+(:\d+){0,3}$/.test(trimmed)) return undefined;
  const nominal = nominalFrames(rate.num / rate.den);
  const parts = trimmed.split(':').map((part) => Number(part));
  const [hours, minutes, seconds, frame] =
    parts.length === 4
      ? [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 0]
      : parts.length === 3
        ? [0, parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0]
        : [0, 0, parts[0] ?? 0, parts[1] ?? 0];
  if (
    parts.length > 1 &&
    ((parts.length === 4 && minutes >= 60) || seconds >= 60 || frame >= nominal)
  ) {
    return undefined;
  }
  const frames =
    parts.length === 1
      ? (parts[0] ?? 0)
      : ((hours * 60 + minutes) * 60 + seconds) * nominal + frame;
  try {
    return frameStartUs(frames, rate);
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

/**
 * The playhead after one frame step in `direction`, clamped to the timeline
 * (zero to its last frame). Stepping 30 times at 30 frames per second moves
 * exactly one second.
 */
export function stepFrameUs(
  playheadUs: number,
  direction: 1 | -1,
  rate: Rational,
  durationUs: number,
): number {
  if (durationUs <= 0) return 0;
  const last = frameIndexAtUs(durationUs - 1, rate);
  if (playheadUs >= durationUs) return direction < 0 ? frameStartUs(last, rate) : durationUs;
  const current = frameIndexAtUs(Math.max(0, playheadUs), rate);
  const next = Math.min(last, Math.max(0, current + direction));
  return frameStartUs(next, rate);
}
