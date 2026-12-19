import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
const library = readFileSync(new URL('./library-panels.css', import.meta.url), 'utf8');
const app = readFileSync(new URL('./app.css', import.meta.url), 'utf8');
it('keeps badge hit targets while limiting their visible charcoal backgrounds', () => {
  expect(library).toMatch(
    /\.asset-card-audition \.asset-card-audition-toggle\s*\{[^}]*width:\s*1\.65rem;[^}]*height:\s*1\.65rem;[^}]*background:\s*transparent/su,
  );
  expect(library).toMatch(
    /\.asset-card-audition-toggle::before\s*\{[^}]*inset:\s*0\.16rem;[^}]*rgb\(22 22 24 \/ 84%\)/su,
  );
  expect(library).toMatch(
    /\.asset-card-audition-time\s*\{[^}]*background:\s*var\(--joy-bg-input\);[^}]*color:\s*var\(--joy-text\);/su,
  );
  expect(app).toMatch(
    /\.asset-grid--medium \.asset-card-tick\s*\{[^}]*width:\s*1\.25rem;[^}]*height:\s*1\.25rem/su,
  );
  expect(app).toMatch(/input\[type='checkbox'\]\s*\{[^}]*background:\s*var\(--joy-bg-input\)/su);
});
