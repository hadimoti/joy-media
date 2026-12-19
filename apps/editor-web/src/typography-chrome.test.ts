import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const srcDir = dirname(fileURLToPath(import.meta.url));
const appCss = readFileSync(join(srcDir, 'app.css'), 'utf8');
const libraryPanelsCss = readFileSync(join(srcDir, 'library-panels.css'), 'utf8');

describe('measured typography and quiet SVG chrome (7A-10 / Rules 5-6)', () => {
  it('defines a 12 CSS-px baseline on body with independent rem type tokens and 12px scene toolbar', () => {
    expect(appCss).toMatch(/--joy-type-2xs:\s*0\.75rem;/);
    expect(appCss).toMatch(/--joy-type-xs:\s*0\.75rem;/);
    expect(appCss).toMatch(/--joy-type-sm:\s*0\.8125rem;/);
    expect(appCss).toMatch(/--joy-type-md:\s*0\.875rem;/);
    expect(appCss).toMatch(/--joy-type-lg:\s*0\.9375rem;/);
    expect(appCss).toMatch(/--joy-type-xl:\s*1\.125rem;/);
    expect(appCss).toMatch(/--joy-type-2xl:\s*1\.5rem;/);
    expect(appCss).toMatch(/body\s*\{[^}]*font-size:\s*var\(--joy-type-xs\)/s);
    expect(appCss).toMatch(
      /\.monitor-scene-edit-toolbar\s*\{[^}]*font-size:\s*var\(--joy-type-xs\)/s,
    );
    expect(appCss).toMatch(
      /\.monitor-scene-edit-toolbar\s*>\s*button\s*\{[^}]*font-size:\s*var\(--joy-type-xs\)/s,
    );
  });

  it('keeps inactive FeatureHub icons calm monochrome and reserves amber for active states', () => {
    expect(appCss).toMatch(/\.feature-hub-icon\s*\{[^}]*color:\s*currentColor;/s);
    expect(appCss).toMatch(
      /\.feature-hub-nav\s*>\s*button\[aria-selected='true'\]\s+\.feature-hub-icon\s*\{[^}]*color:\s*var\(--joy-accent\);/s,
    );
    expect(appCss).toMatch(
      /\.panel-toolbar\s*>\s*\.icon-button\s*\{[^}]*min-width:\s*26px;[^}]*min-height:\s*26px;/s,
    );
  });

  it('exposes hover-only actions on focus-within and preserves reduced-motion and forced-colors rules', () => {
    expect(appCss).toContain(
      '.dv-tab:has(:focus-visible:not([data-joy-pointer-focus])) .panel-tab-close',
    );
    expect(appCss).toContain('.asset-card:focus-within .asset-card-actions');
    expect(appCss).toContain('.asset-grid--list .asset-card:focus-within .asset-card-actions');
    expect(libraryPanelsCss).toContain('.library-card:focus-within .template-card-save');
    expect(libraryPanelsCss).toContain('.library-card:focus-within .template-card-delete');
    expect(appCss).toContain('@media (prefers-reduced-motion: reduce)');
    expect(appCss).toContain('@media (forced-colors: active)');
  });

  it('hides vertical/horizontal scrollbars on horizontal panel sub-tab strips and removes double side gaps in Create hub', () => {
    expect(appCss).toMatch(
      /\.joy-panel-tabs\s*\{[^}]*overflow-x:\s*auto;[^}]*overflow-y:\s*hidden;[^}]*scrollbar-width:\s*none;/s,
    );
    expect(appCss).toMatch(
      /\.text-category-row\s*\{[^}]*overflow-x:\s*auto;[^}]*overflow-y:\s*hidden;[^}]*scrollbar-width:\s*none;/s,
    );
    expect(libraryPanelsCss).toMatch(
      /\.feature-hub--create\s+\.joy-panel-root\s*\{[^}]*padding:\s*0;[^}]*gap:\s*0;/s,
    );
    expect(libraryPanelsCss).toMatch(
      /\.feature-hub--create\s+\.asset-grid\s*\{[^}]*padding:\s*4px\s+4px\s+10px;/s,
    );
  });
});
