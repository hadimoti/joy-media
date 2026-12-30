// Builds Linux distributable artifacts (.tar.gz, optional .deb, optional .AppImage)
// from a staged Linux x64/arm64 directory produced by package-linux.mjs.
// Pure helpers are exported so unit tests can verify metadata generation on any OS.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  LINUX_DESKTOP_ID,
  LINUX_ICON_PATH,
  formatLinuxDesktopEntry,
  validatePngBytes,
} from './host-inventory.mjs';

export const LINUX_DEB_DEPENDENCIES = Object.freeze([
  'libgtk-3-0t64 | libgtk-3-0',
  'libnss3',
  'libnspr4',
  'libatk1.0-0t64 | libatk1.0-0',
  'libatk-bridge2.0-0t64 | libatk-bridge2.0-0',
  'libatspi2.0-0t64 | libatspi2.0-0',
  'libcups2t64 | libcups2',
  'libdrm2',
  'libgbm1',
  'libx11-6',
  'libxcb1',
  'libxcomposite1',
  'libxdamage1',
  'libxext6',
  'libxfixes3',
  'libxkbcommon0',
  'libxrandr2',
  'libasound2t64 | libasound2',
  'libdbus-1-3',
  'libsecret-1-0',
  'ffmpeg',
]);

function assertSingleLineControlField(fieldName, value) {
  if (typeof value !== 'string' || value.length === 0 || /[\r\n\0]/.test(value)) {
    throw new Error(`Invalid Debian control field ${fieldName}`);
  }
  return value;
}

export function resolveDebianArch(nodeArch = process.arch) {
  if (nodeArch === 'x64') return 'amd64';
  if (nodeArch === 'arm64') return 'arm64';
  throw new Error(`Unsupported Linux Debian architecture: ${nodeArch}`);
}

export function resolveAppImageArch(nodeArch = process.arch) {
  if (nodeArch === 'x64') return 'x86_64';
  if (nodeArch === 'arm64') return 'aarch64';
  throw new Error(`Unsupported Linux AppImage architecture: ${nodeArch}`);
}

export function buildDesktopEntry(options = {}) {
  return formatLinuxDesktopEntry(options);
}

export function buildDebianControl({
  packageName = 'joy-media',
  version,
  arch = 'amd64',
  maintainer = 'JOY Team <maintainers@joyteam.ir>',
  homepage = 'https://joymedia.ir',
  section = 'video',
  priority = 'optional',
  depends = LINUX_DEB_DEPENDENCIES,
  recommends = ['xdg-utils'],
  description = 'JOY Media local-first bilingual video editor',
  longDescription = 'Timeline video editing, bilingual EN/FA captions, and deterministic 3D motion graphics with an offline-first local runtime.',
} = {}) {
  if (typeof packageName !== 'string' || !/^[a-z0-9][a-z0-9+.-]+$/.test(packageName)) {
    throw new Error(`Invalid Debian package name: ${String(packageName)}`);
  }
  if (typeof version !== 'string' || !/^[0-9][A-Za-z0-9.+:~-]*$/.test(version)) {
    throw new Error(`Invalid Debian package version: ${String(version)}`);
  }
  if (typeof arch !== 'string' || !/^[a-z0-9-]+$/.test(arch)) {
    throw new Error(`Invalid Debian architecture: ${String(arch)}`);
  }
  if (!Array.isArray(depends) || depends.length === 0) {
    throw new Error('Debian Depends list must be a non-empty array');
  }
  const safeMaintainer = assertSingleLineControlField('Maintainer', maintainer);
  const safeHomepage = assertSingleLineControlField('Homepage', homepage);
  const safeSection = assertSingleLineControlField('Section', section);
  const safePriority = assertSingleLineControlField('Priority', priority);
  const safeDescription = assertSingleLineControlField('Description', description);
  const safeDepends = depends.map((dep) => assertSingleLineControlField('Depends', dep));
  const safeRecommends = recommends.map((rec) => assertSingleLineControlField('Recommends', rec));
  const wrappedLongLines = longDescription
    .split(/\r?\n/)
    .map((line) => (line.trim().length === 0 ? ' .' : ` ${line.trim()}`));

  const lines = [
    `Package: ${packageName}`,
    `Version: ${version}`,
    `Section: ${safeSection}`,
    `Priority: ${safePriority}`,
    `Architecture: ${arch}`,
    `Maintainer: ${safeMaintainer}`,
    `Homepage: ${safeHomepage}`,
    `Depends: ${safeDepends.join(', ')}`,
  ];
  if (safeRecommends.length > 0) {
    lines.push(`Recommends: ${safeRecommends.join(', ')}`);
  }
  lines.push(`Description: ${safeDescription}`, ...wrappedLongLines);
  return `${lines.join('\n')}\n`;
}

export function buildAppRunScript() {
  return `#!/bin/sh\nset -eu\nAPPDIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)\nexport PATH="$APPDIR/bin:$PATH"\nexport CHROME_DESKTOP="${LINUX_DESKTOP_ID}.desktop"\nunset ELECTRON_RUN_AS_NODE\nexec "$APPDIR/joy-render-host" "$@"\n`;
}

export function buildDebBinWrapper(targetBinaryName) {
  if (!/^[a-z0-9-]+$/.test(targetBinaryName)) {
    throw new Error(`Invalid Debian wrapper target binary name: ${String(targetBinaryName)}`);
  }
  return `#!/bin/sh\nset -eu\nexec "/usr/lib/joy-media/bin/${targetBinaryName}" "$@"\n`;
}

export function findToolOnPath(command, pathEnv = process.env.PATH ?? '') {
  if (!command || /[\\/]/.test(command)) return null;
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, `${command}${ext}`);
      try {
        accessSync(candidate, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
        return candidate;
      } catch {
        // continue searching PATH
      }
    }
  }
  return null;
}

async function writeChecksumSidecar(filePath) {
  const bytes = await readFile(filePath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const sidecarPath = `${filePath}.sha256`;
  await writeFile(sidecarPath, `${sha256}  ${basename(filePath)}\n`, 'utf8');
  return { sha256, bytes: bytes.length, sidecarPath };
}

function defaultRunTool(command, args, options = {}) {
  execFileSync(command, args, { stdio: 'inherit', shell: false, ...options });
}

async function resolveStagedIconBytes(stagedDir) {
  const candidates = [
    join(stagedDir, ...LINUX_ICON_PATH.split('/')),
    join(stagedDir, 'resources', 'app', 'dist', 'assets', 'joy-media.png'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const bytes = await readFile(candidate);
      validatePngBytes(bytes);
      return bytes;
    }
  }
  throw new Error(`Staged Linux tree is missing PNG icon (checked ${candidates.join(', ')})`);
}

export async function buildLinuxArtifacts({
  stagedDir,
  outputDir,
  version,
  arch = process.arch,
  formats = ['tar.gz', 'deb', 'appimage'],
  findTool = findToolOnPath,
  runTool = defaultRunTool,
} = {}) {
  if (!stagedDir || !outputDir) {
    throw new Error('Both stagedDir and outputDir are required');
  }
  const absStaged = resolve(stagedDir);
  const absOutput = resolve(outputDir);
  if (!existsSync(join(absStaged, 'joy-render-host'))) {
    throw new Error(`Staged Linux directory is missing joy-render-host: ${absStaged}`);
  }
  const appManifestPath = join(absStaged, 'resources', 'app', 'package.json');
  if (!existsSync(appManifestPath)) {
    throw new Error(`Staged Linux directory is missing resources/app/package.json: ${absStaged}`);
  }
  const appManifest = JSON.parse(await readFile(appManifestPath, 'utf8'));
  const resolvedVersion = version ?? appManifest.version;
  if (typeof resolvedVersion !== 'string' || resolvedVersion.length === 0) {
    throw new Error('Unable to determine package version for Linux artifacts');
  }
  const iconBytes = await resolveStagedIconBytes(absStaged);
  await mkdir(absOutput, { recursive: true });

  const built = [];
  const skipped = [];
  const requested = new Set(formats.map((f) => f.trim().toLowerCase()));
  const workDir = await mkdtemp(join(tmpdir(), 'joy-linux-pkg-'));
  try {
    if (requested.has('tar.gz')) {
      const tarBin = findTool('tar');
      if (!tarBin) {
        skipped.push({ format: 'tar.gz', reason: 'tar not found on PATH' });
      } else {
        const artifactPath = join(absOutput, `joy-media-${resolvedVersion}-linux-${arch}.tar.gz`);
        runTool(tarBin, ['-C', dirname(absStaged), '-czf', artifactPath, basename(absStaged)]);
        const checksum = await writeChecksumSidecar(artifactPath);
        built.push({ format: 'tar.gz', path: artifactPath, ...checksum });
      }
    }

    if (requested.has('deb')) {
      const dpkgDebBin = findTool('dpkg-deb');
      if (!dpkgDebBin) {
        skipped.push({ format: 'deb', reason: 'dpkg-deb not found on PATH' });
      } else {
        const debArch = resolveDebianArch(arch);
        const debRoot = join(workDir, 'deb-root');
        const installDir = join(debRoot, 'usr', 'lib', 'joy-media');
        const usrBinDir = join(debRoot, 'usr', 'bin');
        const applicationsDir = join(debRoot, 'usr', 'share', 'applications');
        const iconDir = join(debRoot, 'usr', 'share', 'icons', 'hicolor', '256x256', 'apps');
        const controlDir = join(debRoot, 'DEBIAN');

        await Promise.all([
          mkdir(installDir, { recursive: true }),
          mkdir(usrBinDir, { recursive: true }),
          mkdir(applicationsDir, { recursive: true }),
          mkdir(iconDir, { recursive: true }),
          mkdir(controlDir, { recursive: true }),
        ]);

        await cp(absStaged, installDir, { recursive: true });
        for (const binName of ['joy', 'joy-media', 'joy-media-desktop']) {
          await writeFile(join(usrBinDir, binName), buildDebBinWrapper(binName), { mode: 0o755 });
        }
        await writeFile(
          join(applicationsDir, `${LINUX_DESKTOP_ID}.desktop`),
          buildDesktopEntry({
            exec: '/usr/lib/joy-media/bin/joy-media-desktop %U',
            icon: 'joy-media',
            version: resolvedVersion,
          }),
          { mode: 0o644 },
        );
        await writeFile(join(iconDir, 'joy-media.png'), iconBytes, { mode: 0o644 });
        await writeFile(
          join(controlDir, 'control'),
          buildDebianControl({ version: resolvedVersion, arch: debArch }),
          { mode: 0o644 },
        );

        const artifactPath = join(absOutput, `joy-media_${resolvedVersion}_${debArch}.deb`);
        runTool(dpkgDebBin, ['--build', '--root-owner-group', debRoot, artifactPath]);
        const checksum = await writeChecksumSidecar(artifactPath);
        built.push({ format: 'deb', path: artifactPath, ...checksum });
      }
    }

    if (requested.has('appimage')) {
      const appImageToolBin = findTool('appimagetool');
      if (!appImageToolBin) {
        skipped.push({ format: 'appimage', reason: 'appimagetool not found on PATH' });
      } else {
        const appImageArch = resolveAppImageArch(arch);
        const appDir = join(workDir, 'JOYMedia.AppDir');
        await mkdir(appDir, { recursive: true });
        await cp(absStaged, appDir, { recursive: true });
        await writeFile(join(appDir, 'AppRun'), buildAppRunScript(), { mode: 0o755 });
        await writeFile(
          join(appDir, `${LINUX_DESKTOP_ID}.desktop`),
          buildDesktopEntry({ exec: 'AppRun %U', icon: 'joy-media', version: resolvedVersion }),
          { mode: 0o644 },
        );
        await writeFile(join(appDir, 'joy-media.png'), iconBytes, { mode: 0o644 });
        await writeFile(join(appDir, '.DirIcon'), iconBytes, { mode: 0o644 });

        const artifactPath = join(
          absOutput,
          `JOY-Media-${resolvedVersion}-${appImageArch}.AppImage`,
        );
        runTool(appImageToolBin, [appDir, artifactPath], {
          env: { ...process.env, ARCH: appImageArch },
        });
        const checksum = await writeChecksumSidecar(artifactPath);
        built.push({ format: 'appimage', path: artifactPath, ...checksum });
      }
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }

  return { built, skipped };
}

function parseCliArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!flag?.startsWith('--') || value === undefined) {
      throw new Error(
        'Usage: node package-linux-artifacts.mjs --staged <dir> --output <dir> [--version <semver>] [--arch <x64|arm64>] [--formats <tar.gz,deb,appimage>]',
      );
    }
    const key = flag.slice(2);
    if (!['staged', 'output', 'version', 'arch', 'formats'].includes(key)) {
      throw new Error(`Unknown flag: ${flag}`);
    }
    options[key] = value;
  }
  if (!options.staged || !options.output) {
    throw new Error('Missing required --staged and --output flags');
  }
  return {
    stagedDir: options.staged,
    outputDir: options.output,
    version: options.version,
    arch: options.arch ?? process.arch,
    formats: options.formats ? options.formats.split(',') : ['tar.gz', 'deb', 'appimage'],
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = parseCliArgs(process.argv.slice(2));
  const summary = await buildLinuxArtifacts(args);
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}
