import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  LINUX_DESKTOP_ENTRY_PATH,
  LINUX_DESKTOP_ID,
  LINUX_ICON_PATH,
  formatLinuxDesktopEntry,
  linuxDesktopLauncher,
  validatePngBytes,
} from './host-inventory.mjs';
import {
  LINUX_DEB_DEPENDENCIES,
  buildAppRunScript,
  buildDebBinWrapper,
  buildDebianControl,
  buildDesktopEntry,
  buildLinuxArtifacts,
  resolveAppImageArch,
  resolveDebianArch,
} from './package-linux-artifacts.mjs';
import { resolveReleasePlatform } from './package-release.mjs';

const desktopRoot = resolve(import.meta.dirname, '..');

test('desktop build includes a crisp valid PNG icon (>=256x256)', async () => {
  const pngPath = join(desktopRoot, 'build', 'joy-media.png');
  const bytes = await readFile(pngPath);
  const { width, height } = validatePngBytes(bytes);
  assert.ok(width >= 256, `expected width >= 256, got ${width}`);
  assert.ok(height >= 256, `expected height >= 256, got ${height}`);
  assert.equal(width, height);
});

test('validatePngBytes rejects non-PNG buffers', () => {
  assert.throws(() => validatePngBytes(Buffer.from('not a png')), /valid PNG/i);
  assert.throws(() => validatePngBytes(Buffer.alloc(10)), /valid PNG/i);
});

test('formatLinuxDesktopEntry / buildDesktopEntry emits valid freedesktop entry and rejects newlines', () => {
  assert.equal(LINUX_DESKTOP_ID, 'ir.joyteam.joy-media');
  assert.equal(LINUX_DESKTOP_ENTRY_PATH, 'share/applications/ir.joyteam.joy-media.desktop');
  assert.equal(LINUX_ICON_PATH, 'share/icons/hicolor/256x256/apps/joy-media.png');

  const entry = buildDesktopEntry({
    exec: '/usr/lib/joy-media/bin/joy-media-desktop %U',
    version: '1.2.3',
  });
  assert.match(entry, /^\[Desktop Entry\]\n/);
  assert.match(entry, /^Type=Application$/m);
  assert.match(entry, /^Version=1\.0$/m);
  assert.match(entry, /^Name=JOY Media$/m);
  assert.match(entry, /^Exec=\/usr\/lib\/joy-media\/bin\/joy-media-desktop %U$/m);
  assert.match(entry, /^Icon=joy-media$/m);
  assert.match(entry, /^Terminal=false$/m);
  assert.match(entry, /^Categories=AudioVideo;Video;AudioVideoEditing;$/m);
  assert.match(entry, /^StartupWMClass=joy-media$/m);
  assert.match(entry, /^MimeType=x-scheme-handler\/joy;$/m);
  assert.match(entry, /^X-JOY-AppVersion=1\.2\.3$/m);

  assert.throws(() => formatLinuxDesktopEntry({ name: 'JOY\nExec=evil' }), /Invalid \.desktop/);
});

test('linuxDesktopLauncher clears ELECTRON_RUN_AS_NODE and quotes paths', () => {
  const launcher = linuxDesktopLauncher();
  assert.match(launcher, /^#!\/bin\/sh\n/);
  assert.match(launcher, /export CHROME_DESKTOP="ir\.joyteam\.joy-media\.desktop"/);
  assert.match(launcher, /unset ELECTRON_RUN_AS_NODE/);
  assert.match(launcher, /exec "\$basedir\/\.\.\/joy-render-host" "\$@"/);
});

test('buildDebianControl declares all required Electron/media runtime dependencies', () => {
  const control = buildDebianControl({ version: '1.2.3', arch: resolveDebianArch('x64') });
  assert.match(control, /^Package: joy-media$/m);
  assert.match(control, /^Version: 1\.2\.3$/m);
  assert.match(control, /^Architecture: amd64$/m);
  assert.match(control, /^Maintainer: /m);
  assert.match(control, /^Description: /m);

  const requiredTokens = [
    'libgtk-3-0',
    'libnss3',
    'libnspr4',
    'libatk1.0-0',
    'libatk-bridge2.0-0',
    'libatspi2.0-0',
    'libcups2',
    'libdrm2',
    'libgbm1',
    'libx11-6',
    'libxcb1',
    'libasound2',
    'libsecret-1-0',
    'ffmpeg',
  ];
  for (const token of requiredTokens) {
    assert.ok(
      LINUX_DEB_DEPENDENCIES.some((dep) => dep.includes(token)),
      `missing Debian dependency token: ${token}`,
    );
    assert.ok(control.includes(token), `missing token in generated control: ${token}`);
  }

  assert.throws(() => buildDebianControl({ version: 'invalid version' }), /Invalid Debian/);
  assert.throws(
    () => buildDebianControl({ packageName: 'Bad_Name', version: '1.0.0' }),
    /Invalid Debian/,
  );
});

test('AppImage and Debian helpers map architectures and generate safe launchers', () => {
  assert.equal(resolveDebianArch('x64'), 'amd64');
  assert.equal(resolveDebianArch('arm64'), 'arm64');
  assert.throws(() => resolveDebianArch('ppc64'), /Unsupported/);

  assert.equal(resolveAppImageArch('x64'), 'x86_64');
  assert.equal(resolveAppImageArch('arm64'), 'aarch64');
  assert.throws(() => resolveAppImageArch('ppc64'), /Unsupported/);

  const appRun = buildAppRunScript();
  assert.match(appRun, /unset ELECTRON_RUN_AS_NODE/);
  assert.match(appRun, /exec "\$APPDIR\/joy-render-host" "\$@"/);

  const wrapper = buildDebBinWrapper('joy-media');
  assert.match(wrapper, /exec "\/usr\/lib\/joy-media\/bin\/joy-media" "\$@"/);
  assert.throws(() => buildDebBinWrapper('../evil'), /Invalid Debian wrapper/);
});

test('resolveReleasePlatform derives platform from os/arch without hardcoding windows-x64', () => {
  assert.equal(resolveReleasePlatform('win32', 'x64'), 'windows-x64');
  assert.equal(resolveReleasePlatform('win32', 'arm64'), 'windows-arm64');
  assert.equal(resolveReleasePlatform('linux', 'x64'), 'linux-x64');
  assert.equal(resolveReleasePlatform('linux', 'arm64'), 'linux-arm64');
  assert.equal(resolveReleasePlatform('darwin', 'arm64'), 'darwin-arm64');
});

test('buildLinuxArtifacts invokes available packagers with explicit argv and skips missing optional tools', async () => {
  const root = await mkdtemp(join(tmpdir(), 'joy-linux-artifacts-test-'));
  try {
    const stagedDir = join(root, 'joy-media-linux-x64');
    const outputDir = join(root, 'out');
    await mkdir(join(stagedDir, 'resources', 'app'), { recursive: true });
    await mkdir(join(stagedDir, 'share', 'icons', 'hicolor', '256x256', 'apps'), {
      recursive: true,
    });
    await writeFile(join(stagedDir, 'joy-render-host'), 'elf-stub');
    await writeFile(
      join(stagedDir, 'resources', 'app', 'package.json'),
      JSON.stringify({ name: '@joy-media/desktop', version: '1.2.3' }),
    );
    const pngBytes = await readFile(join(desktopRoot, 'build', 'joy-media.png'));
    await writeFile(
      join(stagedDir, 'share', 'icons', 'hicolor', '256x256', 'apps', 'joy-media.png'),
      pngBytes,
    );

    const calls = [];
    const summarySkipped = await buildLinuxArtifacts({
      stagedDir,
      outputDir,
      arch: 'x64',
      findTool: (name) => (name === 'tar' ? '/usr/bin/tar' : null),
      runTool: (cmd, args) => {
        calls.push({ cmd, args });
        const target = args[args.indexOf('-czf') + 1];
        writeFileSync(target, 'fake-tar-gz');
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, '/usr/bin/tar');
    assert.deepEqual(calls[0].args.slice(0, 3), ['-C', root, '-czf']);
    assert.equal(summarySkipped.built.length, 1);
    assert.equal(summarySkipped.built[0].format, 'tar.gz');
    assert.match(await readFile(summarySkipped.built[0].sidecarPath, 'utf8'), /^[a-f0-9]{64} {2}/);
    assert.deepEqual(
      summarySkipped.skipped.map((item) => item.format),
      ['deb', 'appimage'],
    );

    const capturedDeb = {};
    const capturedAppImage = {};
    const summaryAll = await buildLinuxArtifacts({
      stagedDir,
      outputDir: join(root, 'out-all'),
      arch: 'x64',
      findTool: (name) => `/usr/bin/${name}`,
      runTool: (cmd, args, options) => {
        if (cmd === '/usr/bin/tar') {
          writeFileSync(args[3], 'fake-tar');
        } else if (cmd === '/usr/bin/dpkg-deb') {
          const debRoot = args[2];
          capturedDeb.control = readFileSync(join(debRoot, 'DEBIAN', 'control'), 'utf8');
          capturedDeb.desktop = readFileSync(
            join(debRoot, 'usr', 'share', 'applications', `${LINUX_DESKTOP_ID}.desktop`),
            'utf8',
          );
          capturedDeb.iconLen = readFileSync(
            join(debRoot, 'usr', 'share', 'icons', 'hicolor', '256x256', 'apps', 'joy-media.png'),
          ).length;
          capturedDeb.wrapper = readFileSync(
            join(debRoot, 'usr', 'bin', 'joy-media-desktop'),
            'utf8',
          );
          writeFileSync(args[3], 'fake-deb');
        } else if (cmd === '/usr/bin/appimagetool') {
          const appDir = args[0];
          capturedAppImage.arch = options?.env?.ARCH;
          capturedAppImage.appRun = readFileSync(join(appDir, 'AppRun'), 'utf8');
          capturedAppImage.desktop = readFileSync(
            join(appDir, `${LINUX_DESKTOP_ID}.desktop`),
            'utf8',
          );
          capturedAppImage.dirIconLen = readFileSync(join(appDir, '.DirIcon')).length;
          writeFileSync(args[1], 'fake-appimage');
        }
      },
    });
    assert.deepEqual(
      summaryAll.built.map((item) => item.format),
      ['tar.gz', 'deb', 'appimage'],
    );
    assert.equal(summaryAll.skipped.length, 0);
    assert.match(capturedDeb.control, /^Architecture: amd64$/m);
    assert.match(capturedDeb.desktop, /^Exec=\/usr\/lib\/joy-media\/bin\/joy-media-desktop %U$/m);
    assert.equal(capturedDeb.iconLen, pngBytes.length);
    assert.match(capturedDeb.wrapper, /\/usr\/lib\/joy-media\/bin\/joy-media-desktop/);
    assert.equal(capturedAppImage.arch, 'x86_64');
    assert.match(capturedAppImage.appRun, /unset ELECTRON_RUN_AS_NODE/);
    assert.match(capturedAppImage.desktop, /^Exec=AppRun %U$/m);
    assert.equal(capturedAppImage.dirIconLen, pngBytes.length);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
