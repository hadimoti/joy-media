import {
  buildFidelityReport,
  inferTextDirection,
  isRecord,
  linearGainToDb,
  normalizeBundledMediaPath,
  resolveEffectiveGain,
  US_PER_SEC,
  type InterchangeFidelityReport,
  type InterchangeIssue,
  type InterchangeMarker,
  type InterchangeMediaAsset,
  type InterchangeRational,
  type InterchangeTimelineClip,
  type InterchangeTimelineDocument,
  type InterchangeTimelineTrack,
  type InterchangeTransform,
} from './interchange-types.js';

export interface OtioBakedOverlayAssetRef {
  readonly clipId: string;
  readonly assetId: string;
  readonly name: string;
  readonly relativePath: string;
  readonly absolutePath?: string | undefined;
  readonly width: number;
  readonly height: number;
  readonly durationUs: number;
  readonly frameRate: InterchangeRational;
  readonly hasAlpha: true;
  readonly hasAudio?: boolean | undefined;
  readonly codec: 'prores4444';
  readonly sourcePlateAssetId?: string | undefined;
  readonly sourcePlateClipName?: string | undefined;
}

export interface OtioExportOptions {
  readonly clipSchema?: 'Clip.1' | 'Clip.2';
  /** Emit RationalTime.1 using timeline frame rate (`rate: fps`) instead of microseconds (`rate: 1_000_000`). */
  readonly timebaseMode?: 'microseconds' | 'frame-rate';
  /** Shorthand alias for `timebaseMode: 'frame-rate'`. */
  readonly useFrameRate?: boolean;
  /**
   * Emit plain filesystem paths for `ExternalReference.1.target_url` (never `file://`),
   * avoiding Kdenlive's `QUrl::fromLocalFile` double-prefix bug. Defaults to `true`.
   */
  readonly plainFilesystemTargetUrl?: boolean;
  /** Baked ProRes 4444 alpha overlay sidecars keyed by clip ID. */
  readonly bakedOverlayAssets?: Readonly<Record<string, OtioBakedOverlayAssetRef>>;
  /** Keep original source plates on a disabled video track beneath baked composite clips. */
  readonly includeDisabledSourcePlateTrack?: boolean;
}

export type OtioTimelineExportResult =
  | {
      readonly ok: true;
      readonly otio: Record<string, unknown>;
      readonly fidelityReport: InterchangeFidelityReport;
      readonly losses: readonly InterchangeIssue[];
    }
  | {
      readonly ok: false;
      readonly losses: readonly InterchangeIssue[];
    };

export type OtioTimelineImportResult =
  | {
      readonly ok: true;
      readonly document: InterchangeTimelineDocument;
      readonly fidelityReport: InterchangeFidelityReport;
      readonly losses: readonly InterchangeIssue[];
    }
  | {
      readonly ok: false;
      readonly losses: readonly InterchangeIssue[];
    };

function makeRationalTime(value: number, rate: number): Record<string, unknown> {
  return { OTIO_SCHEMA: 'RationalTime.1', value, rate };
}

function usToFrameValue(us: number, rate: InterchangeRational): number {
  const safeUs = Math.max(0, Math.round(us));
  const num = BigInt(rate.numerator);
  const step = US_PER_SEC * BigInt(rate.denominator);
  return Number((BigInt(safeUs) * num + step / 2n) / step);
}

function makeTimeForMode(
  us: number,
  frameRate: InterchangeRational,
  useFrameRate: boolean,
): Record<string, unknown> {
  if (!useFrameRate) return makeRationalTime(us, 1_000_000);
  const fps = frameRate.numerator / frameRate.denominator;
  return makeRationalTime(usToFrameValue(us, frameRate), fps);
}

function makeTimeRange(
  startUs: number,
  durationUs: number,
  frameRate?: InterchangeRational,
  useFrameRate = false,
): Record<string, unknown> {
  if (useFrameRate && frameRate !== undefined) {
    return {
      OTIO_SCHEMA: 'TimeRange.1',
      start_time: makeTimeForMode(startUs, frameRate, true),
      duration: makeTimeForMode(durationUs, frameRate, true),
    };
  }
  return {
    OTIO_SCHEMA: 'TimeRange.1',
    start_time: makeRationalTime(startUs, 1_000_000),
    duration: makeRationalTime(durationUs, 1_000_000),
  };
}

/**
 * Normalize an OTIO `target_url` to a plain filesystem path (never `file://`), matching
 * OpenFilm `otio.mjs` so Kdenlive's `OtioImport::resolveFile` opens files without joining
 * `file:///...` as a literal relative segment.
 */
function normalizePlainFilesystemTargetUrl(rawUrl: string, plainFilesystem: boolean): string {
  if (!plainFilesystem || !/^file:\/\//iu.test(rawUrl)) return rawUrl;
  const withoutScheme = rawUrl.replace(/^file:\/\/localhost/iu, '').replace(/^file:\/\//iu, '');
  let decoded = withoutScheme;
  try {
    decoded = decodeURIComponent(withoutScheme);
  } catch {
    decoded = withoutScheme;
  }
  // Strip leading slash before Windows drive letters (`file:///C:/foo` -> `C:/foo`).
  return /^\/[A-Za-z]:\//u.test(decoded) ? decoded.slice(1) : decoded;
}

function applyOtioBakedOverlays(
  doc: InterchangeTimelineDocument,
  options: OtioExportOptions = {},
): InterchangeTimelineDocument {
  const bakedMap = options.bakedOverlayAssets;
  if (!bakedMap || Object.keys(bakedMap).length === 0) return doc;

  const assetsById = new Map<string, InterchangeMediaAsset>(
    doc.assets.map((asset) => [asset.id, asset] as const),
  );
  const disabledPlateClips: InterchangeTimelineClip[] = [];
  let minVideoOrder = Number.POSITIVE_INFINITY;
  let anyReplaced = false;

  const updatedTracks: InterchangeTimelineTrack[] = doc.tracks.map((track) => {
    if (track.kind === 'video' || track.kind === 'title') {
      minVideoOrder = Math.min(minVideoOrder, track.order);
    }
    let trackReplaced = false;
    const updatedClips = track.clips.map((clip): InterchangeTimelineClip => {
      const baked = bakedMap[clip.id];
      if (!baked) return clip;
      anyReplaced = true;
      trackReplaced = true;
      if (!assetsById.has(baked.assetId)) {
        assetsById.set(baked.assetId, {
          id: baked.assetId,
          kind: 'video',
          name: baked.name,
          relativePath: baked.relativePath,
          width: baked.width,
          height: baked.height,
          durationUs: baked.durationUs,
          frameRate: baked.frameRate,
          hasVideo: true,
          hasAudio: baked.hasAudio ?? false,
        });
      }
      if (options.includeDisabledSourcePlateTrack) {
        const plateAssetId = baked.sourcePlateAssetId ?? clip.assetId;
        if (plateAssetId !== undefined) {
          disabledPlateClips.push({
            ...clip,
            id: `${clip.id}-source-plate`,
            kind: clip.kind === 'title' ? 'video' : clip.kind,
            name: baked.sourcePlateClipName
              ? `${baked.sourcePlateClipName} (Source Plate)`
              : `${clip.name} (Source Plate)`,
            assetId: plateAssetId,
            enabled: false,
          });
        }
      }
      return {
        ...clip,
        kind: 'video',
        assetId: baked.assetId,
        sourceInUs: 0,
      };
    });
    if (!trackReplaced) return track;
    return {
      ...track,
      kind: track.kind === 'title' ? 'video' : track.kind,
      clips: updatedClips,
    };
  });

  if (!anyReplaced) return doc;

  const tracksWithPlates: InterchangeTimelineTrack[] =
    options.includeDisabledSourcePlateTrack && disabledPlateClips.length > 0
      ? [
          {
            id: 'track-source-plates-disabled',
            kind: 'video',
            name: 'Source Plates (Disabled)',
            order: Number.isFinite(minVideoOrder) ? minVideoOrder - 1 : -1,
            enabled: false,
            locked: false,
            clips: disabledPlateClips,
          },
          ...updatedTracks,
        ]
      : updatedTracks;

  return {
    ...doc,
    assets: [...assetsById.values()],
    tracks: tracksWithPlates,
  };
}

function matchStandardNtscRational(rate: number): InterchangeRational | undefined {
  const candidates: readonly InterchangeRational[] = [
    { numerator: 24000, denominator: 1001 },
    { numerator: 30000, denominator: 1001 },
    { numerator: 60000, denominator: 1001 },
  ];
  for (const c of candidates) {
    if (Math.abs(rate - c.numerator / c.denominator) < 1e-4) return c;
  }
  return undefined;
}

function readRationalTimeUs(
  raw: unknown,
  path: string,
  losses: InterchangeIssue[],
  positive = false,
): { readonly us: number; readonly rateNum?: number; readonly rateDen?: number } | undefined {
  if (!isRecord(raw) || raw.OTIO_SCHEMA !== 'RationalTime.1') return undefined;
  const value = raw.value;
  const rate = raw.rate;
  if (
    typeof value !== 'number' ||
    typeof rate !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isFinite(rate) ||
    rate <= 0
  ) {
    return undefined;
  }
  if (value < 0 || (positive && value === 0)) return undefined;

  if (Number.isSafeInteger(value) && Number.isSafeInteger(rate)) {
    const bigVal = BigInt(value);
    const bigRate = BigInt(rate);
    const scaled = bigVal * US_PER_SEC;
    const rounded = scaled % bigRate !== 0n;
    const usBig = (scaled + bigRate / 2n) / bigRate;
    if (usBig > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
    if (rounded) {
      losses.push({
        code: 'time-quantized',
        path,
        message: `RationalTime(${value}, ${rate}) rounded to integer microseconds.`,
      });
    }
    return { us: Math.max(positive ? 1 : 0, Number(usBig)), rateNum: rate, rateDen: 1 };
  }

  const ntsc = matchStandardNtscRational(rate);
  if (ntsc && Number.isSafeInteger(value)) {
    const bigNum = BigInt(ntsc.numerator);
    const bigDen = BigInt(ntsc.denominator);
    const scaled = BigInt(value) * bigDen * US_PER_SEC;
    const rounded = scaled % bigNum !== 0n;
    const usBig = (scaled + bigNum / 2n) / bigNum;
    if (usBig > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
    if (rounded) {
      losses.push({
        code: 'time-quantized',
        path,
        message: `NTSC RationalTime(${value}, ${rate}) quantized to integer microseconds.`,
      });
    }
    return {
      us: Math.max(positive ? 1 : 0, Number(usBig)),
      rateNum: ntsc.numerator,
      rateDen: ntsc.denominator,
    };
  }

  const exact = (value / rate) * 1_000_000;
  const us = Math.max(positive ? 1 : 0, Math.round(exact));
  if (Math.abs(exact - us) > 1e-6) {
    losses.push({
      code: 'time-quantized',
      path,
      message: `RationalTime(${value}, ${rate}) quantized to integer microseconds.`,
    });
  }
  return { us };
}

function readMarkers(
  rawMarkers: unknown,
  offsetUs: number,
  counter: { value: number },
  losses: InterchangeIssue[],
  path: string,
): InterchangeMarker[] {
  if (!Array.isArray(rawMarkers)) return [];
  const markers: InterchangeMarker[] = [];
  for (let i = 0; i < rawMarkers.length; i++) {
    const raw = rawMarkers[i];
    if (!isRecord(raw) || (raw.OTIO_SCHEMA !== 'Marker.2' && raw.OTIO_SCHEMA !== 'Marker.1'))
      continue;
    const range = raw.marked_range;
    if (!isRecord(range) || range.OTIO_SCHEMA !== 'TimeRange.1') continue;
    const start = readRationalTimeUs(range.start_time, `${path}[${i}].start_time`, losses, false);
    const dur = readRationalTimeUs(range.duration, `${path}[${i}].duration`, losses, false);
    if (!start) continue;
    const meta = isRecord(raw.metadata) ? raw.metadata : undefined;
    const label =
      typeof raw.name === 'string' && raw.name.length > 0
        ? raw.name
        : typeof raw.comment === 'string' && raw.comment.length > 0
          ? raw.comment
          : 'Marker';
    const note =
      typeof meta?.note === 'string'
        ? meta.note
        : typeof raw.comment === 'string' && raw.comment.length > 0 && raw.comment !== label
          ? raw.comment
          : undefined;
    markers.push({
      id: `otio-marker-${++counter.value}`,
      timeUs: Math.max(0, start.us - offsetUs),
      ...(dur && dur.us > 0 ? { durationUs: dur.us } : {}),
      label,
      ...(note ? { note } : {}),
      ...(typeof raw.color === 'string' ? { color: raw.color } : {}),
      kind: meta?.kind === 'chapter' ? 'chapter' : 'marker',
    });
  }
  return markers;
}

function makeOtioMarkers(
  markers: readonly InterchangeMarker[],
  offsetUs = 0,
  frameRate?: InterchangeRational,
  useFrameRate = false,
): Record<string, unknown>[] {
  return markers.map((marker) => ({
    OTIO_SCHEMA: 'Marker.2',
    name: marker.label,
    comment: marker.note && marker.note.length > 0 ? marker.note : marker.label,
    marked_range: makeTimeRange(
      Math.max(0, offsetUs + marker.timeUs),
      marker.durationUs ?? 0,
      frameRate,
      useFrameRate,
    ),
    color: marker.color ?? 'GREEN',
    metadata: {
      ...(marker.note ? { note: marker.note } : {}),
      ...(marker.kind ? { kind: marker.kind } : {}),
    },
  }));
}

/** Export a multi-track rational timeline (Video/Audio/Titles, Clip.1 or Clip.2, gaps, markers) to OpenTimelineIO JSON. */
export function exportOtioTimeline(
  rawDoc: InterchangeTimelineDocument,
  options: OtioExportOptions = {},
): OtioTimelineExportResult {
  if (
    !isRecord(rawDoc) ||
    typeof rawDoc.name !== 'string' ||
    !rawDoc.name ||
    !Number.isSafeInteger(rawDoc.width) ||
    rawDoc.width < 1 ||
    !Number.isSafeInteger(rawDoc.height) ||
    rawDoc.height < 1 ||
    !isRecord(rawDoc.frameRate) ||
    !Number.isSafeInteger(rawDoc.frameRate.numerator) ||
    rawDoc.frameRate.numerator < 1 ||
    !Number.isSafeInteger(rawDoc.frameRate.denominator) ||
    rawDoc.frameRate.denominator < 1 ||
    !Array.isArray(rawDoc.assets) ||
    !Array.isArray(rawDoc.tracks) ||
    !Array.isArray(rawDoc.markers)
  ) {
    return {
      ok: false,
      losses: [
        {
          code: 'invalid-input',
          path: '$',
          severity: 'error',
          message: 'Expected a valid interchange timeline document.',
        },
      ],
    };
  }

  const doc = applyOtioBakedOverlays(rawDoc, options);
  const clipSchema = options.clipSchema ?? 'Clip.2';
  const useFrameRate = options.useFrameRate === true || options.timebaseMode === 'frame-rate';
  const plainFilesystemTargetUrl = options.plainFilesystemTargetUrl !== false;
  const losses: InterchangeIssue[] = [];
  const assetById = new Map(doc.assets.map((asset) => [asset.id, asset] as const));

  const otioTracks = doc.tracks.map((track, ti) => {
    const children: Record<string, unknown>[] = [];
    const sorted = [...track.clips].sort(
      (a, b) => a.startUs - b.startUs || a.id.localeCompare(b.id),
    );
    let cursor = 0;

    for (let ci = 0; ci < sorted.length; ci++) {
      const clip = sorted[ci]!;
      const path = `$.tracks[${ti}].clips[${ci}]`;
      if (clip.startUs > cursor) {
        children.push({
          OTIO_SCHEMA: 'Gap.1',
          name: 'Gap',
          source_range: makeTimeRange(0, clip.startUs - cursor, doc.frameRate, useFrameRate),
          metadata: {},
          effects: [],
          markers: [],
        });
        cursor = clip.startUs;
      } else if (clip.startUs < cursor) {
        losses.push({
          code: 'otio-track-overlap',
          path,
          message: `Clip "${clip.id}" overlaps prior clip on track "${track.name}" and was clamped forward in sequential OTIO Track.`,
        });
      }

      const effects: Record<string, unknown>[] = [];
      if (clip.transform) {
        effects.push({
          OTIO_SCHEMA: 'Effect.1',
          name: 'Transform',
          effect_name: 'Transform',
          metadata: { ...clip.transform },
        });
      }
      const gain = resolveEffectiveGain(clip);
      if (gain.linear !== 1 || clip.mute === true) {
        effects.push({
          OTIO_SCHEMA: 'Effect.1',
          name: 'AudioGain',
          effect_name: 'AudioGain',
          metadata: { gain: gain.linear, gainDb: gain.db, mute: Boolean(clip.mute) },
        });
      }
      if (clip.kind === 'title' && clip.title) {
        effects.push({
          OTIO_SCHEMA: 'Effect.1',
          name: 'Title',
          effect_name: 'Title',
          metadata: { ...clip.title },
        });
      }
      if (clip.playbackRate !== undefined && clip.playbackRate !== 1) {
        effects.push({
          OTIO_SCHEMA: 'LinearTimeWarp.1',
          name: 'LinearTimeWarp',
          effect_name: 'LinearTimeWarp',
          time_scalar: clip.playbackRate,
          metadata: {},
        });
      }
      if (clip.reversed === true) {
        losses.push({
          code: 'reverse-effect-unsupported',
          path,
          effectName: 'reversed',
          message: `Clip "${clip.id}" reverse direction is not natively supported by OTIO LinearTimeWarp in this subset.`,
        });
      }
      for (const eff of clip.unsupportedEffects ?? []) {
        losses.push({
          code: 'unsupported-effect',
          path,
          effectName: eff.name,
          message: `Effect "${eff.name}" (${eff.category}) is not natively portable in OTIO.`,
        });
      }

      const asset = clip.assetId ? assetById.get(clip.assetId) : undefined;
      const rawTargetUrl = asset?.relativePath ?? asset?.relinkHint;
      const targetUrl =
        rawTargetUrl !== undefined
          ? normalizePlainFilesystemTargetUrl(rawTargetUrl, plainFilesystemTargetUrl)
          : undefined;
      const clipRate = asset?.frameRate ?? doc.frameRate;
      let mediaRef: Record<string, unknown>;
      if (clip.kind === 'title') {
        mediaRef = {
          OTIO_SCHEMA: 'GeneratorReference.1',
          name: clip.name,
          generator_kind: 'Title',
          metadata: { ...clip.title },
        };
      } else if (targetUrl) {
        mediaRef = {
          OTIO_SCHEMA: 'ExternalReference.1',
          name: asset?.name ?? clip.assetId ?? clip.name,
          target_url: targetUrl,
          ...(asset?.durationUs !== undefined
            ? { available_range: makeTimeRange(0, asset.durationUs, clipRate, useFrameRate) }
            : {}),
          metadata: {},
        };
        if (!asset?.relativePath) {
          losses.push({
            code: 'media-unresolved',
            path: `${path}.assetId`,
            ...(asset?.id ? { assetId: asset.id } : {}),
            relinkHint: targetUrl,
            message: `OTIO ExternalReference "${asset?.name ?? targetUrl}" points to an external hint rather than bundled media.`,
          });
        }
      } else {
        mediaRef = {
          OTIO_SCHEMA: 'MissingReference.1',
          name: asset?.name ?? clip.assetId ?? clip.name,
          metadata: {},
        };
        const missingAssetId = asset?.id ?? clip.assetId;
        losses.push({
          code: 'media-unresolved',
          path: `${path}.assetId`,
          ...(missingAssetId ? { assetId: missingAssetId } : {}),
          referenceName: asset?.name ?? clip.assetId ?? clip.name,
          message: `OTIO clip "${clip.id}" has no media location and uses MissingReference.1.`,
        });
      }

      const baseClip: Record<string, unknown> = {
        OTIO_SCHEMA: clipSchema,
        name: clip.name,
        source_range: makeTimeRange(clip.sourceInUs, clip.durationUs, clipRate, useFrameRate),
        enabled: clip.enabled ?? true,
        effects,
        markers: makeOtioMarkers(clip.markers ?? [], clip.sourceInUs, clipRate, useFrameRate),
        metadata: {
          ...(clip.id ? { joyClipId: clip.id } : {}),
          ...(clip.role ? { role: clip.role } : {}),
        },
      };
      if (clipSchema === 'Clip.1') {
        baseClip.media_reference = mediaRef;
      } else {
        baseClip.media_references = { DEFAULT_MEDIA: mediaRef };
        baseClip.active_media_reference_key = 'DEFAULT_MEDIA';
      }
      children.push(baseClip);
      cursor = Math.max(cursor, clip.startUs + clip.durationUs);
    }

    return {
      OTIO_SCHEMA: 'Track.1',
      name: track.name,
      kind: track.kind === 'audio' ? 'Audio' : 'Video',
      enabled: track.enabled,
      metadata: {
        joyTrackId: track.id,
        order: track.order,
        locked: track.locked,
        ...(track.lane !== undefined ? { lane: track.lane } : {}),
        ...(track.role ? { role: track.role } : {}),
      },
      children,
      effects: [],
      markers: [],
    };
  });

  for (const eff of doc.unsupportedEffects ?? []) {
    losses.push({
      code: 'unsupported-effect',
      path: eff.path,
      effectName: eff.name,
      message: eff.reason,
    });
  }

  const maxClipEndUs = doc.tracks.reduce(
    (max, track) =>
      Math.max(max, ...track.clips.map((c: InterchangeTimelineClip) => c.startUs + c.durationUs)),
    0,
  );
  const stackDurationUs = Math.max(doc.durationUs, maxClipEndUs);
  const timelineMarkers = makeOtioMarkers(doc.markers, 0, doc.frameRate, useFrameRate);
  const stackMarkers = makeOtioMarkers(doc.markers, 0, doc.frameRate, useFrameRate);

  const otio: Record<string, unknown> = {
    OTIO_SCHEMA: 'Timeline.1',
    name: doc.name,
    global_start_time: doc.tcStartUs
      ? makeTimeForMode(doc.tcStartUs, doc.frameRate, useFrameRate)
      : useFrameRate
        ? makeTimeForMode(0, doc.frameRate, true)
        : null,
    // Mirror sequence markers on both Timeline.1 and Stack.1: Kdenlive reads Stack.1.markers,
    // while standard OTIO tools read Timeline.1.markers.
    markers: timelineMarkers,
    metadata: {
      joy: {
        width: doc.width,
        height: doc.height,
        frameRate: doc.frameRate,
        durationUs: stackDurationUs,
        ...(doc.dropFrame ? { dropFrame: true } : {}),
      },
    },
    tracks: {
      OTIO_SCHEMA: 'Stack.1',
      name: 'tracks',
      source_range: makeTimeRange(0, stackDurationUs, doc.frameRate, useFrameRate),
      children: otioTracks,
      effects: [],
      markers: stackMarkers,
    },
  };

  const fidelityReport = buildFidelityReport('otio', 'export', doc, losses, [
    'OTIO Timeline.1 stores rational cuts, tracks, Gap.1, Marker.2, and ExternalReference/MissingReference; JOY transforms/gain/titles are stored in Effect.1 metadata.',
  ]);
  return { ok: true, otio, fidelityReport, losses };
}

/** Import general OpenTimelineIO JSON (Clip.1 & Clip.2, ExternalReference.1 & MissingReference.1, Video/Audio tracks, Gaps, Markers, RationalTime). */
export function importOtioTimeline(input: unknown): OtioTimelineImportResult {
  if (!isRecord(input) || input.OTIO_SCHEMA !== 'Timeline.1') {
    return {
      ok: false,
      losses: [
        {
          code: 'invalid-otio',
          path: '$',
          severity: 'error',
          message: 'Expected OTIO Timeline.1 root object.',
        },
      ],
    };
  }
  const stack = input.tracks;
  if (!isRecord(stack) || stack.OTIO_SCHEMA !== 'Stack.1' || !Array.isArray(stack.children)) {
    return {
      ok: false,
      losses: [
        {
          code: 'invalid-otio-stack',
          path: '$.tracks',
          severity: 'error',
          message: 'Expected OTIO Stack.1 tracks container.',
        },
      ],
    };
  }

  const losses: InterchangeIssue[] = [];
  const markerCounter = { value: 0 };
  const timelineMeta =
    isRecord(input.metadata) && isRecord(input.metadata.joy) ? input.metadata.joy : undefined;

  const width =
    typeof timelineMeta?.width === 'number' &&
    Number.isSafeInteger(timelineMeta.width) &&
    timelineMeta.width > 0
      ? timelineMeta.width
      : 1920;
  const height =
    typeof timelineMeta?.height === 'number' &&
    Number.isSafeInteger(timelineMeta.height) &&
    timelineMeta.height > 0
      ? timelineMeta.height
      : 1080;
  let frameRate: InterchangeRational = { numerator: 30, denominator: 1 };
  if (
    isRecord(timelineMeta?.frameRate) &&
    typeof timelineMeta.frameRate.numerator === 'number' &&
    typeof timelineMeta.frameRate.denominator === 'number' &&
    Number.isSafeInteger(timelineMeta.frameRate.numerator) &&
    Number.isSafeInteger(timelineMeta.frameRate.denominator) &&
    timelineMeta.frameRate.numerator > 0 &&
    timelineMeta.frameRate.denominator > 0
  ) {
    frameRate = {
      numerator: timelineMeta.frameRate.numerator,
      denominator: timelineMeta.frameRate.denominator,
    };
  }

  const globalStart = input.global_start_time
    ? readRationalTimeUs(input.global_start_time, '$.global_start_time', losses, false)
    : undefined;
  const tcStartUs = globalStart?.us ?? 0;

  const assets = new Map<string, InterchangeMediaAsset>();
  const assetByHintKey = new Map<string, string>();
  const tracks: InterchangeTimelineTrack[] = [];

  for (let ti = 0; ti < stack.children.length; ti++) {
    const rawTrack: unknown = stack.children[ti];
    const trackPath = `$.tracks.children[${ti}]`;
    if (
      !isRecord(rawTrack) ||
      rawTrack.OTIO_SCHEMA !== 'Track.1' ||
      !Array.isArray(rawTrack.children)
    ) {
      losses.push({
        code: 'unsupported-stack-child',
        path: trackPath,
        message: `Unsupported OTIO stack child at ${trackPath} was skipped.`,
      });
      continue;
    }

    const trackKindRaw = rawTrack.kind;
    if (trackKindRaw !== 'Video' && trackKindRaw !== 'Audio') {
      losses.push({
        code: 'unsupported-track-kind',
        path: `${trackPath}.kind`,
        message: `Unsupported OTIO track kind "${String(trackKindRaw)}" skipped.`,
      });
      continue;
    }
    const trackMeta = isRecord(rawTrack.metadata) ? rawTrack.metadata : undefined;
    const isAudio = trackKindRaw === 'Audio';
    const clips: InterchangeTimelineClip[] = [];
    let cursor = 0;

    for (let ci = 0; ci < rawTrack.children.length; ci++) {
      const rawChild: unknown = rawTrack.children[ci];
      const childPath = `${trackPath}.children[${ci}]`;
      if (!isRecord(rawChild) || typeof rawChild.OTIO_SCHEMA !== 'string') {
        losses.push({
          code: 'invalid-otio-item',
          path: childPath,
          message: 'Skipped non-object OTIO track child.',
        });
        continue;
      }

      if (rawChild.OTIO_SCHEMA === 'Gap.1') {
        const range = isRecord(rawChild.source_range) ? rawChild.source_range : undefined;
        const dur = range
          ? readRationalTimeUs(range.duration, `${childPath}.source_range.duration`, losses, false)
          : undefined;
        cursor += dur?.us ?? 0;
        continue;
      }

      if (rawChild.OTIO_SCHEMA === 'Transition.1') {
        const trName =
          typeof rawChild.name === 'string' && rawChild.name ? rawChild.name : 'Transition';
        losses.push({
          code: 'unsupported-transition',
          path: childPath,
          effectName: trName,
          message: `OTIO Transition.1 "${trName}" is not imported as an active transition.`,
        });
        continue;
      }

      if (rawChild.OTIO_SCHEMA !== 'Clip.1' && rawChild.OTIO_SCHEMA !== 'Clip.2') {
        losses.push({
          code: 'unsupported-otio-item',
          path: childPath,
          effectName: rawChild.OTIO_SCHEMA,
          message: `Unsupported OTIO item schema "${rawChild.OTIO_SCHEMA}" skipped.`,
        });
        continue;
      }

      // Resolve source_range or available_range
      let activeRef: Record<string, unknown> | undefined;
      if (rawChild.OTIO_SCHEMA === 'Clip.2' && isRecord(rawChild.media_references)) {
        const key =
          typeof rawChild.active_media_reference_key === 'string'
            ? rawChild.active_media_reference_key
            : 'DEFAULT_MEDIA';
        const candidate = rawChild.media_references[key];
        if (isRecord(candidate)) activeRef = candidate;
      }
      if (!activeRef && isRecord(rawChild.media_reference)) {
        activeRef = rawChild.media_reference;
      }
      if (!activeRef && isRecord(rawChild.media_references)) {
        const firstKey = Object.keys(rawChild.media_references)[0];
        if (firstKey && isRecord(rawChild.media_references[firstKey])) {
          activeRef = rawChild.media_references[firstKey] as Record<string, unknown>;
        }
      }

      const range = isRecord(rawChild.source_range)
        ? rawChild.source_range
        : activeRef && isRecord(activeRef.available_range)
          ? activeRef.available_range
          : undefined;
      if (!range || range.OTIO_SCHEMA !== 'TimeRange.1') {
        losses.push({
          code: 'missing-source-range',
          path: childPath,
          message: 'OTIO clip missing valid TimeRange.1 source_range.',
        });
        continue;
      }
      const startTime = readRationalTimeUs(
        range.start_time,
        `${childPath}.source_range.start_time`,
        losses,
        false,
      );
      const durTime = readRationalTimeUs(
        range.duration,
        `${childPath}.source_range.duration`,
        losses,
        true,
      );
      if (!startTime || !durTime) {
        losses.push({
          code: 'invalid-time-range',
          path: childPath,
          message: 'OTIO clip has invalid RationalTime source_range.',
        });
        continue;
      }
      if (
        frameRate.numerator === 30 &&
        frameRate.denominator === 1 &&
        durTime.rateNum !== undefined &&
        durTime.rateDen !== undefined &&
        durTime.rateNum !== 1_000_000
      ) {
        frameRate = { numerator: durTime.rateNum, denominator: durTime.rateDen };
      }

      const clipMeta = isRecord(rawChild.metadata) ? rawChild.metadata : undefined;
      const clipName =
        typeof rawChild.name === 'string' && rawChild.name.length > 0
          ? rawChild.name
          : `clip-${ti}-${ci}`;
      const clipId =
        typeof clipMeta?.joyClipId === 'string' && clipMeta.joyClipId.length > 0
          ? clipMeta.joyClipId
          : `${ti}-${ci}-${clipName}`;

      // Parse effects
      let transform: InterchangeTransform | undefined;
      let gain: number | undefined;
      let gainDb: number | undefined;
      let mute: boolean | undefined;
      let playbackRate: number | undefined;
      let titleStyle: InterchangeTimelineClip['title'];
      const unsupportedEffects: Array<{ readonly name: string; readonly category: string }> = [];

      if (Array.isArray(rawChild.effects)) {
        for (let ei = 0; ei < rawChild.effects.length; ei++) {
          const eff = rawChild.effects[ei];
          if (!isRecord(eff)) continue;
          const effSchema = typeof eff.OTIO_SCHEMA === 'string' ? eff.OTIO_SCHEMA : 'Effect.1';
          const effName =
            typeof eff.effect_name === 'string'
              ? eff.effect_name
              : typeof eff.name === 'string'
                ? eff.name
                : effSchema;
          const effMeta = isRecord(eff.metadata) ? eff.metadata : undefined;

          if (
            effSchema === 'LinearTimeWarp.1' &&
            typeof eff.time_scalar === 'number' &&
            Number.isFinite(eff.time_scalar)
          ) {
            if (eff.time_scalar < 0) {
              losses.push({
                code: 'reverse-effect-unsupported',
                path: `${childPath}.effects[${ei}]`,
                effectName: effName,
                message: 'Negative OTIO LinearTimeWarp time_scalar is unsupported.',
              });
            } else {
              playbackRate = eff.time_scalar;
            }
          } else if (effName === 'Transform' && effMeta) {
            const x = typeof effMeta.x === 'number' && Number.isFinite(effMeta.x) ? effMeta.x : 0;
            const y = typeof effMeta.y === 'number' && Number.isFinite(effMeta.y) ? effMeta.y : 0;
            const scaleX =
              typeof effMeta.scaleX === 'number' && effMeta.scaleX > 0 ? effMeta.scaleX : 1;
            const scaleY =
              typeof effMeta.scaleY === 'number' && effMeta.scaleY > 0 ? effMeta.scaleY : 1;
            const rotationDeg =
              typeof effMeta.rotationDeg === 'number' && Number.isFinite(effMeta.rotationDeg)
                ? effMeta.rotationDeg
                : 0;
            transform = {
              x,
              y,
              scaleX,
              scaleY,
              rotationDeg,
              ...(typeof effMeta.anchorX === 'number' ? { anchorX: effMeta.anchorX } : {}),
              ...(typeof effMeta.anchorY === 'number' ? { anchorY: effMeta.anchorY } : {}),
              ...(typeof effMeta.opacity === 'number' ? { opacity: effMeta.opacity } : {}),
            };
          } else if (effName === 'AudioGain' && effMeta) {
            if (
              typeof effMeta.gain === 'number' &&
              Number.isFinite(effMeta.gain) &&
              effMeta.gain >= 0
            ) {
              gain = effMeta.gain;
              gainDb = linearGainToDb(gain);
            }
            if (typeof effMeta.mute === 'boolean') mute = effMeta.mute;
          } else if (effName === 'Title' && effMeta && typeof effMeta.text === 'string') {
            titleStyle = {
              text: effMeta.text,
              ...(typeof effMeta.fontFamily === 'string' ? { fontFamily: effMeta.fontFamily } : {}),
              ...(typeof effMeta.fontSizePx === 'number' ? { fontSizePx: effMeta.fontSizePx } : {}),
              ...(typeof effMeta.color === 'string' ? { color: effMeta.color } : {}),
              direction:
                effMeta.direction === 'ltr' ||
                effMeta.direction === 'rtl' ||
                effMeta.direction === 'auto'
                  ? effMeta.direction
                  : inferTextDirection(effMeta.text),
              align:
                effMeta.align === 'start' || effMeta.align === 'center' || effMeta.align === 'end'
                  ? effMeta.align
                  : 'center',
            };
          } else {
            unsupportedEffects.push({ name: effName, category: effSchema });
            losses.push({
              code: 'unsupported-effect',
              path: `${childPath}.effects[${ei}]`,
              effectName: effName,
              message: `OTIO effect "${effName}" (${effSchema}) is not natively supported and was recorded as a loss.`,
            });
          }
        }
      }

      const clipMarkers = readMarkers(
        rawChild.markers,
        startTime.us,
        markerCounter,
        losses,
        `${childPath}.markers`,
      );

      if (activeRef?.OTIO_SCHEMA === 'GeneratorReference.1' || titleStyle !== undefined) {
        const refMeta = activeRef && isRecord(activeRef.metadata) ? activeRef.metadata : undefined;
        const titleText =
          titleStyle?.text ?? (typeof refMeta?.text === 'string' ? refMeta.text : clipName);
        clips.push({
          id: clipId,
          kind: 'title',
          name: clipName,
          startUs: cursor,
          durationUs: durTime.us,
          sourceInUs: 0,
          enabled: rawChild.enabled !== false,
          ...(transform ? { transform } : {}),
          title: titleStyle ?? { text: titleText, direction: inferTextDirection(titleText) },
          ...(clipMarkers.length > 0 ? { markers: clipMarkers } : {}),
          ...(unsupportedEffects.length > 0 ? { unsupportedEffects } : {}),
        });
        cursor += durTime.us;
        continue;
      }

      // Resolve media reference (ExternalReference.1 or MissingReference.1)
      let assetId: string | undefined;
      if (activeRef) {
        const refSchema = activeRef.OTIO_SCHEMA;
        const refName =
          typeof activeRef.name === 'string' && activeRef.name.length > 0
            ? activeRef.name
            : clipName;
        const targetUrl =
          typeof activeRef.target_url === 'string' && activeRef.target_url.length > 0
            ? activeRef.target_url
            : undefined;
        const hintKey = `${refSchema}:${targetUrl ?? refName}`;
        assetId = assetByHintKey.get(hintKey);
        if (assetId === undefined) {
          assetId = `otio-asset-${assets.size + 1}`;
          assetByHintKey.set(hintKey, assetId);
          const normalizedRel =
            targetUrl !== undefined ? normalizeBundledMediaPath(targetUrl) : undefined;
          const relinkHint = targetUrl ?? refName;
          const availRange = isRecord(activeRef.available_range)
            ? activeRef.available_range
            : undefined;
          const availDur = availRange
            ? readRationalTimeUs(
                availRange.duration,
                `${childPath}.media_reference.available_range`,
                losses,
                true,
              )
            : undefined;
          assets.set(assetId, {
            id: assetId,
            kind: isAudio ? 'audio' : 'video',
            name: refName,
            ...(normalizedRel ? { relativePath: normalizedRel } : { relinkHint }),
            ...(availDur ? { durationUs: availDur.us } : {}),
            hasVideo: !isAudio,
            hasAudio: true,
          });
          if (!normalizedRel) {
            losses.push({
              code: 'media-unresolved',
              path: `${childPath}.media_reference`,
              assetId,
              referenceName: refName,
              relinkHint,
              message:
                refSchema === 'ExternalReference.1'
                  ? `OTIO ExternalReference "${refName}" is kept strictly as an untrusted relink hint.`
                  : `OTIO MissingReference "${refName}" requires explicit media relinking.`,
            });
          }
        }
      } else {
        losses.push({
          code: 'media-unresolved',
          path: childPath,
          referenceName: clipName,
          message: `OTIO clip "${clipName}" has no media reference.`,
        });
      }

      clips.push({
        id: clipId,
        kind: isAudio ? 'audio' : 'video',
        name: clipName,
        ...(assetId ? { assetId } : {}),
        startUs: cursor,
        durationUs: durTime.us,
        sourceInUs: startTime.us,
        ...(typeof clipMeta?.role === 'string' ? { role: clipMeta.role } : {}),
        ...(gain !== undefined ? { gain, ...(gainDb !== undefined ? { gainDb } : {}) } : {}),
        ...(mute !== undefined ? { mute } : {}),
        ...(playbackRate !== undefined ? { playbackRate } : {}),
        enabled: rawChild.enabled !== false,
        ...(transform ? { transform } : {}),
        ...(clipMarkers.length > 0 ? { markers: clipMarkers } : {}),
        ...(unsupportedEffects.length > 0 ? { unsupportedEffects } : {}),
      });
      cursor += durTime.us;
    }

    const trackKind: InterchangeTimelineTrack['kind'] =
      !isAudio && clips.length > 0 && clips.every((c) => c.kind === 'title')
        ? 'title'
        : isAudio
          ? 'audio'
          : 'video';
    tracks.push({
      id: typeof trackMeta?.joyTrackId === 'string' ? trackMeta.joyTrackId : `otio-track-${ti + 1}`,
      kind: trackKind,
      name:
        typeof rawTrack.name === 'string' && rawTrack.name.length > 0
          ? rawTrack.name
          : `${trackKind === 'audio' ? 'Audio' : 'Video'} ${ti + 1}`,
      order:
        typeof trackMeta?.order === 'number' && Number.isSafeInteger(trackMeta.order)
          ? trackMeta.order
          : ti,
      ...(typeof trackMeta?.lane === 'number' ? { lane: trackMeta.lane } : {}),
      ...(typeof trackMeta?.role === 'string' ? { role: trackMeta.role } : {}),
      enabled: rawTrack.enabled !== false,
      locked: trackMeta?.locked === true,
      clips,
    });
  }

  const stackMarkers = readMarkers(stack.markers, 0, markerCounter, losses, '$.tracks.markers');
  const resolvedMarkers =
    stackMarkers.length > 0
      ? stackMarkers
      : readMarkers(input.markers, 0, markerCounter, losses, '$.markers');
  const maxEndUs = tracks.reduce(
    (max, track) => Math.max(max, ...track.clips.map((c) => c.startUs + c.durationUs)),
    0,
  );
  const stackRangeDur =
    isRecord(stack.source_range) && stack.source_range.OTIO_SCHEMA === 'TimeRange.1'
      ? readRationalTimeUs(
          stack.source_range.duration,
          '$.tracks.source_range.duration',
          losses,
          false,
        )?.us
      : undefined;
  const durationUs =
    typeof timelineMeta?.durationUs === 'number' && Number.isSafeInteger(timelineMeta.durationUs)
      ? Math.max(timelineMeta.durationUs, maxEndUs)
      : Math.max(stackRangeDur ?? 0, maxEndUs);

  const document: InterchangeTimelineDocument = {
    name:
      typeof input.name === 'string' && input.name.length > 0
        ? input.name
        : 'Imported OTIO Timeline',
    width,
    height,
    frameRate,
    durationUs,
    ...(tcStartUs > 0 ? { tcStartUs } : {}),
    assets: [...assets.values()],
    tracks,
    markers: resolvedMarkers,
  };

  const fidelityReport = buildFidelityReport('otio', 'import', document, losses, [
    'Imported OTIO references are untrusted relink hints unless bundled inside a verified OTIOZ archive.',
  ]);
  return { ok: true, document, fidelityReport, losses };
}
