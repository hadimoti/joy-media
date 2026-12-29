export interface WorkspaceManifest {
  readonly name?: string;
  readonly main?: string;
  readonly exports?: unknown;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
}

export interface WorkspacePackage {
  readonly name: string;
  readonly dir: string;
  readonly manifest: WorkspaceManifest;
}

export function readWorkspacePackages(repoRoot: string): Promise<Map<string, WorkspacePackage>>;
export function workspaceDependencyNames(manifest: WorkspaceManifest): string[];
export function workspaceRuntimeClosure(
  rootManifests: readonly WorkspaceManifest[],
  packagesByName: ReadonlyMap<string, WorkspacePackage>,
): WorkspacePackage[];
export function packageEntryPoints(manifest: WorkspaceManifest): string[];
export function missingEntryPoints(
  manifest: WorkspaceManifest,
  stagedDir: string,
  fileExists?: (path: string) => boolean,
): string[];
export interface CollectedImportSpecifiers {
  readonly workspace: string[];
  readonly bare: string[];
}

export interface StagedImportScanOptions {
  readonly rootDir?: string;
  readonly cachePath?: string;
}

export interface StagedImportScanResult {
  readonly workspaceSpecifiers: string[];
  readonly bareSpecifiers: string[];
  readonly totalFiles: number;
  readonly cachedFiles: number;
  readonly parsedFiles: number;
}

export function collectImportSpecifiers(sourceText: string): CollectedImportSpecifiers;
export function scanStagedImportsIncremental(
  folders: readonly string[],
  options?: StagedImportScanOptions,
): Promise<StagedImportScanResult>;
export function workspaceImportSpecifiers(sourceText: string): string[];
export function unresolvedWorkspaceImports(
  specifiers: readonly string[],
  stagedPackages: readonly WorkspacePackage[],
): string[];

/** A third-party package as found in an installed node_modules: its real folder and manifest. */
export interface InstalledPackage {
  readonly dir: string;
  readonly manifest: WorkspaceManifest;
}

export interface ThirdPartyPackage extends InstalledPackage {
  readonly name: string;
}

export function thirdPartyDependencyNames(manifest: WorkspaceManifest): string[];
export function thirdPartyRuntimeClosure(
  owners: readonly WorkspacePackage[],
  locate: (name: string, fromDir: string) => InstalledPackage | undefined,
): ThirdPartyPackage[];
export function locateInstalledPackage(name: string, fromDir: string): InstalledPackage | undefined;
export function bareImportSpecifiers(sourceText: string): string[];
export function packageNameOf(specifier: string): string;
export function unresolvedThirdPartyImports(
  specifiers: readonly string[],
  stagedNames: readonly string[],
): string[];

export {
  IsolatedInstallError,
  WINDOWS_INSTALL_REQUIRED_FILES,
  assertDisjointSandboxRoots,
  assertIsolatedSandboxTarget,
  buildSetupJoyMediaPs1,
  installIsolatedWindowsApp,
  snapshotDirectoryDigests,
  uninstallIsolatedWindowsApp,
  upgradeIsolatedWindowsApp,
  validateWindowsInstallPayload,
  type DirectoryDigestSnapshot,
  type FileDigestEntry,
  type IsolatedFaultPoint,
  type IsolatedInstallResult,
  type IsolatedUninstallResult,
  type IsolatedUpgradeResult,
  type ValidatedWindowsPayload,
} from './isolated-install-lifecycle.mjs';
