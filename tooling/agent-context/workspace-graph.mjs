import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(HERE, '../..');

const IGNORED_WALK_DIRS = new Set([
  '.git',
  '.agent',
  '.claude',
  '.codegraph',
  '.kilo',
  '.scratchpad',
  '.superpowers',
  '.wrangler',
  'coverage',
  'dist',
  'dist-types',
  'node_modules',
  'playwright-report',
  'releases',
  'test-output',
  'test-results',
  'test-results-desktop',
  'web-releases',
]);

const VERSION_BEARING_PATHS = new Set([
  'apps/desktop/package.json',
  'apps/cli/package.json',
  'apps/site/package.json',
  'apps/cli/src/version.ts',
  'packages/agent-tools/src/mcp-server.ts',
  'apps/desktop/installer/Setup.cs',
  'apps/desktop/installer/build-installer.ps1',
  'apps/desktop/scripts/package-installer.mjs',
  'apps/desktop/scripts/isolated-install-lifecycle.mjs',
]);

export function toPosixPath(value) {
  return value.replaceAll('\\', '/').replace(/^\.\//, '');
}

export function stripComments(source) {
  let out = '';
  let i = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (!inSingle && !inDouble && !inTemplate) {
      if (ch === '/' && next === '/') {
        while (i < source.length && source[i] !== '\n') i += 1;
        continue;
      }
      if (ch === '/' && next === '*') {
        i += 2;
        while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
          if (source[i] === '\n') out += '\n';
          i += 1;
        }
        i += 2;
        continue;
      }
    }
    if (ch === '\\') {
      out += ch + (next ?? '');
      i += 2;
      continue;
    }
    if (!inDouble && !inTemplate && ch === "'") inSingle = !inSingle;
    else if (!inSingle && !inTemplate && ch === '"') inDouble = !inDouble;
    else if (!inSingle && !inDouble && ch === '`') inTemplate = !inTemplate;
    out += ch;
    i += 1;
  }
  return out;
}

export function parseJsonc(raw) {
  const withoutComments = stripComments(raw).replace(/,\s*([}\]])/g, '$1');
  return JSON.parse(withoutComments);
}

function readJsonFileSafe(absPath) {
  try {
    return parseJsonc(fs.readFileSync(absPath, 'utf8'));
  } catch {
    return null;
  }
}

export function parseVitestAliases(repoRoot = DEFAULT_REPO_ROOT) {
  const vitestConfigPath = path.join(repoRoot, 'vitest.config.ts');
  if (!fs.existsSync(vitestConfigPath)) return [];
  const text = stripComments(fs.readFileSync(vitestConfigPath, 'utf8'));
  const aliases = [];
  const pattern = /['"](@joy-media\/[^'"]+)['"]\s*:\s*pkg\(\s*['"]([^'"]+)['"]\s*,?\s*\)/g;
  for (const match of text.matchAll(pattern)) {
    const specifier = match[1];
    const targetRel = toPosixPath(match[2]);
    aliases.push({ specifier, target: targetRel });
  }
  aliases.sort((a, b) => b.specifier.length - a.specifier.length);
  return aliases;
}

export function loadWorkspaceGraph(repoRoot = DEFAULT_REPO_ROOT) {
  const rootPkg = readJsonFileSafe(path.join(repoRoot, 'package.json')) ?? {};
  const rootTsconfig = readJsonFileSafe(path.join(repoRoot, 'tsconfig.json')) ?? {};
  const rootRefDirs = new Set(
    (rootTsconfig.references ?? [])
      .map((ref) => (typeof ref?.path === 'string' ? toPosixPath(ref.path) : null))
      .filter(Boolean),
  );

  const buckets = [
    { root: 'apps', kind: 'app' },
    { root: 'packages', kind: 'package' },
    { root: 'tooling', kind: 'tooling' },
  ];

  const packagesByName = new Map();
  const packagesByDir = new Map();
  const rawPackages = [];

  for (const bucket of buckets) {
    const bucketAbs = path.join(repoRoot, bucket.root);
    if (!fs.existsSync(bucketAbs)) continue;
    const entries = fs.readdirSync(bucketAbs, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dirRel = `${bucket.root}/${entry.name}`;
      const pkgJsonAbs = path.join(repoRoot, dirRel, 'package.json');
      if (!fs.existsSync(pkgJsonAbs)) continue;
      const pkgJson = readJsonFileSafe(pkgJsonAbs);
      if (!pkgJson || typeof pkgJson.name !== 'string') continue;

      const tsconfigAbs = path.join(repoRoot, dirRel, 'tsconfig.json');
      const hasTsconfig = fs.existsSync(tsconfigAbs);
      const tsconfigJson = hasTsconfig ? readJsonFileSafe(tsconfigAbs) : null;
      const hasLocalVitestConfig =
        fs.existsSync(path.join(repoRoot, dirRel, 'vitest.config.ts')) ||
        fs.existsSync(path.join(repoRoot, dirRel, 'vitest.config.mts')) ||
        fs.existsSync(path.join(repoRoot, dirRel, 'vitest.config.mjs'));

      const shortName = pkgJson.name.startsWith('@joy-media/')
        ? pkgJson.name.slice('@joy-media/'.length)
        : pkgJson.name;

      const record = {
        name: pkgJson.name,
        shortName,
        dir: dirRel,
        kind: bucket.kind,
        version: typeof pkgJson.version === 'string' ? pkgJson.version : '0.0.0',
        description: typeof pkgJson.description === 'string' ? pkgJson.description : '',
        main: typeof pkgJson.main === 'string' ? toPosixPath(pkgJson.main) : undefined,
        scripts:
          pkgJson.scripts && typeof pkgJson.scripts === 'object' ? { ...pkgJson.scripts } : {},
        rawPkgJson: pkgJson,
        rawTsconfig: tsconfigJson,
        hasTsconfig,
        inRootTsconfig: rootRefDirs.has(dirRel),
        hasLocalVitestConfig,
        workspaceDeps: [],
        tsconfigRefs: [],
        depsOnlyInPkgJson: [],
        depsOnlyInTsconfig: [],
        allDeps: [],
        reverseDeps: [],
        reverseClosure: [],
        vitestAliases: [],
      };
      rawPackages.push(record);
      packagesByName.set(record.name, record);
      packagesByDir.set(record.dir, record);
    }
  }

  rawPackages.sort((a, b) => a.dir.localeCompare(b.dir));

  for (const pkg of rawPackages) {
    const depNames = new Set();
    for (const field of [
      'dependencies',
      'devDependencies',
      'peerDependencies',
      'optionalDependencies',
    ]) {
      const block = pkg.rawPkgJson[field];
      if (!block || typeof block !== 'object') continue;
      for (const depName of Object.keys(block)) {
        if (packagesByName.has(depName) && depName !== pkg.name) {
          depNames.add(depName);
        }
      }
    }

    const tsRefNames = new Set();
    for (const ref of pkg.rawTsconfig?.references ?? []) {
      if (typeof ref?.path !== 'string') continue;
      const resolvedAbs = path.resolve(repoRoot, pkg.dir, ref.path);
      const resolvedDir = toPosixPath(path.relative(repoRoot, resolvedAbs)).replace(
        /\/tsconfig\.json$/,
        '',
      );
      const targetPkg = packagesByDir.get(resolvedDir);
      if (targetPkg && targetPkg.name !== pkg.name) {
        tsRefNames.add(targetPkg.name);
      }
    }

    pkg.workspaceDeps = [...depNames].sort();
    pkg.tsconfigRefs = [...tsRefNames].sort();
    pkg.depsOnlyInPkgJson = pkg.workspaceDeps.filter((d) => !tsRefNames.has(d));
    pkg.depsOnlyInTsconfig = pkg.tsconfigRefs.filter((d) => !depNames.has(d));
    pkg.allDeps = [...new Set([...pkg.workspaceDeps, ...pkg.tsconfigRefs])].sort();
  }

  const reverseMap = new Map(rawPackages.map((p) => [p.name, new Set()]));
  for (const pkg of rawPackages) {
    for (const depName of pkg.allDeps) {
      reverseMap.get(depName)?.add(pkg.name);
    }
  }

  for (const pkg of rawPackages) {
    pkg.reverseDeps = [...(reverseMap.get(pkg.name) ?? [])].sort();
  }

  for (const pkg of rawPackages) {
    const visited = new Set([pkg.name]);
    const queue = [pkg.name];
    while (queue.length > 0) {
      const current = queue.shift();
      for (const dependent of reverseMap.get(current) ?? []) {
        if (!visited.has(dependent)) {
          visited.add(dependent);
          queue.push(dependent);
        }
      }
    }
    pkg.reverseClosure = [...visited].sort();
  }

  const aliases = parseVitestAliases(repoRoot);
  for (const alias of aliases) {
    const owner = findOwningPackageFromList(alias.target, rawPackages);
    if (owner) {
      owner.vitestAliases.push(alias);
    }
  }

  return {
    repoRoot,
    rootScripts:
      rootPkg.scripts && typeof rootPkg.scripts === 'object' ? { ...rootPkg.scripts } : {},
    packages: rawPackages,
    packagesByName,
    packagesByDir,
    aliases,
  };
}

function findOwningPackageFromList(relPath, packages) {
  const posix = toPosixPath(relPath);
  let best = null;
  for (const pkg of packages) {
    if (posix === pkg.dir || posix.startsWith(`${pkg.dir}/`)) {
      if (!best || pkg.dir.length > best.dir.length) best = pkg;
    }
  }
  return best;
}

export function findOwningPackage(graph, relPath) {
  return findOwningPackageFromList(relPath, graph.packages);
}

export function resolvePackageQuery(graph, query) {
  const needle = toPosixPath(String(query ?? '').trim()).replace(/\/+$/, '');
  if (!needle) return null;
  if (graph.packagesByName.has(needle)) return graph.packagesByName.get(needle);
  if (graph.packagesByName.has(`@joy-media/${needle}`)) {
    return graph.packagesByName.get(`@joy-media/${needle}`);
  }
  if (graph.packagesByDir.has(needle)) return graph.packagesByDir.get(needle);
  const byShort = graph.packages.find((p) => p.shortName === needle);
  if (byShort) return byShort;
  const lower = needle.toLowerCase();
  return (
    graph.packages.find(
      (p) =>
        p.shortName.toLowerCase() === lower ||
        p.name.toLowerCase() === lower ||
        p.dir.toLowerCase() === lower,
    ) ?? null
  );
}

export function classifyTestFileKind(relPath, repoRoot = null) {
  const posix = toPosixPath(relPath);
  if (
    posix === 'tests/e2e/helpers/browser-console-audit.unit.ts' ||
    posix === 'tests/native-exact-relink.test.ts'
  ) {
    return 'vitest';
  }
  if (
    /^(apps|packages|tooling)\/.+\/src\/.+\.test\.(ts|tsx)$/.test(posix) ||
    /^tooling\/agent-context\/.+\.vitest\.test\.ts$/.test(posix)
  ) {
    return 'vitest';
  }
  if (/\.test\.(mjs|cjs)$/.test(posix)) {
    if (repoRoot && posix.endsWith('.test.mjs')) {
      try {
        const src = fs.readFileSync(path.join(repoRoot, posix), 'utf8');
        if (/\bfrom\s+['"]vitest['"]/.test(src)) return 'vitest';
      } catch {
        // ignore unreadable file
      }
    }
    return 'node-test';
  }
  if (/\.spec\.ts$/.test(posix) && /^(tests|apps)\//.test(posix)) {
    return 'playwright';
  }
  return null;
}

export function loadRepoFileIndex(
  repoRoot = DEFAULT_REPO_ROOT,
  roots = ['apps', 'packages', 'tooling', 'scripts', 'tests', 'ops'],
) {
  const allFiles = [];
  const vitestFiles = [];
  const nodeTestFiles = [];
  const playwrightFiles = [];
  const sourceFiles = [];

  function shouldSkipDir(relDir, entryName) {
    if (IGNORED_WALK_DIRS.has(entryName)) return true;
    if (entryName.startsWith('test-results')) return true;
    const childRel = relDir ? `${relDir}/${entryName}` : entryName;
    if (childRel === 'release' || childRel === 'apps/desktop/release') return true;
    if (childRel === 'apps/desktop/renderer') return true;
    if (childRel === 'apps/editor-web/public') return true;
    return false;
  }

  function walk(relDir) {
    const absDir = path.join(repoRoot, relDir);
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!shouldSkipDir(relDir, entry.name)) {
          walk(`${relDir}/${entry.name}`);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      const relFile = `${relDir}/${entry.name}`;
      if (!/\.(ts|tsx|mts|cts|mjs|cjs|js)$/.test(entry.name)) continue;
      allFiles.push(relFile);
      const testKind = classifyTestFileKind(relFile, repoRoot);
      if (testKind === 'vitest') vitestFiles.push(relFile);
      else if (testKind === 'node-test') nodeTestFiles.push(relFile);
      else if (testKind === 'playwright') playwrightFiles.push(relFile);
      else sourceFiles.push(relFile);
    }
  }

  for (const root of roots) {
    if (fs.existsSync(path.join(repoRoot, root))) {
      walk(root);
    }
  }

  allFiles.sort();
  vitestFiles.sort();
  nodeTestFiles.sort();
  playwrightFiles.sort();
  sourceFiles.sort();

  return {
    allFiles,
    allFilesSet: new Set(allFiles),
    vitestFiles,
    nodeTestFiles,
    playwrightFiles,
    sourceFiles,
  };
}

export function extractImportSpecifiers(sourceText) {
  const cleaned = stripComments(sourceText);
  const specifiers = new Set();
  const fromClausePattern = /\bfrom\s*['"]([^'"\r\n]+)['"]/g;
  for (const match of cleaned.matchAll(fromClausePattern)) {
    if (match[1]) specifiers.add(match[1]);
  }
  const sideEffectImportPattern = /\bimport\s*['"]([^'"\r\n]+)['"]/g;
  for (const match of cleaned.matchAll(sideEffectImportPattern)) {
    if (match[1]) specifiers.add(match[1]);
  }
  const dynamicPattern = /\b(?:import|require)\s*\(\s*['"]([^'"\r\n]+)['"]\s*\)/g;
  for (const match of cleaned.matchAll(dynamicPattern)) {
    if (match[1]) specifiers.add(match[1]);
  }
  return [...specifiers];
}

function resolveCandidateFile(baseRelNoExt, fileSet) {
  const candidates = [
    baseRelNoExt,
    `${baseRelNoExt}.ts`,
    `${baseRelNoExt}.tsx`,
    `${baseRelNoExt}.mts`,
    `${baseRelNoExt}.mjs`,
    `${baseRelNoExt}.cjs`,
    `${baseRelNoExt}.js`,
    `${baseRelNoExt}/index.ts`,
    `${baseRelNoExt}/index.tsx`,
    `${baseRelNoExt}/index.mjs`,
    `${baseRelNoExt}/index.js`,
  ];
  for (const candidate of candidates) {
    if (fileSet.has(candidate)) return candidate;
  }
  return null;
}

export function resolveImportSpecifier(fromRelFile, specifier, graph, fileSet) {
  if (specifier.startsWith('.')) {
    const fromDir = path.posix.dirname(toPosixPath(fromRelFile));
    const joined = path.posix.normalize(path.posix.join(fromDir, specifier));
    if (fileSet.has(joined)) return { kind: 'local', file: joined };
    const stripped = joined.replace(/\.(js|jsx|mjs|cjs|ts|tsx)$/, '');
    const resolved = resolveCandidateFile(stripped, fileSet);
    return resolved ? { kind: 'local', file: resolved } : null;
  }

  if (specifier.startsWith('/src/')) {
    const owner = findOwningPackage(graph, fromRelFile);
    if (owner) {
      const candidate = `${owner.dir}${specifier}`;
      const resolved = resolveCandidateFile(
        candidate.replace(/\.(js|jsx|mjs|cjs|ts|tsx)$/, ''),
        fileSet,
      );
      if (resolved) return { kind: 'local', file: resolved };
    }
  }

  if (specifier.startsWith('@joy-media/')) {
    for (const alias of graph.aliases) {
      if (specifier === alias.specifier) {
        return {
          kind: 'workspace',
          specifier,
          file: alias.target,
          pkg: findOwningPackage(graph, alias.target)?.name,
        };
      }
      if (specifier.startsWith(`${alias.specifier}/`)) {
        const suffix = specifier.slice(alias.specifier.length + 1);
        const aliasDir = path.posix.dirname(alias.target);
        const candidate = path.posix.join(
          aliasDir,
          suffix.replace(/\.(js|jsx|mjs|cjs|ts|tsx)$/, ''),
        );
        const resolved = resolveCandidateFile(candidate, fileSet);
        if (resolved) {
          return {
            kind: 'workspace',
            specifier,
            file: resolved,
            pkg: findOwningPackage(graph, resolved)?.name,
          };
        }
      }
    }
    const pkgParts = specifier.split('/');
    const pkgName = pkgParts.length >= 2 ? `${pkgParts[0]}/${pkgParts[1]}` : specifier;
    const targetPkg = graph.packagesByName.get(pkgName);
    if (targetPkg) {
      const defaultEntry = `${targetPkg.dir}/src/index.ts`;
      return {
        kind: 'workspace',
        specifier,
        file: fileSet.has(defaultEntry) ? defaultEntry : `${targetPkg.dir}/package.json`,
        pkg: targetPkg.name,
      };
    }
  }

  return null;
}

let cachedEditorChunkClassifier = null;
let cachedEditorChunkRepoRoot = null;

export function loadEditorChunkClassifier(repoRoot = DEFAULT_REPO_ROOT) {
  if (cachedEditorChunkClassifier && cachedEditorChunkRepoRoot === repoRoot) {
    return cachedEditorChunkClassifier;
  }
  const viteConfigPath = path.join(repoRoot, 'apps/editor-web/vite.config.ts');
  if (!fs.existsSync(viteConfigPath)) return () => undefined;
  const source = fs.readFileSync(viteConfigPath, 'utf8');
  const startIdx = source.indexOf('function editorChunk(id: string): string | undefined {');
  if (startIdx >= 0) {
    let depth = 0;
    let bodyStart = -1;
    let endIdx = -1;
    for (let i = startIdx; i < source.length; i += 1) {
      if (source[i] === '{') {
        if (depth === 0) bodyStart = i + 1;
        depth += 1;
      } else if (source[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          endIdx = i;
          break;
        }
      }
    }
    if (bodyStart > 0 && endIdx > bodyStart) {
      const jsBody = source.slice(bodyStart, endIdx);
      try {
        const fn = new Function('id', jsBody);
        cachedEditorChunkClassifier = (relOrAbsPath) => {
          const normalized = `/${toPosixPath(relOrAbsPath).replace(/^\/+/, '')}`;
          return fn(normalized);
        };
        cachedEditorChunkRepoRoot = repoRoot;
        return cachedEditorChunkClassifier;
      } catch {
        // Fallback below if vite.config.ts ever uses non-JS TS syntax inside editorChunk.
      }
    }
  }
  cachedEditorChunkClassifier = () => undefined;
  cachedEditorChunkRepoRoot = repoRoot;
  return cachedEditorChunkClassifier;
}

export function analyzeEditorChunkImpact(relPath, resolvedImports, rawSpecifiers, repoRoot) {
  const posix = toPosixPath(relPath);
  if (!posix.startsWith('apps/editor-web/src/') && !posix.startsWith('packages/')) {
    return null;
  }
  const classify = loadEditorChunkClassifier(repoRoot);
  const chunk = classify(posix) ?? 'editor-entry (default)';
  const importedChunks = new Set();
  const warnings = [];

  for (const spec of rawSpecifiers) {
    if (spec === 'pixi.js' || spec.startsWith('pixi.js/')) {
      importedChunks.add('pixi');
      if (chunk === 'editor-entry (default)' || chunk === 'joy-platform') {
        warnings.push(
          `EAGER_PIXI_STARTUP_RISK: ${posix} (${chunk}) imports ${spec}; bundle-policy forbids Pixi in startup chunks.`,
        );
      }
    }
  }

  for (const imp of resolvedImports) {
    if (!imp?.file) continue;
    const targetChunk = classify(imp.file) ?? 'editor-entry (default)';
    if (targetChunk !== chunk) {
      importedChunks.add(targetChunk);
    }
    if (
      (chunk === 'editor-entry (default)' || chunk === 'joy-platform') &&
      (targetChunk === 'pixi' || targetChunk === 'joy-pixi-runtime')
    ) {
      warnings.push(
        `EAGER_PIXI_STARTUP_RISK: ${posix} (${chunk}) imports ${imp.file} (${targetChunk}); risks eager Pixi startup error.`,
      );
    }
    if (
      chunk === 'joy-platform' &&
      /^apps\/editor-web\/src\/(?:App|[A-Za-z0-9]+Panel)\.tsx$/.test(imp.file)
    ) {
      warnings.push(
        `CHUNK_CYCLE_RISK: joy-platform leaf ${posix} imports shell/panel ${imp.file}; breaks bundle-policy.test.mjs.`,
      );
    }
  }

  return {
    chunk,
    budgetKiB: 640,
    importedChunks: [...importedChunks].sort(),
    warnings,
  };
}

export function findSiblingTestsForSource(
  relFile,
  fileIndex,
  { includeTopicVariants = true, maxVariants = 10 } = {},
) {
  const posix = toPosixPath(relFile);
  const testKind = classifyTestFileKind(posix);
  if (testKind === 'vitest') return { vitest: [posix], nodeTests: [] };
  if (testKind === 'node-test') return { vitest: [], nodeTests: [posix] };

  const dir = path.posix.dirname(posix);
  const base = path.posix.basename(posix).replace(/\.(ts|tsx|mts|cts|mjs|cjs|js)$/, '');
  const vitest = [];
  const nodeTests = [];

  for (const ext of ['ts', 'tsx']) {
    const direct = `${dir}/${base}.test.${ext}`;
    if (fileIndex.allFilesSet.has(direct) && classifyTestFileKind(direct) === 'vitest') {
      vitest.push(direct);
    }
  }
  for (const ext of ['mjs', 'cjs']) {
    const direct = `${dir}/${base}.test.${ext}`;
    if (fileIndex.allFilesSet.has(direct)) {
      nodeTests.push(direct);
    }
  }

  if (includeTopicVariants) {
    const hyphenPrefix = `${dir}/${base}-`;
    const dotPrefix = `${dir}/${base}.`;
    for (const vf of fileIndex.vitestFiles) {
      if (vitest.length >= maxVariants) break;
      if (
        (vf.startsWith(hyphenPrefix) || vf.startsWith(dotPrefix)) &&
        path.posix.dirname(vf) === dir &&
        !vitest.includes(vf)
      ) {
        vitest.push(vf);
      }
    }
    for (const nf of fileIndex.nodeTestFiles) {
      if (nodeTests.length >= maxVariants) break;
      if (
        (nf.startsWith(hyphenPrefix) || nf.startsWith(dotPrefix)) &&
        path.posix.dirname(nf) === dir &&
        !nodeTests.includes(nf)
      ) {
        nodeTests.push(nf);
      }
    }
  }

  return { vitest, nodeTests };
}

export function detectConditionalPolicyGates(relFiles) {
  const vitestGates = new Set();
  const nodeTestGates = new Set();

  for (const raw of relFiles) {
    const posix = toPosixPath(raw);
    if (
      posix === 'apps/editor-web/vite.config.ts' ||
      posix === 'apps/editor-web/bundle-policy.test.mjs' ||
      posix.startsWith('apps/editor-web/src/')
    ) {
      nodeTestGates.add('apps/editor-web/bundle-policy.test.mjs');
    }
    if (
      VERSION_BEARING_PATHS.has(posix) ||
      posix === 'tooling/release/src/version-sources.test.ts'
    ) {
      vitestGates.add('tooling/release/src/version-sources.test.ts');
    }
    if (
      posix.startsWith('ops/self-hosted/') ||
      posix.startsWith('.github/workflows/') ||
      posix === 'tooling/release/src/ci-runner-policy.test.ts'
    ) {
      vitestGates.add('tooling/release/src/ci-runner-policy.test.ts');
    }
  }

  return {
    vitestGates: [...vitestGates].sort(),
    nodeTestGates: [...nodeTestGates].sort(),
  };
}

export function suggestPlaywrightSpecs(relFiles, fileIndex) {
  const hints = new Map();
  const stems = new Set();
  let touchesDesktop = false;
  let touchesEditor = false;
  let touchesSite = false;

  for (const raw of relFiles) {
    const posix = toPosixPath(raw);
    if (classifyTestFileKind(posix) === 'playwright') {
      const config = posix.startsWith('tests/desktop/')
        ? 'playwright.desktop.config.ts'
        : posix.startsWith('apps/site/')
          ? 'playwright.site.config.ts'
          : 'playwright.config.ts';
      const cmd =
        config === 'playwright.config.ts'
          ? `pnpm exec playwright test ${posix} --project=desktop-primary`
          : `pnpm exec playwright test ${posix} --config ${config}`;
      hints.set(posix, { spec: posix, config, command: cmd });
      continue;
    }
    if (posix.startsWith('apps/desktop/')) touchesDesktop = true;
    if (posix.startsWith('apps/editor-web/')) touchesEditor = true;
    if (posix.startsWith('apps/site/') || posix.startsWith('apps/account-web/')) touchesSite = true;

    const base = path.posix
      .basename(posix)
      .replace(/\.test\.(ts|tsx|mjs|cjs)$/, '')
      .replace(/\.(ts|tsx|mts|cts|mjs|cjs|js)$/, '')
      .replace(/Panel$/, '')
      .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
      .toLowerCase();
    for (const token of base.split(/[^a-z0-9]+/)) {
      if (token.length >= 4 && !['index', 'types', 'main', 'test', 'utils'].includes(token)) {
        stems.add(token);
      }
    }
  }

  if (stems.size === 0) return [...hints.values()];

  for (const spec of fileIndex.playwrightFiles) {
    if (hints.size >= 6) break;
    if (!touchesSite && spec.startsWith('apps/site/')) continue;
    if (!touchesDesktop && !touchesEditor && spec.startsWith('tests/')) continue;
    const specLower = path.posix.basename(spec).toLowerCase();
    let matched = false;
    for (const token of stems) {
      if (specLower.includes(token)) {
        matched = true;
        break;
      }
    }
    if (!matched) continue;
    const config = spec.startsWith('tests/desktop/')
      ? 'playwright.desktop.config.ts'
      : spec.startsWith('apps/site/')
        ? 'playwright.site.config.ts'
        : 'playwright.config.ts';
    const cmd =
      config === 'playwright.config.ts'
        ? `pnpm exec playwright test ${spec} --project=desktop-primary`
        : `pnpm exec playwright test ${spec} --config ${config}`;
    hints.set(spec, { spec, config, command: cmd });
  }

  return [...hints.values()];
}

export function analyzeFilesImpact(
  targetRelFiles,
  {
    repoRoot = DEFAULT_REPO_ROOT,
    graph = loadWorkspaceGraph(repoRoot),
    fileIndex = loadRepoFileIndex(repoRoot),
    includeCrossPackage = true,
    maxSiblingFanout = 8,
  } = {},
) {
  const normalizedTargets = [
    ...new Set(
      targetRelFiles
        .map((item) => toPosixPath(item))
        .filter((item) => fs.existsSync(path.join(repoRoot, item))),
    ),
  ];

  const owningPackages = new Set();
  const affectedPackagesClosure = new Set();
  const directVitest = new Set();
  const oneHopVitest = new Set();
  const crossPkgVitest = new Set();
  const directNodeTests = new Set();
  const fileDetails = [];

  // Cache file texts on demand so repeated scans within one invocation read each file at most once.
  const textCache = new Map();
  const readCached = (relFile) => {
    if (textCache.has(relFile)) return textCache.get(relFile);
    let content = '';
    try {
      content = fs.readFileSync(path.join(repoRoot, relFile), 'utf8');
    } catch {
      content = '';
    }
    textCache.set(relFile, content);
    return content;
  };

  for (const target of normalizedTargets) {
    const owner = findOwningPackage(graph, target);
    if (owner) {
      owningPackages.add(owner.name);
      for (const depPkg of owner.reverseClosure) {
        affectedPackagesClosure.add(depPkg);
      }
    }

    const siblings = findSiblingTestsForSource(target, fileIndex);
    for (const vf of siblings.vitest) directVitest.add(vf);
    for (const nf of siblings.nodeTests) directNodeTests.add(nf);

    const isTest = classifyTestFileKind(target) !== null;
    const rawText = /\.(ts|tsx|mts|cts|mjs|cjs|js)$/.test(target) ? readCached(target) : '';
    const rawSpecifiers = rawText ? extractImportSpecifiers(rawText) : [];
    const resolvedImports = rawSpecifiers
      .map((spec) => resolveImportSpecifier(target, spec, graph, fileIndex.allFilesSet))
      .filter(Boolean);

    // If a `.test.mjs` helper's sibling or local import was edited (e.g. scripts/build-worker-exe.mjs).
    const intraPkgImporters = [];
    const crossPkgImporters = [];

    if (!isTest && /\.(ts|tsx|mts|cts|mjs|cjs|js)$/.test(target)) {
      const targetStem = path.posix.basename(target).replace(/\.(ts|tsx|mts|cts|mjs|cjs|js)$/, '');
      const isBarrel = targetStem === 'index';

      // Scan intra-package files for direct 1-hop imports of `target`.
      const intraPrefix = owner ? `${owner.dir}/` : `${path.posix.dirname(target)}/`;
      for (const candidate of fileIndex.allFiles) {
        if (candidate === target || !candidate.startsWith(intraPrefix)) continue;
        const text = readCached(candidate);
        if (!isBarrel && !text.includes(targetStem)) continue;
        const specs = extractImportSpecifiers(text);
        const hitsTarget = specs.some((spec) => {
          if (!spec.startsWith('.') && !spec.startsWith('/src/')) return false;
          const res = resolveImportSpecifier(candidate, spec, graph, fileIndex.allFilesSet);
          return res?.file === target;
        });
        if (!hitsTarget) continue;
        intraPkgImporters.push(candidate);

        const candTestKind = classifyTestFileKind(candidate);
        if (candTestKind === 'vitest') {
          if (
            includeCrossPackage ||
            (!candidate.endsWith('-electron.test.ts') &&
              !candidate.endsWith('.integration.test.ts'))
          ) {
            oneHopVitest.add(candidate);
          }
        } else if (candTestKind === 'node-test') {
          directNodeTests.add(candidate);
        } else if (!isBarrel && intraPkgImporters.length <= maxSiblingFanout) {
          const candBase = path.posix.basename(candidate);
          if (candBase !== 'index.ts' && candBase !== 'ipc-handlers.ts') {
            const impSiblings = findSiblingTestsForSource(candidate, fileIndex, {
              includeTopicVariants: includeCrossPackage,
            });
            for (const vf of impSiblings.vitest) oneHopVitest.add(vf);
            for (const nf of impSiblings.nodeTests) directNodeTests.add(nf);
          }
        }
      }

      // Optional 1-hop cross-package importer discovery across direct `reverseDeps` packages.
      if (includeCrossPackage && owner && owner.reverseDeps.length > 0) {
        const matchingAliases = owner.vitestAliases
          .filter((a) => a.target === target || target === `${owner.dir}/src/index.ts`)
          .map((a) => a.specifier);
        const pkgNeedles = matchingAliases.length > 0 ? matchingAliases : [owner.name];

        for (const revPkgName of owner.reverseDeps) {
          const revPkg = graph.packagesByName.get(revPkgName);
          if (!revPkg) continue;
          const revPrefix = `${revPkg.dir}/`;
          for (const candidate of fileIndex.allFiles) {
            if (!candidate.startsWith(revPrefix)) continue;
            const text = readCached(candidate);
            if (!pkgNeedles.some((needle) => text.includes(needle))) continue;
            const specs = extractImportSpecifiers(text);
            const hitsWorkspace = specs.some((spec) =>
              pkgNeedles.some(
                (needle) =>
                  spec === needle || (needle === owner.name && spec.startsWith(`${needle}/`)),
              ),
            );
            if (!hitsWorkspace) continue;
            crossPkgImporters.push(candidate);
            const candTestKind = classifyTestFileKind(candidate);
            if (candTestKind === 'vitest' && crossPkgVitest.size < 12) {
              crossPkgVitest.add(candidate);
            } else if (candTestKind === 'node-test') {
              directNodeTests.add(candidate);
            } else if (crossPkgVitest.size < 12) {
              const impSiblings = findSiblingTestsForSource(candidate, fileIndex);
              for (const vf of impSiblings.vitest.slice(0, 2)) crossPkgVitest.add(vf);
            }
          }
        }
      }
    }

    const editorChunkInfo = analyzeEditorChunkImpact(
      target,
      resolvedImports,
      rawSpecifiers,
      repoRoot,
    );

    fileDetails.push({
      file: target,
      package: owner?.name ?? null,
      packageDir: owner?.dir ?? null,
      directImports: resolvedImports.map((imp) => imp.file),
      intraPackageImporters: intraPkgImporters,
      crossPackageImporters: crossPkgImporters.slice(0, 25),
      crossPackageImporterCount: crossPkgImporters.length,
      editorChunk: editorChunkInfo,
    });
  }

  const policyGates = detectConditionalPolicyGates(normalizedTargets);
  const playwrightHints = suggestPlaywrightSpecs(normalizedTargets, fileIndex);

  const primaryVitestFiles = [...new Set([...directVitest, ...oneHopVitest])].sort();
  const impactVitestFiles = [
    ...new Set([...primaryVitestFiles, ...crossPkgVitest, ...policyGates.vitestGates]),
  ].sort();
  const allNodeTests = [...new Set([...directNodeTests, ...policyGates.nodeTestGates])].sort();

  return {
    targets: normalizedTargets,
    owningPackages: [...owningPackages].sort(),
    affectedPackagesClosure: [...affectedPackagesClosure].sort(),
    files: fileDetails,
    tests: {
      directVitest: [...directVitest].sort(),
      oneHopVitest: [...oneHopVitest].sort(),
      crossPackageVitest: [...crossPkgVitest].sort(),
      primaryVitest: primaryVitestFiles,
      impactVitest: impactVitestFiles,
      nodeTests: allNodeTests,
      policyGates,
      playwrightHints,
    },
  };
}

export function resolveToolchainRoot(repoRoot = DEFAULT_REPO_ROOT) {
  const localVitest = path.join(repoRoot, 'node_modules/vitest/vitest.mjs');
  if (fs.existsSync(localVitest)) return repoRoot;

  const envRoot = process.env.JOY_NODE_MODULES_ROOT?.trim();
  if (envRoot && fs.existsSync(path.join(envRoot, 'node_modules/vitest/vitest.mjs'))) {
    return path.resolve(envRoot);
  }

  try {
    const currentHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const wtOut = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const entries = [];
    let current = {};
    for (const line of wtOut.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        if (current.worktree) entries.push(current);
        current = { worktree: line.slice('worktree '.length).trim(), head: '' };
      } else if (line.startsWith('HEAD ')) {
        current.head = line.slice('HEAD '.length).trim();
      }
    }
    if (current.worktree) entries.push(current);

    // Prefer a full workspace checkout (having apps/desktop/node_modules too) on the same commit,
    // avoiding ephemeral sibling swarm-* worktrees when a primary workspace exists.
    entries.sort((a, b) => {
      const aFull = fs.existsSync(path.join(a.worktree, 'apps/desktop/node_modules')) ? 0 : 1;
      const bFull = fs.existsSync(path.join(b.worktree, 'apps/desktop/node_modules')) ? 0 : 1;
      if (aFull !== bFull) return aFull - bFull;
      const aEphemeral = a.worktree.includes('antigravity-cli/worktrees') ? 1 : 0;
      const bEphemeral = b.worktree.includes('antigravity-cli/worktrees') ? 1 : 0;
      if (aEphemeral !== bEphemeral) return aEphemeral - bEphemeral;
      const aMatch = a.head === currentHead ? 0 : 1;
      const bMatch = b.head === currentHead ? 0 : 1;
      return aMatch - bMatch;
    });

    for (const entry of entries) {
      if (fs.existsSync(path.join(entry.worktree, 'node_modules/vitest/vitest.mjs'))) {
        return path.resolve(entry.worktree);
      }
    }
  } catch {
    // Fall back to repoRoot if git worktree query fails.
  }

  return repoRoot;
}

export function getGitChangedFiles(repoRoot = DEFAULT_REPO_ROOT, sinceRef = undefined) {
  const files = new Set();
  try {
    const statusOut = execFileSync('git', ['status', '--porcelain', '-z', '-uall'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const tokens = statusOut.split('\0').filter(Boolean);
    for (let i = 0; i < tokens.length; i += 1) {
      const entry = tokens[i];
      if (entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const filePath = entry.slice(3);
      if (xy.includes('R') || xy.includes('C')) {
        i += 1;
      }
      if (xy.includes('D')) continue;
      const posix = toPosixPath(filePath);
      if (fs.existsSync(path.join(repoRoot, posix))) {
        files.add(posix);
      }
    }
  } catch {
    // Ignore git errors if outside git repo.
  }

  if (sinceRef) {
    try {
      const diffOut = execFileSync('git', ['diff', '--name-only', '-z', `${sinceRef}...HEAD`], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      for (const item of diffOut.split('\0').filter(Boolean)) {
        const posix = toPosixPath(item);
        if (fs.existsSync(path.join(repoRoot, posix))) {
          files.add(posix);
        }
      }
    } catch {
      // Fallback to two-dot diff if ref is not an ancestor.
      try {
        const diffOut = execFileSync('git', ['diff', '--name-only', '-z', sinceRef], {
          cwd: repoRoot,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        for (const item of diffOut.split('\0').filter(Boolean)) {
          const posix = toPosixPath(item);
          if (fs.existsSync(path.join(repoRoot, posix))) {
            files.add(posix);
          }
        }
      } catch {
        // Ignore invalid ref.
      }
    }
  }

  return [...files].sort();
}

function findLineMatches(sourceText, needle) {
  if (!sourceText.includes(needle)) return [];
  const lines = sourceText.split(/\r?\n/);
  const hits = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].includes(needle)) {
      hits.push({ line: i + 1, preview: lines[i].trim().slice(0, 120) });
    }
  }
  return hits;
}

export function traceDesktopIpc(repoRoot = DEFAULT_REPO_ROOT, query = '') {
  const ipcTsRel = 'apps/desktop/src/ipc.ts';
  const preloadChannelsRel = 'apps/desktop/src/preload/ipc-channels.cjs';
  const preloadRel = 'apps/desktop/src/preload/preload.cjs';

  const ipcTsText = fs.existsSync(path.join(repoRoot, ipcTsRel))
    ? fs.readFileSync(path.join(repoRoot, ipcTsRel), 'utf8')
    : '';
  const preloadChannelsText = fs.existsSync(path.join(repoRoot, preloadChannelsRel))
    ? fs.readFileSync(path.join(repoRoot, preloadChannelsRel), 'utf8')
    : '';
  const preloadText = fs.existsSync(path.join(repoRoot, preloadRel))
    ? fs.readFileSync(path.join(repoRoot, preloadRel), 'utf8')
    : '';

  // Extract exported channel constants (`export const FOO_CHANNEL = 'desktop....'`)
  const constantToValue = new Map();
  const valueToConstant = new Map();
  const constRegex = /export\s+const\s+([A-Z0-9_]+)\s*=\s*['"]([^'"]+)['"]/g;
  for (const m of ipcTsText.matchAll(constRegex)) {
    constantToValue.set(m[1], m[2]);
    valueToConstant.set(m[2], m[1]);
  }

  // Extract allowlisted IPC_CHANNELS from ipc.ts
  const arrayMatch = ipcTsText.match(
    /export\s+const\s+IPC_CHANNELS\s*=\s*\[([\s\S]*?)\]\s*as\s+const/,
  );
  const channels = [];
  if (arrayMatch) {
    for (const tokenMatch of arrayMatch[1].matchAll(/(?:'([^']+)'|"([^"]+)"|\b([A-Z0-9_]+)\b)/g)) {
      const literal = tokenMatch[1] ?? tokenMatch[2];
      const ident = tokenMatch[3];
      if (literal) channels.push(literal);
      else if (ident && constantToValue.has(ident)) channels.push(constantToValue.get(ident));
    }
  }

  // Extract preload custom joyDesktop bridge methods & custom ipcRenderer channels
  const preloadBridgeMethods = [];
  const preloadLines = preloadText.split(/\r?\n/);
  let inExpose = false;
  for (let i = 0; i < preloadLines.length; i += 1) {
    const line = preloadLines[i];
    if (line.includes("contextBridge.exposeInMainWorld('joyDesktop'")) inExpose = true;
    if (!inExpose) continue;
    const methodMatch = line.match(/^\s*(?:async\s+)?([a-zA-Z][a-zA-Z0-9_]*)\s*\(/);
    if (methodMatch && !['if', 'for', 'while', 'catch', 'return'].includes(methodMatch[1])) {
      preloadBridgeMethods.push({
        method: methodMatch[1],
        location: `${preloadRel}:${i + 1}`,
      });
    }
  }

  const namespaces = new Map();
  for (const ch of channels) {
    const parts = ch.split('.');
    const ns = parts.length >= 2 ? `${parts[0]}.${parts[1]}` : ch;
    namespaces.set(ns, (namespaces.get(ns) ?? 0) + 1);
  }

  const trimmedQuery = String(query ?? '')
    .trim()
    .toLowerCase();
  if (!trimmedQuery) {
    return {
      mode: 'summary',
      totalAllowlistedChannels: channels.length,
      exportedConstants: [...constantToValue.entries()].map(([name, value]) => ({ name, value })),
      namespaces: [...namespaces.entries()]
        .map(([namespace, count]) => ({ namespace, count }))
        .sort((a, b) => b.count - a.count || a.namespace.localeCompare(b.namespace)),
      preloadBridgeMethods: [
        { method: 'invoke(channel, payload)', location: `${preloadRel}:152` },
        ...preloadBridgeMethods,
      ],
      keyFiles: [
        ipcTsRel,
        preloadChannelsRel,
        preloadRel,
        'apps/desktop/src/main/ipc-handlers.ts',
        'apps/desktop/src/main/media-channel.ts',
        'apps/desktop/src/main/electron-entry.ts',
      ],
    };
  }

  const matchedChannels = channels.filter((ch) => {
    if (ch.toLowerCase().includes(trimmedQuery)) return true;
    const alias = valueToConstant.get(ch);
    return alias ? alias.toLowerCase().includes(trimmedQuery) : false;
  });

  const matchedEvents = [...constantToValue.entries()]
    .filter(
      ([name, value]) =>
        !channels.includes(value) &&
        (name.toLowerCase().includes(trimmedQuery) || value.toLowerCase().includes(trimmedQuery)),
    )
    .map(([, value]) => value);

  const matchedPreloadMethods = preloadBridgeMethods.filter((m) =>
    m.method.toLowerCase().includes(trimmedQuery),
  );

  const targetChannels = [...new Set([...matchedChannels, ...matchedEvents])].slice(0, 25);
  const fileIndex = loadRepoFileIndex(repoRoot, ['apps']);
  const desktopFiles = fileIndex.allFiles.filter((f) => f.startsWith('apps/desktop/src/'));
  const editorFiles = fileIndex.allFiles.filter((f) => f.startsWith('apps/editor-web/src/'));

  const textCache = new Map();
  const readCached = (rel) => {
    if (textCache.has(rel)) return textCache.get(rel);
    const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    textCache.set(rel, content);
    return content;
  };

  const results = targetChannels.map((channel) => {
    const constantName = valueToConstant.get(channel) ?? null;
    const needles = constantName ? [channel, constantName] : [channel];
    // For MEDIA_CHANNELS (`desktop.media.*`), media-channel.ts often dispatches on suffix or channel string.
    const ipcContractLocs = [];
    for (const needle of needles) {
      for (const hit of findLineMatches(ipcTsText, needle)) {
        ipcContractLocs.push(`${ipcTsRel}:${hit.line}`);
      }
    }

    const preloadLocs = [];
    for (const hit of findLineMatches(preloadChannelsText, channel)) {
      preloadLocs.push(`${preloadChannelsRel}:${hit.line}`);
    }
    for (const needle of needles) {
      for (const hit of findLineMatches(preloadText, needle)) {
        preloadLocs.push(`${preloadRel}:${hit.line}`);
      }
    }

    const mainHandlers = [];
    const matchedMainFiles = new Set();
    const tests = [];
    for (const df of desktopFiles) {
      if (df === ipcTsRel || df.startsWith('apps/desktop/src/preload/')) continue;
      const isTest = df.includes('.test.');
      const content = readCached(df);
      for (const needle of needles) {
        const hits = findLineMatches(content, needle);
        for (const hit of hits) {
          const loc = `${df}:${hit.line}`;
          if (isTest) tests.push(loc);
          else {
            mainHandlers.push(loc);
            matchedMainFiles.add(df);
          }
        }
      }
    }

    // If a main handler file delegates to a dedicated module or has a sibling unit test, include it.
    for (const mainFile of matchedMainFiles) {
      const stem = mainFile.replace(/\.ts$/, '');
      const siblingTest = `${stem}.test.ts`;
      if (desktopFiles.includes(siblingTest) && !tests.some((t) => t.startsWith(siblingTest))) {
        tests.push(`${siblingTest}:1`);
      }
    }

    const rendererCallers = [];
    for (const ef of editorFiles) {
      const isTest = ef.includes('.test.');
      const content = readCached(ef);
      const hits = findLineMatches(content, channel);
      for (const hit of hits) {
        const loc = `${ef}:${hit.line}`;
        if (isTest) tests.push(loc);
        else rendererCallers.push(loc);
      }
    }

    return {
      channel,
      constantName,
      family: channel.startsWith('desktop.acp.')
        ? 'acp'
        : channel.startsWith('desktop.telegram.')
          ? 'telegram'
          : channel.startsWith('desktop.stock.')
            ? 'stock'
            : channel.startsWith('desktop.joy-code.')
              ? 'joy-code'
              : channel.startsWith('desktop.media.')
                ? 'media'
                : 'core',
      contract: [...new Set(ipcContractLocs)],
      preload: [...new Set(preloadLocs)],
      mainHandlers: [...new Set(mainHandlers)].slice(0, 12),
      rendererCallers: [...new Set(rendererCallers)].slice(0, 12),
      tests: [...new Set(tests)].slice(0, 12),
    };
  });

  // Also trace preload custom method callers if query matched a preload bridge method (e.g. voiceover, onAcpStreamEvent)
  const preloadMethodTraces = matchedPreloadMethods.map((pm) => {
    const callers = [];
    const tests = [];
    for (const f of [...desktopFiles, ...editorFiles]) {
      const content = readCached(f);
      for (const hit of findLineMatches(content, pm.method)) {
        const loc = `${f}:${hit.line}`;
        if (f.includes('.test.')) tests.push(loc);
        else callers.push(loc);
      }
    }
    return {
      method: `joyDesktop.${pm.method}`,
      preloadLocation: pm.location,
      callers: [...new Set(callers)].slice(0, 10),
      tests: [...new Set(tests)].slice(0, 10),
    };
  });

  return {
    mode: 'trace',
    query,
    totalMatchedChannels: matchedChannels.length + matchedEvents.length,
    truncated: matchedChannels.length + matchedEvents.length > targetChannels.length,
    channels: results,
    preloadMethods: preloadMethodTraces,
  };
}
