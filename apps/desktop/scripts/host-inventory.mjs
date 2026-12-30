import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export const LINUX_DESKTOP_ID = 'ir.joyteam.joy-media';
export const LINUX_DESKTOP_ENTRY_PATH = `share/applications/${LINUX_DESKTOP_ID}.desktop`;
export const LINUX_ICON_PATH = 'share/icons/hicolor/256x256/apps/joy-media.png';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function validatePngBytes(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Expected a valid PNG image');
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width === 0 || height === 0) {
    throw new Error('PNG image dimensions must be non-zero');
  }
  return { width, height };
}

function assertSingleLineDesktopField(fieldName, value) {
  if (typeof value !== 'string' || value.length === 0 || /[\r\n\0]/.test(value)) {
    throw new Error(`Invalid .desktop entry field ${fieldName}`);
  }
  return value;
}

export function formatLinuxDesktopEntry({
  name = 'JOY Media',
  genericName = 'Video Editor',
  comment = 'Local-first bilingual video editor with timeline, captions, and 3D motion',
  exec = 'joy-media-desktop %U',
  icon = 'joy-media',
  categories = ['AudioVideo', 'Video', 'AudioVideoEditing'],
  mimeTypes = ['x-scheme-handler/joy'],
  startupWmClass = 'joy-media',
  terminal = false,
  version,
} = {}) {
  const safeName = assertSingleLineDesktopField('Name', name);
  const safeGenericName = assertSingleLineDesktopField('GenericName', genericName);
  const safeComment = assertSingleLineDesktopField('Comment', comment);
  const safeExec = assertSingleLineDesktopField('Exec', exec);
  const safeIcon = assertSingleLineDesktopField('Icon', icon);
  const safeStartupWmClass = assertSingleLineDesktopField('StartupWMClass', startupWmClass);
  const safeCategories = categories.map((item) => assertSingleLineDesktopField('Categories', item));
  const safeMimeTypes = mimeTypes.map((item) => assertSingleLineDesktopField('MimeType', item));

  const lines = [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    `Name=${safeName}`,
    `GenericName=${safeGenericName}`,
    `Comment=${safeComment}`,
    `Exec=${safeExec}`,
    `Icon=${safeIcon}`,
    `Terminal=${terminal ? 'true' : 'false'}`,
    `Categories=${safeCategories.join(';')};`,
    `StartupWMClass=${safeStartupWmClass}`,
  ];
  if (safeMimeTypes.length > 0) {
    lines.push(`MimeType=${safeMimeTypes.join(';')};`);
  }
  if (version !== undefined) {
    lines.push(`X-JOY-AppVersion=${assertSingleLineDesktopField('X-JOY-AppVersion', version)}`);
  }
  return `${lines.join('\n')}\n`;
}

export function linuxDesktopLauncher() {
  return `#!/bin/sh\nset -eu\nbasedir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)\nexport CHROME_DESKTOP="${LINUX_DESKTOP_ID}.desktop"\nunset ELECTRON_RUN_AS_NODE\nexec "$basedir/../joy-render-host" "$@"\n`;
}

export function validateLinuxElf(bytes) {
  if (
    bytes.length < 20 ||
    !bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) ||
    bytes[4] !== 2 ||
    bytes[5] !== 1
  )
    throw new Error('Expected a 64-bit little-endian Linux ELF executable');
  if (bytes.readUInt16LE(18) !== 62) throw new Error('Expected Linux x64 ELF executable');
}

export async function inventoryFiles(root, excluded = []) {
  const files = [];
  async function walk(dir, prefix = '') {
    for (const name of (await readdir(dir)).sort()) {
      const relative = prefix ? `${prefix}/${name}` : name;
      if (excluded.includes(relative)) continue;
      const path = join(dir, name);
      const info = await lstat(path);
      if (info.isSymbolicLink())
        throw new Error(`Symlink not allowed in staging input: ${relative}`);
      if (info.isDirectory()) await walk(path, relative);
      else if (info.isFile())
        files.push({
          path: relative,
          bytes: info.size,
          sha256: createHash('sha256')
            .update(await readFile(path))
            .digest('hex'),
          mode: info.mode & 0o777,
        });
      else throw new Error(`Unsupported staged file: ${relative}`);
    }
  }
  await walk(root);
  return files;
}

// Files describe the actual staged bytes. External tools are requirements, never bundled claims.
export async function hostInventory(
  root,
  { platform, productVersion, nodeVersion, electronVersion, provenance },
) {
  const files = await inventoryFiles(root, ['host-capabilities.json']);
  const notices = files
    .filter(
      ({ path }) =>
        /(^|\/)[^/]*(licen[cs]e|notice)[^/]*$/i.test(path) ||
        path.startsWith('resources/app/cli/sbom/licenses/'),
    )
    .map(({ path }) => path);
  const packages = [];
  for (const file of files.filter(({ path }) =>
    /^resources\/app\/node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/.test(path),
  )) {
    const manifest = JSON.parse(await readFile(join(root, ...file.path.split('/')), 'utf8'));
    packages.push({
      name: manifest.name ?? 'unknown',
      version: manifest.version ?? 'unknown',
      license: typeof manifest.license === 'string' ? manifest.license : 'unknown',
      manifest: file.path,
    });
  }
  const cliEvidencePath = 'resources/app/cli/sbom/cli-sbom.json';
  const cliBundlePath = 'resources/app/cli/joy-media-bundle.mjs';
  let cliEvidence = {
    status: 'missing',
    dependencies: 'unknown',
    unresolvedInputs: ['CLI dependency evidence missing'],
  };
  if (files.some((file) => file.path === cliEvidencePath)) {
    const evidence = JSON.parse(await readFile(join(root, ...cliEvidencePath.split('/')), 'utf8'));
    const sbomFiles = files
      .filter((file) => file.path.startsWith('resources/app/cli/sbom/'))
      .map((file) => ({ ...file, path: file.path.slice('resources/app/cli/sbom/'.length) }));
    validateCliSbom(evidence, files.find((file) => file.path === cliBundlePath)?.sha256, sbomFiles);
    cliEvidence = {
      status: 'hash-bound; license and closure review pending',
      dependencies: evidence.dependencies,
      unresolvedInputs: evidence.unresolvedInputs,
      contributions: evidence.contributions ?? 'unknown',
      parsedOnlyCount: evidence.parsedOnlyCount ?? 'unknown',
    };
  }
  const component = (path, version, noticePaths) => ({
    path,
    version,
    sha256: files.find((file) => file.path === path)?.sha256 ?? 'unknown',
    notices: noticePaths.filter((notice) => notices.includes(notice)),
    licenseStatus: 'unreviewed',
  });
  const nodePath = platform === 'windows-x64' ? 'bin/joy-cli-node.exe' : 'bin/joy-cli-node';
  const electronPath = platform === 'windows-x64' ? 'joy-media.exe' : 'joy-render-host';
  const workerPath =
    platform === 'windows-x64'
      ? 'resources/app/worker/joy-worker.exe'
      : 'resources/app/worker/index.js';
  return {
    schema: 'joy-media-host-capabilities/v1',
    platform,
    productVersion,
    provenance,
    runtimes: {
      node: component(nodePath, nodeVersion, ['bin/NODE-LICENSE.txt']),
      electron: component(electronPath, electronVersion, [
        'ELECTRON-NOTICES.txt',
        'LICENSES.chromium.html',
        'LICENSE',
      ]),
      worker: { ...component(workerPath, 'unknown', []), entry: workerPath },
      ...(platform === 'linux-x64'
        ? {
            oneShotHost: component(
              'resources/app/dist/jobs/one-shot-worker.js',
              productVersion,
              [],
            ),
          }
        : {}),
    },
    requirements: [
      {
        name: 'ffmpeg',
        source: 'external PATH',
        version: 'unknown',
        availability: 'unchecked',
        required: true,
      },
      {
        name: 'ffprobe',
        source: 'external PATH',
        version: 'unknown',
        availability: 'unchecked',
        required: true,
      },
      ...(platform === 'linux-x64'
        ? [
            {
              name: 'Linux Electron system libraries and display',
              source: 'system',
              version: 'unknown',
              availability: 'unchecked',
              required: true,
            },
          ]
        : []),
    ],
    sbom: {
      complete: false,
      reason: 'Native runtime and transitive dependency license/provenance review is incomplete',
      shippedNotices: notices,
      packages,
      bundledCli: { path: cliBundlePath, ...cliEvidence, licenseStatus: 'unreviewed' },
    },
    files,
  };
}

export async function reserveFreshOutput(output) {
  const { mkdir, realpath } = await import('node:fs/promises');
  const { dirname, resolve } = await import('node:path');
  const parent = dirname(resolve(output));
  if ((await realpath(parent)) !== parent)
    throw new Error('Output parent must not traverse a symlink');
  await mkdir(resolve(output));
}

// reserveFreshOutput has already created the destination itself. Copy each
// top-level entry exclusively so an existing entry is never replaced.
export async function copyIntoReservedOutput(source, output) {
  const { cp, lstat, readdir } = await import('node:fs/promises');
  const { resolve } = await import('node:path');
  const destination = await lstat(output);
  if (!destination.isDirectory() || destination.isSymbolicLink())
    throw new Error('Reserved output must be a real directory');
  for (const name of await readdir(source)) {
    await cp(resolve(source, name), resolve(output, name), {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
  }
}

export function linuxCliLauncher() {
  return '#!/bin/sh\nset -eu\nbasedir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)\nunset ELECTRON_RUN_AS_NODE\nexec "$basedir/joy-cli-node" "$basedir/../resources/app/cli/joy-media-bundle.mjs" "$@"\n';
}

export function assertStagedFiles(expected, actual) {
  const byPath = new Map(actual.map((file) => [file.path, file]));
  for (const file of expected) {
    const staged = byPath.get(file.path);
    if (
      !staged ||
      staged.sha256 !== file.sha256 ||
      staged.bytes !== file.bytes ||
      staged.mode !== file.mode
    ) {
      throw new Error(`Staged file differs from reviewed input: ${file.path}`);
    }
  }
}

export function linuxWorkerLauncher() {
  return '#!/bin/sh\nset -eu\nbasedir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)\nunset ELECTRON_RUN_AS_NODE\nexec "$basedir/joy-cli-node" "$basedir/../resources/app/dist/jobs/one-shot-worker.js" "$@"\n';
}

export function validateCliSbom(evidence, bundleSha256, files) {
  if (!evidence || evidence.bundleSha256 !== bundleSha256)
    throw new Error('CLI SBOM bundle hash mismatch');
  if (!Array.isArray(evidence.dependencies) || !Array.isArray(evidence.unresolvedInputs))
    throw new Error('CLI SBOM dependency evidence is malformed');
  if (
    Object.keys(evidence).some(
      (key) =>
        ![
          'bundleSha256',
          'dependencies',
          'unresolvedInputs',
          'contributions',
          'parsedOnlyCount',
        ].includes(key),
    ) ||
    evidence.unresolvedInputs.some(
      (value) => typeof value !== 'string' || !/^[A-Za-z0-9@._ -]{1,160}$/.test(value),
    )
  )
    throw new Error('CLI SBOM contains unsafe metadata');
  if (
    evidence.contributions !== undefined &&
    (!Array.isArray(evidence.contributions) ||
      evidence.contributions.some(
        (item) =>
          !item ||
          Object.keys(item).some(
            (key) => !['component', 'inputSha256', 'bytesInOutput', 'disposition'].includes(key),
          ) ||
          !/^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/.test(item.component) ||
          !(
            (typeof item.inputSha256 === 'string' && /^[a-f0-9]{64}$/.test(item.inputSha256)) ||
            (item.inputSha256 === undefined &&
              item.component === 'unknown' &&
              item.disposition === 'unclassified' &&
              evidence.unresolvedInputs.includes('unclassified contributing input'))
          ) ||
          !Number.isSafeInteger(item.bytesInOutput) ||
          item.bytesInOutput <= 0 ||
          !['workspace', 'third-party', 'unclassified'].includes(item.disposition),
      ))
  )
    throw new Error('CLI SBOM contribution evidence is malformed');
  if (
    evidence.parsedOnlyCount !== undefined &&
    (!Number.isSafeInteger(evidence.parsedOnlyCount) || evidence.parsedOnlyCount < 0)
  )
    throw new Error('CLI SBOM parsed input count is malformed');
  for (const dependency of evidence.dependencies) {
    const { name, version, license, licenseFile, licenseSha256 } = dependency;
    if (
      ![name, version, license, licenseFile, licenseSha256].every(
        (value) => typeof value === 'string' && value.length > 0,
      ) ||
      Object.keys(dependency).some(
        (key) => !['name', 'version', 'license', 'licenseFile', 'licenseSha256'].includes(key),
      ) ||
      !/^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/.test(name) ||
      !/^[A-Za-z0-9.+_-]+$/.test(version) ||
      !/^[A-Za-z0-9.+() -]+$/.test(license) ||
      !/^[a-f0-9]{64}$/.test(licenseSha256) ||
      !/^licenses\/[A-Za-z0-9._/-]+$/.test(licenseFile) ||
      licenseFile.split('/').includes('..')
    )
      throw new Error('CLI SBOM license entry is invalid');
    if (!files.some((file) => file.path === licenseFile && file.sha256 === licenseSha256))
      throw new Error('CLI SBOM license hash mismatch');
  }
}
