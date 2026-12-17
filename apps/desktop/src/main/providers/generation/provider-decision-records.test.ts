import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '../../../../../..');
const GENERATION_DIR = resolve(REPO_ROOT, 'apps/desktop/src/main/providers/generation');

function sha256Of(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

describe('PA-FR-04 & PA-FK-04: Runway and Kling signed HOLD decision records', () => {
  it('verifies PA-FR-04 Runway decision record satisfies C01-C04 with exact audit snapshot hash and disabled connector', () => {
    const decisionPath = resolve(REPO_ROOT, 'docs/providers/runway-decision-record.md');
    const auditPath = resolve(REPO_ROOT, 'docs/providers/runway-eligibility-audit.md');
    expect(existsSync(decisionPath)).toBe(true);
    expect(existsSync(auditPath)).toBe(true);

    const content = readFileSync(decisionPath, 'utf8');
    const expectedAuditSha = sha256Of(auditPath);

    // PA-FR-04-C01: approver, exact product SHA, documentation snapshot, proof IDs, model/access limits, revalidation trigger
    expect(content).toContain('**Decision:** `HOLD`');
    expect(content).toContain('**Connector Status:** `DISABLED`');
    expect(content).toContain('**Decision Date:** `2026-12-17`');
    expect(content).toMatch(/Approver \/ Recording Authority:/u);
    expect(content).toContain('0af4b1cbf85abe24d897b7888671fd6d338808fc');
    expect(content).toContain('docs/providers/runway-eligibility-audit.md');
    expect(content).toContain(expectedAuditSha);
    expect(content).toContain('`PA-FR-01`');
    expect(content).toContain('`PA-FR-02`');
    expect(content).toContain('`PA-FR-03`');
    expect(content).toMatch(/Model, Account & Access Limits/u);
    expect(content).toMatch(/Revalidation Triggers/u);

    // PA-FR-04-C02: GO requires all feasibility checks; unresolved remains HOLD; prohibited is NO-GO
    expect(content).toMatch(/`GO` requires ALL three feasibility checks/u);
    expect(content).toMatch(/Unresolved evidence remains \*\*`HOLD`\*\*/u);
    expect(content).toMatch(/prohibited use is marked \*\*`NO-GO`\*\*/u);
    expect(content).toContain('NOT RUN (`HOLD`)');

    // PA-FR-04-C03: connector disabled until GO and independent decision from Kling
    expect(content).toMatch(/Strictly independent of Kling \(`PA-FK-04`\)/u);
    const generationFiles = readdirSync(GENERATION_DIR);
    expect(generationFiles.some((name) => /^runway/iu.test(name))).toBe(false);

    // PA-FR-04-C04: closes documentation task PA-FR-04 ONLY; does not close feasibility gate, enable adapter, or remove weight
    expect(content).toMatch(/closes documentation task `PA-FR-04` \*\*only\*\*/iu);
    expect(content).toMatch(/does \*\*NOT\*\* close the Runway feasibility gate/iu);
    expect(content).toMatch(/does \*\*NOT\*\* enable any Runway connector or adapter/iu);
    expect(content).toMatch(/does \*\*NOT\*\* remove any remaining Runway feasibility or implementation weight/iu);
  });

  it('verifies PA-FK-04 Kling decision record satisfies C01-C04 with exact audit snapshot hash and disabled connector', () => {
    const decisionPath = resolve(REPO_ROOT, 'docs/providers/kling-decision-record.md');
    const auditPath = resolve(REPO_ROOT, 'docs/providers/kling-eligibility-audit.md');
    expect(existsSync(decisionPath)).toBe(true);
    expect(existsSync(auditPath)).toBe(true);

    const content = readFileSync(decisionPath, 'utf8');
    const expectedAuditSha = sha256Of(auditPath);

    // PA-FK-04-C01: approver, exact product SHA, documentation snapshot, proof IDs, model/access limits, revalidation trigger
    expect(content).toContain('**Decision:** `HOLD`');
    expect(content).toContain('**Connector Status:** `DISABLED`');
    expect(content).toContain('**Decision Date:** `2026-12-17`');
    expect(content).toMatch(/Approver \/ Recording Authority:/u);
    expect(content).toContain('0af4b1cbf85abe24d897b7888671fd6d338808fc');
    expect(content).toContain('docs/providers/kling-eligibility-audit.md');
    expect(content).toContain(expectedAuditSha);
    expect(content).toContain('`PA-FK-01`');
    expect(content).toContain('`PA-FK-02`');
    expect(content).toContain('`PA-FK-03`');
    expect(content).toMatch(/Model, Account & Access Limits/u);
    expect(content).toMatch(/Revalidation Triggers/u);
    expect(content).toContain('§9.3');

    // PA-FK-04-C02: GO requires all feasibility checks; unresolved remains HOLD; prohibited is NO-GO
    expect(content).toMatch(/`GO` requires ALL three feasibility checks/u);
    expect(content).toMatch(/Unresolved evidence remains \*\*`HOLD`\*\*/u);
    expect(content).toMatch(/prohibited use is marked \*\*`NO-GO`\*\*/u);
    expect(content).toContain('NOT RUN (`HOLD`)');

    // PA-FK-04-C03: connector disabled until GO and independent decision from Runway
    expect(content).toMatch(/Strictly independent of Runway \(`PA-FR-04`\)/u);
    const generationFiles = readdirSync(GENERATION_DIR);
    expect(generationFiles.some((name) => /^kling/iu.test(name))).toBe(false);

    // PA-FK-04-C04: closes documentation task PA-FK-04 ONLY; does not close feasibility gate, enable adapter, or remove weight
    expect(content).toMatch(/closes documentation task `PA-FK-04` \*\*only\*\*/iu);
    expect(content).toMatch(/does \*\*NOT\*\* close the Kling feasibility gate/iu);
    expect(content).toMatch(/does \*\*NOT\*\* enable any Kling connector or adapter/iu);
    expect(content).toMatch(/does \*\*NOT\*\* remove any remaining Kling feasibility or implementation weight/iu);
  });
});
