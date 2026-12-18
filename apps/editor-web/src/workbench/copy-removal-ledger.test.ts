import { describe, expect, it } from 'vitest';
import {
  COPY_REMOVAL_LEDGER,
  PRESERVED_ACTIONABLE_COPY_CLASSES,
  auditSurfaceCopy,
  detectDominantScript,
  getIsolatedTokenAttributes,
  resolveUserContentDirection,
} from './copy-removal-ledger.js';

describe('7A-11 copy-removal ledger & bidi token isolation', () => {
  it('catches retired schema/coaching explainers while requiring actionable copy classes to remain', () => {
    expect(COPY_REMOVAL_LEDGER.length).toBeGreaterThanOrEqual(6);

    const clean = auditSurfaceCopy(
      [
        {
          surface: 'Scene3DPanel',
          text: 'Add Cube',
          actionableClass: 'one-line-empty-state',
          accessibleName: 'Add Cube',
        },
        {
          surface: 'ExportDialog',
          text: 'Codec unavailable — choose H.264',
          actionableClass: 'error',
          accessibleName: 'Export error',
        },
        {
          surface: 'ExportDialog',
          text: 'Retry export',
          actionableClass: 'recovery',
          accessibleName: 'Retry export',
        },
        {
          surface: 'UnifiedSettingsDialog',
          text: 'Workspace writes require approval',
          actionableClass: 'permission-scope',
          accessibleName: 'Approval scope',
        },
        {
          surface: 'GenerationApprovalDialog',
          text: 'Estimated charge: 2 credits',
          actionableClass: 'cost-scope',
          accessibleName: 'Cost estimate',
        },
        {
          surface: 'ProjectLibrary',
          text: 'Delete project permanently?',
          actionableClass: 'destructive-warning',
          accessibleName: 'Confirm delete',
        },
        {
          surface: 'TimelinePanel',
          text: 'Track locked — unlock to trim',
          actionableClass: 'lock-validation',
          accessibleName: 'Track locked',
        },
        {
          surface: 'AppHeader',
          text: 'Export',
          actionableClass: 'accessible-name',
          accessibleName: 'Export',
        },
      ],
      PRESERVED_ACTIONABLE_COPY_CLASSES,
    );
    expect(clean.passed).toBe(true);
    expect(clean.retiredMatches).toEqual([]);
    expect(clean.missingActionableClasses).toEqual([]);

    const regressed = auditSurfaceCopy(
      [
        { surface: 'Scene3DPanel', text: 'SceneDocumentV1 node graph', actionableClass: 'error' },
        { surface: 'EnhanceHub', text: 'Open Motion Studio', actionableClass: 'recovery' },
        { surface: 'UnifiedSettingsDialog', text: 'workspace-write-guarded' },
      ],
      ['error', 'destructive-warning'],
    );
    expect(regressed.passed).toBe(false);
    expect(regressed.retiredMatches.map((m) => m.entryId)).toEqual([
      'scene3d-schema-prose',
      'studio-authoring-coaching',
      'settings-raw-permission-slugs',
    ]);
    expect(regressed.missingActionableClasses).toEqual(['destructive-warning']);
  });

  it('preserves user-authored direction, defaults unstructured text to dir=auto, and isolates technical tokens', () => {
    expect(resolveUserContentDirection({ authoredDirection: 'rtl', text: 'Hello' })).toBe('rtl');
    expect(resolveUserContentDirection({ authoredDirection: 'ltr', text: 'سلام' })).toBe('ltr');
    expect(resolveUserContentDirection({ text: 'سلام دنیا' })).toBe('auto');

    expect(detectDominantScript('پروژه تست 1080p')).toBe('rtl');
    expect(detectDominantScript('QA Folder 76.mp4')).toBe('ltr');
    expect(detectDominantScript('00:01:23:12')).toBe('neutral');

    for (const kind of ['timecode', 'filename', 'unit', 'dimensions'] as const) {
      expect(getIsolatedTokenAttributes(kind)).toEqual({
        dir: 'ltr',
        unicodeBidi: 'isolate',
        dataTokenKind: kind,
      });
    }
  });
});
