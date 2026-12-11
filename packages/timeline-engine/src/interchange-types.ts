/**
 * Pure browser-safe rational timeline interchange model and helpers for @joy-media/timeline-engine.
 * Structurally identical to @joy-media/export-core's InterchangeTimelineDocument.
 */

export type InterchangeFormatId =
  'fcpxml-1.10' | 'xmeml-4' | 'xmeml-5' | 'otio' | 'otioz' | 'capcut' | 'jianying';

export interface InterchangeRational {
  readonly numerator: number;
  readonly denominator: number;
}

export type InterchangeIssueSeverity = 'info' | 'loss' | 'error';

export interface InterchangeIssue {
  readonly code: string;
  readonly path: string;
  readonly message: string;
  readonly severity?: InterchangeIssueSeverity;
  readonly effectName?: string;
  readonly assetId?: string;
  readonly referenceName?: string;
  readonly relinkHint?: string;
}

export interface InterchangeFidelityCounts {
  readonly tracks: number;
  readonly clips: number;
  readonly titles: number;
  readonly markers: number;
  readonly unsupportedEffects: number;
  readonly unresolvedMedia: number;
}

export interface InterchangeFidelityReport {
  readonly format: InterchangeFormatId;
  readonly direction: 'export' | 'import';
  readonly lossless: boolean;
  readonly counts: InterchangeFidelityCounts;
  readonly losses: readonly InterchangeIssue[];
  readonly knownOmissions: readonly string[];
}

export interface InterchangeTransform {
  readonly x: number;
  readonly y: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly rotationDeg: number;
  readonly anchorX?: number;
  readonly anchorY?: number;
  readonly opacity?: number;
}

export interface InterchangeMarker {
  readonly id: string;
  readonly timeUs: number;
  readonly durationUs?: number;
  readonly label: string;
  readonly note?: string;
  readonly color?: string;
  readonly kind?: 'marker' | 'chapter';
}

export interface InterchangeMediaAsset {
  readonly id: string;
  readonly kind: 'video' | 'audio' | 'image';
  readonly name: string;
  readonly relativePath?: string;
  readonly relinkHint?: string;
  readonly sha256?: string;
  readonly bytes?: number;
  readonly width?: number;
  readonly height?: number;
  readonly durationUs?: number;
  readonly frameRate?: InterchangeRational;
  readonly hasVideo?: boolean;
  readonly hasAudio?: boolean;
}

export interface InterchangeTitleStyle {
  readonly text: string;
  readonly fontFamily?: string;
  readonly fontSizePx?: number;
  readonly color?: string;
  readonly direction?: 'ltr' | 'rtl' | 'auto';
  readonly align?: 'start' | 'center' | 'end';
  readonly bold?: boolean;
  readonly italic?: boolean;
}

export interface InterchangeUnsupportedEffect {
  readonly name: string;
  readonly effectId?: string;
  readonly category: string;
}

export interface InterchangeTimelineClip {
  readonly id: string;
  readonly kind: 'video' | 'audio' | 'image' | 'title';
  readonly name: string;
  readonly assetId?: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly sourceInUs: number;
  readonly lane?: number;
  readonly role?: string;
  readonly gain?: number;
  readonly gainDb?: number;
  readonly pan?: number;
  readonly mute?: boolean;
  readonly enabled?: boolean;
  readonly playbackRate?: number;
  readonly reversed?: boolean;
  readonly transform?: InterchangeTransform;
  readonly title?: InterchangeTitleStyle;
  /** Clip-local markers measured in microseconds [0, clip.durationUs] relative to the clip's trimmed start. */
  readonly markers?: readonly InterchangeMarker[];
  readonly unsupportedEffects?: readonly InterchangeUnsupportedEffect[];
}

export interface InterchangeTimelineTrack {
  readonly id: string;
  readonly kind: 'video' | 'audio' | 'title';
  readonly name: string;
  readonly order: number;
  readonly lane?: number;
  readonly role?: string;
  readonly enabled: boolean;
  readonly locked: boolean;
  readonly muted?: boolean;
  readonly clips: readonly InterchangeTimelineClip[];
}

export interface InterchangeTimelineDocument {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly frameRate: InterchangeRational;
  readonly durationUs: number;
  readonly tcStartUs?: number;
  readonly dropFrame?: boolean;
  readonly assets: readonly InterchangeMediaAsset[];
  readonly tracks: readonly InterchangeTimelineTrack[];
  /** Timeline-global markers measured in microseconds [0, durationUs] relative to timeline start 0. */
  readonly markers: readonly InterchangeMarker[];
  readonly unsupportedEffects?: readonly {
    readonly name: string;
    readonly path: string;
    readonly reason: string;
  }[];
}

export const US_PER_SEC = 1_000_000n;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function hasMalformedSurrogates(value: string): boolean {
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value);
}

/** Validate and normalize a bundled draft media path strictly inside `./media/...` with no traversal segments. */
export function normalizeBundledMediaPath(rawPath: string): string | undefined {
  if (!rawPath || rawPath.includes('\0') || rawPath.includes('\\')) return undefined;
  const trimmed = rawPath.startsWith('./') ? rawPath.slice(2) : rawPath;
  if (!trimmed.startsWith('media/')) return undefined;
  const sub = trimmed.slice('media/'.length);
  if (!sub || sub.endsWith('/')) return undefined;
  const segments = sub.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..' || seg.includes(':'))) {
    return undefined;
  }
  return `./media/${segments.join('/')}`;
}

export function linearGainToDb(gain: number): number {
  if (!Number.isFinite(gain) || gain <= 0) return -96;
  const db = 20 * Math.log10(gain);
  return Math.max(-96, Math.round(db * 1000) / 1000);
}

export function dbToLinearGain(db: number): number {
  if (!Number.isFinite(db) || db <= -96) return 0;
  const linear = 10 ** (db / 20);
  return Math.round(linear * 1_000_000) / 1_000_000;
}

export function resolveEffectiveGain(
  clip: Pick<InterchangeTimelineClip, 'gain' | 'gainDb' | 'mute'>,
): {
  readonly linear: number;
  readonly db: number;
} {
  if (clip.mute === true) return { linear: 0, db: -96 };
  if (clip.gainDb !== undefined && Number.isFinite(clip.gainDb)) {
    return { linear: dbToLinearGain(clip.gainDb), db: clip.gainDb };
  }
  if (clip.gain !== undefined && Number.isFinite(clip.gain)) {
    const clamped = Math.max(0, clip.gain);
    return { linear: clamped, db: linearGainToDb(clamped) };
  }
  return { linear: 1, db: 0 };
}

export function inferTextDirection(text: string): 'ltr' | 'rtl' | 'auto' {
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (
      (cp >= 0x0590 && cp <= 0x08ff) ||
      (cp >= 0xfb50 && cp <= 0xfdff) ||
      (cp >= 0xfe70 && cp <= 0xfeff)
    ) {
      return 'rtl';
    }
    if ((cp >= 0x0041 && cp <= 0x005a) || (cp >= 0x0061 && cp <= 0x007a)) {
      return 'ltr';
    }
  }
  return 'auto';
}

export function buildFidelityReport(
  format: InterchangeFormatId,
  direction: 'export' | 'import',
  doc: InterchangeTimelineDocument,
  losses: readonly InterchangeIssue[],
  knownOmissions: readonly string[] = [],
): InterchangeFidelityReport {
  let clips = 0;
  let titles = 0;
  let clipMarkers = 0;
  let unsupportedEffects = doc.unsupportedEffects?.length ?? 0;
  for (const track of doc.tracks) {
    for (const clip of track.clips) {
      clips += 1;
      if (clip.kind === 'title') titles += 1;
      clipMarkers += clip.markers?.length ?? 0;
      unsupportedEffects += clip.unsupportedEffects?.length ?? 0;
    }
  }
  const unresolvedMedia = losses.filter(
    (issue) => issue.code === 'media-unresolved' || issue.code === 'reference-identity-unverified',
  ).length;
  return {
    format,
    direction,
    lossless: losses.length === 0,
    counts: {
      tracks: doc.tracks.length,
      clips,
      titles,
      markers: doc.markers.length + clipMarkers,
      unsupportedEffects,
      unresolvedMedia,
    },
    losses,
    knownOmissions,
  };
}
