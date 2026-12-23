/**
 * Authoritative host classification of workspace verification commands, scopes, categories,
 * runner families, and real test-runner output counts.
 *
 * Extracted from `coding-loop.ts` so command classification and test-count parsing remain
 * cohesive, independently unit-testable, and shared across loop orchestration and reporting.
 */
import {
  parseSafeCommandSpec,
  type CodingActionKind,
  type CodingActionRequest,
} from './workspace-tools.js';

export type CodingVerificationStatus = 'verified' | 'unverified' | 'failed' | 'not-applicable';

export type CodingVerificationScope = 'none' | 'targeted' | 'full';

export type CodingCheckCategory = 'tests' | 'typecheck' | 'lint' | 'build';

export interface CodingParsedTestCounts {
  readonly passed?: number | undefined;
  readonly failed?: number | undefined;
  readonly skipped?: number | undefined;
  readonly total?: number | undefined;
}

export interface CodingVerificationCheckRecord {
  readonly id?: string | undefined;
  readonly command: string;
  readonly cwd: string;
  readonly scope: 'targeted' | 'full';
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly editRevision: number;
  readonly summary: string;
  readonly outputExcerpt?: string | undefined;
  readonly isTestEvidence?: boolean | undefined;
  readonly runnerFamily?: string | undefined;
  readonly category?: CodingCheckCategory | undefined;
  readonly parsedCounts?: CodingParsedTestCounts | undefined;
}

export interface CodingFailedMutationRecord {
  readonly path: string;
  readonly kind: CodingActionKind;
  readonly code?: string | undefined;
  readonly summary: string;
  readonly editRevision: number;
}

export interface CodingExecutionReport {
  readonly status: CodingVerificationStatus;
  readonly verificationScope: CodingVerificationScope;
  readonly verificationRequested: boolean;
  readonly requestedChecks: readonly CodingCheckCategory[];
  readonly completedChecks: readonly CodingCheckCategory[];
  readonly missingRequestedChecks: readonly CodingCheckCategory[];
  readonly noTestsFound?: boolean | undefined;
  readonly hasSkippedTests?: boolean | undefined;
  readonly modifiedFiles: readonly string[];
  readonly failedMutations: readonly CodingFailedMutationRecord[];
  readonly unresolvedFailures: readonly CodingVerificationCheckRecord[];
  readonly passingChecksSinceLastEdit: readonly CodingVerificationCheckRecord[];
  readonly passingChecksOverall: readonly CodingVerificationCheckRecord[];
  readonly latestPassingCheck?: CodingVerificationCheckRecord | undefined;
  readonly parsedCounts?: CodingParsedTestCounts | undefined;
  readonly summary: string;
}

const NON_CODE_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.md',
  '.markdown',
  '.mdx',
  '.rst',
  '.txt',
  '.text',
  '.adoc',
  '.asciidoc',
  '.org',
  '.log',
  '.csv',
  '.tsv',
]);

const NON_CODE_FILENAMES: ReadonlySet<string> = new Set([
  'license',
  'licence',
  'notice',
  'authors',
  'contributors',
  'changelog',
  'codeowners',
]);

const NON_VERIFICATION_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
  'branch',
  'tag',
  'remote',
  'config',
]);

const UNIVERSAL_INFO_FLAGS: ReadonlySet<string> = new Set(['-V', '--version', '-h', '--help']);

const VERSION_SHORT_V_BINS: ReadonlySet<string> = new Set([
  'node',
  'tsc',
  'eslint',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'git',
  'dotnet',
]);

export const FULL_SUITE_RUNNER_FAMILIES: ReadonlySet<string> = new Set([
  'node-test',
  'vitest',
  'jest',
  'pytest',
  'unittest',
  'mocha',
  'ava',
  'tap',
  'npm:test',
  'pnpm:test',
  'yarn:test',
  'bun:test',
  'cargo',
  'go',
  'tsc',
  'eslint',
]);

const SAFE_NODE_FULL_FLAGS: ReadonlySet<string> = new Set([
  '--test',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-concurrency',
  '--test-timeout',
  '--test-force-exit',
  '--test-isolation',
  '--test-global-setup',
  '--no-warnings',
  '--enable-source-maps',
  '--experimental-strip-types',
  '--experimental-transform-types',
  '--conditions',
  '--import',
  '--loader',
  '--require',
  '-r',
]);

const SAFE_NODE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--test-reporter',
  '--test-reporter-destination',
  '--test-concurrency',
  '--test-timeout',
  '--test-isolation',
  '--test-global-setup',
  '--conditions',
  '--import',
  '--loader',
  '--require',
  '-r',
]);

const SAFE_VITEST_FULL_FLAGS: ReadonlySet<string> = new Set([
  '--run',
  '--no-cache',
  '--reporter',
  '--bail',
  '--silent',
  '--passwithnotests',
  '--pass-with-no-tests',
  '--no-color',
  '--color',
  '--pool',
  '--maxworkers',
  '--max-workers',
  '--testtimeout',
  '--test-timeout',
  '--retry',
]);

const SAFE_VITEST_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--reporter',
  '--bail',
  '--pool',
  '--maxworkers',
  '--max-workers',
  '--testtimeout',
  '--test-timeout',
  '--retry',
]);

const SAFE_JEST_FULL_FLAGS: ReadonlySet<string> = new Set([
  '--ci',
  '--no-cache',
  '--verbose',
  '--silent',
  '--runinband',
  '--run-in-band',
  '--passwithnotests',
  '--no-color',
  '--color',
  '--maxworkers',
  '--max-workers',
  '--reporters',
  '--bail',
]);

const SAFE_JEST_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--maxworkers',
  '--max-workers',
  '--reporters',
  '--bail',
]);

const SAFE_PYTEST_FULL_FLAGS: ReadonlySet<string> = new Set([
  '-v',
  '-vv',
  '-vvv',
  '--verbose',
  '-q',
  '--quiet',
  '-s',
  '-x',
  '--exitfirst',
  '--tb',
  '--no-header',
  '--color',
  '--durations',
  '--maxfail',
  '--strict-markers',
  '--strict-config',
  '-r',
]);

const SAFE_PYTEST_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--tb',
  '--color',
  '--durations',
  '--maxfail',
  '-r',
]);

const SAFE_UNITTEST_FULL_FLAGS: ReadonlySet<string> = new Set([
  '-v',
  '--verbose',
  '-q',
  '--quiet',
  '-f',
  '--failfast',
  '-b',
  '--buffer',
  '--locals',
]);

const SAFE_CARGO_TEST_FULL_FLAGS: ReadonlySet<string> = new Set([
  '--verbose',
  '--quiet',
  '-q',
  '--no-fail-fast',
  '--color',
  '--offline',
  '--locked',
  '--frozen',
  '--release',
  '--workspace',
  '--all-targets',
]);

const SAFE_CARGO_VALUE_FLAGS: ReadonlySet<string> = new Set(['--color']);

const SAFE_GO_TEST_FULL_FLAGS: ReadonlySet<string> = new Set([
  '-v',
  '-race',
  '-json',
  '-failfast',
  '-timeout',
  '-count',
]);

const SAFE_GO_VALUE_FLAGS: ReadonlySet<string> = new Set(['-timeout', '-count']);

const SAFE_TSC_FULL_FLAGS: ReadonlySet<string> = new Set([
  '--noemit',
  '-b',
  '--build',
  '--pretty',
  '--incremental',
]);

const TEST_OR_CHECK_SCRIPT_NAME_RE =
  /(?:^|[/\\._-])(?:test|tests|spec|specs|check|checks|verify)(?:[/\\._-]|\.[cm]?[jt]sx?$|\.py$|$)/i;

const VERIFICATION_SCRIPT_SUBCOMMAND_RE =
  /(?:^|[:_-])(?:test|tests|spec|check|typecheck|lint|verify|build)(?:$|[:_-])/i;

export function normalizeMutationPath(filePath: string): string {
  return filePath
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .trim()
    .toLowerCase();
}

export function isNonCodePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').trim();
  if (normalized.length === 0) return false;
  const base = normalized.split('/').pop() ?? normalized;
  const lowerBase = base.toLowerCase();
  const dotIdx = lowerBase.lastIndexOf('.');
  if (dotIdx <= 0) {
    return NON_CODE_FILENAMES.has(lowerBase);
  }
  return NON_CODE_FILE_EXTENSIONS.has(lowerBase.slice(dotIdx));
}

function isInfoOrHelpInvocation(bin: string, tokens: readonly string[]): boolean {
  if (tokens.some((t) => UNIVERSAL_INFO_FLAGS.has(t))) {
    return true;
  }
  if (VERSION_SHORT_V_BINS.has(bin) && tokens.includes('-v')) {
    return true;
  }
  if (bin === 'node') {
    for (const token of tokens) {
      if (token === '--') break;
      if (!token.startsWith('-')) break;
      const flag = token.split('=')[0]!.toLowerCase();
      if (
        flag === '-v' ||
        flag === '--version' ||
        flag === '-h' ||
        flag === '--help' ||
        flag === '-e' ||
        flag === '--eval' ||
        flag === '-p' ||
        flag === '--print' ||
        flag === '-c' ||
        flag === '--check'
      ) {
        return true;
      }
    }
  }
  if (bin === 'python' || bin === 'python3') {
    for (const token of tokens) {
      if (token === '-m') break;
      if (!token.startsWith('-')) break;
      const flag = token.split('=')[0]!;
      if (
        flag === '-V' ||
        flag === '--version' ||
        flag === '-h' ||
        flag === '--help' ||
        flag === '-c'
      ) {
        return true;
      }
    }
  }
  return false;
}

function parseNodeInvocation(tokens: readonly string[]): {
  readonly isTestRunner: boolean;
  readonly isInfoOrEval: boolean;
  readonly firstPositional?: string | undefined;
  readonly prePositionalFlags: readonly string[];
  readonly hasDoubleDash: boolean;
  readonly positionalCount: number;
} {
  let isTestRunner = false;
  let isInfoOrEval = false;
  let firstPositional: string | undefined;
  const prePositionalFlags: string[] = [];
  let hasDoubleDash = false;
  let positionalCount = 0;
  let expectFlagValue = false;

  for (const token of tokens) {
    if (expectFlagValue) {
      expectFlagValue = false;
      continue;
    }
    if (token === '--') {
      hasDoubleDash = true;
      break;
    }
    if (firstPositional === undefined && token.startsWith('-')) {
      const flagName = token.split('=')[0]!.toLowerCase();
      prePositionalFlags.push(flagName);
      if (
        UNIVERSAL_INFO_FLAGS.has(token) ||
        flagName === '-v' ||
        flagName === '--version' ||
        flagName === '-h' ||
        flagName === '--help' ||
        flagName === '-e' ||
        flagName === '--eval' ||
        flagName === '-p' ||
        flagName === '--print' ||
        flagName === '-c' ||
        flagName === '--check'
      ) {
        isInfoOrEval = true;
      }
      if (flagName === '--test') {
        isTestRunner = true;
      }
      if (!token.includes('=') && SAFE_NODE_VALUE_FLAGS.has(flagName)) {
        expectFlagValue = true;
      }
      continue;
    }
    if (firstPositional === undefined) {
      firstPositional = token;
    }
    positionalCount += 1;
  }

  return {
    isTestRunner,
    isInfoOrEval,
    firstPositional,
    prePositionalFlags,
    hasDoubleDash,
    positionalCount,
  };
}

function areAllFlagsAllowlisted(
  tokens: readonly string[],
  allowedFlags: ReadonlySet<string>,
  valueFlags: ReadonlySet<string>,
  allowedPositionals?: ReadonlySet<string>,
): boolean {
  let expectValue = false;
  for (const token of tokens) {
    if (expectValue) {
      expectValue = false;
      continue;
    }
    if (token === '--') return false;
    if (token.startsWith('-')) {
      const hasEq = token.includes('=');
      const flagName = token.split('=')[0]!.toLowerCase();
      if (!allowedFlags.has(flagName)) return false;
      if (!hasEq && valueFlags.has(flagName)) {
        expectValue = true;
      }
      continue;
    }
    if (allowedPositionals?.has(token)) {
      continue;
    }
    return false;
  }
  return !expectValue;
}

export function isVerificationCheckCommand(action: CodingActionRequest): boolean {
  if (action.kind !== 'run_command') return false;
  const spec = parseSafeCommandSpec(action.command ?? '', action.args);
  if (!spec.ok) return true;
  const binBase = spec.bin.toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
  if (binBase === 'git') {
    const sub = (spec.args[0] ?? '').toLowerCase();
    return !NON_VERIFICATION_GIT_SUBCOMMANDS.has(sub);
  }
  if (isInfoOrHelpInvocation(binBase, spec.args)) {
    return false;
  }
  return true;
}

const PM_VALUE_FLAGS_LOWER: ReadonlySet<string> = new Set([
  '--filter',
  '--dir',
  '--prefix',
  '--workspace',
  '--cwd',
  '--config',
  '--loglevel',
  '--reporter',
  '-w',
]);

const PM_VALUE_FLAGS_EXACT: ReadonlySet<string> = new Set(['-F', '-C']);

/**
 * Extracts positional subcommand tokens for package managers (`npm`, `pnpm`, `yarn`, `bun`, `npx`),
 * skipping both standalone boolean flags and value-taking flags such as `--filter @pkg`, `-F @pkg`,
 * `-C dir`, `--dir dir`, `--prefix dir`, `-w pkg`, `--workspace pkg`, and `--cwd dir`.
 */
function extractPackageManagerPositionals(tokens: readonly string[]): string[] {
  const positionals: string[] = [];
  let skipNext = false;
  for (const token of tokens) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (token === '--') break;
    if (token.startsWith('-')) {
      if (!token.includes('=')) {
        if (PM_VALUE_FLAGS_EXACT.has(token) || PM_VALUE_FLAGS_LOWER.has(token.toLowerCase())) {
          skipNext = true;
        }
      }
      continue;
    }
    positionals.push(token);
  }
  return positionals;
}

export function isVerificationEvidenceCommand(
  command: string,
  args?: readonly string[],
  matchesUnresolvedFailure = false,
): boolean {
  const spec = parseSafeCommandSpec(command, args);
  if (!spec.ok) return matchesUnresolvedFailure;
  const bin = spec.bin.toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
  const tokens = spec.args;

  if (isInfoOrHelpInvocation(bin, tokens)) {
    return false;
  }
  if (matchesUnresolvedFailure) return true;

  if (bin === 'node') {
    const parsed = parseNodeInvocation(tokens);
    if (parsed.isInfoOrEval) return false;
    if (parsed.isTestRunner) return true;
    return (
      parsed.firstPositional !== undefined &&
      TEST_OR_CHECK_SCRIPT_NAME_RE.test(parsed.firstPositional)
    );
  }
  if (bin === 'python' || bin === 'python3') {
    const mIdx = tokens.indexOf('-m');
    if (mIdx >= 0) {
      const mod = (tokens[mIdx + 1] ?? '').toLowerCase();
      return ['pytest', 'unittest', 'mypy', 'ruff', 'flake8'].includes(mod);
    }
    const scriptArg = tokens.find((t) => !t.startsWith('-'));
    return scriptArg !== undefined && TEST_OR_CHECK_SCRIPT_NAME_RE.test(scriptArg);
  }
  if (
    [
      'vitest',
      'jest',
      'pytest',
      'mocha',
      'ava',
      'tap',
      'tsc',
      'eslint',
      'ruff',
      'mypy',
      'pyright',
      'flake8',
      'biome',
      'oxlint',
      'ctest',
      'rspec',
      'phpunit',
    ].includes(bin)
  ) {
    return true;
  }
  if (bin === 'prettier') {
    return tokens.includes('--check') || tokens.includes('-c');
  }
  if (bin === 'cargo') {
    const sub = (tokens[0] ?? '').toLowerCase();
    return ['test', 'check', 'clippy', 'build'].includes(sub);
  }
  if (bin === 'go') {
    const sub = (tokens[0] ?? '').toLowerCase();
    return ['test', 'vet', 'build'].includes(sub);
  }
  if (bin === 'dotnet') {
    const sub = (tokens[0] ?? '').toLowerCase();
    return ['test', 'build'].includes(sub);
  }
  if (bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'bun' || bin === 'npx') {
    const nonFlags = extractPackageManagerPositionals(tokens);
    const first = (nonFlags[0] ?? '').toLowerCase();
    if (bin === 'npx') {
      return isVerificationEvidenceCommand(first, nonFlags.slice(1));
    }
    if (first === 'run' && nonFlags[1]) {
      return VERIFICATION_SCRIPT_SUBCOMMAND_RE.test(nonFlags[1]);
    }
    if (first === 'exec' && nonFlags[1]) {
      return isVerificationEvidenceCommand(nonFlags[1], nonFlags.slice(2));
    }
    return first === 't' || VERIFICATION_SCRIPT_SUBCOMMAND_RE.test(first);
  }
  return false;
}

export function inferVerificationScope(
  command: string,
  args?: readonly string[],
  cwdNormalized?: string,
): 'targeted' | 'full' {
  if (cwdNormalized !== undefined && cwdNormalized !== '' && cwdNormalized !== '.') {
    return 'targeted';
  }
  const spec = parseSafeCommandSpec(command, args);
  if (!spec.ok) return 'targeted';
  const bin = spec.bin.toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
  const tokens = spec.args;

  if (isInfoOrHelpInvocation(bin, tokens)) {
    return 'targeted';
  }

  if (bin === 'node') {
    const parsed = parseNodeInvocation(tokens);
    if (
      !parsed.isTestRunner ||
      parsed.isInfoOrEval ||
      parsed.hasDoubleDash ||
      parsed.positionalCount > 0
    ) {
      return 'targeted';
    }
    return parsed.prePositionalFlags.every((flag) => SAFE_NODE_FULL_FLAGS.has(flag))
      ? 'full'
      : 'targeted';
  }

  if (bin === 'python' || bin === 'python3') {
    const mIdx = tokens.indexOf('-m');
    if (mIdx < 0) return 'targeted';
    const preM = tokens.slice(0, mIdx);
    if (preM.some((t) => t !== '-u' && t !== '-B' && t !== '-s' && t !== '-E')) {
      return 'targeted';
    }
    const mod = (tokens[mIdx + 1] ?? '').toLowerCase();
    const tail = tokens.slice(mIdx + 2);
    if (mod === 'pytest') {
      return areAllFlagsAllowlisted(tail, SAFE_PYTEST_FULL_FLAGS, SAFE_PYTEST_VALUE_FLAGS)
        ? 'full'
        : 'targeted';
    }
    if (mod === 'unittest') {
      return areAllFlagsAllowlisted(tail, SAFE_UNITTEST_FULL_FLAGS, new Set())
        ? 'full'
        : 'targeted';
    }
    return 'targeted';
  }

  if (bin === 'vitest') {
    const tail = tokens[0]?.toLowerCase() === 'run' ? tokens.slice(1) : tokens;
    return areAllFlagsAllowlisted(tail, SAFE_VITEST_FULL_FLAGS, SAFE_VITEST_VALUE_FLAGS)
      ? 'full'
      : 'targeted';
  }

  if (bin === 'jest') {
    return areAllFlagsAllowlisted(tokens, SAFE_JEST_FULL_FLAGS, SAFE_JEST_VALUE_FLAGS)
      ? 'full'
      : 'targeted';
  }

  if (bin === 'pytest') {
    return areAllFlagsAllowlisted(tokens, SAFE_PYTEST_FULL_FLAGS, SAFE_PYTEST_VALUE_FLAGS)
      ? 'full'
      : 'targeted';
  }

  if (bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'bun') {
    if (tokens.length === 0) return 'targeted';
    const first = tokens[0]!.toLowerCase();
    const isRun = first === 'run' && tokens.length >= 2;
    const scriptName = isRun ? tokens[1]!.toLowerCase() : first;
    const rest = isRun ? tokens.slice(2) : tokens.slice(1);
    if (
      scriptName !== 'test' &&
      !/^(?:type-?check|check-?types|lint|eslint|build)$/.test(scriptName)
    ) {
      return 'targeted';
    }
    return areAllFlagsAllowlisted(
      rest,
      new Set(['--silent', '-s', '--no-color', '--color']),
      new Set(),
    )
      ? 'full'
      : 'targeted';
  }

  if (bin === 'cargo') {
    const sub = tokens[0]?.toLowerCase();
    if (sub === 'test') {
      return areAllFlagsAllowlisted(
        tokens.slice(1),
        SAFE_CARGO_TEST_FULL_FLAGS,
        SAFE_CARGO_VALUE_FLAGS,
      )
        ? 'full'
        : 'targeted';
    }
    if (sub === 'check' || sub === 'clippy' || sub === 'build') {
      return tokens.length === 1 ? 'full' : 'targeted';
    }
    return 'targeted';
  }

  if (bin === 'go') {
    const sub = tokens[0]?.toLowerCase();
    if (sub === 'test') {
      return areAllFlagsAllowlisted(
        tokens.slice(1),
        SAFE_GO_TEST_FULL_FLAGS,
        SAFE_GO_VALUE_FLAGS,
        new Set(['.', './...']),
      )
        ? 'full'
        : 'targeted';
    }
    if (sub === 'vet' || sub === 'build') {
      return areAllFlagsAllowlisted(tokens.slice(1), new Set(), new Set(), new Set(['.', './...']))
        ? 'full'
        : 'targeted';
    }
    return 'targeted';
  }

  if (bin === 'tsc') {
    return areAllFlagsAllowlisted(tokens, SAFE_TSC_FULL_FLAGS, new Set()) ? 'full' : 'targeted';
  }

  if (bin === 'eslint') {
    return areAllFlagsAllowlisted(
      tokens,
      new Set(['--quiet', '--no-color', '--color', '--cache']),
      new Set(['--max-warnings', '--format', '-f']),
      new Set(['.']),
    )
      ? 'full'
      : 'targeted';
  }

  return 'targeted';
}

export function inferVerificationCategory(
  command: string,
  args?: readonly string[],
): CodingCheckCategory {
  const spec = parseSafeCommandSpec(command, args);
  if (!spec.ok) return 'tests';
  const bin = spec.bin.toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
  const tokens = spec.args;

  if (bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'bun' || bin === 'npx') {
    const nonFlags = extractPackageManagerPositionals(tokens);
    const first = (nonFlags[0] ?? '').toLowerCase();
    if (bin === 'npx') {
      return inferVerificationCategory(first, nonFlags.slice(1));
    }
    if (first === 'exec' && nonFlags[1]) {
      return inferVerificationCategory(nonFlags[1], nonFlags.slice(2));
    }
    const script = (first === 'run' ? (nonFlags[1] ?? '') : first).toLowerCase();
    if (/^(?:type-?check|check-?types|tsc)(?:[:_-].*)?$/.test(script)) return 'typecheck';
    if (
      /^(?:lint|eslint|biome|oxlint|ruff|flake8|format:check|check:format)(?:[:_-].*)?$/.test(
        script,
      )
    ) {
      return 'lint';
    }
    if (/^(?:build|compile|bundle|package(?::unpacked)?)(?:[:_-].*)?$/.test(script)) {
      return 'build';
    }
    return 'tests';
  }

  if (bin === 'tsc' || bin === 'mypy' || bin === 'pyright') return 'typecheck';
  if (
    bin === 'eslint' ||
    bin === 'ruff' ||
    bin === 'flake8' ||
    bin === 'biome' ||
    bin === 'oxlint' ||
    bin === 'prettier'
  ) {
    return 'lint';
  }
  if (
    bin === 'vite' ||
    bin === 'esbuild' ||
    bin === 'rollup' ||
    bin === 'webpack' ||
    bin === 'tsup'
  ) {
    return 'build';
  }
  if (bin === 'python' || bin === 'python3') {
    const mIdx = tokens.indexOf('-m');
    const mod = mIdx >= 0 ? (tokens[mIdx + 1] ?? '').toLowerCase() : '';
    if (mod === 'mypy' || mod === 'pyright') return 'typecheck';
    if (mod === 'ruff' || mod === 'flake8') return 'lint';
    return 'tests';
  }
  if (bin === 'cargo') {
    const sub = (tokens[0] ?? '').toLowerCase();
    if (sub === 'clippy') return 'lint';
    if (sub === 'check') return 'typecheck';
    if (sub === 'build') return 'build';
    return 'tests';
  }
  if (bin === 'go') {
    const sub = (tokens[0] ?? '').toLowerCase();
    if (sub === 'vet') return 'lint';
    if (sub === 'build') return 'build';
    return 'tests';
  }
  if (bin === 'dotnet') {
    const sub = (tokens[0] ?? '').toLowerCase();
    if (sub === 'build') return 'build';
    return 'tests';
  }
  return 'tests';
}

export function isZeroTestDiscoveryCheck(chk: CodingVerificationCheckRecord): boolean {
  if (!chk.ok || chk.isTestEvidence === false) return false;
  if ((chk.category ?? 'tests') !== 'tests') return false;
  const counts = chk.parsedCounts;
  if (!counts) return false;
  if (counts.total === 0) return true;
  if (counts.total !== undefined && counts.total > 0 && (counts.passed ?? 0) === 0) {
    return true;
  }
  return false;
}

export function isEffectivePassingCheck(chk: CodingVerificationCheckRecord): boolean {
  return chk.ok && chk.isTestEvidence !== false && !isZeroTestDiscoveryCheck(chk);
}

export function normalizeCommandKey(command: string): string {
  return command.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Produces a canonical representation of a command invocation including its binary and normalized
 * arguments/targets, so exact execution identity can be verified (e.g. `node --test` vs
 * `node --test billing.test.js` or `pnpm --filter a test` vs `pnpm --filter b test`).
 */
export function canonicalizeCommandInvocation(command: string, args?: readonly string[]): string {
  const spec = parseSafeCommandSpec(command, args);
  if (!spec.ok) {
    return normalizeCommandKey(command);
  }
  const bin = spec.bin.toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
  const normArgs = spec.args.map((tok) => tok.replace(/\\/g, '/').replace(/^\.\//, ''));
  return [bin, ...normArgs].join(' ').trim().toLowerCase();
}

export function commandRunnerFamily(command: string, args?: readonly string[]): string {
  const spec = parseSafeCommandSpec(command, args);
  if (!spec.ok) return normalizeCommandKey(command);
  const bin = spec.bin.toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
  if (bin === 'node') {
    const parsed = parseNodeInvocation(spec.args);
    if (parsed.isTestRunner && !parsed.isInfoOrEval) {
      return 'node-test';
    }
    return 'node';
  }
  if (bin === 'python' || bin === 'python3') {
    const mIdx = spec.args.indexOf('-m');
    const mod = mIdx >= 0 ? (spec.args[mIdx + 1] ?? '').toLowerCase() : '';
    if (mod === 'pytest' || mod === 'unittest') return mod;
    return 'python';
  }
  if (['vitest', 'jest', 'pytest', 'mocha', 'ava', 'tap', 'tsc', 'eslint'].includes(bin)) {
    return bin;
  }
  if (
    (bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'bun' || bin === 'npx') &&
    spec.args.length > 0
  ) {
    const pos = extractPackageManagerPositionals(spec.args);
    const first = (pos[0] ?? spec.args[0]!).toLowerCase();
    if (bin === 'npx' && pos[0]) {
      return commandRunnerFamily(pos[0], pos.slice(1));
    }
    if (first === 'exec' && pos[1]) {
      return commandRunnerFamily(pos[1], pos.slice(2));
    }
    if (first === 'run' && pos[1]) {
      return `${bin}:${pos[1].toLowerCase()}`;
    }
    return `${bin}:${first}`;
  }
  return bin;
}

export function normalizeRelativeCwd(cwd: string): string {
  const norm = cwd
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/\/+$/, '');
  return norm.length === 0 ? '.' : norm;
}

export function isSameOrAncestorCwd(ancestor: string, descendant: string): boolean {
  const a = normalizeRelativeCwd(ancestor);
  const d = normalizeRelativeCwd(descendant);
  if (a === '.' || a === d) return true;
  return d.startsWith(`${a}/`);
}

export function verificationCheckKey(check: {
  readonly command: string;
  readonly scope: 'targeted' | 'full';
  readonly cwd: string;
}): string {
  return `${normalizeCommandKey(check.command)}::${check.scope}::${normalizeRelativeCwd(check.cwd)}`;
}

/**
 * Parses real test counts directly from actual test-runner output (Node --test spec/TAP,
 * Vitest, Jest, Cargo test, Pytest). Uses the trailing summary block so earlier stdout text
 * never shadows the real runner summary. Returns undefined when no runner counts were emitted.
 */
export function parseRealTestCounts(
  output: string | undefined,
): CodingParsedTestCounts | undefined {
  if (typeof output !== 'string' || output.trim().length === 0) return undefined;
  let clean = '';
  for (let i = 0; i < output.length; i += 1) {
    if (output.charCodeAt(i) === 0x1b && output[i + 1] === '[') {
      let j = i + 2;
      while (j < output.length && !(output.charCodeAt(j) >= 0x40 && output.charCodeAt(j) <= 0x7e)) {
        j += 1;
      }
      i = j;
    } else {
      clean += output[i]!;
    }
  }

  // 1. Node --test (Node 20-24 spec `ℹ` or TAP `#`) — use the LAST matching summary block
  const nodeTestsAll = Array.from(clean.matchAll(/(?:^|\n)\s*[#ℹi]\s*tests\s+(\d+)\b/gi));
  const nodePassAll = Array.from(clean.matchAll(/(?:^|\n)\s*[#ℹi]\s*pass\s+(\d+)\b/gi));
  if (nodeTestsAll.length > 0 && nodePassAll.length > 0) {
    const lastTests = nodeTestsAll.at(-1)!;
    const lastPass = nodePassAll.at(-1)!;
    const tailSlice = clean.slice(lastTests.index ?? 0);
    const total = Number(lastTests[1]);
    const passed = Number(lastPass[1]);
    const nodeFail = tailSlice.match(/(?:^|\n)\s*[#ℹi]\s*fail\s+(\d+)\b/i);
    const nodeSkipped = tailSlice.match(/(?:^|\n)\s*[#ℹi]\s*skipped\s+(\d+)\b/i);
    return {
      total,
      passed,
      ...(nodeFail !== null ? { failed: Number(nodeFail[1]) } : {}),
      ...(nodeSkipped !== null ? { skipped: Number(nodeSkipped[1]) } : {}),
    };
  }

  // 2. Vitest (`Tests  2 passed (2)` / `Tests  2 skipped (2)` / `Tests  2 todo (2)`) and
  //    Jest (`Tests:  2 passed, 2 total` / `Tests:  2 pending, 2 total`)
  const vitestJestAll = Array.from(clean.matchAll(/(?:^|\n)\s*Tests:?\s+([^\n]+)/g));
  for (let i = vitestJestAll.length - 1; i >= 0; i -= 1) {
    const body = vitestJestAll[i]![1]!;
    const passedM = body.match(/\b(\d+)\s+passed\b/i);
    const failedM = body.match(/\b(\d+)\s+failed\b/i);
    const skippedM = body.match(/\b(\d+)\s+skipped\b/i);
    const todoM = body.match(/\b(\d+)\s+todo\b/i);
    const pendingM = body.match(/\b(\d+)\s+pending\b/i);
    const totalParenM = body.match(/\((\d+)\)\s*$/);
    const totalWordM = body.match(/\b(\d+)\s+total\b/i);
    if (
      passedM !== null ||
      failedM !== null ||
      skippedM !== null ||
      todoM !== null ||
      pendingM !== null
    ) {
      const passed = passedM !== null ? Number(passedM[1]) : 0;
      const failed = failedM !== null ? Number(failedM[1]) : 0;
      const skipped = skippedM !== null ? Number(skippedM[1]) : undefined;
      const todoCount = todoM !== null ? Number(todoM[1]) : 0;
      const pendingCount = pendingM !== null ? Number(pendingM[1]) : 0;
      const total =
        totalParenM !== null
          ? Number(totalParenM[1])
          : totalWordM !== null
            ? Number(totalWordM[1])
            : passed + failed + (skipped ?? 0) + todoCount + pendingCount;
      return {
        passed,
        failed,
        ...(skipped !== undefined ? { skipped } : {}),
        total,
      };
    }
  }

  // 3. Cargo test (`test result: ok. 3 passed; 0 failed; 0 ignored;`)
  const cargoAll = Array.from(
    clean.matchAll(
      /test\s+result:\s+\S+\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored;/gi,
    ),
  );
  if (cargoAll.length > 0) {
    const cargoM = cargoAll.at(-1)!;
    const passed = Number(cargoM[1]);
    const failed = Number(cargoM[2]);
    const skipped = Number(cargoM[3]);
    return { passed, failed, skipped, total: passed + failed + skipped };
  }

  // 4. Pytest / generic runner summary (including warnings/deselected/xfailed/xpassed)
  const pytestAll = Array.from(
    clean.matchAll(
      /(?:^|\n)\s*(?:=+\s*)?(\d+\s+(?:passed|failed|skipped|deselected|xfailed|xpassed|warnings?|errors?)(?:,\s*\d+\s+(?:passed|failed|skipped|deselected|xfailed|xpassed|warnings?|errors?))*)(?:\s+in\s+[\d.]+s)?(?:\s*=+)?\s*(?=\n|$)/gi,
    ),
  );
  for (let i = pytestAll.length - 1; i >= 0; i -= 1) {
    const body = pytestAll[i]![1]!;
    const passedM = body.match(/\b(\d+)\s+passed\b/i);
    const failedM = body.match(/\b(\d+)\s+failed\b/i);
    const skippedM = body.match(/\b(\d+)\s+skipped\b/i);
    const deselectedM = body.match(/\b(\d+)\s+deselected\b/i);
    if (passedM === null && failedM === null && skippedM === null && deselectedM === null) {
      continue;
    }
    const passed = passedM !== null ? Number(passedM[1]) : 0;
    const failed = failedM !== null ? Number(failedM[1]) : 0;
    const skipped = skippedM !== null ? Number(skippedM[1]) : undefined;
    const total = passed + failed + (skipped ?? 0);
    return {
      passed,
      failed,
      ...(skipped !== undefined ? { skipped } : {}),
      total,
    };
  }

  // 5. Explicit zero-test discovery banners from Vitest/Jest/Pytest/Mocha
  if (
    /\bno\s+tests?\s+(?:files?\s+)?(?:found|ran|run|executed|discovered)\b|\bcollected\s+0\s+items\b|\b0\s+tests?\s+ran\b/i.test(
      clean,
    )
  ) {
    return { total: 0, passed: 0, failed: 0 };
  }

  return undefined;
}
