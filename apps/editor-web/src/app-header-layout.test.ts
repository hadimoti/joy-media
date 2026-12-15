import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const appCss = readFileSync(new URL('./app.css', import.meta.url), 'utf8');
const appSource = readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');

function compactHeaderCss(): string {
  const start = appCss.indexOf('@media (max-width: 45rem)');
  const end = appCss.indexOf('@media (max-width: 22rem)', start);
  if (start < 0 || end < 0) throw new Error('compact header media queries are missing');
  return appCss.slice(start, end);
}

describe('compact application header layout contract', () => {
  it('excludes both studio overlays from the underlying draggable titlebar', () => {
    expect(appCss).toMatch(/\.motion-studio-overlay\s*\{[^}]*-webkit-app-region:\s*no-drag;/);
    expect(appCss).toMatch(/\.effect-studio-overlay\s*\{[^}]*-webkit-app-region:\s*no-drag;/);
  });

  it('reflows supported narrow desktop widths without clipping delivery popovers', () => {
    const start = appCss.indexOf('@media (min-width: 45.001rem) and (max-width: 80rem)');
    const nativeStart = appCss.indexOf(
      '@media (min-width: 45.001rem) and (max-width: 96rem)',
      start,
    );
    const end = appCss.indexOf('@media (max-width: 45rem)', nativeStart);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(nativeStart).toBeGreaterThan(start);
    expect(end).toBeGreaterThan(nativeStart);
    const css = appCss.slice(start, nativeStart);
    const native = appCss.slice(nativeStart, end);
    expect(css).toMatch(/\.app-header\s*\{[\s\S]*height:\s*auto;[\s\S]*flex-wrap:\s*wrap;/);
    expect(css).not.toMatch(/overflow:\s*hidden/);
    expect(css).toMatch(/\[aria-label='Brand'\]\s*\{[\s\S]*flex:\s*1 1 100%/);
    expect(native).toMatch(/\.app-header:has\(> \.window-controls\)\s*\{[\s\S]*display:\s*grid;/);
    expect(native).toContain("grid-template-areas: 'brand spacer windows' 'edit edit deliver'");
    expect(native).toContain("grid-template-areas: 'windows spacer brand' 'edit edit deliver'");
    expect(native).toMatch(
      /\.header-spacer\s*\{[^}]*display:\s*block;[^}]*grid-area:\s*spacer;[^}]*min-width:\s*2rem;[^}]*-webkit-app-region:\s*drag;/,
    );
    expect(native).not.toMatch(/overflow:\s*hidden/);
  });

  it('keeps the Brand menu in a bounded row above editing controls', () => {
    const css = compactHeaderCss();

    expect(css).toMatch(
      /\.app-header\s*\{[\s\S]*height:\s*auto;[\s\S]*flex-wrap:\s*wrap;[\s\S]*overflow:\s*hidden;/,
    );
    expect(css).toMatch(
      /\.app-header > \.header-group\[aria-label='Brand'\]\s*\{[\s\S]*flex:\s*1 1 100%;[\s\S]*min-width:\s*100%;[\s\S]*overflow:\s*hidden;/,
    );
    expect(css).toMatch(
      /\.app-menubar\s*\{[\s\S]*flex:\s*1 1 0;[\s\S]*min-width:\s*0;[\s\S]*width:\s*0;[\s\S]*overflow-x:\s*auto;[\s\S]*overflow-y:\s*hidden;/,
    );
  });

  it('keeps Edit and Deliver hit targets in bounded, separately scrollable rows', () => {
    const css = compactHeaderCss();

    expect(css).toMatch(
      /\.app-header > \.header-group\[aria-label='Edit'\]\s*\{[\s\S]*min-width:\s*0;[\s\S]*overflow-x:\s*auto;[\s\S]*overflow-y:\s*hidden;/,
    );
    expect(appCss).toMatch(
      /@media \(max-width: 22rem\)[\s\S]*\.app-header > \.header-group\[aria-label='Deliver'\]\s*\{[\s\S]*flex-basis:\s*100%;/,
    );
  });

  it('preserves the DOM focus order Brand → Edit → Deliver', () => {
    const brand = appSource.indexOf('aria-label="Brand"');
    const edit = appSource.indexOf('aria-label="Edit"');
    const deliver = appSource.indexOf('aria-label="Deliver"');

    expect(brand).toBeGreaterThanOrEqual(0);
    expect(edit).toBeGreaterThan(brand);
    expect(deliver).toBeGreaterThan(edit);
    const spacer = appSource.indexOf('className="header-spacer"', brand);
    expect(spacer).toBeGreaterThan(brand);
    expect(spacer).toBeLessThan(edit);
    expect(appCss).toMatch(
      /\.app-header > \.header-group\[aria-label='Edit'\] > :first-child\s*\{\s*margin-inline-start:\s*auto;/,
    );
  });

  it('keeps saved-title and track-color controls out of the header mid-section', () => {
    const brand = appSource.indexOf('aria-label="Brand"');
    const edit = appSource.indexOf('aria-label="Edit"');
    const mid = appSource.slice(brand, edit);
    expect(mid).not.toContain('PairedTitleProjectAction');
    expect(mid).not.toMatch(/Saved title|Save track color|Saved track/);
    expect(appSource).toContain('file.savedProjectTitle');
  });

  it('keeps the primary export target at the shared 1.9rem hit size', () => {
    expect(appCss).toMatch(
      /\.header-export-btn\s*\{[\s\S]*width:\s*1\.9rem;[\s\S]*height:\s*1\.9rem;[\s\S]*min-width:\s*1\.9rem;[\s\S]*min-height:\s*1\.9rem;/,
    );
  });
});
