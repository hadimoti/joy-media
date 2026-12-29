#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKSPACE_BUCKETS = ['apps', 'packages', 'tooling'];

const ROOT_ESCALATION_FILES = new Set([
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.base.json',
  'tsconfig.json',
]);

const IGNORED_PATH_PREFIXES = [
  '.agent/',
  '.auth/',
  '.claude/',
  '.codegraph/',
  '.codex-remote-attachments/',
  '.git/',
  '.kilo/',
  '.scratchpad/',
  '.superpowers/',
  '.task/',
  '.vscode/',
  'apps/desktop/renderer/',
  'apps/worker/bin/',
  'coverage/',
  'downloads/',
  'node_modules/',
  'playwright-report/',
  'playwright/.cache/',
  'test-output/',
  'test-results/',
  'tmp/',
];

const DIRECT_NODE_POST_STEP_RE = /^(?:tsc\s+-b\s*&&\s*)?node\s+([^|&;<>()$`]+)$/;
const USES_TSC_BUILD_RE = /(?:^|\s|&&\s*)tsc\s+-b(?:\s|$|&&)/;
const DOC_ONLY_FILE_RE = /\.(?:md|mdx)$/i;
const TEST_ONLY_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;

/**
 * Strip `//` and block comments plus trailing commas so `tsconfig.json` (JSONC)
 * and `package.json` parse with zero external dependencies.
 */
export function parseJsonc(source) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return JSON.parse(out.replace(/,\s*([}\]])/g, '$1'));
}

export function normalizeRepoPath(repoRoot, rawPath) {
  const trimmed = String(rawPath).trim();
  if (!trimmed) return '';
  const candidate = trimmed.replace(/\\/g, '/');
  const rootPosix = resolve(repoRoot).replace(/\\/g, '/');
  if (candidate.toLowerCase().startsWith(`${rootPosix.toLowerCase()}/`)) {
    return candidate.slice(rootPosix.length + 1).replace(/^\.\//, '');
  }
  const absCandidate = resolve(repoRoot, trimmed);
  const rel = relative(resolve(repoRoot), absCandidate).replace(/\\/g, '/');
  if (!rel.startsWith('../') && rel !== '..') {
    return rel.replace(/^\.\//, '');
  }
  return candidate.replace(/^\.\//, '');
}

export function isIgnoredPath(relPath) {
  if (!relPath) return true;
  if (relPath.endsWith('.tsbuildinfo')) return true;
  if (relPath === 'worker_output.txt') return true;
  for (const prefix of IGNORED_PATH_PREFIXES) {
    if (relPath.startsWith(prefix)) return true;
  }
  if (/^test-results-[^/]+\//.test(relPath)) return true;
  const segments = relPath.split('/');
  if (
    segments.includes('node_modules') ||
    segments.includes('dist') ||
    segments.includes('dist-types')
  ) {
    return true;
  }
  return false;
}

function computeTopologicalOrder(packages) {
  const visited = new Set();
  const visiting = new Set();
  const order = [];
  const sortedDirs = [...packages.keys()].sort();

  function visit(dir) {
    if (visited.has(dir)) return;
    if (visiting.has(dir)) {
      throw new Error(`Cycle detected in workspace dependency graph at ${dir}`);
    }
    visiting.add(dir);
    const node = packages.get(dir);
    if (node) {
      const sortedDeps = [...node.deps].sort();
      for (const dep of sortedDeps) {
        if (packages.has(dep)) visit(dep);
      }
    }
    visiting.delete(dir);
    visited.add(dir);
    order.push(dir);
  }

  for (const dir of sortedDirs) {
    visit(dir);
  }
  return order;
}

function classifyPostStep(pkg) {
  const script = pkg.buildScript;
  if (!script || script.trim() === 'tsc -b') return null;
  if (script.trim() === 'vite build') {
    return {
      dir: pkg.dir,
      name: pkg.name,
      kind: 'vite-build',
      label: `${pkg.dir}: vite build`,
      args: ['build'],
    };
  }
  const directMatch = DIRECT_NODE_POST_STEP_RE.exec(script.trim());
  if (directMatch) {
    const rawArgs = directMatch[1]
      .trim()
      .split(/\s+/)
      .map((token) => token.replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);
    if (rawArgs.length > 0) {
      return {
        dir: pkg.dir,
        name: pkg.name,
        kind: 'node-script',
        label: `${pkg.dir}: node ${rawArgs.join(' ')}`,
        args: rawArgs,
      };
    }
  }
  return {
    dir: pkg.dir,
    name: pkg.name,
    kind: 'pnpm-filter',
    label: `${pkg.dir}: pnpm --filter ${pkg.name} build`,
    args: ['--filter', pkg.name, 'build'],
  };
}

/**
 * Load the unified workspace graph (`package.json` `@joy-media/*` dependencies
 * unioned with `tsconfig.json` `references` and cross-package build-script paths).
 */
export function loadWorkspaceGraph(repoRoot) {
  const resolvedRoot = resolve(repoRoot);
  const rootTsPath = join(resolvedRoot, 'tsconfig.json');
  const rootTs = existsSync(rootTsPath) ? parseJsonc(readFileSync(rootTsPath, 'utf8')) : {};
  const rootRefs = new Set(
    (rootTs.references ?? []).map((ref) =>
      posix.normalize(String(ref.path).replace(/\\/g, '/')).replace(/^\.\//, ''),
    ),
  );

  const rawEntries = [];
  const nameToDir = new Map();
  const shortNameToDirs = new Map();

  for (const bucket of WORKSPACE_BUCKETS) {
    const bucketDir = join(resolvedRoot, bucket);
    if (!existsSync(bucketDir)) continue;
    for (const entry of readdirSync(bucketDir).sort()) {
      const fullDir = join(bucketDir, entry);
      let st;
      try {
        st = statSync(fullDir);
      } catch {
        continue;
      }
      if (!st.isDirectory()) continue;
      const pkgJsonPath = join(fullDir, 'package.json');
      if (!existsSync(pkgJsonPath)) continue;
      const pkgJson = parseJsonc(readFileSync(pkgJsonPath, 'utf8'));
      const tsconfigPath = join(fullDir, 'tsconfig.json');
      const tsconfig = existsSync(tsconfigPath)
        ? parseJsonc(readFileSync(tsconfigPath, 'utf8'))
        : null;
      const relDir = `${bucket}/${entry}`;
      const pkgName = pkgJson.name ?? relDir;
      const shortName = pkgName.startsWith('@joy-media/')
        ? pkgName.slice('@joy-media/'.length)
        : entry;

      nameToDir.set(pkgName, relDir);
      const existingShort = shortNameToDirs.get(shortName) ?? [];
      existingShort.push(relDir);
      shortNameToDirs.set(shortName, existingShort);

      rawEntries.push({
        dir: relDir,
        name: pkgName,
        shortName,
        pkgJson,
        tsconfig,
      });
    }
  }

  const packages = new Map();
  for (const item of rawEntries) {
    const { dir, name, shortName, pkgJson, tsconfig } = item;
    const allDepNames = Object.keys({
      ...pkgJson.dependencies,
      ...pkgJson.devDependencies,
      ...pkgJson.peerDependencies,
      ...pkgJson.optionalDependencies,
    });
    const pkgDeps = [];
    for (const depName of allDepNames) {
      const targetDir = nameToDir.get(depName);
      if (targetDir && targetDir !== dir) pkgDeps.push(targetDir);
    }

    const tsRefs = [];
    for (const ref of tsconfig?.references ?? []) {
      if (!ref?.path) continue;
      const normRef = posix.normalize(posix.join(dir, String(ref.path).replace(/\\/g, '/')));
      const refDir = normRef.endsWith('/tsconfig.json')
        ? normRef.slice(0, -'/tsconfig.json'.length)
        : normRef;
      if (refDir !== dir) tsRefs.push(refDir);
    }

    const buildScript = pkgJson.scripts?.build ?? null;
    const scriptDeps = [];
    if (buildScript) {
      for (const match of buildScript.matchAll(/\.\.\/([A-Za-z0-9._-]+)\//g)) {
        const siblingDir = posix.normalize(posix.join(dir, '..', match[1]));
        if (siblingDir !== dir && rawEntries.some((entry) => entry.dir === siblingDir)) {
          scriptDeps.push(siblingDir);
        }
      }
    }

    const deps = new Set([...pkgDeps, ...tsRefs, ...scriptDeps]);
    const hasTsconfig = tsconfig !== null;
    const inRootTsconfig = rootRefs.has(dir);
    const usesTscBuild = Boolean(buildScript && USES_TSC_BUILD_RE.test(buildScript));
    const rawOutDir = tsconfig?.compilerOptions?.outDir ?? 'dist';
    const tsOutDir = posix.normalize(posix.join(dir, String(rawOutDir).replace(/\\/g, '/')));

    const node = {
      dir,
      name,
      shortName,
      buildScript,
      hasTsconfig,
      inRootTsconfig,
      usesTscBuild,
      supportsCompositeTsc: usesTscBuild || inRootTsconfig,
      tsOutDir,
      pkgDeps,
      tsRefs,
      scriptDeps,
      deps,
      reverseDeps: new Set(),
      postStep: null,
    };
    node.postStep = classifyPostStep(node);
    packages.set(dir, node);
  }

  // Filter any dangling reference to non-workspace dirs and populate reverseDeps.
  for (const [dir, node] of packages) {
    for (const dep of [...node.deps]) {
      const target = packages.get(dep);
      if (!target) {
        node.deps.delete(dep);
      } else {
        target.reverseDeps.add(dir);
      }
    }
  }

  const topologicalOrder = computeTopologicalOrder(packages);
  return {
    repoRoot: resolvedRoot,
    packages,
    nameToDir,
    shortNameToDirs,
    rootTsRefs: [...rootRefs],
    topologicalOrder,
  };
}

export function resolvePackageQuery(graph, rawQuery) {
  const query = String(rawQuery).trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!query) throw new Error('Empty --pkg query');
  if (graph.packages.has(query)) return query;
  const byName = graph.nameToDir.get(query);
  if (byName) return byName;
  const prefixed = graph.nameToDir.get(`@joy-media/${query}`);
  if (prefixed) return prefixed;
  const byShort = graph.shortNameToDirs.get(query);
  if (byShort && byShort.length === 1) return byShort[0];
  if (byShort && byShort.length > 1) {
    throw new Error(`Ambiguous package query "${rawQuery}": matches ${byShort.join(', ')}`);
  }
  throw new Error(`Unknown workspace package "${rawQuery}"`);
}

function parseGitStatusPorcelainZ(buffer) {
  const text = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer);
  const tokens = text.split('\0');
  const files = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const pathPart = entry.slice(3);
    if (pathPart) files.push(pathPart);
    // In `-z` porcelain v1, rename/copy entries carry the source path in the next NUL token.
    if (status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') {
      const origPath = tokens[i + 1];
      if (origPath) files.push(origPath);
      i += 1;
    }
  }
  return files;
}

function parseNulList(buffer) {
  const text = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer);
  return text.split('\0').filter(Boolean);
}

export function collectGitChangedFiles(repoRoot, options = {}) {
  const { baseRef = null, execGit } = options;
  const runGit =
    execGit ??
    ((args) =>
      execFileSync('git', args, {
        cwd: repoRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 16 * 1024 * 1024,
      }));

  const collected = new Set();
  const statusOut = runGit(['status', '--porcelain=v1', '-z', '-uall']);
  for (const file of parseGitStatusPorcelainZ(statusOut)) {
    collected.add(normalizeRepoPath(repoRoot, file));
  }

  if (baseRef) {
    for (const range of [`${baseRef}...HEAD`, baseRef]) {
      try {
        const diffOut = runGit(['diff', '--name-only', '-z', range]);
        for (const file of parseNulList(diffOut)) {
          collected.add(normalizeRepoPath(repoRoot, file));
        }
      } catch {
        // Fallback when `baseRef...HEAD` has no merge-base in shallow clones.
      }
    }
  }

  return [...collected].filter(Boolean).sort();
}

function findOwningPackageDir(graph, relPath) {
  const parts = relPath.split('/');
  if (parts.length < 2) return null;
  const candidate = `${parts[0]}/${parts[1]}`;
  return graph.packages.has(candidate) ? candidate : null;
}

function collectReverseClosure(graph, startDirs) {
  const visited = new Set(startDirs);
  const queue = [...startDirs];
  while (queue.length > 0) {
    const cur = queue.shift();
    const node = graph.packages.get(cur);
    if (!node) continue;
    for (const dependent of node.reverseDeps) {
      if (!visited.has(dependent)) {
        visited.add(dependent);
        queue.push(dependent);
      }
    }
  }
  return visited;
}

function collectUpstreamClosure(graph, startDirs) {
  const visited = new Set();
  const queue = [...startDirs];
  while (queue.length > 0) {
    const cur = queue.shift();
    const node = graph.packages.get(cur);
    if (!node) continue;
    for (const dep of node.deps) {
      if (!visited.has(dep)) {
        visited.add(dep);
        queue.push(dep);
      }
    }
  }
  return visited;
}

/**
 * Pure deterministic planner for `build`, `typecheck`, and `plan`.
 */
export function resolveBuildPlan(graph, options = {}) {
  const {
    mode = 'build',
    all = false,
    only = false,
    pkgQueries = [],
    changedFiles = [],
    outputExists = (relOutDir) => existsSync(join(graph.repoRoot, relOutDir)),
  } = options;

  if (mode !== 'build' && mode !== 'typecheck' && mode !== 'plan') {
    throw new Error(`Unsupported mode "${mode}" (expected build, typecheck, or plan)`);
  }

  const effectiveMode = mode === 'plan' ? 'build' : mode;
  const relevantFiles = [];
  const ignoredFiles = [];
  const propagatingDirty = new Set();
  const testOnlyCandidates = new Set();
  let escalatedToAll = Boolean(all);
  let escalationReason = all ? 'explicit --all' : null;

  for (const rawFile of changedFiles) {
    const relFile = normalizeRepoPath(graph.repoRoot, rawFile);
    if (!relFile || isIgnoredPath(relFile)) {
      if (relFile) ignoredFiles.push(relFile);
      continue;
    }
    relevantFiles.push(relFile);

    if (ROOT_ESCALATION_FILES.has(relFile)) {
      escalatedToAll = true;
      escalationReason = escalationReason ?? `root config changed: ${relFile}`;
      continue;
    }

    const pkgDir = findOwningPackageDir(graph, relFile);
    if (!pkgDir) continue;

    const relInsidePkg = relFile.slice(pkgDir.length + 1);
    const baseName = posix.basename(relInsidePkg);
    if (DOC_ONLY_FILE_RE.test(baseName) || /^LICENSE(?:\..+)?$/i.test(baseName)) {
      continue;
    }
    if (
      TEST_ONLY_FILE_RE.test(baseName) &&
      baseName !== 'package.json' &&
      !baseName.startsWith('tsconfig')
    ) {
      testOnlyCandidates.add(pkgDir);
      continue;
    }
    propagatingDirty.add(pkgDir);
  }

  for (const query of pkgQueries) {
    propagatingDirty.add(resolvePackageQuery(graph, query));
  }

  const localOnlyDirty = new Set(
    [...testOnlyCandidates].filter((dir) => !propagatingDirty.has(dir)),
  );

  const topoIndex = new Map(graph.topologicalOrder.map((dir, idx) => [dir, idx]));
  const sortTopo = (dirs) =>
    [...dirs].sort((a, b) => (topoIndex.get(a) ?? 0) - (topoIndex.get(b) ?? 0));

  const buildClosureSet = escalatedToAll
    ? new Set(graph.topologicalOrder)
    : only
      ? new Set(propagatingDirty)
      : collectReverseClosure(graph, propagatingDirty);

  const allAffectedSet = new Set([...buildClosureSet, ...localOnlyDirty]);

  // Determine `tsc -b` composite targets and any `--noEmit` standalone tsconfig targets.
  const tscTargetSet = new Set();
  const noEmitTargetSet = new Set();

  for (const dir of allAffectedSet) {
    const pkg = graph.packages.get(dir);
    if (!pkg) continue;
    if (pkg.supportsCompositeTsc) {
      tscTargetSet.add(dir);
    } else if (
      effectiveMode === 'typecheck' &&
      pkg.hasTsconfig &&
      !escalatedToAll &&
      (propagatingDirty.has(dir) || localOnlyDirty.has(dir))
    ) {
      noEmitTargetSet.add(dir);
    }
  }

  // Cold-tree safety: if any upstream workspace package in `deps` lacks its compiled `outDir`
  // on disk (including deps missing from `tsconfig.json` `references`), prepend it to `tscTargets`.
  const missingUpstreamTsc = [];
  const upstreamDeps = collectUpstreamClosure(graph, allAffectedSet);
  for (const upstreamDir of sortTopo(upstreamDeps)) {
    const upstreamPkg = graph.packages.get(upstreamDir);
    if (!upstreamPkg || !upstreamPkg.usesTscBuild) continue;
    if (!tscTargetSet.has(upstreamDir) && !outputExists(upstreamPkg.tsOutDir)) {
      tscTargetSet.add(upstreamDir);
      missingUpstreamTsc.push(upstreamDir);
    }
  }

  const tscTargets = sortTopo(tscTargetSet);
  const noEmitTargets = sortTopo(noEmitTargetSet);

  const postSteps = [];
  if (effectiveMode === 'build') {
    for (const dir of sortTopo(buildClosureSet)) {
      const pkg = graph.packages.get(dir);
      if (pkg?.postStep) {
        postSteps.push(pkg.postStep);
      }
    }
  }

  const noop = tscTargets.length === 0 && noEmitTargets.length === 0 && postSteps.length === 0;

  return {
    mode,
    effectiveMode,
    all: escalatedToAll,
    escalationReason,
    only,
    noop,
    changedFiles: relevantFiles,
    ignoredFiles,
    dirtyPackages: sortTopo([...propagatingDirty, ...localOnlyDirty]),
    propagatingDirty: sortTopo(propagatingDirty),
    localOnlyDirty: sortTopo(localOnlyDirty),
    affectedPackages: sortTopo(allAffectedSet),
    missingUpstreamTsc,
    tscTargets,
    noEmitTargets,
    postSteps,
  };
}

export function parseCliArgs(argv) {
  let mode = 'build';
  let modeExplicit = false;
  let all = false;
  let changed = false;
  let only = false;
  let dryRun = false;
  let json = false;
  let help = false;
  let sequential = false;
  let baseRef = null;
  const pkgQueries = [];
  const files = [];

  const splitList = (val) =>
    String(val)
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (!modeExplicit && (arg === 'build' || arg === 'typecheck' || arg === 'plan')) {
      mode = arg;
      modeExplicit = true;
      if (arg === 'plan') dryRun = true;
      continue;
    }
    if (arg === '--all' || arg === '-a') {
      all = true;
    } else if (arg === '--changed') {
      changed = true;
    } else if (arg === '--only' || arg === '--no-dependents') {
      only = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--sequential') {
      sequential = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--base' || arg === '--since') {
      const val = argv[i + 1];
      if (!val || val.startsWith('--')) throw new Error(`Missing git ref after ${arg}`);
      baseRef = val;
      i += 1;
    } else if (arg.startsWith('--base=') || arg.startsWith('--since=')) {
      baseRef = arg.slice(arg.indexOf('=') + 1).trim();
      if (!baseRef) throw new Error(`Missing git ref in ${arg}`);
    } else if (arg === '--pkg' || arg === '--package' || arg === '-p') {
      const val = argv[i + 1];
      if (!val || val === '--') throw new Error(`Missing package name after ${arg}`);
      pkgQueries.push(...splitList(val));
      i += 1;
    } else if (arg.startsWith('--pkg=') || arg.startsWith('--package=')) {
      pkgQueries.push(...splitList(arg.slice(arg.indexOf('=') + 1)));
    } else if (arg === '--files' || arg === '--file') {
      const val = argv[i + 1];
      if (!val || val === '--') throw new Error(`Missing file list after ${arg}`);
      files.push(...splitList(val));
      i += 1;
    } else if (arg.startsWith('--files=') || arg.startsWith('--file=')) {
      files.push(...splitList(arg.slice(arg.indexOf('=') + 1)));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const useGitChanges =
    changed || (!all && pkgQueries.length === 0 && files.length === 0) || Boolean(baseRef);

  return {
    mode,
    all,
    changed: useGitChanges,
    only,
    dryRun,
    json,
    help,
    sequential,
    baseRef,
    pkgQueries,
    files,
  };
}

function spawnStep({ cmd, args, cwd, quietStdout }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const started = performance.now();
    const useShell = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(cmd);
    const child = spawn(cmd, args, {
      cwd,
      shell: useShell,
      stdio: quietStdout ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      env: process.env,
    });
    const outChunks = [];
    const errChunks = [];
    if (quietStdout) {
      child.stdout?.on('data', (chunk) => outChunks.push(chunk));
      child.stderr?.on('data', (chunk) => errChunks.push(chunk));
    }
    child.on('error', (err) => rejectPromise(err));
    child.on('close', (code) => {
      resolvePromise({
        exitCode: code ?? 1,
        durationMs: Math.round(performance.now() - started),
        stdout: quietStdout ? Buffer.concat(outChunks).toString('utf8') : '',
        stderr: quietStdout ? Buffer.concat(errChunks).toString('utf8') : '',
      });
    });
  });
}

function resolveTscInvocation(repoRoot, tscArgs) {
  const localTsc = join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
  if (existsSync(localTsc)) {
    return { cmd: process.execPath, args: [localTsc, ...tscArgs] };
  }
  const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  return { cmd: pnpmCmd, args: ['exec', 'tsc', ...tscArgs] };
}

function resolvePostStepInvocation(repoRoot, step) {
  const pkgCwd = join(repoRoot, step.dir);
  if (step.kind === 'node-script') {
    return { cmd: process.execPath, args: step.args, cwd: pkgCwd };
  }
  if (step.kind === 'vite-build') {
    const pkgVite = join(pkgCwd, 'node_modules', 'vite', 'bin', 'vite.js');
    const rootVite = join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js');
    const viteBin = existsSync(pkgVite) ? pkgVite : existsSync(rootVite) ? rootVite : null;
    if (viteBin) {
      return { cmd: process.execPath, args: [viteBin, ...step.args], cwd: pkgCwd };
    }
    const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
    return { cmd: pnpmCmd, args: ['--filter', step.name, 'build'], cwd: repoRoot };
  }
  const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  return { cmd: pnpmCmd, args: step.args, cwd: repoRoot };
}

async function runBoundedPool(items, concurrency, workerFn) {
  const results = new Array(items.length);
  let nextIndex = 0;
  let aborted = false;

  async function worker() {
    while (!aborted) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= items.length) return;
      const res = await workerFn(items[idx], idx);
      results[idx] = res;
      if (res.exitCode !== 0) {
        aborted = true;
        return;
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  await Promise.all(workers);
  return results.filter(Boolean);
}

export async function executeBuildPlan(graph, plan, options = {}) {
  const { dryRun = false, quietStdout = false, sequential = false, runner = spawnStep } = options;
  const started = performance.now();
  const stepResults = [];

  if (dryRun || plan.mode === 'plan' || plan.noop) {
    return {
      ok: true,
      exitCode: 0,
      dryRun: dryRun || plan.mode === 'plan',
      elapsedMs: Math.round(performance.now() - started),
      stepResults,
    };
  }

  if (plan.tscTargets.length > 0) {
    const tscArgs =
      plan.all && plan.tscTargets.length === graph.rootTsRefs.length
        ? ['-b']
        : ['-b', ...plan.tscTargets];
    const inv = resolveTscInvocation(graph.repoRoot, tscArgs);
    const res = await runner({
      cmd: inv.cmd,
      args: inv.args,
      cwd: graph.repoRoot,
      quietStdout,
    });
    stepResults.push({
      id: 'tsc-b',
      label: `tsc -b (${plan.tscTargets.length} project${plan.tscTargets.length === 1 ? '' : 's'})`,
      ...res,
    });
    if (res.exitCode !== 0) {
      return {
        ok: false,
        exitCode: res.exitCode,
        dryRun: false,
        elapsedMs: Math.round(performance.now() - started),
        stepResults,
      };
    }
  }

  for (const dir of plan.noEmitTargets) {
    const inv = resolveTscInvocation(graph.repoRoot, ['-p', `${dir}/tsconfig.json`, '--noEmit']);
    const res = await runner({
      cmd: inv.cmd,
      args: inv.args,
      cwd: graph.repoRoot,
      quietStdout,
    });
    stepResults.push({
      id: `tsc-noemit:${dir}`,
      label: `tsc -p ${dir}/tsconfig.json --noEmit`,
      ...res,
    });
    if (res.exitCode !== 0) {
      return {
        ok: false,
        exitCode: res.exitCode,
        dryRun: false,
        elapsedMs: Math.round(performance.now() - started),
        stepResults,
      };
    }
  }

  if (plan.postSteps.length > 0) {
    const concurrency = sequential ? 1 : 3;
    const postResults = await runBoundedPool(plan.postSteps, concurrency, async (step) => {
      const inv = resolvePostStepInvocation(graph.repoRoot, step);
      const res = await runner({
        cmd: inv.cmd,
        args: inv.args,
        cwd: inv.cwd,
        quietStdout,
      });
      return {
        id: `post:${step.dir}`,
        label: step.label,
        ...res,
      };
    });
    stepResults.push(...postResults);
    const failed = postResults.find((item) => item.exitCode !== 0);
    if (failed) {
      return {
        ok: false,
        exitCode: failed.exitCode,
        dryRun: false,
        elapsedMs: Math.round(performance.now() - started),
        stepResults,
      };
    }
  }

  return {
    ok: true,
    exitCode: 0,
    dryRun: false,
    elapsedMs: Math.round(performance.now() - started),
    stepResults,
  };
}

function printHelp() {
  process.stdout.write(
    [
      'Usage: node tooling/fast-build/affected-build.mjs [build|typecheck|plan] [options]',
      '',
      'Options:',
      '  --changed             Detect dirty packages from git working tree (default)',
      '  --base <ref>          Also include git diff against <ref> (e.g. origin/main)',
      '  --pkg <name[,name]>   Target specific package(s) + reverse dependents',
      '  --files <f1[,f2]>     Compute affected graph from explicit file path(s)',
      '  --only                Skip reverse dependents when combined with --pkg',
      '  --all, -a             Target all 47 workspace packages in 1 tsc -b pass',
      '  --dry-run             Print resolved build/typecheck plan without running',
      '  --sequential          Run post-tsc steps sequentially (default: up to 3)',
      '  --json                Emit structured JSON summary to stdout',
      '  --help, -h            Show this help message',
      '',
    ].join('\n'),
  );
}

export async function runCli(argv, options = {}) {
  const started = performance.now();
  const repoRoot = options.repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const parsed = parseCliArgs(argv);
  if (parsed.help) {
    printHelp();
    return 0;
  }

  const graph = loadWorkspaceGraph(repoRoot);
  const gitFiles =
    parsed.changed && !parsed.all
      ? collectGitChangedFiles(repoRoot, { baseRef: parsed.baseRef, execGit: options.execGit })
      : [];
  const changedFiles = [...parsed.files, ...gitFiles];

  const plan = resolveBuildPlan(graph, {
    mode: parsed.mode,
    all: parsed.all,
    only: parsed.only,
    pkgQueries: parsed.pkgQueries,
    changedFiles,
    outputExists: options.outputExists,
  });

  const execution = await executeBuildPlan(graph, plan, {
    dryRun: parsed.dryRun,
    quietStdout: parsed.json,
    sequential: parsed.sequential,
    runner: options.runner,
  });

  const totalElapsedMs = Math.round(performance.now() - started);
  const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));

  if (parsed.json) {
    const payload = {
      ok: execution.ok,
      mode: plan.mode,
      dryRun: execution.dryRun,
      noop: plan.noop,
      all: plan.all,
      escalationReason: plan.escalationReason,
      workspacePackages: graph.packages.size,
      changedFileCount: plan.changedFiles.length,
      changedFiles: plan.changedFiles,
      dirtyPackages: plan.dirtyPackages,
      localOnlyDirty: plan.localOnlyDirty,
      affectedPackages: plan.affectedPackages,
      missingUpstreamTsc: plan.missingUpstreamTsc,
      tscTargets: plan.tscTargets,
      noEmitTargets: plan.noEmitTargets,
      postSteps: plan.postSteps.map((s) => ({ dir: s.dir, kind: s.kind, label: s.label })),
      steps: execution.stepResults.map((s) => ({
        id: s.id,
        label: s.label,
        exitCode: s.exitCode,
        durationMs: s.durationMs,
        ...(s.exitCode !== 0 ? { stdout: s.stdout, stderr: s.stderr } : {}),
      })),
      elapsedMs: totalElapsedMs,
      runnerRssMb: rssMb,
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return execution.exitCode;
  }

  if (plan.noop) {
    process.stdout.write(
      `[fast-build] ${plan.mode}: clean / 0 affected packages (${totalElapsedMs} ms)\n`,
    );
    return 0;
  }

  const scopeLabel = plan.all
    ? `all ${plan.affectedPackages.length} packages${plan.escalationReason ? ` (${plan.escalationReason})` : ''}`
    : `${plan.affectedPackages.length}/${graph.packages.size} affected (dirty: ${plan.dirtyPackages.join(', ')})`;

  if (execution.dryRun) {
    process.stdout.write(`[fast-build] plan (${plan.effectiveMode}): ${scopeLabel}\n`);
    process.stdout.write(`  tsc -b (${plan.tscTargets.length}): ${plan.tscTargets.join(', ')}\n`);
    if (plan.noEmitTargets.length > 0) {
      process.stdout.write(`  tsc --noEmit: ${plan.noEmitTargets.join(', ')}\n`);
    }
    if (plan.postSteps.length > 0) {
      process.stdout.write(
        `  post-steps (${plan.postSteps.length}): ${plan.postSteps.map((s) => s.label).join(' | ')}\n`,
      );
    }
    return 0;
  }

  const stepSummary = execution.stepResults
    .map((s) => `${s.label} [${s.durationMs}ms]`)
    .join(' -> ');
  const statusWord = execution.ok ? 'OK' : `FAILED (exit ${execution.exitCode})`;
  const stream = execution.ok ? process.stdout : process.stderr;
  stream.write(
    `[fast-build] ${plan.mode} ${statusWord} in ${totalElapsedMs} ms — ${scopeLabel}${stepSummary ? ` | ${stepSummary}` : ''}\n`,
  );
  return execution.exitCode;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(
        `[fast-build] error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exitCode = 1;
    },
  );
}
