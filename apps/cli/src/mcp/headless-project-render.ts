import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  constants,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
  closeSync,
} from 'node:fs';
import { dirname, join, parse, resolve, sep } from 'node:path';
import { deflateSync } from 'node:zlib';
import type { JoyProjectV1, VisualObjectV1 } from '@joy-media/project-schema';
import { evaluateUniversalObjectTransform } from '@joy-media/evaluator';
import {
  buildRenderFrameIR,
  clipTimesFromTracks,
  type ResolvedObject,
} from '@joy-media/visual-object-renderer';
import { renderHeadlessFrame } from '@joy-media/renderer-headless';
import type { JoyMcpRenderFormat, JoyMcpRenderPreset } from '@joy-media/agent-tools';

export interface HeadlessProjectRenderRequest {
  readonly project: JoyProjectV1;
  readonly projectId: string;
  readonly revision: string;
  readonly preset: JoyMcpRenderPreset;
  readonly format: JoyMcpRenderFormat;
  readonly outputPath: string;
  readonly timeUs?: number;
  readonly width?: number;
  readonly height?: number;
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
  const baseWidth = composition?.width ?? 640;
  const baseHeight = composition?.height ?? 360;
  // Cap headless reference raster resolution cleanly so CPU PNG/MP4 encodes stay fast & uniform.
  let width = requestedWidth ?? baseWidth;
  let height = requestedHeight ?? baseHeight;
  if (requestedWidth === undefined && requestedHeight === undefined && width * height > 640 * 360) {
    const scale = Math.min(640 / width, 360 / height);
    width = Math.max(64, Math.round((width * scale) / 2) * 2);
    height = Math.max(64, Math.round((height * scale) / 2) * 2);
  }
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
            transform: { translateX: Math.round(width * 0.5), translateY: Math.round(height * 0.85), scaleX: 1, scaleY: 1 },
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
            '4',
            '-i',
            'pipe:0',
            '-c:v',
            'libx264',
            '-preset',
            'ultrafast',
            '-tune',
            'stillimage',
            '-pix_fmt',
            'yuv420p',
            '-flags',
            '+bitexact',
            '-fflags',
            '+bitexact',
            '-map_metadata',
            '-1',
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
            '4',
            '-i',
            'pipe:0',
            '-c:v',
            'prores_ks',
            '-profile:v',
            '2',
            '-pix_fmt',
            'yuva422p10le',
            '-flags',
            '+bitexact',
            '-fflags',
            '+bitexact',
            '-map_metadata',
            '-1',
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
      reject(
        new HeadlessRenderError(
          'RENDER_FAILED',
          `FFmpeg failed to start: ${error.message}`,
        ),
      );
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
        throw new HeadlessRenderError(
          'RENDER_FAILED',
          `Refusing symlink ancestor at "${cursor}".`,
        );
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
  const frameCount = req.format === 'mp4' || req.format === 'prores' ? 4 : 1;
  const tempPath = join(outDir, `.joy-mcp-render-${randomBytes(8).toString('hex')}.tmp`);

  try {
    if (req.asyncYieldMs && req.asyncYieldMs > 0) {
      await waitInterruptible(req.asyncYieldMs, req.abortSignal);
    }
    assertNotAborted(req.abortSignal);
    assertNoSymlinkAncestors(outDir);

    let width = 0;
    let height = 0;
    let payload: Buffer;

    if (req.format === 'png' || req.format === 'rgba') {
      const rendered = renderProjectFramePixels(req.project, baseTimeUs, req.width, req.height);
      width = rendered.width;
      height = rendered.height;
      payload =
        req.format === 'png'
          ? encodeDeterministicPng(width, height, rendered.pixels)
          : Buffer.from(rendered.pixels);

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
      const frames: Buffer[] = [];
      for (let i = 0; i < frameCount; i += 1) {
        assertNotAborted(req.abortSignal);
        const frame = renderProjectFramePixels(
          req.project,
          baseTimeUs + i * 250_000,
          req.width,
          req.height,
        );
        width = frame.width;
        height = frame.height;
        frames.push(Buffer.from(frame.pixels));
      }
      await encodeBitexactFfmpeg(
        frames,
        width,
        height,
        req.format,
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
    try {
      unlinkSync(tempPath);
    } catch {
      // already cleaned or never created
    }
  }
}
