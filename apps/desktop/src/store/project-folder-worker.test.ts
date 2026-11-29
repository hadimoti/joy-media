import { describe, expect, it, vi } from 'vitest';
import { createProjectFolderWorkerDispatcher } from './project-folder-worker.js';

const request = (requestId: string, projectId: string, operation = 'head.read') =>
  ({ version: 1, requestId, projectId, operation, payload: {} });

describe('project folder worker dispatcher', () => {
  it('refuses uninstalled and malformed operations without invoking handlers', async () => {
    const handler = vi.fn(async () => ({}));
    const dispatch = createProjectFolderWorkerDispatcher({ 'head.read': handler });
    expect(await dispatch(request('a', 'p', 'head.commit'))).toMatchObject({ ok: false, code: 'unavailable' });
    expect(await dispatch(request('a', 'p', 'arbitrary'))).toBeUndefined();
    expect(handler).not.toHaveBeenCalled();
  });

  it('serializes work for one project and allows a different project to proceed', async () => {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const seen: string[] = [];
    const dispatch = createProjectFolderWorkerDispatcher({
      'head.read': async entry => {
        seen.push(entry.requestId);
        if (entry.requestId === 'first') await blocked;
        return entry.projectId;
      },
    });
    const first = dispatch(request('first', 'p'));
    const second = dispatch(request('second', 'p'));
    const other = dispatch(request('other', 'q'));
    await expect(other).resolves.toMatchObject({ ok: true, value: 'q' });
    expect(seen).toEqual(['first', 'other']);
    release();
    await Promise.all([first, second]);
    expect(seen).toEqual(['first', 'other', 'second']);
  });

  it('sanitizes handler exceptions', async () => {
    const dispatch = createProjectFolderWorkerDispatcher({
      'head.read': async () => { throw new Error('C:\\private\\project.sqlite'); },
    });
    expect(await dispatch(request('first', 'p'))).toEqual({
      version: 1, requestId: 'first', ok: false, code: 'operation-failed',
    });
  });
});
