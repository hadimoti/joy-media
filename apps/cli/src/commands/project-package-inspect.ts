// CLI compatibility facade. The exact same Node-only validator is used by
// native callers; this does not expose file paths or package bytes to IPC.
export {
  MAX_PROJECT_PACKAGE_FILE_BYTES,
  MAX_PROJECT_PACKAGE_MEDIA_BYTES,
  ProjectPackageInspectionError,
  inspectProjectPackageFile,
  readVerifiedProjectPackageFile,
} from '@joy-media/project-persistence/desktop';
export type {
  ProjectPackageInspection,
  VerifiedProjectPackageMedia,
  VerifiedProjectPackageFile,
} from '@joy-media/project-persistence/desktop';
