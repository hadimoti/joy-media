import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('draws non-intercepting directional caps only on marked trim edges', () => {
  const css = readFileSync(new URL('./app.css', import.meta.url), 'utf8');
  const rule = (selector: string) => {
    const start = css.indexOf(`${selector} {`);
    expect(start).toBeGreaterThanOrEqual(0);
    return css.slice(start, css.indexOf('}', start) + 1);
  };
  expect(rule(".timeline-clip-trim[data-source-limit='true']::after")).toContain(
    'pointer-events: none',
  );
  expect(rule(".timeline-clip-trim-start[data-source-limit='true']::after")).toContain(
    'clip-path: polygon(0 0, 0 100%, 100% 100%)',
  );
  expect(rule(".timeline-clip-trim-end[data-source-limit='true']::after")).toContain(
    'clip-path: polygon(100% 0, 100% 100%, 0 100%)',
  );
});
