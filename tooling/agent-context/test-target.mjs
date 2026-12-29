#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeFilesImpact,
  classifyTestFileKind,
  DEFAULT_REPO_ROOT,
  getGitChangedFiles,
  loadRepoFileIndex,
  loadWorkspaceGraph,
  resolvePackageQuery,
  resolveToolchainRoot,
  toPosixPath,
} from './workspace-graph.mjs';

function buildWorktreeEsmRegisterImport(repoRoot, toolchainRoot) {
  const hookCode = [
    "import fs from 'node:fs';",
    "import { createRequire } from 'node:module';",
    "import path from 'node:path';",
    "import { fileURLToPath, pathToFileURL } from 'node:url';",
    `const normRepo = ${JSON.stringify(path.resolve(repoRoot).replaceAll('\\', '/'))};`,
    `const toolchainRoot = ${JSON.stringify(path.resolve(toolchainRoot))};`,
    "const rootPkgPath = path.join(toolchainRoot, 'package.json');",
    'const rootPkgUrl = pathToFileURL(rootPkgPath).href;',
    'const rootReq = createRequire(rootPkgPath);',
    'function mapParentToToolchain(parentURL) {',
    "  if (!parentURL || !parentURL.startsWith('file:')) return { url: rootPkgUrl, req: rootReq };",
    "  const parentPath = fileURLToPath(parentURL).replaceAll('\\\\', '/');",
    "  if (parentPath.toLowerCase().startsWith((normRepo + '/').toLowerCase())) {",
    '    const rel = parentPath.slice(normRepo.length + 1);',
    "    const parts = rel.split('/');",
    "    if (parts.length >= 2 && ['apps', 'packages', 'tooling'].includes(parts[0])) {",
    "      const pkgJson = path.join(toolchainRoot, parts[0], parts[1], 'package.json');",
    '      if (fs.existsSync(pkgJson)) {',
    '        return { url: pathToFileURL(pkgJson).href, req: createRequire(pkgJson) };',
    '      }',
    '    }',
    '    const directTarget = path.join(toolchainRoot, rel);',
    '    return { url: pathToFileURL(directTarget).href, req: rootReq };',
    '  }',
    '  return { url: rootPkgUrl, req: rootReq };',
    '}',
    'export async function resolve(specifier, context, nextResolve) {',
    '  try {',
    '    return await nextResolve(specifier, context);',
    '  } catch (err) {',
    '    if (',
    '      !specifier ||',
    "      specifier.startsWith('.') ||",
    "      specifier.startsWith('/') ||",
    "      specifier.startsWith('node:') ||",
    "      specifier.startsWith('file:') ||",
    "      specifier.startsWith('data:')",
    '    ) {',
    '      throw err;',
    '    }',
    '    const mapped = mapParentToToolchain(context.parentURL);',
    '    try {',
    '      return await nextResolve(specifier, { ...context, parentURL: mapped.url });',
    '    } catch {',
    '      try {',
    '        return await nextResolve(specifier, { ...context, parentURL: rootPkgUrl });',
    '      } catch {',
    '        try {',
    '          return { url: pathToFileURL(mapped.req.resolve(specifier)).href, shortCircuit: true };',
    '        } catch {',
    '          throw err;',
    '        }',
    '      }',
    '    }',
    '  }',
    '}',
  ].join('\n');

  const hookDataUrl = `data:text/javascript,${encodeURIComponent(hookCode)}`;
  const bootstrapCode = `import { register } from 'node:module'; register(${JSON.stringify(hookDataUrl)});`;
  return `data:text/javascript,${encodeURIComponent(bootstrapCode)}`;
}

export function computeAdaptiveWorkers(vitestTargetCount, explicitWorkers) {
  if (explicitWorkers !== undefined && explicitWorkers !== null && explicitWorkers !== '') {
    const parsed = Number.parseInt(String(explicitWorkers), 10);
    if (Number.isInteger(parsed) && parsed >= 1) {
      return Math.min(parsed, 4);
    }
  }
  const envRaw = process.env.JOY_VITEST_MAX_WORKERS;
  if (envRaw) {
    const parsed = Number.parseInt(envRaw, 10);
    if (Number.isInteger(parsed) && parsed >= 1) {
      return Math.min(parsed, 4);
    }
  }
  // Multi-agent-safe default: 1 worker for <=2 files (2.6x lower RAM vs 4-worker pool),
  // 2 workers for >=3 files so concurrent agents never saturate host RAM/CPU.
  return vitestTargetCount <= 2 ? 1 : 2;
}

export function parseTestTargetArgs(argv) {
  const options = {
    targets: [],
    packages: [],
    changed: false,
    since: undefined,
    impact: false,
    list: false,
    json: false,
    passWithNoTests: false,
    workers: undefined,
    testNamePattern: undefined,
    reporter: undefined,
    bail: undefined,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    // Strip stray "--" tokens so `pnpm ... -- <file>` never drops positional filters!
    if (arg === '--') continue;
    if (arg === '-h' || arg === '--help') {
      options.help = true;
    } else if (arg === '--changed') {
      options.changed = true;
    } else if (arg === '--since' || arg === '--base') {
      options.changed = true;
      options.since = argv[++i];
    } else if (arg.startsWith('--since=')) {
      options.changed = true;
      options.since = arg.slice('--since='.length);
    } else if (arg.startsWith('--base=')) {
      options.changed = true;
      options.since = arg.slice('--base='.length);
    } else if (arg === '--impact' || arg === '--deep') {
      options.impact = true;
    } else if (arg === '--list' || arg === '--dry-run') {
      options.list = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--pass-with-no-tests' || arg === '--passWithNoTests') {
      options.passWithNoTests = true;
    } else if (arg === '--pkg' || arg === '--package' || arg === '-p') {
      const val = argv[++i];
      if (val) options.packages.push(val);
    } else if (arg.startsWith('--pkg=')) {
      options.packages.push(arg.slice('--pkg='.length));
    } else if (arg === '--files') {
      const val = argv[++i];
      if (val) {
        for (const item of val
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)) {
          options.targets.push(item);
        }
      }
    } else if (arg.startsWith('--files=')) {
      for (const item of arg
        .slice('--files='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)) {
        options.targets.push(item);
      }
    } else if (arg === '--workers' || arg === '--maxWorkers' || arg === '-w') {
      options.workers = argv[++i];
    } else if (arg.startsWith('--workers=')) {
      options.workers = arg.slice('--workers='.length);
    } else if (arg.startsWith('--maxWorkers=')) {
      options.workers = arg.slice('--maxWorkers='.length);
    } else if (arg === '-t' || arg === '--grep' || arg === '--testNamePattern') {
      options.testNamePattern = argv[++i];
    } else if (arg.startsWith('--testNamePattern=')) {
      options.testNamePattern = arg.slice('--testNamePattern='.length);
    } else if (arg.startsWith('--grep=')) {
      options.testNamePattern = arg.slice('--grep='.length);
    } else if (arg === '--reporter') {
      options.reporter = argv[++i];
    } else if (arg.startsWith('--reporter=')) {
      options.reporter = arg.slice('--reporter='.length);
    } else if (arg === '--bail') {
      const next = argv[i + 1];
      if (next && /^\d+$/.test(next)) {
        options.bail = next;
        i += 1;
      } else {
        options.bail = '1';
      }
    } else if (arg.startsWith('--bail=')) {
      options.bail = arg.slice('--bail='.length);
    } else if (arg === '--run' || arg === 'run') {
      // Always runs in non-watch single-run mode.
    } else if (arg === '--watch' || arg.startsWith('--watch=')) {
      throw new Error(
        'Watch mode is disabled in test-target.mjs to prevent interactive agent hangs.',
      );
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown flag "${arg}". Pass --help for supported options.`);
    } else {
      options.targets.push(arg);
    }
  }

  return options;
}

export function resolveTestExecutionPlan(options, repoRoot = DEFAULT_REPO_ROOT) {
  const graph = loadWorkspaceGraph(repoRoot);
  const fileIndex = loadRepoFileIndex(repoRoot);

  const vitestFiles = new Set();
  const nodeTestFiles = new Set();
  const sourceTargets = new Set();
  const scopedPackages = new Set();
  const unmatchedTokens = [];
  const subfilters = [];

  for (const pkgQuery of options.packages) {
    const pkg = resolvePackageQuery(graph, pkgQuery);
    if (!pkg) {
      unmatchedTokens.push(pkgQuery);
      continue;
    }
    scopedPackages.add(pkg.dir);
  }

  if (options.changed) {
    for (const changedFile of getGitChangedFiles(repoRoot, options.since)) {
      const kind = classifyTestFileKind(changedFile);
      if (kind === 'vitest') vitestFiles.add(changedFile);
      else if (kind === 'node-test') nodeTestFiles.add(changedFile);
      else sourceTargets.add(changedFile);
    }
  }

  let hasExplicitFileOrDirTarget = false;
  for (const rawTarget of options.targets) {
    const maybeAbs = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(repoRoot, rawTarget);
    const relCandidate = toPosixPath(path.relative(repoRoot, maybeAbs));

    if (fs.existsSync(maybeAbs)) {
      const stat = fs.statSync(maybeAbs);
      if (stat.isDirectory()) {
        const pkg = resolvePackageQuery(graph, relCandidate);
        if (pkg && relCandidate === pkg.dir) {
          scopedPackages.add(pkg.dir);
          continue;
        }
        hasExplicitFileOrDirTarget = true;
        const dirPrefix = `${relCandidate.replace(/\/+$/, '')}/`;
        for (const vf of fileIndex.vitestFiles) {
          if (vf.startsWith(dirPrefix)) vitestFiles.add(vf);
        }
        for (const nf of fileIndex.nodeTestFiles) {
          if (nf.startsWith(dirPrefix)) nodeTestFiles.add(nf);
        }
        continue;
      }
      if (stat.isFile()) {
        hasExplicitFileOrDirTarget = true;
        const kind = classifyTestFileKind(relCandidate);
        if (kind === 'vitest') vitestFiles.add(relCandidate);
        else if (kind === 'node-test') nodeTestFiles.add(relCandidate);
        else sourceTargets.add(relCandidate);
        continue;
      }
    }

    const pkg = resolvePackageQuery(graph, rawTarget);
    if (pkg) {
      scopedPackages.add(pkg.dir);
      continue;
    }

    subfilters.push(toPosixPath(rawTarget).toLowerCase());
  }

  // Apply scoped packages + optional substring filters (e.g. `test-target.mjs desktop origin-policy`).
  // Never expand a scopedPackage to all package tests if explicit file/dir targets were already matched!
  if (scopedPackages.size > 0) {
    if (subfilters.length > 0) {
      for (const pkgDir of scopedPackages) {
        const prefix = `${pkgDir}/`;
        for (const vf of fileIndex.vitestFiles) {
          if (vf.startsWith(prefix) && subfilters.some((f) => vf.toLowerCase().includes(f))) {
            vitestFiles.add(vf);
          }
        }
        for (const nf of fileIndex.nodeTestFiles) {
          if (nf.startsWith(prefix) && subfilters.some((f) => nf.toLowerCase().includes(f))) {
            nodeTestFiles.add(nf);
          }
        }
      }
    } else if (!hasExplicitFileOrDirTarget && !options.changed) {
      for (const pkgDir of scopedPackages) {
        const prefix = `${pkgDir}/`;
        for (const vf of fileIndex.vitestFiles) {
          if (vf.startsWith(prefix)) vitestFiles.add(vf);
        }
        for (const nf of fileIndex.nodeTestFiles) {
          if (nf.startsWith(prefix)) nodeTestFiles.add(nf);
        }
      }
    }
  } else if (subfilters.length > 0) {
    for (const sub of subfilters) {
      let hit = false;
      for (const vf of fileIndex.vitestFiles) {
        if (vf.toLowerCase().includes(sub)) {
          vitestFiles.add(vf);
          hit = true;
        }
      }
      for (const nf of fileIndex.nodeTestFiles) {
        if (nf.toLowerCase().includes(sub)) {
          nodeTestFiles.add(nf);
          hit = true;
        }
      }
      // Also check if substring matches a unique source file -> resolve its tests!
      if (!hit) {
        const matchingSources = fileIndex.sourceFiles.filter((sf) =>
          sf.toLowerCase().endsWith(sub.endsWith('.ts') ? sub : `${sub}.ts`),
        );
        if (matchingSources.length > 0 && matchingSources.length <= 5) {
          for (const sf of matchingSources) sourceTargets.add(sf);
          hit = true;
        }
      }
      if (!hit) unmatchedTokens.push(sub);
    }
  }

  let impactReport = null;
  if (sourceTargets.size > 0) {
    impactReport = analyzeFilesImpact([...sourceTargets], {
      repoRoot,
      graph,
      fileIndex,
      includeCrossPackage: options.impact,
    });
    const chosenVitest = options.impact
      ? impactReport.tests.impactVitest
      : impactReport.tests.primaryVitest;
    for (const vf of chosenVitest) vitestFiles.add(vf);
    for (const nf of impactReport.tests.nodeTests) {
      // Only auto-run conditional bundle-policy gate when `--impact` or `.mjs` directly touched
      if (
        options.impact ||
        !impactReport.tests.policyGates.nodeTestGates.includes(nf) ||
        [...sourceTargets].some((s) => s.endsWith('.mjs') || s.endsWith('vite.config.ts'))
      ) {
        nodeTestFiles.add(nf);
      }
    }
  }

  const finalVitestFiles = [...vitestFiles].sort();
  const finalNodeTestFiles = [...nodeTestFiles].sort();
  const workers = computeAdaptiveWorkers(finalVitestFiles.length, options.workers);

  return {
    vitestFiles: finalVitestFiles,
    nodeTestFiles: finalNodeTestFiles,
    playwrightHints: impactReport?.tests.playwrightHints ?? [],
    policyGates: impactReport?.tests.policyGates ?? { vitestGates: [], nodeTestGates: [] },
    unmatchedTokens,
    workers,
  };
}

function printHelp() {
  console.log(
    [
      'Usage: node tooling/agent-context/test-target.mjs [targets...] [options]',
      '',
      'Fast alias-preserving targeted Vitest + node:test runner (zero pnpm `--` trap, dynamic include narrowing).',
      '',
      'Targets:',
      '  <test-file>          Exact Vitest (.test.ts/.tsx) or node:test (.test.mjs) path',
      '  <source-file>        Resolves direct sibling + 1-hop importer tests (<100ms, no barrel explosion)',
      '  <package|dir>        Package name/shorthand (e.g. commands, desktop, @joy-media/cli) or directory',
      '  <pkg> <substring>    Filter tests inside a package (e.g. `desktop origin-policy`)',
      '',
      'Options:',
      '  --changed            Resolve targets from uncommitted git changes',
      '  --since <ref>        Include git diff changes since <ref> (e.g. origin/main)',
      '  --impact             Expand source targets to 1-hop cross-package importers + policy gates',
      '  --pkg <name>         Explicit workspace package filter',
      '  --files <a,b>        Comma-separated target files',
      '  -t, --grep <regex>   Filter test names (also accepts --testNamePattern)',
      '  --workers <1..4>     Override adaptive worker cap (default: 1 for <=2 files, 2 for >=3 files)',
      '  --list, --dry-run    Print resolved test files & worker cap in <100ms without booting Vitest',
      '  --pass-with-no-tests Exit 0 when no test targets match',
      '  --json               Emit structured JSON summary',
    ].join('\n'),
  );
}

export function runTestTargetCli(argv = process.argv.slice(2), repoRoot = DEFAULT_REPO_ROOT) {
  const startedAt = performance.now();
  let options;
  try {
    options = parseTestTargetArgs(argv);
  } catch (error) {
    console.error(`[test-target] ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  if (options.help) {
    printHelp();
    return 0;
  }

  if (options.targets.length === 0 && options.packages.length === 0 && !options.changed) {
    console.error(
      '[test-target] Refusing full-repo 1,765-file run without an explicit target or --changed. Pass --help for usage.',
    );
    return 1;
  }

  const plan = resolveTestExecutionPlan(options, repoRoot);
  const resolveMs = Math.round(performance.now() - startedAt);
  const totalSuites = plan.vitestFiles.length + plan.nodeTestFiles.length;

  if (options.list) {
    const payload = {
      ok: totalSuites > 0 || options.passWithNoTests,
      mode: 'list',
      resolveMs,
      workers: plan.workers,
      vitestCount: plan.vitestFiles.length,
      nodeTestCount: plan.nodeTestFiles.length,
      vitestFiles: plan.vitestFiles,
      nodeTestFiles: plan.nodeTestFiles,
      playwrightHints: plan.playwrightHints,
      unmatchedTokens: plan.unmatchedTokens,
    };
    if (options.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(
        `[test-target] Resolved ${plan.vitestFiles.length} Vitest + ${plan.nodeTestFiles.length} node:test suite(s) in ${resolveMs}ms (maxWorkers=${plan.workers})`,
      );
      for (const vf of plan.vitestFiles) console.log(`  vitest    ${vf}`);
      for (const nf of plan.nodeTestFiles) console.log(`  node:test ${nf}`);
      for (const pw of plan.playwrightHints) console.log(`  e2e-hint  ${pw.command}`);
      if (plan.unmatchedTokens.length > 0) {
        console.log(`  unmatched ${plan.unmatchedTokens.join(', ')}`);
      }
    }
    return payload.ok ? 0 : 1;
  }

  if (totalSuites === 0) {
    const payload = {
      ok: options.passWithNoTests,
      resolveMs,
      elapsedMs: Math.round(performance.now() - startedAt),
      vitestFiles: [],
      nodeTestFiles: [],
      unmatchedTokens: plan.unmatchedTokens,
      message: 'No matching Vitest or node:test files resolved.',
    };
    if (options.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.error(
        `[test-target] ${payload.message}${plan.unmatchedTokens.length > 0 ? ` Unmatched: ${plan.unmatchedTokens.join(', ')}` : ''}`,
      );
    }
    return options.passWithNoTests ? 0 : 1;
  }

  let vitestExitCode = 0;
  let vitestMs = 0;
  const toolchainRoot = resolveToolchainRoot(repoRoot);
  if (plan.vitestFiles.length > 0) {
    const vitestBin = path.join(toolchainRoot, 'node_modules/vitest/vitest.mjs');
    const targetedConfig = path.join(repoRoot, 'vitest.targeted.config.ts');
    const vitestArgs = [
      vitestBin,
      'run',
      '--root',
      repoRoot,
      '--config',
      targetedConfig,
      `--maxWorkers=${plan.workers}`,
    ];
    if (options.testNamePattern) {
      vitestArgs.push('-t', options.testNamePattern);
    }
    if (options.reporter) {
      vitestArgs.push(`--reporter=${options.reporter}`);
    }
    if (options.bail) {
      vitestArgs.push(`--bail=${options.bail}`);
    }
    vitestArgs.push(...plan.vitestFiles);

    if (!options.json) {
      console.log(
        `[test-target] Running ${plan.vitestFiles.length} Vitest suite(s) (maxWorkers=${plan.workers}, resolved in ${resolveMs}ms)...`,
      );
    }

    const extraNodePaths = [path.join(toolchainRoot, 'node_modules')];
    const seenPkgDirs = new Set();
    for (const vf of plan.vitestFiles) {
      const parts = vf.split('/');
      if (parts.length >= 2 && ['apps', 'packages', 'tooling'].includes(parts[0])) {
        const pkgRel = `${parts[0]}/${parts[1]}`;
        if (!seenPkgDirs.has(pkgRel)) {
          seenPkgDirs.add(pkgRel);
          const pkgNm = path.join(toolchainRoot, pkgRel, 'node_modules');
          if (fs.existsSync(pkgNm)) extraNodePaths.push(pkgNm);
        }
      }
    }
    if (process.env.NODE_PATH) extraNodePaths.push(process.env.NODE_PATH);

    const vStart = performance.now();
    const res = spawnSync(process.execPath, vitestArgs, {
      cwd: repoRoot,
      stdio: options.json ? 'pipe' : 'inherit',
      encoding: options.json ? 'utf8' : undefined,
      env: {
        ...process.env,
        NODE_PATH: extraNodePaths.join(path.delimiter),
        JOY_VITEST_TOOLCHAIN_ROOT: toolchainRoot,
        JOY_VITEST_INCLUDE: JSON.stringify(plan.vitestFiles),
        JOY_VITEST_MAX_WORKERS: String(plan.workers),
      },
    });
    vitestMs = Math.round(performance.now() - vStart);
    vitestExitCode = res.status ?? 1;
    if (options.json && vitestExitCode !== 0) {
      process.stderr.write(String(res.stderr || res.stdout || ''));
    }
  }

  let nodeTestExitCode = 0;
  let nodeTestMs = 0;
  if (plan.nodeTestFiles.length > 0 && vitestExitCode === 0) {
    if (!options.json) {
      console.log(`[test-target] Running ${plan.nodeTestFiles.length} node:test suite(s)...`);
    }
    const nStart = performance.now();
    const useExternalToolchain = path.resolve(toolchainRoot) !== path.resolve(repoRoot);
    const nodeArgs = useExternalToolchain
      ? ['--import', buildWorktreeEsmRegisterImport(repoRoot, toolchainRoot), '--test']
      : ['--test'];
    if (options.testNamePattern) {
      nodeArgs.push(`--test-name-pattern=${options.testNamePattern}`);
    }
    nodeArgs.push(...plan.nodeTestFiles);
    const extraNodePaths = [path.join(toolchainRoot, 'node_modules')];
    const seenPkgDirs = new Set();
    for (const nf of plan.nodeTestFiles) {
      const parts = nf.split('/');
      if (parts.length >= 2 && ['apps', 'packages', 'tooling'].includes(parts[0])) {
        const pkgRel = `${parts[0]}/${parts[1]}`;
        if (!seenPkgDirs.has(pkgRel)) {
          seenPkgDirs.add(pkgRel);
          const pkgNm = path.join(toolchainRoot, pkgRel, 'node_modules');
          if (fs.existsSync(pkgNm)) extraNodePaths.push(pkgNm);
        }
      }
    }
    if (process.env.NODE_PATH) extraNodePaths.push(process.env.NODE_PATH);
    const res = spawnSync(process.execPath, nodeArgs, {
      cwd: repoRoot,
      stdio: options.json ? 'pipe' : 'inherit',
      encoding: options.json ? 'utf8' : undefined,
      env: {
        ...process.env,
        NODE_PATH: extraNodePaths.join(path.delimiter),
      },
    });
    nodeTestMs = Math.round(performance.now() - nStart);
    nodeTestExitCode = res.status ?? 1;
    if (options.json && nodeTestExitCode !== 0) {
      process.stderr.write(String(res.stderr || res.stdout || ''));
    }
  }

  const exitCode = vitestExitCode !== 0 ? vitestExitCode : nodeTestExitCode;
  const elapsedMs = Math.round(performance.now() - startedAt);

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ok: exitCode === 0,
          exitCode,
          resolveMs,
          vitestMs,
          nodeTestMs,
          elapsedMs,
          workers: plan.workers,
          vitestFiles: plan.vitestFiles,
          nodeTestFiles: plan.nodeTestFiles,
          playwrightHints: plan.playwrightHints,
        },
        null,
        2,
      ),
    );
  }

  return exitCode;
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  process.exitCode = runTestTargetCli();
}
