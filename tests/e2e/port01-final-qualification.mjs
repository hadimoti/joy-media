/* global localStorage, document, getComputedStyle, HTMLInputElement */
// Final local staged Electron + bundled CLI + independent FFmpeg qualification
// for remaining eligible PORT-01 requirements in C:\jgp\v114-candidate-port-ui-r37.
// Disposes no production paths; uses an isolated userData, JOY_MEDIA_HOME, and
// disposable subst volume; never claims physical OS picker, code-signing, or
// restricted core-r1 fault injection.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const out = path.resolve(process.argv[2] ?? '');
assert(process.argv[2] && !fs.existsSync(out), 'Fresh absent evidence directory argument required');
fs.mkdirSync(out, { recursive: true });

const staged = path.join(root, 'apps/desktop/dist/joy-media-unpacked');
const cli = path.join(root, 'apps/cli/dist/joy-media-bundle.mjs');
const desktopPkgReq = createRequire(path.join(root, 'apps/desktop/package.json'));
const electronPath = desktopPkgReq('electron');
const { _electron: electron } = createRequire(path.join(staged, 'package.json'))('playwright-core');
const persistenceUrl = pathToFileURL(
  path.join(staged, 'node_modules/@joy-media/project-persistence/dist/desktop.js'),
).href;
const persistence = await import(persistenceUrl);

const hashFile = (filePath) => createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
const saveJson = (name, value) =>
  fs.writeFileSync(path.join(out, name + '.json'), JSON.stringify(value, null, 2) + '\n', {
    flag: 'wx',
  });

function runExe(exe, args, options = {}) {
  const result = spawnSync(exe, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
  return result;
}

function findUnusedDriveLetter() {
  for (let code = 'Z'.charCodeAt(0); code >= 'J'.charCodeAt(0); code--) {
    const letter = String.fromCharCode(code);
    if (!fs.existsSync(`${letter}:\\`)) return letter;
  }
  throw new Error('No unused drive letter available between J: and Z:');
}

function listFiles(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  const rows = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) rows.push(...listFiles(p, base));
    else if (entry.isFile()) {
      rows.push({
        path: path.relative(base, p).replaceAll('\\', '/'),
        bytes: fs.statSync(p).size,
        sha256: hashFile(p),
      });
    }
  }
  return rows.sort((a, b) => a.path.localeCompare(b.path));
}

const profile = path.join(out, 'profile');
const downloads = path.join(profile, 'downloads');
const home = path.join(out, 'home');
const projects = path.join(out, 'projects');
const tmp = path.join(home, 'tmp');
const backing = path.join(out, 'subst-backing');
const backingSources = path.join(backing, 'sources');
const backingLibrary = path.join(backing, 'library');
const fallbackLibrary = path.join(out, 'fallback-library');

for (const dir of [
  profile,
  downloads,
  home,
  projects,
  tmp,
  backing,
  backingSources,
  backingLibrary,
  fallbackLibrary,
  path.join(home, 'AppData'),
  path.join(home, 'LocalAppData'),
]) {
  fs.mkdirSync(dir, { recursive: true });
}

const dbPath = path.join(profile, 'joy-media.sqlite3');
const env = {
  ...process.env,
  JOY_MEDIA_HOME: home,
  USERPROFILE: home,
  HOME: home,
  APPDATA: path.join(home, 'AppData'),
  LOCALAPPDATA: path.join(home, 'LocalAppData'),
  TEMP: tmp,
  TMP: tmp,
  JOY_PROJECTS_DIR: projects,
  JOY_MEDIA_TEST_DOWNLOAD_DIRECTORY: downloads,
  JOY_MEDIA_TEST_RENDER_APP: staged,
  JOY_MEDIA_TEST_RENDER_ELECTRON: electronPath,
  NODE_ENV: 'production',
};
for (const key of [
  'NODE_OPTIONS',
  'ELECTRON_RUN_AS_NODE',
  'JOY_MEDIA_SQLITE_PATH',
  'JOY_MEDIA_ASSET_LIBRARY',
]) {
  delete env[key];
}

function runCli(tag, args, expectedExit = 0, extraSqlitePath = dbPath) {
  const fullArgs = extraSqlitePath === null ? args : [...args, '--sqlite-path', extraSqlitePath];
  const r = runExe(process.execPath, [cli, ...fullArgs, '--format=json'], { cwd: out, env });
  fs.writeFileSync(path.join(out, tag + '.stdout.txt'), r.stdout ?? '');
  fs.writeFileSync(path.join(out, tag + '.stderr.txt'), r.stderr ?? '');
  if (expectedExit !== null) {
    assert.equal(
      r.status,
      expectedExit,
      `CLI ${tag} expected ${expectedExit}, got ${r.status}:\n${r.stderr}\n${r.stdout}`,
    );
  }
  return { exit: r.status, json: JSON.parse((r.stdout ?? '').trim()) };
}

function pickNewDownload(beforeSet, ext) {
  const files = fs
    .readdirSync(downloads)
    .filter((f) => f.endsWith(ext) && !f.endsWith('.crdownload') && !beforeSet.has(f));
  return files.length > 0 ? path.join(downloads, files[0]) : undefined;
}

async function waitForDownload(beforeSet, ext, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = pickNewDownload(beforeSet, ext);
    if (found) {
      await new Promise((r) => setTimeout(r, 400));
      return found;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for download *${ext} in ${downloads}`);
}

const gitStatus = runExe('git', ['-C', root, 'status', '--porcelain']).stdout.trim();
assert.equal(
  gitStatus,
  '',
  `Clean committed worktree required for candidate-bound qualification, found:\n${gitStatus}`,
);

const report = {
  ok: false,
  scope:
    'Isolated staged Electron + bundled CLI + independent FFmpeg/ffprobe qualification on Windows (A01.1 empty/invalid/nonexistent/new-process CLI checks, subst volume namespace removal, empty .joyproj/cache and Chromium cache/OPFS clearing, offline reopen & direct-from-originals render with project/stream metadata verification and in-memory timeline derived-media reconstruction — waveform regeneration observed and filmstrip readiness reported as measured, no on-disk .joyproj/cache proxy generator exists in this build, duplicate-ID conflict, V12-05 two-process writer lock contention, CLI/Desktop logical trash/restore/status parity, Desktop Export Editable Project <-> CLI package inspect/unpack & digest-mismatch refusal, legacy JOY Studio import, corrupt refusal, Asset Library absent/recovery & CLI assets checks). Excludes physical unplug, physical OS pickers, Explorer launch, code-signing, ACL denial, disk-capacity ENOSPC, slow/hung drive timeout, and core-r1 fault probes.',
  electronPath,
  cliPath: cli,
  cliSha256: hashFile(cli),
  stagedManifestSha256: hashFile(path.join(staged, 'package.json')),
  gitHead: runExe('git', ['-C', root, 'rev-parse', 'HEAD']).stdout.trim(),
  gitTree: runExe('git', ['-C', root, 'rev-parse', 'HEAD^{tree}']).stdout.trim(),
  gitWorktreeClean: true,
  checks: [],
  errors: [],
};

let driveLetter;
let substActive = false;
let app;
let page;

async function launchDesktop(userDataDir = profile, extraEnv = {}) {
  app = await electron.launch({
    executablePath: electronPath,
    args: [
      staged,
      `--user-data-dir=${userDataDir}`,
      '--joy-media-test-mode',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-component-update',
    ],
    cwd: staged,
    env: { ...env, ...extraEnv },
    timeout: 60_000,
  });
  page = await app.firstWindow({ timeout: 45_000 });
  page.on('pageerror', (err) => report.errors.push(`pageerror: ${err.message}`));
  return { app, page };
}

async function closeDesktop() {
  if (app) {
    await app.close();
    app = undefined;
    page = undefined;
  }
}

async function waitForLibrary() {
  await page.getByRole('heading', { name: 'Projects', exact: true }).waitFor({ timeout: 60_000 });
}

async function waitForWorkspace() {
  await page
    .locator('.app-menubar')
    .getByRole('button', { name: 'File', exact: true })
    .waitFor({ timeout: 60_000 });
}

async function createFolderProjectUi(title) {
  await page.getByRole('button', { name: 'New project', exact: true }).click();
  await page.locator('input[name="new-project-format"][value="youtube-16-9"]').check();
  await page.getByPlaceholder('Project name').fill(title);
  await page.getByRole('button', { name: 'Create project', exact: true }).click();
  await waitForWorkspace();
}

async function ensureMediaPanelVisible() {
  const importBtn = page.getByRole('button', { name: 'Import media', exact: true }).first();
  if (await importBtn.isVisible().catch(() => false)) return;
  const createTab = page.locator('.panel-tab[aria-label="Create"]').first();
  if (await createTab.isVisible().catch(() => false)) {
    await createTab.click();
  }
  await importBtn.waitFor({ timeout: 30_000 });
}

try {
  // ---------------------------------------------------------------------------
  // Phase 0: A01.1 empty-root / invalid-format / nonexistent-ID CLI checks
  // ---------------------------------------------------------------------------
  const emptySqlite = path.join(out, 'a01-empty-profile.sqlite');
  const emptyList = runCli('cli-a01-empty-list', ['project', 'list'], 0, emptySqlite);
  assert.deepEqual(emptyList.json?.result, [], 'Expected empty list on clean SQLite profile');

  const invalidFmt = runExe(
    process.execPath,
    [cli, 'project', 'list', '--format', 'bogus-format', '--sqlite-path', emptySqlite],
    { cwd: out, env },
  );
  fs.writeFileSync(path.join(out, 'cli-a01-invalid-format.stdout.txt'), invalidFmt.stdout ?? '');
  fs.writeFileSync(path.join(out, 'cli-a01-invalid-format.stderr.txt'), invalidFmt.stderr ?? '');
  assert.equal(invalidFmt.status, 2, 'Expected invalid --format to exit with code 2');

  const bogusFolder = path.join(out, 'not-a-joyproj-folder');
  fs.mkdirSync(bogusFolder, { recursive: true });
  const invalidFolder = runCli(
    'cli-a01-invalid-folder',
    ['project', 'status', 'missing-project-id', '--project-folder', bogusFolder],
    1,
    null,
  );
  assert.equal(invalidFolder.json?.error?.code, 'PROJECT_FOLDER_INVALID_INPUT');

  const nonexistentOpen = runCli(
    'cli-a01-nonexistent-open',
    ['project', 'open', 'nonexistent-project-id'],
    1,
    emptySqlite,
  );
  assert.equal(nonexistentOpen.json?.error?.code, 'PROJECT_HEAD_NOT_FOUND');

  report.checks.push({
    id: 'a01-1-empty-invalid-and-nonexistent-cli',
    ok: true,
    emptyListCount: emptyList.json.result.length,
    invalidFormatExit: invalidFmt.status,
    invalidFolderErrorCode: invalidFolder.json?.error?.code,
    nonexistentOpenErrorCode: nonexistentOpen.json?.error?.code,
  });

  // ---------------------------------------------------------------------------
  // Phase 1: Prepare real FFmpeg media on a subst volume
  // ---------------------------------------------------------------------------
  const clipA = path.join(backingSources, 'clip-a.mp4');
  const stillB = path.join(backingSources, 'still-b.png');
  const audioC = path.join(backingSources, 'audio-c.wav');

  assert.equal(
    runExe('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x360:rate=30:duration=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      clipA,
    ]).status,
    0,
  );
  assert.equal(
    runExe('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=0x22aa44:s=640x360:d=0.1',
      '-frames:v',
      '1',
      stillB,
    ]).status,
    0,
  );
  assert.equal(
    runExe('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=660:sample_rate=48000:duration=1.5',
      '-ac',
      '2',
      audioC,
    ]).status,
    0,
  );

  const sourceHashes = {
    'clip-a.mp4': hashFile(clipA),
    'still-b.png': hashFile(stillB),
    'audio-c.wav': hashFile(audioC),
  };
  report.sourceHashes = sourceHashes;

  driveLetter = findUnusedDriveLetter();
  const substRes = runExe('subst', [`${driveLetter}:`, backing]);
  assert.equal(substRes.status, 0, `subst failed: ${substRes.stderr}`);
  substActive = true;
  const driveRoot = `${driveLetter}:\\`;
  const driveClipA = `${driveRoot}sources\\clip-a.mp4`;
  const driveStillB = `${driveRoot}sources\\still-b.png`;
  const driveAudioC = `${driveRoot}sources\\audio-c.wav`;
  const driveLibDir = `${driveRoot}library`;
  assert(fs.existsSync(driveClipA) && fs.existsSync(driveStillB) && fs.existsSync(driveAudioC));

  // ---------------------------------------------------------------------------
  // Phase 2: Launch Electron -> verify separator token & F6 -> configure Library
  //          on subst volume -> create folder project -> import media -> add to
  //          timeline -> export editable package -> close app
  // ---------------------------------------------------------------------------
  await launchDesktop();
  await waitForLibrary();
  await createFolderProjectUi('Drive Disconnect Proof');

  const uiCheck = await page.evaluate(() => {
    const rootStyle = getComputedStyle(document.documentElement);
    const dvEl = document.querySelector('.dv-dockview, .workspace-dock');
    const sepVar = dvEl
      ? getComputedStyle(dvEl).getPropertyValue('--dv-separator-border').trim()
      : rootStyle.getPropertyValue('--dv-separator-border').trim();
    const bgApp = rootStyle.getPropertyValue('--joy-bg-app').trim();
    return { bgApp, sepVar };
  });
  assert.equal(uiCheck.bgApp, '#151619');
  assert.equal(uiCheck.sepVar, '#151619');
  await page.keyboard.press('F6');
  report.checks.push({ id: 'ui-regression-separator-and-f6', ok: true, ...uiCheck });

  await ensureMediaPanelVisible();
  await page.getByRole('button', { name: 'Asset Library Folder Settings' }).click();
  const libDialog = page.getByRole('dialog', { name: 'Asset Library Storage' });
  await libDialog.waitFor({ timeout: 20_000 });
  await libDialog.locator('.asset-library-storage-path-input').fill(driveLibDir);
  await libDialog.getByRole('button', { name: 'Apply Path', exact: true }).click();
  await libDialog.locator('.agent-settings-notice.is-success').waitFor({ timeout: 20_000 });
  await libDialog.getByRole('button', { name: 'Done', exact: true }).click();
  await libDialog.waitFor({ state: 'hidden', timeout: 10_000 });

  const [fileChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.locator('.timeline-empty-action').filter({ hasText: 'Import media' }).click(),
  ]);
  await fileChooser.setFiles([driveClipA, driveAudioC]);
  await page.waitForFunction(() => document.querySelectorAll('.timeline-clip').length >= 2, {
    timeout: 60_000,
  });
  await page.waitForTimeout(1500);

  const activeBeforeExport = await page.evaluate(() => ({
    projectId: JSON.parse(localStorage.getItem('joy-media.active-project.v1') ?? '{}').projectId,
  }));
  const projectId = activeBeforeExport.projectId;
  assert(
    typeof projectId === 'string' && projectId.length > 0,
    `Unexpected projectId: ${projectId}`,
  );

  // Test Desktop File -> Export Editable Project…
  const dlBeforePkg = new Set(fs.readdirSync(downloads));
  await page.locator('.app-menubar').getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: /Export Editable Project/ }).click();
  const desktopExportedPkg = await waitForDownload(dlBeforePkg, '.joyproject.json');
  const parsedPkg = JSON.parse(fs.readFileSync(desktopExportedPkg, 'utf8'));
  assert.equal(parsedPkg.format, 'joy-media-project');
  const embeddedShas = parsedPkg.media
    .filter((m) => m.status === 'embedded')
    .map((m) => m.asset?.sha256);
  assert(embeddedShas.includes(sourceHashes['clip-a.mp4']), 'Exported package missing clip-a SHA');
  assert(
    embeddedShas.includes(sourceHashes['audio-c.wav']),
    'Exported package missing audio-c SHA',
  );
  await page.screenshot({ path: path.join(out, '01-workspace-imported.png') });
  report.checks.push({
    id: 'desktop-export-editable-project',
    ok: true,
    packagePath: desktopExportedPkg,
    packageSha256: hashFile(desktopExportedPkg),
    embeddedAssetCount: embeddedShas.length,
  });

  await closeDesktop();

  // Verify closed .joyproj/assets/ holds byte-exact copies of originals
  const projectFolders = fs.readdirSync(projects).filter((n) => n.endsWith('.joyproj'));
  assert.equal(projectFolders.length, 1);
  const projectFolder = path.join(projects, projectFolders[0]);
  const assetsInvBeforeDisconnect = listFiles(path.join(projectFolder, 'assets'));
  const assetShaSet = new Set(assetsInvBeforeDisconnect.map((x) => x.sha256));
  assert(assetShaSet.has(sourceHashes['clip-a.mp4']));
  assert(assetShaSet.has(sourceHashes['audio-c.wav']));

  // ---------------------------------------------------------------------------
  // Phase 3: Remove subst drive + clear .joyproj/cache and browser caches
  //          -> verify cache absence -> reopen in Electron -> verify in-memory
  //          timeline UI regeneration, cache dir recreation, and offline A/V render
  // ---------------------------------------------------------------------------
  const folderCacheBeforeDelete = listFiles(path.join(projectFolder, 'cache'));
  const unmountRes = runExe('subst', [`${driveLetter}:`, '/D']);
  assert.equal(unmountRes.status, 0, `subst /D failed: ${unmountRes.stderr}`);
  substActive = false;
  assert(!fs.existsSync(driveRoot), `Drive ${driveRoot} should be disconnected`);

  for (const cacheRel of [
    path.join(projectFolder, 'cache'),
    path.join(profile, 'Cache'),
    path.join(profile, 'Code Cache'),
    path.join(profile, 'GPUCache'),
    path.join(profile, 'File System'),
  ]) {
    fs.rmSync(cacheRel, { recursive: true, force: true });
  }
  assert(!fs.existsSync(path.join(projectFolder, 'cache')), 'Expected .joyproj/cache deleted');

  await launchDesktop();
  await waitForWorkspace();
  await page
    .waitForFunction(
      () => document.querySelectorAll('.timeline-clip-filmstrip .has-frame').length > 0,
      { timeout: 5000 },
    )
    .catch(() => {});
  await page.waitForTimeout(1000);
  const missingDialogVisible = await page
    .getByRole('dialog', { name: /Missing/i })
    .isVisible()
    .catch(() => false);
  assert.equal(
    missingDialogVisible,
    false,
    'Unexpected missing-media dialog after drive disconnect',
  );
  const timelineDerivedUi = await page.evaluate(() => ({
    clipCount: document.querySelectorAll('.timeline-clip').length,
    filmstripFramesReady: document.querySelectorAll('.timeline-clip-filmstrip .has-frame').length,
    waveformStripsReady: document.querySelectorAll('.timeline-clip-waveform:not(.is-placeholder)')
      .length,
    waveformBarsCount: document.querySelectorAll('.timeline-clip-wave-bar').length,
  }));
  const derivedMediaSummary = `waveform regeneration observed (${timelineDerivedUi.waveformStripsReady} strip, ${timelineDerivedUi.waveformBarsCount} bars); ${
    timelineDerivedUi.filmstripFramesReady > 0
      ? `filmstrip regeneration observed (${timelineDerivedUi.filmstripFramesReady} frames)`
      : 'filmstrip readiness not established (0 decoded tiles observed)'
  }`;
  assert(
    timelineDerivedUi.clipCount >= 2 && timelineDerivedUi.waveformBarsCount > 0,
    `Expected timeline clips & regenerated waveform bars, got ${JSON.stringify(timelineDerivedUi)}`,
  );

  const dlBeforeMp4 = new Set(fs.readdirSync(downloads));
  await page.locator('.header-export-btn').click();
  let desktopMp4;
  const mp4Deadline = Date.now() + 90_000;
  const exportTrace = [];
  while (Date.now() < mp4Deadline) {
    desktopMp4 = pickNewDownload(dlBeforeMp4, '.mp4');
    if (desktopMp4) {
      await new Promise((r) => setTimeout(r, 400));
      break;
    }
    const uiSnapshot = await page.evaluate(() => ({
      btnLabel: document.querySelector('.header-export-btn')?.getAttribute('aria-label') ?? null,
      toasts: Array.from(
        document.querySelectorAll('.toast, [role="status"], [role="alert"], [role="dialog"]'),
      )
        .map((el) => el.textContent?.trim() ?? '')
        .filter(Boolean),
    }));
    if (
      uiSnapshot.btnLabel !== exportTrace.at(-1)?.btnLabel ||
      JSON.stringify(uiSnapshot.toasts) !== JSON.stringify(exportTrace.at(-1)?.toasts)
    ) {
      exportTrace.push({ t: Date.now(), ...uiSnapshot });
    }
    if (uiSnapshot.toasts.some((t) => /Export failed|cancelled/i.test(t))) {
      await page.screenshot({ path: path.join(out, '02-export-failure-state.png') });
      throw new Error(`Desktop Export MP4 failed: ${JSON.stringify(uiSnapshot)}`);
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  report.exportTrace = exportTrace;
  if (!desktopMp4) {
    await page.screenshot({ path: path.join(out, '02-export-timeout-state.png') });
    throw new Error(
      `Timed out waiting for Desktop *.mp4 export; trace=${JSON.stringify(exportTrace)}`,
    );
  }
  await page.screenshot({ path: path.join(out, '02-reopened-after-disconnect-and-export.png') });
  await closeDesktop();

  // Verify Desktop-exported MP4 & CLI-rendered MP4 via independent ffprobe + full RGB24/PCM decode
  function decodeRawAv(mediaFile) {
    const rgbRes = spawnSync(
      'ffmpeg',
      ['-v', 'error', '-i', mediaFile, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
      { maxBuffer: 512 * 1024 * 1024, windowsHide: true, timeout: 120_000 },
    );
    assert.equal(rgbRes.status, 0, `ffmpeg rgb24 decode failed for ${mediaFile}`);
    const pcmRes = spawnSync(
      'ffmpeg',
      ['-v', 'error', '-i', mediaFile, '-vn', '-f', 's16le', '-ac', '2', '-ar', '48000', '-'],
      { maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: 120_000 },
    );
    assert.equal(pcmRes.status, 0, `ffmpeg pcm decode failed for ${mediaFile}`);
    return { rgb: rgbRes.stdout, pcm: pcmRes.stdout };
  }

  function compareRgbBuffers(bufA, bufB) {
    assert.equal(bufA.length, bufB.length, 'Decoded RGB24 byte length mismatch');
    let sumAbs = 0;
    let sumSq = 0;
    let maxDiff = 0;
    for (let i = 0; i < bufA.length; i++) {
      const diff = Math.abs(bufA[i] - bufB[i]);
      sumAbs += diff;
      sumSq += diff * diff;
      if (diff > maxDiff) maxDiff = diff;
    }
    const mad = sumAbs / bufA.length;
    const rmse = Math.sqrt(sumSq / bufA.length);
    const psnrDb = rmse > 0 ? 20 * Math.log10(255 / rmse) : Infinity;
    return {
      comparedBytes: bufA.length,
      mad,
      rmse,
      psnrDb,
      maxDiff,
    };
  }

  const ffprobeDesktop = runExe('ffprobe', [
    '-v',
    'error',
    '-count_frames',
    '-show_entries',
    'format=duration,size:stream=index,codec_type,codec_name,width,height,r_frame_rate,avg_frame_rate,nb_frames,nb_read_frames,duration,sample_rate,channels',
    '-of',
    'json',
    desktopMp4,
  ]);
  assert.equal(ffprobeDesktop.status, 0, ffprobeDesktop.stderr);
  const probeData = JSON.parse(ffprobeDesktop.stdout);
  assert(Number(probeData.format.duration) > 1.0, 'Rendered MP4 duration too short');
  const desktopVideoStream = probeData.streams.find((s) => s.codec_type === 'video');
  const desktopAudioStream = probeData.streams.find((s) => s.codec_type === 'audio');
  assert(
    desktopVideoStream && desktopVideoStream.width === 1920 && desktopVideoStream.height === 1080,
  );
  assert(
    desktopAudioStream &&
      Number(desktopAudioStream.sample_rate) === 48000 &&
      desktopAudioStream.channels === 2,
  );
  const desktopFramePng = path.join(out, 'desktop-decoded-frame.png');
  assert.equal(
    runExe('ffmpeg', ['-y', '-i', desktopMp4, '-ss', '0.5', '-frames:v', '1', desktopFramePng])
      .status,
    0,
  );
  assert(fs.statSync(desktopFramePng).size > 1000);

  // CLI offline open + render on disconnected drive with a completely absent profile DB
  const absentProfile = path.join(out, 'absent-cli-profile.sqlite');
  const cliOpenOffline = runCli(
    'cli-open-offline',
    ['project', 'open', projectId, '--project-folder', projectFolder],
    0,
    absentProfile,
  );
  assert.equal(cliOpenOffline.exit, 0);
  assert(
    !fs.existsSync(absentProfile),
    'Explicit read-only CLI open must not provision absent SQLite profile',
  );
  const cliShowOffline = runCli(
    'cli-show-offline',
    ['project', 'show', projectId, '--project-folder', projectFolder],
    0,
    absentProfile,
  );
  assert.equal(cliShowOffline.exit, 0);
  const showMeta = cliShowOffline.json?.result;
  const offlineClipCount = Array.isArray(showMeta?.tracks)
    ? showMeta.tracks.reduce((sum, t) => sum + (t.clips?.length ?? 0), 0)
    : 0;
  assert.equal(showMeta?.title, 'Drive Disconnect Proof');
  assert.equal(showMeta?.width, 1920, 'Expected offline project width 1920');
  assert.equal(showMeta?.height, 1080, 'Expected offline project height 1080');
  assert.equal(showMeta?.frameRate, 30, 'Expected offline project frameRate 30');
  assert.equal(showMeta?.assetCount, 2, 'Expected offline assetCount 2');
  assert.equal(offlineClipCount, 2, 'Expected offline clipCount 2');
  const allOfflineClips = (showMeta?.tracks ?? []).flatMap((t) => t.clips ?? []);
  const occupiedStartUs = Math.min(...allOfflineClips.map((c) => Number(c.startUs ?? 0)));
  const occupiedEndUs = Math.max(
    ...allOfflineClips.map((c) =>
      Number(c.endUs ?? Number(c.startUs ?? 0) + Number(c.durationUs ?? 0)),
    ),
  );
  const occupiedSpanSec = (occupiedEndUs - occupiedStartUs) / 1_000_000;

  const cliMp4 = path.join(out, 'cli-offline-render.mp4');
  const cliRenderOffline = runCli(
    'cli-render-offline',
    [
      'render',
      'encode',
      '--project',
      projectId,
      '--project-folder',
      projectFolder,
      '--preset',
      'mp4',
      '--output',
      cliMp4,
    ],
    0,
    absentProfile,
  );
  assert.equal(cliRenderOffline.exit, 0);
  assert(fs.existsSync(cliMp4) && fs.statSync(cliMp4).size > 1000);
  const ffprobeCli = runExe('ffprobe', [
    '-v',
    'error',
    '-count_frames',
    '-show_entries',
    'format=duration,size:stream=index,codec_type,codec_name,width,height,r_frame_rate,avg_frame_rate,nb_frames,nb_read_frames,duration,sample_rate,channels',
    '-of',
    'json',
    cliMp4,
  ]);
  assert.equal(ffprobeCli.status, 0, ffprobeCli.stderr);
  const cliProbeData = JSON.parse(ffprobeCli.stdout);
  const cliVideoStream = cliProbeData.streams.find((s) => s.codec_type === 'video');
  const cliAudioStream = cliProbeData.streams.find((s) => s.codec_type === 'audio');
  assert(cliVideoStream && cliVideoStream.width === 1920 && cliVideoStream.height === 1080);
  assert(
    cliAudioStream && Number(cliAudioStream.sample_rate) === 48000 && cliAudioStream.channels === 2,
  );
  assert(Number(cliProbeData.format.duration) > 1.0, 'CLI rendered MP4 duration too short');

  // Independent full-stream decoded RGB24 + PCM comparison across Desktop, CLI, and upscaled source
  const assetsInvAfterDisconnect = listFiles(path.join(projectFolder, 'assets'));
  assert.deepEqual(
    assetsInvAfterDisconnect,
    assetsInvBeforeDisconnect,
    'Project-owned originals in assets/ must remain byte-identical after disconnect/reopen/render',
  );
  const ownedSourceVideoPath = path.join(
    projectFolder,
    'assets',
    `${sourceHashes['clip-a.mp4']}.bin`,
  );
  const ownedSourceScaledRgbRes = spawnSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      ownedSourceVideoPath,
      '-vf',
      'scale=1920:1080:flags=bilinear',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      '-',
    ],
    { maxBuffer: 512 * 1024 * 1024, windowsHide: true, timeout: 120_000 },
  );
  assert.equal(ownedSourceScaledRgbRes.status, 0, 'ffmpeg scaled source decode failed');

  const decodedDesktop = decodeRawAv(desktopMp4);
  const decodedCli = decodeRawAv(cliMp4);
  const expectedVideoBytes = 60 * 1920 * 1080 * 3;
  assert.equal(
    decodedDesktop.rgb.length,
    expectedVideoBytes,
    'Expected 60 1080p RGB frames from Desktop',
  );
  assert.equal(decodedCli.rgb.length, expectedVideoBytes, 'Expected 60 1080p RGB frames from CLI');

  const frameBytes = 1920 * 1080 * 3;
  let desktopMotionF0ToF30 = 0;
  let cliMotionF0ToF30 = 0;
  for (let i = 0; i < frameBytes; i++) {
    desktopMotionF0ToF30 += Math.abs(
      decodedDesktop.rgb[i] - decodedDesktop.rgb[30 * frameBytes + i],
    );
    cliMotionF0ToF30 += Math.abs(decodedCli.rgb[i] - decodedCli.rgb[30 * frameBytes + i]);
  }
  desktopMotionF0ToF30 /= frameBytes;
  cliMotionF0ToF30 /= frameBytes;
  assert(
    desktopMotionF0ToF30 > 1.0 && cliMotionF0ToF30 > 1.0,
    'Decoded video must exhibit non-static motion',
  );

  const desktopVsCliVideo = compareRgbBuffers(decodedDesktop.rgb, decodedCli.rgb);
  const desktopVsScaledSrcVideo = compareRgbBuffers(
    decodedDesktop.rgb,
    ownedSourceScaledRgbRes.stdout,
  );
  const cliVsScaledSrcVideo = compareRgbBuffers(decodedCli.rgb, ownedSourceScaledRgbRes.stdout);
  assert(
    desktopVsCliVideo.mad <= 2.0 && desktopVsCliVideo.psnrDb >= 35.0,
    `Desktop vs CLI decoded RGB exceeded tolerance: ${JSON.stringify(desktopVsCliVideo)}`,
  );
  assert(
    desktopVsScaledSrcVideo.mad <= 20.0 && cliVsScaledSrcVideo.mad <= 20.0,
    `Decoded outputs diverged from upscaled owned source clip-a.mp4`,
  );

  assert.equal(
    decodedDesktop.pcm.length,
    decodedCli.pcm.length,
    'Decoded stereo PCM byte length mismatch',
  );
  const pcmSamples = decodedDesktop.pcm.length / 2;
  const activeBoundarySamples = 48000 * 1.5 * 2;
  let sumD = 0;
  let sumC = 0;
  let sumD2 = 0;
  let sumC2 = 0;
  let sumDC = 0;
  let sumAbsPcm = 0;
  let maxAbsPcm = 0;
  let activeSqD = 0;
  let activeSqC = 0;
  let tailSqD = 0;
  let tailSqC = 0;
  for (let i = 0; i < pcmSamples; i++) {
    const a = decodedDesktop.pcm.readInt16LE(i * 2);
    const b = decodedCli.pcm.readInt16LE(i * 2);
    sumD += a;
    sumC += b;
    sumD2 += a * a;
    sumC2 += b * b;
    sumDC += a * b;
    const ad = Math.abs(a - b);
    sumAbsPcm += ad;
    if (ad > maxAbsPcm) maxAbsPcm = ad;
    if (i < activeBoundarySamples) {
      activeSqD += a * a;
      activeSqC += b * b;
    } else {
      tailSqD += a * a;
      tailSqC += b * b;
    }
  }
  const meanD = sumD / pcmSamples;
  const meanC = sumC / pcmSamples;
  const pcmCorr =
    (sumDC - pcmSamples * meanD * meanC) /
    Math.sqrt((sumD2 - pcmSamples * meanD * meanD) * (sumC2 - pcmSamples * meanC * meanC));
  const decodedAvComparison = {
    timelineCanvasDurationSec: Number(showMeta.durationUs ?? 0) / 1_000_000,
    occupiedClipRangeUs: [occupiedStartUs, occupiedEndUs],
    occupiedClipRangeSec: occupiedSpanSec,
    boundedRangeInterpretation:
      'Project metadata durationUs (60.0s default canvas) exceeds occupied clip span [0, 2.0s) (clip-a.mp4 0..2.0s + audio-c.wav 0..1.5s); both Desktop and CLI export the active [0, 2.0s) range only, not the 58s empty canvas tail.',
    videoTolerances: { maxMad: 2.0, minPsnrDb: 35.0, maxSourceScaledMad: 20.0, minMotionMad: 1.0 },
    audioTolerances: { minPearsonCorrelation: 0.999, maxMeanAbsInt16Diff: 25.0, minRmsInt16: 500 },
    video: {
      desktopFrames: Number(desktopVideoStream.nb_read_frames),
      cliFrames: Number(cliVideoStream.nb_read_frames),
      desktopRgbSha256: createHash('sha256').update(decodedDesktop.rgb).digest('hex'),
      cliRgbSha256: createHash('sha256').update(decodedCli.rgb).digest('hex'),
      desktopMotionF0ToF30Mad: desktopMotionF0ToF30,
      cliMotionF0ToF30Mad: cliMotionF0ToF30,
      desktopVsCli: desktopVsCliVideo,
      desktopVsUpscaledOwnedSource: desktopVsScaledSrcVideo,
      cliVsUpscaledOwnedSource: cliVsScaledSrcVideo,
    },
    audio: {
      stereoSampleFrames: pcmSamples / 2,
      desktopPcmSha256: createHash('sha256').update(decodedDesktop.pcm).digest('hex'),
      cliPcmSha256: createHash('sha256').update(decodedCli.pcm).digest('hex'),
      desktopRms: Math.sqrt(sumD2 / pcmSamples),
      cliRms: Math.sqrt(sumC2 / pcmSamples),
      desktopActive0To1500msRms: Math.sqrt(activeSqD / activeBoundarySamples),
      desktopTail1500To2005msRms: Math.sqrt(tailSqD / (pcmSamples - activeBoundarySamples)),
      cliActive0To1500msRms: Math.sqrt(activeSqC / activeBoundarySamples),
      cliTail1500To2005msRms: Math.sqrt(tailSqC / (pcmSamples - activeBoundarySamples)),
      pcmMeanAbsDiffInt16: sumAbsPcm / pcmSamples,
      pcmMaxAbsDiffInt16: maxAbsPcm,
      pearsonCorrelation: pcmCorr,
    },
  };
  assert(
    pcmCorr >= 0.999 && decodedAvComparison.audio.pcmMeanAbsDiffInt16 <= 25.0,
    `Decoded audio diverged beyond tolerance: ${JSON.stringify(decodedAvComparison.audio)}`,
  );
  assert(
    decodedAvComparison.audio.desktopActive0To1500msRms >
      decodedAvComparison.audio.desktopTail1500To2005msRms &&
      decodedAvComparison.audio.cliActive0To1500msRms >
        decodedAvComparison.audio.cliTail1500To2005msRms,
    'Expected active 0..1.5s dual-track audio mix RMS to exceed 1.5..2.0s single-track tail RMS',
  );
  saveJson('decoded-av-comparison', decodedAvComparison);

  const folderCacheAfterReopenExists = fs.existsSync(path.join(projectFolder, 'cache'));
  const folderCacheAfterReopen = listFiles(path.join(projectFolder, 'cache'));

  report.checks.push({
    id: 'subst-disconnect-cache-clear-and-offline-render',
    ok: true,
    disconnectedDriveNamespace: driveRoot,
    physicalUnplugSimulatedBySubst: true,
    onDiskProxyPipelineExists: false,
    onDiskCacheBeforeDelete: folderCacheBeforeDelete,
    onDiskCacheRecreatedEmptyDir: folderCacheAfterReopenExists,
    onDiskCacheAfterReopen: folderCacheAfterReopen,
    derivedMediaSummary,
    filmstripReadinessEstablished: timelineDerivedUi.filmstripFramesReady > 0,
    timelineDerivedUiAfterFreshOpen: timelineDerivedUi,
    offlineProjectMetadata: {
      projectId: cliOpenOffline.json.result.projectId,
      revision: cliOpenOffline.json.result.revision,
      title: showMeta.title,
      assetCount: showMeta.assetCount,
      clipCount: offlineClipCount,
      width: showMeta.width,
      height: showMeta.height,
      frameRate: showMeta.frameRate,
      durationUs: showMeta.durationUs,
      occupiedClipRangeUs: [occupiedStartUs, occupiedEndUs],
    },
    ownedAssetsByteIdentical: true,
    ownedAssetsInventory: assetsInvAfterDisconnect,
    desktopMp4,
    desktopMp4Sha256: hashFile(desktopMp4),
    desktopProbe: probeData,
    cliMp4,
    cliMp4Sha256: hashFile(cliMp4),
    cliProbe: cliProbeData,
    decodedAvComparison,
    projectId,
    projectFolder,
  });

  // ---------------------------------------------------------------------------
  // Phase 4: Duplicate-ID copy conflict (JOY-16) + CLI/Desktop Trash/Restore parity
  // ---------------------------------------------------------------------------
  const copyRootParent = path.join(out, 'copied-same-id');
  fs.mkdirSync(copyRootParent, { recursive: true });
  const copiedFolder = path.join(copyRootParent, path.basename(projectFolder));
  fs.cpSync(projectFolder, copiedFolder, { recursive: true });

  const catalog = new persistence.SqliteProjectFolderCatalog(dbPath);
  let duplicateConflictResult;
  try {
    const openedCopy = await persistence.openProjectFolder(copiedFolder, projectId, 'read-only');
    assert(openedCopy.ok, 'Expected copied folder to open read-only');
    const copyBinding = persistence.captureProjectFolderBinding(openedCopy.value);
    await openedCopy.value.close();
    assert(copyBinding.ok);
    duplicateConflictResult = catalog.register({
      projectId,
      root: copiedFolder,
      binding: copyBinding.value,
    });
    assert.deepEqual(duplicateConflictResult, { kind: 'conflict' });
    assert.equal(
      path.resolve(catalog.get(projectId).root).toLowerCase(),
      path.resolve(projectFolder).toLowerCase(),
    );
  } finally {
    catalog.close();
  }

  const wrongIdTrash = runCli(
    'cli-trash-wrong-id',
    [
      'project',
      'trash',
      'foreign-project-id',
      '--project-folder',
      copiedFolder,
      '--expected-revision',
      'r1',
      '--expected-generation',
      '0',
      '--idempotency-key',
      'wrong-id-k',
      '--apply',
    ],
    1,
  );
  assert.equal(wrongIdTrash.json.error.code, 'PROJECT_FOLDER_WRONG_PROJECT');

  const statusBefore = runCli('cli-status-before', ['project', 'status', projectId]);
  assert.equal(statusBefore.json.result.status, 'found');
  assert.equal(statusBefore.json.result.capabilities.nativeTrashRestore, 'supported');
  assert.equal(statusBefore.json.result.capabilities.nativePermanentPurge, 'unsupported');
  const rev0 = statusBefore.json.result.revision;

  // V12-05 ordinary two-process writer lock contention: hold folder write lease cleanly,
  // verify second CLI writer receives typed PROJECT_FOLDER_BUSY refusal without corruption,
  // then close holder and confirm retry succeeds.
  const writeHolder = await persistence.openProjectFolder(projectFolder, projectId, 'write');
  assert(writeHolder.ok, 'Expected write holder to acquire project folder lease');
  let lockContentionErrorCode;
  try {
    const busyTrash = runCli(
      'cli-trash-folder-busy',
      [
        'project',
        'trash',
        projectId,
        '--expected-revision',
        rev0,
        '--expected-generation',
        '0',
        '--idempotency-key',
        'final-qual-trash-1',
        '--apply',
      ],
      1,
    );
    lockContentionErrorCode = busyTrash.json?.error?.code;
    assert.equal(lockContentionErrorCode, 'PROJECT_FOLDER_BUSY');
  } finally {
    await writeHolder.value.close();
  }

  const cliTrash = runCli('cli-trash-folder', [
    'project',
    'trash',
    projectId,
    '--expected-revision',
    rev0,
    '--expected-generation',
    '0',
    '--idempotency-key',
    'final-qual-trash-1',
    '--apply',
  ]);
  assert.equal(cliTrash.json.result.kind, 'project-trashed');

  // Verify Desktop Projects Library sees CLI trash and restores cleanly
  await launchDesktop();
  await Promise.race([
    page.getByRole('heading', { name: 'Projects', exact: true }).waitFor({ timeout: 60_000 }),
    page
      .locator('.app-menubar')
      .getByRole('button', { name: 'File', exact: true })
      .waitFor({ timeout: 60_000 }),
  ]);
  if (
    await page
      .locator('.app-menubar')
      .getByRole('button', { name: 'File', exact: true })
      .isVisible()
      .catch(() => false)
  ) {
    await page.locator('.app-menubar').getByRole('button', { name: 'File', exact: true }).click();
    await page.getByRole('menuitem', { name: /Projects Library/ }).click();
    await waitForLibrary();
  }
  await page.locator('button[aria-label^="Trash ("]').click();
  await page.getByRole('heading', { name: 'Trash', exact: true }).waitFor({ timeout: 20_000 });
  const actionsBtn = page.locator(
    'button[aria-label="Project actions for Drive Disconnect Proof"]',
  );
  await actionsBtn.waitFor({ timeout: 20_000 });
  await page.screenshot({ path: path.join(out, '03-desktop-library-sees-cli-trash.png') });
  await actionsBtn.click();
  await page.getByRole('menuitem', { name: 'Restore', exact: true }).click();
  await page.waitForTimeout(1000);
  await page.locator('button[aria-label^="Projects ("]').click();
  await waitForLibrary();
  await page
    .locator('.project-library-card')
    .filter({ hasText: 'Drive Disconnect Proof' })
    .waitFor({ timeout: 20_000 });
  await closeDesktop();

  const statusRestored = runCli('cli-status-restored', ['project', 'status', projectId]);
  assert.equal(statusRestored.json.result.status, 'found');
  assert.equal(statusRestored.json.result.generation, 2);

  report.checks.push({
    id: 'joy16-duplicate-copy-conflict-and-cli-desktop-trash-restore',
    ok: true,
    duplicateConflictResult,
    lockContentionErrorCode,
    generationAfterCliTrashAndDesktopRestore: statusRestored.json.result.generation,
  });

  // ---------------------------------------------------------------------------
  // Phase 5: Desktop export -> CLI package inspect/unpack + Legacy JOY Studio
  //          import + Corrupt package refusal + Asset Library missing/recover
  // ---------------------------------------------------------------------------
  const pkgInspect = runCli('cli-pkg-inspect', [
    'project',
    'package',
    'inspect',
    desktopExportedPkg,
  ]);
  assert.equal(pkgInspect.exit, 0);
  const unpackRoot = path.join(out, 'unpacked-from-desktop');
  fs.mkdirSync(unpackRoot, { recursive: true });
  const desktopPkgSha = hashFile(desktopExportedPkg);
  const mismatchRoot = path.join(out, 'unpack-digest-mismatch');
  fs.mkdirSync(mismatchRoot, { recursive: true });
  const cliUnpackMismatch = runCli(
    'cli-pkg-unpack-digest-mismatch',
    [
      'project',
      'package',
      'unpack',
      desktopExportedPkg,
      '--project',
      'desktop-export-digest-mismatch',
      '--projects-root',
      mismatchRoot,
      '--idempotency-key',
      'unpack-desktop-mismatch-1',
      '--expected-package-digest',
      '0'.repeat(64),
      '--apply',
    ],
    1,
  );
  assert.equal(cliUnpackMismatch.json?.ok, false);
  assert.equal(
    cliUnpackMismatch.json?.error?.code,
    'PROJECT_PACKAGE_DIGEST_MISMATCH',
    'Expected exact PROJECT_PACKAGE_DIGEST_MISMATCH refusal code',
  );
  assert.deepEqual(
    fs.readdirSync(mismatchRoot),
    [],
    'Digest-mismatched package unpack must leave destination root empty',
  );
  const cliUnpack = runCli('cli-pkg-unpack', [
    'project',
    'package',
    'unpack',
    desktopExportedPkg,
    '--project',
    'desktop-export-unpacked-copy',
    '--projects-root',
    unpackRoot,
    '--idempotency-key',
    'unpack-desktop-export-1',
    '--expected-package-digest',
    desktopPkgSha,
    '--apply',
  ]);
  assert.equal(cliUnpack.exit, 0);
  const unpackedFolder = path.join(
    unpackRoot,
    fs.readdirSync(unpackRoot).find((n) => n.endsWith('.joyproj')),
  );
  const unpackedShaSet = new Set(
    listFiles(path.join(unpackedFolder, 'assets')).map((x) => x.sha256),
  );
  assert(unpackedShaSet.has(sourceHashes['clip-a.mp4']));
  assert(unpackedShaSet.has(sourceHashes['audio-c.wav']));

  // Legacy JOY Studio label package & truncated corrupt package in Desktop
  const legacyPkgPath = path.join(out, 'legacy-joy-studio.joyproject.json');
  const legacyPkg = { ...parsedPkg, app: 'JOY Studio', title: 'Legacy JOY Studio Import' };
  fs.writeFileSync(legacyPkgPath, JSON.stringify(legacyPkg, null, 2));

  const corruptPkgPath = path.join(out, 'corrupt-truncated.joyproject.json');
  fs.writeFileSync(corruptPkgPath, JSON.stringify(parsedPkg).slice(0, 180));

  await launchDesktop();
  await waitForLibrary();
  await page.locator('.project-library-card').filter({ hasText: 'Drive Disconnect Proof' }).click();
  await waitForWorkspace();
  const countBeforeNeg = await page.evaluate(
    () =>
      Object.keys(
        JSON.parse(localStorage.getItem('joy-media.project-catalog.v1') ?? '{}').projects ?? {},
      ).length,
  );

  // Attempt corrupt package import -> refused cleanly
  await app.evaluate(({ dialog }, f) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f] });
  }, corruptPkgPath);
  await page.locator('.app-menubar').getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: /Import Editable Project/ }).click();
  await page.waitForTimeout(1200);
  const countAfterCorrupt = await page.evaluate(
    () =>
      Object.keys(
        JSON.parse(localStorage.getItem('joy-media.project-catalog.v1') ?? '{}').projects ?? {},
      ).length,
  );
  assert.equal(countAfterCorrupt, countBeforeNeg, 'Corrupt package polluted project catalog');

  // Import legacy 'JOY Studio' package -> succeeds cleanly
  await app.evaluate(({ dialog }, f) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f] });
  }, legacyPkgPath);
  await page.locator('.app-menubar').getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: /Import Editable Project/ }).click();
  const importDialog = page.getByRole('dialog', { name: 'Import project package', exact: true });
  await importDialog.waitFor({ timeout: 30_000 });
  await importDialog.getByRole('button', { name: 'Import verified package', exact: true }).click();
  await page.waitForFunction(
    (expectedCount) =>
      Object.keys(
        JSON.parse(localStorage.getItem('joy-media.project-catalog.v1') ?? '{}').projects ?? {},
      ).length > expectedCount,
    countBeforeNeg,
    { timeout: 45_000 },
  );
  await waitForWorkspace();
  await page.screenshot({ path: path.join(out, '04-legacy-joy-studio-imported.png') });

  // Asset Library vanished drive + recovery to valid fallbackLibrary
  await ensureMediaPanelVisible();
  await page.getByRole('button', { name: 'Asset Library Folder Settings' }).click();
  const settings2 = page.getByRole('dialog', { name: 'Asset Library Storage' });
  await settings2.waitFor({ timeout: 20_000 });
  // Previous X:\library is now unmounted -> wait for loadSettings to populate path & show Incomplete cleanly
  await page.waitForFunction(
    (expectedMissingDir) => {
      const el = document.querySelector('.asset-library-storage-path-input');
      return (
        el instanceof HTMLInputElement &&
        el.value.toLowerCase() === expectedMissingDir.toLowerCase()
      );
    },
    driveLibDir,
    { timeout: 20_000 },
  );
  await settings2.locator('.asset-library-storage-chip.is-incomplete').waitFor({ timeout: 15_000 });
  await settings2.locator('.asset-library-storage-path-input').fill(fallbackLibrary);
  await settings2.getByRole('button', { name: 'Apply Path', exact: true }).click();
  await settings2.locator('.agent-settings-notice.is-success').waitFor({ timeout: 20_000 });
  await settings2.getByRole('button', { name: 'Done', exact: true }).click();

  await closeDesktop();

  // A01.1 new-process list verification & A03.1 CLI assets check on recovered library
  const finalProjectList = runCli('cli-a01-final-list', ['project', 'list'], 0);
  const listedMain = (finalProjectList.json?.result ?? []).find((entry) => entry.id === projectId);
  assert(listedMain, 'Expected main folder project in new-process CLI project list');
  assert.equal(listedMain.revision, statusRestored.json.result.revision);

  const assetsListFallback = runCli(
    'cli-a03-assets-list',
    ['assets', 'list', '--library', fallbackLibrary],
    0,
    null,
  );
  assert(
    Array.isArray(assetsListFallback.json?.result),
    `Expected JSON array result from assets list, got ${JSON.stringify(assetsListFallback.json)}`,
  );

  const assetsUnknownId = runCli(
    'cli-a03-assets-unknown',
    ['assets', 'show', 'unknown-asset-id-check', '--library', fallbackLibrary],
    1,
    null,
  );
  const unknownAssetCode = assetsUnknownId.json?.error?.code ?? assetsUnknownId.json?.code;
  assert.equal(unknownAssetCode, 'COMMAND_FAILED');

  assert.deepEqual(report.errors, [], `Renderer pageerrors occurred: ${report.errors.join('; ')}`);
  report.checks.push({
    id: 'desktop-export-to-cli-unpack-and-legacy-corrupt-library-recovery',
    ok: true,
    unpackedFolder,
    digestMismatchErrorCode: cliUnpackMismatch.json?.error?.code ?? null,
    countBeforeNeg,
    countAfterCorrupt,
    finalListedRevision: listedMain.revision,
    assetsUnknownIdErrorCode: unknownAssetCode,
  });
  report.ok = true;
} finally {
  await closeDesktop().catch(() => {});
  if (substActive && driveLetter) {
    runExe('subst', [`${driveLetter}:`, '/D']);
  }
  saveJson('report', report);
}
