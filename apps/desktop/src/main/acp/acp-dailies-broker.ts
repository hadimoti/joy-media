import { createHash, randomUUID } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isSafeLocalPathSyntax } from '../../file-boundary.js';
import { isAllowedEditorOrigin } from '../../origin-policy.js';
import { sniffMediaMime } from '../media-mime-sniff.js';
import { isProtectedProjectStoragePath } from './vendor/openfilm/agents.js';

export type AcpDailySourceKind = 'proof' | 'library' | 'render';

export type AcpDailyImageMime = 'image/png' | 'image/jpeg' | 'image/webp';

export interface AcpDailyFrameEvent {
  readonly kind: 'dailies-frame';
  readonly conversationId: string;
  readonly requestId: string;
  /** Deterministic ID per normalized file path within the turn so re-renders update in place. */
  readonly frameId: string;
  /** Starts at 1; increments (2, 3...) when the same file is re-rendered with a new mtime/digest. */
  readonly revision: number;
  /** Ephemeral privileged URL (`joy-acp-peek://frame/<uuid>`); never a raw filesystem path. */
  readonly previewUrl: string;
  /** Sanitized basename only (e.g. `sc2_6.5s.png`). */
  readonly displayName: string;
  /** Optional sanitized immediate parent folder name (e.g. `proofs`). */
  readonly folderLabel?: string | undefined;
  readonly sourceKind: AcpDailySourceKind;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly capturedAtMs: number;
}

export interface AcpDailyPeekEntry {
  readonly token: string;
  readonly mimeType: AcpDailyImageMime;
  readonly bytes: Buffer;
  readonly conversationId: string;
  readonly requestId: string;
}

export interface AcpDailiesToolCallLike {
  readonly callId: string;
  readonly title: string;
  readonly kind: string;
  readonly status: 'pending' | 'in_progress' | 'completed' | 'failed';
  readonly input?: unknown;
  readonly output?: unknown;
  readonly locations?: readonly unknown[] | undefined;
}

export interface AcpDailiesInspectInput {
  readonly conversationId: string;
  readonly requestId: string;
  readonly workspaceCwd: string;
  readonly turnStartedAtMs: number;
  readonly toolCall: AcpDailiesToolCallLike;
}

export interface AcpDailiesBrokerOptions {
  readonly appHomes?: readonly string[] | undefined;
  readonly assetLibraryDirs?: (() => readonly string[]) | undefined;
  readonly maxFramesPerTurn?: number | undefined;
  readonly maxBytesPerTurn?: number | undefined;
  readonly maxRetainedTurns?: number | undefined;
  readonly maxSingleFileBytes?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
}

export interface AcpDailiesBroker {
  inspectToolCall(input: AcpDailiesInspectInput): Promise<readonly AcpDailyFrameEvent[]>;
  readFrameByToken(token: string): AcpDailyPeekEntry | undefined;
  revokeConversation(conversationId: string): void;
  dispose(): void;
}

const DEFAULT_MAX_FRAMES_PER_TURN = 12;
const DEFAULT_MAX_BYTES_PER_TURN = 32 * 1024 * 1024;
const DEFAULT_MAX_RETAINED_TURNS = 2;
const DEFAULT_MAX_SINGLE_FILE_BYTES = 12 * 1024 * 1024;
const MAX_BATCH_DIRS_PER_TOOL = 3;
const MAX_DIMENSION = 65_536;

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp)$/i;
const TITLE_PATH_PREFIX_RE =
  /^(?:File|Read|Write|View|Edit|Created|Saved|Render(?:ed)?|Inspect(?:ed)?)\s+(.+)$/i;
const PATH_INPUT_KEY_RE =
  /^(?:path|file_?path|target_?file|output_?path|out_?path|out_?dir|output_?dir|dir|directory|dest|destination|cwd|file|image_?path|frame_?path)$/i;
const COMMAND_INPUT_KEY_RE = /^(?:command|commandline|cmd|script|bash|shell)$/i;

const SENSITIVE_DIR_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.gemini',
  '.codex',
  '.claude',
  '.qwen',
  '.config',
  '.git',
  '.kube',
  '.docker',
  '.joy-media',
]);

const SENSITIVE_FILE_NAMES = new Set([
  'providers.json',
  'secrets.db',
  'secrets.db-wal',
  'secrets.db-shm',
  'local-database.sqlite',
  'local-database.sqlite-wal',
  'local-database.sqlite-shm',
  'run.json',
  'key',
  'id_rsa',
  'id_ed25519',
  'credentials',
  'credentials.json',
  '.env',
  '.npmrc',
  '.netrc',
]);

const SENSITIVE_FILE_EXT_RE =
  /\.(?:pem|key|p12|pfx|kdbx|sqlite|sqlite3|sqlite-wal|sqlite-shm|db)$/i;

const UUID_PATH_RE = /^\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function normalizePathKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideOrEqual(candidate: string, ancestor: string): boolean {
  if (!candidate || !ancestor) return false;
  const normCandidate = normalizePathKey(candidate);
  const normAncestor = normalizePathKey(ancestor);
  const rel = path.relative(normAncestor, normCandidate);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
}

function stripControlChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code > 0x1f && code !== 0x7f) out += value[i];
  }
  return out;
}

function sanitizeLabel(raw: string, maxLen: number): string {
  return stripControlChars(raw.normalize('NFC')).trim().slice(0, maxLen);
}

function isAllowedImageMime(mime: string | undefined): mime is AcpDailyImageMime {
  return mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/webp';
}

function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.byteLength < 24) return undefined;
  // IHDR chunk starts at byte 12
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) {
    return undefined;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width <= 0 || height <= 0 || width > MAX_DIMENSION || height > MAX_DIMENSION) {
    return undefined;
  }
  return { width, height };
}

function parseWebpDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.byteLength < 25) return undefined;
  const fourcc = String.fromCharCode(
    bytes[12] ?? 0,
    bytes[13] ?? 0,
    bytes[14] ?? 0,
    bytes[15] ?? 0,
  );
  if (fourcc === 'VP8X') {
    if (bytes.byteLength < 30) return undefined;
    const width = 1 + ((bytes[24] ?? 0) | ((bytes[25] ?? 0) << 8) | ((bytes[26] ?? 0) << 16));
    const height = 1 + ((bytes[27] ?? 0) | ((bytes[28] ?? 0) << 8) | ((bytes[29] ?? 0) << 16));
    if (width <= 0 || height <= 0 || width > MAX_DIMENSION || height > MAX_DIMENSION) {
      return undefined;
    }
    return { width, height };
  }
  if (fourcc === 'VP8L') {
    if (bytes.byteLength < 25 || bytes[20] !== 0x2f) return undefined;
    const b0 = bytes[21] ?? 0;
    const b1 = bytes[22] ?? 0;
    const b2 = bytes[23] ?? 0;
    const b3 = bytes[24] ?? 0;
    const bits = (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    if (width <= 0 || height <= 0 || width > MAX_DIMENSION || height > MAX_DIMENSION) {
      return undefined;
    }
    return { width, height };
  }
  if (fourcc === 'VP8 ') {
    if (bytes.byteLength < 30) return undefined;
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return undefined;
    const width = ((bytes[26] ?? 0) | ((bytes[27] ?? 0) << 8)) & 0x3fff;
    const height = ((bytes[28] ?? 0) | ((bytes[29] ?? 0) << 8)) & 0x3fff;
    if (width <= 0 || height <= 0 || width > MAX_DIMENSION || height > MAX_DIMENSION) {
      return undefined;
    }
    return { width, height };
  }
  return undefined;
}

function parseJpegDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let offset = 2;
  while (offset + 4 <= bytes.byteLength) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.byteLength && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.byteLength) break;
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) {
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8) || marker === 0x00) {
      continue;
    }
    if (offset + 2 > bytes.byteLength) break;
    const segLength = ((bytes[offset]! << 8) | bytes[offset + 1]!) >>> 0;
    if (segLength < 2 || offset + segLength > bytes.byteLength) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (offset + 7 > bytes.byteLength) break;
      const height = ((bytes[offset + 3]! << 8) | bytes[offset + 4]!) >>> 0;
      const width = ((bytes[offset + 5]! << 8) | bytes[offset + 6]!) >>> 0;
      if (width > 0 && height > 0 && width <= MAX_DIMENSION && height <= MAX_DIMENSION) {
        return { width, height };
      }
      return undefined;
    }
    offset += segLength;
  }
  return undefined;
}

/**
 * Pure binary header dimension parser for PNG, JPEG, and WebP buffers.
 */
export function parseImageDimensions(
  bytes: Uint8Array,
  mimeType: AcpDailyImageMime,
): { readonly width: number; readonly height: number } | undefined {
  if (mimeType === 'image/png') return parsePngDimensions(bytes);
  if (mimeType === 'image/webp') return parseWebpDimensions(bytes);
  return parseJpegDimensions(bytes);
}

function buildSystemDenyRoots(): readonly string[] {
  if (process.platform === 'win32') {
    const systemRoot = process.env['SystemRoot'] || 'C:\\Windows';
    const programFiles = process.env['ProgramFiles'] || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    return [systemRoot, programFiles, programFilesX86];
  }
  return ['/etc', '/usr', '/proc', '/sys', '/root', '/boot', '/sbin', '/bin', '/dev'];
}

function isSensitiveOrDeniedPath(
  candidatePath: string,
  appHomes: readonly string[],
  systemDenyRoots: readonly string[],
): boolean {
  if (!isSafeLocalPathSyntax(candidatePath)) return true;
  if (isProtectedProjectStoragePath(candidatePath)) return true;
  if (/(?:^|[\\/])[^\\/]*\.joyproj(?:$|[\\/])/i.test(candidatePath)) return true;

  for (const home of appHomes) {
    if (home && isInsideOrEqual(candidatePath, home)) return true;
  }

  for (const sysRoot of systemDenyRoots) {
    if (sysRoot && isInsideOrEqual(candidatePath, sysRoot)) return true;
  }

  // On POSIX, deny `/var` except when inside `os.tmpdir()` (e.g. macOS `/var/folders/...`).
  if (
    process.platform !== 'win32' &&
    isInsideOrEqual(candidatePath, '/var') &&
    !isInsideOrEqual(candidatePath, tmpdir())
  ) {
    return true;
  }

  const normalized = candidatePath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i += 1) {
    const segLower = segments[i]!.toLowerCase();
    if (SENSITIVE_DIR_SEGMENTS.has(segLower)) return true;
    if (segLower === '.env' || segLower.startsWith('.env.')) return true;
  }

  const baseLower = (segments[segments.length - 1] ?? '').toLowerCase();
  if (SENSITIVE_FILE_NAMES.has(baseLower) || SENSITIVE_FILE_EXT_RE.test(baseLower)) {
    return true;
  }
  return false;
}

function stripWrappingPunctuation(raw: string): string {
  return raw
    .trim()
    .replace(/^['"`([{<]+/, '')
    .replace(/['"`)\]}.,;:!?]+$/, '')
    .trim();
}

function extractPathsFromText(
  text: string,
  fileTargets: Set<string>,
  dirTargets: Set<string>,
): void {
  if (!text || text.length === 0) return;
  const bounded = text.length > 32_768 ? text.slice(0, 32_768) : text;

  // 1. Quoted or unquoted Windows / POSIX paths pointing to images
  const imageMatches = bounded.matchAll(
    /(?:["'`])((?:[A-Za-z]:[\\/]|\/|\.\.?[\\/])[^"'`\r\n]{1,512}?\.(?:png|jpe?g|webp))(?:["'`])|((?:[A-Za-z]:[\\/]|\/|\.\.?[\\/])[^\s"'`<>|*?()[\]{},;]{1,512}?\.(?:png|jpe?g|webp))|(?:^|[\s"'`=(])([A-Za-z0-9._-]+(?:[\\/][A-Za-z0-9._ -]+)*\.(?:png|jpe?g|webp))/gi,
  );
  for (const match of imageMatches) {
    const raw = stripWrappingPunctuation(match[1] ?? match[2] ?? match[3] ?? '');
    if (raw.length > 0 && raw.length <= 512) {
      fileTargets.add(raw);
    }
  }

  // 2. Absolute or relative directory hints (e.g. `--out proofs`, `C:\...\proofs`, `/tmp/.../frames`)
  const quotedDirs = bounded.matchAll(
    /(?:["'`])((?:[A-Za-z]:[\\/]|\/|\.\.?[\\/])[^"'`\r\n]{1,400})(?:["'`])/g,
  );
  for (const match of quotedDirs) {
    const raw = stripWrappingPunctuation(match[1] ?? '');
    if (raw.length > 0 && !IMAGE_EXT_RE.test(raw) && !/\.[a-z0-9]{1,6}$/i.test(raw)) {
      dirTargets.add(raw);
    }
  }

  const bareAbsDirs = bounded.matchAll(
    /(?:^|[\s=])((?:[A-Za-z]:[\\/]|\/)[^\s"'`<>|*?()[\]{},;]{2,400})/g,
  );
  for (const match of bareAbsDirs) {
    const raw = stripWrappingPunctuation(match[1] ?? '');
    if (raw.length > 0 && !IMAGE_EXT_RE.test(raw) && !/\.[a-z0-9]{1,6}$/i.test(raw)) {
      dirTargets.add(raw);
    }
  }

  const flaggedRelativeDirs = bounded.matchAll(
    /(?:--?(?:out(?:put)?[-_]?dir|dir|dest|frames[-_]?dir|proofs[-_]?dir)\s+|--?(?:out(?:put)?[-_]?dir|dir|dest)=|mkdir\s+(?:-p\s+)?|New-Item[^\r\n]*?-Path\s+)([^\s"'`<>|;]{1,200})/gi,
  );
  for (const match of flaggedRelativeDirs) {
    const raw = stripWrappingPunctuation(match[1] ?? '');
    if (raw.length > 0 && !IMAGE_EXT_RE.test(raw)) {
      dirTargets.add(raw);
    }
  }
}

function collectCandidatePaths(
  toolCall: AcpDailiesToolCallLike,
  workspaceCwd: string,
): { readonly files: readonly string[]; readonly dirs: readonly string[] } {
  const rawFiles = new Set<string>();
  const rawDirs = new Set<string>();

  const pushExplicitPath = (raw: string, preferDir = false): void => {
    const cleaned = stripWrappingPunctuation(raw);
    if (!cleaned || cleaned.length > 1024) return;
    if (IMAGE_EXT_RE.test(cleaned)) {
      rawFiles.add(cleaned);
    } else if (preferDir || !/\.[a-z0-9]{1,6}$/i.test(cleaned)) {
      rawDirs.add(cleaned);
    }
  };

  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      const p = typeof loc === 'string' ? loc : (loc as { path?: unknown } | null)?.path;
      if (typeof p === 'string') {
        pushExplicitPath(p);
      }
    }
  }

  if (typeof toolCall.title === 'string' && toolCall.title.length > 0) {
    const prefixMatch = TITLE_PATH_PREFIX_RE.exec(toolCall.title.trim());
    if (prefixMatch?.[1]) {
      pushExplicitPath(prefixMatch[1]);
    }
    extractPathsFromText(toolCall.title, rawFiles, rawDirs);
  }

  const walkValue = (val: unknown, depth: number, keyHint?: string): void => {
    if (depth > 4 || val === null || val === undefined) return;
    if (typeof val === 'string') {
      if (keyHint && PATH_INPUT_KEY_RE.test(keyHint)) {
        pushExplicitPath(val, /dir|cwd|dest/i.test(keyHint));
      } else if (keyHint && COMMAND_INPUT_KEY_RE.test(keyHint)) {
        extractPathsFromText(val, rawFiles, rawDirs);
      } else {
        extractPathsFromText(val, rawFiles, rawDirs);
      }
      return;
    }
    if (Array.isArray(val)) {
      const limit = Math.min(val.length, 32);
      for (let i = 0; i < limit; i += 1) {
        walkValue(val[i], depth + 1, keyHint);
      }
      return;
    }
    if (typeof val === 'object') {
      const entries = Object.entries(val as Record<string, unknown>);
      const limit = Math.min(entries.length, 32);
      for (let i = 0; i < limit; i += 1) {
        const [k, v] = entries[i]!;
        walkValue(v, depth + 1, k);
      }
    }
  };

  if (toolCall.input !== undefined) {
    walkValue(toolCall.input, 0);
  }
  if (toolCall.status === 'completed' && toolCall.output !== undefined) {
    walkValue(toolCall.output, 0);
  }

  const resolveAgainstWorkspace = (candidate: string): string | null => {
    // Reject obvious UNC / URL / device syntax BEFORE path.resolve could hide it
    if (
      candidate.includes('\0') ||
      candidate.startsWith('\\\\') ||
      candidate.startsWith('//') ||
      /^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)
    ) {
      return null;
    }
    const resolved = path.isAbsolute(candidate)
      ? candidate
      : workspaceCwd
        ? path.resolve(workspaceCwd, candidate)
        : candidate;
    return isSafeLocalPathSyntax(resolved) ? resolved : null;
  };

  const files: string[] = [];
  const seenFiles = new Set<string>();
  for (const candidate of rawFiles) {
    const resolved = resolveAgainstWorkspace(candidate);
    if (!resolved) continue;
    const key = normalizePathKey(resolved);
    if (!seenFiles.has(key)) {
      seenFiles.add(key);
      files.push(resolved);
    }
  }

  const dirs: string[] = [];
  const seenDirs = new Set<string>();
  const addDir = (candidate: string): void => {
    const resolved = resolveAgainstWorkspace(candidate);
    if (!resolved) return;
    const key = normalizePathKey(resolved);
    if (!seenDirs.has(key)) {
      seenDirs.add(key);
      dirs.push(resolved);
    }
  };

  for (const candidate of rawDirs) {
    addDir(candidate);
  }
  for (const file of files) {
    addDir(path.dirname(file));
  }

  return { files, dirs };
}

interface StoredDailyFrame {
  readonly frameId: string;
  readonly normalizedRealPath: string;
  revision: number;
  token: string;
  mimeType: AcpDailyImageMime;
  bytes: Buffer;
  size: number;
  mtimeMs: number;
  width?: number | undefined;
  height?: number | undefined;
  readonly displayName: string;
  readonly folderLabel?: string | undefined;
  readonly sourceKind: AcpDailySourceKind;
  capturedAtMs: number;
  readonly conversationId: string;
  readonly requestId: string;
}

interface TurnBucket {
  readonly key: string;
  readonly conversationId: string;
  readonly requestId: string;
  readonly framesByPath: Map<string, StoredDailyFrame>;
  readonly order: string[];
  totalBytes: number;
}

/**
 * Zero-trust Main-process dailies broker for JOY Media's Live Monitor Stage (Track T1).
 *
 * Security invariants:
 * - Paths never leave the main process; renderer receives only `joy-acp-peek://frame/<uuid>`.
 * - 5-layer fail-closed gate: syntax guard -> non-symlink `lstat` + size -> sensitive-root deny-list
 *   -> single-shot read + magic-byte sniff + dimension parser -> bounded RAM ring buffer.
 * - Zero persistent file handles or watchers (Windows `rm -rf` never hits `EBUSY`).
 */
export function createAcpDailiesBroker(options?: AcpDailiesBrokerOptions): AcpDailiesBroker {
  const maxFramesPerTurn = Math.max(1, options?.maxFramesPerTurn ?? DEFAULT_MAX_FRAMES_PER_TURN);
  const maxBytesPerTurn = Math.max(
    1024 * 1024,
    options?.maxBytesPerTurn ?? DEFAULT_MAX_BYTES_PER_TURN,
  );
  const maxRetainedTurns = Math.max(1, options?.maxRetainedTurns ?? DEFAULT_MAX_RETAINED_TURNS);
  const maxSingleFileBytes = Math.max(
    1024,
    options?.maxSingleFileBytes ?? DEFAULT_MAX_SINGLE_FILE_BYTES,
  );
  const nowMs = options?.nowMs ?? (() => Date.now());
  const appHomes = (options?.appHomes ?? []).filter((h): h is string => Boolean(h));
  const systemDenyRoots = buildSystemDenyRoots();

  const turns = new Map<string, TurnBucket>();
  const tokenIndex = new Map<string, StoredDailyFrame>();

  const evictTurn = (turnKey: string): void => {
    const bucket = turns.get(turnKey);
    if (!bucket) return;
    for (const frame of bucket.framesByPath.values()) {
      tokenIndex.delete(frame.token);
    }
    bucket.framesByPath.clear();
    bucket.order.length = 0;
    bucket.totalBytes = 0;
    turns.delete(turnKey);
  };

  const getOrCreateTurn = (conversationId: string, requestId: string): TurnBucket => {
    const key = `${conversationId}::${requestId}`;
    const existing = turns.get(key);
    if (existing) {
      // Refresh LRU position
      turns.delete(key);
      turns.set(key, existing);
      return existing;
    }
    const bucket: TurnBucket = {
      key,
      conversationId,
      requestId,
      framesByPath: new Map(),
      order: [],
      totalBytes: 0,
    };
    turns.set(key, bucket);
    while (turns.size > maxRetainedTurns) {
      const oldest = turns.keys().next();
      if (oldest.done || oldest.value === key) break;
      evictTurn(oldest.value);
    }
    return bucket;
  };

  const evictOldestFrameFromTurn = (bucket: TurnBucket, protectedPathKey?: string): boolean => {
    for (let i = 0; i < bucket.order.length; i += 1) {
      const candidateKey = bucket.order[i]!;
      if (candidateKey === protectedPathKey) continue;
      bucket.order.splice(i, 1);
      const frame = bucket.framesByPath.get(candidateKey);
      if (frame) {
        bucket.framesByPath.delete(candidateKey);
        tokenIndex.delete(frame.token);
        bucket.totalBytes = Math.max(0, bucket.totalBytes - frame.bytes.byteLength);
      }
      return true;
    }
    return false;
  };

  const classifySourceKind = (
    realPath: string,
    displayName: string,
    toolCall: AcpDailiesToolCallLike,
  ): AcpDailySourceKind => {
    const libraryDirs = options?.assetLibraryDirs?.() ?? [];
    for (const libDir of libraryDirs) {
      if (libDir && isInsideOrEqual(realPath, libDir)) {
        return 'library';
      }
    }
    const toolNameText = `${toolCall.title} ${toolCall.kind}`.toLowerCase();
    if (toolNameText.includes('joy_render') || /(?:cover|final|export)/i.test(displayName)) {
      return 'render';
    }
    return 'proof';
  };

  const ingestCandidateFile = async (
    candidatePath: string,
    bucket: TurnBucket,
    toolCall: AcpDailiesToolCallLike,
  ): Promise<AcpDailyFrameEvent | null> => {
    // Layer 1: Syntax guard + early deny-list
    if (isSensitiveOrDeniedPath(candidatePath, appHomes, systemDenyRoots)) {
      return null;
    }

    // Layer 2: Non-symlink lstat + size bound + realpath
    let st;
    try {
      st = await fsp.lstat(candidatePath);
    } catch {
      return null;
    }
    if (st.isSymbolicLink() || !st.isFile()) return null;
    if (st.size <= 0 || st.size > maxSingleFileBytes) return null;

    let realPath: string;
    try {
      realPath = await fsp.realpath(candidatePath);
    } catch {
      return null;
    }

    // Layer 3: Re-check deny-list on canonical realpath (defeats symlinked parent dirs)
    if (isSensitiveOrDeniedPath(realPath, appHomes, systemDenyRoots)) {
      return null;
    }

    let realStat;
    try {
      realStat = await fsp.lstat(realPath);
    } catch {
      return null;
    }
    if (realStat.isSymbolicLink() || !realStat.isFile()) return null;
    if (realStat.size <= 0 || realStat.size > maxSingleFileBytes) return null;

    const normRealPath = normalizePathKey(realPath);
    const existing = bucket.framesByPath.get(normRealPath);
    if (existing && existing.size === realStat.size && existing.mtimeMs === realStat.mtimeMs) {
      // Unchanged file: check if quick skip is safe; only re-read if mtime/size changed.
      return null;
    }

    // Layer 4: Single-shot read (closes handle immediately -> zero Windows EBUSY locks) + magic sniff
    let rawBytes: Buffer;
    try {
      rawBytes = await fsp.readFile(realPath);
    } catch {
      return null;
    }
    if (
      rawBytes.byteLength <= 0 ||
      rawBytes.byteLength > maxSingleFileBytes ||
      rawBytes.byteLength > maxBytesPerTurn
    ) {
      return null;
    }

    const sniffed = sniffMediaMime(rawBytes.subarray(0, 64));
    if (!isAllowedImageMime(sniffed)) {
      return null;
    }

    if (existing && existing.bytes.equals(rawBytes)) {
      existing.mtimeMs = realStat.mtimeMs;
      existing.size = rawBytes.byteLength;
      return null;
    }

    const dims = parseImageDimensions(rawBytes, sniffed);
    const displayName = sanitizeLabel(path.basename(realPath), 120) || 'frame.png';
    const parentName = sanitizeLabel(path.basename(path.dirname(realPath)), 48);
    const folderLabel =
      parentName.length > 0 && parentName !== '.' && parentName !== path.parse(realPath).root
        ? parentName
        : undefined;
    const sourceKind = classifySourceKind(realPath, displayName, toolCall);
    const capturedAtMs = nowMs();

    // Layer 5: Bounded RAM ring buffer update
    if (existing) {
      const oldToken = existing.token;
      const oldSize = existing.bytes.byteLength;
      const nextToken = randomUUID();
      const projectedTotal = bucket.totalBytes - oldSize + rawBytes.byteLength;
      let currentTotal = projectedTotal;
      while (currentTotal > maxBytesPerTurn) {
        const before = bucket.totalBytes;
        if (!evictOldestFrameFromTurn(bucket, normRealPath)) break;
        currentTotal -= before - bucket.totalBytes;
      }
      if (bucket.totalBytes - oldSize + rawBytes.byteLength > maxBytesPerTurn) {
        return null;
      }

      tokenIndex.delete(oldToken);
      existing.revision += 1;
      existing.token = nextToken;
      existing.mimeType = sniffed;
      existing.bytes = rawBytes;
      existing.size = rawBytes.byteLength;
      existing.mtimeMs = realStat.mtimeMs;
      existing.width = dims?.width;
      existing.height = dims?.height;
      existing.capturedAtMs = capturedAtMs;
      bucket.totalBytes = Math.max(0, bucket.totalBytes - oldSize) + rawBytes.byteLength;
      tokenIndex.set(nextToken, existing);

      return {
        kind: 'dailies-frame',
        conversationId: bucket.conversationId,
        requestId: bucket.requestId,
        frameId: existing.frameId,
        revision: existing.revision,
        previewUrl: `joy-acp-peek://frame/${nextToken}`,
        displayName: existing.displayName,
        ...(existing.folderLabel ? { folderLabel: existing.folderLabel } : {}),
        sourceKind: existing.sourceKind,
        ...(existing.width !== undefined ? { width: existing.width } : {}),
        ...(existing.height !== undefined ? { height: existing.height } : {}),
        capturedAtMs,
      };
    }

    while (
      bucket.framesByPath.size >= maxFramesPerTurn ||
      bucket.totalBytes + rawBytes.byteLength > maxBytesPerTurn
    ) {
      if (!evictOldestFrameFromTurn(bucket)) break;
    }
    if (
      bucket.framesByPath.size >= maxFramesPerTurn ||
      bucket.totalBytes + rawBytes.byteLength > maxBytesPerTurn
    ) {
      return null;
    }

    const frameId = `df_${createHash('sha256').update(normRealPath).digest('hex').slice(0, 16)}`;
    const token = randomUUID();
    const stored: StoredDailyFrame = {
      frameId,
      normalizedRealPath: normRealPath,
      revision: 1,
      token,
      mimeType: sniffed,
      bytes: rawBytes,
      size: rawBytes.byteLength,
      mtimeMs: realStat.mtimeMs,
      ...(dims ? { width: dims.width, height: dims.height } : {}),
      displayName,
      ...(folderLabel ? { folderLabel } : {}),
      sourceKind,
      capturedAtMs,
      conversationId: bucket.conversationId,
      requestId: bucket.requestId,
    };

    bucket.framesByPath.set(normRealPath, stored);
    bucket.order.push(normRealPath);
    bucket.totalBytes += rawBytes.byteLength;
    tokenIndex.set(token, stored);

    return {
      kind: 'dailies-frame',
      conversationId: bucket.conversationId,
      requestId: bucket.requestId,
      frameId,
      revision: 1,
      previewUrl: `joy-acp-peek://frame/${token}`,
      displayName,
      ...(folderLabel ? { folderLabel } : {}),
      sourceKind,
      ...(dims ? { width: dims.width, height: dims.height } : {}),
      capturedAtMs,
    };
  };

  const scanCompletedOutputDirectory = async (
    dirPath: string,
    turnStartedAtMs: number,
  ): Promise<readonly string[]> => {
    if (isSensitiveOrDeniedPath(dirPath, appHomes, systemDenyRoots)) {
      return [];
    }
    let dirStat;
    try {
      dirStat = await fsp.lstat(dirPath);
    } catch {
      return [];
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];

    let realDir: string;
    try {
      realDir = await fsp.realpath(dirPath);
    } catch {
      return [];
    }
    if (isSensitiveOrDeniedPath(realDir, appHomes, systemDenyRoots)) {
      return [];
    }

    let entries;
    try {
      entries = await fsp.readdir(realDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const matched: Array<{ readonly fullPath: string; readonly mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      if (!IMAGE_EXT_RE.test(entry.name)) continue;
      const fullPath = path.join(realDir, entry.name);
      if (isSensitiveOrDeniedPath(fullPath, appHomes, systemDenyRoots)) continue;
      try {
        const st = await fsp.lstat(fullPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (st.size <= 0 || st.size > maxSingleFileBytes) continue;
        if (st.mtimeMs < turnStartedAtMs - 1000) continue;
        matched.push({ fullPath, mtimeMs: st.mtimeMs });
      } catch {
        // Ignore transient or unreadable file during scan
      }
    }

    matched.sort((a, b) => a.mtimeMs - b.mtimeMs);
    return matched.slice(-maxFramesPerTurn).map((m) => m.fullPath);
  };

  return {
    async inspectToolCall(input: AcpDailiesInspectInput): Promise<readonly AcpDailyFrameEvent[]> {
      const { files, dirs } = collectCandidatePaths(input.toolCall, input.workspaceCwd);
      if (files.length === 0 && dirs.length === 0) return [];

      const bucket = getOrCreateTurn(input.conversationId, input.requestId);
      const emitted: AcpDailyFrameEvent[] = [];
      const seenFiles = new Set<string>();

      for (const filePath of files) {
        const key = normalizePathKey(filePath);
        if (seenFiles.has(key)) continue;
        seenFiles.add(key);
        const event = await ingestCandidateFile(filePath, bucket, input.toolCall);
        if (event) emitted.push(event);
      }

      // Locked Trade-Off #2: one-shot non-locking non-recursive readdir batch discovery on completion
      if (input.toolCall.status === 'completed' && dirs.length > 0) {
        const dirsToScan = dirs.slice(0, MAX_BATCH_DIRS_PER_TOOL);
        for (const dirPath of dirsToScan) {
          const discovered = await scanCompletedOutputDirectory(dirPath, input.turnStartedAtMs);
          for (const filePath of discovered) {
            const key = normalizePathKey(filePath);
            if (seenFiles.has(key)) continue;
            seenFiles.add(key);
            const event = await ingestCandidateFile(filePath, bucket, input.toolCall);
            if (event) emitted.push(event);
          }
        }
      }

      return emitted;
    },

    readFrameByToken(token: string): AcpDailyPeekEntry | undefined {
      const frame = tokenIndex.get(token);
      if (!frame) return undefined;
      return {
        token: frame.token,
        mimeType: frame.mimeType,
        bytes: frame.bytes,
        conversationId: frame.conversationId,
        requestId: frame.requestId,
      };
    },

    revokeConversation(conversationId: string): void {
      for (const [key, bucket] of [...turns.entries()]) {
        if (bucket.conversationId === conversationId) {
          evictTurn(key);
        }
      }
    },

    dispose(): void {
      for (const key of [...turns.keys()]) {
        evictTurn(key);
      }
      tokenIndex.clear();
    },
  };
}

/**
 * Pure request handler for the privileged `joy-acp-peek://frame/<uuid>` custom protocol.
 * Serves strictly in-memory verified image bytes with fail-closed origin, CSP, and nosniff headers.
 */
export function handleAcpPeekProtocolRequest(
  request: Request,
  broker: Pick<AcpDailiesBroker, 'readFrameByToken'>,
  options: { readonly isDev: boolean },
): Response {
  const csp = "default-src 'none'; sandbox";
  const origin = request.headers.get('origin');
  const packagedOnly = !options.isDev;

  if (origin !== null && !isAllowedEditorOrigin(origin, packagedOnly)) {
    return new Response('Forbidden', {
      status: 403,
      headers: {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': csp,
      },
    });
  }

  const corsHeaders: Record<string, string> =
    origin !== null
      ? {
          'Access-Control-Allow-Origin': origin,
          Vary: 'Origin',
        }
      : {};

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        ...corsHeaders,
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': csp,
      },
    });
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: {
        ...corsHeaders,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': csp,
      },
    });
  }

  let token: string | undefined;
  try {
    const url = new URL(request.url);
    if (url.protocol === 'joy-acp-peek:' && url.hostname === 'frame') {
      const match = UUID_PATH_RE.exec(url.pathname);
      token = match?.[1];
    }
  } catch {
    token = undefined;
  }

  if (!token) {
    return new Response('Forbidden', {
      status: 403,
      headers: {
        ...corsHeaders,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': csp,
      },
    });
  }

  const entry = broker.readFrameByToken(token);
  if (!entry) {
    return new Response('Not Found', {
      status: 404,
      headers: {
        ...corsHeaders,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': csp,
      },
    });
  }

  return new Response(request.method === 'HEAD' ? null : new Uint8Array(entry.bytes), {
    status: 200,
    headers: {
      ...corsHeaders,
      'Content-Type': entry.mimeType,
      'Content-Length': String(entry.bytes.byteLength),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': csp,
    },
  });
}
