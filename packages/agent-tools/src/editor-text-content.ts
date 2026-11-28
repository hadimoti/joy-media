import {
  DEFAULT_TEXT_STYLE_V1,
  textDocumentFromString,
  textDocumentToString,
  textTemplateById,
  type JoyProjectV1,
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
  if (
    (operation.fontSizePx === undefined && operation.color === undefined) ||
    (operation.fontSizePx !== undefined &&
      (!Number.isInteger(operation.fontSizePx) ||
        operation.fontSizePx < 8 ||
        operation.fontSizePx > 512)) ||
    (operation.color !== undefined && !/^#(?:[\da-f]{3}|[\da-f]{6})$/iu.test(operation.color))
  ) {
    return {
      ok: false,
      error: {
        code: 'JOY_CODE_TEXT_STYLE_INVALID',
        message: 'text style requires a font size from 8 to 512 px and/or a #RGB or #RRGGBB color',
      },
    };
  }

  return {
    ok: true,
    document: {
      ...project,
      visualObjects: {
        ...project.visualObjects,
        [operation.objectId]: {
          ...object,
          textStyle: {
            ...DEFAULT_TEXT_STYLE_V1,
            ...object.textStyle,
            ...(operation.fontSizePx === undefined ? {} : { fontSizePx: operation.fontSizePx }),
            ...(operation.color === undefined
              ? {}
              : { fill: { kind: 'solid' as const, color: operation.color } }),
          },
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
