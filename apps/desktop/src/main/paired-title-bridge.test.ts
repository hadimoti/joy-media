import { describe, expect, it, vi } from 'vitest';
import {
  createPreparedEditPlan,
  InvalidProjectHeadInputError,
  PREPARED_EDIT_POLICY,
  StaleProjectHeadError,
} from '@joy-media/project-persistence/desktop';
import { PairedTitleOutcomeUnknownError } from './paired-title-action.js';
import {
  createPairedTitleBridge,
  isPairedTitleMainFrame,
  withInspectionTimeout,
} from './paired-title-bridge.js';
import { ProjectFolderWorkerOutcomeUnknownError } from '../store/project-folder-service.js';
import { ProjectFolderServiceError } from '../store/project-folder-worker-protocol.js';
import { PreparedPlanReadError } from './prepared-plan-import.js';

const key = '01234567-89ab-cdef-0123-456789abcdef';
const current = () => true;
const prepare = {
  version: 1,
  projectId: 'project-1',
  expectedRevision: 'r1',
  verb: 'prepare',
  title: 'JOY Media / رسانهٔ جوی',
};
const apply = { version: 1, projectId: 'project-1', expectedRevision: 'r1', verb: 'apply' };
const undo = { ...apply, expectedRevision: 'r2', verb: 'undo' };

describe('R4-03 inspection timeout', () => {
  it('returns undefined on timeout and clears the timer', async () => {
    vi.useFakeTimers();
    try {
      const result = withInspectionTimeout(new Promise<never>(() => {}), 50);
      await vi.advanceTimersByTimeAsync(50);
      expect(await result).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns a fast result and clears the timer', async () => {
    vi.useFakeTimers();
    try {
      expect(await withInspectionTimeout(Promise.resolve('head'), 50)).toBe('head');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns undefined on rejection and clears the timer', async () => {
    vi.useFakeTimers();
    try {
      expect(
        await withInspectionTimeout(Promise.reject(new Error('inspection failed')), 50),
      ).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses registration without recording a mount when inspection times out', async () => {
    vi.useFakeTimers();
    try {
      const { confirm, run } = setup();
      const bridge = createPairedTitleBridge({
        confirm,
        run,
        verifyMount: async () =>
          (await withInspectionTimeout(new Promise<boolean>(() => {}), 50)) === true,
      });
      const register = {
        version: 1,
        verb: 'prepared-plan-register',
        projectId: 'project-1',
        mountId: key,
        revision: 'r1',
      };
      const result = bridge.dispatch(register, current);
      await vi.advanceTimersByTimeAsync(50);
      expect(await result).toEqual({ kind: 'refused' });
      expect(
        await bridge.dispatch(
          {
            version: 1,
            verb: 'prepared-plan',
            projectId: 'project-1',
            mountId: key,
            expectedRevision: 'r1',
          },
          current,
        ),
      ).toEqual({ kind: 'remount-required' });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

function setup() {
  const confirm = vi
    .fn<Parameters<typeof createPairedTitleBridge>[0]['confirm']>()
    .mockResolvedValue(true);
  const run = vi
    .fn<Parameters<typeof createPairedTitleBridge>[0]['run']>()
    .mockImplementation(async (projectId, revision, request) =>
      request.verb === 'prepare'
        ? createPreparedEditPlan(projectId, revision, key, request.operation, PREPARED_EDIT_POLICY)
        : {
            version: 1,
            kind: 'edit-receipt',
            receipt: {
              projectId,
              baseRevision: revision,
              resultingRevision: request.verb === 'apply' ? 'r2' : 'r3',
            },
          },
    );
  return {
    confirm,
    run,
    bridge: createPairedTitleBridge({ confirm, run, verifyMount: async () => true }),
  };
}

describe('paired title Desktop IPC', () => {
  it('requires native confirmation and creates the human request identity in main', async () => {
    const { confirm, run } = setup();
    const confirmColor = vi.fn().mockResolvedValue(false);
    const runColor = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        kind: 'bound',
        value: {
          projectId: 'project-1',
          baseRevision: 'r1',
          resultingRevision: 'r2',
        },
      },
    });
    const bridge = createPairedTitleBridge({
      confirm,
      run,
      confirmColor,
      runColor,
      verifyMount: async () => true,
    });
    const input = {
      version: 1,
      verb: 'track-color',
      projectId: 'project-1',
      expectedRevision: 'r1',
      compositionId: 'root',
      trackId: 'track-0',
      color: 'forest',
    };
    expect(
      await bridge.dispatch({ ...input, actor: { type: 'human', id: 'forged' } }, current),
    ).toEqual({ kind: 'invalid-request' });
    expect(await bridge.dispatch(input, current)).toEqual({ kind: 'cancelled' });
    expect(runColor).not.toHaveBeenCalled();
    confirmColor.mockResolvedValueOnce(true);
    expect(await bridge.dispatch(input, current)).toEqual({ kind: 'applied', revision: 'r2' });
    expect(runColor).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'project-1',
        trackId: 'track-0',
        color: 'forest',
        revision: 'r1',
        requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      }),
      expect.any(AbortSignal),
    );
    expect(runColor.mock.calls[0]![0]).not.toHaveProperty('actor');
  });

  it('reports proven color stale but retains unknown for lost replies and revoked authority', async () => {
    const { confirm, run } = setup();
    const confirmColor = vi.fn().mockResolvedValue(true);
    const runColor = vi.fn();
    const bridge = createPairedTitleBridge({
      confirm,
      run,
      confirmColor,
      runColor,
      verifyMount: async () => true,
    });
    const input = {
      version: 1,
      verb: 'track-color',
      projectId: 'project-1',
      expectedRevision: 'r1',
      compositionId: 'root',
      trackId: 'track-0',
      color: 'forest',
    };
    runColor.mockRejectedValueOnce(new StaleProjectHeadError('r2'));
    await expect(bridge.dispatch(input, current)).resolves.toEqual({
      kind: 'stale',
      currentRevision: 'r2',
    });
    runColor.mockResolvedValueOnce({ ok: false, code: 'stale', currentRevision: 'r3' });
    await expect(bridge.dispatch(input, current)).resolves.toEqual({
      kind: 'stale',
      currentRevision: 'r3',
    });
    runColor.mockRejectedValueOnce(new PairedTitleOutcomeUnknownError());
    await expect(bridge.dispatch(input, current)).resolves.toEqual({ kind: 'unknown' });
    let active = true;
    runColor.mockImplementationOnce(async () => {
      active = false;
      throw new StaleProjectHeadError('r4');
    });
    await expect(bridge.dispatch(input, () => active)).resolves.toEqual({ kind: 'unknown' });
    runColor.mockResolvedValueOnce({ ok: false, code: 'stale', currentRevision: '../invalid' });
    await expect(bridge.dispatch(input, current)).resolves.toEqual({ kind: 'unknown' });
  });

  it('admits only the current packaged editor main frame', async () => {
    const senderFrame = { url: 'joy-media-app://renderer/' };
    const sender = { mainFrame: senderFrame };
    const win = { webContents: sender };
    expect(isPairedTitleMainFrame({ sender, senderFrame }, win)).toBe(true);
    for (const event of [
      { sender, senderFrame: { ...senderFrame } },
      { sender: { ...sender }, senderFrame },
      { sender, senderFrame: null },
    ])
      expect(isPairedTitleMainFrame(event, win)).toBe(false);
    senderFrame.url = 'http://localhost:5173/';
    const { bridge, confirm, run } = setup();
    const result = await bridge.dispatch(prepare, () =>
      isPairedTitleMainFrame({ sender, senderFrame }, win),
    );
    expect(result).toEqual({ kind: 'unavailable' });
    expect(confirm).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses loose requests and calls no CLI without native confirmation', async () => {
    const { bridge, confirm, run } = setup();
    for (const payload of [
      null,
      { ...prepare, version: 2 },
      { ...prepare, entry: 'elsewhere' },
      { ...prepare, projectId: '../other' },
      { ...prepare, title: 'first\nsecond' },
      { ...prepare, title: 'a'.repeat(121) },
      { ...apply, plan: {} },
      { ...prepare, verb: 'render' },
    ])
      await expect(bridge.dispatch(payload, current)).resolves.toEqual({ kind: 'invalid-request' });
    await expect(bridge.dispatch(apply, current)).resolves.toEqual({ kind: 'rejected' });
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockResolvedValueOnce(false);
    await expect(bridge.dispatch(prepare, current)).resolves.toEqual({ kind: 'cancelled' });
    expect(run).not.toHaveBeenCalled();
  });

  it('retains its fixed plan in main and projects only safe revisions back', async () => {
    const { bridge, confirm, run } = setup();
    await expect(bridge.dispatch(prepare, current)).resolves.toEqual({ kind: 'prepared' });
    await expect(bridge.dispatch({ ...apply, projectId: 'project-2' }, current)).resolves.toEqual({
      kind: 'rejected',
    });
    await expect(bridge.dispatch({ ...apply, expectedRevision: 'r9' }, current)).resolves.toEqual({
      kind: 'rejected',
    });
    await expect(bridge.dispatch(apply, current)).resolves.toEqual({
      kind: 'applied',
      revision: 'r2',
    });
    await expect(bridge.dispatch(undo, current)).resolves.toEqual({
      kind: 'undone',
      revision: 'r3',
    });
    await expect(bridge.dispatch(undo, current)).resolves.toEqual({ kind: 'rejected' });
    expect(confirm.mock.calls.map(([target]) => target)).toEqual([
      { verb: 'prepare', projectId: 'project-1', revision: 'r1', title: 'JOY Media / رسانهٔ جوی' },
      { verb: 'apply', projectId: 'project-1', revision: 'r1', title: 'JOY Media / رسانهٔ جوی' },
      { verb: 'undo', projectId: 'project-1', revision: 'r2', title: 'JOY Media / رسانهٔ جوی' },
    ]);
    const requests = run.mock.calls.map(([, , request]) => request);
    expect(requests[0]).toEqual({
      verb: 'prepare',
      operation: {
        kind: 'text.insertTemplate',
        templateId: 'clean-title',
        content: 'JOY Media / رسانهٔ جوی',
        startUs: 0,
        durationUs: 2_000_000,
        placementPreset: 'center',
      },
    });
    expect(requests[1]).toMatchObject({
      verb: 'apply',
      plan: { requestKey: key, baseRevision: 'r1' },
    });
    expect(requests[2]).toEqual({ ...requests[1], verb: 'undo' });
  });

  it('serializes prompts and revokes only the matching scope while awaiting consent', async () => {
    const { bridge, confirm, run } = setup();
    let settle!: (answer: boolean) => void;
    confirm.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    const pending = bridge.dispatch(prepare, current);
    await expect(bridge.dispatch(prepare, current)).resolves.toEqual({ kind: 'busy' });
    const signal = confirm.mock.calls[0]?.[1];
    bridge.cancel('project-2');
    expect(signal?.aborted).toBe(false);
    bridge.cancel('project-1');
    expect(signal?.aborted).toBe(true);
    settle(true);
    await expect(pending).resolves.toEqual({ kind: 'cancelled' });
    expect(run).not.toHaveBeenCalled();
  });

  it('rechecks the actual frame after the prompt resolves', async () => {
    const { bridge, confirm, run } = setup();
    let active = true;
    confirm.mockImplementationOnce(async () => {
      active = false;
      return true;
    });
    await expect(bridge.dispatch(prepare, () => active)).resolves.toEqual({ kind: 'cancelled' });
    expect(run).not.toHaveBeenCalled();
  });

  it('treats cancellation after dispatch as unknown and releases the main-owned plan', async () => {
    const { bridge, run } = setup();
    await bridge.dispatch(prepare, current);
    let reply!: (value: object) => void;
    run.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          reply = resolve;
        }),
    );
    const inFlight = bridge.dispatch(apply, current);
    await Promise.resolve();
    const signal = run.mock.calls[1]?.[3];
    bridge.cancel();
    expect(signal?.aborted).toBe(true);
    reply({
      version: 1,
      kind: 'edit-receipt',
      receipt: { projectId: 'project-1', baseRevision: 'r1', resultingRevision: 'r2' },
    });
    await expect(inFlight).resolves.toEqual({ kind: 'unknown' });
    await expect(bridge.dispatch(undo, current)).resolves.toEqual({ kind: 'rejected' });
  });

  it('distinguishes refusal, stale revision and unknown mutation results', async () => {
    const { bridge, run } = setup();
    run.mockResolvedValueOnce({ kind: 'prepared-edit', grant: 'private' });
    await expect(bridge.dispatch(prepare, current)).resolves.toEqual({ kind: 'unavailable' });
    await bridge.dispatch(prepare, current);
    run.mockRejectedValueOnce(new StaleProjectHeadError('r4'));
    await expect(bridge.dispatch(apply, current)).resolves.toEqual({
      kind: 'stale',
      currentRevision: 'r4',
    });
    run.mockRejectedValueOnce(new PairedTitleOutcomeUnknownError());
    await expect(bridge.dispatch(apply, current)).resolves.toEqual({ kind: 'unknown' });
    await expect(bridge.dispatch(apply, current)).resolves.toEqual({ kind: 'rejected' });
    await bridge.dispatch(prepare, current);
    run.mockResolvedValueOnce({
      version: 1,
      kind: 'edit-receipt',
      receipt: { projectId: 'other', baseRevision: 'r1', resultingRevision: 'r2' },
    });
    await expect(bridge.dispatch(apply, current)).resolves.toEqual({ kind: 'unknown' });
  });
});

describe('prepared plan chooser', () => {
  const input = {
    version: 1,
    verb: 'prepared-plan',
    projectId: 'project-1',
    mountId: key,
    expectedRevision: 'r1',
  };
  const plan = createPreparedEditPlan(
    'project-1',
    'r1',
    key,
    {
      kind: 'timeline.setTrackLabelColor' as const,
      compositionId: 'root',
      trackId: 'track-0',
      color: 'forest' as const,
    },
    PREPARED_EDIT_POLICY,
  );
  const digest = 'a'.repeat(64);
  const receipt = { projectId: 'project-1', baseRevision: 'r1', resultingRevision: 'r2' };
  const applied = {
    kind: 'applied',
    revision: 'r2',
    plan: { digest, compositionId: 'root', trackId: 'track-0', color: 'forest' },
  };
  async function fixture() {
    const { confirm, run } = setup();
    const choosePlan = vi
      .fn<NonNullable<Parameters<typeof createPairedTitleBridge>[0]['choosePlan']>>()
      .mockResolvedValue('plan.json');
    const readPlan = vi
      .fn<NonNullable<Parameters<typeof createPairedTitleBridge>[0]['readPlan']>>()
      .mockResolvedValue({ plan, digest });
    const handle = {
      kind: 'ready' as const,
      projectId: 'project-1',
      baseRevision: 'r1',
      apply: vi.fn().mockResolvedValue({
        kind: 'applied',
        projectId: 'project-1',
        currentRevision: 'r2',
        receipt,
      }),
      cancel: vi.fn().mockResolvedValue(undefined),
      reconcile: vi.fn().mockResolvedValue({
        kind: 'receipt-found',
        projectId: 'project-1',
        currentRevision: 'r2',
        receipt,
        attribution: 'unattributed',
      }),
      forgetReceipt: vi.fn().mockResolvedValue(undefined),
    };
    const inspectPlan = vi
      .fn<NonNullable<Parameters<typeof createPairedTitleBridge>[0]['inspectPlan']>>()
      .mockResolvedValue(handle);
    const confirmPlan = vi
      .fn<NonNullable<Parameters<typeof createPairedTitleBridge>[0]['confirmPlan']>>()
      .mockResolvedValue(true);
    const bridge = createPairedTitleBridge({
      confirm,
      run,
      choosePlan,
      readPlan,
      inspectPlan,
      confirmPlan,
      verifyMount: async () => true,
    });
    await bridge.dispatch(
      {
        version: 1,
        verb: 'prepared-plan-register',
        projectId: input.projectId,
        mountId: key,
        revision: 'r1',
      },
      current,
    );
    return { bridge, choosePlan, readPlan, inspectPlan, confirmPlan, handle };
  }

  it('R4-01 registers only a verified mount', async () => {
    const { confirm, run } = setup();
    const verifyMount = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const bridge = createPairedTitleBridge({ confirm, run, verifyMount });
    const register = {
      version: 1,
      verb: 'prepared-plan-register',
      projectId: input.projectId,
      mountId: key,
      revision: 'r1',
    };
    expect(await bridge.dispatch(register, current)).toEqual({ kind: 'refused' });
    expect(await bridge.dispatch(register, current)).toEqual({ kind: 'registered' });
  });

  it('R4-01 rejects throwing verification and preserves the prior mount', async () => {
    const { confirm, run } = setup();
    const verifyMount = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error('failure'));
    const bridge = createPairedTitleBridge({ confirm, run, verifyMount });
    const register = {
      version: 1,
      verb: 'prepared-plan-register',
      projectId: input.projectId,
      mountId: key,
      revision: 'r1',
    };
    expect(await bridge.dispatch(register, current)).toEqual({ kind: 'registered' });
    expect(
      await bridge.dispatch(
        { ...register, projectId: 'other', mountId: '11111111-1111-1111-1111-111111111111' },
        current,
      ),
    ).toEqual({ kind: 'refused' });
    expect(await bridge.dispatch({ ...input, projectId: 'other' }, current)).toEqual({
      kind: 'unavailable',
    });
    expect(await bridge.dispatch(input, current)).toEqual({ kind: 'unavailable' });
  });

  it('R4-01 only the latest concurrent registration can commit', async () => {
    const { confirm, run } = setup();
    let finish!: (value: boolean) => void;
    const verifyMount = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValueOnce(true);
    const bridge = createPairedTitleBridge({ confirm, run, verifyMount });
    const register = {
      version: 1,
      verb: 'prepared-plan-register',
      projectId: input.projectId,
      mountId: key,
      revision: 'r1',
    };
    const older = bridge.dispatch(register, current);
    const next = '11111111-1111-1111-1111-111111111111';
    expect(
      await bridge.dispatch({ ...register, projectId: 'other', mountId: next }, current),
    ).toEqual({ kind: 'registered' });
    finish(true);
    expect(await older).toEqual({ kind: 'refused' });
    expect(await bridge.dispatch(input, current)).toEqual({ kind: 'remount-required' });
    expect(await bridge.dispatch({ ...input, projectId: 'other', mountId: next }, current)).toEqual(
      { kind: 'unavailable' },
    );
  });

  it('R4-01 a switched-away project can register a fresh mount and import again', async () => {
    const f = await fixture();
    const other = '11111111-1111-1111-1111-111111111111';
    const fresh = '22222222-2222-2222-2222-222222222222';
    const register = {
      version: 1,
      verb: 'prepared-plan-register',
      projectId: 'other',
      mountId: other,
      revision: 'r1',
    };
    expect(await f.bridge.dispatch(register, current)).toEqual({ kind: 'registered' });
    expect(await f.bridge.dispatch(input, current)).toEqual({ kind: 'remount-required' });
    expect(
      await f.bridge.dispatch({ ...register, projectId: input.projectId, mountId: fresh }, current),
    ).toEqual({ kind: 'registered' });
    expect(await f.bridge.dispatch({ ...input, mountId: fresh }, current)).toEqual(applied);
  });

  it.each(['switch', 'close', 'forget'] as const)(
    'MOUNT-02 %s retires the mount and aborts its import',
    async (action) => {
      const f = await fixture();
      let resolve!: (path: string | undefined) => void;
      f.choosePlan.mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolve = r;
          }),
      );
      const pending = f.bridge.dispatch(input, current);
      if (action === 'switch')
        await f.bridge.dispatch(
          {
            version: 1,
            verb: 'prepared-plan-register',
            projectId: 'another-project',
            mountId: '11111111-1111-1111-1111-111111111111',
            revision: 'r1',
          },
          current,
        );
      else if (action === 'close') f.bridge.noteClosed(0, input.projectId);
      else f.bridge.forgetWindow(0);
      expect(f.choosePlan.mock.calls[0]?.[0].aborted).toBe(true);
      expect(await pending).toEqual({ kind: 'unavailable' });
      expect(await f.bridge.dispatch(input, current)).toEqual({ kind: 'remount-required' });
      resolve(undefined);
    },
  );

  it('MOUNT-03 checks folder binding at admission and immediately before apply', async () => {
    const { confirm, run } = setup();
    const choosePlan = vi.fn().mockResolvedValue('plan.json');
    const readPlan = vi.fn().mockResolvedValue({ plan, digest });
    const handle = {
      kind: 'ready' as const,
      projectId: input.projectId,
      baseRevision: 'r1',
      apply: vi.fn(),
      cancel: vi.fn().mockResolvedValue(undefined),
      reconcile: vi.fn(),
      forgetReceipt: vi.fn(),
    };
    const inspectPlan = vi.fn().mockResolvedValue(handle);
    const confirmPlan = vi.fn().mockResolvedValue(true);
    const isFolderBound = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const bridge = createPairedTitleBridge({
      confirm,
      run,
      choosePlan,
      readPlan,
      inspectPlan,
      confirmPlan,
      isFolderBound,
      verifyMount: async () => true,
    });
    await bridge.dispatch(
      {
        version: 1,
        verb: 'prepared-plan-register',
        projectId: input.projectId,
        mountId: key,
        revision: 'r1',
      },
      current,
    );
    expect(await bridge.dispatch(input, current)).toEqual({ kind: 'unavailable' });
    expect(choosePlan).not.toHaveBeenCalled();
    expect(await bridge.dispatch(input, current)).toEqual({ kind: 'unavailable' });
    expect(handle.cancel).toHaveBeenCalledOnce();
    expect(handle.apply).not.toHaveBeenCalled();
  });

  it.each(['this-attempt', 'unattributed'] as const)(
    'MOUNT-04 maps reconciliation attribution %s',
    async (attribution) => {
      const f = await fixture();
      f.handle.apply.mockRejectedValueOnce(new ProjectFolderWorkerOutcomeUnknownError());
      f.handle.reconcile.mockResolvedValueOnce({
        kind: 'receipt-found',
        projectId: input.projectId,
        currentRevision: receipt.resultingRevision,
        receipt,
        attribution,
      });
      expect(await f.bridge.dispatch(input, current)).toEqual(
        attribution === 'this-attempt' ? applied : { kind: 'receipt-unattributed', revision: 'r2' },
      );
    },
  );

  it('R4-02 moved-head this-attempt returns applied-head-moved with both revisions and no plan', async () => {
    const f = await fixture();
    f.handle.apply.mockRejectedValueOnce(new ProjectFolderWorkerOutcomeUnknownError());
    f.handle.reconcile.mockResolvedValueOnce({
      kind: 'receipt-found',
      projectId: input.projectId,
      currentRevision: 'r3',
      receipt,
      attribution: 'this-attempt',
    });
    expect(await f.bridge.dispatch(input, current)).toEqual({
      kind: 'applied-head-moved',
      revision: 'r3',
      appliedRevision: 'r2',
    });
  });

  it('R2-01 refuses unregistered, retired and cross-window mounts; cancel retires registrations', async () => {
    const f = await fixture();
    const register = {
      version: 1,
      verb: 'prepared-plan-register',
      projectId: input.projectId,
      mountId: key,
      revision: 'r1',
    };
    expect(await f.bridge.dispatch(input, current, 2)).toEqual({ kind: 'remount-required' });
    expect(await f.bridge.dispatch(register, current, 2)).toEqual({ kind: 'refused' });
    await f.bridge.dispatch(
      { version: 1, verb: 'prepared-plan-revoke', projectId: input.projectId, mountId: key },
      current,
    );
    expect(await f.bridge.dispatch(input, current)).toEqual({ kind: 'remount-required' });
    expect(await f.bridge.dispatch(register, current)).toEqual({ kind: 'refused' });
    const next = '11111111-1111-1111-1111-111111111111';
    expect(await f.bridge.dispatch({ ...register, mountId: next }, current)).toEqual({
      kind: 'registered',
    });
    expect(await f.bridge.dispatch({ ...input, mountId: next }, current)).toEqual(applied);
    f.bridge.cancel();
    expect(await f.bridge.dispatch({ ...register, mountId: next }, current)).toEqual({
      kind: 'refused',
    });
  });

  it.each(['choose', 'read', 'inspect', 'confirm', 'before apply', 'revoke before apply'] as const)(
    'R2-01 refuses the import when the window switches mount at each boundary: %s',
    async (boundary) => {
      const f = await fixture();
      const next = '11111111-1111-1111-1111-111111111111';
      const register = {
        version: 1,
        verb: 'prepared-plan-register',
        projectId: input.projectId,
        mountId: next,
        revision: 'r1',
      };
      const revoke = {
        version: 1,
        verb: 'prepared-plan-revoke',
        projectId: input.projectId,
        mountId: key,
      };
      const switchMount = async () => {
        expect(await f.bridge.dispatch(register, current)).toEqual({ kind: 'registered' });
      };
      if (boundary === 'choose')
        f.choosePlan.mockImplementationOnce(async () => {
          await switchMount();
          return 'plan.json';
        });
      if (boundary === 'read')
        f.readPlan.mockImplementationOnce(async () => {
          await switchMount();
          return { plan, digest };
        });
      if (boundary === 'inspect')
        f.inspectPlan.mockImplementationOnce(async () => {
          await switchMount();
          return f.handle;
        });
      if (boundary === 'confirm')
        f.confirmPlan.mockImplementationOnce(async () => {
          await switchMount();
          return true;
        });
      if (boundary === 'before apply' || boundary === 'revoke before apply') {
        f.confirmPlan.mockImplementationOnce(async () => {
          await Promise.resolve();
          if (boundary === 'before apply') await switchMount();
          else expect(await f.bridge.dispatch(revoke, current)).toEqual({ kind: 'revoked' });
          return true;
        });
      }
      expect(await f.bridge.dispatch(input, current)).toEqual({ kind: 'unavailable' });
      expect(f.handle.apply).not.toHaveBeenCalled();
      if (boundary === 'choose' || boundary === 'read')
        expect(f.handle.cancel).not.toHaveBeenCalled();
      else expect(f.handle.cancel).toHaveBeenCalledOnce();
      if (boundary === 'revoke before apply') await switchMount();
      await Promise.resolve();
      await Promise.resolve();
      expect(await f.bridge.dispatch({ ...input, mountId: next }, current)).toEqual(applied);
    },
  );

  it('R2-04 refuses a second picker while the first native dialog is still open after revoke', async () => {
    const f = await fixture();
    let resolve!: (path: string | undefined) => void;
    f.choosePlan.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const first = f.bridge.dispatch(input, current);
    await Promise.resolve();
    await f.bridge.dispatch(
      { version: 1, verb: 'prepared-plan-revoke', projectId: input.projectId, mountId: key },
      current,
    );
    expect(await first).toEqual({ kind: 'unavailable' });
    const next = '11111111-1111-1111-1111-111111111111';
    await f.bridge.dispatch(
      {
        version: 1,
        verb: 'prepared-plan-register',
        projectId: input.projectId,
        mountId: next,
        revision: 'r1',
      },
      current,
    );
    expect(await f.bridge.dispatch({ ...input, mountId: next }, current)).toEqual({ kind: 'busy' });
    resolve('late.json');
    await Promise.resolve();
    await Promise.resolve();
    expect(await f.bridge.dispatch({ ...input, mountId: next }, current)).toEqual(applied);
    expect(f.readPlan).toHaveBeenCalledTimes(1);
    expect(f.readPlan.mock.calls[0]?.[0]).not.toBe('late.json');
  });

  it('R2-05 reports request-conflict distinctly from busy', async () => {
    const f = await fixture();
    f.inspectPlan.mockRejectedValueOnce(new ProjectFolderServiceError('request-conflict'));
    expect(await f.bridge.dispatch(input, current)).toEqual({
      kind: 'rejected',
      reason: 'request-conflict',
    });
    f.inspectPlan.mockRejectedValueOnce(new ProjectFolderServiceError('busy'));
    expect(await f.bridge.dispatch(input, current)).toEqual({ kind: 'busy' });
  });

  it('rejects malformed requests and serializes the chooser', async () => {
    const f = await fixture();
    for (const bad of [
      { ...input, extra: true },
      { ...input, projectId: '../x' },
      { ...input, version: 2 },
      { ...input, expectedRevision: '' },
    ])
      expect(await f.bridge.dispatch(bad, current)).toEqual({ kind: 'invalid-request' });
    let resolve!: (path: string | undefined) => void;
    f.choosePlan.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const pending = f.bridge.dispatch(input, current);
    expect(await f.bridge.dispatch(input, current)).toEqual({ kind: 'busy' });
    await Promise.resolve();
    resolve(undefined);
    expect(await pending).toEqual({ kind: 'cancelled' });
    expect(f.inspectPlan).not.toHaveBeenCalled();
  });

  it('F02 inspects before rejecting stale plans and F08 sanitizes errors', async () => {
    const f = await fixture();
    for (const message of ['oversized', 'invalid', 'wrong project']) {
      f.readPlan.mockRejectedValueOnce(new Error(message));
      expect(await f.bridge.dispatch(input, current)).toEqual({ kind: 'unavailable' });
    }
    f.readPlan.mockResolvedValueOnce({ plan: { ...plan, baseRevision: 'r0' }, digest });
    expect(await f.bridge.dispatch(input, current)).toEqual({ kind: 'stale' });
    expect(f.inspectPlan).toHaveBeenCalledOnce();
    expect(f.handle.cancel).toHaveBeenCalledOnce();
  });

  it('cancels a denied or revoked offer without applying', async () => {
    const f = await fixture();
    f.confirmPlan.mockResolvedValueOnce(false);
    expect(await f.bridge.dispatch(input, current)).toEqual({ kind: 'cancelled' });
    expect(f.handle.cancel).toHaveBeenCalledTimes(1);
    let active = true;
    f.confirmPlan.mockImplementationOnce(async () => {
      active = false;
      return true;
    });
    expect(await f.bridge.dispatch(input, () => active)).toEqual({ kind: 'unavailable' });
    expect(f.handle.cancel).toHaveBeenCalledTimes(2);
    expect(f.handle.apply).not.toHaveBeenCalled();
  });

  it('rechecks authority after choosing and immediately before applying', async () => {
    const f = await fixture();
    let active = true;
    f.choosePlan.mockImplementationOnce(async () => {
      active = false;
      return 'plan.json';
    });
    expect(await f.bridge.dispatch(input, () => active)).toEqual({ kind: 'unavailable' });
    expect(f.inspectPlan).not.toHaveBeenCalled();
    let checks = 0;
    expect(await f.bridge.dispatch(input, () => ++checks < 7)).toEqual({ kind: 'unavailable' });
    expect(f.handle.cancel).toHaveBeenCalledOnce();
    expect(f.handle.apply).not.toHaveBeenCalled();
  });

  it('keeps historical results informational and returns only the fixed plan on success', async () => {
    const f = await fixture();
    f.inspectPlan.mockResolvedValueOnce({
      kind: 'already-applied',
      projectId: 'project-1',
      currentRevision: 'r2',
      receipt,
    });
    expect(await f.bridge.dispatch({ ...input, expectedRevision: 'r2' }, current)).toEqual({
      kind: 'already-applied',
      revision: 'r2',
    });
    expect(f.confirmPlan).not.toHaveBeenCalled();
    expect(await f.bridge.dispatch(input, current)).toEqual(applied);
    expect(f.confirmPlan).toHaveBeenCalledWith({ plan, digest }, expect.any(AbortSignal));
    expect(f.handle.apply).toHaveBeenCalledOnce();
  });

  it('reconciles an uncertain dispatch once, without a second apply', async () => {
    const f = await fixture();
    f.handle.apply.mockRejectedValue(new ProjectFolderWorkerOutcomeUnknownError());
    expect(await f.bridge.dispatch(input, current)).toEqual({
      kind: 'receipt-unattributed',
      revision: 'r2',
    });
    expect(f.handle.reconcile).toHaveBeenCalledOnce();
    f.handle.reconcile.mockResolvedValueOnce({
      kind: 'receipt-missing',
      projectId: 'project-1',
      currentRevision: 'r1',
    });
    expect(await f.bridge.dispatch(input, current)).toEqual({ kind: 'unknown' });
    expect(f.handle.reconcile).toHaveBeenCalledTimes(2);
    expect(f.handle.apply).toHaveBeenCalledTimes(2);
  });

  it('maps inspection failures and reconciles malformed or interrupted outcomes', async () => {
    const f = await fixture();
    f.inspectPlan.mockRejectedValueOnce(new StaleProjectHeadError('r2'));
    expect(await f.bridge.dispatch(input, current)).toEqual({ kind: 'stale' });
    f.inspectPlan.mockRejectedValueOnce(new ProjectFolderServiceError('busy'));
    expect(await f.bridge.dispatch(input, current)).toEqual({ kind: 'busy' });
    f.inspectPlan.mockRejectedValueOnce(new Error('unavailable'));
    expect(await f.bridge.dispatch(input, current)).toEqual({ kind: 'unavailable' });
    f.handle.apply.mockResolvedValueOnce(null);
    expect(await f.bridge.dispatch(input, current)).toEqual({
      kind: 'receipt-unattributed',
      revision: 'r2',
    });
    f.handle.apply.mockImplementationOnce(async () => {
      f.bridge.cancel();
      throw new Error('aborted');
    });
    expect(await f.bridge.dispatch(input, current)).toEqual({
      kind: 'receipt-unattributed',
      revision: 'r2',
    });
    expect(f.handle.apply).toHaveBeenCalledTimes(2);
    expect(f.handle.reconcile).toHaveBeenCalledTimes(2);
  });

  it('aborts an in-flight chooser on window close', async () => {
    const f = await fixture();
    let resolve!: (path: string | undefined) => void;
    f.choosePlan.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const pending = f.bridge.dispatch(input, current);
    await Promise.resolve();
    f.bridge.cancel();
    resolve('plan.json');
    expect(await pending).toEqual({ kind: 'unavailable' });
    expect(f.inspectPlan).not.toHaveBeenCalled();
  });

  it('F01 F07 revokes the matching mount, releases a pending chooser and ignores its late result', async () => {
    const f = await fixture();
    let resolve!: (path: string | undefined) => void;
    f.choosePlan.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const first = f.bridge.dispatch(input, current);
    const revoke = {
      version: 1,
      verb: 'prepared-plan-revoke',
      projectId: input.projectId,
      mountId: input.mountId,
    };
    expect(
      await f.bridge.dispatch(
        { ...revoke, mountId: '11111111-1111-1111-1111-111111111111' },
        current,
      ),
    ).toEqual({ kind: 'revoked' });
    expect(await f.bridge.dispatch(input, current)).toEqual({ kind: 'busy' });
    expect(await f.bridge.dispatch(revoke, current)).toEqual({ kind: 'revoked' });
    expect(await first).toEqual({ kind: 'unavailable' });
    expect(await f.bridge.dispatch(input, current)).toEqual({ kind: 'remount-required' });
    resolve('late.json');
    await Promise.resolve();
    expect(f.readPlan).not.toHaveBeenCalled();
  });

  it('F01 F07 revokes a pending read and ignores its late result', async () => {
    const f = await fixture();
    let resolve!: (offer: { plan: typeof plan; digest: string }) => void;
    f.readPlan.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const first = f.bridge.dispatch(input, current);
    while (f.readPlan.mock.calls.length === 0) await Promise.resolve();
    await f.bridge.dispatch(
      { version: 1, verb: 'prepared-plan-revoke', projectId: input.projectId, mountId: key },
      current,
    );
    expect(await first).toEqual({ kind: 'unavailable' });
    expect(await f.bridge.dispatch(input, current)).toEqual({ kind: 'remount-required' });
    resolve({ plan, digest });
    await Promise.resolve();
    expect(f.inspectPlan).not.toHaveBeenCalled();
  });

  it('F01 cancels a handle revoked at inspect or confirm', async () => {
    for (const boundary of ['inspect', 'confirm'] as const) {
      const f = await fixture();
      const revoke = () =>
        f.bridge.dispatch(
          { version: 1, verb: 'prepared-plan-revoke', projectId: input.projectId, mountId: key },
          current,
        );
      if (boundary === 'inspect')
        f.inspectPlan.mockImplementationOnce(async () => {
          await revoke();
          return f.handle;
        });
      else
        f.confirmPlan.mockImplementationOnce(async () => {
          await revoke();
          return true;
        });
      expect(await f.bridge.dispatch(input, current)).toEqual({ kind: 'unavailable' });
      expect(f.handle.cancel).toHaveBeenCalledOnce();
      expect(f.handle.apply).not.toHaveBeenCalled();
    }
  });

  it('F01 stops at choose and read boundaries when the mount is revoked', async () => {
    for (const boundary of ['choose', 'read'] as const) {
      const f = await fixture();
      const revoke = () =>
        f.bridge.dispatch(
          { version: 1, verb: 'prepared-plan-revoke', projectId: input.projectId, mountId: key },
          current,
        );
      if (boundary === 'choose')
        f.choosePlan.mockImplementationOnce(async () => {
          await revoke();
          return 'late.json';
        });
      else
        f.readPlan.mockImplementationOnce(async () => {
          await revoke();
          return { plan, digest };
        });
      expect(await f.bridge.dispatch(input, current)).toEqual({ kind: 'unavailable' });
      expect(f.inspectPlan).not.toHaveBeenCalled();
      expect(f.handle.apply).not.toHaveBeenCalled();
    }
  });

  it('F04 reports apply already-applied and reconciliation failure separately', async () => {
    const f = await fixture();
    f.handle.apply.mockResolvedValueOnce({
      kind: 'already-applied',
      projectId: input.projectId,
      currentRevision: 'r2',
      receipt,
    });
    expect(await f.bridge.dispatch(input, current)).toEqual({
      kind: 'already-applied',
      revision: 'r2',
    });
    f.handle.apply.mockRejectedValueOnce(new ProjectFolderWorkerOutcomeUnknownError());
    f.handle.reconcile.mockRejectedValueOnce(new Error('private path'));
    expect(await f.bridge.dispatch(input, current)).toEqual({ kind: 'unknown' });
  });

  it('R3-02 revoke retires the current mount and aborts its pending import', async () => {
    const f = await fixture();
    let resolve!: (path: string | undefined) => void;
    f.choosePlan.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const pending = f.bridge.dispatch(input, current);
    const request = {
      version: 1,
      verb: 'prepared-plan-revoke',
      projectId: 'different-project',
      mountId: key,
    };
    expect(await f.bridge.dispatch(request, current)).toEqual({ kind: 'revoked' });
    expect(f.choosePlan.mock.calls[0]?.[0].aborted).toBe(true);
    expect(await pending).toEqual({ kind: 'unavailable' });
    expect(await f.bridge.dispatch(input, current)).toEqual({ kind: 'remount-required' });
    expect(
      await f.bridge.dispatch(
        { ...request, verb: 'prepared-plan-register', projectId: input.projectId, revision: 'r1' },
        current,
      ),
    ).toEqual({ kind: 'refused' });
    resolve(undefined);
  });

  it('R3-05 maps every typed worker code without exception text', async () => {
    const f = await fixture();
    const cases = [
      ['request-retired', { kind: 'rejected', reason: 'request-retired' }],
      ['trashed', { kind: 'rejected', reason: 'project-trashed' }],
      ['changed', { kind: 'rejected', reason: 'project-changed' }],
      ['invalid-input', { kind: 'rejected', reason: 'invalid-plan' }],
      ['publication-in-progress', { kind: 'busy' }],
      ['lifecycle-conflict', { kind: 'busy' }],
      ['busy', { kind: 'busy' }],
      ['stale', { kind: 'stale' }],
      ['request-conflict', { kind: 'rejected', reason: 'request-conflict' }],
      ['EDIT_OPERATION_REJECTED', { kind: 'rejected', reason: 'operation-rejected' }],
      ['EDIT_TRACK_DECK_MISMATCH', { kind: 'rejected', reason: 'operation-rejected' }],
      ...['io', 'operation-failed', 'paired-edit-unavailable', 'recovery'].map(
        (code) => [code, { kind: 'unavailable' }] as const,
      ),
    ] as const;
    for (const [code, result] of cases) {
      f.inspectPlan.mockRejectedValueOnce(new ProjectFolderServiceError(code));
      expect(await f.bridge.dispatch(input, current)).toEqual(result);
      f.handle.apply.mockRejectedValueOnce(new ProjectFolderServiceError(code));
      expect(await f.bridge.dispatch(input, current)).toEqual(result);
    }
    for (const stage of [f.inspectPlan, f.handle.apply]) {
      stage.mockRejectedValueOnce(new InvalidProjectHeadInputError('private path'));
      expect(await f.bridge.dispatch(input, current)).toEqual({
        kind: 'rejected',
        reason: 'invalid-plan',
      });
    }
  });

  it('F08 maps typed reader and worker refusals without exception text', async () => {
    const f = await fixture();
    for (const code of [
      'too-large',
      'not-a-file',
      'unreadable',
      'invalid-plan',
      'wrong-project',
    ] as const) {
      f.readPlan.mockRejectedValueOnce(new PreparedPlanReadError(code));
      expect(await f.bridge.dispatch(input, current)).toEqual({ kind: 'rejected', reason: code });
    }
    for (const [code, result] of [
      ['request-conflict', { kind: 'rejected', reason: 'request-conflict' }],
      ['EDIT_TRACK_DECK_MISMATCH', { kind: 'rejected', reason: 'operation-rejected' }],
      ['EDIT_OPERATION_REJECTED', { kind: 'rejected', reason: 'operation-rejected' }],
    ] as const) {
      f.inspectPlan.mockRejectedValueOnce(new ProjectFolderServiceError(code));
      expect(await f.bridge.dispatch(input, current)).toEqual(result);
    }
  });
});
