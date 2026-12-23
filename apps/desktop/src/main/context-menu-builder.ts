export interface ContextMenuEditFlags {
  readonly canCut?: boolean;
  readonly canCopy?: boolean;
  readonly canPaste?: boolean;
  readonly canSelectAll?: boolean;
}

export interface ContextMenuInput {
  readonly isEditable: boolean;
  readonly selectionText: string;
  readonly linkURL: string;
  readonly editFlags: ContextMenuEditFlags;
}

export type ContextMenuDescriptor =
  | {
      readonly type: 'separator';
    }
  | {
      readonly label: string;
      readonly role: 'cut' | 'copy' | 'paste' | 'selectAll';
      readonly enabled: boolean;
    }
  | {
      readonly label: 'Copy link';
      readonly action: 'copy-link';
      readonly copyText: string;
      readonly enabled: true;
    };

const URL_SELECTION_RE = /^https?:\/\/\S+$/i;

/**
 * Pure builder for native Electron right-click context menus across inputs, links, and text.
 *
 * - Editable inputs/textareas (e.g. API key / BotFather token boxes, composer): Cut, Copy, Paste, Select All.
 * - Selected URL or `<a href>` link: Copy link + Select All.
 * - Selected non-URL text: Copy + Select All.
 * - Unselected text/read-only link boxes: Select All + Copy (disabled), plus Copy link if over an `<a href>`.
 */
export function buildContextMenuDescriptors(
  input: ContextMenuInput,
): readonly ContextMenuDescriptor[] {
  const trimmedSelection = input.selectionText.trim();
  const hasSelection = trimmedSelection.length > 0;
  const trimmedLink = input.linkURL.trim();
  const canSelectAll = input.editFlags.canSelectAll !== false;

  if (input.isEditable) {
    return [
      { label: 'Cut', role: 'cut', enabled: input.editFlags.canCut === true && hasSelection },
      { label: 'Copy', role: 'copy', enabled: input.editFlags.canCopy === true && hasSelection },
      { label: 'Paste', role: 'paste', enabled: input.editFlags.canPaste !== false },
      { type: 'separator' },
      { label: 'Select All', role: 'selectAll', enabled: canSelectAll },
    ];
  }

  if (hasSelection) {
    const linkTarget =
      trimmedLink.length > 0
        ? trimmedLink
        : URL_SELECTION_RE.test(trimmedSelection)
          ? trimmedSelection
          : '';
    if (linkTarget.length > 0) {
      return [
        { label: 'Copy link', action: 'copy-link', copyText: linkTarget, enabled: true },
        { label: 'Select All', role: 'selectAll', enabled: canSelectAll },
      ];
    }
    return [
      { label: 'Copy', role: 'copy', enabled: true },
      { label: 'Select All', role: 'selectAll', enabled: canSelectAll },
    ];
  }

  const items: ContextMenuDescriptor[] = [
    { label: 'Select All', role: 'selectAll', enabled: canSelectAll },
    { label: 'Copy', role: 'copy', enabled: false },
  ];
  if (trimmedLink.length > 0) {
    items.unshift({
      label: 'Copy link',
      action: 'copy-link',
      copyText: trimmedLink,
      enabled: true,
    });
  }
  return items;
}
