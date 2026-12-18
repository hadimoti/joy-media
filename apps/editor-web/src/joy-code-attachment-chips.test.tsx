// @vitest-environment jsdom
import { act, useMemo, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildEditorContext } from '@joy-media/agent-tools';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { AgentPanel } from './AgentPanel.js';
import { AssetLibraryPanel } from './AssetLibraryPanel.js';
import { BrowserControlPlaneClient, type BrowserAsset } from './control-plane-client.js';
import { DEFAULT_AGENT_POLICY } from './agent-policy-settings.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorSession } from './editor-session.js';
import {
  useJoyCodeAttachmentChips,
  type JoyCodeAttachmentOwner,
} from './joy-code-attachment-chips.js';

const cache = vi.hoisted(() => ({ put: vi.fn(), getVerified: vi.fn(), remove: vi.fn() }));
vi.mock('./joycode-opfs-assets.js', () => ({
  openJoyCodeOpfsAssetCache: async () => cache,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const values = new Map<string, string>();
const storage = {
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => values.set(key, value),
  removeItem: (key: string) => values.delete(key),
};
const asset: BrowserAsset = {
  id: `joylib-${'a'.repeat(64)}`,
  projectId: 'library-project',
  kind: 'image',
  displayName: 'library.png',
  sha256: 'a'.repeat(64),
  bytes: 3,
  descriptor: { mimeType: 'image/png' },
  createdAt: 1,
  cloudBacked: false,
};

function Harness({
  projectId,
  timelineId = projectId,
  denyAttachments = false,
  startClosed = false,
}: {
  projectId: string;
  timelineId?: string;
  denyAttachments?: boolean;
  startClosed?: boolean;
}) {
  const project = useMemo(
    () => ({ ...buildReferenceSpikeProject(), id: timelineId }),
    [timelineId],
  );
  const session = useMemo(
    () => new EditorSession(storage, project, INITIAL_EDITOR_PROJECT),
    [project],
  );
  const chips = useJoyCodeAttachmentChips();
  const [owner, setOwner] = useState<JoyCodeAttachmentOwner | undefined>(
    startClosed ? { projectId, sessionId: 'shared-session' } : undefined,
  );
  const [panelOpen, setPanelOpen] = useState(!startClosed);
  return (
    <>
      <AssetLibraryPanel
        projectId={projectId}
        storage={storage}
        onEditWithAi={(item) => {
          if (denyAttachments || owner === undefined || owner.projectId !== projectId) return false;
          chips.attach(item, owner);
          setPanelOpen(true);
          return true;
        }}
      />
      <output data-testid="owned-chips" hidden>
        {JSON.stringify(owner === undefined ? [] : chips.get(owner))}
      </output>
      {panelOpen && (
        <AgentPanel
          project={project}
          selectedClipIds={[]}
          playheadUs={0}
          agentContext={buildEditorContext(project)}
          onUndo={() => undefined}
          session={session}
          settings={DEFAULT_AGENT_POLICY}
          storage={storage as never}
          initialJoyCodeSessionId="shared-session"
          attachmentProjectId={projectId}
          onJoyCodeAttachmentOwnerChange={setOwner}
          attachedAssetsForOwner={chips.get}
          onAttachAsset={chips.attach}
          onDetachAsset={chips.detach}
        />
      )}
    </>
  );
}

let container: HTMLDivElement;
let root: Root;
let priorBridge: PropertyDescriptor | undefined;

beforeEach(() => {
  values.clear();
  cache.remove.mockClear();
  cache.put.mockReset();
  cache.getVerified.mockReset();
  priorBridge = Object.getOwnPropertyDescriptor(window, 'joyDesktop');
  Object.defineProperty(window, 'joyDesktop', {
    configurable: true,
    value: {
      channels: [],
      invoke: vi.fn(async (channel: string) =>
        channel === 'desktop.asset-library.get-catalog' ? { assets: [asset] } : undefined,
      ),
    },
  });
  vi.spyOn(BrowserControlPlaneClient.prototype, 'derivatives').mockResolvedValue([]);
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected network request')));
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  if (priorBridge === undefined) Reflect.deleteProperty(window, 'joyDesktop');
  else Object.defineProperty(window, 'joyDesktop', priorBridge);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function button(label: string) {
  return [...container.querySelectorAll('button')].find(
    (item) => (item.getAttribute('aria-label') ?? item.textContent) === label,
  )!;
}

function selectSession(id: string) {
  const select = container.querySelector<HTMLSelectElement>(
    'select[aria-label="Project session"]',
  )!;
  select.value = id;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

function chipsText() {
  return container.querySelector('[aria-label="Attached media"]')?.textContent ?? '';
}

async function addFromLibrary() {
  const card = container.querySelector<HTMLElement>(`[data-asset-id="${asset.id}"]`);
  expect(card).not.toBeNull();
  await act(async () => {
    card!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  });
  const menu = document.body.querySelector('[role="menu"]');
  expect(menu).not.toBeNull();
  const edit = [...menu!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (item) => item.textContent?.trim() === 'Edit with AI',
  );
  expect(edit).toBeDefined();
  await act(async () => edit!.click());
}

describe('Joy Code attachment chips', () => {
  it('binds cached identity to its session while library chips remain unverified', async () => {
    const meta = {
      assetId: 'jc-import',
      kind: 'markdown',
      displayName: 'note.md',
      sha256: 'b'.repeat(64),
      bytes: 5,
    };
    cache.put.mockResolvedValue(meta);
    cache.getVerified.mockResolvedValue({
      blob: new Blob(['hello']),
      sha256: meta.sha256,
      bytes: meta.bytes,
    });
    await act(async () => root.render(<Harness projectId="project-a" />));
    await addFromLibrary();
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', {
      value: { files: [new File(['hello'], 'note.md')], getData: () => '' },
    });
    await act(async () => container.querySelector('.joy-code-drop-target')!.dispatchEvent(drop));
    const owned = () =>
      JSON.parse(container.querySelector('[data-testid="owned-chips"]')!.textContent!);
    expect(owned()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          assetId: meta.assetId,
          verifiedIdentity: { sha256: meta.sha256, bytes: 5 },
        }),
        expect.objectContaining({ displayName: 'library.png' }),
      ]),
    );
    expect(
      owned().find((item: { displayName: string }) => item.displayName === 'library.png')
        .verifiedIdentity,
    ).toBeUndefined();
    await act(async () => button('New session').click());
    expect(owned()).toEqual([]);
    await act(async () => selectSession('shared-session'));
    expect(
      owned().find((item: { assetId: string }) => item.assetId === meta.assetId).verifiedIdentity,
    ).toEqual({ sha256: meta.sha256, bytes: 5 });
  });

  it('rejects a cached identity that differs from the import', async () => {
    cache.put.mockResolvedValue({
      assetId: 'jc-import',
      kind: 'markdown',
      displayName: 'note.md',
      sha256: 'b'.repeat(64),
      bytes: 5,
    });
    cache.getVerified.mockResolvedValue({
      blob: new Blob(['hello']),
      sha256: 'c'.repeat(64),
      bytes: 5,
    });
    await act(async () => root.render(<Harness projectId="project-a" />));
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', {
      value: { files: [new File(['hello'], 'note.md')], getData: () => '' },
    });
    await act(async () => container.querySelector('.joy-code-drop-target')!.dispatchEvent(drop));
    expect(chipsText()).not.toContain('note.md');
    expect(cache.remove).not.toHaveBeenCalled();
  });

  it('does not attach when the session changes during verification', async () => {
    const meta = {
      assetId: 'jc-import',
      kind: 'markdown',
      displayName: 'note.md',
      sha256: 'b'.repeat(64),
      bytes: 5,
    };
    cache.put.mockResolvedValue(meta);
    let finish!: (result: { sha256: string; bytes: number }) => void;
    cache.getVerified.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await act(async () => root.render(<Harness projectId="project-a" />));
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', {
      value: { files: [new File(['hello'], 'note.md')], getData: () => '' },
    });
    await act(async () => container.querySelector('.joy-code-drop-target')!.dispatchEvent(drop));
    expect(cache.getVerified).toHaveBeenCalledWith(meta.assetId);
    await act(async () => button('New session').click());
    await act(async () => finish({ sha256: meta.sha256, bytes: meta.bytes }));
    expect(chipsText()).not.toContain('note.md');
    await act(async () => selectSession('shared-session'));
    expect(chipsText()).not.toContain('note.md');
    expect(cache.remove).not.toHaveBeenCalled();
  });
  it('isolates library attachments by session, restores them on return, and detaches only the owner', async () => {
    await act(async () => root.render(<Harness projectId="project-a" />));
    await addFromLibrary();
    expect(chipsText()).toContain('library.png');
    await act(async () => button('New session').click());
    const second = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Project session"]',
    )!.value;
    expect(second).not.toBe('shared-session');
    expect(chipsText()).not.toContain('library.png');
    await act(async () => {
      container.querySelector<HTMLInputElement>('input[aria-label="Select library.png"]')!.click();
    });
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Edit selected with AI"]')!
        .click(),
    );
    await act(async () => selectSession('shared-session'));
    expect(chipsText()).toContain('library.png');
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Detach library.png"]')!
        .click(),
    );
    expect(chipsText()).not.toContain('library.png');
    expect(cache.remove).not.toHaveBeenCalled();
    await act(async () => selectSession(second));
    expect(chipsText()).toContain('library.png');
  });

  it('keeps the same session ID separate across projects and drops chips when the editor unmounts', async () => {
    await act(async () =>
      root.render(<Harness projectId="project-a" timelineId="shared-timeline" />),
    );
    await addFromLibrary();
    await act(async () =>
      root.render(<Harness projectId="project-b" timelineId="shared-timeline" />),
    );
    expect(
      container.querySelector<HTMLSelectElement>('select[aria-label="Project session"]')!.value,
    ).toBe('shared-session');
    expect(chipsText()).not.toContain('library.png');
    await act(async () =>
      root.render(<Harness projectId="project-a" timelineId="shared-timeline" />),
    );
    expect(chipsText()).toContain('library.png');
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () =>
      root.render(<Harness projectId="project-a" timelineId="shared-timeline" />),
    );
    expect(chipsText()).not.toContain('library.png');
  });

  it('reports an unavailable owner instead of claiming the library item was added', async () => {
    await act(async () => root.render(<Harness projectId="project-a" denyAttachments />));
    await addFromLibrary();
    expect(chipsText()).toBe('');
    expect(container.textContent).toContain('Open Joy Code and wait for its session');
    expect(container.textContent).not.toContain('added to the current Joy Code draft');
  });

  it('shows the library item when Joy Code is opened for the first time', async () => {
    await act(async () => root.render(<Harness projectId="project-a" startClosed />));
    expect(container.querySelector('[aria-label="Project session"]')).toBeNull();
    await addFromLibrary();
    expect(chipsText()).toContain('library.png');
  });

  it('keeps a dropped library asset in the session that received it', async () => {
    await act(async () => root.render(<Harness projectId="project-a" />));
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', {
      value: {
        files: [],
        getData: (type: string) =>
          type === 'application/x-joy-media-asset'
            ? JSON.stringify({ assetId: 'dragged', kind: 'image', displayName: 'dragged.png' })
            : '',
      },
    });
    await act(async () => container.querySelector('.joy-code-drop-target')!.dispatchEvent(drop));
    expect(chipsText()).toContain('dragged.png');
    await act(async () => button('New session').click());
    expect(chipsText()).not.toContain('dragged.png');
    await act(async () => selectSession('shared-session'));
    expect(chipsText()).toContain('dragged.png');
  });
});
