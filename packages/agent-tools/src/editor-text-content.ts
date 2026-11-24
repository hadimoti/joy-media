import { textDocumentFromString, type JoyProjectV1 } from '@joy-media/project-schema';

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
