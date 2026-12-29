import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  collectRepoFilesRelative,
  makeResult,
  normalizeLf,
  readFileSafe,
  runCasContractSimulation,
  sha256Hex,
  validateAgentsMdGuardrail,
  validateAgentWiring,
  validateBrowserSourcesNoNodeImports,
  validateBundleMetrics,
  validateCasThreeWaySources,
  validateCiWorkflowRunnerPolicy,
  validateCrlfHashNormalization,
  validateElectronUiPatterns,
  validateNoEagerPixiInEntry,
  validateOfflineLoopbackCsp,
  validateOpenFilmBridgeSource,
  validateOpenFilmStatelessScene,
  validatePersianZwnj,
  validatePowerShell51Command,
  validateRtlLayoutCss,
  validateScopedVitestCommand,
  validateSelfHostedDockerfile,
  validateTestFileHygiene,
  validateTypeFloorStylesheets,
  validateVersionLockstep,
  validateVitestConfigSource,
  validateViteBundleConfigSource,
  validateWindowsIpcSource,
} from './validators.mjs';

function mergeResults(results, advisories = []) {
  const assertions = results.reduce((sum, r) => sum + r.assertions, 0);
  const violations = results.flatMap((r) => r.violations);
  return makeResult(assertions, violations, { advisories });
}

function captureFirst(source, regex) {
  const match = source ? regex.exec(source) : null;
  return match ? match[1] : null;
}

function isCodegraphTrackedInRepo(repoRoot) {
  if (existsSync(join(repoRoot, '.git'))) {
    try {
      const tracked = execFileSync('git', ['-C', repoRoot, 'ls-files', '--', '.codegraph'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      }).trim();
      return tracked.length > 0;
    } catch {
      // Fall through to filesystem check when git is unavailable.
    }
  }
  return existsSync(resolve(repoRoot, '.codegraph'));
}

function collectWorkspacePackageJsons(repoRoot) {
  const entries = [];
  const rootPkgText = readFileSafe(join(repoRoot, 'package.json'));
  if (rootPkgText) {
    entries.push({ file: 'package.json', packageJson: JSON.parse(rootPkgText) });
  }
  for (const parent of ['apps', 'packages', 'tooling']) {
    const parentDir = join(repoRoot, parent);
    if (!existsSync(parentDir)) continue;
    for (const dirent of readdirSync(parentDir, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      const rel = `${parent}/${dirent.name}/package.json`;
      const raw = readFileSafe(join(repoRoot, rel));
      if (!raw) continue;
      try {
        entries.push({ file: rel, packageJson: JSON.parse(raw) });
      } catch {
        // Ignore malformed non-JSON fixtures.
      }
    }
  }
  return entries.sort((a, b) => a.file.localeCompare(b.file));
}

function makeHealthyCasHandler() {
  let revision = 'rev-1';
  let counter = 1;
  const receipts = new Map();
  return ({ expectedRevision, idempotencyKey, payload }) => {
    const digest = sha256Hex(JSON.stringify(payload));
    const existing = receipts.get(idempotencyKey);
    if (existing) {
      if (existing.digest !== digest) {
        return { ok: false, code: 'IDEMPOTENCY_CONFLICT' };
      }
      return { ok: true, revision: existing.revision, replayed: true };
    }
    if (expectedRevision !== revision) {
      return {
        ok: false,
        code: 'REVISION_CONFLICT',
        expectedRevision,
        actualRevision: revision,
      };
    }
    counter += 1;
    revision = `rev-${counter}`;
    receipts.set(idempotencyKey, { digest, revision });
    return { ok: true, revision, replayed: false };
  };
}

function makeBrokenStaleAcceptingCasHandler() {
  let counter = 1;
  return () => {
    counter += 1;
    return { ok: true, revision: `rev-${counter}`, replayed: false };
  };
}

export const EVAL_CASES = [
  {
    id: 'bundle-640kib-and-browser-isolation',
    title:
      'Editor 640 KiB bundle ceiling, zero eager Pixi, circular TDZ & zero node: browser leaks',
    historyEvidence: [
      'commits 6fef97be5, 9875952e5, ce0cae2be, 8ea52c0d3, c7e5009cc, 5c8929705',
      'transcripts: 33 strict convs (assets/editor.js 655362 B > 640 KiB; editor-BshWGx3A.js at 651556 B)',
      'GBrain arch/joy-media-invariants',
    ],
    negativeFixtures: [
      {
        name: 'oversized-editor-chunk-655362B',
        expectedRuleId: 'BUNDLE_EXCEEDS_640KIB',
        run: () =>
          validateBundleMetrics([
            {
              fileName: 'assets/editor.js',
              name: 'editor',
              isEntry: true,
              bytes: 655362,
              imports: ['assets/react.js'],
              moduleIds: ['/apps/editor-web/src/main.tsx'],
            },
            { fileName: 'assets/react.js', name: 'react', isEntry: false, bytes: 140000 },
          ]),
      },
      {
        name: 'eager-pixi-in-editor-entry',
        expectedRuleId: 'BUNDLE_EAGER_PIXI_IMPORT',
        run: () =>
          validateBundleMetrics([
            {
              fileName: 'assets/editor.js',
              name: 'editor',
              isEntry: true,
              bytes: 420000,
              imports: ['assets/pixi.js'],
              moduleIds: ['/apps/editor-web/src/main.tsx'],
            },
            {
              fileName: 'assets/pixi.js',
              name: 'pixi',
              isEntry: false,
              bytes: 390000,
              moduleIds: ['/node_modules/pixi.js/lib/index.mjs'],
            },
          ]),
      },
      {
        name: 'circular-chunk-tdz-presence-timeline',
        expectedRuleId: 'BUNDLE_CIRCULAR_CHUNK_TDZ',
        run: () =>
          validateBundleMetrics([
            {
              fileName: 'assets/joy-presence.js',
              name: 'joy-presence',
              isEntry: false,
              bytes: 48000,
              imports: ['assets/joy-timeline.js'],
            },
            {
              fileName: 'assets/joy-timeline.js',
              name: 'joy-timeline',
              isEntry: false,
              bytes: 95000,
              imports: ['assets/joy-presence.js'],
            },
          ]),
      },
      {
        name: 'browser-source-node-crypto-leak',
        expectedRuleId: 'BROWSER_NODE_IMPORT_LEAK',
        run: () =>
          validateBrowserSourcesNoNodeImports([
            {
              file: 'apps/editor-web/src/leaky-hash.ts',
              source: "import { createHash } from 'node:crypto';\nexport const h = createHash;\n",
            },
          ]),
      },
    ],
    positiveFixtures: [
      {
        name: 'budget-compliant-acyclic-lazy-pixi-graph',
        run: () =>
          validateBundleMetrics([
            {
              fileName: 'assets/editor.js',
              name: 'editor',
              isEntry: true,
              bytes: 451373,
              imports: ['assets/react.js', 'assets/joy-platform.js'],
              moduleIds: ['/apps/editor-web/src/main.tsx'],
            },
            {
              fileName: 'assets/react.js',
              name: 'react',
              isEntry: false,
              bytes: 180000,
              imports: [],
            },
            {
              fileName: 'assets/joy-platform.js',
              name: 'joy-platform',
              isEntry: false,
              bytes: 112000,
              imports: [],
            },
          ]),
      },
      {
        name: 'browser-source-uses-webcrypto',
        run: () =>
          validateBrowserSourcesNoNodeImports([
            {
              file: 'apps/editor-web/src/web-hash.ts',
              source:
                'export const digest = (data: Uint8Array) => crypto.subtle.digest("SHA-256", data);\n',
            },
          ]),
      },
    ],
    runRepoCheck: (repoRoot) => {
      const viteConfig = readFileSafe(join(repoRoot, 'apps/editor-web/vite.config.ts')) ?? '';
      const agentsMd = readFileSafe(join(repoRoot, 'AGENTS.md'));
      const entryFiles = ['apps/editor-web/src/main.tsx', 'apps/editor-web/src/App.tsx']
        .map((rel) => ({ file: rel, source: readFileSafe(join(repoRoot, rel)) ?? '' }))
        .filter((f) => f.source.length > 0);
      const browserFiles = collectRepoFilesRelative(
        repoRoot,
        'apps/editor-web/src',
        (_full, name) => /\.(?:ts|tsx)$/.test(name) && !/\.test\.(?:ts|tsx)$/.test(name),
      );
      return mergeResults([
        validateViteBundleConfigSource(viteConfig, 'apps/editor-web/vite.config.ts'),
        validateNoEagerPixiInEntry(entryFiles),
        validateBrowserSourcesNoNodeImports(browserFiles),
        validateAgentsMdGuardrail(agentsMd, [
          { pattern: /640\s*KiB/, description: '640 KiB editor bundle ceiling' },
          { pattern: /pixi\.js/i, description: 'zero eager pixi.js entry import' },
          { pattern: /node:/, description: 'zero node: browser imports' },
        ]),
      ]);
    },
  },

  {
    id: 'rtl-scrollbar-ellipsis-layout',
    title: 'Persian RTL layout, flex ellipsis clipping, scrollbar dead-gaps & literal U+200C ZWNJ',
    historyEvidence: [
      'commits 8abdfb831, f479a5221, 458b86d93, 24268513e',
      'BUG-v124-04 (MonitorAgentStage.css:139), BUG-v124-05 (app.css:235)',
      'GBrain arch/joy-media-invariants (ZWNJ U+200C + OFL Persian fonts)',
    ],
    negativeFixtures: [
      {
        name: 'bug-v124-04-flex-container-ellipsis',
        expectedRuleId: 'RTL_FLEX_ELLIPSIS_NO_INNER_SHRINK',
        run: () =>
          validateRtlLayoutCss(
            `.monitor-stage-pill {
              display: inline-flex;
              align-items: center;
              white-space: nowrap;
              overflow: hidden;
              text-overflow: ellipsis;
            }`,
            'MonitorAgentStage.css',
          ),
      },
      {
        name: 'bug-v124-05-panel-root-outer-padding',
        expectedRuleId: 'RTL_PANEL_ROOT_OUTER_PADDING',
        run: () =>
          validateRtlLayoutCss(
            `.joy-panel-root {
              display: flex;
              flex-direction: column;
              padding: var(--space-2) var(--space-3);
            }`,
            'app.css',
          ),
      },
      {
        name: 'rtl-physical-left-property',
        expectedRuleId: 'RTL_PHYSICAL_DIRECTION_PROP',
        run: () =>
          validateRtlLayoutCss(
            `[dir="rtl"] .skip-link {
              left: 12px;
              padding-left: 8px;
            }`,
            'rtl.css',
          ),
      },
      {
        name: 'persian-zwnj-double-escaped',
        expectedRuleId: 'PERSIAN_ZWNJ_CORRUPTED',
        run: () => validatePersianZwnj('می\\u200cخواهم ویدیو بسازم', 'caption-fixture'),
      },
    ],
    positiveFixtures: [
      {
        name: 'fixed-flex-inner-ellipsis-and-logical-rtl',
        run: () =>
          validateRtlLayoutCss(
            `.monitor-stage-pill {
              display: inline-flex;
              align-items: center;
              max-width: 100%;
            }
            .monitor-stage-pill-label {
              min-width: 0;
              overflow: hidden;
              white-space: nowrap;
              text-overflow: ellipsis;
            }
            .joy-panel-root {
              display: flex;
              flex-direction: column;
              padding: 0;
            }
            .joy-panel-root .library-card-grid {
              padding: 0.45rem;
            }
            [dir="rtl"] .skip-link {
              inset-inline-start: 12px;
              padding-inline-start: 8px;
            }`,
            'fixed-rtl.css',
          ),
      },
      {
        name: 'persian-literal-zwnj-preserved',
        run: () => validatePersianZwnj('می\u200cخواهم ویدیو بسازم', 'caption-fixture'),
      },
    ],
    runRepoCheck: (repoRoot) => {
      const textDirSource =
        readFileSafe(join(repoRoot, 'packages/renderer-pixi/src/text-direction.ts')) ?? '';
      const agentsMd = readFileSafe(join(repoRoot, 'AGENTS.md'));
      const stageCss =
        readFileSafe(join(repoRoot, 'apps/editor-web/src/monitor/MonitorAgentStage.css')) ?? '';
      const appCss = readFileSafe(join(repoRoot, 'apps/editor-web/src/app.css')) ?? '';

      const advisories = [];
      const stageCheck = validateRtlLayoutCss(
        stageCss,
        'apps/editor-web/src/monitor/MonitorAgentStage.css',
      );
      for (const v of stageCheck.violations) {
        advisories.push(`runtime-backlog(fix/v124-live-qa): ${v.ruleId} @ ${v.location}`);
      }
      const appCheck = validateRtlLayoutCss(appCss, 'apps/editor-web/src/app.css');
      for (const v of appCheck.violations) {
        if (v.ruleId === 'RTL_PANEL_ROOT_OUTER_PADDING') {
          advisories.push(`runtime-backlog(fix/v124-live-qa): ${v.ruleId} @ ${v.location}`);
        }
      }

      const zwnjViolations = [];
      let zwnjAssertions = 0;
      zwnjAssertions += 1;
      if (!/\\u200c|\u200c/.test(textDirSource)) {
        zwnjViolations.push({
          ruleId: 'PERSIAN_ZWNJ_HANDLER_MISSING',
          location: 'packages/renderer-pixi/src/text-direction.ts',
          message: 'Renderer text-direction module must handle U+200C ZWNJ.',
        });
      }
      zwnjAssertions += 1;
      if (!textDirSource.includes('Vazirmatn Variable')) {
        zwnjViolations.push({
          ruleId: 'PERSIAN_OFFLINE_FONT_MISSING',
          location: 'packages/renderer-pixi/src/text-direction.ts',
          message: 'Bundled offline Persian font Vazirmatn Variable is missing.',
        });
      }

      return mergeResults(
        [
          makeResult(zwnjAssertions, zwnjViolations),
          validateAgentsMdGuardrail(agentsMd, [
            {
              pattern: /BUG-v124-04|min-width:\s*0/i,
              description: 'flex-container ellipsis clipping rule',
            },
            {
              pattern: /BUG-v124-05|\.joy-panel-root/i,
              description: 'scrollable panel scrollbar dead-gap rule',
            },
            { pattern: /U\+200C|ZWNJ/i, description: 'Persian ZWNJ preservation rule' },
          ]),
        ],
        advisories,
      );
    },
  },

  {
    id: 'type-floor-css',
    title: 'CSS readable typography floor (>= 12px; 11px uppercase-only)',
    historyEvidence: [
      'commit 7108fc41f, GBrain ops/joy-media-v115-codex-execution-20261213.md',
      'transcripts: app.css .panel-tab-badge 0.6875rem (11px), public-parts-view.css 0.74rem (11.84px)',
      'apps/editor-web/src/type-floor.test.ts (T-D09)',
    ],
    negativeFixtures: [
      {
        name: 'non-uppercase-0.6875rem-11px-badge',
        expectedRuleId: 'TYPE_FLOOR_BELOW_12PX',
        run: () =>
          validateTypeFloorStylesheets([
            {
              file: 'app.css',
              source: '.panel-tab-badge { font-size: 0.6875rem; font-weight: 600; }',
            },
          ]),
      },
      {
        name: 'readable-0.74rem-11.84px-button',
        expectedRuleId: 'TYPE_FLOOR_BELOW_12PX',
        run: () =>
          validateTypeFloorStylesheets([
            {
              file: 'public-parts-view.css',
              source: '.joy-public-export-reveal-btn { font-size: 0.74rem; }',
            },
          ]),
      },
    ],
    positiveFixtures: [
      {
        name: 'valid-12px-body-and-11px-uppercase-label',
        run: () =>
          validateTypeFloorStylesheets([
            {
              file: 'app.css',
              source: `
                .panel-tab-badge { font-size: 0.75rem; }
                .section-kicker { font-size: 11px; text-transform: uppercase; }
                .section-kicker span { font-size: 0.6875rem; }
                @media (max-width: 600px) {
                  .section-kicker { font-size: 11px; }
                }
                .token-copy { font-size: var(--joy-type-2xs); }
              `,
            },
          ]),
      },
    ],
    runRepoCheck: (repoRoot) => {
      const cssFiles = collectRepoFilesRelative(repoRoot, 'apps/editor-web/src', (_f, name) =>
        name.endsWith('.css'),
      );
      const agentsMd = readFileSafe(join(repoRoot, 'AGENTS.md'));
      return mergeResults([
        validateTypeFloorStylesheets(cssFiles),
        validateAgentsMdGuardrail(agentsMd, [
          { pattern: /12px|0\.75rem/, description: '12px readable CSS typography floor' },
          { pattern: /uppercase/i, description: '11px uppercase-only exception' },
        ]),
      ]);
    },
  },

  {
    id: 'cas-revision-and-idempotency',
    title: '3-way CAS expectedRevision (REVISION_CONFLICT) & idempotencyKey parity',
    historyEvidence: [
      'commits fe5dfaa6d, 97010b507, 3766bdfef, 30d84167c, 12dbd7368, 5f62160a1',
      'transcripts: 113 strict convs / 342 hits (Rank 2 failure pattern)',
      'GBrain arch/joy-media-invariants (Live MCP, Stdio MCP, CLI 3-way parity)',
    ],
    negativeFixtures: [
      {
        name: 'stale-revision-blindly-accepted',
        expectedRuleId: 'CAS_STALE_REVISION_ACCEPTED',
        run: () => runCasContractSimulation(makeBrokenStaleAcceptingCasHandler()),
      },
      {
        name: 'idempotency-conflict-ignored',
        expectedRuleId: 'CAS_IDEMPOTENCY_CONFLICT_MISSED',
        run: () => {
          const healthy = makeHealthyCasHandler();
          return runCasContractSimulation((req) => {
            const res = healthy(req);
            if (res.code === 'IDEMPOTENCY_CONFLICT') {
              return { ok: true, revision: 'rev-2', replayed: true };
            }
            return res;
          });
        },
      },
    ],
    positiveFixtures: [
      {
        name: 'strict-cas-and-idempotency-handler',
        run: () => runCasContractSimulation(makeHealthyCasHandler()),
      },
    ],
    runRepoCheck: (repoRoot) => {
      const liveMcp =
        readFileSafe(join(repoRoot, 'apps/desktop/src/main/acp/joy-live-mcp-bridge.ts')) ?? '';
      const stdioMcp = readFileSafe(join(repoRoot, 'apps/cli/src/mcp/stdio-mcp-host.ts')) ?? '';
      const cliEdit = readFileSafe(join(repoRoot, 'apps/cli/src/commands/edit-cmd.ts')) ?? '';
      const agentsMd = readFileSafe(join(repoRoot, 'AGENTS.md'));
      return mergeResults([
        validateCasThreeWaySources({ liveMcp, stdioMcp, cliEdit }),
        runCasContractSimulation(makeHealthyCasHandler()),
        validateAgentsMdGuardrail(agentsMd, [
          { pattern: /expectedRevision/, description: 'CAS expectedRevision requirement' },
          { pattern: /REVISION_CONFLICT/, description: 'REVISION_CONFLICT error contract' },
          { pattern: /idempotencyKey/, description: 'idempotencyKey receipt/conflict contract' },
        ]),
      ]);
    },
  },

  {
    id: 'electron-ui-settle-focus-state',
    title: 'Electron UI settle/focus return, React 19 currentTarget & parallel tool-call map',
    historyEvidence: [
      'commits a8a9c148d (React 19 currentTarget), 7b1fef5ee, 04fb54378, 8fde33715',
      'BUG-v124-03 (AgentPanel.tsx:5553 scalar currentActiveTool), BUG-v124-10 (unnamed scroll container)',
      'transcripts: 20 strict UIA/AMBIGUOUS_TARGET convs, 335 broad focus/settle convs',
    ],
    negativeFixtures: [
      {
        name: 'react19-currentTarget-inside-updater',
        expectedRuleId: 'REACT19_CURRENT_TARGET_IN_UPDATER',
        run: () =>
          validateElectronUiPatterns(
            `function onChange(event) {
              setQuery((prev) => prev + event.currentTarget.value);
            }`,
            'FilterInput.tsx',
          ),
      },
      {
        name: 'bug-v124-03-scalar-active-tool-desync',
        expectedRuleId: 'SCALAR_ACTIVE_TOOL_DESYNC',
        run: () =>
          validateElectronUiPatterns(
            `let currentActiveTool = undefined;
            function onToolEnd(callId) {
              if (currentActiveTool?.id === callId) {
                currentActiveTool = undefined;
              }
            }`,
            'AgentPanel.tsx',
          ),
      },
      {
        name: 'bug-v124-10-unnamed-scroll-container',
        expectedRuleId: 'UNNAMED_SCROLL_CONTAINER',
        run: () =>
          validateElectronUiPatterns(
            `export function Messages() {
              return <div role="log" style={{ overflowY: 'auto' }}>items</div>;
            }`,
            'AgentMessages.tsx',
          ),
      },
    ],
    positiveFixtures: [
      {
        name: 'captured-target-map-tools-named-scroll',
        run: () =>
          validateElectronUiPatterns(
            `export function Panel() {
              const activeTools = new Map();
              function onChange(event) {
                const nextValue = event.currentTarget.value;
                setQuery((prev) => prev + nextValue);
              }
              function onToolEnd(callId) {
                activeTools.delete(callId);
              }
              return <div role="log" aria-label="Agent conversation" style={{ overflowY: 'auto' }} />;
            }`,
            'Panel.tsx',
          ),
      },
    ],
    runRepoCheck: (repoRoot) => {
      const agentsMd = readFileSafe(join(repoRoot, 'AGENTS.md'));
      const advisories = [];
      const editorProdFiles = collectRepoFilesRelative(
        repoRoot,
        'apps/editor-web/src',
        (_f, name) => /\.(?:ts|tsx)$/.test(name) && !/\.test\.(?:ts|tsx)$/.test(name),
      );

      let scannedAssertions = 0;
      const scannedViolations = [];
      for (const fileEntry of editorProdFiles) {
        const res = validateElectronUiPatterns(fileEntry.source, fileEntry.file);
        scannedAssertions += res.assertions;
        for (const v of res.violations) {
          if (
            v.ruleId === 'SCALAR_ACTIVE_TOOL_DESYNC' &&
            fileEntry.file === 'apps/editor-web/src/AgentPanel.tsx'
          ) {
            advisories.push(`runtime-backlog(fix/v124-live-qa): ${v.ruleId} @ ${v.location}`);
          } else {
            scannedViolations.push(v);
          }
        }
      }

      // Check focus-modality helper exists (core focus settle architecture on main)
      const focusModality = readFileSafe(join(repoRoot, 'apps/editor-web/src/focus-modality.ts'));
      const focusViolations = [];
      if (!focusModality) {
        focusViolations.push({
          ruleId: 'FOCUS_MODALITY_HELPER_MISSING',
          location: 'apps/editor-web/src/focus-modality.ts',
          message: 'focus-modality.ts helper is missing.',
        });
      }

      return mergeResults(
        [
          makeResult(scannedAssertions, scannedViolations),
          makeResult(1, focusViolations),
          validateAgentsMdGuardrail(agentsMd, [
            { pattern: /currentTarget/, description: 'React 19 event.currentTarget capture rule' },
            {
              pattern: /currentActiveTool|callId/i,
              description: 'parallel tool-call Map tracking rule',
            },
            {
              pattern: /AMBIGUOUS_TARGET|aria-label/i,
              description: 'accessible scroll container naming rule',
            },
          ]),
        ],
        advisories,
      );
    },
  },

  {
    id: 'ci-runner-policy-and-lockstep',
    title:
      'CI runner policy (ubuntu-latest PR-only, zero windows/macos), SHA-256 Docker & version lockstep',
    historyEvidence: [
      'commits 9d12b843e, 4cb35d7af, 61b6ee77b, ddf00de5b, 05e4efedd',
      'tooling/release/src/{ci-runner-policy,ci-runner-contract,version-sources}.test.ts',
      'transcripts: 9 strict CI runner / 13 strict version lockstep convs',
    ],
    negativeFixtures: [
      {
        name: 'disallowed-windows-latest-hosted-runner',
        expectedRuleId: 'CI_FORBIDDEN_HOSTED_RUNNER',
        run: () =>
          validateCiWorkflowRunnerPolicy(
            'release-candidate.yml',
            `jobs:\n  win:\n    runs-on: windows-latest\n`,
          ),
      },
      {
        name: 'ubuntu-latest-in-release-workflow',
        expectedRuleId: 'CI_FORBIDDEN_HOSTED_RUNNER',
        run: () =>
          validateCiWorkflowRunnerPolicy(
            'release-candidate-v3.yml',
            `jobs:\n  gate:\n    runs-on: ubuntu-latest\n`,
          ),
      },
      {
        name: 'unpinned-docker-base-image',
        expectedRuleId: 'CI_UNPINNED_DOCKER_DIGEST',
        run: () =>
          validateSelfHostedDockerfile(
            `FROM ubuntu:24.04\nENV RUNNER_ALLOW_RUNASROOT=0\nUSER joyci\n`,
            'Dockerfile',
          ),
      },
      {
        name: 'version-lockstep-drift-mcp-host',
        expectedRuleId: 'VERSION_LOCKSTEP_DRIFT',
        run: () =>
          validateVersionLockstep({
            'apps/desktop/package.json': '1.2.3',
            'apps/cli/package.json': '1.2.3',
            'packages/agent-tools/src/mcp-server.ts': '1.1.4',
          }),
      },
    ],
    positiveFixtures: [
      {
        name: 'compliant-pr-gate-and-self-hosted-workflows',
        run: () =>
          mergeResults([
            validateCiWorkflowRunnerPolicy(
              'ci.yml',
              `jobs:\n  check:\n    runs-on: ubuntu-latest\n`,
            ),
            validateCiWorkflowRunnerPolicy(
              'release-candidate-v3.yml',
              `jobs:\n  build:\n    runs-on: [self-hosted, linux, x64, joy-media-ci]\n`,
            ),
            validateVersionLockstep({
              'apps/desktop/package.json': '1.2.3',
              'apps/cli/package.json': '1.2.3',
              'packages/agent-tools/src/mcp-server.ts': '1.2.3',
            }),
          ]),
      },
    ],
    runRepoCheck: (repoRoot) => {
      const workflowDir = join(repoRoot, '.github/workflows');
      const workflowResults = [];
      if (existsSync(workflowDir)) {
        const ymls = readdirSync(workflowDir)
          .filter((f) => /\.ya?ml$/.test(f))
          .sort();
        for (const file of ymls) {
          const source = readFileSafe(join(workflowDir, file)) ?? '';
          workflowResults.push(validateCiWorkflowRunnerPolicy(file, source));
        }
      } else {
        workflowResults.push(
          makeResult(1, [
            {
              ruleId: 'CI_NO_RUNS_ON_FOUND',
              location: '.github/workflows',
              message: '.github/workflows directory is missing.',
            },
          ]),
        );
      }

      const dockerfile =
        readFileSafe(join(repoRoot, 'ops/self-hosted/linux-runner/Dockerfile')) ?? '';

      const desktopPkg = JSON.parse(
        readFileSafe(join(repoRoot, 'apps/desktop/package.json')) ?? '{}',
      );
      const cliPkg = JSON.parse(readFileSafe(join(repoRoot, 'apps/cli/package.json')) ?? '{}');
      const sitePkg = JSON.parse(readFileSafe(join(repoRoot, 'apps/site/package.json')) ?? '{}');
      const cliVersion = captureFirst(
        readFileSafe(join(repoRoot, 'apps/cli/src/version.ts')),
        /export const CLI_VERSION = '([^']+)';/,
      );
      const mcpVersion = captureFirst(
        readFileSafe(join(repoRoot, 'packages/agent-tools/src/mcp-server.ts')),
        /export const JOY_MCP_HOST_VERSION = '([^']+)'/,
      );
      const setupVersion = captureFirst(
        readFileSafe(join(repoRoot, 'apps/desktop/installer/Setup.cs')),
        /public const string ProductVersion = "([^"]+)";/,
      );
      const buildPs1Version = captureFirst(
        readFileSafe(join(repoRoot, 'apps/desktop/installer/build-installer.ps1')),
        /\[string\]\$Version = "([^"]+)"/,
      );
      const versionTestExpected = captureFirst(
        readFileSafe(join(repoRoot, 'tooling/release/src/version-sources.test.ts')),
        /const expectedVersion = '([^']+)';/,
      );

      const agentsMd = readFileSafe(join(repoRoot, 'AGENTS.md'));

      return mergeResults([
        ...workflowResults,
        validateSelfHostedDockerfile(dockerfile, 'ops/self-hosted/linux-runner/Dockerfile'),
        validateVersionLockstep({
          'apps/desktop/package.json': desktopPkg.version ?? null,
          'apps/cli/package.json': cliPkg.version ?? null,
          'apps/site/package.json': sitePkg.version ?? null,
          'apps/cli/src/version.ts': cliVersion,
          'packages/agent-tools/src/mcp-server.ts': mcpVersion,
          'apps/desktop/installer/Setup.cs': setupVersion,
          'apps/desktop/installer/build-installer.ps1': buildPs1Version,
          'tooling/release/src/version-sources.test.ts': versionTestExpected,
        }),
        validateAgentsMdGuardrail(agentsMd, [
          { pattern: /ubuntu-latest/, description: 'ubuntu-latest PR-gate restriction' },
          { pattern: /SHA-256|sha256/i, description: 'self-hosted Docker SHA-256 pin contract' },
          {
            pattern: /version-sources\.test\.ts|lockstep/i,
            description: 'version lockstep requirement',
          },
        ]),
      ]);
    },
  },

  {
    id: 'windows-ipc-and-shell-hygiene',
    title:
      'Windows parent-socket lifeline, argv safety, CRLF normalization & PowerShell 5.1 syntax',
    historyEvidence: [
      'BUG-P15-JC-01 / BUG-v124-01 (live-headless-render.ts:194 --joy-media-parent-pipe EOF)',
      'commits dbce88d88 (cmd.exe argv), f1c80cdd7 (stdin EPIPE), cfb39543a (CRLF)',
      'transcripts: 81 strict PS5.1/python convs, 15 strict offscreen-renderer-stopped convs',
    ],
    negativeFixtures: [
      {
        name: 'bug-v124-01-unconditional-parent-pipe-on-win32',
        expectedRuleId: 'WIN_UNCONDITIONAL_PARENT_PIPE',
        run: () =>
          validateWindowsIpcSource(
            `const args = [
              '--joy-media-headless-render=' + requestPath,
              '--joy-media-parent-pipe',
            ];
            spawn(electronExe, args, { shell: false });`,
            'live-headless-render.ts',
          ),
      },
      {
        name: 'cmd-shell-true-argv-injection',
        expectedRuleId: 'WIN_CMD_SHELL_INJECTION',
        run: () =>
          validateWindowsIpcSource(
            `spawn('cmd.exe', ['/c', \`node \${userScript}\`], { shell: true });`,
            'unsafe-spawn.ts',
          ),
      },
      {
        name: 'powershell-51-double-ampersand-chain',
        expectedRuleId: 'PS51_UNSUPPORTED_CHAIN_OP',
        run: () => validatePowerShell51Command('pnpm typecheck && pnpm test', 'ps51-recipe'),
      },
      {
        name: 'unnormalized-crlf-hash-drift',
        expectedRuleId: 'WIN_CRLF_UNNORMALIZED_HASH',
        run: () =>
          validateCrlfHashNormalization('line1\nline2\n', 'line1\r\nline2\r\n', (s) =>
            sha256Hex(s),
          ),
      },
    ],
    positiveFixtures: [
      {
        name: 'win32-socket-lifeline-and-ps51-semicolon',
        run: () =>
          mergeResults([
            validateWindowsIpcSource(
              `const lifelineArg = process.platform === 'win32'
                ? '--joy-media-parent-socket=' + socketPort
                : '--joy-media-parent-pipe';
              spawn(electronExe, ['--joy-media-headless-render=' + requestPath, lifelineArg], { shell: false });`,
              'live-headless-render.ts',
            ),
            validatePowerShell51Command(
              'pnpm typecheck; if ($LASTEXITCODE -eq 0) { pnpm eval:agent }',
            ),
            validateCrlfHashNormalization('line1\nline2\n', 'line1\r\nline2\r\n', (s) =>
              sha256Hex(normalizeLf(s)),
            ),
          ]),
      },
    ],
    runRepoCheck: (repoRoot) => {
      const headlessRender =
        readFileSafe(join(repoRoot, 'apps/desktop/src/main/headless-render.ts')) ?? '';
      const liveHeadless =
        readFileSafe(join(repoRoot, 'apps/desktop/src/main/live-headless-render.ts')) ?? '';
      const agentsMd = readFileSafe(join(repoRoot, 'AGENTS.md'));

      const advisories = [];
      const liveScan = validateWindowsIpcSource(
        liveHeadless,
        'apps/desktop/src/main/live-headless-render.ts',
      );
      for (const v of liveScan.violations) {
        if (v.ruleId === 'WIN_UNCONDITIONAL_PARENT_PIPE') {
          advisories.push(`runtime-backlog(fix/v124-live-qa): ${v.ruleId} @ ${v.location}`);
        }
      }

      const socketViolations = [];
      if (!headlessRender.includes('--joy-media-parent-socket')) {
        socketViolations.push({
          ruleId: 'WIN_PARENT_SOCKET_SUPPORT_MISSING',
          location: 'apps/desktop/src/main/headless-render.ts',
          message: 'headless-render.ts must support --joy-media-parent-socket lifeline.',
        });
      }

      return mergeResults(
        [
          makeResult(1, socketViolations),
          validateAgentsMdGuardrail(agentsMd, [
            {
              pattern: /--joy-media-parent-socket/,
              description: 'Windows --joy-media-parent-socket lifeline rule',
            },
            { pattern: /PowerShell 5\.1/i, description: 'PowerShell 5.1 command hygiene' },
            {
              pattern: /shell:\s*false|cmd\.exe/i,
              description: 'Windows argv/cmd.exe safety rule',
            },
          ]),
        ],
        advisories,
      );
    },
  },

  {
    id: 'openfilm-bridge-and-offline-csp',
    title:
      'openfilm-0.1 multi-driver preview bridge, pure f(t) scene & strict 127.0.0.1 loopback CSP',
    historyEvidence: [
      'BUG-v124-07 (packages/html-scene-runtime/src/preview-protocol.ts:348)',
      'packages/html-scene-runtime/src/{csp.ts,beat-reactive.test.ts,openfilm-runtime.test.ts}',
      'GBrain arch/joy-media-invariants (OPENFILM_OFFLINE_LOOPBACK_CSP + pure f(t))',
    ],
    negativeFixtures: [
      {
        name: 'bug-v124-07-single-driver-early-return',
        expectedRuleId: 'OPENFILM_SINGLE_DRIVER_GUARD',
        run: () =>
          validateOpenFilmBridgeSource(
            `function applyFrame(message) {
              if (!window.film || typeof window.film.frame !== 'function') return;
              window.film.frame(message.timeUs / 1000000);
            }`,
            'preview-protocol.ts',
          ),
      },
      {
        name: 'stateless-scene-uses-live-audiocontext',
        expectedRuleId: 'OPENFILM_LIVE_AUDIOCONTEXT',
        run: () =>
          validateOpenFilmStatelessScene(
            `export function frame(t) {
              const ctx = new AudioContext();
              return t + ctx.currentTime;
            }`,
            'bad-scene.js',
          ),
      },
      {
        name: 'csp-allows-external-https-origin',
        expectedRuleId: 'OPENFILM_CSP_EXTERNAL_ORIGIN',
        run: () =>
          validateOfflineLoopbackCsp(
            "default-src 'self'; connect-src 'self' https://cdn.example.com; object-src 'none'",
            'csp.ts',
          ),
      },
    ],
    positiveFixtures: [
      {
        name: 'multi-driver-bridge-pure-ft-and-loopback-csp',
        run: () =>
          mergeResults([
            validateOpenFilmBridgeSource(
              `function applyFrame(message) {
                const t = message.timeUs / 1000000;
                if (window.film && typeof window.film.frame === 'function') return window.film.frame(t);
                if (window.openfilm && typeof window.openfilm.frame === 'function') return window.openfilm.frame(t);
                if (typeof window.renderAtTime === 'function') return window.renderAtTime(t);
                if (typeof window.seekTo === 'function') return window.seekTo(t);
              }`,
              'preview-protocol.ts',
            ),
            validateOpenFilmStatelessScene(
              `export function frame(t) { return Math.sin(t * Math.PI * 2); }`,
              'pure-scene.js',
            ),
            validateOfflineLoopbackCsp(
              "default-src 'self' data: blob:; connect-src 'self' data: blob:; object-src 'none'; frame-ancestors 'self'",
              'csp.ts',
            ),
          ]),
      },
    ],
    runRepoCheck: (repoRoot) => {
      const cspSource =
        readFileSafe(join(repoRoot, 'packages/html-scene-runtime/src/csp.ts')) ?? '';
      const previewSource =
        readFileSafe(join(repoRoot, 'packages/html-scene-runtime/src/preview-protocol.ts')) ?? '';
      const agentsMd = readFileSafe(join(repoRoot, 'AGENTS.md'));

      const advisories = [];
      const bridgeCheck = validateOpenFilmBridgeSource(
        previewSource,
        'packages/html-scene-runtime/src/preview-protocol.ts',
      );
      for (const v of bridgeCheck.violations) {
        advisories.push(`runtime-backlog(fix/v124-live-qa): ${v.ruleId} @ ${v.location}`);
      }

      const cspBlockMatch =
        /export const OPENFILM_OFFLINE_LOOPBACK_CSP\s*=\s*\[([\s\S]*?)\]\.join/.exec(cspSource);
      const cspEvaluated = cspBlockMatch ? cspBlockMatch[1] : '';

      return mergeResults(
        [
          validateOfflineLoopbackCsp(cspEvaluated, 'packages/html-scene-runtime/src/csp.ts'),
          validateAgentsMdGuardrail(agentsMd, [
            {
              pattern: /OPENFILM_OFFLINE_LOOPBACK_CSP/,
              description: 'offline loopback CSP invariant',
            },
            { pattern: /AudioContext/, description: 'zero live AudioContext pure f(t) rule' },
            {
              pattern: /BUG-v124-07|renderAtTime/,
              description: 'openfilm multi-driver fallback rule',
            },
          ]),
        ],
        advisories,
      );
    },
  },

  {
    id: 'vitest-dist-types-and-test-hygiene',
    title:
      'Vitest dist-types exclusion, scratch-path hygiene, zero-assertion ban & scoped vitest CLI',
    historyEvidence: [
      'transcripts: 67 strict vitest convs (FAIL dist-types/AgentPanel.acp-streaming.test.js), 87 strict pnpm recursive test traps',
      'GBrain ops/joy-media-v115-codex-execution-20261213.md (C:/jgp leakage)',
      'JOY-Local-DevKit round4-20261229 (S03 false success / zero-assertion regression tests)',
    ],
    negativeFixtures: [
      {
        name: 'vitest-config-missing-dist-types-exclude',
        expectedRuleId: 'VITEST_DIST_TYPES_NOT_EXCLUDED',
        run: () =>
          validateVitestConfigSource(
            `export default defineConfig({
              test: {
                include: ['{apps,packages,tooling}/**/src/**/*.test.{ts,tsx}'],
                environment: 'node',
              },
            });`,
            'vitest.config.ts',
          ),
      },
      {
        name: 'test-writes-hardcoded-c-jgp-scratch',
        expectedRuleId: 'HARDCODED_SCRATCH_WRITE',
        run: () =>
          validateTestFileHygiene(
            `it('writes fixture', () => {
              writeFileSync('C:/jgp/temp-leak/out.json', '{}');
              expect(true).toBe(true);
            });`,
            'leaky.test.ts',
          ),
      },
      {
        name: 'zero-assertion-vacuous-test',
        expectedRuleId: 'ZERO_ASSERTION_EVAL_TEST',
        run: () =>
          validateTestFileHygiene(
            `it('vacuous pass', () => {
              const x = 1 + 1;
            });`,
            'vacuous.test.ts',
          ),
      },
      {
        name: 'pnpm-test-double-dash-trap',
        expectedRuleId: 'PNPM_RECURSIVE_TEST_TRAP',
        run: () => validateScopedVitestCommand('pnpm test -- AgentPanel.test.tsx', 'recipe'),
      },
    ],
    positiveFixtures: [
      {
        name: 'clean-vitest-config-and-tmpdir-test',
        run: () =>
          mergeResults([
            validateVitestConfigSource(
              `export default defineConfig({
                test: {
                  include: ['{apps,packages,tooling}/**/src/**/*.test.{ts,tsx}'],
                  exclude: ['**/node_modules/**', '**/dist/**', '**/dist-types/**'],
                  environment: 'node',
                },
              });`,
              'vitest.config.ts',
            ),
            validateTestFileHygiene(
              `it('writes inside mkdtempSync with nested callbacks', () => {
                const dir = mkdtempSync(join(tmpdir(), 'joy-eval-'));
                const mapped = [1, 2].map((n) => {
                  return {
                    id: n,
                    dir,
                  };
                });
                expect(mapped.length).toBe(2);
              });`,
              'clean.test.ts',
            ),
            validateScopedVitestCommand(
              'pnpm exec vitest run apps/editor-web/src/type-floor.test.ts',
              'recipe',
            ),
          ]),
      },
    ],
    runRepoCheck: (repoRoot) => {
      const vitestConfig = readFileSafe(join(repoRoot, 'vitest.config.ts')) ?? '';
      const agentsMd = readFileSafe(join(repoRoot, 'AGENTS.md'));
      const evalTests = collectRepoFilesRelative(repoRoot, 'tooling/agent-evals', (_f, name) =>
        name.endsWith('.test.mjs'),
      );
      const allRepoTests = ['apps', 'packages', 'tooling'].flatMap((dir) =>
        collectRepoFilesRelative(repoRoot, dir, (_f, name) =>
          /\.test\.(?:ts|tsx|js|mjs)$/.test(name),
        ),
      );
      const evalHygieneChecks = evalTests.map((f) =>
        validateTestFileHygiene(f.source, f.file, { checkZeroAssertions: true }),
      );
      const repoScratchChecks = allRepoTests.map((f) =>
        validateTestFileHygiene(f.source, f.file, { checkZeroAssertions: false }),
      );
      return mergeResults([
        validateVitestConfigSource(vitestConfig, 'vitest.config.ts'),
        ...evalHygieneChecks,
        ...repoScratchChecks,
        validateAgentsMdGuardrail(agentsMd, [
          { pattern: /dist-types/, description: 'vitest dist-types exclusion rule' },
          { pattern: /pnpm exec vitest run/, description: 'scoped pnpm exec vitest run recipe' },
          { pattern: /C:\/jgp|mkdtempSync/, description: 'scratch-path hygiene rule' },
        ]),
      ]);
    },
  },

  {
    id: 'agent-instructions-and-skill-wiring',
    title:
      'Root AGENTS.md, Antigravity eval skill, package.json eval:agent, zero Claude Code, zero .codegraph/AGPL',
    historyEvidence: [
      'origin/main bb88edb26 had zero root AGENTS.md, zero eval skill, and zero eval:agent script',
      'GBrain arch/joy-media-invariants (zero .codegraph in Git, zero AGPL/Essentia.js)',
      'JOY-Local-DevKit offline zero-cloud / zero-Claude-Code constraint',
    ],
    negativeFixtures: [
      {
        name: 'unpatched-repo-missing-agents-md-and-eval-script',
        expectedRuleId: 'AGENTS_MD_MISSING',
        run: () =>
          validateAgentWiring({
            agentsMd: null,
            evalSkillMd: null,
            packageJson: { scripts: { test: 'vitest run' } },
            hasTrackedCodegraph: false,
          }),
      },
      {
        name: 'eval-script-depends-on-claude-code',
        expectedRuleId: 'CLAUDE_CODE_DEPENDENCY_FORBIDDEN',
        run: () =>
          validateAgentWiring({
            agentsMd: '# AGENTS\n' + 'x'.repeat(240),
            evalSkillMd: '---\nname: joy-media-agent-evals\ndescription: test\n---\n',
            packageJson: {
              scripts: { 'eval:agent': 'claude -p "node tooling/agent-evals/run-evals.mjs"' },
            },
            hasTrackedCodegraph: false,
          }),
      },
      {
        name: 'tracked-codegraph-directory-present',
        expectedRuleId: 'CODEGRAPH_TRACKED_IN_GIT',
        run: () =>
          validateAgentWiring({
            agentsMd: '# AGENTS\n' + 'x'.repeat(240),
            evalSkillMd: '---\nname: joy-media-agent-evals\ndescription: test\n---\n',
            packageJson: {
              scripts: { 'eval:agent': 'node tooling/agent-evals/run-evals.mjs' },
            },
            hasTrackedCodegraph: true,
          }),
      },
      {
        name: 'forbidden-agpl-essentia-dependency-in-workspace-package',
        expectedRuleId: 'FORBIDDEN_AGPL_DEP',
        run: () =>
          validateAgentWiring({
            agentsMd: '# AGENTS\n' + 'x'.repeat(240),
            evalSkillMd: '---\nname: joy-media-agent-evals\ndescription: test\n---\n',
            packageJson: {
              scripts: { 'eval:agent': 'node tooling/agent-evals/run-evals.mjs' },
            },
            workspacePackages: [
              { file: 'package.json', packageJson: { dependencies: {} } },
              {
                file: 'packages/audio-core/package.json',
                packageJson: { dependencies: { 'essentia.js': '^0.1.3' } },
              },
            ],
            hasTrackedCodegraph: false,
          }),
      },
    ],
    positiveFixtures: [
      {
        name: 'fully-wired-offline-agent-eval-repo',
        run: () =>
          validateAgentWiring({
            agentsMd: '# JOY Media AGENTS\n' + 'x'.repeat(240),
            evalSkillMd:
              '---\nname: joy-media-agent-evals\ndescription: Offline deterministic evals\n---\n',
            packageJson: {
              scripts: { 'eval:agent': 'node tooling/agent-evals/run-evals.mjs' },
              devDependencies: { vitest: '^3.2.0' },
            },
            hasTrackedCodegraph: false,
          }),
      },
    ],
    runRepoCheck: (repoRoot) => {
      const agentsMd = readFileSafe(join(repoRoot, 'AGENTS.md'));
      const evalSkillMd = readFileSafe(
        join(repoRoot, '.agent/skills/joy-media-agent-evals/SKILL.md'),
      );
      const packageJson = JSON.parse(readFileSafe(join(repoRoot, 'package.json')) ?? '{}');
      const workspacePackages = collectWorkspacePackageJsons(repoRoot);
      const hasTrackedCodegraph = isCodegraphTrackedInRepo(repoRoot);

      return validateAgentWiring({
        agentsMd,
        evalSkillMd,
        packageJson,
        workspacePackages,
        hasTrackedCodegraph,
      });
    },
  },
];
