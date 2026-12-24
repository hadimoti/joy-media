import type { TimelineElementPresentationKind } from './timeline-element-kind.js';

export type TimelineClipChromeKind =
  TimelineElementPresentationKind | 'html' | 'transition' | 'composition';

export type TimelineClipPreviewMode =
  | 'filmstrip'
  | 'waveform'
  | 'text-snippet'
  | 'caption-line'
  | 'badge-bar'
  | 'scene-preview'
  | 'junction';

export interface TimelineClipKindGeometry {
  readonly kind: TimelineClipChromeKind;
  readonly heightPx: number;
  readonly headerHeightPx: number;
  readonly previewHeightPx: number;
  readonly previewMode: TimelineClipPreviewMode;
  readonly supportsStickyName: boolean;
}

/**
 * Per-kind timeline clip height, header, and preview geometry (5B-07).
 * Video/image/HTML/3D/overlay retain tall visual preview strips; audio gives space
 * to waveform silhouettes; text/caption/adjustment/effect/motion use compact header-led
 * rows; transition stays a compact junction bar.
 */
export const TIMELINE_CLIP_KIND_GEOMETRY: Readonly<
  Record<TimelineClipChromeKind, TimelineClipKindGeometry>
> = Object.freeze({
  video: {
    kind: 'video',
    heightPx: 54,
    headerHeightPx: 18,
    previewHeightPx: 36,
    previewMode: 'filmstrip',
    supportsStickyName: true,
  },
  image: {
    kind: 'image',
    heightPx: 48,
    headerHeightPx: 18,
    previewHeightPx: 30,
    previewMode: 'filmstrip',
    supportsStickyName: true,
  },
  overlay: {
    kind: 'overlay',
    heightPx: 48,
    headerHeightPx: 18,
    previewHeightPx: 30,
    previewMode: 'filmstrip',
    supportsStickyName: true,
  },
  composition: {
    kind: 'composition',
    heightPx: 54,
    headerHeightPx: 18,
    previewHeightPx: 36,
    previewMode: 'filmstrip',
    supportsStickyName: true,
  },
  audio: {
    kind: 'audio',
    heightPx: 46,
    headerHeightPx: 16,
    previewHeightPx: 30,
    previewMode: 'waveform',
    supportsStickyName: true,
  },
  text: {
    kind: 'text',
    heightPx: 30,
    headerHeightPx: 18,
    previewHeightPx: 12,
    previewMode: 'text-snippet',
    supportsStickyName: true,
  },
  caption: {
    kind: 'caption',
    heightPx: 28,
    headerHeightPx: 16,
    previewHeightPx: 12,
    previewMode: 'caption-line',
    supportsStickyName: true,
  },
  adjust: {
    kind: 'adjust',
    heightPx: 28,
    headerHeightPx: 18,
    previewHeightPx: 10,
    previewMode: 'badge-bar',
    supportsStickyName: true,
  },
  effect: {
    kind: 'effect',
    heightPx: 28,
    headerHeightPx: 18,
    previewHeightPx: 10,
    previewMode: 'badge-bar',
    supportsStickyName: true,
  },
  filter: {
    kind: 'filter',
    heightPx: 28,
    headerHeightPx: 18,
    previewHeightPx: 10,
    previewMode: 'badge-bar',
    supportsStickyName: true,
  },
  motion: {
    kind: 'motion',
    heightPx: 34,
    headerHeightPx: 18,
    previewHeightPx: 16,
    previewMode: 'scene-preview',
    supportsStickyName: true,
  },
  html: {
    kind: 'html',
    heightPx: 44,
    headerHeightPx: 18,
    previewHeightPx: 26,
    previewMode: 'scene-preview',
    supportsStickyName: true,
  },
  'html-scene': {
    kind: 'html-scene',
    heightPx: 44,
    headerHeightPx: 18,
    previewHeightPx: 26,
    previewMode: 'scene-preview',
    supportsStickyName: true,
  },
  scene3d: {
    kind: 'scene3d',
    heightPx: 48,
    headerHeightPx: 18,
    previewHeightPx: 30,
    previewMode: 'scene-preview',
    supportsStickyName: true,
  },
  transition: {
    kind: 'transition',
    heightPx: 24,
    headerHeightPx: 24,
    previewHeightPx: 0,
    previewMode: 'junction',
    supportsStickyName: false,
  },
});

export function timelineClipGeometryForKind(
  kind: TimelineClipChromeKind,
): TimelineClipKindGeometry {
  return Object.hasOwn(TIMELINE_CLIP_KIND_GEOMETRY, kind)
    ? TIMELINE_CLIP_KIND_GEOMETRY[kind]
    : TIMELINE_CLIP_KIND_GEOMETRY.video;
}

const NON_TIMED_SPEED_BADGE_KINDS: ReadonlySet<TimelineClipChromeKind> = new Set([
  'text',
  'caption',
  'image',
  'adjust',
  'effect',
  'filter',
]);

/** True only for timed media clips where a playback speed badge (e.g. `2×`) is meaningful (`BUG-P11-JC-21`). */
export function clipSupportsSpeedBadge(kind: TimelineClipChromeKind): boolean {
  return !NON_TIMED_SPEED_BADGE_KINDS.has(kind);
}

export interface ClipHeaderVisibility {
  readonly showIcon: boolean;
  readonly showName: boolean;
  readonly showBadge: boolean;
  readonly showFlags: boolean;
  readonly showDuration: boolean;
}

const ICON_MIN_PX = 20;
const NAME_MIN_PX = 52;
const BADGE_COST_PX = 42;
const FLAG_COST_PX = 18;
const DURATION_COST_PX = 44;

/**
 * Drops secondary metadata in strict priority order (duration -> flags -> speed badge -> name)
 * so narrow clips never overlap names/icons and never display raw IDs or clipped fragments.
 */
export function computeClipHeaderVisibility(
  widthPx: number,
  options: { readonly flagCount: number; readonly hasBadge: boolean },
): ClipHeaderVisibility {
  if (!Number.isFinite(widthPx) || widthPx < ICON_MIN_PX) {
    return {
      showIcon: widthPx >= 12,
      showName: false,
      showBadge: false,
      showFlags: false,
      showDuration: false,
    };
  }
  const showName = widthPx >= NAME_MIN_PX;
  if (!showName) {
    return {
      showIcon: true,
      showName: false,
      showBadge: false,
      showFlags: false,
      showDuration: false,
    };
  }
  let usedPx = NAME_MIN_PX + ICON_MIN_PX;
  const showBadge = options.hasBadge && widthPx >= usedPx + BADGE_COST_PX;
  if (showBadge) usedPx += BADGE_COST_PX;
  const flagsPx = Math.max(0, options.flagCount) * FLAG_COST_PX;
  const showFlags = options.flagCount > 0 && widthPx >= usedPx + flagsPx;
  if (showFlags) usedPx += flagsPx;
  const showDuration = widthPx >= usedPx + DURATION_COST_PX;
  return {
    showIcon: true,
    showName: true,
    showBadge,
    showFlags,
    showDuration,
  };
}

/**
 * Computes the sticky-left offset inside a clip when its left edge scrolls offscreen,
 * keeping the visible clip name pinned inside the viewport without crossing the clip's right edge.
 */
export function stickyClipNameOffsetPx(
  clipLeftPx: number,
  viewportScrollLeftPx: number,
  clipWidthPx: number,
  reservedTailPx = 48,
): number {
  if (
    !Number.isFinite(clipLeftPx) ||
    !Number.isFinite(viewportScrollLeftPx) ||
    !Number.isFinite(clipWidthPx) ||
    clipWidthPx <= 0
  ) {
    return 0;
  }
  const overhang = viewportScrollLeftPx - clipLeftPx;
  if (overhang <= 0) return 0;
  const maxOffset = Math.max(0, clipWidthPx - Math.max(0, reservedTailPx));
  return Math.min(overhang, maxOffset);
}

/**
 * Strips raw file extensions, internal IDs, and path prefixes so timeline headers
 * stay concise and free of raw metadata clutter.
 */
export function cleanTimelineClipDisplayName(
  rawName: string | undefined,
  fallback = 'Clip',
): string {
  if (rawName === undefined) return fallback;
  const trimmed = rawName.trim();
  if (trimmed.length === 0) return fallback;
  // Never leak raw sha/joylib/internal asset IDs directly onto clip headers.
  if (/^(joylib-[a-f0-9]{16,}|[a-f0-9]{32,})$/iu.test(trimmed)) return fallback;
  const basename = trimmed.replace(/^.*[\\/]/u, '');
  const withoutExt = basename.replace(/\.[a-z0-9]{2,5}$/iu, '').trim();
  return withoutExt.length > 0 ? withoutExt : fallback;
}
