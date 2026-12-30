import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { statSync, type BigIntStats } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, realpath, link, rename, unlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';

function isExistingDirectory(candidate: string | undefined): candidate is string {
  if (typeof candidate !== 'string' || candidate.trim().length === 0) return false;
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

export function resolveDefaultExportDirectory(input: {
  readonly lastExportDirectory?: string | undefined;
  readonly activeProjectFolderRoot?: string | undefined;
  readonly configuredProjectsRoot?: string | undefined;
  readonly downloadsDirectory: string;
}): string {
  if (isExistingDirectory(input.lastExportDirectory)) return input.lastExportDirectory;
  if (
    typeof input.activeProjectFolderRoot === 'string' &&
    input.activeProjectFolderRoot.length > 0
  ) {
    const parent = dirname(resolve(input.activeProjectFolderRoot));
    if (isExistingDirectory(parent)) return parent;
  }
  if (isExistingDirectory(input.configuredProjectsRoot)) return input.configuredProjectsRoot;
  return input.downloadsDirectory;
}

export interface VerifiedExportSource {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

const run = promisify(execFile);
const LINK_UNAVAILABLE = new Set(['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EPERM']);

export class NativeExportDestinationUnverified extends Error {}
export class NativeExportDestinationUnsupported extends Error {}

async function moveWindowsFileWithoutReplacement(stage: string, target: string): Promise<void> {
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const powerShell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // Same-directory .NET File.Move performs a Windows rename without replacing the target.
  // Never interpolate either user-selected path into the command.
  const script = [
    '$ErrorActionPreference = "Stop"',
    'try { [IO.File]::Move($env:JOY_EXPORT_STAGE, $env:JOY_EXPORT_DESTINATION) }',
    'catch {',
    '  $cause = $_.Exception.GetBaseException()',
    '  if (($cause.HResult -band 65535) -in 80,183) { exit 17 }',
    '  exit 1',
    '}',
  ].join('\n');
  try {
    await run(powerShell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { SystemRoot: systemRoot, JOY_EXPORT_STAGE: stage, JOY_EXPORT_DESTINATION: target },
      windowsHide: true,
      timeout: 15_000,
      maxBuffer: 8 * 1024,
    });
  } catch (error) {
    if ((error as { code?: unknown }).code === 17)
      throw Object.assign(new Error('The destination already exists.'), { code: 'EEXIST' });
    throw error;
  }
}

async function movePosixFileWithoutReplacement(stage: string, target: string): Promise<void> {
  // Primary publication uses atomic hardlink (`link`); this EXDEV fallback runs only on POSIX
  // when `stage` is already a verified, fsynced sibling temp file in the destination directory.
  try {
    await lstat(target);
    throw Object.assign(new Error('The destination already exists.'), { code: 'EEXIST' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await rename(stage, target);
}

/** Publish a verified copy to a newly selected name. The parent must be user-controlled. */
export async function publishVerifiedMp4(
  source: VerifiedExportSource,
  destination: string,
  createLink = link,
): Promise<void> {
  if (
    !isAbsolute(destination) ||
    extname(destination).toLowerCase() !== '.mp4' ||
    /[<>:"/\\|?*]/u.test(basename(destination))
  )
    throw new Error('Choose an MP4 destination.');
  const selectedParent = dirname(resolve(destination));
  const directory = await realpath(selectedParent);
  const target = join(directory, basename(destination));
  const parent = await lstat(directory, { bigint: true });
  const stage = join(directory, '.joy-export-' + randomUUID() + '.part');
  const same = (a: { dev: bigint; ino: bigint; birthtimeNs: bigint }, b: typeof a) =>
    a.ino !== 0n && a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
  let staged: BigIntStats | undefined;
  let input;
  let output;
  let published;
  let destinationMayExist = false;
  try {
    const named = await lstat(source.path, { bigint: true });
    if (!named.isFile() || named.size !== BigInt(source.bytes))
      throw new Error('The verified export source is unavailable.');
    input = await open(source.path, 'r');
    if (!same(named, await input.stat({ bigint: true })))
      throw new Error('The verified export source changed.');
    output = await open(stage, 'wx+', 0o600);
    staged = await output.stat({ bigint: true });
    const data = Buffer.allocUnsafe(Math.min(source.bytes, 1024 * 1024));
    let offset = 0;
    while (offset < source.bytes) {
      const { bytesRead } = await input.read(
        data,
        0,
        Math.min(data.length, source.bytes - offset),
        offset,
      );
      if (bytesRead === 0) throw new Error('The verified export source changed.');
      let copied = 0;
      while (copied < bytesRead) {
        const { bytesWritten } = await output.write(
          data,
          copied,
          bytesRead - copied,
          offset + copied,
        );
        if (bytesWritten === 0) throw new Error('The export copy could not be written.');
        copied += bytesWritten;
      }
      offset += bytesRead;
    }
    await output.sync();
    const hashFile = async (file: FileHandle): Promise<string> => {
      const hash = createHash('sha256');
      let position = 0;
      while (position < source.bytes) {
        const { bytesRead } = await file.read(
          data,
          0,
          Math.min(data.length, source.bytes - position),
          position,
        );
        if (bytesRead === 0) throw new Error('The export copy could not be verified.');
        hash.update(data.subarray(0, bytesRead));
        position += bytesRead;
      }
      return hash.digest('hex');
    };
    const digest = await hashFile(output);
    const closedVersion = await output.stat({ bigint: true });
    if (digest !== source.sha256 || closedVersion.size !== BigInt(source.bytes))
      throw new Error('The export copy could not be verified.');
    await output.close();
    output = undefined;
    const namedStage = await lstat(stage, { bigint: true });
    if (
      (await realpath(selectedParent)) !== directory ||
      !same(parent, await lstat(directory, { bigint: true })) ||
      !same(staged, namedStage) ||
      namedStage.size !== closedVersion.size ||
      namedStage.ctimeNs !== closedVersion.ctimeNs ||
      namedStage.mtimeNs !== closedVersion.mtimeNs
    )
      throw new Error('The export destination changed.');
    try {
      await createLink(stage, target);
      destinationMayExist = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!LINK_UNAVAILABLE.has(code)) throw error;
      if (process.platform !== 'win32' && code !== 'EXDEV') {
        throw new NativeExportDestinationUnsupported();
      }
      if (
        (await realpath(selectedParent)) !== directory ||
        !same(parent, await lstat(directory, { bigint: true }))
      )
        throw new Error('The export destination changed.');
      if (process.platform === 'win32') {
        destinationMayExist = true;
        try {
          await moveWindowsFileWithoutReplacement(stage, target);
        } catch (moveError) {
          if ((moveError as NodeJS.ErrnoException).code === 'EEXIST') destinationMayExist = false;
          throw moveError;
        }
      } else {
        if (!same(staged, await lstat(stage, { bigint: true }))) {
          throw new Error('The export destination changed.');
        }
        await movePosixFileWithoutReplacement(stage, target);
        destinationMayExist = true;
      }
    }
    published = await open(destination, 'r');
    const before = await published.stat({ bigint: true });
    if (!same(staged, before) || before.size !== closedVersion.size)
      throw new Error('The saved export could not be verified.');
    const savedDigest = await hashFile(published);
    const saved = await lstat(destination, { bigint: true });
    if (
      (await realpath(selectedParent)) !== directory ||
      !same(parent, await lstat(directory, { bigint: true })) ||
      !same(before, saved) ||
      saved.size !== before.size ||
      saved.ctimeNs !== before.ctimeNs ||
      saved.mtimeNs !== before.mtimeNs ||
      savedDigest !== source.sha256
    )
      throw new Error('The saved export could not be verified.');
  } catch (error) {
    if (destinationMayExist) throw new NativeExportDestinationUnverified();
    throw error;
  } finally {
    await published?.close().catch(() => undefined);
    await output?.close().catch(() => undefined);
    await input?.close().catch(() => undefined);
    try {
      if (
        staged &&
        same(parent, await lstat(directory, { bigint: true })) &&
        same(staged, await lstat(stage, { bigint: true }))
      )
        await unlink(stage);
    } catch {
      // A replaced staging path is not ours to delete.
    }
  }
}
