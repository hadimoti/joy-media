import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { closeSync, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { isDeepStrictEqual, MIMEType } from 'node:util';
import {
  parseProjectPackage,
  type PortableMediaEntry,
  type PortableProjectPackageV1,
} from './project-package.js';
import { SqliteProjectHeadStore } from './project-head-store.js';
import { emptyLookInstancesDocument, type AssetRecordV1 } from '@joy-media/project-schema';

export const MAX_PROJECT_PACKAGE_FILE_BYTES = 224 * 1024 * 1024;
export const MAX_PROJECT_PACKAGE_MEDIA_BYTES = 128 * 1024 * 1024;

export interface ProjectPackageInspection {
  readonly kind: 'project-package-inspected';
  readonly readOnly: true;
  readonly app: 'JOY Media' | 'JOY Studio';
  readonly schemaVersion: 1;
  readonly legacyLookInstances: boolean;
  readonly documents: {
    readonly compositions: number;
    readonly assets: number;
    readonly graph: boolean;
    readonly artifacts: boolean;
  };
  readonly media: {
    readonly embedded: number;
    readonly missing: number;
    readonly verifiedBytes: number;
  };
}

export interface VerifiedProjectPackageMedia {
  readonly asset: AssetRecordV1;
  readonly bytes: Buffer;
}

export interface VerifiedProjectPackageFile {
  readonly pkg: PortableProjectPackageV1;
  readonly contentDigest: string;
  readonly media: readonly VerifiedProjectPackageMedia[];
  readonly inspection: ProjectPackageInspection;
}

export class ProjectPackageInspectionError extends Error {
  constructor(
    readonly code:
      | 'PROJECT_PACKAGE_FILE_NOT_FOUND'
      | 'PROJECT_PACKAGE_FILE_LIMIT'
      | 'PROJECT_PACKAGE_FILE_CHANGED'
      | 'PROJECT_PACKAGE_INVALID'
      | 'PROJECT_PACKAGE_MEDIA_LIMIT'
      | 'PROJECT_PACKAGE_MEDIA_INTEGRITY',
    message: string,
  ) {
    super(message);
  }
}

/** Validate package structure, Desktop document schemas, and embedded media without writing. */
export function inspectProjectPackageFile(inputPath: string): ProjectPackageInspection {
  return readVerifiedProjectPackageFile(inputPath).inspection;
}

/** Read, validate and verify an editable package for a later explicit import. */
export function readVerifiedProjectPackageFile(inputPath: string): VerifiedProjectPackageFile {
  return readVerifiedSelectedProjectPackageFile(inputPath).verified;
}

/** The stamp is captured from the very descriptor that supplies the bytes. */
export interface NativePackageSelectionStamp {
  readonly canonicalPath: string;
  readonly dev: string;
  readonly ino: string;
  readonly size: string;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
}

export function readVerifiedSelectedProjectPackageFile(
  inputPath: string,
  expectedStamp?: NativePackageSelectionStamp,
): { verified: VerifiedProjectPackageFile; stamp: NativePackageSelectionStamp } {
  const { bytes, stamp } = readBoundedPackageFile(inputPath, expectedStamp);
  return { verified: verifyPackageBytes(bytes), stamp };
}

function verifyPackageBytes(bytes: Buffer): VerifiedProjectPackageFile {
  let pkg: PortableProjectPackageV1;
  try {
    const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    pkg = parseProjectPackage(JSON.parse(json) as unknown);
  } catch {
    throw new ProjectPackageInspectionError(
      'PROJECT_PACKAGE_INVALID',
      'The file is not a supported, valid JOY Media project package.',
    );
  }

  validatePackageDocuments(pkg);
  const verified = verifyPackageMedia(pkg);
  const visual = pkg.documents.visual;
  const compositions = isRecord(visual.compositions) ? visual.compositions : {};
  const assets = isRecord(visual.assets) ? visual.assets : {};
  const inspection: ProjectPackageInspection = {
    kind: 'project-package-inspected',
    readOnly: true,
    app: pkg.app,
    schemaVersion: 1,
    legacyLookInstances: pkg.documents.lookInstances === undefined,
    documents: {
      compositions: Object.keys(compositions).length,
      assets: Object.keys(assets).length,
      graph: pkg.documents.graph !== undefined,
      artifacts: pkg.documents.artifacts !== undefined,
    },
    media: verified.summary,
  };
  return {
    pkg,
    contentDigest: createHash('sha256').update(bytes).digest('hex'),
    media: verified.embedded,
    inspection,
  };
}

function descriptorStamp(canonicalPath: string, info: BigIntStats): NativePackageSelectionStamp {
  if (!info.isFile()) throw fileChanged();
  return {
    canonicalPath,
    dev: String(info.dev),
    ino: String(info.ino),
    size: String(info.size),
    mtimeNs: String(info.mtimeNs),
    ctimeNs: String(info.ctimeNs),
  };
}

function sameSelection(a: NativePackageSelectionStamp, b: NativePackageSelectionStamp): boolean {
  return (
    a.canonicalPath === b.canonicalPath &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function readBoundedPackageFile(
  inputPath: string,
  expectedStamp?: NativePackageSelectionStamp,
): { bytes: Buffer; stamp: NativePackageSelectionStamp } {
  let fd: number | undefined;
  try {
    const canonicalPath = realpathSync(inputPath);
    const before = statSync(canonicalPath, { bigint: true });
    const pathStamp = descriptorStamp(canonicalPath, before);
    if (before.size < 1n || before.size > BigInt(MAX_PROJECT_PACKAGE_FILE_BYTES))
      throw new ProjectPackageInspectionError(
        'PROJECT_PACKAGE_FILE_LIMIT',
        'The project package exceeds the supported file-size limit.',
      );
    fd = openSync(canonicalPath, constants.O_RDONLY);
    const opened = fstatSync(fd, { bigint: true });
    const openedStamp = descriptorStamp(canonicalPath, opened);
    const checkPath = () => {
      const currentPath = realpathSync(inputPath);
      return sameSelection(
        openedStamp,
        descriptorStamp(currentPath, statSync(currentPath, { bigint: true })),
      );
    };
    if (
      !sameSelection(pathStamp, openedStamp) ||
      (expectedStamp !== undefined && !sameSelection(expectedStamp, openedStamp)) ||
      !checkPath()
    )
      throw fileChanged();

    const size = Number(opened.size);
    const contents = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const read = readSync(fd, contents, offset, size - offset, offset);
      if (read === 0) throw fileChanged();
      offset += read;
    }
    const extra = Buffer.allocUnsafe(1);
    if (readSync(fd, extra, 0, 1, size) !== 0) throw fileChanged();
    if (
      !sameSelection(
        openedStamp,
        descriptorStamp(canonicalPath, fstatSync(fd, { bigint: true })),
      ) ||
      !checkPath()
    )
      throw fileChanged();
    return { bytes: contents, stamp: openedStamp };
  } catch (error) {
    if (error instanceof ProjectPackageInspectionError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (fd === undefined && (code === 'ENOENT' || code === 'ENOTDIR')) {
      throw new ProjectPackageInspectionError(
        'PROJECT_PACKAGE_FILE_NOT_FOUND',
        'The project package file could not be found.',
      );
    }
    throw fileChanged();
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* read outcome already classified */
      }
    }
  }
}

function validatePackageDocuments(pkg: PortableProjectPackageV1): void {
  const { timeline, visual } = pkg.documents;
  if (
    !isRecord(timeline) ||
    !isRecord(visual) ||
    typeof visual.id !== 'string' ||
    typeof visual.title !== 'string' ||
    typeof pkg.source.title !== 'string' ||
    pkg.source.title.trim().length === 0 ||
    !isValidTimestamp(pkg.exportedAt) ||
    !isValidTimestamp(pkg.source.createdAt) ||
    !isValidTimestamp(pkg.source.updatedAt)
  ) {
    throw invalidPackage();
  }
  const visualId = visual.id;
  const bundle = {
    ...pkg.documents,
    lookInstances: pkg.documents.lookInstances ?? emptyLookInstancesDocument(visualId),
  };
  let store: SqliteProjectHeadStore | undefined;
  try {
    // This runs the same full document validator as Desktop against a throwaway in-memory store.
    store = new SqliteProjectHeadStore(':memory:');
    store.commit({
      projectId: 'package-inspection',
      requestKey: 'package-inspection',
      expectedRevision: null,
      policyDigest: 'package-inspection',
      operationDigest: 'package-inspection',
      bundle,
    });
  } catch {
    throw invalidPackage();
  } finally {
    store?.close();
  }
}

function isValidTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value));
}

function verifyPackageMedia(pkg: PortableProjectPackageV1): {
  readonly summary: ProjectPackageInspection['media'];
  readonly embedded: readonly VerifiedProjectPackageMedia[];
} {
  const visualAssets = pkg.documents.visual.assets;
  if (!isRecord(visualAssets) || pkg.media.length !== Object.keys(visualAssets).length)
    throw invalidPackage();

  const byId = new Map<string, PortableMediaEntry>();
  for (const entry of pkg.media) {
    const id = entry.asset.id;
    if (byId.has(id) || !isRecord(visualAssets[id])) throw invalidPackage();
    const sourceAsset = visualAssets[id] as unknown as Record<string, unknown>;
    if (!sameProjectAsset(sourceAsset, entry.asset, entry.status === 'embedded'))
      throw invalidPackage();
    byId.set(id, entry);
  }

  let embedded = 0;
  let missing = 0;
  let verifiedBytes = 0;
  const verifiedMedia: VerifiedProjectPackageMedia[] = [];
  for (const [id, rawAsset] of Object.entries(visualAssets)) {
    if (!isRecord(rawAsset)) throw invalidPackage();
    const entry = byId.get(id);
    if (entry === undefined) throw invalidPackage();
    if (entry.status === 'missing') {
      if (
        'dataBase64' in entry ||
        (entry.missingReason !== undefined &&
          !['unavailable', 'size-limit', 'integrity-mismatch'].includes(entry.missingReason))
      ) {
        throw invalidPackage();
      }
      missing += 1;
      continue;
    }
    const expectedSize = entry.asset.bytes ?? rawAsset.bytes;
    if (
      (expectedSize !== undefined && expectedSize > MAX_PROJECT_PACKAGE_MEDIA_BYTES) ||
      (expectedSize !== undefined && expectedSize > MAX_PROJECT_PACKAGE_MEDIA_BYTES - verifiedBytes)
    ) {
      throw new ProjectPackageInspectionError(
        'PROJECT_PACKAGE_MEDIA_LIMIT',
        'Embedded project media exceeds the Desktop media-size limit.',
      );
    }
    if (
      entry.asset.kind !== 'audio' &&
      entry.asset.kind !== 'image' &&
      entry.asset.kind !== 'video'
    )
      throw invalidPackage();
    const data = entry.dataBase64;
    if (typeof data !== 'string' || data.length === 0 || data.length % 4 !== 0)
      throw invalidPackage();
    const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
    const decodedBytes = (data.length / 4) * 3 - padding;
    if (decodedBytes < 1 || decodedBytes > MAX_PROJECT_PACKAGE_MEDIA_BYTES - verifiedBytes) {
      throw new ProjectPackageInspectionError(
        'PROJECT_PACKAGE_MEDIA_LIMIT',
        'Embedded project media exceeds the Desktop media-size limit.',
      );
    }
    const bytes = Buffer.from(data, 'base64');
    if (bytes.byteLength !== decodedBytes || bytes.toString('base64') !== data)
      throw mediaIntegrityFailure();
    const expectedHash = entry.asset.sha256 ?? rawAsset.sha256;
    const actualHash = createHash('sha256').update(bytes).digest('hex');
    if (
      (expectedSize !== undefined && expectedSize !== bytes.byteLength) ||
      (expectedHash !== undefined && expectedHash !== actualHash) ||
      (entry.asset.bytes !== undefined &&
        rawAsset.bytes !== undefined &&
        entry.asset.bytes !== rawAsset.bytes) ||
      (entry.asset.sha256 !== undefined &&
        rawAsset.sha256 !== undefined &&
        entry.asset.sha256 !== rawAsset.sha256)
    ) {
      throw mediaIntegrityFailure();
    }
    verifiedBytes += bytes.byteLength;
    embedded += 1;
    verifiedMedia.push({
      asset: {
        ...entry.asset,
        bytes: bytes.byteLength,
        sha256: actualHash,
      },
      bytes,
    });
  }
  return {
    summary: { embedded, missing, verifiedBytes },
    embedded: verifiedMedia,
  };
}

function sameProjectAsset(
  source: Record<string, unknown>,
  manifest: PortableMediaEntry['asset'],
  allowLegacyMimeEnrichment: boolean,
): boolean {
  if (
    source.id !== manifest.id ||
    source.kind !== manifest.kind ||
    source.displayName !== manifest.displayName
  )
    return false;
  const sourceComparable = { ...source };
  const manifestComparable = { ...manifest };
  delete sourceComparable.bytes;
  delete sourceComparable.sha256;
  delete manifestComparable.bytes;
  delete manifestComparable.sha256;
  if (source.descriptor === undefined && manifest.descriptor !== undefined) {
    if (!allowLegacyMimeEnrichment || !isLegacyMimeEnrichment(manifest.descriptor)) return false;
    delete manifestComparable.descriptor;
  }
  return isDeepStrictEqual(sourceComparable, manifestComparable);
}

function isLegacyMimeEnrichment(value: unknown): boolean {
  if (!isRecord(value) || Object.keys(value).length !== 1) return false;
  const mimeType = value.mimeType;
  if (typeof mimeType !== 'string' || mimeType.length === 0 || mimeType.length > 255) return false;
  let parsed: MIMEType;
  try {
    parsed = new MIMEType(mimeType);
  } catch {
    return false;
  }
  let quoted = false;
  let escaped = false;
  let parameterSeparators = 0;
  for (const character of mimeType) {
    const codePoint = character.codePointAt(0)!;
    if ((codePoint < 0x20 && character !== '\t') || codePoint === 0x7f) return false;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quoted && character === '\\') {
      escaped = true;
      continue;
    }
    if (character === '"') quoted = !quoted;
    else if (character === ';' && !quoted) parameterSeparators += 1;
  }
  return !quoted && !escaped && parameterSeparators === [...parsed.params].length;
}

function invalidPackage(): ProjectPackageInspectionError {
  return new ProjectPackageInspectionError(
    'PROJECT_PACKAGE_INVALID',
    'The file is not a supported, valid JOY Media project package.',
  );
}

function mediaIntegrityFailure(): ProjectPackageInspectionError {
  return new ProjectPackageInspectionError(
    'PROJECT_PACKAGE_MEDIA_INTEGRITY',
    'Embedded project media does not match its declared content.',
  );
}

function fileChanged(): ProjectPackageInspectionError {
  return new ProjectPackageInspectionError(
    'PROJECT_PACKAGE_FILE_CHANGED',
    'The project package file changed while it was being inspected.',
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
