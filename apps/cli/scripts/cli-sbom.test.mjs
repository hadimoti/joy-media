import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bundleCli } from './bundle.mjs';
import {
  collectCliEvidence,
  DEFAULT_DEV_SBOM_DIRNAME,
  prepareCliSbomDestination,
  resolveCliSbomDestination,
} from './cli-sbom.mjs';

function makeFakeEsbuild({ entryContentReader, pkgDir, fileCount = 24 }) {
  let buildCount = 0;
  return {
    getBuildCount: () => buildCount,
    esbuildBuild: async () => {
      buildCount += 1;
      const inputs = {};
      const parts = [];
      const entryText = await entryContentReader();
      inputs['apps/cli/src/bin.ts'] = { bytesInOutput: entryText.length };
      parts.push(entryText);
      for (let i = 0; i < fileCount; i += 1) {
        const rel = `node_modules/sample-lib/sub/dir-${i % 4}/mod-${i}.js`;
        inputs[rel] = { bytesInOutput: 12 };
        parts.push(`m${i}`);
      }
      return {
        warnings: [],
        outputFiles: [{ contents: Buffer.from(parts.join('\n'), 'utf8') }],
        metafile: {
          inputs: Object.fromEntries([
            ...Object.keys(inputs).map((k) => [k, {}]),
            ['packages/unused/index.js', {}],
          ]),
          outputs: {
            'apps/cli/dist/joy-media-bundle.mjs': {
              inputs,
              imports: [{ path: 'node:fs', external: true }],
            },
          },
        },
      };
    },
    pkgDir,
  };
}

async function createFixtureRepo() {
  const repoRoot = await mkdtemp(join(tmpdir(), 'joy-cli-sbom-fast-'));
  const cliRoot = join(repoRoot, 'apps', 'cli');
  await mkdir(join(cliRoot, 'src'), { recursive: true });
  await writeFile(
    join(cliRoot, 'package.json'),
    JSON.stringify({ name: '@joy-media/cli', version: '1.2.3', license: 'UNLICENSED' }),
  );
  await writeFile(join(cliRoot, 'tsconfig.json'), JSON.stringify({ compilerOptions: {} }));
  const entryPath = join(cliRoot, 'src', 'bin.ts');
  await writeFile(entryPath, 'console.log("v1");\n');

  const pkgDir = join(repoRoot, 'node_modules', 'sample-lib');
  await mkdir(pkgDir, { recursive: true });
  await writeFile(
    join(pkgDir, 'package.json'),
    JSON.stringify({ name: 'sample-lib', version: '2.1.0', license: 'MIT' }),
  );
  await writeFile(join(pkgDir, 'LICENSE.txt'), 'MIT License text\n');

  for (let i = 0; i < 24; i += 1) {
    const dir = join(pkgDir, 'sub', `dir-${i % 4}`);
    await mkdir(dir, { recursive: true });
    if (i === 0) {
      // Nested marker without `name` must be skipped while walking up to sample-lib/package.json.
      await writeFile(join(pkgDir, 'sub', 'package.json'), JSON.stringify({ type: 'module' }));
    }
    await writeFile(join(dir, `mod-${i}.js`), `export const v${i} = ${i};\n`);
  }

  await mkdir(join(repoRoot, 'packages', 'unused'), { recursive: true });
  await writeFile(join(repoRoot, 'packages', 'unused', 'index.js'), 'export {};\n');

  return { repoRoot, cliRoot, entryPath, pkgDir };
}

test('collectCliEvidence memoizes package.json lookups across nested files and preserves fail-closed destination', async () => {
  const { repoRoot, entryPath, pkgDir } = await createFixtureRepo();
  try {
    const fake = makeFakeEsbuild({
      entryContentReader: () => readFile(entryPath, 'utf8'),
      pkgDir,
      fileCount: 24,
    });
    const buildRes = await fake.esbuildBuild();
    const outDir = join(repoRoot, 'sbom-out');
    let meta = null;
    const evidence = await collectCliEvidence({
      metafile: buildRes.metafile,
      outputKey: 'apps/cli/dist/joy-media-bundle.mjs',
      bundle: buildRes.outputFiles[0].contents,
      root: repoRoot,
      destination: outDir,
      onMetadata: (m) => {
        meta = m;
      },
    });

    assert.equal(evidence.contributions.length, 25);
    assert.equal(evidence.dependencies.length, 1);
    assert.equal(evidence.dependencies[0].name, 'sample-lib');
    assert.equal(evidence.parsedOnlyCount, 1);
    // Despite 25 contributing files across 4 nested directories, each package.json is read once:
    // apps/cli/package.json, sample-lib/sub/package.json, and sample-lib/package.json = 3 reads total.
    assert.equal(meta.ioStats.manifestReads, 3);

    // Fail-closed: calling collectCliEvidence again on an existing destination must reject.
    await assert.rejects(
      collectCliEvidence({
        metafile: buildRes.metafile,
        outputKey: 'apps/cli/dist/joy-media-bundle.mjs',
        bundle: buildRes.outputFiles[0].contents,
        root: repoRoot,
        destination: outDir,
      }),
    );
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test('bundleCli uses deterministic joy-media-cli-sbom in dev mode, cleans leaked hex dirs, caches warm runs, and invalidates on edits', async () => {
  const { repoRoot, cliRoot, entryPath, pkgDir } = await createFixtureRepo();
  try {
    const distDir = join(cliRoot, 'dist');
    await mkdir(distDir, { recursive: true });
    // Seed two legacy leaked random-hex directories to confirm automatic cleanup.
    await mkdir(join(distDir, 'joy-media-cli-sbom-111111111111111111111111'));
    await mkdir(join(distDir, 'joy-media-cli-sbom-abcdef0123456789abcdef01'));

    const fake = makeFakeEsbuild({
      entryContentReader: () => readFile(entryPath, 'utf8'),
      pkgDir,
      fileCount: 16,
    });
    const silentLogger = { log: () => {} };

    // 1. Cold dev build: compiles once, removes leaked hex dirs, writes deterministic joy-media-cli-sbom.
    const first = await bundleCli({
      cliRoot,
      repoRoot,
      entryPoint: entryPath,
      env: {},
      esbuildBuild: fake.esbuildBuild,
      logger: silentLogger,
    });
    assert.equal(first.cached, false);
    assert.equal(fake.getBuildCount(), 1);
    assert.equal(first.evidencePath, join(distDir, DEFAULT_DEV_SBOM_DIRNAME));

    const sbomDirsAfterFirst = (await readdir(distDir)).filter((name) =>
      name.startsWith('joy-media-cli-sbom'),
    );
    assert.deepEqual(sbomDirsAfterFirst, [DEFAULT_DEV_SBOM_DIRNAME]);

    // Simulate `tsc -b` updating tsconfig.tsbuildinfo with a newer mtime (e.g. test-only edit).
    const tsbuildPath = join(cliRoot, 'tsconfig.tsbuildinfo');
    await writeFile(tsbuildPath, '{}');
    const futureDate = new Date(Date.now() + 5000);
    await utimes(tsbuildPath, futureDate, futureDate);

    // 2. Warm no-op dev build: skips esbuild, keeps 1 SBOM dir, and refreshes bundle mtime >= tsbuildinfo.
    const second = await bundleCli({
      cliRoot,
      repoRoot,
      entryPoint: entryPath,
      env: {},
      esbuildBuild: fake.esbuildBuild,
      logger: silentLogger,
    });
    assert.equal(second.cached, true);
    assert.equal(fake.getBuildCount(), 1);
    const [bundleSt, tsbuildSt] = await Promise.all([
      stat(join(distDir, 'joy-media-bundle.mjs')),
      stat(tsbuildPath),
    ]);
    assert.ok(bundleSt.mtimeMs >= tsbuildSt.mtimeMs);

    // 3. Edit entry source file -> invalidates stat cache, rebuilds, reuses unchanged file hashes.
    await writeFile(entryPath, 'console.log("v2-updated-payload");\n');
    const third = await bundleCli({
      cliRoot,
      repoRoot,
      entryPoint: entryPath,
      env: {},
      esbuildBuild: fake.esbuildBuild,
      logger: silentLogger,
    });
    assert.equal(third.cached, false);
    assert.equal(fake.getBuildCount(), 2);
    // 16 unchanged sample-lib inputs hit stat-hash cache; only 1 edited entry file was re-read.
    assert.equal(third.ioStats.inputCacheHits, 16);
    assert.equal(third.ioStats.inputReads, 1);

    const sbomDirsAfterThird = (await readdir(distDir)).filter((name) =>
      name.startsWith('joy-media-cli-sbom'),
    );
    assert.deepEqual(sbomDirsAfterThird, [DEFAULT_DEV_SBOM_DIRNAME]);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test('preserve mode and explicit JOY_MEDIA_CLI_SBOM_OUTPUT stay strictly fresh and fail-closed', async () => {
  const { repoRoot, cliRoot, entryPath, pkgDir } = await createFixtureRepo();
  try {
    const fake = makeFakeEsbuild({
      entryContentReader: () => readFile(entryPath, 'utf8'),
      pkgDir,
      fileCount: 4,
    });
    const silentLogger = { log: () => {} };

    const preserveDest = resolveCliSbomDestination({
      cliRoot,
      env: { JOY_MEDIA_PRESERVE_BUILD_OUTPUTS: '1' },
      randomHex: () => '00112233445566778899aabb',
    });
    assert.equal(preserveDest.deterministicDevMode, false);
    assert.equal(preserveDest.preserveBuildOutputs, true);
    assert.ok(preserveDest.evidencePath.endsWith('joy-media-cli-sbom-00112233445566778899aabb'));

    // Preserve mode succeeds on fresh dist and rejects with EEXIST if bundle already exists.
    const preserved = await bundleCli({
      cliRoot,
      repoRoot,
      entryPoint: entryPath,
      env: { JOY_MEDIA_PRESERVE_BUILD_OUTPUTS: '1' },
      esbuildBuild: fake.esbuildBuild,
      logger: silentLogger,
    });
    assert.equal(preserved.cached, false);
    await assert.rejects(
      bundleCli({
        cliRoot,
        repoRoot,
        entryPoint: entryPath,
        env: { JOY_MEDIA_PRESERVE_BUILD_OUTPUTS: '1' },
        esbuildBuild: fake.esbuildBuild,
        logger: silentLogger,
      }),
      { code: 'EEXIST' },
    );

    // Explicit JOY_MEDIA_CLI_SBOM_OUTPUT writes fresh to the requested path and never deletes it.
    const customSbom = join(repoRoot, 'installer-sbom');
    const explicitDest = resolveCliSbomDestination({
      cliRoot,
      env: { JOY_MEDIA_CLI_SBOM_OUTPUT: customSbom },
    });
    assert.equal(explicitDest.deterministicDevMode, false);
    await prepareCliSbomDestination({
      cliRoot,
      evidencePath: explicitDest.evidencePath,
      deterministicDevMode: explicitDest.deterministicDevMode,
    });

    await rm(join(cliRoot, 'dist'), { recursive: true, force: true });
    const installerRun = await bundleCli({
      cliRoot,
      repoRoot,
      entryPoint: entryPath,
      env: { JOY_MEDIA_CLI_SBOM_OUTPUT: customSbom },
      esbuildBuild: fake.esbuildBuild,
      logger: silentLogger,
    });
    assert.equal(installerRun.evidencePath, customSbom);
    const parsed = JSON.parse(await readFile(join(customSbom, 'cli-sbom.json'), 'utf8'));
    assert.equal(parsed.dependencies[0].name, 'sample-lib');
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});
