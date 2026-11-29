import { posix, win32 } from 'node:path';

export interface ProjectFolderLocationInput {
  readonly platform: 'win32' | 'posix';
  readonly configuredRoot?: string;
  readonly isPackaged: boolean;
  readonly developmentOverride?: string;
  readonly documentsDirectory: string;
  readonly homeDirectory: string;
  readonly oneDriveRoots: readonly string[];
}

/** Select a root without creating or touching it. The host supplies OS-known paths. */
export function selectProjectFoldersDirectory(input: ProjectFolderLocationInput): string {
  const path = input.platform === 'win32' ? win32 : posix;
  const selected = input.configuredRoot?.trim();
  if (selected) {
    if (!path.isAbsolute(selected)) throw new Error('Configured project root must be absolute');
    return path.normalize(selected);
  }
  if (!input.isPackaged && input.developmentOverride?.trim()) {
    const value = input.developmentOverride.trim();
    if (!path.isAbsolute(value)) throw new Error('JOY_PROJECTS_DIR must be absolute');
    return path.normalize(value);
  }
  if (!path.isAbsolute(input.documentsDirectory) || !path.isAbsolute(input.homeDirectory))
    throw new Error('Documents and home paths must be absolute');
  const comparable = (value: string): string => input.platform === 'win32' ? value.toLowerCase() : value;
  const documents = comparable(path.normalize(input.documentsDirectory));
  const synced = input.oneDriveRoots.filter(root => root.trim() !== '').some(root => {
    if (!path.isAbsolute(root)) return false;
    const relative = path.relative(comparable(path.normalize(root)), documents);
    return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
  });
  return path.join(synced ? input.homeDirectory : input.documentsDirectory, 'JOY Projects');
}
