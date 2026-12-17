import type { TimeUs } from '@joy-media/project-schema';
import { APP_MENU_GROUPS, type AppMenuActionId, type AppMenuItem } from './app-menu.js';

export interface EphemeralEditorState {
  readonly selectedIds: readonly string[];
  readonly playheadUs: TimeUs;
}

export const EMPTY_EDITOR_STATE: EphemeralEditorState = { selectedIds: [], playheadUs: 0 };

/** One command-palette entry. Every menu action is one entry, under the same id. */
export interface EditorAction {
  readonly id: AppMenuActionId;
  readonly title: string;
  readonly shortcut: string;
  readonly item: AppMenuItem;
}

/**
 * The palette list is built from the menu catalog, so every menu action is in the
 * palette. An id that sits in two menus (Delete is in Edit and Clip) appears once.
 */
export function paletteActionsFromMenu(): readonly EditorAction[] {
  const seen = new Map<AppMenuActionId, EditorAction>();
  for (const group of APP_MENU_GROUPS) {
    for (const item of group.items) {
      if (seen.has(item.id)) continue;
      seen.set(item.id, {
        id: item.id,
        title: item.label,
        shortcut: item.shortcut ?? '',
        item,
      });
    }
  }
  return [...seen.values()];
}

export const EDITOR_ACTIONS: readonly EditorAction[] = paletteActionsFromMenu();

function actionMatchRank(action: EditorAction, needle: string): number {
  const title = action.title.toLowerCase();
  if (title === needle) return 0;
  if (title.startsWith(needle)) return 1;
  const keywords = (action.item.keywords ?? []).map((kw) => kw.toLowerCase());
  if (keywords.some((kw) => kw === needle)) return 2;
  if (title.includes(needle)) return 3;
  if (keywords.some((kw) => kw.includes(needle))) return 4;
  return -1;
}

export function searchActions(query: string): readonly EditorAction[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return EDITOR_ACTIONS;
  return EDITOR_ACTIONS.map((action, index) => ({
    action,
    index,
    rank: actionMatchRank(action, needle),
  }))
    .filter((entry) => entry.rank >= 0)
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map((entry) => entry.action);
}

interface SpeedTimelineClip {
  readonly id: string;
  readonly kind: string;
}

/**
 * Whether Clip > Speed applies to the selection. The Inspector's Speed tab exists only
 * for a video clip, and it follows the first selected id that the timeline holds, so
 * this uses the same rule.
 */
export function selectedClipSupportsSpeed(
  timelineProject: {
    readonly compositions: Readonly<
      Record<
        string,
        { readonly tracks: readonly { readonly clips: readonly SpeedTimelineClip[] }[] }
      >
    >;
  },
  selectedIds: readonly string[],
): boolean {
  for (const clipId of selectedIds) {
    for (const composition of Object.values(timelineProject.compositions)) {
      for (const track of composition.tracks) {
        const clip = track.clips.find((candidate) => candidate.id === clipId);
        if (clip !== undefined) return clip.kind === 'video';
      }
    }
  }
  return false;
}
