import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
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
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSavedProjectHead } from '@joy-media/project-persistence/desktop';
import type { CliFlags } from '../cli.js';
import { getDefaultSqlitePath } from '../utils/config.js';
import { logError, logSuccess, printJson } from '../utils/logger.js';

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

interface SavedEncode {
  readonly intent: string;
  readonly stagingDirectory: string;
  readonly result: VerifiedEncode;
}

class RenderEncodeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

export async function handleRenderEncodeCommand(args: string[], flags: CliFlags): Promise<number> {
  try {
    const record = await encodeCommand(args, flags);
    if (flags.json) printJson(record);
    else logSuccess(`Encoded and fully decoded ${record.output} (${record.sha256}).`);
    return 0;
  } catch (error) {
    const failure =
      error instanceof RenderEncodeError
        ? error
        : new RenderEncodeError('encode_failed', 'The MP4 could not be encoded or published.');
    if (flags.json)
      printJson({ version: 1, kind: 'error', code: failure.code, message: failure.message });
    else logError(failure.message);
    return failure.exitCode;
  }
}

async function encodeCommand(args: string[], flags: CliFlags) {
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
  const requestedOutput = resolve(userOutput);
  const parentPath = await realpath(dirname(requestedOutput)).catch(() => undefined);
  if (parentPath === undefined)
    throw new RenderEncodeError('invalid_output', 'The output directory does not exist.');
  const output = join(parentPath, basename(requestedOutput));
  const intent = JSON.stringify({ databasePath, projectId, preset: encoderPreset, output });
  const receiptDirectory = join(dirname(databasePath), 'encode-receipts');
  const receiptPath =
    key === undefined
      ? undefined
      : join(receiptDirectory, createHash('sha256').update(key).digest('hex') + '.json');

  if (receiptPath !== undefined) {
    const prior = await readSavedEncode(receiptPath);
    if (prior !== undefined) {
      if (prior.intent !== intent)
        throw new RenderEncodeError(
          'request_conflict',
          'This render key already names a different request.',
        );
      const current = await outputState(output);
      if (current !== 'missing') {
        if (current !== 'file' || !(await artifactMatches(output, prior.result)))
          throw new RenderEncodeError(
            'artifact_changed',
            'The original output no longer matches this render key.',
          );
      } else {
        const staged = join(prior.stagingDirectory, 'encoded.mp4');
        if (
          dirname(prior.stagingDirectory) !== parentPath ||
          !basename(prior.stagingDirectory).startsWith(RENDER_DIR_PREFIX) ||
          (await realpath(prior.stagingDirectory).catch(() => undefined)) !==
            prior.stagingDirectory ||
          !(await artifactMatches(staged, prior.result))
        )
          throw new RenderEncodeError(
            'artifact_missing',
            'The original verified output is unavailable.',
          );
        await publish(staged, output, false);
      }
      return { ...prior.result, output, mediaProduced: true as const };
    }
  }

  const head = readSavedProjectHead(databasePath, projectId);
  if (head === undefined)
    throw new RenderEncodeError('project_missing', 'The saved native project was not found.');
  const current = await outputState(output);
  if (current === 'unsupported' || (current === 'file' && !flags.replace)) {
    throw new RenderEncodeError(
      'output_exists',
      'Choose a new file or use --replace for an existing regular file.',
    );
  }

  const runtime = resolveRuntime();
  const directory = await mkdtemp(join(parentPath, RENDER_DIR_PREFIX));
  let keepRecoveryFiles = false;
  try {
    const requestPath = join(directory, 'request.json');
    await writeFile(
      requestPath,
      JSON.stringify({
        version: 1,
        databasePath,
        projectId,
        expectedRevision: head.revision,
        preset: encoderPreset,
      }),
      { flag: 'wx' },
    );
    const exit = await runRenderer(runtime, requestPath);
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
    if (receiptPath !== undefined) {
      await mkdir(receiptDirectory, { recursive: true });
      const candidate = await mkdtemp(join(receiptDirectory, '.receipt-'));
      const draft = join(candidate, 'receipt.json');
      try {
        await writeFile(draft, JSON.stringify({ intent, stagingDirectory: directory, result }), {
          flag: 'wx',
        });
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
    await publish(staged, output, flags.replace === true);
    keepRecoveryFiles = false;
    return { ...result, output, mediaProduced: true as const };
  } finally {
    if (!keepRecoveryFiles)
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function publish(staged: string, output: string, replace: boolean): Promise<void> {
  const current = await outputState(output);
  if (current === 'unsupported' || (current === 'file' && !replace))
    throw new RenderEncodeError('output_exists', 'The output already exists.');
  try {
    if (replace && current === 'file') await rename(staged, output);
    else await link(staged, output);
  } catch {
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

async function artifactMatches(path: string, expected: VerifiedEncode): Promise<boolean> {
  if ((await outputState(path)) !== 'file' || (await lstat(path)).size !== expected.bytes)
    return false;
  const file = await open(path, 'r');
  try {
    const header = Buffer.alloc(8);
    const { bytesRead } = await file.read(header, 0, header.byteLength, 0);
    if (bytesRead !== header.byteLength || header.toString('ascii', 4) !== 'ftyp') return false;
    const hash = createHash('sha256');
    for await (const chunk of file.createReadStream({ autoClose: false, start: 0 }))
      hash.update(chunk);
    return hash.digest('hex') === expected.sha256;
  } finally {
    await file.close();
  }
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
  const message =
    result !== null &&
    typeof result === 'object' &&
    'message' in result &&
    typeof result.message === 'string'
      ? result.message.replace(/\p{C}/gu, ' ').slice(0, 240)
      : 'The renderer could not verify a complete MP4.';
  throw new RenderEncodeError('renderer_failed', message);
}

interface Runtime {
  readonly executable: string;
  readonly args: readonly string[];
}

function resolveRuntime(): Runtime {
  const testApplication = process.env.JOY_MEDIA_TEST_RENDER_APP;
  const testExecutable = process.env.JOY_MEDIA_TEST_RENDER_ELECTRON;
  if (
    testApplication &&
    testExecutable &&
    isAbsolute(testApplication) &&
    isAbsolute(testExecutable) &&
    existsSync(join(testApplication, 'renderer', 'headless-render.html')) &&
    existsSync(testExecutable)
  )
    return { executable: testExecutable, args: [testApplication] };
  const appRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  if (process.versions.electron && existsSync(join(appRoot, 'renderer', 'headless-render.html')))
    return { executable: process.execPath, args: [] };
  throw new RenderEncodeError(
    'encoder_unavailable',
    'Run render encode from the JOY Media Windows package.',
  );
}

async function runRenderer(runtime: Runtime, requestPath: string): Promise<number | null> {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'production' };
  delete env['ELECTRON_RUN_AS_NODE'];
  const child = spawn(
    runtime.executable,
    [...runtime.args, '--joy-media-render-request=' + requestPath],
    {
      env,
      shell: false,
      windowsHide: true,
      stdio: 'ignore',
    },
  );
  const interrupt = () => {
    stopped = true;
    child.kill();
  };
  let stopped = false;
  const timer = setTimeout(interrupt, 5 * 60_000);
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (stopped)
      throw new RenderEncodeError('cancelled', 'The render was stopped before publication.', 130);
    return status;
  } finally {
    clearTimeout(timer);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}
