export type {
  ArchiveEntry,
  ArchiveManifest,
  ManifestEntry,
  ManifestVerification,
} from './manifest.js';
export { buildManifest, sha256Hex, verifyManifest } from './manifest.js';

export type { EncryptedPayload } from './encryption.js';
export {
  ArchiveEncryptionError,
  decryptArchive,
  encryptArchive,
  generateArchiveKey,
} from './encryption.js';

export {
  ArchiveEntryNames,
  isPortableArchiveEntryName,
  isPortableArchivePathSegment,
  normalizePortableArchivePath,
  resolveArchiveExtractionPath,
} from './archive-entry-path.js';

export type {
  ArchiveBundle,
  ArchiveBundleEntry,
  ArchiveExportErrorCode,
  ArchiveExportResult,
  ArchiveMediaAsset,
  ArchiveProjectRecord,
  PackProjectFolderArchiveOptions,
  PackedProjectFolderArchive,
  ProjectArchiveEnvelope,
  ProjectArchiveSource,
} from './archive-export.js';
export {
  ArchiveExportError,
  exportOwnerArchive,
  packProjectFolderArchive,
} from './archive-export.js';

export type {
  ImportedArchive,
  InspectProjectArchiveOptions,
  InspectedProjectArchive,
  UnpackProjectArchiveOptions,
  UnpackedProjectArchive,
} from './archive-import.js';
export {
  ArchiveImportError,
  importOwnerArchive,
  inspectProjectFolderArchive,
  unpackProjectFolderArchive,
} from './archive-import.js';

export type {
  NoDataLossCheck,
  ProjectArchiveAssetDigest,
  ProjectArchiveSnapshotIntegrity,
  ProjectSnapshotIntegrityCheck,
} from './integrity-verification.js';
export {
  verifyNoDataLoss,
  verifyProjectArchiveSnapshotIntegrity,
} from './integrity-verification.js';
