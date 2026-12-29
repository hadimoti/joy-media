import {
  buildFidelityReport,
  escapeXml,
  escapeXmlBody,
  framesToUs,
  gcdBig,
  isRecord,
  isValidRationalRate,
  isValidXmlText,
  linearGainToDb,
  normalizeBundledMediaPath,
  parseXmlDocument,
  resolveEffectiveGain,
  usToFrames,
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

export type XmemlExportResult =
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

export type XmemlImportResult =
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

export function rationalToXmemlRate(rate: InterchangeRational): {
  readonly timebase: number;
  readonly ntsc: boolean;
  readonly exact: boolean;
} {
  const g = gcdBig(BigInt(rate.numerator), BigInt(rate.denominator));
  const num = BigInt(rate.numerator) / g;
  const den = BigInt(rate.denominator) / g;
  // Exact NTSC check: num / den === timebase * 1000 / 1001 => (num * 1001) % (den * 1000) === 0
  if (den === 1001n && (num * 1001n) % (den * 1000n) === 0n) {
    const tb = Number((num * 1001n) / (den * 1000n));
    if (Number.isSafeInteger(tb) && tb > 0) return { timebase: tb, ntsc: true, exact: true };
  }
  if (num % den === 0n) {
    const tb = Number(num / den);
    if (Number.isSafeInteger(tb) && tb > 0) return { timebase: tb, ntsc: false, exact: true };
  }
  // Approximate nearest integer timebase
  const approx = Math.max(1, Math.round(rate.numerator / rate.denominator));
  return { timebase: approx, ntsc: false, exact: false };
}

export function xmemlRateToRational(timebase: number, ntsc: boolean): InterchangeRational {
  if (!Number.isSafeInteger(timebase) || timebase <= 0) {
    throw new RangeError(`Invalid XMEML timebase "${timebase}".`);
  }
  return ntsc
    ? { numerator: timebase * 1000, denominator: 1001 }
    : { numerator: timebase, denominator: 1 };
}

function encodePathUrl(rawPath: string): string {
  if (/^[a-z]+:\/\//iu.test(rawPath)) return rawPath;
  const normalized = rawPath.replace(/\\/g, '/');
  const encoded = normalized
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return normalized.startsWith('/') ? `file://localhost${encoded}` : encoded;
}

function decodePathUrl(rawUrl: string): string {
  const withoutScheme = rawUrl.replace(/^file:\/\/localhost/iu, '').replace(/^file:\/\//iu, '');
  try {
    return decodeURIComponent(withoutScheme);
  } catch {
    return withoutScheme;
  }
}

function renderRateXml(
  rate: { readonly timebase: number; readonly ntsc: boolean },
  indent: string,
): string {
  return [
    `${indent}<rate>`,
    `${indent}  <timebase>${rate.timebase}</timebase>`,
    `${indent}  <ntsc>${rate.ntsc ? 'TRUE' : 'FALSE'}</ntsc>`,
    `${indent}</rate>`,
  ].join('\n');
}

function renderMarkerXml(
  marker: InterchangeMarker,
  rate: InterchangeRational,
  indent: string,
  losses: InterchangeIssue[],
  path: string,
): string[] {
  if (!isValidXmlText(marker.label)) {
    losses.push({
      code: 'invalid-marker-text',
      path,
      message: 'Marker label omitted because it is empty or invalid XML 1.0 text.',
    });
    return [];
  }
  const inTick = usToFrames(Math.max(0, marker.timeUs), rate);
  const outTick =
    marker.durationUs !== undefined && marker.durationUs > 0
      ? usToFrames(marker.timeUs + marker.durationUs, rate).frames
      : -1;
  if (inTick.rounded) {
    losses.push({
      code: 'time-quantized',
      path,
      message: `Marker "${marker.label}" time (${marker.timeUs} us) rounded to frame ${inTick.frames}.`,
    });
  }
  return [
    `${indent}<marker>`,
    `${indent}  <name>${escapeXmlBody(marker.label)}</name>`,
    `${indent}  <comment>${escapeXmlBody(marker.note ?? '')}</comment>`,
    `${indent}  <in>${inTick.frames}</in>`,
    `${indent}  <out>${outTick}</out>`,
    ...(marker.color && isValidXmlText(marker.color)
      ? [`${indent}  <color>${escapeXmlBody(marker.color)}</color>`]
      : []),
    `${indent}</marker>`,
  ];
}

function renderBasicMotionFilter(
  transform: InterchangeTransform,
  canvasWidth: number,
  canvasHeight: number,
  indent: string,
): string[] {
  const lines: string[] = [];
  const scalePercent = transform.scaleY * 100;
  const centerHoriz = transform.x / canvasWidth;
  const centerVert = transform.y / canvasHeight;
  const hasMotion =
    transform.x !== 0 ||
    transform.y !== 0 ||
    transform.scaleX !== 1 ||
    transform.scaleY !== 1 ||
    transform.rotationDeg !== 0 ||
    (transform.anchorX !== undefined && transform.anchorX !== 0.5) ||
    (transform.anchorY !== undefined && transform.anchorY !== 0.5);

  if (hasMotion) {
    const anchorHoriz = (transform.anchorX ?? 0.5) - 0.5;
    const anchorVert = (transform.anchorY ?? 0.5) - 0.5;
    lines.push(
      `${indent}<filter>`,
      `${indent}  <effect>`,
      `${indent}    <name>Basic Motion</name>`,
      `${indent}    <effectid>basic</effectid>`,
      `${indent}    <effectcategory>motion</effectcategory>`,
      `${indent}    <effecttype>motion</effecttype>`,
      `${indent}    <mediatype>video</mediatype>`,
      `${indent}    <parameter>`,
      `${indent}      <parameterid>scale</parameterid>`,
      `${indent}      <name>Scale</name>`,
      `${indent}      <valuemin>0</valuemin>`,
      `${indent}      <valuemax>10000</valuemax>`,
      `${indent}      <value>${scalePercent}</value>`,
      `${indent}    </parameter>`,
      ...(transform.scaleX !== transform.scaleY && Math.abs(transform.scaleY) > 1e-9
        ? [
            `${indent}    <parameter>`,
            `${indent}      <parameterid>aspect</parameterid>`,
            `${indent}      <name>Aspect</name>`,
            `${indent}      <value>${transform.scaleX / transform.scaleY}</value>`,
            `${indent}    </parameter>`,
          ]
        : []),
      `${indent}    <parameter>`,
      `${indent}      <parameterid>rotation</parameterid>`,
      `${indent}      <name>Rotation</name>`,
      `${indent}      <valuemin>-36000</valuemin>`,
      `${indent}      <valuemax>36000</valuemax>`,
      `${indent}      <value>${transform.rotationDeg}</value>`,
      `${indent}    </parameter>`,
      `${indent}    <parameter>`,
      `${indent}      <parameterid>center</parameterid>`,
      `${indent}      <name>Center</name>`,
      `${indent}      <value>`,
      `${indent}        <horiz>${centerHoriz}</horiz>`,
      `${indent}        <vert>${centerVert}</vert>`,
      `${indent}      </value>`,
      `${indent}    </parameter>`,
      `${indent}    <parameter>`,
      `${indent}      <parameterid>centerOffset</parameterid>`,
      `${indent}      <name>Anchor Point</name>`,
      `${indent}      <value>`,
      `${indent}        <horiz>${anchorHoriz}</horiz>`,
      `${indent}        <vert>${anchorVert}</vert>`,
      `${indent}      </value>`,
      `${indent}    </parameter>`,
      `${indent}  </effect>`,
      `${indent}</filter>`,
    );
  }
  if (transform.opacity !== undefined && transform.opacity !== 1) {
    lines.push(
      `${indent}<filter>`,
      `${indent}  <effect>`,
      `${indent}    <name>Opacity</name>`,
      `${indent}    <effectid>opacity</effectid>`,
      `${indent}    <effectcategory>motion</effectcategory>`,
      `${indent}    <effecttype>motion</effecttype>`,
      `${indent}    <mediatype>video</mediatype>`,
      `${indent}    <parameter>`,
      `${indent}      <parameterid>opacity</parameterid>`,
      `${indent}      <name>Opacity</name>`,
      `${indent}      <valuemin>0</valuemin>`,
      `${indent}      <valuemax>100</valuemax>`,
      `${indent}      <value>${Math.round(transform.opacity * 100 * 1000) / 1000}</value>`,
      `${indent}    </parameter>`,
      `${indent}  </effect>`,
      `${indent}</filter>`,
    );
  }
  return lines;
}

/** Export rational timeline tracks, cuts, transforms, titles, audio levels, and markers to Premiere/Resolve XMEML v4/v5. */
export function exportXmemlTimeline(
  doc: InterchangeTimelineDocument,
  options: {
    readonly version?: 4 | 5;
    readonly bakedOverlayAssets?: Readonly<Record<string, BakedOverlayAssetRef>>;
    readonly includeDisabledSourcePlateTrack?: boolean;
  } = {},
): XmemlExportResult {
  if (
    !isRecord(doc) ||
    !isValidXmlText(doc.name) ||
    !Number.isSafeInteger(doc.width) ||
    doc.width < 1 ||
    !Number.isSafeInteger(doc.height) ||
    doc.height < 1 ||
    !isValidRationalRate(doc.frameRate) ||
    !Number.isSafeInteger(doc.durationUs) ||
    doc.durationUs < 0 ||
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

  const effectiveDoc = applyBakedOverlayAssetsToDocument(doc, {
    bakedOverlayAssets: options.bakedOverlayAssets,
    includeDisabledSourcePlateTrack: options.includeDisabledSourcePlateTrack,
  });
  const version = options.version ?? 5;
  const losses: InterchangeIssue[] = [];
  const xRate = rationalToXmemlRate(effectiveDoc.frameRate);
  if (!xRate.exact) {
    losses.push({
      code: 'xmeml-rate-approximated',
      path: '$.frameRate',
      message: `Frame rate ${effectiveDoc.frameRate.numerator}/${effectiveDoc.frameRate.denominator} is not an integer or NTSC timebase; approximated as ${xRate.timebase} fps.`,
    });
  }
  const effectiveRate = xmemlRateToRational(xRate.timebase, xRate.ntsc);
  const assetById = new Map(effectiveDoc.assets.map((asset) => [asset.id, asset] as const));
  const emittedFiles = new Set<string>();

  const renderFileElement = (
    assetId: string,
    minDurationFrames: number,
    indent: string,
  ): string[] => {
    const fileId = `file-${assetId}`;
    if (emittedFiles.has(fileId)) {
      return [`${indent}<file id="${escapeXml(fileId)}"/>`];
    }
    emittedFiles.add(fileId);
    const asset = assetById.get(assetId);
    if (!asset) {
      losses.push({
        code: 'missing-asset-metadata',
        path: `$.assets.${assetId}`,
        assetId,
        message: `Clip references missing asset metadata "${assetId}".`,
      });
      return [
        `${indent}<file id="${escapeXml(fileId)}"><name>${escapeXmlBody(assetId)}</name></file>`,
      ];
    }
    const assetRate = asset.frameRate ? rationalToXmemlRate(asset.frameRate) : xRate;
    const assetEffRate = xmemlRateToRational(assetRate.timebase, assetRate.ntsc);
    const durationFrames = Math.max(
      minDurationFrames,
      asset.durationUs !== undefined ? usToFrames(asset.durationUs, assetEffRate).frames : 1,
    );
    const pathRef = asset.relativePath ?? asset.relinkHint;
    if (!pathRef) {
      losses.push({
        code: 'media-unresolved',
        path: `$.assets.${asset.id}`,
        assetId: asset.id,
        message: `Asset "${asset.name}" has no media location; exported without <pathurl>.`,
      });
    }
    const hasVideo = asset.hasVideo ?? (asset.kind === 'video' || asset.kind === 'image');
    const hasAudio = asset.hasAudio ?? (asset.kind === 'video' || asset.kind === 'audio');
    return [
      `${indent}<file id="${escapeXml(fileId)}">`,
      `${indent}  <name>${escapeXmlBody(asset.name)}</name>`,
      ...(pathRef
        ? [`${indent}  <pathurl>${escapeXmlBody(encodePathUrl(pathRef))}</pathurl>`]
        : []),
      renderRateXml(assetRate, `${indent}  `),
      `${indent}  <duration>${durationFrames}</duration>`,
      `${indent}  <media>`,
      ...(hasVideo
        ? [
            `${indent}    <video>`,
            `${indent}      <samplecharacteristics>`,
            renderRateXml(assetRate, `${indent}        `),
            `${indent}        <width>${asset.width ?? doc.width}</width>`,
            `${indent}        <height>${asset.height ?? doc.height}</height>`,
            `${indent}      </samplecharacteristics>`,
            `${indent}    </video>`,
          ]
        : []),
      ...(hasAudio
        ? [
            `${indent}    <audio>`,
            `${indent}      <samplecharacteristics>`,
            `${indent}        <depth>16</depth>`,
            `${indent}        <samplerate>48000</samplerate>`,
            `${indent}      </samplecharacteristics>`,
            `${indent}      <channelcount>2</channelcount>`,
            `${indent}    </audio>`,
          ]
        : []),
      `${indent}  </media>`,
      `${indent}</file>`,
    ];
  };

  const renderTrack = (
    track: InterchangeTimelineTrack,
    ti: number,
    mediaKind: 'video' | 'audio',
  ): string[] => {
    const lines: string[] = [
      `        <track>`,
      `          <enabled>${track.enabled ? 'TRUE' : 'FALSE'}</enabled>`,
      `          <locked>${track.locked ? 'TRUE' : 'FALSE'}</locked>`,
    ];
    const clips = [...track.clips].sort(
      (a, b) => a.startUs - b.startUs || a.id.localeCompare(b.id),
    );
    for (let ci = 0; ci < clips.length; ci++) {
      const clip = clips[ci]!;
      const path = `$.tracks[${ti}].clips[${ci}]`;
      const startFrame = usToFrames(clip.startUs, effectiveRate);
      const endFrame = usToFrames(clip.startUs + clip.durationUs, effectiveRate);
      const inFrame = usToFrames(clip.sourceInUs, effectiveRate);
      const durFrames = Math.max(1, endFrame.frames - startFrame.frames);
      const outFrame = inFrame.frames + durFrames;
      if (startFrame.rounded || endFrame.rounded || inFrame.rounded) {
        losses.push({
          code: 'time-quantized',
          path,
          message: `Clip "${clip.id}" timing was quantized to exact ${effectiveRate.numerator}/${effectiveRate.denominator} frame boundaries.`,
        });
      }
      if (clip.playbackRate !== undefined && clip.playbackRate !== 1) {
        losses.push({
          code: 'speed-effect-unsupported',
          path,
          effectName: `playbackRate:${clip.playbackRate}`,
          message: `Clip "${clip.id}" playback rate (${clip.playbackRate}x) is not represented in the XMEML subset.`,
        });
      }
      if (clip.reversed === true) {
        losses.push({
          code: 'reverse-effect-unsupported',
          path,
          effectName: 'reversed',
          message: `Clip "${clip.id}" reverse direction is not represented in the XMEML subset.`,
        });
      }
      for (const eff of clip.unsupportedEffects ?? []) {
        losses.push({
          code: 'unsupported-effect',
          path,
          effectName: eff.name,
          message: `Effect "${eff.name}" (${eff.category}) is not supported in XMEML export and was omitted.`,
        });
      }

      if (mediaKind === 'video' && clip.kind === 'title') {
        const title = clip.title ?? { text: clip.name };
        lines.push(
          `          <generatoritem id="${escapeXml(clip.id)}">`,
          `            <name>${escapeXmlBody(clip.name)}</name>`,
          `            <duration>${durFrames}</duration>`,
          renderRateXml(xRate, '            '),
          `            <start>${startFrame.frames}</start>`,
          `            <end>${endFrame.frames}</end>`,
          `            <in>0</in>`,
          `            <out>${durFrames}</out>`,
          `            <enabled>${clip.enabled !== false ? 'TRUE' : 'FALSE'}</enabled>`,
          `            <effect>`,
          `              <name>Text</name>`,
          `              <effectid>Text</effectid>`,
          `              <effectcategory>Text</effectcategory>`,
          `              <effecttype>generator</effecttype>`,
          `              <mediatype>video</mediatype>`,
          `              <parameter>`,
          `                <parameterid>str</parameterid>`,
          `                <name>Text</name>`,
          `                <value>${escapeXmlBody(title.text)}</value>`,
          `              </parameter>`,
          ...(title.fontFamily
            ? [
                `              <parameter>`,
                `                <parameterid>fontname</parameterid>`,
                `                <name>Font</name>`,
                `                <value>${escapeXmlBody(title.fontFamily)}</value>`,
                `              </parameter>`,
              ]
            : []),
          ...(title.fontSizePx !== undefined
            ? [
                `              <parameter>`,
                `                <parameterid>fontsize</parameterid>`,
                `                <name>Size</name>`,
                `                <value>${title.fontSizePx}</value>`,
                `              </parameter>`,
              ]
            : []),
          `            </effect>`,
          ...(clip.transform
            ? renderBasicMotionFilter(clip.transform, doc.width, doc.height, '            ')
            : []),
          ...(clip.markers ?? []).flatMap((m, mi) =>
            renderMarkerXml(
              { ...m, timeUs: clip.startUs + m.timeUs },
              effectiveRate,
              '            ',
              losses,
              `${path}.markers[${mi}]`,
            ),
          ),
          `          </generatoritem>`,
        );
      } else {
        const gain = resolveEffectiveGain(clip);
        lines.push(
          `          <clipitem id="${escapeXml(clip.id)}">`,
          `            <name>${escapeXmlBody(clip.name)}</name>`,
          `            <enabled>${clip.enabled !== false ? 'TRUE' : 'FALSE'}</enabled>`,
          `            <duration>${durFrames}</duration>`,
          renderRateXml(xRate, '            '),
          `            <start>${startFrame.frames}</start>`,
          `            <end>${endFrame.frames}</end>`,
          `            <in>${inFrame.frames}</in>`,
          `            <out>${outFrame}</out>`,
          ...(clip.assetId ? renderFileElement(clip.assetId, outFrame, '            ') : []),
          ...(mediaKind === 'video' && clip.transform
            ? renderBasicMotionFilter(clip.transform, doc.width, doc.height, '            ')
            : []),
          ...(mediaKind === 'audio' && (gain.linear !== 1 || clip.mute === true)
            ? [
                `            <filter>`,
                `              <effect>`,
                `                <name>Audio Levels</name>`,
                `                <effectid>audiolevels</effectid>`,
                `                <effectcategory>audiolevels</effectcategory>`,
                `                <effecttype>audiolevels</effecttype>`,
                `                <mediatype>audio</mediatype>`,
                `                <parameter>`,
                `                  <parameterid>level</parameterid>`,
                `                  <name>Level</name>`,
                `                  <valuemin>0</valuemin>`,
                `                  <valuemax>3.98107</valuemax>`,
                `                  <value>${gain.linear}</value>`,
                `                </parameter>`,
                `              </effect>`,
                `            </filter>`,
              ]
            : []),
          ...(clip.markers ?? []).flatMap((m, mi) =>
            renderMarkerXml(
              { ...m, timeUs: clip.startUs + m.timeUs },
              effectiveRate,
              '            ',
              losses,
              `${path}.markers[${mi}]`,
            ),
          ),
          `          </clipitem>`,
        );
      }
    }
    lines.push(`        </track>`);
    return lines;
  };

  for (const eff of effectiveDoc.unsupportedEffects ?? []) {
    losses.push({
      code: 'unsupported-effect',
      path: eff.path,
      effectName: eff.name,
      message: eff.reason,
    });
  }

  const maxClipEndUs = effectiveDoc.tracks.reduce(
    (max, track) =>
      Math.max(max, ...track.clips.map((c: InterchangeTimelineClip) => c.startUs + c.durationUs)),
    0,
  );
  const seqDurationFrames = Math.max(
    1,
    usToFrames(Math.max(effectiveDoc.durationUs, maxClipEndUs), effectiveRate).frames,
  );
  const videoTracks = effectiveDoc.tracks
    .map((track, index) => ({ track, index }))
    .filter(({ track }) => track.kind === 'video' || track.kind === 'title');
  const audioTracks = effectiveDoc.tracks
    .map((track, index) => ({ track, index }))
    .filter(({ track }) => track.kind === 'audio');

  const xml = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE xmeml>`,
    `<xmeml version="${version}">`,
    `  <sequence id="seq-1">`,
    `    <name>${escapeXmlBody(effectiveDoc.name)}</name>`,
    `    <duration>${seqDurationFrames}</duration>`,
    renderRateXml(xRate, '    '),
    `    <timecode>`,
    renderRateXml(xRate, '      '),
    `      <string>00:00:00:00</string>`,
    `      <frame>${effectiveDoc.tcStartUs ? usToFrames(effectiveDoc.tcStartUs, effectiveRate).frames : 0}</frame>`,
    `      <displayformat>${effectiveDoc.dropFrame ? 'DF' : 'NDF'}</displayformat>`,
    `    </timecode>`,
    `    <media>`,
    `      <video>`,
    `        <format>`,
    `          <samplecharacteristics>`,
    renderRateXml(xRate, '            '),
    `            <width>${effectiveDoc.width}</width>`,
    `            <height>${effectiveDoc.height}</height>`,
    `            <pixelaspectratio>square</pixelaspectratio>`,
    `          </samplecharacteristics>`,
    `        </format>`,
    ...videoTracks.flatMap(({ track, index }) => renderTrack(track, index, 'video')),
    `      </video>`,
    `      <audio>`,
    `        <format>`,
    `          <samplecharacteristics>`,
    `            <depth>16</depth>`,
    `            <samplerate>48000</samplerate>`,
    `          </samplecharacteristics>`,
    `        </format>`,
    ...audioTracks.flatMap(({ track, index }) => renderTrack(track, index, 'audio')),
    `      </audio>`,
    `    </media>`,
    ...effectiveDoc.markers.flatMap((m, mi) =>
      renderMarkerXml(m, effectiveRate, '    ', losses, `$.markers[${mi}]`),
    ),
    `  </sequence>`,
    `</xmeml>`,
    '',
  ].join('\n');

  const formatId = version === 4 ? 'xmeml-4' : 'xmeml-5';
  const fidelityReport = buildFidelityReport(formatId, 'export', effectiveDoc, losses, [
    'XMEML represents video/audio tracks, frame cuts, Basic Motion, Opacity, Text generators, Audio Levels, and markers; custom filters and keyframed curves are reported as losses.',
  ]);
  return { ok: true, xml, fidelityReport, losses };
}

function parseXmlRate(
  rateEl: XmlElement | undefined,
  fallback: InterchangeRational,
): InterchangeRational {
  if (!rateEl) return fallback;
  const tbRaw = xmlChild(rateEl, 'timebase')?.text.trim();
  const ntscRaw = xmlChild(rateEl, 'ntsc')?.text.trim().toUpperCase();
  if (!tbRaw) return fallback;
  const timebase = Number.parseInt(tbRaw, 10);
  if (!Number.isSafeInteger(timebase) || timebase <= 0) return fallback;
  return xmemlRateToRational(timebase, ntscRaw === 'TRUE');
}

function collectFiles(el: XmlElement, files: Map<string, XmlElement>): void {
  if (
    el.tag === 'file' &&
    el.attributes.id &&
    (el.children.length > 0 || !files.has(el.attributes.id))
  ) {
    const existing = files.get(el.attributes.id);
    if (!existing || el.children.length > existing.children.length) {
      files.set(el.attributes.id, el);
    }
  }
  for (const child of el.children) {
    collectFiles(child, files);
  }
}

class XmemlImportTimeError extends Error {
  readonly issue: InterchangeIssue;
  constructor(issue: InterchangeIssue) {
    super(issue.message);
    this.issue = issue;
  }
}

function safeFramesToUs(
  frames: number,
  rate: InterchangeRational,
  path: string,
): ReturnType<typeof framesToUs> {
  try {
    return framesToUs(frames, rate);
  } catch (error) {
    throw new XmemlImportTimeError({
      code: 'invalid-time',
      path,
      severity: 'error',
      message:
        error instanceof Error
          ? error.message
          : `Invalid XMEML frame count "${frames}" at ${path}.`,
    });
  }
}

function parseXmemlMarkers(
  parentEl: XmlElement,
  rate: InterchangeRational,
  clipStartFrames: number | null,
  counter: { value: number },
  losses: InterchangeIssue[],
  path: string,
): InterchangeMarker[] {
  const markers: InterchangeMarker[] = [];
  for (const m of xmlChildren(parentEl, 'marker')) {
    const label = xmlChild(m, 'name')?.text ?? 'Marker';
    const comment = xmlChild(m, 'comment')?.text;
    const color = xmlChild(m, 'color')?.text;
    const inVal = Number.parseInt(xmlChild(m, 'in')?.text.trim() ?? '0', 10);
    const outVal = Number.parseInt(xmlChild(m, 'out')?.text.trim() ?? '-1', 10);
    const inFrames = Number.isSafeInteger(inVal) && inVal >= 0 ? inVal : 0;
    const relativeFrames =
      clipStartFrames === null ? inFrames : Math.max(0, inFrames - clipStartFrames);
    const relativeTime = safeFramesToUs(relativeFrames, rate, `${path}.in`);
    if (relativeTime.rounded) {
      losses.push({
        code: 'time-quantized',
        path,
        message: `Marker "${label}" frame ${inFrames} rounded to integer microseconds.`,
      });
    }
    const durationUs =
      Number.isSafeInteger(outVal) && outVal > inFrames
        ? safeFramesToUs(outVal - inFrames, rate, `${path}.out`).us
        : 0;
    markers.push({
      id: `xmeml-marker-${++counter.value}`,
      timeUs: relativeTime.us,
      ...(durationUs > 0 ? { durationUs } : {}),
      label,
      ...(comment ? { note: comment } : {}),
      ...(color ? { color } : {}),
      kind: 'marker',
    });
  }
  return markers;
}

/** Import Premiere Pro / DaVinci Resolve XMEML v4/v5 into JOY's rational interchange timeline model. */
export function importXmemlTimeline(xml: string): XmemlImportResult {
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
          message: error instanceof Error ? error.message : 'Malformed XMEML document.',
        },
      ],
    };
  }
  if (root.tag !== 'xmeml') {
    return {
      ok: false,
      losses: [
        {
          code: 'invalid-root',
          path: '$',
          severity: 'error',
          message: `Expected <xmeml> root, got <${root.tag}>.`,
        },
      ],
    };
  }

  const losses: InterchangeIssue[] = [];
  try {
    const versionRaw = root.attributes.version;
    const formatId = versionRaw === '4' ? 'xmeml-4' : 'xmeml-5';
    if (versionRaw !== '4' && versionRaw !== '5') {
      losses.push({
        code: 'xmeml-version-warning',
        path: '$.xmeml.@version',
        message: `XMEML version "${versionRaw ?? 'unspecified'}" is outside v4/v5; parsed using XMEML v5 rules.`,
      });
    }

    const findSequence = (el: XmlElement): XmlElement | undefined => {
      if (el.tag === 'sequence') return el;
      for (const child of el.children) {
        const found = findSequence(child);
        if (found) return found;
      }
      return undefined;
    };
    const sequence = findSequence(root);
    if (!sequence) {
      return {
        ok: false,
        losses: [
          {
            code: 'missing-sequence',
            path: '$',
            severity: 'error',
            message: 'XMEML contains no <sequence> element.',
          },
        ],
      };
    }

    const fileDefs = new Map<string, XmlElement>();
    collectFiles(root, fileDefs);

    const seqRate = parseXmlRate(xmlChild(sequence, 'rate'), { numerator: 30, denominator: 1 });
    const seqName = xmlChild(sequence, 'name')?.text || 'Imported XMEML Sequence';
    const seqDurationFramesRaw = Number.parseInt(
      xmlChild(sequence, 'duration')?.text.trim() ?? '0',
      10,
    );
    const seqDurationFrames =
      Number.isSafeInteger(seqDurationFramesRaw) && seqDurationFramesRaw >= 0
        ? seqDurationFramesRaw
        : 0;
    const timecodeEl = xmlChild(sequence, 'timecode');
    const tcFrameRaw = Number.parseInt(
      xmlChild(timecodeEl ?? sequence, 'frame')?.text.trim() ?? '0',
      10,
    );
    const tcStartUs =
      Number.isSafeInteger(tcFrameRaw) && tcFrameRaw > 0
        ? safeFramesToUs(tcFrameRaw, seqRate, '$.sequence.timecode.frame').us
        : 0;
    const dropFrame =
      xmlChild(timecodeEl ?? sequence, 'displayformat')
        ?.text.trim()
        .toUpperCase() === 'DF';

    const mediaEl = xmlChild(sequence, 'media');
    const videoEl = mediaEl ? xmlChild(mediaEl, 'video') : undefined;
    const audioEl = mediaEl ? xmlChild(mediaEl, 'audio') : undefined;

    const videoSample = videoEl
      ? xmlChild(xmlChild(videoEl, 'format') ?? videoEl, 'samplecharacteristics')
      : undefined;
    const widthParsed = Number.parseInt(
      xmlChild(videoSample ?? sequence, 'width')?.text.trim() ?? '1920',
      10,
    );
    const heightParsed = Number.parseInt(
      xmlChild(videoSample ?? sequence, 'height')?.text.trim() ?? '1080',
      10,
    );
    const width = Number.isSafeInteger(widthParsed) && widthParsed > 0 ? widthParsed : 1920;
    const height = Number.isSafeInteger(heightParsed) && heightParsed > 0 ? heightParsed : 1080;

    const assets = new Map<string, InterchangeMediaAsset>();
    const markerCounter = { value: 0 };

    const resolveAsset = (
      fileEl: XmlElement | undefined,
      kind: 'video' | 'audio',
    ): string | undefined => {
      if (!fileEl) return undefined;
      const rawFileId = fileEl.attributes.id;
      const resolvedEl = rawFileId ? (fileDefs.get(rawFileId) ?? fileEl) : fileEl;
      const assetId = rawFileId ?? `file-${assets.size + 1}`;
      if (!assets.has(assetId)) {
        const name = xmlChild(resolvedEl, 'name')?.text || assetId;
        const rawPathUrl = xmlChild(resolvedEl, 'pathurl')?.text.trim();
        const decodedHint = rawPathUrl ? decodePathUrl(rawPathUrl) : undefined;
        const portableRel =
          decodedHint !== undefined ? normalizeBundledMediaPath(decodedHint) : undefined;
        const fileRate = parseXmlRate(xmlChild(resolvedEl, 'rate'), seqRate);
        const fileDurFramesRaw = Number.parseInt(
          xmlChild(resolvedEl, 'duration')?.text.trim() ?? '0',
          10,
        );
        const fileDurUs =
          Number.isSafeInteger(fileDurFramesRaw) && fileDurFramesRaw > 0
            ? safeFramesToUs(fileDurFramesRaw, fileRate, `$.assets.${assetId}.duration`).us
            : undefined;
        const fileMedia = xmlChild(resolvedEl, 'media');
        const fileVideo = fileMedia ? xmlChild(fileMedia, 'video') : undefined;
        const fileVideoSc = fileVideo ? xmlChild(fileVideo, 'samplecharacteristics') : undefined;
        const fW = Number.parseInt(
          xmlChild(fileVideoSc ?? resolvedEl, 'width')?.text.trim() ?? '',
          10,
        );
        const fH = Number.parseInt(
          xmlChild(fileVideoSc ?? resolvedEl, 'height')?.text.trim() ?? '',
          10,
        );
        assets.set(assetId, {
          id: assetId,
          kind,
          name,
          ...(portableRel
            ? { relativePath: portableRel }
            : decodedHint
              ? { relinkHint: decodedHint }
              : {}),
          ...(Number.isSafeInteger(fW) && fW > 0 ? { width: fW } : {}),
          ...(Number.isSafeInteger(fH) && fH > 0 ? { height: fH } : {}),
          ...(fileDurUs !== undefined ? { durationUs: fileDurUs } : {}),
          frameRate: fileRate,
          hasVideo: kind === 'video' || Boolean(fileVideo),
          hasAudio: kind === 'audio' || Boolean(fileMedia && xmlChild(fileMedia, 'audio')),
        });
        if (!portableRel) {
          losses.push({
            code: 'media-unresolved',
            path: `$.assets.${assetId}`,
            assetId,
            referenceName: name,
            ...(decodedHint ? { relinkHint: decodedHint } : {}),
            message: decodedHint
              ? `XMEML file "${name}" is external and retained only as an untrusted relink hint.`
              : `XMEML file "${name}" has no <pathurl> and requires explicit relinking.`,
          });
        }
      }
      return assetId;
    };

    const tracks: InterchangeTimelineTrack[] = [];
    let trackOrder = 0;

    const parseTracks = (container: XmlElement | undefined, kind: 'video' | 'audio'): void => {
      if (!container) return;
      const trackElements = xmlChildren(container, 'track');
      for (let ti = 0; ti < trackElements.length; ti++) {
        const trackEl = trackElements[ti]!;
        const enabled = xmlChild(trackEl, 'enabled')?.text.trim().toUpperCase() !== 'FALSE';
        const locked = xmlChild(trackEl, 'locked')?.text.trim().toUpperCase() === 'TRUE';
        const clips: InterchangeTimelineClip[] = [];

        for (let ci = 0; ci < trackEl.children.length; ci++) {
          const item = trackEl.children[ci]!;
          const path = `$.media.${kind}.track[${ti}].children[${ci}]`;
          if (item.tag === 'transitionitem') {
            const effName =
              xmlChild(xmlChild(item, 'effect') ?? item, 'name')?.text ?? 'transition';
            losses.push({
              code: 'unsupported-effect',
              path,
              effectName: effName,
              message: `XMEML transition "${effName}" is not imported as an active transition.`,
            });
            continue;
          }
          if (item.tag !== 'clipitem' && item.tag !== 'generatoritem') continue;

          const clipRate = parseXmlRate(xmlChild(item, 'rate'), seqRate);
          const startF = Number.parseInt(xmlChild(item, 'start')?.text.trim() ?? '-1', 10);
          const endF = Number.parseInt(xmlChild(item, 'end')?.text.trim() ?? '-1', 10);
          const inF = Number.parseInt(xmlChild(item, 'in')?.text.trim() ?? '0', 10);
          const durF = Number.parseInt(xmlChild(item, 'duration')?.text.trim() ?? '0', 10);

          if (
            !Number.isSafeInteger(startF) ||
            startF < 0 ||
            !Number.isSafeInteger(endF) ||
            endF <= startF
          ) {
            losses.push({
              code: 'invalid-clip-bounds',
              path,
              message: `XMEML <${item.tag}> "${item.attributes.id ?? ci}" has invalid or transition-linked start/end bounds (${startF}..${endF}) and was skipped.`,
            });
            continue;
          }
          const safeInF = Number.isSafeInteger(inF) && inF >= 0 ? inF : 0;
          const startUsRes = safeFramesToUs(startF, clipRate, `${path}.start`);
          const endUsRes = safeFramesToUs(endF, clipRate, `${path}.end`);
          const inUsRes = safeFramesToUs(safeInF, clipRate, `${path}.in`);
          if (startUsRes.rounded || endUsRes.rounded || inUsRes.rounded) {
            losses.push({
              code: 'time-quantized',
              path,
              message: `XMEML clip "${item.attributes.id ?? ci}" frame positions rounded to integer microseconds.`,
            });
          }
          const durationUs = Math.max(1, endUsRes.us - startUsRes.us);
          const clipId = item.attributes.id || `xmeml-${kind}-${ti}-${ci}`;
          const clipName = xmlChild(item, 'name')?.text || clipId;
          const clipEnabled = xmlChild(item, 'enabled')?.text.trim().toUpperCase() !== 'FALSE';

          let transform: InterchangeTransform | undefined;
          let gain: number | undefined;
          let gainDb: number | undefined;
          const unsupportedEffects: Array<{
            readonly name: string;
            readonly effectId?: string;
            readonly category: string;
          }> = [];

          const applyMotionFilter = (effectEl: XmlElement): void => {
            let x = 0;
            let y = 0;
            let scaleX = 1;
            let scaleY = 1;
            let aspect = 1;
            let rotationDeg = 0;
            let anchorX: number | undefined;
            let anchorY: number | undefined;
            for (const param of xmlChildren(effectEl, 'parameter')) {
              const pid = xmlChild(param, 'parameterid')?.text.trim();
              const valEl = xmlChild(param, 'value');
              if (!pid || !valEl) continue;
              if (pid === 'scale') {
                const s = Number(valEl.text.trim()) / 100;
                if (Number.isFinite(s) && s > 0) {
                  scaleX = s;
                  scaleY = s;
                }
              } else if (pid === 'aspect') {
                const a = Number(valEl.text.trim());
                if (Number.isFinite(a) && a > 0) aspect = a;
              } else if (pid === 'rotation') {
                const r = Number(valEl.text.trim());
                if (Number.isFinite(r)) rotationDeg = r;
              } else if (pid === 'center') {
                const h = Number(xmlChild(valEl, 'horiz')?.text.trim() ?? '0');
                const v = Number(xmlChild(valEl, 'vert')?.text.trim() ?? '0');
                if (Number.isFinite(h)) x = h * width;
                if (Number.isFinite(v)) y = v * height;
              } else if (pid === 'centerOffset') {
                const h = Number(xmlChild(valEl, 'horiz')?.text.trim() ?? '0');
                const v = Number(xmlChild(valEl, 'vert')?.text.trim() ?? '0');
                if (Number.isFinite(h)) anchorX = 0.5 + h;
                if (Number.isFinite(v)) anchorY = 0.5 + v;
              }
            }
            if (aspect !== 1) {
              scaleX = scaleY * aspect;
            }
            transform = {
              ...(transform ?? { x: 0, y: 0, scaleX: 1, scaleY: 1, rotationDeg: 0 }),
              x,
              y,
              scaleX,
              scaleY,
              rotationDeg,
              ...(anchorX !== undefined && anchorY !== undefined ? { anchorX, anchorY } : {}),
            };
          };

          for (const filter of xmlChildren(item, 'filter')) {
            const effect = xmlChild(filter, 'effect');
            if (!effect) continue;
            const effectId = xmlChild(effect, 'effectid')?.text.trim().toLowerCase() ?? '';
            const effectName = xmlChild(effect, 'name')?.text.trim() ?? effectId;
            if (effectId === 'basic') {
              applyMotionFilter(effect);
            } else if (effectId === 'opacity') {
              const valText = xmlChild(
                xmlChild(effect, 'parameter') ?? effect,
                'value',
              )?.text.trim();
              const opVal = Number(valText ?? '100') / 100;
              if (Number.isFinite(opVal)) {
                transform = {
                  ...(transform ?? { x: 0, y: 0, scaleX: 1, scaleY: 1, rotationDeg: 0 }),
                  opacity: Math.min(1, Math.max(0, opVal)),
                };
              }
            } else if (effectId === 'audiolevels') {
              for (const param of xmlChildren(effect, 'parameter')) {
                if (xmlChild(param, 'parameterid')?.text.trim() === 'level') {
                  const lvl = Number(xmlChild(param, 'value')?.text.trim() ?? '1');
                  if (Number.isFinite(lvl) && lvl >= 0) {
                    gain = lvl;
                    gainDb = linearGainToDb(lvl);
                  }
                }
              }
            } else {
              unsupportedEffects.push({
                name: effectName || 'unknown',
                ...(effectId ? { effectId } : {}),
                category: 'xmeml-filter',
              });
              losses.push({
                code: 'unsupported-effect',
                path: `${path}.filter`,
                effectName: effectName || effectId,
                message: `XMEML filter "${effectName || effectId}" is not natively supported and was recorded as a loss.`,
              });
            }
          }

          const clipMarkers = parseXmemlMarkers(
            item,
            clipRate,
            startF,
            markerCounter,
            losses,
            `${path}.markers`,
          );

          if (item.tag === 'generatoritem') {
            const effect = xmlChild(item, 'effect');
            let text = clipName;
            let fontFamily: string | undefined;
            let fontSizePx: number | undefined;
            if (effect) {
              for (const param of xmlChildren(effect, 'parameter')) {
                const pid = xmlChild(param, 'parameterid')?.text.trim();
                const val = xmlChild(param, 'value')?.text;
                if (pid === 'str' && val !== undefined) text = val;
                else if (pid === 'fontname' && val) fontFamily = val;
                else if (pid === 'fontsize' && val) {
                  const sz = Number(val);
                  if (Number.isFinite(sz) && sz > 0) fontSizePx = sz;
                }
              }
            }
            clips.push({
              id: clipId,
              kind: 'title',
              name: clipName,
              startUs: startUsRes.us,
              durationUs,
              sourceInUs: 0,
              enabled: clipEnabled,
              ...(transform ? { transform } : {}),
              title: {
                text,
                ...(fontFamily ? { fontFamily } : {}),
                ...(fontSizePx !== undefined ? { fontSizePx } : {}),
              },
              ...(clipMarkers.length > 0 ? { markers: clipMarkers } : {}),
              ...(unsupportedEffects.length > 0 ? { unsupportedEffects } : {}),
            });
          } else {
            const assetId = resolveAsset(xmlChild(item, 'file'), kind);
            if (durF > 0 && endF - startF > durF && !assetId) {
              losses.push({
                code: 'invalid-duration',
                path,
                message: `Clip "${clipName}" cut duration exceeds clip duration.`,
              });
            }
            clips.push({
              id: clipId,
              kind,
              name: clipName,
              ...(assetId ? { assetId } : {}),
              startUs: startUsRes.us,
              durationUs,
              sourceInUs: inUsRes.us,
              ...(gain !== undefined ? { gain, ...(gainDb !== undefined ? { gainDb } : {}) } : {}),
              enabled: clipEnabled,
              ...(transform ? { transform } : {}),
              ...(clipMarkers.length > 0 ? { markers: clipMarkers } : {}),
              ...(unsupportedEffects.length > 0 ? { unsupportedEffects } : {}),
            });
          }
        }

        const trackKind: InterchangeTimelineTrack['kind'] =
          kind === 'video' && clips.length > 0 && clips.every((c) => c.kind === 'title')
            ? 'title'
            : kind;
        tracks.push({
          id: `xmeml-${kind}-${ti + 1}`,
          kind: trackKind,
          name: `${kind === 'video' ? 'V' : 'A'}${ti + 1}`,
          order: trackOrder++,
          enabled,
          locked,
          clips: clips.sort((a, b) => a.startUs - b.startUs || a.id.localeCompare(b.id)),
        });
      }
    };

    parseTracks(videoEl, 'video');
    parseTracks(audioEl, 'audio');

    const markers = parseXmemlMarkers(
      sequence,
      seqRate,
      null,
      markerCounter,
      losses,
      '$.sequence.markers',
    );
    const maxClipEndUs = tracks.reduce(
      (max, track) => Math.max(max, ...track.clips.map((c) => c.startUs + c.durationUs)),
      0,
    );
    const seqDurUs =
      seqDurationFrames > 0
        ? safeFramesToUs(seqDurationFrames, seqRate, '$.sequence.duration').us
        : 0;

    const document: InterchangeTimelineDocument = {
      name: seqName,
      width,
      height,
      frameRate: seqRate,
      durationUs: Math.max(seqDurUs, maxClipEndUs),
      ...(tcStartUs > 0 ? { tcStartUs } : {}),
      ...(dropFrame ? { dropFrame: true } : {}),
      assets: [...assets.values()],
      tracks,
      markers,
    };

    const fidelityReport = buildFidelityReport(formatId, 'import', document, losses, [
      'Imported XMEML media paths are unresolved relink hints unless matched explicitly to verified project originals.',
    ]);
    return { ok: true, document, fidelityReport, losses };
  } catch (error) {
    if (error instanceof XmemlImportTimeError) {
      return { ok: false, losses: [error.issue, ...losses] };
    }
    throw error;
  }
}
