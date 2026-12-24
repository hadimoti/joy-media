import { DEFAULT_TEXT_STYLE_V1, type TextDocumentV1, type TextStyleV1 } from './text-style.js';

export interface TextTemplateV1 {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly category: 'Titles' | 'Lower thirds' | 'Highlights' | 'Social';
  readonly sample: string;
  readonly document: TextDocumentV1;
  readonly style: TextStyleV1;
}

/** Presets are authored for a 1920×1080 frame; scale their pixel values at insertion. */
export function textTemplateStyleForCanvas(
  style: TextStyleV1,
  width: number,
  height: number,
): TextStyleV1 {
  const scale = Math.min(width / 1920, height / 1080);
  if (!Number.isFinite(scale) || scale <= 0) {
    throw new RangeError('Canvas dimensions must be positive finite numbers');
  }
  if (scale === 1) return style;
  return {
    ...style,
    fontSizePx: style.fontSizePx * scale,
    tracking: style.tracking * scale,
    ...(style.maxWidth === undefined ? {} : { maxWidth: style.maxWidth * scale }),
    ...(style.stroke === undefined
      ? {}
      : { stroke: { ...style.stroke, widthPx: style.stroke.widthPx * scale } }),
    ...(style.shadow === undefined
      ? {}
      : {
          shadow: {
            ...style.shadow,
            offsetX: style.shadow.offsetX * scale,
            offsetY: style.shadow.offsetY * scale,
            blurPx: style.shadow.blurPx * scale,
          },
        }),
    ...(style.glow === undefined
      ? {}
      : { glow: { ...style.glow, radiusPx: style.glow.radiusPx * scale } }),
  };
}

const run = (text: string, highlightColor?: string) => ({
  text,
  ...(highlightColor === undefined ? {} : { style: { highlightColor } }),
});

function template(
  id: string,
  label: string,
  description: string,
  category: TextTemplateV1['category'],
  sample: string,
  style: Partial<TextStyleV1> = {},
  runs = [run(sample)],
): TextTemplateV1 {
  return {
    id,
    label,
    description,
    category,
    sample,
    document: { version: 1, blocks: [{ id: `${id}-block`, runs }] },
    style: { ...DEFAULT_TEXT_STYLE_V1, ...style },
  };
}

export const TEXT_TEMPLATES: readonly TextTemplateV1[] = [
  template(
    'clean-title',
    'Clean Title',
    'Quiet title with clear hierarchy',
    'Titles',
    'A Better Story',
    { fontSizePx: 102, fontWeight: 600 },
  ),
  template(
    'bold-stack',
    'Bold Stack',
    'Three-line editorial headline',
    'Titles',
    'MAKE\nIT\nMOVE',
    { fontSizePx: 120, fontWeight: 850, fill: { kind: 'solid', color: '#f5f0e8' } },
  ),
  template(
    'cinematic-wide',
    'Cinematic Wide',
    'Wide tracking for openings',
    'Titles',
    'BEYOND THE FRAME',
    { fontSizePx: 70, fontWeight: 500, tracking: 8, fill: { kind: 'solid', color: '#f6c453' } },
  ),
  template(
    'outline-impact',
    'Outline Impact',
    'High-contrast outlined title',
    'Titles',
    'UNMUTED',
    {
      fontSizePx: 124,
      fontWeight: 850,
      fill: { kind: 'solid', color: '#111318' },
      stroke: { color: '#f6c453', widthPx: 4, opacity: 1 },
    },
  ),
  template(
    'gradient-headline',
    'Gradient Headline',
    'Warm gradient headline',
    'Titles',
    'Color in Motion',
    {
      fontSizePx: 104,
      fill: {
        kind: 'linear-gradient',
        angleDeg: 20,
        stops: [
          { offset: 0, color: '#f6c453' },
          { offset: 1, color: '#ff7a45' },
        ],
      },
    },
  ),
  template(
    'hero-title',
    'Hero Title',
    'Centered cinematic title',
    'Titles',
    'The story starts here',
    {
      fontFamily: 'Inter Variable',
      fontSizePx: 92,
      direction: 'ltr',
      align: 'center',
      fill: { kind: 'solid', color: '#f8f2e6' },
    },
  ),
  template(
    'name-role',
    'Name + Role',
    'Editable name and role blocks',
    'Lower thirds',
    'Hadi Moti\nCreative Director',
    { fontSizePx: 74, fontWeight: 700, align: 'start' },
    [run('Hadi Moti'), run('\nCreative Director', '#f6c453')],
  ),
  template(
    'accent-lower-third',
    'Accent Lower Third',
    'Name with a bright accent run',
    'Lower thirds',
    'JOY Media / Tehran',
    { fontSizePx: 68, fontWeight: 650, align: 'start' },
    [run('JOY Media / '), run('Tehran', '#f6c453')],
  ),
  template('social-handle', 'Social Handle', 'Compact creator handle', 'Social', '@joystudio', {
    fontSizePx: 64,
    fontWeight: 650,
    fill: { kind: 'solid', color: '#b9e7ff' },
  }),
  template(
    'news-line',
    'News Line',
    'Breaking-line utility treatment',
    'Social',
    'NEW RELEASE / TODAY',
    { fontSizePx: 62, fontWeight: 800, tracking: 2, fill: { kind: 'solid', color: '#ff8b66' } },
  ),
  template(
    'highlight-word',
    'Highlight Word',
    'One highlighted word inside a sentence',
    'Highlights',
    'Make every FRAME count',
    { fontSizePx: 88, fontWeight: 650 },
    [run('Make every '), run('FRAME', '#f6c453'), run(' count')],
  ),
  template(
    'marker-highlight',
    'Marker Highlight',
    'Soft marker-colored emphasis',
    'Highlights',
    'Designed for creators',
    { fontSizePx: 82, fontWeight: 650 },
    [run('Designed for '), run('creators', '#8ee4bf')],
  ),
  template(
    'neon-keyword',
    'Neon Keyword',
    'Keyword with glow-ready color',
    'Highlights',
    'Turn ON imagination',
    {
      fontSizePx: 100,
      fontWeight: 800,
      fill: { kind: 'solid', color: '#b9f6ff' },
      glow: { color: '#53d9ff', radiusPx: 18, strength: 0.8 },
    },
    [run('Turn '), run('ON', '#53d9ff'), run(' imagination')],
  ),
  template(
    'quote-focus',
    'Quote Focus',
    'Centered quote with a warm keyword',
    'Social',
    'Ideas become visible',
    { fontSizePx: 88, fontWeight: 520, italic: true },
    [run('Ideas become '), run('visible', '#f6c453')],
  ),
  template(
    'number-statistic',
    'Number / Statistic',
    'Large number and supporting line',
    'Social',
    '10× FASTER',
    {
      fontSizePx: 128,
      fontWeight: 850,
      fill: {
        kind: 'linear-gradient',
        angleDeg: 15,
        stops: [
          { offset: 0, color: '#f6c453' },
          { offset: 1, color: '#fff4c9' },
        ],
      },
    },
    [run('10×', '#f6c453'), run(' FASTER')],
  ),
  template('cta-punch', 'CTA Punch', 'Short call-to-action treatment', 'Social', 'START CREATING', {
    fontSizePx: 98,
    fontWeight: 850,
    fill: { kind: 'solid', color: '#ffffff' },
    stroke: { color: '#f6c453', widthPx: 2, opacity: 1 },
  }),
  // Persian / RTL treatments — Vazirmatn (OFL, already bundled). The retired
  // commercial-foundry gate stays closed: these reference the deployed
  // Fontsource face only.
  template(
    'rtl-editorial-title',
    'RTL Editorial Title',
    'Right-to-left title with editorial hierarchy',
    'Titles',
    'داستان از اینجا شروع می‌شود',
    {
      fontFamily: 'Vazirmatn Variable',
      fontSizePx: 96,
      fontWeight: 700,
      direction: 'rtl',
      align: 'start',
      fill: { kind: 'solid', color: '#f8f2e6' },
    },
  ),
  template(
    'rtl-name-role',
    'RTL Name + Role',
    'Right-to-left name and role blocks',
    'Lower thirds',
    'هادی متین\nکارگردان خلاق',
    {
      fontFamily: 'Vazirmatn Variable',
      fontSizePx: 70,
      fontWeight: 700,
      direction: 'rtl',
      align: 'start',
    },
    [run('هادی متین'), run('\nکارگردان خلاق', '#f6c453')],
  ),
  template(
    'rtl-quote-focus',
    'RTL Quote Focus',
    'Right-to-left quote with a warm keyword',
    'Social',
    'ایده‌ها دیدنی می‌شوند',
    {
      fontFamily: 'Vazirmatn Variable',
      fontSizePx: 84,
      fontWeight: 500,
      direction: 'rtl',
      align: 'start',
    },
    [run('ایده‌ها '), run('دیدنی', '#f6c453'), run(' می‌شوند')],
  ),
];

export function textTemplateById(id: string): TextTemplateV1 | undefined {
  return TEXT_TEMPLATES.find((template) => template.id === id);
}

/**
 * Converts a caller-supplied vertical center coordinate (`yPx`) into the top-edge
 * `transform.y` coordinate expected by Pixi/libass (`anchorY = 0`) text renderers.
 */
export function estimateCenteredTextTopY(
  yCenterPx: number,
  text: string,
  fontSizePx: number,
  lineHeight = 1.25,
  maxWidthPx?: number,
): number {
  const safeFont = Number.isFinite(fontSizePx) && fontSizePx > 0 ? fontSizePx : 64;
  const safeLineHeight = Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : 1.25;
  const approxCharWidth = Math.max(1, safeFont * 0.55);
  const charsPerLine =
    maxWidthPx !== undefined && Number.isFinite(maxWidthPx) && maxWidthPx > 0
      ? Math.max(1, Math.floor(maxWidthPx / approxCharWidth))
      : Number.POSITIVE_INFINITY;
  const explicitLines = (text.length > 0 ? text : ' ').split(/\r?\n/u);
  let totalLines = 0;
  for (const line of explicitLines) {
    totalLines += Math.max(1, Math.ceil(Math.max(1, line.length) / charsPerLine));
  }
  const blockHeight = safeFont * safeLineHeight * Math.max(1, totalLines);
  const topLeading = safeFont * 0.075;
  return Math.max(
    -100_000,
    Math.min(100_000, Math.round(yCenterPx - blockHeight / 2 - topLeading)),
  );
}
