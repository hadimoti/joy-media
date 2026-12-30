import { cp, lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  locateInstalledPackage,
  missingEntryPoints,
  readWorkspacePackages,
  scanStagedImportsIncremental,
  thirdPartyRuntimeClosure,
  unresolvedThirdPartyImports,
  unresolvedWorkspaceImports,
  workspaceRuntimeClosure,
} from './workspace-staging.mjs';
import { stageSpeechRunners } from './speech-staging.mjs';
import { prepareBuildOutputDirectory, writeBuildPlan } from './build-output-directory.mjs';
import { pruneEmptyDirectories } from './isolated-install-lifecycle.mjs';
import {
  createConcurrencyLimiter,
  pruneDirectoryChildren,
  syncDirectoryIncremental,
  syncFileIncremental,
  writeTextFileIfChanged,
} from './incremental-sync.mjs';

const preserveBuildOutputs = process.env.JOY_MEDIA_PRESERVE_BUILD_OUTPUTS === '1';

const isNonTestArtifact = (source) =>
  !/\.test\.(js|d\.ts)(\.map)?$/.test(source.replaceAll('\\', '/'));

const ALLOWED_UNPACKED_TOP_ENTRIES = new Set([
  'dist',
  'renderer',
  'worker',
  'speech',
  'joy-code-skills',
  'skills',
  'node_modules',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'package.json',
]);

async function ensureRegularDirectory(dirPath) {
  try {
    const info = await lstat(dirPath);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      await rm(dirPath, { recursive: true, force: true });
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  await mkdir(dirPath, { recursive: true });
}

async function pruneStagedNodeModules(nodeModulesDir, expectedPackageNames) {
  if (!existsSync(nodeModulesDir)) return 0;
  const expectedSet = new Set(expectedPackageNames);
  const expectedScopes = new Set(
    [...expectedSet].filter((name) => name.startsWith('@')).map((name) => name.split('/')[0]),
  );
  let removed = 0;
  for (const entry of await readdir(nodeModulesDir, { withFileTypes: true })) {
    const entryPath = resolve(nodeModulesDir, entry.name);
    if (entry.name.startsWith('@')) {
      const info = await lstat(entryPath);
      if (!expectedScopes.has(entry.name) || info.isSymbolicLink() || !info.isDirectory()) {
        await rm(entryPath, { recursive: true, force: true });
        removed += 1;
        continue;
      }
      for (const scopedChild of await readdir(entryPath, { withFileTypes: true })) {
        const pkgName = `${entry.name}/${scopedChild.name}`;
        if (!expectedSet.has(pkgName)) {
          await rm(resolve(entryPath, scopedChild.name), { recursive: true, force: true });
          removed += 1;
        }
      }
    } else if (!expectedSet.has(entry.name)) {
      await rm(entryPath, { recursive: true, force: true });
      removed += 1;
    }
  }
  return removed;
}

/**
 * Release-plan gate for signed public releases (unchanged — see the `else` branch below). The
 * actual Windows signing certificate and packaging toolchain are owner-provided operations;
 * this script refuses to create a public release when either is absent. `package:dev` remains
 * the only unsigned local package command for that path.
 *
 * `--staging`/`--unpacked` is a different, non-public path: it stages a real, runnable copy of
 * the app (no certificate needed, nothing distributable) so `test:smoke-packaged` and manual
 * QA have something to launch. See `stageRenderer` and `assembleUnpacked` below.
 */
const desktopRoot = resolve(import.meta.dirname, '..');
const repoRoot = resolve(desktopRoot, '..', '..');
const editorWebDistDir = resolve(repoRoot, 'apps', 'editor-web', 'dist');
const workerDistDir = resolve(repoRoot, 'apps', 'worker', 'dist');
const rendererStagingDir = resolve(desktopRoot, 'renderer');
const desktopDistDir = resolve(desktopRoot, 'dist');
const unpackedDir = resolve(desktopDistDir, 'joy-media-unpacked');
const compiledMainEntry = resolve(desktopDistDir, 'main', 'electron-entry.js');
const stagingImportCachePath = resolve(desktopDistDir, 'joy-media-staging-cache.json');

const output = resolve(desktopDistDir, 'joy-media-release-plan.json');
const isStagingUnpacked = process.argv.includes('--staging') || process.argv.includes('--unpacked');

/**
 * Copies the production editor-web build into `apps/desktop/renderer`, where
 * `electron-entry.ts`'s packaged-mode `protocol.handle(PACKAGED_RENDERER_SCHEME, ...)` reads
 * from (`join(__dirname, '..', '..', 'renderer')`, resolved from the compiled
 * `dist/main/electron-entry.js`). Requires `pnpm --filter @joy-media/editor-web build` to have
 * already produced `apps/editor-web/dist/index.html` and its assets.
 */
async function stageRenderer() {
  const indexHtml = resolve(editorWebDistDir, 'index.html');
  if (!existsSync(indexHtml)) {
    throw new Error(
      `${indexHtml} does not exist. Run 'pnpm --filter @joy-media/editor-web build' before ` +
        `packaging --staging/--unpacked.`,
    );
  }
  if (preserveBuildOutputs) {
    await prepareBuildOutputDirectory(rendererStagingDir, true);
    await mkdir(rendererStagingDir, { recursive: true });
    await cp(editorWebDistDir, rendererStagingDir, { recursive: true });
    process.stderr.write(`Staged production renderer into ${rendererStagingDir}\n`);
    return;
  }

  const syncStats = await syncDirectoryIncremental(editorWebDistDir, rendererStagingDir);
  process.stderr.write(
    `Staged production renderer into ${rendererStagingDir} ` +
      `(copied ${syncStats.copiedFiles}, skipped ${syncStats.skippedFiles}, pruned ${syncStats.removedEntries})\n`,
  );
}

/**
 * Assembles a self-contained, unsigned copy of the app at
 * `apps/desktop/dist/joy-media-unpacked` — a production package manifest, the compiled main
 * entry, preload bridge, and store modules (copied from `apps/desktop/dist`, which
 * `pnpm --filter @joy-media/desktop build` must have already produced, including the
 * `scripts/copy-static.mjs` preload `.cjs` copy), the staged renderer from `stageRenderer()`,
 * and the compiled worker package (`apps/worker/dist`, from `pnpm --filter @joy-media/worker
 * build`) staged as `joy-media-unpacked/worker`.
 *
 * The copy is laid out as `joy-media-unpacked/dist/{main,preload,store,...}` +
 * `joy-media-unpacked/renderer/` + `joy-media-unpacked/worker/`, mirroring `apps/desktop/dist/`
 * + `apps/desktop/renderer/` exactly for the first two (not flattened to
 * `joy-media-unpacked/{main,renderer,...}`) because `electron-entry.ts`'s packaged-mode
 * renderer path is `join(__dirname, '..', '..', 'renderer')` from the compiled
 * `dist/main/electron-entry.js` — two directories up from `main/` must land on the directory
 * that has `renderer/` as a sibling. Flattening one level out (verified against a real
 * Electron launch, not just inspection) makes that arithmetic land one directory too high and
 * fail with `ERR_FILE_NOT_FOUND`. `worker-entry.ts`'s `resolveWorkerEntry` walks the same
 * `../../worker/index.js` path from `dist/main`, so `worker/` must sit at that same sibling
 * level too. JOY-authored speech runners are staged separately at `joy-media-unpacked/speech`;
 * Python environments, dependencies, and model folders remain local opt-in setup.
 */
async function assembleUnpacked() {
  if (!existsSync(compiledMainEntry)) {
    throw new Error(
      `${compiledMainEntry} does not exist. Run 'pnpm --filter @joy-media/desktop build' before ` +
        `packaging --staging/--unpacked.`,
    );
  }
  if (!existsSync(resolve(rendererStagingDir, 'index.html'))) {
    throw new Error(`${rendererStagingDir} has no index.html — stageRenderer() must run first.`);
  }
  if (!existsSync(resolve(workerDistDir, 'index.js'))) {
    throw new Error(
      `${workerDistDir} has no index.js. Run 'pnpm --filter @joy-media/worker build' before ` +
        `packaging --staging/--unpacked.`,
    );
  }

  const limiter = createConcurrencyLimiter(32);
  const totalSync = { copiedFiles: 0, skippedFiles: 0, removedEntries: 0, copiedBytes: 0 };
  const addSync = (stats) => {
    totalSync.copiedFiles += stats.copiedFiles ?? 0;
    totalSync.skippedFiles += stats.skippedFiles ?? 0;
    totalSync.removedEntries += stats.removedEntries ?? 0;
    totalSync.copiedBytes += stats.copiedBytes ?? 0;
  };

  if (preserveBuildOutputs) {
    await prepareBuildOutputDirectory(unpackedDir, true);
  } else {
    await ensureRegularDirectory(unpackedDir);
    totalSync.removedEntries += await pruneDirectoryChildren(
      unpackedDir,
      ALLOWED_UNPACKED_TOP_ENTRIES,
    );
  }

  const unpackedDistDir = resolve(unpackedDir, 'dist');
  if (preserveBuildOutputs) {
    await mkdir(unpackedDistDir, { recursive: true });
  } else {
    await ensureRegularDirectory(unpackedDistDir);
  }

  // Copy the compiled main/preload/store tree as-is (root-level modules + main/, preload/,
  // store/ subfolders), skipping test output and this script's own JSON evidence files.
  // `unpackedDir` lives inside `desktopDistDir` itself, and `fs.cp` refuses outright to copy a
  // directory into its own subdirectory (even with a filter excluding that subtree) — so copy
  // each top-level `dist/` entry individually instead of `desktopDistDir` as a whole.
  const distEntries = await readdir(desktopDistDir, { withFileTypes: true });
  const keptDistEntryNames = new Set();
  for (const entry of distEntries) {
    if (entry.name === 'joy-media-unpacked') continue; // this run's own previous output
    if (entry.name === 'joy-media-win32-x64') continue; // standalone distribution directory
    if (entry.name === 'joy-media-linux-x64') continue; // staged Linux distribution directory
    if (entry.name === 'releases') continue; // release zip archives and checksums
    if (entry.name.endsWith('.json')) continue; // dev/release-plan/cache evidence, not runtime
    const srcEntryPath = resolve(desktopDistDir, entry.name);
    if (!isNonTestArtifact(srcEntryPath)) continue;
    const destEntryPath = resolve(unpackedDistDir, entry.name);
    if (preserveBuildOutputs) {
      await cp(srcEntryPath, destEntryPath, {
        recursive: true,
        filter: isNonTestArtifact,
      });
    } else if (entry.isDirectory()) {
      keptDistEntryNames.add(entry.name);
      addSync(
        await syncDirectoryIncremental(srcEntryPath, destEntryPath, {
          filter: isNonTestArtifact,
          limiter,
        }),
      );
    } else if (entry.isFile()) {
      keptDistEntryNames.add(entry.name);
      addSync(await syncFileIncremental(srcEntryPath, destEntryPath));
    } else if (entry.isSymbolicLink()) {
      throw new Error(`Refusing symbolic link inside desktop dist: ${srcEntryPath}`);
    }
  }
  if (!preserveBuildOutputs) {
    totalSync.removedEntries += await pruneDirectoryChildren(unpackedDistDir, keptDistEntryNames);
  }
  pruneEmptyDirectories(unpackedDistDir);

  const glTransitionsLicenseSrc = resolve(
    repoRoot,
    'packages',
    'transition-shaders',
    'GL-TRANSITIONS-LICENSE',
  );
  const glTransitionsLicenseRel = 'licenses/third-party/GL-TRANSITIONS-LICENSE';
  const glTransitionsLicenseDest = resolve(unpackedDir, 'renderer', glTransitionsLicenseRel);

  if (preserveBuildOutputs) {
    await cp(rendererStagingDir, resolve(unpackedDir, 'renderer'), { recursive: true });
    await mkdir(dirname(glTransitionsLicenseDest), { recursive: true });
    await cp(glTransitionsLicenseSrc, glTransitionsLicenseDest);
  } else {
    addSync(
      await syncDirectoryIncremental(rendererStagingDir, resolve(unpackedDir, 'renderer'), {
        preserveRelativePaths: new Set([glTransitionsLicenseRel]),
        limiter,
      }),
    );
    addSync(await syncFileIncremental(glTransitionsLicenseSrc, glTransitionsLicenseDest));
  }

  // Compiled worker package, staged as a sibling of dist/ and renderer/ so
  // `worker-entry.ts`'s `resolveWorkerEntry` finds it at `<mainDirname>/../../worker/index.js`.
  // Test output is excluded the same way the desktop dist copy above is.
  const unpackedWorkerDir = resolve(unpackedDir, 'worker');
  if (preserveBuildOutputs) {
    await cp(workerDistDir, unpackedWorkerDir, {
      recursive: true,
      filter: isNonTestArtifact,
    });
  } else {
    addSync(
      await syncDirectoryIncremental(workerDistDir, unpackedWorkerDir, {
        filter: isNonTestArtifact,
        limiter,
      }),
    );
    pruneEmptyDirectories(unpackedWorkerDir);
  }

  // Ship only JOY-authored Python entrypoints. Python, dependencies, ffmpeg, and model
  // folders remain locally installed/configured and are never copied from the workspace.
  addSync(
    await stageSpeechRunners(
      resolve(repoRoot, 'apps', 'worker', 'speech'),
      resolve(unpackedDir, 'speech'),
      { preserve: preserveBuildOutputs },
    ),
  );

  const joyCodeSkills = [
    'joy-code-asset-discovery',
    'joy-code-caption-styling',
    'joy-code-cuts-and-motion',
    'joy-code-format-and-delivery',
    'joy-code-look-and-effects',
    'joy-code-speech-subtitles',
    'joy-code-titles-and-lower-thirds',
  ];
  const unpackedJoyCodeSkillsRoot = resolve(unpackedDir, 'joy-code-skills');
  if (!preserveBuildOutputs) {
    await ensureRegularDirectory(unpackedJoyCodeSkillsRoot);
    totalSync.removedEntries += await pruneDirectoryChildren(
      unpackedJoyCodeSkillsRoot,
      new Set(joyCodeSkills),
    );
  }
  for (const skill of joyCodeSkills) {
    const destination = resolve(unpackedJoyCodeSkillsRoot, skill);
    const srcSkillMd = resolve(repoRoot, '.agent', 'skills', skill, 'SKILL.md');
    if (preserveBuildOutputs) {
      await mkdir(destination, { recursive: true });
      await cp(srcSkillMd, resolve(destination, 'SKILL.md'));
    } else {
      await ensureRegularDirectory(destination);
      addSync(await syncFileIncremental(srcSkillMd, resolve(destination, 'SKILL.md')));
      totalSync.removedEntries += await pruneDirectoryChildren(destination, new Set(['SKILL.md']));
    }
  }

  const shippedSkillCompanionSubdirs = [
    ['references', '.md'],
    ['resources', '.json'],
    ['scripts', '.mjs'],
  ];
  const shippedSkills = [
    'joy-media-desktop',
    'joy-media-cli',
    'joy-film-craft',
    'joy-media-assets',
  ];
  const unpackedSkillsRoot = resolve(unpackedDir, 'skills');
  if (!preserveBuildOutputs) {
    await ensureRegularDirectory(unpackedSkillsRoot);
    totalSync.removedEntries += await pruneDirectoryChildren(
      unpackedSkillsRoot,
      new Set(shippedSkills),
    );
  }
  for (const shippedSkill of shippedSkills) {
    const sourceSkillDir = resolve(repoRoot, 'skills', shippedSkill);
    const destinationSkillDir = resolve(unpackedSkillsRoot, shippedSkill);
    if (preserveBuildOutputs) {
      await mkdir(destinationSkillDir, { recursive: true });
    } else {
      await ensureRegularDirectory(destinationSkillDir);
    }
    const keptSkillEntries = new Set();
    for (const entry of await readdir(sourceSkillDir, { withFileTypes: true })) {
      if (!entry.name.endsWith('.md') || /\.test\./iu.test(entry.name)) continue;
      const entryPath = resolve(sourceSkillDir, entry.name);
      const entryStat = await lstat(entryPath);
      if (entry.isSymbolicLink() || entryStat.isSymbolicLink() || !entryStat.isFile()) {
        throw new Error(`Shipped skill file ${entryPath} must be a regular file (no symlinks).`);
      }
      keptSkillEntries.add(entry.name);
      if (preserveBuildOutputs) {
        await cp(entryPath, resolve(destinationSkillDir, entry.name));
      } else {
        addSync(await syncFileIncremental(entryPath, resolve(destinationSkillDir, entry.name)));
      }
    }
    for (const [subDirName, ext] of shippedSkillCompanionSubdirs) {
      const sourceSubDir = resolve(sourceSkillDir, subDirName);
      if (!existsSync(sourceSubDir)) continue;
      const subStat = await lstat(sourceSubDir);
      if (subStat.isSymbolicLink() || !subStat.isDirectory()) {
        throw new Error(
          `Shipped skill subdirectory ${sourceSubDir} must be a regular directory (no symlinks).`,
        );
      }
      const destSubDir = resolve(destinationSkillDir, subDirName);
      const keptSubEntries = new Set();
      for (const entry of await readdir(sourceSubDir, { withFileTypes: true })) {
        const entryPath = resolve(sourceSubDir, entry.name);
        const entryStat = await lstat(entryPath);
        if (entry.isSymbolicLink() || entryStat.isSymbolicLink()) {
          throw new Error(`Symlink refused inside shipped skill subdirectory ${entryPath}.`);
        }
        if (!entry.name.endsWith(ext) || /\.test\./iu.test(entry.name)) continue;
        if (!entryStat.isFile()) {
          throw new Error(`Shipped skill file ${entryPath} must be a regular file (no symlinks).`);
        }
        keptSubEntries.add(entry.name);
        if (preserveBuildOutputs) {
          await mkdir(destSubDir, { recursive: true });
          await cp(entryPath, resolve(destSubDir, entry.name));
        } else {
          await ensureRegularDirectory(destSubDir);
          addSync(await syncFileIncremental(entryPath, resolve(destSubDir, entry.name)));
        }
      }
      if (!preserveBuildOutputs && keptSubEntries.size > 0) {
        keptSkillEntries.add(subDirName);
        totalSync.removedEntries += await pruneDirectoryChildren(destSubDir, keptSubEntries);
      }
    }
    if (!preserveBuildOutputs) {
      totalSync.removedEntries += await pruneDirectoryChildren(
        destinationSkillDir,
        keptSkillEntries,
      );
    }
  }

  // Stage the internal workspace packages that the desktop main process and the Worker import (and
  // that those packages import, transitively) into node_modules, so the packaged runtime resolves
  // them without repository-root node_modules symlinks. The list is derived from the package
  // manifests (workspace-staging.mjs): a fixed list drifted and shipped an app that could not start.
  const unpackedNodeModules = resolve(unpackedDir, 'node_modules');
  const workspacePackages = await readWorkspacePackages(repoRoot);
  const stagedRootPackages = ['@joy-media/desktop', '@joy-media/worker'].map((name) => {
    const workspacePackage = workspacePackages.get(name);
    if (workspacePackage === undefined)
      throw new Error(`Workspace package ${name} was not found under ${repoRoot}`);
    return workspacePackage;
  });
  const stagedPackages = workspaceRuntimeClosure(
    stagedRootPackages.map((workspacePackage) => workspacePackage.manifest),
    workspacePackages,
  );
  const thirdPartyPackages = thirdPartyRuntimeClosure(
    [...stagedRootPackages, ...stagedPackages],
    locateInstalledPackage,
  );

  if (!preserveBuildOutputs) {
    await ensureRegularDirectory(unpackedNodeModules);
    totalSync.removedEntries += await pruneStagedNodeModules(unpackedNodeModules, [
      ...stagedPackages.map((pkg) => pkg.name),
      ...thirdPartyPackages.map((pkg) => pkg.name),
    ]);
  }

  if (preserveBuildOutputs) {
    for (const workspacePackage of stagedPackages) {
      const dest = resolve(unpackedNodeModules, ...workspacePackage.name.split('/'));
      const distSrc = resolve(workspacePackage.dir, 'dist');
      if (!existsSync(distSrc)) {
        throw new Error(
          `${workspacePackage.name} has no dist folder at ${distSrc}. ` +
            `Run 'pnpm --filter ${workspacePackage.name} build' before packaging.`,
        );
      }
      await prepareBuildOutputDirectory(dest, true);
      await mkdir(dest, { recursive: true });
      await cp(resolve(workspacePackage.dir, 'package.json'), resolve(dest, 'package.json'));
      await cp(distSrc, resolve(dest, 'dist'), {
        recursive: true,
        filter: isNonTestArtifact,
      });
      const missing = missingEntryPoints(workspacePackage.manifest, dest);
      if (missing.length > 0) {
        throw new Error(
          `${workspacePackage.name} is missing ${missing.join(', ')} after staging. ` +
            `Run 'pnpm --filter ${workspacePackage.name} build' before packaging.`,
        );
      }
    }
    for (const thirdParty of thirdPartyPackages) {
      const dest = resolve(unpackedNodeModules, ...thirdParty.name.split('/'));
      await prepareBuildOutputDirectory(dest, true);
      await mkdir(dirname(dest), { recursive: true });
      await cp(thirdParty.dir, dest, { recursive: true, dereference: true });
    }
  } else {
    for (const workspacePackage of stagedPackages) {
      const distSrc = resolve(workspacePackage.dir, 'dist');
      if (!existsSync(distSrc)) {
        throw new Error(
          `${workspacePackage.name} has no dist folder at ${distSrc}. ` +
            `Run 'pnpm --filter ${workspacePackage.name} build' before packaging.`,
        );
      }
    }
    await Promise.all([
      ...stagedPackages.map(async (workspacePackage) => {
        const dest = resolve(unpackedNodeModules, ...workspacePackage.name.split('/'));
        const distSrc = resolve(workspacePackage.dir, 'dist');
        await ensureRegularDirectory(dest);
        totalSync.removedEntries += await pruneDirectoryChildren(
          dest,
          new Set(['package.json', 'dist']),
        );
        addSync(
          await syncFileIncremental(
            resolve(workspacePackage.dir, 'package.json'),
            resolve(dest, 'package.json'),
          ),
        );
        addSync(
          await syncDirectoryIncremental(distSrc, resolve(dest, 'dist'), {
            filter: isNonTestArtifact,
            limiter,
          }),
        );
        const missing = missingEntryPoints(workspacePackage.manifest, dest);
        if (missing.length > 0) {
          throw new Error(
            `${workspacePackage.name} is missing ${missing.join(', ')} after staging. ` +
              `Run 'pnpm --filter ${workspacePackage.name} build' before packaging.`,
          );
        }
      }),
      ...thirdPartyPackages.map(async (thirdParty) => {
        const dest = resolve(unpackedNodeModules, ...thirdParty.name.split('/'));
        await ensureRegularDirectory(dirname(dest));
        addSync(
          await syncDirectoryIncremental(thirdParty.dir, dest, {
            dereference: true,
            limiter,
          }),
        );
      }),
    ]);
  }

  process.stderr.write(
    `Staged ${stagedPackages.length} workspace packages into ${unpackedNodeModules}: ` +
      `${stagedPackages.map((workspacePackage) => workspacePackage.name).join(', ')}\n`,
  );
  process.stderr.write(
    `Staged ${thirdPartyPackages.length} third-party runtime packages into ${unpackedNodeModules}: ` +
      `${thirdPartyPackages.map((thirdParty) => thirdParty.name).join(', ')}\n`,
  );

  // Every @joy-media import in the staged JavaScript must resolve inside the staged folder. Run
  // from inside the repository, Node finds a forgotten package by walking up to
  // apps/desktop/node_modules, so only this check, not a launch, proves the staging. The same goes
  // for every other package the staged JavaScript imports, which must be a built-in, the runtime's
  // `electron`, or a third-party package staged above.
  const importScan = await scanStagedImportsIncremental(
    [
      resolve(unpackedDir, 'dist'),
      resolve(unpackedDir, 'worker'),
      resolve(unpackedNodeModules, '@joy-media'),
    ],
    {
      rootDir: unpackedDir,
      cachePath: preserveBuildOutputs ? undefined : stagingImportCachePath,
    },
  );
  const unresolvedImports = unresolvedWorkspaceImports(
    importScan.workspaceSpecifiers,
    stagedPackages,
  );
  if (unresolvedImports.length > 0) {
    throw new Error(
      `The staged app imports workspace packages that were not staged: ${unresolvedImports.join(', ')}. ` +
        'Declare each one under "dependencies" in the package.json of the app or package that imports it.',
    );
  }
  const unresolvedBareImports = unresolvedThirdPartyImports(
    importScan.bareSpecifiers,
    thirdPartyPackages.map((thirdParty) => thirdParty.name),
  );
  if (unresolvedBareImports.length > 0) {
    throw new Error(
      `The staged app imports packages that were not staged: ${unresolvedBareImports.join(', ')}. ` +
        'Declare each one under "dependencies" in the package.json of the app or package that imports it, then run pnpm install.',
    );
  }

  // Preserve the project license and desktop-specific dependency notices in the unpacked package.
  if (preserveBuildOutputs) {
    await cp(resolve(repoRoot, 'LICENSE'), resolve(unpackedDir, 'LICENSE'));
    await cp(
      resolve(desktopRoot, 'THIRD_PARTY_NOTICES.md'),
      resolve(unpackedDir, 'THIRD_PARTY_NOTICES.md'),
    );
  } else {
    addSync(
      await syncFileIncremental(resolve(repoRoot, 'LICENSE'), resolve(unpackedDir, 'LICENSE')),
    );
    addSync(
      await syncFileIncremental(
        resolve(desktopRoot, 'THIRD_PARTY_NOTICES.md'),
        resolve(unpackedDir, 'THIRD_PARTY_NOTICES.md'),
      ),
    );
  }

  const desktopPackageJson = JSON.parse(
    await readFile(resolve(desktopRoot, 'package.json'), 'utf8'),
  );
  const unpackedManifest = {
    name: desktopPackageJson.name,
    version: desktopPackageJson.version,
    private: true,
    type: desktopPackageJson.type,
    main: 'dist/main/electron-entry.js',
  };
  const manifestText = `${JSON.stringify(unpackedManifest, null, 2)}\n`;
  if (preserveBuildOutputs) {
    await writeFile(resolve(unpackedDir, 'package.json'), manifestText, 'utf8');
  } else {
    const manifestWrite = await writeTextFileIfChanged(
      resolve(unpackedDir, 'package.json'),
      manifestText,
    );
    if (manifestWrite.written) {
      totalSync.copiedFiles += 1;
      totalSync.copiedBytes += manifestWrite.bytes;
    } else {
      totalSync.skippedFiles += 1;
    }
  }
  pruneEmptyDirectories(unpackedDir);
  if (preserveBuildOutputs) {
    process.stderr.write(`Assembled unpacked release at ${unpackedDir}\n`);
  } else {
    const mb = (totalSync.copiedBytes / (1024 * 1024)).toFixed(2);
    process.stderr.write(
      `Assembled unpacked release at ${unpackedDir} ` +
        `(copied ${totalSync.copiedFiles} files / ${mb} MB, skipped ${totalSync.skippedFiles} up-to-date, ` +
        `pruned ${totalSync.removedEntries}, AST-parsed ${importScan.parsedFiles}/${importScan.totalFiles} JS files)\n`,
    );
  }
}

export function resolveReleasePlatform(platform = process.platform, arch = process.arch) {
  const osName = platform === 'win32' ? 'windows' : platform;
  return `${osName}-${arch}`;
}

async function runPackageRelease() {
  const releasePlatform = resolveReleasePlatform();
  if (isStagingUnpacked) {
    await stageRenderer();
    await assembleUnpacked();

    // Staging/unpacked builds are not a public release: no certificate or release-signing key is
    // required, and the plan is explicitly marked unpacked so nothing downstream mistakes it for a
    // signed, distributable artifact.
    const plan = {
      format: 'joy-media-release-plan/v1',
      appId: 'ir.joyteam.joy-media',
      platform: releasePlatform,
      status: 'staging-unpacked',
      signing: 'unsigned',
      unpackedDir,
      reasons: [
        'staging/unpacked build requested via --staging/--unpacked; certificate and release-signing key checks are skipped',
        'not for distribution: unsigned, unpacked, staging-only artifact',
      ],
    };
    await mkdir(dirname(output), { recursive: true });
    await writeBuildPlan(output, `${JSON.stringify(plan, null, 2)}\n`, preserveBuildOutputs);
    process.stderr.write(`Staging/unpacked release plan written to ${output}\n`);
    process.exitCode = 0;
  } else {
    const certificatePath = process.env.JOY_MEDIA_WINDOWS_CERTIFICATE_PATH;
    const releasePublicKey = process.env.JOY_MEDIA_RELEASE_SIGNING_PUBLIC_KEY;
    const missingReasons = [
      ...(certificatePath === undefined
        ? ['JOY_MEDIA_WINDOWS_CERTIFICATE_PATH is not configured']
        : []),
      ...(releasePublicKey === undefined
        ? ['JOY_MEDIA_RELEASE_SIGNING_PUBLIC_KEY is not configured']
        : []),
      'owner-approved Windows packaging/signing toolchain is not enabled by this scaffold',
    ];
    const unsignedNote =
      process.platform === 'win32'
        ? 'unsigned release: the Windows binaries carry no code signature'
        : `unsigned release: the ${releasePlatform} binaries carry no code signature`;
    // The owner chose to ship unsigned (no signing certificate exists for this build), so the plan says
    // "unsigned-release" manually rather than refusing plan emission. This script still produces no release
    // files: the installer and portable zip come from package-installer.mjs, so exit code stays non-zero.
    const plan = {
      format: 'joy-media-release-plan/v1',
      appId: 'ir.joyteam.joy-media',
      platform: releasePlatform,
      status: 'unsigned-release',
      signing: 'unsigned',
      reasons: [...missingReasons, unsignedNote],
    };
    await mkdir(dirname(output), { recursive: true });
    await writeBuildPlan(output, `${JSON.stringify(plan, null, 2)}\n`, preserveBuildOutputs);
    process.stderr.write(
      `Release plan is unsigned-release (no release files produced here); wrote plan to ${output}\n`,
    );
    process.exitCode = 2;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await runPackageRelease();
}
