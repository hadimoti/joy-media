/* global console, process */
// Optional fresh-output Worker SEA builder. This is not a network sandbox: run
// it inside the caller's verified process-wide offline environment when needed.
// Both scratch directories are retained. Publication uses a hard link, so the
// preserved staged executable and the output share bytes; treat both as immutable.
import { spawnSync } from 'node:child_process';
import {
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const markerPattern = /^[A-Za-z0-9._-]+$/u;
const placeholder = "'__JOY_MEDIA_BUILD_MARKER__'";
const fuse = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

export function parseArgs(args) {
  const names = {
    '--output': 'output',
    '--node': 'node',
    '--build-marker': 'buildMarker',
    '--scratch-root': 'scratchRoot',
  };
  const result = {};
  for (let index = 0; index < args.length; index += 2) {
    const name = names[args[index]];
    const value = args[index + 1];
    if (
      name === undefined ||
      value === undefined ||
      value.length === 0 ||
      value.startsWith('--') ||
      Object.hasOwn(result, name)
    )
      throw new Error(
        'Use --output <path> --node <path> --build-marker <marker> --scratch-root <directory>.',
      );
    result[name] = value;
  }
  if (result.buildMarker !== undefined && !markerPattern.test(result.buildMarker))
    throw new Error(
      'The build marker may contain only letters, numbers, dot, underscore and hyphen.',
    );
  return result;
}

function findPostject(root) {
  const direct = join(root, 'node_modules', 'postject', 'dist', 'cli.js');
  if (existsSync(direct)) return direct;
  const store = join(root, 'node_modules', '.pnpm');
  if (existsSync(store)) {
    for (const entry of readdirSync(store)
      .filter((name) => name.startsWith('postject@'))
      .sort()) {
      const candidate = join(store, entry, 'node_modules', 'postject', 'dist', 'cli.js');
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new Error('postject is not installed locally.');
}

function childEnv(env) {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name]) =>
        !/(TOKEN|SECRET|KEY|AUTH|CREDENTIAL|PASSWORD)/iu.test(name) &&
        !/^(NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE)$/iu.test(name),
    ),
  );
}

export function buildWorker({
  repoRoot,
  output,
  node,
  scratchRoot,
  buildMarker = 'source',
  run = spawnSync,
  env = process.env,
}) {
  if (!markerPattern.test(buildMarker)) throw new Error('Invalid build marker.');
  const root = resolve(repoRoot);
  const destination = resolve(output ?? join(root, 'apps', 'worker', 'bin', 'joy-worker.exe'));
  const nodePath = resolve(node ?? process.execPath);
  const scratchParent = resolve(scratchRoot ?? tmpdir());
  const entry = join(root, 'apps', 'worker', 'dist', 'index.js');
  const bootstrap = join(root, 'scripts', 'worker-sea-bootstrap.cjs');
  if (!statSync(nodePath).isFile()) throw new Error('The Node executable is not a file.');
  if (!existsSync(entry) || !statSync(entry).isFile())
    throw new Error('Built Worker entrypoint is missing.');
  const postject = findPostject(root);
  const source = readFileSync(bootstrap, 'utf8');
  if (!source.includes(placeholder))
    throw new Error('The Worker build marker placeholder is missing.');
  if (existsSync(destination))
    throw new Error('Worker output already exists; refusing to replace it.');
  mkdirSync(dirname(destination), { recursive: true });
  const scratch = mkdtempSync(join(scratchParent, 'joy-worker-sea-'));
  // Keep the executable on the destination filesystem for atomic, no-replace publication.
  // Failed attempts remain in this uniquely owned directory and are never cleaned here.
  const staging = mkdtempSync(join(dirname(destination), '.joy-worker-build-'));
  const candidate = join(staging, 'joy-worker.exe');
  const main = join(scratch, 'worker-sea-bootstrap.cjs');
  const blob = join(scratch, 'sea-prep.blob');
  const config = join(scratch, 'sea-config.json');
  writeFileSync(main, source.replaceAll(placeholder, JSON.stringify(buildMarker)), { flag: 'wx' });
  writeFileSync(
    config,
    JSON.stringify({ main, output: blob, disableExperimentalSEAWarning: true, useSnapshot: false }),
    { flag: 'wx' },
  );
  const childOptions = {
    cwd: root,
    env: childEnv(env),
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  };
  function execute(program, args, label) {
    const result = run(program, args, childOptions);
    if (result.error || result.status !== 0)
      throw new Error(
        `${label} failed; scratch preserved at ${scratch}; staging preserved at ${staging}.`,
      );
    return result.stdout ?? '';
  }
  execute(nodePath, ['--experimental-sea-config', config], 'Node SEA preparation');
  copyFileSync(nodePath, candidate, constants.COPYFILE_EXCL);
  execute(
    nodePath,
    [postject, candidate, 'NODE_SEA_BLOB', blob, '--sentinel-fuse', fuse],
    'SEA resource injection',
  );
  const selfTest = execute(candidate, ['--joy-worker-self-test'], 'Worker self-test');
  let parsed;
  try {
    parsed = JSON.parse(selfTest.trim());
  } catch {
    throw new Error(
      `Worker self-test was invalid; scratch preserved at ${scratch}; staging preserved at ${staging}.`,
    );
  }
  if (parsed?.ok !== true || parsed.buildMarker !== buildMarker)
    throw new Error(
      `Worker self-test failed; scratch preserved at ${scratch}; staging preserved at ${staging}.`,
    );
  try {
    linkSync(candidate, destination);
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error ? String(error.code) : 'UNKNOWN';
    throw new Error(`Worker publication failed (${code}); staging preserved at ${staging}.`);
  }
  return { output: destination, scratch, staging, buildMarker };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const result = buildWorker({ ...options, repoRoot });
    console.log(
      `Built ${result.output}\nPreserved worker build scratch: ${result.scratch}\nPreserved worker executable staging: ${result.staging}`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
