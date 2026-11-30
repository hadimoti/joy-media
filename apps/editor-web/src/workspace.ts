export const PANEL_IDS = [
  'media',
  'monitor',
  'timeline',
  'flow',
  'captions',
  'text',
  'inspector',
  'scene3d',
  'camera',
  'audio',
  'effects',
  'transitions',
  'color',
  'history',
  'diagnostics',
  'jobs',
  'agent',
  'workflows',
  'plugins',
  'templates',
  'shot-board',
] as const;
export type PanelId = (typeof PANEL_IDS)[number];

/** The professional default surface; specialist panels remain available from View on demand. */
export const CORE_WORKSPACE_PANELS = [
  'media',
  'effects',
  'inspector',
  'scene3d',
  'agent',
  'timeline',
  'flow',
  'monitor',
] as const satisfies readonly PanelId[];

export interface WorkspaceLayout {
  readonly version: 2;
  readonly panels: readonly PanelId[];
}

export const DEFAULT_WORKSPACE: WorkspaceLayout = {
  version: 2,
  panels: [
    'media',
    'monitor',
    'timeline',
    'flow',
    'captions',
    'text',
    'inspector',
    'scene3d',
    'camera',
    'audio',
    'effects',
    'transitions',
    'color',
    'history',
    'diagnostics',
    'jobs',
    'agent',
    'workflows',
    'plugins',
    'templates',
    'shot-board',
  ],
};

export const WORKSPACE_STORAGE_KEY = 'joy-media.editor-workspace.v1';
export interface WorkspaceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Layout is a user preference, isolated from the creative project document. */
export function recoverWorkspaceLayout(value: unknown): WorkspaceLayout {
  if (isLayout(value)) return value;
  // A new opt-in panel is not a reason to reset the owner's prior ordering.
  // Keep all older catalog entries in order, remove the retired motion ID,
  // insert the v1 missing scene3d ID, and append only the new board ID.
  if (value !== null && typeof value === 'object') {
    const candidate = value as { version?: unknown; panels?: unknown };
    if ((candidate.version === 1 || candidate.version === 2) && Array.isArray(candidate.panels)) {
      const panels: unknown[] = candidate.panels;
      const required = PANEL_IDS.filter(
        (id) => id !== 'shot-board' && (candidate.version === 2 || id !== 'scene3d'),
      );
      if (
        new Set(panels).size === panels.length &&
        required.every((id) => panels.includes(id)) &&
        panels.every(
          (id) =>
            id === 'motion' ||
            id === 'shot-board' ||
            required.includes(id as (typeof required)[number]),
        )
      ) {
        const recovered = panels.filter((id) => id !== 'motion') as PanelId[];
        if (candidate.version === 1)
          recovered.splice(recovered.indexOf('inspector') + 1, 0, 'scene3d');
        if (!recovered.includes('shot-board')) recovered.push('shot-board');
        return { version: 2, panels: recovered };
      }
    }
  }
  return DEFAULT_WORKSPACE;
}

export function loadWorkspacePreference(storage: WorkspaceStorage): WorkspaceLayout {
  const saved = storage.getItem(WORKSPACE_STORAGE_KEY);
  if (saved === null) return DEFAULT_WORKSPACE;
  try {
    return recoverWorkspaceLayout(JSON.parse(saved));
  } catch {
    return DEFAULT_WORKSPACE;
  }
}
export function saveWorkspacePreference(storage: WorkspaceStorage, layout: WorkspaceLayout): void {
  storage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(layout));
}

function isLayout(value: unknown): value is WorkspaceLayout {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as { version?: unknown; panels?: unknown };
  return (
    candidate.version === 2 &&
    Array.isArray(candidate.panels) &&
    candidate.panels.length === PANEL_IDS.length &&
    new Set(candidate.panels).size === PANEL_IDS.length &&
    candidate.panels.every(
      (panel) => typeof panel === 'string' && PANEL_IDS.includes(panel as PanelId),
    )
  );
}
