import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  appendStreamedProseChunk,
  createStreamedProseCodeState,
  JoyCodeInlineText,
  JoyCodeMarkdown,
  parseJoyCodeInlineMarks,
  parseJoyCodeMarkdownBlocks,
  type JoyCodeInlineNode,
} from './joy-code-inline-marks.js';

function html(text: string): string {
  return renderToStaticMarkup(<JoyCodeInlineText text={text} />);
}

describe('parseJoyCodeInlineMarks', () => {
  it('turns **bold** into a strong node', () => {
    expect(parseJoyCodeInlineMarks('Made by **JOY** today')).toEqual([
      { kind: 'text', text: 'Made by ' },
      { kind: 'strong', children: [{ kind: 'text', text: 'JOY' }] },
      { kind: 'text', text: ' today' },
    ]);
  });

  it('turns *italic* and _italic_ into em nodes', () => {
    expect(parseJoyCodeInlineMarks('a *b* and _c_')).toEqual([
      { kind: 'text', text: 'a ' },
      { kind: 'em', children: [{ kind: 'text', text: 'b' }] },
      { kind: 'text', text: ' and ' },
      { kind: 'em', children: [{ kind: 'text', text: 'c' }] },
    ]);
  });

  it('turns inline `code` into a code node, and marks inside it stay literal', () => {
    expect(parseJoyCodeInlineMarks('run `**x**` now')).toEqual([
      { kind: 'text', text: 'run ' },
      { kind: 'code', text: '**x**' },
      { kind: 'text', text: ' now' },
    ]);
  });

  it('nests italic inside bold and bold inside italic', () => {
    expect(parseJoyCodeInlineMarks('**bold *inner* end**')).toEqual([
      {
        kind: 'strong',
        children: [
          { kind: 'text', text: 'bold ' },
          { kind: 'em', children: [{ kind: 'text', text: 'inner' }] },
          { kind: 'text', text: ' end' },
        ],
      },
    ]);
    expect(parseJoyCodeInlineMarks('*outer **inner** end*')).toEqual([
      {
        kind: 'em',
        children: [
          { kind: 'text', text: 'outer ' },
          { kind: 'strong', children: [{ kind: 'text', text: 'inner' }] },
          { kind: 'text', text: ' end' },
        ],
      },
    ]);
  });

  it('keeps unbalanced marks as plain text', () => {
    for (const text of ['**open only', 'a * b * c', 'snake_case_name', '**a and *b', '****']) {
      expect(parseJoyCodeInlineMarks(text)).toEqual([{ kind: 'text', text }]);
    }
  });

  it('keeps a link or an image as plain text', () => {
    const text = 'See [the site](https://example.com) and ![pic](a.png)';
    expect(parseJoyCodeInlineMarks(text)).toEqual([{ kind: 'text', text }]);
  });

  it('keeps HTML as plain text', () => {
    expect(parseJoyCodeInlineMarks('<script>alert(1)</script>')).toEqual([
      { kind: 'text', text: '<script>alert(1)</script>' },
    ]);
  });

  it('preserves the JoyCodeInlineNode AST across mixed bold, italic, code, and nested marks', () => {
    const ast: JoyCodeInlineNode[] = parseJoyCodeInlineMarks(
      'Run `trim` on **clip *one* item** and _two_ now',
    );
    expect(ast).toEqual([
      { kind: 'text', text: 'Run ' },
      { kind: 'code', text: 'trim' },
      { kind: 'text', text: ' on ' },
      {
        kind: 'strong',
        children: [
          { kind: 'text', text: 'clip ' },
          { kind: 'em', children: [{ kind: 'text', text: 'one' }] },
          { kind: 'text', text: ' item' },
        ],
      },
      { kind: 'text', text: ' and ' },
      { kind: 'em', children: [{ kind: 'text', text: 'two' }] },
      { kind: 'text', text: ' now' },
    ]);
    expect(html('Run `trim` on **clip *one* item** and _two_ now')).toBe(
      'Run <code>trim</code> on <strong>clip <em>one</em> item</strong> and <em>two</em> now',
    );
  });
});

describe('JoyCodeInlineText', () => {
  it('renders bold, italic and code elements', () => {
    expect(html('**JOY** *edit* `clip`')).toBe(
      '<strong>JOY</strong> <em>edit</em> <code>clip</code>',
    );
  });

  it('renders <script> as escaped text, never as an element', () => {
    const markup = html('**hi** <script>alert(1)</script>');
    expect(markup).toBe('<strong>hi</strong> &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(markup).not.toContain('<script');
  });

  it('keeps unbalanced marks visible as written', () => {
    expect(html('**open *x')).toBe('**open *x');
  });

  it('does not produce a node for an empty mark', () => {
    const nodes: JoyCodeInlineNode[] = parseJoyCodeInlineMarks('** ** and __');
    expect(nodes.every((node) => node.kind === 'text')).toBe(true);
  });

  it('keeps blank-line-separated ordered lists in one continuous <ol> and preserves explicit start numbers', () => {
    const blocks = parseJoyCodeMarkdownBlocks(
      '1. Polish the intro\n\n2. Tighten the open\n\n3. Add a lower-third\n\n4. Grade the cut',
    );
    expect(blocks).toEqual([
      {
        kind: 'ol',
        items: ['Polish the intro', 'Tighten the open', 'Add a lower-third', 'Grade the cut'],
      },
    ]);
    const resumed = parseJoyCodeMarkdownBlocks('3. Third step\n\n4. Fourth step');
    expect(resumed).toEqual([{ kind: 'ol', start: 3, items: ['Third step', 'Fourth step'] }]);
    const rendered = renderToStaticMarkup(<JoyCodeMarkdown text={'3. Third\n\n4. Fourth'} />);
    expect(rendered).toContain('<ol class="joy-md-list joy-md-ol" start="3" dir="auto">');
  });

  it('unescapes escaped pipes inside markdown table cells without splitting columns (BUG-P11-JC-18)', () => {
    const md = [
      '| Metric | p99 \\|R-G\\| | p99 \\|G-B\\| |',
      '| --- | --- | --- |',
      '| Outer border | 0.0 | 0.0 |',
      '| Formula | a \\| b | `c \\| d` |',
    ].join('\n');
    const blocks = parseJoyCodeMarkdownBlocks(md);
    expect(blocks).toEqual([
      {
        kind: 'table',
        headers: ['Metric', 'p99 |R-G|', 'p99 |G-B|'],
        rows: [
          ['Outer border', '0.0', '0.0'],
          ['Formula', 'a | b', '`c | d`'],
        ],
      },
    ]);
    const rendered = renderToStaticMarkup(<JoyCodeMarkdown text={md} />);
    expect(rendered).toContain('<th dir="auto">p99 |R-G|</th>');
    expect(rendered).toContain('<th dir="auto">p99 |G-B|</th>');
    expect(rendered).not.toContain('p99 \\');
  });

  it('repairs missing whitespace between streamed prose sentence chunks without breaking tokens, decimals, filenames, or code blocks (BUG-P11-JC-18)', () => {
    expect(appendStreamedProseChunk('I checked the render code.', 'The film is ready.')).toBe(
      'I checked the render code. The film is ready.',
    );
    expect(appendStreamedProseChunk('Done!', 'Next step: export.')).toBe(
      'Done! Next step: export.',
    );
    expect(
      appendStreamedProseChunk('Checked timeline.', 'Now rendering frames.', {
        separatedByTool: true,
      }),
    ).toBe('Checked timeline.\n\nNow rendering frames.');
    expect(appendStreamedProseChunk('ren', 'der')).toBe('render');
    expect(appendStreamedProseChunk('0.', '5')).toBe('0.5');
    expect(appendStreamedProseChunk('render.', 'mjs')).toBe('render.mjs');
    expect(appendStreamedProseChunk('```ts\nconst x = a.', 'Bar')).toBe('```ts\nconst x = a.Bar');
    expect(appendStreamedProseChunk('e.g.', 'Clean Title')).toBe('e.g.Clean Title');
  });

  it('tracks split fenced/inline code state incrementally in O(chunk) without corrupting code or missing sentence spaces (S2-ui)', () => {
    const codeState = createStreamedProseCodeState();
    const chunks = [
      'Checked `foo.',
      'Bar` and ',
      '`',
      '``ts\nconst z = a.',
      'Baz;\n``',
      '`\nDone.',
      'The film is ready.',
    ];
    let text = '';
    for (const chunk of chunks) {
      text = appendStreamedProseChunk(text, chunk, { codeState });
    }
    expect(text).toBe(
      'Checked `foo.Bar` and ```ts\nconst z = a.Baz;\n```\nDone. The film is ready.',
    );
    expect(codeState.inFence).toBe(false);
    expect(codeState.inInlineCode).toBe(false);
  });
});
