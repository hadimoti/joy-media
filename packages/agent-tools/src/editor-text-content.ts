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
  readonly fontFamily?: string;
  readonly fontWeight?: number;
  readonly maxWidthPx?: number;
  readonly shadow?: TextShadowV1 | null;
  readonly accentWord?: string;
  readonly accentColor?: string;
  readonly highlightSpans?: readonly TextHighlightSpanV1[];
  readonly xPx?: number;
  readonly yPx?: number;
  readonly anchorY?: 'center' | 'top';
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
    operation.fontFamily !== undefined ||
    operation.fontWeight !== undefined ||
    operation.maxWidthPx !== undefined ||
    operation.shadow !== undefined ||
    operation.accentWord !== undefined ||
    operation.accentColor !== undefined ||
    operation.highlightSpans !== undefined ||
    operation.xPx !== undefined ||
    operation.yPx !== undefined;
  if (!hasAnyControl) {
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TEXT_STYLE_INVALID',
        message:
          'text style requires at least one of fontSizePx, color, fontFamily, fontWeight, maxWidthPx, shadow, accentWord, highlightSpans, xPx, or yPx',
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
  if (operation.color !== undefined && !/^#(?:[\da-f]{3}|[\da-f]{6})$/iu.test(operation.color)) {
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TEXT_STYLE_INVALID',
        message: 'color must be a #RGB or #RRGGBB hex string',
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
    operation.accentColor !== undefined
  ) {
    const plainText =
      object.textDocument !== undefined
        ? textDocumentToString(object.textDocument)
        : (object.text ?? '');
    const blockId = object.textDocument?.blocks[0]?.id ?? `${operation.objectId}-block`;
    try {
      nextTextDocument = buildTextDocumentWithHighlights(plainText, blockId, {
        ...(operation.accentWord === undefined ? {} : { accentWord: operation.accentWord }),
        ...(operation.accentColor === undefined ? {} : { accentColor: operation.accentColor }),
        ...(operation.highlightSpans === undefined
          ? {}
          : { highlightSpans: operation.highlightSpans }),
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
    ...(operation.color === undefined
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
