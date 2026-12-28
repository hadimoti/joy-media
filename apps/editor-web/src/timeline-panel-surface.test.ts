import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const css = readFileSync(new URL('./app.css', import.meta.url), 'utf8');
const polishCss = readFileSync(new URL('./designer-ui-polish.css', import.meta.url), 'utf8');

it('uses the panel surface behind empty timeline space and transparent default lanes', () => {
  expect(css).toMatch(/\.timeline-panel\s*\{\s*--timeline-lane-bg:\s*var\(--joy-bg-panel\)\s*;/u);
  expect(css).toMatch(/\.timeline-tracks-frame\s*\{[^}]*var\(--timeline-lane-bg\)/u);
  expect(css).toMatch(/\.timeline-lane\s*\{[^}]*background:\s*transparent\s*;/u);
  expect(css).toMatch(
    /\.timeline-track\.is-selected\s+\.timeline-lane\s*\{[^}]*background:\s*transparent\s*;/u,
  );
});

it('fills rounded timeline toolbar button badges with the darker inset gray (#191919)', () => {
  expect(css).toMatch(/--joy-bg-inset:\s*#191919\s*;/u);
  expect(css).toMatch(
    /\.timeline-toolbar \.timeline-toolbar-group:not\(\.timeline-toolbar-zoom\) \.icon-button\s*\{[^}]*background:\s*var\(--joy-bg-inset\)\s*;/u,
  );
  expect(css).toMatch(
    /\.timeline-toolbar\s+\.timeline-toolbar-group:not\(\.timeline-toolbar-zoom\)\s+\.icon-button\[aria-pressed='true'\]:not\(:disabled\)\s*\{[^}]*background:\s*var\(--joy-bg-inset\)\s*;/u,
  );
  expect(css).toMatch(
    /\.timeline-toolbar\s+\.timeline-toolbar-group:not\(\.timeline-toolbar-zoom\)\s+\.icon-button\[aria-expanded='true'\]\s*\{[^}]*background:\s*var\(--joy-bg-inset\)\s*;/u,
  );
  expect(css).toMatch(
    /\.timeline-toolbar \.timeline-toolbar-group:not\(\.timeline-toolbar-zoom\) \.icon-button:disabled\s*\{[^}]*background:\s*var\(--joy-bg-inset\)\s*;[^}]*color:\s*var\(--joy-text-disabled\)\s*;[^}]*opacity:\s*1\s*;/u,
  );
  expect(css).toMatch(
    /\.timeline-data-lanes-toggle\s*\{[^}]*background:\s*var\(--joy-bg-inset\)\s*;/u,
  );
  expect(css).toMatch(
    /\.timeline-data-lanes-toggle\[aria-expanded='true'\]\s*\{[^}]*background:\s*var\(--joy-bg-inset\)\s*;/u,
  );
});

it('renders crisp lighter vertical divider lines on the timeline toolbar', () => {
  expect(css).toMatch(/--joy-border-strong:\s*rgba\(255,\s*255,\s*255,\s*0\.2\)\s*;/u);
  expect(css).toMatch(
    /\.timeline-toolbar-sep\s*\{[^}]*background:\s*var\(--joy-border-strong\)\s*;[^}]*opacity:\s*1\s*;/u,
  );
  expect(polishCss).toMatch(
    /\.timeline-toolbar-sep\s*\{[^}]*background:\s*var\(--joy-border-strong\)\s*;[^}]*opacity:\s*1\s*;/u,
  );
});
