import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const css = readFileSync(new URL('./app.css', import.meta.url), 'utf8');

it('uses the panel surface behind empty timeline space and transparent default lanes', () => {
  expect(css).toMatch(/\.timeline-panel\s*\{\s*--timeline-lane-bg:\s*var\(--joy-bg-panel\)\s*;/u);
  expect(css).toMatch(/\.timeline-tracks-frame\s*\{[^}]*var\(--timeline-lane-bg\)/u);
  expect(css).toMatch(/\.timeline-lane\s*\{[^}]*background:\s*transparent\s*;/u);
  expect(css).toMatch(
    /\.timeline-track\.is-selected\s+\.timeline-lane\s*\{[^}]*background:\s*transparent\s*;/u,
  );
});
