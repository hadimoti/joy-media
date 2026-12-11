import { homedir } from 'node:os';
import { join } from 'node:path';
import { selectProjectFoldersDirectory } from '@joy-media/project-persistence/desktop';

export interface DesktopProjectFolderLocationInput {
  readonly configuredRoot?: string;
  readonly isPackaged: boolean;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly documentsDirectory: () => string;
  readonly homeDirectory: () => string;
}
function readOr(read: () => string, fallback: () => string): string {
  try {
    const value = read();
    if (value.trim()) return value;
  } catch {
    /* use OS fallback */
  }
  return fallback();
}
export function desktopProjectFoldersDirectory(input: DesktopProjectFolderLocationInput): string {
  const home = () => readOr(input.homeDirectory, homedir);
  return selectProjectFoldersDirectory({
    platform: process.platform === 'win32' ? 'win32' : 'posix',
    ...(input.configuredRoot === undefined ? {} : { configuredRoot: input.configuredRoot }),
    isPackaged: input.isPackaged,
    ...(!input.isPackaged && input.environment['JOY_PROJECTS_DIR'] !== undefined
      ? { developmentOverride: input.environment['JOY_PROJECTS_DIR'] }
      : {}),
    documentsDirectory: readOr(input.documentsDirectory, () => join(home(), 'Documents')),
    homeDirectory: home(),
    oneDriveRoots: [
      input.environment['OneDrive'],
      input.environment['OneDriveConsumer'],
      input.environment['OneDriveCommercial'],
    ].filter((value): value is string => typeof value === 'string'),
  });
}
