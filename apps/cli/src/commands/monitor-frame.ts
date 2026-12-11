import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, linkSync, rmSync } from 'node:fs';
import { lstat, mkdtemp, open, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  captureProjectFolderBinding,
  openProjectFolder,
  readSavedProjectHead,
  readSavedProjectLifecycleFromDatabase,
  sameProjectFolderBinding,
  withProjectFolderOperation,
  type ProjectFolderBinding,
} from '@joy-media/project-persistence/desktop';
import { DEFAULT_FRAME_BACKGROUND } from '@joy-media/visual-object-renderer';
import type { CliFlags } from '../cli.js';
import { getDefaultSqlitePath } from '../utils/config.js';
import { logError, logSuccess, printJson } from '../utils/logger.js';
import { folderProfile, openSelectedFolder } from '../utils/project-folder-route.js';
import { MAX_PNG_INPUT_BYTES, probePng } from './probe-png.js';
import { resolveWindowsRenderRuntime } from '../utils/windows-render-runtime.js';
import { registerLinuxRenderSignalHandler, runHeadlessRenderer } from './render-encode.js';

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const MAX_RECEIPT_BYTES = 8192;
const MAX_FRAME_BYTES = MAX_PNG_INPUT_BYTES;
const MAX_FRAME_PIXELS = 1920 * 1080;
const MAX_STILL_OUTPUT_BYTES = 32 * 1024 * 1024;
const MAX_COVER_INPUT_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_COVER_PROBE_BYTES = 256 * 1024;
const MAX_TOOL_STDERR_BYTES = 8192;
const TOOL_TIMEOUT_MS = 120_000;

type StillFormat = 'png' | 'webp' | 'tiff' | 'jpeg';

interface SampleReceipt {
  readonly version: 1;
  readonly kind: 'sampled-frame';
  readonly projectId: string;
  readonly revision: string;
  readonly timeUs: number;
  readonly bytes: number;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
}

export interface SavedFrameFolderScope {
  readonly root: string;
  readonly binding: ProjectFolderBinding;
}

export interface PublishedFrameReceipt extends SampleReceipt {
  readonly output: string;
  readonly outputFormat?: StillFormat;
  readonly mimeType?: 'image/png' | 'image/webp' | 'image/tiff' | 'image/jpeg';
  readonly alphaVerified?: true;
  readonly sourcePng?: { readonly bytes: number; readonly sha256: string };
}

interface CoverReceipt {
  readonly version: 1;
  readonly kind: 'mp4-attached-cover';
  readonly projectId: string;
  readonly revision: string;
  readonly timeUs: number;
  readonly input: { readonly file: string; readonly bytes: number; readonly sha256: string };
  readonly cover: {
    readonly codec: 'mjpeg';
    readonly attachedPicture: true;
    readonly width: number;
    readonly height: number;
    readonly matte: string;
    readonly bytes: number;
    readonly sha256: string;
  };
  readonly output: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly video: { readonly codec: 'h264'; readonly startTime: string; readonly duration: string };
  readonly audio: { readonly codec: 'aac'; readonly startTime: string; readonly duration: string };
}

interface StableFileDigest {
  readonly bytes: number;
  readonly sha256: string;
  readonly device: number;
  readonly inode: number;
  readonly modifiedAtMs: number;
  readonly changedAtMs: number;
}

interface Mp4Probe {
  readonly format: Record<string, unknown>;
  readonly streams: readonly Record<string, unknown>[];
}

class MonitorFrameError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exitCode = 1,
    readonly currentRevision?: string,
  ) {
    super(message);
  }
}

export async function handleMonitorFrameCommand(args: string[], flags: CliFlags): Promise<number> {
  try {
    const folderScope = await resolveSavedFrameFolderScope(flags);
    const receipt = await sampleSavedProjectFrame(args, flags, undefined, folderScope);
    if (flags.json) printJson(receipt);
    else
      logSuccess(
        `Sampled ${receipt.width}×${receipt.height} at ${receipt.timeUs / 1_000_000}s to ${flags.output}.`,
      );
    return 0;
  } catch (error) {
    if (flags.machine?.signal.aborted === true) throw flags.machine.signal.reason;
    const failure =
      error instanceof MonitorFrameError
        ? error
        : new MonitorFrameError('frame_failed', 'The timeline frame could not be sampled.');
    if (flags.json)
      printJson({
        version: 1,
        kind: 'error',
        code: failure.code,
        message: failure.message,
        ...(failure.currentRevision === undefined
          ? {}
          : { currentRevision: failure.currentRevision }),
      });
    else logError(failure.message);
    return failure.exitCode;
  }
}

export async function handleRenderCoverCommand(args: string[], flags: CliFlags): Promise<number> {
  const controller = flags.machine === undefined ? new AbortController() : undefined;
  const onSignal = (signal: NodeJS.Signals) => {
    if (controller !== undefined && !controller.signal.aborted)
      controller.abort(
        new MonitorFrameError(
          'cancelled',
          'The MP4 cover export was stopped before publication.',
          signal === 'SIGTERM' ? 143 : 130,
        ),
      );
  };
  const unregisterLinuxSignal =
    process.platform === 'linux' ? registerLinuxRenderSignalHandler(onSignal) : undefined;
  if (controller !== undefined) {
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  }
  const signal = flags.machine?.signal ?? controller?.signal;
  try {
    const receipt = await renderSavedFrameCover(args, flags, signal);
    if (flags.json) printJson(receipt);
    else
      logSuccess(
        `Attached the saved frame at ${receipt.timeUs / 1_000_000}s to ${receipt.output}.`,
      );
    return 0;
  } catch (error) {
    if (flags.machine?.signal.aborted === true) throw flags.machine.signal.reason;
    const cause =
      signal?.aborted && signal.reason instanceof MonitorFrameError ? signal.reason : error;
    const failure =
      cause instanceof MonitorFrameError
        ? cause
        : new MonitorFrameError(
            'cover_failed',
            'The MP4 cover could not be verified or published.',
          );
    if (flags.json)
      printJson({
        version: 1,
        kind: 'error',
        code: failure.code,
        message: failure.message,
        ...(failure.currentRevision === undefined
          ? {}
          : { currentRevision: failure.currentRevision }),
      });
    else logError(failure.message);
    return failure.exitCode;
  } finally {
    if (controller !== undefined) {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    }
    unregisterLinuxSignal?.();
  }
}

/** Reuse the verified saved-revision capture path for command-owned staged stills. */
export async function sampleSavedProjectFrame(
  args: string[],
  flags: CliFlags,
  explicitSignal?: AbortSignal,
  folderScope?: SavedFrameFolderScope,
): Promise<PublishedFrameReceipt> {
  const signal = explicitSignal ?? flags.machine?.signal;
  signal?.throwIfAborted();
  const format = flags.output === undefined ? undefined : stillFormatForPath(flags.output);
  if (
    args.length !== 1 ||
    args[0] !== 'frame' ||
    flags.project === undefined ||
    !PROJECT_ID.test(flags.project) ||
    flags.start === undefined ||
    !Number.isFinite(flags.start) ||
    flags.start < 0 ||
    flags.output === undefined ||
    format === undefined ||
    flags.replace ||
    flags.apply ||
    flags.preset !== undefined ||
    flags.concurrency !== undefined ||
    flags.allowMissing
  )
    throw new MonitorFrameError(
      'usage',
      'Use monitor frame --project <id> --start <seconds> --output <new.png|new.jpg|new.webp|new.tif|new.tiff>.',
      2,
    );

  const databasePath =
    folderScope === undefined
      ? await realpath(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false })).catch(() => {
          throw new MonitorFrameError(
            'project_missing',
            'The saved local project could not be found.',
          );
        })
      : resolve(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }));
  const head =
    folderScope === undefined
      ? readSavedProjectHead(databasePath, flags.project)
      : await readBoundFolderHead(folderScope, flags.project);
  if (head === undefined)
    throw new MonitorFrameError('project_missing', 'The saved local project was not found.');
  if (flags.expectedRevision !== undefined && flags.expectedRevision !== head.revision)
    throw new MonitorFrameError(
      'project_head_stale',
      'The saved project changed; choose its current revision.',
      1,
      head.revision,
    );
  const root = head.bundle.timeline.compositions[head.bundle.timeline.rootCompositionId];
  if (root === undefined)
    throw new MonitorFrameError('composition_missing', 'The saved composition was not found.');
  const timeUs = Math.round(flags.start * 1_000_000);
  if (!Number.isSafeInteger(timeUs) || timeUs >= root.durationUs)
    throw new MonitorFrameError(
      'frame_time_invalid',
      'Choose a time inside the saved composition.',
    );

  const requested = resolve(flags.output);
  const outputDirectory = await realpath(dirname(requested)).catch(() => undefined);
  if (outputDirectory === undefined)
    throw new MonitorFrameError('invalid_output', 'The output directory does not exist.');
  const output = join(outputDirectory, basename(requested));
  if (folderScope !== undefined) assertOutsideFolder(folderScope.root, outputDirectory);
  try {
    await lstat(output);
    throw new MonitorFrameError(
      'output_exists',
      format === 'png'
        ? 'Choose a new PNG path; monitor frame never overwrites.'
        : 'Choose a new still-image path; monitor frame never overwrites.',
    );
  } catch (error) {
    if (error instanceof MonitorFrameError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new MonitorFrameError('invalid_output', 'The still-image destination is unavailable.');
  }

  const runtime = resolveWindowsRenderRuntime(import.meta.url);
  if (runtime === undefined)
    throw new MonitorFrameError(
      'encoder_unavailable',
      'The renderer is unavailable. Run this command from a supported JOY Media package.',
    );
  const work = await mkdtemp(join(outputDirectory, '.joy-frame-'));
  try {
    const requestPath = join(work, 'request.json');
    await writeFile(
      requestPath,
      JSON.stringify({
        version: 1,
        kind: 'sample-frame',
        databasePath,
        ...(folderScope === undefined ? {} : { folder: folderScope }),
        projectId: flags.project,
        expectedRevision: head.revision,
        timeUs,
      }),
      { flag: 'wx' },
    );
    const exit = await runHeadlessRenderer(runtime, requestPath, signal);
    const resultPath = join(work, 'result.json');
    const receiptStats = await stat(resultPath).catch(() => undefined);
    if (!receiptStats?.isFile() || receiptStats.size > MAX_RECEIPT_BYTES)
      throw new MonitorFrameError(
        'renderer_failed',
        'The frame renderer stopped without a result.',
      );
    const result: unknown = JSON.parse(await readFile(resultPath, 'utf8'));
    if (exit !== 0 || !isSampleReceipt(result)) {
      const message =
        isRecord(result) && typeof result.message === 'string'
          ? result.message.slice(0, 240)
          : 'The frame could not be sampled.';
      throw new MonitorFrameError('renderer_failed', message);
    }
    const staged = join(work, 'frame.png');
    const stagedStats = await stat(staged).catch(() => undefined);
    if (
      result.projectId !== flags.project ||
      result.revision !== head.revision ||
      result.timeUs !== timeUs ||
      !stagedStats?.isFile() ||
      stagedStats.size !== result.bytes ||
      stagedStats.size > MAX_FRAME_BYTES ||
      !(await isVerifiedPng(staged, result))
    )
      throw new MonitorFrameError('frame_invalid', 'The renderer returned an invalid PNG sample.');

    let publishPath = staged;
    let publishedReceipt: PublishedFrameReceipt = { ...result, output };
    if (format !== 'png') {
      publishPath = join(
        work,
        format === 'webp' ? 'frame.webp' : format === 'tiff' ? 'frame.tiff' : 'frame.jpg',
      );
      const converted = await convertAndVerifyStill(staged, publishPath, result, format, signal);
      publishedReceipt = {
        ...result,
        bytes: converted.length,
        sha256: createHash('sha256').update(converted).digest('hex'),
        output,
        outputFormat: format,
        mimeType:
          format === 'webp' ? 'image/webp' : format === 'tiff' ? 'image/tiff' : 'image/jpeg',
        ...(format === 'jpeg' ? {} : { alphaVerified: true as const }),
        sourcePng: { bytes: result.bytes, sha256: result.sha256 },
      };
    }
    await assertSavedFrameRevision(databasePath, flags.project, head.revision, folderScope);
    signal?.throwIfAborted();
    try {
      linkSync(publishPath, output);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
        throw new MonitorFrameError('invalid_output', 'The still image could not be published.');
      throw new MonitorFrameError('output_exists', 'Choose a new still-image path.');
    }
    return publishedReceipt;
  } finally {
    try {
      rmSync(work, { recursive: true, force: true });
    } catch {
      /* Cleanup does not affect the output receipt. */
    }
  }
}

async function readBoundFolderHead(
  folder: SavedFrameFolderScope,
  projectId: string,
): Promise<ReturnType<typeof readSavedProjectHead>> {
  const opened = await openProjectFolder(
    folder.root,
    projectId,
    'read-only',
    undefined,
    folder.binding,
  );
  if (!opened.ok)
    throw new MonitorFrameError('project_head_stale', 'The selected saved project folder changed.');
  try {
    const binding = captureProjectFolderBinding(opened.value);
    if (!binding.ok || !sameProjectFolderBinding(folder.binding, binding.value))
      throw new MonitorFrameError(
        'project_head_stale',
        'The selected saved project folder changed.',
      );
    const lifecycle = await withProjectFolderOperation(opened.value, projectId, false, (db) =>
      readSavedProjectLifecycleFromDatabase(db, projectId),
    );
    if (!lifecycle.ok || lifecycle.value.kind !== 'found' || lifecycle.value.state !== 'active')
      throw new MonitorFrameError(
        'project_head_stale',
        'The selected saved project folder is unavailable.',
      );
    return lifecycle.value.head;
  } finally {
    await opened.value.close();
  }
}

async function renderSavedFrameCover(
  args: string[],
  flags: CliFlags,
  signal?: AbortSignal,
): Promise<CoverReceipt> {
  const projectId = flags.project;
  const inputName = flags.input ?? (args.length === 1 ? args[0] : undefined);
  const outputName = flags.output;
  const requestedRevision = flags.expectedRevision;
  const start = flags.start;
  if (
    (flags.input === undefined ? args.length !== 1 : args.length !== 0) ||
    projectId === undefined ||
    !PROJECT_ID.test(projectId) ||
    inputName === undefined ||
    inputName.length === 0 ||
    inputName === '-' ||
    outputName === undefined ||
    extname(outputName).toLowerCase() !== '.mp4' ||
    (requestedRevision !== undefined && requestedRevision.length === 0) ||
    start === undefined ||
    !Number.isFinite(start) ||
    start < 0 ||
    flags.end !== undefined ||
    flags.duration !== undefined ||
    flags.at !== undefined ||
    flags.moments !== undefined ||
    flags.bus !== undefined ||
    flags.clip !== undefined ||
    flags.bundle !== undefined ||
    flags.preset !== undefined ||
    flags.out !== undefined ||
    flags.concurrency !== undefined ||
    flags.allowMissing ||
    flags.replace ||
    flags.apply ||
    flags.idempotencyKey !== undefined
  )
    throw new MonitorFrameError(
      'usage',
      'Use render cover <source.mp4> --project <id> --start <seconds> --output <new.mp4> [--expected-revision <revision>]; the machine interface accepts --input <source.mp4>.',
      2,
    );

  const folderScope = await resolveSavedFrameFolderScope(flags);
  const configuredDatabase = resolve(
    flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }),
  );
  const databasePath =
    folderScope === undefined
      ? await realpath(configuredDatabase).catch(() => {
          throw new MonitorFrameError(
            'project_missing',
            'The saved local project could not be found.',
          );
        })
      : configuredDatabase;
  const head =
    folderScope === undefined
      ? readSavedProjectHead(databasePath, projectId)
      : await readBoundFolderHead(folderScope, projectId);
  if (head === undefined)
    throw new MonitorFrameError('project_missing', 'The saved project was not found.');
  if (requestedRevision !== undefined && head.revision !== requestedRevision)
    throw new MonitorFrameError(
      'project_head_stale',
      'The saved project changed; choose its current revision.',
      1,
      head.revision,
    );
  const expectedRevision = head.revision;
  const root = head.bundle.timeline.compositions[head.bundle.timeline.rootCompositionId];
  const timeUs = Math.round(start * 1_000_000);
  if (root === undefined || !Number.isSafeInteger(timeUs) || timeUs >= root.durationUs)
    throw new MonitorFrameError(
      'frame_time_invalid',
      'Choose a time inside the saved composition.',
    );

  const requestedOutput = resolve(outputName);
  const outputDirectory = await realpath(dirname(requestedOutput)).catch(() => undefined);
  if (outputDirectory === undefined)
    throw new MonitorFrameError('invalid_output', 'The output directory does not exist.');
  const output = join(outputDirectory, basename(requestedOutput));
  if (folderScope !== undefined) assertOutsideFolder(folderScope.root, outputDirectory);
  try {
    await lstat(output);
    throw new MonitorFrameError(
      'output_exists',
      'Choose a new MP4 path; render cover never overwrites.',
    );
  } catch (error) {
    if (error instanceof MonitorFrameError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new MonitorFrameError('invalid_output', 'The MP4 destination is unavailable.');
  }

  const inputPath = await realpath(inputName).catch(() => undefined);
  if (inputPath === undefined || extname(inputPath).toLowerCase() !== '.mp4')
    throw new MonitorFrameError('cover_input_invalid', 'Choose an existing H.264/AAC MP4 source.');
  const inputBefore = await stableFileDigest(inputPath, MAX_COVER_INPUT_BYTES, true, signal);
  if (inputBefore === undefined)
    throw new MonitorFrameError(
      'cover_input_invalid',
      'The MP4 source is not a stable regular file within the size limit.',
    );

  const work = await mkdtemp(join(outputDirectory, '.joy-cover-'));
  try {
    const sourceSnapshot = join(work, 'source.mp4');
    try {
      await pipeline(
        createReadStream(inputPath),
        createWriteStream(sourceSnapshot, { flags: 'wx' }),
        signal === undefined ? {} : { signal },
      );
    } catch {
      if (signal?.aborted) throw signal.reason;
      throw new MonitorFrameError(
        'input_snapshot_failed',
        'The MP4 source could not be staged safely.',
      );
    }
    const snapshotDigest = await stableFileDigest(
      sourceSnapshot,
      MAX_COVER_INPUT_BYTES,
      true,
      signal,
    );
    if (snapshotDigest === undefined || !sameFileContent(inputBefore, snapshotDigest))
      throw new MonitorFrameError(
        'input_changed',
        'The MP4 source changed while it was being staged.',
      );
    const sourceProbe = await probeCoverMp4(sourceSnapshot, signal);
    const sourceStreams = supportedMp4Streams(sourceProbe);

    const posterPath = join(work, 'poster.jpg');
    const posterReceipt = await sampleSavedProjectFrame(
      ['frame'],
      { ...flags, expectedRevision, start: timeUs / 1_000_000, output: posterPath },
      signal,
      folderScope,
    );
    if (
      posterReceipt.projectId !== projectId ||
      posterReceipt.revision !== expectedRevision ||
      posterReceipt.timeUs !== timeUs ||
      posterReceipt.mimeType !== 'image/jpeg' ||
      !SHA256.test(posterReceipt.sha256)
    )
      throw new MonitorFrameError(
        'cover_frame_invalid',
        'The JPEG poster did not match the requested saved moment.',
      );
    const posterDigest = await stableFileDigest(posterPath, MAX_STILL_OUTPUT_BYTES, false, signal);
    if (
      posterDigest === undefined ||
      posterDigest.bytes !== posterReceipt.bytes ||
      posterDigest.sha256 !== posterReceipt.sha256
    )
      throw new MonitorFrameError(
        'cover_frame_invalid',
        'The JPEG poster changed before MP4 muxing.',
      );

    const stagedOutput = join(work, 'covered.mp4');
    try {
      await runMediaTool(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostdin',
          '-n',
          '-copyts',
          '-i',
          sourceSnapshot,
          '-i',
          posterPath,
          '-map',
          '0',
          '-map',
          '1:v:0',
          '-c',
          'copy',
          '-map_metadata',
          '0',
          '-map_chapters',
          '0',
          '-disposition:v:1',
          'attached_pic',
          '-avoid_negative_ts',
          'disabled',
          '-movflags',
          '+faststart',
          stagedOutput,
        ],
        0,
        signal,
      );
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (isRecord(error) && error.code === 'ENOENT')
        throw new MonitorFrameError(
          'encoder_unavailable',
          'FFmpeg is required to attach an MP4 cover.',
        );
      throw new MonitorFrameError(
        'cover_mux_failed',
        'The MP4 streams could not be copied with the JPEG cover.',
      );
    }
    const outputProbe = await probeCoverMp4(stagedOutput, signal);
    const preservedStreams = verifyAttachedCover(outputProbe, sourceStreams, posterReceipt);
    const stagedDigest = await stableFileDigest(
      stagedOutput,
      MAX_COVER_INPUT_BYTES + MAX_STILL_OUTPUT_BYTES + 16 * 1024 * 1024,
      true,
      signal,
    );
    if (stagedDigest === undefined)
      throw new MonitorFrameError(
        'cover_invalid',
        'The covered MP4 is not a stable, verified file.',
      );

    const inputAfter = await stableFileDigest(inputPath, MAX_COVER_INPUT_BYTES, true, signal);
    const snapshotAfter = await stableFileDigest(
      sourceSnapshot,
      MAX_COVER_INPUT_BYTES,
      true,
      signal,
    );
    const posterAfter = await stableFileDigest(posterPath, MAX_STILL_OUTPUT_BYTES, false, signal);
    if (!sameFileIdentity(inputBefore, inputAfter))
      throw new MonitorFrameError('input_changed', 'The MP4 source changed during cover export.');
    if (!sameFileContent(inputBefore, snapshotAfter) || !sameFileContent(posterDigest, posterAfter))
      throw new MonitorFrameError(
        'cover_invalid',
        'A private MP4 or JPEG staging file changed during verification.',
      );
    await assertSavedFrameRevision(databasePath, projectId, expectedRevision, folderScope);
    signal?.throwIfAborted();
    try {
      linkSync(stagedOutput, output);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new MonitorFrameError(
          'output_exists',
          'A file appeared at the MP4 output path; nothing was replaced.',
        );
      throw new MonitorFrameError(
        'publication_failed',
        'The verified MP4 cover could not be published atomically.',
      );
    }
    return {
      version: 1,
      kind: 'mp4-attached-cover',
      projectId,
      revision: expectedRevision,
      timeUs,
      input: { file: basename(inputPath), bytes: inputBefore.bytes, sha256: inputBefore.sha256 },
      cover: {
        codec: 'mjpeg',
        attachedPicture: true,
        width: posterReceipt.width,
        height: posterReceipt.height,
        matte: frameMatteHex(),
        bytes: posterReceipt.bytes,
        sha256: posterReceipt.sha256,
      },
      output,
      bytes: stagedDigest.bytes,
      sha256: stagedDigest.sha256,
      video: preservedStreams.video,
      audio: preservedStreams.audio,
    };
  } finally {
    try {
      rmSync(work, { recursive: true, force: true });
    } catch {
      /* Cleanup does not affect the published MP4 receipt. */
    }
  }
}

async function resolveSavedFrameFolderScope(
  flags: CliFlags,
): Promise<SavedFrameFolderScope | undefined> {
  if (flags.project === undefined) return undefined;
  const selected = await openSelectedFolder(
    folderProfile(flags.sqlitePath).catalogPath,
    flags.project,
    flags.projectFolder,
    'read-only',
  );
  if (selected === undefined) {
    if (flags.projectFolder !== undefined)
      throw new MonitorFrameError(
        'project_missing',
        'The selected saved project folder was not found.',
      );
    return undefined;
  }
  try {
    const binding = captureProjectFolderBinding(selected);
    if (!binding.ok)
      throw new MonitorFrameError(
        'project_folder_changed',
        'The selected saved project folder changed.',
      );
    const lifecycle = await withProjectFolderOperation(selected, flags.project, false, (db) =>
      readSavedProjectLifecycleFromDatabase(db, flags.project!),
    );
    if (!lifecycle.ok || lifecycle.value.kind !== 'found' || lifecycle.value.state !== 'active')
      throw new MonitorFrameError(
        'project_missing',
        'An active saved folder project was not found.',
      );
    return { root: selected.root, binding: binding.value };
  } finally {
    await selected.close();
  }
}

async function assertSavedFrameRevision(
  databasePath: string,
  projectId: string,
  expectedRevision: string,
  folderScope: SavedFrameFolderScope | undefined,
): Promise<void> {
  const current =
    folderScope === undefined
      ? readSavedProjectHead(databasePath, projectId)
      : await readBoundFolderHead(folderScope, projectId);
  if (current?.revision !== expectedRevision)
    throw new MonitorFrameError(
      'project_head_stale',
      'The saved project changed during frame sampling.',
      1,
      current?.revision,
    );
}

function assertOutsideFolder(root: string, destination: string): void {
  const inside = relative(root, destination);
  if (!isAbsolute(inside) && inside !== '..' && !inside.startsWith('..' + sep))
    throw new MonitorFrameError(
      'invalid_output',
      'Choose an output outside the source project folder.',
    );
}

function stillFormatForPath(path: string): StillFormat | undefined {
  switch (extname(path).toLowerCase()) {
    case '.png':
      return 'png';
    case '.jpg':
    case '.jpeg':
      return 'jpeg';
    case '.webp':
      return 'webp';
    case '.tif':
    case '.tiff':
      return 'tiff';
    default:
      return undefined;
  }
}

async function convertAndVerifyStill(
  sourcePng: string,
  destination: string,
  receipt: SampleReceipt,
  format: Exclude<StillFormat, 'png'>,
  signal?: AbortSignal,
): Promise<Buffer> {
  const matte = DEFAULT_FRAME_BACKGROUND;
  const matteHex = `0x${[matte.r, matte.g, matte.b].map((value) => value.toString(16).padStart(2, '0')).join('')}`;
  const encoderArgs =
    format === 'jpeg'
      ? [
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostdin',
          '-n',
          '-i',
          sourcePng,
          '-filter_complex',
          `color=c=${matteHex}:s=${receipt.width}x${receipt.height}:r=1,format=rgba[background];[0:v:0]format=rgba[foreground];[background][foreground]overlay=0:0:format=auto,format=yuvj444p[out]`,
          '-map',
          '[out]',
          '-frames:v',
          '1',
          '-an',
          '-c:v',
          'mjpeg',
          '-q:v',
          '2',
          '-pix_fmt',
          'yuvj444p',
          destination,
        ]
      : format === 'webp'
        ? [
            '-hide_banner',
            '-loglevel',
            'error',
            '-nostdin',
            '-i',
            sourcePng,
            '-map',
            '0:v:0',
            '-map_metadata',
            '-1',
            '-frames:v',
            '1',
            '-an',
            '-c:v',
            'libwebp',
            '-lossless',
            '1',
            '-quality',
            '100',
            '-pix_fmt',
            'bgra',
            destination,
          ]
        : [
            '-hide_banner',
            '-loglevel',
            'error',
            '-nostdin',
            '-i',
            sourcePng,
            '-map',
            '0:v:0',
            '-map_metadata',
            '-1',
            '-frames:v',
            '1',
            '-an',
            '-c:v',
            'tiff',
            '-compression_algo',
            'lzw',
            '-pix_fmt',
            'rgba',
            destination,
          ];
  try {
    await runMediaTool('ffmpeg', encoderArgs, 0, signal);
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (isRecord(error) && error.code === 'ENOENT')
      throw new MonitorFrameError(
        'encoder_unavailable',
        'FFmpeg is required to write this still-image format. Install FFmpeg and retry.',
      );
    throw new MonitorFrameError(
      'frame_conversion_failed',
      `The sampled PNG could not be converted to ${format.toUpperCase()}.`,
    );
  }

  const outputStats = await stat(destination).catch(() => undefined);
  if (!outputStats?.isFile() || outputStats.size <= 0 || outputStats.size > MAX_STILL_OUTPUT_BYTES)
    throw new MonitorFrameError(
      'frame_conversion_invalid',
      'The converted still image is invalid.',
    );

  let probe: unknown;
  try {
    const output = await runMediaTool(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=codec_name,width,height,pix_fmt',
        '-of',
        'json',
        destination,
      ],
      64 * 1024,
      signal,
    );
    probe = JSON.parse(output.toString('utf8'));
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (isRecord(error) && error.code === 'ENOENT')
      throw new MonitorFrameError(
        'encoder_unavailable',
        'FFprobe is required to verify this still-image format. Install FFmpeg and retry.',
      );
    throw new MonitorFrameError(
      'frame_conversion_invalid',
      'The converted still image is invalid.',
    );
  }
  const stream = isRecord(probe) && Array.isArray(probe.streams) ? probe.streams[0] : undefined;
  const expectedCodec = format === 'webp' ? 'webp' : format === 'tiff' ? 'tiff' : 'mjpeg';
  if (
    !isRecord(stream) ||
    stream.codec_name !== expectedCodec ||
    stream.width !== receipt.width ||
    stream.height !== receipt.height ||
    (format !== 'jpeg' && !hasAlphaPixelFormat(stream.pix_fmt))
  )
    throw new MonitorFrameError(
      'frame_conversion_invalid',
      'The converted still image is invalid.',
    );
  return readFile(destination);
}

function hasAlphaPixelFormat(value: unknown): boolean {
  return (
    typeof value === 'string' && ['rgba', 'bgra', 'argb', 'abgr'].includes(value.toLowerCase())
  );
}

function runMediaTool(
  command: string,
  args: readonly string[],
  maxStdoutBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    let processError: Error | undefined;
    let timedOut = false;
    let stdoutOverflow = false;
    let stdoutLength = 0;
    const stdout: Buffer[] = [];
    let stderrLength = 0;
    const stderr: Buffer[] = [];
    const child = spawn(command, [...args], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, TOOL_TIMEOUT_MS);
    const onAbort = () => child.kill();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.once('error', (error) => {
      processError = error;
    });
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdoutLength + chunk.length > maxStdoutBytes) {
        stdoutOverflow = true;
        child.kill();
        return;
      }
      stdout.push(Buffer.from(chunk));
      stdoutLength += chunk.length;
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrLength >= MAX_TOOL_STDERR_BYTES) return;
      const retained = chunk.subarray(0, MAX_TOOL_STDERR_BYTES - stderrLength);
      stderr.push(Buffer.from(retained));
      stderrLength += retained.length;
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        reject(signal.reason ?? new Error('The still conversion was cancelled.'));
        return;
      }
      if (processError !== undefined) {
        reject(processError);
        return;
      }
      if (timedOut) {
        reject(new Error(`${command} timed out.`));
        return;
      }
      if (stdoutOverflow) {
        reject(new Error(`${command} returned too much data.`));
        return;
      }
      if (code !== 0) {
        reject(
          new Error(`${command} failed: ${Buffer.concat(stderr).toString('utf8').slice(0, 1000)}`),
        );
        return;
      }
      resolve(Buffer.concat(stdout, stdoutLength));
    });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function isSampleReceipt(value: unknown): value is SampleReceipt {
  if (!isRecord(value)) return false;
  return (
    value.version === 1 &&
    value.kind === 'sampled-frame' &&
    typeof value.projectId === 'string' &&
    typeof value.revision === 'string' &&
    Number.isSafeInteger(value.timeUs) &&
    Number.isSafeInteger(value.bytes) &&
    typeof value.sha256 === 'string' &&
    SHA256.test(value.sha256) &&
    Number.isSafeInteger(value.width) &&
    Number.isSafeInteger(value.height) &&
    (value.width as number) > 0 &&
    (value.height as number) > 0 &&
    (value.width as number) * (value.height as number) <= MAX_FRAME_PIXELS &&
    (value.bytes as number) > 0 &&
    (value.bytes as number) <= MAX_FRAME_BYTES
  );
}

async function stableFileDigest(
  path: string,
  maxBytes: number,
  requireMp4: boolean,
  signal?: AbortSignal,
): Promise<StableFileDigest | undefined> {
  signal?.throwIfAborted();
  const file = await open(path, 'r').catch(() => undefined);
  if (file === undefined) return undefined;
  try {
    const before = await file.stat();
    if (!before.isFile() || before.size <= 0 || before.size > maxBytes) return undefined;
    if (requireMp4) {
      const signature = Buffer.alloc(8);
      const { bytesRead } = await file.read(signature, 0, signature.byteLength, 0);
      if (bytesRead !== signature.byteLength || signature.toString('ascii', 4) !== 'ftyp')
        return undefined;
    }
    const hash = createHash('sha256');
    let bytes = 0;
    const stream = file.createReadStream({ autoClose: false, start: 0 });
    const onAbort = () =>
      stream.destroy(signal?.reason instanceof Error ? signal.reason : undefined);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      for await (const chunk of stream) {
        signal?.throwIfAborted();
        hash.update(chunk as Buffer);
        bytes += (chunk as Buffer).byteLength;
      }
    } catch {
      if (signal?.aborted) throw signal.reason;
      return undefined;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    signal?.throwIfAborted();
    const after = await file.stat();
    if (
      before.size !== bytes ||
      after.size !== bytes ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    )
      return undefined;
    return {
      bytes,
      sha256: hash.digest('hex'),
      device: before.dev,
      inode: before.ino,
      modifiedAtMs: before.mtimeMs,
      changedAtMs: before.ctimeMs,
    };
  } catch {
    if (signal?.aborted) throw signal.reason;
    return undefined;
  } finally {
    await file.close().catch(() => undefined);
  }
}

function sameFileContent(
  left: StableFileDigest | undefined,
  right: StableFileDigest | undefined,
): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    left.bytes === right.bytes &&
    left.sha256 === right.sha256
  );
}

function sameFileIdentity(left: StableFileDigest, right: StableFileDigest | undefined): boolean {
  return (
    sameFileContent(left, right) &&
    left.device === right?.device &&
    left.inode === right?.inode &&
    left.modifiedAtMs === right?.modifiedAtMs &&
    left.changedAtMs === right?.changedAtMs
  );
}

async function probeCoverMp4(path: string, signal?: AbortSignal): Promise<Mp4Probe> {
  try {
    const output = await runMediaTool(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_format',
        '-show_streams',
        '-show_entries',
        'format=format_name:stream=codec_type,codec_name,profile,width,height,avg_frame_rate,r_frame_rate,time_base,start_time,duration,duration_ts,nb_frames,sample_rate,channels,channel_layout:stream_disposition=attached_pic',
        '-of',
        'json',
        path,
      ],
      MAX_COVER_PROBE_BYTES,
      signal,
    );
    const value: unknown = JSON.parse(output.toString('utf8'));
    if (
      !isRecord(value) ||
      !isRecord(value.format) ||
      !Array.isArray(value.streams) ||
      !value.streams.every(isRecord)
    )
      throw new Error('Malformed MP4 probe.');
    return { format: value.format, streams: value.streams };
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (isRecord(error) && error.code === 'ENOENT')
      throw new MonitorFrameError(
        'encoder_unavailable',
        'FFprobe is required to verify MP4 cover streams.',
      );
    throw new MonitorFrameError('cover_input_invalid', 'The MP4 streams could not be inspected.');
  }
}

function supportedMp4Streams(probe: Mp4Probe): {
  readonly video: Record<string, unknown>;
  readonly audio: Record<string, unknown>;
} {
  const formatName = probe.format['format_name'];
  const videos = probe.streams.filter((stream) => stream['codec_type'] === 'video');
  const audios = probe.streams.filter((stream) => stream['codec_type'] === 'audio');
  const video = videos[0];
  const audio = audios[0];
  if (video === undefined || audio === undefined)
    throw new MonitorFrameError(
      'unsupported_mp4',
      'Cover export supports MP4 with one H.264 video stream and one AAC audio stream.',
    );
  if (
    typeof formatName !== 'string' ||
    !formatName.split(',').includes('mp4') ||
    probe.streams.length !== 2 ||
    videos.length !== 1 ||
    audios.length !== 1 ||
    video['codec_name'] !== 'h264' ||
    audio['codec_name'] !== 'aac' ||
    asRecord(video['disposition'])['attached_pic'] === 1 ||
    !isFiniteProbeTime(video['start_time']) ||
    !isFiniteProbeTime(video['duration']) ||
    !isFiniteProbeTime(audio['start_time']) ||
    !isFiniteProbeTime(audio['duration'])
  )
    throw new MonitorFrameError(
      'unsupported_mp4',
      'Cover export supports MP4 with one H.264 video stream and one AAC audio stream.',
    );
  return { video, audio };
}

function verifyAttachedCover(
  probe: Mp4Probe,
  source: { readonly video: Record<string, unknown>; readonly audio: Record<string, unknown> },
  poster: PublishedFrameReceipt,
): {
  readonly video: CoverReceipt['video'];
  readonly audio: CoverReceipt['audio'];
} {
  const formatName = probe.format['format_name'];
  const videos = probe.streams.filter((stream) => stream['codec_type'] === 'video');
  const audios = probe.streams.filter((stream) => stream['codec_type'] === 'audio');
  const coverStreams = videos.filter(
    (stream) => asRecord(stream['disposition'])['attached_pic'] === 1,
  );
  const mediaVideos = videos.filter(
    (stream) => asRecord(stream['disposition'])['attached_pic'] !== 1,
  );
  const video = mediaVideos[0];
  const audio = audios[0];
  const cover = coverStreams[0];
  if (video === undefined || audio === undefined || cover === undefined)
    throw new MonitorFrameError(
      'cover_invalid',
      'The MP4 cover or copied media streams failed verification.',
    );
  if (
    typeof formatName !== 'string' ||
    !formatName.split(',').includes('mp4') ||
    probe.streams.length !== 3 ||
    mediaVideos.length !== 1 ||
    audios.length !== 1 ||
    coverStreams.length !== 1 ||
    video['codec_name'] !== 'h264' ||
    audio['codec_name'] !== 'aac' ||
    cover['codec_name'] !== 'mjpeg' ||
    cover['width'] !== poster.width ||
    cover['height'] !== poster.height ||
    !sameProbeFields(source.video, video, [
      'codec_name',
      'profile',
      'width',
      'height',
      'avg_frame_rate',
      'r_frame_rate',
      'time_base',
      'start_time',
      'duration',
      'duration_ts',
      'nb_frames',
    ]) ||
    !sameProbeFields(source.audio, audio, [
      'codec_name',
      'profile',
      'sample_rate',
      'channels',
      'channel_layout',
      'time_base',
      'start_time',
      'duration',
      'duration_ts',
      'nb_frames',
    ])
  )
    throw new MonitorFrameError(
      'cover_invalid',
      'The MP4 cover or copied media streams failed verification.',
    );
  return {
    video: {
      codec: 'h264',
      startTime: String(video['start_time']),
      duration: String(video['duration']),
    },
    audio: {
      codec: 'aac',
      startTime: String(audio['start_time']),
      duration: String(audio['duration']),
    },
  };
}

function sameProbeFields(
  left: Record<string, unknown>,
  right: Record<string, unknown> | undefined,
  fields: readonly string[],
): boolean {
  return right !== undefined && fields.every((field) => left[field] === right[field]);
}

function isFiniteProbeTime(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Number(value));
}

function frameMatteHex(): string {
  const { r, g, b } = DEFAULT_FRAME_BACKGROUND;
  return `0x${[r, g, b].map((value) => value.toString(16).padStart(2, '0')).join('')}`;
}

async function isVerifiedPng(path: string, receipt: SampleReceipt): Promise<boolean> {
  try {
    const bytes = await readFile(path);
    if (
      bytes.length !== receipt.bytes ||
      createHash('sha256').update(bytes).digest('hex') !== receipt.sha256
    )
      return false;
    const png = probePng(bytes);
    return png.width === receipt.width && png.height === receipt.height;
  } catch {
    return false;
  }
}
