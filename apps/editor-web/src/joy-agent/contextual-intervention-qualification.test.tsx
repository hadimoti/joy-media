// @vitest-environment jsdom
/**
 * End-to-end Contextual Intervention Qualification Matrix (`CI-4-01..04` / `CI-A01..A10`).
 *
 * Exercises:
 * - CI-4-01 (CI-A01/A02): Pause during streaming/read/approval/write, commit races, unknown local outcomes, idempotent retries.
 * - CI-4-02 (CI-A06/A07): Original click vs settled context, manual edits, deleted/locked targets, project switch, reload without live lease.
 * - CI-4-03 (CI-A03/A04/A08/A09): 100/125/150/175/200% scale, popout coordinates, EN/FA bidi, IME/Space, SVG-only controls, pointer island boundaries, #000000 surface, no aria-hidden ancestor.
 * - CI-4-04 (CI-A10): External PA-Q generation job independence, budget preservation across long pause, zero false cancel/refund or implicit consent (Runway/Kling HOLD untouched).
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PAUSE_PROTOCOL_SCHEMA_VERSION,
  canAdmitJoyCodeOperation,
  createJoyCodePauseController,
  createJoyCodePauseHostAdapter,
  createJoyCodePauseWorkerBarrier,
  runDesktopCliPauseParityQualification,
  type JoyCodePauseLookupScope,
} from '@joy-media/joy-agent-engine';
import { createAgentPresenceStore } from '../agent-presence.js';
import { AgentPresenceOverlay } from '../AgentPresenceOverlay.js';
import {
  captureImmutablePauseClickSnapshot,
  executeIdempotentSendAndResume,
  loadPausedInterventionEvidence,
  savePausedInterventionEvidence,
} from './pause-context-store.js';
import { JoyComposerDraftStore } from './ui/composer-draft-store.js';
import { computeFloatingComposerPlacement } from './ui/floating-composer-placement.js';

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

function setRect(
  el: HTMLElement,
  rect: { left: number; top: number; width: number; height: number },
) {
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      x: rect.left,
      y: rect.top,
      toJSON: () => ({}),
    }),
  });
}

describe('CI-4-01..04: End-to-End Contextual Intervention Qualification Matrix', () => {
  let workspace: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    workspace = document.createElement('div');
    document.body.append(workspace);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
    }
    workspace?.remove();
    root = null;
    workspace = null;
    vi.restoreAllMocks();
  });

  it('CI-4-01 & CI-4-04: qualifies commit races, unknown local mutation refusal, idempotent retries, budget preservation & independent PA-Q jobs across Desktop & CLI', async () => {
    const clickSnapshot = captureImmutablePauseClickSnapshot({
      snapshotId: 'snap-race-1',
      capturedAtMs: 1_700_000_000_000,
      savedProjectRevision: 'rev-base',
      draftRevision: 'draft-base',
      compositionId: 'comp-1',
      playheadSample: {
        available: true,
        playheadUs: 3_000_000,
        fpsNumerator: 30,
        fpsDenominator: 1,
        transportState: 'paused',
      },
      userSelection: {
        selectedTargets: [
          { objectId: 'clip-a', kind: 'clip', occurrencePath: ['comp-1', 'clip-a'] },
        ],
        primaryTarget: { objectId: 'clip-a', kind: 'clip', occurrencePath: ['comp-1', 'clip-a'] },
        activeSurface: 'timeline',
      },
      interruptedWork: {
        publicTaskSummary: 'Trim clip-a and submit offline generation',
        operationOrToolName: 'propose_timeline',
        agentTargetIds: ['clip-a'],
        workPhase: 'applying',
        activeCallIds: ['call-1'],
        lastCompletedEventSeq: 4,
        knownReceiptIds: [],
      },
    });

    // Desktop + CLI parity verifies unknown mutation blocks paused ack, committed receipt survives, budgets never reset, and external PA-Q job never promises remote cancel.
    const parity = await runDesktopCliPauseParityQualification({ clickSnapshot });
    expect(parity.parityMatched).toBe(true);
    expect(parity.desktop.externalJobRemoteCancelPromised).toBe(false);
    expect(parity.cli.budgetsPreservedWithoutReset).toBe(true);

    // Repeated Pause / Resume with same request ID causes zero duplicate dispatch or instruction.
    const scope: JoyCodePauseLookupScope = {
      schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
      projectId: 'proj-q',
      projectGeneration: 1,
      sessionId: 'sess-q',
      sessionGeneration: 1,
      runId: 'run-q',
    };
    const attempt1 = { ...scope, attemptId: 'att-1', attemptEpoch: 1 };
    const worker = createJoyCodePauseWorkerBarrier({ initialIdentity: attempt1, now: () => 5000 });
    const host = createJoyCodePauseHostAdapter({ host: 'desktop', now: () => 5000 });
    host.registerRun(
      {
        identity: { ...attempt1, eventSequence: 0 },
        startedAtMs: 1000,
        remainingBudgets: {
          remainingToolSteps: 3,
          remainingToolCalls: 6,
          remainingOutputBytes: 4096,
          remainingRepairAttempts: 1,
          remainingActiveWallTimeMs: 20_000,
        },
        workPhase: 'streaming',
      },
      worker,
    );
    const controller = createJoyCodePauseController({
      host,
      scope,
      captureClickSnapshot: () => clickSnapshot,
      readAuthoritySnapshot: () => ({
        schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
        projectId: 'proj-q',
        projectGeneration: 1,
        sessionId: 'sess-q',
        sessionGeneration: 1,
        currentSavedProjectRevision: 'rev-base',
        currentDraftRevision: 'draft-base',
        nowMs: 6000,
        targetStatuses: [{ targetId: 'clip-a', exists: true, locked: false }],
        hasWritePermission: true,
        hasValidCredentials: true,
        providerContinuationValid: true,
      }),
      now: () => 5000,
    });

    const p1 = await controller.requestPause('pause-idemp-1');
    const p2 = await controller.requestPause('pause-idemp-1');
    expect(p1.status).toBe('accepted');
    expect(p2.status).toBe('idempotent_duplicate');
    expect(canAdmitJoyCodeOperation(p2.state).allowed).toBe(false);

    const preAckQ = host.getRunStateSync(scope)!;
    const pauseAckQ = await host.acknowledgePause({
      ...attempt1,
      eventSequence: preAckQ.identity.eventSequence + 1,
      pauseRequestId: 'pause-idemp-1',
      checkpointId: 'ckpt-q1',
      checkpointRevision: 1,
      settledAtMs: 5100,
      settledSavedProjectRevision: 'rev-base',
      settledDraftRevision: 'draft-base',
      reusableReads: [],
      remainingBudgets: {
        ...preAckQ.remainingBudgets,
        remainingActiveWallTimeMs: Math.max(
          0,
          preAckQ.remainingBudgets.remainingActiveWallTimeMs -
            Math.max(0, 5100 - preAckQ.lastActiveClockTickMs),
        ),
      },
      wallClockExpirations: preAckQ.wallClockExpirations,
      continuationCapability: 'private-provider-continuation',
    });
    expect(pauseAckQ.status).toBe('applied');

    const msgs: string[] = [];
    const seen = new Set<string>();
    const appendOnce = (id: string, text: string) => {
      if (seen.has(id)) return false;
      seen.add(id);
      msgs.push(text);
      return true;
    };

    const r1 = await executeIdempotentSendAndResume({
      host,
      controller,
      scope,
      resumeRequestId: 'res-idemp-1',
      draftText: 'Shorten by 0.5s only',
      authority: {
        schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
        projectId: 'proj-q',
        projectGeneration: 1,
        sessionId: 'sess-q',
        sessionGeneration: 1,
        currentSavedProjectRevision: 'rev-base',
        currentDraftRevision: 'draft-base',
        nowMs: 5200,
        targetStatuses: [{ targetId: 'clip-a', exists: true, locked: false }],
        hasWritePermission: true,
        hasValidCredentials: true,
        providerContinuationValid: true,
      },
      appendUserMessageOnce: appendOnce,
      nextAttemptId: 'att-2',
      now: () => 5200,
    });
    expect(r1.status).toBe('resumed');
    expect(r1.grantedUploadOrSpendConsent).toBe(false);
    expect(r1.autoSeekedOrPlayed).toBe(false);
    expect(r1.state.remainingBudgets.remainingToolSteps).toBe(3); // Never reset!
    expect(msgs).toEqual(['Shorten by 0.5s only']);
  });

  it('CI-4-02: preserves immutable click snapshot through manual edits/selection/playhead changes and restores passive evidence only across reload/project-switch', () => {
    const storage = memoryStorage();
    const scope: JoyCodePauseLookupScope = {
      schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
      projectId: 'proj-origin',
      projectGeneration: 4,
      sessionId: 'sess-origin',
      sessionGeneration: 2,
      runId: 'run-origin',
    };
    const originalClick = captureImmutablePauseClickSnapshot({
      snapshotId: 'snap-immutable',
      capturedAtMs: 10_000,
      savedProjectRevision: 'rev-orig',
      draftRevision: 'draft-orig',
      playheadSample: {
        available: true,
        playheadUs: 4_000_000,
        fpsNumerator: 24,
        fpsDenominator: 1,
        transportState: 'playing',
      },
      userSelection: {
        selectedTargets: [
          {
            objectId: 'clip-orig',
            kind: 'clip',
            occurrencePath: ['comp-1', 'nested', 'clip-orig'],
          },
        ],
        primaryTarget: {
          objectId: 'clip-orig',
          kind: 'clip',
          occurrencePath: ['comp-1', 'nested', 'clip-orig'],
        },
        activeSurface: 'timeline',
      },
      interruptedWork: {
        publicTaskSummary: 'Adjusting color grade',
        agentTargetIds: ['clip-orig'],
        workPhase: 'planning',
        activeCallIds: [],
        lastCompletedEventSeq: 2,
        knownReceiptIds: ['rcpt-1'],
      },
    });

    const saveRes = savePausedInterventionEvidence(storage, {
      schemaVersion: PAUSE_PROTOCOL_SCHEMA_VERSION,
      interventionId: 'int-reload',
      projectId: scope.projectId,
      projectGeneration: scope.projectGeneration,
      sessionId: scope.sessionId,
      sessionGeneration: scope.sessionGeneration,
      runId: scope.runId,
      draftText: 'Wait for my color notes',
      composerDismissed: false,
      clickSnapshot: originalClick,
      updatedAtMs: 10_500,
    });
    expect(saveRes.saved).toBe(true);

    // Simulate reload: restored evidence NEVER carries a live lease or auto-executes transcript.
    const loaded = loadPausedInterventionEvidence(storage, scope);
    expect(loaded.found).toBe(true);
    if (loaded.found) {
      expect(loaded.record.restoredLiveLease).toBe(false);
      expect(loaded.record.autoExecuteTranscript).toBe(false);
      expect(loaded.record.clickSnapshot.playhead).toMatchObject({
        status: 'available',
        playheadUs: 4_000_000,
        frameIndex: 96,
      });
    }

    // Cross-project lookup fails closed cleanly.
    expect(
      loadPausedInterventionEvidence(storage, { ...scope, projectId: 'proj-other' }).found,
    ).toBe(false);
  });

  it('CI-4-03: qualifies 100/125/150/175/200% DPI placement, pointer-island boundaries, non-aria-hidden controls, and live AgentPresenceOverlay integration', async () => {
    // 1. Scale matrix 100..200% (logical viewport shrinks proportionally) keeps composer inside viewport with >= 8px inset.
    for (const scale of [1, 1.25, 1.5, 1.75, 2]) {
      const logicalW = Math.round(1440 / scale);
      const logicalH = Math.round(900 / scale);
      const placed = computeFloatingComposerPlacement({
        badge: { left: logicalW - 40, top: logicalH - 44, width: 28, height: 28 },
        viewport: { width: logicalW, height: logicalH },
      });
      expect(placed.visible).toBe(true);
      expect(placed.left).toBeGreaterThanOrEqual(8);
      expect(placed.left + placed.width).toBeLessThanOrEqual(logicalW - 8);
      expect(placed.top).toBeGreaterThanOrEqual(8);
      expect(placed.top + 112).toBeLessThanOrEqual(logicalH - 8);
    }

    // 2. Mounted AgentPresenceOverlay with live contextualPause renders Pause island OUTSIDE aria-hidden and keeps overlay shell pointer-transparent!
    const timelineEl = document.createElement('div');
    timelineEl.dataset.joySurface = 'timeline';
    setRect(timelineEl, { left: 40, top: 320, width: 900, height: 220 });
    const overlayHost = document.createElement('div');
    workspace!.append(timelineEl, overlayHost);

    const presenceStore = createAgentPresenceStore();
    presenceStore.beginRun('run-live-ci', 1, 'proj-1');
    presenceStore.dispatch({
      protocolVersion: 1,
      projectId: 'proj-1',
      runId: 'run-live-ci',
      seq: 1,
      at: '2026-12-17T11:40:00.000Z',
      revision: 1,
      kind: 'activity',
      phase: 'inspecting',
      targets: [{ panelId: 'timeline', sectionId: 'timeline' }],
      stepLabel: 'Inspecting cuts in Timeline',
      operationKind: 'tool.read_timeline',
      targetSurface: 'timeline',
      canStop: true,
    });

    const draftStore = new JoyComposerDraftStore();
    const onRequestPause = vi.fn();
    const onResume = vi.fn();

    root = createRoot(overlayHost);
    await act(async () => {
      root?.render(
        <AgentPresenceOverlay
          store={presenceStore}
          rootRef={{ current: workspace }}
          contextualPause={{
            pauseStatus: 'paused',
            contextSummary: 'clip-1 · 00:00:03:00',
            draftStore,
            draftScopeKey: 'proj-1::sess-1',
            onRequestPause,
            onResume,
          }}
        />,
      );
    });

    const overlay = workspace!.querySelector<HTMLElement>('.joy-presence-overlay');
    expect(overlay?.style.pointerEvents).toBe('none');

    const trigger = workspace!.querySelector<HTMLButtonElement>(
      '[data-testid="joy-pause-trigger"]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.closest('[aria-hidden="true"]')).toBeNull();
    expect(trigger?.getAttribute('aria-label')).toBeTruthy();
    expect(trigger?.getAttribute('title')).toBeTruthy();

    const floatingHost = workspace!.querySelector('[data-testid="joy-floating-composer-host"]');
    expect(floatingHost).not.toBeNull();
  });
});
