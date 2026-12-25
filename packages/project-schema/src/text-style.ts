/**
 * Native editable text data shared by the editor, preview renderer, and export.
 *
 * Plain VisualObjectV1.text remains supported for older projects. New text
 * objects may carry this document to preserve independently styled runs such
 * as highlighted words and lower-third name/role blocks.
 */
export type TextDirectionV1 = 'ltr' | 'rtl' | 'auto';
export type TextAlignV1 = 'start' | 'center' | 'end';
export type TextBlendModeV1 =
  'normal' | 'multiply' | 'screen' | 'overlay' | 'soft-light' | 'hard-light' | 'difference';

export interface TextGradientStopV1 {
  readonly offset: number;
  readonly color: string;
}

/** A point of the text box: (0, 0) is its top-left corner and (1, 1) its bottom-right corner. */
export interface TextGradientPointV1 {
  readonly x: number;
  readonly y: number;
}

export type TextFillV1 =
  | { readonly kind: 'solid'; readonly color: string }
  | {
      readonly kind: 'linear-gradient';
      /** Used when start and nd are not set (every project saved before the anchors existed). */
      readonly angleDeg: number;
      readonly stops: readonly TextGradientStopV1[];
      /** Where the first stop sits. With nd, they replace the angle. */
      readonly start?: TextGradientPointV1;
      /** Where the last stop sits. */
      readonly end?: TextGradientPointV1;
    };

/** The two anchors of a gradient: the saved ones, or the ones the angle draws through the box centre. */
export function textGradientAnchors(fill: {
  readonly angleDeg: number;
  readonly start?: TextGradientPointV1;
  readonly end?: TextGradientPointV1;
}): { readonly start: TextGradientPointV1; readonly end: TextGradientPointV1 } {
  if (fill.start !== undefined && fill.end !== undefined)
    return { start: fill.start, end: fill.end };
  const radians = (fill.angleDeg * Math.PI) / 180;
  const dx = Math.cos(radians) * 0.5;
  const dy = Math.sin(radians) * 0.5;
  return { start: { x: 0.5 - dx, y: 0.5 - dy }, end: { x: 0.5 + dx, y: 0.5 + dy } };
}

export interface TextStrokeV1 {
  readonly color: string;
  readonly widthPx: number;
  readonly opacity: number;
}

export interface TextShadowV1 {
  readonly color: string;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly blurPx: number;
  readonly opacity: number;
}

export interface TextGlowV1 {
  readonly color: string;
  readonly radiusPx: number;
  readonly strength: number;
}

export interface TextStyleV1 {
  readonly fontFamily: string;
  readonly fontSizePx: number;
  /** Optional wrap width in frame pixels. Omitted titles use the composition's safe width. */
  readonly maxWidth?: number;
  readonly fontWeight: number;
  readonly italic: boolean;
  readonly lineHeight: number;
  readonly tracking: number;
  readonly direction: TextDirectionV1;
  readonly align: TextAlignV1;
  readonly fill: TextFillV1;
  readonly stroke?: TextStrokeV1;
  readonly shadow?: TextShadowV1;
  readonly glow?: TextGlowV1;
  readonly blendMode: TextBlendModeV1;
  readonly opacity: number;
}

export type TextRunStyleV1 = Partial<
  Pick<TextStyleV1, 'fontFamily' | 'fontSizePx' | 'fontWeight' | 'italic' | 'fill' | 'stroke'>
> & {
  readonly highlightColor?: string;
};

export interface TextRunV1 {
  readonly text: string;
  readonly style?: TextRunStyleV1;
}

export interface TextBlockV1 {
  readonly id: string;
  readonly runs: readonly TextRunV1[];
  readonly align?: TextAlignV1;
  readonly direction?: TextDirectionV1;
}

export interface TextDocumentV1 {
  readonly version: 1;
  readonly blocks: readonly TextBlockV1[];
}

export const DEFAULT_TEXT_STYLE_V1: TextStyleV1 = {
  fontFamily: 'Vazirmatn Variable',
  fontSizePx: 96,
  fontWeight: 700,
  italic: false,
  lineHeight: 1.15,
  tracking: 0,
  direction: 'auto',
  align: 'center',
  fill: { kind: 'solid', color: '#ffffff' },
  blendMode: 'normal',
  opacity: 1,
};

export interface TextHighlightSpanStyleV1 {
  readonly fontFamily?: string;
  readonly italic?: boolean;
  readonly fontWeight?: number;
  readonly fontSizePx?: number;
  readonly fill?: TextFillV1;
}

export type TextHighlightSpanV1 =
  | ({ readonly word: string; readonly color: string } & TextHighlightSpanStyleV1)
  | ({
      readonly start: number;
      readonly end: number;
      readonly color: string;
    } & TextHighlightSpanStyleV1);

export interface TextHighlightOptionsV1 {
  readonly accentWord?: string;
  readonly accentColor?: string;
  readonly accentFontFamily?: string;
  readonly accentItalic?: boolean;
  readonly accentFontWeight?: number;
  readonly accentFontSizePx?: number;
  readonly accentFill?: TextFillV1;
  readonly highlightSpans?: readonly TextHighlightSpanV1[];
}

const HEX_COLOR_RE = /^#(?:[\da-f]{3}|[\da-f]{6})$/iu;

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function findWordSpan(text: string, word: string): { start: number; end: number } | undefined {
  if (word.length === 0) return undefined;
  const escaped = escapeRegExp(word);
  // Prefer Unicode word-boundary match (works for Latin words and punctuation edges),
  // falling back to case-insensitive exact substring for scripts/tokens where \b won't fire.
  const boundaryRe = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'iu');
  const boundaryMatch = boundaryRe.exec(text);
  if (boundaryMatch !== null) {
    return { start: boundaryMatch.index, end: boundaryMatch.index + boundaryMatch[0].length };
  }
  const lowerIdx = text.toLowerCase().indexOf(word.toLowerCase());
  if (lowerIdx >= 0) {
    return { start: lowerIdx, end: lowerIdx + word.length };
  }
  return undefined;
}

/**
 * Build a TextDocumentV1 with optional per-word / character-range highlightColor runs.
 * Preserves multi-line breaks inside run text and ignores overlapping later spans.
 */
export function buildTextDocumentWithHighlights(
  text: string,
  id = 'text-block-1',
  options?: TextHighlightOptionsV1,
): TextDocumentV1 {
  const resolved: Array<
    { start: number; end: number; color: string } & TextHighlightSpanStyleV1
  > = [];
  if (options?.accentWord !== undefined && options.accentWord.length > 0) {
    const color =
      options.accentColor ??
      (options.accentFill?.kind === 'linear-gradient'
        ? (options.accentFill.stops[0]?.color ?? '#f6c453')
        : options.accentFill?.kind === 'solid'
          ? options.accentFill.color
          : '#f6c453');
    if (!HEX_COLOR_RE.test(color)) {
      throw new RangeError(`Invalid highlight accentColor "${color}" (expected #RGB or #RRGGBB).`);
    }
    const span = findWordSpan(text, options.accentWord);
    if (span !== undefined) {
      resolved.push({
        ...span,
        color,
        ...(options.accentFontFamily !== undefined ? { fontFamily: options.accentFontFamily } : {}),
        ...(options.accentItalic !== undefined ? { italic: options.accentItalic } : {}),
        ...(options.accentFontWeight !== undefined ? { fontWeight: options.accentFontWeight } : {}),
        ...(options.accentFontSizePx !== undefined ? { fontSizePx: options.accentFontSizePx } : {}),
        ...(options.accentFill !== undefined ? { fill: options.accentFill } : {}),
      });
    }
  }
  if (options?.highlightSpans !== undefined) {
    for (const entry of options.highlightSpans) {
      if (!HEX_COLOR_RE.test(entry.color)) {
        throw new RangeError(
          `Invalid highlight span color "${entry.color}" (expected #RGB or #RRGGBB).`,
        );
      }
      const styleExtras: TextHighlightSpanStyleV1 = {
        ...(entry.fontFamily !== undefined ? { fontFamily: entry.fontFamily } : {}),
        ...(entry.italic !== undefined ? { italic: entry.italic } : {}),
        ...(entry.fontWeight !== undefined ? { fontWeight: entry.fontWeight } : {}),
        ...(entry.fontSizePx !== undefined ? { fontSizePx: entry.fontSizePx } : {}),
        ...(entry.fill !== undefined ? { fill: entry.fill } : {}),
      };
      if ('word' in entry) {
        const span = findWordSpan(text, entry.word);
        if (span !== undefined) resolved.push({ ...span, color: entry.color, ...styleExtras });
      } else {
        if (
          !Number.isInteger(entry.start) ||
          !Number.isInteger(entry.end) ||
          entry.start < 0 ||
          entry.end <= entry.start ||
          entry.end > text.length
        ) {
          throw new RangeError(
            `Highlight span [${entry.start}, ${entry.end}) is outside text bounds [0, ${text.length}].`,
          );
        }
        resolved.push({ start: entry.start, end: entry.end, color: entry.color, ...styleExtras });
      }
    }
  }
  if (resolved.length === 0) {
    return textDocumentFromString(text, id);
  }
  resolved.sort((a, b) => a.start - b.start || a.end - b.end);
  const runs: TextRunV1[] = [];
  let cursor = 0;
  for (const span of resolved) {
    if (span.start < cursor) continue;
    if (span.start > cursor) {
      runs.push({ text: text.slice(cursor, span.start) });
    }
    runs.push({
      text: text.slice(span.start, span.end),
      style: {
        highlightColor: span.color,
        ...(span.fontFamily !== undefined ? { fontFamily: span.fontFamily } : {}),
        ...(span.italic !== undefined ? { italic: span.italic } : {}),
        ...(span.fontWeight !== undefined ? { fontWeight: span.fontWeight } : {}),
        ...(span.fontSizePx !== undefined ? { fontSizePx: span.fontSizePx } : {}),
        ...(span.fill !== undefined ? { fill: span.fill } : {}),
      },
    });
    cursor = span.end;
  }
  if (cursor < text.length) {
    runs.push({ text: text.slice(cursor) });
  }
  return { version: 1, blocks: [{ id, runs }] };
}

export function textDocumentFromString(text: string, id = 'text-block-1'): TextDocumentV1 {
  return { version: 1, blocks: [{ id, runs: [{ text }] }] };
}

export function textDocumentToString(document: TextDocumentV1): string {
  return document.blocks.map((block) => block.runs.map((run) => run.text).join('')).join('\n');
}
