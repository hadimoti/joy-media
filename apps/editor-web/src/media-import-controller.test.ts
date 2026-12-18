import { describe, expect, it, vi } from 'vitest';
import {
  executeDirectMultiFileImport,
  resolveDropImportScope,
  type ImportCandidateFile,
} from './media-import-controller.js';

function makeFile(
  fileId: string,
  name: string,
  size: number,
  sha256?: string,
): ImportCandidateFile {
  return {
    fileId,
    name,
    size,
    lastModified: 1700000000000,
    mimeType: 'video/mp4',
    ...(sha256 === undefined ? {} : { sha256 }),
  };
}

describe('1B-03: Direct and recoverable multi-file import', () => {
  it('opens native picker directly (no two-step drawer), handles partial failures & duplicates without losing siblings, and reconciles once', async () => {
    const reconcileIntoScope = vi.fn();
    const openNativePicker = vi.fn(async () => [
      makeFile('f1', 'shot1.mp4', 1000, 'a'.repeat(64)),
      makeFile('f2', 'corrupt.mp4', 500),
      makeFile('f3', 'shot1-copy.mp4', 1000, 'a'.repeat(64)), // duplicate sha
      makeFile('f4', 'shot2.mp4', 2000, 'b'.repeat(64)),
    ]);

    const result = await executeDirectMultiFileImport({
      trigger: 'native-picker',
      activeScope: 'project',
      projectId: 'proj-import-1',
      adapter: {
        openNativePicker,
        verifyAndIngestFile: async (file) => {
          if (file.name === 'corrupt.mp4') {
            return { ok: false, reason: 'Container header verification failed' };
          }
          return {
            ok: true,
            assetId: `asset-${file.fileId}`,
            sha256: file.sha256 ?? 'c'.repeat(64),
            bytes: file.size,
          };
        },
        reconcileIntoScope,
      },
    });

    expect(result.openedNativePickerDirectly).toBe(true);
    expect(result.skippedTwoStepDrawer).toBe(true);
    expect(result.scope).toBe('project');
    expect(result.originalsPreserved).toBe(true);
    expect(result.importedAssets.map((a) => a.assetId)).toEqual(['asset-f1', 'asset-f4']);
    expect(result.duplicatesSkipped).toBe(1);
    expect(result.failedCount).toBe(1);
    expect(reconcileIntoScope).toHaveBeenCalledTimes(1);
    expect(reconcileIntoScope).toHaveBeenCalledWith(
      'project',
      'proj-import-1',
      result.importedAssets,
    );
  });

  it('uses active library/project drop scope and reconciles already-verified siblings cleanly on mid-batch cancellation', async () => {
    expect(resolveDropImportScope('library')).toBe('library');
    expect(resolveDropImportScope('project')).toBe('project');
    expect(resolveDropImportScope('stock')).toBe('project');

    const controller = new AbortController();
    const reconcileIntoScope = vi.fn();

    const result = await executeDirectMultiFileImport({
      trigger: 'scoped-drop',
      activeScope: 'library',
      projectId: 'proj-import-2',
      signal: controller.signal,
      files: [
        makeFile('f1', 'clip-a.mp4', 1024, 'd'.repeat(64)),
        makeFile('f2', 'clip-b.mp4', 2048, 'e'.repeat(64)),
      ],
      adapter: {
        verifyAndIngestFile: async (file) => {
          if (file.fileId === 'f1') {
            controller.abort();
            return {
              ok: true,
              assetId: 'asset-f1',
              sha256: file.sha256!,
              bytes: file.size,
            };
          }
          throw new DOMException('Aborted', 'AbortError');
        },
        reconcileIntoScope,
      },
    });

    expect(result.scope).toBe('library');
    expect(result.cancelled).toBe(true);
    expect(result.importedAssets.map((a) => a.assetId)).toEqual(['asset-f1']);
    expect(result.outcomes.find((o) => o.fileId === 'f2')?.status).toBe('cancelled');
    expect(reconcileIntoScope).toHaveBeenCalledTimes(1);
  });
});
