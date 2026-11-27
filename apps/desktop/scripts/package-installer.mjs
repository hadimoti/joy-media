import { cp, mkdir, open, rm, writeFile, stat } from 'node:fs/promises';
import { existsSync, createReadStream, readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setExecutableIcon, setExecutableVersionInfo } from './set-exe-icon.mjs';
import { prepareBuildOutputDirectory } from './build-output-directory.mjs';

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
const destWorkerExe = resolve(appResourcesDir, 'worker', 'joy-worker.exe');
await cp(workerExe, destWorkerExe);
console.log('Embedded standalone joy-worker.exe into resources/app/worker/');
const workerSha256 = await computeSha256(destWorkerExe);

// Stage bundled @joy-media/cli into resources/app/cli/
console.log('Building and staging bundled @joy-media/cli...');
const cliRoot = resolve(repoRoot, 'apps', 'cli');
const cliBuildResult = spawnSync(process.execPath, [resolve(cliRoot, 'scripts', 'bundle.mjs')], {
  cwd: cliRoot,
  stdio: 'inherit',
  env: process.env,
});
if (cliBuildResult.status !== 0) {
  throw new Error(`Failed to bundle CLI: status ${cliBuildResult.status}`);
}

const cliDestDir = resolve(appResourcesDir, 'cli');
await mkdir(cliDestDir, { recursive: true });
const bundledCliPath = resolve(cliDestDir, 'joy-media-bundle.mjs');
await cp(resolve(cliRoot, 'dist', 'joy-media-bundle.mjs'), bundledCliPath);
console.log('Embedded bundled CLI into resources/app/cli/joy-media-bundle.mjs');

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
const cliCmdContent = [
  '@echo off',
  'setlocal',
  'set "ELECTRON_RUN_AS_NODE="',
  '"%~dp0joy-cli-node.exe" "%~dp0..\\resources\\app\\cli\\joy-media-bundle.mjs" %*',
  '',
].join('\r\n');
await writeFile(resolve(cliBinDir, 'joy.cmd'), cliCmdContent, 'utf8');
await writeFile(resolve(cliBinDir, 'joy-media.cmd'), cliCmdContent, 'utf8');
console.log('Generated bin\\joy.cmd and bin\\joy-media.cmd launchers');
// 3. Generate Windows installer setup script and uninstaller
console.log('3. Generating Windows installer setup script...');
const setupPs1 = `# JOY Media Windows Installer Setup Script
param (
    [switch]$Silent = $false,
    [string]$InstallPath = "$env:LOCALAPPDATA\\Programs\\JOY Media"
)

$ErrorActionPreference = 'Stop'

Write-Host "Installing JOY Media to: $InstallPath" -ForegroundColor Cyan

if (-not (Test-Path $InstallPath)) {
    New-Item -ItemType Directory -Path $InstallPath -Force | Out-Null
}

$sourceDir = $PSScriptRoot

# Copy files excluding setup scripts
Get-ChildItem -Path $sourceDir -Exclude "Setup-JoyMedia.ps1", "install.cmd", "uninstall.cmd" | ForEach-Object {
    Copy-Item -Path $_.FullName -Destination $InstallPath -Recurse -Force
}

$exePath = Join-Path $InstallPath "joy-media.exe"

# Create Shortcuts
$wsh = New-Object -ComObject WScript.Shell

# Desktop Shortcut
$desktopPath = [Environment]::GetFolderPath('Desktop')
$desktopShortcut = Join-Path $desktopPath "JOY Media.lnk"
$shortcut = $wsh.CreateShortcut($desktopShortcut)
$shortcut.TargetPath = $exePath
$shortcut.WorkingDirectory = $InstallPath
$shortcut.Description = "JOY Media Desktop Application"
$shortcut.Save()

# Start Menu Shortcut
$startMenuDir = Join-Path $env:APPDATA "Microsoft\\Windows\\Start Menu\\Programs"
$startMenuShortcut = Join-Path $startMenuDir "JOY Media.lnk"
$smShortcut = $wsh.CreateShortcut($startMenuShortcut)
$smShortcut.TargetPath = $exePath
$smShortcut.WorkingDirectory = $InstallPath
$smShortcut.Description = "JOY Media Desktop Application"
$smShortcut.Save()

# Register InstallPath\\bin (the CLI launchers) in the User PATH. An InstallPath entry that v1.1.0 or earlier added
# is removed: that folder holds the GUI joy-media.exe, which would shadow the joy-media CLI in PowerShell.
function Get-PathWithCliDir([string]$PathValue, [string]$Install) {
    # @() keeps a single entry an array. Without it, "$parts + $bin" joined a one-entry PATH and the
    # bin folder into one string with no separator.
    $parts = @(if ($PathValue) { $PathValue -split ';' | Where-Object { $_ -ne '' } })
    $root = $Install.TrimEnd('\\')
    $bin = $root + '\\bin'
    $kept = @($parts | Where-Object { $_.TrimEnd('\\') -ine $root })
    $hasBin = @($kept | Where-Object { $_.TrimEnd('\\') -ieq $bin }).Count -gt 0
    if ($hasBin -and $kept.Count -eq $parts.Count) { return $null }
    if ($hasBin) { return ($kept -join ';') }
    return (($kept + $bin) -join ';')
}
$userPath = [Environment]::GetEnvironmentVariable("Path", [EnvironmentVariableTarget]::User)
$newPath = Get-PathWithCliDir $userPath $InstallPath
if ($null -ne $newPath) {
    [Environment]::SetEnvironmentVariable("Path", $newPath, [EnvironmentVariableTarget]::User)
    $env:Path = "$env:Path;$(Join-Path $InstallPath 'bin')"
    Write-Host "Added $(Join-Path $InstallPath 'bin') to User PATH ('joy' and 'joy-media' commands registered globally)." -ForegroundColor Green
}

# Register Uninstaller in Windows Registry
$uninstallKey = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\JoyMedia"
New-Item -Path $uninstallKey -Force | Out-Null
Set-ItemProperty -Path $uninstallKey -Name "DisplayName" -Value "JOY Media" -Force
Set-ItemProperty -Path $uninstallKey -Name "DisplayVersion" -Value "${version}" -Force
Set-ItemProperty -Path $uninstallKey -Name "Publisher" -Value "JOY Team" -Force
Set-ItemProperty -Path $uninstallKey -Name "DisplayIcon" -Value $exePath -Force
Set-ItemProperty -Path $uninstallKey -Name "InstallLocation" -Value $InstallPath -Force
$uninstallerCmd = Join-Path $InstallPath "uninstall.cmd"
Set-ItemProperty -Path $uninstallKey -Name "UninstallString" -Value ('"' + $uninstallerCmd + '"') -Force

Write-Host "JOY Media successfully installed!" -ForegroundColor Green
if (-not $Silent) {
    Write-Host "Launch JOY Media from Desktop/Start Menu, or run 'joy doctor' from any terminal."
}
`;

const installCmd = `@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Setup-JoyMedia.ps1" %*
`;

const uninstallCmd = `@echo off
cd /d "%TEMP%" || (
    echo Error: Could not change to TEMP directory.
    exit /b 1
)
echo Uninstalling JOY Media...

set "INSTALL_DIR=%~dp0"
if "%INSTALL_DIR:~-1%" == "\\" set "INSTALL_DIR=%INSTALL_DIR:~0,-1%"

if "%INSTALL_DIR%"=="" (
    echo Error: Could not determine install directory.
    exit /b 1
)
set "JOY_MEDIA_INSTALL_DIR=%INSTALL_DIR%"

powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$target = $env:JOY_MEDIA_INSTALL_DIR; if ([string]::IsNullOrWhiteSpace($target) -or $target -match '^[a-zA-Z]:$') { exit 1 }; try { $full = [System.IO.Path]::GetFullPath($target); $root = [System.IO.Path]::GetPathRoot($full); if ($full.TrimEnd('\\') -ieq $root.TrimEnd('\\') -or ($env:SystemRoot -and $full.TrimEnd('\\') -ieq [System.IO.Path]::GetFullPath($env:SystemRoot).TrimEnd('\\')) -or -not (Test-Path -LiteralPath (Join-Path $full 'joy-media.exe') -PathType Leaf)) { exit 1 } } catch { exit 1 }" 2>nul
if errorlevel 1 (
    echo Error: Refusing to remove an invalid JOY Media install directory.
    exit /b 1
)

del "%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\JOY Media.lnk" 2>nul
del "%USERPROFILE%\\Desktop\\JOY Media.lnk" 2>nul
reg delete "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\JoyMedia" /f 2>nul
rem Remove the joy:// handler only when it names this install, so another JOY Media build keeps its own.
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$k = 'HKCU:\\Software\\Classes\\joy'; $c = (Get-ItemProperty -LiteralPath ($k + '\\shell\\open\\command') -ErrorAction SilentlyContinue).'(default)'; if ($c -and $env:JOY_MEDIA_INSTALL_DIR -and $c.IndexOf($env:JOY_MEDIA_INSTALL_DIR, [StringComparison]::OrdinalIgnoreCase) -ge 0) { Remove-Item -LiteralPath $k -Recurse -Force }" 2>nul

powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$p = [Environment]::GetEnvironmentVariable('Path', 'User'); $target = $env:JOY_MEDIA_INSTALL_DIR.TrimEnd('\\'); $bin = $env:JOY_MEDIA_INSTALL_DIR + '\\bin'; if ($p) { $np = ($p -split ';' | Where-Object { $_ -ne '' -and $_.TrimEnd('\\') -ine $target -and $_.TrimEnd('\\') -ine $bin.TrimEnd('\\') }) -join ';'; [Environment]::SetEnvironmentVariable('Path', $np, 'User') }" 2>nul

echo Cleaning application files...

start /b "" powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$target = $env:JOY_MEDIA_INSTALL_DIR; if ([string]::IsNullOrWhiteSpace($target)) { exit 0 }; try { $full = [System.IO.Path]::GetFullPath($target); $root = [System.IO.Path]::GetPathRoot($full); if ($target -match '^[a-zA-Z]:$' -or $full.TrimEnd('\\') -ieq $root.TrimEnd('\\') -or ($env:SystemRoot -and $full.TrimEnd('\\') -ieq [System.IO.Path]::GetFullPath($env:SystemRoot).TrimEnd('\\')) -or -not (Test-Path -LiteralPath (Join-Path $full 'joy-media.exe') -PathType Leaf)) { exit 0 } } catch { exit 0 }; Start-Sleep -Seconds 2; $end = [datetime]::UtcNow.AddSeconds(30); while ([datetime]::UtcNow -lt $end -and (Test-Path -LiteralPath $full)) { try { Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction Stop; break } catch { Start-Sleep -Milliseconds 500 } }" 2>nul

echo JOY Media has been uninstalled.
`;

await writeFile(resolve(standaloneDir, 'Setup-JoyMedia.ps1'), setupPs1, 'utf8');
await writeFile(resolve(standaloneDir, 'install.cmd'), installCmd, 'utf8');
await writeFile(resolve(standaloneDir, 'uninstall.cmd'), uninstallCmd, 'utf8');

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
await cp(workerExe, resolve(releasesDir, 'joy-worker.exe'));

const releaseManifest = {
  name: 'joy-media',
  version,
  platform: 'windows-x64',
  releaseChannel: 'private-release',
  builtAt: new Date().toISOString(),
  targetCommit: spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).stdout.trim(),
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
