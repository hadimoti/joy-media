import { mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectCliEvidence,
  prepareCliSbomDestination,
  resolveCliSbomDestination,
} from './cli-sbom.mjs';
import { writeFreshBundle } from './fresh-bundle-file.mjs';

const CACHE_SCHEMA_VERSION = 1;
const CACHE_FILENAME = '.joy-cli-bundle-cache.json';
const STAT_CONCURRENCY = 48;

const defaultEsbuildPath = resolve(
  import.meta.dirname,
  '../../../node_modules/.pnpm/esbuild@0.28.1/node_modules/esbuild/lib/main.js',
);

async function statTuple(filePath) {
  try {
    const st = await stat(filePath);
    return [filePath, st.size, st.mtimeMs];
  } catch {
    return null;
  }
}

async function allStatsMatch(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return false;
  let cursor = 0;
  let matched = true;

  async function worker() {
    while (matched) {
      const idx = cursor;
      cursor += 1;
      if (idx >= entries.length) return;
      const item = entries[idx];
      if (!Array.isArray(item) || item.length !== 3) {
        matched = false;
        return;
      }
      const actual = await statTuple(item[0]);
      if (!actual || actual[1] !== item[1] || actual[2] !== item[2]) {
        matched = false;
        return;
      }
    }
  }

  const count = Math.min(STAT_CONCURRENCY, entries.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
  return matched;
}

async function collectStats(filePaths) {
  const unique = [...new Set(filePaths)].sort();
  const results = new Array(unique.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= unique.length) return;
      results[idx] = await statTuple(unique[idx]);
    }
  }

  const count = Math.min(STAT_CONCURRENCY, unique.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
  return results.filter(Boolean);
}

async function loadDevCache(cachePath) {
  try {
    const parsed = JSON.parse(await readFile(cachePath, 'utf8'));
    if (parsed?.schemaVersion !== CACHE_SCHEMA_VERSION) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Keep `dist/joy-media-bundle.mjs` at least as fresh as `dist/bin.js` and
 * `tsconfig.tsbuildinfo` so `apps/cli/bin/joy-media.mjs` dispatches the bundle
 * even when an unrelated test file edit updated `tsconfig.tsbuildinfo`.
 */
async function ensureBundleMtimeFreshness(cliRoot, bundlePath, bundleTuple) {
  const [binTuple, tsbuildTuple] = await Promise.all([
    statTuple(join(cliRoot, 'dist', 'bin.js')),
    statTuple(join(cliRoot, 'tsconfig.tsbuildinfo')),
  ]);
  const newestSiblingMs = Math.max(binTuple?.[2] ?? 0, tsbuildTuple?.[2] ?? 0);
  if (newestSiblingMs > bundleTuple[2]) {
    const refreshedDate = new Date(Math.max(Date.now(), Math.ceil(newestSiblingMs) + 2));
    await utimes(bundlePath, refreshedDate, refreshedDate);
    const updated = await statTuple(bundlePath);
    return updated ?? bundleTuple;
  }
  return bundleTuple;
}

export async function bundleCli({
  cliRoot = resolve(import.meta.dirname, '..'),
  repoRoot = resolve(cliRoot, '../..'),
  entryPoint = resolve(cliRoot, 'src', 'bin.ts'),
  env = process.env,
  force = false,
  esbuildBuild = null,
  logger = console,
} = {}) {
  const dependencyRoots = JSON.parse(env.JOY_MEDIA_CLI_SBOM_DEPENDENCY_ROOTS || '[]');
  const { evidencePath, deterministicDevMode, preserveBuildOutputs } = resolveCliSbomDestination({
    cliRoot,
    env,
  });
  const distDir = resolve(cliRoot, 'dist');
  const bundlePath = resolve(distDir, 'joy-media-bundle.mjs');
  const sbomJsonPath = join(evidencePath, 'cli-sbom.json');
  const cachePath = join(distDir, CACHE_FILENAME);

  const prevCache = deterministicDevMode ? await loadDevCache(cachePath) : null;

  if (
    deterministicDevMode &&
    !force &&
    prevCache &&
    JSON.stringify(prevCache.dependencyRoots) === JSON.stringify(dependencyRoots) &&
    Array.isArray(prevCache.bundleOutput) &&
    Array.isArray(prevCache.sbomOutput) &&
    Array.isArray(prevCache.licenseOutputs)
  ) {
    const outputsOk = await allStatsMatch([
      prevCache.bundleOutput,
      prevCache.sbomOutput,
      ...prevCache.licenseOutputs,
    ]);
    if (outputsOk && (await allStatsMatch(prevCache.trackedInputs))) {
      const updatedBundleTuple = await ensureBundleMtimeFreshness(
        cliRoot,
        bundlePath,
        prevCache.bundleOutput,
      );
      if (updatedBundleTuple[2] !== prevCache.bundleOutput[2]) {
        await writeFile(
          cachePath,
          `${JSON.stringify({ ...prevCache, bundleOutput: updatedBundleTuple }, null, 2)}\n`,
          'utf8',
        );
      }
      logger.log(`CLI dependency evidence written to ${evidencePath}`);
      logger.log('Successfully bundled @joy-media/cli to dist/joy-media-bundle.mjs');
      return {
        cached: true,
        bundlePath,
        evidencePath,
      };
    }
  }

  let buildFn = esbuildBuild;
  if (!buildFn) {
    const mod = await import(`file://${defaultEsbuildPath.replace(/\\/g, '/')}`);
    buildFn = mod.build;
  }

  const nodeExternals = [...builtinModules, ...builtinModules.map((m) => `node:${m}`)];
  const result = await buildFn({
    metafile: true,
    absWorkingDir: repoRoot,
    entryPoints: [entryPoint],
    bundle: true,
    minify: true,
    treeShaking: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    outfile: bundlePath,
    write: false,
    packages: 'bundle',
    banner: {
      js: `#!/usr/bin/env node
import { createRequire as __createRequire } from "node:module";
const require = __createRequire(import.meta.url);
`,
    },
    external: nodeExternals,
  });

  if (result.outputFiles?.length !== 1) {
    throw new Error('Expected exactly one CLI bundle output.');
  }
  const bundle = result.outputFiles[0].contents;
  if (preserveBuildOutputs) {
    await writeFreshBundle(bundlePath, bundle);
  } else {
    await mkdir(distDir, { recursive: true });
    await writeFile(bundlePath, bundle);
  }

  const outputKeys = Object.keys(result.metafile.outputs);
  if (outputKeys.length !== 1) throw new Error('Expected one CLI bundle output graph');

  await prepareCliSbomDestination({
    cliRoot,
    evidencePath,
    deterministicDevMode,
  });

  let sbomMeta = null;
  const evidence = await collectCliEvidence({
    metafile: result.metafile,
    outputKey: outputKeys[0],
    bundle,
    dependencyRoots,
    root: repoRoot,
    destination: evidencePath,
    warningCount: result.warnings.length,
    inputHashCache: deterministicDevMode ? (prevCache?.inputHashes ?? {}) : null,
    onMetadata: (meta) => {
      sbomMeta = meta;
    },
  });

  if (deterministicDevMode && sbomMeta) {
    const parsedInputPaths = Object.keys(result.metafile.inputs).map((rel) =>
      resolve(repoRoot, rel),
    );
    const scriptPaths = [
      fileURLToPath(import.meta.url),
      resolve(import.meta.dirname, 'cli-sbom.mjs'),
      resolve(cliRoot, 'package.json'),
      resolve(cliRoot, 'tsconfig.json'),
    ];
    const [trackedInputs, bundleStat, sbomStat, licenseOutputs] = await Promise.all([
      collectStats([
        ...parsedInputPaths,
        ...sbomMeta.manifestPaths,
        ...sbomMeta.licensePaths,
        ...scriptPaths,
      ]),
      statTuple(bundlePath),
      statTuple(sbomJsonPath),
      collectStats(sbomMeta.licenseFiles.map((rel) => join(evidencePath, rel))),
    ]);
    if (bundleStat && sbomStat) {
      const refreshedBundleStat = await ensureBundleMtimeFreshness(cliRoot, bundlePath, bundleStat);
      const cachePayload = {
        schemaVersion: CACHE_SCHEMA_VERSION,
        dependencyRoots,
        bundleOutput: refreshedBundleStat,
        sbomOutput: sbomStat,
        licenseOutputs,
        trackedInputs,
        inputHashes: sbomMeta.inputHashes,
      };
      await writeFile(cachePath, `${JSON.stringify(cachePayload, null, 2)}\n`, 'utf8');
    }
  }

  logger.log(`CLI dependency evidence written to ${evidencePath}`);
  logger.log('Successfully bundled @joy-media/cli to dist/joy-media-bundle.mjs');
  return {
    cached: false,
    bundlePath,
    evidencePath,
    evidence,
    ioStats: sbomMeta?.ioStats ?? null,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await bundleCli({ force: process.argv.includes('--force') });
}
