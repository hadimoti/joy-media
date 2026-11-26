import type { JoyProjectV1 } from '@joy-media/project-schema';
import { assertVisualObjectOwnerLocks } from '@joy-media/property-system';
import type { EditorPanelContextValue } from './editor-panel-context.js';

/** Resolve write authority from the live session; docked props can be stale. */
export function currentVisualObjectEditProject(
  context: EditorPanelContextValue | undefined,
  supplied: JoyProjectV1 | undefined,
  objectId: string,
): JoyProjectV1 | undefined {
  const visual = context?.session?.visualProject ?? supplied ?? context?.visualProject;
  if (visual === undefined) return undefined;
  const timeline = context?.session?.timelineProject ?? context?.timelineProject;
  assertVisualObjectOwnerLocks(
    { visual, ...(timeline === undefined ? {} : { timeline }) },
    objectId,
  );
  return visual;
}

/** Read-only display stays available even when editing an owner is blocked. */
export function visualObjectEditBlockReason(
  context: EditorPanelContextValue | undefined,
  supplied: JoyProjectV1 | undefined,
  objectId: string,
): string | undefined {
  try {
    currentVisualObjectEditProject(context, supplied, objectId);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
