import { describe, expect, it, vi } from 'vitest';
import { importOwnedLibraryFiles } from './owned-library-import.js';

describe('importOwnedLibraryFiles', () => {
  it('imports and places the exact files within one picker batch', async () => {
    const file = new File(['owned'], 'clip.mp4');
    const asset = { id: 'asset' };
    const batch = {
      current: () => true,
      importFile: vi.fn(async () => asset),
      place: vi.fn(),
      cancel: vi.fn(),
      finish: vi.fn(),
    };

    await importOwnedLibraryFiles([file], () => batch);

    expect(batch.importFile).toHaveBeenCalledWith(file, 0);
    expect(batch.place).toHaveBeenCalledWith([asset]);
    expect(batch.finish).toHaveBeenCalledOnce();
    expect(batch.cancel).not.toHaveBeenCalled();
  });

  it('cancels a failed or superseded batch without placing it', async () => {
    const batch = {
      current: () => true,
      importFile: vi.fn(async () => {
        throw new Error('missing');
      }),
      place: vi.fn(),
      cancel: vi.fn(),
      finish: vi.fn(),
    };

    await expect(importOwnedLibraryFiles([new File([], 'clip.mp4')], () => batch)).rejects.toThrow(
      'missing',
    );
    expect(batch.place).not.toHaveBeenCalled();
    expect(batch.cancel).toHaveBeenCalledOnce();
    expect(batch.finish).toHaveBeenCalledOnce();
  });
});
