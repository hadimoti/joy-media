import { spawnSync } from 'node:child_process';
import {
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  closeSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  buildVidstabDetectFilter,
  buildVidstabTransformFilter,
  normalizeVidstabOptions,
  parseAvailableFfmpegFilters,
  type AvailableFfmpegFilters,
  type VidstabOptions,
  type VidstabResult,
} from './vidstab.js';

export interface StabilizeClipParams {
  readonly inputPath: string;
  readonly outputPath: string;
  readonly options?: VidstabOptions;
  /** Optional root directories to confine both input and output paths. */
  readonly allowedRoots?: readonly string[];
  readonly ffmpegBin?: string;
  readonly tempParentDir?: string;
  readonly timeoutMs?: number;
  readonly codecArgs?: readonly string[];
  readonly probeFilters?: () => AvailableFfmpegFilters | undefined;
}

const TRANSFORMS_FILENAME = 'transforms.trf';

function canonicalizeAllowedRoot(root: string): string {
  const resolved = resolve(root);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isRelativeWithin(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function isWithinAllowedRoots(
  candidate: string,
  allowedRoots: readonly string[] | undefined,
): boolean {
  if (!allowedRoots || allowedRoots.length === 0) return true;
  const resolvedCandidate = resolve(candidate);
  return allowedRoots.some((root) => {
    const canonicalRoot = canonicalizeAllowedRoot(root);
    return isRelativeWithin(canonicalRoot, resolvedCandidate);
  });
}

function matchingAllowedRootBase(
  candidate: string,
  allowedRoots: readonly string[] | undefined,
): { readonly baseDir: string; readonly canonicalRoot: string } | undefined {
  if (!allowedRoots || allowedRoots.length === 0) return undefined;
  const resolvedCandidate = resolve(candidate);
  for (const root of allowedRoots) {
    const resolvedRoot = resolve(root);
    const canonicalRoot = canonicalizeAllowedRoot(root);
    if (isRelativeWithin(canonicalRoot, resolvedCandidate)) {
      return { baseDir: canonicalRoot, canonicalRoot };
    }
    if (isRelativeWithin(resolvedRoot, resolvedCandidate)) {
      return { baseDir: resolvedRoot, canonicalRoot };
    }
  }
  return undefined;
}

function assertCleanPathString(value: string, label: string): void {
  if (!value || value.includes('\0') || /[\r\n]/.test(value)) {
    throw new PathRejectionError(
      'INVALID_PATH',
      `${label} path is empty or contains illegal characters`,
    );
  }
}

class PathRejectionError extends Error {
  constructor(
    readonly code: 'INVALID_PATH' | 'SYMLINK_REJECTED',
    message: string,
  ) {
    super(message);
    this.name = 'PathRejectionError';
  }
}

function assertNoSymlinkParentComponents(parentDir: string, baseDir: string | undefined): void {
  if (baseDir === undefined) {
    let parentLstat: ReturnType<typeof lstatSync>;
    try {
      parentLstat = lstatSync(parentDir);
    } catch {
      throw new PathRejectionError('INVALID_PATH', `Parent directory does not exist: ${parentDir}`);
    }
    if (parentLstat.isSymbolicLink() || !parentLstat.isDirectory()) {
      throw new PathRejectionError(
        'SYMLINK_REJECTED',
        `Parent directory must not be a symlink: ${parentDir}`,
      );
    }
    return;
  }
  const rel = relative(baseDir, parentDir);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new PathRejectionError(
      'INVALID_PATH',
      `Parent directory is outside allowed roots: ${parentDir}`,
    );
  }
  if (rel === '') return;
  let cursor = baseDir;
  for (const part of rel.split(/[\\/]+/).filter(Boolean)) {
    cursor = join(cursor, part);
    let segStat: ReturnType<typeof lstatSync>;
    try {
      segStat = lstatSync(cursor);
    } catch {
      throw new PathRejectionError(
        'INVALID_PATH',
        `Parent directory component does not exist: ${cursor}`,
      );
    }
    if (segStat.isSymbolicLink()) {
      throw new PathRejectionError(
        'SYMLINK_REJECTED',
        `Parent directory must not be a symlink: ${cursor}`,
      );
    }
    if (!segStat.isDirectory()) {
      throw new PathRejectionError(
        'INVALID_PATH',
        `Parent path component is not a directory: ${cursor}`,
      );
    }
  }
}

function verifyConfinedRegularInput(
  inputPath: string,
  allowedRoots: readonly string[] | undefined,
): string {
  assertCleanPathString(inputPath, 'input');
  const resolved = resolve(inputPath);
  const rootMatch = matchingAllowedRootBase(resolved, allowedRoots);
  if (allowedRoots && allowedRoots.length > 0 && rootMatch === undefined) {
    throw new PathRejectionError(
      'INVALID_PATH',
      `Input path is outside allowed roots: ${resolved}`,
    );
  }
  assertNoSymlinkParentComponents(dirname(resolved), rootMatch?.baseDir);
  let statBefore: ReturnType<typeof lstatSync>;
  try {
    statBefore = lstatSync(resolved, { bigint: true });
  } catch {
    throw new PathRejectionError('INVALID_PATH', `Input clip does not exist: ${resolved}`);
  }
  if (statBefore.isSymbolicLink()) {
    throw new PathRejectionError(
      'SYMLINK_REJECTED',
      `Input clip must not be a symlink: ${resolved}`,
    );
  }
  if (!statBefore.isFile()) {
    throw new PathRejectionError('INVALID_PATH', `Input clip is not a regular file: ${resolved}`);
  }
  const canonical = realpathSync(resolved);
  if (!isWithinAllowedRoots(canonical, allowedRoots)) {
    throw new PathRejectionError(
      'SYMLINK_REJECTED',
      `Input path resolves outside allowed roots: ${canonical}`,
    );
  }
  // Open with O_NOFOLLOW and verify descriptor-level fstat identity matches pre-open lstat.
  const noFollow = (constants as { readonly O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  let fd: number;
  try {
    fd = openSync(canonical, constants.O_RDONLY | noFollow);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new PathRejectionError(
        'SYMLINK_REJECTED',
        `Input clip must not be a symlink: ${canonical}`,
      );
    }
    throw new PathRejectionError('INVALID_PATH', `Cannot open input clip: ${canonical}`);
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (
      !opened.isFile() ||
      opened.dev !== statBefore.dev ||
      opened.ino !== statBefore.ino ||
      opened.size !== statBefore.size ||
      opened.mtimeNs !== statBefore.mtimeNs
    ) {
      throw new PathRejectionError(
        'SYMLINK_REJECTED',
        'Input file identity changed during verification',
      );
    }
  } finally {
    closeSync(fd);
  }
  return canonical;
}

function verifyConfinedOutputPath(
  outputPath: string,
  allowedRoots: readonly string[] | undefined,
): string {
  assertCleanPathString(outputPath, 'output');
  const resolved = resolve(outputPath);
  const rootMatch = matchingAllowedRootBase(resolved, allowedRoots);
  if (allowedRoots && allowedRoots.length > 0 && rootMatch === undefined) {
    throw new PathRejectionError(
      'INVALID_PATH',
      `Output path is outside allowed roots: ${resolved}`,
    );
  }
  const parent = dirname(resolved);
  assertNoSymlinkParentComponents(parent, rootMatch?.baseDir);
  if (rootMatch === undefined) {
    // When no allowedRoots base was supplied, parent itself must not be a symlink.
    let parentLstat: ReturnType<typeof lstatSync>;
    try {
      parentLstat = lstatSync(parent);
    } catch {
      throw new PathRejectionError(
        'INVALID_PATH',
        `Output parent directory does not exist: ${parent}`,
      );
    }
    if (parentLstat.isSymbolicLink() || !parentLstat.isDirectory()) {
      throw new PathRejectionError(
        'SYMLINK_REJECTED',
        `Output parent must be a real non-symlink directory: ${parent}`,
      );
    }
  }
  let canonicalParent: string;
  try {
    canonicalParent = realpathSync(parent);
  } catch {
    throw new PathRejectionError(
      'INVALID_PATH',
      `Output parent directory does not exist: ${parent}`,
    );
  }
  if (!isWithinAllowedRoots(canonicalParent, allowedRoots)) {
    throw new PathRejectionError(
      'SYMLINK_REJECTED',
      `Output parent traverses outside allowed roots: ${canonicalParent}`,
    );
  }
  try {
    const existing = lstatSync(resolved);
    if (existing.isSymbolicLink()) {
      throw new PathRejectionError(
        'SYMLINK_REJECTED',
        `Output target must not be a symlink: ${resolved}`,
      );
    }
  } catch (error) {
    if (error instanceof PathRejectionError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new PathRejectionError('INVALID_PATH', `Cannot inspect output path: ${resolved}`);
    }
  }
  return join(canonicalParent, basename(resolved));
}

function probeFfmpegFilters(
  ffmpegBin: string,
  timeoutMs: number,
): AvailableFfmpegFilters | undefined {
  const res = spawnSync(ffmpegBin, ['-hide_banner', '-filters'], {
    windowsHide: true,
    timeout: timeoutMs,
    encoding: 'utf8',
    shell: false,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (res.error && (res.error as NodeJS.ErrnoException).code === 'ENOENT') {
    return undefined;
  }
  if (res.status !== 0) {
    return undefined;
  }
  return parseAvailableFfmpegFilters(res.stdout ?? '');
}

/**
 * Executes a two-pass FFmpeg `vidstab` stabilization job (`vidstabdetect` ->
 * confined disposable `.trf` -> `vidstabtransform` + optional `unsharp`).
 * Always cleans up its disposable temp directory.
 */
export async function stabilizeClipWithVidstab(
  params: StabilizeClipParams,
): Promise<VidstabResult> {
  const ffmpegBin = params.ffmpegBin ?? 'ffmpeg';
  const timeoutMs = params.timeoutMs ?? 60_000;
  const options = normalizeVidstabOptions(params.options);

  let verifiedInput: string;
  let verifiedOutput: string;
  try {
    verifiedInput = verifyConfinedRegularInput(params.inputPath, params.allowedRoots);
    verifiedOutput = verifyConfinedOutputPath(params.outputPath, params.allowedRoots);
  } catch (error) {
    if (error instanceof PathRejectionError) {
      return {
        ok: false,
        code: error.code,
        message: error.message,
        tempDirCleaned: true,
      };
    }
    throw error;
  }

  const filters = params.probeFilters
    ? params.probeFilters()
    : probeFfmpegFilters(ffmpegBin, Math.min(timeoutMs, 10_000));
  if (!filters) {
    return {
      ok: false,
      code: 'FFMPEG_MISSING',
      message: 'FFmpeg executable is unavailable on PATH or failed to report filters.',
      tempDirCleaned: true,
    };
  }
  const missingFilters: string[] = [];
  if (!filters.vidstabdetect) missingFilters.push('vidstabdetect');
  if (!filters.vidstabtransform) missingFilters.push('vidstabtransform');
  if (options.unsharp.enabled && !filters.unsharp) missingFilters.push('unsharp');
  if (missingFilters.length > 0) {
    return {
      ok: false,
      code: 'VIDSTAB_FILTER_MISSING',
      message: `Required FFmpeg stabilization filter(s) unavailable: ${missingFilters.join(', ')}.`,
      missingFilters,
      tempDirCleaned: true,
    };
  }

  const tempBase = params.tempParentDir ?? tmpdir();
  mkdirSync(tempBase, { recursive: true });
  const tempDir = mkdtempSync(join(tempBase, 'joy-vidstab-'));
  const stagedOutput = join(
    dirname(verifiedOutput),
    `.joy-stab-${process.pid}-${Date.now()}-${basename(verifiedOutput)}`,
  );

  // Pass relative transforms filename with cwd=tempDir so Windows drive colons never enter filtergraph args.
  const detectFilter = buildVidstabDetectFilter(TRANSFORMS_FILENAME, options);
  const transformFilter = buildVidstabTransformFilter(TRANSFORMS_FILENAME, options);

  const cleanup = (): boolean => {
    rmSync(stagedOutput, { force: true });
    rmSync(tempDir, { recursive: true, force: true });
    return true;
  };

  try {
    const pass1 = spawnSync(
      ffmpegBin,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        verifiedInput,
        '-vf',
        detectFilter,
        '-f',
        'null',
        '-',
      ],
      {
        cwd: tempDir,
        windowsHide: true,
        timeout: timeoutMs,
        encoding: 'utf8',
        shell: false,
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    if (pass1.error || pass1.status !== 0) {
      return {
        ok: false,
        code: 'PASS1_FAILED',
        message: `vidstabdetect pass failed: ${pass1.stderr?.trim() || pass1.error?.message || `exit ${String(pass1.status)}`}`,
        detectFilter,
        transformFilter,
        tempDirCleaned: cleanup(),
      };
    }

    const codecArgs = params.codecArgs ?? [
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-crf',
      '18',
      '-c:a',
      'copy',
    ];
    const pass2 = spawnSync(
      ffmpegBin,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        verifiedInput,
        '-vf',
        transformFilter,
        ...codecArgs,
        stagedOutput,
      ],
      {
        cwd: tempDir,
        windowsHide: true,
        timeout: timeoutMs,
        encoding: 'utf8',
        shell: false,
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    if (pass2.error || pass2.status !== 0) {
      return {
        ok: false,
        code: 'PASS2_FAILED',
        message: `vidstabtransform pass failed: ${pass2.stderr?.trim() || pass2.error?.message || `exit ${String(pass2.status)}`}`,
        detectFilter,
        transformFilter,
        tempDirCleaned: cleanup(),
      };
    }

    let outputStats: ReturnType<typeof statSync>;
    try {
      outputStats = statSync(stagedOutput);
    } catch {
      return {
        ok: false,
        code: 'OUTPUT_MISSING',
        message: 'Stabilized output file was not produced by FFmpeg.',
        detectFilter,
        transformFilter,
        tempDirCleaned: cleanup(),
      };
    }
    if (outputStats.size <= 0) {
      return {
        ok: false,
        code: 'OUTPUT_MISSING',
        message: 'Stabilized output file is empty.',
        detectFilter,
        transformFilter,
        tempDirCleaned: cleanup(),
      };
    }
    renameSync(stagedOutput, verifiedOutput);
    return {
      ok: true,
      code: 'OK',
      message: 'Two-pass vidstab clip stabilization completed.',
      detectFilter,
      transformFilter,
      tempDirCleaned: cleanup(),
      outputBytes: outputStats.size,
    };
  } finally {
    cleanup();
  }
}
