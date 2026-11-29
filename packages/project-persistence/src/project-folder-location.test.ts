import { describe, expect, it } from 'vitest';
import { selectProjectFoldersDirectory } from './project-folder-location.js';

describe('project folder location policy', () => {
  const base = {
    platform: 'win32' as const, isPackaged: true,
    documentsDirectory: 'C:\\Users\\Hadi\\Documents',
    homeDirectory: 'C:\\Users\\Hadi',
    oneDriveRoots: ['C:\\Users\\Hadi\\OneDrive'],
  };
  it('preserves the owner choice ahead of development overrides', () => {
    expect(selectProjectFoldersDirectory({ ...base, isPackaged: false, configuredRoot: 'D:\\Chosen',
      developmentOverride: 'E:\\Test' })).toBe('D:\\Chosen');
  });
  it('uses Documents or the home fallback only when Documents is inside OneDrive', () => {
    expect(selectProjectFoldersDirectory(base)).toBe('C:\\Users\\Hadi\\Documents\\JOY Projects');
    expect(selectProjectFoldersDirectory({ ...base, documentsDirectory: 'c:\\users\\hadi\\onedrive\\Documents' }))
      .toBe('C:\\Users\\Hadi\\JOY Projects');
    expect(selectProjectFoldersDirectory({ ...base, documentsDirectory: 'C:\\Users\\Hadi\\OneDriveBackup\\Documents' }))
      .toBe('C:\\Users\\Hadi\\OneDriveBackup\\Documents\\JOY Projects');
  });
  it('ignores development override when packaged and rejects relative overrides otherwise', () => {
    expect(selectProjectFoldersDirectory({ ...base, developmentOverride: 'relative' }))
      .toBe('C:\\Users\\Hadi\\Documents\\JOY Projects');
    expect(() => selectProjectFoldersDirectory({ ...base, isPackaged: false, developmentOverride: 'relative' })).toThrow();
    expect(selectProjectFoldersDirectory({ ...base, isPackaged: false, developmentOverride: 'D:\\Test' })).toBe('D:\\Test');
  });
  it('uses native POSIX paths on Linux', () => {
    expect(selectProjectFoldersDirectory({ platform: 'posix', isPackaged: true, documentsDirectory: '/home/user/Documents',
      homeDirectory: '/home/user', oneDriveRoots: [] })).toBe('/home/user/Documents/JOY Projects');
  });
});
