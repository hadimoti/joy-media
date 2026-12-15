import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const css = readFileSync(new URL('./app.css', import.meta.url), 'utf8');

it('uses the brand accent for checkbox marks and keeps forced-color focus and disabled cues', () => {
  expect(css).toMatch(
    /input\[type='checkbox'\]:checked::after\s*\{[^}]*border: solid var\(--joy-accent\)/,
  );
  expect(css).toMatch(
    /input\[type='checkbox'\]:indeterminate::after\s*\{[^}]*border-top: 2px solid var\(--joy-accent\)/,
  );
  const forced = css.slice(
    css.indexOf('@media (forced-colors: active)'),
    css.indexOf('/* Pointer-retained action focus'),
  );
  expect(forced).toMatch(
    /:is\(:checked, :indeterminate\)\s*\{[^}]*forced-color-adjust: none;[^}]*background: #000;[^}]*border-color: var\(--joy-accent\)/,
  );
  expect(forced).toMatch(/:disabled::after\s*\{[^}]*border-color: GrayText/);
  expect(forced).toMatch(/:focus-visible[^}]*outline: 2px solid Highlight/);
});
