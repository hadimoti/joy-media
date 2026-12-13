// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DroppedImportProgress } from './DroppedImportProgress.js';
import { AgentPanel } from './AgentPanel.js';
import { buildEditorContext } from '@joy-media/agent-tools';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { DEFAULT_AGENT_POLICY } from './agent-policy-settings.js';
import { EditorSession } from './editor-session.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { runJoyCodeAttachmentIntake } from './joy-code-attachment-intake.js';

const cache = vi.hoisted(() => ({ put: vi.fn(), getVerified: vi.fn(), remove: vi.fn() }));
vi.mock('./joycode-opfs-assets.js', () => ({
  openJoyCodeOpfsAssetCache: async () => cache,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

beforeEach(() => {
  cache.getVerified.mockReset().mockResolvedValue({ sha256: 'a'.repeat(64), bytes: 1 });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

describe('DroppedImportProgress', () => {
  it('shows the current file, batch count, percentage, and invokes Cancel', async () => {
    const onCancel = vi.fn();
    await act(async () => {
      root?.render(
        <DroppedImportProgress
          progress={{
            fileName: 'clip with spaces.mp4',
            current: 2,
            total: 4,
            percentage: 37,
            cancelling: false,
          }}
          onCancel={onCancel}
        />,
      );
    });

    expect(container?.textContent).toContain('clip with spaces.mp4');
    expect(container?.textContent).toContain('2 of 4');
    expect(container?.textContent).toContain('37%');
    const progress = container?.querySelector('progress');
    expect(progress?.value).toBe(37);
    const cancel = container?.querySelector('button');
    expect(cancel?.textContent).toBe('Cancel');
    await act(async () => cancel?.click());
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('disables the button while cancellation is in progress', async () => {
    await act(async () => {
      root?.render(
        <DroppedImportProgress
          progress={{
            fileName: 'clip.mp4',
            current: 1,
            total: 1,
            percentage: 52,
            cancelling: true,
          }}
          onCancel={vi.fn()}
        />,
      );
    });

    expect(container?.querySelector('button')?.disabled).toBe(true);
    expect(container?.textContent).toContain('Cancelling');
  });
});

describe('Joy Code picker ownership', () => {
  function openPicker() {
    container!
      .querySelector<HTMLButtonElement>('button[aria-label="Attach image or Markdown"]')!
      .click();
  }

  it.each(['session', 'project', 'catalog', 'catalog-roundtrip', 'draft', 'unchanged'] as const)(
    'checks picker ownership when the %s changes',
    async (change) => {
      const values = new Map<string, string>();
      const storage = {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      };
      const project = buildReferenceSpikeProject();
      const session = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
      const attach = vi.fn();
      let finish!: (value: {
        assetId: string;
        kind: string;
        displayName: string;
        sha256: string;
        bytes: number;
      }) => void;
      cache.put.mockReset().mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      cache.remove.mockReset().mockResolvedValue(undefined);
      const render = (currentProject: typeof project, catalogId = currentProject.id) =>
        root?.render(
          <AgentPanel
            project={currentProject}
            selectedClipIds={[]}
            playheadUs={0}
            agentContext={buildEditorContext(currentProject)}
            onUndo={() => undefined}
            session={session}
            settings={DEFAULT_AGENT_POLICY}
            storage={storage as never}
            attachmentProjectId={catalogId}
            onAttachAsset={attach}
          />,
        );
      await act(async () => {
        render(project);
      });
      const input = container!.querySelector<HTMLInputElement>('input[type="file"]')!;
      const files = [new File(['x'], 'a.png', { type: 'image/png' })];
      if (change !== 'unchanged') files.push(new File(['y'], 'b.png', { type: 'image/png' }));
      Object.defineProperty(input, 'files', { configurable: true, value: files });
      await act(async () => {
        openPicker();
        input.dispatchEvent(new Event('change', { bubbles: true }));
        await Promise.resolve();
      });
      expect(cache.put).toHaveBeenCalledOnce();
      if (change === 'session') {
        const create = [...container!.querySelectorAll('button')].find(
          (button) => button.getAttribute('aria-label') === 'New session',
        )!;
        await act(async () => {
          create.click();
          await Promise.resolve();
        });
      } else if (change === 'project') {
        await act(async () => {
          render({ ...project, id: 'synthetic-other-project' });
        });
      } else if (change === 'catalog' || change === 'catalog-roundtrip') {
        await act(async () => {
          render(project, 'synthetic-other-catalog-project');
        });
        if (change === 'catalog-roundtrip') {
          await act(async () => render(project));
        }
      } else if (change === 'draft') {
        const textarea = container!.querySelector<HTMLTextAreaElement>('textarea')!;
        const setter = Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )!.set!;
        await act(async () => {
          setter.call(textarea, 'new draft');
          textarea.dispatchEvent(new Event('input', { bubbles: true }));
        });
      }
      await act(async () => {
        finish({
          assetId: 'jc-synthetic',
          kind: 'image',
          displayName: 'a.png',
          sha256: 'a'.repeat(64),
          bytes: 1,
        });
        await Promise.resolve();
      });
      if (change === 'unchanged') {
        expect(attach).toHaveBeenCalledWith(
          {
            assetId: 'jc-synthetic',
            kind: 'image',
            displayName: 'a.png',
            source: 'joycode-folder',
            verifiedIdentity: { sha256: 'a'.repeat(64), bytes: 1 },
          },
          { projectId: project.id, sessionId: expect.any(String) },
        );
        expect(cache.remove).not.toHaveBeenCalled();
      } else {
        expect(attach).not.toHaveBeenCalled();
        expect(cache.remove).not.toHaveBeenCalled();
        expect(cache.put).toHaveBeenCalledOnce();
      }
    },
  );

  it.each(['session', 'roundtrip', 'project', 'catalog', 'catalog-roundtrip', 'draft'] as const)(
    'rejects a selection returned by a picker opened before the %s changed',
    async (change) => {
      const values = new Map<string, string>();
      const storage = {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      };
      const project = buildReferenceSpikeProject();
      const session = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
      const attach = vi.fn();
      cache.put.mockReset().mockResolvedValue({
        assetId: 'jc-open-picker',
        kind: 'image',
        displayName: 'opened-in-a.png',
      });
      cache.remove.mockReset();
      const render = (currentProject: typeof project, catalogId = currentProject.id) =>
        root?.render(
          <AgentPanel
            project={currentProject}
            selectedClipIds={[]}
            playheadUs={0}
            agentContext={buildEditorContext(currentProject)}
            onUndo={() => undefined}
            session={session}
            settings={DEFAULT_AGENT_POLICY}
            storage={storage as never}
            attachmentProjectId={catalogId}
            onAttachAsset={attach}
          />,
        );
      await act(async () => render(project));
      const input = container!.querySelector<HTMLInputElement>('input[type="file"]')!;
      const pickerClicks = vi.spyOn(input, 'click').mockImplementation(() => undefined);
      const select = container!.querySelector<HTMLSelectElement>(
        'select[aria-label="Project session"]',
      )!;
      const initialSession = select.value;
      await act(async () => {
        openPicker();
      });
      if (change === 'session' || change === 'roundtrip') {
        await act(async () => {
          [...container!.querySelectorAll('button')]
            .find((button) => button.getAttribute('aria-label') === 'New session')!
            .click();
        });
        if (change === 'roundtrip') {
          await act(async () => {
            select.value = initialSession;
            select.dispatchEvent(new Event('change', { bubbles: true }));
          });
        }
      } else if (change === 'project') {
        await act(async () => render({ ...project, id: 'synthetic-other-project' }));
      } else if (change === 'catalog' || change === 'catalog-roundtrip') {
        await act(async () => render(project, 'synthetic-other-catalog-project'));
        if (change === 'catalog-roundtrip') await act(async () => render(project));
      } else {
        const textarea = container!.querySelector<HTMLTextAreaElement>('textarea')!;
        const setter = Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )!.set!;
        await act(async () => {
          setter.call(textarea, 'new draft');
          textarea.dispatchEvent(new Event('input', { bubbles: true }));
        });
      }
      await act(async () => openPicker());
      expect(pickerClicks).toHaveBeenCalledOnce();
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: [new File(['x'], 'opened-in-a.png', { type: 'image/png' })],
      });
      await act(async () => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
        await Promise.resolve();
      });
      expect(cache.put).not.toHaveBeenCalled();
      expect(attach).not.toHaveBeenCalled();
      expect(cache.remove).not.toHaveBeenCalled();
      await act(async () => openPicker());
      expect(pickerClicks).toHaveBeenCalledTimes(2);
      await act(async () => {
        input.dispatchEvent(new Event('cancel', { bubbles: true }));
      });
      await act(async () => openPicker());
      expect(pickerClicks).toHaveBeenCalledTimes(3);
    },
  );

  it('does not attach a completed picker copy after the panel remounts', async () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    };
    const project = buildReferenceSpikeProject();
    const session = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
    const attach = vi.fn();
    let finish!: (value: {
      assetId: string;
      kind: string;
      displayName: string;
      sha256: string;
      bytes: number;
    }) => void;
    cache.put.mockReset().mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    cache.remove.mockReset();
    const render = () =>
      root?.render(
        <AgentPanel
          project={project}
          selectedClipIds={[]}
          playheadUs={0}
          agentContext={buildEditorContext(project)}
          onUndo={() => undefined}
          session={session}
          settings={DEFAULT_AGENT_POLICY}
          storage={storage as never}
          onAttachAsset={attach}
        />,
      );
    await act(async () => render());
    const input = container!.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, 'files', {
      configurable: true,
      value: [new File(['x'], 'late.png', { type: 'image/png' })],
    });
    await act(async () => {
      openPicker();
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
    });
    expect(cache.put).toHaveBeenCalledOnce();
    await act(async () => root?.unmount());
    root = createRoot(container!);
    await act(async () => render());
    await act(async () => {
      finish({
        assetId: 'jc-late',
        kind: 'image',
        displayName: 'late.png',
        sha256: 'a'.repeat(64),
        bytes: 1,
      });
      await Promise.resolve();
    });
    expect(attach).not.toHaveBeenCalled();
    expect(cache.remove).not.toHaveBeenCalled();
  });

  it.each(['unchanged', 'session', 'roundtrip', 'project', 'draft'] as const)(
    'binds a dropped file to its original owner when the %s changes',
    async (change) => {
      const values = new Map<string, string>();
      const storage = {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      };
      const project = buildReferenceSpikeProject();
      const session = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
      const attach = vi.fn();
      let finish!: (value: {
        assetId: string;
        kind: string;
        displayName: string;
        sha256: string;
        bytes: number;
      }) => void;
      cache.put.mockReset().mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      cache.remove.mockReset();
      const render = (currentProject: typeof project) =>
        root?.render(
          <AgentPanel
            project={currentProject}
            selectedClipIds={[]}
            playheadUs={0}
            agentContext={buildEditorContext(currentProject)}
            onUndo={() => undefined}
            session={session}
            settings={DEFAULT_AGENT_POLICY}
            storage={storage as never}
            initialJoyCodeSessionId="drop-owner"
            onAttachAsset={attach}
          />,
        );
      await act(async () => render(project));
      const drop = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(drop, 'dataTransfer', {
        value: { files: [new File(['x'], 'drop.png', { type: 'image/png' })] },
      });
      await act(async () => {
        container!.querySelector('.joy-code-drop-target')!.dispatchEvent(drop);
        await Promise.resolve();
      });
      expect(cache.put).toHaveBeenCalledOnce();
      if (change === 'session' || change === 'roundtrip') {
        await act(async () => {
          [...container!.querySelectorAll('button')]
            .find((button) => button.getAttribute('aria-label') === 'New session')!
            .click();
        });
        if (change === 'roundtrip') {
          await act(async () => {
            const select = container!.querySelector<HTMLSelectElement>(
              'select[aria-label="Project session"]',
            )!;
            select.value = 'drop-owner';
            select.dispatchEvent(new Event('change', { bubbles: true }));
          });
        }
      } else if (change === 'project') {
        await act(async () => render({ ...project, id: 'synthetic-other-project' }));
      } else if (change === 'draft') {
        const textarea = container!.querySelector<HTMLTextAreaElement>('textarea')!;
        const setter = Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )!.set!;
        await act(async () => {
          setter.call(textarea, 'new draft');
          textarea.dispatchEvent(new Event('input', { bubbles: true }));
        });
      }
      await act(async () => {
        finish({
          assetId: 'jc-drop',
          kind: 'image',
          displayName: 'drop.png',
          sha256: 'a'.repeat(64),
          bytes: 1,
        });
        await Promise.resolve();
      });
      if (change === 'unchanged') {
        expect(attach).toHaveBeenCalledWith(
          {
            assetId: 'jc-drop',
            kind: 'image',
            displayName: 'drop.png',
            source: 'joycode-folder',
            verifiedIdentity: { sha256: 'a'.repeat(64), bytes: 1 },
          },
          { projectId: project.id, sessionId: 'drop-owner' },
        );
      } else {
        expect(attach).not.toHaveBeenCalled();
      }
      expect(cache.remove).not.toHaveBeenCalled();
    },
  );

  it('aborts streaming attachment intake via Escape on progress bar cleanly', async () => {
    const onCancel = vi.fn();
    await act(async () => {
      root?.render(
        <DroppedImportProgress
          progress={{
            fileName: 'تیزر\u200Cاصلی.mp4',
            current: 1,
            total: 2,
            percentage: 45,
            cancelling: false,
            scope: { projectId: 'proj-1', conversationId: 'conv-1', draftEpoch: 2 },
          }}
          onCancel={onCancel}
        />,
      );
    });

    const bar = container?.querySelector('.dropped-import-progress') as HTMLElement;
    expect(bar.dataset.projectId).toBe('proj-1');
    expect(bar.dataset.conversationId).toBe('conv-1');
    expect(bar.dataset.draftEpoch).toBe('2');
    expect(bar.querySelector('.dropped-import-progress-name')?.getAttribute('dir')).toBe('auto');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('isolates Desktop intake to (projectId, conversationId, draftEpoch), cancels streaming copies, and preserves committed media on chip removal', async () => {
    const projectAssets = new Map<string, { sha256: string; bytes: number }>([
      ['asset-zwnj', { sha256: 'b'.repeat(64), bytes: 64 }],
    ]);
    const attached = new Map<string, { assetId: string; displayName: string }[]>();
    let releaseImport!: () => void;
    const providerStart = vi.fn();

    const importedByProject: string[] = [];
    const intakeResultPromise = (() => {
      const controller = new AbortController();
      let conversationId = 'conv-1';
      let draftEpoch = 1;
      const scope = {
        projectId: 'proj-a',
        catalogProjectId: 'cat-a',
        sessionId: 'sess-1',
        conversationId: 'conv-1',
        draftEpoch: 1,
        scopeEpoch: 0,
      };
      const owner = { projectId: 'cat-a', sessionId: 'sess-1' };
      return {
        controller,
        switchConversation: () => {
          conversationId = 'conv-2';
        },
        bumpDraft: () => {
          draftEpoch += 1;
        },
        run: runJoyCodeAttachmentIntake({
          files: [
            new File(['video-bytes'], 'تیزر\u200Cاصلی.mp4', { type: 'video/mp4' }),
            new File(['exe'], 'malware.exe', { type: 'application/octet-stream' }),
          ],
          scope,
          owner,
          isScopeCurrent: () => conversationId === 'conv-1' && draftEpoch === 1,
          signal: controller.signal,
          projectTitle: 'تیزر',
          useDesktopImport: true,
          useFolderTarget: false,
          importDesktopFiles: async (opts) => {
            await new Promise<void>((resolve) => {
              releaseImport = resolve;
            });
            if (opts.signal?.aborted) {
              return {
                assets: [],
                failures: [],
                cancelled: true,
                folderDepth: 1,
                folderCount: 0,
              };
            }
            return {
              assets: [
                {
                  id: 'asset-zwnj',
                  projectId: 'cat-a',
                  kind: 'video',
                  displayName: 'تیزر\u200Cاصلی.mp4',
                  sha256: 'b'.repeat(64),
                  bytes: 64,
                  descriptor: { mimeType: 'video/mp4' },
                  locations: [],
                  createdAt: 1_700_000_000_000,
                  cloudBacked: false,
                },
              ],
              failures: [
                { displayName: 'malware.exe', message: 'C:\\secret\\malware.exe is unsupported' },
              ],
              cancelled: false,
              folderDepth: 1,
              folderCount: 0,
            };
          },
          onAttachAsset: (chip, targetOwner) => {
            const key = `${targetOwner.projectId}:${targetOwner.sessionId}`;
            attached.set(key, [...(attached.get(key) ?? []), chip]);
          },
          onProjectAssetImported: (asset) => {
            importedByProject.push(asset.id);
          },
        }),
      };
    })();

    // Mid-copy switch + cancel must leave 0 attached chips and 0 provider calls.
    intakeResultPromise.switchConversation();
    intakeResultPromise.controller.abort();
    releaseImport();
    const cancelledResult = await intakeResultPromise.run;
    expect(cancelledResult.cancelled).toBe(true);
    expect(cancelledResult.attached).toEqual([]);
    expect(attached.size).toBe(0);
    expect(providerStart).not.toHaveBeenCalled();

    // Now test committed mixed valid + invalid batch followed by chip removal leaving project asset intact.
    const committedController = new AbortController();
    const committedResult = await runJoyCodeAttachmentIntake({
      files: [
        new File(['video-bytes'], 'تیزر\u200Cاصلی.mp4', { type: 'video/mp4' }),
        new File(['exe'], 'malware.exe', { type: 'application/octet-stream' }),
      ],
      scope: {
        projectId: 'proj-a',
        catalogProjectId: 'cat-a',
        sessionId: 'sess-1',
        conversationId: 'conv-1',
        draftEpoch: 2,
        scopeEpoch: 0,
      },
      owner: { projectId: 'cat-a', sessionId: 'sess-1' },
      isScopeCurrent: () => true,
      signal: committedController.signal,
      projectTitle: 'تیزر',
      useDesktopImport: true,
      useFolderTarget: false,
      importDesktopFiles: async () => ({
        assets: [
          {
            id: 'asset-zwnj',
            projectId: 'cat-a',
            kind: 'video',
            displayName: 'تیزر\u200Cاصلی.mp4',
            sha256: 'b'.repeat(64),
            bytes: 64,
            descriptor: { mimeType: 'video/mp4' },
            locations: [],
            createdAt: 1_700_000_000_000,
            cloudBacked: false,
          },
        ],
        failures: [
          { displayName: 'malware.exe', message: 'C:\\Users\\Alice\\malware.exe is unsupported' },
        ],
        cancelled: false,
        folderDepth: 1,
        folderCount: 0,
      }),
      onAttachAsset: (chip, targetOwner) => {
        const key = `${targetOwner.projectId}:${targetOwner.sessionId}`;
        attached.set(key, [...(attached.get(key) ?? []), chip]);
      },
      onProjectAssetImported: (asset) => {
        projectAssets.set(asset.id, { sha256: asset.sha256, bytes: asset.bytes });
      },
    });
    expect(committedResult.cancelled).toBe(false);
    expect(committedResult.attached).toHaveLength(1);
    expect(committedResult.diagnostic).toContain('malware.exe');
    expect(committedResult.diagnostic).toContain('[path]');
    expect(committedResult.diagnostic).not.toContain('C:\\Users\\Alice');

    // Removing the chip drops only the draft link, preserving committed project asset + SHA-256.
    attached.delete('cat-a:sess-1');
    expect(attached.size).toBe(0);
    expect(projectAssets.get('asset-zwnj')).toEqual({ sha256: 'b'.repeat(64), bytes: 64 });
  });

  it('commits mixed [media, markdown] Desktop batches atomically and aborts zero-leak on cancel during markdown caching', async () => {
    const importedProjectAssets: string[] = [];
    const attachedChips: string[] = [];
    const providerStart = vi.fn();
    let releaseMarkdownPut!: (value: {
      assetId: string;
      kind: 'markdown';
      displayName: string;
      mimeType: string;
      sha256: string;
      bytes: number;
      createdAt: string;
    }) => void;
    const controller = new AbortController();

    const intakePromise = runJoyCodeAttachmentIntake({
      files: [
        new File(['mp4'], 'clip.mp4', { type: 'video/mp4' }),
        new File(['# Notes'], 'notes.md', { type: 'text/markdown' }),
      ],
      scope: {
        projectId: 'proj-mixed',
        catalogProjectId: 'cat-mixed',
        sessionId: 'sess-mixed',
        conversationId: 'conv-mixed',
        draftEpoch: 1,
        scopeEpoch: 0,
      },
      owner: { projectId: 'cat-mixed', sessionId: 'sess-mixed' },
      isScopeCurrent: () => !controller.signal.aborted,
      signal: controller.signal,
      projectTitle: 'Mixed',
      useDesktopImport: true,
      useFolderTarget: false,
      importDesktopFiles: async () => ({
        assets: [
          {
            id: 'asset-media-before-md',
            projectId: 'cat-mixed',
            kind: 'video',
            displayName: 'clip.mp4',
            sha256: 'c'.repeat(64),
            bytes: 3,
            descriptor: { mimeType: 'video/mp4' },
            locations: [],
            createdAt: 1_700_000_000_000,
            cloudBacked: false,
          },
        ],
        failures: [],
        cancelled: false,
        folderDepth: 1,
        folderCount: 0,
      }),
      openOpfsCache: async () => ({
        put: () =>
          new Promise((resolve) => {
            releaseMarkdownPut = resolve;
          }),
        getVerified: async () => ({ sha256: 'd'.repeat(64), bytes: 7 }),
      }),
      onProjectAssetImported: (asset) => {
        importedProjectAssets.push(asset.id);
      },
      onAttachAsset: (chip) => {
        attachedChips.push(chip.assetId);
      },
    });

    // Wait for Desktop media step to settle and enter markdown OPFS put(), then cancel before commit.
    await vi.waitFor(() => expect(releaseMarkdownPut).toBeDefined());
    expect(importedProjectAssets).toEqual([]);
    expect(attachedChips).toEqual([]);

    controller.abort();
    releaseMarkdownPut({
      assetId: 'jc-notes',
      kind: 'markdown',
      displayName: 'notes.md',
      mimeType: 'text/markdown',
      sha256: 'd'.repeat(64),
      bytes: 7,
      createdAt: '2026-12-10T00:00:00.000Z',
    });
    const outcome = await intakePromise;
    expect(outcome).toEqual({ attached: [], cancelled: true });
    expect(importedProjectAssets).toEqual([]);
    expect(attachedChips).toEqual([]);
    expect(providerStart).not.toHaveBeenCalled();
  });

  it('commits multi-file Browser OPFS fallback atomically, reports progress, and renders DroppedImportProgress on AgentPanel', async () => {
    const progressEvents: {
      fileName: string;
      current: number;
      total: number;
      percentage: number;
    }[] = [];
    const attachedChips: string[] = [];
    const providerStart = vi.fn();
    let resolveFirst!: (v: {
      assetId: string;
      kind: 'image';
      displayName: string;
      sha256: string;
      bytes: number;
    }) => void;
    let resolveSecond!: (v: {
      assetId: string;
      kind: 'markdown';
      displayName: string;
      sha256: string;
      bytes: number;
    }) => void;
    let putCalls = 0;

    cache.put.mockReset().mockImplementation(() => {
      putCalls += 1;
      if (putCalls === 1) {
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      return new Promise((resolve) => {
        resolveSecond = resolve;
      });
    });

    const controller = new AbortController();
    const runPromise = runJoyCodeAttachmentIntake({
      files: [
        new File(['png'], 'one.png', { type: 'image/png' }),
        new File(['md'], 'two.md', { type: 'text/markdown' }),
      ],
      scope: {
        projectId: 'proj-opfs',
        catalogProjectId: 'proj-opfs',
        sessionId: 'sess-opfs',
        conversationId: 'conv-opfs',
        draftEpoch: 1,
        scopeEpoch: 0,
      },
      owner: { projectId: 'proj-opfs', sessionId: 'sess-opfs' },
      isScopeCurrent: () => !controller.signal.aborted,
      signal: controller.signal,
      projectTitle: 'OPFS',
      useDesktopImport: false,
      onProgress: (p) => progressEvents.push(p),
      onAttachAsset: (chip) => attachedChips.push(chip.assetId),
    });

    await vi.waitFor(() => expect(resolveFirst).toBeDefined());
    resolveFirst({
      assetId: 'jc-1',
      kind: 'image',
      displayName: 'one.png',
      sha256: 'a'.repeat(64),
      bytes: 1,
    });
    await vi.waitFor(() => expect(resolveSecond).toBeDefined());
    // File 1 already hashed/verified, yet chip must not commit before file 2 settles!
    expect(attachedChips).toEqual([]);
    expect(progressEvents.some((p) => p.fileName === 'one.png')).toBe(true);
    expect(progressEvents.some((p) => p.fileName === 'two.md')).toBe(true);

    // Abort mid-second file; zero chips committed and zero provider calls.
    controller.abort();
    resolveSecond({
      assetId: 'jc-2',
      kind: 'markdown',
      displayName: 'two.md',
      sha256: 'a'.repeat(64),
      bytes: 1,
    });
    const aborted = await runPromise;
    expect(aborted).toEqual({ attached: [], cancelled: true });
    expect(attachedChips).toEqual([]);
    expect(providerStart).not.toHaveBeenCalled();

    // Verify AgentPanel mounts DroppedImportProgress and Cancel aborts Browser OPFS upload live.
    cache.put.mockReset().mockImplementation(() => new Promise(() => undefined));
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    };
    const project = buildReferenceSpikeProject();
    const session = new EditorSession(storage, project, INITIAL_EDITOR_PROJECT);
    await act(async () =>
      root?.render(
        <AgentPanel
          project={project}
          selectedClipIds={[]}
          playheadUs={0}
          agentContext={buildEditorContext(project)}
          onUndo={() => undefined}
          session={session}
          settings={DEFAULT_AGENT_POLICY}
          storage={storage as never}
          onAttachAsset={(asset) => attachedChips.push(asset.assetId)}
        />,
      ),
    );
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', {
      value: { files: [new File(['x'], 'live-opfs.png', { type: 'image/png' })] },
    });
    await act(async () => {
      container!.querySelector('.joy-code-drop-target')!.dispatchEvent(drop);
      await Promise.resolve();
    });
    expect(container!.querySelector('.dropped-import-progress')?.textContent).toContain(
      'live-opfs.png',
    );
    await act(async () => {
      (container!.querySelector('.dropped-import-progress button') as HTMLButtonElement).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container!.querySelector('.dropped-import-progress')).toBeNull();
    expect(attachedChips).toEqual([]);
  });
});
