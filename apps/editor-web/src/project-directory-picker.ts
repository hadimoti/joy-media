import { isProjectHeadProjectId } from './project-head-client.js';

export const PROJECT_DIRECTORY_PICKER_CHANNEL = 'desktop.media.project.folder.pick';

export interface ProjectCreationLocation {
  readonly token: string;
  readonly path: string;
}

export function isProjectCreationLocationToken(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9-]{36}$/u.test(value);
}

async function pickDirectory(kind: 'open' | 'location'): Promise<Record<string, unknown>> {
  const bridge = window.joyDesktop;
  if (!bridge?.channels?.includes(PROJECT_DIRECTORY_PICKER_CHANNEL))
    throw new Error('The project directory picker is unavailable.');
  const result = await bridge.invoke(PROJECT_DIRECTORY_PICKER_CHANNEL, { kind });
  if (
    window.joyDesktop !== bridge ||
    typeof result !== 'object' ||
    result === null ||
    Array.isArray(result)
  )
    throw new Error('The project directory picker is unavailable.');
  return result as Record<string, unknown>;
}

export async function pickProjectCreationLocation(): Promise<ProjectCreationLocation | undefined> {
  const result = await pickDirectory('location');
  if (result.kind === 'cancelled') return undefined;
  if (result.code === 'project-container')
    throw new Error('Choose a location outside an existing project folder or Trash.');
  if (result.code === 'unsafe-path')
    throw new Error('Choose a location that does not use a symbolic link or junction.');
  if (
    result.kind !== 'selected' ||
    !isProjectCreationLocationToken(result.token) ||
    typeof result.path !== 'string' ||
    result.path.length < 1 ||
    result.path.length > 4096
  )
    throw new Error('Could not select the new project location.');
  return { token: result.token, path: result.path };
}

export async function pickSavedFolderProjectId(): Promise<string | undefined> {
  const result = await pickDirectory('open');
  if (result.kind === 'cancelled') return undefined;
  if (result.kind === 'opened' && isProjectHeadProjectId(result.projectId)) return result.projectId;
  switch (result.code) {
    case 'conflict':
      throw new Error('This project ID is already in use in this Desktop profile.');
    case 'invalid-input':
      throw new Error('Select a saved .joyproj folder.');
    case 'unsafe-path':
      throw new Error('The selected project folder contains an unsafe path.');
    default:
      throw new Error('Could not open the selected .joyproj folder.');
  }
}
