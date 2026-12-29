import { app, BrowserWindow, ipcMain, net, session } from 'electron';
import { createHash } from 'node:crypto';
import {
  ALPHA_PRORES_PIX_FMTS,
  assertProresDiskHeadroom,
  encodeNativeProres,
  PRORES_CLEANUP_UNCONFIRMED,
  PRORES_FILE_LIMIT_BYTES,
  verifyNativeProres,
  type ProresPlan,
} from './native-prores.js';
import {
  muxNativeAac,
  NATIVE_AAC_CLEANUP_UNCONFIRMED,
  NATIVE_AAC_UNAVAILABLE,
} from './native-aac-mux.js';
import {
  closeSync,
  constants,
  fstatSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  readSync,
  statSync,
} from 'node:fs';
import { open, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  readSavedProjectHead,
  readSavedProjectLifecycleFromDatabase,
  resolveNativeProjectOriginal,
  openProjectFolder,
  captureProjectFolderBinding,
  sameProjectFolderBinding,
  withProjectFolderOperation,
  materializeProjectFolderAsset,
  type ProjectFolderBinding,
  type ProjectFolderHandle,
} from '@joy-media/project-persistence/desktop';
import { absoluteAudioFrames, normalizeRational, rational } from '@joy-media/project-schema';
import { PACKAGED_RENDERER_ORIGIN, PACKAGED_RENDERER_SCHEME } from './window.js';
import { localMediaResponse } from './local-media-response.js';
import { assertHeadlessRenderOwner } from './headless-render-owner.js';
import { HeadlessChunkFileWriter } from './headless-render-chunk-writer.js';
import { connectWindowsRenderLifeline } from './windows-render-lifeline.js';
import { printStoryboardHtmlToPdf } from './storyboard-print.js';
import type { Socket } from 'node:net';

export const HEADLESS_RENDER_ARGUMENT = '--joy-media-render-request=';
const RENDER_PAGE = PACKAGED_RENDERER_ORIGIN + '/headless-render.html';
const ASSET_PREFIX = '/headless-asset/';
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const MAX_MEDIA_BYTES = 128 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 512 * 1024 * 1024;
const MAX_CHUNK_BYTES = 1024 * 1024;
const MAX_PNG_SEQUENCE_FRAMES = 1800;
const MAX_PNG_SEQUENCE_DURATION_US = 60_100_000;
const MAX_PNG_SEQUENCE_PIXELS = 1920 * 1080;

function readBoundedPrivateBytes(
  filePath: string,
  limit: number,
  expectedBytes?: number,
  expectedSha256?: string,
): Buffer {
  const fd = openSync(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (
      !before.isFile() ||
      before.nlink !== 1 ||
      !Number.isSafeInteger(before.size) ||
      before.size < 1 ||
      before.size > limit ||
      (expectedBytes !== undefined && before.size !== expectedBytes)
    )
      throw new Error('The private decode data changed or exceeds its byte limit.');
    const bytes = Buffer.alloc(before.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const n = readSync(fd, bytes, count, Math.min(64 * 1024, bytes.length - count), null);
      if (n === 0) break;
      count += n;
    }
    const after = fstatSync(fd);
    if (
      count !== before.size ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.nlink !== after.nlink ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    )
      throw new Error('The private decode data changed while it was read.');
    const result = bytes.subarray(0, count);
    if (
      expectedSha256 !== undefined &&
      createHash('sha256').update(result).digest('hex') !== expectedSha256
    )
      throw new Error('The private decode data changed while it was read.');
    return result;
  } finally {
    closeSync(fd);
  }
}

interface RenderFolderScope {
  readonly root: string;
  readonly binding: ProjectFolderBinding;
}

interface RenderRangeSeconds {
  readonly startSeconds: number;
  readonly endSeconds: number;
}

interface NativePngSequencePlan {
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly durationUs: number;
  readonly rate: { readonly num: number; readonly den: number };
}

interface RenderLiveSnapshotScope {
  readonly headPath: string;
  readonly assetsDir: string;
}

interface RenderRequest {
  readonly version: 1;
  readonly kind: 'render';
  readonly databasePath: string;
  readonly folder?: RenderFolderScope;
  readonly liveSnapshot?: RenderLiveSnapshotScope;
  readonly projectId: string;
  readonly expectedRevision: string;
  readonly preset: string;
  readonly range?: RenderRangeSeconds;
  readonly videoBitrate?: number;
  readonly crf?: number;
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly durationMode?: 'active' | 'composition';
  readonly busId?: string;
}

interface SampleFrameRequest {
  readonly version: 1;
  readonly kind: 'sample-frame';
  readonly databasePath: string;
  readonly folder?: RenderFolderScope;
  readonly projectId: string;
  readonly expectedRevision: string;
  readonly timeUs: number;
}

interface StoryboardPdfRequest {
  readonly version: 1;
  readonly kind: 'storyboard-pdf';
  readonly databasePath: string;
  readonly folder?: RenderFolderScope;
  readonly projectId: string;
  readonly expectedRevision: string;
  readonly htmlPath: string;
  readonly htmlBytes: number;
  readonly htmlSha256: string;
}

interface VerifyExportRequest {
  readonly version: 1;
  readonly kind: 'verify-export';
  readonly inputPath: string;
}

interface ProbeVideoRequest {
  readonly version: 1;
  readonly kind: 'probe-video';
  readonly inputPath: string;
}

interface DecodeLookAudioRequest {
  readonly version: 1;
  readonly kind: 'decode-look-audio';
  readonly inputPath: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly sourceInUs: number;
  readonly durationUs: number;
}
type HeadlessRequest =
  | RenderRequest
  | SampleFrameRequest
  | StoryboardPdfRequest
  | VerifyExportRequest
  | ProbeVideoRequest
  | DecodeLookAudioRequest;

function readRequest(requestPath: string): HeadlessRequest {
  const request: unknown = JSON.parse(readBoundedPrivateBytes(requestPath, 8192).toString('utf8'));
  if (
    isRecord(request) &&
    'folder' in request &&
    request.kind !== undefined &&
    !['render', 'sample-frame', 'storyboard-pdf'].includes(String(request.kind))
  )
    throw new Error('Folder scope is supported only for encoding.');
  if (
    isRecord(request) &&
    'range' in request &&
    request.kind !== undefined &&
    request.kind !== 'render'
  )
    throw new Error('A render range is supported only for encoding.');
  if (
    isRecord(request) &&
    request.version === 1 &&
    request.kind === 'decode-look-audio' &&
    Object.keys(request).length === 7 &&
    Object.keys(request).every((key) =>
      ['version', 'kind', 'inputPath', 'bytes', 'sha256', 'sourceInUs', 'durationUs'].includes(key),
    ) &&
    typeof request.inputPath === 'string' &&
    request.inputPath === resolve(request.inputPath) &&
    typeof request.bytes === 'number' &&
    Number.isSafeInteger(request.bytes) &&
    request.bytes > 0 &&
    request.bytes <= MAX_MEDIA_BYTES &&
    typeof request.sha256 === 'string' &&
    /^[a-f0-9]{64}$/u.test(request.sha256) &&
    typeof request.sourceInUs === 'number' &&
    Number.isSafeInteger(request.sourceInUs) &&
    request.sourceInUs >= 0 &&
    typeof request.durationUs === 'number' &&
    Number.isSafeInteger(request.durationUs) &&
    request.durationUs > 0 &&
    Number.isSafeInteger(request.sourceInUs + request.durationUs)
  )
    return {
      version: 1,
      kind: 'decode-look-audio',
      inputPath: request.inputPath,
      bytes: request.bytes,
      sha256: request.sha256,
      sourceInUs: request.sourceInUs,
      durationUs: request.durationUs,
    };
  if (isRecord(request) && request.kind === 'decode-look-audio')
    throw new Error('Invalid Look audio decode request.');
  if (
    request !== null &&
    typeof request === 'object' &&
    'version' in request &&
    request.version === 1 &&
    'kind' in request &&
    request.kind === 'probe-video' &&
    'inputPath' in request &&
    typeof request.inputPath === 'string' &&
    request.inputPath === resolve(request.inputPath)
  )
    return { version: 1, kind: 'probe-video', inputPath: request.inputPath };
  if (
    request !== null &&
    typeof request === 'object' &&
    'version' in request &&
    request.version === 1 &&
    'kind' in request &&
    request.kind === 'verify-export' &&
    'inputPath' in request &&
    typeof request.inputPath === 'string' &&
    request.inputPath === resolve(request.inputPath)
  )
    return { version: 1, kind: 'verify-export', inputPath: request.inputPath };
  if (
    request !== null &&
    typeof request === 'object' &&
    'version' in request &&
    request.version === 1 &&
    'kind' in request &&
    request.kind === 'sample-frame' &&
    'databasePath' in request &&
    typeof request.databasePath === 'string' &&
    request.databasePath === resolve(request.databasePath) &&
    'projectId' in request &&
    typeof request.projectId === 'string' &&
    ID.test(request.projectId) &&
    'expectedRevision' in request &&
    typeof request.expectedRevision === 'string' &&
    request.expectedRevision.length > 0 &&
    request.expectedRevision.length <= 256 &&
    'timeUs' in request &&
    Number.isSafeInteger(request.timeUs) &&
    (request.timeUs as number) >= 0
  ) {
    const folder = 'folder' in request ? parseRenderFolderScope(request.folder) : undefined;
    return {
      version: 1,
      kind: 'sample-frame',
      databasePath: request.databasePath,
      ...(folder === undefined ? {} : { folder }),
      projectId: request.projectId,
      expectedRevision: request.expectedRevision,
      timeUs: request.timeUs as number,
    };
  }
  if (
    request !== null &&
    typeof request === 'object' &&
    'version' in request &&
    request.version === 1 &&
    'kind' in request &&
    request.kind === 'storyboard-pdf' &&
    (Object.keys(request).length === 8 || Object.keys(request).length === 9) &&
    Object.keys(request).every((key) =>
      [
        'version',
        'kind',
        'databasePath',
        'folder',
        'projectId',
        'expectedRevision',
        'htmlPath',
        'htmlBytes',
        'htmlSha256',
      ].includes(key),
    ) &&
    'databasePath' in request &&
    typeof request.databasePath === 'string' &&
    request.databasePath === resolve(request.databasePath) &&
    'projectId' in request &&
    typeof request.projectId === 'string' &&
    ID.test(request.projectId) &&
    'expectedRevision' in request &&
    typeof request.expectedRevision === 'string' &&
    request.expectedRevision.length > 0 &&
    request.expectedRevision.length <= 256 &&
    'htmlPath' in request &&
    typeof request.htmlPath === 'string' &&
    request.htmlPath === resolve(request.htmlPath) &&
    'htmlBytes' in request &&
    typeof request.htmlBytes === 'number' &&
    Number.isSafeInteger(request.htmlBytes) &&
    request.htmlBytes > 0 &&
    request.htmlBytes <= 90 * 1024 * 1024 &&
    'htmlSha256' in request &&
    typeof request.htmlSha256 === 'string' &&
    /^[a-f0-9]{64}$/u.test(request.htmlSha256)
  ) {
    const folder = 'folder' in request ? parseRenderFolderScope(request.folder) : undefined;
    return {
      version: 1,
      kind: 'storyboard-pdf',
      databasePath: request.databasePath,
      ...(folder === undefined ? {} : { folder }),
      projectId: request.projectId,
      expectedRevision: request.expectedRevision,
      htmlPath: request.htmlPath,
      htmlBytes: request.htmlBytes,
      htmlSha256: request.htmlSha256,
    };
  }
  if (
    !request ||
    typeof request !== 'object' ||
    !('version' in request) ||
    request.version !== 1 ||
    !('databasePath' in request) ||
    typeof request.databasePath !== 'string' ||
    request.databasePath !== resolve(request.databasePath) ||
    !('projectId' in request) ||
    typeof request.projectId !== 'string' ||
    !ID.test(request.projectId) ||
    !('expectedRevision' in request) ||
    typeof request.expectedRevision !== 'string' ||
    request.expectedRevision.length === 0 ||
    request.expectedRevision.length > 256 ||
    !('preset' in request) ||
    typeof request.preset !== 'string' ||
    !ID.test(request.preset)
  )
    throw new Error('Invalid offscreen render request.');
  const folder = 'folder' in request ? parseRenderFolderScope(request.folder) : undefined;
  const liveSnapshot =
    'liveSnapshot' in request
      ? parseRenderLiveSnapshotScope(request.liveSnapshot, dirname(requestPath))
      : undefined;
  const range = 'range' in request ? parseRenderRangeSeconds(request.range) : undefined;
  const rawVideoBitrate = 'videoBitrate' in request ? request.videoBitrate : undefined;
  if (
    rawVideoBitrate !== undefined &&
    (typeof rawVideoBitrate !== 'number' ||
      !Number.isSafeInteger(rawVideoBitrate) ||
      rawVideoBitrate <= 0 ||
      rawVideoBitrate > 300_000_000)
  )
    throw new Error('Invalid offscreen render videoBitrate.');
  const rawCrf = 'crf' in request ? request.crf : undefined;
  if (
    rawCrf !== undefined &&
    (typeof rawCrf !== 'number' || !Number.isFinite(rawCrf) || rawCrf < 0 || rawCrf > 51)
  )
    throw new Error('Invalid offscreen render crf.');
  const rawWidth = 'width' in request ? request.width : undefined;
  if (
    rawWidth !== undefined &&
    (typeof rawWidth !== 'number' ||
      !Number.isSafeInteger(rawWidth) ||
      rawWidth < 16 ||
      rawWidth > 8192)
  )
    throw new Error('Invalid offscreen render width.');
  const rawHeight = 'height' in request ? request.height : undefined;
  if (
    rawHeight !== undefined &&
    (typeof rawHeight !== 'number' ||
      !Number.isSafeInteger(rawHeight) ||
      rawHeight < 16 ||
      rawHeight > 8192)
  )
    throw new Error('Invalid offscreen render height.');
  const rawFps = 'fps' in request ? request.fps : undefined;
  if (
    rawFps !== undefined &&
    (typeof rawFps !== 'number' || !Number.isFinite(rawFps) || rawFps < 1 || rawFps > 240)
  )
    throw new Error('Invalid offscreen render fps.');
  const rawDurationMode = 'durationMode' in request ? request.durationMode : undefined;
  if (
    rawDurationMode !== undefined &&
    rawDurationMode !== 'active' &&
    rawDurationMode !== 'composition'
  )
    throw new Error('Invalid offscreen render durationMode.');
  const rawBusId = 'busId' in request ? request.busId : undefined;
  const busId = typeof rawBusId === 'string' ? rawBusId : undefined;
  if (
    request.preset === 'audio-bus'
      ? typeof busId !== 'string' || !ID.test(busId) || range === undefined
      : rawBusId !== undefined
  )
    throw new Error('Invalid saved audio bus render request.');
  return {
    version: 1,
    kind: 'render',
    databasePath: request.databasePath,
    ...(folder === undefined ? {} : { folder }),
    ...(liveSnapshot === undefined ? {} : { liveSnapshot }),
    projectId: request.projectId,
    expectedRevision: request.expectedRevision,
    preset: request.preset,
    ...(range === undefined ? {} : { range }),
    ...(rawVideoBitrate === undefined ? {} : { videoBitrate: rawVideoBitrate }),
    ...(rawCrf === undefined ? {} : { crf: rawCrf }),
    ...(rawWidth === undefined ? {} : { width: rawWidth }),
    ...(rawHeight === undefined ? {} : { height: rawHeight }),
    ...(rawFps === undefined ? {} : { fps: rawFps }),
    ...(rawDurationMode === undefined ? {} : { durationMode: rawDurationMode }),
    ...(busId === undefined ? {} : { busId }),
  };
}

function parseRenderLiveSnapshotScope(
  value: unknown,
  stageDirectory: string,
): RenderLiveSnapshotScope {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 2 ||
    typeof value.headPath !== 'string' ||
    typeof value.assetsDir !== 'string'
  )
    throw new Error('Invalid live snapshot render scope.');
  const expectedHeadPath = resolve(join(stageDirectory, 'live-head.json'));
  const headPath = resolve(value.headPath);
  const assetsDir = resolve(value.assetsDir);
  if (
    headPath !== expectedHeadPath ||
    !existsSync(headPath) ||
    !existsSync(assetsDir) ||
    basename(assetsDir) !== 'assets'
  )
    throw new Error('Invalid live snapshot render paths.');
  const assetsStat = lstatSync(assetsDir);
  if (assetsStat.isSymbolicLink() || !assetsStat.isDirectory())
    throw new Error('Invalid live snapshot assets directory.');
  return { headPath, assetsDir };
}

function parseRenderFolderScope(value: unknown): RenderFolderScope {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 2 ||
    typeof value.root !== 'string' ||
    value.root !== resolve(value.root) ||
    !isRecord(value.binding)
  )
    throw new Error('Invalid folder render scope.');
  const binding = value.binding;
  if (
    Object.keys(binding).length !== 6 ||
    binding.version !== 1 ||
    (binding.scheme !== 'win32-ntfs-dev-ino' && binding.scheme !== 'linux-ext4-dev-ino')
  )
    throw new Error('Invalid folder render binding.');
  for (const key of ['root', 'assets', 'database', 'anchor']) {
    const pair = binding[key];
    if (
      !isRecord(pair) ||
      Object.keys(pair).length !== 3 ||
      !['dev', 'ino', 'birthtimeNs'].every(
        (field) => typeof pair[field] === 'string' && /^[1-9][0-9]*$/u.test(pair[field] as string),
      )
    )
      throw new Error('Invalid folder render binding.');
  }
  return { root: value.root, binding: binding as unknown as ProjectFolderBinding };
}

function parseRenderRangeSeconds(value: unknown): RenderRangeSeconds {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 2 ||
    !Number.isFinite(value.startSeconds) ||
    !Number.isFinite(value.endSeconds) ||
    (value.startSeconds as number) < 0 ||
    (value.endSeconds as number) <= (value.startSeconds as number) ||
    (value.endSeconds as number) > 86_400
  )
    throw new Error('Invalid offscreen render range.');
  return {
    startSeconds: value.startSeconds as number,
    endSeconds: value.endSeconds as number,
  };
}

function publicMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : 'The offscreen renderer failed.';
  return message.replace(/\p{C}/gu, ' ').slice(0, 240);
}

function checkedVerification(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object')
    throw new Error('The decoded export receipt is missing.');
  const result = value as Record<string, unknown>;
  if (
    result['container'] !== 'mp4' ||
    result['videoCodec'] !== 'h264' ||
    result['audioCodec'] !== 'aac'
  )
    throw new Error('The decoded export receipt has unexpected codecs.');
  for (const key of [
    'width',
    'height',
    'durationUs',
    'decodedFrames',
    'decodedAudioFrames',
    'sampleRate',
    'channels',
  ]) {
    if (!Number.isSafeInteger(result[key]) || (result[key] as number) <= 0)
      throw new Error('The decoded export receipt is invalid.');
  }
  if (
    typeof result['frameRate'] !== 'number' ||
    !Number.isFinite(result['frameRate']) ||
    result['frameRate'] <= 0 ||
    result['frameRate'] > 120
  )
    throw new Error('The decoded export receipt is invalid.');
  return result;
}

function checkedExistingVerification(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object')
    throw new Error('The decoded MP4 verification report is missing.');
  const report = value as Record<string, unknown>;
  const integerCounts = [
    'durationUs',
    'videoTrackCount',
    'decodedVideoFrames',
    'audioTrackCount',
    'decodedAudioFrames',
  ];
  if (
    report.container !== 'mp4' ||
    !integerCounts.every(
      (key) => Number.isSafeInteger(report[key]) && (report[key] as number) >= 0,
    ) ||
    (report.videoTrackCount as number) < 1 ||
    (report.decodedVideoFrames as number) < 1 ||
    !Array.isArray(report.videoTracks) ||
    report.videoTracks.length !== report.videoTrackCount ||
    !Array.isArray(report.audioTracks) ||
    report.audioTracks.length !== report.audioTrackCount
  )
    throw new Error('The decoded MP4 verification report is invalid.');
  return report;
}

export function checkedExistingMovVerification(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object')
    throw new Error('The decoded ProRes MOV verification report is missing.');
  const report = value as Record<string, unknown>;
  const videoTracks = report.videoTracks;
  const audioTracks = report.audioTracks;
  const video = Array.isArray(videoTracks) ? videoTracks[0] : undefined;
  const audioTrackCount = report.audioTrackCount;
  const hasAudio = audioTrackCount === 1;
  const audio = hasAudio && Array.isArray(audioTracks) ? audioTracks[0] : undefined;
  if (
    report.container !== 'mov' ||
    !Number.isSafeInteger(report.durationUs) ||
    (report.durationUs as number) < 1 ||
    report.videoTrackCount !== 1 ||
    !Number.isSafeInteger(report.decodedVideoFrames) ||
    (report.decodedVideoFrames as number) < 1 ||
    !Array.isArray(videoTracks) ||
    videoTracks.length !== 1 ||
    (audioTrackCount !== 0 && audioTrackCount !== 1) ||
    !Number.isSafeInteger(report.decodedAudioFrames) ||
    (hasAudio
      ? (report.decodedAudioFrames as number) < 1 ||
        !Array.isArray(audioTracks) ||
        audioTracks.length !== 1
      : report.decodedAudioFrames !== 0 ||
        !Array.isArray(audioTracks) ||
        audioTracks.length !== 0) ||
    video === null ||
    typeof video !== 'object' ||
    video.codec !== 'prores' ||
    video.codecTag !== 'ap4h' ||
    typeof video.pixelFormat !== 'string' ||
    !ALPHA_PRORES_PIX_FMTS.has(video.pixelFormat) ||
    video.alphaDecoded !== true ||
    video.decodedFrames !== report.decodedVideoFrames ||
    !Number.isSafeInteger(video.width) ||
    (video.width as number) < 1 ||
    !Number.isSafeInteger(video.height) ||
    (video.height as number) < 1 ||
    typeof video.frameRate !== 'number' ||
    !Number.isFinite(video.frameRate) ||
    video.frameRate <= 0 ||
    (hasAudio &&
      (audio === null ||
        typeof audio !== 'object' ||
        audio.codec !== 'pcm_s24le' ||
        audio.sampleRate !== 48000 ||
        audio.channels !== 2 ||
        audio.decodedFrames !== report.decodedAudioFrames))
  )
    throw new Error('The decoded ProRes MOV verification report is invalid.');
  return report;
}

function checkedSampledFrame(
  value: unknown,
  outputBytes: number,
  outputPath: string,
): { readonly width: number; readonly height: number } {
  if (value === null || typeof value !== 'object')
    throw new Error('The sampled frame receipt is missing.');
  const receipt = value as Record<string, unknown>;
  if (
    !Number.isSafeInteger(receipt.width) ||
    !Number.isSafeInteger(receipt.height) ||
    (receipt.width as number) <= 0 ||
    (receipt.height as number) <= 0 ||
    (receipt.width as number) * (receipt.height as number) > 1920 * 1080 ||
    receipt.bytes !== outputBytes ||
    outputBytes <= 0 ||
    outputBytes > 32 * 1024 * 1024 ||
    statSync(outputPath).size !== outputBytes
  )
    throw new Error('The sampled frame receipt is invalid.');
  return { width: receipt.width as number, height: receipt.height as number };
}

/** Run before single-instance locking or reading Desktop's ordinary profile. */
export function startHeadlessRender(requestArgument: string, rendererRoot: string): void {
  const requestPath = resolve(requestArgument);
  if (basename(requestPath) !== 'request.json' || !existsSync(requestPath)) {
    app.exit(2);
    return;
  }
  // Validate the request and the folder work-directory boundary before
  // creating a Chromium profile, media copy, output, or even an error receipt.
  // A rejected request cannot establish a trusted destination for those writes.
  let request: HeadlessRequest;
  let directory = dirname(requestPath);
  try {
    request = readRequest(requestPath);
    if (
      (request.kind === 'render' ||
        request.kind === 'sample-frame' ||
        request.kind === 'storyboard-pdf') &&
      request.folder !== undefined
    ) {
      const root = realpathSync(request.folder.root);
      directory = realpathSync(directory);
      const relation = relative(root, directory);
      if (
        relation === '' ||
        (!isAbsolute(relation) && relation !== '..' && !relation.startsWith('..' + sep))
      )
        throw new Error('Choose a renderer work directory outside the source project folder.');
    }
    // Folder renders receive a fresh CLI-owned stage, never reuse an
    // existing browser directory in a directly supplied render request.
    const chromiumProfile = join(directory, 'browser');
    mkdirSync(chromiumProfile, {
      recursive: request.kind !== 'render' || request.folder === undefined,
    });
  } catch {
    console.error('Invalid offscreen request or work directory; no render receipt was created.');
    app.exit(2);
    return;
  }
  const chromiumProfile = join(directory, 'browser');
  app.setPath('userData', chromiumProfile);
  app.setPath('sessionData', chromiumProfile);
  if (request.kind === 'storyboard-pdf') {
    // The hidden print window closes before receipt settlement, so this worker owns app exit.
    app.on('window-all-closed', () => undefined);
  }
  app.commandLine.appendSwitch('disable-background-networking');

  let outputPath = join(
    directory,
    request.kind === 'render' && request.preset === 'audio-bus' ? 'audio-bus.f32' : 'encoded.mp4',
  );
  const outputWriter = new HeadlessChunkFileWriter();
  const audioWriter = new HeadlessChunkFileWriter();
  const receiptPath = join(directory, 'result.json');
  let head: ReturnType<typeof readSavedProjectHead>;
  let renderFolder: ProjectFolderHandle | undefined;
  let folderOpening: Promise<void> | undefined;
  let folderCleanupFailed = false;
  const assetResponses = new Map<
    string,
    Promise<{ bytes: Uint8Array<ArrayBuffer>; mimeType: string } | undefined>
  >();
  let completed = false;
  let parentSocket: Socket | undefined;
  let nativeController: AbortController | undefined;
  let nativeTask: Promise<unknown> | undefined;
  let nativeReady = false;
  let nativeMissing = false;
  let nativeCleanupUnconfirmed = false;
  let nativeProresVerification: Record<string, unknown> | undefined;
  let nativePngSequencePlan: NativePngSequencePlan | undefined;
  let nativePngSequenceReady = false;
  const settle = async (data: object, code: number) => {
    if (completed) return;
    completed = true;
    nativeController?.abort();
    const cleanupError = await nativeTask?.then(
      () => undefined,
      (error: unknown) => error,
    );
    const nativeCleanupError =
      cleanupError instanceof Error &&
      (cleanupError.message === NATIVE_AAC_CLEANUP_UNCONFIRMED ||
        cleanupError.message === PRORES_CLEANUP_UNCONFIRMED);
    const stoppedWithUnexpectedError =
      'code' in data &&
      data.code === 'renderer_stopped' &&
      cleanupError !== undefined &&
      !(
        cleanupError instanceof Error &&
        (cleanupError.message === 'The native AAC export was stopped.' ||
          cleanupError.message === 'The native ProRes export was stopped.')
      );
    if (folderOpening !== undefined) await folderOpening.catch(() => undefined);
    await Promise.allSettled(assetResponses.values());
    const chunkCloseResults = await Promise.allSettled([outputWriter.close(), audioWriter.close()]);
    if (chunkCloseResults.some((result) => result.status === 'rejected')) {
      folderCleanupFailed = true;
    }
    try {
      await renderFolder?.close();
    } catch {
      folderCleanupFailed = true;
    }
    if (
      folderCleanupFailed ||
      nativeCleanupUnconfirmed ||
      nativeCleanupError ||
      stoppedWithUnexpectedError
    ) {
      data = { version: 1, kind: 'error', code: 'renderer_cleanup_unconfirmed' };
      code = 1;
    } else if (process.platform === 'linux' || process.platform === 'win32') {
      data = { ...data, localProcessesStopped: true };
    }
    let receiptWritten = true;
    try {
      await writeFile(receiptPath, JSON.stringify(data), { flag: 'wx' });
    } catch {
      receiptWritten = false;
      console.error('The offscreen renderer could not write its result receipt.');
    }
    parentSocket?.destroy();
    app.exit(receiptWritten ? code : 1);
  };
  const fail = (message: string, code = 'renderer_failed') =>
    settle({ version: 1, kind: 'error', code, message }, 1);
  const stop = () => {
    void fail('The offscreen renderer was stopped.', 'renderer_stopped');
  };
  if (process.platform === 'linux') {
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }
  if (process.argv.includes('--joy-media-parent-pipe')) {
    process.stdin.once('end', stop);
    process.stdin.resume();
  }

  const parentReady = process.argv.includes('--joy-media-parent-socket')
    ? Promise.resolve()
        .then(() => {
          if (process.platform !== 'win32') throw new Error('Invalid renderer parent transport.');
          return connectWindowsRenderLifeline(directory, readBoundedPrivateBytes, stop);
        })
        .then((socket) => {
          parentSocket = socket;
        })
    : Promise.resolve();

  void parentReady
    .then(() => app.whenReady())
    .then(async () => {
      let lookAudioInput: Uint8Array<ArrayBuffer> | undefined;
      if (completed) return;
      if (
        (request.kind === 'render' ||
          request.kind === 'sample-frame' ||
          request.kind === 'storyboard-pdf') &&
        request.folder !== undefined
      ) {
        const scope = request.folder;
        folderOpening = (async () => {
          const opened = await openProjectFolder(
            scope.root,
            request.projectId,
            'read-only',
            undefined,
            scope.binding,
          );
          if (!opened.ok) throw new Error('The saved folder is unavailable: ' + opened.code);
          renderFolder = opened.value;
          const lifecycle = await withProjectFolderOperation(
            renderFolder,
            request.projectId,
            false,
            (db) => readSavedProjectLifecycleFromDatabase(db, request.projectId),
          );
          if (
            !lifecycle.ok ||
            lifecycle.value.kind !== 'found' ||
            lifecycle.value.state !== 'active'
          )
            throw new Error('An active saved folder project was not found.');
          head = lifecycle.value.head;
        })();
        await folderOpening;
        if (completed) return;
      } else if (request.kind === 'render' && request.liveSnapshot !== undefined) {
        const snapshotRaw = JSON.parse(readFileSync(request.liveSnapshot.headPath, 'utf8')) as {
          readonly projectId?: unknown;
          readonly revision?: unknown;
          readonly bundle?: unknown;
        };
        if (
          snapshotRaw.projectId !== request.projectId ||
          snapshotRaw.revision !== request.expectedRevision ||
          !isRecord(snapshotRaw.bundle)
        )
          throw new Error('The live render snapshot does not match the requested revision.');
        head = snapshotRaw as ReturnType<typeof readSavedProjectHead>;
      } else if (
        request.kind === 'render' ||
        request.kind === 'sample-frame' ||
        request.kind === 'storyboard-pdf'
      )
        head = readSavedProjectHead(request.databasePath, request.projectId);
      if (
        request.kind === 'render' ||
        request.kind === 'sample-frame' ||
        request.kind === 'storyboard-pdf'
      ) {
        if (head === undefined) throw new Error('The saved project was not found.');
        if (head.revision !== request.expectedRevision)
          throw new Error('The saved project revision changed.');
        if (request.kind === 'render' && request.preset === 'audio-bus') {
          const bus = head.bundle.visual.audio?.buses.find((item) => item.id === request.busId);
          const track = bus?.track;
          const boundTracks =
            track === undefined
              ? []
              : (head.bundle.timeline.compositions[track.compositionId]?.tracks.filter(
                  (item) => item.id === track.trackId,
                ) ?? []);
          if (
            bus === undefined ||
            bus.id === 'master' ||
            track === undefined ||
            boundTracks.length !== 1
          )
            throw new Error(
              'The selected saved audio bus is not bound to an active project track.',
            );
        }
        if (request.kind === 'sample-frame') {
          const root = head.bundle.timeline.compositions[head.bundle.timeline.rootCompositionId];
          if (root === undefined || request.timeUs >= root.durationUs)
            throw new Error('The requested sample time is outside the saved composition.');
          outputPath = join(directory, 'frame.png');
        }
        if (request.kind === 'storyboard-pdf') {
          if (request.htmlPath !== join(directory, 'storyboard.html'))
            throw new Error('The storyboard HTML is outside its private render directory.');
          const pdf = await printStoryboardHtmlToPdf(
            {
              htmlPath: request.htmlPath,
              htmlBytes: request.htmlBytes,
              htmlSha256: request.htmlSha256,
            },
            directory,
          );
          let current: ReturnType<typeof readSavedProjectHead>;
          if (request.folder !== undefined && renderFolder !== undefined) {
            const binding = captureProjectFolderBinding(renderFolder);
            const lifecycle = await withProjectFolderOperation(
              renderFolder,
              request.projectId,
              false,
              (db) => readSavedProjectLifecycleFromDatabase(db, request.projectId),
            );
            current =
              binding.ok &&
              sameProjectFolderBinding(request.folder.binding, binding.value) &&
              lifecycle.ok &&
              lifecycle.value.kind === 'found' &&
              lifecycle.value.state === 'active'
                ? lifecycle.value.head
                : undefined;
          } else current = readSavedProjectHead(request.databasePath, request.projectId);
          assertHeadlessRenderOwner(request.projectId, request.expectedRevision, current);
          await writeFile(join(directory, 'storyboard.pdf'), pdf, { flag: 'wx' });
          await settle(
            {
              version: 1,
              kind: 'storyboard-pdf',
              projectId: request.projectId,
              revision: request.expectedRevision,
              bytes: pdf.byteLength,
              sha256: createHash('sha256').update(pdf).digest('hex'),
            },
            0,
          );
          return;
        }
      } else if (request.kind === 'decode-look-audio') {
        head = undefined;
        if (
          dirname(request.inputPath) !== directory ||
          basename(request.inputPath) !== 'input.audio' ||
          realpathSync(request.inputPath) !== request.inputPath
        )
          throw new Error('The staged Look audio is outside its private decode directory.');
        const data = readBoundedPrivateBytes(
          request.inputPath,
          MAX_MEDIA_BYTES,
          request.bytes,
          request.sha256,
        );
        lookAudioInput = new Uint8Array(data);
        outputPath = join(directory, 'decoded.pcm');
      } else {
        head = undefined;
        const isMovVerification =
          request.kind === 'verify-export' && extname(request.inputPath).toLowerCase() === '.mov';
        if (
          request.kind === 'verify-export' &&
          !isMovVerification &&
          extname(request.inputPath).toLowerCase() !== '.mp4'
        )
          throw new Error('The staged verification input must be an MP4 or MOV file.');
        if (
          request.kind === 'verify-export' &&
          (dirname(request.inputPath) !== directory ||
            basename(request.inputPath) !== (isMovVerification ? 'input.mov' : 'input.mp4'))
        )
          throw new Error(
            'The staged verification input is outside its private verification directory.',
          );
        if (
          request.kind === 'probe-video' &&
          (dirname(request.inputPath) !== directory || basename(request.inputPath) !== 'input.mp4')
        )
          throw new Error('The staged video is outside its private import directory.');
        const inputStats = statSync(request.inputPath, { throwIfNoEntry: false });
        const canonicalInput = realpathSync(request.inputPath);
        if (
          inputStats === undefined ||
          !inputStats.isFile() ||
          inputStats.size < 8 ||
          (request.kind === 'probe-video' && inputStats.size > MAX_MEDIA_BYTES) ||
          canonicalInput !== request.inputPath
        )
          throw new Error('The MP4 input is unavailable or changed.');
        const signature = Buffer.alloc(8);
        const descriptor = openSync(request.inputPath, 'r');
        try {
          if (readSync(descriptor, signature, 0, signature.length, 0) !== signature.length)
            throw new Error('The MP4 input signature is truncated.');
        } finally {
          closeSync(descriptor);
        }
        if (signature.toString('ascii', 4) !== 'ftyp')
          throw new Error('The input does not have an MP4 or MOV ftyp signature.');
        if (isMovVerification) {
          nativeController = new AbortController();
          const verifyTask = verifyNativeProres(request.inputPath, nativeController.signal);
          nativeTask = verifyTask;
          try {
            const verification = await verifyTask;
            if (completed) return;
            const report = checkedExistingMovVerification(verification.report);
            void settle({ version: 1, kind: 'verified-export', verification: report }, 0);
          } catch (error) {
            if (!completed)
              void fail(
                publicMessage(error instanceof Error ? error : new Error(String(error))),
                'decode_failed',
              );
          } finally {
            nativeTask = undefined;
            nativeController = undefined;
          }
          return;
        }
      }
      const sandbox = session.fromPartition('joy-headless-render');
      sandbox.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      sandbox.setPermissionCheckHandler(() => false);
      sandbox.webRequest.onBeforeRequest((details, callback) => {
        const allowed =
          details.url.startsWith(PACKAGED_RENDERER_ORIGIN + '/') || details.url.startsWith('blob:');
        callback({ cancel: !allowed });
      });

      let totalMediaBytes = 0;
      async function loadAsset(id: string) {
        if (
          request.kind === 'verify-export' ||
          request.kind === 'probe-video' ||
          request.kind === 'decode-look-audio' ||
          !ID.test(id) ||
          head === undefined ||
          !Object.hasOwn(head.bundle.visual.assets, id)
        )
          return undefined;
        const expected = head.bundle.visual.assets[id];
        if (expected === undefined) return undefined;
        let contents: Buffer;
        if (renderFolder !== undefined) {
          if (
            typeof expected.sha256 !== 'string' ||
            !/^[a-f0-9]{64}$/u.test(expected.sha256) ||
            typeof expected.bytes !== 'number' ||
            !Number.isSafeInteger(expected.bytes) ||
            expected.bytes < 1
          )
            return undefined;
          // Reserve the byte budget before any asynchronous materialization.
          if (totalMediaBytes + expected.bytes > MAX_MEDIA_BYTES)
            throw new Error('The offscreen media limit was exceeded.');
          totalMediaBytes += expected.bytes;
          const owned = await materializeProjectFolderAsset(
            renderFolder,
            {
              id,
              kind: expected.kind,
              sha256: expected.sha256,
              bytes: expected.bytes,
            },
            directory,
          );
          if (!owned.ok) return undefined;
          let readError: unknown;
          let hasReadError = false;
          let disposeFailed = false;
          try {
            contents = readBoundedPrivateBytes(
              owned.value.path,
              MAX_MEDIA_BYTES,
              expected.bytes,
              expected.sha256,
            );
          } catch (error) {
            hasReadError = true;
            readError = error;
          } finally {
            try {
              await owned.value.dispose();
            } catch {
              folderCleanupFailed = true;
              disposeFailed = true;
            }
          }
          if (disposeFailed)
            throw new Error('The verified folder media copy could not be disposed.');
          if (hasReadError) throw readError;
          contents = contents!;
        } else if (request.kind === 'render' && request.liveSnapshot !== undefined) {
          if (
            typeof expected.sha256 !== 'string' ||
            !/^[a-f0-9]{64}$/u.test(expected.sha256) ||
            typeof expected.bytes !== 'number' ||
            !Number.isSafeInteger(expected.bytes) ||
            expected.bytes < 1
          )
            return undefined;
          if (totalMediaBytes + expected.bytes > MAX_MEDIA_BYTES)
            throw new Error('The offscreen media limit was exceeded.');
          totalMediaBytes += expected.bytes;
          const stagedFile = join(request.liveSnapshot.assetsDir, `${expected.sha256}.bin`);
          if (!existsSync(stagedFile)) return undefined;
          const st = lstatSync(stagedFile);
          if (st.isSymbolicLink() || !st.isFile() || st.size !== expected.bytes) return undefined;
          contents = await readFile(stagedFile);
          if (
            contents.byteLength !== expected.bytes ||
            createHash('sha256').update(contents).digest('hex') !== expected.sha256
          )
            return undefined;
        } else {
          const asset = resolveNativeProjectOriginal(request.databasePath, expected);
          if (asset.status !== 'ready') return undefined;
          totalMediaBytes += asset.bytes;
          if (totalMediaBytes > MAX_MEDIA_BYTES)
            throw new Error('The offscreen media limit was exceeded.');
          contents = await readFile(asset.path);
          if (
            contents.byteLength !== asset.bytes ||
            createHash('sha256').update(contents).digest('hex') !== asset.sha256
          )
            return undefined;
        }
        const mime = expected.descriptor?.mimeType;
        return {
          bytes: new Uint8Array(contents),
          mimeType:
            mime !== undefined && /^[a-z]+\/[a-z0-9.+-]+$/i.test(mime)
              ? mime
              : 'application/octet-stream',
        };
      }
      sandbox.protocol.handle(PACKAGED_RENDERER_SCHEME, async (input) => {
        const url = new URL(input.url);
        if (completed || input.method !== 'GET' || url.hostname !== 'renderer' || url.search !== '')
          return new Response(null, { status: 403 });
        if (url.pathname === '/headless-look-audio' && request.kind === 'decode-look-audio')
          return lookAudioInput === undefined
            ? new Response(null, { status: 404 })
            : new Response(lookAudioInput, {
                headers: { 'content-type': 'application/octet-stream' },
              });
        if (
          url.pathname === '/headless-native-final.mp4' &&
          request.kind === 'render' &&
          nativeReady
        )
          return localMediaResponse(
            outputPath,
            'video/mp4',
            input.method,
            input.headers.get('range'),
          );
        if (url.pathname.startsWith(ASSET_PREFIX)) {
          const id = decodeURIComponent(url.pathname.slice(ASSET_PREFIX.length));
          let asset = assetResponses.get(id);
          if (asset === undefined) {
            asset = loadAsset(id).catch(() => undefined);
            assetResponses.set(id, asset);
          }
          const result = await asset;
          return result === undefined
            ? new Response(null, { status: 404 })
            : new Response(result.bytes, { headers: { 'content-type': result.mimeType } });
        }
        if (
          url.pathname === '/headless-input.mp4' &&
          (request.kind === 'verify-export' || request.kind === 'probe-video')
        )
          return localMediaResponse(
            request.inputPath,
            'video/mp4',
            input.method,
            input.headers.get('range'),
          );
        if (
          url.pathname !== '/headless-render.html' &&
          !/^\/assets\/[A-Za-z0-9._-]+$/.test(url.pathname)
        )
          return new Response(null, { status: 404 });
        return net.fetch(pathToFileURL(join(rendererRoot, url.pathname.slice(1))).href);
      });

      const window = new BrowserWindow({
        show: false,
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          backgroundThrottling: false,
          preload: join(import.meta.dirname, '..', 'preload', 'headless-render.cjs'),
          session: sandbox,
        },
      });
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      window.webContents.on('will-navigate', (event) => event.preventDefault());
      window.webContents.on('render-process-gone', () => {
        void fail('The offscreen renderer stopped.');
      });
      window.on('closed', () => {
        void fail('The offscreen renderer closed.');
      });
      const trusted = (event: Electron.IpcMainInvokeEvent) => {
        if (
          completed ||
          event.sender !== window.webContents ||
          event.senderFrame?.url !== RENDER_PAGE ||
          event.senderFrame.parent !== null
        )
          throw new Error('The render request is no longer active.');
      };

      let outputBytes = 0;
      let appending = false;
      let renderFinishing = false;
      let hash = createHash('sha256');
      let nativeAudioBytes = 0;
      let nativeInfo: { frames: number; sampleRate: number; bitrate: number } | undefined;
      let proresPlan: ProresPlan | undefined;
      let nextProresSpaceCheck = 0;
      const checkProresSpace = (additional: number) => {
        if (proresPlan === undefined) return;
        const total = outputBytes + nativeAudioBytes + additional;
        if (total >= nextProresSpaceCheck) {
          assertProresDiskHeadroom(directory, additional);
          nextProresSpaceCheck = total + 32 * 1024 * 1024;
        }
      };
      let audioAppending = false;
      let nativeFinishing = false;
      ipcMain.handle('joy.headless-render.request', (event) => {
        trusted(event);
        if (request.kind === 'decode-look-audio')
          return {
            kind: 'decode-look-audio',
            inputUrl: '/headless-look-audio',
            sourceInUs: request.sourceInUs,
            durationUs: request.durationUs,
          };
        if (request.kind === 'verify-export')
          return { kind: 'verify-export', inputUrl: '/headless-input.mp4' };
        if (request.kind === 'probe-video')
          return { kind: 'probe-video', inputUrl: '/headless-input.mp4' };
        if (head === undefined) throw new Error('The saved project is unavailable.');
        if (request.kind === 'sample-frame')
          return { kind: 'sample-frame', bundle: head.bundle, timeUs: request.timeUs };
        return {
          kind: 'render',
          bundle: head.bundle,
          preset: request.preset,
          ...(request.range === undefined ? {} : { range: request.range }),
          ...(request.videoBitrate === undefined ? {} : { videoBitrate: request.videoBitrate }),
          ...(request.crf === undefined ? {} : { crf: request.crf }),
          ...(request.width === undefined ? {} : { width: request.width }),
          ...(request.height === undefined ? {} : { height: request.height }),
          ...(request.fps === undefined ? {} : { fps: request.fps }),
          ...(request.durationMode === undefined ? {} : { durationMode: request.durationMode }),
          ...(request.preset === 'audio-bus' && request.busId !== undefined
            ? { busId: request.busId }
            : {}),
          ...(request.preset === 'audio-bus' ||
          renderFolder !== undefined ||
          request.liveSnapshot !== undefined
            ? { ownerRevision: head.revision }
            : {}),
          ...(renderFolder === undefined && request.liveSnapshot === undefined
            ? {}
            : { verifiedFolderMedia: true }),
          nativeAac: process.platform === 'linux' && request.preset !== 'audio-bus',
        };
      });
      ipcMain.handle('joy.headless-render.append', async (event, bytes: ArrayBuffer) => {
        trusted(event);
        if (
          !(bytes instanceof ArrayBuffer) ||
          bytes.byteLength === 0 ||
          bytes.byteLength > MAX_CHUNK_BYTES ||
          outputBytes + bytes.byteLength >
            (proresPlan === undefined ? MAX_OUTPUT_BYTES : PRORES_FILE_LIMIT_BYTES) ||
          renderFinishing ||
          appending ||
          nativeFinishing ||
          nativeReady ||
          nativePngSequenceReady
        )
          throw new Error(
            proresPlan !== undefined &&
              bytes instanceof ArrayBuffer &&
              outputBytes + bytes.byteLength > PRORES_FILE_LIMIT_BYTES
              ? 'The ProRes PNG staging stream exceeded its 32 GiB limit.'
              : 'The offscreen renderer returned an invalid output chunk.',
          );
        checkProresSpace(bytes.byteLength);
        appending = true;
        try {
          const buffer = Buffer.from(bytes);
          await outputWriter.append(outputPath, buffer, {
            maxTotalBytes: proresPlan === undefined ? MAX_OUTPUT_BYTES : PRORES_FILE_LIMIT_BYTES,
            maxChunkBytes: MAX_CHUNK_BYTES,
            maxTotalBytesMessage:
              proresPlan !== undefined
                ? 'The ProRes PNG staging stream exceeded its 32 GiB limit.'
                : 'The offscreen renderer returned an invalid output chunk.',
            invalidChunkMessage: 'The offscreen renderer returned an invalid output chunk.',
            ...(proresPlan !== undefined
              ? { enospcMessage: 'The ProRes staging volume ran out of disk space.' }
              : {}),
          });
          hash.update(buffer);
          outputBytes += buffer.byteLength;
        } finally {
          appending = false;
        }
      });
      ipcMain.handle('joy.headless-render.native-aac.begin', (event, value: unknown) => {
        trusted(event);
        if (
          process.platform !== 'linux' ||
          request.kind !== 'render' ||
          nativeInfo ||
          outputBytes !== 0 ||
          appending ||
          !isRecord(value) ||
          value.sampleRate !== 48000 ||
          value.bitrate !== 128000 ||
          !Number.isSafeInteger(value.frames) ||
          (value.frames as number) < 1 ||
          (value.frames as number) > 600 * 48000
        )
          throw new Error('Invalid native AAC request.');
        nativeInfo = { sampleRate: 48000, bitrate: 128000, frames: value.frames as number };
        outputPath = join(directory, 'video-only.mp4');
      });
      ipcMain.handle('joy.headless-render.native-prores.begin', (event, value: unknown) => {
        trusted(event);
        if (
          request.kind !== 'render' ||
          request.preset !== 'prores' ||
          head === undefined ||
          nativeInfo ||
          outputBytes !== 0 ||
          appending ||
          !isRecord(value) ||
          !isRecord(value.rate)
        )
          throw new Error('Invalid native ProRes request.');
        const root = head.bundle.visual.compositions[head.bundle.visual.rootCompositionId];
        const rate =
          head.bundle.timeline.compositions[head.bundle.timeline.rootCompositionId]?.frameRate;
        if (
          root === undefined ||
          rate === undefined ||
          value.width !== root.width ||
          value.height !== root.height ||
          value.rate.num !== rate.num ||
          value.rate.den !== rate.den ||
          !Number.isSafeInteger(value.frameCount) ||
          (value.frameCount as number) < 1 ||
          (value.frameCount as number) > 72_000 ||
          !Number.isSafeInteger(value.frames) ||
          (value.frames as number) < 1 ||
          (value.frames as number) > 600 * 48000 ||
          !Number.isSafeInteger(value.durationUs) ||
          (value.durationUs as number) < 1 ||
          (value.durationUs as number) > 600_000_000
        )
          throw new Error('Invalid native ProRes render plan.');
        proresPlan = {
          width: root.width,
          height: root.height,
          frameCount: value.frameCount as number,
          rate,
          durationUs: value.durationUs as number,
          audioFrames: value.frames as number,
        };
        assertProresDiskHeadroom(directory, (value.frames as number) * 8);
        nativeInfo = { sampleRate: 48000, bitrate: 128000, frames: value.frames as number };
        outputPath = join(directory, 'frames.pngstream');
      });
      ipcMain.handle('joy.headless-render.native-png-sequence.begin', (event, value: unknown) => {
        trusted(event);
        if (
          request.kind !== 'render' ||
          request.preset !== 'png-sequence' ||
          request.range === undefined ||
          head === undefined ||
          nativePngSequencePlan !== undefined ||
          outputBytes !== 0 ||
          appending ||
          !isRecord(value) ||
          !isRecord(value.rate)
        )
          throw new Error('Invalid native PNG sequence request.');
        const root = head.bundle.visual.compositions[head.bundle.visual.rootCompositionId];
        const rate =
          head.bundle.timeline.compositions[head.bundle.timeline.rootCompositionId]?.frameRate;
        const normalizedRate =
          rate === undefined ? undefined : normalizeRational(rational(rate.num, rate.den));
        const requestedRate =
          Number.isSafeInteger(value.rate.num) &&
          (value.rate.num as number) > 0 &&
          Number.isSafeInteger(value.rate.den) &&
          (value.rate.den as number) > 0
            ? normalizeRational(rational(value.rate.num as number, value.rate.den as number))
            : undefined;
        if (
          root === undefined ||
          normalizedRate === undefined ||
          requestedRate === undefined ||
          value.width !== root.width ||
          value.height !== root.height ||
          root.width * root.height > MAX_PNG_SEQUENCE_PIXELS ||
          requestedRate.num !== normalizedRate.num ||
          requestedRate.den !== normalizedRate.den ||
          !Number.isSafeInteger(value.frameCount) ||
          (value.frameCount as number) < 1 ||
          (value.frameCount as number) > MAX_PNG_SEQUENCE_FRAMES ||
          !Number.isSafeInteger(value.durationUs) ||
          (value.durationUs as number) < 1 ||
          (value.durationUs as number) > MAX_PNG_SEQUENCE_DURATION_US
        )
          throw new Error(
            'The native PNG sequence plan exceeds its frame, duration, or canvas limits.',
          );
        if (
          Math.abs(
            (value.durationUs as number) -
              Math.round(
                ((value.frameCount as number) * requestedRate.den * 1_000_000) / requestedRate.num,
              ),
          ) > 1
        )
          throw new Error('The native PNG sequence duration differs from its frame cadence.');
        nativePngSequencePlan = {
          width: root.width,
          height: root.height,
          frameCount: value.frameCount as number,
          rate: requestedRate,
          durationUs: value.durationUs as number,
        };
        outputPath = join(directory, 'frames.pngstream');
      });
      ipcMain.handle('joy.headless-render.native-png-sequence.finish', async (event) => {
        trusted(event);
        if (
          request.kind !== 'render' ||
          request.preset !== 'png-sequence' ||
          nativePngSequencePlan === undefined ||
          nativePngSequenceReady ||
          appending ||
          outputBytes < 1
        )
          throw new Error('The native PNG sequence is incomplete.');
        await outputWriter.close();
        trusted(event);
        nativePngSequenceReady = true;
        return {
          container: 'png-sequence',
          width: nativePngSequencePlan.width,
          height: nativePngSequencePlan.height,
          frameCount: nativePngSequencePlan.frameCount,
          frameRateNumerator: nativePngSequencePlan.rate.num,
          frameRateDenominator: nativePngSequencePlan.rate.den,
          durationUs: nativePngSequencePlan.durationUs,
          range: request.range,
        };
      });
      ipcMain.handle('joy.headless-render.native-aac.append', async (event, bytes: ArrayBuffer) => {
        trusted(event);
        if (
          !nativeInfo ||
          nativeReady ||
          nativeFinishing ||
          nativeTask ||
          audioAppending ||
          !(bytes instanceof ArrayBuffer) ||
          bytes.byteLength === 0 ||
          bytes.byteLength > MAX_CHUNK_BYTES ||
          bytes.byteLength % 8 !== 0 ||
          nativeAudioBytes + bytes.byteLength > nativeInfo.frames * 8
        )
          throw new Error('Invalid native AAC audio chunk.');
        checkProresSpace(bytes.byteLength);
        audioAppending = true;
        try {
          await audioWriter.append(join(directory, 'audio.f32'), Buffer.from(bytes), {
            maxTotalBytes: nativeInfo.frames * 8,
            maxChunkBytes: MAX_CHUNK_BYTES,
            invalidChunkMessage: 'Invalid native AAC audio chunk.',
            ...(proresPlan !== undefined
              ? { enospcMessage: 'The ProRes staging volume ran out of disk space.' }
              : {}),
          });
          nativeAudioBytes += bytes.byteLength;
        } finally {
          audioAppending = false;
        }
      });
      ipcMain.handle('joy.headless-render.native-aac.finish', async (event) => {
        trusted(event);
        if (
          !nativeInfo ||
          nativeReady ||
          nativeFinishing ||
          nativeTask ||
          appending ||
          audioAppending ||
          outputBytes === 0 ||
          nativeAudioBytes !== nativeInfo.frames * 8
        )
          throw new Error('Native AAC inputs are incomplete.');
        nativeFinishing = true;
        await Promise.all([outputWriter.close(), audioWriter.close()]);
        if (completed) throw new Error('The render request is no longer active.');
        const video = outputPath;
        const final = join(directory, 'encoded.mp4');
        nativeController = new AbortController();
        nativeTask =
          proresPlan === undefined
            ? muxNativeAac(
                video,
                join(directory, 'audio.f32'),
                final,
                nativeInfo.sampleRate,
                nativeInfo.bitrate,
                nativeController.signal,
              )
            : encodeNativeProres(
                video,
                join(directory, 'audio.f32'),
                final,
                proresPlan,
                nativeController.signal,
              ).then((verification) => {
                nativeProresVerification = verification;
              });
        try {
          await nativeTask;
        } catch (error) {
          nativeMissing = error instanceof Error && error.message === NATIVE_AAC_UNAVAILABLE;
          nativeCleanupUnconfirmed =
            error instanceof Error &&
            (error.message === NATIVE_AAC_CLEANUP_UNCONFIRMED ||
              error.message === PRORES_CLEANUP_UNCONFIRMED);
          throw error;
        } finally {
          nativeTask = undefined;
          nativeController = undefined;
        }
        if (completed) throw new Error('The render request is no longer active.');
        const file = await open(final, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const info = await file.stat();
          const maxOutputBytes =
            proresPlan === undefined ? MAX_OUTPUT_BYTES : PRORES_FILE_LIMIT_BYTES;
          if (!info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > maxOutputBytes)
            throw new Error(
              proresPlan === undefined
                ? 'The native AAC output is invalid.'
                : 'The ProRes output is invalid or exceeded its 32 GiB limit.',
            );
          hash = createHash('sha256');
          let bytes = 0;
          for await (const chunk of file.createReadStream({ autoClose: false })) {
            const data = chunk as Buffer;
            bytes += data.length;
            if (bytes > maxOutputBytes)
              throw new Error(
                proresPlan === undefined
                  ? 'The native AAC output is too large.'
                  : 'The ProRes output exceeded its 32 GiB limit.',
              );
            hash.update(data);
          }
          const after = await file.stat();
          if (
            bytes !== info.size ||
            after.size !== info.size ||
            after.mtimeMs !== info.mtimeMs ||
            after.ctimeMs !== info.ctimeMs ||
            after.ino !== info.ino ||
            after.dev !== info.dev
          )
            throw new Error('The native AAC output changed.');
          outputBytes = bytes;
        } finally {
          await file.close();
        }
        outputPath = final;
        nativeReady = true;
        return nativeProresVerification;
      });
      ipcMain.handle('joy.headless-render.finish', async (event, verification: unknown) => {
        trusted(event);
        if (request.kind === 'decode-look-audio') {
          if (
            !isRecord(verification) ||
            verification.format !== 'f32le-planar' ||
            !Number.isSafeInteger(verification.firstSample) ||
            (verification.firstSample as number) < 0 ||
            !Number.isSafeInteger(verification.frames) ||
            (verification.frames as number) < 1 ||
            !Number.isSafeInteger(verification.sampleRate) ||
            (verification.sampleRate as number) < 8000 ||
            (verification.sampleRate as number) > 192000 ||
            (verification.channels !== 1 && verification.channels !== 2) ||
            verification.firstSample !==
              Math.floor((request.sourceInUs / 1_000_000) * (verification.sampleRate as number)) ||
            (verification.frames as number) >
              Math.ceil(
                ((request.sourceInUs + request.durationUs) / 1_000_000) *
                  (verification.sampleRate as number),
              ) -
                (verification.firstSample as number) ||
            verification.bytes !== outputBytes ||
            outputBytes !== (verification.frames as number) * verification.channels * 4 ||
            outputBytes === 0 ||
            appending
          )
            throw new Error('The Look audio PCM receipt is invalid.');
          await outputWriter.close();
          void settle(
            {
              version: 1,
              kind: 'decoded-look-audio',
              format: 'f32le-planar',
              frames: verification.frames,
              firstSample: verification.firstSample,
              sampleRate: verification.sampleRate,
              channels: verification.channels,
              bytes: outputBytes,
              sha256: hash.digest('hex'),
            },
            0,
          );
          return;
        }
        if (request.kind === 'probe-video') {
          const report = checkedImportedVideo(verification);
          void settle({ version: 1, kind: 'probed-video', descriptor: report }, 0);
          return;
        }
        if (request.kind === 'verify-export') {
          const report = checkedExistingVerification(verification);
          void settle({ version: 1, kind: 'verified-export', verification: report }, 0);
          return;
        }
        if (request.kind === 'sample-frame') {
          await outputWriter.close();
          trusted(event);
          const frame = checkedSampledFrame(verification, outputBytes, outputPath);
          if (head === undefined) throw new Error('The saved project disappeared during capture.');
          const root = head.bundle.visual.compositions[head.bundle.visual.rootCompositionId];
          if (root === undefined || root.width !== frame.width || root.height !== frame.height)
            throw new Error('The sampled dimensions do not match the saved composition.');
          const signature = Buffer.alloc(24);
          const descriptor = openSync(outputPath, 'r');
          try {
            if (readSync(descriptor, signature, 0, signature.length, 0) !== signature.length)
              throw new Error('The sampled PNG is truncated.');
          } finally {
            closeSync(descriptor);
          }
          const outputHash = hash.digest('hex');
          if (
            signature.toString('hex', 0, 8) !== '89504e470d0a1a0a' ||
            signature.toString('ascii', 12, 16) !== 'IHDR' ||
            signature.readUInt32BE(16) !== frame.width ||
            signature.readUInt32BE(20) !== frame.height ||
            !isRecord(verification) ||
            verification.bytes !== outputBytes ||
            typeof verification.sha256 !== 'string' ||
            !/^[a-f0-9]{64}$/u.test(verification.sha256) ||
            verification.sha256 !== outputHash
          )
            throw new Error('The sampled output is not a matching PNG frame.');
          void settle(
            {
              version: 1,
              kind: 'sampled-frame',
              projectId: request.projectId,
              revision: head.revision,
              timeUs: request.timeUs,
              bytes: outputBytes,
              sha256: outputHash,
              width: frame.width,
              height: frame.height,
            },
            0,
          );
          return;
        }
        if (request.kind === 'render' && request.preset === 'audio-bus') {
          if (outputBytes === 0 || appending || audioAppending || renderFinishing || nativeInfo)
            throw new Error('The saved audio bus PCM stream is incomplete.');
          if (head === undefined || request.range === undefined || request.busId === undefined)
            throw new Error('The saved audio bus render request disappeared.');
          const masterPresent =
            head.bundle.visual.audio?.buses.some((bus) => bus.id === 'master') === true;
          const result = checkedAudioBusPcmVerification(
            verification,
            request,
            outputBytes,
            masterPresent,
          );
          const outputHash = hash.digest('hex');
          renderFinishing = true;
          await Promise.all([outputWriter.close(), audioWriter.close()]);
          let current: ReturnType<typeof readSavedProjectHead>;
          if (renderFolder !== undefined) {
            const lifecycle = await withProjectFolderOperation(
              renderFolder,
              request.projectId,
              false,
              (db) => readSavedProjectLifecycleFromDatabase(db, request.projectId),
            );
            current =
              lifecycle.ok && lifecycle.value.kind === 'found' && lifecycle.value.state === 'active'
                ? lifecycle.value.head
                : undefined;
          } else {
            current = readSavedProjectHead(request.databasePath, request.projectId);
          }
          trusted(event);
          assertHeadlessRenderOwner(request.projectId, head.revision, current);
          void settle(
            {
              version: 1,
              kind: 'audio-bus-pcm',
              projectId: request.projectId,
              revision: head.revision,
              busId: request.busId,
              range: request.range,
              sampleRate: result.sampleRate,
              channels: result.channels,
              frames: result.frames,
              durationUs: result.durationUs,
              bytes: outputBytes,
              sha256: outputHash,
              verification: result,
            },
            0,
          );
          return;
        }
        if (
          outputBytes === 0 ||
          appending ||
          audioAppending ||
          renderFinishing ||
          (nativeInfo && !nativeReady) ||
          (request.preset === 'png-sequence' &&
            (nativePngSequencePlan === undefined || !nativePngSequenceReady))
        )
          throw new Error('The encoded artifact is incomplete.');
        if (head === undefined) throw new Error('The saved project disappeared during encoding.');
        if (request.preset === 'prores' && nativeProresVerification === undefined)
          throw new Error('The verified ProRes output is missing.');
        const result =
          request.preset === 'prores' && nativeProresVerification !== undefined
            ? nativeProresVerification
            : request.preset === 'png-sequence' && nativePngSequencePlan !== undefined
              ? checkedNativePngSequenceVerification(
                  verification,
                  nativePngSequencePlan,
                  request.range,
                )
              : checkedVerification(verification);
        if (
          (request.preset === 'custom' ||
            request.preset === 'prores' ||
            request.preset === 'png-sequence') &&
          request.fps === undefined
        ) {
          const timeline = head.bundle.timeline;
          const rate = timeline.compositions[timeline.rootCompositionId]?.frameRate;
          const resultRate =
            request.preset === 'png-sequence'
              ? (result['frameRateNumerator'] as number) /
                (result['frameRateDenominator'] as number)
              : (result['frameRate'] as number);
          if (
            rate === undefined ||
            !Number.isSafeInteger(rate.num) ||
            rate.num <= 0 ||
            !Number.isSafeInteger(rate.den) ||
            rate.den <= 0 ||
            Math.abs(resultRate - rate.num / rate.den) > 1e-9
          )
            throw new Error('The decoded export frame rate differs from the saved composition.');
        }
        renderFinishing = true;
        await Promise.all([outputWriter.close(), audioWriter.close()]);
        let current: ReturnType<typeof readSavedProjectHead>;
        if (renderFolder !== undefined) {
          const lifecycle = await withProjectFolderOperation(
            renderFolder,
            request.projectId,
            false,
            (db) => readSavedProjectLifecycleFromDatabase(db, request.projectId),
          );
          current =
            lifecycle.ok && lifecycle.value.kind === 'found' && lifecycle.value.state === 'active'
              ? lifecycle.value.head
              : undefined;
        } else if (request.liveSnapshot !== undefined) {
          current = head;
        } else {
          current = readSavedProjectHead(request.databasePath, request.projectId);
        }
        trusted(event);
        assertHeadlessRenderOwner(request.projectId, head.revision, current);
        void settle(
          {
            version: 1,
            kind: request.preset === 'png-sequence' ? 'png-sequence' : 'encoded',
            projectId: request.projectId,
            revision: head.revision,
            preset: request.preset,
            bytes: outputBytes,
            sha256: hash.digest('hex'),
            verification: result,
          },
          0,
        );
      });
      ipcMain.handle('joy.headless-render.fail', (event, message: unknown) => {
        trusted(event);
        const missingNativeEncoder =
          process.platform === 'linux' && request.kind === 'render' && nativeMissing;
        void fail(
          nativeCleanupUnconfirmed
            ? 'The renderer did not confirm that its local processes stopped.'
            : missingNativeEncoder
              ? NATIVE_AAC_UNAVAILABLE
              : typeof message === 'string'
                ? publicMessage(new Error(message))
                : 'The offscreen renderer failed.',
          nativeCleanupUnconfirmed
            ? 'renderer_cleanup_unconfirmed'
            : missingNativeEncoder
              ? 'native_aac_unavailable'
              : request.kind === 'verify-export'
                ? 'decode_failed'
                : request.kind === 'probe-video'
                  ? 'probe_failed'
                  : request.kind === 'sample-frame'
                    ? 'frame_failed'
                    : 'renderer_failed',
        );
      });
      await window.loadURL(RENDER_PAGE);
    })
    .catch((error: unknown) => fail(publicMessage(error)));
}

function checkedImportedVideo(value: unknown): {
  readonly mimeType: 'video/mp4';
  readonly durationUs: number;
  readonly width: number;
  readonly height: number;
} {
  const report = checkedExistingVerification(value);
  const tracks = report.videoTracks as unknown[];
  const video = tracks[0];
  const durationUs = report.durationUs;
  const audioTrackCount = report.audioTrackCount;
  if (
    report.videoTrackCount !== 1 ||
    typeof audioTrackCount !== 'number' ||
    audioTrackCount > 8 ||
    !isRecord(video) ||
    video.codec !== 'h264' ||
    !Number.isSafeInteger(video.width) ||
    !Number.isSafeInteger(video.height) ||
    (video.width as number) <= 0 ||
    (video.height as number) <= 0 ||
    (video.width as number) > 8192 ||
    (video.height as number) > 8192 ||
    (video.width as number) * (video.height as number) > 33_554_432 ||
    typeof durationUs !== 'number' ||
    !Number.isSafeInteger(durationUs) ||
    durationUs <= 0 ||
    durationUs > 600_000_000
  )
    throw new Error('The input must be a bounded, fully decodable H.264 MP4 video.');
  return {
    mimeType: 'video/mp4',
    durationUs,
    width: video.width as number,
    height: video.height as number,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkedNativePngSequenceVerification(
  value: unknown,
  expected: NativePngSequencePlan,
  range: RenderRangeSeconds | undefined,
): Record<string, unknown> {
  if (
    !isRecord(value) ||
    range === undefined ||
    value.container !== 'png-sequence' ||
    value.width !== expected.width ||
    value.height !== expected.height ||
    value.frameCount !== expected.frameCount ||
    value.frameRateNumerator !== expected.rate.num ||
    value.frameRateDenominator !== expected.rate.den ||
    value.durationUs !== expected.durationUs ||
    !isRecord(value.range) ||
    value.range.startSeconds !== range.startSeconds ||
    value.range.endSeconds !== range.endSeconds
  )
    throw new Error('The PNG sequence render plan changed before it completed.');
  return {
    container: 'png-sequence',
    width: expected.width,
    height: expected.height,
    frameCount: expected.frameCount,
    frameRateNumerator: expected.rate.num,
    frameRateDenominator: expected.rate.den,
    durationUs: expected.durationUs,
    range,
  };
}

function checkedAudioBusPcmVerification(
  value: unknown,
  request: RenderRequest,
  outputBytes: number,
  masterPresent: boolean,
): Record<string, unknown> {
  const range = request.range;
  const busId = request.busId;
  if (range === undefined || busId === undefined)
    throw new Error('The saved audio bus render request is incomplete.');
  const startUs = Math.round(range.startSeconds * 1_000_000);
  const endUs = Math.round(range.endSeconds * 1_000_000);
  const durationUs = endUs - startUs;
  const { firstFrame, endFrame } = absoluteAudioFrames(startUs, endUs, 48_000);
  const frames = endFrame - firstFrame;
  if (
    !isRecord(value) ||
    value.format !== 'f32le-interleaved' ||
    value.busId !== busId ||
    value.sampleRate !== 48_000 ||
    value.channels !== 2 ||
    value.frames !== frames ||
    value.durationUs !== durationUs ||
    value.startUs !== startUs ||
    value.endUs !== endUs ||
    value.bytes !== outputBytes ||
    !isRecord(value.range) ||
    value.range.startSeconds !== range.startSeconds ||
    value.range.endSeconds !== range.endSeconds ||
    !Number.isSafeInteger(startUs) ||
    !Number.isSafeInteger(endUs) ||
    durationUs < 1 ||
    durationUs > 600_000_000 ||
    frames < 1 ||
    frames > 600 * 48_000 ||
    outputBytes !== frames * 8
  )
    throw new Error(
      'The saved audio bus PCM report does not match its selected revision and range.',
    );
  return {
    container: 'f32le',
    busId,
    sampleRate: 48_000,
    channels: 2,
    frames,
    durationUs,
    range,
    processing: {
      selectedBusEffectsGainPanMute: true,
      masterProcessingApplied: masterPresent,
      otherBusesIncluded: false,
      legacyUnboundBusesSupported: false,
    },
  };
}
