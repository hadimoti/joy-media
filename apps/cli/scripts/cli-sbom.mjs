import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

export const DEFAULT_DEV_SBOM_DIRNAME = 'joy-media-cli-sbom';
const LEGACY_LEAKED_SBOM_RE = /^joy-media-cli-sbom-[0-9a-f]{24}$/;
const IO_CONCURRENCY = 32;

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

const fallbackNotices = {
  '@ai-sdk/provider-utils': {
    version: '5.0.36',
    license: 'Apache-2.0',
    file: 'provider-utils-5.0.36-APACHE-2.0.txt',
    sha256: 'b4f9adb7c568904834d0dd6cc98d16c390d21ca32fc17ae7a267715269bd5529',
    additional: {
      name: 'zod3-to-json-schema',
      version: 'unknown',
      license: 'ISC',
      file: 'provider-utils-5.0.36-zod3-ISC.txt',
      sha256: '6dd0d97acd4d13f4608a0f530f0487e0ff20812888bd1803aecfaaa17ff0f849',
    },
  },
  '@pixi/colord': {
    version: '2.9.6',
    license: 'MIT',
    file: 'pixi-colord-2.9.6-MIT.txt',
    sha256: '7613d4594ee8b6163926af3435dae61c9e3d5a27cd137bd76a543ba40002d8fc',
  },
};

async function runPool(items, concurrency, workerFn) {
  if (items.length === 0) return [];
  const results = new Array(items.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await workerFn(items[index], index);
    }
  }

  const count = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
  return results;
}

/**
 * Resolve the SBOM output directory and whether normal dev mode owns a deterministic
 * overwritable directory (`apps/cli/dist/joy-media-cli-sbom`).
 *
 * - When `JOY_MEDIA_CLI_SBOM_OUTPUT` is set (e.g. `package-installer.mjs`), use it verbatim as a
 *   fresh fail-closed directory.
 * - When `JOY_MEDIA_PRESERVE_BUILD_OUTPUTS === '1'`, allocate a fresh random directory so existing
 *   preserved outputs are never replaced or deleted.
 * - Otherwise (local/agent iterative builds), reuse deterministic `dist/joy-media-cli-sbom`.
 */
export function resolveCliSbomDestination({
  cliRoot,
  env = process.env,
  randomHex = () => randomBytes(12).toString('hex'),
}) {
  const preserveBuildOutputs = env.JOY_MEDIA_PRESERVE_BUILD_OUTPUTS === '1';
  const explicitOutput = env.JOY_MEDIA_CLI_SBOM_OUTPUT;
  if (explicitOutput) {
    return {
      evidencePath: explicitOutput,
      deterministicDevMode: false,
      preserveBuildOutputs,
    };
  }
  if (preserveBuildOutputs) {
    return {
      evidencePath: resolve(cliRoot, 'dist', `joy-media-cli-sbom-${randomHex()}`),
      deterministicDevMode: false,
      preserveBuildOutputs: true,
    };
  }
  return {
    evidencePath: resolve(cliRoot, 'dist', DEFAULT_DEV_SBOM_DIRNAME),
    deterministicDevMode: true,
    preserveBuildOutputs: false,
  };
}

/**
 * In normal local dev mode (`deterministicDevMode === true`), clear the previous deterministic
 * `dist/joy-media-cli-sbom` directory and any stale leaked `joy-media-cli-sbom-<24hex>` siblings
 * before `collectCliEvidence` creates its fresh fail-closed directory.
 */
export async function prepareCliSbomDestination({ cliRoot, evidencePath, deterministicDevMode }) {
  if (!deterministicDevMode) return;
  const distDir = resolve(cliRoot, 'dist');
  await mkdir(distDir, { recursive: true });
  let entries = [];
  try {
    entries = await readdir(distDir);
  } catch {
    entries = [];
  }
  const removals = [rm(evidencePath, { recursive: true, force: true })];
  for (const name of entries) {
    if (LEGACY_LEAKED_SBOM_RE.test(name)) {
      removals.push(rm(join(distDir, name), { recursive: true, force: true }));
    }
  }
  await Promise.all(removals);
}

// The esbuild output graph, not parsed-only inputs, defines what entered this particular bundle.
export async function collectCliEvidence({
  metafile,
  outputKey,
  bundle,
  root,
  destination,
  warningCount = 0,
  dependencyRoots = [],
  inputHashCache = null,
  onMetadata = null,
}) {
  if (
    !Array.isArray(dependencyRoots) ||
    dependencyRoots.some((item) => typeof item !== 'string' || !item)
  ) {
    throw new Error('Dependency roots must be an array of paths');
  }

  const ioStats = {
    realpathCalls: 0,
    manifestReads: 0,
    inputReads: 0,
    inputCacheHits: 0,
  };

  const realpathCache = new Map();
  function realpathCached(targetPath) {
    let pending = realpathCache.get(targetPath);
    if (!pending) {
      ioStats.realpathCalls += 1;
      pending = realpath(targetPath);
      realpathCache.set(targetPath, pending);
    }
    return pending;
  }

  const manifestCache = new Map();
  const manifestPaths = new Set();
  function readManifestCached(manifestPath) {
    let pending = manifestCache.get(manifestPath);
    if (!pending) {
      ioStats.manifestReads += 1;
      manifestPaths.add(manifestPath);
      pending = readFile(manifestPath, 'utf8').then((raw) => JSON.parse(raw));
      manifestCache.set(manifestPath, pending);
    }
    return pending;
  }

  const roots = await Promise.all(
    [root, ...dependencyRoots].map((item) => realpathCached(resolve(item))),
  );
  const within = (file, base) => file === base || file.startsWith(base + sep);

  const dirPackageCache = new Map();
  function packageForDir(dir, allowedRoot) {
    if (!within(dir, allowedRoot)) return Promise.resolve(undefined);
    const key = `${allowedRoot}\0${dir}`;
    let pending = dirPackageCache.get(key);
    if (!pending) {
      pending = (async () => {
        try {
          const manifestPath = await realpathCached(join(dir, 'package.json'));
          if (!within(manifestPath, allowedRoot)) {
            throw new Error('Package manifest outside allowed root');
          }
          const manifest = await readManifestCached(manifestPath);
          if (manifest.name !== undefined) return { dir, manifest };
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        const parent = dirname(dir);
        if (parent === dir) return undefined;
        return packageForDir(parent, allowedRoot);
      })();
      dirPackageCache.set(key, pending);
    }
    return pending;
  }

  const output = metafile.outputs[outputKey];
  if (!output || !output.inputs) throw new Error('CLI bundle output graph missing');
  await mkdir(destination);
  await mkdir(join(destination, 'licenses'));

  const sortedEntries = Object.entries(output.inputs).sort(([a], [b]) => a.localeCompare(b));
  const contributingEntries = sortedEntries.filter(([, detail]) => detail.bytesInOutput > 0);
  const nextInputHashes = {};

  async function hashInputFile(filePath) {
    if (inputHashCache) {
      const st = await stat(filePath);
      const cached = inputHashCache[filePath];
      if (
        Array.isArray(cached) &&
        cached[0] === st.size &&
        cached[1] === st.mtimeMs &&
        typeof cached[2] === 'string'
      ) {
        ioStats.inputCacheHits += 1;
        nextInputHashes[filePath] = cached;
        return cached[2];
      }
      ioStats.inputReads += 1;
      const digest = hash(await readFile(filePath));
      nextInputHashes[filePath] = [st.size, st.mtimeMs, digest];
      return digest;
    }
    ioStats.inputReads += 1;
    return hash(await readFile(filePath));
  }

  const resolvedInputs = await runPool(
    contributingEntries,
    IO_CONCURRENCY,
    async ([input, detail]) => {
      const resolvedPath = await realpathCached(resolve(root, input));
      const allowedRoot = roots
        .filter((base) => within(resolvedPath, base))
        .sort((a, b) => b.length - a.length)[0];
      if (!allowedRoot) {
        return {
          kind: 'outside-root',
          bytesInOutput: detail.bytesInOutput,
        };
      }
      const [inputSha256, pkg] = await Promise.all([
        hashInputFile(resolvedPath),
        packageForDir(dirname(resolvedPath), allowedRoot),
      ]);
      const name = pkg?.manifest?.name;
      if (typeof name !== 'string' || !/^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/.test(name)) {
        return {
          kind: 'invalid-name',
          inputSha256,
          bytesInOutput: detail.bytesInOutput,
        };
      }
      const thirdParty = resolvedPath.split(sep).includes('node_modules');
      return {
        kind: 'classified',
        name,
        pkg,
        allowedRoot,
        thirdParty,
        inputSha256,
        bytesInOutput: detail.bytesInOutput,
      };
    },
  );

  // Identify unique third-party packages in deterministic first-seen order and resolve licenses concurrently.
  const firstSeenThirdParty = [];
  const seenPkgDirs = new Set();
  for (const entry of resolvedInputs) {
    if (entry.kind === 'classified' && entry.thirdParty && !seenPkgDirs.has(entry.pkg.dir)) {
      seenPkgDirs.add(entry.pkg.dir);
      firstSeenThirdParty.push(entry);
    }
  }

  const licensePaths = new Set();
  const licenseFilesToWrite = new Map();

  const readFallback = async (entry) => {
    try {
      const candidate = await realpathCached(join(roots[0], 'apps', 'cli', 'licenses', entry.file));
      if (!within(candidate, roots[0])) return undefined;
      licensePaths.add(candidate);
      const bytes = await readFile(candidate);
      return hash(bytes) === entry.sha256 ? bytes : undefined;
    } catch (error) {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    }
  };

  const resolvedThirdParty = await runPool(
    firstSeenThirdParty,
    IO_CONCURRENCY,
    async ({ name, pkg, allowedRoot }) => {
      const localDependencies = [];
      const localUnresolved = [];
      const entries = await readdir(pkg.dir);
      const licenseName = entries.find((item) => /^(license|licence|copying)(\..*)?$/i.test(item));
      const fallback = fallbackNotices[name];
      let licenseBytes;

      if (licenseName) {
        const licensePath = await realpathCached(join(pkg.dir, licenseName));
        if (!within(licensePath, allowedRoot)) {
          localUnresolved.push(`license outside allowed root for ${name.replace('/', ' ')}`);
          return { dir: pkg.dir, localDependencies, localUnresolved };
        }
        licensePaths.add(licensePath);
        licenseBytes = await readFile(licensePath);
      } else {
        if (
          fallback &&
          pkg.manifest.version === fallback.version &&
          pkg.manifest.license === fallback.license
        ) {
          licenseBytes = await readFallback(fallback);
        }
        if (!licenseBytes) {
          localUnresolved.push(`missing license for ${name.replace('/', ' ')}`);
          return { dir: pkg.dir, localDependencies, localUnresolved };
        }
        if (fallback.additional) {
          const extra = await readFallback(fallback.additional);
          if (extra) {
            const extraSha256 = hash(extra);
            const extraLicenseFile = `licenses/${extraSha256}.txt`;
            licenseFilesToWrite.set(extraLicenseFile, extra);
            localDependencies.push({
              name: fallback.additional.name,
              version: fallback.additional.version,
              license: fallback.additional.license,
              licenseFile: extraLicenseFile,
              licenseSha256: extraSha256,
            });
            localUnresolved.push('vendored zod3-to-json-schema version and closure require review');
          } else {
            localUnresolved.push('missing vendored zod3-to-json-schema license');
          }
        }
      }

      const licenseSha256 = hash(licenseBytes);
      const licenseFile = `licenses/${licenseSha256}.txt`;
      licenseFilesToWrite.set(licenseFile, licenseBytes);

      const version =
        typeof pkg.manifest.version === 'string' && /^[A-Za-z0-9.+_-]+$/.test(pkg.manifest.version)
          ? pkg.manifest.version
          : 'unknown';
      const license =
        typeof pkg.manifest.license === 'string' &&
        /^[A-Za-z0-9.+() -]+$/.test(pkg.manifest.license)
          ? pkg.manifest.license
          : 'unknown';
      if (version === 'unknown' || license === 'unknown') {
        localUnresolved.push(`unreviewed metadata for ${name.replace('/', ' ')}`);
      }
      localDependencies.push({ name, version, license, licenseFile, licenseSha256 });
      return { dir: pkg.dir, localDependencies, localUnresolved };
    },
  );

  await Promise.all(
    [...licenseFilesToWrite.entries()].map(async ([licenseFile, bytes]) => {
      try {
        await writeFile(join(destination, licenseFile), bytes, { flag: 'wx' });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }),
  );

  const thirdPartyByDir = new Map(resolvedThirdParty.map((item) => [item.dir, item]));
  const dependencies = [];
  const contributions = [];
  const unresolvedInputs = [];
  const emittedPkgDirs = new Set();

  for (const entry of resolvedInputs) {
    if (entry.kind === 'outside-root') {
      unresolvedInputs.push('unclassified contributing input');
      contributions.push({
        component: 'unknown',
        bytesInOutput: entry.bytesInOutput,
        disposition: 'unclassified',
      });
      continue;
    }
    if (entry.kind === 'invalid-name') {
      unresolvedInputs.push('unclassified contributing input');
      contributions.push({
        component: 'unknown',
        inputSha256: entry.inputSha256,
        bytesInOutput: entry.bytesInOutput,
        disposition: 'unclassified',
      });
      continue;
    }
    contributions.push({
      component: entry.name,
      inputSha256: entry.inputSha256,
      bytesInOutput: entry.bytesInOutput,
      disposition: entry.thirdParty ? 'third-party' : 'workspace',
    });
    if (!entry.thirdParty || emittedPkgDirs.has(entry.pkg.dir)) continue;
    emittedPkgDirs.add(entry.pkg.dir);
    const pkgOutcome = thirdPartyByDir.get(entry.pkg.dir);
    if (pkgOutcome) {
      for (const item of pkgOutcome.localDependencies) dependencies.push(item);
      for (const msg of pkgOutcome.localUnresolved) unresolvedInputs.push(msg);
    }
  }

  const externalCount = (output.imports ?? []).filter(
    (item) =>
      item.external &&
      !item.path.startsWith('node:') &&
      !['fs', 'path', 'crypto', 'os', 'url', 'stream', 'util', 'events', 'module'].includes(
        item.path,
      ),
  ).length;
  if (externalCount) unresolvedInputs.push(`${externalCount} external imports require review`);
  if (warningCount) unresolvedInputs.push(`${warningCount} build warnings require review`);
  unresolvedInputs.push('dynamic input and license closure review required');
  unresolvedInputs.push('input hashes observed after compilation require independent review');

  const parsedOnlyCount = Object.keys(metafile.inputs).length - contributingEntries.length;
  const evidence = {
    bundleSha256: hash(bundle),
    dependencies,
    unresolvedInputs,
    contributions,
    parsedOnlyCount,
  };

  await writeFile(join(destination, 'cli-sbom.json'), `${JSON.stringify(evidence, null, 2)}\n`, {
    flag: 'wx',
  });

  if (typeof onMetadata === 'function') {
    onMetadata({
      ioStats,
      manifestPaths: [...manifestPaths],
      licensePaths: [...licensePaths],
      licenseFiles: [...licenseFilesToWrite.keys()].sort(),
      inputHashes: nextInputHashes,
    });
  }

  return evidence;
}
