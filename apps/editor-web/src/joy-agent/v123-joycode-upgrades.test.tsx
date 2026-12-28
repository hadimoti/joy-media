// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildEditorContext } from '@joy-media/agent-tools';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { AgentPanel } from '../AgentPanel.js';
import { DEFAULT_AGENT_POLICY } from '../agent-policy-settings.js';
import { createAgentPresenceStore } from '../agent-presence.js';
import { anchorPointForSurface, clampOverlayPointToSafeArea } from '../agent-presence-flight.js';
import { EditorSession } from '../editor-session.js';
import { INITIAL_EDITOR_PROJECT } from '../editor-project.js';
import {
  createJoyCodeSessionProject,
  joyCodeLocalSessionIndexKey,
} from '../joy-code-session-project.js';
import type { JoyCodeProjectSessionNativeHost } from '../joy-code-session-native-adapter.js';
import { acpLiveTurnStore } from './acp-live-turn-store.js';
import { acpSelectionStore } from './acp-selection-store.js';
import { loadAcpInstalledAgents } from './ui/AcpHarnessesAccordion.js';
import { createJoyCodeSessionCoordinator } from './session-coordinator.js';
import {
  deriveCleanConversationTitle,
  formatPermissionRequestSummary,
  formatToolStep,
} from './tool-step-formatter.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = vi.fn();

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

function installAcpBridgeMock() {
  const invokeCalls: Array<{ channel: string; payload: unknown }> = [];
  const streamListeners = new Set<(ev: Record<string, unknown>) => void>();
  const uiListeners = new Set<(ev: Record<string, unknown>) => void>();
  let resolvePromptFn: ((res: Record<string, unknown>) => void) | null = null;

  (window as unknown as { joyDesktop?: unknown }).joyDesktop = {
    channels: [
      'desktop.acp.list-agents',
      'desktop.acp.prompt',
      'desktop.acp.cancel',
      'desktop.acp.permission',
      'desktop.acp.steer',
    ],
    invoke: vi.fn((channel: string, payload?: unknown) => {
      invokeCalls.push({ channel, payload });
      if (channel === 'desktop.acp.prompt') {
        return new Promise<Record<string, unknown>>((resolvePrompt) => {
          resolvePromptFn = resolvePrompt;
        });
      }
      return Promise.resolve({ ok: true });
    }),
    onAgentStreamV1: (listener: (ev: Record<string, unknown>) => void) => {
      streamListeners.add(listener);
      return () => streamListeners.delete(listener);
    },
    onAcpStreamEvent: (listener: (ev: Record<string, unknown>) => void) => {
      uiListeners.add(listener);
      return () => uiListeners.delete(listener);
    },
  };

  return {
    invokeCalls,
    emitStream: (ev: Record<string, unknown>) => {
      for (const l of [...streamListeners]) l(ev);
    },
    emitUi: (ev: Record<string, unknown>) => {
      for (const l of [...uiListeners]) l(ev);
    },
    resolvePrompt: (res: Record<string, unknown>) => {
      const fn = resolvePromptFn;
      resolvePromptFn = null;
      fn?.(res);
    },
  };
}

function typeAndSend(container: HTMLElement, text: string): void {
  const textarea = container.querySelector<HTMLTextAreaElement>(
    'textarea[aria-label="Message Joy Code"]',
  )!;
  const setValue = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    'value',
  )!.set!;
  act(() => {
    setValue.call(textarea, text);
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  act(() => {
    container.querySelector<HTMLButtonElement>('button.joy-code-send')!.click();
  });
}

let activeRoot: Root | undefined;
let activeContainer: HTMLDivElement | undefined;

afterEach(() => {
  act(() => activeRoot?.unmount());
  activeContainer?.remove();
  activeRoot = undefined;
  activeContainer = undefined;
  acpSelectionStore.select(null);
  acpLiveTurnStore.resetForTest();
  delete (window as unknown as { joyDesktop?: unknown }).joyDesktop;
});

describe('JOY Media v1.2.3 Joy Code upgrades & desktop bug fixes', () => {
  it('formats raw ACP/MCP tool steps into Hermes-Agent-style human titles, targets, line ranges, and exit badges (UI Upgrade #1, BUG-08)', () => {
    expect(
      formatToolStep({
        label: 'Read',
        status: 'completed',
        argsSummary: JSON.stringify({
          file_path: 'C:/Users/HadiMoti/Desktop/project5/BRIEF.md',
          offset: 1,
          limit: 120,
        }),
      }),
    ).toMatchObject({
      kind: 'read',
      verb: 'Read',
      target: 'project5/BRIEF.md',
      badge: 'L1–L120',
    });

    expect(
      formatToolStep({
        label: 'Bash',
        status: 'completed',
        argsSummary: JSON.stringify({ command: 'ffmpeg -af ebur128 -i out.mp4 -f null -' }),
        resultSummary: JSON.stringify({ exitCode: 0 }),
      }),
    ).toMatchObject({
      kind: 'run',
      verb: 'Run',
      target: 'ffmpeg -af ebur128 -i out.mp4 -f null -',
      badge: 'exit 0',
      badgeTone: 'ok',
    });

    expect(
      formatToolStep({
        label: 'Bash',
        status: 'failed',
        argsSummary: JSON.stringify({ command: 'node render.mjs' }),
        errorDetail: 'exited with code 1',
      }),
    ).toMatchObject({
      kind: 'error',
      badge: 'exit 1',
      badgeTone: 'fail',
    });

    expect(
      formatToolStep({
        label: 'Grep',
        status: 'completed',
        argsSummary: JSON.stringify({ pattern: 'joy_edit', path: 'apps/editor-web' }),
      }),
    ).toMatchObject({
      kind: 'search',
      verb: 'Search',
      target: '"joy_edit" in apps/editor-web',
    });

    expect(
      formatToolStep({
        label: 'TaskCreate',
        status: 'completed',
        argsSummary: JSON.stringify({ subject: 'Render 3D scene' }),
      }),
    ).toMatchObject({
      kind: 'task',
      verb: 'Create task',
      target: 'Render 3D scene',
    });

    expect(
      formatToolStep({
        label: 'TaskUpdate',
        status: 'completed',
        argsSummary: JSON.stringify({ subject: 'Timeline assembly', status: 'completed' }),
      }),
    ).toMatchObject({
      kind: 'task',
      verb: 'Update task',
      target: 'Timeline assembly',
      badge: 'completed',
      badgeTone: 'ok',
    });

    expect(
      formatToolStep({
        label: 'CodeMode',
        status: 'completed',
        argsSummary: JSON.stringify({ code: '// comment\nassembleTimeline(project5)' }),
      }),
    ).toMatchObject({
      kind: 'run',
      verb: 'Execute timeline script',
      target: 'assembleTimeline(project5)',
    });

    // BUG-P11-JC-05: raw JS boilerplate lines like `const runs = await Promise.allSettled([` must become concise human labels.
    const jsStep = formatToolStep({
      label: 'CodeMode',
      status: 'completed',
      argsSummary: JSON.stringify({
        code: 'const runs = await Promise.allSettled([\n  joy_edit({ operation: { kind: "media.import" } }),\n]);',
      }),
    });
    expect(jsStep).toMatchObject({
      kind: 'run',
      verb: 'Execute timeline script',
      target: 'parallel timeline edits',
    });
    expect(jsStep.fullTitle).not.toContain('Promise.allSettled');

    const rawLabelJsStep = formatToolStep({
      label: 'Execute timeline script const runs = await Promise.allSettled([',
      status: 'completed',
    });
    expect(rawLabelJsStep.verb).toBe('Execute timeline script');
    expect(rawLabelJsStep.fullTitle).not.toContain('const runs');

    expect(
      formatToolStep({
        label: 'CodeModeWait',
        status: 'running',
        argsSummary: JSON.stringify({ taskId: 'bg-render-1' }),
      }),
    ).toMatchObject({
      kind: 'wait',
      verb: 'Wait for background task',
      target: 'bg-render-1',
    });

    expect(
      formatToolStep({
        label: 'joy_edit',
        status: 'completed',
        argsSummary: JSON.stringify({
          operation: { kind: 'composition.setDuration', durationUs: 22_000_000 },
        }),
      }),
    ).toMatchObject({
      kind: 'timeline',
      verb: 'Timeline edit',
      target: 'composition.setDuration · 22.0s',
    });

    expect(formatToolStep({ label: 'joy_project_inspect', status: 'running' })).toMatchObject({
      kind: 'read',
      verb: 'Inspect live project',
    });
  });

  it('builds structured permission summaries with payload details and cleans auto-titles (BUG-05, BUG-11)', () => {
    const summary = formatPermissionRequestSummary({
      title:
        'joy_edit: Staged destructive edit (composition.setDuration) awaiting operator approval',
      toolKind: 'edit',
      toolName: 'joy_edit',
      destructive: true,
      arguments: {
        expectedRevision: 'rev-local-001',
        operation: {
          kind: 'composition.setDuration',
          previousDurationUs: 60_000_000,
          durationUs: 22_000_000,
        },
      },
    });
    expect(summary.heading).toBe('Timeline edit · composition.setDuration');
    expect(summary.isDestructive).toBe(true);
    expect(summary.riskLabel).toBe('Destructive edit');
    expect(
      summary.rows.some((r) => r.label === 'Duration' && r.value.includes('22.0s (22,000,000 µs)')),
    ).toBe(true);
    expect(
      summary.rows.some((r) => r.label === 'CAS revision' && r.value === 'rev-local-001'),
    ).toBe(true);
    expect(summary.jsonPreview).toContain('"durationUs": 22000000');

    expect(
      deriveCleanConversationTitle(undefined, [
        {
          role: 'user',
          body: 'Read `C:/Users/HadiMoti/Desktop/social-posts/Instagram.com/project5/BRIEF.md` and check **3D Vault**',
        },
      ]),
    ).toBe('Read project5/BRIEF.md and check 3D Vault');
  });

  it('keeps floating overlay anchored outside Program Monitor center and above approval cards (BUG-07)', () => {
    const monitorAnchor = anchorPointForSurface(
      { left: 200, top: 80, width: 600, height: 700 },
      'monitor',
    );
    // Must stay at top-right safe chrome edge, never horizontally centered at x=500.
    expect(monitorAnchor.x).toBeGreaterThan(700);
    expect(monitorAnchor.y).toBe(96);

    const root = document.createElement('div');
    const monitor = document.createElement('div');
    monitor.className = 'monitor-canvas';
    monitor.getBoundingClientRect = () =>
      ({ left: 200, top: 80, right: 800, bottom: 780, width: 600, height: 700 }) as DOMRect;
    const approval = document.createElement('div');
    approval.className = 'joy-code-approval-card';
    approval.getBoundingClientRect = () =>
      ({ left: 900, top: 500, right: 1200, bottom: 680, width: 300, height: 180 }) as DOMRect;
    root.append(monitor, approval);

    const safeFromMonitor = clampOverlayPointToSafeArea({ x: 500, y: 400 }, root);
    expect(safeFromMonitor.x).toBeGreaterThanOrEqual(700);

    const safeFromApproval = clampOverlayPointToSafeArea({ x: 1180, y: 660 }, root);
    expect(safeFromApproval.y).toBeLessThan(500);
  });

  it('renders right-aligned Approval card with payload, enables persistent Auto Approve across subsequent requests, and shows composer pill + harness + spellCheck=false + rendered user markdown (UI Upgrade #2, BUG-01, BUG-05, BUG-06, BUG-11)', async () => {
    const harness = installAcpBridgeMock();
    acpSelectionStore.select({
      agentId: 'qwen',
      agentName: 'Qwen Code',
      modelOptionId: 'qwen4-max',
      modelName: 'Qwen4-Max',
      reasoningEffort: 'high',
      writeApprovalPolicy: 'staged-proposal',
    });

    const project = buildReferenceSpikeProject();
    const session = new EditorSession(memoryStorage(), project, INITIAL_EDITOR_PROJECT);
    activeContainer = document.createElement('div');
    document.body.append(activeContainer);
    activeRoot = createRoot(activeContainer);

    act(() => {
      activeRoot!.render(
        <AgentPanel
          project={project}
          selectedClipIds={[]}
          playheadUs={0}
          agentContext={buildEditorContext(project)}
          onUndo={() => undefined}
          session={session}
          settings={DEFAULT_AGENT_POLICY}
          storage={memoryStorage() as never}
          creativeBriefOptedIn
        />,
      );
    });

    // BUG-05: spellCheck=false on composer textarea
    const textarea = activeContainer.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Message Joy Code"]',
    )!;
    expect(textarea.getAttribute('spellcheck')).toBe('false');

    // BUG-01 & BUG-06: model selector stays a plain ControlType.Button (no aria-haspopup/aria-expanded menubutton trap in Windows Chromium UIA), opens on click, shows Qwen Code visibly
    const modelTrigger = activeContainer.querySelector<HTMLButtonElement>(
      'button[aria-label^="Model selector"]',
    )!;
    expect(modelTrigger.getAttribute('aria-haspopup')).toBeNull();
    expect(modelTrigger.getAttribute('aria-expanded')).toBeNull();
    expect(modelTrigger.getAttribute('aria-label')).toContain('Qwen Code');
    expect(modelTrigger.textContent).toContain('Qwen4-Max');
    act(() => modelTrigger.click());
    expect(modelTrigger.getAttribute('aria-controls')).toBe('joy-model-quick-picker');
    const picker = activeContainer.querySelector('[data-testid="joy-model-quick-picker"]');
    expect(picker).not.toBeNull();
    expect(picker?.textContent).toContain('Model · Qwen Code');
    act(() => modelTrigger.click());

    // CSS contract: right-aligned approval actions
    const here = dirname(fileURLToPath(import.meta.url));
    const panelCss = readFileSync(resolve(here, '../AgentPanel.css'), 'utf8');
    expect(panelCss).toMatch(/\.joy-code-approval-actions\s*\{[^}]*justify-content:\s*flex-end/s);

    // Send prompt containing markdown tokens -> user bubble renders <strong> and <code> cleanly
    typeAndSend(activeContainer, 'Check **3D Vault** with `ffprobe`');
    const userBubble = activeContainer.querySelector('.joy-public-user-bubble')!;
    expect(userBubble.querySelector('strong')?.textContent).toBe('3D Vault');
    expect(userBubble.querySelector('code')?.textContent).toBe('ffprobe');

    const promptCall = harness.invokeCalls.find((c) => c.channel === 'desktop.acp.prompt')!;
    const payload = promptCall.payload as { requestId: string; conversationId: string };

    // Emit destructive joy_edit permission request with full arguments
    act(() => {
      harness.emitUi({
        kind: 'permission-request',
        conversationId: payload.conversationId,
        requestId: payload.requestId,
        permissionId: 'perm-1',
        callId: 'tc-1',
        title:
          'joy_edit: Staged destructive edit (composition.setDuration) awaiting operator approval',
        toolKind: 'edit',
        toolName: 'joy_edit',
        destructive: true,
        arguments: {
          expectedRevision: 'rev-42',
          operation: { kind: 'composition.setDuration', durationUs: 22_000_000 },
        },
      });
    });

    const card = activeContainer.querySelector('.joy-code-approval-card')!;
    expect(card).not.toBeNull();
    expect(card.textContent).toContain('Timeline edit · composition.setDuration');
    expect(card.textContent).toContain('22.0s (22,000,000 µs)');
    expect(card.textContent).toContain('rev-42');

    const actionButtons = [
      ...card.querySelectorAll<HTMLButtonElement>('.joy-code-approval-actions button'),
    ];
    expect(actionButtons.map((b) => b.textContent?.trim())).toEqual([
      'Auto Approve',
      'Reject',
      'Allow',
    ]);

    // Clicking Auto Approve allows immediately + enables persistent autoApprove
    act(() => {
      actionButtons[0]!.click();
    });
    expect(acpSelectionStore.getSnapshot()?.autoApprove).toBe(true);
    expect(
      harness.invokeCalls.filter((c) => c.channel === 'desktop.acp.permission').at(-1)?.payload,
    ).toEqual({ permissionId: 'perm-1', outcome: 'allow_always' });

    // Icon-only Shield-! Auto Approve button renders in composer footer (single SVG, no dot/text)
    const autoPill = activeContainer.querySelector<HTMLButtonElement>(
      '[data-testid="joy-auto-approve-pill"]',
    )!;
    expect(autoPill).not.toBeNull();
    expect(autoPill.getAttribute('aria-pressed')).toBe('true');
    expect(autoPill.textContent).toBe('');
    expect(autoPill.querySelector('.joy-composer-auto-approve-dot')).toBeNull();
    expect(autoPill.querySelectorAll('svg')).toHaveLength(1);
    expect(autoPill.getAttribute('data-tooltip')).toBe('Auto Approve (On)');
    expect(autoPill.getAttribute('title')).toContain('Auto Approve');
    expect(autoPill.getAttribute('aria-label')).toContain('Auto Approve');

    // Subsequent permission request auto-approves immediately without pausing/rendering card
    act(() => {
      harness.emitUi({
        kind: 'permission-request',
        conversationId: payload.conversationId,
        requestId: payload.requestId,
        permissionId: 'perm-2',
        callId: 'tc-2',
        title: 'joy_edit: Staged destructive edit (clip.remove)',
        toolKind: 'edit',
      });
    });
    expect(activeContainer.querySelector('.joy-code-approval-card')).toBeNull();
    expect(
      harness.invokeCalls.filter((c) => c.channel === 'desktop.acp.permission').at(-1)?.payload,
    ).toEqual({ permissionId: 'perm-2', outcome: 'allow_always' });

    // Clicking composer Auto Approve icon button disables it with one click (stays visible in muted off-state)
    act(() => autoPill.click());
    expect(acpSelectionStore.getSnapshot()?.autoApprove).toBe(false);
    const pillAfterDisable = activeContainer.querySelector<HTMLButtonElement>(
      '[data-testid="joy-auto-approve-pill"]',
    );
    expect(pillAfterDisable).not.toBeNull();
    expect(pillAfterDisable?.classList.contains('is-off')).toBe(true);
    expect(pillAfterDisable?.getAttribute('aria-pressed')).toBe('false');
    expect(pillAfterDisable?.textContent).toBe('');
    expect(pillAfterDisable?.querySelectorAll('svg')).toHaveLength(1);
    expect(pillAfterDisable?.getAttribute('data-tooltip')).toBe('Auto Approve (Off)');
  });

  it('survives AgentPanel unmount/remount (live-head reopen) without wiping the active ACP turn or dropping completion (BUG-12)', async () => {
    const harness = installAcpBridgeMock();
    acpSelectionStore.select({
      agentId: 'qwen',
      agentName: 'Qwen Code',
      modelOptionId: 'qwen4-max',
      writeApprovalPolicy: 'staged-proposal',
    });

    const storage = memoryStorage();
    const project = buildReferenceSpikeProject();
    const session = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
    activeContainer = document.createElement('div');
    document.body.append(activeContainer);
    activeRoot = createRoot(activeContainer);

    const mountPanel = () => {
      act(() => {
        activeRoot!.render(
          <AgentPanel
            project={project}
            selectedClipIds={[]}
            playheadUs={0}
            agentContext={buildEditorContext(project)}
            onUndo={() => undefined}
            session={session}
            settings={DEFAULT_AGENT_POLICY}
            storage={storage as never}
            creativeBriefOptedIn
          />,
        );
      });
    };

    mountPanel();
    typeAndSend(activeContainer, 'Assemble live timeline');
    const promptCall = harness.invokeCalls.find((c) => c.channel === 'desktop.acp.prompt')!;
    const payload = promptCall.payload as { requestId: string; conversationId: string };

    act(() => {
      harness.emitUi({
        kind: 'tool-call',
        conversationId: payload.conversationId,
        requestId: payload.requestId,
        toolCall: { callId: 't1', title: 'joy_project_inspect', status: 'completed' },
      });
      harness.emitStream({
        requestId: payload.requestId,
        type: 'part',
        kind: 'text',
        text: 'Duration updated; now importing clips.',
      });
    });

    // Simulate App.tsx reopen() unmounting and remounting AgentPanel at the new revision!
    act(() => activeRoot!.unmount());
    activeRoot = createRoot(activeContainer);
    mountPanel();

    const liveTurn = activeContainer.querySelector('[data-joy-live-turn="true"]');
    expect(liveTurn).not.toBeNull();
    expect(liveTurn?.textContent).toContain('Completed 1 action');
    expect(liveTurn?.textContent).toContain('Duration updated; now importing clips.');
    expect(activeContainer.querySelector('button[aria-label*="Stop"]')).not.toBeNull();

    // Prompt completes AFTER remount -> reply + actions land cleanly in the remounted panel!
    await act(async () => {
      harness.resolvePrompt({ accepted: true, stopReason: 'end_turn' });
    });

    expect(activeContainer.querySelector('[data-joy-live-turn="true"]')).toBeNull();
    const assistant = activeContainer.querySelector('[data-turn-role="assistant"]');
    expect(assistant?.textContent).toContain('Duration updated; now importing clips.');
    expect(assistant?.textContent).toContain('Completed 1 action');
  });

  it('retries stale-project commits automatically, preserves unsaved replies locally on stale index conflict, and recovers cleanly via retryNativeSync (BUG-10)', async () => {
    const storage = memoryStorage();
    const project = buildReferenceSpikeProject();
    const seeded = createJoyCodeSessionProject(project.id, 's1', '2026-12-23T00:00:00.000Z');
    let serverRecord = seeded;
    let serverIndexRev = 'idx-1';
    let commitMode: 'stale-project-once' | 'stale-index' | 'ok' = 'stale-project-once';
    let commitCalls = 0;

    const host: JoyCodeProjectSessionNativeHost = {
      browserProjectId: project.id,
      catalogProjectId: 'cat-1',
      async readProject() {
        return {
          schemaVersion: 1,
          status: 'ready',
          projectId: 'cat-1',
          projectRevision: 'head-2',
          indexRevision: serverIndexRev,
          record: { ...serverRecord, projectId: 'cat-1' },
        };
      },
      async inspectCorruption() {
        throw new Error('unused');
      },
      async recoverProject() {
        throw new Error('unused');
      },
      async commitProject(req) {
        commitCalls += 1;
        if (commitMode === 'stale-project-once') {
          commitMode = 'ok';
          return { schemaVersion: 1, status: 'stale-project', currentProjectRevision: 'head-2' };
        }
        if (commitMode === 'stale-index') {
          return { schemaVersion: 1, status: 'stale', currentIndexRevision: serverIndexRev };
        }
        serverRecord = { ...req.record, projectId: project.id };
        serverIndexRev = req.indexRevision;
        return {
          schemaVersion: 1,
          status: 'committed',
          projectRevision: 'head-2',
          indexRevision: req.indexRevision,
        };
      },
    };

    const coord = createJoyCodeSessionCoordinator({
      browserProjectId: project.id,
      catalogProjectId: 'cat-1',
      storage,
      nativeProjectSessionHostFactory: async () => host,
    });
    await coord.waitForNativeReady();

    // 1. stale-project retries transparently without blocking writes!
    const t1 = coord.beginTurn(coord.getVerifiedScope('s1')!, 'desktop', 'r1');
    if (!t1.ok) throw new Error('expected t1');
    const a1 = coord.append(t1.lease, { role: 'user', body: 'First prompt' });
    if (!a1.ok) throw new Error('expected a1');
    expect((await a1.committed).ok).toBe(true);
    expect(commitCalls).toBe(2);
    expect(coord.getSnapshot().nativeWritesBlocked).toBe(false);
    coord.finish(t1.lease, 'completed');

    // 2. Real stale index conflict preserves unsaved reply locally (nativeMirror=false).
    commitMode = 'stale-index';
    const t2 = coord.beginTurn(coord.getVerifiedScope('s1')!, 'desktop', 'r2');
    if (!t2.ok) throw new Error('expected t2');
    const a2 = coord.append(t2.lease, { role: 'assistant', body: 'Final Turn 2 summary!' });
    if (!a2.ok) throw new Error('expected a2');
    expect((await a2.committed).ok).toBe(false);
    coord.finish(t2.lease, 'completed');
    expect(coord.getSnapshot().nativeWritesBlocked).toBe(true);

    const localRaw = storage.getItem(joyCodeLocalSessionIndexKey(project.id));
    expect(localRaw).toContain('Final Turn 2 summary!');

    // 3. Reopening a fresh coordinator merges the additive unsaved Turn 2 reply instead of dropping it!
    commitMode = 'ok';
    const reopened = createJoyCodeSessionCoordinator({
      browserProjectId: project.id,
      catalogProjectId: 'cat-1',
      storage,
      nativeProjectSessionHostFactory: async () => host,
    });
    await reopened.waitForNativeReady();
    await reopened.flushNativeCommits();
    expect(
      reopened
        .getSnapshot()
        .activeConversation.messages.some((m) => m.body.includes('Final Turn 2 summary!')),
    ).toBe(true);
    expect(reopened.getSnapshot().nativeWritesBlocked).toBe(false);

    // 4. Explicit retryNativeSync clears deadlock and unblocks Send / New session cleanly.
    const retryRes = await coord.retryNativeSync();
    expect(retryRes.ok).toBe(true);
    expect(coord.getSnapshot().nativeWritesBlocked).toBe(false);
    const created = await coord.createSession(coord.getVerifiedScope('s1')!, 'desktop');
    expect(created.ok).toBe(true);

    reopened.dispose();
    coord.dispose();
  });

  it('shows "Local-only mode is on (ACP paused)" instead of "No model connected" when ACP is active under local-only privacy, while preserving No model connected when no model is selected (BUG-P11-JC-01)', () => {
    installAcpBridgeMock();
    const project = buildReferenceSpikeProject();
    const session = new EditorSession(memoryStorage(), project, INITIAL_EDITOR_PROJECT);
    const onOpenSettings = vi.fn();
    const disconnectedEngineClient = {
      getStatus: () => undefined,
      subscribeStatus: () => () => undefined,
    } as unknown as NonNullable<Parameters<typeof AgentPanel>[0]['joyAgentEngineClient']>;
    activeContainer = document.createElement('div');
    document.body.append(activeContainer);
    activeRoot = createRoot(activeContainer);

    // 1. Active ACP harness + local-only mode ON -> must explain ACP is paused by local-only mode, NOT "No model connected".
    acpSelectionStore.select({
      agentId: 'qwen',
      agentName: 'Qwen Code',
      modelOptionId: 'qwen4-max',
      modelName: 'Qwen4-Max',
      reasoningEffort: 'high',
      writeApprovalPolicy: 'staged-proposal',
    });
    act(() => {
      activeRoot!.render(
        <AgentPanel
          project={project}
          selectedClipIds={[]}
          playheadUs={0}
          agentContext={buildEditorContext(project)}
          onUndo={() => undefined}
          session={session}
          joyAgentEngineClient={disconnectedEngineClient}
          settings={{ ...DEFAULT_AGENT_POLICY, privacyMode: 'local-only' }}
          storage={memoryStorage() as never}
          onOpenSettings={onOpenSettings}
          creativeBriefOptedIn
        />,
      );
    });

    const editReadiness = activeContainer.querySelector('[aria-label="Edit readiness"]');
    expect(editReadiness).not.toBeNull();
    expect(editReadiness?.textContent).toContain('Local-only mode is on (ACP paused)');
    expect(editReadiness?.textContent).not.toContain('No model connected');
    const settingsBtn = editReadiness?.querySelector<HTMLButtonElement>('button');
    expect(settingsBtn?.textContent).toContain('Open Joy Code Settings');
    act(() => settingsBtn?.click());
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    // 2. No ACP harness & no BYOK model -> preserves existing "No model connected" card.
    acpSelectionStore.select(null);
    act(() => {
      activeRoot!.render(
        <AgentPanel
          project={project}
          selectedClipIds={[]}
          playheadUs={0}
          agentContext={buildEditorContext(project)}
          onUndo={() => undefined}
          session={session}
          joyAgentEngineClient={disconnectedEngineClient}
          settings={{ ...DEFAULT_AGENT_POLICY, privacyMode: 'local-only' }}
          storage={memoryStorage() as never}
          onOpenSettings={onOpenSettings}
          creativeBriefOptedIn
        />,
      );
    });

    const noModelReadiness = activeContainer.querySelector('[aria-label="Edit readiness"]');
    expect(noModelReadiness?.textContent).toContain('No model connected');
    expect(noModelReadiness?.textContent).toContain('Connect a model');
  });

  it('updates Stop button aria-label dynamically by active tool, preserves interleaved Hermes tool rows between prose blocks, and keeps Working elapsed timer monotonic across sub-steps and remounts (BUG-P11-JC-05, BUG-P11-JC-08)', async () => {
    vi.useFakeTimers();
    try {
      const harness = installAcpBridgeMock();
      acpSelectionStore.select({
        agentId: 'qwen',
        agentName: 'Qwen Code',
        modelOptionId: 'qwen4-max',
        modelName: 'Qwen4-Max',
        reasoningEffort: 'high',
        writeApprovalPolicy: 'staged-proposal',
      });

      const storage = memoryStorage();
      const project = buildReferenceSpikeProject();
      const session = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
      activeContainer = document.createElement('div');
      document.body.append(activeContainer);
      activeRoot = createRoot(activeContainer);

      const renderPanel = () => {
        act(() => {
          activeRoot!.render(
            <AgentPanel
              project={project}
              selectedClipIds={[]}
              playheadUs={0}
              agentContext={buildEditorContext(project)}
              onUndo={() => undefined}
              session={session}
              settings={DEFAULT_AGENT_POLICY}
              storage={storage as never}
              creativeBriefOptedIn
            />,
          );
        });
      };

      renderPanel();
      typeAndSend(activeContainer, 'Build hero render and assemble timeline');
      const promptCall = harness.invokeCalls.find((c) => c.channel === 'desktop.acp.prompt')!;
      const payload = promptCall.payload as { requestId: string; conversationId: string };

      // Advance 65s -> timer shows 1:05.
      act(() => {
        vi.advanceTimersByTime(65_000);
      });
      expect(activeContainer.querySelector('.joy-public-elapsed')?.textContent).toBe('1:05');

      // Prose block 1 -> Shell build tool (Stop label must say running command, NOT inspecting).
      act(() => {
        harness.emitStream({
          requestId: payload.requestId,
          type: 'part',
          kind: 'text',
          text: 'Starting hero 3D render.',
        });
        harness.emitUi({
          kind: 'tool-call',
          conversationId: payload.conversationId,
          requestId: payload.requestId,
          toolCall: {
            callId: 'tc-bash-1',
            title: 'Bash',
            status: 'in_progress',
            input: { command: 'node render.mjs --all' },
          },
        });
      });

      const stopDuringBash = activeContainer.querySelector<HTMLButtonElement>(
        'button[data-composer-action="stop"]',
      );
      expect(stopDuringBash?.getAttribute('aria-label')).toBe('Stop Joy Code running command');

      // Advance 30s (total 95s -> 1:35), complete Bash, start joy_edit, complete joy_edit, stream Prose block 2.
      act(() => {
        vi.advanceTimersByTime(30_000);
        harness.emitUi({
          kind: 'tool-call-update',
          conversationId: payload.conversationId,
          requestId: payload.requestId,
          toolCall: {
            callId: 'tc-bash-1',
            title: 'Bash',
            status: 'completed',
            input: { command: 'node render.mjs --all' },
            output: { exitCode: 0 },
          },
        });
        harness.emitUi({
          kind: 'tool-call',
          conversationId: payload.conversationId,
          requestId: payload.requestId,
          toolCall: {
            callId: 'tc-edit-1',
            title: 'joy_edit',
            status: 'in_progress',
            input: { operation: { kind: 'media.import' } },
          },
        });
      });

      expect(
        activeContainer
          .querySelector<HTMLButtonElement>('button[data-composer-action="stop"]')
          ?.getAttribute('aria-label'),
      ).toBe('Stop Joy Code applying edit');

      act(() => {
        harness.emitUi({
          kind: 'tool-call-update',
          conversationId: payload.conversationId,
          requestId: payload.requestId,
          toolCall: {
            callId: 'tc-edit-1',
            title: 'joy_edit',
            status: 'completed',
            input: { operation: { kind: 'media.import' } },
          },
        });
        harness.emitStream({
          requestId: payload.requestId,
          type: 'part',
          kind: 'text',
          text: 'Render imported onto V1.',
        });
      });

      // Between tools while working: Stop label says working, timer NEVER reset (still 1:35).
      expect(
        activeContainer
          .querySelector<HTMLButtonElement>('button[data-composer-action="stop"]')
          ?.getAttribute('aria-label'),
      ).toBe('Stop Joy Code working');
      expect(activeContainer.querySelector('.joy-public-elapsed')?.textContent).toBe('1:35');

      // Hermes tool-call step rows remain visibly interleaved between prose block 1 and prose block 2.
      const liveTurn = activeContainer.querySelector('[data-joy-live-turn="true"]')!;
      const orderedParts = [
        ...liveTurn.querySelectorAll(
          '.joy-public-assistant-prose, [data-part-kind="inline-tool-step"]',
        ),
      ];
      expect(orderedParts.map((el) => el.getAttribute('data-part-kind') ?? 'prose')).toEqual([
        'prose',
        'inline-tool-step',
        'inline-tool-step',
        'prose',
      ]);

      // Simulate App.tsx reopen unmount/remount after 10 more seconds (total 105s -> 1:45): timer MUST NOT reset!
      act(() => {
        vi.advanceTimersByTime(10_000);
        activeRoot!.unmount();
      });
      activeRoot = createRoot(activeContainer);
      renderPanel();
      expect(activeContainer.querySelector('.joy-public-elapsed')?.textContent).toBe('1:45');

      await act(async () => {
        harness.resolvePrompt({ accepted: true, stopReason: 'end_turn' });
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes autoApprove to desktop.acp.prompt, coalesces burst stream deltas per animation frame, and preserves interrupted tool timeline on cancel (S2-ui, S8-ui, P3-2)', async () => {
    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    let nextRafId = 1;
    const rafMap = new Map<number, FrameRequestCallback>();
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafMap.set(id, cb);
      rafQueue.push(cb);
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      rafMap.delete(id);
    }) as typeof cancelAnimationFrame;
    try {
      const harness = installAcpBridgeMock();
      acpSelectionStore.select({
        agentId: 'grok',
        agentName: 'Grok Build',
        modelOptionId: 'grok-4.7',
        modelName: 'Grok 4.7',
        reasoningEffort: 'high',
        writeApprovalPolicy: 'auto-apply-reversible',
        autoApprove: true,
      });

      const storage = memoryStorage();
      const project = buildReferenceSpikeProject();
      const session = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
      activeContainer = document.createElement('div');
      document.body.append(activeContainer);
      activeRoot = createRoot(activeContainer);

      act(() => {
        activeRoot!.render(
          <AgentPanel
            project={project}
            selectedClipIds={[]}
            playheadUs={0}
            agentContext={buildEditorContext(project)}
            onUndo={() => undefined}
            session={session}
            settings={DEFAULT_AGENT_POLICY}
            storage={storage as never}
            creativeBriefOptedIn
          />,
        );
      });

      typeAndSend(activeContainer, 'Batch edit and render');
      const promptCall = harness.invokeCalls.find((c) => c.channel === 'desktop.acp.prompt')!;
      const payload = promptCall.payload as {
        requestId: string;
        conversationId: string;
        autoApprove?: boolean;
      };
      // S8-ui: autoApprove passed directly on prompt payload.
      expect(payload.autoApprove).toBe(true);

      // S2-ui: burst of 10 streamed tokens inside 1 frame coalesces to 1 leading + 1 trailing flush.
      let storeCommits = 0;
      const unsubCount = acpLiveTurnStore.subscribe(() => {
        storeCommits += 1;
      });
      act(() => {
        for (let i = 0; i < 10; i += 1) {
          harness.emitStream({
            requestId: payload.requestId,
            type: 'part',
            kind: 'text',
            text: `tok${i} `,
          });
        }
      });
      // Only 1 leading flush happened during the burst of 10 tokens!
      expect(storeCommits).toBe(1);
      // Flush scheduled animation frame -> coalesced trailing flush delivers all 10 tokens.
      act(() => {
        for (const [id, cb] of [...rafMap.entries()]) {
          rafMap.delete(id);
          cb(16);
        }
      });
      expect(storeCommits).toBe(2);
      expect(acpLiveTurnStore.getActiveTurn(payload.conversationId)?.text).toBe(
        'tok0 tok1 tok2 tok3 tok4 tok5 tok6 tok7 tok8 tok9 ',
      );
      unsubCount();

      // P3-2: Start a tool and cancel before it finishes -> interrupted tool timeline is preserved in completed turn meta!
      act(() => {
        harness.emitUi({
          kind: 'tool-call',
          conversationId: payload.conversationId,
          requestId: payload.requestId,
          toolCall: {
            callId: 'tc-interrupted-1',
            title: 'Bash',
            status: 'in_progress',
            input: { command: 'node render.mjs' },
          },
        });
      });
      const stopBtn = activeContainer.querySelector<HTMLButtonElement>(
        'button[data-composer-action="stop"]',
      )!;
      act(() => stopBtn.click());

      const snap = acpLiveTurnStore.getSnapshot();
      const savedMetas = Object.values(snap.completedMetaByMessageId);
      expect(savedMetas.length).toBeGreaterThanOrEqual(1);
      const latestMeta = savedMetas[savedMetas.length - 1]!;
      expect(
        latestMeta.timeline?.some((seg) => seg.kind === 'tool' && seg.id === 'tc-interrupted-1'),
      ).toBe(true);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
    }
  });

  it('keeps writeApprovalPolicy separate from autoApprove on desktop.acp.prompt and syncs desktop.acp.set-auto-approve live mid-turn (P1-1, P2-2)', async () => {
    const harness = installAcpBridgeMock();
    // Policy separation: writeApprovalPolicy='auto-apply-reversible' WITHOUT autoApprove=true
    // MUST send autoApprove: false on desktop.acp.prompt while keeping configOverrides.writeApprovalPolicy.
    acpSelectionStore.select({
      agentId: 'grok',
      agentName: 'Grok Build',
      modelOptionId: 'grok-4.7',
      modelName: 'Grok 4.7',
      writeApprovalPolicy: 'auto-apply-reversible',
      autoApprove: false,
    });

    const storage = memoryStorage();
    const project = buildReferenceSpikeProject();
    const session = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
    activeContainer = document.createElement('div');
    document.body.append(activeContainer);
    activeRoot = createRoot(activeContainer);

    act(() => {
      activeRoot!.render(
        <AgentPanel
          project={project}
          selectedClipIds={[]}
          playheadUs={0}
          agentContext={buildEditorContext(project)}
          onUndo={() => undefined}
          session={session}
          settings={DEFAULT_AGENT_POLICY}
          storage={storage as never}
          creativeBriefOptedIn
        />,
      );
    });

    typeAndSend(activeContainer, 'Apply reversible edit');
    const promptCall = harness.invokeCalls.find((c) => c.channel === 'desktop.acp.prompt')!;
    const payload = promptCall.payload as {
      requestId: string;
      conversationId: string;
      autoApprove?: boolean;
      configOverrides?: Record<string, string>;
    };
    expect(payload.autoApprove).toBe(false);
    expect(payload.configOverrides?.writeApprovalPolicy).toBe('auto-apply-reversible');

    // Emit permission request mid-turn and click approval card "Auto Approve" ->
    // MUST invoke desktop.acp.set-auto-approve with { conversationId, enabled: true }.
    act(() => {
      harness.emitUi({
        kind: 'permission-request',
        conversationId: payload.conversationId,
        requestId: payload.requestId,
        permissionId: 'perm-mid-1',
        callId: 'tc-mid-1',
        title: 'joy_edit: clip.add',
        toolKind: 'edit',
      });
    });
    const autoApproveBtn = activeContainer.querySelector<HTMLButtonElement>(
      '.joy-code-approval-actions button.is-auto-approve',
    )!;
    expect(autoApproveBtn).not.toBeNull();
    act(() => autoApproveBtn.click());

    expect(
      harness.invokeCalls
        .filter((c) => c.channel === 'desktop.acp.set-auto-approve')
        .map((c) => c.payload),
    ).toEqual([
      { conversationId: payload.conversationId, enabled: false },
      { conversationId: payload.conversationId, enabled: true },
    ]);

    // Clicking the composer Auto Approve pill mid-turn revokes immediately via desktop.acp.set-auto-approve.
    const composerPill = activeContainer.querySelector<HTMLButtonElement>(
      '[data-testid="joy-auto-approve-pill"]',
    )!;
    expect(composerPill).not.toBeNull();
    act(() => composerPill.click());

    expect(
      harness.invokeCalls
        .filter((c) => c.channel === 'desktop.acp.set-auto-approve')
        .map((c) => c.payload),
    ).toEqual([
      { conversationId: payload.conversationId, enabled: false },
      { conversationId: payload.conversationId, enabled: true },
      { conversationId: payload.conversationId, enabled: false },
    ]);

    // P2-2: loadAcpInstalledAgents forwards { forceRefresh } to desktop.acp.list-agents.
    await loadAcpInstalledAgents(true);
    expect(
      harness.invokeCalls.filter((c) => c.channel === 'desktop.acp.list-agents').at(-1)?.payload,
    ).toEqual({ forceRefresh: true });
  });

  it('BUG-P14-JC-02, BUG-P14-JC-03 & BUG-P14-JC-09: renders hollow off-ring vs active Auto Approve dot & persists across new projects, clamps permission preview to 140px scroll, and clears Working/Stop after turn completion despite history rollback', async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const panelCss = readFileSync(resolve(here, '../AgentPanel.css'), 'utf8');
    const composerCss = readFileSync(resolve(here, './ui/JoyComposer.css'), 'utf8');

    // BUG-P14-JC-03: Command heading, meta, and payload preview are all capped at 140px with overflow-y: auto
    // and actions stay pinned (flex: none).
    expect(panelCss).toMatch(
      /\.joy-code-approval-heading\s*\{[^}]*max-height:\s*140px;[^}]*overflow-y:\s*auto;[^}]*overflow-wrap:\s*anywhere;/s,
    );
    expect(panelCss).toMatch(
      /\.joy-code-approval-meta\s*\{[^}]*max-height:\s*140px;[^}]*overflow-y:\s*auto;[^}]*overflow-wrap:\s*anywhere;/s,
    );
    expect(panelCss).toMatch(
      /\.joy-code-approval-payload\s+pre\s*\{[^}]*max-height:\s*140px;[^}]*overflow-y:\s*auto;[^}]*overflow-wrap:\s*anywhere;/s,
    );
    expect(panelCss).toMatch(/\.joy-code-approval-actions\s*\{[^}]*flex:\s*none;/s);

    // Compact icon-only Auto Approve Shield-! toggle: no yellow dot, neutral off-state matching attach button, instant hover tooltip
    expect(panelCss).not.toContain('.joy-composer-auto-approve-dot');
    expect(composerCss).not.toContain('.joy-composer-auto-approve-dot');
    expect(panelCss).toMatch(
      /\.joy-composer-auto-approve-pill\s*\{[^}]*width:\s*28px;[^}]*height:\s*28px;/s,
    );
    expect(panelCss).toMatch(
      /\.joy-composer-auto-approve-pill::after\s*\{[^}]*content:\s*attr\(data-tooltip\);/s,
    );
    expect(panelCss).toMatch(
      /\.joy-composer-auto-approve-pill:hover::after,\s*\.joy-composer-auto-approve-pill:focus-visible:not\(\[data-joy-pointer-focus\]\)::after\s*\{[^}]*opacity:\s*1;/s,
    );
    expect(composerCss).toMatch(
      /\.joy-composer-auto-approve-pill\.is-off\s*\{[^}]*background:\s*var\(--joy-bg-control\);[^}]*border-color:\s*var\(--joy-border-subtle\);/s,
    );

    // BUG-P14-JC-02: When Auto Approve is already enabled in acpSelectionStore and a brand-new project mounts,
    // AgentPanel MUST immediately forward desktop.acp.set-auto-approve({ conversationId, enabled: true }).
    const harness = installAcpBridgeMock();
    acpSelectionStore.select({
      agentId: 'antigravity',
      agentName: 'Google Antigravity',
      modelOptionId: 'gemini-helium-high',
      modelName: 'Gemini Helium High',
      writeApprovalPolicy: 'auto-apply-reversible',
      autoApprove: true,
    });

    const projectA = { ...buildReferenceSpikeProject(), id: 'proj-p14-jc09' };
    const presenceStore = createAgentPresenceStore();
    const sessionA = new EditorSession(memoryStorage(), projectA, INITIAL_EDITOR_PROJECT);
    let historySeq = 10;
    Object.defineProperty(sessionA, 'historyCursorSequence', {
      get: () => historySeq,
      configurable: true,
    });
    activeContainer = document.createElement('div');
    document.body.appendChild(activeContainer);
    activeRoot = createRoot(activeContainer);
    act(() => {
      activeRoot!.render(
        <AgentPanel
          project={projectA}
          selectedClipIds={[]}
          playheadUs={0}
          agentContext={buildEditorContext(projectA)}
          onUndo={() => undefined}
          session={sessionA}
          settings={DEFAULT_AGENT_POLICY}
          storage={memoryStorage() as never}
          agentPresenceStore={presenceStore}
          creativeBriefOptedIn
        />,
      );
    });

    const initialSyncCalls = harness.invokeCalls.filter(
      (c) => c.channel === 'desktop.acp.set-auto-approve',
    );
    expect(initialSyncCalls.length).toBeGreaterThanOrEqual(1);
    expect(initialSyncCalls.at(-1)?.payload).toMatchObject({ enabled: true });

    const pill = activeContainer.querySelector<HTMLButtonElement>(
      '[data-testid="joy-auto-approve-pill"]',
    )!;
    expect(pill.classList.contains('is-active')).toBe(true);
    expect(pill.getAttribute('aria-pressed')).toBe('true');

    // BUG-P14-JC-09: Start an ACP turn, simulate historyCursorSequence rolling back (e.g. joy_undo
    // or live head reload dropping historyCursorSequence from 10 to 0), then complete the turn.
    // Footer MUST clear Working status + Stop button immediately (never stay stuck!).
    typeAndSend(activeContainer, 'Build scene and export');
    const promptCall = harness.invokeCalls.find((c) => c.channel === 'desktop.acp.prompt')!;
    const payload = promptCall.payload as { requestId: string; conversationId: string };
    expect(presenceStore.getState().status).toBe('active');
    expect(activeContainer.querySelector('[data-agent-action="stop"]')).not.toBeNull();

    // Roll back historyCursorSequence mid-turn before completion
    historySeq = 0;

    act(() => {
      harness.emitStream({
        requestId: payload.requestId,
        type: 'part',
        kind: 'text',
        text: 'Final project report complete.',
      });
    });

    await act(async () => {
      harness.resolvePrompt({ accepted: true, stopReason: 'end_turn' });
      await Promise.resolve();
    });

    expect(presenceStore.getState().status).toBe('completed');
    expect(presenceStore.getState().canStop).toBe(false);
    expect(activeContainer.querySelector('[data-agent-action="stop"]')).toBeNull();
    expect(activeContainer.textContent).toContain('Final project report complete.');
    expect(activeContainer.textContent).not.toContain('Working in Google Antigravity');
  });
});
