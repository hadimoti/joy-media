import { beforeEach, describe, expect, it } from 'vitest';
import {
  acpLiveTurnStore,
  buildAcpProjectKey,
  matchesAcpProjectScope,
} from './acp-live-turn-store.js';

describe('acpLiveTurnStore FIFO parallel permission queue (BUG-P13-JC-06)', () => {
  beforeEach(() => {
    acpLiveTurnStore.resetForTest();
  });

  it('queues parallel permissions in FIFO order and advances head on resolution', () => {
    acpLiveTurnStore.setPendingPermission({
      permissionId: 'perm-1',
      conversationId: 'thread-a',
      requestId: 'req-1',
      title: 'Read BRIEF.md',
      toolKind: 'read',
    });
    acpLiveTurnStore.setPendingPermission({
      permissionId: 'perm-2',
      conversationId: 'thread-a',
      requestId: 'req-1',
      title: 'Read scene-spec.json',
      toolKind: 'read',
    });
    acpLiveTurnStore.setPendingPermission({
      permissionId: 'perm-3',
      conversationId: 'thread-a',
      requestId: 'req-1',
      title: 'Run python',
      toolKind: 'run',
    });

    expect(acpLiveTurnStore.getPendingPermission('thread-a')?.permissionId).toBe('perm-1');
    expect(acpLiveTurnStore.getPendingPermissions('thread-a')).toHaveLength(3);
    expect(acpLiveTurnStore.getSnapshot().pendingPermissionCountByThread['thread-a']).toBe(3);

    acpLiveTurnStore.clearPermissionById('perm-1');
    expect(acpLiveTurnStore.getPendingPermission('thread-a')?.permissionId).toBe('perm-2');
    expect(acpLiveTurnStore.getSnapshot().pendingPermissionCountByThread['thread-a']).toBe(2);

    acpLiveTurnStore.clearPermissionsForThread('thread-a');
    expect(acpLiveTurnStore.getPendingPermission('thread-a')).toBeUndefined();
    expect(
      acpLiveTurnStore.getSnapshot().pendingPermissionCountByThread['thread-a'],
    ).toBeUndefined();
  });

  it('tracks dailies, scouted assets, export receipts, Option B retained dailies, and dual-key scope matching', () => {
    acpLiveTurnStore.setActiveTurn({
      reqId: 'req-1',
      threadId: 'thread-a',
      projectId: 'local-editor-project',
      catalogProjectId: 'proj-a',
      agentLabel: 'Qwen Code',
      text: '',
      thought: '',
      completedTools: [],
      steps: [],
      startedAtMs: 1000,
    });

    // Upserts daily frame in place when re-rendered and caps at 12.
    for (let i = 1; i <= 14; i += 1) {
      acpLiveTurnStore.appendDailyFrame('thread-a', 'req-1', {
        frameId: `f-${i}`,
        revision: 1,
        previewUrl: `joy-acp-peek://frame/id-${i}`,
        displayName: `sc_${i}.png`,
        sourceKind: 'proof',
        width: 1080,
        height: 1920,
        capturedAtMs: 1000 + i,
      });
    }
    acpLiveTurnStore.appendDailyFrame('thread-a', 'req-1', {
      frameId: 'f-14',
      revision: 2,
      previewUrl: 'joy-acp-peek://frame/id-14-v2',
      displayName: 'sc_14.png',
      sourceKind: 'proof',
      width: 1080,
      height: 1920,
      capturedAtMs: 2000,
    });
    expect(acpLiveTurnStore.getActiveTurn('thread-a')?.dailies).toHaveLength(12);
    expect(acpLiveTurnStore.getActiveTurn('thread-a')?.dailies?.at(-1)?.revision).toBe(2);

    // Dedupes scouted chips and caps at 6.
    acpLiveTurnStore.appendScoutedAssets('thread-a', 'req-1', [
      { id: '3D:a.glb', department: '3D', label: 'a.glb', seenAtMs: 1 },
      { id: '3D:a.glb', department: '3D', label: 'A.GLB', seenAtMs: 1 },
      { id: 'VFX:b.webm', department: 'VFX', label: 'b.webm', seenAtMs: 2 },
    ]);
    expect(acpLiveTurnStore.getActiveTurn('thread-a')?.scoutedAssets).toHaveLength(2);

    // Records export receipts (capped at 8).
    acpLiveTurnStore.appendExportReceipt('thread-a', 'req-1', {
      exportId: 'exp_abc123',
      fileName: 'final-cut.mp4',
      bytes: 18_874_368,
      durationSec: 22,
      width: 1080,
      height: 1920,
      fps: 30,
    });
    expect(acpLiveTurnStore.getActiveTurn('thread-a')?.exports).toHaveLength(1);

    // Subsequent text flush via setActiveTurn with omitted dailies/assets/exports preserves them!
    acpLiveTurnStore.setActiveTurn({
      reqId: 'req-1',
      threadId: 'thread-a',
      projectId: 'local-editor-project',
      catalogProjectId: 'proj-a',
      text: 'Streaming...',
      thought: '',
      completedTools: [],
      steps: [],
      startedAtMs: 1000,
    });
    expect(acpLiveTurnStore.getActiveTurn('thread-a')?.dailies).toHaveLength(12);
    expect(acpLiveTurnStore.getActiveTurn('thread-a')?.scoutedAssets).toHaveLength(2);
    expect(acpLiveTurnStore.getActiveTurn('thread-a')?.exports).toHaveLength(1);

    // Option B retain + dismiss + dual-key match
    const keyA = buildAcpProjectKey('local-editor-project', 'proj-a');
    const keyB = buildAcpProjectKey('local-editor-project', 'proj-b');
    expect(keyA).not.toBe(keyB);
    expect(
      matchesAcpProjectScope(
        { projectId: 'local-editor-project', catalogProjectId: 'proj-a' },
        'local-editor-project',
        'proj-a',
      ),
    ).toBe(true);
    expect(
      matchesAcpProjectScope(
        { projectId: 'local-editor-project', catalogProjectId: 'proj-a' },
        'local-editor-project',
        'proj-b',
      ),
    ).toBe(false);

    acpLiveTurnStore.retainDailiesForProject({
      projectKey: keyA,
      projectId: 'local-editor-project',
      catalogProjectId: 'proj-a',
      dailies: acpLiveTurnStore.getActiveTurn('thread-a')!.dailies!,
      outcome: 'completed',
      finishedAtMs: 3000,
    });
    expect(acpLiveTurnStore.getSnapshot().retainedDailiesByProject[keyA]?.dailies).toHaveLength(12);
    acpLiveTurnStore.dismissRetainedDailies(keyA);
    expect(acpLiveTurnStore.getSnapshot().retainedDailiesByProject[keyA]).toBeUndefined();
  });

  it('isolates host coordinators and pending deliveries by catalogProjectId (R7-BUG-03)', () => {
    const fakeCoordA = { getSnapshot: () => ({ disposed: false }) } as never;
    const fakeCoordB = { getSnapshot: () => ({ disposed: false }) } as never;

    const unregisterA = acpLiveTurnStore.setHostCoordinator(
      'local-editor-project',
      fakeCoordA,
      'catalog-a',
    );
    const unregisterB = acpLiveTurnStore.setHostCoordinator(
      'local-editor-project',
      fakeCoordB,
      'catalog-b',
    );

    expect(acpLiveTurnStore.getHostCoordinator('local-editor-project', 'catalog-a')).toBe(
      fakeCoordA,
    );
    expect(acpLiveTurnStore.getHostCoordinator('local-editor-project', 'catalog-b')).toBe(
      fakeCoordB,
    );
    expect(
      acpLiveTurnStore.getHostCoordinator('local-editor-project', 'catalog-c'),
    ).toBeUndefined();

    acpLiveTurnStore.queueCompletedDelivery({
      reqId: 'req-a',
      threadId: 'thread-shared',
      projectId: 'local-editor-project',
      catalogProjectId: 'catalog-a',
      body: 'Reply for A',
      outcome: 'completed',
    });

    expect(
      acpLiveTurnStore.takePendingDeliveries('local-editor-project', 'thread-shared', 'catalog-b'),
    ).toEqual([]);
    expect(
      acpLiveTurnStore.takePendingDeliveries('local-editor-project', 'thread-shared', 'catalog-a'),
    ).toHaveLength(1);

    unregisterA();
    expect(
      acpLiveTurnStore.getHostCoordinator('local-editor-project', 'catalog-a'),
    ).toBeUndefined();
    expect(acpLiveTurnStore.getHostCoordinator('local-editor-project', 'catalog-b')).toBe(
      fakeCoordB,
    );
    unregisterB();
  });
});
