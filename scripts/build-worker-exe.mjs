/* global console, process */
// Optional fresh-output Worker SEA builder (with explicit `--if-needed` / `--incremental`
// input-digest cache for iterative local builds when `JOY_MEDIA_PRESERVE_BUILD_OUTPUTS !== '1'`).
// This is not a network sandbox: run it inside the caller's verified process-wide offline
// environment when needed. In default fresh-output mode, both scratch directories are retained
// and publication uses a hard link so the preserved staged executable and output share bytes.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const markerPattern = /^[A-Za-z0-9._-]+$/u;
const placeholder = "'__JOY_MEDIA_BUILD_MARKER__'";
const fuse = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
const WORKER_SEA_CACHE_FORMAT = 'joy-worker-sea-cache/v1';

export function parseArgs(args) {
  const valueNames = {
    '--output': 'output',
    '--node': 'node',
    '--build-marker': 'buildMarker',
    '--scratch-root': 'scratchRoot',
  };
  const booleanNames = {
    '--if-needed': 'incremental',
    '--incremental': 'incremental',
  };
  const result = {};
  for (let index = 0; index < args.length;) {
    const flag = args[index];
    const booleanKey = booleanNames[flag];
    if (booleanKey !== undefined) {
      if (Object.hasOwn(result, booleanKey)) {
        throw new Error(
          'Use --output <path> --node <path> --build-marker <marker> --scratch-root <directory> [--if-needed|--incremental].',
        );
      }
      result[booleanKey] = true;
      index += 1;
      continue;
    }
    const name = valueNames[flag];
    const value = args[index + 1];
    if (
      name === undefined ||
      value === undefined ||
      value.length === 0 ||
      value.startsWith('--') ||
      Object.hasOwn(result, name)
    )
      throw new Error(
        'Use --output <path> --node <path> --build-marker <marker> --scratch-root <directory> [--if-needed|--incremental].',
      );
    result[name] = value;
    index += 2;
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

function sha256Buffer(content) {
  return createHash('sha256').update(content).digest('hex');
}

export function computeWorkerSeaInputDigest({
  nodePath,
  nodeStat,
  bootstrapSource,
  postjectPath,
  buildMarker,
}) {
  const payload = JSON.stringify({
    format: WORKER_SEA_CACHE_FORMAT,
    fuse,
    buildMarker,
    nodePath: process.platform === 'win32' ? nodePath.toLowerCase() : nodePath,
    nodeSize: nodeStat.size,
    nodeMtimeUs: Math.round(nodeStat.mtimeMs * 1000),
    bootstrapSha256: sha256Buffer(bootstrapSource),
    postjectSha256: sha256Buffer(readFileSync(postjectPath)),
  });
  return sha256Buffer(payload);
}

function verifyWorkerSelfTestOutput(stdoutText, expectedMarker) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdoutText ?? '').trim());
  } catch {
    return false;
  }
  return parsed?.ok === true && parsed.buildMarker === expectedMarker;
}

export function buildWorker({
  repoRoot,
  output,
  node,
  scratchRoot,
  buildMarker = 'source',
  incremental = false,
  run = spawnSync,
  env = process.env,
}) {
  if (!markerPattern.test(buildMarker)) throw new Error('Invalid build marker.');
  const preserveOutputs = env?.JOY_MEDIA_PRESERVE_BUILD_OUTPUTS === '1';
  const root = resolve(repoRoot);
  const destination = resolve(output ?? join(root, 'apps', 'worker', 'bin', 'joy-worker.exe'));
  const nodePath = resolve(node ?? process.execPath);
  const scratchParent = resolve(scratchRoot ?? tmpdir());
  const entry = join(root, 'apps', 'worker', 'dist', 'index.js');
  const bootstrap = join(root, 'scripts', 'worker-sea-bootstrap.cjs');
  const nodeStat = statSync(nodePath);
  if (!nodeStat.isFile()) throw new Error('The Node executable is not a file.');
  if (!existsSync(entry) || !statSync(entry).isFile())
    throw new Error('Built Worker entrypoint is missing.');
  const postject = findPostject(root);
  const source = readFileSync(bootstrap, 'utf8');
  if (!source.includes(placeholder))
    throw new Error('The Worker build marker placeholder is missing.');

  const useIncremental = incremental === true && !preserveOutputs;
  if (!useIncremental && existsSync(destination))
    throw new Error('Worker output already exists; refusing to replace it.');

  const childOptions = {
    cwd: root,
    env: childEnv(env),
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  };

  const cachePath = `${destination}.cache.json`;
  const inputDigest = useIncremental
    ? computeWorkerSeaInputDigest({
        nodePath,
        nodeStat,
        bootstrapSource: source,
        postjectPath: postject,
        buildMarker,
      })
    : undefined;

  if (useIncremental && existsSync(destination) && existsSync(cachePath)) {
    try {
      const destStat = statSync(destination);
      const cached = JSON.parse(readFileSync(cachePath, 'utf8'));
      if (
        destStat.isFile() &&
        cached?.format === WORKER_SEA_CACHE_FORMAT &&
        cached.inputDigest === inputDigest &&
        cached.buildMarker === buildMarker &&
        cached.outputSize === destStat.size &&
        Math.abs(cached.outputMtimeMs - destStat.mtimeMs) < 1
      ) {
        const probe = run(destination, ['--joy-worker-self-test'], childOptions);
        if (
          !probe.error &&
          probe.status === 0 &&
          verifyWorkerSelfTestOutput(probe.stdout, buildMarker)
        ) {
          return {
            output: destination,
            scratch: null,
            staging: null,
            buildMarker,
            cached: true,
            inputDigest,
          };
        }
      }
    } catch {
      // Cache metadata unreadable or stale; rebuild cleanly below.
    }
  }

  mkdirSync(dirname(destination), { recursive: true });
  const scratch = mkdtempSync(join(scratchParent, 'joy-worker-sea-'));
  // Keep the executable on the destination filesystem for atomic publication.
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

  if (useIncremental) {
    try {
      try {
        renameSync(candidate, destination);
      } catch {
        rmSync(destination, { force: true });
        renameSync(candidate, destination);
      }
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error ? String(error.code) : 'UNKNOWN';
      throw new Error(`Worker publication failed (${code}); staging preserved at ${staging}.`);
    }
    const publishedStat = statSync(destination);
    writeFileSync(
      cachePath,
      `${JSON.stringify(
        {
          format: WORKER_SEA_CACHE_FORMAT,
          inputDigest,
          buildMarker,
          outputSize: publishedStat.size,
          outputMtimeMs: publishedStat.mtimeMs,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    try {
      rmSync(scratch, { recursive: true, force: true });
      rmSync(staging, { recursive: true, force: true });
    } catch {
      // Non-fatal scratch cleanup in incremental dev mode
    }
    return {
      output: destination,
      scratch: null,
      staging: null,
      buildMarker,
      cached: false,
      inputDigest,
    };
  }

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
    if (result.cached === true) {
      console.log(
        `Up-to-date ${result.output} (cached SEA input digest ${result.inputDigest.slice(0, 12)}, marker=${result.buildMarker})`,
      );
    } else if (result.cached === false) {
      console.log(
        `Built ${result.output} (incremental SEA cache updated: ${result.inputDigest.slice(0, 12)})`,
      );
    } else {
      console.log(
        `Built ${result.output}\nPreserved worker build scratch: ${result.scratch}\nPreserved worker executable staging: ${result.staging}`,
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
