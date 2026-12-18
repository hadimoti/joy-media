import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
const css = readFileSync(new URL('./app.css', import.meta.url), 'utf8');
const declarations = (selector: string) => {
  const at = css.indexOf(selector + ' {');
  expect(at).toBeGreaterThanOrEqual(0);
  return css.slice(at, css.indexOf('}', at));
};
it('uses the panel token for audio waveform backgrounds without compositing overlays', () => {
  expect(declarations('.waveform-preview-canvas')).toContain('background: var(--joy-bg-panel)');
  expect(declarations('.asset-card-media-wrap canvas[data-waveform-state]')).not.toMatch(
    /background(?:-color)?\s*:/,
  );
  expect(declarations('.timeline-clip-waveform')).toContain('background: var(--joy-bg-panel)');
  expect(css).toMatch(
    /\.timeline-clip--audio \.timeline-clip-chrome,\s*\.timeline-clip--voice \.timeline-clip-chrome \{/,
  );
  expect(declarations('.timeline-clip--voice .timeline-clip-chrome')).toContain(
    'background: transparent',
  );
  expect(declarations('.timeline-linked-audio-strip')).toContain('opacity: 1');
  expect(declarations('.timeline-clip-wave-bar')).toContain('background: #c4c4c7');
});
