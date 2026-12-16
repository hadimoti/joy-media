import { describe, expect, it } from 'vitest';
import {
  createProjectBinStore,
  DEFAULT_PROJECT_BIN_SCOPE,
} from './project-bin-store.js';

describe('1B-01: Project-first bin and stable project folders', () => {
  it('opens new/offline projects in Project scope and reconciles imports, recordings, TTS, stock, and agent scenes by stable identity', () => {
    expect(DEFAULT_PROJECT_BIN_SCOPE).toBe('project');
    const store = createProjectBinStore('proj-alpha');
    expect(store.getDocument().scope).toBe('project');

    const first = store.reconcileItems([
      {
        id: 'item-import',
        kind: 'video',
        origin: 'import',
        displayName: 'A-Roll.mp4',
        sourceRefId: 'asset-a-roll',
        sha256: 'a'.repeat(64),
        bytes: 4096,
        createdAt: 1000,
      },
      {
        id: 'item-rec',
        kind: 'audio',
        origin: 'recording',
        displayName: 'Mic Take 1.wav',
        sourceRefId: 'asset-rec-1',
        createdAt: 2000,
      },
      {
        id: 'item-tts',
        kind: 'audio',
        origin: 'tts',
        displayName: 'Narrator FA.wav',
        sourceRefId: 'asset-tts-1',
        createdAt: 3000,
      },
      {
        id: 'item-stock',
        kind: 'video',
        origin: 'stock',
        displayName: 'Ocean Aerial.mp4',
        sourceRefId: 'stock-ocean-1',
        createdAt: 4000,
      },
      {
        id: 'item-html',
        kind: 'html-scene',
        origin: 'agent-html-scene',
        displayName: 'Lower Third',
        sourceRefId: 'scene-html-1',
        createdAt: 5000,
      },
      {
        id: 'item-3d',
        kind: 'scene3d',
        origin: 'agent-3d-scene',
        displayName: 'Product Orbit',
        sourceRefId: 'scene-3d-1',
        createdAt: 6000,
      },
    ]);
    expect(first.items).toHaveLength(6);

    // Reconciling the same stable identity updates metadata in place rather than duplicating.
    const reconciled = store.reconcileItems([
      {
        id: 'duplicate-wrapper-id',
        kind: 'html-scene',
        origin: 'agent-html-scene',
        displayName: 'Lower Third v2',
        sourceRefId: 'scene-html-1',
        createdAt: 7000,
      },
    ]);
    expect(reconciled.items).toHaveLength(6);
    expect(reconciled.items.find((i) => i.sourceRefId === 'scene-html-1')?.id).toBe('item-html');
    expect(reconciled.items.find((i) => i.sourceRefId === 'scene-html-1')?.displayName).toBe(
      'Lower Third v2',
    );
  });

  it('stores folder references without duplicating or deleting originals/Library and supports Undo/Redo, relink, save/reopen, and zero cross-project leakage', () => {
    const store = createProjectBinStore('proj-1');
    store.reconcileItems([
      {
        id: 'clip-a',
        kind: 'video',
        origin: 'import',
        displayName: 'Interview',
        sourceRefId: 'orig-interview',
        createdAt: 1000,
      },
    ]);

    const { folder, receipt: createReceipt } = store.createFolder('B-Roll');
    expect(createReceipt).toEqual({
      ok: true,
      deletedOriginalFiles: 0,
      mutatedSharedLibrary: false,
    });
    expect(folder).toBeDefined();

    const renameReceipt = store.renameFolder(folder!.id, 'Interviews');
    expect(renameReceipt.ok).toBe(true);
    expect(renameReceipt.deletedOriginalFiles).toBe(0);
    expect(renameReceipt.mutatedSharedLibrary).toBe(false);

    const moveReceipt = store.moveItemToFolder('clip-a', folder!.id);
    expect(moveReceipt.ok).toBe(true);
    expect(store.getDocument().folders[0]?.itemIds).toEqual(['clip-a']);

    // Removing from bin removes only project reference — zero original or shared Library deletion.
    const removeReceipt = store.removeItemFromBin('clip-a');
    expect(removeReceipt).toEqual({
      ok: true,
      deletedOriginalFiles: 0,
      mutatedSharedLibrary: false,
    });
    expect(store.getDocument().items).toHaveLength(0);
    expect(store.getDocument().folders[0]?.itemIds).toEqual([]);

    // Undo restores the item and its folder reference cleanly.
    expect(store.undo()).toBe(true);
    expect(store.getDocument().items).toHaveLength(1);
    expect(store.getDocument().folders[0]?.itemIds).toEqual(['clip-a']);

    // Missing-media recovery preserves bin membership and folder placement.
    store.markItemMissing('clip-a', true);
    expect(store.getDocument().items[0]?.missing).toBe(true);
    store.relinkMissingItem('clip-a', {
      sourceRefId: 'orig-interview-relinked',
      sha256: 'b'.repeat(64),
      bytes: 8192,
    });
    expect(store.getDocument().items[0]?.missing).toBe(false);
    expect(store.getDocument().items[0]?.sourceRefId).toBe('orig-interview-relinked');

    // Save + reopen preserves exact membership & folder state.
    const saved = store.serialize('proj-1');
    const reopenedStore = createProjectBinStore('proj-other');
    reopenedStore.reconcileItems([
      {
        id: 'other-clip',
        kind: 'audio',
        origin: 'recording',
        displayName: 'Other Project Track',
        sourceRefId: 'orig-other',
        createdAt: 5000,
      },
    ]);
    const restored = reopenedStore.restoreSerialized(saved);
    expect(restored.projectId).toBe('proj-1');
    expect(restored.items.map((i) => i.id)).toEqual(['clip-a']);
    expect(restored.folders[0]?.name).toBe('Interviews');
    expect(restored.folders[0]?.itemIds).toEqual(['clip-a']);

    // Switching projects preserves each project's membership with zero cross-project leakage.
    const switched = reopenedStore.switchProject('proj-other');
    expect(switched.items.map((i) => i.id)).toEqual(['other-clip']);
    expect(switched.folders).toHaveLength(0);
  });
});
