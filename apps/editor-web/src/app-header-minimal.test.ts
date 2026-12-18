import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const appCss = readFileSync(resolve(here, 'app.css'), 'utf8');

describe('minimal black 36px application header layout (7B.2-01)', () => {
  it('renders a 36px pure-black header with a 1px subtle bottom edge and drag/no-drag regions', () => {
    expect(appCss).toMatch(/--joy-bg-header:\s*#000000;/);
    expect(appCss).toMatch(
      /\.app-header\s*\{[^}]*height:\s*36px;[^}]*min-height:\s*36px;[^}]*max-height:\s*36px;[^}]*background:\s*var\(--joy-bg-header,\s*#000000\);[^}]*border-bottom:\s*1px solid rgba\(255,\s*255,\s*255,\s*0\.08\);/s,
    );
    expect(appCss).toMatch(/\.app-header\s*\{[^}]*-webkit-app-region:\s*drag;/s);
    expect(appCss).toMatch(
      /\.window-controls,\s*\.window-controls \*\s*\{[^}]*-webkit-app-region:\s*no-drag;/s,
    );
  });

  it('retains canonical header Canvas Format trigger and daily controls with black/transparent fills and stable hit sizes', () => {
    expect(appCss).toMatch(
      /\.header-format-btn\s*\{[^}]*height:\s*1\.9rem;[^}]*background:\s*var\(--joy-bg-header,\s*#000000\);/s,
    );
    expect(appCss).toMatch(
      /\.app-header \.icon-button\s*\{[^}]*width:\s*1\.9rem;[^}]*background:\s*transparent;/s,
    );
    expect(appCss).toMatch(
      /\.window-control-btn\s*\{[^}]*width:\s*2\.75rem;[^}]*background:\s*transparent;/s,
    );
  });

  it('preserves responsive narrow-width reflow, EN/FA inline title support, and guarded focus-visible rings', () => {
    expect(appCss).toContain('.app-header-title-input:focus-visible:not([data-joy-pointer-focus])');
    expect(appCss).toContain('.header-format-btn:focus-visible:not([data-joy-pointer-focus])');
    expect(appCss).toContain('@media (min-width: 45.001rem) and (max-width: 96rem)');
    expect(appCss).toContain('@media (max-width: 45rem)');
  });
});
