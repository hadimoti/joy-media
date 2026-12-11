import { describe, expect, it, vi, beforeEach } from 'vitest';
import { importOwnedCube } from './owned-cube-import.js';
import { importFolderMedia, inspectFolderMediaImport } from './folder-media-preview.js';

vi.mock('./folder-media-preview.js', () => ({
  inspectFolderMediaImport: vi.fn(),
  importFolderMedia: vi.fn(),
}));
const valid = 'LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1';

describe('owned project LUT import', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });
  it('validates and admits exact bytes to the saved folder before returning metadata', async () => {
    vi.mocked(inspectFolderMediaImport).mockResolvedValue({ kind: 'ready', revision: 'saved' });
    vi.mocked(importFolderMedia).mockResolvedValue('restored');
    const file = new File([valid], 'fixture.cube');
    const { asset, cleanupWarning } = await importOwnedCube(file, 'project', () => true);
    expect(cleanupWarning).toBe(false);
    expect(asset).toMatchObject({
      kind: 'lut',
      displayName: 'fixture.cube',
      bytes: file.size,
      descriptor: { mimeType: 'application/x-cube' },
    });
    expect(asset.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(importFolderMedia).toHaveBeenCalledWith(
      'project',
      'saved',
      expect.objectContaining({
        id: asset.id,
        sha256: asset.sha256,
        mimeType: 'application/x-cube',
        kind: 'lut',
      }),
      file,
      expect.any(Function),
    );
  });
  it('refuses malformed data and stale owners before publication', async () => {
    await expect(
      importOwnedCube(new File(['bad'], 'broken.cube'), 'project', () => true),
    ).rejects.toThrow();
    await expect(
      importOwnedCube(new File([valid], 'valid.cube'), 'project', () => false),
    ).rejects.toThrow(/changed/);
    expect(inspectFolderMediaImport).not.toHaveBeenCalled();
    expect(importFolderMedia).not.toHaveBeenCalled();
  });
  it('does not attach a published original after the project changes', async () => {
    let current = true;
    vi.mocked(inspectFolderMediaImport).mockResolvedValue({ kind: 'ready', revision: 'saved' });
    vi.mocked(importFolderMedia).mockImplementation(async () => {
      current = false;
      return 'restored';
    });
    await expect(
      importOwnedCube(new File([valid], 'valid.cube'), 'project', () => current),
    ).rejects.toThrow(/verified original.*retained without attaching/i);
    expect(importFolderMedia).toHaveBeenCalledOnce();
  });
  it('keeps confirmed originals when staging cleanup remains pending', async () => {
    vi.mocked(inspectFolderMediaImport).mockResolvedValue({ kind: 'ready', revision: 'saved' });
    vi.mocked(importFolderMedia).mockResolvedValue('restored-cleanup-pending');
    const result = await importOwnedCube(new File([valid], 'valid.cube'), 'project', () => true);
    expect(result.cleanupWarning).toBe(true);
    let current = true;
    vi.mocked(importFolderMedia).mockImplementation(async () => {
      current = false;
      return 'restored-cleanup-pending';
    });
    await expect(
      importOwnedCube(new File([valid], 'valid.cube'), 'project', () => current),
    ).rejects.toThrow(/retained without attaching; staging cleanup pending/i);
  });
  it('reports uncertain publication for reconciliation', async () => {
    vi.mocked(inspectFolderMediaImport).mockResolvedValue({ kind: 'ready', revision: 'saved' });
    vi.mocked(importFolderMedia).mockResolvedValue('unconfirmed');
    await expect(
      importOwnedCube(new File([valid], 'valid.cube'), 'project', () => true),
    ).rejects.toThrow(/publication unconfirmed.*reconcile/i);
  });
});
