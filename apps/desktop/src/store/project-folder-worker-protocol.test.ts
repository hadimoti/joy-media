import { describe, expect, it } from 'vitest';
import { isProjectFolderWorkerRequest } from './project-folder-worker-protocol.js';

describe('private project folder worker envelope', () => {
  const request = {
    version: 1,
    requestId: 'request-1',
    projectId: 'project-1',
    operation: 'head.read',
    payload: {},
  };

  it('accepts a bounded request using an allowlisted operation', () => {
    expect(isProjectFolderWorkerRequest(request)).toBe(true);
  });

  it('rejects arbitrary operations, paths in the envelope and malformed IDs', () => {
    expect(isProjectFolderWorkerRequest({ ...request, operation: 'run-sql' })).toBe(false);
    expect(isProjectFolderWorkerRequest({ ...request, root: 'C:\\outside' })).toBe(false);
    expect(isProjectFolderWorkerRequest({ ...request, projectId: '../another' })).toBe(false);
    expect(isProjectFolderWorkerRequest({ ...request, requestId: '' })).toBe(false);
    expect(isProjectFolderWorkerRequest({ ...request, version: 2 })).toBe(false);
  });

  it('rejects cyclic or oversized messages before dispatch', () => {
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;
    expect(isProjectFolderWorkerRequest({ ...request, payload: cycle })).toBe(false);
    expect(
      isProjectFolderWorkerRequest({ ...request, payload: 'x'.repeat(32 * 1024 * 1024) }),
    ).toBe(false);
  });
});
