export const WINDOWS_INSTALL_REQUIRED_FILES: readonly string[];

export interface FileDigestEntry {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface DirectoryDigestSnapshot {
  readonly exists: boolean;
  readonly files: readonly FileDigestEntry[];
}

export interface ValidatedWindowsPayload {
  readonly payloadRoot: string;
  readonly version: string;
  readonly fileCount: number;
  readonly files: readonly FileDigestEntry[];
}

export interface IsolatedInstallResult {
  readonly ok: true;
  readonly version: string;
  readonly installRoot: string;
  readonly installedFileCount: number;
  readonly fileDigests: readonly FileDigestEntry[];
  readonly userDataPreserved: true;
}

export interface IsolatedUpgradeResult {
  readonly ok: true;
  readonly previousVersion: string;
  readonly currentVersion: string;
  readonly rolledBack: false;
  readonly installFileCount: number;
  readonly userDataPreserved: true;
  readonly profileDigestsAfter: readonly FileDigestEntry[];
  readonly projectsDigestsAfter: readonly FileDigestEntry[];
}

export interface IsolatedUninstallResult {
  readonly ok: true;
  readonly removedInstallRoot: string;
  readonly removedInstallBasename: string;
  readonly removedFilesCount: number;
  readonly installRootExists: boolean;
  readonly userDataPreserved: true;
  readonly profileDigestsAfter: readonly FileDigestEntry[];
  readonly projectsDigestsAfter: readonly FileDigestEntry[];
}

export type IsolatedFaultPoint =
  | 'during-stage'
  | 'after-backup-swap'
  | ((phase: 'before-swap' | 'after-replace', paths: Record<string, string>) => void);

export class IsolatedInstallError extends Error {
  readonly code: string;
  readonly rolledBack: boolean;
  readonly details: Readonly<Record<string, unknown>>;
  constructor(code: string, message: string, details?: Readonly<Record<string, unknown>>);
}

export function assertIsolatedSandboxTarget(
  targetPath: string,
  boundaryRoot: string,
  options?: { readonly mustExist?: boolean },
): string;

export function assertDisjointSandboxRoots(
  boundaryRoot: string,
  installRoot: string,
  profileRoot: string,
  projectsRoot: string,
): {
  readonly installRoot: string;
  readonly profileRoot: string;
  readonly projectsRoot: string;
};

export function snapshotDirectoryDigests(dirPath: string): DirectoryDigestSnapshot;

export function validateWindowsInstallPayload(payloadRoot: string): ValidatedWindowsPayload;

export function installIsolatedWindowsApp(options: {
  readonly boundaryRoot: string;
  readonly installRoot: string;
  readonly profileRoot: string;
  readonly projectsRoot: string;
  readonly payloadRoot: string;
}): IsolatedInstallResult;

export function upgradeIsolatedWindowsApp(options: {
  readonly boundaryRoot: string;
  readonly installRoot: string;
  readonly profileRoot: string;
  readonly projectsRoot: string;
  readonly payloadRoot: string;
  readonly expectedFromVersion?: string;
  readonly injectFault?: IsolatedFaultPoint;
}): IsolatedUpgradeResult;

export function uninstallIsolatedWindowsApp(options: {
  readonly boundaryRoot: string;
  readonly installRoot: string;
  readonly profileRoot: string;
  readonly projectsRoot: string;
}): IsolatedUninstallResult;

export function buildSetupJoyMediaPs1(version: string): string;

export function buildUninstallCmd(): string;

export function pruneEmptyDirectories(rootDir: string): number;
