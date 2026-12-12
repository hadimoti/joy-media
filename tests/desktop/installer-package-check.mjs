import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert';
import {
  assertManifestListsFiles,
  assertReleasePlanUnsigned,
  assertZipEntryNames,
  fileSha256,
  listedSha256,
  zipEntryNames,
} from '../../tooling/release/src/installer-package-assertions.mjs';

console.log('=== JOY Media Installer & Package Verification Suite ===');

const desktopDistDir = resolve('apps/desktop/dist');
const standaloneDir = resolve(desktopDistDir, 'joy-media-win32-x64');
const releasesDir = resolve(desktopDistDir, 'releases');

function runWindowsPowerShell(args, options = {}) {
  const system = process.env.SystemRoot ?? 'C:\\Windows';
  return spawnSync('powershell.exe', args, {
    ...options,
    env: {
      ...process.env,
      ...options.env,
      // Node does not translate the module search path when a PowerShell 7
      // shell starts this Windows PowerShell 5.1 process through a test.
      PSModulePath: join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
    },
  });
}

// 1. Verify Distribution Layout
console.log('1. Verifying distribution files in joy-media-win32-x64...');
const requiredFiles = [
  'joy-media.exe',
  'host-capabilities.json',
  'icudtl.dat',
  'resources.pak',
  'v8_context_snapshot.bin',
  'snapshot_blob.bin',
  'chrome_100_percent.pak',
  'chrome_200_percent.pak',
  'ffmpeg.dll',
  // The CLI launchers live in bin\, the folder registered on the user PATH. The install root holds the GUI
  // joy-media.exe, and PowerShell resolves .exe before .cmd in one folder, so a root joy-media.cmd on PATH
  // would be shadowed: "joy-media doctor" would open the app instead of running the CLI.
  'bin/joy.cmd',
  'bin/joy-media.cmd',
  'bin/joy-cli-node.exe',
  'bin/NODE-LICENSE.txt',
  'Setup-JoyMedia.ps1',
  'install.cmd',
  'uninstall.cmd',
  'resources/app/package.json',
  'resources/app/worker/joy-worker.exe',
  // The packaged Worker script and the third-party package it imports at start. Without the package
  // the Worker exits at start, and exports wait forever for it.
  'resources/app/worker/index.js',
  'resources/app/node_modules/playwright-core/package.json',
  'resources/app/cli/joy-media-bundle.mjs',
  'resources/app/renderer/index.html',
  'resources/app/renderer/headless-render.html',
  'resources/app/dist/main/electron-entry.js',
  'resources/app/dist/preload/preload.cjs',
];

for (const relPath of requiredFiles) {
  const fullPath = resolve(standaloneDir, relPath);
  assert.ok(existsSync(fullPath), `Required distribution file missing: ${relPath}`);
}
for (const shadowed of ['joy.cmd', 'joy-media.cmd']) {
  assert.ok(
    !existsSync(resolve(standaloneDir, shadowed)),
    `${shadowed} must not sit next to joy-media.exe in the install root (bin\\ holds the CLI launchers)`,
  );
}
for (const launcher of ['install.cmd', 'uninstall.cmd']) {
  assert.doesNotMatch(
    readFileSync(resolve(standaloneDir, launcher), 'utf8'),
    /[-/]ExecutionPolicy\b/i,
    `${launcher} must honor the existing PowerShell execution policy`,
  );
}
console.log('✔ All required distribution files present.');

// 2. Test Packaged CLI Execution via joy.cmd
console.log('2. Testing packaged CLI execution (joy.cmd doctor)...');
const joyCmdPath = resolve(standaloneDir, 'bin', 'joy.cmd');
const cliProfile = mkdtempSync(join(tmpdir(), 'joy-installer-cli-'));
try {
  const cliOptions = {
    shell: true,
    encoding: 'utf8',
    timeout: 15000,
    env: {
      ...process.env,
      JOY_MEDIA_HOME: cliProfile,
      JOY_MEDIA_EDGE_URL: 'off',
      JOY_MEDIA_SQLITE_PATH: join(cliProfile, 'joy-media.sqlite3'),
    },
  };
  const doctorResult = spawnSync(joyCmdPath, ['doctor'], cliOptions);
  assert.strictEqual(doctorResult.status, 0, `joy.cmd doctor failed: ${doctorResult.stderr}`);
  assert.ok(doctorResult.stdout.includes('JOY MEDIA CLI'), 'Doctor output missing banner');
  assert.ok(doctorResult.stdout.includes('All diagnostics passed'), 'Doctor diagnostics failed');
  console.log('✔ Packaged CLI doctor passed cleanly.');

  console.log('3. Testing packaged CLI project list with an isolated empty profile...');
  const projectResult = spawnSync(joyCmdPath, ['project', 'list'], cliOptions);
  assert.strictEqual(
    projectResult.status,
    0,
    `joy.cmd project list failed: ${projectResult.stderr}`,
  );
  assert.ok(projectResult.stdout.includes('No projects found'), 'Expected an empty project list');
  console.log('✔ Packaged CLI project list passed cleanly.');
} finally {
  rmSync(cliProfile, { recursive: true, force: true });
}

// 3b. The release zip uses forward slashes, and the packaged exe names JOY Media at this app version.
const packageVersion = JSON.parse(
  readFileSync(resolve('apps/desktop/package.json'), 'utf8'),
).version;
const releaseZipPath = resolve(releasesDir, `joy-media-windows-x64-v${packageVersion}.zip`);
console.log('3b. Testing the release zip entry names and the packaged exe version resource...');
const zipEntries = zipEntryNames(releaseZipPath);
assertZipEntryNames(zipEntries, ['joy-media-win32-x64/joy-media.exe']);
console.log(`✔ Release zip has ${zipEntries.length} entries, none with a backslash.`);

const versionInfoRun = runWindowsPowerShell(
  [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `$v = (Get-Item -LiteralPath '${resolve(standaloneDir, 'joy-media.exe')}').VersionInfo; ` +
      '[pscustomobject]@{ ProductName = $v.ProductName; FileDescription = $v.FileDescription; ' +
      'ProductVersion = $v.ProductVersion; FileVersion = $v.FileVersion } | ConvertTo-Json -Compress',
  ],
  { encoding: 'utf8', timeout: 30000, windowsHide: true },
);
assert.strictEqual(
  versionInfoRun.status,
  0,
  `Reading joy-media.exe details failed: ${versionInfoRun.stderr}`,
);
const exeDetails = JSON.parse(versionInfoRun.stdout);
assert.strictEqual(
  exeDetails.ProductName,
  'JOY Media',
  'joy-media.exe ProductName is not JOY Media',
);
assert.strictEqual(
  exeDetails.FileDescription,
  'JOY Media',
  'joy-media.exe FileDescription is not JOY Media',
);
// The ProductVersion string must read exactly the app version (1.1.1, never 1.1.1.0); FileVersion has four parts.
assert.strictEqual(
  exeDetails.ProductVersion,
  packageVersion,
  `joy-media.exe ProductVersion ${exeDetails.ProductVersion} is not exactly the app version ${packageVersion}`,
);
assert.strictEqual(
  exeDetails.FileVersion,
  `${packageVersion}.0`,
  'joy-media.exe FileVersion is not the app version',
);
console.log('✔ joy-media.exe names JOY Media at the app version.');

// 4. Test Standalone Uninstall Sandbox Isolation
console.log('4. Testing standalone uninstall.cmd cleanup in an isolated sandbox...');
const uninstallSource = readFileSync(resolve(standaloneDir, 'uninstall.cmd'), 'utf8');
const uninstallLines = uninstallSource.split(/\r?\n/);
const cleanupBanner = 'echo Cleaning application files...';
const cleanupBannerIndexes = uninstallLines.flatMap((line, index) =>
  line.trim() === cleanupBanner ? [index] : [],
);
assert.strictEqual(cleanupBannerIndexes.length, 1, 'Uninstaller cleanup boundary must occur once');
const cleanupBannerIndex = cleanupBannerIndexes[0];
const integrationStartIndex = uninstallLines.findIndex(
  (line) => line.trim() === 'rem BEGIN_JOY_HOST_INTEGRATION',
);
const integrationEndIndex = uninstallLines.findIndex(
  (line) => line.trim() === 'rem END_JOY_HOST_INTEGRATION',
);
assert.ok(
  integrationStartIndex > 0 &&
    integrationEndIndex > integrationStartIndex &&
    integrationEndIndex < cleanupBannerIndex,
  'Uninstaller host-integration payload markers were not found in expected order',
);

const decodeChunkedBase64Var = (lines, prefix) => {
  const re = new RegExp(`^rem ${prefix}:([A-Za-z0-9+/=]+)$`);
  const chunks = [];
  for (const line of lines) {
    const m = re.exec(line.trim());
    if (m) {
      chunks.push(m[1]);
    }
  }
  assert.ok(chunks.length > 0, `Missing Base64 chunks for ${prefix}`);
  return Buffer.from(chunks.join(''), 'base64').toString('utf8');
};

const decodedCorePs = decodeChunkedBase64Var(uninstallLines, 'JOY_UNINSTALL_CORE_B64');
const decodedHostPs = decodeChunkedBase64Var(uninstallLines, 'JOY_UNINSTALL_HOST_B64');

const mutexWaitIndex = decodedCorePs.indexOf('$installerMutex.WaitOne(');
const lockOpenIndex = decodedCorePs.indexOf('[System.IO.FileShare]::None');
const journalPublishIndex = decodedCorePs.indexOf(
  '[JoyMedia.UninstallWin32Path]::PublishUninstallJournalAtomically(',
);
const fileDeleteLoopIndex = decodedCorePs.indexOf(
  '[JoyMedia.UninstallWin32Path]::DeleteOwnedRelativeFileSafely(',
);
const journalDeleteIndex = decodedCorePs.indexOf('[System.IO.File]::Delete($uninstallJournalPath)');
const hostInvokeIndex = decodedCorePs.indexOf(
  '& ([scriptblock]::Create($preloadedHostScriptText))',
);
const lockDisposeIndex = decodedCorePs.indexOf('$lockStream.Dispose()');
assert.ok(
  decodedCorePs.includes('Local\\JoyMediaInstaller_') &&
    mutexWaitIndex > 0 &&
    lockOpenIndex > mutexWaitIndex &&
    journalPublishIndex > lockOpenIndex &&
    fileDeleteLoopIndex > journalPublishIndex &&
    journalDeleteIndex > fileDeleteLoopIndex &&
    hostInvokeIndex > journalDeleteIndex &&
    lockDisposeIndex > hostInvokeIndex,
  'Uninstaller must hold Local\\JoyMediaInstaller_ mutex + .joy-upgrade.lock continuously, publish .joy-uninstall-journal.json before deleting files, and remove host integrations after journal retirement',
);

assert.match(
  decodedHostPs,
  /Microsoft\\Windows\\Start Menu\\Programs\\JOY Media\.lnk/i,
  'Start Menu shortcut operation was not found',
);
assert.match(decodedHostPs, /JOY Media\.lnk/i, 'Desktop shortcut operation was not found');
assert.match(
  decodedHostPs,
  /HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\JoyMedia[\s\S]*InstallLocation[\s\S]*Remove-Item/i,
  'Gated Apps & Features registry cleanup was not found',
);
assert.match(
  decodedHostPs,
  /Software\\Classes\\joy[\s\S]*Test-CommandNamesInstall[\s\S]*Remove-Item/i,
  'The joy:// handler cleanup (only when it names this install) was not found',
);
assert.ok(
  decodedHostPs.includes("[Environment]::GetEnvironmentVariable('Path', 'User')") &&
    decodedHostPs.includes("$target = $LexicalInstall.TrimEnd('\\', '/')") &&
    decodedHostPs.includes('-ine $target') &&
    !decodedHostPs.includes('%INSTALL_DIR%'),
  'User PATH cleanup must compare the normalized runtime install path without a literal batch variable',
);

// The test copy preserves the generated file-cleanup logic while removing all
// commands that could modify the host profile, registry, shortcuts, or PATH.
const sandboxUninstaller = [
  ...uninstallLines.slice(0, integrationStartIndex),
  'rem Host integration is intentionally disabled by this isolated test.',
  ...uninstallLines.slice(integrationEndIndex + 1),
].join('\r\n');
assert.doesNotMatch(sandboxUninstaller, /^rem JOY_UNINSTALL_HOST_B64:/m);
assert.doesNotMatch(sandboxUninstaller, /\breg(?:\.exe)?\s+(?:delete|add)\b/i);
assert.doesNotMatch(sandboxUninstaller, /Environment\]::(?:Get|Set)EnvironmentVariable/i);
assert.doesNotMatch(sandboxUninstaller, /%APPDATA%|%USERPROFILE%/i);

const uninstallSandboxRoot = mkdtempSync(join(tmpdir(), 'joy-uninstall-sandbox-'));
try {
  const sandboxLocalAppData = join(uninstallSandboxRoot, 'LocalAppData');
  const sandboxAppData = join(uninstallSandboxRoot, 'AppData');
  const sandboxUserProfile = join(uninstallSandboxRoot, 'UserProfile');
  const sandboxInstallDir = join(sandboxLocalAppData, 'Programs', 'JOY Media');
  mkdirSync(sandboxAppData, { recursive: true });
  mkdirSync(sandboxUserProfile, { recursive: true });

  const populateSandboxInstall = (targetDir) => {
    mkdirSync(join(targetDir, 'resources', 'app', 'dist', 'main'), { recursive: true });
    writeFileSync(join(targetDir, 'uninstall.cmd'), sandboxUninstaller, 'utf8');
    writeFileSync(join(targetDir, 'joy-media.exe'), 'sandbox-only', 'utf8');
    const pkgBody = JSON.stringify({
      name: '@joy-media/desktop',
      version: packageVersion,
      main: 'dist/main/electron-entry.js',
    });
    const entryBody = 'export const ENTRY = true;\n';
    writeFileSync(join(targetDir, 'resources', 'app', 'package.json'), pkgBody, 'utf8');
    writeFileSync(
      join(targetDir, 'resources', 'app', 'dist', 'main', 'electron-entry.js'),
      entryBody,
      'utf8',
    );
    const hcFiles = [
      'joy-media.exe',
      'uninstall.cmd',
      'resources/app/package.json',
      'resources/app/dist/main/electron-entry.js',
    ].map((rel) => {
      const full = join(targetDir, ...rel.split('/'));
      return {
        path: rel,
        bytes: readFileSync(full).byteLength,
        sha256: fileSha256(full),
      };
    });
    writeFileSync(
      join(targetDir, 'host-capabilities.json'),
      `${JSON.stringify(
        {
          schema: 'joy-media-host-capabilities/v1',
          platform: 'windows-x64',
          productVersion: packageVersion,
          files: hcFiles,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
  };

  populateSandboxInstall(sandboxInstallDir);

  const originalPath = process.env.PATH;
  const runSandboxUninstaller = (targetDir) =>
    // Full path: cmd does not search the current folder when NoDefaultCurrentDirectoryInExePath is set.
    spawnSync('cmd.exe', ['/d', '/c', join(targetDir, 'uninstall.cmd')], {
      cwd: targetDir,
      env: {
        ...process.env,
        LOCALAPPDATA: sandboxLocalAppData,
        APPDATA: sandboxAppData,
        USERPROFILE: sandboxUserProfile,
        TEMP: tmpdir(),
        TMP: tmpdir(),
      },
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true,
    });

  const uninstallResult = runSandboxUninstaller(sandboxInstallDir);
  assert.strictEqual(
    uninstallResult.status,
    0,
    `uninstall.cmd failed: ${uninstallResult.stderr || uninstallResult.stdout}`,
  );

  let removed = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    if (!existsSync(sandboxInstallDir)) {
      removed = true;
      break;
    }
    runWindowsPowerShell(['-NoProfile', '-Command', 'Start-Sleep -Milliseconds 250'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
  }
  assert.ok(removed, 'Temporary clean install directory was not removed by uninstall.cmd');

  // Verify scoped uninstall preserves `.joy-upgrade-backup-*` and unrelated user files.
  const sandboxPreserveDir = join(sandboxLocalAppData, 'Programs', 'JOY Media Custom');
  populateSandboxInstall(sandboxPreserveDir);
  mkdirSync(join(sandboxPreserveDir, '.joy-upgrade-backup-prior'), { recursive: true });
  writeFileSync(
    join(sandboxPreserveDir, '.joy-upgrade-backup-prior', 'rescued.txt'),
    'keep-safe',
    'utf8',
  );
  writeFileSync(join(sandboxPreserveDir, 'unrelated-notes.txt'), 'user-owned-note', 'utf8');

  const preserveUninstallResult = runSandboxUninstaller(sandboxPreserveDir);
  assert.strictEqual(
    preserveUninstallResult.status,
    0,
    `scoped uninstall.cmd failed: ${preserveUninstallResult.stderr || preserveUninstallResult.stdout}`,
  );
  assert.ok(
    !existsSync(join(sandboxPreserveDir, 'joy-media.exe')) &&
      !existsSync(join(sandboxPreserveDir, 'resources')) &&
      !existsSync(join(sandboxPreserveDir, 'host-capabilities.json')) &&
      !existsSync(join(sandboxPreserveDir, 'uninstall.cmd')),
    'Scoped uninstall.cmd left installer-owned files behind',
  );
  assert.strictEqual(
    readFileSync(join(sandboxPreserveDir, '.joy-upgrade-backup-prior', 'rescued.txt'), 'utf8'),
    'keep-safe',
    'uninstall.cmd deleted preserved .joy-upgrade-backup-prior/rescued.txt',
  );
  assert.strictEqual(
    readFileSync(join(sandboxPreserveDir, 'unrelated-notes.txt'), 'utf8'),
    'user-owned-note',
    'uninstall.cmd deleted unrelated user file in custom install directory',
  );

  assert.strictEqual(process.env.PATH, originalPath, 'The test changed the parent process PATH');
  console.log('✔ Standalone uninstall.cmd isolated & scoped cleanup passed.');
} finally {
  rmSync(uninstallSandboxRoot, { recursive: true, force: true });
}

// 5. Test Setup-JoyMedia.ps1 copy logic with an isolated source fixture
console.log('5. Testing Setup-JoyMedia.ps1 file copying with an isolated fixture...');
const setupSandboxRoot = mkdtempSync(join(tmpdir(), 'joy-install-sandbox-'));
try {
  const fixtureSourceDir = join(setupSandboxRoot, 'source');
  const fixtureInstallDir = join(setupSandboxRoot, 'install');
  const setupSource = readFileSync(resolve(standaloneDir, 'Setup-JoyMedia.ps1'), 'utf8');
  const integrationStart = setupSource.indexOf('# Create Shortcuts');
  const integrationEnd = setupSource.indexOf(
    'Write-Host "JOY Media successfully installed!"',
    integrationStart,
  );
  assert.ok(
    integrationStart >= 0 && integrationEnd > integrationStart,
    'Setup integration block boundaries are invalid',
  );
  const setupIntegrationBlock = setupSource.slice(integrationStart, integrationEnd);
  assert.match(
    setupIntegrationBlock,
    /New-Object -ComObject/i,
    'Shortcut integration block was not found',
  );
  assert.match(
    setupIntegrationBlock,
    /SetEnvironmentVariable/i,
    'User PATH integration was not found',
  );
  assert.match(
    setupIntegrationBlock,
    /Set-ItemProperty/i,
    'Registry integration block was not found',
  );
  assert.match(
    setupIntegrationBlock,
    /\$uninstallerCmd\s*=\s*Join-Path\s+\$resolvedInstall\s+"uninstall\.cmd"/,
    'Registry uninstaller path assignment ($uninstallerCmd) was not found',
  );
  assert.match(
    setupIntegrationBlock,
    /Set-ItemProperty\s+-Path\s+\$uninstallKey\s+-Name\s+"UninstallString"\s+-Value\s+\('"'\s*\+\s*\$uninstallerCmd\s*\+\s*'"'\)\s+-Force/,
    'Registry UninstallString registration for $uninstallerCmd was not found',
  );
  const isolatedSetup =
    setupSource.slice(0, integrationStart) +
    '# Host shortcut, User PATH, and registry integration is excluded by this test.\r\n' +
    '[System.IO.Directory]::CreateDirectory($env:LOCALAPPDATA) | Out-Null\r\n' +
    '[System.IO.File]::WriteAllText((Join-Path $env:LOCALAPPDATA "registered-uninstaller.txt"), $uninstallerCmd)\r\n' +
    setupSource.slice(integrationEnd);
  assert.doesNotMatch(
    isolatedSetup,
    /WScript\.Shell|SetEnvironmentVariable|GetEnvironmentVariable\("Path"|Set-ItemProperty/i,
  );

  mkdirSync(fixtureSourceDir, { recursive: true });
  const fixtureFiles = [
    'joy-media.exe',
    'uninstall.cmd',
    'icudtl.dat',
    'resources.pak',
    'v8_context_snapshot.bin',
    'snapshot_blob.bin',
    'chrome_100_percent.pak',
    'chrome_200_percent.pak',
    'ffmpeg.dll',
    'bin/joy-cli-node.exe',
    'bin/joy.cmd',
    'bin/joy-media.cmd',
    'bin/NODE-LICENSE.txt',
    'resources/app/package.json',
    'resources/app/dist/main/electron-entry.js',
    'resources/app/dist/preload/preload.cjs',
    'resources/app/renderer/index.html',
    'resources/app/renderer/headless-render.html',
    'resources/app/cli/joy-media-bundle.mjs',
    'resources/app/worker/joy-worker.exe',
    'resources/app/worker/index.js',
    'resources/app/node_modules/playwright-core/package.json',
  ];
  const manifestEntries = [];
  for (const relativePath of fixtureFiles) {
    const fixturePath = join(fixtureSourceDir, relativePath);
    mkdirSync(resolve(fixturePath, '..'), { recursive: true });
    const body =
      relativePath === 'resources/app/package.json'
        ? JSON.stringify({
            name: '@joy-media/desktop',
            version: packageVersion,
            main: 'dist/main/electron-entry.js',
          })
        : relativePath === 'uninstall.cmd'
          ? '@echo off\r\nrem fixture uninstaller\r\n'
          : `fixture: ${relativePath}`;
    writeFileSync(fixturePath, body, 'utf8');
    manifestEntries.push({
      path: relativePath,
      bytes: Buffer.byteLength(body, 'utf8'),
      sha256: fileSha256(fixturePath),
    });
  }
  writeFileSync(
    join(fixtureSourceDir, 'host-capabilities.json'),
    `${JSON.stringify(
      {
        schema: 'joy-media-host-capabilities/v1',
        platform: 'windows-x64',
        productVersion: packageVersion,
        files: manifestEntries,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  writeFileSync(join(fixtureSourceDir, 'Setup-JoyMedia.ps1'), isolatedSetup, 'utf8');
  writeFileSync(join(fixtureSourceDir, 'install.cmd'), '@echo off\r\n');

  const installResult = runWindowsPowerShell(
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-NonInteractive',
      '-File',
      join(fixtureSourceDir, 'Setup-JoyMedia.ps1'),
      '-InstallPath',
      fixtureInstallDir,
      '-Silent',
    ],
    {
      env: {
        ...process.env,
        LOCALAPPDATA: join(setupSandboxRoot, 'LocalAppData'),
        APPDATA: join(setupSandboxRoot, 'AppData'),
        USERPROFILE: join(setupSandboxRoot, 'UserProfile'),
      },
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true,
    },
  );
  assert.strictEqual(
    installResult.status,
    0,
    `Isolated Setup-JoyMedia.ps1 failed: ${installResult.stderr || installResult.stdout}`,
  );
  for (const relativePath of [...fixtureFiles, 'host-capabilities.json']) {
    assert.ok(
      existsSync(join(fixtureInstallDir, relativePath)),
      `Fixture file was not copied: ${relativePath}`,
    );
  }
  assert.ok(
    !existsSync(join(fixtureInstallDir, 'Setup-JoyMedia.ps1')),
    'Setup script should be excluded from install',
  );
  assert.ok(
    !existsSync(join(fixtureInstallDir, 'install.cmd')),
    'install.cmd should be excluded from install',
  );
  assert.ok(
    existsSync(join(fixtureInstallDir, 'uninstall.cmd')),
    'uninstall.cmd should be staged into install directory',
  );
  const registeredUninstallerPath = readFileSync(
    join(setupSandboxRoot, 'LocalAppData', 'registered-uninstaller.txt'),
    'utf8',
  ).trim();
  assert.strictEqual(
    registeredUninstallerPath,
    join(fixtureInstallDir, 'uninstall.cmd'),
    'Setup-JoyMedia.ps1 $uninstallerCmd must point to the installed uninstall.cmd',
  );
  assert.ok(
    existsSync(registeredUninstallerPath),
    'Registered $uninstallerCmd target must exist on disk',
  );
  console.log('✔ Isolated Setup-JoyMedia.ps1 file copying passed.');
} finally {
  rmSync(setupSandboxRoot, { recursive: true, force: true });
}

// 5b. The user PATH merge. A v1.0.x script joined a one-entry PATH and the install folder into one
// entry with no separator ("...\WindowsAppsC:\...\JOY Media"). These cases run the merge on plain strings
// and never touch the registry or the process PATH.
console.log('5b. Testing the user PATH merge in Setup-JoyMedia.ps1 and in the setup exe source...');
{
  const installDir = 'C:\\Users\\T\\AppData\\Local\\Programs\\JOY Media';
  const apps = 'C:\\Users\\T\\AppData\\Local\\Microsoft\\WindowsApps';
  const setupSource = readFileSync(resolve(standaloneDir, 'Setup-JoyMedia.ps1'), 'utf8');
  const binDir = `${installDir}\\bin`;
  const fnStart = setupSource.indexOf('function Get-PathWithCliDir');
  const fnEnd = setupSource.indexOf('$userPath = [Environment]::GetEnvironmentVariable', fnStart);
  assert.ok(
    fnStart >= 0 && fnEnd > fnStart,
    'Get-PathWithCliDir was not found in the setup script',
  );
  // The PATH gets <install>\bin; an <install> entry from v1.1.0 or earlier is dropped, because that folder
  // holds joy-media.exe (the GUI), which would shadow the joy-media CLI in PowerShell.
  const psCases = [
    ['', binDir],
    [apps, `${apps};${binDir}`],
    [`${apps};C:\\B`, `${apps};C:\\B;${binDir}`],
    [`${apps};${binDir}`, '<unchanged>'],
    [`${apps};${binDir.toLowerCase()}\\`, '<unchanged>'],
    [`${apps};${installDir}`, `${apps};${binDir}`],
    [`${installDir}\\;${apps};${binDir}`, `${apps};${binDir}`],
    ['C:\\Programs\\JOY Media Tools', `C:\\Programs\\JOY Media Tools;${binDir}`],
  ];
  const psScript =
    setupSource.slice(fnStart, fnEnd) +
    `\n$i = '${installDir}'\n` +
    psCases
      .map(
        ([input]) =>
          `$r = Get-PathWithCliDir '${input}' $i; if ($null -eq $r) { '<unchanged>' } else { $r }`,
      )
      .join('\n');
  const psRun = runWindowsPowerShell(['-NoProfile', '-NonInteractive', '-Command', psScript], {
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
  });
  assert.strictEqual(psRun.status, 0, `PATH merge script failed: ${psRun.stderr}`);
  assert.deepStrictEqual(
    psRun.stdout.split(/\r?\n/).filter((line) => line.length > 0),
    psCases.map(([, expected]) => expected),
    'Setup-JoyMedia.ps1 PATH merge gave the wrong result',
  );

  const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
  if (!existsSync(csc)) {
    console.log('  (csc.exe not found: the setup exe PATH merge check was skipped)');
  } else {
    const csRoot = mkdtempSync(join(tmpdir(), 'joy-userpath-'));
    try {
      const esc = (text) => text.replace(/\\/g, '\\\\');
      const csCases = [
        ['', binDir],
        ['C:\\A', `C:\\A;${binDir}`],
        // The v1.0.x glued entry is split back, and its install-root half is replaced by bin.
        [`${apps}${installDir}`, `${apps};${binDir}`],
        [`C:\\X;${apps}${installDir};C:\\Y`, `C:\\X;${apps};C:\\Y;${binDir}`],
        [`${apps};${binDir.toUpperCase()}\\`, '<unchanged>'],
        [`${binDir};${binDir}`, binDir],
        ['%LOCALAPPDATA%\\Programs\\JOY Media\\bin', '<unchanged>'],
        // The v1.1.0 entry (the install root) is dropped and bin is added.
        [`${apps};${installDir}`, `${apps};${binDir}`],
        ['%LOCALAPPDATA%\\Programs\\JOY Media', binDir],
        ['C:\\Programs\\JOY Media Tools', `C:\\Programs\\JOY Media Tools;${binDir}`],
      ];
      const harness = `using System;
using JoyMedia.Setup;
static class T {
  static void Main() {
    Environment.SetEnvironmentVariable("LOCALAPPDATA", @"C:\\Users\\T\\AppData\\Local");
    string i = "${esc(installDir)}";
${csCases
  .map(
    ([input]) =>
      `    { string r = UserPathEditor.WithCliDir("${esc(input)}", i); Console.WriteLine(r == null ? "<unchanged>" : r); }`,
  )
  .join('\n')}
  }
}
`;
      writeFileSync(join(csRoot, 'T.cs'), harness);
      const exe = join(csRoot, 'T.exe');
      const compile = spawnSync(
        csc,
        [
          '/nologo',
          `/out:${exe}`,
          join(csRoot, 'T.cs'),
          resolve('apps/desktop/installer/UserPath.cs'),
        ],
        { encoding: 'utf8', timeout: 60000, windowsHide: true },
      );
      assert.strictEqual(compile.status, 0, `UserPath.cs did not compile: ${compile.stdout}`);
      const csRun = spawnSync(exe, [], { encoding: 'utf8', timeout: 30000, windowsHide: true });
      assert.strictEqual(csRun.status, 0, `PATH merge harness failed: ${csRun.stderr}`);
      assert.deepStrictEqual(
        csRun.stdout.split(/\r?\n/).filter((line) => line.length > 0),
        csCases.map(([, expected]) => expected),
        'Setup.cs PATH merge gave the wrong result',
      );
    } finally {
      rmSync(csRoot, { recursive: true, force: true });
    }
  }
  console.log('✔ User PATH merge passed.');
}

// 5b2. The uninstaller removes both the bin entry and a legacy install-root entry from the user PATH.
console.log('5b2. Checking that uninstall.cmd removes the bin and install-root PATH entries...');
{
  const uninstallSource = readFileSync(resolve(standaloneDir, 'uninstall.cmd'), 'utf8');
  const hostChunks = [
    ...uninstallSource.matchAll(/^rem JOY_UNINSTALL_HOST_B64:([A-Za-z0-9+/=]+)$/gm),
  ]
    .map((m) => m[1])
    .join('');
  const hostPs = Buffer.from(hostChunks, 'base64').toString('utf8');
  assert.match(
    hostPs,
    /\$bin = \$target \+ '\\\\bin'/,
    'uninstall.cmd does not remove the bin PATH entry',
  );
}

// 5c. The setup exe is built after the packager writes SHA256SUMS.txt, so build-installer.ps1 adds its
// line. This runs that block on a temp folder with a stand-in file, then lets checksums.ts verify the result.
console.log(
  '5c. Testing that build-installer.ps1 records joy-media-setup.exe in SHA256SUMS.txt...',
);
{
  const script = readFileSync(resolve('apps/desktop/installer/build-installer.ps1'), 'utf8');
  const begin = script.indexOf('(SUMS-BLOCK-BEGIN)');
  const end = script.indexOf('(SUMS-BLOCK-END)');
  assert.ok(begin >= 0 && end > begin, 'The SHA256SUMS block was not found in build-installer.ps1');
  const block = script.slice(script.indexOf('\n', begin), end);
  const sumsRoot = mkdtempSync(join(tmpdir(), 'joy-sums-'));
  try {
    const checksumsTs = resolve('tooling/release/src/checksums.ts');
    const verify = () =>
      spawnSync(
        process.execPath,
        ['--experimental-strip-types', checksumsTs, 'verify', '--dir', sumsRoot],
        { encoding: 'utf8', timeout: 60000 },
      );
    const runBlock = () =>
      runWindowsPowerShell(
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$ErrorActionPreference = 'Stop'; $distReleases = '${sumsRoot}'; $outExe = '${join(sumsRoot, 'joy-media-setup.exe')}'\n${block}`,
        ],
        { encoding: 'utf8', timeout: 60000, windowsHide: true },
      );
    const sumsPath = join(sumsRoot, 'SHA256SUMS.txt');

    // No SHA256SUMS.txt yet: the block must stop, not invent one.
    writeFileSync(join(sumsRoot, 'joy-media-setup.exe'), 'setup build 1');
    assert.notStrictEqual(
      runBlock().status,
      0,
      'The block must fail when SHA256SUMS.txt is missing',
    );

    // The packager's file, written before the setup exists.
    rmSync(join(sumsRoot, 'joy-media-setup.exe'));
    writeFileSync(join(sumsRoot, 'a.zip'), 'zip');
    writeFileSync(join(sumsRoot, 'b.mjs'), 'bundle');
    const packagerWrite = spawnSync(
      process.execPath,
      ['--experimental-strip-types', checksumsTs, 'write', '--dir', sumsRoot],
      { encoding: 'utf8', timeout: 60000 },
    );
    assert.strictEqual(packagerWrite.status, 0, `checksums write failed: ${packagerWrite.stderr}`);
    writeFileSync(join(sumsRoot, 'joy-media-setup.exe'), 'setup build 1');
    assert.notStrictEqual(verify().status, 0, 'Verify must fail while the setup has no line');

    const first = runBlock();
    assert.strictEqual(first.status, 0, `Recording the setup failed: ${first.stderr}`);
    assert.strictEqual(
      verify().status,
      0,
      `Verify failed after recording the setup: ${verify().stderr}`,
    );

    // A rebuilt setup has a new digest: its line is replaced, not duplicated.
    writeFileSync(join(sumsRoot, 'joy-media-setup.exe'), 'setup build 2');
    const second = runBlock();
    assert.strictEqual(second.status, 0, `Re-recording the setup failed: ${second.stderr}`);
    assert.strictEqual(verify().status, 0, `Verify failed after a rebuild: ${verify().stderr}`);
    const setupLines = readFileSync(sumsPath, 'utf8')
      .split(/\r?\n/)
      .filter((line) => /\sjoy-media-setup\.exe$/.test(line));
    assert.strictEqual(setupLines.length, 1, 'SHA256SUMS.txt must list the setup exactly once');
  } finally {
    rmSync(sumsRoot, { recursive: true, force: true });
  }
  console.log('✔ build-installer.ps1 records joy-media-setup.exe in SHA256SUMS.txt.');
}

// 5d. build-installer.ps1 also lists the setup exe in the release manifest, with its digest. The block runs on a
// temp folder with a stand-in manifest; a rebuilt setup replaces its entry instead of adding a second one.
console.log(
  '5d. Testing that build-installer.ps1 lists joy-media-setup.exe in the release manifest...',
);
{
  const script = readFileSync(resolve('apps/desktop/installer/build-installer.ps1'), 'utf8');
  const begin = script.indexOf('(MANIFEST-BLOCK-BEGIN)');
  const end = script.indexOf('(MANIFEST-BLOCK-END)');
  assert.ok(begin >= 0 && end > begin, 'The manifest block was not found in build-installer.ps1');
  const block = script.slice(script.indexOf('\n', begin), end);
  const manifestRoot = mkdtempSync(join(tmpdir(), 'joy-manifest-'));
  try {
    const manifestPath = join(manifestRoot, 'joy-media-release-manifest.json');
    const runBlock = () =>
      runWindowsPowerShell(
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$ErrorActionPreference = 'Stop'; $distReleases = '${manifestRoot}'; $outExe = '${join(manifestRoot, 'joy-media-setup.exe')}'\n${block}`,
        ],
        { encoding: 'utf8', timeout: 60000, windowsHide: true },
      );
    const stand = {
      name: 'joy-media',
      version: '1.1.1',
      installer: { script: 'Setup-JoyMedia.ps1', environment: { pathRegistered: true } },
      artifacts: [{ fileName: 'joy-media.exe', type: 'standalone-binary', sha256: 'a'.repeat(64) }],
    };
    // The packager's SHA256SUMS.txt lists the manifest with the digest from before this block rewrote it.
    const sumsPath = join(manifestRoot, 'SHA256SUMS.txt');
    const otherLine = `${'c'.repeat(64)}  joy-media.exe\n`;
    const staleLine = `${'b'.repeat(64)}  joy-media-release-manifest.json\n`;
    writeFileSync(manifestPath, JSON.stringify(stand, null, 2) + '\n', 'utf8');

    // No manifest yet: the block must stop, not invent one.
    rmSync(manifestPath);
    assert.notStrictEqual(runBlock().status, 0, 'The block must fail when the manifest is missing');

    writeFileSync(manifestPath, JSON.stringify(stand, null, 2) + '\n', 'utf8');
    writeFileSync(join(manifestRoot, 'joy-media-setup.exe'), 'setup build 1');
    // No SHA256SUMS.txt: the block must stop too, not invent one.
    assert.notStrictEqual(
      runBlock().status,
      0,
      'The block must fail when SHA256SUMS.txt is missing',
    );
    writeFileSync(sumsPath, otherLine + staleLine, 'utf8');
    const first = runBlock();
    assert.strictEqual(
      first.status,
      0,
      `Recording the setup in the manifest failed: ${first.stderr}`,
    );
    const afterFirst = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const setupEntries = afterFirst.artifacts.filter((a) => a.fileName === 'joy-media-setup.exe');
    assert.strictEqual(setupEntries.length, 1, 'The manifest must list the setup exe once');
    assert.strictEqual(setupEntries[0].type, 'installer');
    assert.strictEqual(setupEntries[0].byteSize, 'setup build 1'.length);
    assert.match(setupEntries[0].sha256, /^[0-9a-f]{64}$/);
    assert.ok(
      afterFirst.artifacts.some((a) => a.fileName === 'joy-media.exe'),
      'The existing manifest artifacts must be kept',
    );
    assert.strictEqual(
      afterFirst.installer.environment.pathRegistered,
      true,
      'Other manifest fields must be kept',
    );

    // The manifest's line in SHA256SUMS.txt is replaced with the manifest's new digest, and the other line stays.
    const sumsAfterFirst = readFileSync(sumsPath, 'utf8');
    assert.strictEqual(
      listedSha256(sumsAfterFirst, 'joy-media-release-manifest.json'),
      fileSha256(manifestPath),
      'SHA256SUMS.txt must list the manifest with the digest of the manifest on disk',
    );
    assert.ok(sumsAfterFirst.includes(otherLine), 'Other SHA256SUMS.txt lines must be kept');
    assert.strictEqual(
      sumsAfterFirst.split('\n').filter((line) => line !== '').length,
      2,
      'SHA256SUMS.txt must keep its line count',
    );

    writeFileSync(join(manifestRoot, 'joy-media-setup.exe'), 'setup build 2');
    const second = runBlock();
    assert.strictEqual(second.status, 0, `Re-recording the setup failed: ${second.stderr}`);
    assert.strictEqual(
      listedSha256(readFileSync(sumsPath, 'utf8'), 'joy-media-release-manifest.json'),
      fileSha256(manifestPath),
      'A rebuilt setup must update the manifest line in SHA256SUMS.txt',
    );
    const afterSecond = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const rebuilt = afterSecond.artifacts.filter((a) => a.fileName === 'joy-media-setup.exe');
    assert.strictEqual(rebuilt.length, 1, 'A rebuilt setup must replace its manifest entry');
    assert.notStrictEqual(
      rebuilt[0].sha256,
      setupEntries[0].sha256,
      'The rebuilt setup must have a new digest',
    );
  } finally {
    rmSync(manifestRoot, { recursive: true, force: true });
  }
  // The digest parser, on text: a listed digest is read back, and a missing, duplicated or look-alike name is not.
  assert.strictEqual(
    listedSha256(`${'A'.repeat(64)}  m.json\n`, 'm.json'),
    'a'.repeat(64),
    'listedSha256 must read a digest and lower-case it',
  );
  assert.strictEqual(listedSha256(`${'a'.repeat(64)}  other.zip\n`, 'm.json'), undefined);
  assert.strictEqual(listedSha256(`${'a'.repeat(64)}  m.json.bak\n`, 'm.json'), undefined);
  assert.strictEqual(
    listedSha256(`${'a'.repeat(64)}  m.json\n${'b'.repeat(64)}  m.json\n`, 'm.json'),
    undefined,
  );
  console.log('✔ build-installer.ps1 lists joy-media-setup.exe in the release manifest.');
}

// 6. Verify Release Artifacts & Manifest Parity
console.log('6. Verifying release manifest & SHA256 checksums...');
const manifestPath = resolve(releasesDir, 'joy-media-release-manifest.json');
const shaSumsPath = resolve(releasesDir, 'SHA256SUMS.txt');

assert.ok(existsSync(manifestPath), 'Release manifest missing');
assert.ok(existsSync(shaSumsPath), 'SHA256SUMS.txt missing');

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
assert.strictEqual(manifest.name, 'joy-media');
assert.strictEqual(manifest.platform, 'windows-x64');
assert.strictEqual(manifest.installer.environment.pathRegistered, true);
// The payload is the setup exe, the zip, the app exe, the worker exe, the CLI bundle and this manifest
// (apps/site/src/release.mjs payloadNames). The manifest lists the setup and the worker.
const payloadFiles = ['joy-media-setup.exe', 'joy-worker.exe'];
for (const fileName of payloadFiles) {
  assert.ok(
    existsSync(resolve(releasesDir, fileName)),
    `${fileName} is missing from the release folder`,
  );
}
assertManifestListsFiles(manifest, payloadFiles);

const shaSums = readFileSync(shaSumsPath, 'utf8');
const embeddedArtifacts = manifest.artifacts.filter((artifact) =>
  artifact.fileName.startsWith('bin/'),
);
assertZipEntryNames(
  zipEntries,
  embeddedArtifacts.map((artifact) => `joy-media-win32-x64/${artifact.fileName}`),
);
const embeddedNames = embeddedArtifacts.filter((artifact) => artifact.sha256);
const zipHashScript = `
  $ErrorActionPreference = 'Stop'
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $archive = [IO.Compression.ZipFile]::OpenRead($env:JOY_INSTALLER_FIXTURE_ZIP)
  $hasher = [Security.Cryptography.SHA256]::Create()
  try {
    $hashes = [ordered]@{}
    foreach ($name in ($env:JOY_INSTALLER_FIXTURE_ENTRIES | ConvertFrom-Json)) {
      $entry = $archive.GetEntry('joy-media-win32-x64/' + $name)
      if ($null -eq $entry) { throw "Archive entry missing: $name" }
      $stream = $entry.Open()
      try { $hashes[$name] = ([BitConverter]::ToString($hasher.ComputeHash($stream))).Replace('-', '').ToLowerInvariant() }
      finally { $stream.Dispose() }
    }
    $hashes | ConvertTo-Json -Compress
  } finally {
    $hasher.Dispose()
    $archive.Dispose()
  }
`;
const embeddedResult = runWindowsPowerShell(
  ['-NoProfile', '-NonInteractive', '-Command', zipHashScript],
  {
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
    env: {
      JOY_INSTALLER_FIXTURE_ZIP: releaseZipPath,
      JOY_INSTALLER_FIXTURE_ENTRIES: JSON.stringify(
        embeddedNames.map((artifact) => artifact.fileName),
      ),
    },
  },
);
assert.strictEqual(embeddedResult.status, 0, embeddedResult.stderr);
const embeddedHashes = JSON.parse(embeddedResult.stdout);
for (const artifact of manifest.artifacts) {
  if (!artifact.sha256) continue;
  const fileName = artifact.fileName;
  if (fileName.startsWith('bin/')) {
    assert.strictEqual(
      embeddedHashes[fileName],
      artifact.sha256,
      `Wrong hash for ZIP entry ${fileName}`,
    );
    continue;
  }
  assert.strictEqual(
    listedSha256(shaSums, fileName),
    artifact.sha256,
    `Wrong checksum for ${fileName}`,
  );
  assert.strictEqual(
    fileSha256(resolve(releasesDir, fileName)),
    artifact.sha256,
    `Wrong bytes for ${fileName}`,
  );
}
// The manifest is rewritten by build-installer.ps1 after the packager's checksums step, so its own line in
// SHA256SUMS.txt must be the digest of the manifest as it is on disk now.
const manifestLineHash = listedSha256(shaSums, 'joy-media-release-manifest.json');
assert.ok(manifestLineHash, 'SHA256SUMS.txt has no single line for the release manifest');
assert.strictEqual(
  manifestLineHash,
  fileSha256(manifestPath),
  'SHA256SUMS.txt hash for joy-media-release-manifest.json does not match the manifest on disk',
);
console.log('✔ Release manifest & SHA256 checksums match perfectly.');

// 7. Verify build-installer.ps1 parsing
console.log('7. Verifying build-installer.ps1 parses successfully...');
const buildInstallerPath = resolve('apps/desktop/installer/build-installer.ps1');
const psParseCommand = `
  $errors = $null
  [System.Management.Automation.Language.Parser]::ParseFile('${buildInstallerPath.replace(/'/g, "''")}', [ref]$null, [ref]$errors)
  if ($errors.Count -gt 0) {
    Write-Error ($errors | Out-String)
    exit 1
  }
`;
const parseResult = runWindowsPowerShell(
  ['-NoProfile', '-NonInteractive', '-Command', psParseCommand],
  {
    encoding: 'utf8',
    timeout: 15000,
  },
);
assert.strictEqual(
  parseResult.status,
  0,
  `build-installer.ps1 syntax parsing failed:\n${parseResult.stderr || parseResult.stdout}`,
);
console.log('✔ build-installer.ps1 syntax parse check passed.');

// 8. The release plan for a non-staging build says "unsigned-release", not "blocked". (package-release.mjs runs
// its work when imported, so the check reads its source.)
console.log('8. Verifying the release plan status in package-release.mjs...');
const releaseScript = readFileSync(resolve('apps/desktop/scripts/package-release.mjs'), 'utf8');
assertReleasePlanUnsigned(releaseScript);
console.log('✔ Release plan status is unsigned-release.');

console.log('\n=== All Installer & Packaging Checks PASSED! ===');
