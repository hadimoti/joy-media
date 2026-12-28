import {
  buildTextDocumentWithHighlights,
  canonicalizeContentFontFamily,
  DEFAULT_TEXT_STYLE_V1,
  estimateCenteredTextTopY,
  isContentFontFamily,
  textDocumentFromString,
  textDocumentToString,
  textTemplateById,
  type JoyProjectV1,
  type TextFillV1,
  type TextHighlightSpanV1,
  type TextShadowV1,
} from '@joy-media/project-schema';

export type TextContentEditResult =
  | { readonly ok: true; readonly document: JoyProjectV1 }
  | {
      readonly ok: false;
      readonly error: { readonly code: string; readonly message: string };
    };

/** Compile the existing text.setContent operation for any host with a confirmed document. */
export function compileTextContentEdit(
  project: JoyProjectV1,
  { objectId, content }: { readonly objectId: string; readonly content: string },
): TextContentEditResult {
  const object = Object.hasOwn(project.visualObjects, objectId)
    ? project.visualObjects[objectId]
    : undefined;
  if (object?.kind !== 'text') {
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TEXT_OBJECT_UNKNOWN',
        message: `text object "${objectId}" does not exist`,
      },
    };
  }
  if (content.trim().length === 0 || content.length > 500) {
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TEXT_CONTENT_INVALID',
        message: 'text content must be non-empty and at most 500 characters',
      },
    };
  }
  return {
    ok: true,
    document: {
      ...project,
      visualObjects: {
        ...project.visualObjects,
        [objectId]: {
          ...object,
          text: content,
          textDocument: textDocumentFromString(content, `${objectId}-block`),
        },
      },
    },
  };
}

export interface TextStyleEditOperation {
  readonly objectId: string;
  readonly fontSizePx?: number;
  readonly color?: string;
  readonly fill?: TextFillV1;
  readonly fontFamily?: string;
  readonly fontWeight?: number;
  readonly italic?: boolean;
  readonly maxWidthPx?: number;
  readonly shadow?: TextShadowV1 | null;
  readonly accentWord?: string;
  readonly accentColor?: string;
  readonly accentFontFamily?: string;
  readonly accentItalic?: boolean;
  readonly accentFontWeight?: number;
  readonly accentFontSizePx?: number;
  readonly accentFill?: TextFillV1;
  readonly highlightSpans?: readonly TextHighlightSpanV1[];
  readonly xPx?: number;
  readonly yPx?: number;
  readonly anchorY?: 'center' | 'top';
}

const HEX_COLOR_RE = /^#(?:[\da-f]{3}|[\da-f]{6})$/iu;

function isValidTextFill(fill: TextFillV1): boolean {
  if (fill.kind === 'solid') {
    return typeof fill.color === 'string' && HEX_COLOR_RE.test(fill.color);
  }
  if (
    fill.kind !== 'linear-gradient' ||
    typeof fill.angleDeg !== 'number' ||
    !Number.isFinite(fill.angleDeg) ||
    Math.abs(fill.angleDeg) > 3600 ||
    !Array.isArray(fill.stops) ||
    fill.stops.length < 2 ||
    fill.stops.length > 8
  ) {
    return false;
  }
  return fill.stops.every(
    (stop) =>
      typeof stop.offset === 'number' &&
      Number.isFinite(stop.offset) &&
      stop.offset >= 0 &&
      stop.offset <= 1 &&
      typeof stop.color === 'string' &&
      HEX_COLOR_RE.test(stop.color),
  );
}

function isValidShadow(shadow: TextShadowV1): boolean {
  return (
    typeof shadow.color === 'string' &&
    /^#(?:[\da-f]{3}|[\da-f]{6})$/iu.test(shadow.color) &&
    Number.isFinite(shadow.offsetX) &&
    Math.abs(shadow.offsetX) <= 512 &&
    Number.isFinite(shadow.offsetY) &&
    Math.abs(shadow.offsetY) <= 512 &&
    Number.isFinite(shadow.blurPx) &&
    shadow.blurPx >= 0 &&
    shadow.blurPx <= 512 &&
    Number.isFinite(shadow.opacity) &&
    shadow.opacity >= 0 &&
    shadow.opacity <= 1
  );
}

/** Compile the bounded native title style edit for any host with a confirmed document. */
export function compileTextStyleEdit(
  project: JoyProjectV1,
  operation: TextStyleEditOperation,
): TextContentEditResult {
  const object = Object.hasOwn(project.visualObjects, operation.objectId)
    ? project.visualObjects[operation.objectId]
    : undefined;
  if (object?.kind !== 'text') {
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TEXT_OBJECT_UNKNOWN',
        message: `text object "${operation.objectId}" does not exist`,
      },
    };
  }
  const hasAnyControl =
    operation.fontSizePx !== undefined ||
    operation.color !== undefined ||
    operation.fill !== undefined ||
    operation.fontFamily !== undefined ||
    operation.fontWeight !== undefined ||
    operation.italic !== undefined ||
    operation.maxWidthPx !== undefined ||
    operation.shadow !== undefined ||
    operation.accentWord !== undefined ||
    operation.accentColor !== undefined ||
    operation.accentFontFamily !== undefined ||
    operation.accentItalic !== undefined ||
    operation.accentFontWeight !== undefined ||
    operation.accentFontSizePx !== undefined ||
    operation.accentFill !== undefined ||
    operation.highlightSpans !== undefined ||
    operation.xPx !== undefined ||
    operation.yPx !== undefined;
  if (!hasAnyControl) {
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TEXT_STYLE_INVALID',
        message:
          'text style requires at least one of fontSizePx, color, fill, fontFamily, fontWeight, italic, maxWidthPx, shadow, accentWord, accentFill, highlightSpans, xPx, or yPx',
      },
    };
  }
  if (
    operation.fontSizePx !== undefined &&
    (!Number.isInteger(operation.fontSizePx) ||
      operation.fontSizePx < 8 ||
      operation.fontSizePx > 512)
  ) {
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TEXT_STYLE_INVALID',
        message: 'fontSizePx must be an integer from 8 to 512 px',
      },
    };
  }
  if (operation.color !== undefined && !HEX_COLOR_RE.test(operation.color)) {
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TEXT_STYLE_INVALID',
        message: 'color must be a #RGB or #RRGGBB hex string',
      },
    };
  }
  if (operation.fill !== undefined && !isValidTextFill(operation.fill)) {
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TEXT_STYLE_INVALID',
        message: 'fill must be a valid solid or linear-gradient (2..8 hex stops)',
      },
    };
  }
  if (operation.accentFill !== undefined && !isValidTextFill(operation.accentFill)) {
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TEXT_STYLE_INVALID',
        message: 'accentFill must be a valid solid or linear-gradient (2..8 hex stops)',
      },
    };
  }
  let resolvedAccentFontFamily: string | undefined;
  if (operation.accentFontFamily !== undefined) {
    const canonical = canonicalizeContentFontFamily(operation.accentFontFamily);
    if (!isContentFontFamily(canonical)) {
      return {
        ok: false,
        error: {
          code: 'JOY_CODE_TEXT_STYLE_INVALID',
          message: `Unsupported accentFontFamily "${operation.accentFontFamily}"`,
        },
      };
    }
    resolvedAccentFontFamily = canonical;
  }
  if (
    operation.accentFontWeight !== undefined &&
    (!Number.isInteger(operation.accentFontWeight) ||
      operation.accentFontWeight < 100 ||
      operation.accentFontWeight > 900)
  ) {
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TEXT_STYLE_INVALID',
        message: 'accentFontWeight must be an integer from 100 to 900',
      },
    };
  }
  if (
    operation.accentFontSizePx !== undefined &&
    (!Number.isInteger(operation.accentFontSizePx) ||
      operation.accentFontSizePx < 8 ||
      operation.accentFontSizePx > 512)
  ) {
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TEXT_STYLE_INVALID',
        message: 'accentFontSizePx must be an integer from 8 to 512 px',
      },
    };
  }
  let resolvedFontFamily: string | undefined;
  if (operation.fontFamily !== undefined) {
    const canonical = canonicalizeContentFontFamily(operation.fontFamily);
    if (!isContentFontFamily(canonical)) {
      return {
        ok: false,
        error: {
          code: 'JOY_CODE_TEXT_STYLE_INVALID',
          message: `Unsupported fontFamily "${operation.fontFamily}" (use e.g. "Inter Variable", "Vazirmatn Variable", "Noto Sans Arabic", "Noto Naskh Arabic", or "system-ui")`,
        },
      };
    }
    resolvedFontFamily = canonical;
  }
  if (
    operation.fontWeight !== undefined &&
    (!Number.isInteger(operation.fontWeight) ||
      operation.fontWeight < 100 ||
      operation.fontWeight > 900)
  ) {
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TEXT_STYLE_INVALID',
        message: 'fontWeight must be an integer from 100 to 900',
      },
    };
  }
  if (
    operation.maxWidthPx !== undefined &&
    (!Number.isFinite(operation.maxWidthPx) ||
      operation.maxWidthPx < 16 ||
      operation.maxWidthPx > 8192)
  ) {
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TEXT_STYLE_INVALID',
        message: 'maxWidthPx must be a number from 16 to 8192 px',
      },
    };
  }
  if (
    operation.shadow !== undefined &&
    operation.shadow !== null &&
    !isValidShadow(operation.shadow)
  ) {
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TEXT_STYLE_INVALID',
        message:
          'shadow requires valid hex color, offsetX/offsetY (-512..512), blurPx (0..512), and opacity (0..1)',
      },
    };
  }
  if (
    operation.xPx !== undefined &&
    (!Number.isFinite(operation.xPx) || Math.abs(operation.xPx) > 100_000)
  ) {
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TEXT_STYLE_INVALID',
        message: 'xPx must be a finite number between -100000 and 100000',
      },
    };
  }
  if (
    operation.yPx !== undefined &&
    (!Number.isFinite(operation.yPx) || Math.abs(operation.yPx) > 100_000)
  ) {
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TEXT_STYLE_INVALID',
        message: 'yPx must be a finite number between -100000 and 100000',
      },
    };
  }

  let nextTextDocument = object.textDocument;
  if (
    operation.accentWord !== undefined ||
    operation.highlightSpans !== undefined ||
    operation.accentColor !== undefined ||
    operation.accentFontFamily !== undefined ||
    operation.accentItalic !== undefined ||
    operation.accentFontWeight !== undefined ||
    operation.accentFontSizePx !== undefined ||
    operation.accentFill !== undefined
  ) {
    let normalizedHighlightSpans: readonly TextHighlightSpanV1[] | undefined;
    if (operation.highlightSpans !== undefined) {
      normalizedHighlightSpans = [];
      const nextSpans: TextHighlightSpanV1[] = [];
      for (const span of operation.highlightSpans) {
        if (span.fill !== undefined && !isValidTextFill(span.fill)) {
          return {
            ok: false,
            error: {
              code: 'JOY_CODE_TEXT_STYLE_INVALID',
              message: 'highlightSpans[].fill must be a valid solid or linear-gradient fill',
            },
          };
        }
        if (
          span.fontWeight !== undefined &&
          (!Number.isInteger(span.fontWeight) || span.fontWeight < 100 || span.fontWeight > 900)
        ) {
          return {
            ok: false,
            error: {
              code: 'JOY_CODE_TEXT_STYLE_INVALID',
              message: 'highlightSpans[].fontWeight must be an integer from 100 to 900',
            },
          };
        }
        if (
          span.fontSizePx !== undefined &&
          (!Number.isInteger(span.fontSizePx) || span.fontSizePx < 8 || span.fontSizePx > 512)
        ) {
          return {
            ok: false,
            error: {
              code: 'JOY_CODE_TEXT_STYLE_INVALID',
              message: 'highlightSpans[].fontSizePx must be an integer from 8 to 512 px',
            },
          };
        }
        if (span.fontFamily !== undefined) {
          const canonical = canonicalizeContentFontFamily(span.fontFamily);
          if (!isContentFontFamily(canonical)) {
            return {
              ok: false,
              error: {
                code: 'JOY_CODE_TEXT_STYLE_INVALID',
                message: `Unsupported highlightSpans[].fontFamily "${span.fontFamily}"`,
              },
            };
          }
          nextSpans.push({ ...span, fontFamily: canonical });
        } else {
          nextSpans.push(span);
        }
      }
      normalizedHighlightSpans = nextSpans;
    }
    const plainText =
      object.textDocument !== undefined
        ? textDocumentToString(object.textDocument)
        : (object.text ?? '');
    const blockId = object.textDocument?.blocks[0]?.id ?? `${operation.objectId}-block`;
    try {
      nextTextDocument = buildTextDocumentWithHighlights(plainText, blockId, {
        ...(operation.accentWord === undefined ? {} : { accentWord: operation.accentWord }),
        ...(operation.accentColor === undefined ? {} : { accentColor: operation.accentColor }),
        ...(resolvedAccentFontFamily === undefined
          ? {}
          : { accentFontFamily: resolvedAccentFontFamily }),
        ...(operation.accentItalic === undefined ? {} : { accentItalic: operation.accentItalic }),
        ...(operation.accentFontWeight === undefined
          ? {}
          : { accentFontWeight: operation.accentFontWeight }),
        ...(operation.accentFontSizePx === undefined
          ? {}
          : { accentFontSizePx: operation.accentFontSizePx }),
        ...(operation.accentFill === undefined ? {} : { accentFill: operation.accentFill }),
        ...(normalizedHighlightSpans === undefined
          ? {}
          : { highlightSpans: normalizedHighlightSpans }),
      });
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'JOY_CODE_TEXT_STYLE_INVALID',
          message: error instanceof Error ? error.message : 'invalid highlight spans',
        },
      };
    }
  }

  const nextStyle = {
    ...DEFAULT_TEXT_STYLE_V1,
    ...object.textStyle,
    ...(operation.fontSizePx === undefined ? {} : { fontSizePx: operation.fontSizePx }),
    ...(operation.italic === undefined ? {} : { italic: operation.italic }),
    ...(operation.fill !== undefined
      ? { fill: operation.fill }
      : operation.color === undefined
        ? {}
        : { fill: { kind: 'solid' as const, color: operation.color } }),
    ...(resolvedFontFamily === undefined ? {} : { fontFamily: resolvedFontFamily }),
    ...(operation.fontWeight === undefined ? {} : { fontWeight: operation.fontWeight }),
    ...(operation.maxWidthPx === undefined ? {} : { maxWidth: operation.maxWidthPx }),
    ...(operation.shadow === undefined || operation.shadow === null
      ? {}
      : { shadow: operation.shadow }),
  };
  if (operation.shadow === null) {
    delete (nextStyle as { shadow?: TextShadowV1 }).shadow;
  }

  const resolvedText =
    nextTextDocument !== undefined ? textDocumentToString(nextTextDocument) : (object.text ?? '');
  const resolvedY =
    operation.yPx === undefined
      ? undefined
      : operation.anchorY === 'top'
        ? operation.yPx
        : estimateCenteredTextTopY(
            operation.yPx,
            resolvedText,
            nextStyle.fontSizePx,
            nextStyle.lineHeight ?? 1.25,
            nextStyle.maxWidth,
          );

  return {
    ok: true,
    document: {
      ...project,
      visualObjects: {
        ...project.visualObjects,
        [operation.objectId]: {
          ...object,
          ...(nextTextDocument === undefined ? {} : { textDocument: nextTextDocument }),
          textStyle: nextStyle,
          ...(operation.xPx === undefined && resolvedY === undefined
            ? {}
            : {
                transform: {
                  ...object.transform,
                  ...(operation.xPx === undefined ? {} : { x: operation.xPx }),
                  ...(resolvedY === undefined ? {} : { y: resolvedY }),
                },
              }),
        },
      },
    },
  };
}

/** Change catalog styling while preserving the existing document and operator copy. */
export function compileTextTemplateEdit(
  project: JoyProjectV1,
  { objectId, templateId }: { readonly objectId: string; readonly templateId: string },
): TextContentEditResult {
  const object = Object.hasOwn(project.visualObjects, objectId)
    ? project.visualObjects[objectId]
    : undefined;
  if (object?.kind !== 'text')
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TEXT_OBJECT_UNKNOWN',
        message: 'The text template target does not exist.',
      },
    };
  const template = textTemplateById(templateId);
  if (template === undefined)
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TEXT_TEMPLATE_UNKNOWN',
        message: 'The text template is not in the catalog.',
      },
    };
  return {
    ok: true,
    document: {
      ...project,
      visualObjects: {
        ...project.visualObjects,
        [objectId]: {
          ...object,
          text:
            object.textDocument === undefined
              ? (object.text ?? template.sample)
              : textDocumentToString(object.textDocument),
          textDocument:
            object.textDocument ??
            (object.text === undefined
              ? template.document
              : textDocumentFromString(object.text, objectId + '-block')),
          textStyle: template.style,
        },
      },
    },
  };
}
