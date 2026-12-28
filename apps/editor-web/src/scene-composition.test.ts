// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addPrimitiveNodeToScene,
  buildConsentedHumanoidRigFromRgba,
  createDefaultEditableSceneDocument,
  createEmptyEditorProject,
  emptyLookInstancesDocument,
  exportSceneDocumentToGlb,
  frameStartUs,
  importGlbToSceneDocument,
  rational,
  type JoyProjectV1,
  type SceneDocumentV1,
  type SpikeProject,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import {
  applyScenePlacementToBundle,
  compileSceneImportAndPlace,
  compileScenePlaceExisting,
  type CompiledScenePlacement,
} from '@joy-media/commands';
import {
  cropNodeBox,
  flattenRenderNodes,
  frameToLocalPoint,
  nodeBoundsFromBox,
  resolveParagraphTextDirections,
  resolveTextDirection,
  type NodeBounds,
  type RenderFrameIR,
  type Rgba,
  type VisualRenderNode,
} from '@joy-media/render-ir';
import type { BrowserVideoFrameBitmap } from '@joy-media/renderer-pixi/browser';
import { applyHeadlessEffects } from '@joy-media/renderer-headless';
import {
  emptySpikeProject,
  makeCompositionClip,
  makeVideoClip,
  withClips,
} from '@joy-media/test-fixtures';

const harness = vi.hoisted(() => ({
  renderCounts: { frames: 0, htmlUpdates: 0 },
  lastFrameIr: undefined as RenderFrameIR | undefined,
  renderedFramesByTime: new Map<number, RenderFrameIR>(),
  lastHtmlVariables: new Map<string, Record<string, string | number | boolean>>(),
  lastPixels: new Uint8ClampedArray(0),
  lastWidth: 0,
  lastHeight: 0,
  fetchSpy: vi.fn(() =>
    Promise.reject(new Error('Network calls are forbidden in offline 3D render')),
  ),
}));

vi.mock('./font-readiness.js', () => ({
  waitForContentFonts: vi.fn(async () => undefined),
}));

vi.mock('./headless-project-fonts.js', () => ({
  registerHeadlessProjectFonts: vi.fn(async () => () => undefined),
}));

vi.mock('@joy-media/html-scene-runtime/browser', () => ({
  viewportForScene: () => ({ width: 1920, height: 1080 }),
  defaultVariablesForScene: () => ({ headline: 'Default' }),
  findFirstPartyScene: (packageId: string) =>
    packageId === 'test-overlay-badge'
      ? { id: packageId, version: 1, title: 'Overlay Badge' }
      : undefined,
  createScenePreviewHost: ({ instanceId }: { readonly instanceId: string }) => {
    let lastTimeUs = 0;
    let lastVars: Record<string, string | number | boolean> = {};
    return {
      ready: Promise.resolve(),
      update(timeUs: number, variables: Record<string, string | number | boolean>) {
        harness.renderCounts.htmlUpdates += 1;
        lastTimeUs = timeUs;
        lastVars = { ...variables };
        harness.lastHtmlVariables.set(instanceId, lastVars);
        return true;
      },
      async capture(width: number, height: number) {
        const data = new Uint8ClampedArray(width * height * 4);
        // Paint deterministic opaque cyan/amber HUD badge ONLY in top-right quadrant so center stays transparent.
        const boxLeft = Math.max(0, width - Math.round(width * 0.22));
        const boxBottom = Math.max(4, Math.round(height * 0.14));
        const pulseBlue = lastTimeUs >= 1_000_000 ? 240 : 180;
        for (let y = 0; y < boxBottom; y += 1) {
          for (let x = boxLeft; x < width; x += 1) {
            const o = (y * width + x) * 4;
            data[o] = 28;
            data[o + 1] = 212;
            data[o + 2] = pulseBlue;
            data[o + 3] = 255;
          }
        }
        return { width, height, data };
      },
      destroy: () => undefined,
    };
  },
}));

/** Pure-CPU software compositor for RenderFrameIR + bitmaps (no WebGL/GPU). */
function blendStraightRgbaOver(
  dst: Uint8Array,
  off: number,
  r: number,
  g: number,
  b: number,
  a: number,
): void {
  if (a <= 0) return;
  const srcA = Math.min(1, Math.max(0, a / 255));
  if (srcA >= 0.999) {
    dst[off] = r;
    dst[off + 1] = g;
    dst[off + 2] = b;
    dst[off + 3] = 255;
    return;
  }
  const dstA = dst[off + 3]! / 255;
  const outA = Math.min(1, srcA + dstA * (1 - srcA));
  if (outA <= 1e-5) return;
  const dstW = dstA * (1 - srcA);
  dst[off] = Math.round((r * srcA + dst[off]! * dstW) / outA);
  dst[off + 1] = Math.round((g * srcA + dst[off + 1]! * dstW) / outA);
  dst[off + 2] = Math.round((b * srcA + dst[off + 2]! * dstW) / outA);
  dst[off + 3] = Math.round(outA * 255);
}

function makeJsdomReadableBlob(bytes: Uint8Array, type: string): Blob {
  const attach = (target: Blob, startOffset: number, len: number): Blob => {
    const sub = bytes.subarray(startOffset, startOffset + len);
    Object.defineProperty(target, 'arrayBuffer', {
      configurable: true,
      value: async () => sub.slice().buffer,
    });
    const origSlice = target.slice.bind(target);
    Object.defineProperty(target, 'slice', {
      configurable: true,
      value: (start = 0, end = sub.byteLength, contentType = '') => {
        const s = Math.max(0, start);
        const e = Math.min(sub.byteLength, end);
        return attach(origSlice(s, e, contentType), startOffset + s, Math.max(0, e - s));
      },
    });
    return target;
  };
  return attach(new Blob([bytes as unknown as BlobPart], { type }), 0, bytes.byteLength);
}

function encodeSoftwarePngBytes(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Uint8Array): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length, false);
    for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
    return out;
  };
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const rowOut = y * (1 + width * 4);
    raw[rowOut] = 0;
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), rowOut + 1);
  }
  const compressed = deflateSync(raw);
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = chunk('IHDR', ihdr);
  const c2 = chunk('IDAT', new Uint8Array(compressed));
  const c3 = chunk('IEND', new Uint8Array(0));
  const full = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  full.set(sig, 0);
  full.set(c1, sig.length);
  full.set(c2, sig.length + c1.length);
  full.set(c3, sig.length + c1.length + c2.length);
  return full;
}

function encodeSoftwarePng(width: number, height: number, rgba: Uint8Array): Blob {
  return new Blob([encodeSoftwarePngBytes(width, height, rgba) as unknown as BlobPart], {
    type: 'image/png',
  });
}

function createSoftwarePixiRenderer({
  width: initW,
  height: initH,
}: {
  readonly width: number;
  readonly height: number;
}) {
  let width = initW;
  let height = initH;
  let pixels = new Uint8Array(width * height * 4);
  const boundsMap = new Map<string, NodeBounds>();
  const canvasProxy = {
    get width() {
      return width;
    },
    get height() {
      return height;
    },
    toBlob(callback: BlobCallback, type?: string) {
      if (type !== undefined && type !== 'image/png') {
        callback(null);
        return;
      }
      callback(encodeSoftwarePng(width, height, pixels));
    },
  } as unknown as HTMLCanvasElement;

  const paintVisualNode = (
    node: VisualRenderNode,
    bitmaps: ReadonlyMap<string, BrowserVideoFrameBitmap>,
  ) => {
    const layer = new Uint8Array(width * height * 4);
    if (node.kind === 'text') {
      const fontSize = Math.max(8, node.fontSizePx ?? 20);
      const runLen = Math.max(2, node.text.length);
      const boxW = Math.min(width, Math.max(24, Math.round(runLen * fontSize * 0.45)));
      const boxH = Math.max(12, Math.round(fontSize * 1.35));
      const x0 = Math.max(0, Math.min(width - boxW, Math.round(node.transform.translateX)));
      const y0 = Math.max(0, Math.min(height - boxH, Math.round(node.transform.translateY)));
      boundsMap.set(
        node.id,
        nodeBoundsFromBox(node.id, node.transform, { x: 0, y: 0, width: boxW, height: boxH }),
      );
      for (let py = y0; py < Math.min(height, y0 + boxH); py += 1) {
        for (let px = x0; px < Math.min(width, x0 + boxW); px += 1) {
          const o = (py * width + px) * 4;
          const isGlyphStripe =
            py >= y0 + Math.round(boxH * 0.28) &&
            py < y0 + Math.round(boxH * 0.72) &&
            (px - x0) % 4 < 3;
          const col: Rgba | undefined = isGlyphStripe ? node.color : node.background;
          if (col === undefined) continue;
          layer[o] = col.r;
          layer[o + 1] = col.g;
          layer[o + 2] = col.b;
          layer[o + 3] = col.a;
        }
      }
    } else {
      const fullBox = { x: 0, y: 0, width: node.width, height: node.height };
      const cropped = cropNodeBox(fullBox, node.transform.crop);
      const bitmap = node.kind === 'video-frame' ? bitmaps.get(node.id) : undefined;
      for (let py = 0; py < height; py += 1) {
        for (let px = 0; px < width; px += 1) {
          const local = frameToLocalPoint(node.transform, cropped, { x: px + 0.5, y: py + 0.5 });
          if (
            local.x < cropped.x ||
            local.x >= cropped.x + cropped.width ||
            local.y < cropped.y ||
            local.y >= cropped.y + cropped.height
          ) {
            continue;
          }
          const o = (py * width + px) * 4;
          if (bitmap !== undefined) {
            const bx = Math.min(
              bitmap.width - 1,
              Math.max(0, Math.floor((local.x / node.width) * bitmap.width)),
            );
            const by = Math.min(
              bitmap.height - 1,
              Math.max(0, Math.floor((local.y / node.height) * bitmap.height)),
            );
            const bo = (by * bitmap.width + bx) * 4;
            layer[o] = bitmap.data[bo]!;
            layer[o + 1] = bitmap.data[bo + 1]!;
            layer[o + 2] = bitmap.data[bo + 2]!;
            layer[o + 3] = bitmap.data[bo + 3]!;
          } else {
            layer[o] = node.color.r;
            layer[o + 1] = node.color.g;
            layer[o + 2] = node.color.b;
            layer[o + 3] = node.color.a;
          }
        }
      }
    }
    const effects = 'effects' in node ? node.effects : undefined;
    if (effects !== undefined && effects.length > 0) {
      applyHeadlessEffects(
        layer,
        width,
        height,
        effects,
        {
          x: 0,
          y: 0,
          frameWidth: width,
          frameHeight: height,
        },
        node,
      );
    }
    for (let i = 0; i < width * height; i += 1) {
      const o = i * 4;
      const a = Math.round(layer[o + 3]! * node.opacity);
      blendStraightRgbaOver(pixels, o, layer[o]!, layer[o + 1]!, layer[o + 2]!, a);
    }
  };

  return {
    canvas: canvasProxy,
    render(frame: RenderFrameIR, bitmaps: ReadonlyMap<string, BrowserVideoFrameBitmap>) {
      harness.renderCounts.frames += 1;
      harness.lastFrameIr = frame;
      harness.renderedFramesByTime.set(frame.timeUs, frame);
      width = frame.viewport.width;
      height = frame.viewport.height;
      pixels = new Uint8Array(width * height * 4);
      boundsMap.clear();
      for (let i = 0; i < width * height; i += 1) {
        const o = i * 4;
        pixels[o] = frame.background.r;
        pixels[o + 1] = frame.background.g;
        pixels[o + 2] = frame.background.b;
        pixels[o + 3] = frame.background.a;
      }
      const ordered = flattenRenderNodes(frame.nodes)
        .map((node, index) => ({ node, index }))
        .sort((left, right) => left.node.zIndex - right.node.zIndex || left.index - right.index);
      for (const { node } of ordered) {
        paintVisualNode(node, bitmaps);
      }
      harness.lastWidth = width;
      harness.lastHeight = height;
      harness.lastPixels = new Uint8ClampedArray(pixels);
      return { drawnNodes: ordered.length };
    },
    readPixels(readW: number, readH: number) {
      if (readW !== width || readH !== height) return undefined;
      return { width, height, data: new Uint8ClampedArray(pixels) };
    },
    nodeBounds: (id: string) => boundsMap.get(id),
    destroy: () => undefined,
  };
}

vi.mock('@joy-media/renderer-pixi/browser', () => ({
  createBrowserPixiRenderer: vi.fn(
    async (options: { readonly width: number; readonly height: number }) =>
      createSoftwarePixiRenderer(options),
  ),
  waitForFrameTextFonts: vi.fn(async () => undefined),
}));

import { createIsolatedCompositionCapture } from './media-observation/isolated-composition-capture.js';
import {
  resolveActiveSceneClipOccurrencesAt,
  Scene3dFrameSurfaceRenderer,
} from './scene-frame-surface.js';
import {
  assertScene3dBindingsValid,
  classifyScene3dClipBinding,
  Scene3DBindingError,
} from './export-media-readiness.js';
import { computeExportContentEndUs } from './export-frame-range.js';
import { mixHeadlessAudio, renderHeadlessMp4 } from './headless-mp4-render.js';
import { renderHeadlessFrame } from './headless-frame-render.js';
import { flattenRootTimelineVideoClips } from './timeline-nested-playback.js';

function sha256Hex(bytes: Uint8Array | Uint8ClampedArray): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function countDifferingPixels(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  let diffs = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2] || a[i + 3] !== b[i + 3]) {
      diffs += 1;
    }
  }
  return diffs;
}

function makeTestHumanoidScene(sceneId: string): {
  readonly scene: SceneDocumentV1;
  readonly meshNodeId: string;
} {
  const rgba = new Uint8ClampedArray(32 * 32 * 4);
  for (let y = 2; y < 30; y += 1) {
    for (let x = 8; x < 24; x += 1) {
      const o = (y * 32 + x) * 4;
      rgba[o] = 220;
      rgba[o + 1] = 165;
      rgba[o + 2] = 110;
      rgba[o + 3] = 255;
    }
  }
  const built = buildConsentedHumanoidRigFromRgba({
    width: 32,
    height: 32,
    rgba,
    alphaThreshold: 128,
    sourceAssetId: 'hero-png',
    sceneId,
    consent: {
      imageConsentGranted: true,
      consentScope: 'local-offline-character-rig',
      consentActor: 's3-test',
      grantedAtIso: '2026-12-11T00:00:00.000Z',
    },
  });
  const scene: SceneDocumentV1 = {
    ...built.scene,
    animations: [
      {
        id: 'take-walk',
        name: 'Walk Take',
        durationSec: 2,
        tracks: [
          {
            targetKind: 'joint',
            targetId: 'leftShoulder',
            property: 'rotation',
            interpolation: 'linear',
            timesSec: [0, 1, 2],
            values: [0, 0, -0.2, 0, 0, 1.1, 0, 0, -0.2],
          },
          {
            targetKind: 'node',
            targetId: built.meshNodeId,
            property: 'translation',
            interpolation: 'linear',
            timesSec: [0, 2],
            values: [-0.4, 0, 0, 0.4, 0, 0],
          },
        ],
      },
      {
        id: 'take-pose',
        name: 'Hero Pose',
        durationSec: 1,
        tracks: [
          {
            targetKind: 'node',
            targetId: built.meshNodeId,
            property: 'rotation',
            interpolation: 'linear',
            timesSec: [0, 1],
            values: [0, 0, 0, 0, Math.PI / 2, 0],
          },
        ],
      },
    ],
  };
  return { scene, meshNodeId: built.meshNodeId };
}

function makePlacedBundle(options: {
  readonly width?: number;
  readonly height?: number;
  readonly durationUs?: number;
  readonly fps?: number;
  readonly placements?: (bundle: {
    timeline: SpikeProject;
    visual: JoyProjectV1;
  }) => CompiledScenePlacement[];
}) {
  const width = options.width ?? 320;
  const height = options.height ?? 180;
  const durationUs = options.durationUs ?? 3_000_000;
  const fps = options.fps ?? 25;
  const initial = createEmptyEditorProject({
    projectId: 's3-composition-test',
    title: 'S3 Scene Composition',
    now: '2026-12-11T00:00:00.000Z',
    width,
    height,
    fps,
  });
  let bundle = {
    timeline: emptySpikeProject({ durationUs }),
    visual: initial.visual,
    lookInstances: emptyLookInstancesDocument('s3-composition-test'),
  };
  bundle = {
    ...bundle,
    visual: {
      ...bundle.visual,
      compositions: {
        ...bundle.visual.compositions,
        [bundle.visual.rootCompositionId]: {
          ...bundle.visual.compositions[bundle.visual.rootCompositionId]!,
          durationUs,
          background: '#000000',
          frameRate: { num: fps, den: 1 },
        },
      },
    },
    timeline: {
      ...bundle.timeline,
      compositions: {
        ...bundle.timeline.compositions,
        [bundle.timeline.rootCompositionId]: {
          ...bundle.timeline.compositions[bundle.timeline.rootCompositionId]!,
          durationUs,
          frameRate: { num: fps, den: 1 },
        },
      },
    },
  };
  if (options.placements !== undefined) {
    for (const compiled of options.placements(bundle)) {
      bundle = applyScenePlacementToBundle(bundle, compiled);
    }
  }
  return bundle;
}

describe('S3 occurrence-aware 3D composition with HTML scenes, bilingual RTL titles & audio', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    harness.renderCounts.frames = 0;
    harness.renderCounts.htmlUpdates = 0;
    harness.renderedFramesByTime.clear();
    harness.lastHtmlVariables.clear();
    vi.stubGlobal('fetch', harness.fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('evaluates out-of-order rational frames bit-identically offline and reflects camera & joint edits only at predicted occurrences', async () => {
    const { scene, meshNodeId } = makeTestHumanoidScene('hero-rig');
    const glbBytes = exportSceneDocumentToGlb(scene);
    const rate = rational(25, 1);

    let bundle = makePlacedBundle({
      width: 320,
      height: 180,
      durationUs: 3_000_000,
      fps: 25,
    });
    // Non-overlapping ordinary colored visual shape during [0, 1_000_000)
    const lowerObj: VisualObjectV1 = {
      id: 'bg-shape-early',
      kind: 'shape',
      shape: 'rectangle',
      transform: {
        x: 40,
        y: 30,
        scaleX: 1.5,
        scaleY: 1.2,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
    };
    bundle = {
      ...bundle,
      visual: {
        ...bundle.visual,
        assets: {
          ...bundle.visual.assets,
          'shape-asset': { id: 'shape-asset', kind: 'other', displayName: 'Shape' },
        },
        visualObjects: { ...bundle.visual.visualObjects, [lowerObj.id]: lowerObj },
        pluginData: {
          ...bundle.visual.pluginData,
          'joy.clipObjects': { 'clip-early': lowerObj.id },
          'joy.timelineElementKinds': { 'clip-early': 'overlay' },
        },
      },
      timeline: withClips(bundle.timeline, 'track-1', [
        makeVideoClip('clip-early', 0, 1_000_000, { assetId: 'shape-asset', sourceInUs: 0 }),
      ]),
    };

    const placed = compileSceneImportAndPlace({
      timeline: bundle.timeline,
      project: bundle.visual,
      glbBytes,
      sceneId: 'hero-rig',
      startUs: 1_000_000,
      durationUs: 1_500_000,
      newTrackId: 'track-3d',
      take: { animationId: 'take-walk', loopDurationUs: 1_000_000 },
      playbackMode: 'loop',
    });
    bundle = applyScenePlacementToBundle(bundle, placed);

    const sampleOrder = [0, 12, 25, 37, 50];
    const scrambledOrder = [37, 0, 50, 12, 25];

    const renderHashes = async (targetBundle: typeof bundle, indices: readonly number[]) => {
      const capture = createIsolatedCompositionCapture({
        timelineProject: targetBundle.timeline,
        visualProject: targetBundle.visual,
        loadProjectAssetBlob: async () => undefined,
        cspSafe: true,
      });
      const hashes = new Map<number, string>();
      const buffers = new Map<number, Uint8ClampedArray>();
      try {
        for (const frameIdx of indices) {
          const timeUs = frameStartUs(frameIdx, rate);
          const frame = await capture.composition.evaluator.evaluate(
            capture.composition.snapshot,
            timeUs,
            new AbortController().signal,
          );
          const readback = await capture.composition.renderer.renderAndReadback(frame, {
            purpose: 'composition-evidence',
            includeEditorOverlays: false,
            outputTimeUs: timeUs,
            maxPixels: 1920 * 1080,
            maxReadbackBytes: 1920 * 1080 * 4,
            signal: new AbortController().signal,
          });
          buffers.set(frameIdx, new Uint8ClampedArray(readback.data));
          hashes.set(frameIdx, sha256Hex(readback.data));
        }
      } finally {
        capture.release();
      }
      return { hashes, buffers };
    };

    const forward = await renderHashes(bundle, sampleOrder);
    const outOfOrder = await renderHashes(bundle, scrambledOrder);
    for (const frameIdx of sampleOrder) {
      expect(outOfOrder.hashes.get(frameIdx)).toBe(forward.hashes.get(frameIdx));
    }
    expect(harness.fetchSpy).not.toHaveBeenCalled();

    // Edit camera pose AND skeleton joint in hero-rig -> predicted occurrence changes, non-overlapping frame stays bit-identical!
    const origScene = bundle.visual.sceneDocuments!['hero-rig']!;
    const camId = origScene.activeCameraNodeId ?? 'main-camera';
    const editedScene: SceneDocumentV1 = {
      ...origScene,
      nodes: {
        ...origScene.nodes,
        [camId]: {
          ...origScene.nodes[camId]!,
          translation: [2.4, 1.3, 4.1],
        },
      },
      ...(origScene.rigs === undefined
        ? {}
        : {
            rigs: origScene.rigs.map((rig) => ({
              ...rig,
              joints: rig.joints.map((joint) =>
                joint.id === 'leftShoulder' ? { ...joint, rotation: [0, 0, 1.45] as const } : joint,
              ),
            })),
          }),
    };
    const editedBundle = {
      ...bundle,
      visual: {
        ...bundle.visual,
        sceneDocuments: { ...bundle.visual.sceneDocuments, 'hero-rig': editedScene },
      },
    };
    const afterEdit = await renderHashes(editedBundle, [12, 37]);
    // Frame 12 (t = 480_000 us, non-overlapping early range) stays bit-identical!
    expect(afterEdit.hashes.get(12)).toBe(forward.hashes.get(12));
    // Frame 37 (t = 1_480_000 us, predicted 3D occurrence) changed pixels deterministically!
    expect(afterEdit.hashes.get(37)).not.toBe(forward.hashes.get(37));
    expect(
      countDifferingPixels(afterEdit.buffers.get(37)!, forward.buffers.get(37)!),
    ).toBeGreaterThan(20);
    expect(origScene.nodes[meshNodeId]).toBeDefined();
  });

  it('enforces [start, end) half-open boundaries, gaps, hidden/disabled tracks, nested repeats, reverse/hold/loop & take isolation', async () => {
    let scene = createDefaultEditableSceneDocument('box-anim');
    const cube = addPrimitiveNodeToScene(scene, {
      spec: { kind: 'cube', width: 1.5, height: 1.5, depth: 1.5 },
      nodeId: 'hero-box',
      color: [0.95, 0.35, 0.15],
    });
    scene = {
      ...cube.scene,
      animations: [
        {
          id: 'anim-move-x',
          name: 'MoveX',
          durationSec: 2,
          tracks: [
            {
              targetKind: 'node',
              targetId: 'hero-box',
              property: 'translation',
              interpolation: 'linear',
              timesSec: [0, 2],
              values: [-1.2, 0, 0, 1.2, 0, 0],
            },
          ],
        },
        {
          id: 'anim-move-y',
          name: 'MoveY',
          durationSec: 1,
          tracks: [
            {
              targetKind: 'node',
              targetId: 'hero-box',
              property: 'translation',
              interpolation: 'linear',
              timesSec: [0, 1],
              values: [0, -0.8, 0, 0, 0.8, 0],
            },
          ],
        },
      ],
    };

    // Child nested composition containing a 1s 3D clip at [0, 1_000_000) using take 'anim-move-y'
    const base = makePlacedBundle({ width: 240, height: 135, durationUs: 4_000_000, fps: 25 });
    const childBase = emptySpikeProject({ durationUs: 2_000_000 });
    const childComp = childBase.compositions[childBase.rootCompositionId]!;
    const timelineWithChild: SpikeProject = {
      ...base.timeline,
      compositions: {
        ...base.timeline.compositions,
        'comp-3d': {
          ...childComp,
          id: 'comp-3d',
          name: 'Child 3D',
          durationUs: 2_000_000,
          tracks: [
            {
              id: 'child-3d-track',
              kind: 'video',
              order: 1,
              enabled: true,
              clips: [
                makeVideoClip('clip-child-3d', 0, 1_000_000, {
                  assetId: 'scene-asset-box',
                  sourceInUs: 0,
                }),
              ],
            },
          ],
        },
        [base.timeline.rootCompositionId]: {
          ...base.timeline.compositions[base.timeline.rootCompositionId]!,
          tracks: [
            ...base.timeline.compositions[base.timeline.rootCompositionId]!.tracks,
            {
              id: 'root-nested-track',
              kind: 'video',
              order: 2,
              enabled: true,
              clips: [
                makeCompositionClip('occ-a', 500_000, 1_000_000, 'comp-3d', 0),
                // Gap [1_500_000, 2_000_000), then second occurrence starting 250ms into child!
                makeCompositionClip('occ-b', 2_000_000, 1_000_000, 'comp-3d', 250_000),
              ],
            },
          ],
        },
      },
    };
    const visualWithChild: JoyProjectV1 = {
      ...base.visual,
      assets: {
        ...base.visual.assets,
        'scene-asset-box': {
          id: 'scene-asset-box',
          kind: 'image',
          displayName: '3D Scene · box-anim',
          descriptor: { mimeType: 'application/vnd.joy.scene+json' },
        },
      },
      visualObjects: {
        ...base.visual.visualObjects,
        'obj-child-3d': {
          id: 'obj-child-3d',
          kind: 'image',
          assetId: 'scene-asset-box',
          transform: {
            x: 0,
            y: 0,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            opacity: 1,
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
        },
      },
      sceneDocuments: { 'box-anim': scene },
      sceneClips: {
        'clip-child-3d': {
          id: 'clip-child-3d',
          sceneId: 'box-anim',
          compositionId: 'comp-3d',
          trackId: 'child-3d-track',
          startUs: 0,
          durationUs: 1_000_000,
          sourceInUs: 0,
          playbackMode: 'loop',
          take: { animationId: 'anim-move-y', loopDurationUs: 500_000 },
        },
      },
      pluginData: {
        ...base.visual.pluginData,
        'joy.clipObjects': { 'clip-child-3d': 'obj-child-3d' },
        'joy.timelineElementKinds': { 'clip-child-3d': 'scene3d' },
      },
    };

    // Before start, at start, last frame before end, exact end, gap, and second repeat occurrence
    expect(
      resolveActiveSceneClipOccurrencesAt(visualWithChild, timelineWithChild, { timeUs: 460_000 }),
    ).toHaveLength(0);
    const atStart = resolveActiveSceneClipOccurrencesAt(visualWithChild, timelineWithChild, {
      timeUs: 500_000,
    });
    expect(atStart).toHaveLength(1);
    expect(atStart[0]!.occurrenceKey).toBe('occ-a/clip-child-3d');
    expect(atStart[0]!.timing.sourceTimeSec).toBe(0);

    const lastFrame = resolveActiveSceneClipOccurrencesAt(visualWithChild, timelineWithChild, {
      timeUs: 1_460_000,
    });
    expect(lastFrame).toHaveLength(1);
    // 1_460_000 - 500_000 = 960_000 us -> modulo 500_000 loop = 0.46s
    expect(lastFrame[0]!.timing.sourceTimeSec).toBeCloseTo(0.46, 5);

    // Exact end boundary [start, end) -> invisible!
    expect(
      resolveActiveSceneClipOccurrencesAt(visualWithChild, timelineWithChild, {
        timeUs: 1_500_000,
      }),
    ).toHaveLength(0);
    // Inside clip gap -> invisible!
    expect(
      resolveActiveSceneClipOccurrencesAt(visualWithChild, timelineWithChild, {
        timeUs: 1_750_000,
      }),
    ).toHaveLength(0);

    // Second nested occurrence maps childOffsetUs=250_000 + (2_000_000 - 2_000_000) = 0.25s (and at 2_750_000 it leaves [0, 1_000_000) child clip end!)
    const atOccB = resolveActiveSceneClipOccurrencesAt(visualWithChild, timelineWithChild, {
      timeUs: 2_000_000,
    });
    expect(atOccB).toHaveLength(1);
    expect(atOccB[0]!.occurrenceKey).toBe('occ-b/clip-child-3d');
    expect(atOccB[0]!.timing.sourceTimeSec).toBeCloseTo(0.25, 5);
    expect(
      resolveActiveSceneClipOccurrencesAt(visualWithChild, timelineWithChild, {
        timeUs: 2_750_000,
      }),
    ).toHaveLength(0);

    // Disabled / hidden track suppresses occurrences!
    const disabledTrackVisual: JoyProjectV1 = {
      ...visualWithChild,
      timelineTrackDeck: {
        schemaVersion: 1,
        rows: [
          {
            compositionId: base.visual.rootCompositionId,
            trackId: 'root-nested-track',
            family: 'visual',
            name: 'Nested',
            order: 2,
            enabled: false,
            locked: false,
          },
        ],
      },
    };
    expect(
      resolveActiveSceneClipOccurrencesAt(disabledTrackVisual, timelineWithChild, {
        timeUs: 500_000,
      }),
    ).toHaveLength(0);

    // Reverse & Hold timing verification via Scene3dFrameSurfaceRenderer
    const renderer = new Scene3dFrameSurfaceRenderer();
    const holdVisual: JoyProjectV1 = {
      ...visualWithChild,
      sceneClips: {
        'clip-child-3d': {
          ...visualWithChild.sceneClips!['clip-child-3d']!,
          playbackMode: 'hold',
          sourceInUs: 250_000,
        },
      },
    };
    const hold0 = await renderer.renderActiveOccurrences({
      visualProject: holdVisual,
      timelineProject: timelineWithChild,
      sample: { timeUs: 500_000 },
      width: 96,
      height: 54,
    });
    const holdLater = await renderer.renderActiveOccurrences({
      visualProject: holdVisual,
      timelineProject: timelineWithChild,
      sample: { timeUs: 1_200_000 },
      width: 96,
      height: 54,
    });
    expect(hold0[0]!.renderResult.nodeSamples['hero-box']!.worldPosition).toEqual(
      holdLater[0]!.renderResult.nodeSamples['hero-box']!.worldPosition,
    );
    // Isolated 'anim-move-y' never alters X coordinate from competing 'anim-move-x'.
    expect(hold0[0]!.renderResult.nodeSamples['hero-box']!.worldPosition[0]).toBeCloseTo(0, 5);

    const reverseVisual: JoyProjectV1 = {
      ...visualWithChild,
      sceneClips: {
        'clip-child-3d': {
          ...visualWithChild.sceneClips!['clip-child-3d']!,
          playbackMode: 'clamp',
          reversed: true,
          sourceInUs: 800_000,
          take: { animationId: 'anim-move-y', loopDurationUs: 1_000_000 },
        },
      },
    };
    const revStart = await renderer.renderActiveOccurrences({
      visualProject: reverseVisual,
      timelineProject: timelineWithChild,
      sample: { timeUs: 500_000 },
      width: 96,
      height: 54,
    });
    const revLater = await renderer.renderActiveOccurrences({
      visualProject: reverseVisual,
      timelineProject: timelineWithChild,
      sample: { timeUs: 900_000 },
      width: 96,
      height: 54,
    });
    expect(revStart[0]!.occurrence.timing.sourceTimeSec).toBeCloseTo(0.8, 5);
    expect(revLater[0]!.occurrence.timing.sourceTimeSec).toBeCloseTo(0.4, 5);
    expect(revLater[0]!.renderResult.nodeSamples['hero-box']!.worldPosition[1]).toBeLessThan(
      revStart[0]!.renderResult.nodeSamples['hero-box']!.worldPosition[1],
    );
  });

  it('composites transparent 3D layers over colored tracks with zero [21,21,21] halo, honors transforms/crop/opacity, HTML badge, Persian RTL U+200C captions, offline GLB textures & audio PTS', async () => {
    // 1. Build textured GLB cube + embedded 2x2 PNG texture
    const baseTexRgba = new Uint8Array([
      255, 190, 40, 255, 255, 190, 40, 255, 255, 120, 30, 255, 255, 120, 30, 255,
    ]);
    const texBytes = encodeSoftwarePngBytes(2, 2, baseTexRgba);
    const texBlob = new Blob([texBytes as unknown as BlobPart], { type: 'image/png' });
    const texSha = sha256Hex(texBytes);
    const texPath = `assets/textures/glb-${texSha}.png`;

    let scene = createDefaultEditableSceneDocument('s3-hero-textured');
    const cube = addPrimitiveNodeToScene(scene, {
      spec: { kind: 'cube', width: 1.4, height: 1.4, depth: 1.4 },
      nodeId: 'textured-cube',
      color: [1, 1, 1],
    });
    scene = {
      ...cube.scene,
      materials: {
        ...cube.scene.materials,
        [cube.materialId]: {
          ...cube.scene.materials[cube.materialId]!,
          baseColorTexture: texPath,
        },
      },
      animations: [
        {
          id: 'spin',
          name: 'Spin',
          durationSec: 2,
          tracks: [
            {
              targetKind: 'node',
              targetId: 'textured-cube',
              property: 'rotation',
              interpolation: 'linear',
              timesSec: [0, 2],
              values: [0, 0, 0, 0, 1.2, 0],
            },
          ],
        },
      ],
    };
    const glbRoundtrip = importGlbToSceneDocument(exportSceneDocumentToGlb(scene), {
      availableResources: new Map([[texPath, texBytes]]),
    });

    let bundle = makePlacedBundle({
      width: 640,
      height: 360,
      durationUs: 2_000_000,
      fps: 25,
    });
    // Track 0 (order 0): orange background shape during [0, 1_000_000), replaced by dark slate cut join at 1_000_000!
    // Track 2 (order 2): deterministic HTML scene overlay badge
    // Track 3 (order 3): Persian RTL title & caption containing literal U+200C ("چراغ روشن می‌شود")
    const persianTitle = 'Episode 03 · چراغ روشن می\u200cشود';
    expect(persianTitle).toContain('\u200c');
    expect(resolveTextDirection(persianTitle, 'rtl')).toBe('rtl');
    expect(resolveParagraphTextDirections(persianTitle, 'auto')[0]).toBe('ltr');
    expect(resolveParagraphTextDirections('چراغ روشن می\u200cشود', 'auto')[0]).toBe('rtl');

    const bgOrangeObj: VisualObjectV1 = {
      id: 'bg-orange',
      kind: 'shape',
      shape: 'rectangle', // rgb(247, 185, 40)
      transform: {
        x: 0,
        y: 0,
        scaleX: 6.4,
        scaleY: 3.6,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
    };
    const bgSlateCutObj: VisualObjectV1 = {
      id: 'bg-cut-slate',
      kind: 'shape',
      shape: 'ellipse', // rgb(67, 137, 255)
      transform: {
        x: 0,
        y: 0,
        scaleX: 6.4,
        scaleY: 3.6,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
    };
    const htmlBadgeObj: VisualObjectV1 = {
      id: 'html-badge',
      kind: 'html-scene',
      scenePackageId: 'test-overlay-badge',
      transform: {
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
    };
    const persianTextObj: VisualObjectV1 = {
      id: 'fa-title',
      kind: 'text',
      text: persianTitle,
      textStyle: {
        fontFamily: 'Vazirmatn',
        fontSizePx: 24,
        fontWeight: 600,
        italic: false,
        lineHeight: 1.25,
        tracking: 0,
        direction: 'rtl',
        align: 'end',
        fill: { kind: 'solid', color: '#ffffff' },
        blendMode: 'normal',
        opacity: 1,
      },
      transform: {
        x: 32,
        y: 280,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
    };

    // Place Track 1 (order 1) live 3D scene clip using S2 compiler!
    bundle = {
      ...bundle,
      visual: {
        ...bundle.visual,
        assets: {
          ...bundle.visual.assets,
          [texPath]: {
            id: texPath,
            kind: 'image',
            displayName: texPath,
            sha256: texSha,
            bytes: texBytes.byteLength,
            descriptor: { mimeType: 'image/png', width: 2, height: 2 },
          },
          'sfx-cue': {
            id: 'sfx-cue',
            kind: 'audio',
            displayName: 'Cue Audio',
          },
          'shape-a': {
            id: 'shape-a',
            kind: 'other',
            displayName: 'Orange Layer',
          },
          'shape-b': {
            id: 'shape-b',
            kind: 'other',
            displayName: 'Blue Layer',
          },
        },
        visualObjects: {
          ...bundle.visual.visualObjects,
          [bgOrangeObj.id]: bgOrangeObj,
          [bgSlateCutObj.id]: bgSlateCutObj,
          [htmlBadgeObj.id]: htmlBadgeObj,
          [persianTextObj.id]: persianTextObj,
        },
        captionDocuments: {
          ...bundle.visual.captionDocuments,
          'cap-fa': {
            id: 'cap-fa',
            language: 'fa-IR',
            direction: 'rtl',
            speakers: [],
            words: {
              'w-1': {
                id: 'w-1',
                startUs: 0,
                endUs: 2_000_000,
                text: 'چراغ روشن می\u200cشود',
              },
            },
            segments: [
              {
                id: 'seg-1',
                startUs: 0,
                endUs: 2_000_000,
                wordIds: ['w-1'],
                textOverride: 'چراغ روشن می\u200cشود',
              },
            ],
          },
        },
        pluginData: {
          ...bundle.visual.pluginData,
          'joy.clipObjects': {
            'clip-bg-a': bgOrangeObj.id,
            'clip-bg-b': bgSlateCutObj.id,
            'clip-html': htmlBadgeObj.id,
            'clip-fa': persianTextObj.id,
          },
          'joy.timelineElementKinds': {
            'clip-bg-a': 'overlay',
            'clip-bg-b': 'overlay',
            'clip-html': 'html-scene',
            'clip-fa': 'text',
            'clip-audio-sfx': 'audio',
          },
        },
      },
      timeline: {
        ...bundle.timeline,
        compositions: {
          ...bundle.timeline.compositions,
          [bundle.timeline.rootCompositionId]: {
            ...bundle.timeline.compositions[bundle.timeline.rootCompositionId]!,
            tracks: [
              {
                id: 'track-bg',
                kind: 'video',
                order: 0,
                enabled: true,
                clips: [
                  makeVideoClip('clip-bg-a', 0, 1_000_000, { assetId: 'shape-a' }),
                  makeVideoClip('clip-bg-b', 1_000_000, 1_000_000, { assetId: 'shape-b' }),
                ],
              },
              {
                id: 'track-html',
                kind: 'video',
                order: 2,
                enabled: true,
                clips: [
                  makeVideoClip('clip-html', 0, 2_000_000, {
                    assetId: 'html-badge',
                    sourceInUs: 0,
                  }),
                ],
              },
              {
                id: 'track-text',
                kind: 'video',
                order: 3,
                enabled: true,
                clips: [makeVideoClip('clip-fa', 0, 2_000_000, { assetId: 'fa-text' })],
              },
              {
                id: 'track-audio',
                kind: 'video',
                order: 0,
                family: 'audio',
                enabled: true,
                clips: [
                  makeVideoClip('clip-audio-sfx', 500_000, 500_000, {
                    assetId: 'sfx-cue',
                    sourceInUs: 0,
                  }),
                ],
              },
            ],
          },
        },
      },
    };
    const placed3d = compileSceneImportAndPlace({
      timeline: bundle.timeline,
      project: bundle.visual,
      scene: glbRoundtrip.scene,
      sceneId: 's3-hero-textured',
      startUs: 0,
      durationUs: 2_000_000,
      newTrackId: 'track-3d-main',
      playbackMode: 'clamp',
    });
    bundle = applyScenePlacementToBundle(bundle, placed3d);

    // Ensure Track 1 sits above Track 0 (order 0) and below HTML (order 2) & Text (order 3)
    const adjustTrackOrder = (order: number) => {
      bundle = {
        ...bundle,
        timeline: {
          ...bundle.timeline,
          compositions: {
            ...bundle.timeline.compositions,
            [bundle.timeline.rootCompositionId]: {
              ...bundle.timeline.compositions[bundle.timeline.rootCompositionId]!,
              tracks: bundle.timeline.compositions[bundle.timeline.rootCompositionId]!.tracks.map(
                (t) => (t.id === placed3d.trackId ? { ...t, order } : t),
              ),
            },
          },
        },
        visual: {
          ...bundle.visual,
          visualObjects: {
            ...bundle.visual.visualObjects,
            [placed3d.objectId]: {
              ...bundle.visual.visualObjects[placed3d.objectId]!,
              transform: {
                ...bundle.visual.visualObjects[placed3d.objectId]!.transform,
                opacity: 0.9,
              },
            },
          },
        },
      };
    };
    adjustTrackOrder(1);

    const loadAsset = async (assetId: string): Promise<Blob | undefined> => {
      if (assetId === texPath) return texBlob;
      if (assetId === 'sfx-cue') {
        // 0.5s 1kHz WAV @ 8kHz mono
        const sampleRate = 8000;
        const frames = 4000;
        const buf = new ArrayBuffer(44 + frames * 2);
        const dv = new DataView(buf);
        const wr = (off: number, str: string) => {
          for (let i = 0; i < str.length; i += 1) dv.setUint8(off + i, str.charCodeAt(i));
        };
        wr(0, 'RIFF');
        dv.setUint32(4, buf.byteLength - 8, true);
        wr(8, 'WAVEfmt ');
        dv.setUint32(16, 16, true);
        dv.setUint16(20, 1, true);
        dv.setUint16(22, 1, true);
        dv.setUint32(24, sampleRate, true);
        dv.setUint32(28, sampleRate * 2, true);
        dv.setUint16(32, 2, true);
        dv.setUint16(34, 16, true);
        wr(36, 'data');
        dv.setUint32(40, frames * 2, true);
        for (let i = 0; i < frames; i += 1) dv.setInt16(44 + i * 2, 16_000, true);
        return makeJsdomReadableBlob(new Uint8Array(buf), 'audio/wav');
      }
      return undefined;
    };

    // Sample at 640x360 across overlap (t=480ms) and after cut join (t=1200ms)
    const capture640 = createIsolatedCompositionCapture({
      timelineProject: bundle.timeline,
      visualProject: bundle.visual,
      loadProjectAssetBlob: loadAsset,
      cspSafe: true,
      width: 640,
      height: 360,
    });
    const renderAt = async (cap: typeof capture640, timeUs: number, w: number, h: number) => {
      const f = await cap.composition.evaluator.evaluate(
        cap.composition.snapshot,
        timeUs,
        new AbortController().signal,
      );
      const rb = await cap.composition.renderer.renderAndReadback(f, {
        purpose: 'composition-evidence',
        includeEditorOverlays: false,
        outputTimeUs: timeUs,
        maxPixels: 1920 * 1080,
        maxReadbackBytes: 1920 * 1080 * 4,
        signal: new AbortController().signal,
      });
      expect(rb.width).toBe(w);
      expect(rb.height).toBe(h);
      return { frame: f, data: rb.data };
    };

    const beforeCut = await renderAt(capture640, 480_000, 640, 360);
    const afterCut = await renderAt(capture640, 1_200_000, 640, 360);
    capture640.release();

    // Outside 3D silhouette (pixel 10, 100): exact lower track color — NO [21, 21, 21] rectangle!
    const bgBeforeIdx = (100 * 640 + 10) * 4;
    expect([
      beforeCut.data[bgBeforeIdx],
      beforeCut.data[bgBeforeIdx + 1],
      beforeCut.data[bgBeforeIdx + 2],
    ]).toEqual([247, 185, 40]);
    const bgAfterIdx = (100 * 640 + 10) * 4;
    expect([
      afterCut.data[bgAfterIdx],
      afterCut.data[bgAfterIdx + 1],
      afterCut.data[bgAfterIdx + 2],
    ]).toEqual([67, 137, 255]);

    // 3D cube center (320, 180) visibly distinct from both orange and blue backgrounds
    const centerIdx = (180 * 640 + 320) * 4;
    expect([
      beforeCut.data[centerIdx],
      beforeCut.data[centerIdx + 1],
      beforeCut.data[centerIdx + 2],
    ]).not.toEqual([247, 185, 40]);
    // Top-right HTML badge pixel (620, 10) equals opaque cyan badge [28, 212, 180] before 1s and [28, 212, 240] after 1s!
    const htmlBadgeIdx = (10 * 640 + 620) * 4;
    expect([
      beforeCut.data[htmlBadgeIdx],
      beforeCut.data[htmlBadgeIdx + 1],
      beforeCut.data[htmlBadgeIdx + 2],
    ]).toEqual([28, 212, 180]);
    expect([
      afterCut.data[htmlBadgeIdx],
      afterCut.data[htmlBadgeIdx + 1],
      afterCut.data[htmlBadgeIdx + 2],
    ]).toEqual([28, 212, 240]);

    // Check HTML node resized to 640x360 (not stuck at 1080x1920) & Persian RTL text preserves U+200C!
    const htmlNode = beforeCut.frame.nodes.find(
      (n) => n.kind === 'video-frame' && n.id === 'html-badge',
    );
    expect(htmlNode).toMatchObject({ width: 640, height: 360 });
    const textNode = beforeCut.frame.nodes.find((n) => n.kind === 'text' && n.id === 'fa-title');
    expect(textNode).toMatchObject({ direction: 'rtl', text: persianTitle });

    // Scale up to 1920x1080 master: viewport, 3D raster, HTML overlay, and Persian text coordinates scale cleanly together!
    const capture1080 = createIsolatedCompositionCapture({
      timelineProject: bundle.timeline,
      visualProject: bundle.visual,
      loadProjectAssetBlob: loadAsset,
      cspSafe: true,
      width: 1920,
      height: 1080,
    });
    const at1080 = await renderAt(capture1080, 480_000, 1920, 1080);
    capture1080.release();
    const htmlNode1080 = at1080.frame.nodes.find(
      (n) => n.kind === 'video-frame' && n.id === 'html-badge',
    );
    const textNode1080 = at1080.frame.nodes.find((n) => n.kind === 'text' && n.id === 'fa-title');
    expect(htmlNode1080).toMatchObject({ width: 1920, height: 1080 });
    expect(textNode1080?.transform.translateX).toBeCloseTo(32 * 3, 4);
    expect(textNode1080?.transform.translateY).toBeCloseTo(280 * 3, 4);

    // Offline audio cue PTS alignment alongside live 3D SceneClip
    const flatClips = flattenRootTimelineVideoClips(bundle.timeline, undefined, bundle.visual);
    expect(computeExportContentEndUs(flatClips, bundle.visual, undefined, bundle.timeline)).toBe(
      2_000_000,
    );
    const audioChannels = await mixHeadlessAudio(
      bundle,
      flatClips,
      loadAsset,
      { audio: { sampleRate: 8000 } },
      2_000_000,
      new AbortController().signal,
      undefined,
    );
    // Audio cue starts at 500_000 us = sample 4000; before 4000 is silent (0), at sample 4000 is non-zero!
    expect(audioChannels[0]![1000]).toBe(0);
    expect(Math.abs(audioChannels[0]![4010]!)).toBeGreaterThan(0.1);

    // Broken binding fails closed with actionable SCENE3D_BROKEN_BINDING across readiness, frame & MP4 export!
    const brokenBundle = {
      ...bundle,
      visual: {
        ...bundle.visual,
        sceneDocuments: {},
      },
    };
    expect(classifyScene3dClipBinding({ id: placed3d.clipId }, brokenBundle.visual).kind).toBe(
      'broken',
    );
    expect(() =>
      assertScene3dBindingsValid(brokenBundle.visual, brokenBundle.timeline, flatClips),
    ).toThrow(Scene3DBindingError);
    await expect(
      renderHeadlessFrame({
        bundle: brokenBundle,
        timeUs: 480_000,
        loadAsset: async (id) => loadAsset(id),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(Scene3DBindingError);
    await expect(
      renderHeadlessMp4({
        bundle: brokenBundle,
        preset: 'png-sequence',
        loadAsset: async (id) => loadAsset(id),
        nativePngSequence: async () => ({}),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(Scene3DBindingError);

    // Valid live 3D bundle routes cleanly through real renderHeadlessMp4 (png-sequence) end-to-end!
    const pngFrames: number[] = [];
    const mp4Result = await renderHeadlessMp4({
      bundle,
      preset: 'png-sequence',
      range: { startSeconds: 0.4, endSeconds: 0.56 },
      loadAsset: async (id) => loadAsset(id),
      nativePngSequence: async ({ width: outW, height: outH, frameCount, frame }) => {
        for (let i = 0; i < frameCount; i += 1) {
          const png = await frame(i);
          pngFrames.push(png.size);
        }
        return { width: outW, height: outH, frameCount };
      },
      signal: new AbortController().signal,
    });
    expect(mp4Result.verification).toEqual({ width: 640, height: 360, frameCount: 4 });
    expect(pngFrames).toHaveLength(4);
    expect(pngFrames.every((size) => size > 100)).toBe(true);
    expect(harness.fetchSpy).not.toHaveBeenCalled();
  });

  it('applies crop and transforms over #000000 canvas, supports compileScenePlaceExisting reuse, and classifies showcase html-scene safely', async () => {
    let scene = createDefaultEditableSceneDocument('s3-crop-reuse');
    const cube = addPrimitiveNodeToScene(scene, {
      spec: { kind: 'cube', width: 2.0, height: 2.0, depth: 2.0 },
      nodeId: 'center-cube',
      color: [0.95, 0.25, 0.25],
    });
    scene = cube.scene;

    let bundle = makePlacedBundle({
      width: 160,
      height: 90,
      durationUs: 2_000_000,
      fps: 25,
    });
    const firstPlaced = compileSceneImportAndPlace({
      timeline: bundle.timeline,
      project: bundle.visual,
      scene,
      sceneId: 's3-crop-reuse',
      startUs: 0,
      durationUs: 800_000,
      newTrackId: 'track-crop-3d',
    });
    bundle = applyScenePlacementToBundle(bundle, firstPlaced);
    const secondPlaced = compileScenePlaceExisting({
      timeline: bundle.timeline,
      project: bundle.visual,
      sceneId: 's3-crop-reuse',
      targetTrack: firstPlaced.trackId,
      startUs: 1_200_000,
      durationUs: 800_000,
    });
    bundle = applyScenePlacementToBundle(bundle, secondPlaced);

    // Crop off the left 50% of the first placed 3D object over #000000 root canvas
    bundle = {
      ...bundle,
      visual: {
        ...bundle.visual,
        visualObjects: {
          ...bundle.visual.visualObjects,
          [firstPlaced.objectId]: {
            ...bundle.visual.visualObjects[firstPlaced.objectId]!,
            transform: {
              ...bundle.visual.visualObjects[firstPlaced.objectId]!.transform,
              crop: { left: 0.5, top: 0, right: 0, bottom: 0 },
              opacity: 0.75,
            },
          },
          'showcase-html-obj': {
            id: 'showcase-html-obj',
            kind: 'html-scene',
            scenePackageId: 'test-overlay-badge',
            transform: {
              x: 0,
              y: 0,
              scaleX: 1,
              scaleY: 1,
              rotationDeg: 0,
              opacity: 1,
              crop: { left: 0, top: 0, right: 0, bottom: 0 },
            },
          },
        },
        pluginData: {
          ...bundle.visual.pluginData,
          'joy.clipObjects': {
            ...(bundle.visual.pluginData['joy.clipObjects'] as Record<string, string>),
            'showcase-scene3d': 'showcase-html-obj',
          },
          'joy.timelineElementKinds': {
            ...(bundle.visual.pluginData['joy.timelineElementKinds'] as Record<string, string>),
            'showcase-scene3d': 'scene3d',
          },
        },
      },
    };

    expect(classifyScene3dClipBinding({ id: 'showcase-scene3d' }, bundle.visual).kind).toBe(
      'html-scene',
    );

    const cap = createIsolatedCompositionCapture({
      timelineProject: bundle.timeline,
      visualProject: bundle.visual,
      loadProjectAssetBlob: async () => undefined,
      cspSafe: true,
    });
    try {
      const f0 = await cap.composition.evaluator.evaluate(
        cap.composition.snapshot,
        200_000,
        new AbortController().signal,
      );
      const rb0 = await cap.composition.renderer.renderAndReadback(f0, {
        purpose: 'composition-evidence',
        includeEditorOverlays: false,
        outputTimeUs: 200_000,
        maxPixels: 1920 * 1080,
        maxReadbackBytes: 1920 * 1080 * 4,
        signal: new AbortController().signal,
      });
      // Left half is cropped to pure #000000 root canvas, right of center shows semi-transparent red 3D cube!
      const leftHalfIdx = (45 * 160 + 40) * 4;
      expect([
        rb0.data[leftHalfIdx],
        rb0.data[leftHalfIdx + 1],
        rb0.data[leftHalfIdx + 2],
        rb0.data[leftHalfIdx + 3],
      ]).toEqual([0, 0, 0, 255]);
      const rightCenterIdx = (45 * 160 + 88) * 4;
      expect(rb0.data[rightCenterIdx]!).toBeGreaterThan(20);
      // Uncovered corner stays pure #000000
      expect([rb0.data[0], rb0.data[1], rb0.data[2], rb0.data[3]]).toEqual([0, 0, 0, 255]);
    } finally {
      cap.release();
    }
  });
});
