#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire, register } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

const IGNORED_PREFIXES = [
  'dist/',
  'dist-types/',
  'node_modules/',
  '.agent/',
  '.codegraph/',
  '.claude/worktrees/',
  '.superpowers/',
  'coverage/',
  'apps/desktop/renderer/',
  'test-results/',
  'test-output/',
  'playwright-report/',
];
const IGNORED_SEGMENTS = [
  '/dist/',
  '/dist-types/',
  '/node_modules/',
  '/coverage/',
  '/test-results/',
];
const LINT_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const FORMAT_EXTS = new Set([...LINT_EXTS, '.json', '.md', '.css', '.html', '.yml', '.yaml']);
const TS_TRIGGER_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const VERSION_GATE_FILES = new Set([
  'apps/desktop/package.json',
  'apps/cli/package.json',
  'apps/site/package.json',
  'apps/cli/src/version.ts',
  'apps/cli/src/cli.ts',
  'apps/cli/src/utils/logger.ts',
  'packages/agent-tools/src/mcp-server.ts',
  'apps/desktop/installer/Setup.cs',
  'apps/desktop/installer/build-installer.ps1',
  'apps/desktop/scripts/package-installer.mjs',
  'apps/desktop/scripts/isolated-install-lifecycle.mjs',
  'tooling/release/src/version-sources.test.ts',
]);

let registeredLoaderKey = '';

export function toPosix(p) {
  return p.replaceAll('\\', '/');
}

export function parseArgs(argv) {
  const opts = {
    base: null,
    files: [],
    fix: false,
    json: false,
    skipTests: false,
    skipTypecheck: false,
    related: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--fix') opts.fix = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--skip-tests') opts.skipTests = true;
    else if (arg === '--skip-typecheck') opts.skipTypecheck = true;
    else if (arg === '--related') opts.related = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--base' || arg.startsWith('--base=')) {
      const val = arg === '--base' ? argv[++i] : arg.slice('--base='.length);
      if (!val || val.startsWith('--')) throw new Error('--base requires a git ref value');
      opts.base = val;
    } else if (arg === '--files' || arg.startsWith('--files=')) {
      const val = arg === '--files' ? argv[++i] : arg.slice('--files='.length);
      if (!val) throw new Error('--files requires a comma-separated file list');
      for (const item of val.split(',')) {
        const trimmed = item.trim();
        if (trimmed) opts.files.push(trimmed);
      }
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function hasToolchain(rootDir) {
  return (
    fs.existsSync(path.join(rootDir, 'node_modules', 'eslint')) &&
    fs.existsSync(path.join(rootDir, 'node_modules', 'prettier')) &&
    fs.existsSync(path.join(rootDir, 'node_modules', 'typescript')) &&
    fs.existsSync(path.join(rootDir, 'node_modules', 'vitest'))
  );
}

export function resolveToolchainRoot(repoRoot = DEFAULT_REPO_ROOT) {
  if (hasToolchain(repoRoot)) return path.resolve(repoRoot);
  const envRoot = process.env.JOY_MEDIA_TOOLCHAIN_ROOT;
  if (envRoot && hasToolchain(envRoot)) return path.resolve(envRoot);
  try {
    const out = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const candidates = [];
    for (const line of out.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) candidates.push(path.resolve(line.slice(9).trim()));
    }
    const withVite = candidates.find(
      (c) =>
        hasToolchain(c) &&
        fs.existsSync(path.join(c, 'apps', 'editor-web', 'node_modules', 'vite')),
    );
    if (withVite) return withVite;
    const first = candidates.find((c) => hasToolchain(c));
    if (first) return first;
  } catch {
    // Fall back to repoRoot when outside a git worktree.
  }
  return path.resolve(repoRoot);
}

export function isIgnoredRepoPath(relPath) {
  const rel = toPosix(relPath).replace(/^\.\//, '');
  if (!rel || rel.endsWith('.tsbuildinfo')) return true;
  if (IGNORED_PREFIXES.some((prefix) => rel.startsWith(prefix))) return true;
  if (IGNORED_SEGMENTS.some((seg) => rel.includes(seg))) return true;
  return false;
}

function normalizeCandidatePath(repoRoot, rawPath) {
  const abs = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(repoRoot, rawPath);
  const rel = toPosix(path.relative(repoRoot, abs));
  if (!rel || rel.startsWith('..')) return null;
  return rel;
}

function parseStatusPorcelainZ(buf) {
  const tokens = buf.split('\0');
  const paths = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      paths.push(filePath);
      i += 1; // git status -z emits target path first, then source path
    } else {
      paths.push(filePath);
    }
  }
  return paths;
}

export function discoverChangedFiles(repoRoot, { base = null, files = [] } = {}) {
  const collected = new Set();
  if (files.length > 0) {
    for (const raw of files) {
      const rel = normalizeCandidatePath(repoRoot, raw);
      if (rel) collected.add(rel);
    }
  } else {
    const statusOut = execFileSync('git', ['status', '--porcelain=v1', '-z', '-uall'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const p of parseStatusPorcelainZ(statusOut)) {
      const rel = normalizeCandidatePath(repoRoot, p);
      if (rel) collected.add(rel);
    }
    if (base) {
      const diffOut = execFileSync('git', ['diff', '--name-only', '-z', `${base}...HEAD`], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      for (const p of diffOut.split('\0')) {
        if (!p) continue;
        const rel = normalizeCandidatePath(repoRoot, p);
        if (rel) collected.add(rel);
      }
    }
  }
  return [...collected]
    .filter((rel) => !isIgnoredRepoPath(rel) && fs.existsSync(path.join(repoRoot, rel)))
    .sort();
}

function parseJsonc(text) {
  const stripped = text
    .replace(/\/\*[\s\S]*?\*\/|("(?:\\.|[^"\\])*")|\/\/.*$/gm, (m, str) => (str ? str : ''))
    .replace(/,\s*([}\]])/g, '$1');
  return JSON.parse(stripped);
}

export function buildWorkspaceGraph(repoRoot) {
  const packagesByDir = new Map();
  const dirByName = new Map();
  for (const bucket of ['packages', 'apps', 'tooling']) {
    const bucketAbs = path.join(repoRoot, bucket);
    if (!fs.existsSync(bucketAbs)) continue;
    for (const ent of fs.readdirSync(bucketAbs, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const dir = `${bucket}/${ent.name}`;
      const pkgJsonPath = path.join(repoRoot, dir, 'package.json');
      const tsconfigPath = path.join(repoRoot, dir, 'tsconfig.json');
      const hasPkg = fs.existsSync(pkgJsonPath);
      const hasTsconfig = fs.existsSync(tsconfigPath);
      if (!hasPkg && !hasTsconfig) continue;
      let name = null;
      const pkgDeps = new Set();
      if (hasPkg) {
        const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
        name = pkg.name ?? null;
        for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
          for (const dep of Object.keys(pkg[field] ?? {})) {
            if (dep.startsWith('@joy-media/')) pkgDeps.add(dep);
          }
        }
      }
      const tsRefs = new Set();
      if (hasTsconfig) {
        const cfg = parseJsonc(fs.readFileSync(tsconfigPath, 'utf8'));
        for (const ref of cfg.references ?? []) {
          if (!ref?.path) continue;
          const refAbs = path.resolve(repoRoot, dir, ref.path.replace(/\/tsconfig\.json$/, ''));
          const refRel = toPosix(path.relative(repoRoot, refAbs));
          tsRefs.add(refRel);
        }
      }
      if (name) dirByName.set(name, dir);
      packagesByDir.set(dir, {
        dir,
        name,
        hasTsconfig,
        pkgDeps,
        tsRefs,
        deps: new Set(),
        reverseDeps: new Set(),
      });
    }
  }
  for (const node of packagesByDir.values()) {
    for (const depName of node.pkgDeps) {
      const targetDir = dirByName.get(depName);
      if (targetDir && targetDir !== node.dir) node.deps.add(targetDir);
    }
    for (const refDir of node.tsRefs) {
      if (packagesByDir.has(refDir) && refDir !== node.dir) node.deps.add(refDir);
    }
    for (const depDir of node.deps) {
      packagesByDir.get(depDir)?.reverseDeps.add(node.dir);
    }
  }
  return { packagesByDir, dirByName };
}

function findOwningDir(graph, relFile) {
  const parts = relFile.split('/');
  if (parts.length >= 2) {
    const candidate = `${parts[0]}/${parts[1]}`;
    if (graph.packagesByDir.has(candidate)) return candidate;
  }
  return null;
}

export function resolveAffectedTypecheckDirs(
  repoRoot,
  changedFiles,
  graph = buildWorkspaceGraph(repoRoot),
) {
  const hasRootTsChange = changedFiles.some(
    (f) => f === 'tsconfig.json' || f === 'tsconfig.base.json',
  );
  if (hasRootTsChange && fs.existsSync(path.join(repoRoot, 'tsconfig.json'))) {
    const rootCfg = parseJsonc(fs.readFileSync(path.join(repoRoot, 'tsconfig.json'), 'utf8'));
    return (rootCfg.references ?? []).map((r) => toPosix(r.path)).filter(Boolean);
  }
  const seeds = new Set();
  for (const file of changedFiles) {
    const ext = path.extname(file);
    const base = path.basename(file);
    const isTsRelevant =
      TS_TRIGGER_EXTS.has(ext) || base.startsWith('tsconfig') || base === 'package.json';
    if (!isTsRelevant) continue;
    const owner = findOwningDir(graph, file);
    if (owner) seeds.add(owner);
  }
  if (seeds.size === 0) return [];
  const visited = new Set(seeds);
  const queue = [...seeds];
  while (queue.length > 0) {
    const cur = queue.shift();
    const node = graph.packagesByDir.get(cur);
    if (!node) continue;
    for (const rev of node.reverseDeps) {
      if (!visited.has(rev)) {
        visited.add(rev);
        queue.push(rev);
      }
    }
  }
  return [...visited].filter((d) => graph.packagesByDir.get(d)?.hasTsconfig).sort();
}

function buildWorktreeHookSource(repoRoot, toolchainRoot) {
  const repoUrl = pathToFileURL(path.resolve(repoRoot) + path.sep).href;
  const tcUrl = pathToFileURL(path.resolve(toolchainRoot) + path.sep).href;
  const hooksCode = [
    `const REPO_URL = ${JSON.stringify(repoUrl)};`,
    `const TC_URL = ${JSON.stringify(tcUrl)};`,
    'export async function resolve(specifier, context, nextResolve) {',
    '  const isBare = specifier && !specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("file:") && !specifier.startsWith("node:") && !specifier.startsWith("data:") && !specifier.startsWith("@joy-media/");',
    '  if (isBare && context.parentURL && context.parentURL.startsWith(REPO_URL)) {',
    '    const mappedParent = TC_URL + context.parentURL.slice(REPO_URL.length);',
    '    try { return await nextResolve(specifier, { ...context, parentURL: mappedParent }); } catch {}',
    '    try { return await nextResolve(specifier, { ...context, parentURL: TC_URL + "package.json" }); } catch {}',
    '  }',
    '  return nextResolve(specifier, context);',
    '}',
  ].join('\n');
  const hooksDataUrl = `data:text/javascript;base64,${Buffer.from(hooksCode).toString('base64')}`;
  const preloadCode = [
    'import Module, { register } from "node:module";',
    'import path from "node:path";',
    `const REPO = path.resolve(${JSON.stringify(path.resolve(repoRoot))});`,
    `const TC = path.resolve(${JSON.stringify(path.resolve(toolchainRoot))});`,
    `register(${JSON.stringify(hooksDataUrl)});`,
    'const origResolve = Module._resolveFilename;',
    'Module._resolveFilename = function(request, parent, isMain, options) {',
    '  try { return origResolve.call(this, request, parent, isMain, options); } catch (err) {',
    '    if (request && !request.startsWith(".") && !path.isAbsolute(request) && !request.startsWith("@joy-media/")) {',
    '      const pf = parent?.filename ? path.resolve(parent.filename) : REPO + path.sep + "package.json";',
    '      if (pf.startsWith(REPO)) {',
    '        const mapped = TC + pf.slice(REPO.length);',
    '        return origResolve.call(this, request, { ...parent, filename: mapped, paths: Module._nodeModulePaths(path.dirname(mapped)) }, isMain, options);',
    '      }',
    '    }',
    '    throw err;',
    '  }',
    '};',
  ].join('\n');
  return {
    hooksDataUrl,
    preloadDataUrl: `data:text/javascript;base64,${Buffer.from(preloadCode).toString('base64')}`,
  };
}

function ensureInProcessWorktreeLoader(repoRoot, toolchainRoot) {
  if (path.resolve(repoRoot) === path.resolve(toolchainRoot)) return null;
  const hooks = buildWorktreeHookSource(repoRoot, toolchainRoot);
  const key = `${path.resolve(repoRoot)}->${path.resolve(toolchainRoot)}`;
  if (registeredLoaderKey !== key) {
    register(hooks.hooksDataUrl);
    registeredLoaderKey = key;
  }
  return hooks;
}

function listTestFilesInDir(absDir, out = []) {
  if (!fs.existsSync(absDir)) return out;
  for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name === 'dist-types') continue;
    const full = path.join(absDir, ent.name);
    if (ent.isDirectory()) listTestFilesInDir(full, out);
    else if (ent.isFile() && /\.test\.tsx?$/.test(ent.name)) out.push(full);
  }
  return out;
}

function extractRelativeImportTargets(repoRoot, testAbsPath, content) {
  const testDir = path.dirname(testAbsPath);
  const resolved = new Set();
  const re = /(?:from|import|vi\.mock)\s*\(?['"](\.[^'"]+)['"]/g;
  for (const match of content.matchAll(re)) {
    const raw = match[1].replace(/\.(?:js|jsx|mjs|cjs|ts|tsx)$/, '');
    const baseAbs = path.resolve(testDir, raw);
    for (const ext of ['.ts', '.tsx']) {
      resolved.add(toPosix(path.relative(repoRoot, baseAbs + ext)));
      resolved.add(toPosix(path.relative(repoRoot, path.join(baseAbs, `index${ext}`))));
    }
  }
  return resolved;
}

export function resolveTestPlan(
  repoRoot,
  changedFiles,
  { related = false, graph = buildWorkspaceGraph(repoRoot) } = {},
) {
  const vitestFiles = new Set();
  const relatedInputs = new Set();
  const nodeTestFiles = new Set();
  const policyGates = [];
  const sourceTargetsByOwner = new Map();

  for (const file of changedFiles) {
    const ext = path.extname(file);
    if (file.endsWith('.test.mjs')) {
      const absTest = path.join(repoRoot, file);
      const testSrc = fs.existsSync(absTest) ? fs.readFileSync(absTest, 'utf8') : '';
      if (/\bfrom\s+['"]vitest['"]/.test(testSrc)) vitestFiles.add(file);
      else nodeTestFiles.add(file);
    } else if (ext === '.mjs' || ext === '.cjs' || ext === '.js') {
      const sibling = file.replace(/\.(?:mjs|cjs|js)$/, '.test.mjs');
      const absSibling = path.join(repoRoot, sibling);
      if (fs.existsSync(absSibling)) {
        const sibSrc = fs.readFileSync(absSibling, 'utf8');
        if (/\bfrom\s+['"]vitest['"]/.test(sibSrc)) vitestFiles.add(sibling);
        else nodeTestFiles.add(sibling);
      }
    }
    if (
      /\.test\.tsx?$/.test(file) ||
      file === 'tests/e2e/helpers/browser-console-audit.unit.ts' ||
      file === 'tests/native-exact-relink.test.ts'
    ) {
      vitestFiles.add(file);
    } else if ((ext === '.ts' || ext === '.tsx') && file.includes('/src/')) {
      if (related) {
        relatedInputs.add(file);
      } else {
        const stem = file.replace(/\.tsx?$/, '');
        for (const testExt of ['.test.ts', '.test.tsx']) {
          if (fs.existsSync(path.join(repoRoot, stem + testExt))) vitestFiles.add(stem + testExt);
        }
        const owner = findOwningDir(graph, file);
        if (owner) {
          if (!sourceTargetsByOwner.has(owner)) sourceTargetsByOwner.set(owner, new Set());
          sourceTargetsByOwner.get(owner).add(file);
        }
      }
    }
  }

  for (const [owner, targetSet] of sourceTargetsByOwner) {
    const stemTokens = [...targetSet].map((f) => path.basename(f).replace(/\.tsx?$/, ''));
    const suitePaths = listTestFilesInDir(path.join(repoRoot, owner, 'src'));
    for (const suiteAbs of suitePaths) {
      const suiteRel = toPosix(path.relative(repoRoot, suiteAbs));
      if (vitestFiles.has(suiteRel)) continue;
      const content = fs.readFileSync(suiteAbs, 'utf8');
      if (!stemTokens.some((tok) => content.includes(tok))) continue;
      const imports = extractRelativeImportTargets(repoRoot, suiteAbs, content);
      for (const target of targetSet) {
        if (imports.has(target)) {
          vitestFiles.add(suiteRel);
          break;
        }
      }
    }
  }

  const triggersBundlePolicy = changedFiles.some(
    (f) => f === 'apps/editor-web/vite.config.ts' || f.startsWith('apps/editor-web/src/'),
  );
  if (
    triggersBundlePolicy &&
    fs.existsSync(path.join(repoRoot, 'apps/editor-web/bundle-policy.test.mjs'))
  ) {
    nodeTestFiles.add('apps/editor-web/bundle-policy.test.mjs');
    policyGates.push('apps/editor-web/bundle-policy.test.mjs');
  }
  const triggersVersionGate = changedFiles.some((f) => VERSION_GATE_FILES.has(f));
  if (
    triggersVersionGate &&
    fs.existsSync(path.join(repoRoot, 'tooling/release/src/version-sources.test.ts'))
  ) {
    vitestFiles.add('tooling/release/src/version-sources.test.ts');
    policyGates.push('tooling/release/src/version-sources.test.ts');
  }
  const triggersCiRunnerGate = changedFiles.some(
    (f) =>
      f.startsWith('ops/self-hosted/') ||
      f.startsWith('.github/workflows/') ||
      f === 'tooling/release/src/ci-runner-policy.test.ts',
  );
  if (
    triggersCiRunnerGate &&
    fs.existsSync(path.join(repoRoot, 'tooling/release/src/ci-runner-policy.test.ts'))
  ) {
    vitestFiles.add('tooling/release/src/ci-runner-policy.test.ts');
    policyGates.push('tooling/release/src/ci-runner-policy.test.ts');
  }

  return {
    vitestFiles: [...vitestFiles].sort(),
    relatedInputs: [...relatedInputs].sort(),
    nodeTestFiles: [...nodeTestFiles].sort(),
    policyGates,
  };
}

async function runPrettierStage(repoRoot, tcRequire, changedFiles, fix) {
  const candidates = changedFiles.filter((f) => FORMAT_EXTS.has(path.extname(f)));
  if (candidates.length === 0)
    return { name: 'prettier', status: 'skip', durationMs: 0, count: 0, diagnostics: [] };
  const t0 = performance.now();
  const prettierMod = await import(pathToFileURL(tcRequire.resolve('prettier')).href);
  const prettier = prettierMod.default ?? prettierMod;
  const ignorePath = path.join(repoRoot, '.prettierignore');
  const hasIgnore = fs.existsSync(ignorePath);
  const diagnostics = [];
  let checked = 0;
  for (const rel of candidates) {
    const abs = path.join(repoRoot, rel);
    const info = await prettier.getFileInfo(abs, hasIgnore ? { ignorePath } : {});
    if (info.ignored || !info.inferredParser) continue;
    checked += 1;
    const src = fs.readFileSync(abs, 'utf8');
    const cfg = (await prettier.resolveConfig(abs)) ?? {};
    const opts = { ...cfg, filepath: abs };
    if (fix) {
      const formatted = await prettier.format(src, opts);
      if (formatted !== src) fs.writeFileSync(abs, formatted, 'utf8');
    } else if (!(await prettier.check(src, opts))) {
      diagnostics.push(`${rel}: needs formatting (re-run with --fix)`);
    }
  }
  return {
    name: 'prettier',
    status: checked === 0 ? 'skip' : diagnostics.length === 0 ? 'pass' : 'fail',
    durationMs: Math.round(performance.now() - t0),
    count: checked,
    diagnostics,
  };
}

async function runEslintStage(repoRoot, tcRequire, changedFiles, fix) {
  const candidates = changedFiles.filter((f) => LINT_EXTS.has(path.extname(f)));
  if (candidates.length === 0)
    return { name: 'eslint', status: 'skip', durationMs: 0, count: 0, diagnostics: [] };
  const t0 = performance.now();
  const eslintMod = await import(pathToFileURL(tcRequire.resolve('eslint')).href);
  const { ESLint } = eslintMod;
  const eslint = new ESLint({ cwd: repoRoot, fix });
  const activeAbs = [];
  for (const rel of candidates) {
    const abs = path.join(repoRoot, rel);
    if (!(await eslint.isPathIgnored(abs))) activeAbs.push(abs);
  }
  if (activeAbs.length === 0) {
    return {
      name: 'eslint',
      status: 'skip',
      durationMs: Math.round(performance.now() - t0),
      count: 0,
      diagnostics: [],
    };
  }
  const results = await eslint.lintFiles(activeAbs);
  if (fix) await ESLint.outputFixes(results);
  const diagnostics = [];
  let warnings = 0;
  for (const res of results) {
    const rel = toPosix(path.relative(repoRoot, res.filePath));
    for (const msg of res.messages) {
      if (msg.severity === 2) {
        diagnostics.push(
          `${rel}:${msg.line ?? 1}:${msg.column ?? 1} ${msg.ruleId ?? 'eslint'} ${msg.message}`,
        );
      } else if (msg.severity === 1) {
        warnings += 1;
      }
    }
  }
  return {
    name: 'eslint',
    status: diagnostics.length === 0 ? 'pass' : 'fail',
    durationMs: Math.round(performance.now() - t0),
    count: activeAbs.length,
    warnings,
    diagnostics,
  };
}

function runTypecheckStage(repoRoot, toolchainRoot, tcRequire, affectedDirs) {
  if (affectedDirs.length === 0) {
    return { name: 'typecheck', status: 'skip', durationMs: 0, count: 0, diagnostics: [] };
  }
  const t0 = performance.now();
  let res;
  if (path.resolve(repoRoot) === path.resolve(toolchainRoot)) {
    const tscBin = path.join(path.dirname(tcRequire.resolve('typescript')), '..', 'bin', 'tsc');
    res = spawnSync(process.execPath, [tscBin, '-b', ...affectedDirs, '--pretty', 'false'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
  } else {
    const tsEntry = tcRequire.resolve('typescript');
    const runner = [
      `const path = require("node:path"), fs = require("node:fs"), ts = require(${JSON.stringify(tsEntry)});`,
      `const repoRoot = ${JSON.stringify(toPosix(path.resolve(repoRoot)))};`,
      `const tcRoot = ${JSON.stringify(toPosix(path.resolve(toolchainRoot)))};`,
      `const dirs = ${JSON.stringify(affectedDirs)};`,
      'const pkgMap = new Map();',
      'for (const b of ["packages", "apps", "tooling"]) {',
      '  const d = path.join(repoRoot, b); if (!fs.existsSync(d)) continue;',
      '  for (const e of fs.readdirSync(d, { withFileTypes: true })) {',
      '    if (!e.isDirectory()) continue;',
      '    const pj = path.join(d, e.name, "package.json");',
      '    if (fs.existsSync(pj)) { const n = JSON.parse(fs.readFileSync(pj, "utf8")).name; if (n) pkgMap.set(n, b + "/" + e.name); }',
      '  }',
      '}',
      'const orig = { ...ts.sys }, norm = (p) => path.resolve(p).replace(/\\\\/g, "/");',
      'const mapRead = (p) => {',
      '  const np = norm(p);',
      '  if (np.startsWith(repoRoot + "/")) {',
      '    const rel = np.slice(repoRoot.length + 1);',
      '    const m = rel.match(/(?:^|\\/)node_modules\\/(@joy-media\\/[^/]+)(\\/.*)?$/);',
      '    if (m && pkgMap.has(m[1])) return repoRoot + "/" + pkgMap.get(m[1]) + (m[2] || "");',
      '    if (!fs.existsSync(np) && /(?:^|\\/)node_modules(?:\\/|$)/.test(rel)) {',
      '      const c = tcRoot + "/" + rel; if (fs.existsSync(c)) return c;',
      '    }',
      '  }',
      '  return np;',
      '};',
      'const sys = {',
      '  ...orig,',
      '  fileExists: (p) => orig.fileExists(mapRead(p)),',
      '  readFile: (p, e) => orig.readFile(mapRead(p), e),',
      '  directoryExists: (p) => orig.directoryExists(mapRead(p)),',
      '  getDirectories: (p) => orig.getDirectories(mapRead(p)),',
      '  readDirectory: (p, a, b, c, d) => orig.readDirectory(mapRead(p), a, b, c, d),',
      '  realpath: (p) => {',
      '    const mp = mapRead(p); if (!fs.existsSync(mp)) return mp;',
      '    const rp = norm(orig.realpath(mp));',
      '    if (rp.startsWith(tcRoot + "/")) {',
      '      const rel = rp.slice(tcRoot.length + 1);',
      '      if (!/(?:^|\\/)node_modules(?:\\/|$)/.test(rel)) { const b = repoRoot + "/" + rel; if (fs.existsSync(b)) return b; }',
      '    }',
      '    return rp;',
      '  },',
      '};',
      'const diags = [];',
      'const report = (d) => {',
      '  const msg = ts.flattenDiagnosticMessageText(d.messageText, " ");',
      '  if (d.file && d.start != null) {',
      '    const pos = d.file.getLineAndCharacterOfPosition(d.start);',
      '    console.error(`${path.relative(repoRoot, d.file.fileName).replace(/\\\\/g, "/")}:${pos.line + 1}:${pos.character + 1} TS${d.code} ${msg}`);',
      '  } else { console.error(`TS${d.code} ${msg}`); }',
      '  diags.push(d);',
      '};',
      'const host = ts.createSolutionBuilderHost(sys, undefined, report, report);',
      'const status = ts.createSolutionBuilder(host, dirs.map((d) => path.join(repoRoot, d)), {}).build();',
      'process.exit(status === 0 && diags.length === 0 ? 0 : 1);',
    ].join('\n');
    res = spawnSync(process.execPath, ['-e', runner], { cwd: repoRoot, encoding: 'utf8' });
  }
  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
  const diagnostics = res.status === 0 ? [] : combined.split(/\r?\n/).filter(Boolean).slice(0, 25);
  return {
    name: 'typecheck',
    status: res.status === 0 ? 'pass' : 'fail',
    durationMs: Math.round(performance.now() - t0),
    count: affectedDirs.length,
    targets: affectedDirs,
    diagnostics,
  };
}

function runVitestStage(repoRoot, toolchainRoot, hooks, plan, graph) {
  const isRelated = plan.relatedInputs.length > 0;
  const targets = isRelated
    ? [...new Set([...plan.relatedInputs, ...plan.vitestFiles])]
    : plan.vitestFiles;
  if (targets.length === 0) {
    return { name: 'vitest', status: 'skip', durationMs: 0, count: 0, diagnostics: [] };
  }
  const t0 = performance.now();
  const vitestBin = path.join(toolchainRoot, 'node_modules', 'vitest', 'vitest.mjs');
  const maxWorkers = !isRelated && targets.length <= 2 ? 1 : 2;
  let tempCfgPath = null;
  try {
    let cfgArg = path.join(repoRoot, 'vitest.config.ts');
    if (path.resolve(repoRoot) !== path.resolve(toolchainRoot)) {
      tempCfgPath = path.join(os.tmpdir(), `joy-verify-vitest-${process.pid}-${Date.now()}.mjs`);
      const baseCfgUrl = pathToFileURL(path.join(repoRoot, 'vitest.config.ts')).href;
      const pkgEntries = Object.fromEntries(graph.dirByName.entries());
      const cfgSrc = [
        'import fs from "node:fs";',
        'import path from "node:path";',
        `import baseConfig from ${JSON.stringify(baseCfgUrl)};`,
        `const REPO = path.resolve(${JSON.stringify(path.resolve(repoRoot))});`,
        `const TC = path.resolve(${JSON.stringify(path.resolve(toolchainRoot))});`,
        `const PKG_MAP = ${JSON.stringify(pkgEntries)};`,
        'function resolveJoyPkg(id) {',
        '  const parts = id.split("/");',
        '  if (parts.length < 2) return null;',
        '  const pkgRel = PKG_MAP[parts[0] + "/" + parts[1]];',
        '  if (!pkgRel) return null;',
        '  const sub = parts.slice(2).join("/");',
        '  const stem = sub ? sub.replace(/\\.(?:js|mjs|cjs|ts|tsx)$/, "") : "index";',
        '  for (const ext of [".ts", ".tsx"]) {',
        '    const cand = path.join(REPO, pkgRel, "src", stem + ext);',
        '    if (fs.existsSync(cand)) return cand;',
        '  }',
        '  return null;',
        '}',
        'const worktreePlugin = {',
        '  name: "joy-verify-worktree-toolchain",',
        '  enforce: "pre",',
        '  async resolveId(id, importer) {',
        '    if (!id || id.startsWith(".") || id.startsWith("/") || id.startsWith("\\0") || id.startsWith("node:") || id.startsWith("virtual:")) return null;',
        '    if (id.startsWith("@joy-media/")) {',
        '      const aliases = baseConfig.resolve?.alias ?? {};',
        '      return Object.prototype.hasOwnProperty.call(aliases, id) ? null : resolveJoyPkg(id);',
        '    }',
        '    if (!importer) return null;',
        '    const cleanImp = path.resolve(importer.split("?")[0]);',
        '    if (!cleanImp.startsWith(REPO)) return null;',
        '    const mappedImp = TC + cleanImp.slice(REPO.length);',
        '    return (await this.resolve(id, mappedImp, { skipSelf: true })) ?? (await this.resolve(id, path.join(TC, "package.json"), { skipSelf: true }));',
        '  },',
        '};',
        'export default {',
        '  ...baseConfig,',
        `  root: ${JSON.stringify(toPosix(path.resolve(repoRoot)))},`,
        '  plugins: [...(baseConfig.plugins ?? []), worktreePlugin],',
        '};',
      ].join('\n');
      fs.writeFileSync(tempCfgPath, cfgSrc, 'utf8');
      cfgArg = tempCfgPath;
    }
    const nodeArgs = ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON'];
    if (hooks) nodeArgs.push('--import', hooks.preloadDataUrl);
    if (isRelated) {
      nodeArgs.push(
        vitestBin,
        'related',
        '--run',
        '--config',
        cfgArg,
        `--maxWorkers=${maxWorkers}`,
        '--passWithNoTests',
        ...targets,
      );
    } else {
      nodeArgs.push(vitestBin, 'run', '--config', cfgArg, `--maxWorkers=${maxWorkers}`, ...targets);
    }
    const res = spawnSync(process.execPath, nodeArgs, {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, CI: '1' },
    });
    const out = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
    const diagnostics = res.status === 0 ? [] : out.split(/\r?\n/).filter(Boolean).slice(-25);
    return {
      name: 'vitest',
      status: res.status === 0 ? 'pass' : 'fail',
      durationMs: Math.round(performance.now() - t0),
      count: targets.length,
      targets,
      diagnostics,
    };
  } finally {
    if (tempCfgPath && fs.existsSync(tempCfgPath)) fs.unlinkSync(tempCfgPath);
  }
}

function runNodeTestStage(repoRoot, toolchainRoot, hooks, nodeTestFiles) {
  if (nodeTestFiles.length === 0) {
    return { name: 'node:test', status: 'skip', durationMs: 0, count: 0, diagnostics: [] };
  }
  const t0 = performance.now();
  const nodeArgs = [];
  if (hooks) nodeArgs.push('--import', hooks.preloadDataUrl);
  nodeArgs.push('--test', ...nodeTestFiles);
  const nodePaths = [path.join(toolchainRoot, 'node_modules')];
  for (const rel of nodeTestFiles) {
    const parts = rel.split('/');
    if (parts.length >= 2) {
      const pkgNm = path.join(toolchainRoot, parts[0], parts[1], 'node_modules');
      if (fs.existsSync(pkgNm)) nodePaths.push(pkgNm);
    }
  }
  if (process.env.NODE_PATH) nodePaths.push(process.env.NODE_PATH);
  const res = spawnSync(process.execPath, nodeArgs, {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, NODE_PATH: nodePaths.join(path.delimiter) },
  });
  const out = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
  const diagnostics = res.status === 0 ? [] : out.split(/\r?\n/).filter(Boolean).slice(-25);
  return {
    name: 'node:test',
    status: res.status === 0 ? 'pass' : 'fail',
    durationMs: Math.round(performance.now() - t0),
    count: nodeTestFiles.length,
    targets: nodeTestFiles,
    diagnostics,
  };
}

function resolveDefaultRepoRoot(cwd = process.cwd()) {
  const resolvedCwd = path.resolve(cwd);
  if (resolvedCwd === DEFAULT_REPO_ROOT || resolvedCwd.startsWith(DEFAULT_REPO_ROOT + path.sep)) {
    return DEFAULT_REPO_ROOT;
  }
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: resolvedCwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (top) return path.resolve(top);
  } catch {
    // Fall back to script repository root.
  }
  return DEFAULT_REPO_ROOT;
}

export async function runVerifyChanged(options = {}) {
  const t0 = performance.now();
  const repoRoot = path.resolve(options.repoRoot ?? resolveDefaultRepoRoot());
  const toolchainRoot = path.resolve(options.toolchainRoot ?? resolveToolchainRoot(repoRoot));
  const hooks = ensureInProcessWorktreeLoader(repoRoot, toolchainRoot);
  const tcRequire = createRequire(pathToFileURL(path.join(toolchainRoot, 'package.json')).href);

  const changedFiles = discoverChangedFiles(repoRoot, { base: options.base, files: options.files });
  const graph = buildWorkspaceGraph(repoRoot);
  const stages = [];

  stages.push(await runPrettierStage(repoRoot, tcRequire, changedFiles, Boolean(options.fix)));
  stages.push(await runEslintStage(repoRoot, tcRequire, changedFiles, Boolean(options.fix)));

  const affectedDirs = options.skipTypecheck
    ? []
    : resolveAffectedTypecheckDirs(repoRoot, changedFiles, graph);
  stages.push(
    options.skipTypecheck
      ? { name: 'typecheck', status: 'skip', durationMs: 0, count: 0, diagnostics: [] }
      : runTypecheckStage(repoRoot, toolchainRoot, tcRequire, affectedDirs),
  );

  const plan = options.skipTests
    ? { vitestFiles: [], relatedInputs: [], nodeTestFiles: [], policyGates: [] }
    : resolveTestPlan(repoRoot, changedFiles, { related: Boolean(options.related), graph });
  stages.push(
    options.skipTests
      ? { name: 'vitest', status: 'skip', durationMs: 0, count: 0, diagnostics: [] }
      : runVitestStage(repoRoot, toolchainRoot, hooks, plan, graph),
  );
  stages.push(
    options.skipTests
      ? { name: 'node:test', status: 'skip', durationMs: 0, count: 0, diagnostics: [] }
      : runNodeTestStage(repoRoot, toolchainRoot, hooks, plan.nodeTestFiles),
  );

  const ok = stages.every((s) => s.status !== 'fail');
  const durationMs = Math.round(performance.now() - t0);
  const peakRssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));
  return {
    ok,
    repoRoot: toPosix(repoRoot),
    toolchainRoot: toPosix(toolchainRoot),
    durationMs,
    peakRssMb,
    changedFiles,
    affectedTypecheckDirs: affectedDirs,
    policyGates: plan.policyGates,
    stages,
  };
}

function formatSummary(receipt) {
  const verdict = receipt.ok ? 'PASS' : 'FAIL';
  const lines = [
    `[verify-changed] ${verdict} in ${receipt.durationMs}ms (rss ${receipt.peakRssMb} MB) | files=${receipt.changedFiles.length}${receipt.policyGates.length ? ` | gates=${receipt.policyGates.length}` : ''}`,
  ];
  for (const s of receipt.stages) {
    lines.push(
      `  - ${s.name.padEnd(10)} ${s.status.toUpperCase().padEnd(4)} (${s.durationMs}ms, items=${s.count})`,
    );
    for (const diag of s.diagnostics ?? []) lines.push(`      ${diag}`);
  }
  return lines.join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      'Usage: node scripts/verify-changed.mjs [--base <ref>] [--files f1,f2] [--fix] [--json] [--skip-tests] [--skip-typecheck] [--related]',
    );
    return;
  }
  const receipt = await runVerifyChanged(opts);
  if (opts.json) console.log(JSON.stringify(receipt, null, 2));
  else console.log(formatSummary(receipt));
  process.exitCode = receipt.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[verify-changed] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
