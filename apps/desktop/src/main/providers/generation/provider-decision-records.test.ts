import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '../../../../../..');
const GENERATION_DIR = resolve(REPO_ROOT, 'apps/desktop/src/main/providers/generation');

function sha256Of(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

describe('PA-FR-04 & PA-FK-04: Runway and Kling signed GO decision records', () => {
  it('verifies PA-FR-04 Runway GO decision record binds exact audit SHA, live PA-FR-02/03 receipts, and enabled adapter', () => {
    const decisionPath = resolve(REPO_ROOT, 'docs/providers/runway-decision-record.md');
    const auditPath = resolve(REPO_ROOT, 'docs/providers/runway-eligibility-audit.md');
    expect(existsSync(decisionPath)).toBe(true);
    expect(existsSync(auditPath)).toBe(true);

    const content = readFileSync(decisionPath, 'utf8');
    const expectedAuditSha = sha256Of(auditPath);

    expect(content).toContain('**Decision:** `GO`');
    expect(content).toContain('**Connector Status:** `ENABLED`');
    expect(content).toContain('**Decision Date:** `2026-12-17`');
    expect(content).toMatch(/Approver \/ Recording Authority:/u);
    expect(content).toContain('docs/providers/runway-eligibility-audit.md');
    expect(content).toContain(expectedAuditSha);
    expect(content).toContain('`PA-FR-01`');
    expect(content).toContain('`PA-FR-02`');
    expect(content).toContain('`PA-FR-03`');
    expect(content).toContain('b9130e47-f3ca-4c52-898b-bcccefd6bb4e');
    expect(content).toContain('407bb76f4e85ab1d240eddae71e7d308bc5bcf8c29913854ad59614b1612b373');
    expect(content).toMatch(/Strictly independent of Kling \(`PA-FK-04`\)/u);
    expect(content).toMatch(/Model, Account & Access Limits/u);
    expect(content).toMatch(/Revalidation Triggers/u);

    const generationFiles = readdirSync(GENERATION_DIR);
    expect(generationFiles).toContain('runway-adapter.ts');
  });

  it('verifies PA-FK-04 Kling GO decision record binds exact audit SHA, live PA-FK-02/03 receipts, and enabled adapter', () => {
    const decisionPath = resolve(REPO_ROOT, 'docs/providers/kling-decision-record.md');
    const auditPath = resolve(REPO_ROOT, 'docs/providers/kling-eligibility-audit.md');
    expect(existsSync(decisionPath)).toBe(true);
    expect(existsSync(auditPath)).toBe(true);

    const content = readFileSync(decisionPath, 'utf8');
    const expectedAuditSha = sha256Of(auditPath);

    expect(content).toContain('**Decision:** `GO`');
    expect(content).toContain('**Connector Status:** `ENABLED`');
    expect(content).toContain('**Decision Date:** `2026-12-17`');
    expect(content).toMatch(/Approver \/ Recording Authority:/u);
    expect(content).toContain('docs/providers/kling-eligibility-audit.md');
    expect(content).toContain(expectedAuditSha);
    expect(content).toContain('`PA-FK-01`');
    expect(content).toContain('`PA-FK-02`');
    expect(content).toContain('`PA-FK-03`');
    expect(content).toContain('§9.3');
    expect(content).toContain('5728653117452b47923bea0811958faca2e00fa649e9af94b65736842443d5a6');
    expect(content).toMatch(/Strictly independent of Runway \(`PA-FR-04`\)/u);
    expect(content).toMatch(/Model, Account & Access Limits/u);
    expect(content).toMatch(/Revalidation Triggers/u);

    const generationFiles = readdirSync(GENERATION_DIR);
    expect(generationFiles).toContain('kling-adapter.ts');
  });
});
