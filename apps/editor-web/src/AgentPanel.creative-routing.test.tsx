// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildEditorContext, computeSmallModelContextBudget } from '@joy-media/agent-tools';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { AgentPanel } from './AgentPanel.js';
import { DEFAULT_AGENT_POLICY } from './agent-policy-settings.js';
import { EditorSession } from './editor-session.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { TEXT_TEMPLATES } from './text-template-catalog.js';
import { createAgentPreviewStore } from './agent-preview-store.js';
import { createSingleWorkerEngineClient } from './joy-agent/engine-client.js';
import type { JoyAgentObservationAdapterFactory } from './joy-agent/observation-host-factory.js';
import type { JoyAgentObservationHostBridge } from './joy-agent/observation-tool-adapter.js';
import {
  JOY_AGENT_PROTOCOL_VERSION,
  type MainToWorkerMessage,
  type ByokSessionStatus,
} from './joy-agent/protocol.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = vi.fn();

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

function createMountedHarness(
  capability: ByokSessionStatus['capability'] = 'tool-loop',
  options: {
    readonly selectedClipIds?: readonly string[];
    readonly modelId?: string;
    readonly observationAdapterFactory?: JoyAgentObservationAdapterFactory;
    readonly registerObservationReviewLease?: (
      input: Parameters<
        ReturnType<typeof createSingleWorkerEngineClient>['registerObservationReviewLease']
      >[0],
    ) => ReturnType<
      ReturnType<typeof createSingleWorkerEngineClient>['registerObservationReviewLease']
    >;
    readonly sendApprovedImageObservation?: (
      input: Parameters<
        ReturnType<typeof createSingleWorkerEngineClient>['sendApprovedImageObservation']
      >[0],
    ) => ReturnType<
      ReturnType<typeof createSingleWorkerEngineClient>['sendApprovedImageObservation']
    >;
    readonly imageCapabilitySupported?: boolean;
    readonly onRun?: (
      request: Extract<MainToWorkerMessage, { type: 'run' }>['request'],
      helpers: {
        readonly sendHostRpc: (
          method: string,
          args: Record<string, unknown>,
        ) => Promise<{ ok: boolean; result?: unknown; error?: unknown }>;
        readonly emitEvent: (event: Record<string, unknown>) => void;
      },
    ) => Promise<void>;
  } = {},
) {
  const storage = memoryStorage();
  const project = buildReferenceSpikeProject();
  const rootComp = project.compositions[project.rootCompositionId]!;
  const firstClipId = rootComp.tracks.flatMap((t) => t.clips)[0]?.id;
  const effectiveSelectedClipIds =
    options.selectedClipIds !== undefined
      ? [...options.selectedClipIds]
      : firstClipId === undefined
        ? []
        : [firstClipId];
  const visualProject =
    options.observationAdapterFactory === undefined
      ? INITIAL_EDITOR_PROJECT
      : { ...INITIAL_EDITOR_PROJECT, id: project.id };
  const session = new EditorSession(storage as never, project, visualProject);
  const posts: MainToWorkerMessage[] = [];
  let nextReplyText = 'OK';
  const modelId =
    options.modelId ?? (capability === 'plan-only' ? 'local-4k-weak' : 'local-8k-fixture');
  const pendingRpc = new Map<
    string,
    (response: { ok: boolean; result?: unknown; error?: unknown }) => void
  >();
  let rpcSeq = 0;

  const worker = {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    postMessage(message: MainToWorkerMessage) {
      posts.push(message);
      if (message.type === 'host-rpc') {
        const wire = message.message as {
          type?: string;
          requestId?: string;
          ok?: boolean;
          result?: unknown;
          error?: unknown;
        };
        if (wire.type === 'host-rpc-response' && typeof wire.requestId === 'string') {
          const resolver = pendingRpc.get(wire.requestId);
          if (resolver) {
            pendingRpc.delete(wire.requestId);
            resolver({ ok: wire.ok === true, result: wire.result, error: wire.error });
          }
        }
        return;
      }
      if (message.type === 'configure') {
        queueMicrotask(() =>
          this.onmessage?.({
            data: {
              type: 'configured',
              protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
              status: {
                provider: 'openai-compatible',
                modelId,
                capability,
              },
            },
          }),
        );
      } else if (message.type === 'run') {
        const { runId, runEpoch } = message.request;
        if (options.onRun !== undefined) {
          const sendHostRpc = (method: string, args: Record<string, unknown>) =>
            new Promise<{ ok: boolean; result?: unknown; error?: unknown }>((resolve) => {
              const requestId = `rpc-${++rpcSeq}`;
              pendingRpc.set(requestId, resolve);
              this.onmessage?.({
                data: {
                  protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
                  type: 'host-rpc',
                  message: {
                    protocolVersion: 1,
                    type: 'host-rpc-request',
                    requestId,
                    runId,
                    runEpoch,
                    method,
                    arguments: args,
                    deadlineMs: 15_000,
                  },
                },
              });
            });
          const emitEvent = (event: Record<string, unknown>) => {
            this.onmessage?.({
              data: {
                protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
                type: 'event',
                event: {
                  protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
                  runId,
                  runEpoch,
                  at: '2026-12-23T00:00:00.000Z',
                  ...event,
                },
              },
            });
          };
          void options.onRun(message.request, { sendHostRpc, emitEvent }).finally(() => {
            this.onmessage?.({
              data: {
                protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
                type: 'run-finished',
                runId,
                runEpoch,
              },
            });
          });
          return;
        }
        window.setTimeout(() => {
          this.onmessage?.({
            data: {
              protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
              type: 'event',
              event: {
                protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
                runId,
                runEpoch,
                seq: 1,
                at: '2026-12-23T00:00:00.000Z',
                phase: 'planning',
              },
            },
          });
          this.onmessage?.({
            data: {
              protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
              type: 'event',
              event: {
                protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
                runId,
                runEpoch,
                seq: 2,
                at: '2026-12-23T00:00:00.001Z',
                phase: 'completed',
                result: { text: nextReplyText },
              },
            },
          });
          this.onmessage?.({
            data: {
              protocolVersion: JOY_AGENT_PROTOCOL_VERSION,
              type: 'run-finished',
              runId,
              runEpoch,
            },
          });
        }, 10);
      }
    },
    terminate() {},
  };

  const baseClient = createSingleWorkerEngineClient(() => worker as unknown as Worker);
  const client =
    options.registerObservationReviewLease === undefined &&
    options.sendApprovedImageObservation === undefined &&
    options.imageCapabilitySupported !== true
      ? baseClient
      : {
          ...baseClient,
          getMediaCapabilities: () =>
            options.imageCapabilitySupported === true
              ? {
                  modelId,
                  image: 'supported' as const,
                  audio: 'unavailable' as const,
                  video: 'unavailable' as const,
                  modalities: ['image' as const],
                }
              : baseClient.getMediaCapabilities(),
          registerObservationReviewLease:
            options.registerObservationReviewLease ?? baseClient.registerObservationReviewLease,
          sendApprovedImageObservation:
            options.sendApprovedImageObservation ?? baseClient.sendApprovedImageObservation,
        };
  const previewStore = createAgentPreviewStore();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <AgentPanel
        project={project}
        selectedClipIds={effectiveSelectedClipIds}
        playheadUs={0}
        agentContext={buildEditorContext(project)}
        onUndo={() => {
          session.undo();
        }}
        session={session}
        agentPreviewStore={previewStore}
        settings={DEFAULT_AGENT_POLICY}
        storage={storage as never}
        joyAgentEngineClient={client}
        {...(options.observationAdapterFactory === undefined
          ? {}
          : { observationAdapterFactory: options.observationAdapterFactory })}
        activeConnectionRoute={{
          category: 'local-endpoint',
          routeKind: 'local-loopback',
          baseUrl: 'http://127.0.0.1:8080/v1',
        }}
      />,
    );
  });

  const configure = async () => {
    await act(async () => {
      await client.configure({
        provider: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:8080/v1',
        modelId,
        profileId: 'local-profile',
      });
    });
  };

  const send = async (prompt: string, replyText = 'OK') => {
    nextReplyText = replyText;
    const beforeCount = posts.filter((m) => m.type === 'run').length;
    const textarea = container?.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Message Joy Code"]',
    );
    if (!textarea) throw new Error('composer textarea missing');
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )?.set;
    act(() => {
      setter?.call(textarea, prompt);
      textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await act(async () => {
      container?.querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.click();
      await new Promise((r) => window.setTimeout(r, 60));
    });
    const runPosts = posts.filter(
      (m): m is Extract<MainToWorkerMessage, { type: 'run' }> => m.type === 'run',
    );
    if (runPosts.length <= beforeCount) {
      throw new Error(
        `Expected worker run dispatch for prompt: ${prompt}\nPosts: ${JSON.stringify(posts.map((p) => p.type))}\nUI: ${container?.textContent?.slice(0, 400)}`,
      );
    }
    return runPosts[runPosts.length - 1]!.request;
  };

  return { configure, send, container: () => container!, session, posts, previewStore };
}

describe('Mounted AgentPanel creative skill routing, read-only guards, continuity, and constrained weak-model previews', () => {
  it('routes all eligible composer task kinds (captions, 3d, text, asset-edit, motion, audio, joy-code) with exact scope and stateless guidance continuity', async () => {
    const h = createMountedHarness('tool-loop');
    await h.configure();

    // 1. Trims stay trim-only even with "video" (asset-edit taskKind)
    const trimVideo = await h.send('Trim this video clip by two seconds.');
    expect(trimVideo.allowedOperationKinds).toEqual(['timeline.trimClip']);
    expect(trimVideo.compactSkillDirectory).toBeDefined();
    expect(trimVideo.activeSkillBody).toBeUndefined();

    // 2. Specialized taskKinds (captions, 3d, text, motion, audio) MUST route & scope (never bypass to 19 ops!)
    const faSubs = await h.send('Improve the Persian subtitles.');
    expect(faSubs.taskKind).toBe('captions');
    expect(faSubs.allowedOperationKinds).toEqual([
      'caption.setSegmentText',
      'caption.setSegmentTiming',
      'caption.setTemplate',
    ]);
    expect(faSubs.activeSkillBody).toContain('fa-write');
    expect(faSubs.activeSkillBody).toContain('rtl-layout');

    const lamp3d = await h.send(
      'Place the folding lamp 3D scene using cam-side and anim-0 with clamp playback.',
    );
    expect(lamp3d.taskKind).toBe('3d');
    expect(lamp3d.allowedOperationKinds).toContain('scene.placeScene');
    expect(lamp3d.allowedOperationKinds?.length).toBeLessThanOrEqual(5);
    expect(lamp3d.activeSkillBody).toContain('scene-3d-direction');

    const faTitle = await h.send('Add a Persian title.');
    expect(faTitle.taskKind).toBe('text');
    expect(faTitle.allowedOperationKinds).toContain('text.insertTemplate');
    expect(faTitle.allowedOperationKinds).not.toContain('caption.setBurnIn');
    expect(faTitle.activeSkillBody).toContain('fa-write');

    // 3. Read-only briefs and EN/FA inspects expose ZERO mutation tools & ZERO ops
    const briefReel = await h.send('Write a creative brief for a 15-second vertical reel.');
    expect(briefReel.allowedOperationKinds).toEqual([]);
    expect(briefReel.allowedToolNames).not.toContain('validate_proposal');
    expect(briefReel.activeSkillBody).toContain('creative-direction');

    const faInspect = await h.send('این کلیپ را بررسی کن');
    expect(faInspect.allowedOperationKinds).toEqual([]);
    expect(faInspect.allowedToolNames).not.toContain('validate_proposal');

    const stockInspect = await h.send('Inspect the stock footage');
    expect(stockInspect.allowedOperationKinds).toEqual([]);
    expect(stockInspect.allowedToolNames).not.toContain('validate_proposal');
    expect(stockInspect.allowedToolNames).not.toContain('stock_search');

    const motionReq = await h.send('Add a keyframe to the selected clip');
    expect(motionReq.taskKind).toBe('motion');
    expect(motionReq.allowedOperationKinds).toContain('motion.setKeyframe');
    expect(motionReq.activeSkillBody).toContain('motion-graphics');

    const audioReq = await h.send('Add sound design to this video');
    expect(audioReq.taskKind).toBe('audio');
    expect(audioReq.allowedOperationKinds?.length).toBeLessThanOrEqual(5);
    expect(audioReq.activeSkillBody).toContain('sound-design');

    // 4. Consecutive reel turns BOTH retain required skill guidance for the stateless worker
    const reel1 = await h.send('Create a 15-second vertical product launch reel.');
    const reel2 = await h.send('Create a 15-second vertical product launch reel.');
    expect(reel1.activeSkillBody?.length ?? 0).toBeGreaterThan(200);
    expect(reel2.activeSkillBody?.length ?? 0).toBeGreaterThan(200);
    expect(reel2.activeSkillBody).toBe(reel1.activeSkillBody);
  });

  it('stages host-validated constrained preview on plan-only weak models and never executes arbitrary free text', async () => {
    const h = createMountedHarness('plan-only');
    await h.configure();

    // Free-text reply MUST NOT stage any preview
    const reqFree = await h.send('Trim this clip by two seconds.', 'Sure, delete everything now!');
    expect(reqFree.mode).toBe('plan-only');
    expect(reqFree.prompt).toContain('trim-tail-2s');
    expect(h.container().textContent).not.toContain('Prepared host-validated option');

    // Valid JSON choiceId MUST stage the host-validated preview awaiting approval
    const reqChoice = await h.send('Trim this clip by two seconds.', '{"choiceId":"trim-tail-2s"}');
    expect(reqChoice.mode).toBe('plan-only');
    expect(h.container().textContent).toContain('Prepared host-validated option');

    // Non-trim prompts (e.g. reel) on plan-only models MUST NOT receive hardcoded trim choices
    const textarea = h
      .container()
      .querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Joy Code"]');
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )?.set;
    act(() => {
      setter?.call(textarea, 'Create a 15-second vertical product launch reel.');
      textarea?.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await act(async () => {
      h.container().querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.click();
      await new Promise((r) => window.setTimeout(r, 40));
    });
    expect(h.container().textContent).toContain('This model supports Creative Brief only.');
  });

  it('enforces read-only intent across negated EN/FA prompts and read-only QC while preserving compound edits', async () => {
    const h = createMountedHarness('tool-loop');
    await h.configure();

    const readOnlyPrompts = [
      'Inspect the trim on this clip. Do not edit anything.',
      'Check whether I should remove this clip.',
      'Write a creative brief explaining how to trim the opening.',
      'Explain how to trim this video clip without making changes.',
      'این کلیپ را فقط بررسی کن و چیزی حذف نکن',
      'Give me feedback on the current captions, no edits.',
    ];
    for (const prompt of readOnlyPrompts) {
      const req = await h.send(prompt);
      expect(req.allowedOperationKinds, prompt).toEqual([]);
      expect(req.allowedToolNames, prompt).not.toContain('validate_proposal');
      expect(req.allowedToolNames, prompt).not.toContain('qc_repair_run');
    }

    // Read-only QC inspection keeps qc_report_read / media_frames_view / media_contact_sheet
    // WITHOUT validate_proposal or qc_repair_run across canonical QC phrasings.
    for (const qcPrompt of [
      'Inspect this clip for mistakes, do not add a title.',
      'Check for mistakes in this clip, do not add a title.',
      'Does the film have errors? Do not add a title.',
      'Find problems in the cut without modifying anything.',
    ]) {
      const qcReadOnly = await h.send(qcPrompt);
      expect(qcReadOnly.allowedOperationKinds, qcPrompt).toEqual([]);
      expect(qcReadOnly.allowedToolNames, qcPrompt).toContain('qc_report_read');
      expect(qcReadOnly.allowedToolNames, qcPrompt).toContain('media_frames_view');
      expect(qcReadOnly.allowedToolNames, qcPrompt).toContain('media_contact_sheet');
      expect(qcReadOnly.allowedToolNames, qcPrompt).not.toContain('validate_proposal');
      expect(qcReadOnly.allowedToolNames, qcPrompt).not.toContain('qc_repair_run');
    }

    // Positive compound edits MUST still expose their required mutation ops.
    const inspectAndTitle = await h.send('Inspect this clip and add a title');
    expect(inspectAndTitle.allowedToolNames).toContain('validate_proposal');
    expect(inspectAndTitle.allowedOperationKinds).toContain('text.insertTemplate');

    const splitAndTitle = await h.send('Split this clip and add a title');
    expect(splitAndTitle.allowedToolNames).toContain('validate_proposal');
    expect(splitAndTitle.allowedOperationKinds).toContain('timeline.splitClip');
    expect(splitAndTitle.allowedOperationKinds).toContain('text.insertTemplate');
  });

  it('offers only exact constrained trim choices in plan-only mode and never falls back to first clip on ambiguity', async () => {
    const h = createMountedHarness('plan-only');
    await h.configure();

    // 1s from the end MUST offer only trim-tail-1s; wrong trim-head-2s MUST NOT stage a preview.
    const wrongChoiceReq = await h.send(
      'Trim exactly one second from the end of this clip.',
      '{"choiceId":"trim-head-2s"}',
    );
    expect(wrongChoiceReq.prompt).toContain('trim-tail-1s');
    expect(wrongChoiceReq.prompt).not.toContain('trim-head-2s');
    expect(wrongChoiceReq.prompt).not.toContain('trim-tail-2s');
    expect(h.container().textContent).not.toContain('Prepared host-validated option');

    // Selecting exact trim-tail-1s stages ONLY a 1s tail trim (00:00.000–00:09.000).
    await h.send(
      'Trim exactly one second from the end of this clip.',
      '{"choiceId":"trim-tail-1s"}',
    );
    expect(h.container().textContent).toContain('Prepared host-validated option');
    expect(h.container().textContent).toContain('00:00.000–00:09.000');
    expect(h.container().textContent).not.toContain('00:02.000–00:10.000');

    // Missing/ambiguous selection MUST clarify/decline with zero silent fallback to first clip.
    act(() => root?.unmount());
    container?.remove();
    const ambiguous = createMountedHarness('plan-only', { selectedClipIds: [] });
    await ambiguous.configure();
    const textarea = ambiguous
      .container()
      .querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Joy Code"]');
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )?.set;
    act(() => {
      setter?.call(textarea, 'Trim 1 second from the end of this clip.');
      textarea?.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await act(async () => {
      ambiguous
        .container()
        .querySelector<HTMLButtonElement>('[aria-label="Send message"]')
        ?.click();
      await new Promise((r) => window.setTimeout(r, 40));
    });
    expect(ambiguous.posts.filter((m) => m.type === 'run')).toHaveLength(0);
    expect(ambiguous.container().textContent).toContain('select exactly one clip');

    // Overnight regressions: quoted explicit clip target, unknown clip refusal, and "last N seconds" edge lock.
    // 1. With `intro` selected, quoted explicit clip `"outro"` must target `outro` (00:20.000–00:29.000), NEVER `intro`!
    act(() => root?.unmount());
    container?.remove();
    const quotedTarget = createMountedHarness('plan-only', { selectedClipIds: ['intro'] });
    await quotedTarget.configure();
    const quotedReq = await quotedTarget.send(
      'Trim 1 second off the end of clip "outro".',
      '{"choiceId":"trim-tail-1s"}',
    );
    expect(quotedReq.prompt).toContain('end of outro.');
    expect(quotedReq.prompt).not.toContain('end of intro.');
    expect(quotedTarget.container().textContent).toContain('Trim outro');
    expect(quotedTarget.container().textContent).toContain('00:20.000–00:29.000');
    expect(quotedTarget.container().textContent).not.toContain('00:00.000–00:09.000');

    // 2. With `intro` selected, explicit unknown `clip missing-123` MUST decline/clarify (zero worker run, zero staging).
    act(() => root?.unmount());
    container?.remove();
    const missingTarget = createMountedHarness('plan-only', { selectedClipIds: ['intro'] });
    await missingTarget.configure();
    const missingTextarea = missingTarget
      .container()
      .querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Joy Code"]');
    const missingSetter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )?.set;
    act(() => {
      missingSetter?.call(missingTextarea, 'Trim one second from the end of clip missing-123.');
      missingTextarea?.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await act(async () => {
      missingTarget
        .container()
        .querySelector<HTMLButtonElement>('[aria-label="Send message"]')
        ?.click();
      await new Promise((r) => window.setTimeout(r, 40));
    });
    expect(missingTarget.posts.filter((m) => m.type === 'run')).toHaveLength(0);
    expect(missingTarget.container().textContent).toContain('Could not find clip "missing-123"');
    expect(missingTarget.container().textContent).not.toContain('Prepared host-validated option');

    // 3. "Trim the last 2 seconds of this clip." MUST offer ONLY trim-tail-2s; scripted trim-head-2s MUST NOT stage!
    act(() => root?.unmount());
    container?.remove();
    const lastEdge = createMountedHarness('plan-only', { selectedClipIds: ['intro'] });
    await lastEdge.configure();
    const lastEdgeReq = await lastEdge.send(
      'Trim the last 2 seconds of this clip.',
      '{"choiceId":"trim-head-2s"}',
    );
    expect(lastEdgeReq.prompt).toContain('trim-tail-2s');
    expect(lastEdgeReq.prompt).not.toContain('trim-head-2s');
    expect(lastEdge.container().textContent).not.toContain('Prepared host-validated option');
  });

  it('completes one mounted JoyCode turn end-to-end (scripted provider): skill guidance -> validated proposal -> approval -> visible edit -> undo', async () => {
    let observedRequest: Extract<MainToWorkerMessage, { type: 'run' }>['request'] | undefined;
    const h = createMountedHarness('tool-loop', {
      onRun: async (request, { sendHostRpc, emitEvent }) => {
        observedRequest = request;
        emitEvent({ seq: 1, phase: 'inspecting' });
        const ctx = await sendHostRpc('read_project_context', { domain: 'overview' });
        expect(ctx.ok).toBe(true);
        emitEvent({ seq: 2, phase: 'planning' });
        const staged = await sendHostRpc('validate_proposal', {
          summary: 'Add Persian headline title using typography + fa-write + rtl-layout guidance',
          operations: [
            {
              id: 'op-fa-title-1',
              dependsOn: [],
              kind: 'text.insertTemplate',
              templateId: TEXT_TEMPLATES[0]!.id,
              content: 'نور جدید',
              startUs: 0,
              durationUs: 3_000_000,
              placementPreset: 'center',
            },
          ],
        });
        expect(staged.ok).toBe(true);
        const proposal = staged.result as Record<string, unknown>;
        emitEvent({
          seq: 3,
          phase: 'previewing',
          message: 'JOY prepared an immutable preview',
          proposal,
        });
        emitEvent({
          seq: 4,
          phase: 'awaiting-approval',
          message: 'Review the live preview before applying',
        });
      },
    });
    await h.configure();

    const objectsBefore = Object.values(h.session.visualProject.visualObjects).length;
    await h.send('Add a Persian title.');

    // 1. Skill guidance & exact scope reached the mounted worker run.
    expect(observedRequest?.activeSkillBody).toContain('typography-visual-design');
    expect(observedRequest?.activeSkillBody).toContain('fa-write');
    expect(observedRequest?.activeSkillBody).toContain('rtl-layout');
    expect(observedRequest?.allowedOperationKinds).toContain('text.insertTemplate');

    // 2. Preview staged & rendered before approval (fail-closed: zero project mutation yet).
    expect(Object.values(h.session.visualProject.visualObjects).length).toBe(objectsBefore);
    const activePreview = h.previewStore.getBundle();
    expect(activePreview).toBeDefined();
    await act(async () => {
      if (activePreview?.timeline) {
        h.previewStore.acknowledgeRender(activePreview.runId, activePreview.version, 'timeline');
      }
      if (activePreview?.document) {
        h.previewStore.acknowledgeRender(activePreview.runId, activePreview.version, 'document');
      }
      await new Promise((r) => window.setTimeout(r, 40));
    });
    const approveBtn = [...h.container().querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.includes('Approve & apply') && !btn.disabled,
    );
    expect(approveBtn).toBeDefined();

    // 3. Approve & apply visibly mutates the project session.
    await act(async () => {
      approveBtn?.click();
      await new Promise((r) => window.setTimeout(r, 320));
    });
    expect(Object.values(h.session.visualProject.visualObjects).length).toBe(objectsBefore + 1);
    const added = Object.values(h.session.visualProject.visualObjects).find(
      (obj) =>
        (obj.kind === 'text' && obj.text === 'نور جدید') ||
        (obj.kind === 'html-scene' && JSON.stringify(obj).includes('نور جدید')),
    );
    expect(added).toBeDefined();

    // 4. Undo restores the exact prior state.
    const undoBtn = [...h.container().querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.trim().startsWith('Undo'),
    );
    expect(undoBtn).toBeDefined();
    await act(async () => {
      undoBtn?.click();
      await new Promise((r) => window.setTimeout(r, 50));
    });
    expect(Object.values(h.session.visualProject.visualObjects).length).toBe(objectsBefore);
    expect(
      Object.values(h.session.visualProject.visualObjects).find(
        (obj) =>
          (obj.kind === 'text' && obj.text === 'نور جدید') ||
          (obj.kind === 'html-scene' && JSON.stringify(obj).includes('نور جدید')),
      ),
    ).toBeUndefined();
  });

  it('blocks validate_proposal and qc_repair_run on domain-modified read-only QC prompts while preserving explicit mixed fixes', async () => {
    const h = createMountedHarness('tool-loop');
    await h.configure();

    const readOnlyReq = await h.send('Check for audio issues on this clip, do not add a title.');
    expect(readOnlyReq.allowedOperationKinds).toEqual([]);
    expect(readOnlyReq.allowedToolNames).toContain('qc_report_read');
    expect(readOnlyReq.allowedToolNames).toContain('media_frames_view');
    expect(readOnlyReq.allowedToolNames).toContain('media_contact_sheet');
    expect(readOnlyReq.allowedToolNames).not.toContain('validate_proposal');
    expect(readOnlyReq.allowedToolNames).not.toContain('qc_repair_run');
    expect(readOnlyReq.activeSkillBody).toBeUndefined();

    const mixedEditReq = await h.send('Check for audio issues on this clip and fix them.');
    expect(mixedEditReq.allowedOperationKinds?.length).toBeGreaterThan(0);
    expect(mixedEditReq.allowedToolNames).toContain('validate_proposal');
    expect(mixedEditReq.allowedToolNames).toContain('qc_repair_run');
  });

  it('routes EN/FA title resize with identical host+model motion.setKeyframe scope and enforces target mismatch validation on wrong-target follow-ups', async () => {
    let turnIndex = 0;
    let createdTitleId: string | undefined;
    let validResizeStageResult: { ok: boolean; result?: unknown; error?: unknown } | undefined;
    let wrongTargetStageResult: { ok: boolean; result?: unknown; error?: unknown } | undefined;
    const observedRequests: Extract<MainToWorkerMessage, { type: 'run' }>['request'][] = [];

    const h = createMountedHarness('tool-loop', {
      onRun: async (request, { sendHostRpc, emitEvent }) => {
        observedRequests.push(request);
        turnIndex += 1;
        emitEvent({ seq: 1, phase: 'inspecting' });
        const ctx = await sendHostRpc('read_project_context', { domain: 'overview' });
        expect(ctx.ok).toBe(true);
        emitEvent({ seq: 2, phase: 'planning' });

        if (turnIndex === 1) {
          const staged = await sendHostRpc('validate_proposal', {
            summary: 'Insert opening title',
            operations: [
              {
                id: 'insert-title-1',
                dependsOn: [],
                kind: 'text.insertTemplate',
                templateId: TEXT_TEMPLATES[0]!.id,
                content: 'Opening Title',
                startUs: 0,
                durationUs: 3_000_000,
                placementPreset: 'center',
              },
            ],
          });
          expect(staged.ok).toBe(true);
          emitEvent({
            seq: 3,
            phase: 'previewing',
            message: 'JOY prepared an immutable preview',
            proposal: staged.result as Record<string, unknown>,
          });
          emitEvent({ seq: 4, phase: 'awaiting-approval', message: 'Review preview' });
          return;
        }

        if (turnIndex === 2) {
          const overviewRecord = ctx.result as { recentEntityReferences?: unknown[] } | undefined;
          const refs = (overviewRecord?.recentEntityReferences ?? []) as {
            entityId: string;
            entityKind: string;
          }[];
          const titleRef = refs.find((ref) => ref.entityKind === 'visual-text');
          expect(titleRef?.entityId).toMatch(/^text-/);
          createdTitleId = titleRef?.entityId;
          validResizeStageResult = await sendHostRpc('validate_proposal', {
            summary: 'Make the referenced title smaller',
            operations: [
              {
                id: 'shrink-referenced-title',
                dependsOn: [],
                kind: 'motion.setKeyframe',
                binding: {
                  ownerKind: 'visual-object',
                  ownerId: createdTitleId,
                  propertyId: 'scaleX',
                  timeDomain: 'composition',
                },
                key: { kind: 'scalar', timeUs: 0, value: 0.8, interpolation: 'linear' },
              },
            ],
          });
          if (validResizeStageResult.ok) {
            emitEvent({
              seq: 3,
              phase: 'previewing',
              message: 'JOY prepared an immutable preview',
              proposal: validResizeStageResult.result as Record<string, unknown>,
            });
            emitEvent({ seq: 4, phase: 'awaiting-approval', message: 'Review preview' });
          } else {
            emitEvent({ seq: 3, phase: 'failed', message: 'Validation failed' });
          }
          return;
        }

        if (turnIndex === 3) {
          // Wrong-target negative control: target another real existing title (`intro-title`)
          // while `createdTitleId` is the resolved conversation reference. Must pass operation
          // scoping and fail specifically on target mismatch validation.
          wrongTargetStageResult = await sendHostRpc('validate_proposal', {
            summary: 'Incorrectly edit another valid title',
            operations: [
              {
                id: 'wrong-existing-title',
                dependsOn: [],
                kind: 'motion.setKeyframe',
                binding: {
                  ownerKind: 'visual-object',
                  ownerId: 'intro-title',
                  propertyId: 'scaleX',
                  timeDomain: 'composition',
                },
                key: { kind: 'scalar', timeUs: 0, value: 0.8, interpolation: 'linear' },
              },
            ],
          });
          emitEvent({ seq: 3, phase: 'failed', message: 'Rejected wrong target' });
          return;
        }

        emitEvent({ seq: 3, phase: 'completed', result: { text: 'OK' } });
      },
    });
    await h.configure();

    // Turn 1: Unrelated title insert MUST NOT include motion.setKeyframe.
    await h.send('Add a title.');
    expect(observedRequests[0]?.allowedOperationKinds).toContain('text.insertTemplate');
    expect(observedRequests[0]?.allowedOperationKinds).not.toContain('motion.setKeyframe');
    const firstPreview = h.previewStore.getBundle();
    expect(firstPreview).toBeDefined();
    await act(async () => {
      if (firstPreview?.timeline) {
        h.previewStore.acknowledgeRender(firstPreview.runId, firstPreview.version, 'timeline');
      }
      if (firstPreview?.document) {
        h.previewStore.acknowledgeRender(firstPreview.runId, firstPreview.version, 'document');
      }
      await new Promise((r) => window.setTimeout(r, 40));
    });
    const approveFirst = [...h.container().querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.includes('Approve & apply') && !btn.disabled,
    );
    expect(approveFirst).toBeDefined();
    await act(async () => {
      approveFirst?.click();
      await new Promise((r) => window.setTimeout(r, 320));
    });

    // Turn 2: Natural EN title resize stages motion.setKeyframe ONLY on the resolved title entity.
    await h.send('Make that title smaller.');
    expect(observedRequests[1]?.allowedOperationKinds).toEqual(['motion.setKeyframe']);
    expect(validResizeStageResult?.ok).toBe(true);
    const rejectSecond = [...h.container().querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Reject',
    );
    await act(async () => {
      rejectSecond?.click();
      await new Promise((r) => window.setTimeout(r, 40));
    });

    // Turn 3: Wrong-target negative control reaches target validation (not out-of-scope rejection).
    await h.send('Make that title smaller.');
    expect(observedRequests[2]?.allowedOperationKinds).toContain('motion.setKeyframe');
    expect(wrongTargetStageResult?.ok).toBe(false);
    expect(wrongTargetStageResult?.error).toMatchObject({
      code: 'JOY_AGENT_RPC_CANONICAL_REJECTED',
      retryable: false,
      facts: { compilerCode: 'JOY_AGENT_CONVERSATION_TARGET_MISMATCH' },
    });

    // Turn 4: Persian resize scopes strictly to motion.setKeyframe; read-only stays blocked.
    const faResize = await h.send('این تیتر را کوچک‌تر کن');
    expect(faResize.allowedOperationKinds).toEqual(['motion.setKeyframe']);

    const readOnlyResize = await h.send('Do not make that title smaller.');
    expect(readOnlyResize.allowedOperationKinds).toEqual([]);
    expect(readOnlyResize.allowedToolNames).not.toContain('validate_proposal');
  });

  it('enables bounded source observation + consent review for explicit EN/FA observation+trim while keeping ordinary trims, negated observation, and inspect-only lightweight', async () => {
    const createObservationBridge = vi.fn();
    const registerLeaseSpy = vi.fn();
    const sendApprovedImageSpy = vi.fn();
    let clipId = 'intro';

    const makeObservationFactory = (
      getSession: () => EditorSession,
      modelId: string,
    ): JoyAgentObservationAdapterFactory => ({
      create: ((params: {
        readonly projectId: string;
        readonly revision: string;
        readonly currentAuthority: () =>
          | {
              readonly projectId: string;
              readonly revision: string;
              readonly run: { readonly runId: string; readonly epoch: number };
              readonly modelId: string;
              readonly promptPolicyDigest: string;
            }
          | undefined;
      }) => {
        createObservationBridge(params);
        let capturedRun: { readonly runId: string; readonly epoch: number } = {
          runId: 'run-obs',
          epoch: 1,
        };
        const bridge = {
          tools: {
            isAuthorityCurrent: () => true,
            describe: async () => ({
              assetId: 'asset-intro',
              assetDigest: 'a'.repeat(64),
              kind: 'video',
              durationUs: 10_000_000,
              streamCount: 1,
              transcriptAvailable: false,
            }),
            observe: async (
              _input: unknown,
              authority: { readonly run: { readonly runId: string; readonly epoch: number } },
            ) => {
              capturedRun = authority.run;
              return {
                observationId: 'obs-1',
                manifestId: 'manifest-1',
                mode: 'overview',
                range: { startUs: 0, endUs: 2_000_000 },
                status: 'partial',
                intendedFrameCount: 2,
                decodedFrameCount: 2,
                omittedFrameCount: 0,
              };
            },
            frames: async () => ({
              observationId: 'obs-1',
              items: [],
              nextCursor: 0,
              hasMore: false,
            }),
            transcript: async () => ({
              assetId: 'asset-intro',
              range: { domain: 'source', startUs: 0, endUs: 2_000_000 },
              items: [],
              nextCursor: 0,
              hasMore: false,
            }),
            readEvidence: async () => ({
              manifestId: 'manifest-1',
              pageIndex: 0,
              totalPages: 1,
              evidenceIds: ['ev-1'],
            }),
            coverage: async () => ({
              manifestId: 'manifest-1',
              mode: 'overview',
              status: 'partial',
              intendedFrameCount: 2,
              decodedFrameCount: 2,
              submittedFrameCount: 0,
              reviewedFrameCount: 0,
              exhaustiveInput: false,
              modelComprehensionGuaranteed: false,
            }),
          },
          createReviewCandidate: (_observationId: string) => {
            const liveAuthority = params.currentAuthority() ?? {
              projectId: params.projectId,
              revision: params.revision,
              modelId,
              promptPolicyDigest: 'policy-digest-fixture',
              run: capturedRun,
            };
            return {
              authority: liveAuthority,
              manifest: {
                manifestId: 'manifest-1',
                scope: {
                  runId: liveAuthority.run.runId,
                  identity: {
                    projectId: liveAuthority.projectId,
                    assetDigest: 'a'.repeat(64),
                    projectRevision: liveAuthority.revision,
                    modelId: liveAuthority.modelId,
                    promptPolicyDigest: liveAuthority.promptPolicyDigest,
                  },
                },
              },
              range: { domain: 'source' as const, startUs: 0, endUs: 2_000_000 },
              evidenceIds: ['ev-1'],
            };
          },
          createEvidenceResolver: () => ({
            resolve: async () => [
              {
                evidenceId: 'ev-1',
                modality: 'image' as const,
                mimeType: 'image/jpeg' as const,
                bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
              },
            ],
          }),
          markReviewedEvidence: () => {
            void getSession();
            return true;
          },
        } as unknown as JoyAgentObservationHostBridge;
        return bridge;
      }) as JoyAgentObservationAdapterFactory['create'],
    });

    const sessionRef: { current?: EditorSession } = {};
    const h = createMountedHarness('tool-loop', {
      modelId: 'local-8k-fixture',
      imageCapabilitySupported: true,
      observationAdapterFactory: makeObservationFactory(
        () => sessionRef.current!,
        'local-8k-fixture',
      ),
      registerObservationReviewLease: async (input) => {
        registerLeaseSpy(input);
        return {
          leaseId: 'lease-obs-1',
          expiresAtMs: input.expiresAtMs,
          maxBytes: 1_048_576,
        };
      },
      sendApprovedImageObservation: async (input) => {
        sendApprovedImageSpy(input);
        return {
          ok: true,
          requestBytes: 1_024,
          analysis: {
            text: 'Opening has 1.5s of dead lead-in before speech.',
            submittedEvidenceIds: ['ev-1'],
          },
        };
      },
      onRun: async (request, { sendHostRpc, emitEvent }) => {
        emitEvent({ seq: 1, phase: 'inspecting' });
        const ctx = await sendHostRpc('read_project_context', { domain: 'overview' });
        expect(ctx.ok).toBe(true);
        if (request.allowedToolNames?.includes('media_observe')) {
          const observed = await sendHostRpc('media_observe', {
            assetId: 'asset-intro',
            range: { startUs: 0, endUs: 2_000_000 },
            mode: 'overview',
            maxFrames: 4,
            maxMetadataBytes: 8_192,
          });
          expect(observed.ok).toBe(true);
          const coverage = await sendHostRpc('evidence_coverage', {
            manifestId: 'manifest-1',
          });
          expect(coverage.ok).toBe(true);
          const staged = await sendHostRpc('validate_proposal', {
            summary: 'Trim opening after source observation',
            operations: [
              {
                id: 'trim-opening-1',
                dependsOn: [],
                kind: 'timeline.trimClip',
                compositionId: sessionRef.current!.timelineProject.rootCompositionId,
                trackId:
                  sessionRef.current!.timelineProject.compositions[
                    sessionRef.current!.timelineProject.rootCompositionId
                  ]!.tracks[0]!.id,
                clipId,
                newStartUs: 0,
                newEndUs: 2_000_000,
              },
            ],
          });
          expect(staged.ok).toBe(true);
          emitEvent({
            seq: 2,
            phase: 'previewing',
            message: 'JOY prepared an immutable preview',
            proposal: staged.result as Record<string, unknown>,
          });
          emitEvent({ seq: 3, phase: 'awaiting-approval', message: 'Review preview' });
          return;
        }
        emitEvent({ seq: 2, phase: 'completed', result: { text: 'OK' } });
      },
    });
    sessionRef.current = h.session;
    const rootComp =
      h.session.timelineProject.compositions[h.session.timelineProject.rootCompositionId]!;
    const firstClip = rootComp.tracks.flatMap((t) => t.clips)[0]!;
    clipId = firstClip.id;
    const initialDurationUs = firstClip.durationUs;
    await h.configure();

    // 1. Explicit EN source observation + trim: enables observation tools, stays restricted to timeline.trimClip,
    //    keeps evidence local before consent, preserves bounded lease after proposal, and leaves timeline untouched.
    const obsTrimReq = await h.send('Inspect the source video and trim its opening.');
    expect(createObservationBridge).toHaveBeenCalledTimes(1);
    expect(obsTrimReq.allowedToolNames).toContain('media_observe');
    expect(obsTrimReq.allowedToolNames).toContain('evidence_coverage');
    expect(obsTrimReq.allowedToolNames).toContain('validate_proposal');
    expect(obsTrimReq.allowedOperationKinds).toEqual(['timeline.trimClip']);
    expect(obsTrimReq.activeSkillBody).toBeUndefined();
    await vi.waitFor(() => expect(registerLeaseSpy).toHaveBeenCalledTimes(1));
    expect(sendApprovedImageSpy).toHaveBeenCalledTimes(0);

    // Timeline MUST remain untouched before approval.
    const clipBeforeConsent = h.session.timelineProject.compositions[
      h.session.timelineProject.rootCompositionId
    ]!.tracks.flatMap((t) => t.clips).find((c) => c.id === clipId)!;
    expect(clipBeforeConsent.durationUs).toBe(initialDurationUs);

    // Optional image review card stays visible after proposal is ready; opening consent transfers 0 images.
    const reviewCard = await vi.waitFor(() => {
      const el = h
        .container()
        .querySelector<HTMLElement>('[aria-label="Optional image evidence review"]');
      expect(el).not.toBeNull();
      return el!;
    });
    const reviewScopeBtn = [
      ...(reviewCard?.querySelectorAll<HTMLButtonElement>('button') ?? []),
    ].find((btn) => btn.textContent?.trim() === 'Review image scope');
    expect(reviewScopeBtn).toBeDefined();
    await act(async () => {
      reviewScopeBtn?.click();
      await new Promise((r) => window.setTimeout(r, 40));
    });
    const consentCard = await vi.waitFor(() => {
      const heading = [...h.container().querySelectorAll('h2')].find(
        (node) => node.textContent?.trim() === 'Review what JOY may share',
      );
      const section = heading?.closest('section') ?? null;
      expect(section).not.toBeNull();
      return section!;
    });
    expect(sendApprovedImageSpy).toHaveBeenCalledTimes(0);

    // Approving review sends exactly one bounded transfer and still does NOT mutate the timeline.
    const allowReviewBtn = [
      ...(consentCard?.querySelectorAll<HTMLButtonElement>('button') ?? []),
    ].find((btn) => btn.textContent?.trim() === 'Allow this review');
    expect(allowReviewBtn).toBeDefined();
    await act(async () => {
      allowReviewBtn?.click();
      await new Promise((r) => window.setTimeout(r, 60));
    });
    await vi.waitFor(() => expect(sendApprovedImageSpy).toHaveBeenCalledTimes(1));
    expect(
      h.session.timelineProject.compositions[
        h.session.timelineProject.rootCompositionId
      ]!.tracks.flatMap((t) => t.clips).find((c) => c.id === clipId)!.durationUs,
    ).toBe(initialDurationUs);

    // Reject preview so subsequent routing checks can dispatch cleanly.
    const rejectBtn = [...h.container().querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Reject',
    );
    await act(async () => {
      rejectBtn?.click();
      await new Promise((r) => window.setTimeout(r, 40));
    });

    // 2. Explicit Persian source observation + trim ALSO enables observation + timeline.trimClip.
    const faObsTrimReq = await h.send('ویدیوی منبع را بررسی کن و ابتدایش را کوتاه کن');
    expect(createObservationBridge).toHaveBeenCalledTimes(2);
    expect(faObsTrimReq.allowedToolNames).toContain('media_observe');
    expect(faObsTrimReq.allowedOperationKinds).toEqual(['timeline.trimClip']);
    expect(faObsTrimReq.activeSkillBody).toBeUndefined();
    const rejectFaBtn = [...h.container().querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Reject',
    );
    await act(async () => {
      rejectFaBtn?.click();
      await new Promise((r) => window.setTimeout(r, 40));
    });

    // 3. Ordinary trims, negated observation + trims, inspect-only, and advisory prompts NEVER create observationBridge.
    const callsBeforeNegative = createObservationBridge.mock.calls.length;
    for (const lightweightTrim of [
      'Trim this video clip by two seconds.',
      'Trim the source video by 2 seconds.',
      'این کلیپ ویدیویی را دو ثانیه کوتاه کن',
      "Don't inspect the source video, just trim its opening.",
      'Trim its opening without inspecting the source video.',
      'ویدیوی منبع را بررسی نکن، فقط ابتدایش را کوتاه کن',
    ]) {
      const req = await h.send(lightweightTrim);
      expect(req.allowedOperationKinds, lightweightTrim).toEqual(['timeline.trimClip']);
      expect(req.allowedToolNames, lightweightTrim).not.toContain('media_observe');
    }

    for (const readOnlyPrompt of [
      'Inspect the source video.',
      'Inspect the source video, do not trim it.',
      'Should I inspect the source video and trim its opening?',
      'Explain how to inspect the source video and trim its opening.',
      'آیا باید ویدیوی منبع را بررسی کنم و ابتدایش را کوتاه کنم؟',
    ]) {
      const req = await h.send(readOnlyPrompt);
      expect(req.allowedOperationKinds, readOnlyPrompt).toEqual([]);
      expect(req.allowedToolNames, readOnlyPrompt).not.toContain('validate_proposal');
      expect(req.allowedToolNames, readOnlyPrompt).not.toContain('media_observe');
    }
    expect(createObservationBridge).toHaveBeenCalledTimes(callsBeforeNegative);

    // 4. 8K context budget remains strictly within 8,192 tokens for the observation+trim payload.
    const budget8k = computeSmallModelContextBudget({
      contextWindowTokens: 8_192,
      systemInstructionBytes: 1_800,
      toolSchemaBytes: 4_500,
      skillDirectoryBytes: obsTrimReq.compactSkillDirectory?.length ?? 0,
      skillBodyBytes: obsTrimReq.activeSkillBody?.length ?? 0,
      userPromptBytes: obsTrimReq.prompt.length,
      historyBytes: 1_200,
      mediaEvidenceBytes: 1_500,
    });
    expect(budget8k.fits).toBe(true);
  });

  it('enforces one host+model routing decision for typographic contractions, clause-scoped mixed edits, Persian edge cases, host staging rejection, zero unauthorized image transfer, and 4K/8K budgets', async () => {
    const createObservationBridge = vi.fn();
    const registerLeaseSpy = vi.fn();
    const sendApprovedImageSpy = vi.fn();
    const hostStageResults: Record<string, { ok: boolean; error?: unknown }> = {};

    const makeStubObservationFactory = (): JoyAgentObservationAdapterFactory => ({
      create: ((params: unknown) => {
        createObservationBridge(params);
        return {
          tools: { isAuthorityCurrent: () => true },
        } as unknown as JoyAgentObservationHostBridge;
      }) as JoyAgentObservationAdapterFactory['create'],
    });

    for (const modelId of ['local-4k-fixture', 'local-8k-fixture'] as const) {
      createObservationBridge.mockClear();
      registerLeaseSpy.mockClear();
      sendApprovedImageSpy.mockClear();

      const h = createMountedHarness('tool-loop', {
        modelId,
        imageCapabilitySupported: true,
        observationAdapterFactory: makeStubObservationFactory(),
        registerObservationReviewLease: async (input) => {
          registerLeaseSpy(input);
          return { leaseId: 'lease-neg', expiresAtMs: input.expiresAtMs, maxBytes: 1_048_576 };
        },
        sendApprovedImageObservation: async (input) => {
          sendApprovedImageSpy(input);
          return {
            ok: true,
            requestBytes: 1_024,
            analysis: { text: 'unexpected', submittedEvidenceIds: ['ev-1'] },
          };
        },
        onRun: async (request, { sendHostRpc, emitEvent }) => {
          emitEvent({ seq: 1, phase: 'inspecting' });
          const ctx = await sendHostRpc('read_project_context', { domain: 'overview' });
          expect(ctx.ok).toBe(true);

          // Probe host staging enforcement directly against disallowed/negated operations.
          if (request.prompt === 'Don\u2019t resize the title.') {
            hostStageResults[`${modelId}:row22`] = await sendHostRpc('validate_proposal', {
              summary: 'Disallowed scale attempt on negated prompt',
              operations: [
                {
                  id: 'disallowed-scale-1',
                  dependsOn: [],
                  kind: 'motion.setKeyframe',
                  binding: {
                    ownerKind: 'visual-object',
                    ownerId: 'intro-title',
                    propertyId: 'scaleX',
                    timeDomain: 'composition',
                  },
                  key: { kind: 'scalar', timeUs: 0, value: 0.8, interpolation: 'linear' },
                },
              ],
            });
          } else if (
            request.prompt === 'Without resizing the title, change the text to HELLO.' ||
            request.prompt === 'Do not make the title smaller, just change its text.'
          ) {
            hostStageResults[`${modelId}:${request.prompt}`] = await sendHostRpc(
              'validate_proposal',
              {
                summary: 'Disallowed resize on text-only mixed prompt',
                operations: [
                  {
                    id: 'disallowed-mixed-scale',
                    dependsOn: [],
                    kind: 'motion.setKeyframe',
                    binding: {
                      ownerKind: 'visual-object',
                      ownerId: 'intro-title',
                      propertyId: 'scaleX',
                      timeDomain: 'composition',
                    },
                    key: { kind: 'scalar', timeUs: 0, value: 0.8, interpolation: 'linear' },
                  },
                ],
              },
            );
          } else if (request.prompt === 'Make that title larger, but do not change the font.') {
            hostStageResults[`${modelId}:row31-font`] = await sendHostRpc('validate_proposal', {
              summary: 'Disallowed template/font change on resize-only mixed prompt',
              operations: [
                {
                  id: 'disallowed-font-change',
                  dependsOn: [],
                  kind: 'text.setTemplate',
                  objectId: 'intro-title',
                  templateId: TEXT_TEMPLATES[0]!.id,
                },
              ],
            });
          } else if (request.prompt === 'Make the text bigger without changing the words.') {
            hostStageResults[`${modelId}:row59-rewrite`] = await sendHostRpc('validate_proposal', {
              summary: 'Disallowed rewrite on no-content-change resize prompt',
              operations: [
                {
                  id: 'disallowed-word-rewrite',
                  dependsOn: [],
                  kind: 'text.setContent',
                  objectId: 'intro-title',
                  content: 'REWRITTEN BY FIXTURE',
                },
              ],
            });
            hostStageResults[`${modelId}:row59-scale`] = await sendHostRpc('validate_proposal', {
              summary: 'Lawful scale edit on no-content-change resize prompt',
              operations: [
                {
                  id: 'lawful-text-scale',
                  dependsOn: [],
                  kind: 'motion.setKeyframe',
                  binding: {
                    ownerKind: 'visual-object',
                    ownerId: 'intro-title',
                    propertyId: 'scaleX',
                    timeDomain: 'composition',
                  },
                  key: { kind: 'scalar', timeUs: 0, value: 1.2, interpolation: 'linear' },
                },
              ],
            });
          } else if (
            request.prompt === 'Don\u2019t change the font or text, just make the title smaller.'
          ) {
            hostStageResults[`${modelId}:conjoined-rewrite`] = await sendHostRpc(
              'validate_proposal',
              {
                summary: 'Disallowed rewrite on conjoined exclusion prompt',
                operations: [
                  {
                    id: 'disallowed-conjoined-rewrite',
                    dependsOn: [],
                    kind: 'text.setContent',
                    objectId: 'intro-title',
                    content: 'REWRITTEN',
                  },
                ],
              },
            );
            hostStageResults[`${modelId}:conjoined-font`] = await sendHostRpc('validate_proposal', {
              summary: 'Disallowed font change on conjoined exclusion prompt',
              operations: [
                {
                  id: 'disallowed-conjoined-font',
                  dependsOn: [],
                  kind: 'text.setTemplate',
                  objectId: 'intro-title',
                  templateId: TEXT_TEMPLATES[0]!.id,
                },
              ],
            });
          }

          emitEvent({ seq: 2, phase: 'completed', result: { text: 'OK' } });
        },
      });
      await h.configure();

      // Row 22: U+2019 curly apostrophe negated resize -> read-only, no validate_proposal, host rejects staging
      const row22 = await h.send('Don\u2019t resize the title.');
      expect(row22.allowedOperationKinds, modelId).toEqual([]);
      expect(row22.allowedToolNames, modelId).not.toContain('validate_proposal');
      expect(row22.allowedToolNames, modelId).not.toContain('media_observe');
      expect(hostStageResults[`${modelId}:row22`]?.ok, modelId).toBe(false);
      expect(h.previewStore.getBundle(), modelId).toBeUndefined();

      // Row 23: U+2019 curly apostrophe negated observation + trim -> trim only, zero observation bridge/transfer
      const row23 = await h.send('Don\u2019t inspect the source video. Trim two seconds.');
      expect(row23.allowedOperationKinds, modelId).toEqual(['timeline.trimClip']);
      expect(row23.allowedToolNames, modelId).toContain('validate_proposal');
      expect(row23.allowedToolNames, modelId).not.toContain('media_observe');
      expect(row23.allowedToolNames, modelId).not.toContain('evidence_coverage');
      expect(createObservationBridge, modelId).toHaveBeenCalledTimes(0);
      expect(registerLeaseSpy, modelId).toHaveBeenCalledTimes(0);
      expect(sendApprovedImageSpy, modelId).toHaveBeenCalledTimes(0);
      expect(
        h.container().querySelector('[aria-label="Optional image evidence review"]'),
        modelId,
      ).toBeNull();

      // Rows 25 & 26: Mixed text edit without resize -> text.* allowed, motion.setKeyframe blocked by model & host
      for (const mixedTextPrompt of [
        'Without resizing the title, change the text to HELLO.',
        'Do not make the title smaller, just change its text.',
      ]) {
        const req = await h.send(mixedTextPrompt);
        expect(req.allowedOperationKinds, `${modelId}:${mixedTextPrompt}`).toContain(
          'text.setContent',
        );
        expect(req.allowedOperationKinds, `${modelId}:${mixedTextPrompt}`).not.toContain(
          'motion.setKeyframe',
        );
        expect(req.allowedToolNames, `${modelId}:${mixedTextPrompt}`).toContain(
          'validate_proposal',
        );
        expect(hostStageResults[`${modelId}:${mixedTextPrompt}`]?.ok, mixedTextPrompt).toBe(false);
      }

      // Row 31: Mixed resize without font change -> motion.setKeyframe allowed, text.setTemplate rejected by model & host
      const row31 = await h.send('Make that title larger, but do not change the font.');
      expect(row31.allowedOperationKinds, modelId).toContain('motion.setKeyframe');
      expect(row31.allowedOperationKinds, modelId).not.toContain('text.setTemplate');
      expect(row31.allowedOperationKinds, modelId).not.toContain('caption.setTemplate');
      expect(row31.allowedToolNames, modelId).toContain('validate_proposal');
      expect(hostStageResults[`${modelId}:row31-font`]?.ok, modelId).toBe(false);

      // Row 59: "Make the text bigger without changing the words." -> rejects text.setContent rewrite, allows motion.setKeyframe scale
      const row59 = await h.send('Make the text bigger without changing the words.');
      expect(row59.allowedOperationKinds, modelId).toContain('motion.setKeyframe');
      expect(row59.allowedOperationKinds, modelId).not.toContain('text.setContent');
      expect(row59.allowedOperationKinds, modelId).not.toContain('caption.setSegmentText');
      expect(row59.allowedToolNames, modelId).toContain('validate_proposal');
      expect(hostStageResults[`${modelId}:row59-rewrite`]?.ok, modelId).toBe(false);
      expect(hostStageResults[`${modelId}:row59-scale`]?.ok, modelId).toBe(true);

      // Conjoined exclusion: "Don’t change the font or text, just make the title smaller." -> rejects both font and content ops
      const conjoined = await h.send(
        'Don\u2019t change the font or text, just make the title smaller.',
      );
      expect(conjoined.allowedOperationKinds, modelId).toContain('motion.setKeyframe');
      expect(conjoined.allowedOperationKinds, modelId).not.toContain('text.setContent');
      expect(conjoined.allowedOperationKinds, modelId).not.toContain('text.setTemplate');
      expect(conjoined.allowedOperationKinds, modelId).not.toContain('caption.setTemplate');
      expect(hostStageResults[`${modelId}:conjoined-rewrite`]?.ok, modelId).toBe(false);
      expect(hostStageResults[`${modelId}:conjoined-font`]?.ok, modelId).toBe(false);

      // Persian reviewer edge cases stay strictly read-only with zero observation or staging tools
      for (const faReadOnly of [
        'عنوان را کوچک نکن',
        'تیتر را ریسایز نکن',
        'تغییر اندازه نده',
        'عنوان را تغییر اندازه نده',
        'آیا این عنوان دیرتر ظاهر می‌شود؟',
        'چرا این کلیپ زودتر تمام می‌شود؟',
        'بررسی کن آیا عنوان دیرتر می‌آید؟',
      ]) {
        const req = await h.send(faReadOnly);
        expect(req.allowedOperationKinds, `${modelId}:${faReadOnly}`).toEqual([]);
        expect(req.allowedToolNames, `${modelId}:${faReadOnly}`).not.toContain('validate_proposal');
        expect(req.allowedToolNames, `${modelId}:${faReadOnly}`).not.toContain('media_observe');
      }

      // Positive control: explicit Persian retime with negated translation remains editable
      const faRetime = await h.send('عنوان فارسی را ترجمه نکن. فقط دو ثانیه دیرتر بیاید.');
      expect(faRetime.allowedOperationKinds, modelId).toContain('timeline.moveClip');
      expect(faRetime.allowedOperationKinds, modelId).toContain('motion.setKeyframe');
      expect(faRetime.allowedToolNames, modelId).toContain('validate_proposal');

      // Positive control: explicit source observation + trim still creates observation bridge
      const posObs = await h.send('Inspect the source video and trim its opening.');
      expect(posObs.allowedOperationKinds, modelId).toEqual(['timeline.trimClip']);
      expect(posObs.allowedToolNames, modelId).toContain('media_observe');
      expect(createObservationBridge, modelId).toHaveBeenCalledTimes(1);

      // Verify 4K / 8K budget fit for the dispatched requests
      const windowTokens = modelId === 'local-4k-fixture' ? 4_096 : 8_192;
      const budget = computeSmallModelContextBudget({
        contextWindowTokens: windowTokens,
        systemInstructionBytes: 1_200,
        toolSchemaBytes: 2_600,
        skillDirectoryBytes: row31.compactSkillDirectory?.length ?? 0,
        skillBodyBytes: row31.activeSkillBody?.length ?? 0,
        userPromptBytes: row31.prompt.length,
        historyBytes: 400,
        mediaEvidenceBytes: 0,
      });
      expect(budget.budgetTier, modelId).toBe('compact');
      expect(budget.fits, modelId).toBe(true);

      act(() => root?.unmount());
      container?.remove();
      root = undefined;
      container = undefined;
    }
  });

  it('enforces action-scoped resize ops across host and model on 4K and 8K (plain, constrained EN/FA rows 59/72/73, caption-only, and positive combined requests)', async () => {
    const scaleOp = {
      id: 'lawful-scale-op',
      dependsOn: [],
      kind: 'motion.setKeyframe',
      binding: {
        ownerKind: 'visual-object',
        ownerId: 'intro-title',
        propertyId: 'scaleX',
        timeDomain: 'composition',
      },
      key: { kind: 'scalar', timeUs: 0, value: 1.2, interpolation: 'linear' },
    };
    const rewriteOp = {
      id: 'rewrite-text-op',
      dependsOn: [],
      kind: 'text.setContent',
      objectId: 'intro-title',
      content: 'LAUNCH',
    };
    const insertOp = {
      id: 'insert-title-op',
      dependsOn: [],
      kind: 'text.insertTemplate',
      templateId: TEXT_TEMPLATES[0]!.id,
      content: 'HELLO',
      startUs: 0,
      durationUs: 2_000_000,
      placementPreset: 'center',
    };
    const fontOp = {
      id: 'switch-font-op',
      dependsOn: [],
      kind: 'text.setTemplate',
      objectId: 'intro-title',
      templateId: TEXT_TEMPLATES[0]!.id,
    };

    const resizeOnlyPrompts = [
      'Make that title smaller.',
      'Make the text bigger.',
      'این تیتر را کوچک‌تر کن',
      'Make the text bigger, but keep the wording unchanged.',
      'Increase the font size and leave the text untouched.',
      'Increase its font size and leave the text untouched.',
      'Change the text to be bigger without changing the words.',
      'Make the text bigger without changing the words.',
      'اندازه متن را بزرگ‌تر کن ولی نوشته را دست نخورده بگذار',
      'اندازه این متن را تغییر بده ولی نوشته را عوض نکن',
      'اندازه‌ی این متن را تغییر بده و نوشته را عوض نکن',
    ] as const;

    const captionResizePrompts = [
      'Make the subtitle text bigger.',
      'Make the caption bigger, keep the wording unchanged.',
      "Increase the caption's font size, preserve the copy.",
    ] as const;

    for (const modelId of ['local-4k-fixture', 'local-8k-fixture'] as const) {
      const hostResults: Record<string, { ok: boolean; error?: unknown }> = {};
      const h = createMountedHarness('tool-loop', {
        modelId,
        onRun: async (request, { sendHostRpc, emitEvent }) => {
          emitEvent({ seq: 1, phase: 'inspecting' });
          const ctx = await sendHostRpc('read_project_context', { domain: 'overview' });
          expect(ctx.ok).toBe(true);

          if ((resizeOnlyPrompts as readonly string[]).includes(request.prompt)) {
            hostResults[`${request.prompt}:rewrite`] = await sendHostRpc('validate_proposal', {
              summary: 'Disallowed text.setContent on size-only prompt',
              operations: [rewriteOp],
            });
            hostResults[`${request.prompt}:scale`] = await sendHostRpc('validate_proposal', {
              summary: 'Lawful motion.setKeyframe on size-only prompt',
              operations: [scaleOp],
            });
          } else if (
            request.prompt === 'Make that title bigger and change the text to LAUNCH.' ||
            request.prompt === "Replace the title with 'Summer' and make it bigger." ||
            request.prompt === 'این تیتر را بزرگ‌تر کن و متنش را به سلام عوض کن'
          ) {
            hostResults[`${request.prompt}:combined`] = await sendHostRpc('validate_proposal', {
              summary: 'Lawful combined scale + text content edit',
              operations: [scaleOp, rewriteOp],
            });
          } else if (request.prompt === 'Replace the title with a bold font and make it bigger.') {
            hostResults[`${request.prompt}:rewrite`] = await sendHostRpc('validate_proposal', {
              summary: 'Disallowed text.setContent on font-replace + resize prompt',
              operations: [rewriteOp],
            });
            hostResults[`${request.prompt}:combined`] = await sendHostRpc('validate_proposal', {
              summary: 'Lawful combined scale + template edit',
              operations: [scaleOp, fontOp],
            });
          } else if (request.prompt === 'Add a bigger title saying HELLO.') {
            hostResults[`${request.prompt}:combined`] = await sendHostRpc('validate_proposal', {
              summary: 'Lawful combined insert + scale edit',
              operations: [insertOp, scaleOp],
            });
          } else if (request.prompt === 'Make the title smaller and switch the font to bold.') {
            hostResults[`${request.prompt}:combined`] = await sendHostRpc('validate_proposal', {
              summary: 'Lawful combined scale + template edit',
              operations: [scaleOp, fontOp],
            });
          }

          emitEvent({ seq: 2, phase: 'completed', result: { text: 'OK' } });
        },
      });
      await h.configure();

      // 1. Plain & constrained EN/FA resizes -> motion.setKeyframe ONLY; host rejects text.setContent, accepts motion.setKeyframe
      for (const prompt of resizeOnlyPrompts) {
        const req = await h.send(prompt);
        expect(req.allowedOperationKinds, `${modelId}:${prompt}`).toEqual(['motion.setKeyframe']);
        expect(req.allowedToolNames, `${modelId}:${prompt}`).toContain('validate_proposal');
        expect(hostResults[`${prompt}:rewrite`]?.ok, `${modelId}:${prompt}:rewrite`).toBe(false);
        expect(hostResults[`${prompt}:scale`]?.ok, `${modelId}:${prompt}:scale`).toBe(true);
      }

      // 2. Caption-only size edits -> caption.setTemplate ONLY (no caption.setSegmentText)
      for (const prompt of captionResizePrompts) {
        const req = await h.send(prompt);
        expect(req.allowedOperationKinds, `${modelId}:${prompt}`).toEqual(['caption.setTemplate']);
        expect(req.allowedToolNames, `${modelId}:${prompt}`).toContain('validate_proposal');
      }

      // 3. Positive combined requests allow BOTH motion.setKeyframe AND the requested positive action
      const combinedRewriteEn = await h.send(
        'Make that title bigger and change the text to LAUNCH.',
      );
      expect(combinedRewriteEn.allowedOperationKinds, modelId).toEqual([
        'motion.setKeyframe',
        'text.setContent',
      ]);
      expect(
        hostResults['Make that title bigger and change the text to LAUNCH.:combined']?.ok,
        modelId,
      ).toBe(true);

      const combinedInsertEn = await h.send('Add a bigger title saying HELLO.');
      expect(combinedInsertEn.allowedOperationKinds, modelId).toEqual([
        'motion.setKeyframe',
        'text.insertTemplate',
      ]);
      expect(hostResults['Add a bigger title saying HELLO.:combined']?.ok, modelId).toBe(true);

      const combinedFontEn = await h.send('Make the title smaller and switch the font to bold.');
      expect(combinedFontEn.allowedOperationKinds, modelId).toEqual([
        'motion.setKeyframe',
        'text.setTemplate',
      ]);
      expect(
        hostResults['Make the title smaller and switch the font to bold.:combined']?.ok,
        modelId,
      ).toBe(true);

      const combinedRewriteFa = await h.send('این تیتر را بزرگ‌تر کن و متنش را به سلام عوض کن');
      expect(combinedRewriteFa.allowedOperationKinds, modelId).toEqual([
        'motion.setKeyframe',
        'text.setContent',
      ]);
      expect(
        hostResults['این تیتر را بزرگ‌تر کن و متنش را به سلام عوض کن:combined']?.ok,
        modelId,
      ).toBe(true);

      // Row 76 paired positive/negative controls: quoted literal replacement allows text.setContent,
      // while replacing with a font/template/style allows text.setTemplate and rejects text.setContent.
      const row76 = await h.send("Replace the title with 'Summer' and make it bigger.");
      expect(row76.allowedOperationKinds, modelId).toEqual([
        'motion.setKeyframe',
        'text.setContent',
      ]);
      expect(
        hostResults["Replace the title with 'Summer' and make it bigger.:combined"]?.ok,
        modelId,
      ).toBe(true);

      const replaceWithFont = await h.send(
        'Replace the title with a bold font and make it bigger.',
      );
      expect(replaceWithFont.allowedOperationKinds, modelId).toEqual([
        'motion.setKeyframe',
        'text.setTemplate',
      ]);
      expect(
        hostResults['Replace the title with a bold font and make it bigger.:rewrite']?.ok,
        modelId,
      ).toBe(false);
      expect(
        hostResults['Replace the title with a bold font and make it bigger.:combined']?.ok,
        modelId,
      ).toBe(true);

      act(() => root?.unmount());
      container?.remove();
      root = undefined;
      container = undefined;
    }
  });
});
