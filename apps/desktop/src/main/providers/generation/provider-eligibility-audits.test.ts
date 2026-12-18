import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '../../../../../..');

describe('PA-FR-01 & PA-FK-01: Runway and Kling eligibility audit artifact verification', () => {
  it('verifies PA-FR-01 Runway audit keeps HOLD, cites official dated URLs, and forbids prohibited substitutes', () => {
    const filePath = resolve(REPO_ROOT, 'docs/providers/runway-eligibility-audit.md');
    expect(existsSync(filePath)).toBe(true);
    const content = readFileSync(filePath, 'utf8');

    expect(content).toContain('**Decision:** `HOLD`');
    expect(content).toContain('https://runway.com/mcp');
    expect(content).toContain('https://mcp.runwayml.com/mcp');
    expect(content).toContain('https://runway.com/terms-of-use');
    expect(content).toMatch(
      /neither protocol reachability nor authenticated desktop compatibility/iu,
    );
    expect(content).toMatch(/session cookies/iu);
    expect(content).toMatch(/CLI credential files/iu);
    expect(content).toMatch(/shared\/embedded client secrets/iu);
    expect(content).toMatch(/managed\/subsidized credit/iu);
    expect(content).toMatch(/branding/iu);
    expect(content).toMatch(/privacy/iu);
    expect(content).toMatch(/retention/iu);
    expect(content).toMatch(/upload/iu);
    expect(content).toMatch(/rate limits/iu);
    expect(content).toMatch(/Personal/u);
  });

  it('verifies PA-FK-01 Kling audit keeps HOLD, cites official dated URLs, and forbids prohibited substitutes', () => {
    const filePath = resolve(REPO_ROOT, 'docs/providers/kling-eligibility-audit.md');
    expect(existsSync(filePath)).toBe(true);
    const content = readFileSync(filePath, 'utf8');

    expect(content).toContain('**Decision:** `HOLD`');
    expect(content).toContain('https://kling.ai/app/mcp/guide');
    expect(content).toContain('https://kling.ai/mcp');
    expect(content).toContain('https://kling.ai/docs/user-policy/');
    expect(content).toContain('https://kling.ai/docs/payment-policy');
    expect(content).toMatch(
      /neither protocol reachability nor authenticated desktop compatibility/iu,
    );
    expect(content).toMatch(/paid credits/iu);
    expect(content).toMatch(/session cookies/iu);
    expect(content).toMatch(/CLI credential files/iu);
    expect(content).toMatch(/shared\/embedded client secrets/iu);
    expect(content).toMatch(/managed\/subsidized credit/iu);
    expect(content).toMatch(/logout/iu);
    expect(content).toMatch(/branding/iu);
    expect(content).toMatch(/privacy/iu);
    expect(content).toMatch(/retention/iu);
    expect(content).toMatch(/upload/iu);
    expect(content).toMatch(/rate limits/iu);
  });
});
