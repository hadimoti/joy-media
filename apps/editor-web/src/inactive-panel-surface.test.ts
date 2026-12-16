import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
const css = readFileSync(new URL('./app.css', import.meta.url), 'utf8');
it('keeps inactive panels and disabled property rows opaque so nested inputs stay #000000', () => {
  const body = /\.joy-panel-body\.is-inactive\s*\{([^}]*)\}/u.exec(css)?.[1];
  expect(body).toBeDefined();
  expect(body).toMatch(/opacity:\s*1\s*;/u);
  expect(body).toMatch(/pointer-events:\s*none\s*;/u);
  expect(body).toMatch(/color:\s*var\(--joy-text-disabled\)/u);
  const disabledRow = /\.property-row\.is-disabled\s*\{([^}]*)\}/u.exec(css)?.[1];
  expect(disabledRow).toBeDefined();
  expect(disabledRow).toMatch(/opacity:\s*1\s*;/u);
  expect(disabledRow).toMatch(/color:\s*var\(--joy-text-disabled\)/u);
  expect(css).toMatch(/--joy-bg-input:\s*#000000\s*;/u);
});
