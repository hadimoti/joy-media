import {
  buildFidelityReport,
  dbToLinearGain,
  escapeXml,
  escapeXmlBody,
  gcdBig,
  isRecord,
  isValidRationalRate,
  isValidXmlText,
  normalizeBundledMediaPath,
  parseFcpxmlTime,
  parseXmlDocument,
  rationalToUs,
  reduceRational,
  resolveEffectiveGain,
  usToFcpxmlTime,
  xmlChild,
  xmlChildren,
  type InterchangeFidelityReport,
  type InterchangeIssue,
  type InterchangeMarker,
  type InterchangeMediaAsset,
  type InterchangeRational,
  type InterchangeTimelineClip,
  type InterchangeTimelineDocument,
  type InterchangeTimelineTrack,
  type InterchangeTransform,
  type XmlElement,
} from './interchange-model.js';
import {
  applyBakedOverlayAssetsToDocument,
  type BakedOverlayAssetRef,
} from './nle-dynamic-baker.js';

export type FcpxmlTimelineExportResult =
  | {
      readonly ok: true;
      readonly xml: string;
      readonly fidelityReport: InterchangeFidelityReport;
      readonly losses: readonly InterchangeIssue[];
    }
  | {
      readonly ok: false;
      readonly losses: readonly InterchangeIssue[];
    };

export type FcpxmlTimelineImportResult =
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

const BASIC_TITLE_UID =
  '.../Generators.localized/Titles.localized/Basic Title.localized/Basic Title.moti';

const SUPPORTED_FCPXML_VERSIONS = new Set(['1.9', '1.10', '1.11', '1.12', '1.13']);

const KNOWN_SPINE_CLIP_ATTRS = new Set([
  'name',
  'ref',
  'offset',
  'start',
  'duration',
  'lane',
  'enabled',
  'audioRole',
  'videoRole',
  'role',
  'format',
  'tcFormat',
]);

const KNOWN_SPINE_CHILD_TAGS = new Set([
  'note',
  'adjust-transform',
  'adjust-blend',
  'adjust-volume',
  'asset-clip',
  'clip',
  'title',
  'gap',
  'audio',
  'video',
  'marker',
  'chapter-marker',
  'text',
  'text-style-def',
  'metadata',
  'param',
]);

function formatDurationString(rate: InterchangeRational): string {
  const g = gcdBig(BigInt(rate.denominator), BigInt(rate.numerator));
  return `${BigInt(rate.denominator) / g}/${BigInt(rate.numerator) / g}s`;
}

function parseVector2(raw: string | undefined): [number, number] | undefined {
  if (raw === undefined) return undefined;
  const parts = raw.trim().split(/\s+/u);
  if (parts.length !== 2) return undefined;
  const x = Number(parts[0]);
  const y = Number(parts[1]);
  return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : undefined;
}

function formatTransformXml(
  transform: InterchangeTransform | undefined,
  canvasWidth: number,
  canvasHeight: number,
  indent: string,
): string[] {
  if (transform === undefined) return [];
  const lines: string[] = [];
  const hasGeometry =
    transform.x !== 0 ||
    transform.y !== 0 ||
    transform.scaleX !== 1 ||
    transform.scaleY !== 1 ||
    transform.rotationDeg !== 0 ||
    (transform.anchorX !== undefined && transform.anchorX !== 0.5) ||
    (transform.anchorY !== undefined && transform.anchorY !== 0.5);
  if (hasGeometry) {
    const attrs = [
      `position="${transform.x} ${transform.y === 0 ? 0 : -transform.y}"`,
      `scale="${transform.scaleX} ${transform.scaleY}"`,
      `rotation="${transform.rotationDeg === 0 ? 0 : -transform.rotationDeg}"`,
    ];
    if (
      (transform.anchorX !== undefined && transform.anchorX !== 0.5) ||
      (transform.anchorY !== undefined && transform.anchorY !== 0.5)
    ) {
      const ax = ((transform.anchorX ?? 0.5) - 0.5) * canvasWidth;
      const ay = -((transform.anchorY ?? 0.5) - 0.5) * canvasHeight;
      attrs.push(`anchor="${ax} ${ay === 0 ? 0 : ay}"`);
    }
    lines.push(`${indent}<adjust-transform ${attrs.join(' ')}/>`);
  }
  if (transform.opacity !== undefined && transform.opacity !== 1) {
    lines.push(`${indent}<adjust-blend amount="${transform.opacity}"/>`);
  }
  return lines;
}

function formatMarkersXml(
  markers: readonly InterchangeMarker[],
  mode: 'clip' | 'timeline',
  parentSourceStartUs: number,
  parentTimelineStartUs: number,
  rate: InterchangeRational,
  indent: string,
  losses: InterchangeIssue[],
  pathPrefix: string,
): string[] {
  const lines: string[] = [];
  for (let i = 0; i < markers.length; i++) {
    const marker = markers[i]!;
    if (!isValidXmlText(marker.label)) {
      losses.push({
        code: 'invalid-marker-text',
        path: `${pathPrefix}[${i}]`,
        message: 'Marker label omitted because it is empty or invalid XML 1.0 text.',
      });
      continue;
    }
    const localStartUs =
      mode === 'clip'
        ? Math.max(0, parentSourceStartUs + marker.timeUs)
        : Math.max(0, parentSourceStartUs + (marker.timeUs - parentTimelineStartUs));
    const startAttr = usToFcpxmlTime(localStartUs, rate);
    const noteAttr =
      marker.note !== undefined && isValidXmlText(marker.note)
        ? ` note="${escapeXml(marker.note)}"`
        : '';
    if (marker.kind === 'chapter') {
      lines.push(
        `${indent}<chapter-marker start="${startAttr}" posterOffset="0s" value="${escapeXml(marker.label)}"${noteAttr}/>`,
      );
    } else {
      const dur = marker.durationUs !== undefined && marker.durationUs > 0 ? marker.durationUs : 0;
      lines.push(
        `${indent}<marker start="${startAttr}" duration="${usToFcpxmlTime(dur, rate)}" value="${escapeXml(marker.label)}"${noteAttr}/>`,
      );
    }
  }
  return lines;
}

function validateTimelineDoc(doc: InterchangeTimelineDocument): InterchangeIssue[] {
  const errors: InterchangeIssue[] = [];
  if (!isRecord(doc)) {
    return [
      { code: 'invalid-input', path: '$', message: 'Expected an interchange timeline document.' },
    ];
  }
  if (!isValidXmlText(doc.name)) {
    errors.push({
      code: 'invalid-text',
      path: '$.name',
      message: 'Timeline name must be non-empty XML 1.0 text.',
    });
  }
  if (
    !Number.isSafeInteger(doc.width) ||
    doc.width < 1 ||
    !Number.isSafeInteger(doc.height) ||
    doc.height < 1
  ) {
    errors.push({
      code: 'invalid-format',
      path: '$',
      message: 'Canvas dimensions must be positive safe integers.',
    });
  }
  if (!isValidRationalRate(doc.frameRate)) {
    errors.push({
      code: 'invalid-rate',
      path: '$.frameRate',
      message: 'Frame rate must have positive terms.',
    });
  }
  if (!Number.isSafeInteger(doc.durationUs) || doc.durationUs < 0) {
    errors.push({
      code: 'invalid-time',
      path: '$.durationUs',
      message: 'Timeline duration must be non-negative.',
    });
  }
  if (!Array.isArray(doc.assets) || !Array.isArray(doc.tracks) || !Array.isArray(doc.markers)) {
    errors.push({
      code: 'invalid-structure',
      path: '$',
      message: 'Assets, tracks, and markers arrays are required.',
    });
  }
  return errors;
}

/** Export a full rational multi-lane timeline (magnetic storyline, lanes, titles, roles/gain, transforms, markers) to FCPXML 1.10+. */
export function exportFcpxmlTimeline(
  rawDoc: InterchangeTimelineDocument,
  options: {
    readonly version?: '1.10' | '1.11';
    readonly bakedOverlayAssets?: Readonly<Record<string, BakedOverlayAssetRef>>;
    readonly includeDisabledSourcePlateTrack?: boolean;
  } = {},
): FcpxmlTimelineExportResult {
  const errors = validateTimelineDoc(rawDoc);
  if (errors.length > 0) return { ok: false, losses: errors };

  const doc = applyBakedOverlayAssetsToDocument(rawDoc, {
    bakedOverlayAssets: options.bakedOverlayAssets,
    includeDisabledSourcePlateTrack: options.includeDisabledSourcePlateTrack,
  });
  const version = options.version ?? '1.10';
  const losses: InterchangeIssue[] = [];
  const assetById = new Map<string, InterchangeMediaAsset>();
  for (const asset of doc.assets) {
    assetById.set(asset.id, asset);
  }

  const hasTitles = doc.tracks.some((track) => track.clips.some((clip) => clip.kind === 'title'));
  let nextRefId = 2;
  const formatRefs = new Map<
    string,
    {
      readonly id: string;
      readonly width: number;
      readonly height: number;
      readonly rate: InterchangeRational;
    }
  >();
  const assetRefs = new Map<
    string,
    {
      readonly refId: string;
      readonly formatId: string;
      readonly asset: InterchangeMediaAsset;
      readonly durationUs: number;
    }
  >();

  const ensureAsset = (
    assetId: string,
    clipIndexPath: string,
    minEndUs: number,
  ): string | undefined => {
    const existing = assetRefs.get(assetId);
    if (existing) {
      if (minEndUs > existing.durationUs) {
        assetRefs.set(assetId, { ...existing, durationUs: minEndUs });
      }
      return existing.refId;
    }
    const asset = assetById.get(assetId);
    if (!asset) {
      losses.push({
        code: 'missing-asset-metadata',
        path: clipIndexPath,
        assetId,
        message: `Clip references missing asset metadata "${assetId}".`,
      });
      return undefined;
    }
    const width = asset.width ?? doc.width;
    const height = asset.height ?? doc.height;
    const rate = asset.frameRate ?? doc.frameRate;
    const formatKey = `${width}x${height}@${rate.numerator}/${rate.denominator}`;
    let formatEntry = formatRefs.get(formatKey);
    if (!formatEntry) {
      formatEntry = { id: `r${nextRefId++}`, width, height, rate };
      formatRefs.set(formatKey, formatEntry);
    }
    const refId = `r${nextRefId++}`;
    const durationUs = Math.max(asset.durationUs ?? 0, minEndUs, 1);
    assetRefs.set(assetId, { refId, formatId: formatEntry.id, asset, durationUs });
    const mediaPath = asset.relativePath ?? asset.relinkHint;
    if (!mediaPath) {
      losses.push({
        code: 'media-unresolved',
        path: `$.assets.${asset.id}`,
        assetId: asset.id,
        message: `Asset "${asset.name}" has no media location; exported as an unresolved FCPXML asset.`,
      });
    }
    return refId;
  };

  // Partition tracks into primary storyline and connected lanes.
  const sortedTracks = [...doc.tracks].sort((a, b) => a.order - b.order);
  const primaryTrack =
    sortedTracks.find(
      (t) => t.kind === 'video' && t.enabled && (t.lane === undefined || t.lane === 0),
    ) ??
    sortedTracks.find((t) => t.kind === 'video' && (t.lane === undefined || t.lane === 0)) ??
    sortedTracks.find((t) => t.kind === 'video');

  interface ConnectedPlacement {
    readonly track: InterchangeTimelineTrack;
    readonly clip: InterchangeTimelineClip;
    readonly lane: number;
    readonly path: string;
  }

  const connected: ConnectedPlacement[] = [];
  let nextVideoLane = 1;
  let nextAudioLane = -1;

  for (let ti = 0; ti < sortedTracks.length; ti++) {
    const track = sortedTracks[ti]!;
    if (track === primaryTrack) continue;
    let lane = track.lane;
    if (lane === undefined || lane === 0) {
      lane = track.kind === 'audio' ? nextAudioLane-- : nextVideoLane++;
    } else if (track.kind === 'audio' && lane > 0) {
      lane = -lane;
    }
    for (let ci = 0; ci < track.clips.length; ci++) {
      const clip = track.clips[ci]!;
      connected.push({
        track,
        clip,
        lane: clip.lane ?? lane,
        path: `$.tracks[${ti}].clips[${ci}]`,
      });
    }
  }

  const primaryClips = primaryTrack
    ? [...primaryTrack.clips].sort((a, b) => a.startUs - b.startUs || a.id.localeCompare(b.id))
    : [];

  // Register all assets first so <resources> is deterministic and complete.
  for (let ci = 0; ci < primaryClips.length; ci++) {
    const clip = primaryClips[ci]!;
    if (clip.kind !== 'title' && clip.assetId) {
      ensureAsset(clip.assetId, `$.primary.clips[${ci}]`, clip.sourceInUs + clip.durationUs);
    }
  }
  for (const item of connected) {
    if (item.clip.kind !== 'title' && item.clip.assetId) {
      ensureAsset(item.clip.assetId, item.path, item.clip.sourceInUs + item.clip.durationUs);
    }
  }

  const maxClipEnd = Math.max(
    doc.durationUs,
    ...primaryClips.map((c) => c.startUs + c.durationUs),
    ...connected.map((c) => c.clip.startUs + c.clip.durationUs),
    ...doc.markers.map((m) => m.timeUs + (m.durationUs ?? 0) + 1),
    0,
  );

  // Build primary spine segments (clips + synthesized gaps so connected clips & markers always sit on a spine parent).
  type SpineSegment =
    | {
        readonly kind: 'clip';
        readonly clip: InterchangeTimelineClip;
        readonly track: InterchangeTimelineTrack;
        readonly startUs: number;
        readonly durationUs: number;
        readonly sourceInUs: number;
      }
    | { readonly kind: 'gap'; readonly startUs: number; readonly durationUs: number };

  const spineSegments: SpineSegment[] = [];
  let cursor = 0;
  for (let ci = 0; ci < primaryClips.length; ci++) {
    const clip = primaryClips[ci]!;
    if (clip.startUs > cursor) {
      spineSegments.push({ kind: 'gap', startUs: cursor, durationUs: clip.startUs - cursor });
    } else if (clip.startUs < cursor) {
      losses.push({
        code: 'primary-spine-overlap',
        path: `$.tracks[${primaryTrack!.id}].clips[${ci}]`,
        message: `Overlapping primary storyline clip "${clip.id}" was moved to a connected lane.`,
      });
      connected.push({
        track: primaryTrack!,
        clip,
        lane: nextVideoLane++,
        path: `$.tracks[${primaryTrack!.id}].clips[${ci}]`,
      });
      continue;
    }
    spineSegments.push({
      kind: 'clip',
      clip,
      track: primaryTrack!,
      startUs: clip.startUs,
      durationUs: clip.durationUs,
      sourceInUs: clip.sourceInUs,
    });
    cursor = clip.startUs + clip.durationUs;
  }
  if (maxClipEnd > cursor || spineSegments.length === 0) {
    const trailingDuration = Math.max(1, maxClipEnd - cursor);
    if (maxClipEnd > cursor || doc.markers.length > 0 || connected.length > 0) {
      spineSegments.push({ kind: 'gap', startUs: cursor, durationUs: trailingDuration });
      cursor += trailingDuration;
    }
  }

  let titleDefCount = 0;
  const renderClipBody = (
    clip: InterchangeTimelineClip,
    track: InterchangeTimelineTrack,
    lane: number | undefined,
    offsetUs: number,
    indent: string,
    path: string,
    attachedChildren: readonly string[],
    attachedMarkers: readonly InterchangeMarker[],
  ): string[] => {
    const lines: string[] = [];
    const clipRate = doc.frameRate;
    const enabledAttr = clip.enabled === false || track.enabled === false ? ' enabled="0"' : '';
    const laneAttr = lane !== undefined && lane !== 0 ? ` lane="${lane}"` : '';
    const offsetAttr = ` offset="${usToFcpxmlTime(offsetUs, clipRate)}"`;
    const durationAttr = ` duration="${usToFcpxmlTime(clip.durationUs, clipRate)}"`;

    if (clip.playbackRate !== undefined && clip.playbackRate !== 1) {
      losses.push({
        code: 'speed-effect-unsupported',
        path,
        effectName: `playbackRate:${clip.playbackRate}`,
        message: `Clip "${clip.id}" playback rate (${clip.playbackRate}x) is not represented in the FCPXML clip subset.`,
      });
    }
    if (clip.reversed === true) {
      losses.push({
        code: 'reverse-effect-unsupported',
        path,
        effectName: 'reversed',
        message: `Clip "${clip.id}" reverse direction is not represented in the FCPXML clip subset.`,
      });
    }
    for (const eff of clip.unsupportedEffects ?? []) {
      losses.push({
        code: 'unsupported-effect',
        path,
        effectName: eff.name,
        message: `Effect "${eff.name}" (${eff.category}) is not natively portable to FCPXML and was omitted.`,
      });
    }

    const innerLines: string[] = [];
    if (clip.kind === 'title') {
      const styleId = `ts${++titleDefCount}`;
      const title = clip.title ?? { text: clip.name };
      innerLines.push(
        `${indent}  <text><text-style ref="${styleId}">${escapeXmlBody(title.text)}</text-style></text>`,
      );
      const styleInnerAttrs = [
        ...(title.fontFamily && isValidXmlText(title.fontFamily)
          ? [`font="${escapeXml(title.fontFamily)}"`]
          : []),
        ...(title.fontSizePx !== undefined && title.fontSizePx > 0
          ? [`fontSize="${title.fontSizePx}"`]
          : []),
        ...(title.color && isValidXmlText(title.color)
          ? [`fontColor="${escapeXml(title.color)}"`]
          : []),
        ...(title.align
          ? [
              `alignment="${title.align === 'start' ? 'left' : title.align === 'end' ? 'right' : 'center'}"`,
            ]
          : []),
        ...(title.bold ? ['bold="1"'] : []),
        ...(title.italic ? ['italic="1"'] : []),
      ];
      if (styleInnerAttrs.length > 0) {
        innerLines.push(
          `${indent}  <text-style-def id="${styleId}"><text-style ${styleInnerAttrs.join(' ')}/></text-style-def>`,
        );
      } else {
        innerLines.push(
          `${indent}  <text-style-def id="${styleId}"><text-style/></text-style-def>`,
        );
      }
      innerLines.push(...formatTransformXml(clip.transform, doc.width, doc.height, `${indent}  `));
      innerLines.push(...attachedChildren);
      innerLines.push(
        ...formatMarkersXml(
          clip.markers ?? [],
          'clip',
          0,
          clip.startUs,
          clipRate,
          `${indent}  `,
          losses,
          `${path}.markers`,
        ),
        ...formatMarkersXml(
          attachedMarkers,
          'timeline',
          0,
          clip.startUs,
          clipRate,
          `${indent}  `,
          losses,
          '$.markers',
        ),
      );
      const roleAttr =
        (clip.role ?? track.role)
          ? ` role="${escapeXml(clip.role ?? track.role ?? 'titles')}"`
          : '';
      const attrs = `name="${escapeXml(clip.name)}" ref="r_title"${laneAttr}${offsetAttr} start="0s"${durationAttr}${enabledAttr}${roleAttr}`;
      if (innerLines.length === 0) {
        lines.push(`${indent}<title ${attrs}/>`);
      } else {
        lines.push(`${indent}<title ${attrs}>`, ...innerLines, `${indent}</title>`);
      }
      return lines;
    }

    const refId = clip.assetId ? assetRefs.get(clip.assetId)?.refId : undefined;
    if (!refId) {
      // Fallback to gap when asset could not be resolved
      lines.push(
        `${indent}<gap name="${escapeXml(clip.name)}"${laneAttr}${offsetAttr} start="0s"${durationAttr}/>`,
      );
      return lines;
    }

    innerLines.push(...formatTransformXml(clip.transform, doc.width, doc.height, `${indent}  `));

    const gain = resolveEffectiveGain(clip);
    if (gain.db !== 0) {
      innerLines.push(`${indent}  <adjust-volume amount="${gain.db}dB"/>`);
    }

    innerLines.push(...attachedChildren);
    innerLines.push(
      ...formatMarkersXml(
        clip.markers ?? [],
        'clip',
        clip.sourceInUs,
        clip.startUs,
        clipRate,
        `${indent}  `,
        losses,
        `${path}.markers`,
      ),
      ...formatMarkersXml(
        attachedMarkers,
        'timeline',
        clip.sourceInUs,
        clip.startUs,
        clipRate,
        `${indent}  `,
        losses,
        '$.markers',
      ),
    );

    const role = clip.role ?? track.role;
    const roleAttr =
      role && isValidXmlText(role)
        ? clip.kind === 'audio' || track.kind === 'audio'
          ? ` audioRole="${escapeXml(role)}"`
          : ` role="${escapeXml(role)}"`
        : '';
    const startAttr = ` start="${usToFcpxmlTime(clip.sourceInUs, assetRefs.get(clip.assetId!)?.asset.frameRate ?? clipRate)}"`;
    const attrs = `name="${escapeXml(clip.name)}" ref="${refId}"${laneAttr}${offsetAttr}${startAttr}${durationAttr}${enabledAttr}${roleAttr}`;
    if (innerLines.length === 0) {
      lines.push(`${indent}<asset-clip ${attrs}/>`);
    } else {
      lines.push(`${indent}<asset-clip ${attrs}>`, ...innerLines, `${indent}</asset-clip>`);
    }
    return lines;
  };

  // Match connected clips and timeline markers to covering spine segments.
  const placedConnected = new Set<number>();
  const placedMarkers = new Set<number>();
  const spineClipTimelineMarkerKeys: Array<{
    readonly timeUs: number;
    readonly label: string;
    readonly kind: 'marker' | 'chapter';
  }> = [];
  const spineLines: string[] = [];

  for (const segment of spineSegments) {
    const segEnd = segment.startUs + segment.durationUs;
    const segAnchorStart = segment.kind === 'clip' ? segment.sourceInUs : 0;
    const childXml: string[] = [];
    for (let i = 0; i < connected.length; i++) {
      if (placedConnected.has(i)) continue;
      const item = connected[i]!;
      if (item.clip.startUs >= segment.startUs && item.clip.startUs < segEnd) {
        placedConnected.add(i);
        const childOffset = segAnchorStart + (item.clip.startUs - segment.startUs);
        childXml.push(
          ...renderClipBody(
            item.clip,
            item.track,
            item.lane,
            childOffset,
            '          ',
            item.path,
            [],
            [],
          ),
        );
      }
    }
    const segMarkers: InterchangeMarker[] = [];
    for (let i = 0; i < doc.markers.length; i++) {
      if (placedMarkers.has(i)) continue;
      const marker = doc.markers[i]!;
      if (
        marker.timeUs >= segment.startUs &&
        (marker.timeUs < segEnd || (segment === spineSegments.at(-1) && marker.timeUs <= segEnd))
      ) {
        placedMarkers.add(i);
        segMarkers.push(marker);
        if (segment.kind === 'clip') {
          spineClipTimelineMarkerKeys.push({
            timeUs: marker.timeUs,
            label: marker.label,
            kind: marker.kind ?? 'marker',
          });
        }
      }
    }

    if (segment.kind === 'gap') {
      const markerLines = formatMarkersXml(
        segMarkers,
        'timeline',
        0,
        segment.startUs,
        doc.frameRate,
        '          ',
        losses,
        '$.markers',
      );
      const body = [...childXml, ...markerLines];
      const attrs = `name="Gap" offset="${usToFcpxmlTime(segment.startUs, doc.frameRate)}" start="0s" duration="${usToFcpxmlTime(segment.durationUs, doc.frameRate)}"`;
      if (body.length === 0) {
        spineLines.push(`        <gap ${attrs}/>`);
      } else {
        spineLines.push(`        <gap ${attrs}>`, ...body, `        </gap>`);
      }
    } else {
      spineLines.push(
        ...renderClipBody(
          segment.clip,
          segment.track,
          undefined,
          segment.startUs,
          '        ',
          `$.tracks[${segment.track.id}].clips[${segment.clip.id}]`,
          childXml,
          segMarkers,
        ),
      );
    }
  }

  for (const eff of doc.unsupportedEffects ?? []) {
    losses.push({
      code: 'unsupported-effect',
      path: eff.path,
      effectName: eff.name,
      message: eff.reason,
    });
  }

  const formatLines = [
    `    <format id="r1" frameDuration="${formatDurationString(doc.frameRate)}" width="${doc.width}" height="${doc.height}"/>`,
    ...[...formatRefs.values()].map(
      (f) =>
        `    <format id="${f.id}" frameDuration="${formatDurationString(f.rate)}" width="${f.width}" height="${f.height}"/>`,
    ),
  ];
  if (hasTitles) {
    formatLines.push(`    <effect id="r_title" name="Basic Title" uid="${BASIC_TITLE_UID}"/>`);
  }
  const assetLines = [...assetRefs.values()].map((entry) => {
    const { refId, formatId, asset, durationUs } = entry;
    const hasVideo = asset.hasVideo ?? (asset.kind === 'video' || asset.kind === 'image');
    const hasAudio = asset.hasAudio ?? (asset.kind === 'video' || asset.kind === 'audio');
    const mediaPath = asset.relativePath ?? asset.relinkHint;
    const attrs = `id="${refId}" name="${escapeXml(asset.name)}" start="0s" duration="${usToFcpxmlTime(durationUs, asset.frameRate ?? doc.frameRate)}" hasVideo="${hasVideo ? 1 : 0}" hasAudio="${hasAudio ? 1 : 0}" format="${formatId}"`;
    return mediaPath
      ? `    <asset ${attrs}><media-rep kind="original-media" src="${escapeXml(mediaPath)}"/></asset>`
      : `    <asset ${attrs}/>`;
  });

  const seqDurationUs = Math.max(doc.durationUs, cursor);
  const tcStartAttr = doc.tcStartUs ? usToFcpxmlTime(doc.tcStartUs, doc.frameRate) : '0s';
  const tcFormat = doc.dropFrame ? 'DF' : 'NDF';

  const xml = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE fcpxml>`,
    `<fcpxml version="${version}">`,
    `  <resources>`,
    ...formatLines,
    ...assetLines,
    `  </resources>`,
    `  <library>`,
    `    <event name="${escapeXml(doc.name)}">`,
    `      <project name="${escapeXml(doc.name)}">`,
    `        <sequence format="r1" duration="${usToFcpxmlTime(seqDurationUs, doc.frameRate)}" tcStart="${tcStartAttr}" tcFormat="${tcFormat}">`,
    `          <spine>`,
    ...spineLines,
    `          </spine>`,
    ...(spineClipTimelineMarkerKeys.length > 0
      ? [
          `          <metadata>`,
          `            <md key="com.joymedia.timelineMarkerKeys" value="${escapeXml(JSON.stringify(spineClipTimelineMarkerKeys))}"/>`,
          `          </metadata>`,
        ]
      : []),
    `        </sequence>`,
    `      </project>`,
    `    </event>`,
    `  </library>`,
    `</fcpxml>`,
    '',
  ].join('\n');

  const fidelityReport = buildFidelityReport('fcpxml-1.10', 'export', doc, losses, [
    'FCPXML represents clips in primary spine and connected lanes; complex shaders, LUTs, and keyframed curves outside basic transforms/volume are reported as explicit losses.',
  ]);
  return { ok: true, xml, fidelityReport, losses };
}

function parseFcpXmlRate(frameDurationAttr: string | undefined): InterchangeRational {
  if (!frameDurationAttr) return { numerator: 30, denominator: 1 };
  const parsed = parseFcpxmlTime(frameDurationAttr);
  if (parsed.numerator <= 0n || parsed.denominator <= 0n) {
    throw new Error(`Invalid frameDuration "${frameDurationAttr}".`);
  }
  // frameDuration is seconds per frame; frame rate is its reciprocal.
  return reduceRational(parsed.denominator, parsed.numerator);
}

function parseTextDirection(text: string): 'ltr' | 'rtl' | 'auto' {
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    // Strong RTL blocks (Arabic/Hebrew/Persian) vs strong Latin/CJK LTR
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

class FcpxmlImportTimeError extends Error {
  readonly issue: InterchangeIssue;
  constructor(issue: InterchangeIssue) {
    super(issue.message);
    this.issue = issue;
  }
}

function safeParseFcpxmlTime(raw: string, path: string): ReturnType<typeof parseFcpxmlTime> {
  try {
    return parseFcpxmlTime(raw);
  } catch (error) {
    throw new FcpxmlImportTimeError({
      code: 'invalid-time',
      path,
      severity: 'error',
      message:
        error instanceof Error ? error.message : `Malformed FCPXML time "${raw}" at ${path}.`,
    });
  }
}

function safeParseFcpXmlRate(
  frameDurationAttr: string | undefined,
  path: string,
): InterchangeRational {
  try {
    return parseFcpXmlRate(frameDurationAttr);
  } catch (error) {
    throw new FcpxmlImportTimeError({
      code: 'invalid-rate',
      path,
      severity: 'error',
      message:
        error instanceof Error
          ? error.message
          : `Malformed FCPXML frameDuration "${frameDurationAttr ?? ''}" at ${path}.`,
    });
  }
}

function safeRationalDiffToUs(
  a: { readonly numerator: bigint; readonly denominator: bigint },
  b: { readonly numerator: bigint; readonly denominator: bigint },
  path: string,
): { readonly us: number; readonly rounded: boolean } {
  try {
    const num = a.numerator * b.denominator - b.numerator * a.denominator;
    if (num <= 0n) return { us: 0, rounded: false };
    const den = a.denominator * b.denominator;
    const g = gcdBig(num, den);
    return rationalToUs(num / g, den / g);
  } catch (error) {
    throw new FcpxmlImportTimeError({
      code: 'invalid-time',
      path,
      severity: 'error',
      message:
        error instanceof Error
          ? error.message
          : `Malformed FCPXML rational time difference at ${path}.`,
    });
  }
}

/** Import FCPXML 1.10+ into JOY's rational interchange timeline model with explicit loss reports. */
export function importFcpxmlTimeline(xml: string): FcpxmlTimelineImportResult {
  let root: XmlElement;
  try {
    root = parseXmlDocument(xml);
  } catch (error) {
    return {
      ok: false,
      losses: [
        {
          code: 'xml-parse-error',
          path: '$',
          severity: 'error',
          message: error instanceof Error ? error.message : 'Malformed FCPXML document.',
        },
      ],
    };
  }
  if (root.tag !== 'fcpxml') {
    return {
      ok: false,
      losses: [
        {
          code: 'invalid-root',
          path: '$',
          severity: 'error',
          message: `Expected <fcpxml> root, got <${root.tag}>.`,
        },
      ],
    };
  }

  const losses: InterchangeIssue[] = [];
  try {
    const version = root.attributes.version;
    if (!version || !SUPPORTED_FCPXML_VERSIONS.has(version)) {
      losses.push({
        code: 'fcpxml-version-warning',
        path: '$.fcpxml.@version',
        severity: 'loss',
        message: `FCPXML version "${version ?? 'unspecified'}" is outside the qualified 1.10–1.13 range; parsed using 1.10 rules.`,
      });
    }

    const resourcesEl = xmlChild(root, 'resources');
    const formatMap = new Map<
      string,
      { readonly width: number; readonly height: number; readonly rate: InterchangeRational }
    >();
    const assetMap = new Map<string, InterchangeMediaAsset>();
    const effectMap = new Map<string, { readonly name: string; readonly uid?: string }>();

    if (resourcesEl) {
      for (const child of resourcesEl.children) {
        if (child.tag === 'format') {
          const id = child.attributes.id;
          if (!id) continue;
          const width = Number.parseInt(child.attributes.width ?? '1920', 10);
          const height = Number.parseInt(child.attributes.height ?? '1080', 10);
          const rate = safeParseFcpXmlRate(
            child.attributes.frameDuration,
            `$.resources.format[${id}].@frameDuration`,
          );
          formatMap.set(id, {
            width: Number.isSafeInteger(width) && width > 0 ? width : 1920,
            height: Number.isSafeInteger(height) && height > 0 ? height : 1080,
            rate,
          });
        } else if (child.tag === 'asset') {
          const id = child.attributes.id;
          if (!id) continue;
          const format = child.attributes.format
            ? formatMap.get(child.attributes.format)
            : undefined;
          const mediaRep = xmlChild(child, 'media-rep');
          const rawSrc = mediaRep?.attributes.src ?? child.attributes.src;
          const durationParsed = child.attributes.duration
            ? safeParseFcpxmlTime(child.attributes.duration, `$.resources.asset[${id}].@duration`)
            : undefined;
          if (durationParsed?.rounded) {
            losses.push({
              code: 'time-quantized',
              path: `$.resources.asset[${id}].@duration`,
              message: `Asset duration "${child.attributes.duration}" was rounded to nearest integer microsecond.`,
            });
          }
          const hasVideo = child.attributes.hasVideo !== '0';
          const hasAudio = child.attributes.hasAudio === '1';
          const kind: InterchangeMediaAsset['kind'] = hasVideo
            ? 'video'
            : hasAudio
              ? 'audio'
              : 'video';
          const portableRel = rawSrc !== undefined ? normalizeBundledMediaPath(rawSrc) : undefined;
          const asset: InterchangeMediaAsset = {
            id,
            kind,
            name: child.attributes.name || id,
            ...(portableRel ? { relativePath: portableRel } : rawSrc ? { relinkHint: rawSrc } : {}),
            ...(format
              ? { width: format.width, height: format.height, frameRate: format.rate }
              : {}),
            ...(durationParsed ? { durationUs: Math.max(1, durationParsed.us) } : {}),
            hasVideo,
            hasAudio,
          };
          assetMap.set(id, asset);
          if (!portableRel) {
            losses.push({
              code: 'media-unresolved',
              path: `$.resources.asset[${id}]`,
              assetId: id,
              referenceName: asset.name,
              ...(rawSrc ? { relinkHint: rawSrc } : {}),
              message: rawSrc
                ? `Media reference "${asset.name}" is external and kept only as an untrusted relink hint.`
                : `Media reference "${asset.name}" has no media path and requires explicit relinking.`,
            });
          }
        } else if (child.tag === 'effect') {
          const id = child.attributes.id;
          if (id) {
            effectMap.set(id, {
              name: child.attributes.name ?? id,
              ...(child.attributes.uid ? { uid: child.attributes.uid } : {}),
            });
          }
        }
      }
    }

    // Locate sequence element across <library>/<event>/<project>/<sequence>, <project>/<sequence>, or <sequence>.
    const findSequence = (
      el: XmlElement,
    ): { sequence: XmlElement; projectName?: string | undefined } | undefined => {
      if (el.tag === 'sequence') return { sequence: el };
      if (el.tag === 'project') {
        const seq = xmlChild(el, 'sequence');
        if (seq)
          return {
            sequence: seq,
            ...(el.attributes.name ? { projectName: el.attributes.name } : {}),
          };
      }
      for (const child of el.children) {
        const found = findSequence(child);
        if (found) {
          const resolvedName =
            found.projectName ??
            (el.tag === 'project' || el.tag === 'event' ? el.attributes.name : undefined);
          return resolvedName
            ? { sequence: found.sequence, projectName: resolvedName }
            : { sequence: found.sequence };
        }
      }
      return undefined;
    };

    const located = findSequence(root);
    if (!located) {
      return {
        ok: false,
        losses: [
          {
            code: 'missing-sequence',
            path: '$',
            severity: 'error',
            message: 'FCPXML contains no <sequence> element.',
          },
        ],
      };
    }
    const { sequence, projectName } = located;
    const spine = xmlChild(sequence, 'spine');
    if (!spine) {
      return {
        ok: false,
        losses: [
          {
            code: 'missing-spine',
            path: '$.sequence',
            severity: 'error',
            message: 'FCPXML <sequence> has no <spine>.',
          },
        ],
      };
    }

    const seqFormat = sequence.attributes.format
      ? formatMap.get(sequence.attributes.format)
      : undefined;
    const width = seqFormat?.width ?? 1920;
    const height = seqFormat?.height ?? 1080;
    const frameRate = seqFormat?.rate ?? { numerator: 30, denominator: 1 };
    const tcStartUs = sequence.attributes.tcStart
      ? safeParseFcpxmlTime(sequence.attributes.tcStart, '$.sequence.@tcStart').us
      : 0;
    const dropFrame = sequence.attributes.tcFormat === 'DF';

    const seqMeta = xmlChild(sequence, 'metadata');
    const spineTimelineMarkerPool: Array<{
      readonly timeUs: number;
      readonly label: string;
      readonly kind: 'marker' | 'chapter';
    }> = [];
    if (seqMeta) {
      for (const md of xmlChildren(seqMeta, 'md')) {
        if (md.attributes.key === 'com.joymedia.timelineMarkerKeys' && md.attributes.value) {
          try {
            const parsedKeys = JSON.parse(md.attributes.value) as unknown;
            if (Array.isArray(parsedKeys)) {
              for (const entry of parsedKeys) {
                if (
                  isRecord(entry) &&
                  typeof entry.timeUs === 'number' &&
                  typeof entry.label === 'string'
                ) {
                  spineTimelineMarkerPool.push({
                    timeUs: entry.timeUs,
                    label: entry.label,
                    kind: entry.kind === 'chapter' ? 'chapter' : 'marker',
                  });
                }
              }
            }
          } catch {
            // Ignore malformed timelineMarkerKeys metadata and treat spine markers normally
          }
        }
      }
    }
    const consumeTimelineMarkerKey = (
      globalUs: number,
      label: string,
      kind: 'marker' | 'chapter',
    ): boolean => {
      const idx = spineTimelineMarkerPool.findIndex(
        (k) => k.label === label && k.kind === kind && Math.abs(k.timeUs - globalUs) <= 2,
      );
      if (idx < 0) return false;
      spineTimelineMarkerPool.splice(idx, 1);
      return true;
    };

    const laneClips = new Map<number, InterchangeTimelineClip[]>();
    const timelineMarkers: InterchangeMarker[] = [];
    let clipCounter = 0;
    let markerCounter = 0;

    const pushClipToLane = (lane: number, clip: InterchangeTimelineClip): void => {
      const existing = laneClips.get(lane);
      if (existing) existing.push(clip);
      else laneClips.set(lane, [clip]);
    };

    const ZERO_TIME: {
      readonly numerator: bigint;
      readonly denominator: bigint;
      readonly us: number;
      readonly rounded: boolean;
    } = {
      numerator: 0n,
      denominator: 1n,
      us: 0,
      rounded: false,
    };

    const parseMarkersFromElement = (
      el: XmlElement,
      parentTimelineStartUs: number,
      parentSourceStart: {
        readonly numerator: bigint;
        readonly denominator: bigint;
        readonly us: number;
      },
      targetClipMarkers: InterchangeMarker[] | null,
      allowTimelineRedirect: boolean,
      path: string,
    ): void => {
      for (const child of el.children) {
        if (child.tag !== 'marker' && child.tag !== 'chapter-marker') continue;
        const startParsed = child.attributes.start
          ? safeParseFcpxmlTime(child.attributes.start, `${path}.@start`)
          : { ...parentSourceStart, rounded: false };
        if (startParsed.rounded) {
          losses.push({
            code: 'time-quantized',
            path,
            message: `Marker start "${child.attributes.start}" was rounded to integer microseconds.`,
          });
        }
        const durationUs = child.attributes.duration
          ? Math.max(0, safeParseFcpxmlTime(child.attributes.duration, `${path}.@duration`).us)
          : 0;
        const localDiff = safeRationalDiffToUs(startParsed, parentSourceStart, `${path}.@start`);
        const globalUs = Math.max(0, parentTimelineStartUs + localDiff.us);
        const label = child.attributes.value ?? 'Marker';
        const kind: 'marker' | 'chapter' = child.tag === 'chapter-marker' ? 'chapter' : 'marker';
        const routeToTimeline =
          targetClipMarkers === null ||
          (allowTimelineRedirect && consumeTimelineMarkerKey(globalUs, label, kind));
        const marker: InterchangeMarker = {
          id: `marker-${++markerCounter}`,
          timeUs: routeToTimeline ? globalUs : localDiff.us,
          ...(durationUs > 0 ? { durationUs } : {}),
          label,
          ...(child.attributes.note ? { note: child.attributes.note } : {}),
          kind,
        };
        if (routeToTimeline) timelineMarkers.push(marker);
        else targetClipMarkers.push(marker);
      }
    };

    const parseElementTransform = (el: XmlElement): InterchangeTransform | undefined => {
      const tr = xmlChild(el, 'adjust-transform');
      const blend = xmlChild(el, 'adjust-blend');
      if (!tr && !blend) return undefined;
      const pos = parseVector2(tr?.attributes.position);
      const scale = parseVector2(tr?.attributes.scale);
      const anchor = parseVector2(tr?.attributes.anchor);
      const rotRaw = tr?.attributes.rotation !== undefined ? Number(tr.attributes.rotation) : 0;
      const opacityRaw =
        blend?.attributes.amount !== undefined ? Number(blend.attributes.amount) : 1;
      const rotationDeg = Number.isFinite(rotRaw) ? (rotRaw === 0 ? 0 : -rotRaw) : 0;
      const scaleX = scale && scale[0] > 0 ? scale[0] : 1;
      const scaleY = scale && scale[1] > 0 ? scale[1] : 1;
      const x = pos ? pos[0] : 0;
      const y = pos ? (pos[1] === 0 ? 0 : -pos[1]) : 0;
      const anchorX = anchor ? 0.5 + anchor[0] / width : undefined;
      const anchorY = anchor ? 0.5 - anchor[1] / height : undefined;
      const opacity = Number.isFinite(opacityRaw) ? Math.min(1, Math.max(0, opacityRaw)) : 1;
      return {
        x,
        y,
        scaleX,
        scaleY,
        rotationDeg,
        ...(anchorX !== undefined && anchorY !== undefined ? { anchorX, anchorY } : {}),
        ...(opacity !== 1 ? { opacity } : {}),
      };
    };

    const parseClipGain = (
      el: XmlElement,
    ): { readonly gain?: number; readonly gainDb?: number } => {
      const vol = xmlChild(el, 'adjust-volume');
      if (!vol || !vol.attributes.amount) return {};
      const match = /^(-?\d+(?:\.\d+)?)\s*dB$/iu.exec(vol.attributes.amount.trim());
      if (!match) return {};
      const db = Number(match[1]);
      if (!Number.isFinite(db)) return {};
      return { gain: dbToLinearGain(db), gainDb: db };
    };

    const parseClipItem = (
      el: XmlElement,
      timelineStartUs: number,
      defaultLane: number,
      path: string,
    ): void => {
      const laneAttr =
        el.attributes.lane !== undefined ? Number.parseInt(el.attributes.lane, 10) : defaultLane;
      const lane = Number.isSafeInteger(laneAttr) ? laneAttr : defaultLane;
      const durParsed = el.attributes.duration
        ? safeParseFcpxmlTime(el.attributes.duration, `${path}.@duration`)
        : ZERO_TIME;
      const startParsed = el.attributes.start
        ? safeParseFcpxmlTime(el.attributes.start, `${path}.@start`)
        : ZERO_TIME;
      if (durParsed.rounded || startParsed.rounded) {
        losses.push({
          code: 'time-quantized',
          path,
          message: 'Clip time rational was rounded to nearest integer microsecond.',
        });
      }
      const durationUs = Math.max(1, durParsed.us);
      const sourceInUs = Math.max(0, startParsed.us);
      const clipId = `fcpxml-clip-${++clipCounter}`;
      const clipName = el.attributes.name || clipId;
      const enabled = el.attributes.enabled !== '0';

      for (const attr of Object.keys(el.attributes)) {
        if (!KNOWN_SPINE_CLIP_ATTRS.has(attr)) {
          losses.push({
            code: 'unsupported-attribute',
            path: `${path}.@${attr}`,
            message: `Unsupported FCPXML attribute "@${attr}" on <${el.tag}> was ignored.`,
          });
        }
      }

      const unsupportedEffects: Array<{
        readonly name: string;
        readonly effectId?: string;
        readonly category: string;
      }> = [];
      for (const child of el.children) {
        if (!KNOWN_SPINE_CHILD_TAGS.has(child.tag)) {
          const effName = child.attributes.name ?? child.tag;
          const effId = child.attributes.ref;
          unsupportedEffects.push({
            name: effName,
            ...(effId ? { effectId: effId } : {}),
            category: child.tag,
          });
          losses.push({
            code: 'unsupported-effect',
            path: `${path}.${child.tag}`,
            effectName: effName,
            message: `Unsupported FCPXML element <${child.tag}> (${effName}) was not imported as an active effect.`,
          });
        }
      }

      const clipMarkers: InterchangeMarker[] = [];
      parseMarkersFromElement(
        el,
        timelineStartUs,
        startParsed,
        clipMarkers,
        lane === 0,
        `${path}.markers`,
      );

      const transform = parseElementTransform(el);
      const gainInfo = parseClipGain(el);
      const role = el.attributes.audioRole ?? el.attributes.role ?? el.attributes.videoRole;

      if (el.tag === 'title') {
        const textEl = xmlChild(el, 'text');
        const styleRefs = textEl ? xmlChildren(textEl, 'text-style') : [];
        const textContent =
          styleRefs.length > 0 ? styleRefs.map((s) => s.text).join('') : (textEl?.text ?? clipName);
        const styleDefs = new Map<string, XmlElement>();
        for (const def of xmlChildren(el, 'text-style-def')) {
          const styleEl = xmlChild(def, 'text-style') ?? def;
          if (def.attributes.id) styleDefs.set(def.attributes.id, styleEl);
        }
        const primaryRef = styleRefs[0]?.attributes.ref;
        const resolvedStyle = primaryRef ? styleDefs.get(primaryRef) : styleRefs[0];
        const fontSizeNum = resolvedStyle?.attributes.fontSize
          ? Number(resolvedStyle.attributes.fontSize)
          : undefined;
        const alignRaw = resolvedStyle?.attributes.alignment;
        const align: 'start' | 'center' | 'end' =
          alignRaw === 'left' ? 'start' : alignRaw === 'right' ? 'end' : 'center';

        pushClipToLane(lane, {
          id: clipId,
          kind: 'title',
          name: clipName,
          startUs: timelineStartUs,
          durationUs,
          sourceInUs: 0,
          lane,
          ...(role ? { role } : {}),
          enabled,
          ...(transform ? { transform } : {}),
          title: {
            text: textContent,
            ...(resolvedStyle?.attributes.font
              ? { fontFamily: resolvedStyle.attributes.font }
              : {}),
            ...(fontSizeNum !== undefined && Number.isFinite(fontSizeNum) && fontSizeNum > 0
              ? { fontSizePx: fontSizeNum }
              : {}),
            ...(resolvedStyle?.attributes.fontColor
              ? { color: resolvedStyle.attributes.fontColor }
              : {}),
            direction: parseTextDirection(textContent),
            align,
            ...(resolvedStyle?.attributes.bold === '1' ? { bold: true } : {}),
            ...(resolvedStyle?.attributes.italic === '1' ? { italic: true } : {}),
          },
          ...(clipMarkers.length > 0 ? { markers: clipMarkers } : {}),
          ...(unsupportedEffects.length > 0 ? { unsupportedEffects } : {}),
        });
      } else {
        const assetId = el.attributes.ref;
        const asset = assetId ? assetMap.get(assetId) : undefined;
        const isAudioOnly =
          el.tag === 'audio' || lane < 0 || (asset?.hasVideo === false && asset?.hasAudio === true);
        const kind: InterchangeTimelineClip['kind'] = isAudioOnly
          ? 'audio'
          : (asset?.kind ?? 'video');
        pushClipToLane(lane, {
          id: clipId,
          kind,
          name: clipName,
          ...(assetId ? { assetId } : {}),
          startUs: timelineStartUs,
          durationUs,
          sourceInUs,
          lane,
          ...(role ? { role } : {}),
          ...(gainInfo.gain !== undefined ? { gain: gainInfo.gain, gainDb: gainInfo.gainDb } : {}),
          enabled,
          ...(transform ? { transform } : {}),
          ...(clipMarkers.length > 0 ? { markers: clipMarkers } : {}),
          ...(unsupportedEffects.length > 0 ? { unsupportedEffects } : {}),
        });
      }

      // Parse connected child clips inside this primary spine element.
      for (let ci = 0; ci < el.children.length; ci++) {
        const child = el.children[ci]!;
        if (
          child.tag === 'asset-clip' ||
          child.tag === 'clip' ||
          child.tag === 'title' ||
          child.tag === 'audio' ||
          child.tag === 'video'
        ) {
          const childOffset = child.attributes.offset
            ? safeParseFcpxmlTime(child.attributes.offset, `${path}.children[${ci}].@offset`).us
            : sourceInUs;
          const childStartUs = Math.max(0, timelineStartUs + (childOffset - sourceInUs));
          const childDefaultLane = child.tag === 'audio' ? -1 : 1;
          parseClipItem(child, childStartUs, childDefaultLane, `${path}.children[${ci}]`);
        }
      }
    };

    let spineCursorUs = 0;
    for (let si = 0; si < spine.children.length; si++) {
      const child = spine.children[si]!;
      const path = `$.sequence.spine[${si}]`;
      const explicitOffset = child.attributes.offset
        ? safeParseFcpxmlTime(child.attributes.offset, `${path}.@offset`).us
        : spineCursorUs;
      const itemTimelineStart = Math.max(0, explicitOffset);
      if (child.tag === 'gap') {
        const gapStartParsed = child.attributes.start
          ? safeParseFcpxmlTime(child.attributes.start, `${path}.@start`)
          : ZERO_TIME;
        const gapStartUs = gapStartParsed.us;
        const gapDurationUs = child.attributes.duration
          ? Math.max(0, safeParseFcpxmlTime(child.attributes.duration, `${path}.@duration`).us)
          : 0;
        parseMarkersFromElement(
          child,
          itemTimelineStart,
          gapStartParsed,
          null,
          false,
          `${path}.markers`,
        );
        for (let gi = 0; gi < child.children.length; gi++) {
          const nested = child.children[gi]!;
          if (
            nested.tag === 'asset-clip' ||
            nested.tag === 'clip' ||
            nested.tag === 'title' ||
            nested.tag === 'audio' ||
            nested.tag === 'video'
          ) {
            const nestedOffset = nested.attributes.offset
              ? safeParseFcpxmlTime(nested.attributes.offset, `${path}.children[${gi}].@offset`).us
              : gapStartUs;
            const nestedStartUs = Math.max(0, itemTimelineStart + (nestedOffset - gapStartUs));
            parseClipItem(
              nested,
              nestedStartUs,
              nested.tag === 'audio' ? -1 : 1,
              `${path}.children[${gi}]`,
            );
          }
        }
        spineCursorUs = itemTimelineStart + gapDurationUs;
      } else if (
        child.tag === 'asset-clip' ||
        child.tag === 'clip' ||
        child.tag === 'title' ||
        child.tag === 'audio' ||
        child.tag === 'video'
      ) {
        const durUs = child.attributes.duration
          ? Math.max(1, safeParseFcpxmlTime(child.attributes.duration, `${path}.@duration`).us)
          : 1;
        parseClipItem(child, itemTimelineStart, 0, path);
        spineCursorUs = itemTimelineStart + durUs;
      } else if (child.tag === 'transition') {
        losses.push({
          code: 'unsupported-effect',
          path,
          effectName: child.attributes.name ?? 'transition',
          message: `FCPXML spine transition "${child.attributes.name ?? 'transition'}" is not imported as an active transition.`,
        });
        const durUs = child.attributes.duration
          ? Math.max(0, safeParseFcpxmlTime(child.attributes.duration, `${path}.@duration`).us)
          : 0;
        spineCursorUs = Math.max(spineCursorUs, itemTimelineStart + durUs);
      } else if (child.tag === 'marker' || child.tag === 'chapter-marker') {
        parseMarkersFromElement(
          { tag: 'wrap', attributes: {}, children: [child], text: '' },
          0,
          ZERO_TIME,
          null,
          false,
          path,
        );
      } else {
        losses.push({
          code: 'unsupported-element',
          path,
          effectName: child.tag,
          message: `Unsupported FCPXML spine element <${child.tag}> was skipped.`,
        });
      }
    }

    // Also parse any markers directly placed under <sequence>.
    parseMarkersFromElement(sequence, 0, ZERO_TIME, null, false, '$.sequence.markers');

    const tracks: InterchangeTimelineTrack[] = [];
    const lanes = [...laneClips.keys()].sort((a, b) => a - b);
    let order = 0;
    for (const lane of lanes) {
      const clips = laneClips
        .get(lane)!
        .sort((a, b) => a.startUs - b.startUs || a.id.localeCompare(b.id));
      const hasOnlyAudio = lane < 0 || clips.every((c) => c.kind === 'audio');
      const hasOnlyTitles = clips.every((c) => c.kind === 'title');
      const kind: InterchangeTimelineTrack['kind'] = hasOnlyAudio
        ? 'audio'
        : hasOnlyTitles
          ? 'title'
          : 'video';
      const role = clips.find((c) => c.role)?.role;
      tracks.push({
        id:
          lane === 0
            ? 'track-primary'
            : lane > 0
              ? `track-lane-${lane}`
              : `track-audio-${Math.abs(lane)}`,
        kind,
        name:
          lane === 0
            ? 'Primary Storyline'
            : lane > 0
              ? `Video Lane ${lane}`
              : `Audio Lane ${Math.abs(lane)}`,
        order: order++,
        lane,
        ...(role ? { role } : {}),
        enabled: true,
        locked: false,
        clips,
      });
    }

    const seqDurationParsed = sequence.attributes.duration
      ? safeParseFcpxmlTime(sequence.attributes.duration, '$.sequence.@duration')
      : undefined;
    const maxClipEndUs = tracks.reduce(
      (max, track) => Math.max(max, ...track.clips.map((c) => c.startUs + c.durationUs)),
      0,
    );
    const durationUs = Math.max(seqDurationParsed?.us ?? 0, maxClipEndUs, spineCursorUs);

    const document: InterchangeTimelineDocument = {
      name: projectName ?? 'Imported FCPXML Project',
      width,
      height,
      frameRate,
      durationUs,
      ...(tcStartUs > 0 ? { tcStartUs } : {}),
      ...(dropFrame ? { dropFrame: true } : {}),
      assets: [...assetMap.values()],
      tracks,
      markers: timelineMarkers,
    };

    const fidelityReport = buildFidelityReport('fcpxml-1.10', 'import', document, losses, [
      'Imported FCPXML media references are unresolved relink hints unless matched explicitly to verified project originals.',
    ]);
    return { ok: true, document, fidelityReport, losses };
  } catch (error) {
    if (error instanceof FcpxmlImportTimeError) {
      return { ok: false, losses: [error.issue, ...losses] };
    }
    throw error;
  }
}
