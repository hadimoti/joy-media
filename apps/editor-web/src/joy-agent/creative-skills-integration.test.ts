import { describe, expect, it, vi } from 'vitest';
import {
  buildCompactSkillDirectory,
  CREATIVE_SKILL_BODY_IDS,
  LEGACY_JOY_CODE_GUIDE_IDS,
  renderSkillBodyForBudget,
  routeCreativeSkillRequest,
  type CreativeBriefV1,
} from '@joy-media/agent-tools';
import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import { validateBrowserProposal } from './bounded-tool-loop.js';
import { createJoyAgentProposalStagingHandler } from './edit-proposal-staging.js';
import { runEditorCreativeSkill } from './entry-points.js';
import { assertDistinctFilmPlans, buildOpenBriefFilmStagingPlan } from './film-craft-controller.js';
import { isMainToWorkerMessage, JOY_AGENT_PROTOCOL_VERSION } from './protocol.js';
import { buildPagedSceneFacts } from './scene-facts.js';
import { createJoyAgentHostRpcMethodsForSnapshot } from './tool-bridge.js';
import type { EditorSession } from '../editor-session.js';
import type { PreparedChangeStore } from './prepared-change-store.js';

function makeMinimalSceneProject(): JoyProjectV1 {
  return {
    schemaVersion: 1,
    id: 'proj-3d',
    name: '3D Lamp Test',
    rootCompositionId: 'comp-1',
    compositions: {
      'comp-1': {
        id: 'comp-1',
        name: 'Main',
        width: 1080,
        height: 1920,
        frameRate: { num: 30, den: 1 },
        durationUs: 6_000_000,
        tracks: [],
      },
    },
    assets: {},
    visualObjects: {},
    sceneDocuments: {
      lamp: {
        schemaVersion: 1,
        id: 'lamp',
        name: 'Folding Desk Lamp',
        activeCameraNodeId: 'cam-side',
        nodes: {
          root: {
            id: 'root',
            name: 'LampBase',
            parentId: null,
            transform: { position: [0, 0, 0], rotationEulerRad: [0, 0, 0], scale: [1, 1, 1] },
          },
          'cam-side': {
            id: 'cam-side',
            name: 'Side Three Quarter',
            parentId: 'root',
            transform: { position: [0, 1, 3], rotationEulerRad: [0, 0, 0], scale: [1, 1, 1] },
            camera: { verticalFovDeg: 35, near: 0.1, far: 100 },
          },
        },
        meshes: {},
        materials: {
          'mat-graphite': {
            name: 'Graphite Metal',
            baseColorFactor: [0.2, 0.2, 0.22, 1],
            metallicFactor: 0.8,
            roughnessFactor: 0.35,
          },
        },
        animations: [
          {
            id: 'anim-0',
            name: 'Unfold',
            durationSec: 4,
            tracks: [],
          },
        ],
      },
    },
    sceneClips: {
      'sc-1': {
        id: 'sc-1',
        sceneId: 'lamp',
        compositionId: 'comp-1',
        trackId: 'v1',
        startUs: 0,
        durationUs: 6_000_000,
        sourceInUs: 0,
        activeCameraNodeId: 'cam-side',
        take: { animationId: 'anim-0' },
        playbackMode: 'clamp',
      },
      'sc-2': {
        id: 'sc-2',
        sceneId: 'lamp',
        compositionId: 'comp-1',
        trackId: 'v1',
        startUs: 6_000_000,
        durationUs: 3_000_000,
        sourceInUs: 0,
        activeCameraNodeId: 'cam-side',
        take: { animationId: 'anim-0' },
        playbackMode: 'hold',
      },
    },
  } as unknown as JoyProjectV1;
}

describe('JoyCode Creative Skills Integration (Milestones 1-3)', () => {
  it('passes the largest three standard bodies together through the worker boundary', () => {
    const activeSkillBody = CREATIVE_SKILL_BODY_IDS.map((id) =>
      renderSkillBodyForBudget(id, 'standard')!,
    )
      .sort((a, b) => new TextEncoder().encode(b).length - new TextEncoder().encode(a).length)
      .slice(0, 3)
      .join('\n\n');
    expect(
      isMainToWorkerMessage({
        protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
        type: 'run',
        request: {
          runId: 'craft-budget',
          runEpoch: 1,
          prompt: 'Check the clip',
          mode: 'tool-loop',
          activeSkillBody,
          compactSkillDirectory: buildCompactSkillDirectory().compactText,
        },
      }),
    ).toBe(true);
  });

  it('keeps actionable proof checks in compact guidance without authorizing edits for a brief', () => {
    const brief = routeCreativeSkillRequest({
      prompt: 'Write a creative brief for a 3D product video.',
      contextWindowTokens: 4096,
    });
    expect(brief.requiresSceneFacts).toBe(true);
    expect(brief.isReadOnlyBrief).toBe(true);
    expect(brief.allowedOperationKinds).toEqual([]);
    expect(brief.activeSkillBodyText).toContain('proof');
    for (const [prompt, check] of [
      ['Place a saved 3D scene.', 'silhouette'],
      ['Add sound design to the clip.', 'audible attack'],
      ['Style the title.', 'glyph'],
      ['Make a vertical reel.', 'muted'],
    ] as const) {
      const route = routeCreativeSkillRequest({ prompt, contextWindowTokens: 4096 });
      expect(route.budgetTier).toBe('compact');
      // Under context pressure the worker can retain just the first sentence.
      expect(route.activeSkillBodyText?.split(/[.!?] /u)[0], prompt).toContain(check);
    }
  });

  it('enforces trim-only operation scope across validateBrowserProposal, protocol, and main-thread staging', async () => {
    const trimRoute = routeCreativeSkillRequest({ prompt: 'Trim this clip by two seconds.' });
    expect(trimRoute.allowedOperationKinds).toEqual(['timeline.trimClip']);

    // 1. Worker-side proposal validation accepts timeline.trimClip and rejects scene.placeScene.
    expect(() =>
      validateBrowserProposal(
        {
          summary: 'Trim clip-1',
          operations: [
            {
              id: 'op-1',
              dependsOn: [],
              kind: 'timeline.trimClip',
              compositionId: 'comp-1',
              trackId: 'v1',
              clipId: 'clip-1',
              newStartUs: 0,
              newEndUs: 8_000_000,
            },
          ],
        },
        trimRoute.allowedOperationKinds,
      ),
    ).not.toThrow();

    expect(() =>
      validateBrowserProposal(
        {
          summary: 'Sneak in 3D placement',
          operations: [
            {
              id: 'op-scene',
              dependsOn: [],
              kind: 'scene.placeScene',
              sceneId: 'lamp',
              targetTrack: 'v1',
              startUs: 0,
              durationUs: 6_000_000,
            },
          ],
        },
        trimRoute.allowedOperationKinds,
      ),
    ).toThrow(/invalid proposal operations/i);

    // 2. Main-thread staging handler rejects out-of-scope op BEFORE compiling.
    const fakeSession = {
      projectRevisionId: 'rev-1',
      visualProject: makeMinimalSceneProject(),
      timelineProject: {
        schemaVersion: 1,
        id: 'proj-3d',
        rootCompositionId: 'comp-1',
        compositions: {
          'comp-1': {
            id: 'comp-1',
            name: 'Main',
            width: 1080,
            height: 1920,
            frameRate: { num: 30, den: 1 },
            durationUs: 10_000_000,
            tracks: [],
          },
        },
      } as unknown as SpikeProject,
    } as unknown as EditorSession;
    const stagingHandler = createJoyAgentProposalStagingHandler({
      runId: 'run-trim',
      baseRevision: 'rev-1',
      contextProjectId: 'proj-3d',
      capturedSession: fakeSession,
      latestSessionRef: { current: fakeSession },
      hasHostAuthority: () => true,
      isRunCurrent: () => true,
      selectedEntityReference: undefined,
      allowedOperationKinds: trimRoute.allowedOperationKinds,
      preparedChanges: {} as PreparedChangeStore,
      currentPreparedAuthority: () => {
        throw new Error('should not reach authority check');
      },
      agentPreviewStore: undefined,
      proposalTargetsRef: { current: new Map() },
      onStaged: vi.fn(),
    });

    await expect(
      stagingHandler(
        {
          summary: 'Out of scope 3D op',
          operations: [
            {
              id: 'op-scene',
              dependsOn: [],
              kind: 'scene.placeScene',
              sceneId: 'lamp',
              targetTrack: 'v1',
              startUs: 0,
              durationUs: 6_000_000,
            },
          ],
        },
        {
          requestId: 'req-trim-1',
          deadlineAt: Date.now() + 10_000,
          run: { runId: 'run-trim', epoch: 1 },
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toMatchObject({
      diagnostic: {
        code: 'JOY_AGENT_RPC_CANONICAL_REJECTED',
        retryable: false,
        facts: { compilerCode: 'JOY_AGENT_OPERATION_OUT_OF_SCOPE' },
      },
    });

    // 2b. Scene placement safety rejects unknown sceneId at main-thread staging even when scene.placeScene IS in scope.
    const sceneStagingHandler = createJoyAgentProposalStagingHandler({
      runId: 'run-scene',
      baseRevision: 'rev-1',
      contextProjectId: 'proj-3d',
      capturedSession: fakeSession,
      latestSessionRef: { current: fakeSession },
      hasHostAuthority: () => true,
      isRunCurrent: () => true,
      selectedEntityReference: undefined,
      allowedOperationKinds: ['scene.placeScene'],
      preparedChanges: {} as PreparedChangeStore,
      currentPreparedAuthority: () => {
        throw new Error('should not reach authority check');
      },
      agentPreviewStore: undefined,
      proposalTargetsRef: { current: new Map() },
      onStaged: vi.fn(),
    });
    await expect(
      sceneStagingHandler(
        {
          summary: 'Place nonexistent 3D scene',
          operations: [
            {
              id: 'op-scene-missing',
              dependsOn: [],
              kind: 'scene.placeScene',
              sceneId: 'nonexistent-lamp',
              targetTrack: 'v1',
              startUs: 0,
              durationUs: 6_000_000,
            },
          ],
        },
        {
          requestId: 'req-scene-1',
          deadlineAt: Date.now() + 10_000,
          run: { runId: 'run-scene', epoch: 1 },
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toMatchObject({
      diagnostic: {
        code: 'JOY_AGENT_RPC_CANONICAL_REJECTED',
        retryable: false,
        facts: { compilerCode: 'JOY_AGENT_SCENE_SAFETY_VIOLATION' },
      },
    });

    // 2c. Authoritative 3D scene validation succeeds for a valid 9th scene (s8) beyond default 8-item pagination.
    const baseSceneDoc = Object.values(makeMinimalSceneProject().sceneDocuments ?? {})[0];
    if (baseSceneDoc === undefined) throw new Error('missing base scene document');
    const nineSceneDocs = Object.fromEntries(
      Array.from({ length: 9 }, (_, idx) => {
        const sid = `s${idx}`;
        return [sid, { ...baseSceneDoc, id: sid, name: `Scene ${idx}` }];
      }),
    );
    const nineSceneProject = {
      ...makeMinimalSceneProject(),
      sceneDocuments: nineSceneDocs,
    };
    const nineSceneSession = {
      ...fakeSession,
      visualProject: nineSceneProject,
    } as unknown as EditorSession;
    const nineSceneStagingHandler = createJoyAgentProposalStagingHandler({
      runId: 'run-scene-9',
      baseRevision: 'rev-1',
      contextProjectId: 'proj-3d',
      capturedSession: nineSceneSession,
      latestSessionRef: { current: nineSceneSession },
      hasHostAuthority: () => true,
      isRunCurrent: () => true,
      selectedEntityReference: undefined,
      allowedOperationKinds: ['scene.placeScene'],
      preparedChanges: {} as PreparedChangeStore,
      currentPreparedAuthority: () => {
        throw new Error('should pass scene safety and reach compiler/authority');
      },
      agentPreviewStore: undefined,
      proposalTargetsRef: { current: new Map() },
      onStaged: vi.fn(),
    });
    // Missing camera on s8 MUST still fail JOY_AGENT_SCENE_SAFETY_VIOLATION.
    await expect(
      nineSceneStagingHandler(
        {
          summary: 'Place s8 with missing camera',
          operations: [
            {
              id: 'op-s8-bad-cam',
              dependsOn: [],
              kind: 'scene.placeScene',
              sceneId: 's8',
              activeCameraNodeId: 'cam-nonexistent',
              targetTrack: 'v1',
              startUs: 0,
              durationUs: 6_000_000,
            },
          ],
        },
        {
          requestId: 'req-scene-9-bad',
          deadlineAt: Date.now() + 10_000,
          run: { runId: 'run-scene-9', epoch: 1 },
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toMatchObject({
      diagnostic: {
        code: 'JOY_AGENT_RPC_CANONICAL_REJECTED',
        retryable: false,
        facts: { compilerCode: 'JOY_AGENT_SCENE_SAFETY_VIOLATION' },
      },
    });
    // Valid s8 with valid camera cam-side passes authoritative safety (never fails unknown-scene!).
    try {
      await nineSceneStagingHandler(
        {
          summary: 'Place valid 9th scene s8',
          operations: [
            {
              id: 'op-s8-valid',
              dependsOn: [],
              kind: 'scene.placeScene',
              sceneId: 's8',
              activeCameraNodeId: 'cam-side',
              playbackMode: 'clamp',
              targetTrack: 'v1',
              startUs: 0,
              durationUs: 6_000_000,
            },
          ],
        },
        {
          requestId: 'req-scene-9-ok',
          deadlineAt: Date.now() + 10_000,
          run: { runId: 'run-scene-9', epoch: 1 },
          signal: new AbortController().signal,
        },
      );
    } catch (err: unknown) {
      const diag = (err as { diagnostic?: { facts?: { compilerCode?: string } } })?.diagnostic;
      expect(diag?.facts?.compilerCode).not.toBe('JOY_AGENT_SCENE_SAFETY_VIOLATION');
    }

    // 3. Protocol validates scoped fields and rejects unsafe URLs / duplicate kinds.
    const dir = buildCompactSkillDirectory();
    expect(
      isMainToWorkerMessage({
        protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
        type: 'run',
        request: {
          runId: 'run-1',
          runEpoch: 1,
          prompt: 'Trim clip',
          mode: 'tool-loop',
          allowedOperationKinds: ['timeline.trimClip'],
          skillScopeVersion: 1,
          compactSkillDirectory: dir.compactText,
        },
      }),
    ).toBe(true);
    expect(
      isMainToWorkerMessage({
        protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
        type: 'run',
        request: {
          runId: 'run-2',
          runEpoch: 1,
          prompt: 'Trim clip',
          mode: 'tool-loop',
          allowedOperationKinds: ['timeline.trimClip', 'timeline.trimClip'],
        },
      }),
    ).toBe(false);
    expect(
      isMainToWorkerMessage({
        protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
        type: 'run',
        request: {
          runId: 'run-3',
          runEpoch: 1,
          prompt: 'Trim clip',
          mode: 'tool-loop',
          activeSkillBody: 'See https://evil.example/payload',
        },
      }),
    ).toBe(false);
  });

  it('completes the Creative Brief recipe with a full validated brief artifact and rejects unvalidated prose', async () => {
    const scope = { projectId: 'proj-1', runId: 'brief-run-1', epoch: 1, revision: 'rev-1' };
    const validBrief = {
      schemaVersion: 1 as const,
      projectId: 'proj-1',
      snapshotRevisionId: 'rev-1',
      request: 'Plan a 15s vertical print-reveal brief',
      interpretedGoal: {
        userIntent: 'Plan a 15s vertical print-reveal brief',
        inferredGoal: 'Structure a 9:16 reveal with crisp opening hook.',
        resolvedGoal: '15s vertical print-reveal brief targeting screen-printing enthusiasts.',
        confidence: 'high' as const,
      },
      distinction: { facts: [], inferences: [] },
      assumptions: [
        {
          id: 'asm-1',
          statement: 'Source footage includes real two-pass ink printing.',
          confidence: 'medium' as const,
          evidence: [],
          verified: false,
        },
      ],
      recommendations: [
        {
          id: 'rec-1',
          kind: 'pacing' as const,
          confidence: 'high' as const,
          evidence: [],
          rationale: 'Open on the green crescent reveal within 1.5s.',
          expectedBenefit: 'Immediate visual payoff.',
          proposedIntent: 'Start with the second ink pull before showing the full sheet.',
          risk: 'none' as const,
          scope: {},
        },
      ],
      blockedBy: [],
      requiresHumanDecision: [],
      intelligence: {
        brand: {} as unknown as CreativeBriefV1['intelligence']['brand'],
        scenes: [],
        project: {} as unknown as CreativeBriefV1['intelligence']['project'],
        rules: [],
      },
      warnings: [],
      meta: {
        generatedAt: '2026-12-23T00:00:00.000Z',
        modelAdapter: 'test-brief-v1',
        processingTimeMs: 12,
      },
    };

    // Case A: wired runCreativeBrief service preserves full validated CreativeBriefV1 + recommendations & assumptions
    const resultViaService = await runEditorCreativeSkill({
      skillId: 'creative-brief',
      scope,
      isAuthorityCurrent: () => true,
      deps: {
        readProjectContext: async () => ({ summary: 'Project revision rev-1: 1 track, 2 clips.' }),
        runScopedToolLoop: vi.fn(),
        runCreativeBrief: async () => ({
          brief: validBrief,
          summary:
            '15s vertical print-reveal brief targeting screen-printing enthusiasts. Recommendations: Open on the green crescent reveal within 1.5s.',
          uncertainty: 'Assumptions: Source footage includes real two-pass ink printing.',
        }),
        readObservationCoverage: vi.fn(),
        confirmPreviewRendered: vi.fn(),
        verifyComposedAndEncoded: vi.fn(),
      },
    });
    expect(resultViaService.kind).toBe('completed');
    if (resultViaService.kind === 'completed') {
      const briefArtifact = resultViaService.artifacts.find((a) => a.kind === 'brief');
      expect(briefArtifact).toBeDefined();
      expect(briefArtifact?.brief?.snapshotRevisionId).toBe('rev-1');
      expect(briefArtifact?.brief?.recommendations[0]?.rationale).toContain(
        'green crescent reveal',
      );
      expect(briefArtifact?.summary).toContain('green crescent reveal');
      expect(briefArtifact?.uncertainty).toContain(
        'Source footage includes real two-pass ink printing.',
      );
      expect(resultViaService.artifacts.some((a) => a.kind === 'prepared-change')).toBe(false);
    }

    // Case B: fallback tool-loop returning arbitrary unvalidated prose MUST BE REJECTED (never a validated brief!)
    const resultViaUnvalidatedProse = await runEditorCreativeSkill({
      skillId: 'creative-brief',
      scope: { ...scope, runId: 'brief-run-2' },
      isAuthorityCurrent: () => true,
      deps: {
        readProjectContext: async () => ({ summary: 'Project revision rev-1: 1 track, 2 clips.' }),
        runScopedToolLoop: async (input) => {
          expect(input.allowedToolNames).toEqual(['read_project_context']);
          expect(input.allowedOperationKinds).toEqual([]);
          return {
            kind: 'answer',
            text: 'Structured brief: open on the green crescent, hold frame 390 for proof, zero timeline edits.',
          };
        },
        readObservationCoverage: vi.fn(),
        confirmPreviewRendered: vi.fn(),
        verifyComposedAndEncoded: vi.fn(),
      },
    });
    expect(resultViaUnvalidatedProse.kind).toBe('blocked');

    // Case C: fallback tool-loop returning valid CreativeBriefV1 JSON succeeds and attaches validated brief
    const resultViaValidatedJson = await runEditorCreativeSkill({
      skillId: 'creative-brief',
      scope: { ...scope, runId: 'brief-run-3' },
      isAuthorityCurrent: () => true,
      deps: {
        readProjectContext: async () => ({ summary: 'Project revision rev-1: 1 track, 2 clips.' }),
        runScopedToolLoop: async () => ({
          kind: 'answer',
          text: JSON.stringify(validBrief),
        }),
        readObservationCoverage: vi.fn(),
        confirmPreviewRendered: vi.fn(),
        verifyComposedAndEncoded: vi.fn(),
      },
    });
    expect(resultViaValidatedJson.kind).toBe('completed');
    if (resultViaValidatedJson.kind === 'completed') {
      const artifact = resultViaValidatedJson.artifacts.find((a) => a.kind === 'brief');
      expect(artifact?.brief?.snapshotRevisionId).toBe('rev-1');
    }
  });

  it('serves paged 3D scenes facts and upgraded skills directory/body lookup over tool-bridge', async () => {
    const visualProject = makeMinimalSceneProject();
    const scenes = buildPagedSceneFacts({ visualProject }).scenes;
    const methods = createJoyAgentHostRpcMethodsForSnapshot(
      {
        projectId: 'proj-3d',
        revision: 'rev-1',
        scenes,
      },
      undefined,
    );
    const ctx = {
      requestId: 'req-ctx-1',
      deadlineAt: Date.now() + 10_000,
      run: { runId: 'r1', epoch: 1 },
      signal: new AbortController().signal,
    };
    const readProjectContext = methods.read_project_context;
    if (readProjectContext === undefined) throw new Error('missing read_project_context');

    const overview = (await readProjectContext.execute(
      readProjectContext.parseArgs({ domain: 'overview' }),
      ctx,
    )) as { sceneCount: number };
    expect(overview.sceneCount).toBe(1);

    const scenePage = (await readProjectContext.execute(
      readProjectContext.parseArgs({ domain: 'scenes', query: 'lamp' }),
      ctx,
    )) as { domain: string; totalCount: number; items: { sceneId: string; warnings: string[] }[] };
    expect(scenePage.domain).toBe('scenes');
    expect(scenePage.totalCount).toBe(1);
    expect(scenePage.items[0]?.sceneId).toBe('lamp');
    expect(scenePage.items[0]?.warnings).toContain('shared-scene-multiple-clips');
    expect(scenePage.items[0]?.warnings).toContain('non-clamp-playback-on-finite-take');

    // Empty skills query returns compactDirectory + directoryCount; query='directory' pages full directory
    const skillsIndex = (await readProjectContext.execute(
      readProjectContext.parseArgs({ domain: 'skills' }),
      ctx,
    )) as { compactDirectory: string; directoryCount: number; items: { id: string }[] };
    expect(typeof skillsIndex.compactDirectory).toBe('string');
    expect(skillsIndex.compactDirectory).toContain('scene-3d-direction');
    expect(skillsIndex.directoryCount).toBeGreaterThanOrEqual(19);

    const dirPage = (await readProjectContext.execute(
      readProjectContext.parseArgs({ domain: 'skills', query: 'directory' }),
      ctx,
    )) as { compactDirectory: string; items: { id: string }[] };
    expect(dirPage.items.length).toBeGreaterThanOrEqual(10);

    // Exact id@v1 lookup returns the single bounded body
    const bodyPage = (await readProjectContext.execute(
      readProjectContext.parseArgs({ domain: 'skills', query: 'scene-3d-direction@v1' }),
      ctx,
    )) as { items: { id: string; guidance: string; supportedOperations: string[] }[] };
    expect(bodyPage.items).toHaveLength(1);
    expect(bodyPage.items[0]?.id).toBe('scene-3d-direction');
    expect(bodyPage.items[0]?.guidance).toContain('clamp');
    expect(bodyPage.items[0]?.supportedOperations).toContain('scene.placeScene');

    // Legacy joy-code-* alias still resolves cleanly
    const legacyPage = (await readProjectContext.execute(
      readProjectContext.parseArgs({ domain: 'skills', query: 'joy-code-caption-styling' }),
      ctx,
    )) as { items: { id: string; canonicalId: string; guidance: string }[] };
    expect(legacyPage.items).toHaveLength(1);
    expect(legacyPage.items[0]?.id).toBe('joy-code-caption-styling');
    expect(legacyPage.items[0]?.canonicalId).toBe('typography-visual-design');
    expect(legacyPage.items[0]?.guidance).toContain('joy-rtl-classic');

    // A version suffix must preserve the specialized note even for aliases sharing a body.
    for (const id of LEGACY_JOY_CODE_GUIDE_IDS) {
      const readGuide = (query: string) =>
        readProjectContext.execute(readProjectContext.parseArgs({ domain: 'skills', query }), ctx);
      const plain = await readGuide(id);
      expect(await readGuide(`${id}@v1`)).toEqual(plain);
      expect(await readGuide(`${id}@1`)).toEqual(plain);
    }
  });

  it('produces distinct film-craft brief slugs for distinct Persian briefs without subject-film collision', () => {
    const lampPlan = buildOpenBriefFilmStagingPlan({
      brief: 'چراغ مطالعه',
      titleText: 'چراغ مطالعه',
    });
    const printPlan = buildOpenBriefFilmStagingPlan({
      brief: 'چاپ دستی',
      titleText: 'چاپ دستی',
    });
    expect(() => assertDistinctFilmPlans(lampPlan, printPlan)).not.toThrow();
    expect(lampPlan.briefSlug).not.toBe('subject-film');
    expect(printPlan.briefSlug).not.toBe('subject-film');
  });
});
