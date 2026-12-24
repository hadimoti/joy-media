import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  captureProjectFolderBinding,
  readSavedProjectHead,
  readSavedProjectLifecycleFromDatabase,
  sameProjectFolderBinding,
  withProjectFolderOperation,
  type ProjectFolderBinding,
} from '@joy-media/project-persistence/desktop';
import { normalizeRational, rational } from '@joy-media/project-schema';
import {
  createPngSequenceZip,
  MAX_PNG_SEQUENCE_ARCHIVE_BYTES,
  MAX_PNG_SEQUENCE_DURATION_US,
  MAX_PNG_SEQUENCE_FRAMES,
  MAX_PNG_SEQUENCE_PIXELS,
  MAX_PNG_SEQUENCE_STREAM_BYTES,
} from './png-sequence.js';
import type { CliFlags } from '../cli.js';
import { folderProfile, openSelectedFolder } from '../utils/project-folder-route.js';
import { CommandFailure } from '../utils/project-loader.js';
import { checkpointSqliteWalQuietly } from '../utils/sqlite-busy-retry.js';
import {
  resolveWindowsRenderRuntime,
  type WindowsRenderRuntime,
} from '../utils/windows-render-runtime.js';
import { getDefaultSqlitePath } from '../utils/config.js';
import { emitStructuredCliValue, logError, logSuccess, printJson } from '../utils/logger.js';
import { createWindowsRenderLifeline } from './windows-render-lifeline.js';

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const RENDER_DIR_PREFIX = '.joy-render-';
const GIF_DIR_PREFIX = '.joy-gif-';
const PNG_SEQUENCE_DIR_PREFIX = '.joy-pngseq-';
const AUDIO_BUS_DIR_PREFIX = '.joy-audiobus-';
const MAX_GIF_PIXELS = 1920 * 1080;
const MAX_GIF_FRAMES = 1800;
const MAX_GIF_DURATION_US = 60_100_000;
const MAX_GIF_OUTPUT_BYTES = 64 * 1024 * 1024;
const RENDER_MEDIA_TOOL_TIMEOUT_MS = 120_000;
const RENDER_MEDIA_STDERR_LIMIT = 8192;
const GIF_PROBE_STDOUT_LIMIT = 64 * 1024;
const AUDIO_BUS_PROBE_STDOUT_LIMIT = 32 * 1024;
const AUDIO_BUS_SAMPLE_RATE = 48_000;
const AUDIO_BUS_MAX_DURATION_US = 600_000_000;
const AUDIO_BUS_MAX_PCM_BYTES = (AUDIO_BUS_MAX_DURATION_US * AUDIO_BUS_SAMPLE_RATE * 8) / 1_000_000;
const AUDIO_BUS_MAX_OUTPUT_BYTES = 512 * 1024 * 1024;

export interface ParsedGifMetadata {
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly frameDelaysCentiseconds: readonly number[];
  readonly loopCount: number | undefined;
}

export interface VerifiedGifArtifact {
  readonly container: 'gif';
  readonly width: number;
  readonly height: number;
  readonly decodedFrames: number;
  readonly frameRate: number;
  readonly durationUs: number;
  readonly videoCadenceDurationUs: number;
  readonly sourceContainerDurationUs: number;
  readonly durationErrorUs: number;
  readonly frameDelaysCentiseconds: readonly number[];
  readonly delaySumCentiseconds: number;
  readonly loopCount: 0;
  readonly infiniteLoop: true;
  readonly audioPreserved: false;
  readonly transparencyPreserved: false;
}

interface VerifiedEncode {
  readonly version: 1;
  readonly kind: 'encoded';
  readonly projectId: string;
  readonly revision: string;
  readonly preset: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly verification: Readonly<Record<string, unknown>>;
}

interface VerifiedPngSequenceRender {
  readonly version: 1;
  readonly kind: 'png-sequence';
  readonly projectId: string;
  readonly revision: string;
  readonly preset: 'png-sequence';
  readonly bytes: number;
  readonly sha256: string;
  readonly verification: Readonly<Record<string, unknown>>;
}

interface VerifiedAudioBusPcm {
  readonly version: 1;
  readonly kind: 'audio-bus-pcm';
  readonly projectId: string;
  readonly revision: string;
  readonly busId: string;
  readonly range: { readonly startSeconds: number; readonly endSeconds: number };
  readonly sampleRate: number;
  readonly channels: number;
  readonly frames: number;
  readonly durationUs: number;
  readonly bytes: number;
  readonly sha256: string;
  readonly verification: Readonly<Record<string, unknown>>;
}

interface FileDigest {
  readonly bytes: number;
  readonly sha256: string;
}

interface SavedEncode {
  readonly intent: string;
  readonly originalDestination: FileDigest | null;
  readonly stagingDirectory: string;
  readonly result: VerifiedEncode;
}

class RenderEncodeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exitCode = 1,
    readonly currentRevision?: string,
  ) {
    super(message);
  }
}

let activeLinuxRenderSignal: ((signal: NodeJS.Signals) => void) | undefined;

/** Give an active Linux encode time to stop its renderer and clean its staging. */
export function signalLinuxRender(signal: NodeJS.Signals): boolean {
  if (!activeLinuxRenderSignal) return false;
  activeLinuxRenderSignal(signal);
  return true;
}

export function registerLinuxRenderSignalHandler(
  owner: (signal: NodeJS.Signals) => void,
): () => void {
  activeLinuxRenderSignal = owner;
  return () => {
    if (activeLinuxRenderSignal === owner) activeLinuxRenderSignal = undefined;
  };
}

export async function handleRenderEncodeCommand(args: string[], flags: CliFlags): Promise<number> {
  const controller =
    process.platform === 'linux' && !flags.machine ? new AbortController() : undefined;
  let humanSignal: NodeJS.Signals | undefined;
  const owner = (signal: NodeJS.Signals) => {
    if (controller && !controller.signal.aborted) {
      humanSignal = signal;
      controller.abort(
        new RenderEncodeError(
          'cancelled',
          'The render was stopped before publication.',
          signal === 'SIGTERM' ? 143 : 130,
        ),
      );
    }
  };
  if (process.platform === 'linux') activeLinuxRenderSignal = owner;
  try {
    const record = await encodeCommand(args, flags, controller?.signal);
    if (flags.json) printJson(record);
    else logSuccess(`Encoded and fully decoded ${record.output} (${record.sha256}).`);
    return 0;
  } catch (error) {
    const failure =
      error instanceof RenderEncodeError
        ? error
        : error instanceof CommandFailure
          ? new RenderEncodeError(error.code.toLowerCase(), error.message, error.exitCode)
          : new RenderEncodeError('encode_failed', 'The MP4 could not be encoded or published.');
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
    return failure.code === 'cancelled' && humanSignal === 'SIGTERM' ? 143 : failure.exitCode;
  } finally {
    if (activeLinuxRenderSignal === owner) activeLinuxRenderSignal = undefined;
  }
}

/** Render and independently verify a saved-project GIF before no-clobber publication. */
export async function handleRenderGifCommand(args: string[], flags: CliFlags): Promise<number> {
  const controller = flags.machine === undefined ? new AbortController() : undefined;
  let humanSignal: NodeJS.Signals | undefined;
  const owner = (signal: NodeJS.Signals) => {
    if (controller && !controller.signal.aborted) {
      humanSignal = signal;
      controller.abort(
        new RenderEncodeError(
          'cancelled',
          'The GIF render was stopped before publication.',
          signal === 'SIGTERM' ? 143 : 130,
        ),
      );
    }
  };
  if (controller) {
    process.on('SIGINT', owner);
    process.on('SIGTERM', owner);
  }
  if (process.platform === 'linux') activeLinuxRenderSignal = owner;
  try {
    const record = await renderGifCommand(args, flags, flags.machine?.signal ?? controller?.signal);
    if (flags.json) printJson(record);
    else logSuccess(`Rendered and verified animated GIF ${record.output} (${record.sha256}).`);
    return 0;
  } catch (error) {
    const failure =
      error instanceof RenderEncodeError
        ? error
        : error instanceof CommandFailure
          ? new RenderEncodeError(error.code.toLowerCase(), error.message, error.exitCode)
          : isRecord(error) && error.code === 'ENOENT'
            ? new RenderEncodeError(
                'encoder_unavailable',
                'FFmpeg and FFprobe are required for saved-project GIF export. Install FFmpeg and retry.',
              )
            : new RenderEncodeError(
                'gif_failed',
                'The animated GIF could not be verified or published.',
              );
    if (flags.json)
      printJson({ version: 1, kind: 'error', code: failure.code, message: failure.message });
    else logError(failure.message);
    return failure.code === 'cancelled' && humanSignal === 'SIGTERM' ? 143 : failure.exitCode;
  } finally {
    if (controller) {
      process.off('SIGINT', owner);
      process.off('SIGTERM', owner);
    }
    if (activeLinuxRenderSignal === owner) activeLinuxRenderSignal = undefined;
  }
}

/** Render and independently verify a saved-project RGBA PNG sequence before no-clobber publication. */
export async function handleRenderSequenceCommand(
  args: string[],
  flags: CliFlags,
): Promise<number> {
  const controller = flags.machine === undefined ? new AbortController() : undefined;
  let humanSignal: NodeJS.Signals | undefined;
  const owner = (signal: NodeJS.Signals) => {
    if (controller && !controller.signal.aborted) {
      humanSignal = signal;
      controller.abort(
        new RenderEncodeError(
          'cancelled',
          'The PNG sequence render was stopped before publication.',
          signal === 'SIGTERM' ? 143 : 130,
        ),
      );
    }
  };
  if (controller) {
    process.on('SIGINT', owner);
    process.on('SIGTERM', owner);
  }
  if (process.platform === 'linux') activeLinuxRenderSignal = owner;
  try {
    const record = await renderPngSequenceCommand(
      args,
      flags,
      flags.machine?.signal ?? controller?.signal,
    );
    if (flags.json) printJson(record);
    else
      logSuccess(
        `Rendered and verified ${record.source.frameCount} PNG frames in ${record.output} (${record.sha256}).`,
      );
    return 0;
  } catch (error) {
    const failure =
      error instanceof RenderEncodeError
        ? error
        : error instanceof CommandFailure
          ? new RenderEncodeError(error.code.toLowerCase(), error.message, error.exitCode)
          : isRecord(error) && error.code === 'ENOENT'
            ? new RenderEncodeError(
                'renderer_unavailable',
                'The headless renderer could not start for PNG sequence export.',
              )
            : new RenderEncodeError(
                'png_sequence_failed',
                'The PNG sequence could not be verified or published.',
              );
    if (flags.json)
      printJson({ version: 1, kind: 'error', code: failure.code, message: failure.message });
    else logError(failure.message);
    return failure.code === 'cancelled' && humanSignal === 'SIGTERM' ? 143 : failure.exitCode;
  } finally {
    if (controller) {
      process.off('SIGINT', owner);
      process.off('SIGTERM', owner);
    }
    if (activeLinuxRenderSignal === owner) activeLinuxRenderSignal = undefined;
  }
}

async function renderPngSequenceCommand(args: string[], flags: CliFlags, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const claimPublication = () => {
    signal?.throwIfAborted();
    if (flags.machine?.claimPublication?.() === false)
      throw new RenderEncodeError(
        'cancelled',
        'The PNG sequence render ended before publication was authorized.',
        130,
      );
  };
  const projectId = flags.project;
  const userOutput = flags.output;
  if (
    args.length ||
    projectId === undefined ||
    !ID.test(projectId) ||
    !userOutput?.trim() ||
    extname(userOutput).toLowerCase() !== '.zip' ||
    flags.start === undefined ||
    flags.end === undefined ||
    !isValidRenderRange(flags.start, flags.end) ||
    flags.end - flags.start > 60 ||
    flags.replace ||
    flags.idempotencyKey !== undefined ||
    flags.preset !== undefined ||
    flags.bitrate !== undefined ||
    flags.crf !== undefined ||
    flags.out !== undefined ||
    flags.allowMissing ||
    flags.concurrency !== undefined ||
    flags.apply
  )
    throw new RenderEncodeError(
      'usage',
      'Use render sequence --project <catalog-id> --start <seconds> --end <seconds> --output <new.zip> (up to 60 seconds, 1800 frames, 1080p; preserves RGBA PNG frames).',
      2,
    );

  const databasePath = resolve(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }));
  let folder: { root: string; binding: ProjectFolderBinding } | undefined;
  let folderHead: ReturnType<typeof readSavedProjectHead>;
  const selected = await openSelectedFolder(
    folderProfile(flags.sqlitePath).catalogPath,
    projectId,
    flags.projectFolder,
    'read-only',
  );
  if (selected !== undefined) {
    try {
      const binding = captureProjectFolderBinding(selected);
      if (!binding.ok)
        throw new CommandFailure(
          'PROJECT_FOLDER_' + binding.code.toUpperCase().replaceAll('-', '_'),
          binding.message,
        );
      const lifecycle = await withProjectFolderOperation(selected, projectId, false, (db) =>
        readSavedProjectLifecycleFromDatabase(db, projectId),
      );
      if (!lifecycle.ok)
        throw new CommandFailure(
          'PROJECT_FOLDER_' + lifecycle.code.toUpperCase().replaceAll('-', '_'),
          lifecycle.message,
        );
      if (lifecycle.value.kind !== 'found' || lifecycle.value.state !== 'active')
        throw new RenderEncodeError(
          'project_missing',
          'An active saved folder project was not found.',
        );
      folder = { root: selected.root, binding: binding.value };
      folderHead = lifecycle.value.head;
    } finally {
      await selected.close();
    }
  }

  const head = folder === undefined ? readSavedProjectHead(databasePath, projectId) : folderHead;
  if (head === undefined)
    throw new RenderEncodeError('project_missing', 'The saved native project was not found.');
  if (flags.expectedRevision !== undefined && flags.expectedRevision !== head.revision)
    throw new RenderEncodeError(
      'project_head_stale',
      'The saved project changed before PNG sequence rendering.',
      1,
      head.revision,
    );
  const timelineRoot = head.bundle.timeline.compositions[head.bundle.timeline.rootCompositionId];
  const visualRoot = head.bundle.visual.compositions[head.bundle.visual.rootCompositionId];
  const rateValue = timelineRoot?.frameRate;
  if (timelineRoot === undefined || visualRoot === undefined || rateValue === undefined)
    throw new RenderEncodeError(
      'composition_missing',
      'The saved composition dimensions or frame rate are unavailable.',
    );
  const rate = normalizeRational(rational(rateValue.num, rateValue.den));
  const frameRate = rate.num / rate.den;
  if (frameRate > 120 || visualRoot.width * visualRoot.height > MAX_PNG_SEQUENCE_PIXELS)
    throw new RenderEncodeError(
      'png_sequence_unsupported',
      'PNG sequence export supports saved compositions up to 120 fps and 2,073,600 pixels.',
    );

  const requestedOutput = resolve(userOutput);
  const parentPath = await realpath(dirname(requestedOutput)).catch(() => undefined);
  if (parentPath === undefined)
    throw new RenderEncodeError('invalid_output', 'The output directory does not exist.');
  const output = join(parentPath, basename(requestedOutput));
  if ((await outputState(output)) !== 'missing')
    throw new RenderEncodeError(
      'output_exists',
      'Choose a new ZIP path; render sequence never replaces files.',
    );
  if (folder !== undefined) {
    const folderRoot = await realpath(folder.root);
    assertOutsideFolder(folderRoot, parentPath);
    assertOutsideFolder(folderRoot, output);
  }

  const runtime = resolveHeadlessRenderRuntime();
  const directory = await mkdtemp(join(parentPath, PNG_SEQUENCE_DIR_PREFIX));
  try {
    const requestPath = join(directory, 'request.json');
    await writeFile(
      requestPath,
      JSON.stringify({
        version: 1,
        databasePath,
        ...(folder === undefined ? {} : { folder }),
        projectId,
        expectedRevision: head.revision,
        preset: 'png-sequence',
        range: { startSeconds: flags.start, endSeconds: flags.end },
      }),
      { flag: 'wx' },
    );
    emitStructuredCliValue({ type: 'encoding' });
    const exit = await runHeadlessRenderer(runtime, requestPath, signal);
    const result = await readPngSequenceResult(join(directory, 'result.json'), exit);
    const stagedFrames = join(directory, 'frames.pngstream');
    const verification = result.verification;
    if (
      result.projectId !== projectId ||
      result.revision !== head.revision ||
      result.preset !== 'png-sequence' ||
      verification.container !== 'png-sequence' ||
      verification.width !== visualRoot.width ||
      verification.height !== visualRoot.height ||
      verification.frameRateNumerator !== rate.num ||
      verification.frameRateDenominator !== rate.den ||
      !Number.isSafeInteger(verification.frameCount) ||
      (verification.frameCount as number) < 1 ||
      (verification.frameCount as number) > MAX_PNG_SEQUENCE_FRAMES ||
      !Number.isSafeInteger(verification.durationUs) ||
      (verification.durationUs as number) < 1 ||
      (verification.durationUs as number) > MAX_PNG_SEQUENCE_DURATION_US ||
      result.bytes > MAX_PNG_SEQUENCE_STREAM_BYTES ||
      !isRecord(verification.range) ||
      verification.range.startSeconds !== flags.start ||
      verification.range.endSeconds !== flags.end
    )
      throw new RenderEncodeError(
        'invalid_artifact',
        'The staged PNG sequence does not match the saved render plan.',
      );

    const frameCount = verification.frameCount as number;
    const stagedZip = join(directory, 'frames.zip');
    const archive = await createPngSequenceZip(
      stagedFrames,
      stagedZip,
      {
        width: visualRoot.width,
        height: visualRoot.height,
        frameCount,
      },
      signal,
    );
    if (
      archive.sourceBytes !== result.bytes ||
      archive.sourceSha256 !== result.sha256 ||
      archive.archiveBytes > MAX_PNG_SEQUENCE_ARCHIVE_BYTES
    )
      throw new RenderEncodeError(
        'artifact_changed',
        'The PNG frames changed while the ZIP was created.',
      );

    const digest = await fileDigest(stagedZip, false);
    if (
      digest === undefined ||
      digest.bytes !== archive.archiveBytes ||
      digest.bytes < 22 ||
      digest.bytes > MAX_PNG_SEQUENCE_ARCHIVE_BYTES
    )
      throw new RenderEncodeError(
        'invalid_artifact',
        'The PNG sequence ZIP is invalid or exceeds its size limit.',
      );
    await assertGifSourceRevision(
      databasePath,
      projectId,
      head.revision,
      folder,
      flags.sqlitePath,
      'PNG sequence',
    );
    claimPublication();
    try {
      await link(stagedZip, output);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new RenderEncodeError(
          'output_exists',
          'A file appeared at the ZIP output path; nothing was replaced.',
        );
      throw new RenderEncodeError(
        'publication_failed',
        'The verified PNG sequence ZIP could not be published atomically.',
      );
    }
    return {
      version: 1,
      kind: 'png-sequence-zip' as const,
      projectId,
      revision: head.revision,
      range: { startSeconds: flags.start, endSeconds: flags.end },
      output,
      bytes: digest.bytes,
      sha256: digest.sha256,
      source: {
        kind: 'saved-project-range' as const,
        width: visualRoot.width,
        height: visualRoot.height,
        frameCount,
        frameRate,
        frameRateNumerator: rate.num,
        frameRateDenominator: rate.den,
        durationUs: verification.durationUs as number,
        bytes: archive.sourceBytes,
        sha256: archive.sourceSha256,
      },
      entries: archive.entries,
      verification: {
        container: 'zip',
        imageFormat: 'png',
        width: visualRoot.width,
        height: visualRoot.height,
        rgbaFramesValidated: archive.frameCount,
        alphaChannelPresent: true,
        originalPngBytesPreserved: true,
      },
      limitations: ['audio-not-included', 'png-frames-stored-without-recompression'] as const,
    };
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function handleRenderBusCommand(args: string[], flags: CliFlags): Promise<number> {
  let humanSignal: NodeJS.Signals | undefined;
  let controller: AbortController | undefined;
  const owner = (signal: NodeJS.Signals) => {
    if (controller && !controller.signal.aborted) {
      humanSignal = signal;
      controller.abort(
        new RenderEncodeError(
          'cancelled',
          'The audio bus bounce was stopped before publication.',
          signal === 'SIGTERM' ? 143 : 130,
        ),
      );
    }
  };
  if (flags.machine === undefined) {
    controller = new AbortController();
    process.on('SIGINT', owner);
    process.on('SIGTERM', owner);
  }
  if (process.platform === 'linux') activeLinuxRenderSignal = owner;
  try {
    const record = await renderAudioBusCommand(
      args,
      flags,
      flags.machine?.signal ?? controller?.signal,
    );
    if (flags.json) printJson(record);
    else
      logSuccess(
        `Rendered saved bus ${record.source.busId} to ${record.output} (${record.sha256}).`,
      );
    return 0;
  } catch (error) {
    const failure =
      error instanceof RenderEncodeError
        ? error
        : error instanceof CommandFailure
          ? new RenderEncodeError(error.code.toLowerCase(), error.message, error.exitCode)
          : isRecord(error) && error.code === 'ENOENT'
            ? new RenderEncodeError(
                'encoder_unavailable',
                'FFmpeg and ffprobe are required for audio bus export.',
              )
            : new RenderEncodeError(
                'audio_bus_failed',
                'The saved audio bus could not be verified or published.',
              );
    if (flags.json)
      printJson({ version: 1, kind: 'error', code: failure.code, message: failure.message });
    else logError(failure.message);
    return failure.code === 'cancelled' && humanSignal === 'SIGTERM' ? 143 : failure.exitCode;
  } finally {
    if (controller) {
      process.off('SIGINT', owner);
      process.off('SIGTERM', owner);
    }
    if (activeLinuxRenderSignal === owner) activeLinuxRenderSignal = undefined;
  }
}

async function renderAudioBusCommand(args: string[], flags: CliFlags, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const claimPublication = () => {
    signal?.throwIfAborted();
    if (flags.machine?.claimPublication?.() === false)
      throw new RenderEncodeError(
        'cancelled',
        'The audio bus bounce ended before publication was authorized.',
        130,
      );
  };
  const projectId = flags.project;
  const busId = flags.bus;
  const userOutput = flags.output;
  const extension = userOutput === undefined ? '' : extname(userOutput).toLowerCase();
  if (
    args.length ||
    projectId === undefined ||
    !ID.test(projectId) ||
    busId === undefined ||
    !ID.test(busId) ||
    !userOutput?.trim() ||
    !['.wav', '.flac', '.m4a'].includes(extension) ||
    flags.start === undefined ||
    flags.end === undefined ||
    !isValidRenderRange(flags.start, flags.end) ||
    flags.end - flags.start > 600 ||
    flags.replace ||
    flags.idempotencyKey !== undefined ||
    flags.preset !== undefined ||
    flags.bitrate !== undefined ||
    flags.crf !== undefined ||
    flags.out !== undefined ||
    flags.allowMissing ||
    flags.concurrency !== undefined ||
    flags.apply
  )
    throw new RenderEncodeError(
      'usage',
      'Use render bus --project <catalog-id> --bus <saved-track-bus-id> --start <seconds> --end <seconds> --output <new.wav|new.flac|new.m4a> (up to 600 seconds; AAC is written as M4A; master and legacy unbound buses are not accepted).',
      2,
    );

  const databasePath = resolve(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }));
  let folder: { root: string; binding: ProjectFolderBinding } | undefined;
  let folderHead: ReturnType<typeof readSavedProjectHead>;
  const selected = await openSelectedFolder(
    folderProfile(flags.sqlitePath).catalogPath,
    projectId,
    flags.projectFolder,
    'read-only',
  );
  if (selected !== undefined) {
    try {
      const binding = captureProjectFolderBinding(selected);
      if (!binding.ok)
        throw new CommandFailure(
          'PROJECT_FOLDER_' + binding.code.toUpperCase().replaceAll('-', '_'),
          binding.message,
        );
      const lifecycle = await withProjectFolderOperation(selected, projectId, false, (db) =>
        readSavedProjectLifecycleFromDatabase(db, projectId),
      );
      if (!lifecycle.ok)
        throw new CommandFailure(
          'PROJECT_FOLDER_' + lifecycle.code.toUpperCase().replaceAll('-', '_'),
          lifecycle.message,
        );
      if (lifecycle.value.kind !== 'found' || lifecycle.value.state !== 'active')
        throw new RenderEncodeError(
          'project_missing',
          'An active saved folder project was not found.',
        );
      folder = { root: selected.root, binding: binding.value };
      folderHead = lifecycle.value.head;
    } finally {
      await selected.close();
    }
  }

  const head = folder === undefined ? readSavedProjectHead(databasePath, projectId) : folderHead;
  if (head === undefined)
    throw new RenderEncodeError('project_missing', 'The saved native project was not found.');
  if (flags.expectedRevision !== undefined && flags.expectedRevision !== head.revision)
    throw new RenderEncodeError(
      'project_head_stale',
      'The saved project changed before audio bus rendering.',
      1,
      head.revision,
    );
  const savedBus = head.bundle.visual.audio?.buses.find((bus) => bus.id === busId);
  const savedTrack = savedBus?.track;
  const boundTracks =
    savedTrack === undefined
      ? []
      : (head.bundle.timeline.compositions[savedTrack.compositionId]?.tracks.filter(
          (track) => track.id === savedTrack.trackId,
        ) ?? []);
  if (
    savedBus === undefined ||
    busId === 'master' ||
    savedTrack === undefined ||
    boundTracks.length !== 1
  )
    throw new RenderEncodeError(
      'audio_bus_unavailable',
      'The selected bus must be a saved bus bound to one active project track; the master and legacy unbound buses are not supported.',
    );
  const timelineRoot = head.bundle.timeline.compositions[head.bundle.timeline.rootCompositionId];
  if (timelineRoot === undefined)
    throw new RenderEncodeError('composition_missing', 'The saved audio timeline is unavailable.');
  const startUs = Math.round(flags.start! * 1_000_000);
  const endUs = Math.round(flags.end! * 1_000_000);
  const durationUs = endUs - startUs;
  const frames = Math.floor((durationUs * AUDIO_BUS_SAMPLE_RATE) / 1_000_000);
  if (
    !Number.isSafeInteger(startUs) ||
    !Number.isSafeInteger(endUs) ||
    startUs < 0 ||
    endUs > timelineRoot.durationUs ||
    durationUs < 1 ||
    durationUs > AUDIO_BUS_MAX_DURATION_US ||
    frames < 1 ||
    frames > (AUDIO_BUS_MAX_DURATION_US * AUDIO_BUS_SAMPLE_RATE) / 1_000_000
  )
    throw new RenderEncodeError(
      'invalid_range',
      'The requested audio bus range must fit inside the saved timeline and 600-second limit.',
      2,
    );

  const requestedOutput = resolve(userOutput!);
  const parentPath = await realpath(dirname(requestedOutput)).catch(() => undefined);
  if (parentPath === undefined)
    throw new RenderEncodeError('invalid_output', 'The output directory does not exist.');
  const output = join(parentPath, basename(requestedOutput));
  if ((await outputState(output)) !== 'missing')
    throw new RenderEncodeError(
      'output_exists',
      'Choose a new audio output path; render bus never replaces files.',
    );
  if (folder !== undefined) {
    const folderRoot = await realpath(folder.root);
    assertOutsideFolder(folderRoot, parentPath);
    assertOutsideFolder(folderRoot, output);
  }

  const runtime = resolveHeadlessRenderRuntime();
  const directory = await mkdtemp(join(parentPath, AUDIO_BUS_DIR_PREFIX));
  try {
    const requestPath = join(directory, 'request.json');
    await writeFile(
      requestPath,
      JSON.stringify({
        version: 1,
        databasePath,
        ...(folder === undefined ? {} : { folder }),
        projectId,
        expectedRevision: head.revision,
        preset: 'audio-bus',
        busId,
        range: { startSeconds: flags.start, endSeconds: flags.end },
      }),
      { flag: 'wx' },
    );
    emitStructuredCliValue({ type: 'encoding' });
    const exit = await runHeadlessRenderer(runtime, requestPath, signal);
    const result = await readAudioBusPcmResult(join(directory, 'result.json'), exit);
    const pcmPath = join(directory, 'audio-bus.f32');
    const verification = result.verification;
    if (
      result.projectId !== projectId ||
      result.revision !== head.revision ||
      result.busId !== busId ||
      result.range.startSeconds !== flags.start ||
      result.range.endSeconds !== flags.end ||
      result.sampleRate !== AUDIO_BUS_SAMPLE_RATE ||
      result.channels !== 2 ||
      result.frames !== frames ||
      result.durationUs !== durationUs ||
      result.bytes !== frames * 8 ||
      result.bytes > AUDIO_BUS_MAX_PCM_BYTES ||
      verification.container !== 'f32le' ||
      verification.busId !== busId ||
      verification.sampleRate !== AUDIO_BUS_SAMPLE_RATE ||
      verification.channels !== 2 ||
      verification.frames !== frames ||
      verification.durationUs !== durationUs ||
      !isRecord(verification.processing) ||
      verification.processing.selectedBusEffectsGainPanMute !== true ||
      verification.processing.otherBusesIncluded !== false ||
      verification.processing.legacyUnboundBusesSupported !== false ||
      typeof verification.processing.masterProcessingApplied !== 'boolean'
    )
      throw new RenderEncodeError(
        'invalid_artifact',
        'The saved audio bus PCM does not match the selected bus, revision, or range.',
      );
    const pcmInfo = await lstat(pcmPath).catch(() => undefined);
    const pcmDigest =
      pcmInfo?.isFile() && pcmInfo.size <= AUDIO_BUS_MAX_PCM_BYTES
        ? await fileDigest(pcmPath, false)
        : undefined;
    if (
      pcmDigest === undefined ||
      pcmDigest.bytes !== result.bytes ||
      pcmDigest.sha256 !== result.sha256
    )
      throw new RenderEncodeError(
        'artifact_changed',
        'The private audio bus PCM changed before encoding.',
      );

    const stagedOutput = join(directory, `encoded${extension}`);
    const inputArgs = [
      '-nostdin',
      '-v',
      'error',
      '-f',
      'f32le',
      '-ar',
      String(AUDIO_BUS_SAMPLE_RATE),
      '-ac',
      '2',
      '-i',
      pcmPath,
      '-map',
      '0:a:0',
      '-vn',
      '-sn',
      '-dn',
      '-map_metadata',
      '-1',
    ];
    const encodeArgs =
      extension === '.wav'
        ? [...inputArgs, '-c:a', 'pcm_s24le', '-f', 'wav', '-n', stagedOutput]
        : extension === '.flac'
          ? [
              ...inputArgs,
              '-c:a',
              'flac',
              '-sample_fmt',
              's32',
              '-bits_per_raw_sample',
              '24',
              '-compression_level',
              '5',
              '-f',
              'flac',
              '-n',
              stagedOutput,
            ]
          : [
              ...inputArgs,
              '-c:a',
              'aac',
              '-b:a',
              '192k',
              '-movflags',
              '+faststart',
              '-f',
              'ipod',
              '-n',
              stagedOutput,
            ];
    await runRenderMediaTool('ffmpeg', encodeArgs, 0, signal);
    const encoded = await fileDigest(stagedOutput, false);
    if (encoded === undefined || encoded.bytes < 32 || encoded.bytes > AUDIO_BUS_MAX_OUTPUT_BYTES)
      throw new RenderEncodeError(
        'invalid_artifact',
        'The audio bus output is invalid or exceeds its size limit.',
      );
    const probeOutput = await runRenderMediaTool(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration:stream=codec_type,codec_name,sample_rate,channels,duration',
        '-of',
        'json',
        stagedOutput,
      ],
      AUDIO_BUS_PROBE_STDOUT_LIMIT,
      signal,
    );
    const audioVerification = verifyAudioBusOutput(probeOutput, extension, durationUs);
    await assertGifSourceRevision(
      databasePath,
      projectId,
      head.revision,
      folder,
      flags.sqlitePath,
      'audio bus',
    );
    claimPublication();
    try {
      await link(stagedOutput, output);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new RenderEncodeError(
          'output_exists',
          'A file appeared at the audio bus output path; nothing was replaced.',
        );
      throw new RenderEncodeError(
        'publication_failed',
        'The verified audio bus output could not be published atomically.',
      );
    }
    const format = extension === '.m4a' ? 'aac' : extension.slice(1);
    return {
      version: 1,
      kind: 'audio-bus-bounce' as const,
      projectId,
      revision: head.revision,
      output,
      bytes: encoded.bytes,
      sha256: encoded.sha256,
      format,
      source: {
        kind: 'saved-project-audio-bus' as const,
        busId,
        range: { startSeconds: flags.start!, endSeconds: flags.end! },
        sampleRate: AUDIO_BUS_SAMPLE_RATE,
        channels: 2,
        frames,
        durationUs,
        pcmBytes: pcmDigest.bytes,
        pcmSha256: pcmDigest.sha256,
      },
      processing: verification.processing,
      verification: { ...audioVerification, bytes: encoded.bytes, sha256: encoded.sha256 },
      limitations: ['other-audio-buses-excluded', 'legacy-unbound-buses-unsupported'] as const,
    };
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function renderGifCommand(args: string[], flags: CliFlags, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const claimPublication = () => {
    signal?.throwIfAborted();
    if (flags.machine?.claimPublication?.() === false)
      throw new RenderEncodeError(
        'cancelled',
        'The GIF render ended before publication was authorized.',
        130,
      );
  };
  const projectId = flags.project;
  const userOutput = flags.output;
  if (
    args.length ||
    projectId === undefined ||
    !ID.test(projectId) ||
    !userOutput?.trim() ||
    extname(userOutput).toLowerCase() !== '.gif' ||
    flags.start === undefined ||
    flags.end === undefined ||
    !isValidRenderRange(flags.start, flags.end) ||
    flags.end - flags.start > 60 ||
    flags.replace ||
    flags.idempotencyKey !== undefined ||
    flags.preset !== undefined ||
    flags.bitrate !== undefined ||
    flags.crf !== undefined ||
    flags.out !== undefined ||
    flags.allowMissing ||
    flags.concurrency !== undefined ||
    flags.apply
  )
    throw new RenderEncodeError(
      'usage',
      'Use render gif --project <catalog-id> --start <seconds> --end <seconds> --output <new.gif> (up to 60 seconds, 1800 frames, 1080p).',
      2,
    );

  const databasePath = resolve(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }));
  let folder: { root: string; binding: ProjectFolderBinding } | undefined;
  let folderHead: ReturnType<typeof readSavedProjectHead>;
  const selected = await openSelectedFolder(
    folderProfile(flags.sqlitePath).catalogPath,
    projectId,
    flags.projectFolder,
    'read-only',
  );
  if (selected !== undefined) {
    try {
      const binding = captureProjectFolderBinding(selected);
      if (!binding.ok)
        throw new CommandFailure(
          'PROJECT_FOLDER_' + binding.code.toUpperCase().replaceAll('-', '_'),
          binding.message,
        );
      const lifecycle = await withProjectFolderOperation(selected, projectId, false, (db) =>
        readSavedProjectLifecycleFromDatabase(db, projectId),
      );
      if (!lifecycle.ok)
        throw new CommandFailure(
          'PROJECT_FOLDER_' + lifecycle.code.toUpperCase().replaceAll('-', '_'),
          lifecycle.message,
        );
      if (lifecycle.value.kind !== 'found' || lifecycle.value.state !== 'active')
        throw new RenderEncodeError(
          'project_missing',
          'An active saved folder project was not found.',
        );
      folder = { root: selected.root, binding: binding.value };
      folderHead = lifecycle.value.head;
    } finally {
      await selected.close();
    }
  }

  const head = folder === undefined ? readSavedProjectHead(databasePath, projectId) : folderHead;
  if (head === undefined)
    throw new RenderEncodeError('project_missing', 'The saved native project was not found.');
  if (flags.expectedRevision !== undefined && flags.expectedRevision !== head.revision)
    throw new RenderEncodeError(
      'project_head_stale',
      'The saved project changed before GIF rendering.',
      1,
      head.revision,
    );
  const root = head.bundle.timeline.compositions[head.bundle.timeline.rootCompositionId];
  const rate = root?.frameRate;
  if (
    root === undefined ||
    rate === undefined ||
    !Number.isSafeInteger(rate.num) ||
    rate.num <= 0 ||
    !Number.isSafeInteger(rate.den) ||
    rate.den <= 0
  )
    throw new RenderEncodeError(
      'composition_missing',
      'The saved composition frame rate is unavailable.',
    );
  const frameRate = rate.num / rate.den;
  if (frameRate > 100)
    throw new RenderEncodeError(
      'gif_rate_unsupported',
      'GIF export supports saved composition rates up to 100 frames per second.',
    );

  const requestedOutput = resolve(userOutput);
  const parentPath = await realpath(dirname(requestedOutput)).catch(() => undefined);
  if (parentPath === undefined)
    throw new RenderEncodeError('invalid_output', 'The output directory does not exist.');
  const output = join(parentPath, basename(requestedOutput));
  if ((await outputState(output)) !== 'missing')
    throw new RenderEncodeError(
      'output_exists',
      'Choose a new GIF path; render gif never replaces files.',
    );
  if (folder !== undefined) {
    const folderRoot = await realpath(folder.root);
    assertOutsideFolder(folderRoot, parentPath);
    assertOutsideFolder(folderRoot, output);
  }

  const runtime = resolveHeadlessRenderRuntime();
  const directory = await mkdtemp(join(parentPath, GIF_DIR_PREFIX));
  try {
    const requestPath = join(directory, 'request.json');
    await writeFile(
      requestPath,
      JSON.stringify({
        version: 1,
        databasePath,
        ...(folder === undefined ? {} : { folder }),
        projectId,
        expectedRevision: head.revision,
        preset: 'custom',
        range: { startSeconds: flags.start, endSeconds: flags.end },
      }),
      { flag: 'wx' },
    );
    emitStructuredCliValue({ type: 'encoding' });
    const exit = await runHeadlessRenderer(runtime, requestPath, signal);
    const nativeResult = await readResult(join(directory, 'result.json'), exit);
    const stagedMp4 = join(directory, 'encoded.mp4');
    const sourceVerification = nativeResult.verification as Record<string, unknown>;
    if (
      nativeResult.projectId !== projectId ||
      nativeResult.revision !== head.revision ||
      nativeResult.preset !== 'custom' ||
      !(await artifactMatches(stagedMp4, nativeResult)) ||
      !isBoundedGifSource(sourceVerification, frameRate)
    )
      throw new RenderEncodeError(
        'invalid_artifact',
        'The staged saved-project render was not verified.',
      );

    const expectedSource = {
      width: sourceVerification.width as number,
      height: sourceVerification.height as number,
      decodedFrames: sourceVerification.decodedFrames as number,
      durationUs: sourceVerification.durationUs as number,
      frameRate,
      frameRateNumerator: rate.num,
      frameRateDenominator: rate.den,
    };
    const palettePath = join(directory, 'palette.png');
    const stagedGif = join(directory, 'animated.gif');
    await runRenderMediaTool(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-n',
        '-i',
        stagedMp4,
        '-map',
        '0:v:0',
        '-vf',
        'palettegen=max_colors=256:stats_mode=full',
        '-frames:v',
        '1',
        '-update',
        '1',
        '-an',
        palettePath,
      ],
      0,
      signal,
    );
    await runRenderMediaTool(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-n',
        '-i',
        stagedMp4,
        '-i',
        palettePath,
        '-filter_complex',
        '[0:v:0][1:v:0]paletteuse=dither=sierra2_4a[out]',
        '-map',
        '[out]',
        '-map_metadata',
        '-1',
        '-fps_mode',
        'passthrough',
        '-an',
        '-loop',
        '0',
        '-final_delay',
        String(Math.max(1, Math.round(100 / frameRate))),
        '-fs',
        String(MAX_GIF_OUTPUT_BYTES),
        stagedGif,
      ],
      0,
      signal,
    );

    const stagedGifDigest = await fileDigest(stagedGif, false);
    if (
      stagedGifDigest === undefined ||
      stagedGifDigest.bytes <= 0 ||
      stagedGifDigest.bytes > MAX_GIF_OUTPUT_BYTES
    )
      throw new RenderEncodeError(
        'invalid_gif',
        'The encoded GIF is empty or exceeds its size limit.',
      );
    const gifBytes = await readFile(stagedGif);
    let verification: VerifiedGifArtifact;
    try {
      const metadata = parseGifMetadata(gifBytes);
      const probeBytes = await runRenderMediaTool(
        'ffprobe',
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-count_frames',
          '-show_entries',
          'stream=codec_name,width,height,nb_read_frames,duration',
          '-show_entries',
          'format=duration',
          '-of',
          'json',
          stagedGif,
        ],
        GIF_PROBE_STDOUT_LIMIT,
        signal,
      );
      verification = verifyGifArtifact(
        metadata,
        JSON.parse(probeBytes.toString('utf8')),
        expectedSource,
      );
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw new RenderEncodeError(
        'invalid_gif',
        error instanceof Error
          ? `The GIF failed independent verification: ${error.message.slice(0, 180)}`
          : 'The GIF failed independent verification.',
      );
    }
    const digest = await fileDigest(stagedGif, false);
    if (
      digest === undefined ||
      digest.bytes !== stagedGifDigest.bytes ||
      digest.sha256 !== stagedGifDigest.sha256
    )
      throw new RenderEncodeError(
        'artifact_changed',
        'The staged GIF changed during verification.',
      );

    await assertGifSourceRevision(databasePath, projectId, head.revision, folder, flags.sqlitePath);
    claimPublication();
    try {
      await link(stagedGif, output);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new RenderEncodeError(
          'output_exists',
          'A file appeared at the GIF output path; nothing was replaced.',
        );
      throw new RenderEncodeError(
        'publication_failed',
        'The verified GIF could not be published atomically.',
      );
    }
    return {
      version: 1,
      kind: 'animated-gif' as const,
      projectId,
      revision: head.revision,
      range: { startSeconds: flags.start, endSeconds: flags.end },
      output,
      bytes: digest.bytes,
      sha256: digest.sha256,
      source: {
        kind: 'saved-project-range' as const,
        bytes: nativeResult.bytes,
        sha256: nativeResult.sha256,
        width: expectedSource.width,
        height: expectedSource.height,
        decodedFrames: expectedSource.decodedFrames,
        frameRate: expectedSource.frameRate,
        frameRateNumerator: rate.num,
        frameRateDenominator: rate.den,
        durationUs: expectedSource.durationUs,
      },
      limitations: [
        '256-color-palette',
        'audio-not-preserved',
        'source-transparency-not-preserved',
      ] as const,
      verification,
    };
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

const MAX_VIDEO_BITRATE_BPS = 300_000_000;
const MIN_VIDEO_BITRATE_BPS = 100_000;

export function parseVideoBitrateFlag(raw: string): number {
  const match = /^\s*(\d+(?:\.\d+)?)\s*(bps|k|kbps|m|mbps|g|gbps)?\s*$/iu.exec(raw);
  if (match === null) {
    throw new RenderEncodeError(
      'usage',
      `Invalid --bitrate "${raw}". Use bps (e.g. 15000000) or shorthand (e.g. 15M, 15Mbps, 8000k).`,
      2,
    );
  }
  const numeric = Number(match[1]);
  const unit = (match[2] ?? 'bps').toLowerCase();
  const multiplier =
    unit === 'g' || unit === 'gbps'
      ? 1_000_000_000
      : unit === 'm' || unit === 'mbps'
        ? 1_000_000
        : unit === 'k' || unit === 'kbps'
          ? 1_000
          : 1;
  const bps = Math.round(numeric * multiplier);
  if (!Number.isSafeInteger(bps) || bps < MIN_VIDEO_BITRATE_BPS || bps > MAX_VIDEO_BITRATE_BPS) {
    throw new RenderEncodeError(
      'usage',
      `--bitrate "${raw}" (${bps} bps) must be between ${MIN_VIDEO_BITRATE_BPS} and ${MAX_VIDEO_BITRATE_BPS} bps.`,
      2,
    );
  }
  return bps;
}

export const SUPPORTED_ENCODE_PRESET_IDS = [
  'mp4',
  'custom',
  'social-h264-aac',
  'reels-1080',
  'shorts-1080',
  'youtube-1080',
  'high-bitrate',
  'tiktok-1080',
  'instagram-feed-4x5',
  'square-1080',
  'landscape-4k',
  'prores',
] as const;

async function encodeCommand(args: string[], flags: CliFlags, humanSignal?: AbortSignal) {
  const signal = flags.machine?.signal ?? humanSignal;
  signal?.throwIfAborted();
  const claimPublication = () => {
    signal?.throwIfAborted();
    if (flags.machine?.claimPublication?.() === false)
      throw new RenderEncodeError(
        'cancelled',
        'The render ended before publication was authorized.',
        130,
      );
  };
  const projectId = flags.project;
  const userOutput = flags.output;
  const preset = (flags.preset ?? 'mp4').toLowerCase();
  const encoderPreset = preset === 'mp4' ? 'custom' : preset;
  const videoBitrate =
    flags.bitrate === undefined ? undefined : parseVideoBitrateFlag(flags.bitrate);
  const crf = flags.crf;
  if (crf !== undefined && (!Number.isInteger(crf) || crf < 0 || crf > 51)) {
    throw new RenderEncodeError('usage', '--crf must be an integer between 0 and 51.', 2);
  }
  if (encoderPreset === 'prores' && (videoBitrate !== undefined || crf !== undefined)) {
    throw new RenderEncodeError(
      'usage',
      '--bitrate and --crf apply only to H.264 MP4 presets, not prores.',
      2,
    );
  }
  const key = flags.idempotencyKey;
  const range =
    flags.start !== undefined && flags.end !== undefined
      ? { startSeconds: flags.start, endSeconds: flags.end }
      : undefined;
  const validRange = isValidRenderRange(flags.start, flags.end);
  if (
    args.length ||
    projectId === undefined ||
    !ID.test(projectId) ||
    !userOutput?.trim() ||
    extname(userOutput).toLowerCase() !== (encoderPreset === 'prores' ? '.mov' : '.mp4') ||
    !ID.test(encoderPreset) ||
    encoderPreset === 'webm' ||
    flags.out !== undefined ||
    flags.allowMissing ||
    flags.concurrency !== undefined ||
    (key !== undefined && !ID.test(key)) ||
    !validRange
  )
    throw new RenderEncodeError(
      'usage',
      `Use render encode --project <id> --preset <${SUPPORTED_ENCODE_PRESET_IDS.join('|')}> --output <file.mp4|file.mov> [--bitrate <bps|15M|15Mbps>] [--crf <0-51>] [--start <seconds> --end <seconds>].`,
      2,
    );

  const databasePath = resolve(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }));
  let folder: { root: string; binding: ProjectFolderBinding } | undefined;
  let folderHead: ReturnType<typeof readSavedProjectHead>;
  const selected = await openSelectedFolder(
    folderProfile(flags.sqlitePath).catalogPath,
    projectId,
    flags.projectFolder,
    'read-only',
  );
  if (selected !== undefined) {
    try {
      const binding = captureProjectFolderBinding(selected);
      if (!binding.ok)
        throw new CommandFailure(
          'PROJECT_FOLDER_' + binding.code.toUpperCase().replaceAll('-', '_'),
          binding.message,
        );
      const lifecycle = await withProjectFolderOperation(selected, projectId, false, (db) =>
        readSavedProjectLifecycleFromDatabase(db, projectId),
      );
      if (!lifecycle.ok)
        throw new CommandFailure(
          'PROJECT_FOLDER_' + lifecycle.code.toUpperCase().replaceAll('-', '_'),
          lifecycle.message,
        );
      if (lifecycle.value.kind !== 'found' || lifecycle.value.state !== 'active')
        throw new RenderEncodeError(
          'project_missing',
          'An active saved folder project was not found.',
        );
      folder = { root: selected.root, binding: binding.value };
      folderHead = lifecycle.value.head;
    } finally {
      await selected.close();
    }
  }
  const requestedOutput = resolve(userOutput);
  const parentPath = await realpath(dirname(requestedOutput)).catch(() => undefined);
  if (parentPath === undefined)
    throw new RenderEncodeError('invalid_output', 'The output directory does not exist.');
  const requestedPath = join(parentPath, basename(requestedOutput));
  const requestedState = await outputState(requestedPath);
  if (requestedState === 'unsupported')
    throw new RenderEncodeError('output_exists', 'Choose a regular output file.');
  // Resolve the existing leaf as well: on NTFS an 8.3 name can alias the same destination.
  const output = requestedState === 'file' ? await realpath(requestedPath) : requestedPath;
  if (folder !== undefined) {
    const root = await realpath(folder.root);
    assertOutsideFolder(root, parentPath);
    assertOutsideFolder(root, output);
    if (key !== undefined) {
      const receiptParent = await canonicalProspectivePath(dirname(databasePath));
      assertOutsideFolder(root, receiptParent);
      assertOutsideFolder(
        root,
        await canonicalProspectivePath(join(receiptParent, 'encode-receipts')),
      );
    }
  }
  const intent = JSON.stringify({
    databasePath,
    ...(folder === undefined ? {} : { folder }),
    projectId,
    preset: encoderPreset,
    output,
    replace: flags.replace === true,
    ...(range === undefined ? {} : { range }),
    ...(videoBitrate === undefined ? {} : { videoBitrate }),
    ...(crf === undefined ? {} : { crf }),
  });
  const receiptDirectory = join(dirname(databasePath), 'encode-receipts');
  const receiptPath =
    key === undefined
      ? undefined
      : join(receiptDirectory, createHash('sha256').update(key).digest('hex') + '.json');

  if (receiptPath !== undefined) {
    const prior = await readSavedEncode(receiptPath);
    if (prior !== undefined) {
      if (
        prior.intent !== intent ||
        (flags.expectedRevision !== undefined && flags.expectedRevision !== prior.result.revision)
      )
        throw new RenderEncodeError(
          'request_conflict',
          'This render key already names a different request.',
        );
      const intactStaging = await isStagingDirectory(prior.stagingDirectory, parentPath);
      let restore: string | undefined;
      if (!(await artifactMatches(output, prior.result))) {
        const staged = join(prior.stagingDirectory, 'encoded.mp4');
        if (!intactStaging || !(await artifactMatches(staged, prior.result))) {
          const state = await outputState(output);
          throw state === 'missing'
            ? new RenderEncodeError(
                'artifact_missing',
                'The original verified output is unavailable.',
              )
            : new RenderEncodeError(
                'artifact_changed',
                'The existing output does not match this render key.',
              );
        }
        restore = staged;
      }
      claimPublication();
      if (restore !== undefined) await publish(restore, output, prior.originalDestination);
      if (intactStaging)
        await rm(prior.stagingDirectory, { recursive: true, force: true }).catch(() => undefined);
      return { ...prior.result, output, mediaProduced: true as const };
    }
  }

  const head = folder === undefined ? readSavedProjectHead(databasePath, projectId) : folderHead;
  if (head === undefined)
    throw new RenderEncodeError('project_missing', 'The saved native project was not found.');
  if (flags.expectedRevision !== undefined && flags.expectedRevision !== head.revision) {
    throw new RenderEncodeError(
      'project_head_stale',
      'The saved project changed before encoding.',
      1,
      head.revision,
    );
  }
  const current = await outputState(output);
  if (current === 'unsupported' || (current === 'file' && !flags.replace)) {
    throw new RenderEncodeError(
      'output_exists',
      'Choose a new file or use --replace for an existing regular file.',
    );
  }

  const originalDestination = current === 'file' ? await fileDigest(output, false) : null;
  if (current === 'file' && originalDestination === undefined)
    throw new RenderEncodeError('artifact_changed', 'The destination changed before encoding.');
  const destinationWitness = originalDestination ?? null;
  const runtime = resolveHeadlessRenderRuntime();
  const directory = await mkdtemp(join(parentPath, RENDER_DIR_PREFIX));
  let keepRecoveryFiles = false;
  try {
    const requestPath = join(directory, 'request.json');
    await writeFile(
      requestPath,
      JSON.stringify({
        version: 1,
        databasePath,
        ...(folder === undefined ? {} : { folder }),
        projectId,
        expectedRevision: head.revision,
        preset: encoderPreset,
        ...(range === undefined ? {} : { range }),
        ...(videoBitrate === undefined ? {} : { videoBitrate }),
        ...(crf === undefined ? {} : { crf }),
      }),
      { flag: 'wx' },
    );
    emitStructuredCliValue({ type: 'encoding' });
    const exit = await runHeadlessRenderer(runtime, requestPath, signal);
    const result = await readResult(join(directory, 'result.json'), exit);
    const staged = join(directory, 'encoded.mp4');
    if (
      result.projectId !== projectId ||
      result.revision !== head.revision ||
      result.preset !== encoderPreset ||
      !(await artifactMatches(staged, result))
    ) {
      throw new RenderEncodeError(
        'invalid_artifact',
        'The encoded bytes did not match the verified result.',
      );
    }
    claimPublication();
    if (receiptPath !== undefined) {
      await mkdir(receiptDirectory, { recursive: true });
      const candidate = await mkdtemp(join(receiptDirectory, '.receipt-'));
      const draft = join(candidate, 'receipt.json');
      try {
        await writeFile(
          draft,
          JSON.stringify({
            intent,
            originalDestination: destinationWitness,
            stagingDirectory: directory,
            result,
          }),
          { flag: 'wx' },
        );
        signal?.throwIfAborted();
        await link(draft, receiptPath).catch(() => {
          throw new RenderEncodeError(
            'request_conflict',
            'This render key already has a verified result. Retry to read it.',
          );
        });
        keepRecoveryFiles = true;
      } finally {
        await rm(candidate, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    await publish(staged, output, destinationWitness);
    keepRecoveryFiles = false;
    return { ...result, output, mediaProduced: true as const };
  } finally {
    if (!keepRecoveryFiles)
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    checkpointSqliteWalQuietly(databasePath);
  }
}

export function isValidRenderRange(start: number | undefined, end: number | undefined): boolean {
  return (
    (start === undefined && end === undefined) ||
    (start !== undefined &&
      end !== undefined &&
      Number.isFinite(start) &&
      Number.isFinite(end) &&
      start >= 0 &&
      end > start &&
      end <= 86_400)
  );
}

function assertOutsideFolder(root: string, destination: string): void {
  const inside = relative(root, destination);
  if (!isAbsolute(inside) && inside !== '..' && !inside.startsWith('..' + sep))
    throw new RenderEncodeError(
      'invalid_output',
      'Choose an output and receipt directory outside the source project folder.',
    );
}

/** Resolve existing ancestors even when the requested receipt directory is new. */
async function canonicalProspectivePath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw error;
    return join(await canonicalProspectivePath(dirname(path)), basename(path));
  }
}

async function isStagingDirectory(directory: string, expectedParent: string): Promise<boolean> {
  return (
    dirname(directory) === expectedParent &&
    /^\.joy-render-[a-z0-9]{6}$/i.test(basename(directory)) &&
    (await realpath(directory).catch(() => undefined)) === directory
  );
}

async function publish(staged: string, output: string, original: FileDigest | null): Promise<void> {
  try {
    if (original === null) {
      await link(staged, output);
      return;
    }
    const parent = dirname(output);
    const locks = join(parent, '.joy-render-publications');
    await mkdir(locks, { recursive: true });
    if ((await realpath(locks)) !== locks)
      throw new RenderEncodeError(
        'invalid_output',
        'The publication lock directory is unavailable.',
      );
    const pathKey = process.platform === 'win32' ? output.toLowerCase() : output;
    const lockPath = join(locks, createHash('sha256').update(pathKey).digest('hex') + '.sqlite3');
    if ((await outputState(lockPath)) === 'unsupported')
      throw new RenderEncodeError('invalid_output', 'The publication lock path is unavailable.');
    const lock = new DatabaseSync(lockPath);
    try {
      // SQLite releases the OS lock when the process exits, including a forced stop.
      lock.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
      const current = await fileDigest(output, false);
      if (current?.bytes !== original.bytes || current?.sha256 !== original.sha256)
        throw new RenderEncodeError(
          'artifact_changed',
          'The file approved for replacement has changed.',
        );
      await rename(staged, output);
    } finally {
      lock.close();
    }
  } catch (error) {
    if (error instanceof RenderEncodeError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new RenderEncodeError(
        'artifact_changed',
        'A different file appeared at the output path.',
      );
    throw new RenderEncodeError(
      'publication_failed',
      'The verified MP4 could not be published atomically.',
    );
  }
}

async function outputState(path: string): Promise<'file' | 'missing' | 'unsupported'> {
  try {
    return (await lstat(path)).isFile() ? 'file' : 'unsupported';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

async function fileDigest(path: string, requireMp4: boolean): Promise<FileDigest | undefined> {
  if ((await outputState(path)) !== 'file') return undefined;
  const file = await open(path, 'r');
  try {
    if (requireMp4) {
      const header = Buffer.alloc(8);
      const { bytesRead } = await file.read(header, 0, header.byteLength, 0);
      if (bytesRead !== header.byteLength || header.toString('ascii', 4) !== 'ftyp')
        return undefined;
    }
    const before = await file.stat();
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of file.createReadStream({ autoClose: false, start: 0 })) {
      hash.update(chunk);
      bytes += (chunk as Buffer).byteLength;
    }
    const after = await file.stat();
    if (before.size !== bytes || after.size !== bytes || before.mtimeMs !== after.mtimeMs)
      return undefined;
    return { bytes, sha256: hash.digest('hex') };
  } finally {
    await file.close();
  }
}

async function artifactMatches(path: string, expected: FileDigest): Promise<boolean> {
  const actual = await fileDigest(path, true);
  return actual?.bytes === expected.bytes && actual.sha256 === expected.sha256;
}

function isFileDigest(value: unknown): value is FileDigest {
  if (value === null || typeof value !== 'object') return false;
  const data = value as Record<string, unknown>;
  return (
    Number.isSafeInteger(data.bytes) &&
    (data.bytes as number) >= 0 &&
    typeof data.sha256 === 'string' &&
    SHA256.test(data.sha256)
  );
}

function isVerifiedEncode(value: unknown): value is VerifiedEncode {
  if (value === null || typeof value !== 'object') return false;
  const data = value as Record<string, unknown>;
  if (
    data.version !== 1 ||
    data.kind !== 'encoded' ||
    typeof data.projectId !== 'string' ||
    typeof data.revision !== 'string' ||
    typeof data.preset !== 'string' ||
    !Number.isSafeInteger(data.bytes) ||
    (data.bytes as number) <= 0 ||
    typeof data.sha256 !== 'string' ||
    !SHA256.test(data.sha256) ||
    data.verification === null ||
    typeof data.verification !== 'object'
  )
    return false;
  const verification = data.verification as Record<string, unknown>;
  return (
    ((data.preset === 'prores' &&
      verification.container === 'mov' &&
      verification.videoCodec === 'prores' &&
      verification.audioCodec === 'pcm_s24le' &&
      verification.alpha === true) ||
      (data.preset !== 'prores' &&
        verification.container === 'mp4' &&
        verification.videoCodec === 'h264' &&
        verification.audioCodec === 'aac')) &&
    Number.isSafeInteger(verification.decodedFrames) &&
    (verification.decodedFrames as number) > 0 &&
    Number.isSafeInteger(verification.decodedAudioFrames) &&
    (verification.decodedAudioFrames as number) > 0
  );
}

async function readSavedEncode(path: string): Promise<SavedEncode | undefined> {
  if ((await outputState(path)) === 'missing') return undefined;
  try {
    if ((await outputState(path)) !== 'file' || (await lstat(path)).size > 8192)
      throw new Error('invalid receipt');
    const data = JSON.parse(await readFile(path, 'utf8')) as SavedEncode;
    if (
      typeof data.intent !== 'string' ||
      !isAbsolute(data.stagingDirectory) ||
      (data.originalDestination !== null && !isFileDigest(data.originalDestination)) ||
      !isVerifiedEncode(data.result)
    )
      throw new Error('invalid receipt');
    return data;
  } catch {
    throw new RenderEncodeError(
      'invalid_receipt',
      'The previous render receipt could not be read.',
    );
  }
}

async function readResult(path: string, exit: number | null): Promise<VerifiedEncode> {
  if ((await outputState(path)) !== 'file' || (await lstat(path)).size > 8192)
    throw new RenderEncodeError(
      'renderer_failed',
      'The offscreen renderer stopped without a result.',
    );
  const result: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (exit === 0 && isVerifiedEncode(result)) return result;
  if (
    process.platform === 'linux' &&
    result !== null &&
    typeof result === 'object' &&
    'code' in result &&
    result.code === 'native_aac_unavailable'
  )
    throw new RenderEncodeError(
      'native_aac_unavailable',
      'FFmpeg is required on PATH for Linux AAC export. Install FFmpeg and ffprobe and retry.',
    );
  if (
    result !== null &&
    typeof result === 'object' &&
    'code' in result &&
    result.code === 'renderer_cleanup_unconfirmed'
  )
    throw new RenderEncodeError(
      'renderer_cleanup_unconfirmed',
      'The renderer did not confirm that its local processes stopped.',
    );
  const message =
    result !== null &&
    typeof result === 'object' &&
    'message' in result &&
    typeof result.message === 'string'
      ? result.message.replace(/\p{C}/gu, ' ').slice(0, 240)
      : 'The renderer could not verify a complete MP4.';
  throw new RenderEncodeError('renderer_failed', message);
}

async function readPngSequenceResult(
  path: string,
  exit: number | null,
): Promise<VerifiedPngSequenceRender> {
  if ((await outputState(path)) !== 'file' || (await lstat(path)).size > 8192)
    throw new RenderEncodeError(
      'renderer_failed',
      'The offscreen PNG sequence renderer stopped without a result.',
    );
  const result: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (exit === 0 && isVerifiedPngSequenceRender(result)) return result;
  const message =
    isRecord(result) && typeof result.message === 'string'
      ? result.message.replace(/\p{C}/gu, ' ').slice(0, 240)
      : 'The renderer could not verify a complete PNG sequence.';
  throw new RenderEncodeError('renderer_failed', message);
}

async function readAudioBusPcmResult(
  path: string,
  exit: number | null,
): Promise<VerifiedAudioBusPcm> {
  if ((await outputState(path)) !== 'file' || (await lstat(path)).size > 8192)
    throw new RenderEncodeError(
      'renderer_failed',
      'The offscreen audio bus renderer stopped without a result.',
    );
  const result: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (exit === 0 && isVerifiedAudioBusPcm(result)) return result;
  const message =
    isRecord(result) && typeof result.message === 'string'
      ? result.message.replace(/\p{C}/gu, ' ').slice(0, 240)
      : 'The renderer could not verify complete saved audio bus PCM.';
  throw new RenderEncodeError('renderer_failed', message);
}

function isVerifiedAudioBusPcm(value: unknown): value is VerifiedAudioBusPcm {
  if (!isRecord(value)) return false;
  return (
    value.version === 1 &&
    value.kind === 'audio-bus-pcm' &&
    typeof value.projectId === 'string' &&
    ID.test(value.projectId) &&
    typeof value.revision === 'string' &&
    value.revision.length > 0 &&
    value.revision.length <= 256 &&
    typeof value.busId === 'string' &&
    ID.test(value.busId) &&
    isRecord(value.range) &&
    typeof value.range.startSeconds === 'number' &&
    typeof value.range.endSeconds === 'number' &&
    Number.isSafeInteger(value.sampleRate) &&
    value.sampleRate === AUDIO_BUS_SAMPLE_RATE &&
    value.channels === 2 &&
    Number.isSafeInteger(value.frames) &&
    (value.frames as number) > 0 &&
    Number.isSafeInteger(value.durationUs) &&
    (value.durationUs as number) > 0 &&
    Number.isSafeInteger(value.bytes) &&
    (value.bytes as number) > 0 &&
    (value.bytes as number) <= AUDIO_BUS_MAX_PCM_BYTES &&
    typeof value.sha256 === 'string' &&
    SHA256.test(value.sha256) &&
    isRecord(value.verification)
  );
}

function verifyAudioBusOutput(
  stdout: Buffer,
  extension: string,
  expectedDurationUs: number,
): Record<string, unknown> {
  let probe: unknown;
  try {
    probe = JSON.parse(stdout.toString('utf8'));
  } catch {
    throw new RenderEncodeError('invalid_artifact', 'ffprobe returned an unreadable audio result.');
  }
  if (
    !isRecord(probe) ||
    !Array.isArray(probe.streams) ||
    probe.streams.length !== 1 ||
    !isRecord(probe.streams[0]) ||
    !isRecord(probe.format)
  )
    throw new RenderEncodeError(
      'invalid_artifact',
      'The output must contain exactly one audio stream.',
    );
  const stream = probe.streams[0];
  const format = extension === '.wav' ? 'wav' : extension === '.flac' ? 'flac' : 'm4a';
  const codec = extension === '.wav' ? 'pcm_s24le' : extension === '.flac' ? 'flac' : 'aac';
  const streamDuration = typeof stream.duration === 'string' ? Number(stream.duration) : Number.NaN;
  const formatDuration =
    typeof probe.format.duration === 'string' ? Number(probe.format.duration) : Number.NaN;
  const durationSeconds = Number.isFinite(streamDuration) ? streamDuration : formatDuration;
  const durationUs = Math.round(durationSeconds * 1_000_000);
  const toleranceUs = extension === '.m4a' ? 120_000 : 2_000;
  if (
    stream.codec_type !== 'audio' ||
    stream.codec_name !== codec ||
    stream.sample_rate !== String(AUDIO_BUS_SAMPLE_RATE) ||
    stream.channels !== 2 ||
    !Number.isSafeInteger(durationUs) ||
    Math.abs(durationUs - expectedDurationUs) > toleranceUs
  )
    throw new RenderEncodeError(
      'invalid_artifact',
      'The encoded audio stream does not match its requested format and saved range.',
    );
  return {
    container: format,
    codec,
    sampleRate: AUDIO_BUS_SAMPLE_RATE,
    channels: 2,
    durationUs,
    durationErrorUs: durationUs - expectedDurationUs,
  };
}

function isVerifiedPngSequenceRender(value: unknown): value is VerifiedPngSequenceRender {
  if (!isRecord(value)) return false;
  return (
    value.version === 1 &&
    value.kind === 'png-sequence' &&
    typeof value.projectId === 'string' &&
    ID.test(value.projectId) &&
    typeof value.revision === 'string' &&
    value.revision.length > 0 &&
    value.revision.length <= 256 &&
    value.preset === 'png-sequence' &&
    Number.isSafeInteger(value.bytes) &&
    (value.bytes as number) > 0 &&
    (value.bytes as number) <= MAX_PNG_SEQUENCE_STREAM_BYTES &&
    typeof value.sha256 === 'string' &&
    SHA256.test(value.sha256) &&
    isRecord(value.verification)
  );
}

async function assertGifSourceRevision(
  databasePath: string,
  projectId: string,
  expectedRevision: string,
  folder: { readonly root: string; readonly binding: ProjectFolderBinding } | undefined,
  sqlitePath: string | undefined,
  label = 'GIF',
): Promise<void> {
  if (folder === undefined) {
    const current = readSavedProjectHead(databasePath, projectId);
    if (current?.revision !== expectedRevision)
      throw new RenderEncodeError(
        'project_head_stale',
        `The saved project changed during ${label} rendering.`,
        1,
        current?.revision,
      );
    return;
  }
  const selected = await openSelectedFolder(
    folderProfile(sqlitePath).catalogPath,
    projectId,
    folder.root,
    'read-only',
  );
  if (selected === undefined)
    throw new RenderEncodeError(
      'project_head_stale',
      `The saved project folder changed during ${label} rendering.`,
    );
  try {
    const currentBinding = captureProjectFolderBinding(selected);
    if (!currentBinding.ok || !sameProjectFolderBinding(folder.binding, currentBinding.value))
      throw new RenderEncodeError(
        'project_head_stale',
        `The saved project folder changed during ${label} rendering.`,
      );
    const lifecycle = await withProjectFolderOperation(selected, projectId, false, (db) =>
      readSavedProjectLifecycleFromDatabase(db, projectId),
    );
    if (
      !lifecycle.ok ||
      lifecycle.value.kind !== 'found' ||
      lifecycle.value.state !== 'active' ||
      lifecycle.value.head.revision !== expectedRevision
    )
      throw new RenderEncodeError(
        'project_head_stale',
        `The saved project changed during ${label} rendering.`,
        1,
        lifecycle.ok && lifecycle.value.kind === 'found'
          ? lifecycle.value.head.revision
          : undefined,
      );
  } finally {
    await selected.close();
  }
}

function isBoundedGifSource(
  value: unknown,
  expectedFrameRate: number,
): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const width = value.width;
  const height = value.height;
  const frames = value.decodedFrames;
  const durationUs = value.durationUs;
  const frameRate = value.frameRate;
  return (
    value.container === 'mp4' &&
    value.videoCodec === 'h264' &&
    value.audioCodec === 'aac' &&
    Number.isSafeInteger(width) &&
    (width as number) > 0 &&
    Number.isSafeInteger(height) &&
    (height as number) > 0 &&
    (width as number) * (height as number) <= MAX_GIF_PIXELS &&
    Number.isSafeInteger(frames) &&
    (frames as number) > 0 &&
    (frames as number) <= MAX_GIF_FRAMES &&
    Number.isSafeInteger(durationUs) &&
    (durationUs as number) > 0 &&
    (durationUs as number) <= MAX_GIF_DURATION_US &&
    typeof frameRate === 'number' &&
    Number.isFinite(frameRate) &&
    Math.abs(frameRate - expectedFrameRate) <= 1e-9 &&
    frameRate <= 100 &&
    Number.isSafeInteger(value.decodedAudioFrames) &&
    (value.decodedAudioFrames as number) > 0
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseGifMetadata(bytes: Buffer): ParsedGifMetadata {
  if (bytes.length < 13 || !['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6)))
    throw new Error('GIF header is invalid.');
  let offset = 6;
  const requireBytes = (count: number) => {
    if (!Number.isSafeInteger(count) || count < 0 || offset + count > bytes.length)
      throw new Error('GIF block is truncated.');
  };
  const readByte = () => {
    requireBytes(1);
    return bytes[offset++]!;
  };
  const readU16 = () => {
    requireBytes(2);
    const value = bytes.readUInt16LE(offset);
    offset += 2;
    return value;
  };
  const skip = (count: number) => {
    requireBytes(count);
    offset += count;
  };
  const skipSubBlocks = (readPrefix = 0): Buffer => {
    const prefix: number[] = [];
    while (true) {
      const length = readByte();
      if (length === 0) return Buffer.from(prefix);
      requireBytes(length);
      for (let index = 0; index < length && prefix.length < readPrefix; index += 1)
        prefix.push(bytes[offset + index]!);
      skip(length);
    }
  };

  const width = readU16();
  const height = readU16();
  const screenPacked = readByte();
  skip(2);
  if (width < 1 || height < 1 || width * height > MAX_GIF_PIXELS)
    throw new Error('GIF dimensions exceed the supported 1080p bound.');
  if ((screenPacked & 0x80) !== 0) skip(3 * (1 << ((screenPacked & 0x07) + 1)));

  const delays: number[] = [];
  let pendingDelay: number | undefined;
  let loopCount: number | undefined;
  let sawTrailer = false;
  while (offset < bytes.length) {
    const tag = readByte();
    if (tag === 0x3b) {
      sawTrailer = true;
      break;
    }
    if (tag === 0x21) {
      const label = readByte();
      if (label === 0xf9) {
        if (pendingDelay !== undefined || readByte() !== 4)
          throw new Error('GIF graphic control extension is invalid.');
        readByte(); // packed control flags
        pendingDelay = readU16();
        readByte(); // transparent palette index
        if (readByte() !== 0) throw new Error('GIF graphic control terminator is missing.');
        continue;
      }
      if (label === 0xff) {
        const appLength = readByte();
        requireBytes(appLength);
        const app = bytes.toString('ascii', offset, offset + appLength);
        skip(appLength);
        const payload = skipSubBlocks(app === 'NETSCAPE2.0' ? 3 : 0);
        if (app === 'NETSCAPE2.0') {
          if (loopCount !== undefined || payload.length < 3 || payload[0] !== 1)
            throw new Error('GIF Netscape loop extension is invalid.');
          loopCount = payload[1]! + 256 * payload[2]!;
        }
        continue;
      }
      skipSubBlocks();
      continue;
    }
    if (tag !== 0x2c) throw new Error('GIF contains an unknown block.');
    const left = readU16();
    const top = readU16();
    const frameWidth = readU16();
    const frameHeight = readU16();
    const imagePacked = readByte();
    if (
      pendingDelay === undefined ||
      frameWidth < 1 ||
      frameHeight < 1 ||
      left + frameWidth > width ||
      top + frameHeight > height ||
      delays.length >= MAX_GIF_FRAMES
    )
      throw new Error('GIF frame geometry or delay is invalid.');
    if ((imagePacked & 0x80) !== 0) skip(3 * (1 << ((imagePacked & 0x07) + 1)));
    readByte(); // LZW minimum code size
    skipSubBlocks();
    delays.push(pendingDelay);
    pendingDelay = undefined;
  }
  if (!sawTrailer || offset !== bytes.length || pendingDelay !== undefined || delays.length === 0)
    throw new Error('GIF trailer or frame sequence is invalid.');
  if (delays.some((delay) => !Number.isSafeInteger(delay) || delay < 1 || delay > 65_535))
    throw new Error('GIF frame delays are outside the supported centisecond range.');
  return { width, height, frameCount: delays.length, frameDelaysCentiseconds: delays, loopCount };
}

export function verifyGifArtifact(
  metadata: ParsedGifMetadata,
  probeValue: unknown,
  expected: {
    readonly width: number;
    readonly height: number;
    readonly decodedFrames: number;
    readonly durationUs: number;
    readonly frameRate: number;
    readonly frameRateNumerator: number;
    readonly frameRateDenominator: number;
  },
): VerifiedGifArtifact {
  const probe = isRecord(probeValue) ? probeValue : undefined;
  const streams = probe !== undefined && Array.isArray(probe.streams) ? probe.streams : [];
  const stream = isRecord(streams[0]) ? streams[0] : undefined;
  const format = probe !== undefined && isRecord(probe.format) ? probe.format : undefined;
  const numeric = (value: unknown): number | undefined => {
    const parsed =
      typeof value === 'number'
        ? value
        : typeof value === 'string' && value.trim()
          ? Number(value)
          : Number.NaN;
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  const decodedFrames = numeric(stream?.nb_read_frames);
  const width = numeric(stream?.width);
  const height = numeric(stream?.height);
  const durationSeconds = numeric(format?.duration ?? stream?.duration);
  if (
    stream?.codec_name !== 'gif' ||
    decodedFrames !== expected.decodedFrames ||
    width !== expected.width ||
    height !== expected.height ||
    metadata.frameCount !== expected.decodedFrames ||
    metadata.width !== expected.width ||
    metadata.height !== expected.height ||
    metadata.loopCount !== 0 ||
    durationSeconds === undefined ||
    durationSeconds <= 0
  )
    throw new Error(
      'decoded stream, dimensions, frame count, or infinite-loop metadata did not match.',
    );
  const delaySumCentiseconds = metadata.frameDelaysCentiseconds.reduce(
    (sum, delay) => sum + delay,
    0,
  );
  const durationUs = Math.round(durationSeconds * 1_000_000);
  const videoCadenceDurationUs = Math.round(
    (expected.decodedFrames * 1_000_000 * expected.frameRateDenominator) /
      expected.frameRateNumerator,
  );
  const durationErrorUs = Math.abs(durationUs - videoCadenceDurationUs);
  if (
    delaySumCentiseconds <= 0 ||
    Math.abs(delaySumCentiseconds * 10_000 - videoCadenceDurationUs) > 10_000 ||
    Math.abs(durationUs - delaySumCentiseconds * 10_000) > 10_000 ||
    durationErrorUs > 10_000
  )
    throw new Error(
      'GIF centisecond delays differ from the saved range by more than one centisecond.',
    );
  return {
    container: 'gif',
    width: expected.width,
    height: expected.height,
    decodedFrames: expected.decodedFrames,
    frameRate: expected.frameRate,
    durationUs,
    videoCadenceDurationUs,
    sourceContainerDurationUs: expected.durationUs,
    durationErrorUs,
    frameDelaysCentiseconds: metadata.frameDelaysCentiseconds,
    delaySumCentiseconds,
    loopCount: 0,
    infiniteLoop: true,
    audioPreserved: false,
    transparencyPreserved: false,
  };
}

function runRenderMediaTool(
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
    }, RENDER_MEDIA_TOOL_TIMEOUT_MS);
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
      if (stderrLength >= RENDER_MEDIA_STDERR_LIMIT) return;
      const retained = chunk.subarray(0, RENDER_MEDIA_STDERR_LIMIT - stderrLength);
      stderr.push(Buffer.from(retained));
      stderrLength += retained.length;
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        reject(signal.reason ?? new Error('The render was cancelled.'));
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
        reject(new Error(`${command} returned too much output.`));
        return;
      }
      if (code !== 0) {
        reject(
          new Error(`${command} failed: ${Buffer.concat(stderr).toString('utf8').slice(0, 500)}`),
        );
        return;
      }
      resolve(Buffer.concat(stdout, stdoutLength));
    });
  });
}

export function resolveHeadlessRenderRuntime(): WindowsRenderRuntime {
  const runtime = resolveWindowsRenderRuntime(import.meta.url);
  if (runtime === undefined)
    throw new RenderEncodeError(
      'encoder_unavailable',
      'The renderer is unavailable. Run this command from a supported JOY Media package.',
    );
  return runtime;
}

export async function runHeadlessRenderer(
  runtime: WindowsRenderRuntime,
  requestPath: string,
  signal?: AbortSignal,
): Promise<number | null> {
  signal?.throwIfAborted();
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'production' };
  delete env['ELECTRON_RUN_AS_NODE'];
  const parentPipe = process.platform === 'linux';
  const windowsLifeline =
    process.platform === 'win32'
      ? await createWindowsRenderLifeline(dirname(requestPath))
      : undefined;
  if (signal?.aborted) {
    await windowsLifeline?.close();
    signal.throwIfAborted();
  }
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(
      runtime.executable,
      [
        ...runtime.args,
        '--joy-media-render-request=' + requestPath,
        ...(parentPipe ? ['--joy-media-parent-pipe'] : []),
        ...(windowsLifeline ? ['--joy-media-parent-socket'] : []),
      ],
      {
        env,
        shell: false,
        windowsHide: true,
        detached: process.platform === 'linux',
        stdio: parentPipe ? ['pipe', 'ignore', 'ignore'] : 'ignore',
      },
    );
  } catch (error) {
    await windowsLifeline?.close();
    throw error;
  }
  if (windowsLifeline && child.pid !== undefined) windowsLifeline.setChildPid(child.pid);
  let stopped = false;
  let forced = false;
  let forceTimer: ReturnType<typeof setTimeout> | undefined;
  const cleanupFailure = () =>
    new RenderEncodeError(
      'renderer_cleanup_unconfirmed',
      'The renderer did not confirm that its local processes stopped.' +
        (process.platform === 'linux' && forced
          ? ' A detached native AAC encoder may still be running.'
          : ''),
    );
  child.stdin?.on('error', () => undefined);
  const interrupt = () => {
    if (stopped) return;
    stopped = true;
    if ((parentPipe && child.stdin) || windowsLifeline) {
      if (parentPipe) child.stdin?.end();
      windowsLifeline?.disconnect();
      forceTimer = setTimeout(() => {
        // Once Node has observed the leader exit, its ID could be reused.
        if (child.exitCode !== null || child.signalCode !== null) return;
        forced = true;
        if (process.platform === 'linux') {
          // The Linux renderer was spawned detached, so its PID identifies its own group.
          // Native AAC uses a separate detached group and is not covered by this signal.
          // Never pass -1 or 0 to kill: those have broader process-selection semantics.
          if (
            child.pid !== undefined &&
            Number.isSafeInteger(child.pid) &&
            child.pid > 1 &&
            child.pid !== process.pid
          ) {
            try {
              process.kill(-child.pid, 'SIGKILL');
              return;
            } catch {
              // Fall back to the owned child handle if the group cannot be signalled.
            }
          }
          child.kill('SIGKILL');
        } else child.kill();
      }, 10_000);
    } else {
      forced = true;
      child.kill();
    }
  };
  const timer = setTimeout(interrupt, 5 * 60_000);
  if (signal === undefined) {
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', interrupt);
  } else {
    signal.addEventListener('abort', interrupt, { once: true });
    if (signal.aborted) interrupt();
  }
  try {
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    }).catch((error: unknown) => {
      if (stopped) throw cleanupFailure();
      throw error;
    });
    if (stopped) {
      let confirmed = false;
      if ((parentPipe || windowsLifeline) && !forced && child.signalCode === null) {
        try {
          const receiptPath = join(dirname(requestPath), 'result.json');
          if ((await outputState(receiptPath)) !== 'file' || (await lstat(receiptPath)).size > 8192)
            throw new Error('Invalid shutdown receipt.');
          const receipt: unknown = JSON.parse(await readFile(receiptPath, 'utf8'));
          const receiptHasCleanupError =
            typeof receipt === 'object' &&
            receipt !== null &&
            'code' in receipt &&
            receipt.code === 'renderer_cleanup_unconfirmed';
          confirmed =
            typeof receipt === 'object' &&
            receipt !== null &&
            'version' in receipt &&
            receipt.version === 1 &&
            !receiptHasCleanupError &&
            (process.platform === 'linux'
              ? 'localProcessesStopped' in receipt && receipt.localProcessesStopped === true
              : // The authenticated renderer may have failed cleanly before the
                // cancellation reached it; its completed cleanup is still proof.
                windowsLifeline?.confirmed() === true &&
                typeof status === 'number' &&
                'kind' in receipt &&
                receipt.kind === 'error' &&
                'code' in receipt &&
                typeof receipt.code === 'string' &&
                /^[a-z][a-z0-9_]{0,63}$/u.test(receipt.code) &&
                (receipt.code === 'renderer_stopped' ||
                  ('localProcessesStopped' in receipt && receipt.localProcessesStopped === true)));
        } catch {
          // A missing or unreadable receipt cannot confirm child cleanup.
        }
      }
      if (!confirmed) throw cleanupFailure();
    }
    if (stopped)
      throw new RenderEncodeError('cancelled', 'The render was stopped before publication.', 130);
    if (windowsLifeline && !windowsLifeline.confirmed())
      throw new RenderEncodeError(
        'renderer_failed',
        'The renderer did not confirm its parent connection.',
      );
    return status;
  } finally {
    clearTimeout(timer);
    if (forceTimer) clearTimeout(forceTimer);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    signal?.removeEventListener('abort', interrupt);
    await windowsLifeline?.close();
  }
}
