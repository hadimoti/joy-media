import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

export const EDITOR_CHUNK_BUDGET_KIB = 640;
export const EDITOR_CHUNK_BUDGET_BYTES = EDITOR_CHUNK_BUDGET_KIB * 1024;
export const EDITOR_CHUNK_HEADROOM_WARN_BYTES = 16 * 1024;

const REM_PX = 16;
const TYPE_TOKENS = Object.freeze({
  '--joy-type-2xs': 12,
  '--joy-type-xs': 12,
  '--joy-type-sm': 13,
  '--joy-type-md': 14,
  '--joy-type-lg': 15,
  '--joy-type-xl': 18,
  '--joy-type-2xl': 24,
});

const HOSTED_LABEL_TOKENS = new Set([
  'ubuntu-latest',
  'ubuntu-22.04',
  'ubuntu-24.04',
  'ubuntu-20.04',
  'windows-latest',
  'windows-2022',
  'windows-2019',
  'macos-latest',
  'macos-13',
  'macos-14',
  'macos-15',
]);

const ALLOWED_SELF_HOSTED_TUPLES = [
  ['joy-media-ci', 'linux', 'self-hosted', 'x64'],
  ['joy-media-acceptance', 'linux', 'self-hosted', 'x64'],
];

const HOSTED_GATE_WORKFLOWS = new Set(['ci.yml', 'ci-dev.yml']);

export function normalizeLf(text) {
  return String(text).replace(/\r\n/g, '\n');
}

export function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

export function makeResult(assertions, violations, extras = {}) {
  return {
    ok: violations.length === 0 && assertions > 0,
    assertions,
    violations,
    ...extras,
  };
}

export function readFileSafe(filePath) {
  try {
    if (!existsSync(filePath) || !statSync(filePath).isFile()) return null;
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

export function walkFiles(dirPath, predicate) {
  const results = [];
  if (!existsSync(dirPath)) return results;
  const visit = (current) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'dist-types') {
        continue;
      }
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        visit(fullPath);
      } else if (entry.isFile() && predicate(fullPath, entry.name)) {
        results.push(fullPath);
      }
    }
  };
  visit(dirPath);
  return results.sort();
}

/* -------------------------------------------------------------------------- */
/* 1. Bundle 640 KiB Ceiling, Eager Pixi, Circular Chunks & Browser Isolation */
/* -------------------------------------------------------------------------- */

export function validateBundleMetrics(chunks) {
  const violations = [];
  const warnings = [];
  let assertions = 0;

  const byFile = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));

  for (const chunk of chunks) {
    assertions += 1;
    if (chunk.bytes > EDITOR_CHUNK_BUDGET_BYTES) {
      violations.push({
        ruleId: 'BUNDLE_EXCEEDS_640KIB',
        location: chunk.fileName,
        message: `${chunk.fileName} is ${chunk.bytes} bytes (exceeds ${EDITOR_CHUNK_BUDGET_BYTES} B / ${EDITOR_CHUNK_BUDGET_KIB} KiB ceiling).`,
      });
    } else if (EDITOR_CHUNK_BUDGET_BYTES - chunk.bytes < EDITOR_CHUNK_HEADROOM_WARN_BYTES) {
      warnings.push(
        `${chunk.fileName} has only ${EDITOR_CHUNK_BUDGET_BYTES - chunk.bytes} B headroom below ${EDITOR_CHUNK_BUDGET_KIB} KiB.`,
      );
    }
  }

  // Eager Pixi check from entry chunk graph
  const entry = chunks.find((c) => c.isEntry && c.name === 'editor');
  if (entry) {
    const seen = new Set();
    const queue = [entry.fileName];
    while (queue.length > 0) {
      const file = queue.shift();
      if (seen.has(file)) continue;
      seen.add(file);
      const chunk = byFile.get(file);
      if (!chunk) continue;
      assertions += 1;
      const hasPixi = (chunk.moduleIds ?? []).some((id) =>
        id.replaceAll('\\', '/').includes('/node_modules/pixi.js/'),
      );
      if (hasPixi) {
        violations.push({
          ruleId: 'BUNDLE_EAGER_PIXI_IMPORT',
          location: file,
          message: `Editor entry eagerly imports pixi.js through ${file}.`,
        });
      }
      for (const imp of chunk.imports ?? []) queue.push(imp);
    }
  }

  // Circular chunk import graph detection (DFS 3-color)
  const color = new Map();
  const stack = [];
  const dfs = (file) => {
    color.set(file, 1);
    stack.push(file);
    const chunk = byFile.get(file);
    for (const next of chunk?.imports ?? []) {
      if (!byFile.has(next)) continue;
      assertions += 1;
      const state = color.get(next) ?? 0;
      if (state === 1) {
        const cycleStart = stack.indexOf(next);
        const cycle = [...stack.slice(cycleStart), next].join(' -> ');
        violations.push({
          ruleId: 'BUNDLE_CIRCULAR_CHUNK_TDZ',
          location: file,
          message: `Circular chunk import cycle risks TDZ crash: ${cycle}.`,
        });
      } else if (state === 0) {
        dfs(next);
      }
    }
    stack.pop();
    color.set(file, 2);
  };
  for (const chunk of chunks) {
    if ((color.get(chunk.fileName) ?? 0) === 0) dfs(chunk.fileName);
  }

  return makeResult(assertions, violations, { warnings });
}

export function validateViteBundleConfigSource(viteConfigSource, location = 'vite.config.ts') {
  const violations = [];
  let assertions = 0;

  assertions += 1;
  const budgetMatch = /const\s+CHUNK_BUDGET_KIB\s*=\s*(\d+)/.exec(viteConfigSource);
  if (!budgetMatch) {
    violations.push({
      ruleId: 'BUNDLE_POLICY_MISSING',
      location,
      message: 'CHUNK_BUDGET_KIB declaration is missing from vite.config.ts.',
    });
  } else if (Number(budgetMatch[1]) > EDITOR_CHUNK_BUDGET_KIB) {
    violations.push({
      ruleId: 'BUNDLE_EXCEEDS_640KIB',
      location,
      message: `CHUNK_BUDGET_KIB is ${budgetMatch[1]}, exceeding ${EDITOR_CHUNK_BUDGET_KIB} KiB ceiling.`,
    });
  }

  assertions += 1;
  if (!/function\s+bundlePolicy\s*\(/.test(viteConfigSource)) {
    violations.push({
      ruleId: 'BUNDLE_POLICY_MISSING',
      location,
      message: 'bundlePolicy() plugin is missing from vite.config.ts.',
    });
  }

  assertions += 1;
  if (!viteConfigSource.includes('/node_modules/pixi.js/')) {
    violations.push({
      ruleId: 'BUNDLE_EAGER_PIXI_GUARD_MISSING',
      location,
      message: 'bundlePolicy() does not guard against eager pixi.js imports.',
    });
  }

  return makeResult(assertions, violations);
}

export function validateBrowserSourcesNoNodeImports(files) {
  const violations = [];
  let assertions = 0;
  const nodeImportPattern =
    /(?:import\s+(?:[^'"]+?\s+from\s+)?|import\s*\(\s*)['"]node:([a-z0-9_/-]+)['"]/g;

  for (const { file, source } of files) {
    assertions += 1;
    for (const match of source.matchAll(nodeImportPattern)) {
      violations.push({
        ruleId: 'BROWSER_NODE_IMPORT_LEAK',
        location: file,
        message: `Browser production source imports Node built-in "node:${match[1]}".`,
      });
    }
  }
  return makeResult(assertions, violations);
}

export function validateNoEagerPixiInEntry(files) {
  const violations = [];
  let assertions = 0;
  const eagerPixiPattern = /^\s*import\s+[^;]*?\s+from\s+['"]pixi\.js['"]/gm;

  for (const { file, source } of files) {
    assertions += 1;
    if (eagerPixiPattern.test(source)) {
      violations.push({
        ruleId: 'BUNDLE_EAGER_PIXI_IMPORT',
        location: file,
        message: `Entry file ${file} statically imports pixi.js instead of lazy-loading it.`,
      });
    }
  }
  return makeResult(assertions, violations);
}

/* -------------------------------------------------------------------------- */
/* 2 & 3. CSS Parsing, Persian RTL Layout, Scrollbar Gaps & Type Floor        */
/* -------------------------------------------------------------------------- */

export function stripCssComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '');
}

export function parseCssRules(source) {
  const text = stripCssComments(normalizeLf(source));
  const found = [];
  const stack = [];
  let selectorStart = 0;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === ';' && stack.length === 0) {
      selectorStart = index + 1;
    } else if (ch === '{') {
      const selector = text.slice(selectorStart, index).trim().replace(/\s+/g, ' ');
      stack.push({ open: index, selector });
      selectorStart = index + 1;
    } else if (ch === '}' && stack.length > 0) {
      const { open, selector } = stack.pop();
      const inner = text.slice(open + 1, index);
      if (!inner.includes('{')) {
        found.push({ selector, body: inner });
      }
      selectorStart = index + 1;
    }
  }
  return found;
}

function selectorTargetsJoyPanelRoot(selector) {
  return selector.split(',').some((branch) => {
    const trimmed = branch.trim();
    if (!trimmed) return false;
    const segments = trimmed.split(/\s*(?:>|\+|~)\s*|\s+/);
    const subject = segments[segments.length - 1] ?? '';
    return /\.joy-panel-root(?![\w-])/.test(subject);
  });
}

export function validateRtlLayoutCss(cssSource, location = 'fixture.css') {
  const rules = parseCssRules(cssSource);
  const violations = [];
  let assertions = 0;
  const hasScrollableBodyPaddingZeroOverride = rules.some(
    (r) =>
      /\.joy-panel-root:has\(/.test(r.selector) &&
      /(?:^|;)\s*padding\s*:\s*(?:0(?:px|rem|em)?\s*)+(?=$|;)/i.test(r.body),
  );

  for (const rule of rules) {
    assertions += 1;
    const isFlex = /display\s*:\s*(?:inline-)?flex\b/i.test(rule.body);
    const hasEllipsis = /text-overflow\s*:\s*ellipsis\b/i.test(rule.body);
    if (isFlex && hasEllipsis) {
      violations.push({
        ruleId: 'RTL_FLEX_ELLIPSIS_NO_INNER_SHRINK',
        location: `${location} (${rule.selector})`,
        message:
          'Flex container declares text-overflow: ellipsis directly; wrap text in an inner child with min-width: 0.',
      });
    }

    if (selectorTargetsJoyPanelRoot(rule.selector) && !hasScrollableBodyPaddingZeroOverride) {
      const padMatch = /(?:^|;)\s*padding\s*:\s*([^;]+)/i.exec(rule.body);
      if (padMatch) {
        const val = padMatch[1].trim();
        const isZero = /^(?:0(?:px|rem|em)?\s*)+$/i.test(val);
        if (!isZero) {
          violations.push({
            ruleId: 'RTL_PANEL_ROOT_OUTER_PADDING',
            location: `${location} (${rule.selector})`,
            message: `.joy-panel-root declares outer padding (${val}) which creates scrollbar dead gaps beside scrollable bodies.`,
          });
        }
      }
    }

    if (/\[dir\s*=\s*['"]?rtl['"]?\]|:dir\(\s*rtl\s*\)/i.test(rule.selector)) {
      const physMatch =
        /(?:^|;)\s*(left|right|margin-left|margin-right|padding-left|padding-right)\s*:/i.exec(
          rule.body,
        );
      if (physMatch) {
        violations.push({
          ruleId: 'RTL_PHYSICAL_DIRECTION_PROP',
          location: `${location} (${rule.selector})`,
          message: `RTL rule uses physical property "${physMatch[1]}"; use logical inline properties instead.`,
        });
      }
    }
  }

  return makeResult(assertions, violations);
}

export function validatePersianZwnj(text, location = 'persian-fixture') {
  const violations = [];
  let assertions = 0;

  assertions += 1;
  if (/\\u200[cC]/.test(text)) {
    violations.push({
      ruleId: 'PERSIAN_ZWNJ_CORRUPTED',
      location,
      message: 'Literal U+200C ZWNJ was double-escaped as "\\u200c".',
    });
  }

  assertions += 1;
  if (!text.includes('\u200c')) {
    violations.push({
      ruleId: 'PERSIAN_ZWNJ_CORRUPTED',
      location,
      message: 'Expected literal U+200C ZWNJ in Persian text but none was preserved.',
    });
  }

  return makeResult(assertions, violations);
}

function pixelsOf(value) {
  const clean = value
    .trim()
    .replace(/!important$/i, '')
    .trim();
  const token = /^var\(\s*(--joy-type-[\w-]+)\s*(?:,\s*([^)]*))?\)$/.exec(clean);
  if (token !== null) {
    const known = TYPE_TOKENS[token[1]];
    if (known !== undefined) return known;
    return token[2] === undefined ? null : pixelsOf(token[2]);
  }
  if (clean.endsWith('rem')) return parseFloat(clean) * REM_PX;
  if (clean.endsWith('px')) return parseFloat(clean);
  if (clean.endsWith('pt')) return (parseFloat(clean) * 96) / 72;
  return null;
}

export function validateTypeFloorStylesheets(sheets) {
  const parsed = sheets.map((s) => ({ file: s.file, rules: parseCssRules(s.source) }));
  const uppercaseSelectors = new Set(
    parsed
      .flatMap((s) => s.rules)
      .filter((rule) => /text-transform\s*:\s*uppercase/i.test(rule.body))
      .flatMap((rule) => rule.selector.split(',').map((part) => part.trim()))
      .filter((part) => part !== ''),
  );

  const isUppercase = (rule) => {
    if (/text-transform\s*:\s*uppercase/i.test(rule.body)) return true;
    const parts = rule.selector.split(',')[0]?.trim().split(/\s+/) ?? [];
    for (let take = 1; take <= parts.length; take += 1) {
      if (uppercaseSelectors.has(parts.slice(0, take).join(' '))) return true;
    }
    return false;
  };

  const violations = [];
  let assertions = 0;

  for (const sheet of parsed) {
    for (const rule of sheet.rules) {
      for (const match of rule.body.matchAll(/font-size\s*:\s*([^;]+);/gi)) {
        const raw = match[1].trim();
        const px = pixelsOf(raw);
        if (px === null || Number.isNaN(px) || px === 0) continue;
        assertions += 1;
        if (px >= 12) continue;
        if (px === 11 && isUppercase(rule)) continue;
        violations.push({
          ruleId: 'TYPE_FLOOR_BELOW_12PX',
          location: `${sheet.file} (${rule.selector})`,
          message: `${rule.selector} { font-size: ${raw} } resolves to ${px}px (< 12px readable floor).`,
        });
      }
    }
  }

  return makeResult(assertions, violations);
}

/* -------------------------------------------------------------------------- */
/* 4. CAS Revision & Idempotency Parity                                       */
/* -------------------------------------------------------------------------- */

export function runCasContractSimulation(handler) {
  const violations = [];
  let assertions = 0;

  // Step 1: stale expectedRevision must fail closed with REVISION_CONFLICT
  assertions += 1;
  const staleRes = handler({
    expectedRevision: 'rev-stale-000',
    idempotencyKey: 'idem-stale-1',
    payload: { op: 'trim', value: 10 },
  });
  if (
    staleRes.ok !== false ||
    staleRes.code !== 'REVISION_CONFLICT' ||
    staleRes.expectedRevision !== 'rev-stale-000' ||
    typeof staleRes.actualRevision !== 'string'
  ) {
    violations.push({
      ruleId: 'CAS_STALE_REVISION_ACCEPTED',
      location: 'cas-simulator/stale-revision',
      message:
        'Stale expectedRevision must fail with REVISION_CONFLICT including { expectedRevision, actualRevision }.',
    });
  }

  // Step 2: valid expectedRevision succeeds and advances revision
  assertions += 1;
  const goodRes = handler({
    expectedRevision: 'rev-1',
    idempotencyKey: 'idem-trim-1',
    payload: { op: 'trim', value: 10 },
  });
  if (goodRes.ok !== true || goodRes.revision === 'rev-1') {
    violations.push({
      ruleId: 'CAS_VALID_MUTATION_FAILED',
      location: 'cas-simulator/valid-mutation',
      message: 'Valid CAS mutation must succeed and advance project revision.',
    });
  }

  // Step 3: identical idempotencyKey + identical payload replays receipt
  assertions += 1;
  const replayRes = handler({
    expectedRevision: 'rev-1',
    idempotencyKey: 'idem-trim-1',
    payload: { op: 'trim', value: 10 },
  });
  if (replayRes.ok !== true || replayRes.revision !== goodRes.revision || !replayRes.replayed) {
    violations.push({
      ruleId: 'CAS_IDEMPOTENCY_REPLAY_BROKEN',
      location: 'cas-simulator/idempotency-replay',
      message: 'Reusing idempotencyKey with identical payload must replay stored receipt.',
    });
  }

  // Step 4: identical idempotencyKey + mutated payload must reject with IDEMPOTENCY_CONFLICT
  assertions += 1;
  const conflictRes = handler({
    expectedRevision: goodRes.revision ?? 'rev-2',
    idempotencyKey: 'idem-trim-1',
    payload: { op: 'trim', value: 999 },
  });
  if (conflictRes.ok !== false || conflictRes.code !== 'IDEMPOTENCY_CONFLICT') {
    violations.push({
      ruleId: 'CAS_IDEMPOTENCY_CONFLICT_MISSED',
      location: 'cas-simulator/idempotency-conflict',
      message:
        'Reusing idempotencyKey with different arguments must fail with IDEMPOTENCY_CONFLICT.',
    });
  }

  return makeResult(assertions, violations);
}

export function validateCasThreeWaySources(surfaceMap) {
  const violations = [];
  let assertions = 0;

  const requirements = [
    {
      name: 'live-mcp',
      source: surfaceMap.liveMcp,
      patterns: [
        [/expectedRevision/, 'missing expectedRevision check'],
        [/REVISION_CONFLICT/, 'missing REVISION_CONFLICT code'],
        [/idempotencyKey/, 'missing idempotencyKey handling'],
      ],
    },
    {
      name: 'stdio-mcp',
      source: surfaceMap.stdioMcp,
      patterns: [
        [/expectedRevision/, 'missing expectedRevision check'],
        [/REVISION_CONFLICT/, 'missing REVISION_CONFLICT code'],
        [/IDEMPOTENCY_CONFLICT/, 'missing IDEMPOTENCY_CONFLICT code'],
        [/mcp_operation_receipts/, 'missing mcp_operation_receipts table'],
      ],
    },
    {
      name: 'cli-edit',
      source: surfaceMap.cliEdit,
      patterns: [
        [/expectedRevision/, 'missing expectedRevision check'],
        [/StaleProjectHeadError/, 'missing StaleProjectHeadError guard'],
      ],
    },
  ];

  for (const req of requirements) {
    for (const [regex, desc] of req.patterns) {
      assertions += 1;
      if (!req.source || !regex.test(req.source)) {
        violations.push({
          ruleId: 'CAS_PARITY_CONTRACT_MISSING',
          location: req.name,
          message: `Surface "${req.name}" failed CAS/idempotency check: ${desc}.`,
        });
      }
    }
  }

  return makeResult(assertions, violations);
}

/* -------------------------------------------------------------------------- */
/* 5. Electron UI Settle, Focus Return & Parallel Agent Tool State            */
/* -------------------------------------------------------------------------- */

export function validateElectronUiPatterns(source, location = 'ui-fixture.tsx') {
  const violations = [];
  let assertions = 0;
  const normalized = normalizeLf(source);

  // React 19 event.currentTarget inside state updater callback
  assertions += 1;
  if (
    /set[A-Z]\w*\(\s*(?:\([^)]*\)|[a-zA-Z_$][\w$]*)\s*=>[\s\S]{0,260}?\b(?:e|ev|evt|event)\.currentTarget\b/.test(
      normalized,
    )
  ) {
    violations.push({
      ruleId: 'REACT19_CURRENT_TARGET_IN_UPDATER',
      location,
      message:
        'event.currentTarget accessed inside React state updater; capture values before calling setState.',
    });
  }

  // Scalar currentActiveTool parallel tool-call desync (BUG-v124-03)
  assertions += 1;
  const hasInFlightToolMap =
    /\bactiveToolsInFlight\s*=\s*new\s+Map\b/.test(normalized) ||
    /\bnew\s+Map\b[\s\S]{0,600}?\.delete\(\s*callId\s*\)/.test(normalized);
  if (
    /\blet\s+currentActiveTool\b/.test(normalized) &&
    /currentActiveTool\s*=\s*undefined/.test(normalized) &&
    !hasInFlightToolMap
  ) {
    violations.push({
      ruleId: 'SCALAR_ACTIVE_TOOL_DESYNC',
      location,
      message:
        'Scalar currentActiveTool cleared on single tool end; track active tools in a Map keyed by callId.',
    });
  }

  // Unnamed scrollable container causing Windows UIA AMBIGUOUS_TARGET (BUG-v124-10)
  assertions += 1;
  const scrollTagRegex = /<(?:div|section|main|aside|ul)\b[^>]*>/g;
  for (const match of normalized.matchAll(scrollTagRegex)) {
    const tag = match[0];
    const isScrollable =
      /data-scroll-container\b/.test(tag) ||
      /role\s*=\s*['"]log['"]/.test(tag) ||
      /overflowY\s*:\s*['"](?:auto|scroll)['"]/.test(tag);
    if (isScrollable && !/\baria-label(?:ledby)?\s*=/.test(tag)) {
      violations.push({
        ruleId: 'UNNAMED_SCROLL_CONTAINER',
        location,
        message:
          'Scrollable container lacks aria-label or aria-labelledby (triggers Windows UIA AMBIGUOUS_TARGET).',
      });
    }
  }

  return makeResult(assertions, violations);
}

/* -------------------------------------------------------------------------- */
/* 6. CI Runner Policy, Self-Hosted Docker Contract & Version Lockstep        */
/* -------------------------------------------------------------------------- */

function parseRunsOnTuples(yamlSource) {
  const lines = normalizeLf(yamlSource).split('\n');
  const tuples = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const inlineMatch = /^(\s*)runs-on:\s*(.+?)\s*$/.exec(line);
    if (!inlineMatch) continue;
    const indent = inlineMatch[1].length;
    const rest = inlineMatch[2].replace(/\s+#.*$/, '').trim();
    if (rest.startsWith('[') && rest.endsWith(']')) {
      const items = rest
        .slice(1, -1)
        .split(',')
        .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
        .filter(Boolean);
      tuples.push({ line: i + 1, labels: items });
    } else if (rest.length > 0) {
      tuples.push({ line: i + 1, labels: [rest.replace(/^['"]|['"]$/g, '')] });
    } else {
      const items = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        const sub = lines[j];
        if (sub.trim() === '' || sub.trim().startsWith('#')) continue;
        const itemMatch = /^(\s*)-\s*(.+?)\s*$/.exec(sub);
        if (!itemMatch || itemMatch[1].length <= indent) break;
        items.push(
          itemMatch[2]
            .replace(/\s+#.*$/, '')
            .trim()
            .replace(/^['"]|['"]$/g, ''),
        );
      }
      tuples.push({ line: i + 1, labels: items });
    }
  }
  return tuples;
}

export function validateCiWorkflowRunnerPolicy(workflowName, yamlSource) {
  const violations = [];
  let assertions = 0;
  const tuples = parseRunsOnTuples(yamlSource);

  assertions += 1;
  if (tuples.length === 0) {
    violations.push({
      ruleId: 'CI_NO_RUNS_ON_FOUND',
      location: workflowName,
      message: `Workflow ${workflowName} declares no runs-on targets.`,
    });
  }

  for (const { line, labels } of tuples) {
    assertions += 1;
    const sorted = [...labels].sort();
    const isSingleHostedUbuntu =
      labels.length === 1 &&
      labels[0] === 'ubuntu-latest' &&
      HOSTED_GATE_WORKFLOWS.has(workflowName);

    if (isSingleHostedUbuntu) continue;

    const badHosted = labels.find(
      (label) => HOSTED_LABEL_TOKENS.has(label) || /^(?:ubuntu|windows|macos)-/i.test(label),
    );
    if (badHosted) {
      violations.push({
        ruleId: 'CI_FORBIDDEN_HOSTED_RUNNER',
        location: `${workflowName}:${line}`,
        message: `Workflow ${workflowName} uses disallowed hosted runner "${badHosted}".`,
      });
      continue;
    }

    const allowed = ALLOWED_SELF_HOSTED_TUPLES.some(
      (tuple) => tuple.length === sorted.length && tuple.every((v, idx) => v === sorted[idx]),
    );
    if (!allowed) {
      violations.push({
        ruleId: 'CI_UNKNOWN_SELF_HOSTED_TUPLE',
        location: `${workflowName}:${line}`,
        message: `Workflow ${workflowName} uses undeclared runner tuple [${labels.join(', ')}].`,
      });
    }
  }

  return makeResult(assertions, violations);
}

export function validateSelfHostedDockerfile(dockerfileSource, location = 'Dockerfile') {
  const violations = [];
  let assertions = 0;
  const text = normalizeLf(dockerfileSource);

  const checks = [
    [
      /^FROM\s+ubuntu:24\.04@sha256:[0-9a-f]{64}/m,
      'CI_UNPINNED_DOCKER_DIGEST',
      'Base image must pin ubuntu:24.04 to a 64-hex SHA-256 digest.',
    ],
    [
      /ARG\s+RUNNER_SHA256=[0-9a-f]{64}/,
      'CI_UNPINNED_DOCKER_DIGEST',
      'RUNNER_SHA256 must be pinned to a 64-hex SHA-256 digest.',
    ],
    [
      /ARG\s+NODE_SHA256=[0-9a-f]{64}/,
      'CI_UNPINNED_DOCKER_DIGEST',
      'NODE_SHA256 must be pinned to a 64-hex SHA-256 digest.',
    ],
    [
      /ARG\s+MC_SHA256=[0-9a-f]{64}/,
      'CI_UNPINNED_DOCKER_DIGEST',
      'MC_SHA256 must be pinned to a 64-hex SHA-256 digest.',
    ],
    [
      /sha256sum\s+--check\s+--strict/,
      'CI_UNPINNED_DOCKER_DIGEST',
      'Dockerfile must verify downloads with sha256sum --check --strict.',
    ],
    [
      /RUNNER_ALLOW_RUNASROOT=0/,
      'CI_NON_ROOT_USER_MISSING',
      'Dockerfile must set RUNNER_ALLOW_RUNASROOT=0.',
    ],
    [
      /^USER\s+joyci\s*$/m,
      'CI_NON_ROOT_USER_MISSING',
      'Dockerfile must drop privileges to USER joyci.',
    ],
  ];

  for (const [regex, ruleId, message] of checks) {
    assertions += 1;
    if (!regex.test(text)) {
      violations.push({ ruleId, location, message });
    }
  }

  return makeResult(assertions, violations);
}

export function validateVersionLockstep(versionsMap) {
  const violations = [];
  const entries = Object.entries(versionsMap);
  let assertions = 0;

  assertions += 1;
  if (entries.length === 0) {
    violations.push({
      ruleId: 'VERSION_LOCKSTEP_DRIFT',
      location: 'version-sources',
      message: 'No version sources provided.',
    });
    return makeResult(assertions, violations);
  }

  const canonical = entries[0][1];
  for (const [sourceName, version] of entries) {
    assertions += 1;
    if (!version || version !== canonical) {
      violations.push({
        ruleId: 'VERSION_LOCKSTEP_DRIFT',
        location: sourceName,
        message: `Version source "${sourceName}" is "${version}", expected "${canonical}".`,
      });
    }
  }

  return makeResult(assertions, violations);
}

/* -------------------------------------------------------------------------- */
/* 7. Windows IPC, Shell Hygiene & CRLF Normalization                         */
/* -------------------------------------------------------------------------- */

export function validateWindowsIpcSource(source, location = 'ipc-fixture.ts') {
  const violations = [];
  let assertions = 0;
  const text = normalizeLf(source);

  assertions += 1;
  if (text.includes('--joy-media-parent-pipe')) {
    const hasPlatformGuard =
      /process\.platform\s*(?:!==|===)\s*['"]win32['"]/.test(text) &&
      text.includes('--joy-media-parent-socket');
    if (!hasPlatformGuard) {
      violations.push({
        ruleId: 'WIN_UNCONDITIONAL_PARENT_PIPE',
        location,
        message:
          '--joy-media-parent-pipe passed unconditionally; on win32 GUI Electron stdin emits immediate EOF — use --joy-media-parent-socket.',
      });
    }
  }

  assertions += 1;
  if (
    /shell\s*:\s*true/.test(text) ||
    /cmd\.exe['"`]\s*,\s*\[\s*['"]\/[cC]['"]\s*,[^]]*\$\{/.test(text)
  ) {
    violations.push({
      ruleId: 'WIN_CMD_SHELL_INJECTION',
      location,
      message:
        'Avoid shell: true or interpolated cmd.exe /c arguments; use execFile/spawn with explicit argv array and shell: false.',
    });
  }

  return makeResult(assertions, violations);
}

export function validatePowerShell51Command(command, location = 'ps51-command') {
  const violations = [];
  let assertions = 0;

  assertions += 1;
  if (/(?:^|\s)(?:&&|\|\|)(?:\s|$)/.test(command)) {
    violations.push({
      ruleId: 'PS51_UNSUPPORTED_CHAIN_OP',
      location,
      message:
        'PowerShell 5.1 does not support && or || command chaining; use ";" and check $LASTEXITCODE.',
    });
  }

  return makeResult(assertions, violations);
}

export function validateCrlfHashNormalization(textA, textB, hashFn) {
  const violations = [];
  let assertions = 0;

  assertions += 1;
  if (normalizeLf(textA) !== normalizeLf(textB)) {
    violations.push({
      ruleId: 'WIN_CRLF_UNNORMALIZED_HASH',
      location: 'crlf-hash-check',
      message: 'Input pair differs in content beyond CRLF/LF line endings.',
    });
  }

  assertions += 1;
  if (hashFn(textA) !== hashFn(textB)) {
    violations.push({
      ruleId: 'WIN_CRLF_UNNORMALIZED_HASH',
      location: 'crlf-hash-check',
      message: 'Hash function produced different digests for LF vs CRLF content.',
    });
  }
  return makeResult(assertions, violations);
}

/* -------------------------------------------------------------------------- */
/* 8. OpenFilm Bridge, Pure f(t) & Offline Loopback CSP                       */
/* -------------------------------------------------------------------------- */

export function validateOpenFilmBridgeSource(source, location = 'preview-protocol.ts') {
  const violations = [];
  let assertions = 0;
  const text = normalizeLf(source);

  assertions += 1;
  const rigidFilmOnlyGuard =
    /if\s*\(\s*!window\.film\s*\|\|\s*typeof\s+window\.film\.frame\s*!==\s*['"]function['"]\s*\)\s*return\b/.test(
      text,
    );
  const hasFallbackDrivers = /window\.openfilm|window\.renderAtTime|window\.seekTo/.test(text);
  if (rigidFilmOnlyGuard && !hasFallbackDrivers) {
    violations.push({
      ruleId: 'OPENFILM_SINGLE_DRIVER_GUARD',
      location,
      message:
        'applyFrame returns early when window.film.frame is absent without checking fallback drivers (window.openfilm / renderAtTime / seekTo).',
    });
  }

  return makeResult(assertions, violations);
}

export function validateOpenFilmStatelessScene(source, location = 'scene.js') {
  const violations = [];
  let assertions = 0;
  const text = normalizeLf(source);

  assertions += 1;
  if (/\b(?:AudioContext|webkitAudioContext|OfflineAudioContext)\b/.test(text)) {
    violations.push({
      ruleId: 'OPENFILM_LIVE_AUDIOCONTEXT',
      location,
      message: 'Stateless f(t) openfilm-0.1 scene must not construct or reference AudioContext.',
    });
  }

  assertions += 1;
  if (/\b(?:Date\.now|performance\.now|Math\.random)\s*\(/.test(text)) {
    violations.push({
      ruleId: 'OPENFILM_NONDETERMINISTIC_CLOCK',
      location,
      message:
        'Stateless f(t) openfilm-0.1 scene must not call Date.now(), performance.now(), or Math.random().',
    });
  }

  return makeResult(assertions, violations);
}

export function validateOfflineLoopbackCsp(cspString, location = 'csp.ts') {
  const violations = [];
  let assertions = 0;

  assertions += 1;
  if (!cspString.includes("object-src 'none'")) {
    violations.push({
      ruleId: 'OPENFILM_CSP_EXTERNAL_ORIGIN',
      location,
      message: "Offline loopback CSP must include object-src 'none'.",
    });
  }

  assertions += 1;
  if (!cspString.includes("connect-src 'self' data: blob:")) {
    violations.push({
      ruleId: 'OPENFILM_CSP_EXTERNAL_ORIGIN',
      location,
      message: "Offline loopback CSP must restrict connect-src to 'self' data: blob:.",
    });
  }

  assertions += 1;
  if (/https?:\/\//i.test(cspString)) {
    violations.push({
      ruleId: 'OPENFILM_CSP_EXTERNAL_ORIGIN',
      location,
      message: 'Offline loopback CSP must not allow external http:// or https:// origins.',
    });
  }

  return makeResult(assertions, violations);
}

/* -------------------------------------------------------------------------- */
/* 9. Vitest dist-types Exclusion & Test Hygiene                              */
/* -------------------------------------------------------------------------- */

export function validateVitestConfigSource(source, location = 'vitest.config.ts') {
  const violations = [];
  let assertions = 0;
  const text = normalizeLf(source);

  assertions += 1;
  const excludeBlock = /exclude\s*:\s*\[([\s\S]*?)\]/.exec(text);
  if (!excludeBlock || !/dist-types/.test(excludeBlock[1])) {
    violations.push({
      ruleId: 'VITEST_DIST_TYPES_NOT_EXCLUDED',
      location,
      message:
        'vitest.config.ts must exclude **/dist-types/** so compiled .test.js files never leak into Vitest runs.',
    });
  }

  return makeResult(assertions, violations);
}

function extractTestCallbackBodies(text) {
  const bodies = [];
  const headerPattern =
    /\b(?:it|test)\s*\(\s*(['"`])(?:\\.|(?!\1)[^\\])*\1\s*,\s*(?:async\s*)?(?:\([^)]*\)\s*=>|function\s*\([^)]*\))\s*\{/g;

  for (const match of text.matchAll(headerPattern)) {
    const openBrace = match.index + match[0].length - 1;
    let depth = 1;
    let quote = null;
    let inLineComment = false;
    let inBlockComment = false;
    let i = openBrace + 1;

    for (; i < text.length && depth > 0; i += 1) {
      const ch = text[i];
      const next = text[i + 1];

      if (inLineComment) {
        if (ch === '\n') inLineComment = false;
        continue;
      }
      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false;
          i += 1;
        }
        continue;
      }
      if (quote) {
        if (ch === '\\') {
          i += 1;
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === '/' && next === '/') {
        inLineComment = true;
        i += 1;
        continue;
      }
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        i += 1;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch;
        continue;
      }
      if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
      }
    }

    if (depth === 0) {
      bodies.push(text.slice(openBrace + 1, i - 1));
    }
  }
  return bodies;
}

export function validateTestFileHygiene(
  source,
  location = 'fixture.test.ts',
  { checkZeroAssertions = true } = {},
) {
  const violations = [];
  let assertions = 0;
  const text = normalizeLf(source);

  // Ban hardcoded C:/jgp writes or unguarded direct reads in tests
  assertions += 1;
  const writesHardcodedJgp =
    /(?:writeFileSync|writeFile|mkdirSync|mkdir|rmSync|appendFileSync)\s*\([^)]*['"`][A-Za-z]:[\\/]+jgp\b/i.test(
      text,
    );
  const hardcodedJgpWithoutGuard =
    /['"`][A-Za-z]:[\\/]+jgp[\\/]/i.test(text) &&
    !/JOY_MEDIA_TEST_FIXTURE_ROOT|refuseProtectedFile|lab\.root|fixtures:\s*['"]C:\\\\jgp/i.test(
      text,
    ) &&
    /(?:readFileSync|writeFileSync|mkdirSync|rmSync|fs\.)/.test(text);

  if (writesHardcodedJgp || hardcodedJgpWithoutGuard) {
    violations.push({
      ruleId: 'HARDCODED_SCRATCH_WRITE',
      location,
      message:
        'Test accesses hardcoded C:/jgp scratch path without JOY_MEDIA_TEST_FIXTURE_ROOT guard or tmpdir().',
    });
  }

  // Ban zero-assertion test blocks (DevKit A10/A15 anti-false-success)
  if (checkZeroAssertions) {
    assertions += 1;
    for (const body of extractTestCallbackBodies(text)) {
      if (!/\b(?:expect|assert)\s*[.(]/.test(body)) {
        violations.push({
          ruleId: 'ZERO_ASSERTION_EVAL_TEST',
          location,
          message: 'Test block executes zero expect()/assert.* assertions (false-success hazard).',
        });
      }
    }
  }

  return makeResult(assertions, violations);
}

export function validateScopedVitestCommand(command, location = 'command-recipe') {
  const violations = [];
  const assertions = 1;
  if (/\bpnpm\s+test\s+--(?:\s|$)/.test(command)) {
    violations.push({
      ruleId: 'PNPM_RECURSIVE_TEST_TRAP',
      location,
      message: 'Use "pnpm exec vitest run <file>" instead of "pnpm test --".',
    });
  }
  return makeResult(assertions, violations);
}

/* -------------------------------------------------------------------------- */
/* 10. Agent Instructions, Skill Wiring, .codegraph & License Firewall        */
/* -------------------------------------------------------------------------- */

export function validateAgentsMdGuardrail(agentsMdSource, sectionKeywords, location = 'AGENTS.md') {
  const violations = [];
  let assertions = 0;

  assertions += 1;
  if (!agentsMdSource || agentsMdSource.trim().length === 0) {
    violations.push({
      ruleId: 'AGENTS_MD_MISSING',
      location,
      message: 'Root AGENTS.md is missing or empty.',
    });
    return makeResult(assertions, violations);
  }

  for (const { pattern, description } of sectionKeywords) {
    assertions += 1;
    if (!pattern.test(agentsMdSource)) {
      violations.push({
        ruleId: 'AGENTS_MD_GUARDRAIL_MISSING',
        location,
        message: `AGENTS.md is missing required guardrail: ${description}.`,
      });
    }
  }

  return makeResult(assertions, violations);
}

export function validateAgentWiring(repoState) {
  const violations = [];
  let assertions = 0;

  assertions += 1;
  if (!repoState.agentsMd || repoState.agentsMd.trim().length < 200) {
    violations.push({
      ruleId: 'AGENTS_MD_MISSING',
      location: 'AGENTS.md',
      message: 'Root AGENTS.md is missing or incomplete.',
    });
  }

  assertions += 1;
  if (
    !repoState.evalSkillMd ||
    !/^---\r?\n[\s\S]*?name:\s*joy-media-agent-evals[\s\S]*?---/.test(repoState.evalSkillMd)
  ) {
    violations.push({
      ruleId: 'EVAL_SKILL_MISSING',
      location: '.agent/skills/joy-media-agent-evals/SKILL.md',
      message:
        'Antigravity skill .agent/skills/joy-media-agent-evals/SKILL.md is missing or lacks frontmatter.',
    });
  }

  assertions += 1;
  const evalScript = repoState.packageJson?.scripts?.['eval:agent'];
  if (typeof evalScript !== 'string' || !evalScript.includes('tooling/agent-evals/run-evals.mjs')) {
    violations.push({
      ruleId: 'PACKAGE_EVAL_SCRIPT_MISSING',
      location: 'package.json',
      message: 'package.json must wire "eval:agent" to tooling/agent-evals/run-evals.mjs.',
    });
  }

  assertions += 1;
  if (typeof evalScript === 'string' && /\bclaude\b/i.test(evalScript)) {
    violations.push({
      ruleId: 'CLAUDE_CODE_DEPENDENCY_FORBIDDEN',
      location: 'package.json',
      message: '"eval:agent" must run offline without requiring Claude Code.',
    });
  }

  assertions += 1;
  if (repoState.hasTrackedCodegraph) {
    violations.push({
      ruleId: 'CODEGRAPH_TRACKED_IN_GIT',
      location: '.codegraph',
      message: '.codegraph/ must never be tracked or committed in Git.',
    });
  }

  const packagesToScan =
    Array.isArray(repoState.workspacePackages) && repoState.workspacePackages.length > 0
      ? repoState.workspacePackages
      : [{ file: 'package.json', packageJson: repoState.packageJson ?? {} }];

  for (const pkgEntry of packagesToScan) {
    assertions += 1;
    const pkg = pkgEntry.packageJson ?? {};
    const allDeps = {
      ...(pkg.dependencies ?? {}),
      ...(pkg.devDependencies ?? {}),
      ...(pkg.optionalDependencies ?? {}),
      ...(pkg.peerDependencies ?? {}),
    };
    const agplDep = Object.keys(allDeps).find((dep) => /essentia/i.test(dep));
    if (agplDep) {
      violations.push({
        ruleId: 'FORBIDDEN_AGPL_DEP',
        location: pkgEntry.file,
        message: `Forbidden AGPL/GPL dependency "${agplDep}" detected in ${pkgEntry.file}.`,
      });
    }
  }

  return makeResult(assertions, violations);
}

export function collectRepoFilesRelative(repoRoot, subDir, predicate) {
  const absSub = resolve(repoRoot, subDir);
  return walkFiles(absSub, predicate).map((absPath) => ({
    file: relative(repoRoot, absPath).replaceAll('\\', '/'),
    source: readFileSync(absPath, 'utf8'),
  }));
}
