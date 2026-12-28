import { randomBytes } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { isSafeLocalPathSyntax } from '../../file-boundary.js';
import { isProtectedProjectStoragePath } from './vendor/openfilm/agents.js';

export interface AcpExportReceipt {
  readonly exportId: string;
  readonly fileName: string;
  readonly bytes: number;
  readonly durationSec: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly createdAtMs?: number;
}

export interface VerifiedExportRecord {
  readonly exportId: string;
  readonly canonicalOutputPath: string;
  readonly fileName: string;
  readonly bytes: number;
  readonly durationSec: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly dev: number;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly createdAtMs: number;
  readonly catalogProjectId?: string | undefined;
  readonly timelineProjectId?: string | undefined;
}

export interface VerifiedExportListScope {
  readonly catalogProjectId?: string | undefined;
  readonly projectId?: string | undefined;
}

export interface RegisterVerifiedExportInput {
  readonly outputPath: string;
  readonly bytes?: number | undefined;
  readonly durationSec: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly catalogProjectId?: string | undefined;
  readonly timelineProjectId?: string | undefined;
}

export type ResolveVerifiedExportPathResult =
  | {
      readonly ok: true;
      readonly canonicalOutputPath: string;
      readonly record: VerifiedExportRecord;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export interface VerifiedExportRegistryOptions {
  readonly maxEntries?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
}

export interface VerifiedExportRegistry {
  registerVerifiedExport(input: RegisterVerifiedExportInput): {
    readonly record: VerifiedExportRecord;
    readonly receipt: AcpExportReceipt;
  };
  resolveVerifiedPath(exportId: string): ResolveVerifiedExportPathResult;
  getRecord(exportId: string): VerifiedExportRecord | undefined;
  listRecentRecords(
    limit?: number,
    scope?: VerifiedExportListScope,
  ): readonly VerifiedExportRecord[];
  clear(): void;
}

const OPAQUE_EXPORT_ID_RE = /^exp_[A-Za-z0-9_-]{8,128}$/;
const DEFAULT_MAX_ENTRIES = 64;

function normalizePathForCompare(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function stripControlChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code > 0x1f && code !== 0x7f) out += value[i];
  }
  return out;
}

function sanitizeExportFileName(rawPath: string): string {
  const base = stripControlChars(basename(rawPath).normalize('NFC')).trim();
  if (base.length === 0 || base === '.' || base === '..') return 'joy-media-export.mp4';
  return base.slice(0, 180);
}

function finiteNonNegative(value: number, fallback = 0): number {
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function finitePositiveInt(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? Math.round(value) : fallback;
}

export function isValidOpaqueExportId(value: unknown): value is string {
  return typeof value === 'string' && OPAQUE_EXPORT_ID_RE.test(value);
}

export function toAcpExportReceipt(record: VerifiedExportRecord): AcpExportReceipt {
  return {
    exportId: record.exportId,
    fileName: record.fileName,
    bytes: record.bytes,
    durationSec: record.durationSec,
    width: record.width,
    height: record.height,
    fps: record.fps,
    createdAtMs: record.createdAtMs,
  };
}

/**
 * Main-process registry issuing opaque `exp_<base64url>` tokens exclusively for verified
 * `executeNativeLiveHeadlessRender` outputs. Renderer code can only pass back an opaque
 * `exportId`; every reveal/delivery call re-verifies `lstatSync` (non-symlink regular file)
 * and `(realpath, size, ino, mtimeMs)` to block arbitrary path acceptance and TOCTOU swaps.
 */
export function createVerifiedExportRegistry(
  options?: VerifiedExportRegistryOptions,
): VerifiedExportRegistry {
  const maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const nowMs = options?.nowMs ?? (() => Date.now());
  const records = new Map<string, VerifiedExportRecord>();

  return {
    registerVerifiedExport(input: RegisterVerifiedExportInput) {
      const rawPath = typeof input.outputPath === 'string' ? input.outputPath.trim() : '';
      if (!isSafeLocalPathSyntax(rawPath)) {
        throw new Error('Verified export path is not a safe local path.');
      }
      if (extname(rawPath).toLowerCase() !== '.mp4') {
        throw new Error('Verified export must be an .mp4 file.');
      }
      if (isProtectedProjectStoragePath(rawPath)) {
        throw new Error('Verified export must reside outside protected project storage.');
      }

      const initialStat = lstatSync(rawPath);
      if (initialStat.isSymbolicLink() || !initialStat.isFile()) {
        throw new Error('Verified export must be a regular non-symlink file.');
      }
      if (initialStat.size <= 0) {
        throw new Error('Verified export file is empty.');
      }

      const canonicalOutputPath = realpathSync(rawPath);
      if (
        !isSafeLocalPathSyntax(canonicalOutputPath) ||
        extname(canonicalOutputPath).toLowerCase() !== '.mp4' ||
        isProtectedProjectStoragePath(canonicalOutputPath)
      ) {
        throw new Error('Verified export canonical path failed safety verification.');
      }

      const canonicalStat = lstatSync(canonicalOutputPath);
      if (canonicalStat.isSymbolicLink() || !canonicalStat.isFile() || canonicalStat.size <= 0) {
        throw new Error('Verified export canonical target is not a valid regular file.');
      }

      const normalizedCatalogProjectId =
        typeof input.catalogProjectId === 'string' && input.catalogProjectId.trim().length > 0
          ? input.catalogProjectId.trim()
          : undefined;
      const normalizedTimelineProjectId =
        typeof input.timelineProjectId === 'string' && input.timelineProjectId.trim().length > 0
          ? input.timelineProjectId.trim()
          : undefined;

      const exportId = `exp_${randomBytes(18).toString('base64url')}`;
      const record: VerifiedExportRecord = {
        exportId,
        canonicalOutputPath,
        fileName: sanitizeExportFileName(canonicalOutputPath),
        bytes: canonicalStat.size,
        durationSec: finiteNonNegative(input.durationSec, 0),
        width: finitePositiveInt(input.width, 1080),
        height: finitePositiveInt(input.height, 1920),
        fps: finiteNonNegative(input.fps, 30) || 30,
        dev: canonicalStat.dev,
        ino: canonicalStat.ino,
        mtimeMs: canonicalStat.mtimeMs,
        createdAtMs: nowMs(),
        ...(normalizedCatalogProjectId ? { catalogProjectId: normalizedCatalogProjectId } : {}),
        ...(normalizedTimelineProjectId ? { timelineProjectId: normalizedTimelineProjectId } : {}),
      };

      records.set(exportId, record);
      while (records.size > maxEntries) {
        const oldestKey = records.keys().next();
        if (oldestKey.done) break;
        records.delete(oldestKey.value);
      }

      return {
        record,
        receipt: toAcpExportReceipt(record),
      };
    },

    resolveVerifiedPath(exportId: string): ResolveVerifiedExportPathResult {
      if (!isValidOpaqueExportId(exportId)) {
        return { ok: false, error: 'Invalid export reference.' };
      }
      const record = records.get(exportId);
      if (!record) {
        return { ok: false, error: 'Unknown or expired export reference.' };
      }
      if (
        !isSafeLocalPathSyntax(record.canonicalOutputPath) ||
        isProtectedProjectStoragePath(record.canonicalOutputPath)
      ) {
        return { ok: false, error: 'Export path failed safety check.' };
      }

      let currentStat;
      let currentRealPath: string;
      try {
        currentStat = lstatSync(record.canonicalOutputPath);
        if (currentStat.isSymbolicLink() || !currentStat.isFile()) {
          return { ok: false, error: 'Export target is no longer a regular file.' };
        }
        currentRealPath = realpathSync(record.canonicalOutputPath);
      } catch {
        return { ok: false, error: 'Export file is no longer available on disk.' };
      }

      if (
        normalizePathForCompare(currentRealPath) !==
        normalizePathForCompare(record.canonicalOutputPath)
      ) {
        return { ok: false, error: 'Export target path changed since verification.' };
      }

      if (
        currentStat.size !== record.bytes ||
        currentStat.ino !== record.ino ||
        (record.dev !== 0 && currentStat.dev !== record.dev) ||
        currentStat.mtimeMs !== record.mtimeMs
      ) {
        return { ok: false, error: 'Export file changed on disk since verification.' };
      }

      return {
        ok: true,
        canonicalOutputPath: record.canonicalOutputPath,
        record,
      };
    },

    getRecord(exportId: string): VerifiedExportRecord | undefined {
      if (!isValidOpaqueExportId(exportId)) return undefined;
      return records.get(exportId);
    },

    listRecentRecords(
      limit = 16,
      scope?: VerifiedExportListScope,
    ): readonly VerifiedExportRecord[] {
      const cap = Math.max(0, Math.floor(limit));
      if (cap === 0 || !scope) return [];
      const scopeIds = new Set<string>();
      if (typeof scope.catalogProjectId === 'string' && scope.catalogProjectId.trim().length > 0) {
        scopeIds.add(scope.catalogProjectId.trim());
      }
      if (typeof scope.projectId === 'string' && scope.projectId.trim().length > 0) {
        scopeIds.add(scope.projectId.trim());
      }
      if (scopeIds.size === 0) return [];

      const matched: VerifiedExportRecord[] = [];
      for (const record of records.values()) {
        const recordCatalog = record.catalogProjectId?.trim();
        const recordTimeline = record.timelineProjectId?.trim();
        const catalogMatch = Boolean(recordCatalog && scopeIds.has(recordCatalog));
        const timelineMatch = Boolean(recordTimeline && scopeIds.has(recordTimeline));
        if (catalogMatch || timelineMatch) {
          matched.push(record);
        }
      }
      return matched.slice(-cap).reverse();
    },

    clear(): void {
      records.clear();
    },
  };
}
