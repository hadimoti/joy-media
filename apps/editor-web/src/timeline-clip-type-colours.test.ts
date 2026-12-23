import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const appCss = readFileSync(new URL('./app.css', import.meta.url), 'utf8');

const CLIP_TYPE_COLOURS = [
  { kind: 'video', colour: '#5b8def' },
  { kind: 'audio', colour: '#3cc8b4' },
  { kind: 'text', colour: '#c4b5fd' },
  { kind: 'effect', colour: '#fb7185' },
] as const;

/** Declarations of the rule whose selector is exactly `selector`. */
function declarationsOf(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = appCss.match(new RegExp(`(?:^|\\n)${escaped} \\{([\\s\\S]*?)\\n\\}`));
  return match?.[1]?.trim() ?? '';
}

/** Declarations of the shared fill rule that lists all four typed clip classes. */
function sharedFillDeclarations(): string {
  const match = appCss.match(
    /\.timeline-clip--video,\n\.timeline-clip--audio,\n\.timeline-clip--text,\n\.timeline-clip--effect \{([\s\S]*?)\n\}/,
  );
  return match?.[1]?.trim() ?? '';
}

describe('Clip colour by type (T-D11)', () => {
  it.each(CLIP_TYPE_COLOURS)('$kind clips carry the $colour type colour', ({ kind, colour }) => {
    expect(declarationsOf(`.timeline-clip--${kind}`)).toBe(`--clip-type: ${colour};`);
  });

  it.each(CLIP_TYPE_COLOURS)('$kind clip rule snapshot', ({ kind }) => {
    expect({
      typeRule: declarationsOf(`.timeline-clip--${kind}`),
      sharedFill: sharedFillDeclarations(),
    }).toMatchSnapshot();
  });

  it('fills every typed clip with a 28 percent tint of its colour', () => {
    expect(declarationsOf('.timeline-clip')).toMatch(
      /--clip-tint:\s*color-mix\(\s*in srgb,\s*var\(--timeline-track-color, var\(--clip-type\)\) 28%,\s*var\(--joy-bg-raised\)\s*\);/,
    );
    expect(declarationsOf('.timeline-clip')).toContain('var(--clip-tint, var(--joy-bg-raised))');
  });

  it('uses the explicit track colour before the type colour on the rail', () => {
    expect(sharedFillDeclarations()).toContain('--clip-rail-fill: var(--clip-type);');
    expect(declarationsOf('.timeline-clip::before')).toMatch(
      /background:\s*var\(\s*--timeline-track-color,\s*var\(\s*--clip-rail-fill,/,
    );
  });

  it('paints the video filmstrip cells, text and effect surfaces with the tint', () => {
    expect(declarationsOf('.timeline-clip--video .timeline-clip-cell')).toContain(
      'var(--clip-tint)',
    );
    expect(declarationsOf('.timeline-clip--text .timeline-clip-kind-surface')).toContain(
      'var(--clip-tint)',
    );
    expect(declarationsOf('.timeline-clip--effect .timeline-clip-kind-surface')).toContain(
      'var(--clip-tint)',
    );
  });

  it('keeps the tint on hover', () => {
    expect(declarationsOf('.timeline-clip:hover')).toContain(
      'var(--clip-tint, var(--joy-bg-active))',
    );
  });

  it('keeps the selection outline gold', () => {
    expect(declarationsOf(".timeline-clip[aria-pressed='true']")).toContain(
      'outline: 2px solid var(--joy-accent);',
    );
  });

  it.each([
    { kind: 'adjust', colour: '#e88a4a' },
    { kind: 'filter', colour: '#e077c7' },
    { kind: 'motion', colour: '#2cb4e6' },
    { kind: 'caption', colour: '#8ec752' },
    { kind: 'scene3d', colour: '#38c97a' },
    { kind: 'overlay', colour: '#94a3b8' },
  ] as const)(
    '$kind clips carry a distinct non-black $colour type colour and rail (V122)',
    ({ kind, colour }) => {
      const escaped = `.timeline-clip--${kind}`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const blocks = [
        ...appCss.matchAll(new RegExp(`(?:^|\\n)${escaped} \\{([\\s\\S]*?)\\n\\}`, 'g')),
      ]
        .map((match) => match[1]?.trim() ?? '')
        .join('\n');
      expect(blocks).toContain(`--clip-type: ${colour};`);
      expect(blocks).toContain('--clip-rail-fill: var(--clip-type);');
      expect(blocks).toContain('--clip-rail: var(--clip-type);');
    },
  );
});
