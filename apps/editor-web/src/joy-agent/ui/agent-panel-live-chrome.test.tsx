// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildEditorContext } from '@joy-media/agent-tools';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { AgentPanel } from '../../AgentPanel.js';
import { AgentPresenceOverlay } from '../../AgentPresenceOverlay.js';
import { createAgentPresenceStore } from '../../agent-presence.js';
import { CLEAN_PROFILE_AGENT_POLICY, DEFAULT_AGENT_POLICY } from '../../agent-policy-settings.js';
import { EditorSession } from '../../editor-session.js';
import { INITIAL_EDITOR_PROJECT } from '../../editor-project.js';
import { DUAL_LENS_FLAG_KEY } from '@joy-media/project-schema';
import type { JoyAgentEngineClient, JoyAgentRunHost } from '../engine-client.js';
import type { HostRpcHandlerContext, HostRpcMethod } from '../host-rpc.js';
import type { ByokSessionStatus } from '../protocol.js';
import { JoyComposerDraftStore } from './composer-draft-store.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = vi.fn();

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

describe('AgentPanel live JoyCodeHeader (6D-01) and JoyComposer (6C-01) wiring', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it('mounts 34px JoyCodeHeader + compact JoyComposer live with hidden popovers at rest and preserves exact QA/Settings selectors', async () => {
    const project = buildReferenceSpikeProject();
    const session = new EditorSession(memoryStorage(), project, INITIAL_EDITOR_PROJECT);
    const onOpenSettings = vi.fn();
    const status: ByokSessionStatus = {
      provider: 'openai-compatible',
      providerId: 'deepseek',
      modelId: 'deepseek-reasoner',
      reasoningEffort: 'high',
      capability: 'tool-loop',
    };
    const client = {
      getStatus: () => status,
      getMediaCapabilities: () => undefined,
      cancel: vi.fn(async () => undefined),
    } as unknown as JoyAgentEngineClient;

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <AgentPanel
          project={project}
          selectedClipIds={[]}
          playheadUs={0}
          agentContext={buildEditorContext(project)}
          onUndo={() => undefined}
          session={session}
          settings={DEFAULT_AGENT_POLICY}
          storage={memoryStorage() as never}
          joyAgentEngineClient={client}
          onOpenSettings={onOpenSettings}
        />,
      );
    });

    // 1. Live JoyCodeHeader (6D-01): 34px single row, clean title (not legacy "Session <hash>"), 4 SVG triggers.
    const header = container.querySelector<HTMLElement>('[data-testid="joy-code-header"]');
    expect(header).not.toBeNull();
    expect(header?.getAttribute('data-header-height-px')).toBe('34');
    const titleBtn = header?.querySelector<HTMLButtonElement>('.joy-code-header-title-btn');
    expect(titleBtn?.textContent).toBe('New conversation');
    expect(header?.querySelector('[data-header-action="new-conversation"]')).not.toBeNull();
    expect(header?.querySelector('[data-header-action="history"]')).not.toBeNull();
    expect(header?.querySelector('[data-header-action="studio-tools"]')).not.toBeNull();

    const settingsBtn = header?.querySelector<HTMLButtonElement>(
      'button.joy-code-settings-trigger-btn[aria-label="Joy Code Settings"]',
    );
    expect(settingsBtn).not.toBeNull();
    await act(async () => settingsBtn?.click());
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    // 2. Legacy multi-row clutter is hidden at rest behind History & Studio Tools popovers.
    const historyPopover = container.querySelector<HTMLElement>('[data-header-popover="history"]');
    const studioPopover = container.querySelector<HTMLElement>(
      '[data-header-popover="studio-tools"]',
    );
    expect(historyPopover?.hidden).toBe(true);
    expect(studioPopover?.hidden).toBe(true);

    // Clicking History toggles history popover on; clicking Studio Tools switches to studio tools popover.
    await act(async () =>
      header?.querySelector<HTMLButtonElement>('[data-header-action="history"]')?.click(),
    );
    expect(historyPopover?.hidden).toBe(false);
    expect(studioPopover?.hidden).toBe(true);

    await act(async () =>
      header?.querySelector<HTMLButtonElement>('[data-header-action="studio-tools"]')?.click(),
    );
    expect(historyPopover?.hidden).toBe(true);
    expect(studioPopover?.hidden).toBe(false);

    // 3. Live JoyComposer (6C-01): compact 36px black composer preserving Message Joy Code & Send message selectors.
    const composerShell = container.querySelector<HTMLElement>(
      '[data-testid="joy-composer-shell"]',
    );
    expect(composerShell).not.toBeNull();
    const textarea = composerShell?.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Message Joy Code"]',
    );
    expect(textarea).not.toBeNull();
    expect(textarea?.style.height).toBe('36px');

    const sendBtn = composerShell?.querySelector<HTMLButtonElement>(
      '.joy-code-input button.joy-code-send[aria-label="Send message"]',
    );
    expect(sendBtn).not.toBeNull();
    expect(sendBtn?.disabled).toBe(true);

    // Footer model trigger displays active provider/model/effort, opens Quick Picker, and routes Manage providers -> Settings.
    const modelTrigger = composerShell?.querySelector<HTMLButtonElement>(
      '.joy-composer-model-trigger',
    );
    expect(modelTrigger?.textContent).toContain('deepseek-reasoner');
    expect(modelTrigger?.textContent).toContain('High');
    expect(modelTrigger?.getAttribute('data-composer-provider-id')).toBe('deepseek');
    await act(async () => modelTrigger?.click());
    const manageBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="joy-model-quick-picker"] [data-picker-action="manage-providers"]',
    );
    expect(manageBtn).not.toBeNull();
    await act(async () => manageBtn?.click());
    expect(onOpenSettings).toHaveBeenCalledTimes(2);
  });

  it('accepts internal audio drops from Media into Joy Code attachment intake (6C-04)', async () => {
    const project = buildReferenceSpikeProject();
    const session = new EditorSession(memoryStorage(), project, INITIAL_EDITOR_PROJECT);
    const onAttachAsset = vi.fn();

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <AgentPanel
          project={project}
          selectedClipIds={[]}
          playheadUs={0}
          agentContext={buildEditorContext(project)}
          onUndo={() => undefined}
          session={session}
          settings={DEFAULT_AGENT_POLICY}
          storage={memoryStorage() as never}
          onAttachAsset={onAttachAsset}
        />,
      );
    });

    const dropTarget = container.querySelector<HTMLElement>('.joy-code-drop-target');
    expect(dropTarget).not.toBeNull();
    const dropEvent = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvent, 'dataTransfer', {
      value: {
        files: [],
        types: ['application/x-joy-media-asset'],
        getData: (type: string) =>
          type === 'application/x-joy-media-asset'
            ? JSON.stringify({
                assetId: 'audio-track-1',
                kind: 'audio',
                displayName: 'winter.mp3',
              })
            : '',
      },
    });
    await act(async () => {
      dropTarget?.dispatchEvent(dropEvent);
    });
    expect(onAttachAsset).toHaveBeenCalledWith(
      {
        assetId: 'audio-track-1',
        kind: 'audio',
        displayName: 'winter.mp3',
      },
      expect.objectContaining({ projectId: project.id }),
    );
  });

  it('enables live receipt Undo on a freshly committed edit, restores beforeRevision to Reverted, and disables Undo when superseded (6B.2-03)', async () => {
    const sessionStorage = memoryStorage();
    sessionStorage.setItem(DUAL_LENS_FLAG_KEY, 'on');
    const project = buildReferenceSpikeProject();
    const session = new EditorSession(sessionStorage, project, INITIAL_EDITOR_PROJECT);
    const beforeRev = session.projectRevisionId;

    const stageProposalRun = (titleContent: string) =>
      vi.fn((request: { runId: string }, host?: JoyAgentRunHost) => {
        const iterator = (async function* () {
          await Promise.resolve();
          const validate = host?.methods.validate_proposal as
            HostRpcMethod<Record<string, unknown>, Record<string, unknown>> | undefined;
          if (validate === undefined) throw new Error('validate_proposal missing');
          const rpcContext: HostRpcHandlerContext = {
            run: { runId: request.runId, epoch: 1 },
            requestId: `proposal-${titleContent}`,
            signal: new AbortController().signal,
            deadlineAt: Number.MAX_SAFE_INTEGER,
          };
          const parsedProposal = validate.parseArgs({
            summary: `Insert ${titleContent}`,
            operations: [
              {
                id: `op-${titleContent.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
                dependsOn: [],
                kind: 'text.insertTemplate',
                templateId: 'clean-title',
                content: titleContent,
                startUs: 0,
                durationUs: 1_000_000,
                placementPreset: 'center',
              },
            ],
          });
          const prepared = await validate.execute(parsedProposal, rpcContext);
          yield {
            protocolVersion: 1,
            runId: request.runId,
            runEpoch: 1,
            seq: 1,
            at: '2026-12-17T00:00:00.000Z',
            phase: 'previewing',
            proposal: prepared,
          } as never;
          yield {
            protocolVersion: 1,
            runId: request.runId,
            runEpoch: 1,
            seq: 2,
            at: '2026-12-17T00:00:01.000Z',
            phase: 'awaiting-approval',
          } as never;
        })();
        return Object.assign(iterator, { run: { runId: request.runId, epoch: 1 } });
      });

    let runIdx = 0;
    const runs = [stageProposalRun('Edit A'), stageProposalRun('Edit B')];
    const client = {
      getStatus: () => ({
        provider: 'openai-compatible',
        providerId: 'deepseek',
        modelId: 'deepseek-reasoner',
        capability: 'tool-loop',
      }),
      getMediaCapabilities: () => undefined,
      startRun: (req: { runId: string }, host?: JoyAgentRunHost) => runs[runIdx++]!(req, host),
      cancel: vi.fn(async () => undefined),
    } as unknown as JoyAgentEngineClient;

    const panelStorage = memoryStorage();
    const renderPanel = () => (
      <AgentPanel
        project={project}
        selectedClipIds={[]}
        playheadUs={0}
        agentContext={buildEditorContext(project)}
        onUndo={() => {
          session.undo();
        }}
        session={session}
        settings={{ ...CLEAN_PROFILE_AGENT_POLICY, privacyMode: 'ask-before-remote' }}
        storage={panelStorage as never}
        joyAgentEngineClient={client}
        creativeBriefOptedIn
        creativeBriefRunner={() => new Promise(() => undefined)}
      />
    );

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(renderPanel()));

    const sendPrompt = async (prompt: string) => {
      const ta = container!.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Message Joy Code"]',
      )!;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      await act(async () => {
        setter.call(ta, prompt);
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const send = container!.querySelector<HTMLButtonElement>(
        '.joy-code-footer .joy-code-input button.joy-code-send',
      )!;
      await act(async () => {
        send.click();
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
    };

    // 1. Commit Edit A -> live receipt card Undo button MUST be enabled!
    await sendPrompt('Add title Edit A');
    await vi.waitFor(() => {
      const cards = container!.querySelectorAll('[aria-label="Committed Joy Code edit"]');
      expect(cards.length).toBe(1);
    });
    const revAfterA = session.projectRevisionId;
    const seqAfterA = session.historyCursorSequence;
    expect(revAfterA).not.toBe(beforeRev);
    expect(seqAfterA).toBe(1);
    await act(async () => root?.render(renderPanel()));

    const undoBtnA = container.querySelector<HTMLButtonElement>(
      '[aria-label="Committed Joy Code edit"] button',
    );
    expect(undoBtnA).not.toBeNull();
    expect(undoBtnA?.disabled).toBe(false);

    // 2. Commit Edit B superseding Edit A -> Edit A's Undo button becomes disabled, Edit B's is enabled!
    await sendPrompt('Add title Edit B');
    await vi.waitFor(() => {
      const cards = container!.querySelectorAll('[aria-label="Committed Joy Code edit"]');
      expect(cards.length).toBe(2);
    });
    await act(async () => root?.render(renderPanel()));

    const cards = Array.from(container.querySelectorAll('[aria-label="Committed Joy Code edit"]'));
    const cardAUndo = cards[0]?.querySelector<HTMLButtonElement>('button');
    const cardBUndo = cards[1]?.querySelector<HTMLButtonElement>('button');
    // Card A is superseded -> Undo unavailable/disabled!
    expect(cardAUndo == null || cardAUndo.disabled).toBe(true);
    // Card B is the actual top history entry -> Undo is enabled!
    expect(cardBUndo).not.toBeNull();
    expect(cardBUndo?.disabled).toBe(false);

    // 3. Click Card B's Undo -> pops Edit B back to Edit A's history cursor & document state and displays Reverted / Edit undone!
    await act(async () => {
      cardBUndo?.click();
    });
    expect(session.historyCursorSequence).toBe(seqAfterA);
    expect(JSON.stringify(session.visualProject)).toContain('Edit A');
    expect(JSON.stringify(session.visualProject)).not.toContain('Edit B');
    expect(cards[1]?.textContent).toContain('Reverted');
    // Repeated click impossible once reverted.
    expect(cards[1]?.querySelector('button')).toBeNull();
  });

  it('wires 6C-02 shared draft store, 6D-02 searchable History popover, and 6D-04 inline live public turn without sticky footer or speaker headers', async () => {
    const project = buildReferenceSpikeProject();
    const session = new EditorSession(memoryStorage(), project, INITIAL_EDITOR_PROJECT);
    const sharedStore = new JoyComposerDraftStore();
    const panelStorage = memoryStorage();
    const parentSpaceSpy = vi.fn();

    let resolveStream!: () => void;
    const holdStream = new Promise<void>((resolve) => {
      resolveStream = resolve;
    });
    const client = {
      getStatus: () => ({
        provider: 'openai-compatible',
        providerId: 'deepseek',
        modelId: 'deepseek-reasoner',
        capability: 'tool-loop',
      }),
      getMediaCapabilities: () => undefined,
      startRun: vi.fn((request: { runId: string }) => {
        const iterator = (async function* () {
          yield {
            protocolVersion: 1,
            runId: request.runId,
            runEpoch: 1,
            seq: 1,
            at: '2026-12-17T09:00:00.000Z',
            phase: 'planning',
          } as never;
          await holdStream;
          yield {
            protocolVersion: 1,
            runId: request.runId,
            runEpoch: 1,
            seq: 2,
            at: '2026-12-17T09:00:02.000Z',
            phase: 'completed',
            result: { kind: 'answer', text: 'انجام شد — clip-intro.mp4 updated.' },
          } as never;
        })();
        return Object.assign(iterator, { run: { runId: request.runId, epoch: 1 } });
      }),
      cancel: vi.fn(async () => undefined),
    } as unknown as JoyAgentEngineClient;

    const renderPanel = () => (
      <div onKeyDown={(e) => e.key === ' ' && parentSpaceSpy()}>
        <AgentPanel
          project={project}
          selectedClipIds={[]}
          playheadUs={0}
          agentContext={buildEditorContext(project)}
          onUndo={() => undefined}
          session={session}
          settings={DEFAULT_AGENT_POLICY}
          storage={panelStorage as never}
          joyAgentEngineClient={client}
          composerDraftStore={sharedStore}
        />
      </div>
    );

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(renderPanel()));

    // 1. 6C-02: Mixed Persian/English draft + caret + Space isolation + remount preservation.
    const ta = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Message Joy Code"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(ta, 'سلام clip-intro.mp4');
      ta.setSelectionRange(4, 4);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.dispatchEvent(new Event('select', { bubbles: true }));
    });
    await act(async () => {
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    });
    expect(parentSpaceSpy).not.toHaveBeenCalled();

    // Unmount and remount AgentPanel with sharedStore -> exact draft & caret preserved!
    await act(async () => root?.unmount());
    root = createRoot(container);
    await act(async () => root?.render(renderPanel()));
    const remountedTa = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Message Joy Code"]',
    )!;
    expect(remountedTa.value).toBe('سلام clip-intro.mp4');
    expect(remountedTa.selectionStart).toBe(4);

    // 2. 6D-02: History button opens searchable JoyCodeHistoryPopover with sanitized diagnostics.
    const historyBtn = container.querySelector<HTMLButtonElement>(
      '[data-header-action="history"]',
    )!;
    await act(async () => historyBtn.click());
    const popover = container.querySelector<HTMLElement>('[data-testid="joy-history-popover"]');
    expect(popover).not.toBeNull();
    expect(popover?.querySelector('input[aria-label="Search conversations"]')).not.toBeNull();
    const diagBtn = popover?.querySelector<HTMLButtonElement>(
      'button[aria-label^="Diagnostics for"]',
    );
    expect(diagBtn).not.toBeNull();
    await act(async () => diagBtn?.click());
    const diagBox = popover?.querySelector<HTMLElement>('[data-testid="joy-history-diagnostics"]');
    expect(diagBox?.getAttribute('data-private-state')).toBe('false');
    expect(diagBox?.textContent).toContain('Public state only');
    await act(async () => historyBtn.click());

    // 3. 6D-04: Start a live run -> inline left-aligned live turn inside .joy-code-messages,
    // ZERO sticky .joy-code-activity-status in .joy-code-footer, and ZERO repeated speaker headers!
    const sendBtn = container.querySelector<HTMLButtonElement>(
      '.joy-code-footer .joy-code-input button.joy-code-send',
    )!;
    await act(async () => {
      sendBtn.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(
        container!.querySelector('.joy-code-messages [data-joy-live-turn="true"]'),
      ).not.toBeNull();
    });
    expect(container.querySelector('.joy-code-footer .joy-code-activity-status')).toBeNull();
    // Repeated "You" / "Joy Code" <strong> speaker headers are removed from message bubbles.
    const messageStrongs = Array.from(
      container.querySelectorAll('.joy-code-message > div > strong'),
    ).map((el) => el.textContent);
    expect(messageStrongs).not.toContain('You');
    expect(messageStrongs).not.toContain('Joy Code');

    // Finish stream cleanly.
    await act(async () => {
      resolveStream();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(container!.textContent).toContain('clip-intro.mp4 updated.');
    });

    // 4. Cross-project switch regression (#140): switching project.id on a shared
    // JoyComposerDraftStore MUST NEVER leak proj-A's unsent draft into proj-B!
    const taBeforeSwitch = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Message Joy Code"]',
    )!;
    await act(async () => {
      setter.call(taBeforeSwitch, 'Project A private draft');
      taBeforeSwitch.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(taBeforeSwitch.value).toBe('Project A private draft');

    const projectB = { ...buildReferenceSpikeProject(), id: 'proj-b-isolated' };
    const sessionB = new EditorSession(memoryStorage(), projectB, INITIAL_EDITOR_PROJECT);
    await act(async () => {
      root?.render(
        <AgentPanel
          project={projectB}
          selectedClipIds={[]}
          playheadUs={0}
          agentContext={buildEditorContext(projectB)}
          onUndo={() => undefined}
          session={sessionB}
          settings={DEFAULT_AGENT_POLICY}
          storage={panelStorage as never}
          joyAgentEngineClient={client}
          composerDraftStore={sharedStore}
        />,
      );
    });
    const taAfterSwitch = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Message Joy Code"]',
    )!;
    expect(taAfterSwitch.value).toBe('');
    // Verify no proj-b-isolated scope in sharedStore received proj-A's draft!
    const leakedSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Project session"]',
    );
    const projBSessionId = leakedSelect?.value ?? '';
    expect(sharedStore.getDraft(`proj-b-isolated::${projBSessionId}`).text).toBe('');
  });

  it('wires 6C-03 live JoyModelQuickPicker and CI-1..4 live contextual pause -> floating composer -> Escape -> reopen -> Send-and-Resume', async () => {
    const project = buildReferenceSpikeProject();
    const session = new EditorSession(memoryStorage(), project, INITIAL_EDITOR_PROJECT);
    const sharedStore = new JoyComposerDraftStore();
    const panelStorage = memoryStorage();
    const onOpenSettings = vi.fn();

    let releaseFirstStream!: () => void;
    let runCount = 0;
    const client = {
      getStatus: () => ({
        provider: 'openai-compatible',
        providerId: 'deepseek',
        modelId: 'deepseek-reasoner',
        reasoningEffort: 'medium' as const,
        capability: 'tool-loop',
      }),
      getMediaCapabilities: () => undefined,
      startRun: vi.fn((request: { runId: string }) => {
        runCount += 1;
        const currentRun = runCount;
        const iterator = (async function* () {
          yield {
            protocolVersion: 1,
            runId: request.runId,
            runEpoch: 1,
            seq: 1,
            at: '2026-12-17T12:15:00.000Z',
            phase: 'planning',
          } as never;
          if (currentRun === 1) {
            await new Promise<void>((resolve) => {
              releaseFirstStream = resolve;
            });
          }
          yield {
            protocolVersion: 1,
            runId: request.runId,
            runEpoch: 1,
            seq: 2,
            at: '2026-12-17T12:15:02.000Z',
            phase: 'completed',
            result: { kind: 'answer', text: `Completed run ${currentRun}` },
          } as never;
        })();
        return Object.assign(iterator, { run: { runId: request.runId, epoch: 1 } });
      }),
      cancel: vi.fn(async () => {
        releaseFirstStream?.();
      }),
    } as unknown as JoyAgentEngineClient;

    const presenceStore = createAgentPresenceStore();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <>
          <AgentPanel
            project={project}
            selectedClipIds={['clip-1']}
            playheadUs={2_000_000}
            agentContext={buildEditorContext(project)}
            onUndo={() => undefined}
            session={session}
            settings={DEFAULT_AGENT_POLICY}
            storage={panelStorage as never}
            joyAgentEngineClient={client}
            agentPresenceStore={presenceStore}
            composerDraftStore={sharedStore}
            onOpenSettings={onOpenSettings}
          />
          <AgentPresenceOverlay store={presenceStore} />
        </>,
      );
    });

    // 1. 6C-03: Model/effort quick picker opens from composer bottom-left pill without jumping straight to Settings!
    const pickerTrigger = container.querySelector<HTMLButtonElement>(
      '.joy-composer-model-trigger',
    )!;
    expect(pickerTrigger).not.toBeNull();
    expect(container.querySelector('[data-testid="joy-model-quick-picker"]')).toBeNull();

    await act(async () => {
      pickerTrigger.click();
    });
    const picker = container.querySelector('[data-testid="joy-model-quick-picker"]');
    expect(picker).not.toBeNull();
    expect(onOpenSettings).not.toHaveBeenCalled();

    // BUG-P13-JC-21: Thinking effort drawer stays hidden until hovering/focusing a model row.
    expect(picker!.querySelector('[data-testid="joy-model-picker-efforts"]')).toBeNull();
    const firstModelRow = picker!.querySelector<HTMLButtonElement>('.joy-model-picker-item');
    await act(async () => {
      firstModelRow?.focus();
    });

    // Selecting "High" effort commits for next run cleanly.
    const highEffortBtn = Array.from(picker!.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'High',
    );
    expect(highEffortBtn).not.toBeUndefined();
    await act(async () => {
      highEffortBtn?.click();
    });
    expect(container.querySelector('[data-testid="joy-model-quick-picker"]')).toBeNull();
    expect(
      container.querySelector('.joy-code-composer')?.getAttribute('data-next-run-reasoning-effort'),
    ).toBe('high');

    // Reopen picker and verify "Manage providers" routes cleanly to Settings.
    await act(async () => {
      pickerTrigger.click();
    });
    const manageBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="joy-model-quick-picker"] [data-picker-action="manage-providers"]',
    );
    await act(async () => {
      manageBtn?.click();
    });
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    // 2. CI-1..CI-4: Start a hold-turn -> Pause SVG trigger appears -> click Pause -> floating composer opens -> Escape dismiss -> reopen -> Send-and-Resume!
    const ta = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Message Joy Code"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(ta, 'Analyze timeline cuts');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const sendBtn = container!.querySelector<HTMLButtonElement>(
      '.joy-code-footer .joy-code-input button.joy-code-send',
    );
    expect(sendBtn?.disabled).toBe(false);
    await act(async () => {
      sendBtn?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(container!.querySelector('[data-testid="joy-pause-trigger"]')).not.toBeNull();
    });

    // Click Pause -> cooperatively stops hold-turn and opens authoritative floating composer!
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="joy-pause-trigger"]')?.click();
    });
    await vi.waitFor(() => {
      expect(container!.querySelector('[data-testid="joy-floating-composer-host"]')).not.toBeNull();
    });

    // Verify immutable captured pause context JSON matches live editor truth (CI-2-01)!
    const floatingHost = container.querySelector('[data-testid="joy-floating-composer-host"]');
    const pauseContextRaw = floatingHost?.getAttribute('data-pause-context-json');
    expect(pauseContextRaw).toBeTruthy();
    const parsedPauseCtx = JSON.parse(pauseContextRaw!) as {
      playhead: {
        status: string;
        playheadUs: number;
        fpsNumerator: number;
        fpsDenominator: number;
      };
      savedProjectRevision: string;
      userSelection: { primaryTarget?: { objectId: string } };
    };
    const expectedSafeRev = session.projectRevisionId
      .replace(/[^A-Za-z0-9._:-]/g, '_')
      .replace(/^[^A-Za-z0-9]+/, '')
      .slice(0, 120);
    expect(parsedPauseCtx.playhead.status).toBe('available');
    expect(parsedPauseCtx.playhead.playheadUs).toBe(2_000_000);
    expect(parsedPauseCtx.playhead.fpsNumerator).toBe(30);
    expect(parsedPauseCtx.savedProjectRevision).toBe(expectedSafeRev);
    expect(parsedPauseCtx.userSelection.primaryTarget?.objectId).toBe('clip-1');

    // Type bilingual steering in floating composer; Escape dismisses ALL floating hosts across AgentPanel + AgentPresenceOverlay without losing draft!
    const floatingTa = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="joy-floating-composer-host"] textarea',
    )!;
    await act(async () => {
      setter.call(floatingTa, 'فقط برش اول keep intro');
      floatingTa.dispatchEvent(new Event('input', { bubbles: true }));
      floatingTa.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelectorAll('[data-testid="joy-floating-composer-host"]')).toHaveLength(
      0,
    );

    // Reopen via exact joy-reopen-paused-composer restores exact same draft, then Send-and-Resume via joy-floating-send-resume runs steering turn once even on rapid double click!
    const reopenBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="joy-reopen-paused-composer"]',
    );
    expect(reopenBtn).not.toBeNull();
    await act(async () => {
      reopenBtn?.click();
    });
    const reopenedTa = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="joy-floating-composer-host"] textarea',
    )!;
    expect(reopenedTa.value).toBe('فقط برش اول keep intro');

    const sendResumeBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="joy-floating-send-resume"]',
    );
    expect(sendResumeBtn).not.toBeNull();
    await act(async () => {
      sendResumeBtn?.click();
      sendResumeBtn?.click();
    });
    await vi.waitFor(() => {
      expect(client.startRun).toHaveBeenCalledTimes(2);
    });
  });

  it('wires 6B.1-04 /compact authority preservation and 6D-06 honest JoyUsageMeter exhaustion state without mutating conversation history', async () => {
    const project = buildReferenceSpikeProject();
    const session = new EditorSession(memoryStorage(), project, INITIAL_EDITOR_PROJECT);
    const panelStorage = memoryStorage();
    const onOpenSettings = vi.fn();

    const client = {
      getStatus: () =>
        ({
          provider: 'openai-compatible',
          providerId: 'openai-compatible',
          modelId: 'joy-fixture-114',
          reasoningEffort: 'medium',
          capability: 'tool-loop',
        }) as ByokSessionStatus,
      getMediaCapabilities: () => undefined,
      startRun: vi.fn((request: { readonly runId: string }) => {
        const iterator = (async function* () {
          yield {
            protocolVersion: 1,
            runId: request.runId,
            runEpoch: 1,
            seq: 1,
            at: '2026-12-17T15:10:00.000Z',
            phase: 'failed',
            errorCode: 'JOY_AGENT_BUDGET_EXHAUSTED',
            message: 'Run budget reached.',
          } as never;
        })();
        return Object.assign(iterator, { run: { runId: request.runId, epoch: 1 } });
      }),
      cancel: vi.fn(async () => undefined),
    } as unknown as JoyAgentEngineClient;

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <AgentPanel
          project={project}
          selectedClipIds={['clip-1']}
          playheadUs={1_000_000}
          agentContext={buildEditorContext(project)}
          onUndo={() => undefined}
          session={session}
          settings={DEFAULT_AGENT_POLICY}
          storage={panelStorage as never}
          joyAgentEngineClient={client}
          onOpenSettings={onOpenSettings}
        />,
      );
    });

    // 1. Trigger /compact -> invokes compactClosedContextChains and updates JoyUsageMeter without mutating accepted turns
    const ta = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Message Joy Code"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(ta, '/compact');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const sendBtn = container.querySelector<HTMLButtonElement>(
      '.joy-code-footer .joy-code-input button.joy-code-send',
    )!;
    await act(async () => {
      sendBtn.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(
        container!.querySelector('.joy-code-composer')?.getAttribute('data-compacted-count'),
      ).toBe('1');
    });
    const meterAfterCompact = container.querySelector('[data-testid="joy-usage-meter"]');
    expect(meterAfterCompact).not.toBeNull();
    expect(meterAfterCompact?.getAttribute('data-usage-accuracy')).toBe('unknown');

    // 2. Trigger a run that hits JOY_AGENT_BUDGET_EXHAUSTED -> JoyUsageMeter reflects exhausted mode + actionable policy alert
    await act(async () => {
      setter.call(ta, 'Trigger budget limit');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('.joy-code-footer .joy-code-input button.joy-code-send')
        ?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      const meter = container!.querySelector('[data-testid="joy-usage-meter"]');
      expect(meter?.getAttribute('data-timer-mode')).toBe('exhausted');
      expect(meter?.getAttribute('data-policy-error')).toBe('JOY_AGENT_BUDGET_EXHAUSTED');
    });
    expect(container.querySelector('[data-testid="joy-usage-meter-alert"]')).not.toBeNull();
  });
});
