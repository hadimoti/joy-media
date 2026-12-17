/**
 * 5E.1-07 & 5E.2-03: Canonical range marks (I/O/Clear), HH:MM:SS:FF rational
 * timecode parsing/formatting, nested offset projection, and scoped timeline
 * shortcut gating shared across Timeline ruler, Monitor, and Export.
 */

import { frameIndexAtUs, frameStartUs, type Rational } from '@joy-media/project-schema';
import {
  normalizeRationalFrameRate,
  snapUsToCanonicalFrame,
} from './rational-keyframe-time.js';

export interface TimelineRangeMarks {
  readonly compositionId: string;
  readonly inUs?: number | undefined;
  /** Exclusive upper bound where required (matching export and playback range semantics). */
  readonly outUs?: number | undefined;
}

export interface TimelineRangeShortcutContext {
  readonly activeCompositionId: string;
  readonly playheadUs: number;
  readonly durationUs: number;
  readonly frameRate: Rational;
  readonly isComposingIme: boolean;
  readonly targetTagName?: string | undefined;
  readonly targetIsContentEditable?: boolean | undefined;
  readonly modalDialogOpen?: boolean | undefined;
  readonly menuOpen?: boolean | undefined;
}

export type TimelineRangeShortcutKey = 'i' | 'o' | 'clear-range' | 'm';

export interface TimelineRangeShortcutResolution {
  readonly handled: boolean;
  readonly reason?: 'ime-active' | 'text-entry' | 'dialog-or-menu-open' | undefined;
  readonly nextMarks?: TimelineRangeMarks | undefined;
  readonly markerAtUs?: number | undefined;
}

export interface NestedOccurrenceClock {
  readonly parentStartUs: number;
  readonly childOffsetUs: number;
  readonly playbackRate?: number | undefined;
}

/** True when a keyboard shortcut must yield to native text entry, IME, dialogs, or open menus. */
export function shouldYieldTimelineShortcut(
  context: Pick<
    TimelineRangeShortcutContext,
    'isComposingIme' | 'targetTagName' | 'targetIsContentEditable' | 'modalDialogOpen' | 'menuOpen'
  >,
): 'ime-active' | 'text-entry' | 'dialog-or-menu-open' | undefined {
  if (context.isComposingIme) return 'ime-active';
  if (context.modalDialogOpen || context.menuOpen) return 'dialog-or-menu-open';
  const tag = context.targetTagName?.toUpperCase();
  if (
    context.targetIsContentEditable ||
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT'
  ) {
    return 'text-entry';
  }
  return undefined;
}

/** Canonical rational HH:MM:SS:FF formatter shared by Monitor and Timeline timecode fields. */
export function formatRationalTimecode(timeUs: number, frameRate: Rational): string {
  const rate = normalizeRationalFrameRate(frameRate);
  const fpsInt = Math.max(1, Math.round(rate.num / rate.den));
  const clamped = Math.max(0, Math.round(Number.isFinite(timeUs) ? timeUs : 0));
  const totalFrames = frameIndexAtUs(clamped, rate);
  const ff = totalFrames % fpsInt;
  const totalSeconds = Math.floor(totalFrames / fpsInt);
  const ss = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const mm = totalMinutes % 60;
  const hh = Math.floor(totalMinutes / 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(hh)}:${pad(mm)}:${pad(ss)}:${pad(ff)}`;
}

/**
 * Parse `HH:MM:SS:FF` (or `MM:SS:FF` / bare frame count) onto exact canonical rational
 * microseconds, clamped into `[0, durationUs]`. Returns `undefined` on invalid input so
 * Escape or invalid drafts cleanly cancel without mutating playhead or history.
 */
export function parseRationalTimecode(
  raw: string,
  frameRate: Rational,
  durationUs: number,
): number | undefined {
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  const rate = normalizeRationalFrameRate(frameRate);
  const fpsInt = Math.max(1, Math.round(rate.num / rate.den));
  const maxUs = Math.max(0, Math.round(durationUs));

  if (/^\d+$/.test(trimmed)) {
    const frames = Number(trimmed);
    if (!Number.isSafeInteger(frames) || frames < 0) return undefined;
    return Math.min(maxUs, frameStartUs(frames, rate));
  }

  const parts = trimmed.split(/[:;]/);
  if (parts.length !== 4 && parts.length !== 3) return undefined;
  if (!parts.every((p) => /^\d+$/.test(p))) return undefined;

  const [hh, mm, ss, ff] =
    parts.length === 4
      ? [Number(parts[0]), Number(parts[1]), Number(parts[2]), Number(parts[3])]
      : [0, Number(parts[0]), Number(parts[1]), Number(parts[2])];

  if (mm >= 60 || ss >= 60 || ff >= fpsInt) return undefined;
  const totalFrames = ((hh * 60 + mm) * 60 + ss) * fpsInt + ff;
  return Math.min(maxUs, frameStartUs(totalFrames, rate));
}

/**
 * Apply canonical I / O / Clear / Marker timeline shortcuts against the active composition.
 * - `i`: sets inclusive `inUs` on canonical rational frame; if `outUs !== undefined && outUs <= inUs`, clears stale `outUs`.
 * - `o`: sets exclusive `outUs` (one canonical frame after the playhead frame, clamped to `durationUs`) so the playhead frame is included inside `[inUs, outUs)`.
 * - `clear-range`: clears both `inUs` and `outUs` on the active composition.
 */
export function resolveTimelineRangeShortcut(
  current: TimelineRangeMarks,
  action: TimelineRangeShortcutKey,
  context: TimelineRangeShortcutContext,
): TimelineRangeShortcutResolution {
  const yieldReason = shouldYieldTimelineShortcut(context);
  if (yieldReason !== undefined) {
    return { handled: false, reason: yieldReason };
  }

  const rate = normalizeRationalFrameRate(context.frameRate);
  const maxUs = Math.max(0, Math.round(context.durationUs));
  const atUs = snapUsToCanonicalFrame(context.playheadUs, rate, maxUs);
  const baseMarks: TimelineRangeMarks =
    current.compositionId === context.activeCompositionId
      ? current
      : { compositionId: context.activeCompositionId };

  if (action === 'm') {
    return { handled: true, markerAtUs: atUs };
  }

  if (action === 'clear-range') {
    return {
      handled: true,
      nextMarks: { compositionId: context.activeCompositionId },
    };
  }

  if (action === 'i') {
    const outUs =
      baseMarks.outUs !== undefined && baseMarks.outUs > atUs ? baseMarks.outUs : undefined;
    return {
      handled: true,
      nextMarks: {
        compositionId: context.activeCompositionId,
        inUs: atUs,
        ...(outUs === undefined ? {} : { outUs }),
      },
    };
  }

  // `o` sets exclusive Out at the end of the current rational frame (frameIndex + 1), clamped to durationUs.
  const currentFrame = frameIndexAtUs(atUs, rate);
  const exclusiveOutUs = Math.min(maxUs, frameStartUs(currentFrame + 1, rate));
  const inUs =
    baseMarks.inUs !== undefined && baseMarks.inUs < exclusiveOutUs ? baseMarks.inUs : undefined;
  return {
    handled: true,
    nextMarks: {
      compositionId: context.activeCompositionId,
      ...(inUs === undefined ? {} : { inUs }),
      outUs: exclusiveOutUs,
    },
  };
}

/** Exact parent -> nested child time conversion so Monitor and Timeline labels match across nested offsets. */
export function mapParentTimeToNested(parentTimeUs: number, clock: NestedOccurrenceClock): number {
  const rate = clock.playbackRate ?? 1;
  return Math.max(0, Math.round(clock.childOffsetUs + (parentTimeUs - clock.parentStartUs) * rate));
}

/** Exact nested child -> parent time conversion. */
export function mapNestedTimeToParent(childTimeUs: number, clock: NestedOccurrenceClock): number {
  const rate = clock.playbackRate ?? 1;
  return Math.max(0, Math.round(clock.parentStartUs + (childTimeUs - clock.childOffsetUs) / rate));
}
