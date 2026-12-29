#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeFilesImpact,
  DEFAULT_REPO_ROOT,
  getGitChangedFiles,
  loadRepoFileIndex,
  loadWorkspaceGraph,
  resolvePackageQuery,
  toPosixPath,
  traceDesktopIpc,
} from './workspace-graph.mjs';

function toPs51SafeRecipe(pkgName, scriptName, rawCmd) {
  if (pkgName === 'joy-media (root)') {
    if (scriptName === 'check') {
      return 'pnpm typecheck; if ($LASTEXITCODE -eq 0) { pnpm lint }; if ($LASTEXITCODE -eq 0) { pnpm format:check }; if ($LASTEXITCODE -eq 0) { pnpm test }';
    }
    return `pnpm ${scriptName}`;
  }
  if (scriptName === 'test') {
    return `node tooling/agent-context/test-target.mjs ${pkgName}`;
  }
  if (rawCmd.includes('&&')) {
    return `pnpm --filter ${pkgName} ${scriptName}  # note: do NOT paste inner '&&' directly in PowerShell 5.1; use ';'`;
  }
  return `pnpm --filter ${pkgName} ${scriptName}`;
}

function parseContextArgs(argv) {
  const positional = [];
  let json = false;
  let changed = false;
  let since = undefined;
  let kind = undefined;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '-h' || arg === '--help') help = true;
    else if (arg === '--json') json = true;
    else if (arg === '--changed') changed = true;
    else if (arg === '--since' || arg === '--base') {
      changed = true;
      since = argv[++i];
    } else if (arg.startsWith('--since=')) {
      changed = true;
      since = arg.slice('--since='.length);
    } else if (arg === '--kind') {
      kind = argv[++i];
    } else if (arg.startsWith('--kind=')) {
      kind = arg.slice('--kind='.length);
    } else {
      positional.push(arg);
    }
  }

  return {
    subcommand: positional[0] ?? 'map',
    args: positional.slice(1),
    json,
    changed,
    since,
    kind,
    help,
  };
}

function countTestsByPackage(graph, fileIndex) {
  const counts = new Map(graph.packages.map((p) => [p.dir, { vitest: 0, nodeTests: 0 }]));
  for (const vf of fileIndex.vitestFiles) {
    for (const pkg of graph.packages) {
      if (vf.startsWith(`${pkg.dir}/`)) {
        counts.get(pkg.dir).vitest += 1;
        break;
      }
    }
  }
  for (const nf of fileIndex.nodeTestFiles) {
    for (const pkg of graph.packages) {
      if (nf.startsWith(`${pkg.dir}/`)) {
        counts.get(pkg.dir).nodeTests += 1;
        break;
      }
    }
  }
  return counts;
}

function printHelp() {
  console.log(
    [
      'Usage: node tooling/agent-context/context.mjs <subcommand> [args...] [--json]',
      '',
      'Sub-200ms 1-call workspace DAG, Desktop IPC/ACP bridge, editorChunk & test-target resolver.',
      '',
      'Subcommands:',
      '  map [--kind app|package|tooling]     47-package dependency & reverse-closure blast-radius map',
      '  pkg <name|short|dir>                 Package deps, tsconfig drift, Vitest aliases, scripts & test target',
      '  impact <paths...|--changed>          Imports, reverse importers, editorChunk 640 KiB check & test commands',
      '  ipc [query]                          Trace Desktop IPC channels -> preload -> main handlers -> renderer -> tests',
      '  scripts [query]                      Search root & workspace scripts with PowerShell-5.1-safe recipes',
      '',
      'Flags:',
      '  --changed [--since <ref>]            Use git changed files for `impact`',
      '  --json                               Structured JSON output',
    ].join('\n'),
  );
}

export function runContextCli(argv = process.argv.slice(2), repoRoot = DEFAULT_REPO_ROOT) {
  const startedAt = performance.now();
  const parsed = parseContextArgs(argv);

  if (parsed.help || parsed.subcommand === 'help') {
    printHelp();
    return 0;
  }

  if (parsed.subcommand === 'map') {
    const graph = loadWorkspaceGraph(repoRoot);
    const fileIndex = loadRepoFileIndex(repoRoot);
    const testCounts = countTestsByPackage(graph, fileIndex);
    const filtered = parsed.kind
      ? graph.packages.filter((p) => p.kind === parsed.kind)
      : graph.packages;

    const rows = filtered.map((p) => {
      const tc = testCounts.get(p.dir) ?? { vitest: 0, nodeTests: 0 };
      return {
        name: p.name,
        shortName: p.shortName,
        dir: p.dir,
        kind: p.kind,
        depsCount: p.allDeps.length,
        reverseDepsCount: p.reverseDeps.length,
        reverseClosureCount: p.reverseClosure.length,
        vitestSuites: tc.vitest,
        nodeTestSuites: tc.nodeTests,
        hasLocalVitestConfig: p.hasLocalVitestConfig,
        inRootTsconfig: p.inRootTsconfig,
      };
    });

    const elapsedMs = Math.round(performance.now() - startedAt);
    if (parsed.json) {
      console.log(
        JSON.stringify(
          {
            elapsedMs,
            totalPackages: graph.packages.length,
            totalVitestSuites: fileIndex.vitestFiles.length,
            totalNodeTestSuites: fileIndex.nodeTestFiles.length,
            totalPlaywrightSpecs: fileIndex.playwrightFiles.length,
            totalVitestAliases: graph.aliases.length,
            packages: rows,
          },
          null,
          2,
        ),
      );
      return 0;
    }

    console.log(
      `[context:map] ${graph.packages.length} workspace packages | ${graph.aliases.length} Vitest aliases | ${fileIndex.vitestFiles.length} Vitest + ${fileIndex.nodeTestFiles.length} node:test + ${fileIndex.playwrightFiles.length} Playwright suites (${elapsedMs}ms)`,
    );
    for (const r of rows) {
      const flags = [
        r.hasLocalVitestConfig ? 'local-vitest' : null,
        !r.inRootTsconfig ? 'no-root-tsconfig' : null,
      ]
        .filter(Boolean)
        .join(',');
      console.log(
        `  ${r.dir.padEnd(34)} deps=${String(r.depsCount).padStart(2)} rev=${String(r.reverseDepsCount).padStart(2)} closure=${String(r.reverseClosureCount).padStart(2)} tests=${String(r.vitestSuites).padStart(3)}v/${String(r.nodeTestSuites).padStart(2)}n${flags ? ` [${flags}]` : ''}`,
      );
    }
    return 0;
  }

  if (parsed.subcommand === 'pkg') {
    const graph = loadWorkspaceGraph(repoRoot);
    const query = parsed.args[0];
    if (!query) {
      console.error(
        '[context:pkg] Missing package query (e.g. `desktop`, `commands`, `apps/cli`).',
      );
      return 1;
    }
    const pkg = resolvePackageQuery(graph, query);
    if (!pkg) {
      const suggestions = graph.packages
        .filter((p) => p.shortName.includes(query.toLowerCase()))
        .map((p) => p.shortName)
        .slice(0, 6);
      console.error(
        `[context:pkg] Unknown package "${query}".${suggestions.length > 0 ? ` Did you mean: ${suggestions.join(', ')}?` : ''}`,
      );
      return 1;
    }

    const pkgFiles = loadRepoFileIndex(repoRoot, [pkg.dir]);
    const fastTestCmd = `node tooling/agent-context/test-target.mjs ${pkg.shortName}`;
    const payload = {
      elapsedMs: Math.round(performance.now() - startedAt),
      name: pkg.name,
      shortName: pkg.shortName,
      dir: pkg.dir,
      kind: pkg.kind,
      version: pkg.version,
      description: pkg.description,
      hasTsconfig: pkg.hasTsconfig,
      inRootTsconfig: pkg.inRootTsconfig,
      hasLocalVitestConfig: pkg.hasLocalVitestConfig,
      vitestAliases: pkg.vitestAliases,
      dependencies: {
        all: pkg.allDeps,
        onlyInPackageJson: pkg.depsOnlyInPkgJson,
        onlyInTsconfig: pkg.depsOnlyInTsconfig,
      },
      reverseDeps: pkg.reverseDeps,
      reverseClosure: pkg.reverseClosure,
      scripts: Object.fromEntries(
        Object.entries(pkg.scripts).map(([k, v]) => [
          k,
          { raw: v, ps51Safe: toPs51SafeRecipe(pkg.name, k, String(v)) },
        ]),
      ),
      tests: {
        vitestCount: pkgFiles.vitestFiles.length,
        nodeTestCount: pkgFiles.nodeTestFiles.length,
        vitestSample: pkgFiles.vitestFiles.slice(0, 10),
        nodeTestFiles: pkgFiles.nodeTestFiles,
        fastCommand: fastTestCmd,
      },
    };

    if (parsed.json) {
      console.log(JSON.stringify(payload, null, 2));
      return 0;
    }

    console.log(
      `[context:pkg] ${pkg.name} (${pkg.dir}) — v${pkg.version} (${payload.elapsedMs}ms)`,
    );
    if (pkg.description) console.log(`  desc: ${pkg.description}`);
    console.log(`  deps (${pkg.allDeps.length}): ${pkg.allDeps.join(', ') || '(none)'}`);
    if (pkg.depsOnlyInPkgJson.length > 0 || pkg.depsOnlyInTsconfig.length > 0) {
      console.log(
        `  graph-drift: pkgJsonOnly=[${pkg.depsOnlyInPkgJson.join(', ')}] tsconfigOnly=[${pkg.depsOnlyInTsconfig.join(', ')}]`,
      );
    }
    console.log(
      `  reverseDeps (${pkg.reverseDeps.length}): ${pkg.reverseDeps.join(', ') || '(leaf)'}`,
    );
    console.log(
      `  blastRadius (closure=${pkg.reverseClosure.length}): ${pkg.reverseClosure.join(', ')}`,
    );
    if (pkg.vitestAliases.length > 0) {
      console.log(
        `  aliases: ${pkg.vitestAliases.map((a) => `${a.specifier} -> ${a.target}`).join('; ')}`,
      );
    }
    console.log('  scripts (PS5.1-safe):');
    for (const [k, info] of Object.entries(payload.scripts)) {
      console.log(`    ${k.padEnd(20)} -> ${info.ps51Safe}`);
    }
    console.log(
      `  tests: ${pkgFiles.vitestFiles.length} Vitest, ${pkgFiles.nodeTestFiles.length} node:test | run: ${fastTestCmd}`,
    );
    return 0;
  }

  if (parsed.subcommand === 'impact') {
    const graph = loadWorkspaceGraph(repoRoot);
    const fileIndex = loadRepoFileIndex(repoRoot);
    const rawInputs = parsed.changed
      ? [...getGitChangedFiles(repoRoot, parsed.since), ...parsed.args]
      : parsed.args;

    if (rawInputs.length === 0) {
      console.error(
        '[context:impact] Provide one or more file/directory paths or --changed [--since <ref>].',
      );
      return 1;
    }

    const expandedFiles = [];
    for (const raw of rawInputs) {
      const abs = path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw);
      const rel = toPosixPath(path.relative(repoRoot, abs));
      if (!fs.existsSync(abs)) continue;
      if (fs.statSync(abs).isDirectory()) {
        const prefix = `${rel.replace(/\/+$/, '')}/`;
        for (const sf of fileIndex.sourceFiles) {
          if (sf.startsWith(prefix) && expandedFiles.length < 40) expandedFiles.push(sf);
        }
      } else {
        expandedFiles.push(rel);
      }
    }

    const report = analyzeFilesImpact(expandedFiles, {
      repoRoot,
      graph,
      fileIndex,
      includeCrossPackage: true,
    });
    const elapsedMs = Math.round(performance.now() - startedAt);
    const fastPrimaryCmd =
      report.tests.primaryVitest.length > 0 || report.tests.nodeTests.length > 0
        ? `node tooling/agent-context/test-target.mjs ${expandedFiles.slice(0, 6).join(' ')}`
        : null;
    const fastImpactCmd =
      report.tests.impactVitest.length > 0 || report.tests.nodeTests.length > 0
        ? `node tooling/agent-context/test-target.mjs --impact ${expandedFiles.slice(0, 6).join(' ')}`
        : null;

    const payload = {
      elapsedMs,
      ...report,
      recommendedCommands: {
        primaryTest: fastPrimaryCmd,
        impactTest: fastImpactCmd,
        policyGates: [
          ...report.tests.policyGates.nodeTestGates.map((f) => `node --test ${f}`),
          ...report.tests.policyGates.vitestGates.map(
            (f) => `node tooling/agent-context/test-target.mjs ${f}`,
          ),
        ],
        playwrightSingleProject: report.tests.playwrightHints.map((h) => h.command),
      },
    };

    if (parsed.json) {
      console.log(JSON.stringify(payload, null, 2));
      return 0;
    }

    console.log(
      `[context:impact] Analyzed ${report.targets.length} file(s) across [${report.owningPackages.join(', ')}] (closure=${report.affectedPackagesClosure.length} pkgs, ${elapsedMs}ms)`,
    );
    for (const f of report.files) {
      console.log(`  file: ${f.file} (${f.package ?? 'root'})`);
      console.log(
        `    imports (${f.directImports.length}): ${f.directImports.slice(0, 8).join(', ') || '(none)'}`,
      );
      console.log(
        `    1-hop importers: intra=${f.intraPackageImporters.length} cross=${f.crossPackageImporterCount}`,
      );
      if (f.editorChunk) {
        console.log(
          `    editorChunk: ${f.editorChunk.chunk} (cap ${f.editorChunk.budgetKiB} KiB) -> imports chunks [${f.editorChunk.importedChunks.join(', ')}]`,
        );
        for (const w of f.editorChunk.warnings) {
          console.log(`    WARNING: ${w}`);
        }
      }
    }
    console.log(
      `  vitest targets: primary=${report.tests.primaryVitest.length} (with --impact=${report.tests.impactVitest.length})`,
    );
    for (const vf of report.tests.primaryVitest.slice(0, 10)) console.log(`    ${vf}`);
    if (report.tests.nodeTests.length > 0) {
      console.log(`  node:test targets: ${report.tests.nodeTests.join(', ')}`);
    }
    if (fastPrimaryCmd) console.log(`  run-fast:   ${fastPrimaryCmd}`);
    if (fastImpactCmd && fastImpactCmd !== fastPrimaryCmd) {
      console.log(`  run-impact: ${fastImpactCmd}`);
    }
    for (const pw of report.tests.playwrightHints) {
      console.log(`  e2e-single-project: ${pw.command}`);
    }
    return 0;
  }

  if (parsed.subcommand === 'ipc') {
    const query = parsed.args.join(' ');
    const trace = traceDesktopIpc(repoRoot, query);
    const elapsedMs = Math.round(performance.now() - startedAt);
    const payload = { elapsedMs, ...trace };

    if (parsed.json) {
      console.log(JSON.stringify(payload, null, 2));
      return 0;
    }

    if (trace.mode === 'summary') {
      console.log(
        `[context:ipc] ${trace.totalAllowlistedChannels} allowlisted IPC channels + ${trace.preloadBridgeMethods.length} preload bridge methods (${elapsedMs}ms)`,
      );
      console.log(
        `  namespaces: ${trace.namespaces.map((n) => `${n.namespace}(${n.count})`).join(', ')}`,
      );
      console.log(
        `  preload joyDesktop: ${trace.preloadBridgeMethods.map((m) => m.method).join(', ')}`,
      );
      console.log(
        `  tip: pass a query, e.g. \`node tooling/agent-context/context.mjs ipc acp.prompt\``,
      );
      return 0;
    }

    console.log(
      `[context:ipc] Query "${query}" matched ${trace.totalMatchedChannels} channel(s) and ${trace.preloadMethods.length} preload method(s) (${elapsedMs}ms)`,
    );
    for (const ch of trace.channels) {
      console.log(
        `  channel: ${ch.channel}${ch.constantName ? ` (${ch.constantName})` : ''} [${ch.family}]`,
      );
      if (ch.contract.length > 0) console.log(`    contract: ${ch.contract.join(', ')}`);
      if (ch.preload.length > 0) console.log(`    preload:  ${ch.preload.join(', ')}`);
      console.log(
        `    main:     ${ch.mainHandlers.join(', ') || '(see media-channel / handler table)'}`,
      );
      console.log(`    renderer: ${ch.rendererCallers.join(', ') || '(none)'}`);
      console.log(`    tests:    ${ch.tests.join(', ') || '(none)'}`);
    }
    for (const pm of trace.preloadMethods) {
      console.log(`  bridge: ${pm.method} (${pm.preloadLocation})`);
      console.log(`    callers:  ${pm.callers.join(', ') || '(none)'}`);
      console.log(`    tests:    ${pm.tests.join(', ') || '(none)'}`);
    }
    return 0;
  }

  if (parsed.subcommand === 'scripts') {
    const graph = loadWorkspaceGraph(repoRoot);
    const query = parsed.args.join(' ').trim().toLowerCase();
    const matches = [];

    const builtinAgentTools = [
      {
        owner: 'tooling/agent-context',
        script: 'test-target',
        raw: 'node tooling/agent-context/test-target.mjs <target|--changed>',
        ps51Safe: 'node tooling/agent-context/test-target.mjs <target|--changed>',
      },
      {
        owner: 'tooling/agent-context',
        script: 'context',
        raw: 'node tooling/agent-context/context.mjs <map|pkg|impact|ipc|scripts>',
        ps51Safe: 'node tooling/agent-context/context.mjs <map|pkg|impact|ipc|scripts>',
      },
    ];

    for (const tool of builtinAgentTools) {
      if (
        !query ||
        tool.script.includes(query) ||
        tool.raw.toLowerCase().includes(query) ||
        tool.owner.includes(query)
      ) {
        matches.push(tool);
      }
    }

    for (const [name, raw] of Object.entries(graph.rootScripts)) {
      const text = `${name} ${raw}`.toLowerCase();
      if (!query || text.includes(query)) {
        matches.push({
          owner: 'joy-media (root)',
          script: name,
          raw: String(raw),
          ps51Safe: toPs51SafeRecipe('joy-media (root)', name, String(raw)),
        });
      }
    }

    for (const pkg of graph.packages) {
      for (const [name, raw] of Object.entries(pkg.scripts)) {
        const text = `${pkg.name} ${pkg.dir} ${name} ${raw}`.toLowerCase();
        if (!query || text.includes(query)) {
          matches.push({
            owner: pkg.name,
            dir: pkg.dir,
            script: name,
            raw: String(raw),
            ps51Safe: toPs51SafeRecipe(pkg.name, name, String(raw)),
          });
        }
      }
    }

    const elapsedMs = Math.round(performance.now() - startedAt);
    if (parsed.json) {
      console.log(
        JSON.stringify({ elapsedMs, query, count: matches.length, scripts: matches }, null, 2),
      );
      return 0;
    }

    console.log(
      `[context:scripts] ${matches.length} script(s) matching "${query || '*'}" (${elapsedMs}ms)`,
    );
    for (const m of matches.slice(0, 40)) {
      console.log(`  ${m.owner} :: ${m.script}`);
      console.log(`    ps51: ${m.ps51Safe}`);
    }
    return 0;
  }

  console.error(`[context] Unknown subcommand "${parsed.subcommand}". Pass --help for usage.`);
  return 1;
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  process.exitCode = runContextCli();
}
