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

function makeTimeRange(startUs: number, durationUs: number): Record<string, unknown> {
  return {
    OTIO_SCHEMA: 'TimeRange.1',
    start_time: makeRationalTime(startUs, 1_000_000),
    duration: makeRationalTime(durationUs, 1_000_000),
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
    const note =
      typeof raw.comment === 'string'
        ? raw.comment
        : typeof meta?.note === 'string'
          ? meta.note
          : undefined;
    markers.push({
      id: `otio-marker-${++counter.value}`,
      timeUs: Math.max(0, start.us - offsetUs),
      ...(dur && dur.us > 0 ? { durationUs: dur.us } : {}),
      label: typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : 'Marker',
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
): Record<string, unknown>[] {
  return markers.map((marker) => ({
    OTIO_SCHEMA: 'Marker.2',
    name: marker.label,
    marked_range: makeTimeRange(Math.max(0, offsetUs + marker.timeUs), marker.durationUs ?? 0),
    color: marker.color ?? 'GREEN',
    metadata: {
      ...(marker.note ? { note: marker.note } : {}),
      ...(marker.kind ? { kind: marker.kind } : {}),
    },
  }));
}

/** Export a multi-track rational timeline (Video/Audio/Titles, Clip.1 or Clip.2, gaps, markers) to OpenTimelineIO JSON. */
export function exportOtioTimeline(
  doc: InterchangeTimelineDocument,
  options: { readonly clipSchema?: 'Clip.1' | 'Clip.2' } = {},
): OtioTimelineExportResult {
  if (
    !isRecord(doc) ||
    typeof doc.name !== 'string' ||
    !doc.name ||
    !Number.isSafeInteger(doc.width) ||
    doc.width < 1 ||
    !Number.isSafeInteger(doc.height) ||
    doc.height < 1 ||
    !isRecord(doc.frameRate) ||
    !Number.isSafeInteger(doc.frameRate.numerator) ||
    doc.frameRate.numerator < 1 ||
    !Number.isSafeInteger(doc.frameRate.denominator) ||
    doc.frameRate.denominator < 1 ||
    !Array.isArray(doc.assets) ||
    !Array.isArray(doc.tracks) ||
    !Array.isArray(doc.markers)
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

  const clipSchema = options.clipSchema ?? 'Clip.2';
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
          source_range: makeTimeRange(0, clip.startUs - cursor),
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
      const targetUrl = asset?.relativePath ?? asset?.relinkHint;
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
            ? { available_range: makeTimeRange(0, asset.durationUs) }
            : {}),
          metadata: {},
        };
        if (!asset?.relativePath) {
          losses.push({
            code: 'media-unresolved',
            path: `${path}.assetId`,
            assetId: asset?.id,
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
        losses.push({
          code: 'media-unresolved',
          path: `${path}.assetId`,
          assetId: asset?.id ?? clip.assetId,
          referenceName: asset?.name ?? clip.assetId ?? clip.name,
          message: `OTIO clip "${clip.id}" has no media location and uses MissingReference.1.`,
        });
      }

      const baseClip: Record<string, unknown> = {
        OTIO_SCHEMA: clipSchema,
        name: clip.name,
        source_range: makeTimeRange(clip.sourceInUs, clip.durationUs),
        enabled: clip.enabled ?? true,
        effects,
        markers: makeOtioMarkers(clip.markers ?? [], clip.sourceInUs),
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

  const otio: Record<string, unknown> = {
    OTIO_SCHEMA: 'Timeline.1',
    name: doc.name,
    global_start_time: doc.tcStartUs ? makeRationalTime(doc.tcStartUs, 1_000_000) : null,
    metadata: {
      joy: {
        width: doc.width,
        height: doc.height,
        frameRate: doc.frameRate,
        durationUs: doc.durationUs,
        ...(doc.dropFrame ? { dropFrame: true } : {}),
      },
    },
    tracks: {
      OTIO_SCHEMA: 'Stack.1',
      name: 'tracks',
      children: otioTracks,
      effects: [],
      markers: makeOtioMarkers(doc.markers),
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
  const maxEndUs = tracks.reduce(
    (max, track) => Math.max(max, ...track.clips.map((c) => c.startUs + c.durationUs)),
    0,
  );
  const durationUs =
    typeof timelineMeta?.durationUs === 'number' && Number.isSafeInteger(timelineMeta.durationUs)
      ? Math.max(timelineMeta.durationUs, maxEndUs)
      : maxEndUs;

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
    markers: stackMarkers,
  };

  const fidelityReport = buildFidelityReport('otio', 'import', document, losses, [
    'Imported OTIO references are untrusted relink hints unless bundled inside a verified OTIOZ archive.',
  ]);
  return { ok: true, document, fidelityReport, losses };
}
