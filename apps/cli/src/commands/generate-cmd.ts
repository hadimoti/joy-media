/* global process */
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import type { CliFlags } from '../cli.js';
import { getDefaultSqlitePath } from '../utils/config.js';
import { c, logError, logLine, logSuccess, printJson } from '../utils/logger.js';
import { locateFolderProject } from '../utils/project-folder-route.js';
import {
  MAX_GENERATED_IMAGE_BYTES,
  MAX_GENERATED_VIDEO_BYTES,
  buildWanGpSettingsFromInput,
  controlStrataVram,
  createCliWanGpMcpClient,
  downloadVerifiedWanGpFile,
  extractWanGpFinalMediaIds,
  extractWanGpJobProgress,
  generateRequestId,
  isWanGpAsyncUnsupportedError,
  readCliLocalBridgesConfig,
  resolvePinnedWanGpTransferUrl,
  type BridgeFetch,
} from './bridges-cmd.js';

const MAX_START_IMAGE_BYTES = 64 * 1024 * 1024;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_TIMEOUT_MS = 600_000;
const MIN_SEED = -1;
const MAX_UINT32_SEED = 4_294_967_295;
const ALLOWED_START_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif']);
const RESERVED_DOS_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/iu;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/u;

export interface GenerateWorkflowOptions {
  readonly providerId?: string | undefined;
  readonly kind: 'video' | 'image';
  readonly prompt: string;
  readonly modelId?: string | undefined;
  readonly templateId?: string | undefined;
  readonly projectDir?: string | undefined;
  readonly sqlitePath?: string | undefined;
  readonly aspectRatio?: string | undefined;
  readonly resolution?: string | undefined;
  readonly durationSeconds?: number | undefined;
  readonly fps?: number | undefined;
  readonly seed?: number | undefined;
  readonly steps?: number | undefined;
  readonly negativePrompt?: string | undefined;
  readonly startImagePath?: string | undefined;
  readonly outputPath?: string | undefined;
  readonly allowedStartImageRoots?: readonly string[] | undefined;
  readonly allowedOutputRoots?: readonly string[] | undefined;
  readonly forbidJoyprojOutput?: boolean | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly awaitCompletion?: boolean | undefined;
  readonly deferStrataRestore?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly configPath?: string | undefined;
  readonly fetchFn?: BridgeFetch | undefined;
  readonly onProgress?:
    | ((info: {
        readonly jobId: string;
        readonly status: string;
        readonly progressPercent?: number | undefined;
        readonly phase?: string | undefined;
      }) => void)
    | undefined;
}

export type GenerateWorkflowResult =
  | {
      readonly ok: true;
      readonly providerId: 'wangp';
      readonly kind: 'video' | 'image';
      readonly jobId: string;
      readonly status: 'done' | 'running';
      readonly outputPath?: string | undefined;
      readonly sha256?: string | undefined;
      readonly bytes?: number | undefined;
      readonly mediaId?: string | undefined;
      readonly modelId?: string | undefined;
      readonly templateId?: string | undefined;
      readonly endpointKind: 'loopback' | 'lan-bridge';
      readonly localOnly: boolean;
      readonly preflight?: unknown;
      readonly strataYielded?: boolean | undefined;
      readonly strataRestoreAction?: 'load' | 'vram-restore' | undefined;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly jobId?: string | undefined;
      readonly details?: unknown;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export function suggestGeneratedExtension(
  kind: 'video' | 'image',
  contentType: string,
  filename?: string,
): string {
  const ext = filename ? extname(filename).toLowerCase() : '';
  if (ext && /^\.(?:mp4|webm|mov|mkv|png|jpe?g|webp)$/u.test(ext)) {
    return ext === '.jpeg' ? '.jpg' : ext;
  }
  const ct = contentType.toLowerCase();
  if (kind === 'video') {
    if (ct.includes('webm')) return '.webm';
    if (ct.includes('quicktime')) return '.mov';
    return '.mp4';
  }
  if (ct.includes('jpeg') || ct.includes('jpg')) return '.jpg';
  if (ct.includes('webp')) return '.webp';
  return '.png';
}

export function isSafeLocalPathSyntax(rawPath: string): {
  readonly ok: boolean;
  readonly reason?: string;
} {
  if (!rawPath || typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    return { ok: false, reason: 'Path must be a non-empty string.' };
  }
  if (rawPath.length > 4096) {
    return { ok: false, reason: 'Path exceeds maximum length (4096).' };
  }
  if (rawPath.includes('\0') || /[\r\n]/u.test(rawPath)) {
    return { ok: false, reason: 'Path contains forbidden control characters or NUL bytes.' };
  }
  if (
    rawPath.startsWith('\\\\') ||
    rawPath.startsWith('//') ||
    /^\\\\[?.][\\/]/u.test(rawPath) ||
    /^\/\/[?.]\//u.test(rawPath)
  ) {
    return { ok: false, reason: 'UNC and Windows device paths are not permitted.' };
  }
  if (/^[A-Za-z]:(?![\\/])/u.test(rawPath)) {
    return { ok: false, reason: 'Drive-relative paths are not permitted.' };
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]{1,}:/u.test(rawPath) && !WINDOWS_DRIVE_PREFIX_RE.test(rawPath)) {
    return { ok: false, reason: 'URI schemes are not permitted in local filesystem paths.' };
  }
  const bodyAfterDrive = WINDOWS_DRIVE_PREFIX_RE.test(rawPath) ? rawPath.slice(2) : rawPath;
  if (bodyAfterDrive.includes(':')) {
    return { ok: false, reason: 'NTFS alternate data streams are not permitted.' };
  }
  for (const segment of bodyAfterDrive.split(/[\\/]+/u)) {
    if (!segment || segment === '.') continue;
    if (segment === '..') continue;
    if (/[. ]$/u.test(segment)) {
      return { ok: false, reason: `Path segment "${segment}" ends with a dot or space.` };
    }
    const baseName = segment.split('.')[0]?.trim() ?? '';
    if (RESERVED_DOS_NAME_RE.test(baseName)) {
      return { ok: false, reason: `Reserved DOS device name "${segment}" is not permitted.` };
    }
  }
  return { ok: true };
}

function isInsideCanonicalRoot(
  candidatePath: string,
  rootPath: string,
  allowEqual: boolean,
): boolean {
  const rel = relative(rootPath, candidatePath);
  if (rel === '') return allowEqual;
  if (isAbsolute(rel)) return false;
  const firstSegment = rel.split(/[\\/]+/u)[0];
  return firstSegment !== '..';
}

function canonicalizeRootPath(absRoot: string): string {
  try {
    return realpathSync.native(absRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return absRoot;
    }
  }
  let cursor = absRoot;
  for (;;) {
    const parent = dirname(cursor);
    if (parent === cursor) return absRoot;
    cursor = parent;
    try {
      const canonicalAncestor = realpathSync.native(cursor);
      const suffix = relative(cursor, absRoot);
      return suffix === '' ? canonicalAncestor : join(canonicalAncestor, suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return absRoot;
      }
    }
  }
}

export function assertNoSymlinkOrJunctionInPath(
  absPath: string,
  options: {
    readonly allowedRoots?: readonly string[] | undefined;
    readonly allowEqualRoot?: boolean | undefined;
    readonly stopAtParent?: boolean | undefined;
    readonly checkLeafIfExists?: boolean | undefined;
  } = {},
):
  | { readonly ok: true; readonly canonicalPath: string }
  | { readonly ok: false; readonly code: string; readonly message: string } {
  const resolved = resolve(absPath);
  const parsed = parse(resolved);
  const root = parsed.root;
  const rest = resolved.slice(root.length);
  const allSegments = rest.split(/[\\/]+/u).filter(Boolean);
  const walkSegments =
    options.stopAtParent === true && allSegments.length > 0
      ? allSegments.slice(0, -1)
      : allSegments;

  let cursor = root;
  let deepestExisting = root;
  for (const segment of walkSegments) {
    cursor = join(cursor, segment);
    try {
      const st = lstatSync(cursor);
      if (st.isSymbolicLink()) {
        return {
          ok: false,
          code: 'SYMLINK_PATH_REFUSED',
          message: `Refused symbolic link or junction in path: ${cursor}`,
        };
      }
      deepestExisting = cursor;
    } catch (error) {
      const errCode = (error as NodeJS.ErrnoException).code;
      if (errCode === 'ENOENT') {
        break;
      }
      return {
        ok: false,
        code: 'PATH_UNREADABLE',
        message: `Cannot stat path segment "${cursor}" (${errCode ?? 'IO'}).`,
      };
    }
  }

  if (options.stopAtParent === true && options.checkLeafIfExists !== false) {
    try {
      const leafStat = lstatSync(resolved);
      if (leafStat.isSymbolicLink()) {
        return {
          ok: false,
          code: 'SYMLINK_PATH_REFUSED',
          message: `Refused symbolic link or junction at path: ${resolved}`,
        };
      }
      deepestExisting = resolved;
    } catch (error) {
      const errCode = (error as NodeJS.ErrnoException).code;
      if (errCode !== 'ENOENT') {
        return {
          ok: false,
          code: 'PATH_UNREADABLE',
          message: `Cannot stat target path "${resolved}" (${errCode ?? 'IO'}).`,
        };
      }
    }
  }

  let canonicalExisting: string;
  try {
    canonicalExisting = realpathSync.native(deepestExisting);
  } catch {
    canonicalExisting = deepestExisting;
  }
  const remainder = relative(deepestExisting, resolved);
  const canonicalPath = remainder === '' ? canonicalExisting : join(canonicalExisting, remainder);

  if (options.allowedRoots && options.allowedRoots.length > 0) {
    const allowEqual = options.allowEqualRoot === true;
    const inside = options.allowedRoots.some((rawRoot) => {
      const absRoot = resolve(rawRoot);
      const canonRoot = canonicalizeRootPath(absRoot);
      return isInsideCanonicalRoot(canonicalPath, canonRoot, allowEqual);
    });
    if (!inside) {
      return {
        ok: false,
        code: 'PATH_CONFINEMENT_VIOLATION',
        message: `Path "${canonicalPath}" escapes allowed confinement roots.`,
      };
    }
  }

  return { ok: true, canonicalPath };
}

function hasValidImageMagicBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 2) return false;
  // PNG: 89 50 4E 47
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return true;
  }
  // JPEG: FF D8 FF
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return true;
  }
  // WebP: RIFF....WEBP
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return true;
  }
  // BMP: BM
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return true;
  }
  // GIF: GIF87a / GIF89a
  if (
    bytes.byteLength >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return true;
  }
  return false;
}

function pathContainsJoyprojSegment(absPath: string): boolean {
  return absPath
    .split(/[\\/]+/u)
    .some((segment) => segment.length > 0 && segment.toLowerCase().endsWith('.joyproj'));
}

export function resolveSafeOutputPath(
  rawPath: string,
  options: {
    readonly allowedRoots?: readonly string[] | undefined;
    readonly forbidJoyproj?: boolean | undefined;
  } = {},
):
  | { readonly ok: true; readonly outputPath: string }
  | { readonly ok: false; readonly code: string; readonly message: string } {
  const syntax = isSafeLocalPathSyntax(rawPath);
  if (!syntax.ok) {
    return {
      ok: false,
      code: 'INVALID_OUTPUT_PATH',
      message: `Refused unsafe output path: ${syntax.reason}`,
    };
  }
  if (
    options.allowedRoots &&
    options.allowedRoots.length > 0 &&
    rawPath.split(/[\\/]+/u).some((segment) => segment === '..')
  ) {
    return {
      ok: false,
      code: 'PATH_CONFINEMENT_VIOLATION',
      message: 'Path traversal segments ("..") are not permitted in confined output paths.',
    };
  }
  const abs = resolve(rawPath);
  const walked = assertNoSymlinkOrJunctionInPath(abs, {
    allowedRoots: options.allowedRoots,
    allowEqualRoot: false,
    stopAtParent: true,
    checkLeafIfExists: true,
  });
  if (!walked.ok) {
    return {
      ok: false,
      code: walked.code === 'SYMLINK_PATH_REFUSED' ? 'OUTPUT_SYMLINK_REFUSED' : walked.code,
      message: walked.message,
    };
  }
  if (options.forbidJoyproj && pathContainsJoyprojSegment(walked.canonicalPath)) {
    return {
      ok: false,
      code: 'PATH_CONFINEMENT_VIOLATION',
      message: 'Generated outputs cannot be written inside a .joyproj folder.',
    };
  }
  return { ok: true, outputPath: walked.canonicalPath };
}

export function resolveStartImageSafe(
  rawPath: string,
  allowedRoots?: readonly string[],
):
  | {
      readonly ok: true;
      readonly bytes: Uint8Array;
      readonly sha256: string;
      readonly filename: string;
    }
  | { readonly ok: false; readonly code: string; readonly message: string } {
  const syntax = isSafeLocalPathSyntax(rawPath);
  if (!syntax.ok) {
    return {
      ok: false,
      code: 'INVALID_START_IMAGE',
      message: `Refused unsafe --start-image path syntax: ${syntax.reason}`,
    };
  }
  if (
    allowedRoots &&
    allowedRoots.length > 0 &&
    rawPath.split(/[\\/]+/u).some((segment) => segment === '..')
  ) {
    return {
      ok: false,
      code: 'PATH_CONFINEMENT_VIOLATION',
      message: 'Path traversal segments ("..") are not permitted in confined --start-image paths.',
    };
  }
  const ext = extname(rawPath).toLowerCase();
  if (!ALLOWED_START_IMAGE_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      code: 'START_IMAGE_TYPE_INVALID',
      message: `Unsupported --start-image extension "${ext || '(none)'}". Expected PNG, JPEG, WebP, BMP, or GIF.`,
    };
  }
  const abs = resolve(rawPath);
  // Layer 2: Walk EVERY ancestor directory from filesystem root down to the leaf.
  const walked = assertNoSymlinkOrJunctionInPath(abs, {
    allowedRoots,
    allowEqualRoot: false,
  });
  if (!walked.ok) {
    return {
      ok: false,
      code: walked.code === 'SYMLINK_PATH_REFUSED' ? 'START_IMAGE_SYMLINK_REFUSED' : walked.code,
      message: walked.message,
    };
  }
  if (!existsSync(abs)) {
    return { ok: false, code: 'START_IMAGE_MISSING', message: `Start image not found: ${abs}` };
  }
  let stat;
  try {
    stat = lstatSync(abs);
  } catch {
    return {
      ok: false,
      code: 'START_IMAGE_UNREADABLE',
      message: `Cannot stat start image: ${abs}`,
    };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return {
      ok: false,
      code: 'START_IMAGE_SYMLINK_REFUSED',
      message: 'Refused symlink or non-file --start-image.',
    };
  }
  if (stat.size === 0 || stat.size > MAX_START_IMAGE_BYTES) {
    return {
      ok: false,
      code: 'START_IMAGE_SIZE_INVALID',
      message: `Start image size (${stat.size} bytes) must be between 1 byte and ${MAX_START_IMAGE_BYTES} bytes.`,
    };
  }
  const canonical = realpathSync.native(abs);
  const bytes = new Uint8Array(readFileSync(canonical));
  if (!hasValidImageMagicBytes(bytes)) {
    return {
      ok: false,
      code: 'START_IMAGE_TYPE_INVALID',
      message:
        'Start image content does not match a supported image format (PNG, JPEG, WebP, BMP, GIF).',
    };
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { ok: true, bytes, sha256, filename: basename(canonical) };
}

export function resolveProjectBaseDir(
  rawProject: string | undefined,
  sqlitePath?: string,
):
  | { readonly ok: true; readonly dir?: string | undefined }
  | { readonly ok: false; readonly code: string; readonly message: string } {
  if (!rawProject || rawProject.trim().length === 0) {
    return { ok: true, dir: undefined };
  }
  const trimmed = rawProject.trim();
  const syntax = isSafeLocalPathSyntax(trimmed);
  if (!syntax.ok) {
    return {
      ok: false,
      code: 'INVALID_PROJECT_DIR',
      message: `Refused unsafe --project path: ${syntax.reason}`,
    };
  }
  const abs = resolve(trimmed);
  const lower = trimmed.toLowerCase();
  if (lower.endsWith('.sqlite') || lower.endsWith('.db')) {
    const parent = dirname(abs);
    const walked = assertNoSymlinkOrJunctionInPath(parent, { allowEqualRoot: true });
    if (!walked.ok) return walked;
    return { ok: true, dir: walked.canonicalPath };
  }
  if (existsSync(abs)) {
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      return {
        ok: false,
        code: 'INVALID_PROJECT_DIR',
        message: `Cannot stat --project path: ${abs}`,
      };
    }
    if (st.isSymbolicLink()) {
      return {
        ok: false,
        code: 'PROJECT_SYMLINK_REFUSED',
        message: `Refused symbolic link or junction for --project: ${abs}`,
      };
    }
    if (st.isDirectory()) {
      const walked = assertNoSymlinkOrJunctionInPath(abs, { allowEqualRoot: true });
      if (!walked.ok) return walked;
      return { ok: true, dir: walked.canonicalPath };
    }
    return {
      ok: false,
      code: 'INVALID_PROJECT_DIR',
      message: `--project must be a directory, .joyproj folder, .sqlite file, or registered project ID (got file "${abs}").`,
    };
  }
  if (!trimmed.includes('/') && !trimmed.includes('\\') && !trimmed.includes(':')) {
    try {
      const catalogPath = sqlitePath ?? getDefaultSqlitePath({ provision: false });
      const located = locateFolderProject(catalogPath, trimmed);
      if (located) {
        const walked = assertNoSymlinkOrJunctionInPath(resolve(located), { allowEqualRoot: true });
        if (!walked.ok) return walked;
        return { ok: true, dir: walked.canonicalPath };
      }
    } catch {
      // Treat unreadable catalog as not found below.
    }
  }
  return {
    ok: false,
    code: 'PROJECT_NOT_FOUND',
    message: `Project directory or registered project ID not found: "${trimmed}".`,
  };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

function resolveOutputDestination(
  options: GenerateWorkflowOptions,
  resolvedProjectDir: string | undefined,
  ext: string,
  jobId: string,
):
  | { readonly ok: true; readonly outputPath: string }
  | { readonly ok: false; readonly code: string; readonly message: string } {
  if (options.outputPath && options.outputPath.trim().length > 0) {
    return resolveSafeOutputPath(options.outputPath.trim(), {
      allowedRoots: options.allowedOutputRoots,
      forbidJoyproj: options.forbidJoyprojOutput,
    });
  }
  const safeJob = jobId.replace(/[^A-Za-z0-9._-]+/gu, '-').slice(0, 48) || 'output';
  const defaultRoot =
    options.allowedOutputRoots && options.allowedOutputRoots.length > 0
      ? options.allowedOutputRoots[0]!
      : (resolvedProjectDir ?? process.cwd());
  const resolvedDefaultRoot = resolve(defaultRoot);
  const generatedDir =
    basename(resolvedDefaultRoot).toLowerCase() === 'generated'
      ? resolvedDefaultRoot
      : join(resolvedDefaultRoot, 'generated');
  const rawDest = join(generatedDir, `wangp-${options.kind}-${safeJob}${ext}`);
  return resolveSafeOutputPath(rawDest, {
    allowedRoots: options.allowedOutputRoots,
    forbidJoyproj: options.forbidJoyprojOutput,
  });
}

export async function runGenerateWorkflow(
  options: GenerateWorkflowOptions,
): Promise<GenerateWorkflowResult> {
  const provider = (options.providerId ?? 'wangp').toLowerCase();
  if (provider !== 'wangp') {
    return {
      ok: false,
      code: 'UNSUPPORTED_PROVIDER',
      message: `Unsupported CLI generate provider "${provider}". Currently only local "wangp" is supported.`,
    };
  }

  if (
    options.seed !== undefined &&
    (!Number.isSafeInteger(options.seed) ||
      options.seed < MIN_SEED ||
      options.seed > MAX_UINT32_SEED)
  ) {
    return {
      ok: false,
      code: 'INVALID_SEED',
      message: `Invalid seed "${String(options.seed)}". Expected an integer between ${MIN_SEED} and ${MAX_UINT32_SEED}.`,
    };
  }

  // Validate project directory & explicit output path BEFORE touching remote GPU server.
  const projectResolution = resolveProjectBaseDir(options.projectDir, options.sqlitePath);
  if (!projectResolution.ok) return projectResolution;
  const resolvedProjectDir = projectResolution.dir;

  if (options.outputPath && options.outputPath.trim().length > 0) {
    const outCheck = resolveSafeOutputPath(options.outputPath.trim(), {
      allowedRoots: options.allowedOutputRoots,
      forbidJoyproj: options.forbidJoyprojOutput,
    });
    if (!outCheck.ok) return outCheck;
  }

  const loaded = readCliLocalBridgesConfig(options.configPath);
  const wangp = loaded.config.wangp;
  const created = createCliWanGpMcpClient(wangp, {
    projectId: resolvedProjectDir ? basename(resolvedProjectDir) : undefined,
    fetchFn: options.fetchFn,
    timeoutMs: Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 60_000),
  });
  if (!created.ok) {
    return { ok: false, code: created.code, message: created.message };
  }
  const { client } = created;
  const fetchFn: BridgeFetch = options.fetchFn ?? ((url, init) => fetch(url, init));

  const effectiveModelId =
    options.modelId?.trim() ||
    (options.kind === 'video' ? wangp.defaultVideoModelId : wangp.defaultImageModelId);
  const effectiveTemplateId =
    options.templateId?.trim() ||
    (options.kind === 'video' ? wangp.defaultTemplateVideo : wangp.defaultTemplateImage);

  const settings = buildWanGpSettingsFromInput({
    kind: options.kind,
    prompt: options.prompt,
    modelId: effectiveTemplateId ? undefined : effectiveModelId,
    templateId: effectiveTemplateId,
    aspectRatio: options.aspectRatio,
    resolution: options.resolution,
    durationSeconds: options.durationSeconds,
    fps: options.fps,
    seed: options.seed,
    steps: options.steps,
    negativePrompt: options.negativePrompt,
  });

  // Read optional start image before touching remote server.
  let startImage:
    { readonly bytes: Uint8Array; readonly sha256: string; readonly filename: string } | undefined;
  if (options.startImagePath) {
    const resolved = resolveStartImageSafe(options.startImagePath, options.allowedStartImageRoots);
    if (!resolved.ok) return resolved;
    startImage = resolved;
  }

  try {
    await client.initialize();
  } catch (error) {
    return {
      ok: false,
      code: 'WANGP_CONNECT_FAILED',
      message: error instanceof Error ? error.message : String(error),
    };
  }

  // Optional I2V start-image upload staging (pinned to WanGP MCP origin).
  if (startImage) {
    try {
      const ticketRes = await client.callTool('wangp_session', {
        action: 'create_file_upload',
        arguments: {
          filename: startImage.filename,
          size_bytes: startImage.bytes.byteLength,
          sha256: startImage.sha256,
        },
      });
      if (ticketRes.isError) {
        return { ok: false, code: 'UPLOAD_TICKET_FAILED', message: ticketRes.text };
      }
      const ticket = isRecord(ticketRes.parsed) ? ticketRes.parsed : {};
      const uploadUrl = asNonEmptyString(ticket.upload_url) ?? asNonEmptyString(ticket.url);
      const docRef =
        asNonEmptyString(ticket.document_ref) ??
        asNonEmptyString(ticket.path) ??
        `@documents/${startImage.filename}`;
      if (!uploadUrl) {
        return {
          ok: false,
          code: 'UPLOAD_URL_MISSING',
          message: 'WanGP create_file_upload response did not include an upload_url.',
        };
      }
      const pinned = resolvePinnedWanGpTransferUrl(uploadUrl, client.pinnedOrigin);
      const putRes = await fetchFn(pinned.toString(), {
        method: 'PUT',
        headers: {
          ...client.getAuthHeaders(),
          'content-type': 'application/octet-stream',
          'content-length': String(startImage.bytes.byteLength),
        },
        body: Buffer.from(startImage.bytes),
        redirect: 'manual',
      });
      if (!putRes.ok) {
        return {
          ok: false,
          code: 'UPLOAD_FAILED',
          message: `WanGP start-image upload failed (HTTP ${putRes.status}).`,
        };
      }
      settings.image_start = docRef;
    } catch (error) {
      return {
        ok: false,
        code: 'UPLOAD_FAILED',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // Preflight validation via wangp_validate before yielding VRAM or submitting GPU work.
  let preflight: unknown;
  try {
    const valRes = await client.callTool('wangp_validate', { settings });
    preflight = valRes.parsed ?? valRes.text;
    const valObj = isRecord(valRes.parsed) ? valRes.parsed : undefined;
    if (valRes.isError || valObj?.valid === false) {
      const msg =
        asNonEmptyString(valObj?.error) ??
        asNonEmptyString(valObj?.message) ??
        (Array.isArray(valObj?.errors) ? valObj.errors.join('; ') : undefined) ??
        valRes.text ??
        'WanGP validation rejected the generation settings.';
      return {
        ok: false,
        code: 'PREFLIGHT_REJECTED',
        message: msg,
        details: preflight,
      };
    }
  } catch (error) {
    return {
      ok: false,
      code: 'PREFLIGHT_FAILED',
      message: error instanceof Error ? error.message : String(error),
    };
  }

  // Optional single-GPU Strata VRAM yield -> restored in finally unless deferred to host job tracker.
  // For fire-and-forget async calls without a host tracker, skip yielding so we never immediately
  // reload Strata VRAM into an active WanGP GPU job.
  const strataCfg = loaded.config.strata;
  const shouldAwait = options.awaitCompletion !== false;
  const isFireAndForgetNoTracker = !shouldAwait && options.deferStrataRestore !== true;
  let strataYielded = false;
  let strataRestoreDeferred = false;
  let restoreAction: 'load' | 'vram-restore' | undefined;
  if (
    strataCfg.enabled &&
    strataCfg.gpuCoexistenceMode !== 'keep-loaded' &&
    !isFireAndForgetNoTracker
  ) {
    const yieldAction =
      strataCfg.gpuCoexistenceMode === 'unload-during-visual' ? 'unload' : 'vram-shrink';
    restoreAction =
      strataCfg.gpuCoexistenceMode === 'unload-during-visual' ? 'load' : 'vram-restore';
    const yieldRes = await controlStrataVram(strataCfg, yieldAction, { fetchFn: options.fetchFn });
    if (yieldRes.ok) {
      strataYielded = true;
    } else {
      restoreAction = undefined;
    }
  }

  const restoreStrata = async (): Promise<void> => {
    if (!strataYielded || !restoreAction) return;
    const action = restoreAction;
    restoreAction = undefined;
    try {
      await controlStrataVram(strataCfg, action, { fetchFn: options.fetchFn });
    } catch {
      // Non-fatal restore error must not fail verified generation output.
    }
  };

  try {
    const requestId = options.idempotencyKey?.trim() || generateRequestId();
    let genRes = await client.callTool('wangp_generate', {
      settings,
      request_id: requestId,
      wait: false,
    });
    if (genRes.isError && isWanGpAsyncUnsupportedError(genRes.text)) {
      genRes = await client.callTool('wangp_generate', {
        settings,
        request_id: requestId,
        wait: true,
        timeout_s: Math.max(10, Math.round((options.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)),
      });
    }
    if (genRes.isError) {
      return {
        ok: false,
        code: 'GENERATION_SUBMIT_FAILED',
        message: genRes.text || 'WanGP rejected generation submission.',
      };
    }

    const genObj = isRecord(genRes.parsed) ? genRes.parsed : {};
    const jobId = asNonEmptyString(genObj.job_id) ?? asNonEmptyString(genObj.jobId) ?? requestId;
    const immediateFinals = extractWanGpFinalMediaIds(genRes.parsed);

    if (!shouldAwait && immediateFinals.length === 0) {
      if (options.deferStrataRestore === true && strataYielded && restoreAction) {
        strataRestoreDeferred = true;
      }
      return {
        ok: true,
        providerId: 'wangp',
        kind: options.kind,
        jobId,
        status: 'running',
        ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
        ...(effectiveTemplateId ? { templateId: effectiveTemplateId } : {}),
        endpointKind: client.endpointKind,
        localOnly: client.localOnly,
        preflight,
        strataYielded,
        ...(strataRestoreDeferred && restoreAction ? { strataRestoreAction: restoreAction } : {}),
      };
    }

    let finals = immediateFinals;
    if (finals.length === 0) {
      const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      const pollMs = Math.max(1, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
      for (;;) {
        if (Date.now() > deadline) {
          return {
            ok: false,
            code: 'GENERATION_TIMEOUT',
            message: `WanGP job "${jobId}" did not finish before timeout.`,
            jobId,
          };
        }
        const pollRes = await client.callTool('wangp_session', {
          action: 'get_job',
          arguments: { job_id: jobId, event_limit: 0 },
        });
        if (pollRes.isError) {
          return {
            ok: false,
            code: 'GENERATION_POLL_FAILED',
            message: pollRes.text || `Failed to poll job "${jobId}".`,
            jobId,
          };
        }
        const info = extractWanGpJobProgress(pollRes.parsed);
        options.onProgress?.({
          jobId,
          status: info.status,
          progressPercent: info.progressPercent,
          phase: info.phase,
        });
        if (info.status === 'done' || info.status === 'succeeded' || info.status === 'completed') {
          finals = extractWanGpFinalMediaIds(pollRes.parsed);
          break;
        }
        if (info.status === 'failed' || info.status === 'error') {
          return {
            ok: false,
            code: 'GENERATION_FAILED',
            message: info.error ?? `WanGP job "${jobId}" failed.`,
            jobId,
          };
        }
        if (info.status === 'cancelled' || info.status === 'canceled') {
          return {
            ok: false,
            code: 'GENERATION_CANCELLED',
            message: `WanGP job "${jobId}" was cancelled.`,
            jobId,
          };
        }
        await sleepMs(pollMs);
      }
    }

    if (finals.length === 0) {
      return {
        ok: false,
        code: 'NO_FINAL_OUTPUT',
        message: `WanGP job "${jobId}" completed without returning any final gallery item.`,
        jobId,
      };
    }

    const finalItem = finals[0]!;
    const dlRes = await client.callTool('wangp_session', {
      action: 'create_file_download',
      arguments: { source: finalItem.mediaId, include_sha256: true },
    });
    if (dlRes.isError) {
      return {
        ok: false,
        code: 'DOWNLOAD_TICKET_FAILED',
        message: dlRes.text || 'WanGP create_file_download failed.',
        jobId,
      };
    }
    const dlObj = isRecord(dlRes.parsed) ? dlRes.parsed : {};
    const downloadUrl = asNonEmptyString(dlObj.download_url) ?? asNonEmptyString(dlObj.url);
    const expectedSha256 = asNonEmptyString(dlObj.sha256);
    if (!downloadUrl) {
      return {
        ok: false,
        code: 'DOWNLOAD_URL_MISSING',
        message: 'WanGP create_file_download did not return a download_url.',
        jobId,
      };
    }

    const maxBytes =
      options.kind === 'video' ? MAX_GENERATED_VIDEO_BYTES : MAX_GENERATED_IMAGE_BYTES;
    const downloaded = await downloadVerifiedWanGpFile(downloadUrl, client.pinnedOrigin, {
      expectedSha256,
      maxBytes,
      headers: client.getAuthHeaders(),
      fetchFn: options.fetchFn,
      timeoutMs: Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 120_000),
    });

    const ext = suggestGeneratedExtension(options.kind, downloaded.contentType, finalItem.filename);
    const dest = resolveOutputDestination(options, resolvedProjectDir, ext, jobId);
    if (!dest.ok) {
      return { ok: false, code: dest.code, message: dest.message, jobId };
    }
    const outputPath = dest.outputPath;
    mkdirSync(dirname(outputPath), { recursive: true });
    // Re-verify parent & target path right before staging write to close any race window.
    const preWriteCheck = resolveSafeOutputPath(outputPath, {
      allowedRoots: options.allowedOutputRoots,
      forbidJoyproj: options.forbidJoyprojOutput,
    });
    if (!preWriteCheck.ok) {
      return { ok: false, code: preWriteCheck.code, message: preWriteCheck.message, jobId };
    }
    const partPath = `${preWriteCheck.outputPath}.${process.pid}.${Date.now().toString(36)}.part`;
    try {
      writeFileSync(partPath, downloaded.bytes);
      renameSync(partPath, preWriteCheck.outputPath);
    } catch (error) {
      try {
        unlinkSync(partPath);
      } catch {
        // Ignore cleanup failure.
      }
      throw error;
    }

    return {
      ok: true,
      providerId: 'wangp',
      kind: options.kind,
      jobId,
      status: 'done',
      outputPath: preWriteCheck.outputPath,
      sha256: downloaded.sha256,
      bytes: downloaded.bytes.byteLength,
      mediaId: finalItem.mediaId,
      ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
      ...(effectiveTemplateId ? { templateId: effectiveTemplateId } : {}),
      endpointKind: client.endpointKind,
      localOnly: client.localOnly,
      preflight,
      strataYielded,
    };
  } catch (error) {
    return {
      ok: false,
      code: 'GENERATION_ERROR',
      message: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (!strataRestoreDeferred) {
      await restoreStrata();
    }
  }
}

export async function handleGenerateCommand(
  _subArgs: readonly string[],
  flags: Partial<CliFlags>,
  deps: {
    readonly configPath?: string | undefined;
    readonly fetchFn?: BridgeFetch | undefined;
    readonly pollIntervalMs?: number | undefined;
  } = {},
): Promise<number> {
  const provider = (flags.provider ?? 'wangp').toLowerCase();
  if (provider !== 'wangp') {
    const msg = `Unsupported --provider "${provider}". Expected "wangp".`;
    if (flags.json) printJson({ ok: false, code: 'UNSUPPORTED_PROVIDER', message: msg });
    else logError(msg);
    return 2;
  }
  if (flags.kind !== 'video' && flags.kind !== 'image') {
    const msg = 'Missing or invalid --kind. Expected --kind <video|image>.';
    if (flags.json) printJson({ ok: false, code: 'INVALID_KIND', message: msg });
    else logError(msg);
    return 2;
  }
  if (!flags.prompt || flags.prompt.trim().length === 0) {
    const msg = 'Missing required --prompt "...".';
    if (flags.json) printJson({ ok: false, code: 'MISSING_PROMPT', message: msg });
    else logError(msg);
    return 2;
  }

  const result = await runGenerateWorkflow({
    providerId: provider,
    kind: flags.kind,
    prompt: flags.prompt.trim(),
    modelId: flags.model,
    templateId: flags.template,
    projectDir: flags.projectFolder ?? flags.project,
    sqlitePath: flags.sqlitePath,
    aspectRatio: flags.aspect,
    resolution: flags.resolution,
    durationSeconds: flags.duration,
    fps: flags.fps,
    seed: flags.seed,
    steps: flags.steps,
    negativePrompt: flags.negativePrompt,
    startImagePath: flags.startImage,
    outputPath: flags.output ?? flags.out,
    idempotencyKey: flags.idempotencyKey,
    timeoutMs: flags.timeoutMs,
    configPath: deps.configPath,
    fetchFn: deps.fetchFn,
    pollIntervalMs: deps.pollIntervalMs,
    onProgress: flags.json
      ? undefined
      : (info) => {
          const pct = info.progressPercent !== undefined ? ` ${info.progressPercent}%` : '';
          const phase = info.phase ? ` (${info.phase})` : '';
          logLine(`  ${c(`[${info.jobId}]`, 'cyan')} ${info.status}${pct}${phase}`);
        },
  });

  if (flags.json) {
    printJson(result);
    return result.ok ? 0 : 1;
  }

  if (!result.ok) {
    logError(`Generation failed (${result.code}): ${result.message}`);
    return 1;
  }
  logSuccess(
    `Generated ${result.kind} via WanGP (0 credits): ${result.outputPath ?? result.jobId} (${result.bytes ?? 0} bytes, sha256=${result.sha256?.slice(0, 12) ?? 'n/a'})`,
  );
  return 0;
}
