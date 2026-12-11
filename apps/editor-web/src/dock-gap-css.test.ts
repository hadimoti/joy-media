import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('./app.css', import.meta.url), 'utf8');

describe('Dockview workspace separator surface', () => {
  it('uses the same background as the workspace, without changing its resize gutter', () => {
    const workspace = css.match(/#root \.workspace\s*\{([^}]+)\}/)?.[1];
    expect(workspace).toBeDefined();
    expect(workspace).toContain('--dv-separator-border: var(--joy-bg-app);');
    expect(workspace).toContain('background: var(--joy-bg-app);');
    expect(css).toContain('--space-1: 4px;');
    expect(css).toContain('--joy-shell-gap: var(--space-1);');
    expect(css).toContain('border: var(--joy-shell-gap) solid var(--joy-bg-app);');
  });
});
