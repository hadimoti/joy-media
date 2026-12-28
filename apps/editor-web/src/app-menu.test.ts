import { describe, expect, it } from 'vitest';
import { APP_MENU_GROUPS, panelIdFromMenuAction, isPanelMenuAction } from './app-menu.js';
import { searchActions } from './editor-state.js';

describe('app-menu catalog', () => {
  it('puts every menu action id in the command palette', () => {
    const menuIds = APP_MENU_GROUPS.flatMap((group) => group.items.map((item) => item.id));
    // searchActions('') is the list the palette renders, so the check reads the real list.
    const paletteIds = searchActions('').map((action) => action.id);
    expect(menuIds.filter((id) => !paletteIds.includes(id))).toEqual([]);
    // Each id appears once in the palette, even when two menus share it.
    expect(new Set(paletteIds).size).toBe(paletteIds.length);
  });

  it('does not offer a shell reading direction toggle', () => {
    const ids = APP_MENU_GROUPS.flatMap((group) => group.items.map((item) => String(item.id)));
    for (const id of ['view.direction.system', 'view.direction.ltr', 'view.direction.rtl']) {
      expect(ids).not.toContain(id);
      expect(searchActions('').map((action) => String(action.id))).not.toContain(id);
    }
  });

  it('lists the command palette once, under Edit', () => {
    const paletteItems = APP_MENU_GROUPS.flatMap((group) =>
      group.items
        .filter((item) => item.label === 'Command Palette…')
        .map((item) => [group.id, item.id]),
    );
    expect(paletteItems).toEqual([['edit', 'edit.commandPalette']]);
  });

  it('builds the Clip menu from the clip commands that exist, with Delete shared with Edit', () => {
    const clip = APP_MENU_GROUPS.find((group) => group.id === 'clip');
    expect(clip?.items.map((item) => item.label)).toEqual([
      'Split at Playhead',
      'Duplicate Clip',
      'Delete',
      'Speed…',
    ]);
    const edit = APP_MENU_GROUPS.find((group) => group.id === 'edit');
    expect(edit?.items.map((item) => item.label)).toContain('Delete');
    expect(clip?.items.map((item) => item.label)).not.toContain('Cut');
    expect(clip?.items.find((item) => item.label === 'Delete')?.id).toBe('clip.delete');
    expect(edit?.items.find((item) => item.label === 'Delete')?.id).toBe('clip.delete');
  });

  it('lists Cut, Copy, Paste and Toggle Snapping in the Edit menu with their shortcuts', () => {
    const edit = APP_MENU_GROUPS.find((group) => group.id === 'edit');
    const entry = (label: string) => edit?.items.find((item) => item.label === label);
    expect(entry('Cut')).toMatchObject({ id: 'clip.cut', shortcut: 'Ctrl+X' });
    expect(entry('Copy')).toMatchObject({ id: 'clip.copy', shortcut: 'Ctrl+C' });
    expect(entry('Paste')).toMatchObject({ id: 'clip.paste', shortcut: 'Ctrl+V' });
    expect(entry('Toggle Snapping')).toMatchObject({ id: 'snapping.toggle', shortcut: 'N' });
  });

  it('puts the clipboard and snapping commands in the command palette', () => {
    expect(searchActions('').map((action) => action.id)).toEqual(
      expect.arrayContaining(['clip.cut', 'clip.copy', 'clip.paste', 'snapping.toggle']),
    );
    expect(searchActions('snapping')).toMatchObject([
      { id: 'snapping.toggle', title: 'Toggle Snapping', shortcut: 'N' },
    ]);
  });

  it('finds palette entries by menu label', () => {
    expect(searchActions('split')).toMatchObject([
      { id: 'clip.split', title: 'Split at Playhead', shortcut: 'S' },
    ]);
  });

  it('exposes Adobe-style top-level menus', () => {
    expect(APP_MENU_GROUPS.map((group) => group.id)).toEqual([
      'file',
      'edit',
      'clip',
      'agent',
      'view',
      'window',
    ]);
  });

  it('includes Projects Library under File', () => {
    const file = APP_MENU_GROUPS.find((group) => group.id === 'file');
    expect(file?.items.some((item) => item.id === 'file.projects')).toBe(true);
  });

  it('includes Apply CLI edit plan under File', () => {
    const file = APP_MENU_GROUPS.find((group) => group.id === 'file');
    expect(file?.items).toContainEqual({
      id: 'file.applyCliEditPlan',
      label: 'Apply CLI edit plan…',
    });
  });

  it('includes Saved project title under File next to Apply CLI edit plan', () => {
    const file = APP_MENU_GROUPS.find((group) => group.id === 'file');
    const ids = file?.items.map((item) => item.id) ?? [];
    expect(file?.items).toContainEqual({
      id: 'file.savedProjectTitle',
      label: 'Saved project title…',
    });
    expect(ids.indexOf('file.savedProjectTitle')).toBe(ids.indexOf('file.applyCliEditPlan') + 1);
  });

  it('omits account and sign-out actions from File', () => {
    const file = APP_MENU_GROUPS.find((group) => group.id === 'file');
    expect(file?.items.map((item) => item.id)).not.toContain('file.account');
    expect(file?.items.map((item) => item.id)).not.toContain('file.signOut');
  });

  it('keeps scoped activity commands in the Joy Code menu', () => {
    const agent = APP_MENU_GROUPS.find((group) => group.id === 'agent');
    expect(agent?.items.map((item) => item.label)).toEqual([
      'Open Joy Code',
      'Built-in JOY Agent Engine',
      'Show target',
      'Follow target',
      'Execution Mode…',
      'Stop active run',
      'Local Bridges (Strata & WanGP)…',
      'Joy Code Settings…',
    ]);
    expect(agent?.items.find((item) => item.id === 'agent.localBridges')?.keywords).toEqual(
      expect.arrayContaining(['strata', 'wangp', 'runway', 'kling']),
    );
  });

  it('parses panel focus actions', () => {
    expect(isPanelMenuAction('view.panel.timeline')).toBe(true);
    expect(panelIdFromMenuAction('view.panel.timeline')).toBe('timeline');
    expect(panelIdFromMenuAction('window.panel.media')).toBe('media');
    expect(panelIdFromMenuAction('edit.undo')).toBeUndefined();
  });

  it('does not expose Animate as a duplicate View or Window panel', () => {
    const menuItems = APP_MENU_GROUPS.filter(
      (group) => group.id === 'view' || group.id === 'window',
    ).flatMap((group) => group.items);

    expect(menuItems.map((item) => String(item.id))).not.toContain('view.panel.motion');
    expect(menuItems.map((item) => String(item.id))).not.toContain('window.panel.motion');
    expect(panelIdFromMenuAction('view.panel.motion')).toBeUndefined();
  });
});
