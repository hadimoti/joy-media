import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  constants,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  closeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse, resolve, sep } from 'node:path';
import { deflateSync } from 'node:zlib';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import { openProjectFolder } from '@joy-media/project-persistence/desktop';
import {
  EMPTY_WORKFLOW_GRAPH,
  emptyLookInstancesDocument,
  frameIndexAtUs,
  type JoyProjectV1,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import { evaluateUniversalObjectTransform } from '@joy-media/evaluator';
import {
  buildRenderFrameIR,
  clipTimesFromTracks,
  type ResolvedObject,
} from '@joy-media/visual-object-renderer';
import { renderHeadlessFrame } from '@joy-media/renderer-headless';
import { spawnManagedTreeProcess } from '@joy-media/joy-agent-engine/node';
import type { JoyMcpRenderFormat, JoyMcpRenderPreset } from '@joy-media/agent-tools';
import {
  buildAssSubtitleScript,
  composeFilmFrameAtIndex,
  extractTextOverlayEvents,
  planFilmProgramAndRange,
  predecodeMediaAssetsAndAudio,
  resolveOccludedTextEventIds,
  type AssTextOverlayEvent,
  type DecodedMediaAsset,
  type FilmDurationMode,
  type PlannedFilmProgram,
} from '../commands/film-render-compositor.js';
import { FolderFilmMedia } from '../commands/film-render-folder-media.js';
import { filmTools } from '../commands/film-render-tools.js';
import { executeFilmRenderPipeline } from '../commands/film-render-worker.js';

export interface HeadlessProjectRenderRequest {
  readonly project: JoyProjectV1;
  readonly bundle?: ProjectDocumentBundle;
  readonly projectFolderRoot?: string;
  readonly projectId: string;
  readonly revision: string;
  readonly preset: JoyMcpRenderPreset;
  readonly format: JoyMcpRenderFormat;
  readonly outputPath: string;
  readonly timeUs?: number;
  readonly width?: number;
  readonly height?: number;
  readonly videoBitrate?: number;
  readonly crf?: number;
  readonly durationMode?: FilmDurationMode;
  readonly asyncYieldMs?: number;
  readonly abortSignal?: AbortSignal;
}

export interface HeadlessProjectRenderResult {
  readonly projectId: string;
  readonly revision: string;
  readonly preset: JoyMcpRenderPreset;
  readonly format: JoyMcpRenderFormat;
  readonly outputPath: string;
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly bytes: number;
  readonly sha256: string;
}

export class HeadlessRenderError extends Error {
  constructor(
    readonly code: 'RENDER_CANCELED' | 'RENDER_FAILED' | 'RENDER_OUTPUT_EXISTS',
    message: string,
  ) {
    super(message);
    this.name = 'HeadlessRenderError';
  }
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = (CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32BE(data.length, 0);
  const typeBytes = Buffer.from(type, 'ascii');
  const payload = Buffer.concat([typeBytes, Buffer.from(data)]);
  const crc = Buffer.allocUnsafe(4);
  crc.writeUInt32BE(crc32(payload), 0);
  return Buffer.concat([length, payload, crc]);
}

/** Encode an RGBA pixel buffer deterministically as an 8-bit RGBA PNG. */
export function encodeDeterministicPng(width: number, height: number, pixels: Uint8Array): Buffer {
  const stride = width * 4;
  const raw = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowOut = y * (stride + 1);
    raw[rowOut] = 0;
    const rowIn = y * stride;
    raw.set(pixels.subarray(rowIn, rowIn + stride), rowOut + 1);
  }
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // deflate compression
  ihdr[11] = 0; // adaptive filter
  ihdr[12] = 0; // no interlace

  const idat = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function collectOrderedVisualObjects(
  project: JoyProjectV1,
  compositionId: string,
  timeUs: number,
): readonly VisualObjectV1[] {
  const composition = project.compositions[compositionId];
  const seen = new Set<string>();
  const ordered: VisualObjectV1[] = [];

  const elementObjects =
    typeof project.pluginData['joy.timelineElementObjects'] === 'object' &&
    project.pluginData['joy.timelineElementObjects'] !== null
      ? (project.pluginData['joy.timelineElementObjects'] as Record<string, unknown>)
      : undefined;

  if (composition !== undefined) {
    const tracks = [...composition.tracks].sort((a, b) => a.order - b.order);
    for (const track of tracks) {
      if (!track.enabled) continue;
      for (const clip of track.clips) {
        if (timeUs < clip.startUs || timeUs >= clip.startUs + clip.durationUs) continue;
        const mappedObjId =
          typeof elementObjects?.[clip.id] === 'string'
            ? (elementObjects[clip.id] as string)
            : undefined;
        if (mappedObjId !== undefined) {
          const obj = project.visualObjects[mappedObjId];
          if (obj !== undefined && !seen.has(obj.id)) {
            seen.add(obj.id);
            ordered.push(obj);
          }
        }
      }
    }
  }

  for (const id of Object.keys(project.visualObjects).sort()) {
    const obj = project.visualObjects[id];
    if (obj !== undefined && !seen.has(obj.id)) {
      seen.add(obj.id);
      ordered.push(obj);
    }
  }

  return ordered;
}

export function renderProjectFramePixels(
  project: JoyProjectV1,
  timeUs: number,
  requestedWidth?: number,
  requestedHeight?: number,
): { readonly width: number; readonly height: number; readonly pixels: Uint8Array } {
  const compositionId = project.rootCompositionId;
  const composition = project.compositions[compositionId];
  const baseWidth = composition?.width ?? 1920;
  const baseHeight = composition?.height ?? 1080;
  const width = Math.max(2, Math.round(requestedWidth ?? baseWidth));
  const height = Math.max(2, Math.round(requestedHeight ?? baseHeight));
  const objects = collectOrderedVisualObjects(project, compositionId, timeUs);
  const resolved: ResolvedObject[] = objects.map((object) => {
    const evaluated = evaluateUniversalObjectTransform(
      object,
      project.visualObjects,
      timeUs,
      project.propertyAnimations,
    );
    return { object, transform: evaluated.transform };
  });

  const captionSuffix = Object.values(project.captionDocuments)
    .flatMap((doc) =>
      doc.segments
        .filter((seg) => timeUs >= seg.startUs && timeUs <= seg.endUs)
        .map((seg) => seg.textOverride ?? ''),
    )
    .join('\n')
    .trim();

  const frameIr = buildRenderFrameIR(compositionId, timeUs, width, height, resolved, {
    ...(project.transitions === undefined ? {} : { transitions: project.transitions }),
    ...(composition === undefined ? {} : { clipTimes: clipTimesFromTracks(composition.tracks) }),
    ...(project.propertyAnimations === undefined
      ? {}
      : { propertyAnimations: project.propertyAnimations }),
  });

  const nodesWithCaptions =
    captionSuffix.length === 0
      ? frameIr.nodes
      : [
          ...frameIr.nodes,
          {
            kind: 'text' as const,
            id: 'mcp-active-captions',
            zIndex: 999,
            opacity: 1,
            transform: {
              translateX: Math.round(width * 0.5),
              translateY: Math.round(height * 0.85),
              scaleX: 1,
              scaleY: 1,
            },
            width: Math.round(width * 0.8),
            height: 48,
            color: { r: 255, g: 255, b: 255, a: 255 },
            text: captionSuffix,
            fontFamily: 'Vazirmatn',
            fontSizePx: 20,
            align: 'center' as const,
          },
        ];

  const headless = renderHeadlessFrame({ ...frameIr, nodes: nodesWithCaptions });
  return { width: headless.width, height: headless.height, pixels: headless.pixels };
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new HeadlessRenderError('RENDER_CANCELED', 'Render job was canceled.');
  }
}

async function waitInterruptible(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  assertNotAborted(signal);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new HeadlessRenderError('RENDER_CANCELED', 'Render job was canceled.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function encodeBitexactFfmpeg(
  rawFrames: readonly Buffer[],
  width: number,
  height: number,
  format: 'mp4' | 'prores',
  rateString: string,
  tempOutPath: string,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    assertNotAborted(signal);
    const args =
      format === 'mp4'
        ? [
            '-y',
            '-f',
            'rawvideo',
            '-pix_fmt',
            'rgba',
            '-s',
            `${width}x${height}`,
            '-r',
            rateString,
            '-i',
            'pipe:0',
            '-vf',
            'scale=out_color_matrix=bt709:out_range=tv',
            '-c:v',
            'libx264',
            '-preset',
            'medium',
            '-crf',
            '18',
            '-pix_fmt',
            'yuv420p',
            '-color_primaries',
            'bt709',
            '-color_trc',
            'bt709',
            '-colorspace',
            'bt709',
            '-color_range',
            'tv',
            '-x264-params',
            'colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off',
            '-movflags',
            '+faststart',
            '-f',
            'mp4',
            tempOutPath,
          ]
        : [
            '-y',
            '-f',
            'rawvideo',
            '-pix_fmt',
            'rgba',
            '-s',
            `${width}x${height}`,
            '-r',
            rateString,
            '-i',
            'pipe:0',
            '-c:v',
            'prores_ks',
            '-profile:v',
            '2',
            '-pix_fmt',
            'yuva422p10le',
            '-f',
            'mov',
            tempOutPath,
          ];

    const child = spawn('ffmpeg', args, {
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true,
      shell: false,
    });
    let stderr = '';
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });
    child.stdin.on('error', () => {
      // ignore EPIPE if ffmpeg terminates on abort
    });
    const cleanupTimers = () => {
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore kill race
      }
      if (killTimer === undefined && !settled) {
        killTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanupTimers();
          reject(new HeadlessRenderError('RENDER_CANCELED', 'Render job was canceled.'));
        }, 2_000);
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      reject(new HeadlessRenderError('RENDER_FAILED', `FFmpeg failed to start: ${error.message}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      if (signal?.aborted) {
        reject(new HeadlessRenderError('RENDER_CANCELED', 'Render job was canceled.'));
        return;
      }
      if (code !== 0) {
        reject(
          new HeadlessRenderError(
            'RENDER_FAILED',
            `FFmpeg exited with code ${code}: ${stderr.trim().slice(0, 300)}`,
          ),
        );
        return;
      }
      resolve();
    });

    for (const frame of rawFrames) {
      if (signal?.aborted) break;
      child.stdin.write(frame);
    }
    child.stdin.end();
  });
}

function assertNoSymlinkAncestors(targetPath: string): void {
  const abs = resolve(targetPath);
  const { root } = parse(abs);
  const rel = abs.slice(root.length);
  const segments = rel.split(/[\\/]+/u).filter(Boolean);
  let cursor = root;
  for (const seg of segments) {
    cursor = cursor.endsWith(sep) ? `${cursor}${seg}` : `${cursor}${sep}${seg}`;
    try {
      const stat = lstatSync(cursor);
      if (stat.isSymbolicLink()) {
        throw new HeadlessRenderError('RENDER_FAILED', `Refusing symlink ancestor at "${cursor}".`);
      }
    } catch (error) {
      if (error instanceof HeadlessRenderError) throw error;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw error;
    }
  }
}

function assertOutputDoesNotExist(outputPath: string): void {
  try {
    lstatSync(outputPath);
    throw new HeadlessRenderError(
      'RENDER_OUTPUT_EXISTS',
      `Refusing to overwrite existing output file at "${outputPath}".`,
    );
  } catch (error) {
    if (error instanceof HeadlessRenderError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') throw error;
  }
}

function synthesizeBundleFromVisual(project: JoyProjectV1): ProjectDocumentBundle {
  const compositions = Object.fromEntries(
    Object.entries(project.compositions).map(([id, comp]) => [
      id,
      {
        id: comp.id,
        name: comp.name,
        width: comp.width,
        height: comp.height,
        durationUs: comp.durationUs,
        frameRate: comp.frameRate,
        tracks: comp.tracks.map((track) => ({
          id: track.id,
          kind: track.kind === 'video' || track.kind === 'audio' ? track.kind : ('video' as const),
          name: track.name,
          order: track.order,
          enabled: track.enabled,
          clips: track.clips.map((clip) => ({ ...clip })),
        })),
      },
    ]),
  );
  return {
    visual: project,
    timeline: {
      schemaVersion: 0,
      id: project.id,
      rootCompositionId: project.rootCompositionId,
      compositions,
    } as never,
    graph: EMPTY_WORKFLOW_GRAPH,
    artifacts: { schemaVersion: 1, artifacts: {} } as never,
    lookInstances: emptyLookInstancesDocument(project.id),
  };
}

async function applyAssOverlayToRgbaFrame(
  rgba: Buffer,
  plan: PlannedFilmProgram,
  events: readonly AssTextOverlayEvent[],
  stageDir: string,
  staticZeroBased: boolean,
  signal?: AbortSignal,
): Promise<Buffer> {
  const assText = buildAssSubtitleScript(plan, events, { staticZeroBased });
  if (assText === undefined) return rgba;
  const relAss = `frame-${randomBytes(4).toString('hex')}.ass`;
  const assPath = join(stageDir, relAss);
  writeFileSync(assPath, assText, 'utf8');
  const w = plan.dimensions.width;
  const h = plan.dimensions.height;
  const managed = spawnManagedTreeProcess(
    filmTools().ffmpeg,
    [
      '-v',
      'error',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgba',
      '-s',
      `${w}x${h}`,
      '-r',
      '1',
      '-i',
      'pipe:0',
      '-vf',
      `ass=${relAss}`,
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgba',
      'pipe:1',
    ],
    { cwd: stageDir, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  );
  const chunks: Buffer[] = [];
  const onAbort = () => void managed.terminate({ graceMs: 300 });
  signal?.addEventListener('abort', onAbort, { once: true });
  managed.child.stdout?.on('data', (c: Buffer) => chunks.push(c));
  managed.child.stdin?.on('error', () => {
    // ignore EPIPE on abort
  });
  try {
    managed.child.stdin?.end(rgba);
    const out = await managed.exitPromise;
    if (out.code !== 0) return rgba;
    const raw = Buffer.concat(chunks);
    return raw.byteLength >= w * h * 4 ? raw.subarray(0, w * h * 4) : rgba;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try {
      unlinkSync(assPath);
    } catch {
      // ignore cleanup
    }
  }
}

async function renderAssEventLayerSingleFrame(
  plan: PlannedFilmProgram,
  ev: AssTextOverlayEvent,
  stageDir: string,
  signal?: AbortSignal,
): Promise<DecodedMediaAsset | undefined> {
  const assText = buildAssSubtitleScript(plan, [ev], { staticZeroBased: true });
  if (assText === undefined) return undefined;
  const relAss = `layer-${randomBytes(4).toString('hex')}.ass`;
  const assPath = join(stageDir, relAss);
  writeFileSync(assPath, assText, 'utf8');
  const w = plan.dimensions.width;
  const h = plan.dimensions.height;
  const managed = spawnManagedTreeProcess(
    filmTools().ffmpeg,
    [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `color=c=black@0.0:s=${w}x${h}:d=0.1:r=10,format=rgba`,
      '-vf',
      `ass=${relAss}:alpha=1`,
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgba',
      'pipe:1',
    ],
    { cwd: stageDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  const chunks: Buffer[] = [];
  const onAbort = () => void managed.terminate({ graceMs: 300 });
  signal?.addEventListener('abort', onAbort, { once: true });
  managed.child.stdout?.on('data', (c: Buffer) => chunks.push(c));
  try {
    const out = await managed.exitPromise;
    if (out.code !== 0) return undefined;
    const raw = Buffer.concat(chunks);
    if (raw.byteLength < w * h * 4) return undefined;
    return {
      width: w,
      height: h,
      rgba: new Uint8Array(raw.subarray(0, w * h * 4)),
    };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try {
      unlinkSync(assPath);
    } catch {
      // ignore cleanup
    }
  }
}

export async function renderSavedProjectArtifact(
  req: HeadlessProjectRenderRequest,
): Promise<HeadlessProjectRenderResult> {
  assertNotAborted(req.abortSignal);
  assertOutputDoesNotExist(req.outputPath);

  const outDir = dirname(req.outputPath);
  assertNoSymlinkAncestors(outDir);
  mkdirSync(outDir, { recursive: true });
  assertNoSymlinkAncestors(outDir);

  const baseTimeUs = req.timeUs ?? 0;
  const bundle = req.bundle ?? synthesizeBundleFromVisual(req.project);
  const rootComp = bundle.visual.compositions[bundle.visual.rootCompositionId];
  const fullW = Math.max(2, Math.round(req.width ?? rootComp?.width ?? 1920));
  const fullH = Math.max(2, Math.round(req.height ?? rootComp?.height ?? 1080));
  const evenW = fullW % 2 === 0 ? fullW : fullW - 1;
  const evenH = fullH % 2 === 0 ? fullH : fullH - 1;

  if (req.asyncYieldMs && req.asyncYieldMs > 0) {
    await waitInterruptible(req.asyncYieldMs, req.abortSignal);
  }
  assertNotAborted(req.abortSignal);
  assertNoSymlinkAncestors(outDir);

  // Route MP4 / headless-mp4 through the full-fidelity film compositor & encoder pipeline
  // so output matches canvas dimensions, fps, duration, visual layers, text, bt709 tags, and audio.
  if (req.format === 'mp4') {
    const runId = `headless-${randomBytes(8).toString('hex')}`;
    const artifactsBase = join(outDir, `.joy-headless-qc-${runId}`);
    const stageDir = join(tmpdir(), `.joy-film-stage-film-${randomBytes(8).toString('hex')}`);
    const qcDirs: string[] = [];
    try {
      const result = await executeFilmRenderPipeline(
        {
          runId,
          projectId: req.projectId,
          expectedRevision: req.revision,
          preset: 'master',
          quality: 'high',
          outputPath: req.outputPath,
          stageDir,
          artifactsDir: artifactsBase,
          artifactPrefix: 'headless',
          ...(req.projectFolderRoot === undefined
            ? {}
            : { projectFolderRoot: req.projectFolderRoot }),
          width: evenW,
          height: evenH,
          ...(req.videoBitrate === undefined ? {} : { videoBitrate: req.videoBitrate }),
          ...(req.crf === undefined ? {} : { crf: req.crf }),
          ...(req.durationMode === undefined ? {} : { durationMode: req.durationMode }),
          deadlineMs: 600_000,
          bundle,
        },
        {
          ...(req.abortSignal === undefined ? {} : { signal: req.abortSignal }),
          onOutputStage: (stage) => {
            if (stage.role === 'qc') qcDirs.push(stage.dir);
          },
        },
      );
      const bytes = statSync(result.outputPath).size;
      return {
        projectId: req.projectId,
        revision: req.revision,
        preset: req.preset,
        format: req.format,
        outputPath: result.outputPath,
        width: result.dimensions.width,
        height: result.dimensions.height,
        frameCount: result.frameCount,
        bytes,
        sha256: result.sha256,
      };
    } catch (error) {
      if (req.abortSignal?.aborted) {
        throw new HeadlessRenderError('RENDER_CANCELED', 'Render job was canceled.');
      }
      throw error;
    } finally {
      for (const dir of qcDirs) {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          // ignore cleanup
        }
      }
    }
  }

  const tempPath = join(outDir, `.joy-mcp-render-${randomBytes(8).toString('hex')}.tmp`);
  const frameStageDir = join(tmpdir(), `.joy-headless-frame-${randomBytes(8).toString('hex')}`);
  let frameCount = 1;
  let folderMedia: FolderFilmMedia | undefined;

  try {
    mkdirSync(frameStageDir, { recursive: true });
    let width = 0;
    let height = 0;
    let payload: Buffer;

    if (req.format === 'png' || req.format === 'rgba') {
      const planBase = planFilmProgramAndRange(bundle, {
        preset: 'master',
        quality: 'high',
        width: evenW,
        height: evenH,
        ...(req.durationMode === undefined ? {} : { durationMode: req.durationMode }),
      });
      const plan: PlannedFilmProgram =
        planBase.dimensions.width === evenW && planBase.dimensions.height === evenH
          ? planBase
          : { ...planBase, dimensions: { width: evenW, height: evenH } };
      if (req.projectFolderRoot !== undefined) {
        const opened = await openProjectFolder(req.projectFolderRoot, req.projectId, 'read-only');
        if (opened.ok) {
          folderMedia = new FolderFilmMedia(
            opened.value,
            bundle,
            frameStageDir,
            plan,
            req.abortSignal ?? new AbortController().signal,
          );
        }
      }
      const predecoded = await predecodeMediaAssetsAndAudio(
        bundle,
        req.projectFolderRoot,
        req.abortSignal,
      );
      const frameIndex = Math.min(
        plan.frameCount - 1,
        Math.max(0, frameIndexAtUs(Math.max(0, baseTimeUs - plan.rangeStartUs), plan.frameRate)),
      );
      const folderFrames = await folderMedia?.frame(frameIndex);
      const textEvents = extractTextOverlayEvents(bundle, plan);
      const occludedIds = resolveOccludedTextEventIds(bundle, plan, textEvents);
      const textLayers = new Map<string, DecodedMediaAsset>();
      for (const ev of textEvents) {
        if (!occludedIds.has(ev.id)) continue;
        const layer = await renderAssEventLayerSingleFrame(
          plan,
          ev,
          frameStageDir,
          req.abortSignal,
        );
        if (layer !== undefined) textLayers.set(ev.id, layer);
      }
      const composed = composeFilmFrameAtIndex(
        bundle,
        plan,
        predecoded,
        textEvents,
        frameIndex,
        folderFrames,
        textLayers.size > 0 ? textLayers : undefined,
      );
      const relUs = Math.max(0, baseTimeUs - plan.rangeStartUs);
      const postPassEvents = textEvents.filter(
        (ev) => !textLayers.has(ev.id) && relUs >= ev.startUs && relUs < ev.endUs,
      );
      const finalRgba =
        postPassEvents.length > 0
          ? await applyAssOverlayToRgbaFrame(
              composed.rgba,
              plan,
              postPassEvents,
              frameStageDir,
              true,
              req.abortSignal,
            )
          : composed.rgba;
      width = plan.dimensions.width;
      height = plan.dimensions.height;
      payload =
        req.format === 'png'
          ? encodeDeterministicPng(width, height, finalRgba)
          : Buffer.from(finalRgba);

      assertNotAborted(req.abortSignal);
      const fd = openSync(
        tempPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
      try {
        writeSync(fd, payload);
      } finally {
        closeSync(fd);
      }
    } else {
      const plan = planFilmProgramAndRange(bundle, {
        preset: 'master',
        quality: 'high',
        width: evenW,
        height: evenH,
        ...(req.durationMode === undefined ? {} : { durationMode: req.durationMode }),
      });
      frameCount = plan.frameCount;
      const predecoded = await predecodeMediaAssetsAndAudio(
        bundle,
        req.projectFolderRoot,
        req.abortSignal,
      );
      const textEvents = extractTextOverlayEvents(bundle, plan);
      const frames: Buffer[] = [];
      for (let i = 0; i < frameCount; i += 1) {
        assertNotAborted(req.abortSignal);
        const composed = composeFilmFrameAtIndex(bundle, plan, predecoded, textEvents, i);
        width = plan.dimensions.width;
        height = plan.dimensions.height;
        frames.push(composed.rgba);
      }
      await encodeBitexactFfmpeg(
        frames,
        width,
        height,
        req.format,
        plan.rateString,
        tempPath,
        req.abortSignal,
      );
      assertNotAborted(req.abortSignal);
      payload = readFileSync(tempPath);
    }

    assertNotAborted(req.abortSignal);
    assertOutputDoesNotExist(req.outputPath);
    linkSync(tempPath, req.outputPath);
    const sha256 = createHash('sha256').update(payload).digest('hex');

    return {
      projectId: req.projectId,
      revision: req.revision,
      preset: req.preset,
      format: req.format,
      outputPath: req.outputPath,
      width,
      height,
      frameCount,
      bytes: payload.byteLength,
      sha256,
    };
  } finally {
    await folderMedia?.close().catch(() => undefined);
    try {
      rmSync(frameStageDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup
    }
    try {
      unlinkSync(tempPath);
    } catch {
      // already cleaned or never created
    }
  }
}
