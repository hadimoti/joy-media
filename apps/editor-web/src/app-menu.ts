import { PANEL_IDS, type PanelId } from './workspace.js';
import {
  PANEL_INTENT_ORDER,
  PANEL_METADATA,
  panelsForIntent,
  type PanelIntent,
} from './panel-metadata.js';

export type AppMenuActionId =
  | 'file.projects'
  | 'file.projectImport'
  | 'file.projectExport'
  | 'file.applyCliEditPlan'
  | 'file.savedProjectTitle'
  | 'file.export'
  | 'edit.undo'
  | 'edit.redo'
  | 'edit.commandPalette'
  | 'edit.assetLibrarySettings'
  | 'clip.split'
  | 'clip.duplicate'
  | 'clip.copy'
  | 'clip.cut'
  | 'clip.paste'
  | 'clip.delete'
  | 'clip.speed'
  | 'snapping.toggle'
  | 'agent.open'
  | 'agent.active'
  | 'agent.executionMode'
  | 'agent.stop'
  | 'agent.showTarget'
  | 'agent.follow'
  | 'agent.localBridges'
  | 'agent.settings'
  | 'view.fullscreen'
  | 'view.keyboardShortcuts'
  | 'window.focusNextPanel'
  | 'window.resetWorkspace'
  | 'window.minimize'
  | 'window.maximize'
  | 'window.close'
  | `view.panel.${PanelId}`
  | `window.panel.${PanelId}`;

export interface AppMenuItem {
  readonly id: AppMenuActionId;
  readonly label: string;
  readonly shortcut?: string;
  readonly keywords?: readonly string[];
  readonly separatorAfter?: boolean;
  readonly disabled?: boolean;
  readonly section?: PanelIntent;
}

export interface AppMenuGroup {
  readonly id: 'file' | 'edit' | 'clip' | 'agent' | 'view' | 'window';
  readonly label: string;
  readonly items: readonly AppMenuItem[];
}

const WINDOW_PANELS = [
  'media',
  'monitor',
  'timeline',
  'inspector',
] as const satisfies readonly PanelId[];

function panelViewItems(): readonly AppMenuItem[] {
  return PANEL_INTENT_ORDER.flatMap((intent) =>
    panelsForIntent(intent).map((entry) => ({
      id: `view.panel.${entry.id}` as const,
      label: entry.label,
      section: intent,
    })),
  );
}

function windowPanelItems(): readonly AppMenuItem[] {
  return WINDOW_PANELS.map((panelId) => ({
    id: `window.panel.${panelId}` as const,
    label: `Focus ${PANEL_METADATA.find((entry) => entry.id === panelId)?.label ?? panelId}`,
  }));
}

/** Adobe-style menubar catalog — labels are the discoverability surface. */
export const APP_MENU_GROUPS: readonly AppMenuGroup[] = [
  {
    id: 'file',
    label: 'File',
    items: [
      { id: 'file.projects', label: 'Projects Library…', separatorAfter: true },
      { id: 'file.projectImport', label: 'Import Editable Project…' },
      { id: 'file.projectExport', label: 'Export Editable Project…', separatorAfter: true },
      { id: 'file.applyCliEditPlan', label: 'Apply CLI edit plan…' },
      { id: 'file.savedProjectTitle', label: 'Saved project title…' },
      {
        id: 'file.export',
        label: 'Export',
        keywords: ['export mp4', 'export png', 'mp4', 'png', 'render', 'deliver'],
        separatorAfter: true,
      },
    ],
  },
  {
    id: 'edit',
    label: 'Edit',
    items: [
      { id: 'edit.undo', label: 'Undo', shortcut: 'Ctrl+Z' },
      { id: 'edit.redo', label: 'Redo', shortcut: 'Ctrl+Y', separatorAfter: true },
      { id: 'clip.cut', label: 'Cut', shortcut: 'Ctrl+X' },
      { id: 'clip.copy', label: 'Copy', shortcut: 'Ctrl+C' },
      { id: 'clip.paste', label: 'Paste', shortcut: 'Ctrl+V', separatorAfter: true },
      { id: 'clip.delete', label: 'Delete', shortcut: 'Del', separatorAfter: true },
      { id: 'snapping.toggle', label: 'Toggle Snapping', shortcut: 'N' },
      { id: 'edit.commandPalette', label: 'Command Palette…', shortcut: 'Ctrl+K' },
      { id: 'edit.assetLibrarySettings', label: 'Asset Library Folder…', separatorAfter: true },
    ],
  },
  {
    id: 'clip',
    label: 'Clip',
    items: [
      { id: 'clip.split', label: 'Split at Playhead', shortcut: 'S' },
      { id: 'clip.duplicate', label: 'Duplicate Clip', shortcut: 'Ctrl+D' },
      { id: 'clip.delete', label: 'Delete', shortcut: 'Del', separatorAfter: true },
      { id: 'clip.speed', label: 'Speed…' },
    ],
  },
  {
    id: 'agent',
    label: 'Joy Code',
    items: [
      { id: 'agent.open', label: 'Open Joy Code', separatorAfter: true },
      { id: 'agent.active', label: 'Built-in JOY Agent Engine', disabled: true },
      { id: 'agent.showTarget', label: 'Show target' },
      { id: 'agent.follow', label: 'Follow target' },
      { id: 'agent.executionMode', label: 'Execution Mode…', separatorAfter: true },
      { id: 'agent.stop', label: 'Stop active run' },
      {
        id: 'agent.localBridges',
        label: 'Local Bridges (Strata & WanGP)…',
        keywords: [
          'strata',
          'wangp',
          'local llm',
          'local models',
          'local visual',
          'open-weight',
          'runway',
          'kling',
        ],
      },
      { id: 'agent.settings', label: 'Joy Code Settings…' },
    ],
  },
  {
    id: 'view',
    label: 'View',
    items: [
      {
        id: 'view.fullscreen',
        label: 'Toggle Full Screen',
        shortcut: 'F11',
      },
      {
        id: 'view.keyboardShortcuts',
        label: 'Keyboard Shortcuts',
        shortcut: '?',
        keywords: ['shortcuts', 'hotkeys', 'keys'],
        separatorAfter: true,
      },
      ...panelViewItems(),
    ],
  },
  {
    id: 'window',
    label: 'Window',
    items: [
      {
        id: 'window.focusNextPanel',
        label: 'Focus next panel',
        shortcut: 'F6',
        keywords: ['cycle panel', 'focus panel', 'f6'],
      },
      {
        id: 'window.resetWorkspace',
        label: 'Reset Workspace',
        keywords: ['reset layout', 'restore workspace', 'default layout'],
        separatorAfter: true,
      },
      { id: 'window.minimize', label: 'Minimize', shortcut: 'Ctrl+M' },
      { id: 'window.maximize', label: 'Zoom / Maximize' },
      { id: 'window.close', label: 'Close Window', shortcut: 'Alt+F4', separatorAfter: true },
      ...windowPanelItems(),
    ],
  },
];

export function isPanelMenuAction(
  id: string,
): id is `view.panel.${PanelId}` | `window.panel.${PanelId}` {
  return id.startsWith('view.panel.') || id.startsWith('window.panel.');
}

export function panelIdFromMenuAction(id: string): PanelId | undefined {
  if (!isPanelMenuAction(id)) return undefined;
  const panelId = id.slice(id.indexOf('panel.') + 'panel.'.length) as PanelId;
  return PANEL_IDS.includes(panelId) ? panelId : undefined;
}
