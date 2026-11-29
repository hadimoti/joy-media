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
  withProjectFolderOperation,
  type ProjectFolderBinding,
} from '@joy-media/project-persistence/desktop';
import type { CliFlags } from '../cli.js';
import { folderProfile, openSelectedFolder } from '../utils/project-folder-route.js';
import { CommandFailure } from '../utils/project-loader.js';
import {
  resolveWindowsRenderRuntime,
  type WindowsRenderRuntime,
} from '../utils/windows-render-runtime.js';
import { getDefaultSqlitePath } from '../utils/config.js';
import { emitStructuredCliValue, logError, logSuccess, printJson } from '../utils/logger.js';

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const RENDER_DIR_PREFIX = '.joy-render-';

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
  const key = flags.idempotencyKey;
  if (
    args.length ||
    projectId === undefined ||
    !ID.test(projectId) ||
    !userOutput?.trim() ||
    extname(userOutput).toLowerCase() !== '.mp4' ||
    !ID.test(encoderPreset) ||
    ['webm', 'prores'].includes(encoderPreset) ||
    flags.out !== undefined ||
    flags.allowMissing ||
    flags.concurrency !== undefined ||
    (key !== undefined && !ID.test(key))
  )
    throw new RenderEncodeError(
      'usage',
      'Use render encode --project <id> --preset mp4 --output <file.mp4>.',
      2,
    );

  const databasePath = resolve(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }));
  let folder: { root: string; binding: ProjectFolderBinding } | undefined;
  let folderHead: ReturnType<typeof readSavedProjectHead>;
  const selected = await openSelectedFolder(folderProfile(flags.sqlitePath).catalogPath, projectId, flags.projectFolder, 'read-only');
  if (selected !== undefined) {
    try {
      const binding = captureProjectFolderBinding(selected);
      if (!binding.ok)
        throw new CommandFailure('PROJECT_FOLDER_' + binding.code.toUpperCase().replaceAll('-', '_'), binding.message);
      const lifecycle = await withProjectFolderOperation(selected, projectId, false, (db) =>
        readSavedProjectLifecycleFromDatabase(db, projectId),
      );
      if (!lifecycle.ok)
        throw new CommandFailure('PROJECT_FOLDER_' + lifecycle.code.toUpperCase().replaceAll('-', '_'), lifecycle.message);
      if (lifecycle.value.kind !== 'found' || lifecycle.value.state !== 'active')
        throw new RenderEncodeError('project_missing', 'An active saved folder project was not found.');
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
      assertOutsideFolder(root, await canonicalProspectivePath(join(receiptParent, 'encode-receipts')));
    }
  }
  const intent = JSON.stringify({
    databasePath,
    ...(folder === undefined ? {} : { folder }),
    projectId,
    preset: encoderPreset,
    output,
    replace: flags.replace === true,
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
  }
}

function assertOutsideFolder(root: string, destination: string): void {
  const inside = relative(root, destination);
  if (!isAbsolute(inside) && inside !== '..' && !inside.startsWith('..' + sep))
    throw new RenderEncodeError('invalid_output', 'Choose an output and receipt directory outside the source project folder.');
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
    verification.container === 'mp4' &&
    verification.videoCodec === 'h264' &&
    verification.audioCodec === 'aac' &&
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
  const child = spawn(
    runtime.executable,
    [
      ...runtime.args,
      '--joy-media-render-request=' + requestPath,
      ...(process.platform === 'linux' ? ['--joy-media-parent-pipe'] : []),
    ],
    {
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform === 'linux',
      stdio: process.platform === 'linux' ? ['pipe', 'ignore', 'ignore'] : 'ignore',
    },
  );
  let stopped = false;
  let forced = false;
  let forceTimer: ReturnType<typeof setTimeout> | undefined;
  child.stdin?.on('error', () => undefined);
  const interrupt = () => {
    if (stopped) return;
    stopped = true;
    if (process.platform === 'linux' && child.stdin) {
      child.stdin.end();
      forceTimer = setTimeout(() => {
        forced = true;
        child.kill('SIGKILL');
      }, 10_000);
    } else child.kill();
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
    });
    if (stopped && process.platform === 'linux') {
      let confirmed = false;
      if (!forced) {
        try {
          const receiptPath = join(dirname(requestPath), 'result.json');
          if ((await outputState(receiptPath)) !== 'file' || (await lstat(receiptPath)).size > 8192)
            throw new Error('Invalid shutdown receipt.');
          const receipt: unknown = JSON.parse(await readFile(receiptPath, 'utf8'));
          confirmed =
            typeof receipt === 'object' &&
            receipt !== null &&
            'version' in receipt &&
            receipt.version === 1 &&
            'localProcessesStopped' in receipt &&
            receipt.localProcessesStopped === true;
        } catch {
          // A missing or unreadable receipt cannot confirm child cleanup.
        }
      }
      if (!confirmed)
        throw new RenderEncodeError(
          'renderer_cleanup_unconfirmed',
          'The renderer did not confirm that its local processes stopped.',
        );
    }
    if (stopped)
      throw new RenderEncodeError('cancelled', 'The render was stopped before publication.', 130);
    return status;
  } finally {
    clearTimeout(timer);
    if (forceTimer) clearTimeout(forceTimer);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    signal?.removeEventListener('abort', interrupt);
  }
}
