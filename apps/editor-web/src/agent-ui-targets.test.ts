import { describe, expect, it } from 'vitest';
import {
  inferJoyAgentTaskKind,
  mapAgentToolToSurface,
  mapAgentToolToTargets,
  resolveValidatedOperationDispatch,
  semanticSurfaceForTarget,
  targetForJoyAgentTask,
  targetsForJoyCodeOperations,
  targetsForUncommittedJoyCodeActivity,
  trustedFeatureToolForRequest,
  verifyResolvedTargetGeometry,
} from './agent-ui-targets.js';
import {
  cloneJoyAgentRunEvent,
  createJoyAgentLiveActivityTracker,
  isJoyAgentRunEvent,
  JOY_AGENT_SCOPED_RUN_EVENT_VERSION,
} from './joy-agent/run-events.js';

describe('JOY agent trusted UI target map', () => {
  const snapshot = {
    clipIds: new Set(['clip-a']),
    trackIds: new Set(['track-v1']),
    assetIds: new Set(['asset-a']),
    propertyKeys: new Set(['opacity']),
    briefIds: new Set(['brief-a']),
    sceneIds: new Set(['scene-a']),
  };

  it('maps create/enhance tools to durable panels and nested sections', () => {
    expect(mapAgentToolToTargets({ tool: 'create_text' }, snapshot)).toEqual([
      { panelId: 'media', sectionId: 'text' },
    ]);
    expect(mapAgentToolToTargets({ tool: 'enhance_transitions' }, snapshot)).toEqual([
      { panelId: 'effects', sectionId: 'transitions' },
    ]);
    expect(trustedFeatureToolForRequest({ tool: 'enhance_color' })).toBe('color');
  });

  it('keeps valid entity IDs and drops IDs outside the trusted snapshot', () => {
    expect(
      mapAgentToolToTargets(
        { tool: 'propose_timeline', entityIds: ['clip-a', 'clip-forged'] },
        snapshot,
      ),
    ).toEqual([
      {
        panelId: 'timeline',
        sectionId: 'timeline',
        entity: { kind: 'clip', id: 'clip-a' },
      },
    ]);
    expect(
      mapAgentToolToTargets({ tool: 'read_timeline', entityIds: ['clip-a'] }, snapshot),
    ).toEqual([
      {
        panelId: 'timeline',
        sectionId: 'timeline',
        entity: { kind: 'clip', id: 'clip-a' },
      },
    ]);
  });

  it('ignores provider-supplied routing fields and falls back unknown tools to Joy Code', () => {
    expect(
      mapAgentToolToSurface({
        tool: 'unknown_provider_tool',
        panelId: 'plugins',
        sectionId: 'secret-panel',
        selector: '[data-secret]',
        className: 'dangerous',
      }),
    ).toEqual([{ panelId: 'agent', sectionId: 'composer' }]);
  });

  it('maps the exact inspector, brief, 3D, monitor, and submit targets', () => {
    expect(mapAgentToolToTargets({ tool: 'inspect_mask' }, snapshot)).toEqual([
      { panelId: 'inspector', sectionId: 'mask' },
    ]);
    expect(mapAgentToolToTargets({ tool: 'creative_brief' }, snapshot)).toEqual([
      { panelId: 'agent', sectionId: 'composer', capability: 'creative-brief' },
    ]);
    expect(mapAgentToolToTargets({ tool: 'scene_3d' }, snapshot)).toEqual([
      { panelId: 'scene3d', sectionId: 'scene' },
    ]);
    expect(mapAgentToolToTargets({ tool: 'preview_changes' }, snapshot)).toEqual([
      { panelId: 'monitor', sectionId: 'preview' },
    ]);
    expect(mapAgentToolToTargets({ tool: 'submit_plan' }, snapshot)).toEqual([
      { panelId: 'agent', sectionId: 'composer' },
    ]);
  });

  it('routes free-form task kinds to the active product section', () => {
    expect(targetForJoyAgentTask('color')).toEqual({ panelId: 'effects', sectionId: 'color' });
    expect(targetForJoyAgentTask('captions')).toEqual({ panelId: 'media', sectionId: 'captions' });
    expect(inferJoyAgentTaskKind('add a warm cinematic grade')).toBe('color');
    expect(inferJoyAgentTaskKind('make the lower third glow')).toBe('effects');
    expect(inferJoyAgentTaskKind('write subtitles from the speech')).toBe('captions');
    expect(inferJoyAgentTaskKind('trim the intro and tighten the cut')).toBe('joy-code');
    expect(targetForJoyAgentTask('creative-brief')).toEqual({
      panelId: 'agent',
      sectionId: 'composer',
      capability: 'creative-brief',
    });
  });

  it('derives presence targets from validated operation kinds, not model routing text', () => {
    expect(
      targetsForJoyCodeOperations([
        { kind: 'timeline.trimClip', clipId: 'clip-a' },
        { kind: 'motion.setKeyframe', binding: { ownerId: 'object-1', propertyId: 'opacity' } },
        { kind: 'caption.setTemplate', captionClipId: 'caption-a' },
        { kind: 'transition.addAtJunction', transitionId: 'dissolve' },
      ]),
    ).toEqual([
      { panelId: 'agent', sectionId: 'composer' },
      { panelId: 'timeline', sectionId: 'timeline', entity: { kind: 'clip', id: 'clip-a' } },
      {
        panelId: 'inspector',
        sectionId: 'visual',
        entity: { kind: 'property', id: 'object-1:opacity' },
      },
      { panelId: 'media', sectionId: 'captions', entity: { kind: 'clip', id: 'caption-a' } },
      { panelId: 'effects', sectionId: 'transitions' },
    ]);
  });

  it('keeps uncommitted activity at the composer and ignores invented operation kinds', () => {
    expect(targetsForUncommittedJoyCodeActivity()).toEqual([
      { panelId: 'agent', sectionId: 'composer' },
    ]);
    expect(
      targetsForJoyCodeOperations([
        { kind: 'timeline.forged', clipId: 'clip-a' },
        { kind: 'caption.forged', captionClipId: 'caption-a' },
        { kind: 'motion.forged', binding: { ownerId: 'object-1', propertyId: 'opacity' } },
        { kind: 'transition.forged' },
      ]),
    ).toEqual([{ panelId: 'agent', sectionId: 'composer' }]);
  });

  it('validates active/committed dispatches while rejecting uncommitted proposals and unknown operations', () => {
    expect(
      resolveValidatedOperationDispatch({
        source: 'model-text',
        operations: [{ kind: 'timeline.trimClip', clipId: 'clip-a' }],
      }),
    ).toMatchObject({
      accepted: false,
      reason: 'uncommitted-activity',
      surfaces: ['composer'],
      steps: [],
    });

    expect(
      resolveValidatedOperationDispatch({
        source: 'uncommitted-proposal',
        toolName: 'propose_timeline',
        panelId: 'captions',
        selector: '#fake',
      }),
    ).toMatchObject({
      accepted: false,
      reason: 'uncommitted-activity',
      surfaces: ['composer'],
      steps: [],
    });

    expect(
      resolveValidatedOperationDispatch({
        source: 'active-dispatch',
        operations: [{ kind: 'timeline.inventedOp', clipId: 'clip-a' }],
      }),
    ).toMatchObject({
      accepted: false,
      reason: 'unknown-operation-kind',
      surfaces: [],
      rejectedKinds: ['timeline.inventedOp'],
    });

    expect(
      resolveValidatedOperationDispatch({
        source: 'host-tool',
        toolName: 'invented_host_tool',
        panelId: 'monitor',
      }),
    ).toMatchObject({
      accepted: false,
      reason: 'unknown-tool',
      surfaces: [],
      rejectedKinds: ['invented_host_tool'],
    });

    const multi = resolveValidatedOperationDispatch({
      source: 'committed-operation',
      snapshot,
      operations: [
        { kind: 'timeline.trimClip', clipId: 'clip-a' },
        { kind: 'caption.setSegmentText', captionClipId: 'clip-a' },
        { kind: 'motion.setKeyframe', binding: { ownerId: 'clip-a', propertyId: 'opacity' } },
      ],
    });
    expect(multi.accepted).toBe(true);
    expect(multi.surfaces).toEqual(['timeline', 'captions', 'inspector']);
    expect(multi.steps.every((step) => step.verified)).toBe(true);

    const preview = resolveValidatedOperationDispatch({ source: 'preview-render' });
    expect(preview.accepted).toBe(true);
    expect(preview.surfaces).toEqual(['monitor']);
    expect(semanticSurfaceForTarget(preview.targets[0]!)).toBe('monitor');

    const missingClip = resolveValidatedOperationDispatch({
      source: 'active-dispatch',
      snapshot,
      operations: [{ kind: 'timeline.trimClip', clipId: 'missing-clip' }],
    });
    expect(missingClip.accepted).toBe(true);
    expect(missingClip.surfaces).toEqual([]);
    expect(missingClip.steps[0]).toMatchObject({
      verified: false,
      diagnosticCode: 'unverified-target',
    });
  });

  it('refuses unavailable or zero-size target rects without fabricating (0, 0) geometry', () => {
    expect(verifyResolvedTargetGeometry(null, 'captions', false)).toMatchObject({
      verified: false,
      diagnosticCode: 'unavailable',
    });
    expect(
      verifyResolvedTargetGeometry({ left: 0, top: 0, width: 0, height: 0 }, 'inspector', true),
    ).toMatchObject({
      verified: false,
      diagnosticCode: 'unverified-target',
    });
    expect(
      verifyResolvedTargetGeometry(
        { left: 120, top: 80, width: 320, height: 240, visible: false },
        'monitor',
        true,
      ),
    ).toMatchObject({
      verified: false,
      diagnosticCode: 'unverified-target',
    });
    expect(
      verifyResolvedTargetGeometry(
        { left: 40, top: 320, width: 640, height: 200 },
        'timeline',
        true,
      ),
    ).toEqual({
      verified: true,
      rect: { left: 40, top: 320, right: 680, bottom: 520, width: 640, height: 200 },
    });
  });

  it('tracks ordered live run activity per (projectId, runId), rejects stale events, and logs unavailable targets without fabricating visits', () => {
    const tracker = createJoyAgentLiveActivityTracker('proj-1');
    const started = tracker.beginRun({
      projectId: 'proj-1',
      runId: 'run-10',
      at: '2026-12-10T10:00:00.000Z',
    });
    expect(started.visitedTargets).toEqual(['composer']);
    expect(started.canStop).toBe(true);

    expect(
      tracker.push({
        projectId: 'proj-1',
        runId: 'run-10',
        sequence: 1,
        at: '2026-12-10T10:00:01.000Z',
        phase: 'preparing',
        stepLabel: 'Trimming clip in Timeline',
        operationKind: 'timeline.trimClip',
        targetSurface: 'timeline',
        canStop: true,
      }).accepted,
    ).toBe(true);

    // Reject stale projectId, mismatched runId, and non-monotonic sequence numbers.
    expect(
      tracker.push({
        projectId: 'proj-other',
        runId: 'run-10',
        sequence: 2,
        at: '2026-12-10T10:00:01.100Z',
        stepLabel: 'Spoofed project',
        operationKind: 'timeline.trimClip',
        targetSurface: 'monitor',
        canStop: true,
      }),
    ).toMatchObject({ accepted: false, reason: 'project-mismatch' });

    expect(
      tracker.push({
        projectId: 'proj-1',
        runId: 'run-old',
        sequence: 2,
        at: '2026-12-10T10:00:01.200Z',
        stepLabel: 'Stale run',
        operationKind: 'timeline.trimClip',
        targetSurface: 'monitor',
        canStop: true,
      }),
    ).toMatchObject({ accepted: false, reason: 'run-mismatch' });

    expect(
      tracker.push({
        projectId: 'proj-1',
        runId: 'run-10',
        sequence: 1,
        at: '2026-12-10T10:00:01.300Z',
        stepLabel: 'Out of order',
        operationKind: 'caption.setSegmentText',
        targetSurface: 'captions',
        canStop: true,
      }),
    ).toMatchObject({ accepted: false, reason: 'non-monotonic-sequence' });

    // Record unavailable target: logs explicit diagnostic and skips visitedTargets.
    const unverified = tracker.recordUnavailableTarget({
      projectId: 'proj-1',
      runId: 'run-10',
      sequence: 2,
      at: '2026-12-10T10:00:02.000Z',
      phase: 'preparing',
      stepLabel: 'Waiting for Captions surface',
      operationKind: 'caption.setSegmentText',
      targetSurface: 'captions',
      diagnosticCode: 'unavailable',
      diagnosticReason: 'Captions tab unavailable in detached mode.',
    });
    expect(unverified.accepted).toBe(true);
    expect(unverified.snapshot.visitedTargets).toEqual(['composer', 'timeline']);
    expect(unverified.snapshot.lastVerifiedTarget).toBe('timeline');
    expect(unverified.snapshot.diagnostics).toEqual([
      {
        projectId: 'proj-1',
        runId: 'run-10',
        sequence: 2,
        operationKind: 'caption.setSegmentText',
        targetSurface: 'captions',
        diagnosticCode: 'unavailable',
        reason: 'Captions tab unavailable in detached mode.',
        at: '2026-12-10T10:00:02.000Z',
      },
    ]);

    const verifiedNext = tracker.push({
      projectId: 'proj-1',
      runId: 'run-10',
      sequence: 3,
      at: '2026-12-10T10:00:03.000Z',
      phase: 'completed',
      stepLabel: 'Finished editing',
      operationKind: 'run.complete',
      targetSurface: 'composer',
      canStop: false,
    });
    expect(verifiedNext.accepted).toBe(true);
    expect(verifiedNext.snapshot.visitedTargets).toEqual(['composer', 'timeline', 'composer']);
    expect(verifiedNext.snapshot.terminal).toBe(true);
    expect(verifiedNext.snapshot.canStop).toBe(false);

    // Validates optional live activity summary inside JoyAgentRunEvent.
    const scopedRunEvent = {
      version: JOY_AGENT_SCOPED_RUN_EVENT_VERSION,
      sessionId: 'session-1',
      scope: { projectId: 'proj-1', runId: 'run-10', epoch: 1, seq: 3 },
      state: 'preparing' as const,
      at: '2026-12-10T10:00:02.500Z',
      activity: {
        stepLabel: 'Inspecting frame in Monitor',
        operationKind: 'render.preview',
        targetSurface: 'monitor' as const,
        canStop: true,
        targetStatus: 'verified' as const,
      },
    };
    expect(isJoyAgentRunEvent(scopedRunEvent)).toBe(true);
    expect(cloneJoyAgentRunEvent(scopedRunEvent).activity).toEqual(scopedRunEvent.activity);

    tracker.resetForProjectSwitch('proj-2');
    expect(tracker.getSnapshot()).toMatchObject({
      projectId: 'proj-2',
      runId: undefined,
      active: false,
      visitedTargets: [],
      diagnostics: [],
    });
  });
});
