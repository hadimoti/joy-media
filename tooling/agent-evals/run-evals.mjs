#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EVAL_CASES } from './fixtures.mjs';
import { sha256Hex } from './validators.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(HERE, '../..');

function tryGit(repoRoot, args) {
  try {
    return execFileSync('git', ['-C', repoRoot, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
  } catch {
    return null;
  }
}

export function evaluateCase(evalCase, repoRoot) {
  const negativeResults = [];
  for (const fixture of evalCase.negativeFixtures) {
    const res = fixture.run();
    const matchedRule = res.violations.some((v) => v.ruleId === fixture.expectedRuleId);
    const hasAssertions = res.assertions > 0;
    const caught = !res.ok && matchedRule && hasAssertions;
    negativeResults.push({
      name: fixture.name,
      expectedRuleId: fixture.expectedRuleId,
      caught,
      assertions: res.assertions,
      observedRuleIds: res.violations.map((v) => v.ruleId),
      reason: caught
        ? 'detected-expected-failure'
        : !hasAssertions
          ? 'ANTI_FALSE_SUCCESS_ZERO_ASSERTIONS'
          : 'ANTI_FALSE_SUCCESS_NEGATIVE_NOT_CAUGHT',
    });
  }

  const positiveResults = [];
  for (const fixture of evalCase.positiveFixtures) {
    const res = fixture.run();
    const hasAssertions = res.assertions > 0;
    const passed = res.ok && hasAssertions;
    positiveResults.push({
      name: fixture.name,
      passed,
      assertions: res.assertions,
      violations: res.violations,
      reason: passed
        ? 'passed'
        : !hasAssertions
          ? 'ANTI_FALSE_SUCCESS_ZERO_ASSERTIONS'
          : 'positive-fixture-failed',
    });
  }

  const repoRes = evalCase.runRepoCheck(repoRoot);
  const repoViolations = [...repoRes.violations];
  if (repoRes.assertions <= 0) {
    repoViolations.push({
      ruleId: 'ANTI_FALSE_SUCCESS_ZERO_ASSERTIONS',
      location: evalCase.id,
      message: 'Repo check executed zero assertions.',
    });
  }
  const repoPassed = repoViolations.length === 0 && repoRes.assertions > 0;

  const allNegativesCaught =
    negativeResults.length > 0 && negativeResults.every((item) => item.caught);
  const allPositivesPassed =
    positiveResults.length > 0 && positiveResults.every((item) => item.passed);

  const status = allNegativesCaught && allPositivesPassed && repoPassed ? 'pass' : 'fail';

  const totalAssertions =
    repoRes.assertions +
    negativeResults.reduce((s, x) => s + x.assertions, 0) +
    positiveResults.reduce((s, x) => s + x.assertions, 0);

  return {
    id: evalCase.id,
    title: evalCase.title,
    status,
    historyEvidence: evalCase.historyEvidence,
    assertions: totalAssertions,
    fixtures: {
      negativeTotal: negativeResults.length,
      negativeCaught: negativeResults.filter((x) => x.caught).length,
      positiveTotal: positiveResults.length,
      positivePassed: positiveResults.filter((x) => x.passed).length,
      negativeResults,
      positiveResults,
    },
    repo: {
      passed: repoPassed,
      assertions: repoRes.assertions,
      violations: repoViolations,
      advisories: repoRes.advisories ?? [],
    },
  };
}

export function evaluateRepository({
  repoRoot = DEFAULT_REPO_ROOT,
  caseId = null,
  cases = EVAL_CASES,
} = {}) {
  const absRoot = resolve(repoRoot);
  const selected = caseId ? cases.filter((c) => c.id === caseId) : cases;
  if (selected.length === 0) {
    throw new Error(`No eval case matched "${caseId}".`);
  }

  const startedAt = new Date().toISOString();
  const results = selected.map((evalCase) => evaluateCase(evalCase, absRoot));

  const denominators = {
    pass: results.filter((r) => r.status === 'pass').length,
    fail: results.filter((r) => r.status === 'fail').length,
    blocked: 0,
    inconclusive: 0,
    skipped: 0,
    total: results.length,
  };

  const fixtureSummary = {
    negativeTotal: results.reduce((s, r) => s + r.fixtures.negativeTotal, 0),
    negativeCaught: results.reduce((s, r) => s + r.fixtures.negativeCaught, 0),
    positiveTotal: results.reduce((s, r) => s + r.fixtures.positiveTotal, 0),
    positivePassed: results.reduce((s, r) => s + r.fixtures.positivePassed, 0),
  };

  const repoSummary = {
    casesPassed: results.filter((r) => r.repo.passed).length,
    casesTotal: results.length,
    totalViolations: results.reduce((s, r) => s + r.repo.violations.length, 0),
    totalAssertions: results.reduce((s, r) => s + r.assertions, 0),
    advisories: results.flatMap((r) => r.repo.advisories),
  };

  const passRatePct =
    denominators.total === 0
      ? 0
      : Number(((denominators.pass / denominators.total) * 100).toFixed(1));

  const ok =
    denominators.fail === 0 &&
    denominators.blocked === 0 &&
    denominators.inconclusive === 0 &&
    denominators.skipped === 0 &&
    denominators.pass === denominators.total &&
    fixtureSummary.negativeCaught === fixtureSummary.negativeTotal &&
    fixtureSummary.positivePassed === fixtureSummary.positiveTotal;

  return {
    schemaVersion: 1,
    harness: 'joy-media-agent-evals',
    offline: true,
    requiresClaudeCode: false,
    startedAt,
    repoRoot: absRoot,
    git: {
      branch: tryGit(absRoot, ['branch', '--show-current']),
      commit: tryGit(absRoot, ['rev-parse', 'HEAD']),
      tree: tryGit(absRoot, ['rev-parse', 'HEAD^{tree}']),
    },
    ok,
    passRatePct,
    denominators,
    fixtureSummary,
    repoSummary,
    cases: results,
  };
}

export function formatMarkdownReport(summary) {
  const lines = [
    '# JOY Media Agent Eval Report',
    '',
    `- **Repo Root:** \`${summary.repoRoot}\``,
    `- **Git Commit / Tree:** \`${summary.git.commit ?? 'snapshot'}\` / \`${summary.git.tree ?? 'snapshot'}\``,
    `- **Verdict:** **${summary.ok ? 'PASS' : 'FAIL'}** (${summary.denominators.pass}/${summary.denominators.total} cases = ${summary.passRatePct}%)`,
    `- **Denominators:** pass=${summary.denominators.pass}, fail=${summary.denominators.fail}, blocked=${summary.denominators.blocked}, inconclusive=${summary.denominators.inconclusive}, skipped=${summary.denominators.skipped}`,
    `- **Paired Fixtures:** negative caught ${summary.fixtureSummary.negativeCaught}/${summary.fixtureSummary.negativeTotal}, positive passed ${summary.fixtureSummary.positivePassed}/${summary.fixtureSummary.positiveTotal}`,
    `- **Total Assertions:** ${summary.repoSummary.totalAssertions}`,
    '',
    '| Case ID | Status | Neg Caught | Pos Pass | Repo Check | Assertions |',
    '|---|---|---:|---:|---|---:|',
  ];

  for (const item of summary.cases) {
    lines.push(
      `| \`${item.id}\` | ${item.status.toUpperCase()} | ${item.fixtures.negativeCaught}/${item.fixtures.negativeTotal} | ${item.fixtures.positivePassed}/${item.fixtures.positiveTotal} | ${item.repo.passed ? 'PASS' : `FAIL (${item.repo.violations.length})`} | ${item.assertions} |`,
    );
  }

  const failingCases = summary.cases.filter((c) => c.status !== 'pass');
  if (failingCases.length > 0) {
    lines.push('', '## Failures');
    for (const c of failingCases) {
      for (const v of c.repo.violations) {
        lines.push(`- \`${c.id}\` [\`${v.ruleId}\`] (${v.location}): ${v.message}`);
      }
      for (const neg of c.fixtures.negativeResults.filter((n) => !n.caught)) {
        lines.push(
          `- \`${c.id}\` negative fixture \`${neg.name}\` missed expected rule \`${neg.expectedRuleId}\` (${neg.reason})`,
        );
      }
      for (const pos of c.fixtures.positiveResults.filter((p) => !p.passed)) {
        lines.push(`- \`${c.id}\` positive fixture \`${pos.name}\` failed (${pos.reason})`);
      }
    }
  }

  if (summary.repoSummary.advisories.length > 0) {
    lines.push('', '## Informational Runtime Backlog Advisories (Non-Blocking)');
    for (const adv of summary.repoSummary.advisories) {
      lines.push(`- ${adv}`);
    }
  }

  lines.push('');
  return lines.join('\n');
}

export function writeEvidenceBundle(evidenceDir, summary) {
  const absDir = resolve(evidenceDir);
  mkdirSync(absDir, { recursive: true });

  const runJson = JSON.stringify(
    {
      schemaVersion: summary.schemaVersion,
      harness: summary.harness,
      offline: summary.offline,
      requiresClaudeCode: summary.requiresClaudeCode,
      startedAt: summary.startedAt,
      repoRoot: summary.repoRoot,
      git: summary.git,
      ok: summary.ok,
      passRatePct: summary.passRatePct,
      denominators: summary.denominators,
      fixtureSummary: summary.fixtureSummary,
      repoSummary: summary.repoSummary,
    },
    null,
    2,
  );
  const checksJson = JSON.stringify(summary.cases, null, 2);
  const reportMd = formatMarkdownReport(summary);

  const files = {
    'run.json': `${runJson}\n`,
    'checks.json': `${checksJson}\n`,
    'report.md': reportMd,
  };

  const manifestLines = [];
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(absDir, name), content, 'utf8');
    manifestLines.push(`${sha256Hex(Buffer.from(content, 'utf8'))}  ${name}`);
  }
  const manifestContent = `${manifestLines.join('\n')}\n`;
  writeFileSync(join(absDir, 'manifest.sha256'), manifestContent, 'utf8');

  return {
    dir: absDir,
    files: [...Object.keys(files), 'manifest.sha256'],
    manifestDigest: sha256Hex(Buffer.from(manifestContent, 'utf8')),
  };
}

export function verifyEvidenceBundle(evidenceDir) {
  const absDir = resolve(evidenceDir);
  const manifestPath = join(absDir, 'manifest.sha256');
  if (!existsSync(manifestPath)) {
    return { ok: false, checked: 0, errors: ['manifest.sha256 missing'] };
  }

  const lines = readFileSync(manifestPath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const errors = [];
  let checked = 0;

  for (const line of lines) {
    const match = /^([0-9a-f]{64})\s{2}(.+)$/.exec(line);
    if (!match) {
      errors.push(`malformed manifest line: ${line}`);
      continue;
    }
    const [, expectedDigest, relName] = match;
    const targetPath = join(absDir, relName);
    if (!existsSync(targetPath)) {
      errors.push(`missing artifact: ${relName}`);
      continue;
    }
    const actualDigest = sha256Hex(readFileSync(targetPath));
    checked += 1;
    if (actualDigest !== expectedDigest) {
      errors.push(
        `digest mismatch for ${relName}: expected ${expectedDigest}, got ${actualDigest}`,
      );
    }
  }

  return { ok: errors.length === 0 && checked >= 3, checked, errors };
}

function parseArgs(argv) {
  const opts = {
    repoRoot: DEFAULT_REPO_ROOT,
    evidenceDir: null,
    caseId: null,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--repo-root' && argv[i + 1]) {
      opts.repoRoot = argv[i + 1];
      i += 1;
    } else if (arg === '--evidence-dir' && argv[i + 1]) {
      opts.evidenceDir = argv[i + 1];
      i += 1;
    } else if (arg === '--case' && argv[i + 1]) {
      opts.caseId = argv[i + 1];
      i += 1;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node tooling/agent-evals/run-evals.mjs [--repo-root <dir>] [--evidence-dir <dir>] [--case <id>] [--json]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  const opts = parseArgs(process.argv.slice(2));
  const summary = evaluateRepository({
    repoRoot: opts.repoRoot,
    caseId: opts.caseId,
  });

  if (opts.evidenceDir) {
    const bundle = writeEvidenceBundle(opts.evidenceDir, summary);
    summary.evidence = bundle;
  }

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(formatMarkdownReport(summary));
  }

  process.exit(summary.ok ? 0 : 1);
}
