import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { dirname, resolve } from 'node:path';
import ts from 'typescript';

/**
 * Which workspace packages the staged app needs at runtime.
 *
 * The packaged app has no bundler and no `pnpm install`, so every `@joy-media/*` package that the
 * desktop main process or the Worker imports must be copied into `node_modules` by hand. A fixed
 * list drifts: provider-oauth was added to the desktop and never to the list, and the packaged app
 * then failed at startup with ERR_MODULE_NOT_FOUND. The list is therefore derived from the
 * manifests: the `workspace:` entries in `dependencies` (never `devDependencies`) of the staged
 * apps, and of each package they pull in, transitively.
 */

const WORKSPACE_SPECIFIER_PREFIX = 'workspace:';

/** The folders that pnpm-workspace.yaml lists, one level deep. */
const WORKSPACE_GROUP_DIRS = ['apps', 'packages', 'tooling'];

/** Reads every workspace package manifest, keyed by package name. */
export async function readWorkspacePackages(repoRoot) {
  const packagesByName = new Map();
  for (const group of WORKSPACE_GROUP_DIRS) {
    const groupDir = resolve(repoRoot, group);
    if (!existsSync(groupDir)) continue;
    const entries = await readdir(groupDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = resolve(groupDir, entry.name);
      const manifestPath = resolve(dir, 'package.json');
      if (!existsSync(manifestPath)) continue;
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      if (typeof manifest.name === 'string') {
        packagesByName.set(manifest.name, { name: manifest.name, dir, manifest });
      }
    }
  }
  return packagesByName;
}

/** The names of the `workspace:` packages that a manifest lists under `dependencies`. */
export function workspaceDependencyNames(manifest) {
  return Object.entries(manifest.dependencies ?? {})
    .filter(([, specifier]) => String(specifier).startsWith(WORKSPACE_SPECIFIER_PREFIX))
    .map(([name]) => name);
}

/**
 * The workspace packages needed by the given app manifests, in name order. A dependency that no
 * workspace package provides is an error, not something to skip.
 */
export function workspaceRuntimeClosure(rootManifests, packagesByName) {
  const staged = new Map();
  const pending = rootManifests.flatMap((manifest) =>
    workspaceDependencyNames(manifest).map((name) => ({ name, requiredBy: manifest.name })),
  );
  while (pending.length > 0) {
    const { name, requiredBy } = pending.shift();
    if (staged.has(name)) continue;
    const workspacePackage = packagesByName.get(name);
    if (workspacePackage === undefined) {
      throw new Error(
        `${requiredBy} depends on ${name} (${WORKSPACE_SPECIFIER_PREFIX}), but no workspace package has that name`,
      );
    }
    staged.set(name, workspacePackage);
    for (const dependency of workspaceDependencyNames(workspacePackage.manifest)) {
      pending.push({ name: dependency, requiredBy: name });
    }
  }
  return [...staged.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The files a package's `main` and `exports` point at, relative to the package folder. Patterns
 * with `*` are skipped because they name no single file.
 */
export function packageEntryPoints(manifest) {
  const targets = new Set();
  if (typeof manifest.main === 'string') targets.add(manifest.main);
  const visit = (value) => {
    if (typeof value === 'string') targets.add(value);
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(visit);
  };
  visit(manifest.exports);
  return [...targets]
    .filter((target) => target.startsWith('./') && !target.includes('*'))
    .map((target) => target.slice(2))
    .sort();
}

/** The entry points of a staged package that are missing from its staged folder. */
export function missingEntryPoints(manifest, stagedDir, fileExists = existsSync) {
  return packageEntryPoints(manifest).filter((target) => !fileExists(resolve(stagedDir, target)));
}

/**
 * Extracts both `@joy-media/*` workspace import specifiers and bare module specifiers
 * from a single TypeScript AST parse (avoiding double `ts.createSourceFile` overhead).
 */
export function collectImportSpecifiers(sourceText) {
  const all = moduleImportSpecifiers(sourceText);
  const workspace = [];
  const bare = [];
  for (const specifier of all) {
    if (specifier.startsWith('.') || specifier.startsWith('/')) continue;
    bare.push(specifier);
    if (specifier.startsWith('@joy-media/')) {
      workspace.push(specifier);
    }
  }
  workspace.sort();
  bare.sort();
  return { workspace, bare };
}

/**
 * The `@joy-media/*` specifiers that a piece of JavaScript imports, with their subpath
 * (`@joy-media/provider-oauth/chatgpt.js`): static, dynamic and CommonJS forms.
 */
export function workspaceImportSpecifiers(sourceText) {
  return collectImportSpecifiers(sourceText).workspace;
}

/** Parses JavaScript before looking for actual module-specifier nodes. */
function moduleImportSpecifiers(sourceText) {
  const source = ts.createSourceFile(
    'staged-source.js',
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JSX,
  );
  const found = new Set();
  const addLiteral = (node) => {
    if (node !== undefined && ts.isStringLiteralLike(node)) found.add(node.text);
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      addLiteral(node.moduleSpecifier);
    } else if (ts.isCallExpression(node)) {
      const target = node.expression;
      const dynamicImport = target.kind === ts.SyntaxKind.ImportKeyword;
      const commonJsRequire = ts.isIdentifier(target) && target.text === 'require';
      if ((dynamicImport || commonJsRequire) && node.arguments.length > 0)
        addLiteral(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...found];
}

function exportsCoverSubpath(exportsField, subpath) {
  if (exportsField === null || typeof exportsField !== 'object') return false;
  return Object.keys(exportsField).some((key) => {
    if (key === subpath) return true;
    const star = key.indexOf('*');
    return (
      star !== -1 && subpath.startsWith(key.slice(0, star)) && subpath.endsWith(key.slice(star + 1))
    );
  });
}

/**
 * The specifiers that the staged packages cannot serve: the package was not staged, or the
 * subpath is not one of its `exports`. A staged app that imports one fails at startup with
 * ERR_MODULE_NOT_FOUND, wherever the folder is run from.
 */
export function unresolvedWorkspaceImports(specifiers, stagedPackages) {
  const stagedByName = new Map(stagedPackages.map((entry) => [entry.name, entry]));
  return specifiers.filter((specifier) => {
    const [scope, name, ...subpathParts] = specifier.split('/');
    const staged = stagedByName.get(`${scope}/${name}`);
    if (staged === undefined) return true;
    if (subpathParts.length === 0) return false;
    return !exportsCoverSubpath(staged.manifest.exports, `./${subpathParts.join('/')}`);
  });
}

/**
 * Packages the staged app gets from its host rather than from node_modules: the Electron runtime
 * that the packaged app runs in provides `electron`.
 */
const PROVIDED_BY_RUNTIME = new Set(['electron']);

/**
 * The third-party packages a manifest needs at runtime: every `dependencies` entry that is not a
 * `workspace:` package. The Worker's `playwright-core` is one of them. Like the workspace list, this
 * is read from the manifests, because a fixed list drifts and ships an app that cannot start.
 */
export function thirdPartyDependencyNames(manifest) {
  return Object.entries(manifest.dependencies ?? {})
    .filter(
      ([name, specifier]) =>
        !String(specifier).startsWith(WORKSPACE_SPECIFIER_PREFIX) && !PROVIDED_BY_RUNTIME.has(name),
    )
    .map(([name]) => name);
}

/**
 * The third-party packages that the given owners need at runtime, transitively, in name order.
 * `locate(name, fromDir)` returns the installed copy as seen from `fromDir` as `{ dir, manifest }`,
 * or undefined. A package that cannot be located is an error, not something to skip.
 */
export function thirdPartyRuntimeClosure(owners, locate) {
  const staged = new Map();
  const pending = owners.flatMap((owner) =>
    thirdPartyDependencyNames(owner.manifest).map((name) => ({
      name,
      from: owner.dir,
      requiredBy: owner.name,
    })),
  );
  while (pending.length > 0) {
    const { name, from, requiredBy } = pending.shift();
    const installed = locate(name, from);
    if (installed === undefined) {
      throw new Error(
        `${requiredBy} depends on ${name}, but no installed copy of it was found. ` +
          `Run 'pnpm install' before packaging.`,
      );
    }
    const previous = staged.get(name);
    if (previous !== undefined) {
      if (previous.dir !== installed.dir) {
        throw new Error(
          `${name} resolves to different installed copies; cannot flatten into staging`,
        );
      }
      continue;
    }
    staged.set(name, { name, dir: installed.dir, manifest: installed.manifest });
    for (const dependency of thirdPartyDependencyNames(installed.manifest)) {
      pending.push({ name: dependency, from: installed.dir, requiredBy: name });
    }
  }
  return [...staged.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Finds an installed package the way Node does: from `fromDir`, up through each folder's
 * node_modules. pnpm links packages into node_modules, so the real folder is returned. From there
 * the package's own dependencies are found too, because pnpm keeps them beside it in the store.
 */
export function locateInstalledPackage(name, fromDir) {
  let dir = resolve(fromDir);
  for (;;) {
    const link = resolve(dir, 'node_modules', ...name.split('/'));
    if (existsSync(resolve(link, 'package.json'))) {
      const real = realpathSync(link);
      const manifest = JSON.parse(readFileSync(resolve(real, 'package.json'), 'utf8'));
      return { dir: real, manifest };
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * The bare module specifiers (`playwright-core`, `node:fs`, `electron`) that a piece of JavaScript
 * imports, in the static, dynamic and CommonJS forms. Relative and absolute paths are not bare.
 */
export function bareImportSpecifiers(sourceText) {
  return collectImportSpecifiers(sourceText).bare;
}

const STAGING_IMPORT_CACHE_FORMAT = 'joy-media-staging-import-cache/v1';

async function collectJavaScriptFileRecords(rootDir, folder) {
  if (!existsSync(folder)) return [];
  /** @type {Array<{ absPath: string, relKey: string }>} */
  const records = [];
  async function walk(currentDir) {
    for (const entry of await readdir(currentDir, { withFileTypes: true })) {
      const fullPath = resolve(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile() && /\.(?:js|mjs|cjs)$/.test(entry.name)) {
        const relKey = fullPath
          .slice(rootDir.length)
          .replace(/^[\\/]+/, '')
          .replaceAll('\\', '/');
        records.push({ absPath: fullPath, relKey });
      }
    }
  }
  await walk(folder);
  return records;
}

/**
 * Scans every `.js`, `.mjs`, and `.cjs` file across `folders` for workspace and bare import
 * specifiers using a single TypeScript AST pass per changed file, optionally backed by a
 * `(size, mtimeMs)` JSON cache outside the staged bundle.
 */
export async function scanStagedImportsIncremental(folders, options = {}) {
  const { stat, mkdir, writeFile } = await import('node:fs/promises');
  const rootDir = resolve(options.rootDir ?? process.cwd());
  const cachePath = typeof options.cachePath === 'string' ? resolve(options.cachePath) : undefined;

  /** @type {Record<string, { size: number, mtimeMs: number, workspace: string[], bare: string[] }>} */
  let priorEntries = {};
  if (cachePath && existsSync(cachePath)) {
    try {
      const raw = JSON.parse(await readFile(cachePath, 'utf8'));
      if (
        raw &&
        raw.format === STAGING_IMPORT_CACHE_FORMAT &&
        raw.files &&
        typeof raw.files === 'object'
      ) {
        priorEntries = raw.files;
      }
    } catch {
      priorEntries = {};
    }
  }

  const allRecords = (
    await Promise.all(
      folders.map((folder) => collectJavaScriptFileRecords(rootDir, resolve(folder))),
    )
  ).flat();

  const workspaceSet = new Set();
  const bareSet = new Set();
  /** @type {Record<string, { size: number, mtimeMs: number, workspace: string[], bare: string[] }>} */
  const nextEntries = {};
  let cachedFiles = 0;
  let parsedFiles = 0;

  // Bounded parallel batching avoids opening hundreds of files simultaneously while saturating I/O.
  const batchSize = 32;
  for (let offset = 0; offset < allRecords.length; offset += batchSize) {
    const slice = allRecords.slice(offset, offset + batchSize);
    const sliceResults = await Promise.all(
      slice.map(async ({ absPath, relKey }) => {
        const fileStat = await stat(absPath);
        const cached = priorEntries[relKey];
        if (
          cachePath &&
          cached &&
          cached.size === fileStat.size &&
          Math.abs(cached.mtimeMs - fileStat.mtimeMs) < 0.01 &&
          Array.isArray(cached.workspace) &&
          Array.isArray(cached.bare)
        ) {
          return {
            relKey,
            hit: true,
            record: cached,
          };
        }
        const sourceText = await readFile(absPath, 'utf8');
        const extracted = collectImportSpecifiers(sourceText);
        return {
          relKey,
          hit: false,
          record: {
            size: fileStat.size,
            mtimeMs: fileStat.mtimeMs,
            workspace: extracted.workspace,
            bare: extracted.bare,
          },
        };
      }),
    );

    for (const item of sliceResults) {
      if (item.hit) cachedFiles += 1;
      else parsedFiles += 1;
      nextEntries[item.relKey] = item.record;
      for (const spec of item.record.workspace) workspaceSet.add(spec);
      for (const spec of item.record.bare) bareSet.add(spec);
    }
  }

  if (cachePath) {
    const priorCount = Object.keys(priorEntries).length;
    const nextCount = Object.keys(nextEntries).length;
    if (parsedFiles > 0 || priorCount !== nextCount || !existsSync(cachePath)) {
      await mkdir(dirname(cachePath), { recursive: true });
      await writeFile(
        cachePath,
        `${JSON.stringify(
          {
            format: STAGING_IMPORT_CACHE_FORMAT,
            files: nextEntries,
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
    }
  }

  return {
    workspaceSpecifiers: [...workspaceSet].sort(),
    bareSpecifiers: [...bareSet].sort(),
    totalFiles: allRecords.length,
    cachedFiles,
    parsedFiles,
  };
}

/** The package a module specifier belongs to: `@scope/name`, or the first segment otherwise. */
export function packageNameOf(specifier) {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/**
 * The bare specifiers that the staged folder cannot serve: their package is neither a Node
 * built-in, nor provided by the runtime, nor a workspace package (checked by
 * unresolvedWorkspaceImports), nor staged as a third-party package.
 */
export function unresolvedThirdPartyImports(specifiers, stagedNames) {
  const staged = new Set(stagedNames);
  const builtins = new Set(builtinModules);
  return specifiers.filter((specifier) => {
    if (specifier.startsWith('node:')) return false;
    const name = packageNameOf(specifier);
    if (builtins.has(name) || PROVIDED_BY_RUNTIME.has(name)) return false;
    if (name.startsWith('@joy-media/')) return false;
    return !staged.has(name);
  });
}

export {
  IsolatedInstallError,
  WINDOWS_INSTALL_REQUIRED_FILES,
  assertDisjointSandboxRoots,
  assertIsolatedSandboxTarget,
  buildSetupJoyMediaPs1,
  installIsolatedWindowsApp,
  snapshotDirectoryDigests,
  uninstallIsolatedWindowsApp,
  upgradeIsolatedWindowsApp,
  validateWindowsInstallPayload,
} from './isolated-install-lifecycle.mjs';
