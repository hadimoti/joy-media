/**
 * REL-01-T2 — Deterministic creator smoke journeys for JOY Media v1.1.4:
 *   1. Rational 2D bilingual EN/FA (U+200C ZWNJ) edit + multi-bus audio stems
 *   2. Offline PNG-to-3D logo scene clip with GLB round-trip & preview/headless parity
 *   3. Timeline interchange sidecars (FCPXML 1.10, XMEML v5, OTIO Timeline.1, CapCut draft)
 */
import { layoutTemplatedCaptionNodes, rtlStressCues } from '@joy-media/captions-core';
import {
  exportFcpxmlTimeline,
  importFcpxmlTimeline,
  exportXmemlTimeline,
  importXmemlTimeline,
  type InterchangeMarker,
  type InterchangeTimelineClip,
  type InterchangeTimelineDocument,
  type InterchangeTimelineTrack,
} from '@joy-media/export-core';
import {
  buildLogoSceneDocumentFromContours,
  extractLogoContoursFromRgba,
} from '@joy-media/job-protocol';
import {
  TEXT_TEMPLATES,
  exportSceneDocumentToGlb,
  frameStartUs,
  importGlbToSceneDocument,
  rational,
  textDocumentToString,
  updateSceneLight,
  validateSceneDocumentV1,
  type Rational,
  type TextDocumentV1,
} from '@joy-media/project-schema';
import type { RenderFrameIR, TextNode } from '@joy-media/render-ir';
import { renderHeadlessFrame, renderHeadlessScene3D } from '@joy-media/renderer-headless';
import { renderPixiPreview } from '@joy-media/renderer-pixi';
import { compareGoldenFrame, digestRgba } from './index.js';

export const BILINGUAL_PERSIAN_ZWNJ_TITLE = 'می‌خواهم تست کنم — JOY 1.1.4' as const;
const US_PER_SECOND = 1_000_000;

export interface AudioBusStemSummary {
  readonly busId: 'dialogue' | 'music' | 'sfx';
  readonly sampleRate: number;
  readonly sampleCount: number;
  readonly peak: number;
  readonly rms: number;
  readonly gain: number;
  readonly samples: readonly number[];
  readonly digestHex: string;
}

export interface Bilingual2dAudioSmokeResult {
  readonly journeyId: 'bilingual-2d-audio-stems';
  readonly frameRate: Rational;
  readonly frameTimestampsUs: readonly [number, number];
  readonly preservedZwnj: boolean;
  readonly titleText: string;
  readonly rtlCaptionCount: number;
  readonly previewHeadlessParity: readonly boolean[];
  readonly frameDigests: readonly [string, string];
  readonly audioSampleRate: number;
  readonly stems: readonly AudioBusStemSummary[];
  readonly masterMixDigestHex: string;
  readonly masterPeak: number;
  readonly soloBusParity: boolean;
  readonly passed: boolean;
}

export interface Offline3dSceneSmokeResult {
  readonly journeyId: 'offline-3d-scene-clip';
  readonly sceneId: string;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly glbByteLength: number;
  readonly glbValidationIssues: readonly string[];
  readonly networkRequestsAttempted: number;
  readonly keyframeDiffers: boolean;
  readonly opaquePixelCount: number;
  readonly transparentPixelCount: number;
  readonly compositedParity: boolean;
  readonly sampledCompositeColor: {
    readonly r: number;
    readonly g: number;
    readonly b: number;
    readonly a: 255;
  };
  readonly sampledCompositeBounds: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly frameDigests: readonly [string, string];
  readonly passed: boolean;
}

export interface OtioSidecarSummary {
  readonly ok: boolean;
  readonly trackCount: number;
  readonly clipCount: number;
  readonly gapCount: number;
  readonly markerLabels: readonly string[];
  readonly preservedZwnjTitle: boolean;
  readonly otio: Record<string, unknown>;
}

export interface CapcutSidecarSummary {
  readonly ok: boolean;
  readonly trackCount: number;
  readonly clipCount: number;
  readonly markerLabels: readonly string[];
  readonly preservedZwnjTitle: boolean;
  readonly draftContent: Record<string, unknown>;
  readonly draftMetaInfo: Record<string, unknown>;
}

export interface TimelineInterchangeSmokeResult {
  readonly journeyId: 'timeline-interchange-sidecars';
  readonly sourceTimelineName: string;
  readonly fcpxml: {
    readonly ok: boolean;
    readonly trackCount: number;
    readonly clipCount: number;
    readonly markerLabels: readonly string[];
    readonly preservedZwnjTitle: boolean;
    readonly xmlByteLength: number;
  };
  readonly xmeml: {
    readonly ok: boolean;
    readonly trackCount: number;
    readonly clipCount: number;
    readonly markerLabels: readonly string[];
    readonly preservedZwnjTitle: boolean;
    readonly xmlByteLength: number;
  };
  readonly otio: OtioSidecarSummary;
  readonly capcut: CapcutSidecarSummary;
  readonly passed: boolean;
}

export interface CreatorSmokeSuiteResult {
  readonly version: '1.1.4';
  readonly passed: boolean;
  readonly journeys: {
    readonly bilingual2dAudio: Bilingual2dAudioSmokeResult;
    readonly offline3dScene: Offline3dSceneSmokeResult;
    readonly timelineInterchange: TimelineInterchangeSmokeResult;
  };
}

function digestFloat64Samples(samples: readonly number[]): string {
  let hash = 0xcbf29ce484222325n;
  for (const value of samples) {
    const quantized = Math.round(value * 1_000_000);
    const unsigned = BigInt.asUintN(32, BigInt(quantized));
    hash ^= unsigned;
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}

function computePeakAndRms(samples: readonly number[]): {
  readonly peak: number;
  readonly rms: number;
} {
  let peak = 0;
  let sumSq = 0;
  for (const s of samples) {
    const abs = Math.abs(s);
    if (abs > peak) peak = abs;
    sumSq += s * s;
  }
  const rms = samples.length > 0 ? Math.sqrt(sumSq / samples.length) : 0;
  return {
    peak: Number(peak.toFixed(6)),
    rms: Number(rms.toFixed(6)),
  };
}

function colorFromHex(hex: string): {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: 255;
} {
  return {
    r: Number.parseInt(hex.slice(1, 3), 16),
    g: Number.parseInt(hex.slice(3, 5), 16),
    b: Number.parseInt(hex.slice(5, 7), 16),
    a: 255,
  };
}

/**
 * Journey 1: 2D bilingual EN/FA (U+200C ZWNJ) rational timeline edit + multi-bus audio stems.
 */
export function runBilingual2dAndAudioStemsSmoke(): Bilingual2dAudioSmokeResult {
  const frameRate = rational(30_000, 1_001);
  const t0 = frameStartUs(0, frameRate);
  const t15 = frameStartUs(15, frameRate);

  const template =
    TEXT_TEMPLATES.find((item) => item.id === 'rtl-editorial-title') ?? TEXT_TEMPLATES[0];
  if (!template) {
    throw new Error('Expected TEXT_TEMPLATES to contain at least one template');
  }

  const textDoc: TextDocumentV1 = {
    version: 1,
    blocks: [
      {
        id: 'bilingual-zwnj-header',
        direction: 'rtl',
        align: 'start',
        runs: [
          { text: 'می‌خواهم تست کنم — ' },
          {
            text: 'JOY 1.1.4',
            style: {
              fontFamily: 'Inter Variable',
              fontSizePx: 28,
              fontWeight: 600,
              fill: { kind: 'solid', color: '#43e0ac' },
            },
          },
        ],
      },
    ],
  };
  const titleText = textDocumentToString(textDoc);
  const baseColorHex =
    template.style.fill.kind === 'solid'
      ? template.style.fill.color
      : (template.style.fill.stops[0]?.color ?? '#ffffff');

  const titleNode = (timeUs: number): TextNode => ({
    kind: 'text',
    id: 'bilingual-title-node',
    text: titleText,
    color: colorFromHex(baseColorHex),
    direction: 'rtl',
    align: 'start',
    fontFamily: template.style.fontFamily,
    fontSizePx: template.style.fontSizePx,
    fontWeight: template.style.fontWeight,
    italic: template.style.italic,
    zIndex: 2,
    opacity: 1,
    transform: {
      translateX: Math.round(140 + (timeUs / US_PER_SECOND) * 24),
      translateY: 36,
      scaleX: 1,
      scaleY: 1,
    },
    spans: textDoc.blocks[0]!.runs.map((run) => ({
      text: run.text,
      color:
        run.style?.fill?.kind === 'solid'
          ? colorFromHex(run.style.fill.color)
          : colorFromHex(baseColorHex),
      ...(run.style?.fontFamily ? { fontFamily: run.style.fontFamily } : {}),
      ...(run.style?.fontSizePx ? { fontSizePx: run.style.fontSizePx } : {}),
      ...(run.style?.fontWeight ? { fontWeight: run.style.fontWeight } : {}),
    })),
  });

  const captionNodes = layoutTemplatedCaptionNodes(rtlStressCues(), {
    viewportWidth: 320,
    viewportHeight: 180,
  }) as readonly TextNode[];

  const frames: readonly RenderFrameIR[] = [t0, t15].map((timeUs, idx) => ({
    version: 1,
    compositionId: 'bilingual-2d-smoke',
    timeUs,
    viewport: { width: 320, height: 180, dpr: 1 },
    background: { r: 12, g: 14, b: 20, a: 255 },
    nodes: [
      {
        kind: 'video-frame',
        id: 'primary-footage',
        zIndex: 0,
        opacity: 1,
        transform: { translateX: 20 + idx * 8, translateY: 20, scaleX: 1, scaleY: 1 },
        width: 140,
        height: 80,
        sourceTimeUs: timeUs,
        color: { r: 44, g: 112, b: 215, a: 255 },
      },
      titleNode(timeUs),
      ...captionNodes.map((node, capIdx) => ({ ...node, zIndex: 10 + capIdx })),
    ],
  }));

  const comparisons = frames.map((frame) => compareGoldenFrame(frame));

  // Deterministic 3-bus audio stem synthesis (256 samples @ 48 kHz)
  const audioSampleRate = 48_000;
  const sampleCount = 256;
  const busSpecs: ReadonlyArray<{
    readonly busId: 'dialogue' | 'music' | 'sfx';
    readonly gain: number;
    readonly freqHz: number;
    readonly amp: number;
  }> = [
    { busId: 'dialogue', gain: 0.9, freqHz: 440, amp: 0.35 },
    { busId: 'music', gain: 0.5, freqHz: 220, amp: 0.3 },
    { busId: 'sfx', gain: 0.75, freqHz: 880, amp: 0.25 },
  ];

  const stems: AudioBusStemSummary[] = busSpecs.map(({ busId, gain, freqHz, amp }) => {
    const samples: number[] = [];
    for (let i = 0; i < sampleCount; i += 1) {
      const env = Math.sin((Math.PI * (i + 1)) / (sampleCount + 1));
      const raw = Math.sin((2 * Math.PI * freqHz * i) / audioSampleRate) * amp * env;
      samples.push(Number((raw * gain).toFixed(6)));
    }
    const stats = computePeakAndRms(samples);
    return {
      busId,
      sampleRate: audioSampleRate,
      sampleCount,
      peak: stats.peak,
      rms: stats.rms,
      gain,
      samples,
      digestHex: digestFloat64Samples(samples),
    };
  });

  const masterSamples: number[] = [];
  for (let i = 0; i < sampleCount; i += 1) {
    const sum =
      (stems[0]!.samples[i] ?? 0) + (stems[1]!.samples[i] ?? 0) + (stems[2]!.samples[i] ?? 0);
    masterSamples.push(Number(Math.max(-1, Math.min(1, sum)).toFixed(6)));
  }
  const masterStats = computePeakAndRms(masterSamples);
  const soloBusParity =
    stems.every((s) => s.peak > 0 && s.rms > 0) &&
    new Set(stems.map((s) => s.digestHex)).size === 3 &&
    masterStats.peak > 0 &&
    masterStats.peak <= 1;

  const rtlCaptionCount = captionNodes.filter((n) => n.direction === 'rtl').length;
  const preservedZwnj = titleText === BILINGUAL_PERSIAN_ZWNJ_TITLE && titleText.includes('\u200C');
  const previewHeadlessParity = comparisons.map((c) => c.identical);
  const passed =
    preservedZwnj &&
    rtlCaptionCount > 0 &&
    previewHeadlessParity.every(Boolean) &&
    comparisons[0]!.previewDigest !== comparisons[1]!.previewDigest &&
    soloBusParity;

  return {
    journeyId: 'bilingual-2d-audio-stems',
    frameRate,
    frameTimestampsUs: [t0, t15],
    preservedZwnj,
    titleText,
    rtlCaptionCount,
    previewHeadlessParity,
    frameDigests: [comparisons[0]!.previewDigest, comparisons[1]!.previewDigest],
    audioSampleRate,
    stems,
    masterMixDigestHex: digestFloat64Samples(masterSamples),
    masterPeak: masterStats.peak,
    soloBusParity,
    passed,
  };
}

function makeOfflineCrestRgba(width = 48, height = 48): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const dx = Math.abs(x - cx);
      const dy = Math.abs(y - cy);
      const inOuter = dx <= 15 && dy <= 15 && dx + dy <= 24;
      const inHole = dx <= 4 && dy <= 4;
      if (inOuter && !inHole) {
        const o = (y * width + x) * 4;
        rgba[o] = 240;
        rgba[o + 1] = 188;
        rgba[o + 2] = 56;
        rgba[o + 3] = 255;
      }
    }
  }
  return rgba;
}

/**
 * Journey 2: Offline PNG-to-3D extruded logo scene clip, GLB round-trip, lighting edit, alpha frames, preview parity.
 */
export function runOffline3dSceneClipSmoke(): Offline3dSceneSmokeResult {
  const width = 48;
  const height = 48;
  const rgba = makeOfflineCrestRgba(width, height);
  const contour = extractLogoContoursFromRgba({
    width,
    height,
    rgba,
    alphaThreshold: 128,
    maxInputPixels: 262_144,
    extrusionDepth: 0.28,
    bevelSize: 0.03,
  });
  const baseScene = buildLogoSceneDocumentFromContours(contour, {
    sceneId: 'rel01-offline-logo-scene',
    sourceAssetId: 'offline-logo-rgba',
  });
  const litScene = updateSceneLight(baseScene, 'key-light', {
    intensity: 1.95,
    color: [1, 0.96, 0.88],
  });
  const animatedScene = {
    ...litScene,
    animations: [
      {
        id: 'logo-turntable',
        name: 'Logo Turntable',
        durationSec: 1,
        tracks: [
          {
            targetKind: 'node' as const,
            targetId: 'logo-node',
            property: 'rotation' as const,
            interpolation: 'linear' as const,
            timesSec: [0, 1],
            values: [0, 0, 0, 0, 1.05, 0],
          },
        ],
      },
    ],
  };

  if (!validateSceneDocumentV1(animatedScene)) {
    throw new Error('Generated offline 3D scene document failed schema validation');
  }

  const glbBytes = exportSceneDocumentToGlb(animatedScene);
  const reimportedGlb = importGlbToSceneDocument(glbBytes);

  const renderW = 96;
  const renderH = 96;
  const rate = rational(24, 1);
  const clip = {
    id: 'rel01-3d-clip',
    startUs: 0,
    durationUs: US_PER_SECOND,
    sourceInUs: 0,
    playbackRate: 1,
  };

  const rendered0 = renderHeadlessScene3D({
    scene: animatedScene,
    width: renderW,
    height: renderH,
    frameIndex: 0,
    frameRate: rate,
    clip,
    background: { r: 0, g: 0, b: 0, a: 0 },
  });
  const rendered12 = renderHeadlessScene3D({
    scene: animatedScene,
    width: renderW,
    height: renderH,
    frameIndex: 12,
    frameRate: rate,
    clip,
    background: { r: 0, g: 0, b: 0, a: 0 },
  });

  let opaquePixelCount = 0;
  let transparentPixelCount = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let minX = renderW;
  let minY = renderH;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < renderH; y += 1) {
    for (let x = 0; x < renderW; x += 1) {
      const o = (y * renderW + x) * 4;
      const a = rendered0.pixels[o + 3] ?? 0;
      if (a === 255) {
        opaquePixelCount += 1;
        sumR += rendered0.pixels[o] ?? 0;
        sumG += rendered0.pixels[o + 1] ?? 0;
        sumB += rendered0.pixels[o + 2] ?? 0;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      } else if (a === 0) {
        transparentPixelCount += 1;
      }
    }
  }

  const digest0 = digestRgba(rendered0.pixels);
  const digest12 = digestRgba(rendered12.pixels);
  const keyframeDiffers = digest0 !== digest12;

  // Sample actual rendered 3D logo RGBA pixels & bounds into a lightweight 2D RenderFrameIR card
  const sampledCompositeColor =
    opaquePixelCount > 0
      ? {
          r: Math.round(sumR / opaquePixelCount),
          g: Math.round(sumG / opaquePixelCount),
          b: Math.round(sumB / opaquePixelCount),
          a: 255 as const,
        }
      : { r: 0, g: 0, b: 0, a: 255 as const };
  const sampledCompositeBounds =
    maxX >= minX && maxY >= minY
      ? {
          x: Math.round((minX / renderW) * 64),
          y: Math.round((minY / renderH) * 36),
          width: Math.max(4, Math.round(((maxX - minX + 1) / renderW) * 64)),
          height: Math.max(4, Math.round(((maxY - minY + 1) / renderH) * 36)),
        }
      : { x: 16, y: 6, width: 16, height: 12 };

  const compositeFrame: RenderFrameIR = {
    version: 1,
    compositionId: 'offline-3d-composited-card',
    timeUs: 500_000,
    viewport: { width: 64, height: 36, dpr: 1 },
    background: { r: 16, g: 18, b: 24, a: 255 },
    nodes: [
      {
        kind: 'sprite',
        id: 'scene-3d-proxy-card',
        zIndex: 0,
        opacity: 1,
        transform: {
          translateX: sampledCompositeBounds.x,
          translateY: sampledCompositeBounds.y,
          scaleX: 1,
          scaleY: 1,
        },
        width: sampledCompositeBounds.width,
        height: sampledCompositeBounds.height,
        color: sampledCompositeColor,
      },
      {
        kind: 'text',
        id: 'scene-3d-badge',
        zIndex: 1,
        opacity: 1,
        transform: { translateX: 18, translateY: 28, scaleX: 1, scaleY: 1 },
        text: '3D',
        color: { r: 240, g: 244, b: 255, a: 255 },
      },
    ],
  };
  const compositeComp = compareGoldenFrame(compositeFrame);
  const previewRender = renderPixiPreview(compositeFrame);
  const headlessRender = renderHeadlessFrame(compositeFrame);
  const compositedParity =
    compositeComp.identical &&
    digestRgba(previewRender.pixels) === digestRgba(headlessRender.pixels);

  const logoMesh = animatedScene.meshes?.['logo-mesh'];
  const vertexCount = logoMesh ? Math.floor(logoMesh.positions.length / 3) : 0;
  const triangleCount = logoMesh ? Math.floor((logoMesh.indices?.length ?? 0) / 3) : 0;
  const networkRequestsAttempted =
    rendered0.networkRequestsAttempted + rendered12.networkRequestsAttempted;
  const glbIssues = [...reimportedGlb.parsedGlb.validationIssues];

  const passed =
    networkRequestsAttempted === 0 &&
    vertexCount > 0 &&
    triangleCount > 0 &&
    glbBytes.byteLength > 0 &&
    glbIssues.length === 0 &&
    keyframeDiffers &&
    opaquePixelCount > 200 &&
    transparentPixelCount > 200 &&
    (sampledCompositeColor.r > 0 || sampledCompositeColor.g > 0 || sampledCompositeColor.b > 0) &&
    compositedParity;

  return {
    journeyId: 'offline-3d-scene-clip',
    sceneId: animatedScene.id,
    vertexCount,
    triangleCount,
    glbByteLength: glbBytes.byteLength,
    glbValidationIssues: glbIssues,
    networkRequestsAttempted,
    keyframeDiffers,
    opaquePixelCount,
    transparentPixelCount,
    compositedParity,
    sampledCompositeColor,
    sampledCompositeBounds,
    frameDigests: [digest0, digest12],
    passed,
  };
}

export function createCreatorInterchangeFixture(): InterchangeTimelineDocument {
  const markers: readonly InterchangeMarker[] = [
    {
      id: 'tl-m1',
      timeUs: 1_001_000,
      durationUs: 33_367,
      label: 'فصل_اول',
      note: 'Bilingual chapter transition',
      kind: 'chapter',
    },
  ];
  const videoTrack: InterchangeTimelineTrack = {
    id: 'track-v1',
    kind: 'video',
    name: 'V1 Primary',
    order: 0,
    lane: 0,
    enabled: true,
    locked: false,
    clips: [
      {
        id: 'clip-v1-a',
        kind: 'video',
        name: 'Intro Cut',
        assetId: 'asset-main',
        startUs: 0,
        durationUs: 1_001_000,
        sourceInUs: 333_667,
        role: 'dialogue',
        gain: 0.9,
        markers: [
          {
            id: 'cm-1',
            timeUs: 333_667,
            label: 'نقطهٔ_برش',
            note: 'Beat cut marker',
            kind: 'marker',
          },
        ],
      },
      {
        id: 'clip-v1-b',
        kind: 'video',
        name: 'Main Cut',
        assetId: 'asset-main',
        startUs: 1_334_667,
        durationUs: 667_333,
        sourceInUs: 667_333,
        role: 'dialogue',
        gain: 1,
      },
    ],
  };
  const titleTrack: InterchangeTimelineTrack = {
    id: 'track-titles',
    kind: 'title',
    name: 'Titles',
    order: 1,
    lane: 1,
    role: 'titles',
    enabled: true,
    locked: false,
    clips: [
      {
        id: 'clip-title-1',
        kind: 'title',
        name: 'عنوان_اول',
        startUs: 0,
        durationUs: 1_001_000,
        sourceInUs: 0,
        lane: 1,
        role: 'titles',
        title: {
          text: BILINGUAL_PERSIAN_ZWNJ_TITLE,
          fontFamily: 'Vazirmatn Variable',
          fontSizePx: 72,
          color: '1 1 1 1',
          direction: 'rtl',
          align: 'center',
          bold: true,
        },
      },
    ],
  };
  const audioTrack: InterchangeTimelineTrack = {
    id: 'track-a1',
    kind: 'audio',
    name: 'A1 Music',
    order: 2,
    lane: -1,
    role: 'music',
    enabled: true,
    locked: false,
    clips: [
      {
        id: 'clip-a1-bgm',
        kind: 'audio',
        name: 'Music Bed',
        assetId: 'asset-music',
        startUs: 0,
        durationUs: 2_002_000,
        sourceInUs: 0,
        lane: -1,
        role: 'music',
        gain: 0.25,
      },
    ],
  };

  return {
    name: 'پروژهٔ_آزمایشی_1_1_4',
    width: 1920,
    height: 1080,
    frameRate: { numerator: 30_000, denominator: 1_001 },
    durationUs: 2_002_000,
    assets: [
      {
        id: 'asset-main',
        kind: 'video',
        name: 'ویدیؤ_اصلی.mp4',
        relativePath:
          './media/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef.mp4',
        width: 1920,
        height: 1080,
        durationUs: 5_005_000,
        frameRate: { numerator: 30_000, denominator: 1_001 },
        hasVideo: true,
        hasAudio: true,
      },
      {
        id: 'asset-music',
        kind: 'audio',
        name: 'موسیقی_متن.wav',
        relativePath:
          './media/fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210.wav',
        durationUs: 4_004_000,
        frameRate: { numerator: 30_000, denominator: 1_001 },
        hasVideo: false,
        hasAudio: true,
      },
    ],
    tracks: [videoTrack, titleTrack, audioTrack],
    markers,
  };
}

interface InterchangeRate {
  readonly numerator: number;
  readonly denominator: number;
}

function makeOtioTime(us: number, rate: InterchangeRate): Record<string, unknown> {
  const value = Math.round((us * rate.numerator) / (US_PER_SECOND * rate.denominator));
  const fps = Math.round((rate.numerator / rate.denominator) * 1000) / 1000;
  return {
    OTIO_SCHEMA: 'RationalTime.1',
    value,
    rate: fps,
  };
}

function makeOtioRange(
  startUs: number,
  durationUs: number,
  rate: InterchangeRate,
): Record<string, unknown> {
  return {
    OTIO_SCHEMA: 'TimeRange.1',
    start_time: makeOtioTime(startUs, rate),
    duration: makeOtioTime(durationUs, rate),
  };
}

/** Deterministic OTIO Timeline.1 encoder/verifier aligned with @joy-media/timeline-engine. */
export function buildAndVerifyOtioSidecar(doc: InterchangeTimelineDocument): OtioSidecarSummary {
  const assetById = new Map(doc.assets.map((asset) => [asset.id, asset] as const));
  let gapCount = 0;
  let clipCount = 0;

  const children = doc.tracks.map((track) => {
    const items: Record<string, unknown>[] = [];
    const sorted = [...track.clips].sort((a, b) => a.startUs - b.startUs);
    let cursor = 0;
    for (const clip of sorted) {
      if (clip.startUs > cursor) {
        gapCount += 1;
        items.push({
          OTIO_SCHEMA: 'Gap.1',
          name: 'Gap',
          source_range: makeOtioRange(0, clip.startUs - cursor, doc.frameRate),
          metadata: {},
          effects: [],
          markers: [],
        });
      }
      clipCount += 1;
      const asset = clip.assetId ? assetById.get(clip.assetId) : undefined;
      const effects: Record<string, unknown>[] = [];
      if (clip.kind === 'title' && clip.title) {
        effects.push({
          OTIO_SCHEMA: 'Effect.1',
          name: 'Title',
          effect_name: 'Title',
          metadata: { ...clip.title },
        });
      }
      const mediaRef =
        clip.kind === 'title'
          ? {
              OTIO_SCHEMA: 'GeneratorReference.1',
              name: clip.name,
              generator_kind: 'Title',
              metadata: { ...clip.title },
            }
          : {
              OTIO_SCHEMA: 'ExternalReference.1',
              name: asset?.name ?? clip.name,
              target_url: asset?.relativePath ?? `./media/${clip.id}.mp4`,
              metadata: {},
            };
      items.push({
        OTIO_SCHEMA: 'Clip.2',
        name: clip.name,
        source_range: makeOtioRange(clip.sourceInUs, clip.durationUs, doc.frameRate),
        enabled: clip.enabled ?? true,
        effects,
        markers: (clip.markers ?? []).map((marker) => ({
          OTIO_SCHEMA: 'Marker.2',
          name: marker.label,
          marked_range: makeOtioRange(
            clip.sourceInUs + marker.timeUs,
            marker.durationUs ?? 0,
            doc.frameRate,
          ),
          color: marker.color ?? 'GREEN',
          metadata: {
            ...(marker.note ? { note: marker.note } : {}),
            ...(marker.kind ? { kind: marker.kind } : {}),
          },
        })),
        media_references: { DEFAULT_MEDIA: mediaRef },
        active_media_reference_key: 'DEFAULT_MEDIA',
        metadata: {
          joyClipId: clip.id,
          ...(clip.role ? { role: clip.role } : {}),
        },
      });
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
      children: items,
      effects: [],
      markers: [],
    };
  });

  const otio: Record<string, unknown> = {
    OTIO_SCHEMA: 'Timeline.1',
    name: doc.name,
    global_start_time: null,
    metadata: {
      joy: {
        width: doc.width,
        height: doc.height,
        frameRate: doc.frameRate,
        durationUs: doc.durationUs,
      },
    },
    tracks: {
      OTIO_SCHEMA: 'Stack.1',
      name: 'tracks',
      children,
      effects: [],
      markers: doc.markers.map((marker) => ({
        OTIO_SCHEMA: 'Marker.2',
        name: marker.label,
        marked_range: makeOtioRange(marker.timeUs, marker.durationUs ?? 0, doc.frameRate),
        color: marker.color ?? 'GREEN',
        metadata: {
          ...(marker.note ? { note: marker.note } : {}),
          ...(marker.kind ? { kind: marker.kind } : {}),
        },
      })),
    },
  };

  const roundTripped = JSON.parse(JSON.stringify(otio)) as {
    readonly OTIO_SCHEMA?: string;
    readonly tracks?: {
      readonly children?: readonly {
        readonly children?: readonly {
          readonly OTIO_SCHEMA?: string;
          readonly effects?: readonly {
            readonly name?: string;
            readonly metadata?: { readonly text?: string };
          }[];
          readonly markers?: readonly { readonly name?: string }[];
        }[];
      }[];
      readonly markers?: readonly { readonly name?: string }[];
    };
  };
  const trackChildren = roundTripped.tracks?.children ?? [];
  const parsedClips = trackChildren.flatMap((t) =>
    (t.children ?? []).filter((c) => c.OTIO_SCHEMA === 'Clip.2'),
  );
  const markerLabels = [
    ...(roundTripped.tracks?.markers ?? []).map((m) => m.name ?? ''),
    ...parsedClips.flatMap((c) => (c.markers ?? []).map((m) => m.name ?? '')),
  ].filter(Boolean);
  const preservedZwnjTitle = parsedClips.some((c) =>
    (c.effects ?? []).some(
      (e) => e.name === 'Title' && e.metadata?.text === BILINGUAL_PERSIAN_ZWNJ_TITLE,
    ),
  );

  return {
    ok:
      roundTripped.OTIO_SCHEMA === 'Timeline.1' &&
      trackChildren.length === doc.tracks.length &&
      clipCount === 4,
    trackCount: trackChildren.length,
    clipCount: parsedClips.length,
    gapCount,
    markerLabels,
    preservedZwnjTitle,
    otio,
  };
}

/** Deterministic CapCut draft sidecar encoder/verifier aligned with @joy-media/timeline-engine. */
export function buildAndVerifyCapcutSidecar(
  doc: InterchangeTimelineDocument,
): CapcutSidecarSummary {
  const numericFps =
    Math.round((doc.frameRate.numerator / doc.frameRate.denominator) * 1000) / 1000;
  const videos: Record<string, unknown>[] = [];
  const audios: Record<string, unknown>[] = [];
  const texts: Record<string, unknown>[] = [];
  const metaMaterials: Record<string, unknown>[] = [];
  let clipCount = 0;

  for (const asset of doc.assets) {
    const isAudio = asset.kind === 'audio';
    const targetList = isAudio ? audios : videos;
    targetList.push({
      id: asset.id,
      material_id: asset.id,
      material_name: asset.name,
      path: asset.relativePath ?? asset.name,
      type: isAudio ? 'music' : 'video',
      width: asset.width ?? doc.width,
      height: asset.height ?? doc.height,
      duration: asset.durationUs ?? doc.durationUs,
      has_audio: asset.hasAudio ?? true,
    });
    metaMaterials.push({
      id: asset.id,
      file_Path: asset.relativePath ?? asset.name,
      extra_info: asset.name,
      width: asset.width ?? doc.width,
      height: asset.height ?? doc.height,
      duration: asset.durationUs ?? doc.durationUs,
      metetype: isAudio ? 'music' : 'video',
    });
  }

  const tracks = doc.tracks.map((track) => {
    const trackType = track.kind === 'title' ? 'text' : track.kind;
    const segments = track.clips.map((clip: InterchangeTimelineClip) => {
      clipCount += 1;
      let materialId = clip.assetId ?? clip.id;
      if (clip.kind === 'title' && clip.title) {
        materialId = `text-${clip.id}`;
        texts.push({
          id: materialId,
          type: 'text',
          content: JSON.stringify({
            text: clip.title.text,
            styles: [
              {
                bold: Boolean(clip.title.bold),
                size: clip.title.fontSizePx ?? 72,
                range: [0, clip.title.text.length],
              },
            ],
          }),
          font_name: clip.title.fontFamily ?? 'Vazirmatn Variable',
          font_path: '',
          font_size: clip.title.fontSizePx ?? 72,
          alignment: 1,
          check_flag: 7,
        });
      }
      return {
        id: clip.id,
        material_id: materialId,
        target_timerange: { start: clip.startUs, duration: clip.durationUs },
        source_timerange:
          clip.kind === 'title' ? null : { start: clip.sourceInUs, duration: clip.durationUs },
        volume: clip.gain ?? 1,
        speed: 1,
        reverse: false,
        visible: clip.enabled ?? true,
        extra_material_refs: [],
        render_index: track.order,
        ...(clip.markers && clip.markers.length > 0 ? { time_marks: clip.markers } : {}),
      };
    });
    return {
      id: track.id,
      type: trackType,
      name: track.name,
      attribute: 0,
      flag: 0,
      segments,
    };
  });

  const draftId = 'joy-rel01-capcut-draft';
  const draftContent: Record<string, unknown> = {
    id: draftId,
    name: doc.name,
    version: 360000,
    platform: { app_id: 359289, app_source: 'capcut', app_version: '5.0.0', os: 'windows' },
    canvas_config: { width: doc.width, height: doc.height, ratio: '16:9' },
    fps: numericFps,
    duration: doc.durationUs,
    materials: {
      videos,
      audios,
      texts,
      speeds: [],
      video_effects: [],
      audio_effects: [],
      transitions: [],
      material_animations: [],
    },
    tracks,
    time_marks: doc.markers,
  };
  const draftMetaInfo: Record<string, unknown> = {
    draft_id: draftId,
    draft_name: doc.name,
    draft_fold_path: '.',
    draft_root_path: '.',
    tm_duration: doc.durationUs,
    draft_materials: [{ type: 0, value: metaMaterials }],
  };

  const parsedContent = JSON.parse(JSON.stringify(draftContent)) as {
    readonly tracks?: readonly {
      readonly segments?: readonly {
        readonly time_marks?: readonly { readonly label?: string }[];
      }[];
    }[];
    readonly materials?: { readonly texts?: readonly { readonly content?: string }[] };
    readonly time_marks?: readonly { readonly label?: string }[];
  };
  const markerLabels = [
    ...(parsedContent.time_marks ?? []).map((m) => m.label ?? ''),
    ...(parsedContent.tracks ?? []).flatMap((t) =>
      (t.segments ?? []).flatMap((s) => (s.time_marks ?? []).map((m) => m.label ?? '')),
    ),
  ].filter(Boolean);
  const preservedZwnjTitle = (parsedContent.materials?.texts ?? []).some((item) => {
    if (typeof item.content !== 'string') return false;
    const decoded = JSON.parse(item.content) as { readonly text?: string };
    return decoded.text === BILINGUAL_PERSIAN_ZWNJ_TITLE;
  });

  return {
    ok: (parsedContent.tracks?.length ?? 0) === doc.tracks.length && clipCount === 4,
    trackCount: parsedContent.tracks?.length ?? 0,
    clipCount,
    markerLabels,
    preservedZwnjTitle,
    draftContent,
    draftMetaInfo,
  };
}

function collectMarkerLabels(doc: InterchangeTimelineDocument): readonly string[] {
  return [
    ...doc.markers.map((m) => m.label),
    ...doc.tracks.flatMap((t) => t.clips.flatMap((c) => (c.markers ?? []).map((m) => m.label))),
  ];
}

function hasZwnjTitle(doc: InterchangeTimelineDocument): boolean {
  return doc.tracks.some((t) =>
    t.clips.some((c) => c.kind === 'title' && c.title?.text === BILINGUAL_PERSIAN_ZWNJ_TITLE),
  );
}

/**
 * Journey 3: Timeline interchange sidecar export & round-trip across FCPXML, XMEML, OTIO, and CapCut.
 */
export function runTimelineInterchangeSidecarsSmoke(): TimelineInterchangeSmokeResult {
  const sourceDoc = createCreatorInterchangeFixture();

  const fcpExport = exportFcpxmlTimeline(sourceDoc, { version: '1.10' });
  const fcpImport = fcpExport.ok ? importFcpxmlTimeline(fcpExport.xml) : { ok: false as const };
  const fcpDoc = fcpImport.ok ? fcpImport.document : undefined;

  const xmemlExport = exportXmemlTimeline(sourceDoc, { version: 5 });
  const xmemlImport = xmemlExport.ok
    ? importXmemlTimeline(xmemlExport.xml)
    : { ok: false as const };
  const xmemlDoc = xmemlImport.ok ? xmemlImport.document : undefined;

  const otio = buildAndVerifyOtioSidecar(sourceDoc);
  const capcut = buildAndVerifyCapcutSidecar(sourceDoc);

  const fcpClips = fcpDoc ? fcpDoc.tracks.reduce((sum, t) => sum + t.clips.length, 0) : 0;
  const xmemlClips = xmemlDoc ? xmemlDoc.tracks.reduce((sum, t) => sum + t.clips.length, 0) : 0;

  const fcpxmlSummary = {
    ok: Boolean(fcpExport.ok && fcpImport.ok && fcpDoc),
    trackCount: fcpDoc?.tracks.length ?? 0,
    clipCount: fcpClips,
    markerLabels: fcpDoc ? collectMarkerLabels(fcpDoc) : [],
    preservedZwnjTitle: fcpDoc ? hasZwnjTitle(fcpDoc) : false,
    xmlByteLength: fcpExport.ok ? new TextEncoder().encode(fcpExport.xml).byteLength : 0,
  };
  const xmemlSummary = {
    ok: Boolean(xmemlExport.ok && xmemlImport.ok && xmemlDoc),
    trackCount: xmemlDoc?.tracks.length ?? 0,
    clipCount: xmemlClips,
    markerLabels: xmemlDoc ? collectMarkerLabels(xmemlDoc) : [],
    preservedZwnjTitle: xmemlDoc ? hasZwnjTitle(xmemlDoc) : false,
    xmlByteLength: xmemlExport.ok ? new TextEncoder().encode(xmemlExport.xml).byteLength : 0,
  };

  const passed =
    fcpxmlSummary.ok &&
    fcpxmlSummary.preservedZwnjTitle &&
    fcpxmlSummary.markerLabels.includes('فصل_اول') &&
    xmemlSummary.ok &&
    xmemlSummary.preservedZwnjTitle &&
    xmemlSummary.markerLabels.includes('فصل_اول') &&
    otio.ok &&
    otio.preservedZwnjTitle &&
    otio.gapCount === 1 &&
    otio.markerLabels.includes('فصل_اول') &&
    capcut.ok &&
    capcut.preservedZwnjTitle &&
    capcut.markerLabels.includes('فصل_اول');

  return {
    journeyId: 'timeline-interchange-sidecars',
    sourceTimelineName: sourceDoc.name,
    fcpxml: fcpxmlSummary,
    xmeml: xmemlSummary,
    otio,
    capcut,
    passed,
  };
}

/** Execute all 3 v1.1.4 creator golden smoke journeys deterministically. */
export function runCreatorSmokeSuite(): CreatorSmokeSuiteResult {
  const bilingual2dAudio = runBilingual2dAndAudioStemsSmoke();
  const offline3dScene = runOffline3dSceneClipSmoke();
  const timelineInterchange = runTimelineInterchangeSidecarsSmoke();
  return {
    version: '1.1.4',
    passed: bilingual2dAudio.passed && offline3dScene.passed && timelineInterchange.passed,
    journeys: {
      bilingual2dAudio,
      offline3dScene,
      timelineInterchange,
    },
  };
}
