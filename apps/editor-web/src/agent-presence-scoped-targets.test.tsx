// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
  isAuthorizedPresenceOrigin,
  scopedTargetRefKey,
  type JoyAgentScopedTargetRef,
} from './joy-agent/run-events.js';
import { resolveScopedEntitySelectors } from './agent-surface-specs.js';
import {
  guardPresenceTargetAdmission,
  resolveValidatedOperationDispatch,
} from './agent-ui-targets.js';
import {
  resolveScopedPresenceAnchor,
  type ActivePresenceScope,
} from './agent-presence-flight.js';
import { createAgentPresenceStore } from './agent-presence.js';
import { createJoyAgentPresenceBridge } from './joy-agent/presence-dispatch-bridge.js';

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  };
}

const ACTIVE_SCOPE: ActivePresenceScope = {
  projectId: 'proj-1',
  projectGeneration: 'gen-7',
  activeDockId: 'dock-main',
  compositionId: 'comp-root',
  occurrencePath: ['occ-0'],
};

afterEach(() => {
  document.body.innerHTML = '';
});

describe('6E-01: unified semantic target types, guards and scoped anchor registration', () => {
  it('keys target refs by project generation, active dock, composition, occurrence and entity', () => {
    const base: JoyAgentScopedTargetRef = {
      ...ACTIVE_SCOPE,
      surface: 'timeline',
      entity: { kind: 'clip', id: 'clip-1' },
    };
    const otherGen = { ...base, projectGeneration: 'gen-8' };
    const otherDock = { ...base, activeDockId: 'dock-popout' };
    const otherComp = { ...base, compositionId: 'comp-nested' };
    const otherOcc = { ...base, occurrencePath: ['occ-0', 'occ-1'] };
    const otherEntity = { ...base, entity: { kind: 'track-lane' as const, id: 'track-1' } };

    const keys = [base, otherGen, otherDock, otherComp, otherOcc, otherEntity].map(
      scopedTargetRefKey,
    );
    expect(new Set(keys).size).toBe(6);
  });

  it('resolves clips via data-clip-id and distinguishes duplicate track-header vs track-lane IDs', () => {
    const dock = document.createElement('div');
    dock.setAttribute('data-dock-id', 'dock-main');
    const timeline = document.createElement('div');
    timeline.setAttribute('data-joy-surface', 'timeline');
    timeline.getBoundingClientRect = () => rect(0, 400, 1200, 300);

    // Same data-track-id="track-v1" appears on BOTH header and lane (exact real TimelinePanel DOM!).
    const header = document.createElement('div');
    header.className = 'timeline-track-header';
    header.setAttribute('data-track-id', 'track-v1');
    header.getBoundingClientRect = () => rect(0, 420, 180, 48);

    const lane = document.createElement('div');
    lane.className = 'timeline-track-lane';
    lane.setAttribute('data-track-id', 'track-v1');
    lane.getBoundingClientRect = () => rect(180, 420, 1020, 48);

    const clip = document.createElement('div');
    clip.setAttribute('data-clip-id', 'clip-hero');
    clip.getBoundingClientRect = () => rect(260, 424, 140, 40);
    lane.append(clip);

    timeline.append(header, lane);
    dock.append(timeline);
    document.body.append(dock);

    expect(resolveScopedEntitySelectors({ kind: 'clip', id: 'clip-hero' })).toEqual([
      '[data-clip-id="clip-hero"]',
    ]);

    const clipHit = resolveScopedPresenceAnchor(
      document,
      { ...ACTIVE_SCOPE, surface: 'timeline', entity: { kind: 'clip', id: 'clip-hero' } },
      ACTIVE_SCOPE,
    );
    expect(clipHit.verified).toBe(true);
    expect(clipHit.match).toBe('entity');
    if (clipHit.verified) expect(clipHit.element).toBe(clip);

    const laneHit = resolveScopedPresenceAnchor(
      document,
      { ...ACTIVE_SCOPE, surface: 'timeline', entity: { kind: 'track-lane', id: 'track-v1' } },
      ACTIVE_SCOPE,
    );
    expect(laneHit.verified).toBe(true);
    if (laneHit.verified) expect(laneHit.element).toBe(lane);

    const headerHit = resolveScopedPresenceAnchor(
      document,
      { ...ACTIVE_SCOPE, surface: 'timeline', entity: { kind: 'track-header', id: 'track-v1' } },
      ACTIVE_SCOPE,
    );
    expect(headerHit.verified).toBe(true);
    if (headerHit.verified) expect(headerHit.element).toBe(header);

    // Stale generation or wrong dock must fail closed to stationary fallback.
    const stale = resolveScopedPresenceAnchor(
      document,
      {
        ...ACTIVE_SCOPE,
        projectGeneration: 'gen-old',
        surface: 'timeline',
        entity: { kind: 'clip', id: 'clip-hero' },
      },
      ACTIVE_SCOPE,
    );
    expect(stale.verified).toBe(false);
    expect(stale.match).toBe('stationary');
  });

  it('allows only validated tool start/commit to drive presence and blocks speculative/replay/unseen targets', () => {
    expect(isAuthorizedPresenceOrigin('validated-tool-start')).toBe(true);
    expect(isAuthorizedPresenceOrigin('validated-operation-commit')).toBe(true);
    expect(isAuthorizedPresenceOrigin('speculative-plan')).toBe(false);
    expect(isAuthorizedPresenceOrigin('transcript-replay')).toBe(false);
    expect(isAuthorizedPresenceOrigin('unseen-target')).toBe(false);

    const speculative = resolveValidatedOperationDispatch({
      source: 'host-tool',
      origin: 'speculative-plan',
      toolName: 'read_timeline',
    });
    expect(speculative.accepted).toBe(false);
    expect(speculative.reason).toBe('unvalidated-origin');

    const replay = resolveValidatedOperationDispatch({
      source: 'transcript-replay',
      toolName: 'read_timeline',
    });
    expect(replay.accepted).toBe(false);
    expect(replay.reason).toBe('uncommitted-activity');

    const unseen = guardPresenceTargetAdmission({
      origin: 'validated-tool-start',
      scopedTarget: {
        ...ACTIVE_SCOPE,
        surface: 'timeline',
        entity: { kind: 'clip', id: 'clip-phantom' },
      },
      snapshot: { clipIds: ['clip-hero'] },
    });
    expect(unseen.admitted).toBe(false);

    // Bridge refuses speculative/replay emissions while accepting validated tool starts.
    const store = createAgentPresenceStore();
    const bridge = createJoyAgentPresenceBridge({
      projectId: 'proj-1',
      runId: 'run-1',
      store,
    });
    bridge.begin(1);
    const blocked = bridge.emitActivity({
      revision: 1,
      phase: 'inspecting',
      stepLabel: 'Speculative jump',
      operationKind: 'tool.read_timeline',
      targetSurface: 'timeline',
      origin: 'speculative-plan',
    });
    expect(blocked).toBeUndefined();
    expect(store.getState().targetSurface).not.toBe('timeline');

    const admitted = bridge.emitActivity({
      revision: 1,
      phase: 'inspecting',
      stepLabel: 'Validated timeline read',
      operationKind: 'tool.read_timeline',
      targetSurface: 'timeline',
      origin: 'validated-tool-start',
      scopedTarget: {
        ...ACTIVE_SCOPE,
        surface: 'timeline',
        entity: { kind: 'clip', id: 'clip-hero' },
      },
    });
    expect(admitted?.targetSurface).toBe('timeline');
  });
});
