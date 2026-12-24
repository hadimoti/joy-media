import { cp, mkdir, open, rm, writeFile, stat } from 'node:fs/promises';
import { existsSync, createReadStream, readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { setExecutableIcon, setExecutableVersionInfo } from './set-exe-icon.mjs';
import { prepareBuildOutputDirectory } from './build-output-directory.mjs';
import {
  hostInventory,
  inventoryFiles,
  validateCliSbom,
  assertStagedFiles,
} from './host-inventory.mjs';
import {
  buildSetupJoyMediaPs1,
  buildUninstallCmd,
  pruneEmptyDirectories,
  validateWindowsInstallPayload,
} from './isolated-install-lifecycle.mjs';

const preserveBuildOutputs = process.env.JOY_MEDIA_PRESERVE_BUILD_OUTPUTS === '1';

const desktopRoot = resolve(import.meta.dirname, '..');
const repoRoot = resolve(desktopRoot, '..', '..');
const workerBinDir = resolve(repoRoot, 'apps', 'worker', 'bin');
const desktopDistDir = resolve(desktopRoot, 'dist');
const unpackedDir = resolve(desktopDistDir, 'joy-media-unpacked');
const standaloneDir = resolve(desktopDistDir, 'joy-media-win32-x64');
const releasesDir = resolve(desktopDistDir, 'releases');

const desktopPackage = JSON.parse(readFileSync(resolve(desktopRoot, 'package.json'), 'utf8'));
const version = desktopPackage.version;

// Freeze provenance before staging; generated build outputs are ignored by Git, not untracked source.
function gitValue(...args) {
  const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  if (result.status !== 0) throw new Error('Cannot inspect builder source');
  return result.stdout.trim();
}
function sourceIdentity() {
  if (gitValue('status', '--porcelain', '--untracked-files=all') !== '')
    throw new Error('Builder source has tracked or untracked changes');
  return {
    sourceCommit: gitValue('rev-parse', 'HEAD'),
    sourceTree: gitValue('rev-parse', 'HEAD^{tree}'),
    lockSha256: createHash('sha256')
      .update(readFileSync(resolve(repoRoot, 'pnpm-lock.yaml')))
      .digest('hex'),
  };
}
const builderSource = sourceIdentity();
// Find electron prebuilt binaries
const electronDistDir = resolve(desktopRoot, 'node_modules', 'electron', 'dist');
if (!existsSync(electronDistDir)) {
  throw new Error(`Electron prebuilt distribution not found at ${electronDistDir}`);
}

async function computeSha256(filePath) {
  return new Promise((res, rej) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (d) => hash.update(d));
    stream.on('end', () => res(hash.digest('hex')));
    stream.on('error', rej);
  });
}

const builderNodeSha256 = await computeSha256(process.execPath);
const electronInputSha256 = await computeSha256(resolve(electronDistDir, 'electron.exe'));
// Build the exact CLI and validate its generated or explicitly supplied evidence before staging.
const cliRoot = resolve(repoRoot, 'apps', 'cli');
const generatedCliSbom = resolve(
  cliRoot,
  'dist',
  `joy-media-cli-sbom-${randomBytes(12).toString('hex')}`,
);
const cliBuildResult = spawnSync(process.execPath, [resolve(cliRoot, 'scripts', 'bundle.mjs')], {
  cwd: cliRoot,
  stdio: 'inherit',
  env: { ...process.env, JOY_MEDIA_CLI_SBOM_OUTPUT: generatedCliSbom },
});
if (cliBuildResult.status !== 0)
  throw new Error(`Failed to bundle CLI: status ${cliBuildResult.status}`);
const builtCliPath = resolve(cliRoot, 'dist', 'joy-media-bundle.mjs');
const builtCliSha256 = await computeSha256(builtCliPath);
const cliSbomDir = process.env.JOY_MEDIA_CLI_SBOM_DIR || generatedCliSbom;
const cliSbomFiles = await inventoryFiles(cliSbomDir);
const cliSbom = JSON.parse(readFileSync(resolve(cliSbomDir, 'cli-sbom.json'), 'utf8'));
validateCliSbom(cliSbom, builtCliSha256, cliSbomFiles);
console.log('=== Building JOY Media Windows Installer & Portable Package ===');

// 1. Stage renderer & assemble unpacked via package-release.mjs --unpacked
console.log('1. Staging unpacked application bundle...');
const unpackResult = spawnSync(
  process.execPath,
  [resolve(desktopRoot, 'scripts', 'package-release.mjs'), '--unpacked'],
  { cwd: desktopRoot, stdio: 'inherit', env: process.env },
);
if (unpackResult.status !== 0) {
  throw new Error(`package-release.mjs --unpacked failed with status ${unpackResult.status}`);
}

// 2. Assemble standalone Electron distribution directory
console.log('2. Assembling standalone distribution in ' + standaloneDir + '...');
await prepareBuildOutputDirectory(standaloneDir, preserveBuildOutputs);
await mkdir(standaloneDir, { recursive: true });

// Copy electron runtime files
await cp(electronDistDir, standaloneDir, { recursive: true });

// Rename electron.exe -> joy-media.exe
const origExe = resolve(standaloneDir, 'electron.exe');
const targetExe = resolve(standaloneDir, 'joy-media.exe');
if (existsSync(origExe)) {
  const { rename } = await import('node:fs/promises');
  await rename(origExe, targetExe);
}

// The packaged exe shows the JOY mark the loading page and editor header use, not Electron's icon.
const joyIcon = resolve(desktopRoot, 'build', 'joy-media.ico');
if (!existsSync(joyIcon)) throw new Error(`JOY icon not found at ${joyIcon}`);
await setExecutableIcon(targetExe, joyIcon);
// The Properties dialog and Explorer show these details, so they name JOY Media and this build's version,
// not the Electron binary's (ProductName "Electron", version 44.3.0).
await setExecutableVersionInfo(targetExe, {
  version,
  productName: 'JOY Media',
  fileDescription: 'JOY Media',
  companyName: 'JOY Team',
  internalName: 'joy-media',
  originalFilename: 'joy-media.exe',
});

// Remove default_app.asar to ensure Electron loads resources/app
const defaultAppAsar = resolve(standaloneDir, 'resources', 'default_app.asar');
if (existsSync(defaultAppAsar)) {
  await rm(defaultAppAsar, { force: true });
}

// Clean and copy unpacked app into resources/app
const appResourcesDir = resolve(standaloneDir, 'resources', 'app');
await prepareBuildOutputDirectory(appResourcesDir, preserveBuildOutputs);
await mkdir(appResourcesDir, { recursive: true });
await cp(unpackedDir, appResourcesDir, { recursive: true });

// The standalone worker executable is part of the release payload (SHA256SUMS and the manifest list it),
// so a build without it stops here instead of shipping a release that lacks it.
const workerExe = resolve(workerBinDir, 'joy-worker.exe');
if (!existsSync(workerExe)) {
  throw new Error(`${workerExe} not found. Run 'pnpm worker:exe' before packaging the installer.`);
}
const workerInputSha256 = await computeSha256(workerExe);
const destWorkerExe = resolve(appResourcesDir, 'worker', 'joy-worker.exe');
await cp(workerExe, destWorkerExe);
console.log('Embedded standalone joy-worker.exe into resources/app/worker/');
const workerSha256 = await computeSha256(destWorkerExe);
if (workerSha256 !== workerInputSha256 || (await computeSha256(workerExe)) !== workerInputSha256)
  throw new Error('Worker input changed while staging');

// Stage bundled @joy-media/cli into resources/app/cli/
console.log('Staging bundled @joy-media/cli...');
const cliDestDir = resolve(appResourcesDir, 'cli');
await mkdir(cliDestDir, { recursive: true });
const bundledCliPath = resolve(cliDestDir, 'joy-media-bundle.mjs');
await cp(builtCliPath, bundledCliPath);
if ((await computeSha256(bundledCliPath)) !== builtCliSha256)
  throw new Error('Staged CLI differs from reviewed bundle');
await cp(cliSbomDir, resolve(cliDestDir, 'sbom'), {
  recursive: true,
  errorOnExist: true,
  force: false,
});
const copiedCliSbom = await inventoryFiles(resolve(cliDestDir, 'sbom'));
if (JSON.stringify(cliSbomFiles) !== JSON.stringify(copiedCliSbom))
  throw new Error('CLI dependency evidence changed during staging');

// The GUI Electron binary has no reliable interactive console in Node mode.
// Ship the same x64 Node distribution used to build the release, with its license.
const nodeLicense = resolve(dirname(process.execPath), 'LICENSE');
if (
  process.platform !== 'win32' ||
  process.arch !== 'x64' ||
  process.release.name !== 'node' ||
  basename(process.execPath).toLowerCase() !== 'node.exe' ||
  !existsSync(nodeLicense)
) {
  throw new Error(
    'Windows CLI packaging requires the x64 Node.js executable and its adjacent LICENSE.',
  );
}
const cliBinDir = resolve(standaloneDir, 'bin');
await mkdir(cliBinDir, { recursive: true });
const cliNode = resolve(cliBinDir, 'joy-cli-node.exe');
await cp(process.execPath, cliNode);
await cp(nodeLicense, resolve(cliBinDir, 'NODE-LICENSE.txt'));

// Keep the shims on the installed PATH in bin\, away from the GUI with the same base name.
// Resolve %~dp0 into a quoted variable with delayed expansion disabled so paths containing
// spaces or exclamation marks work reliably, and ship .ps1 wrappers free of cmd.exe quote stripping.
const cliCmdContent = [
  '@echo off',
  'setlocal DisableDelayedExpansion',
  'set "ELECTRON_RUN_AS_NODE="',
  'if not defined NODE_COMPILE_CACHE if defined LOCALAPPDATA set "NODE_COMPILE_CACHE=%LOCALAPPDATA%\\JOYMedia\\cli-compile-cache"',
  'set "JOY_BIN_DIR=%~dp0"',
  '"%JOY_BIN_DIR%joy-cli-node.exe" "%JOY_BIN_DIR%..\\resources\\app\\cli\\joy-media-bundle.mjs" %*',
  'exit /b %ERRORLEVEL%',
  '',
].join('\r\n');
const cliPs1Content = [
  '$ErrorActionPreference = "Stop"',
  'Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue',
  'if (-not $env:NODE_COMPILE_CACHE -and $env:LOCALAPPDATA) { $env:NODE_COMPILE_CACHE = Join-Path $env:LOCALAPPDATA "JOYMedia\\cli-compile-cache" }',
  '$joyBin = $PSScriptRoot',
  '& (Join-Path $joyBin "joy-cli-node.exe") (Join-Path $joyBin "..\\resources\\app\\cli\\joy-media-bundle.mjs") @args',
  'exit $LASTEXITCODE',
  '',
].join('\r\n');
await writeFile(resolve(cliBinDir, 'joy.cmd'), cliCmdContent, 'utf8');
await writeFile(resolve(cliBinDir, 'joy-media.cmd'), cliCmdContent, 'utf8');
await writeFile(resolve(cliBinDir, 'joy.ps1'), cliPs1Content, 'utf8');
await writeFile(resolve(cliBinDir, 'joy-media.ps1'), cliPs1Content, 'utf8');
console.log('Generated bin\\joy.{cmd,ps1} and bin\\joy-media.{cmd,ps1} launchers');
// 3. Generate Windows installer setup script and uninstaller
console.log('3. Generating Windows installer setup script...');
const setupPs1 = buildSetupJoyMediaPs1(version);

const installCmd = `@echo off
powershell.exe -NoProfile -File "%~dp0Setup-JoyMedia.ps1" %*
`;

const uninstallCmd = buildUninstallCmd();

await writeFile(resolve(standaloneDir, 'Setup-JoyMedia.ps1'), setupPs1, 'utf8');
await writeFile(resolve(standaloneDir, 'install.cmd'), installCmd, 'utf8');
await writeFile(resolve(standaloneDir, 'uninstall.cmd'), uninstallCmd, 'utf8');

if (JSON.stringify(sourceIdentity()) !== JSON.stringify(builderSource))
  throw new Error('Builder source changed during packaging');
const electronProbe = spawnSync(
  resolve(electronDistDir, 'electron.exe'),
  [
    '-p',
    'JSON.stringify({electron:process.versions.electron,chrome:process.versions.chrome,node:process.versions.node,platform:process.platform,arch:process.arch})',
  ],
  {
    encoding: 'utf8',
    env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, ELECTRON_RUN_AS_NODE: '1' },
    timeout: 15000,
  },
);
if (electronProbe.status !== 0) throw new Error('Unable to inspect Electron runtime identity');
const electronIdentity = JSON.parse(electronProbe.stdout);
if (
  electronIdentity.electron !== desktopPackage.devDependencies.electron ||
  electronIdentity.platform !== 'win32' ||
  electronIdentity.arch !== 'x64'
)
  throw new Error('Electron runtime identity does not match pinned Windows x64 runtime');
// Additive staged-byte inventory; legacy release-manifest roles remain unchanged.
pruneEmptyDirectories(standaloneDir);
const hostMetadata = await hostInventory(standaloneDir, {
  platform: 'windows-x64',
  productVersion: version,
  nodeVersion: process.version,
  electronVersion: electronIdentity,
  provenance: {
    ...builderSource,
    builderNodeSha256,
    electronInputSha256,
    workerInputSha256,
    verification: 'clean source checked before and after staging; input identity observed',
  },
});
await writeFile(
  resolve(standaloneDir, 'host-capabilities.json'),
  `${JSON.stringify(hostMetadata, null, 2)}\n`,
  'utf8',
);
const validatedInstallerPayload = validateWindowsInstallPayload(standaloneDir);
if (validatedInstallerPayload.version !== version) {
  throw new Error(
    `Installer payload version ${validatedInstallerPayload.version} does not match ${version}`,
  );
}
// 4. Create Distributable Releases Directory and Package
console.log('4. Creating distributable zip release...');
await prepareBuildOutputDirectory(releasesDir, preserveBuildOutputs);
await mkdir(releasesDir, { recursive: true });

const releaseZipName = `joy-media-windows-x64-v${version}.zip`;
const releaseZipPath = resolve(releasesDir, releaseZipName);

if (preserveBuildOutputs) {
  // Reserve the new path exclusively; tar will write this empty file below.
  const reservation = await open(releaseZipPath, 'wx');
  await reservation.close();
} else {
  await rm(releaseZipPath, { force: true });
}

// tar.exe writes zip entry names with forward slashes, relative to the folder given with -C. The
// Compress-Archive fallback this replaces writes backslashes on Windows PowerShell 5.1, so it is gone:
// a failed tar.exe stops the build (tests/desktop/installer-package-check.mjs checks the entry names).
const zipResult = spawnSync(
  'tar.exe',
  ['-a', '-c', '-f', releaseZipPath, '-C', desktopDistDir, 'joy-media-win32-x64'],
  {
    stdio: 'inherit',
  },
);
if (zipResult.status !== 0 || !existsSync(releaseZipPath)) {
  throw new Error(`Failed to create release zip archive with tar.exe: status ${zipResult.status}`);
}

const zipStat = await stat(releaseZipPath);
const zipSha256 = await computeSha256(releaseZipPath);
const exeSha256 = await computeSha256(targetExe);

console.log(
  `Created release archive: ${releaseZipName} (${(zipStat.size / (1024 * 1024)).toFixed(2)} MB)`,
);
console.log(`SHA256: ${zipSha256}`);

// 5. Stage the release payload and write its manifest and checksums
const cliSha256 = await computeSha256(
  resolve(standaloneDir, 'resources', 'app', 'cli', 'joy-media-bundle.mjs'),
);
await cp(targetExe, resolve(releasesDir, 'joy-media.exe'));
await cp(
  resolve(standaloneDir, 'resources', 'app', 'cli', 'joy-media-bundle.mjs'),
  resolve(releasesDir, 'joy-media-bundle.mjs'),
);
await cp(destWorkerExe, resolve(releasesDir, 'joy-worker.exe'));

if (
  (await computeSha256(process.execPath)) !== builderNodeSha256 ||
  (await computeSha256(resolve(electronDistDir, 'electron.exe'))) !== electronInputSha256 ||
  (await computeSha256(targetExe)) !== exeSha256 ||
  JSON.stringify(sourceIdentity()) !== JSON.stringify(builderSource) ||
  (await computeSha256(destWorkerExe)) !== workerSha256 ||
  (await computeSha256(resolve(releasesDir, 'joy-worker.exe'))) !== workerSha256 ||
  (await computeSha256(bundledCliPath)) !== builtCliSha256 ||
  (await computeSha256(resolve(releasesDir, 'joy-media-bundle.mjs'))) !== builtCliSha256 ||
  (await computeSha256(resolve(releasesDir, 'joy-media.exe'))) !== exeSha256 ||
  (await computeSha256(cliNode)) !== (await computeSha256(process.execPath))
)
  throw new Error('Windows source or staged output changed before finalization');
const finalWindowsFiles = await inventoryFiles(standaloneDir, ['host-capabilities.json']);
if (finalWindowsFiles.length !== hostMetadata.files.length)
  throw new Error('Windows staged file set changed before finalization');
assertStagedFiles(hostMetadata.files, finalWindowsFiles);
if (
  (await computeSha256(resolve(standaloneDir, 'host-capabilities.json'))) !==
  createHash('sha256')
    .update(JSON.stringify(hostMetadata, null, 2) + '\n')
    .digest('hex')
)
  throw new Error('Windows host metadata changed before finalization');
if ((await computeSha256(releaseZipPath)) !== zipSha256)
  throw new Error('Windows archive changed before finalization');
const releaseManifest = {
  name: 'joy-media',
  version,
  platform: 'windows-x64',
  releaseChannel: 'private-release',
  builtAt: new Date().toISOString(),
  targetCommit: builderSource.sourceCommit,
  artifacts: [
    {
      fileName: releaseZipName,
      type: 'portable-archive',
      byteSize: zipStat.size,
      sha256: zipSha256,
    },
    {
      fileName: 'joy-media.exe',
      type: 'standalone-binary',
      sha256: exeSha256,
    },
    {
      fileName: 'joy-worker.exe',
      type: 'standalone-worker',
      sha256: workerSha256,
    },
    {
      fileName: 'joy-media-bundle.mjs',
      type: 'standalone-cli-bundle',
      sha256: cliSha256,
    },
    {
      fileName: 'bin/joy-cli-node.exe',
      type: 'cli-runtime',
      version: process.version,
      sha256: await computeSha256(cliNode),
    },
    {
      fileName: 'bin/NODE-LICENSE.txt',
      type: 'cli-runtime-license',
      sha256: await computeSha256(resolve(cliBinDir, 'NODE-LICENSE.txt')),
    },
    {
      fileName: 'bin/joy.cmd',
      type: 'cli-launcher',
    },
    {
      fileName: 'bin/joy-media.cmd',
      type: 'cli-launcher',
    },
    {
      fileName: 'bin/joy.ps1',
      type: 'cli-launcher',
    },
    {
      fileName: 'bin/joy-media.ps1',
      type: 'cli-launcher',
    },
  ],
  installer: {
    script: 'Setup-JoyMedia.ps1',
    wrapper: 'install.cmd',
    installDirectory: '%LOCALAPPDATA%\\Programs\\JOY Media',
    shortcuts: ['Desktop', 'StartMenu'],
    cliCommands: ['joy', 'joy-media'],
    environment: { pathRegistered: true },
  },
};

await writeFile(
  resolve(releasesDir, 'joy-media-release-manifest.json'),
  JSON.stringify(releaseManifest, null, 2) + '\n',
  'utf8',
);

const checksumsResult = spawnSync(
  process.execPath,
  [
    '--experimental-strip-types',
    resolve(repoRoot, 'tooling', 'release', 'src', 'checksums.ts'),
    'write',
    '--dir',
    releasesDir,
  ],
  { cwd: repoRoot, stdio: 'inherit', env: process.env },
);
if (checksumsResult.status !== 0) {
  throw new Error('checksums.ts write failed with status ' + checksumsResult.status);
}

console.log('=== Installer & Portable Packaging Complete ===');
console.log(`Artifacts available at: ${releasesDir}`);
