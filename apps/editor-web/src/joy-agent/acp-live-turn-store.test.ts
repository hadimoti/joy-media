import { beforeEach, describe, expect, it } from 'vitest';
import { acpLiveTurnStore } from './acp-live-turn-store.js';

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
    expect(acpLiveTurnStore.getSnapshot().pendingPermissionCountByThread['thread-a']).toBeUndefined();
  });
});
