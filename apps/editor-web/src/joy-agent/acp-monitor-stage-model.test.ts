import { beforeEach, describe, expect, it } from 'vitest';
import { EMPTY_AGENT_PRESENCE, type AgentPresenceState } from '../agent-presence.js';
import {
  acpLiveTurnStore,
  buildAcpProjectKey,
  type AcpDailyFrame,
  type AcpLiveTurnState,
} from './acp-live-turn-store.js';
import {
  deriveMonitorStagePhase,
  extractScoutedAssetChipsFromTool,
  formatStageTimecode,
  hasFrameAspectMismatch,
  MONITOR_STAGE_PHASE_LABELS,
  pickDefaultDailyFrame,
  selectProjectMonitorStage,
} from './acp-monitor-stage-model.js';

function makeTurn(overrides: Partial<AcpLiveTurnState> = {}): AcpLiveTurnState {
  return {
    reqId: 'req-1',
    threadId: 'thread-1',
    projectId: 'local-editor-project',
    catalogProjectId: 'proj-a',
    agentLabel: 'Qwen Code',
    text: '',
    thought: '',
    completedTools: [],
    steps: [],
    startedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

function makeDaily(overrides: Partial<AcpDailyFrame> = {}): AcpDailyFrame {
  return {
    frameId: 'frame-1',
    revision: 1,
    previewUrl: 'joy-acp-peek://frame/11111111-1111-4111-8111-111111111111',
    displayName: 'sc1_2.0s.png',
    folderLabel: 'proofs',
    sourceKind: 'proof',
    width: 1080,
    height: 1920,
    capturedAtMs: 1_700_000_010_000,
    ...overrides,
  };
}

describe('acp-monitor-stage-model', () => {
  beforeEach(() => {
    acpLiveTurnStore.resetForTest();
  });

  it('classifies all 7 Director Slate phases deterministically', () => {
    expect(deriveMonitorStagePhase(makeTurn())).toBe('planning');

    expect(
      deriveMonitorStagePhase(
        makeTurn({
          activeTool: {
            id: 't1',
            label: 'Read',
            status: 'running',
            argsSummary: JSON.stringify({ file_path: 'C:/joy-media-assets/obsidian-compass.glb' }),
          },
        }),
      ),
    ).toBe('scouting-assets');

    expect(
      deriveMonitorStagePhase(
        makeTurn({
          activeTool: {
            id: 't2',
            label: 'joy_scene_write_html',
            status: 'running',
          },
        }),
      ),
    ).toBe('authoring-scene');

    expect(
      deriveMonitorStagePhase(
        makeTurn({
          activeTool: {
            id: 't3',
            label: 'Bash',
            status: 'running',
            argsSummary: JSON.stringify({ command: 'ffmpeg -i frames/%04d.png out.mp4' }),
          },
        }),
      ),
    ).toBe('rendering-frames');

    expect(
      deriveMonitorStagePhase(
        makeTurn({
          activeTool: {
            id: 't4',
            label: 'Bash',
            status: 'running',
            argsSummary: JSON.stringify({
              command: 'ffmpeg -i voice.wav -af loudnorm=I=-16 mix.wav',
            }),
          },
        }),
      ),
    ).toBe('mixing-audio');

    expect(
      deriveMonitorStagePhase(
        makeTurn({
          activeTool: {
            id: 't5',
            label: 'joy_edit',
            status: 'running',
            argsSummary: JSON.stringify({ operation: { kind: 'composition.setDuration' } }),
          },
        }),
      ),
    ).toBe('assembling-timeline');

    // Pending approval always takes top priority over any active tool.
    expect(
      deriveMonitorStagePhase(
        makeTurn({
          activeTool: { id: 't5', label: 'joy_edit', status: 'running' },
        }),
        {
          permissionId: 'perm-1',
          conversationId: 'thread-1',
          requestId: 'req-1',
          title: 'joy_edit: destructive edit',
          toolKind: 'edit',
        },
      ),
    ).toBe('awaiting-approval');

    expect(MONITOR_STAGE_PHASE_LABELS['awaiting-approval']).toBe('AWAITING APPROVAL');
    expect(MONITOR_STAGE_PHASE_LABELS['planning']).toBe('PLANNING PRODUCTION');
  });

  it('extracts privacy-safe typed asset chips across all 8 departments', () => {
    const chips = extractScoutedAssetChipsFromTool({
      label: 'Read',
      argsSummary: JSON.stringify({
        files: [
          'C:\\Users\\HadiMoti\\joy-media-assets\\models\\obsidian-compass.glb',
          'C:\\Users\\HadiMoti\\joy-media-assets\\vfx\\smoke-burst.webm',
          'C:\\Users\\HadiMoti\\joy-media-assets\\footage\\hero-clip.mp4',
          'C:\\Users\\HadiMoti\\joy-media-assets\\audio\\whoosh-impact.wav',
          'C:\\Users\\HadiMoti\\joy-media-assets\\audio\\cinematic-ambient-score.mp3',
          'C:\\Users\\HadiMoti\\joy-media-assets\\luts\\kodak-2383.cube',
        ],
      }),
      seenAtMs: 1234,
    });

    expect(chips.map((c) => [c.department, c.label])).toEqual([
      ['3D', 'obsidian-compass.glb'],
      ['VFX', 'smoke-burst.webm'],
      ['VIDEO', 'hero-clip.mp4'],
      ['SFX', 'whoosh-impact.wav'],
      ['MUSIC', 'cinematic-ambient-score.mp3'],
      ['LOOK', 'kodak-2383.cube'],
    ]);
    // Never leaks raw drive or user directory prefixes.
    for (const chip of chips) {
      expect(chip.label).not.toContain('HadiMoti');
      expect(chip.label).not.toContain('\\');
      expect(chip.label.length).toBeLessThanOrEqual(36);
    }

    const fontAndScene = extractScoutedAssetChipsFromTool({
      label: 'joy_scene_write_html',
      argsSummary: JSON.stringify({
        font: 'E:/FONT/Vazirmatn-Variable.woff2',
        target: 'E:/AGENTS-WORKPLACE/work/very-long-scene-filename-exceeding-limit-hero-v2.html',
      }),
      seenAtMs: 5678,
    });
    expect(
      fontAndScene.some((c) => c.department === 'FONT' && c.label === 'Vazirmatn-Variable.woff2'),
    ).toBe(true);
    expect(fontAndScene.some((c) => c.department === 'SCENE')).toBe(true);
    for (const chip of fontAndScene) {
      expect(chip.label.length).toBeLessThanOrEqual(36);
    }
  });

  it('enforces strict dual-key (catalogProjectId, timelineProjectId) isolation and never leaks Project A into Project B', () => {
    const turnA = makeTurn({
      reqId: 'req-a',
      threadId: 'thread-a',
      projectId: 'local-editor-project',
      catalogProjectId: 'proj-a',
      dailies: [makeDaily({ frameId: 'f-a', displayName: 'projA_proof.png' })],
      completedTools: [{ id: 'tc-1', label: 'Bash', status: 'completed' }],
    });
    acpLiveTurnStore.setActiveTurn(turnA);

    // Even if agentPresenceStore is active with the colliding inner projectId and turnA's reqId,
    // Project B must NEVER see Project A's slate or dailies!
    const collidingPresence: AgentPresenceState = {
      ...EMPTY_AGENT_PRESENCE,
      status: 'active',
      projectId: 'local-editor-project',
      runId: 'req-a',
      phase: 'applying',
      operationKind: 'acp.tool.Bash',
      stepLabel: 'Run render.mjs',
    };

    const stageA = selectProjectMonitorStage({
      acpSnapshot: acpLiveTurnStore.getSnapshot(),
      presenceState: collidingPresence,
      timelineProjectId: 'local-editor-project',
      catalogProjectId: 'proj-a',
    });
    expect(stageA.mode).toBe('active-dailies');
    if (stageA.mode === 'active-dailies') {
      expect(stageA.dailies[0]?.displayName).toBe('projA_proof.png');
      expect(stageA.actionCount).toBe(1);
    }

    const stageB = selectProjectMonitorStage({
      acpSnapshot: acpLiveTurnStore.getSnapshot(),
      presenceState: collidingPresence,
      timelineProjectId: 'local-editor-project',
      catalogProjectId: 'proj-b',
    });
    expect(stageB).toEqual({ mode: 'hidden' });

    // Retained dailies on Project A also never leak to Project B.
    acpLiveTurnStore.retainDailiesForProject({
      projectKey: buildAcpProjectKey('local-editor-project', 'proj-a'),
      projectId: 'local-editor-project',
      catalogProjectId: 'proj-a',
      dailies: [makeDaily({ frameId: 'f-a', displayName: 'projA_proof.png' })],
      outcome: 'completed',
      finishedAtMs: 1_700_000_020_000,
    });
    acpLiveTurnStore.clearActiveTurn('thread-a', 'req-a');

    const retainedA = selectProjectMonitorStage({
      acpSnapshot: acpLiveTurnStore.getSnapshot(),
      timelineProjectId: 'local-editor-project',
      catalogProjectId: 'proj-a',
    });
    expect(retainedA.mode).toBe('retained-dailies');

    const retainedB = selectProjectMonitorStage({
      acpSnapshot: acpLiveTurnStore.getSnapshot(),
      timelineProjectId: 'local-editor-project',
      catalogProjectId: 'proj-b',
    });
    expect(retainedB).toEqual({ mode: 'hidden' });

    if (retainedA.mode === 'retained-dailies') {
      acpLiveTurnStore.dismissRetainedDailies(retainedA.projectKey);
    }
    expect(
      selectProjectMonitorStage({
        acpSnapshot: acpLiveTurnStore.getSnapshot(),
        timelineProjectId: 'local-editor-project',
        catalogProjectId: 'proj-a',
      }),
    ).toEqual({ mode: 'hidden' });
  });

  it('supports non-ACP built-in presence runs as active-slate', () => {
    const builtInPresence: AgentPresenceState = {
      ...EMPTY_AGENT_PRESENCE,
      status: 'active',
      projectId: 'proj-builtin',
      runId: 'builtin-run-1',
      phase: 'inspecting',
      phaseStartedAt: '2026-12-27T12:00:00.000Z',
      stepLabel: 'Inspecting project clips',
      operationKind: 'context.inspect',
    };

    const stage = selectProjectMonitorStage({
      acpSnapshot: acpLiveTurnStore.getSnapshot(),
      presenceState: builtInPresence,
      timelineProjectId: 'proj-builtin',
      catalogProjectId: 'proj-builtin',
    });
    expect(stage.mode).toBe('active-slate');
    if (stage.mode === 'active-slate') {
      expect(stage.isAcp).toBe(false);
      expect(stage.phase).toBe('scouting-assets');
      expect(stage.headline).toBe('Inspecting project clips');
    }
  });

  it('formats timecode, checks aspect mismatch, and prefers proof/render frames over library scouts', () => {
    expect(formatStageTimecode(0)).toBe('00:00:00');
    expect(formatStageTimecode(106_500)).toBe('00:01:46');
    expect(formatStageTimecode(3_661_000)).toBe('01:01:01');
    expect(formatStageTimecode(-500)).toBe('00:00:00');

    expect(
      hasFrameAspectMismatch({ width: 1080, height: 1920 }, { width: 1080, height: 1920 }),
    ).toBe(false);
    expect(
      hasFrameAspectMismatch({ width: 1920, height: 1080 }, { width: 1080, height: 1920 }),
    ).toBe(true);
    expect(hasFrameAspectMismatch({}, { width: 1080, height: 1920 })).toBe(false);

    const lib1 = makeDaily({ frameId: 'lib-1', sourceKind: 'library', displayName: 'ref1.png' });
    const proof1 = makeDaily({ frameId: 'p-1', sourceKind: 'proof', displayName: 'sc1.png' });
    const lib2 = makeDaily({ frameId: 'lib-2', sourceKind: 'library', displayName: 'ref2.png' });
    expect(pickDefaultDailyFrame([lib1, lib2])?.frameId).toBe('lib-2');
    expect(pickDefaultDailyFrame([lib1, proof1, lib2])?.frameId).toBe('p-1');
    expect(pickDefaultDailyFrame([])).toBeUndefined();
  });
});
