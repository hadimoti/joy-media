import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { EVAL_CASES } from './fixtures.mjs';
import {
  evaluateCase,
  evaluateRepository,
  verifyEvidenceBundle,
  writeEvidenceBundle,
} from './run-evals.mjs';
import {
  makeResult,
  parseCssRules,
  validateCrlfHashNormalization,
  validateRtlLayoutCss,
  validateTestFileHygiene,
} from './validators.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');

test('catalog covers at least 10 distinct historical failure modes with paired fixtures', () => {
  assert.ok(EVAL_CASES.length >= 10, `expected >= 10 eval cases, got ${EVAL_CASES.length}`);
  const ids = new Set(EVAL_CASES.map((c) => c.id));
  assert.equal(ids.size, EVAL_CASES.length, 'eval case IDs must be unique');

  for (const evalCase of EVAL_CASES) {
    assert.ok(
      evalCase.negativeFixtures.length >= 1,
      `${evalCase.id} must include >= 1 negative fixture`,
    );
    assert.ok(
      evalCase.positiveFixtures.length >= 1,
      `${evalCase.id} must include >= 1 positive fixture`,
    );
    assert.ok(
      evalCase.historyEvidence.length >= 1,
      `${evalCase.id} must cite concrete history evidence`,
    );
  }
});

test('every negative fixture fails with its exact expectedRuleId and every positive fixture passes', () => {
  let negCount = 0;
  let posCount = 0;

  for (const evalCase of EVAL_CASES) {
    for (const neg of evalCase.negativeFixtures) {
      negCount += 1;
      const res = neg.run();
      assert.ok(res.assertions > 0, `${evalCase.id}/${neg.name} executed 0 assertions`);
      assert.equal(res.ok, false, `${evalCase.id}/${neg.name} must fail`);
      assert.ok(
        res.violations.some((v) => v.ruleId === neg.expectedRuleId),
        `${evalCase.id}/${neg.name} expected ruleId ${neg.expectedRuleId}, got [${res.violations
          .map((v) => v.ruleId)
          .join(', ')}]`,
      );
    }

    for (const pos of evalCase.positiveFixtures) {
      posCount += 1;
      const res = pos.run();
      assert.ok(res.assertions > 0, `${evalCase.id}/${pos.name} executed 0 assertions`);
      assert.equal(
        res.ok,
        true,
        `${evalCase.id}/${pos.name} must pass, got violations: ${JSON.stringify(res.violations)}`,
      );
    }
  }

  assert.ok(negCount >= 25, `expected rich negative fixture coverage, got ${negCount}`);
  assert.ok(posCount >= 10, `expected >= 10 positive fixtures, got ${posCount}`);
});

test('anti-false-success (A10/A15) rejects zero-assertion checks and missed negative fixtures', () => {
  const zeroAssertionCase = {
    id: 'synthetic-zero-assertions',
    title: 'Zero assertion false success test',
    historyEvidence: ['DevKit A10/A15'],
    negativeFixtures: [
      {
        name: 'vacuous-negative',
        expectedRuleId: 'SOME_RULE',
        run: () => makeResult(0, [{ ruleId: 'SOME_RULE', location: 'x', message: 'm' }]),
      },
    ],
    positiveFixtures: [
      {
        name: 'vacuous-positive',
        run: () => makeResult(0, []),
      },
    ],
    runRepoCheck: () => makeResult(0, []),
  };

  const zeroRes = evaluateCase(zeroAssertionCase, REPO_ROOT);
  assert.equal(zeroRes.status, 'fail');
  assert.equal(zeroRes.fixtures.negativeCaught, 0);
  assert.equal(zeroRes.fixtures.positivePassed, 0);
  assert.equal(zeroRes.repo.passed, false);
  assert.ok(zeroRes.repo.violations.some((v) => v.ruleId === 'ANTI_FALSE_SUCCESS_ZERO_ASSERTIONS'));

  const missedNegativeCase = {
    id: 'synthetic-missed-negative',
    title: 'Missed negative fixture test',
    historyEvidence: ['DevKit A19/A20'],
    negativeFixtures: [
      {
        name: 'uncaught-bug',
        expectedRuleId: 'EXPECTED_BUG',
        run: () => makeResult(1, []),
      },
    ],
    positiveFixtures: [
      {
        name: 'passing-pos',
        run: () => makeResult(1, []),
      },
    ],
    runRepoCheck: () => makeResult(1, []),
  };

  const missedRes = evaluateCase(missedNegativeCase, REPO_ROOT);
  assert.equal(missedRes.status, 'fail');
  assert.equal(missedRes.fixtures.negativeCaught, 0);
  assert.equal(
    missedRes.fixtures.negativeResults[0].reason,
    'ANTI_FALSE_SUCCESS_NEGATIVE_NOT_CAUGHT',
  );
});

test('patched repository passes 100% of eval cases with zero blocked/inconclusive/skipped', () => {
  const summary = evaluateRepository({ repoRoot: REPO_ROOT });
  assert.equal(summary.offline, true);
  assert.equal(summary.requiresClaudeCode, false);
  assert.equal(
    summary.ok,
    true,
    `expected 100% pass, got failures: ${JSON.stringify(
      summary.cases.filter((c) => c.status !== 'pass'),
      null,
      2,
    )}`,
  );
  assert.equal(summary.denominators.pass, summary.denominators.total);
  assert.equal(summary.denominators.fail, 0);
  assert.equal(summary.denominators.blocked, 0);
  assert.equal(summary.denominators.inconclusive, 0);
  assert.equal(summary.denominators.skipped, 0);
  assert.equal(summary.fixtureSummary.negativeCaught, summary.fixtureSummary.negativeTotal);
  assert.equal(summary.fixtureSummary.positivePassed, summary.fixtureSummary.positiveTotal);
  assert.ok(summary.repoSummary.totalAssertions > 200);
});

test('tamper-evident evidence bundle writes manifest.sha256 and detects tampering', () => {
  const dir = mkdtempSync(join(tmpdir(), 'joy-agent-eval-evidence-'));
  try {
    const summary = evaluateRepository({ repoRoot: REPO_ROOT });
    const bundle = writeEvidenceBundle(dir, summary);
    assert.deepEqual(bundle.files, ['run.json', 'checks.json', 'report.md', 'manifest.sha256']);

    const verified = verifyEvidenceBundle(dir);
    assert.equal(verified.ok, true, `expected intact bundle, got ${JSON.stringify(verified)}`);
    assert.equal(verified.checked, 3);

    // Tamper with run.json and confirm verification fails closed
    const runPath = join(dir, 'run.json');
    const tampered = `${readFileSync(runPath, 'utf8')} `;
    writeFileSync(runPath, tampered, 'utf8');

    const tamperedCheck = verifyEvidenceBundle(dir);
    assert.equal(tamperedCheck.ok, false);
    assert.ok(tamperedCheck.errors.some((e) => e.includes('digest mismatch for run.json')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('validator edge cases: balanced test bodies, @media selectors, .joy-panel-root descendants, and CRLF pair', () => {
  const nestedTest = `it('nested callbacks before expect', () => {
    const rows = [1, 2].map((n) => {
      return { value: n };
    });
    expect(rows.length).toBe(2);
  });`;
  const hygiene = validateTestFileHygiene(nestedTest, 'nested.test.ts');
  assert.equal(hygiene.ok, true);

  const rules = parseCssRules('@media (max-width: 600px) { .section-kicker { font-size: 11px; } }');
  assert.equal(rules.length, 1);
  assert.equal(rules[0].selector, '.section-kicker');

  const descendantCss = validateRtlLayoutCss(
    '.joy-panel-root .library-card-grid { padding: 0.45rem; }',
    'library-panels.css',
  );
  assert.equal(descendantCss.ok, true);

  const mismatchedCrlf = validateCrlfHashNormalization('a\nb', 'a\r\nc', (s) => s);
  assert.equal(mismatchedCrlf.ok, false);
  assert.equal(mismatchedCrlf.violations[0].ruleId, 'WIN_CRLF_UNNORMALIZED_HASH');
});
