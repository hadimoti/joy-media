import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rm,
  rmdir,
  stat,
  type FileHandle,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LocalDatabase } from '../store/local-database.js';
import { createJobOrchestrator } from './job-orchestrator.js';
import { startLocalJobApi, MAX_LOCAL_SOURCE_BYTES } from './local-job-api.js';
import { localWorkerEnv, type LocalWorkerRoute } from './worker-env.js';

export function oneShotWorkerEnv(
  inherited: NodeJS.ProcessEnv,
  route: LocalWorkerRoute,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {};
  const inheritedKeys =
    platform === 'win32'
      ? ['PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'SYSTEMROOT', 'WINDIR']
      : ['PATH', 'LANG', 'LC_ALL', 'TMPDIR'];
  for (const key of inheritedKeys) if (inherited[key] !== undefined) safe[key] = inherited[key];
  return {
    ...localWorkerEnv(safe, route),
    HOME: route.workerRoot,
    ...(platform === 'win32' ? { USERPROFILE: route.workerRoot } : {}),
    JOY_MEDIA_HOME: join(route.workerRoot, 'home'),
  };
}

export async function validateThumbnailPaths(source: string, output: string): Promise<void> {
  const sourcePath = resolve(source);
  const outputPath = resolve(output);
  if ((await realpath(sourcePath)) !== sourcePath)
    throw new Error('Source must not traverse a symlink');
  const info = await lstat(sourcePath);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.size < 12 ||
    info.size > MAX_LOCAL_SOURCE_BYTES
  )
    throw new Error('Source must be a bounded regular MP4 file');
  if ((await realpath(dirname(outputPath))) !== dirname(outputPath))
    throw new Error('Output parent must not traverse a symlink');
  if (!(await stat(dirname(outputPath))).isDirectory())
    throw new Error('Output parent must be an existing directory');
  try {
    await lstat(outputPath);
    throw new Error('Output already exists');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function snapshotSource(
  source: string,
  snapshot: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const before = await lstat(source);
  const input = await open(
    source,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const info = await input.stat();
    if (
      !info.isFile() ||
      info.size < 12 ||
      info.size > MAX_LOCAL_SOURCE_BYTES ||
      info.dev !== before.dev ||
      info.ino !== before.ino
    )
      throw new Error('Source must be a bounded regular MP4 file');
    const output = await open(snapshot, 'wx', 0o600);
    try {
      let position = 0;
      const buffer = Buffer.alloc(256 * 1024);
      let header = Buffer.alloc(0);
      while (position < info.size) {
        signal.throwIfAborted();
        const { bytesRead } = await input.read(
          buffer,
          0,
          Math.min(buffer.length, info.size - position),
          position,
        );
        if (bytesRead === 0) throw new Error('Source changed during admission');
        if (position === 0) header = Buffer.from(buffer.subarray(0, Math.min(bytesRead, 12)));
        let written = 0;
        while (written < bytesRead) {
          signal.throwIfAborted();
          written += (await output.write(buffer, written, bytesRead - written)).bytesWritten;
        }
        position += bytesRead;
      }
      const after = await input.stat();
      if (
        after.size !== info.size ||
        after.mtimeMs !== info.mtimeMs ||
        after.ctimeMs !== info.ctimeMs ||
        header.toString('ascii', 4, 8) !== 'ftyp'
      )
        throw new Error('Source changed during admission or is not MP4');
      signal.throwIfAborted();
    } finally {
      await output.close();
    }
  } finally {
    await input.close();
  }
}

export interface OutputDirectory {
  handle: FileHandle;
  parent: string;
  dev: number;
  ino: number;
}

export async function admitOutputDirectory(output: string): Promise<OutputDirectory> {
  const parent = dirname(resolve(output));
  if ((await realpath(parent)) !== parent)
    throw new Error('Output parent must not traverse a symlink');
  const before = await lstat(parent);
  if (!before.isDirectory()) throw new Error('Output parent must be a directory');
  const handle = await open(
    parent,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const actual = await handle.stat();
    if (!actual.isDirectory() || actual.dev !== before.dev || actual.ino !== before.ino)
      throw new Error('Output parent changed');
    const proc = await stat(`/proc/self/fd/${handle.fd}`);
    if (proc.dev !== actual.dev || proc.ino !== actual.ino)
      throw new Error('Descriptor-relative output unavailable');
    return { handle, parent, dev: actual.dev, ino: actual.ino };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function verifyOutputDirectory(directory: OutputDirectory): Promise<void> {
  const current = await lstat(directory.parent);
  if (
    !current.isDirectory() ||
    current.dev !== directory.dev ||
    current.ino !== directory.ino ||
    (await realpath(directory.parent)) !== directory.parent
  )
    throw new Error('Output parent changed');
}

export async function publishVerified(
  output: string,
  bytes: Buffer,
  signal: AbortSignal,
  admitted?: OutputDirectory,
): Promise<void> {
  const directory = admitted ?? (await admitOutputDirectory(output));
  const anchored = `/proc/self/fd/${directory.handle.fd}`;
  const stageDir = join(anchored, `.joy-thumbnail-${randomBytes(16).toString('hex')}`);
  const stage = join(stageDir, 'output');
  let created = false;
  try {
    signal.throwIfAborted();
    await verifyOutputDirectory(directory);
    await mkdir(stageDir, { mode: 0o700 });
    created = true;
    const file = await open(stage, 'wx', 0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await verifyOutputDirectory(directory);
    signal.throwIfAborted();
    await link(stage, join(anchored, basename(output)));
  } finally {
    try {
      if (created) {
        await rm(stage, { force: true });
        await rmdir(stageDir);
      }
    } finally {
      if (!admitted) await directory.handle.close();
    }
  }
}
class MissingMediaPrerequisites extends Error {}

export async function runThumbnail(
  source: string,
  output: string,
  signal?: AbortSignal,
): Promise<void> {
  if (process.platform !== 'linux' || process.arch !== 'x64')
    throw new Error('One-shot Worker requires Linux x64');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120_000);
  const cancel = () => controller.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) controller.abort();
  const invocation = controller.signal;
  const sourcePath = resolve(source);
  const outputPath = resolve(output);
  let outputDirectory: OutputDirectory | undefined;
  let state: string | undefined;
  let db: LocalDatabase | undefined;
  let api: Awaited<ReturnType<typeof startLocalJobApi>> | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  let groupGone = true;
  let stopped = false;
  const stopOwned = async () => {
    if (stopped) return;
    stopped = true;
    if (child?.pid) {
      const group = -child.pid;
      const alive = () => {
        try {
          process.kill(group, 0);
          return true;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code !== 'ESRCH';
        }
      };
      try {
        process.kill(group, 'SIGTERM');
      } catch {
        // A vanished process group needs no signal.
      }
      const end = Date.now() + 4000;
      while (alive() && Date.now() < end) {
        if (Date.now() >= end - 2000)
          try {
            process.kill(group, 'SIGKILL');
          } catch {
            // A vanished process group needs no signal.
          }
        await new Promise((done) => setTimeout(done, 50));
      }
      groupGone = !alive();
    }
    if (api) {
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          api.close({ force: true }),
          new Promise<never>((_, reject) => {
            closeTimer = setTimeout(() => reject(new Error('Local API did not close')), 4000);
          }),
        ]);
      } finally {
        clearTimeout(closeTimer);
      }
    }
    api = undefined;
    db?.close();
    db = undefined;
    if (!groupGone)
      throw new Error('Worker process group did not terminate; private state retained');
  };

  try {
    state = await mkdtemp(join(tmpdir(), 'joy-worker-'));
    invocation.throwIfAborted();
    await validateThumbnailPaths(source, output);
    outputDirectory = await admitOutputDirectory(outputPath);
    invocation.throwIfAborted();
    const snapshot = join(state, 'source.mp4');
    await snapshotSource(sourcePath, snapshot, invocation);
    const workerRoot = join(state, 'worker');
    await mkdir(workerRoot);
    db = new LocalDatabase({ filePath: join(state, 'jobs.sqlite') });
    const orchestrator = createJobOrchestrator({ store: db.jobDispatch });
    const ref = 'source';
    api = await startLocalJobApi({
      orchestrator,
      derivativeDirectory: join(state, 'derivatives'),
      sourceSize: async (id) => {
        if (id !== ref) throw new Error('Unknown source');
        return (await stat(snapshot)).size;
      },
      openSource: (id) => {
        if (id !== ref) throw new Error('Unknown source');
        return createReadStream(snapshot);
      },
    });
    const entry = fileURLToPath(new URL('../../worker/index.js', import.meta.url));
    child = spawn(process.execPath, [entry], {
      env: {
        ...oneShotWorkerEnv(process.env, { apiEnv: api.workerEnv, workerRoot }),
        TMPDIR: workerRoot,
        TEMP: workerRoot,
        TMP: workerRoot,
      },
      stdio: 'ignore',
      detached: true,
    });
    let failed = false;
    child.once('error', () => {
      failed = true;
    });
    child.once('exit', () => {
      failed = true;
    });
    const deadline = Date.now() + 120_000;
    while (!db.jobDispatch.presence()) {
      if (invocation.aborted || failed || Date.now() >= deadline)
        throw new Error('Worker failed to become ready');
      await new Promise((done) => setTimeout(done, 100));
    }
    if (!db.jobDispatch.presence()?.capabilities.includes('asset.thumbnail'))
      throw new MissingMediaPrerequisites(
        'Install ffmpeg and ffprobe and make both available on PATH.',
      );
    const submitted = orchestrator.submit({
      jobType: 'asset.thumbnail',
      refId: ref,
      kind: 'derivative:thumbnail',
    });
    if (!submitted.ok) throw new Error(`Worker job refused: ${submitted.code}`);
    for (;;) {
      if (invocation.aborted || failed || Date.now() >= deadline) {
        orchestrator.requestCancel(submitted.jobId);
        throw new Error('Worker job interrupted or timed out');
      }
      const job = db.jobDispatch.get(submitted.jobId);
      if (job?.status === 'failed' || job?.status === 'cancelled')
        throw new Error('Worker job failed');
      if (job?.status === 'done') {
        const receipt = job.derivative;
        if (!receipt || receipt.mimeType !== 'image/jpeg' || receipt.bytes > 50_000_000)
          throw new Error('Invalid thumbnail receipt');
        const bytes = await readFile(receipt.path);
        if (
          bytes.length !== receipt.bytes ||
          bytes[0] !== 0xff ||
          bytes[1] !== 0xd8 ||
          createHash('sha256').update(bytes).digest('hex') !== receipt.sha256
        )
          throw new Error('Invalid thumbnail bytes');
        await stopOwned();
        invocation.throwIfAborted();
        await publishVerified(outputPath, bytes, invocation, outputDirectory);
        return;
      }
      await new Promise((done) => setTimeout(done, 100));
    }
  } finally {
    try {
      await stopOwned();
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      try {
        if (state && groupGone && !api && !db) await rm(state, { recursive: true, force: true });
      } finally {
        await outputDirectory?.handle.close();
      }
    }
  }
}

export function installCancellationHandlers(
  controller: AbortController,
  events: Pick<NodeJS.EventEmitter, 'on' | 'removeListener'> = process,
): () => void {
  const cancel = () => controller.abort();
  events.on('SIGINT', cancel);
  events.on('SIGTERM', cancel);
  return () => {
    events.removeListener('SIGINT', cancel);
    events.removeListener('SIGTERM', cancel);
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const controller = new AbortController();
  const removeHandlers = installCancellationHandlers(controller);
  try {
    if (process.argv.length !== 5 || process.argv[2] !== 'thumbnail') {
      console.error('Usage: joy-worker thumbnail <source.mp4> <new-output.jpg>');
      process.exitCode = 2;
    } else
      await runThumbnail(process.argv[3]!, process.argv[4]!, controller.signal).catch(
        (error: unknown) => {
          console.error(
            error instanceof MissingMediaPrerequisites
              ? 'Install ffmpeg and ffprobe and make both available on PATH.'
              : 'Thumbnail Worker job failed; verify input, output and FFmpeg prerequisites.',
          );
          process.exitCode = 1;
        },
      );
  } finally {
    removeHandlers();
  }
}
