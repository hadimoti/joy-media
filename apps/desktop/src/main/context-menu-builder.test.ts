import { describe, expect, it } from 'vitest';
import { buildContextMenuDescriptors } from './context-menu-builder.js';

describe('buildContextMenuDescriptors', () => {
  it('shows Paste and edit commands for editable API/token input boxes', () => {
    const items = buildContextMenuDescriptors({
      isEditable: true,
      selectionText: '',
      linkURL: '',
      editFlags: { canCut: false, canCopy: false, canPaste: true, canSelectAll: true },
    });
    expect(items).toEqual([
      { label: 'Cut', role: 'cut', enabled: false },
      { label: 'Copy', role: 'copy', enabled: false },
      { label: 'Paste', role: 'paste', enabled: true },
      { type: 'separator' },
      { label: 'Select All', role: 'selectAll', enabled: true },
    ]);
  });

  it('shows Copy link when a Telegram pairing link is selected', () => {
    const url = 'https://t.me/joymedia_test_bot?start=pair_abc123';
    const items = buildContextMenuDescriptors({
      isEditable: false,
      selectionText: url,
      linkURL: '',
      editFlags: { canCopy: true, canSelectAll: true },
    });
    expect(items).toEqual([
      { label: 'Copy link', action: 'copy-link', copyText: url, enabled: true },
      { label: 'Select All', role: 'selectAll', enabled: true },
    ]);
  });

  it('shows Select All and deactivated Copy when nothing is selected in a read-only link box', () => {
    const items = buildContextMenuDescriptors({
      isEditable: false,
      selectionText: '',
      linkURL: '',
      editFlags: { canCopy: false, canSelectAll: true },
    });
    expect(items).toEqual([
      { label: 'Select All', role: 'selectAll', enabled: true },
      { label: 'Copy', role: 'copy', enabled: false },
    ]);
  });
});
