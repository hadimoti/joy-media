// Private Linux x64 staging. All inputs must already exist; this script never downloads.
import { cp, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import {
  LINUX_DESKTOP_ENTRY_PATH,
  LINUX_ICON_PATH,
  formatLinuxDesktopEntry,
  hostInventory,
  inventoryFiles,
  linuxCliLauncher,
  linuxDesktopLauncher,
  linuxWorkerLauncher,
  reserveFreshOutput,
  copyIntoReservedOutput,
  validateLinuxElf,
  validatePngBytes,
  assertStagedFiles,
  validateCliSbom,
} from './host-inventory.mjs';

if (process.platform !== 'linux' || process.arch !== 'x64')
  throw new Error('Linux x64 packaging must run on Linux x64');
const names = [
  'app',
  'cli',
  'cli-sbom',
  'node',
  'node-license',
  'electron',
  'electron-notices',
  'provenance',
  'output',
];
const args = {};
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i]?.replace(/^--/, '');
  if (!names.includes(key) || args[key] || !process.argv[i + 1])
    throw new Error(`Expected explicit flags: ${names.map((n) => `--${n} PATH`).join(' ')}`);
  args[key] = resolve(process.argv[i + 1]);
}
for (const name of names) if (!args[name]) throw new Error(`Missing required --${name}`);
for (const name of names.filter((name) => name !== 'output')) {
  if ((await realpath(args[name])) !== args[name])
    throw new Error(`Input path must not traverse a symlink: --${name}`);
}
for (const input of [args.app, args.electron, args['cli-sbom']]) {
  if (args.output === input || args.output.startsWith(input + '/'))
    throw new Error('Output must be outside input trees');
}
const repo = resolve(import.meta.dirname, '../../..');
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function regular(path) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink())
    throw new Error(`Expected regular input file: ${path}`);
  return readFile(path);
}
const appFiles = await inventoryFiles(args.app);
const electronFiles = await inventoryFiles(args.electron);
const appManifest = JSON.parse(await regular(resolve(args.app, 'package.json')));
if (
  typeof appManifest.main !== 'string' ||
  !/^dist\/[A-Za-z0-9._/-]+\.js$/.test(appManifest.main) ||
  appManifest.main.split('/').includes('..')
)
  throw new Error('Invalid prebuilt app main entry');
for (const path of [
  'package.json',
  appManifest.main,
  'renderer/headless-render.html',
  'worker/index.js',
  'dist/jobs/one-shot-worker.js',
  'dist/assets/joy-media.png',
]) {
  if (!appFiles.some((file) => file.path === path))
    throw new Error(`Prebuilt app is missing ${path}`);
}
const appIconBytes = await regular(resolve(args.app, 'dist/assets/joy-media.png'));
validatePngBytes(appIconBytes);
if (!appFiles.some((file) => file.path.startsWith('node_modules/')))
  throw new Error('Prebuilt app is missing staged runtime dependencies');
const inputModes = Object.fromEntries(
  await Promise.all(
    ['node', 'cli', 'node-license', 'electron-notices'].map(async (key) => [
      key,
      (await lstat(args[key])).mode & 0o777,
    ]),
  ),
);
if (
  (inputModes.node & 0o111) === 0 ||
  ((await lstat(resolve(args.electron, 'electron'))).mode & 0o111) === 0
)
  throw new Error('Linux Node and Electron inputs must be executable');
const nodeBytes = await regular(args.node);
const electronBytes = await regular(resolve(args.electron, 'electron'));
validateLinuxElf(nodeBytes);
validateLinuxElf(electronBytes);
const cliBytes = await regular(args.cli);
const cliSbomFiles = await inventoryFiles(args['cli-sbom']);
const cliSbom = JSON.parse(await regular(resolve(args['cli-sbom'], 'cli-sbom.json')));
validateCliSbom(cliSbom, digest(cliBytes), cliSbomFiles);
const nodeLicense = await regular(args['node-license']);
const electronNotices = await regular(args['electron-notices']);
if (!nodeLicense.length || !electronNotices.length)
  throw new Error('Runtime licenses and notices must not be empty');
const source = JSON.parse(await regular(args.provenance));
const git = (...args) => {
  const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  if (result.status !== 0) throw new Error('Unable to identify builder source');
  return result.stdout.trim();
};
if (git('status', '--porcelain', '--untracked-files=all') !== '')
  throw new Error(
    'Builder source has tracked or untracked changes; freeze the source before packaging',
  );
const actual = {
  sourceCommit: git('rev-parse', 'HEAD'),
  sourceTree: git('rev-parse', 'HEAD^{tree}'),
  lockSha256: digest(await regular(resolve(repo, 'pnpm-lock.yaml'))),
  appInventorySha256: digest(Buffer.from(JSON.stringify(appFiles))),
  electronInventorySha256: digest(Buffer.from(JSON.stringify(electronFiles))),
  cliSbomInventorySha256: digest(Buffer.from(JSON.stringify(cliSbomFiles))),
  nodeSha256: digest(nodeBytes),
  electronSha256: digest(electronBytes),
  cliSha256: digest(cliBytes),
  nodeLicenseSha256: digest(nodeLicense),
  electronNoticesSha256: digest(electronNotices),
};
for (const [key, value] of Object.entries(actual))
  if (source[key] !== value) throw new Error(`Provenance mismatch: ${key}`);
function runtimeVersion(command) {
  const result = spawnSync(command, ['--version'], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', ELECTRON_RUN_AS_NODE: '1' },
    timeout: 15000,
  });
  if (result.status !== 0 || !/^v\d+\.\d+\.\d+/.test(result.stdout.trim()))
    throw new Error(`Unable to inspect runtime version: ${command}`);
  return result.stdout.trim();
}
const nodeVersion = runtimeVersion(args.node);
if (source.nodeVersion !== nodeVersion)
  throw new Error('Observed Node version does not match reviewed provenance');
const electronResult = spawnSync(
  resolve(args.electron, 'electron'),
  [
    '-p',
    'JSON.stringify({electron:process.versions.electron,chrome:process.versions.chrome,node:process.versions.node,platform:process.platform,arch:process.arch})',
  ],
  {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', ELECTRON_RUN_AS_NODE: '1' },
    timeout: 15000,
  },
);
if (electronResult.status !== 0) throw new Error('Unable to inspect Electron version on this host');
const electronIdentity = JSON.parse(electronResult.stdout);
const pinnedElectron = JSON.parse(await regular(resolve(repo, 'apps/desktop/package.json')))
  .devDependencies.electron;
if (
  electronIdentity.electron !== pinnedElectron ||
  electronIdentity.platform !== 'linux' ||
  electronIdentity.arch !== 'x64'
)
  throw new Error('Electron identity does not match pinned Linux x64 runtime');
if (source.electronVersion !== electronIdentity.electron)
  throw new Error('Observed Electron version does not match reviewed provenance');
const packageVersion = appManifest.version;
if (
  packageVersion !== JSON.parse(await regular(resolve(repo, 'apps/desktop/package.json'))).version
)
  throw new Error('Prebuilt app version does not match source');
await reserveFreshOutput(args.output);
await copyIntoReservedOutput(args.electron, args.output);
await rename(resolve(args.output, 'electron'), resolve(args.output, 'joy-render-host'));
await rm(resolve(args.output, 'resources/default_app.asar'), { force: true });
await cp(args.app, resolve(args.output, 'resources/app'), {
  recursive: true,
  errorOnExist: true,
  force: false,
});
await mkdir(resolve(args.output, 'resources/app/cli'), { recursive: true });
await cp(args.cli, resolve(args.output, 'resources/app/cli/joy-media-bundle.mjs'), {
  errorOnExist: true,
  force: false,
});
await cp(args['cli-sbom'], resolve(args.output, 'resources/app/cli/sbom'), {
  recursive: true,
  errorOnExist: true,
  force: false,
});
await mkdir(resolve(args.output, 'bin'));
await cp(args.node, resolve(args.output, 'bin/joy-cli-node'));
await cp(args['node-license'], resolve(args.output, 'bin/NODE-LICENSE.txt'));
await cp(args['electron-notices'], resolve(args.output, 'ELECTRON-NOTICES.txt'));
for (const name of ['joy', 'joy-media'])
  await writeFile(resolve(args.output, 'bin', name), linuxCliLauncher(), {
    mode: 0o755,
    flag: 'wx',
  });
await writeFile(resolve(args.output, 'bin/joy-worker'), linuxWorkerLauncher(), {
  mode: 0o755,
  flag: 'wx',
});
const desktopLauncherBytes = Buffer.from(linuxDesktopLauncher());
await writeFile(resolve(args.output, 'bin/joy-media-desktop'), desktopLauncherBytes, {
  mode: 0o755,
  flag: 'wx',
});
const desktopEntryBytes = Buffer.from(
  formatLinuxDesktopEntry({ exec: 'joy-media-desktop %U', version: packageVersion }),
  'utf8',
);
const desktopEntryOutputPath = resolve(args.output, LINUX_DESKTOP_ENTRY_PATH);
await mkdir(dirname(desktopEntryOutputPath), { recursive: true });
await writeFile(desktopEntryOutputPath, desktopEntryBytes, {
  mode: 0o644,
  flag: 'wx',
});
const iconOutputPath = resolve(args.output, LINUX_ICON_PATH);
await mkdir(dirname(iconOutputPath), { recursive: true });
await writeFile(iconOutputPath, appIconBytes, {
  mode: 0o644,
  flag: 'wx',
});
const finalSource = {
  sourceCommit: git('rev-parse', 'HEAD'),
  sourceTree: git('rev-parse', 'HEAD^{tree}'),
  lockSha256: digest(await regular(resolve(repo, 'pnpm-lock.yaml'))),
  appInventorySha256: digest(Buffer.from(JSON.stringify(await inventoryFiles(args.app)))),
  electronInventorySha256: digest(Buffer.from(JSON.stringify(await inventoryFiles(args.electron)))),
  cliSbomInventorySha256: digest(
    Buffer.from(JSON.stringify(await inventoryFiles(args['cli-sbom']))),
  ),
  nodeSha256: digest(await regular(args.node)),
  electronSha256: digest(await regular(resolve(args.electron, 'electron'))),
  cliSha256: digest(await regular(args.cli)),
  nodeLicenseSha256: digest(await regular(args['node-license'])),
  electronNoticesSha256: digest(await regular(args['electron-notices'])),
};
if (
  git('status', '--porcelain', '--untracked-files=all') !== '' ||
  JSON.stringify(actual) !== JSON.stringify(finalSource)
)
  throw new Error('Source or reviewed inputs changed during staging');
for (const [key, mode] of Object.entries(inputModes))
  if (((await lstat(args[key])).mode & 0o777) !== mode)
    throw new Error(`Input mode changed during staging: ${key}`);
const staged = await inventoryFiles(args.output);
const mapped = [
  ...electronFiles
    .filter(({ path }) => path !== 'resources/default_app.asar')
    .map((file) => ({ ...file, path: file.path === 'electron' ? 'joy-render-host' : file.path })),
  ...appFiles.map((file) => ({ ...file, path: `resources/app/${file.path}` })),
  ...cliSbomFiles.map((file) => ({ ...file, path: `resources/app/cli/sbom/${file.path}` })),
];
const extra = [
  ['bin/joy-worker', Buffer.from(linuxWorkerLauncher()), 0o755],
  ['bin/joy-media-desktop', desktopLauncherBytes, 0o755],
  ['bin/joy-cli-node', nodeBytes, inputModes.node],
  ['bin/NODE-LICENSE.txt', nodeLicense, inputModes['node-license']],
  ['ELECTRON-NOTICES.txt', electronNotices, inputModes['electron-notices']],
  ['resources/app/cli/joy-media-bundle.mjs', cliBytes, inputModes.cli],
  [LINUX_DESKTOP_ENTRY_PATH, desktopEntryBytes, 0o644],
  [LINUX_ICON_PATH, appIconBytes, 0o644],
  ...['joy', 'joy-media'].map((name) => [`bin/${name}`, Buffer.from(linuxCliLauncher()), 0o755]),
];
for (const [path, bytes, mode] of extra)
  mapped.push({ path, bytes: bytes.length, sha256: digest(bytes), mode });
if (
  new Set(mapped.map(({ path }) => path)).size !== mapped.length ||
  mapped.length !== staged.length
)
  throw new Error('Unexpected staged files or overlapping inputs');
assertStagedFiles(mapped, staged);
const metadata = await hostInventory(args.output, {
  platform: 'linux-x64',
  productVersion: packageVersion,
  nodeVersion,
  electronVersion: electronIdentity,
  provenance: {
    ...actual,
    verification: 'input hashes matched; source worktree and license review unverified',
  },
});
if (metadata.files.length !== staged.length)
  throw new Error('Staged inventory changed during metadata generation');
assertStagedFiles(staged, metadata.files);
if (
  git('status', '--porcelain', '--untracked-files=all') !== '' ||
  git('rev-parse', 'HEAD') !== actual.sourceCommit ||
  git('rev-parse', 'HEAD^{tree}') !== actual.sourceTree ||
  digest(await regular(resolve(repo, 'pnpm-lock.yaml'))) !== actual.lockSha256 ||
  digest(Buffer.from(JSON.stringify(await inventoryFiles(args.app)))) !==
    actual.appInventorySha256 ||
  digest(Buffer.from(JSON.stringify(await inventoryFiles(args.electron)))) !==
    actual.electronInventorySha256 ||
  digest(Buffer.from(JSON.stringify(await inventoryFiles(args['cli-sbom'])))) !==
    actual.cliSbomInventorySha256 ||
  digest(await regular(args.node)) !== actual.nodeSha256 ||
  digest(await regular(resolve(args.electron, 'electron'))) !== actual.electronSha256 ||
  digest(await regular(args.cli)) !== actual.cliSha256 ||
  digest(await regular(args['node-license'])) !== actual.nodeLicenseSha256 ||
  digest(await regular(args['electron-notices'])) !== actual.electronNoticesSha256
)
  throw new Error('Source or input changed before finalization');
for (const [key, mode] of Object.entries(inputModes))
  if (((await lstat(args[key])).mode & 0o777) !== mode)
    throw new Error(`Input mode changed before finalization: ${key}`);
await writeFile(
  resolve(args.output, 'host-capabilities.json'),
  `${JSON.stringify(metadata, null, 2)}\n`,
  { flag: 'wx' },
);
