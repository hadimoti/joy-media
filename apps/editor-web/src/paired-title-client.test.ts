import { describe, expect, it, vi } from 'vitest';
import {
  createPreparedEditPlan,
  PREPARED_EDIT_POLICY,
  validatePreparedTrackColorPlan,
} from '@joy-media/project-persistence/desktop';
import {
  invokePreparedPlanImport,
  registerPreparedPlanMount,
  revokePreparedPlanImport,
} from './paired-title-client.js';

const mount = '01234567-89ab-4cde-8fab-0123456789ab';
const plan = { digest: 'a'.repeat(64), compositionId: 'root', trackId: 'track-0', color: 'forest' };
const applied = { kind: 'applied', revision: 'rev-2', plan };
const invokeReply = (reply: unknown) =>
  invokePreparedPlanImport({ invoke: async () => reply }, 'p', mount, 'rev-1');

describe('prepared plan client', () => {
  it('R2-01 registers with an exact request and accepts only an exact registered reply', async () => {
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'registered' })
      .mockResolvedValueOnce({ kind: 'registered', extra: true })
      .mockResolvedValueOnce({ kind: 'refused' });
    expect(await registerPreparedPlanMount({ invoke }, 'project-1', mount, 'rev-1')).toBe(true);
    expect(invoke).toHaveBeenCalledWith('desktop.media.project.folder.paired-title', {
      version: 1,
      verb: 'prepared-plan-register',
      projectId: 'project-1',
      mountId: mount,
      revision: 'rev-1',
    });
    expect(await registerPreparedPlanMount({ invoke }, 'project-1', mount, 'rev-1')).toBe(false);
    expect(await registerPreparedPlanMount({ invoke }, 'project-1', mount, 'rev-1')).toBe(false);
  });
  it('F01 sends the exact mount-bound request and revoke', async () => {
    const invoke = vi.fn(async () => applied);
    expect(await invokePreparedPlanImport({ invoke }, 'project-1', mount, 'rev-1')).toEqual(
      applied,
    );
    expect(invoke).toHaveBeenLastCalledWith('desktop.media.project.folder.paired-title', {
      version: 1,
      verb: 'prepared-plan',
      projectId: 'project-1',
      mountId: mount,
      expectedRevision: 'rev-1',
    });
    await revokePreparedPlanImport({ invoke }, 'project-1', mount);
    expect(invoke).toHaveBeenLastCalledWith('desktop.media.project.folder.paired-title', {
      version: 1,
      verb: 'prepared-plan-revoke',
      projectId: 'project-1',
      mountId: mount,
    });
  });
  it.each(['cancelled', 'stale', 'busy', 'unavailable', 'unknown'])('accepts %s', async (kind) => {
    expect(await invokeReply({ kind })).toEqual({ kind });
  });
  it.each(['already-applied', 'receipt-unattributed'])('accepts %s receipt', async (kind) => {
    expect(await invokeReply({ kind, revision: 'rev-1' })).toEqual({ kind, revision: 'rev-1' });
  });
  it('R4-02 accepts only exact moved-head identities and R4-01 accepts remount-required', async () => {
    const moved = { kind: 'applied-head-moved', revision: 'rev-3', appliedRevision: 'rev-2' };
    expect(await invokeReply(moved)).toEqual(moved);
    expect(await invokeReply({ ...moved, extra: true })).toEqual({ kind: 'unknown' });
    expect(await invokeReply({ ...moved, appliedRevision: '' })).toEqual({ kind: 'unknown' });
    expect(await invokeReply({ ...moved, revision: '/' })).toEqual({ kind: 'unknown' });
    expect(await invokeReply({ kind: 'remount-required' })).toEqual({ kind: 'remount-required' });
    expect(await invokeReply({ kind: 'remount-required', extra: true })).toEqual({
      kind: 'unknown',
    });
  });
  it.each([
    'invalid-plan',
    'too-large',
    'not-a-file',
    'unreadable',
    'wrong-project',
    'operation-rejected',
    'unsafe-path',
    'request-conflict',
    'request-retired',
    'project-trashed',
    'project-changed',
  ])('F08 accepts rejection %s', async (reason) => {
    expect(await invokeReply({ kind: 'rejected', reason })).toEqual({ kind: 'rejected', reason });
  });
  it('maps invalid requests', async () => {
    expect(await invokeReply({ kind: 'invalid-request' })).toEqual({
      kind: 'rejected',
      reason: 'invalid-plan',
    });
  });
  it('F03 accepts exactly the validator operation ID grammar', async () => {
    for (const id of ['comp:1', 'bad/id']) {
      const operation = {
        kind: 'timeline.setTrackLabelColor' as const,
        compositionId: id,
        trackId: id === 'comp:1' ? 'track:1' : id,
        color: 'forest' as const,
      };
      const candidate = createPreparedEditPlan(
        'p',
        'rev-1',
        mount,
        operation,
        PREPARED_EDIT_POLICY,
      );
      const valid = validatePreparedTrackColorPlan(candidate, 'p') !== undefined;
      expect(valid).toBe(id === 'comp:1');
      const reply = {
        ...applied,
        plan: { ...plan, compositionId: operation.compositionId, trackId: operation.trackId },
      };
      expect(await invokeReply(reply)).toEqual(valid ? reply : { kind: 'unknown' });
    }
  });
  it.each([
    { ...applied, extra: true },
    { ...applied, revision: 'rev-1' },
    { ...applied, plan: { ...plan, digest: 'A'.repeat(64) } },
    { ...applied, plan: { ...plan, color: 'red' } },
    { ...applied, plan: { ...plan, extra: true } },
    { kind: 'stale', revision: 'rev-2' },
    { kind: 'already-applied', revision: '' },
    { kind: 'rejected' },
    { kind: 'rejected', reason: 'invalid-plan', extra: true },
    null,
  ])('rejects malformed reply %#', async (reply) => {
    expect(await invokeReply(reply)).toEqual({ kind: 'unknown' });
  });
  it('treats a lost reply as unknown', async () => {
    expect(
      await invokePreparedPlanImport(
        {
          invoke: async () => {
            throw new Error('lost');
          },
        },
        'p',
        mount,
        'rev-1',
      ),
    ).toEqual({ kind: 'unknown' });
  });
});
