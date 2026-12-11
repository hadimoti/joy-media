/**
 * Node-only per-project watch-folder auto-ingest & post-export webhook/script
 * automation engine (EXT-03-T3).
 * Enforces `lstatSync` (ENOENT-only), `O_NOFOLLOW` streaming SHA-256 copy/dedup,
 * EXT-03-T1 endpoint-consent webhooks, and `shell: false` confined `execFile`.
 * NEVER import this module from `./browser.ts`.
 */

import { execFile } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path';
import {
  REDACTED_CONNECTOR_SECRET,
  redactConnectorText,
  type ConnectorConsentGuard,
} from './connector-guard.js';
import { isWithinCanonicalRoot, resolveConfinedPluginPath } from './sandbox-node.js';

export const DEFAULT_WATCH_FOLDER_EXTENSIONS: readonly string[] = Object.freeze([
  '.mp4',
  '.mov',
  '.webm',
  '.mkv',
  '.avi',
  '.wav',
  '.mp3',
  '.aac',
  '.flac',
  '.ogg',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.svg',
  '.srt',
  '.vtt',
  '.ass',
  '.cube',
  '.json',
  '.fcpxml',
  '.xml',
  '.otio',
]);

export const DEFAULT_WATCH_FOLDER_MAX_BYTES = 256 * 1024 * 1024;

export interface WatchFolderIngestOptions {
  readonly projectId: string;
  readonly enabled: boolean;
  readonly watchFolderDir: string;
  readonly projectMediaDir: string;
  readonly dryRun?: boolean;
  readonly allowedExtensions?: readonly string[];
  readonly maxFileBytes?: number;
  readonly existingFingerprints?: ReadonlyMap<string, string>;
}

export interface WatchFolderIngestedItem {
  readonly sourceRelativePath: string;
  readonly destinationRelativePath: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly status: 'ingested' | 'dry-run-candidate';
}

export interface WatchFolderDeduplicatedItem {
  readonly sourceRelativePath: string;
  readonly sha256: string;
  readonly existingRelativePath: string;
}

export interface WatchFolderRejectedItem {
  readonly sourceRelativePath: string;
  readonly code:
    | 'automation/symlink-denied'
    | 'automation/path-escape-denied'
    | 'automation/unsafe-filename'
    | 'automation/unsupported-file-type'
    | 'automation/file-too-large'
    | 'automation/not-regular-file'
    | 'automation/io-error';
  readonly reason: string;
}

export interface WatchFolderIngestReport {
  readonly projectId: string;
  readonly enabled: boolean;
  readonly mode: 'dry-run' | 'live';
  readonly filesWritten: number;
  readonly scannedCount: number;
  readonly ingested: readonly WatchFolderIngestedItem[];
  readonly deduplicated: readonly WatchFolderDeduplicatedItem[];
  readonly rejected: readonly WatchFolderRejectedItem[];
}

const BIDI_ONLY = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const STREAM_CHUNK_BYTES = 64 * 1024;

function lstatIfPresent(targetPath: string) {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

function assertNonSymlinkDirectory(dirPath: string, label: string): string {
  const lst = lstatIfPresent(dirPath);
  if (lst === undefined) {
    throw new Error(`${label} directory does not exist: "${dirPath}".`);
  }
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    throw new Error(`${label} directory must be a non-symlink directory: "${dirPath}".`);
  }
  return realpathSync(dirPath);
}

function isSafeFilenameSegment(segment: string): boolean {
  if (
    segment.length === 0 ||
    segment.length > 255 ||
    segment === '.' ||
    segment === '..' ||
    BIDI_ONLY.test(segment) ||
    /[<>:"|?*\\/]/.test(segment) ||
    /[. ]$/.test(segment) ||
    WINDOWS_RESERVED_NAME.test(segment)
  ) {
    return false;
  }
  for (let i = 0; i < segment.length; i += 1) {
    const code = segment.charCodeAt(i);
    if (code < 32 || code === 127) return false;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < segment.length ? segment.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function streamFileSha256(
  filePath: string,
  maxBytes: number,
):
  | { readonly ok: true; readonly sha256: string; readonly bytes: number }
  | { readonly ok: false; readonly reason: 'too-large' | 'not-file' } {
  const noFollow = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  const fd = openSync(filePath, constants.O_RDONLY | noFollow);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      return { ok: false, reason: 'not-file' };
    }
    if (stat.size > maxBytes) {
      return { ok: false, reason: 'too-large' };
    }
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let total = 0;
    while (true) {
      const bytesRead = readSync(fd, buffer, 0, buffer.byteLength, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        return { ok: false, reason: 'too-large' };
      }
      hash.update(buffer.subarray(0, bytesRead));
    }
    return { ok: true, sha256: hash.digest('hex'), bytes: total };
  } finally {
    closeSync(fd);
  }
}

function indexExistingProjectFiles(
  canonicalDestRoot: string,
  fingerprints: Map<string, string>,
): void {
  const walkDest = (dirAbs: string, relPrefix: string): void => {
    const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const absPath = join(dirAbs, entry.name);
      const relPath = relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;
      const lst = lstatIfPresent(absPath);
      if (lst === undefined) continue;
      if (lst.isSymbolicLink()) {
        throw new Error(`Project media folder contains forbidden symlink "${relPath}".`);
      }
      const realChild = realpathSync(absPath);
      if (!isWithinCanonicalRoot(canonicalDestRoot, realChild)) {
        throw new Error(`Project media path "${relPath}" escapes destination root.`);
      }
      if (lst.isDirectory()) {
        walkDest(absPath, relPath);
      } else if (lst.isFile()) {
        const res = streamFileSha256(realChild, Number.MAX_SAFE_INTEGER);
        if (res.ok && !fingerprints.has(res.sha256)) {
          fingerprints.set(res.sha256, relPath);
        }
      }
    }
  };
  walkDest(canonicalDestRoot, '');
}

function chooseNonCollidingRelativePath(
  projectMediaDir: string,
  desiredRelPath: string,
  sha256: string,
): string {
  const candidateCheck = resolveConfinedPluginPath(
    projectMediaDir,
    desiredRelPath,
    'automation:watch-folder',
    { allowNonExistentLeaf: true },
  );
  if (lstatIfPresent(candidateCheck.resolvedPath) === undefined) {
    return desiredRelPath;
  }
  const dirPart = dirname(desiredRelPath);
  const ext = extname(desiredRelPath);
  const stem = basename(desiredRelPath, ext);
  const shortHash = sha256.slice(0, 8);
  for (let idx = 0; idx < 100; idx += 1) {
    const suffix = idx === 0 ? `-${shortHash}` : `-${shortHash}-${idx}`;
    const altName = `${stem}${suffix}${ext}`;
    const altRel = dirPart === '.' ? altName : `${dirPart.replace(/\\/g, '/')}/${altName}`;
    const resolved = resolveConfinedPluginPath(projectMediaDir, altRel, 'automation:watch-folder', {
      allowNonExistentLeaf: true,
    });
    if (lstatIfPresent(resolved.resolvedPath) === undefined) {
      return altRel;
    }
  }
  throw new Error(`Unable to allocate unique filename for "${desiredRelPath}".`);
}

export function streamCopyConfinedFile(
  sourceAbsPath: string,
  projectMediaDir: string,
  destRelativePath: string,
  expectedSha256: string,
): number {
  const { canonicalRoot, resolvedPath, segments } = resolveConfinedPluginPath(
    projectMediaDir,
    destRelativePath,
    'automation:watch-folder',
    { allowNonExistentLeaf: true },
  );

  let cur = canonicalRoot;
  for (let i = 0; i < segments.length - 1; i += 1) {
    cur = join(cur, segments[i]!);
    let lst = lstatIfPresent(cur);
    if (lst === undefined) {
      try {
        mkdirSync(cur);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
      }
      lst = lstatIfPresent(cur);
    }
    if (lst === undefined || lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error(`Symlink or non-directory encountered at "${destRelativePath}".`);
    }
    if (!isWithinCanonicalRoot(canonicalRoot, realpathSync(cur))) {
      throw new Error(`Destination directory escapes project root for "${destRelativePath}".`);
    }
  }

  const leafLst = lstatIfPresent(resolvedPath);
  if (leafLst !== undefined) {
    throw new Error(`Refusing overwrite or symlink at "${destRelativePath}".`);
  }

  const parentReal = realpathSync(dirname(resolvedPath));
  const normRoot = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot;
  const normParent = process.platform === 'win32' ? parentReal.toLowerCase() : parentReal;
  if (normParent !== normRoot && !isWithinCanonicalRoot(canonicalRoot, parentReal)) {
    throw new Error(`Destination parent escapes project root for "${destRelativePath}".`);
  }

  const noFollow = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  const srcFd = openSync(sourceAbsPath, constants.O_RDONLY | noFollow);
  try {
    const srcStat = fstatSync(srcFd);
    if (!srcStat.isFile()) {
      throw new Error(`Non-regular source file descriptor encountered during watch-folder copy.`);
    }
    const dstFd = openSync(
      resolvedPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
      0o644,
    );
    let dstClosed = false;
    let verified = false;
    try {
      const dstStat = fstatSync(dstFd);
      if (!dstStat.isFile()) {
        throw new Error(
          `Non-regular destination file descriptor encountered during watch-folder copy.`,
        );
      }
      const copyHash = createHash('sha256');
      const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
      let copiedBytes = 0;
      while (true) {
        const readBytes = readSync(srcFd, buf, 0, buf.byteLength, null);
        if (readBytes === 0) break;
        const chunk = buf.subarray(0, readBytes);
        copyHash.update(chunk);
        let offset = 0;
        while (offset < readBytes) {
          offset += writeSync(dstFd, chunk, offset, readBytes - offset);
        }
        copiedBytes += readBytes;
      }
      if (copyHash.digest('hex') !== expectedSha256) {
        throw new Error(`Copied stream SHA-256 mismatch for "${destRelativePath}".`);
      }
      verified = true;
      return copiedBytes;
    } finally {
      if (!dstClosed) {
        closeSync(dstFd);
        dstClosed = true;
      }
      if (!verified) {
        try {
          unlinkSync(resolvedPath);
        } catch {
          // Best-effort cleanup of unverified partial file.
        }
      }
    }
  } finally {
    closeSync(srcFd);
  }
}

export function scanWatchFolderAndIngest(
  options: WatchFolderIngestOptions,
): WatchFolderIngestReport {
  const mode = options.dryRun === true ? 'dry-run' : 'live';
  if (!options.enabled) {
    return {
      projectId: options.projectId,
      enabled: false,
      mode,
      filesWritten: 0,
      scannedCount: 0,
      ingested: [],
      deduplicated: [],
      rejected: [],
    };
  }

  const canonicalWatch = assertNonSymlinkDirectory(options.watchFolderDir, 'Watch folder');
  const canonicalDest = assertNonSymlinkDirectory(options.projectMediaDir, 'Project media');
  const normWatch = process.platform === 'win32' ? canonicalWatch.toLowerCase() : canonicalWatch;
  const normDest = process.platform === 'win32' ? canonicalDest.toLowerCase() : canonicalDest;
  if (
    normWatch === normDest ||
    isWithinCanonicalRoot(canonicalWatch, canonicalDest) ||
    isWithinCanonicalRoot(canonicalDest, canonicalWatch)
  ) {
    throw new Error(
      'Watch folder and project media directory must remain distinct and non-nested.',
    );
  }

  const allowedExts = new Set(
    (options.allowedExtensions ?? DEFAULT_WATCH_FOLDER_EXTENSIONS).map((ext) => ext.toLowerCase()),
  );
  const maxBytes = options.maxFileBytes ?? DEFAULT_WATCH_FOLDER_MAX_BYTES;
  const knownFingerprints = new Map<string, string>(options.existingFingerprints ?? []);
  indexExistingProjectFiles(canonicalDest, knownFingerprints);

  const ingested: WatchFolderIngestedItem[] = [];
  const deduplicated: WatchFolderDeduplicatedItem[] = [];
  const rejected: WatchFolderRejectedItem[] = [];
  let scannedCount = 0;
  let filesWritten = 0;

  const walkWatch = (dirAbs: string, relPrefix: string): void => {
    const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const childAbs = join(dirAbs, entry.name);
      const childRel = relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;
      if (!isSafeFilenameSegment(entry.name)) {
        scannedCount += 1;
        rejected.push({
          sourceRelativePath: childRel,
          code: 'automation/unsafe-filename',
          reason: `Unsafe filename segment "${entry.name}".`,
        });
        continue;
      }

      let lst;
      try {
        lst = lstatIfPresent(childAbs);
      } catch (error) {
        scannedCount += 1;
        rejected.push({
          sourceRelativePath: childRel,
          code: 'automation/io-error',
          reason: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      if (lst === undefined) continue;
      if (lst.isSymbolicLink()) {
        scannedCount += 1;
        rejected.push({
          sourceRelativePath: childRel,
          code: 'automation/symlink-denied',
          reason: `Symlink or junction "${childRel}" is forbidden in watch folder.`,
        });
        continue;
      }

      let realChild: string;
      try {
        realChild = realpathSync(childAbs);
      } catch (error) {
        scannedCount += 1;
        rejected.push({
          sourceRelativePath: childRel,
          code: 'automation/io-error',
          reason: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      if (!isWithinCanonicalRoot(canonicalWatch, realChild)) {
        scannedCount += 1;
        rejected.push({
          sourceRelativePath: childRel,
          code: 'automation/path-escape-denied',
          reason: `Path "${childRel}" escapes watch folder root.`,
        });
        continue;
      }

      if (lst.isDirectory()) {
        walkWatch(childAbs, childRel);
        continue;
      }

      scannedCount += 1;
      if (!lst.isFile()) {
        rejected.push({
          sourceRelativePath: childRel,
          code: 'automation/not-regular-file',
          reason: `Entry "${childRel}" is not a regular file.`,
        });
        continue;
      }

      const ext = extname(entry.name).toLowerCase();
      if (!allowedExts.has(ext)) {
        rejected.push({
          sourceRelativePath: childRel,
          code: 'automation/unsupported-file-type',
          reason: `File extension "${ext || '(none)'}" is not supported for watch-folder ingest.`,
        });
        continue;
      }

      const streamRes = streamFileSha256(realChild, maxBytes);
      if (!streamRes.ok) {
        rejected.push({
          sourceRelativePath: childRel,
          code:
            streamRes.reason === 'too-large'
              ? 'automation/file-too-large'
              : 'automation/not-regular-file',
          reason:
            streamRes.reason === 'too-large'
              ? `File "${childRel}" exceeds maxFileBytes (${maxBytes}).`
              : `Entry "${childRel}" is not a regular file.`,
        });
        continue;
      }

      const existingRel = knownFingerprints.get(streamRes.sha256);
      if (existingRel !== undefined) {
        deduplicated.push({
          sourceRelativePath: childRel,
          sha256: streamRes.sha256,
          existingRelativePath: existingRel,
        });
        continue;
      }

      const destRel = chooseNonCollidingRelativePath(canonicalDest, childRel, streamRes.sha256);
      if (mode === 'dry-run') {
        knownFingerprints.set(streamRes.sha256, destRel);
        ingested.push({
          sourceRelativePath: childRel,
          destinationRelativePath: destRel,
          sha256: streamRes.sha256,
          bytes: streamRes.bytes,
          status: 'dry-run-candidate',
        });
      } else {
        const copiedBytes = streamCopyConfinedFile(
          realChild,
          canonicalDest,
          destRel,
          streamRes.sha256,
        );
        knownFingerprints.set(streamRes.sha256, destRel);
        filesWritten += 1;
        ingested.push({
          sourceRelativePath: childRel,
          destinationRelativePath: destRel,
          sha256: streamRes.sha256,
          bytes: copiedBytes,
          status: 'ingested',
        });
      }
    }
  };

  walkWatch(canonicalWatch, '');

  return {
    projectId: options.projectId,
    enabled: true,
    mode,
    filesWritten,
    scannedCount,
    ingested,
    deduplicated,
    rejected,
  };
}

// ============================================================================
// Post-Export Webhook & Local-Script Automation
// ============================================================================

export interface PostExportWebhookTarget {
  readonly id: string;
  readonly kind: 'webhook';
  readonly url: string;
  readonly consentGuard: ConnectorConsentGuard;
  readonly requiredScope?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly hmacSecret?: string;
  readonly timeoutMs?: number;
}

export interface PostExportScriptTarget {
  readonly id: string;
  readonly kind: 'script';
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly allowedExecutableRoots?: readonly string[];
  readonly allowedExecutables?: readonly string[];
  readonly allowedCwdRoots?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly extraSecretsToRedact?: readonly string[];
}

export type PostExportAutomationTarget = PostExportWebhookTarget | PostExportScriptTarget;

export interface PostExportAutomationOptions {
  readonly projectId: string;
  readonly exportId: string;
  readonly enabled: boolean;
  readonly dryRun?: boolean;
  readonly exportMetadata?: Readonly<Record<string, unknown>>;
  readonly targets: readonly PostExportAutomationTarget[];
}

export type PostExportTargetResult =
  | {
      readonly targetId: string;
      readonly kind: 'webhook';
      readonly executed: boolean;
      readonly ok: boolean;
      readonly status?: number;
      readonly method: 'POST';
      readonly url: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly bodyBytes: number;
      readonly idempotencyKey: string;
      readonly redactedDiagnostics: readonly string[];
      readonly error?: string;
    }
  | {
      readonly targetId: string;
      readonly kind: 'script';
      readonly executed: boolean;
      readonly ok: boolean;
      readonly shell: false;
      readonly executable: string;
      readonly argv: readonly string[];
      readonly exitCode?: number;
      readonly stdout?: string;
      readonly stderr?: string;
      readonly error?: string;
    };

export interface PostExportAutomationReport {
  readonly projectId: string;
  readonly exportId: string;
  readonly enabled: boolean;
  readonly mode: 'dry-run' | 'live';
  readonly executed: boolean;
  readonly networkRequestsSent: number;
  readonly processesSpawned: number;
  readonly results: readonly PostExportTargetResult[];
}

const CLI_SENSITIVE_FLAG =
  /^(-H|--(?:header|api[-_]?key|x[-_]?api[-_]?key|x[-_]?auth[-_]?token|private[-_]?key|cookie|token|access[-_]?token|refresh[-_]?token|client[-_]?secret|secret|bearer|auth(?:orization)?)|-(?:api[-_]?key|token|secret|auth))(?:=(.+))?$/i;
const HEADER_PAIR =
  /^(authorization|proxy-authorization|x-api-key|x-auth-token|x-joy-signature|api-key|cookie|set-cookie)\s*:\s*(.*)$/i;

function scrubScriptArgs(
  args: readonly string[],
  knownSecrets: readonly string[],
): readonly string[] {
  const scrubbed: string[] = [];
  let nextMode: 'none' | 'secret' | 'header' = 'none';
  for (const arg of args) {
    if (nextMode === 'secret') {
      scrubbed.push(REDACTED_CONNECTOR_SECRET);
      nextMode = 'none';
      continue;
    }
    if (nextMode === 'header') {
      const m = HEADER_PAIR.exec(arg.trim());
      scrubbed.push(
        m ? `${m[1]}: ${REDACTED_CONNECTOR_SECRET}` : redactConnectorText(arg, knownSecrets),
      );
      nextMode = 'none';
      continue;
    }
    const flagMatch = CLI_SENSITIVE_FLAG.exec(arg);
    if (flagMatch) {
      const flag = flagMatch[1]!;
      const inlineVal = flagMatch[2];
      const isHeader = flag === '-H' || flag.toLowerCase() === '--header';
      if (inlineVal !== undefined) {
        const m = HEADER_PAIR.exec(inlineVal.trim());
        scrubbed.push(
          isHeader && m
            ? `${flag}=${m[1]}: ${REDACTED_CONNECTOR_SECRET}`
            : `${flag}=${REDACTED_CONNECTOR_SECRET}`,
        );
      } else {
        scrubbed.push(flag);
        nextMode = isHeader ? 'header' : 'secret';
      }
      continue;
    }
    scrubbed.push(redactConnectorText(arg, knownSecrets));
  }
  return scrubbed;
}

function isWithinOrEqualCanonicalRoot(rootAbs: string, candidateAbs: string): boolean {
  const normRoot = process.platform === 'win32' ? rootAbs.toLowerCase() : rootAbs;
  const normCand = process.platform === 'win32' ? candidateAbs.toLowerCase() : candidateAbs;
  if (normRoot === normCand) return true;
  const rel = relative(normRoot, normCand);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

function resolveConfinedScriptExecutable(target: PostExportScriptTarget): string {
  if (
    typeof target.executable !== 'string' ||
    target.executable.length === 0 ||
    /[\0\r\n]/.test(target.executable) ||
    !isAbsolute(target.executable)
  ) {
    throw new Error(`Script executable must be an absolute non-empty path.`);
  }
  if (target.executable.split(/[\\/]/).some((seg) => seg === '..')) {
    throw new Error(`Script executable must not contain ".." traversal segments.`);
  }
  const hasExeAllowlist =
    target.allowedExecutables !== undefined && target.allowedExecutables.length > 0;
  const hasRootAllowlist =
    target.allowedExecutableRoots !== undefined && target.allowedExecutableRoots.length > 0;
  if (!hasExeAllowlist && !hasRootAllowlist) {
    throw new Error(
      `Script executable requires a non-empty allowedExecutables or allowedExecutableRoots allowlist.`,
    );
  }
  if (target.allowedExecutables !== undefined && target.allowedExecutables.length === 0) {
    throw new Error(`Script allowedExecutables allowlist must not be empty.`);
  }
  if (target.allowedExecutableRoots !== undefined && target.allowedExecutableRoots.length === 0) {
    throw new Error(`Script allowedExecutableRoots allowlist must not be empty.`);
  }
  const lst = lstatIfPresent(target.executable);
  if (lst === undefined || lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Script executable must be an existing non-symlink regular file.`);
  }
  const canonicalExe = realpathSync(target.executable);
  if (target.allowedExecutables !== undefined) {
    const allowedCanonical = target.allowedExecutables.map((entry) => {
      if (
        typeof entry !== 'string' ||
        entry.trim().length === 0 ||
        /[\0\r\n]/.test(entry) ||
        !isAbsolute(entry) ||
        entry.split(/[\\/]/).some((seg) => seg === '..')
      ) {
        throw new Error(`Allowed executable entry "${entry}" is invalid.`);
      }
      const entryLst = lstatIfPresent(entry);
      if (entryLst === undefined || entryLst.isSymbolicLink() || !entryLst.isFile()) {
        throw new Error(`Allowed executable entry "${entry}" must be a non-symlink regular file.`);
      }
      return realpathSync(entry);
    });
    const normExe = process.platform === 'win32' ? canonicalExe.toLowerCase() : canonicalExe;
    if (
      !allowedCanonical.some(
        (a) => (process.platform === 'win32' ? a.toLowerCase() : a) === normExe,
      )
    ) {
      throw new Error(`Script executable "${canonicalExe}" is outside allowedExecutables.`);
    }
  }
  if (target.allowedExecutableRoots !== undefined) {
    const roots = target.allowedExecutableRoots.map((r) => {
      if (
        typeof r !== 'string' ||
        r.trim().length === 0 ||
        r.split(/[\\/]/).some((seg) => seg === '..')
      ) {
        throw new Error(`Allowed executable root "${r}" is invalid.`);
      }
      return assertNonSymlinkDirectory(r, 'Executable root');
    });
    if (!roots.some((root) => isWithinCanonicalRoot(root, canonicalExe))) {
      throw new Error(`Script executable "${canonicalExe}" is outside allowedExecutableRoots.`);
    }
  }
  return canonicalExe;
}

function resolveConfinedScriptCwd(target: PostExportScriptTarget): string | undefined {
  if (target.cwd === undefined) return undefined;
  if (
    typeof target.cwd !== 'string' ||
    target.cwd.trim().length === 0 ||
    /[\0\r\n]/.test(target.cwd) ||
    !isAbsolute(target.cwd) ||
    target.cwd.split(/[\\/]/).some((seg) => seg === '..')
  ) {
    throw new Error(`Script cwd must be an absolute non-empty path without ".." segments.`);
  }
  if (!Array.isArray(target.allowedCwdRoots) || target.allowedCwdRoots.length === 0) {
    throw new Error(`Script cwd requires a non-empty allowedCwdRoots allowlist.`);
  }
  const canonicalCwd = assertNonSymlinkDirectory(target.cwd, 'Script cwd');
  const roots = target.allowedCwdRoots.map((r) => {
    if (
      typeof r !== 'string' ||
      r.trim().length === 0 ||
      r.split(/[\\/]/).some((seg) => seg === '..')
    ) {
      throw new Error(`Allowed cwd root "${r}" is invalid.`);
    }
    return assertNonSymlinkDirectory(r, 'Allowed cwd root');
  });
  if (!roots.some((root) => isWithinOrEqualCanonicalRoot(root, canonicalCwd))) {
    throw new Error(`Script cwd "${canonicalCwd}" is outside allowedCwdRoots.`);
  }
  return canonicalCwd;
}

function redactHeaderRecord(
  headers: Readonly<Record<string, string>>,
  knownSecrets: readonly string[],
): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (
      /^(authorization|proxy-authorization|x-api-key|x-auth-token|x-joy-signature|cookie|set-cookie)$/i.test(
        k,
      )
    ) {
      out[k] = REDACTED_CONNECTOR_SECRET;
    } else {
      out[k] = redactConnectorText(v, knownSecrets);
    }
  }
  return Object.freeze(out);
}

export async function triggerPostExportAutomation(
  options: PostExportAutomationOptions,
): Promise<PostExportAutomationReport> {
  const mode = options.dryRun === true ? 'dry-run' : 'live';
  if (!options.enabled) {
    return {
      projectId: options.projectId,
      exportId: options.exportId,
      enabled: false,
      mode,
      executed: false,
      networkRequestsSent: 0,
      processesSpawned: 0,
      results: [],
    };
  }

  let networkRequestsSent = 0;
  let processesSpawned = 0;
  const results: PostExportTargetResult[] = [];

  for (const target of options.targets) {
    if (target.kind === 'webhook') {
      const idempotencyKey = `joy-export:${options.projectId}:${options.exportId}:${target.id}`;
      const payloadJson = JSON.stringify({
        projectId: options.projectId,
        exportId: options.exportId,
        targetId: target.id,
        ...(options.exportMetadata === undefined ? {} : { exportMetadata: options.exportMetadata }),
      });
      const bodyBytes = new TextEncoder().encode(payloadJson).byteLength;
      const secrets: string[] = [];
      if (target.hmacSecret !== undefined && target.hmacSecret.length > 0) {
        secrets.push(target.hmacSecret);
      }

      const rawHeaders: Record<string, string> = {
        'content-type': 'application/json',
        ...(target.headers ?? {}),
      };
      if (target.hmacSecret !== undefined && target.hmacSecret.length > 0) {
        const sigHex = createHmac('sha256', target.hmacSecret).update(payloadJson).digest('hex');
        secrets.push(sigHex, `sha256=${sigHex}`);
        rawHeaders['x-joy-signature'] = `sha256=${sigHex}`;
      }
      const redactWithTarget = (text: string) =>
        target.consentGuard.redact(redactConnectorText(text, secrets));

      const redactedHeaders = redactHeaderRecord(rawHeaders, secrets);

      try {
        const decision = target.consentGuard.assertAuthorized(
          target.url,
          target.requiredScope ?? 'automation.webhook.post',
        );
        const redactedUrl = redactWithTarget(decision.normalizedUrl);

        if (mode === 'dry-run') {
          results.push({
            targetId: target.id,
            kind: 'webhook',
            executed: false,
            ok: true,
            method: 'POST',
            url: redactedUrl,
            headers: redactedHeaders,
            bodyBytes,
            idempotencyKey,
            redactedDiagnostics: Object.freeze([
              redactWithTarget(`dry-run webhook POST ${redactedUrl} bytes=${bodyBytes}`),
            ]),
          });
          continue;
        }

        const res = await target.consentGuard.executeFetch({
          url: target.url,
          method: 'POST',
          requiredScope: target.requiredScope ?? 'automation.webhook.post',
          headers: rawHeaders,
          body: payloadJson,
          idempotencyKey,
          ...(target.timeoutMs === undefined ? {} : { timeoutMs: target.timeoutMs }),
        });
        networkRequestsSent += res.attempts;
        results.push({
          targetId: target.id,
          kind: 'webhook',
          executed: true,
          ok: res.ok,
          status: res.status,
          method: 'POST',
          url: redactedUrl,
          headers: redactedHeaders,
          bodyBytes,
          idempotencyKey,
          redactedDiagnostics: res.redactedDiagnostics.map((line) =>
            redactConnectorText(line, secrets),
          ),
          ...(res.ok ? {} : { error: redactWithTarget(`Webhook returned HTTP ${res.status}`) }),
        });
      } catch (error) {
        results.push({
          targetId: target.id,
          kind: 'webhook',
          executed: false,
          ok: false,
          method: 'POST',
          url: redactWithTarget(target.url),
          headers: redactedHeaders,
          bodyBytes,
          idempotencyKey,
          redactedDiagnostics: [],
          error: redactWithTarget(error instanceof Error ? error.message : String(error)),
        });
      }
      continue;
    }

    // Script target
    const secrets = [...(target.extraSecretsToRedact ?? [])];
    for (const val of Object.values(target.env ?? {})) {
      if (val.length > 0) secrets.push(val);
    }
    const scrubbedArgv = scrubScriptArgs(target.args, secrets);

    try {
      for (const arg of target.args) {
        if (typeof arg !== 'string' || arg.includes('\0')) {
          throw new Error('Script argument contains null byte or non-string value.');
        }
      }
      const canonicalExe = resolveConfinedScriptExecutable(target);
      const canonicalCwd = resolveConfinedScriptCwd(target);

      if (mode === 'dry-run') {
        results.push({
          targetId: target.id,
          kind: 'script',
          executed: false,
          ok: true,
          shell: false,
          executable: canonicalExe,
          argv: scrubbedArgv,
        });
        continue;
      }

      processesSpawned += 1;
      const execResult = await new Promise<{
        readonly ok: boolean;
        readonly exitCode: number;
        readonly stdout: string;
        readonly stderr: string;
        readonly error?: string;
      }>((resolve) => {
        execFile(
          canonicalExe,
          [...target.args],
          {
            shell: false,
            ...(canonicalCwd === undefined ? {} : { cwd: canonicalCwd }),
            ...(target.env === undefined ? {} : { env: { ...process.env, ...target.env } }),
            timeout: target.timeoutMs ?? 5000,
            maxBuffer: 64 * 1024,
            windowsHide: true,
          },
          (error, stdout, stderr) => {
            const cleanStdout = redactConnectorText(String(stdout ?? ''), secrets);
            const cleanStderr = redactConnectorText(String(stderr ?? ''), secrets);
            if (error === null) {
              resolve({ ok: true, exitCode: 0, stdout: cleanStdout, stderr: cleanStderr });
              return;
            }
            const errObj = error as NodeJS.ErrnoException & {
              status?: number;
              code?: string | number;
            };
            const exitCode =
              typeof errObj.code === 'number'
                ? errObj.code
                : typeof errObj.status === 'number'
                  ? errObj.status
                  : 1;
            resolve({
              ok: false,
              exitCode,
              stdout: cleanStdout,
              stderr: cleanStderr,
              error: redactConnectorText(error.message, secrets),
            });
          },
        );
      });

      results.push({
        targetId: target.id,
        kind: 'script',
        executed: true,
        ok: execResult.ok,
        shell: false,
        executable: canonicalExe,
        argv: scrubbedArgv,
        exitCode: execResult.exitCode,
        stdout: execResult.stdout,
        stderr: execResult.stderr,
        ...(execResult.error === undefined ? {} : { error: execResult.error }),
      });
    } catch (error) {
      results.push({
        targetId: target.id,
        kind: 'script',
        executed: false,
        ok: false,
        shell: false,
        executable: redactConnectorText(target.executable, secrets),
        argv: scrubbedArgv,
        error: redactConnectorText(error instanceof Error ? error.message : String(error), secrets),
      });
    }
  }

  return {
    projectId: options.projectId,
    exportId: options.exportId,
    enabled: true,
    mode,
    executed: mode === 'live' && (networkRequestsSent > 0 || processesSpawned > 0),
    networkRequestsSent,
    processesSpawned,
    results,
  };
}
