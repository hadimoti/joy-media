// @vitest-environment jsdom
// @vitest-environment-options {"url":"joy-media-app://renderer/"}
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ASSET_LIBRARY_CHANGED_EVENT, AssetLibraryPanel } from './AssetLibraryPanel.js';
import {
  assetIdentityActionKey,
  buildAssetCatalogSnapshot,
  createAssetIdentityToken,
  createAsyncAssetActionGuard,
  isSafeWitnessToken,
  readJoyCodeAssetAttachmentIdentity,
  reconcileRootAwareSelection,
  resolveRootAwareAssetAction,
  validateAssetIdentity,
} from './asset-library-identity.js';
import { assetLibraryItemKey, indexAssetLibraryCatalogs } from './asset-library-state.js';
import type { BrowserAsset } from './control-plane-client.js';
import {
  registerEditorPointerDndRoot,
  type EditorPointerDragPayload,
} from './editor-pointer-dnd.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const sharedBytes = new TextEncoder().encode('identical-media-bytes');
const sharedSha256 = 'a'.repeat(64);
const sharedAssetId = `joylib-${sharedSha256}`;

function makeDuplicateAsset(displayName: string, kind: 'video' | 'image' = 'video'): BrowserAsset {
  return {
    id: sharedAssetId,
    projectId: '',
    kind,
    displayName,
    sha256: sharedSha256,
    bytes: sharedBytes.byteLength,
    descriptor: { mimeType: kind === 'video' ? 'video/mp4' : 'image/png' },
    relativePath: `${kind}/${sharedAssetId}`,
    createdAt: 100,
    cloudBacked: false,
  };
}

const primaryRoot = 'C:/library-alpha';
const secondaryRoot = 'C:/library-beta';
const primaryAsset = makeDuplicateAsset('Alpha Take.mp4');
const secondaryAsset = makeDuplicateAsset('Beta Take.mp4');

describe('asset-library-identity (1B-02 pure identity & security contracts)', () => {
  it('keeps identical-bytes items in two roots distinct and never substitutes across root removal', () => {
    const itemsBefore = indexAssetLibraryCatalogs([
      { source: { root: primaryRoot, witness: 'witness-alpha-1' }, assets: [primaryAsset] },
      { source: { root: secondaryRoot, witness: 'witness-beta-1' }, assets: [secondaryAsset] },
    ]);
    const snapBefore = buildAssetCatalogSnapshot({
      projectId: 'proj-1',
      projectGeneration: 1,
      catalogGeneration: 1,
      primaryRoot,
      primaryWitness: 'witness-alpha-1',
      items: itemsBefore,
    });

    const alphaToken = createAssetIdentityToken(itemsBefore[0]!, snapBefore);
    const betaToken = createAssetIdentityToken(itemsBefore[1]!, snapBefore);
    expect(alphaToken.itemKey).not.toBe(betaToken.itemKey);
    expect(assetIdentityActionKey(alphaToken)).not.toBe(assetIdentityActionKey(betaToken));
    expect(alphaToken.scope).toBe('library');
    expect(alphaToken.isAdditional).toBe(false);
    expect(betaToken.scope).toBe('additional-library');
    expect(betaToken.isAdditional).toBe(true);

    // Remove secondary root while primary root retains identical assetId + sha256
    const itemsAfterRemoval = indexAssetLibraryCatalogs([
      { source: { root: primaryRoot, witness: 'witness-alpha-1' }, assets: [primaryAsset] },
    ]);
    const snapAfterRemoval = buildAssetCatalogSnapshot({
      projectId: 'proj-1',
      projectGeneration: 1,
      catalogGeneration: 2,
      primaryRoot,
      primaryWitness: 'witness-alpha-1',
      items: itemsAfterRemoval,
    });

    // Strict generation check refuses both tokens for in-flight actions
    expect(validateAssetIdentity(betaToken, snapAfterRemoval)).toMatchObject({
      ok: false,
      reason: 'generation-changed',
    });
    // Even with allowGenerationAdvance (selection reconciliation), removed root NEVER resolves to primary root!
    expect(
      validateAssetIdentity(betaToken, snapAfterRemoval, { allowGenerationAdvance: true }),
    ).toMatchObject({
      ok: false,
      reason: 'root-removed',
    });
    expect(
      validateAssetIdentity(alphaToken, snapAfterRemoval, { allowGenerationAdvance: true }),
    ).toMatchObject({ ok: true });

    const reconciled = reconcileRootAwareSelection(
      new Set([assetLibraryItemKey(itemsBefore[0]!), assetLibraryItemKey(itemsBefore[1]!)]),
      snapBefore,
      snapAfterRemoval,
    );
    expect([...reconciled]).toEqual([assetLibraryItemKey(itemsBefore[0]!)]);
  });

  it('invalidates selection and in-flight guards when a root witness rotates or display name changes', () => {
    const itemsBefore = indexAssetLibraryCatalogs([
      { source: { root: primaryRoot, witness: 'witness-alpha-1' }, assets: [primaryAsset] },
      { source: { root: secondaryRoot, witness: 'witness-beta-1' }, assets: [secondaryAsset] },
    ]);
    const snapBefore = buildAssetCatalogSnapshot({
      projectId: 'proj-1',
      projectGeneration: 1,
      catalogGeneration: 3,
      primaryRoot,
      primaryWitness: 'witness-alpha-1',
      items: itemsBefore,
    });
    const betaToken = createAssetIdentityToken(itemsBefore[1]!, snapBefore);

    const itemsRotated = indexAssetLibraryCatalogs([
      { source: { root: primaryRoot, witness: 'witness-alpha-1' }, assets: [primaryAsset] },
      { source: { root: secondaryRoot, witness: 'witness-beta-2' }, assets: [secondaryAsset] },
    ]);
    const snapRotated = buildAssetCatalogSnapshot({
      projectId: 'proj-1',
      projectGeneration: 1,
      catalogGeneration: 4,
      primaryRoot,
      primaryWitness: 'witness-alpha-1',
      items: itemsRotated,
    });

    expect(
      validateAssetIdentity(betaToken, snapRotated, { allowGenerationAdvance: true }),
    ).toMatchObject({
      ok: false,
      reason: 'witness-changed',
    });
    const reconciled = reconcileRootAwareSelection(
      new Set([betaToken.itemKey]),
      snapBefore,
      snapRotated,
    );
    expect(reconciled.size).toBe(0);
  });

  it('enforces verified copy for additional-root writes and rejects raw filesystem path escapes', () => {
    const items = indexAssetLibraryCatalogs([
      { source: { root: primaryRoot, witness: 'witness-alpha-1' }, assets: [primaryAsset] },
      { source: { root: secondaryRoot, witness: 'witness-beta-1' }, assets: [secondaryAsset] },
    ]);
    const snapshot = buildAssetCatalogSnapshot({
      projectId: 'proj-1',
      projectGeneration: 1,
      catalogGeneration: 1,
      primaryRoot,
      primaryWitness: 'witness-alpha-1',
      items,
    });
    const betaToken = createAssetIdentityToken(items[1]!, snapshot);

    // Add-to-timeline requires verified copy flow
    expect(resolveRootAwareAssetAction(betaToken, snapshot, 'add-to-timeline')).toMatchObject({
      ok: true,
      mode: 'verified-copy',
      witness: 'witness-beta-1',
    });

    // Unwitnessed operations (drag, joycode-attach, delete, default preview) are refused for additional roots
    expect(resolveRootAwareAssetAction(betaToken, snapshot, 'joycode-attach')).toMatchObject({
      ok: false,
      reason: 'additional-root-requires-copy',
    });
    expect(resolveRootAwareAssetAction(betaToken, snapshot, 'delete')).toMatchObject({
      ok: false,
      reason: 'additional-root-requires-copy',
    });
    expect(resolveRootAwareAssetAction(betaToken, snapshot, 'preview')).toMatchObject({
      ok: false,
      reason: 'additional-root-requires-copy',
    });

    // Witnessed secondary read succeeds ONLY when operation explicitly accepts witnessed secondary sources
    expect(
      resolveRootAwareAssetAction(betaToken, snapshot, 'waveform', {
        acceptsWitnessedSecondary: true,
      }),
    ).toMatchObject({
      ok: true,
      mode: 'witnessed-secondary',
      witness: 'witness-beta-1',
    });

    // Raw filesystem path escapes are always rejected
    expect(
      resolveRootAwareAssetAction(betaToken, snapshot, 'add-to-timeline', {
        rawPath: 'C:\\library-beta\\clip.mp4',
      }),
    ).toMatchObject({
      ok: false,
      reason: 'raw-path-disallowed',
    });
    expect(isSafeWitnessToken('C:\\library-beta\\clip.mp4')).toBe(false);
    expect(isSafeWitnessToken('/Users/hadi/clip.mp4')).toBe(false);
    expect(isSafeWitnessToken('../escape')).toBe(false);
    expect(isSafeWitnessToken('witness-beta-1')).toBe(true);

    // Even a forged path-like witness on an item is rejected
    const forgedItems = indexAssetLibraryCatalogs([
      { source: { root: primaryRoot, witness: 'witness-alpha-1' }, assets: [primaryAsset] },
      {
        source: { root: secondaryRoot, witness: 'C:/library-beta/Beta Take.mp4' },
        assets: [secondaryAsset],
      },
    ]);
    const forgedSnapshot = buildAssetCatalogSnapshot({
      projectId: 'proj-1',
      projectGeneration: 1,
      catalogGeneration: 2,
      primaryRoot,
      primaryWitness: 'witness-alpha-1',
      items: forgedItems,
    });
    const forgedToken = createAssetIdentityToken(forgedItems[1]!, forgedSnapshot);
    expect(
      resolveRootAwareAssetAction(forgedToken, forgedSnapshot, 'add-to-timeline'),
    ).toMatchObject({
      ok: false,
      reason: 'raw-path-disallowed',
    });

    // Async guard tracks live snapshot transitions
    let activeSnap: typeof snapshot | undefined = snapshot;
    const guard = createAsyncAssetActionGuard(betaToken, () => activeSnap);
    expect(guard.isCurrent()).toBe(true);
    activeSnap = undefined;
    expect(guard.isCurrent()).toBe(false);
  });
});

describe('AssetLibraryPanel root-aware async lifecycles (1B-02 mounted)', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  let restoreBridge: (() => void) | undefined;
  let restoreFetch: (() => void) | undefined;

  const storage = {
    getItem: (): string | null => null,
    setItem: (): void => undefined,
    removeItem: (): void => undefined,
  };

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
    restoreBridge?.();
    restoreFetch?.();
    vi.restoreAllMocks();
  });

  function installTwoRootFixture(options?: {
    readonly onReadOriginal?: (
      witness: string,
      assetId: string,
    ) => Promise<{ bytes: Uint8Array; mimeType: string }>;
  }) {
    let activePrimaryRoot = primaryRoot;
    let activePrimaryWitness = 'witness-alpha-1';
    let includeSecondary = true;
    let activeSecondaryWitness = 'witness-beta-1';
    let primaryItems: readonly BrowserAsset[] = [primaryAsset];
    let secondaryItems: readonly BrowserAsset[] = [secondaryAsset];

    const priorBridge = Object.getOwnPropertyDescriptor(window, 'joyDesktop');
    const invoke = vi.fn(
      async (channel: string, payload?: Record<string, unknown>): Promise<unknown> => {
        if (channel === 'desktop.asset-library.get-settings') {
          return {
            directory: activePrimaryRoot,
            additionalDirectories: includeSecondary ? [secondaryRoot] : [],
          };
        }
        if (channel === 'desktop.asset-library.get-catalog') {
          const directory = payload?.['directory'];
          if (directory === undefined || directory === activePrimaryRoot) {
            return {
              libraryRoot: activePrimaryRoot,
              libraryWitness: activePrimaryWitness,
              assets: primaryItems,
            };
          }
          if (directory === secondaryRoot && includeSecondary) {
            return {
              libraryRoot: secondaryRoot,
              libraryWitness: activeSecondaryWitness,
              assets: secondaryItems,
            };
          }
          throw new Error('Root disconnected');
        }
        if (channel === 'desktop.asset-library.read-original') {
          const witness = String(payload?.['libraryWitness'] ?? '');
          const assetId = String(payload?.['assetId'] ?? '');
          if (options?.onReadOriginal) {
            return options.onReadOriginal(witness, assetId);
          }
          return { bytes: sharedBytes, mimeType: 'video/mp4' };
        }
        return undefined;
      },
    );

    Object.defineProperty(window, 'joyDesktop', {
      value: { channels: ['desktop.asset-library.read-original'], invoke },
      configurable: true,
      writable: true,
    });
    restoreBridge = () => {
      if (priorBridge === undefined) Reflect.deleteProperty(window, 'joyDesktop');
      else Object.defineProperty(window, 'joyDesktop', priorBridge);
      restoreBridge = undefined;
    };

    const priorFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      throw new Error('No control-plane derivatives in fixture');
    }) as unknown as typeof fetch;
    restoreFetch = () => {
      globalThis.fetch = priorFetch;
      restoreFetch = undefined;
    };

    return {
      invoke,
      removeSecondaryRoot: () => {
        includeSecondary = false;
      },
      rotatePrimaryRoot: (
        nextRoot: string,
        nextWitness: string,
        nextAssets: readonly BrowserAsset[],
      ) => {
        activePrimaryRoot = nextRoot;
        activePrimaryWitness = nextWitness;
        primaryItems = nextAssets;
      },
      setSecondaryItems: (
        nextAssets: readonly BrowserAsset[],
        nextWitness = activeSecondaryWitness,
      ) => {
        secondaryItems = nextAssets;
        activeSecondaryWitness = nextWitness;
      },
    };
  }

  async function flush(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  it('aborts an in-flight additional-root verified copy when that root is removed, even though primary root has identical bytes', async () => {
    let resolvePlacement!: (value: {
      kind: 'resolved';
      asset: BrowserAsset;
      rollbackAttachment: () => Promise<void>;
    }) => void;
    const rollbackAttachment = vi.fn(async () => undefined);
    const onAddToTimeline = vi.fn(async () => undefined);
    const onResolveLibraryAssetForPlacement = vi.fn(
      (_source: unknown, _commit?: unknown, _guard?: unknown) =>
        new Promise<{
          kind: 'resolved';
          asset: BrowserAsset;
          rollbackAttachment: () => Promise<void>;
        }>((resolve) => {
          resolvePlacement = resolve;
        }),
    );

    const fixture = installTwoRootFixture();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <AssetLibraryPanel
          projectId="proj-1"
          storage={storage}
          onAddToTimeline={onAddToTimeline}
          onResolveLibraryAssetForPlacement={onResolveLibraryAssetForPlacement}
        />,
      );
      await flush();
    });

    await act(async () => {
      container?.querySelector<HTMLButtonElement>('button[data-panel-tab-id="video"]')?.click();
      await flush();
    });

    // Both identical-bytes cards appear with distinct names
    expect([...container.querySelectorAll('.asset-card-name')].map((el) => el.textContent)).toEqual(
      ['Alpha Take.mp4', 'Beta Take.mp4'],
    );

    // Start verified copy Add from the secondary root
    const secondaryBtn = container.querySelector<HTMLButtonElement>(
      `[aria-label="Add Beta Take.mp4 from ${secondaryRoot} to timeline"]`,
    )!;
    expect(secondaryBtn).not.toBeNull();
    await act(async () => {
      secondaryBtn.click();
      await Promise.resolve();
    });
    expect(onResolveLibraryAssetForPlacement).toHaveBeenCalledWith(
      expect.objectContaining({
        witness: 'witness-beta-1',
        asset: secondaryAsset,
        isAdditional: true,
      }),
      expect.any(Function),
      expect.objectContaining({ isCurrent: expect.any(Function) }),
    );

    // Remove the secondary root while Add is still in flight (primary root still has identical bytes!)
    fixture.removeSecondaryRoot();
    await act(async () => {
      window.dispatchEvent(new Event(ASSET_LIBRARY_CHANGED_EVENT));
      await flush();
    });

    // The surface guard passed to onResolveLibraryAssetForPlacement must already report false
    const surfaceGuard = onResolveLibraryAssetForPlacement.mock.calls[0]![2] as {
      isCurrent: () => boolean;
    };
    expect(surfaceGuard.isCurrent()).toBe(false);

    // Even if the resolver later returns a resolved asset, commit must roll back and NEVER add to timeline
    await act(async () => {
      resolvePlacement({
        kind: 'resolved',
        asset: secondaryAsset,
        rollbackAttachment,
      });
      await flush();
    });

    expect(onAddToTimeline).not.toHaveBeenCalled();
    expect(rollbackAttachment).toHaveBeenCalledOnce();
  });

  it('cancels an active pointer drag if the library root changes before drop, and binds JoyCode attachments to root+generation identity', async () => {
    const fixture = installTwoRootFixture();
    const onEditWithAi = vi.fn(
      (_asset: {
        readonly assetId: string;
        readonly kind: 'image' | 'video';
        readonly displayName: string;
      }) => true,
    );
    const onDrop = vi.fn();

    container = document.createElement('div');
    document.body.append(container);
    const dropRoot = document.createElement('div');
    dropRoot.dataset.editorPointerDndRoot = 'true';
    const dropTarget = document.createElement('div');
    dropTarget.dataset.editorPointerDndTarget = 'monitor';
    dropRoot.appendChild(dropTarget);
    document.body.append(dropRoot);
    const unregisterDnd = registerEditorPointerDndRoot(dropRoot, {
      onMove: vi.fn(),
      onDrop,
    });
    const origElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = () => dropTarget;

    root = createRoot(container);
    try {
      await act(async () => {
        root?.render(
          <AssetLibraryPanel projectId="proj-1" storage={storage} onEditWithAi={onEditWithAi} />,
        );
        await flush();
      });

      await act(async () => {
        container?.querySelector<HTMLButtonElement>('button[data-panel-tab-id="video"]')?.click();
        await flush();
      });

      const primaryCard = container.querySelector<HTMLLIElement>(
        `li[data-asset-root="${primaryRoot}"]`,
      )!;
      expect(primaryCard).not.toBeNull();

      // Context menu -> Edit with AI binds exact root + witness + generation metadata
      await act(async () => {
        primaryCard.dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            clientX: 8,
            clientY: 8,
          }),
        );
      });
      const editBtn = [
        ...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
      ].find((btn) => btn.textContent?.includes('Edit with AI'))!;
      await act(async () => {
        editBtn.click();
      });
      expect(onEditWithAi).toHaveBeenCalledOnce();
      const sentPayload = onEditWithAi.mock.calls[0]![0] as object;
      expect(sentPayload).toEqual({
        assetId: primaryAsset.id,
        kind: 'video',
        displayName: 'Alpha Take.mp4',
      });
      const identity = readJoyCodeAssetAttachmentIdentity(sentPayload);
      expect(identity).toMatchObject({
        scope: 'library',
        root: primaryRoot,
        witness: 'witness-alpha-1',
        assetId: primaryAsset.id,
        displayName: 'Alpha Take.mp4',
        isAdditional: false,
      });

      // Start pointer drag from primary card, move beyond threshold, then rotate primary root before drop
      const PointerCtor =
        typeof PointerEvent === 'function'
          ? PointerEvent
          : (MouseEvent as unknown as typeof PointerEvent);
      await act(async () => {
        primaryCard.dispatchEvent(
          new PointerCtor('pointerdown', {
            bubbles: true,
            button: 0,
            clientX: 10,
            clientY: 10,
            pointerId: 1,
          } as PointerEventInit),
        );
        document.dispatchEvent(
          new PointerCtor('pointermove', {
            bubbles: true,
            button: 0,
            clientX: 40,
            clientY: 40,
            pointerId: 1,
          } as PointerEventInit),
        );
      });
      expect(document.body.dataset.editorPointerDragging).toBe('media');

      // Rotate primary root to a different root containing identical bytes
      fixture.rotatePrimaryRoot('C:/library-gamma', 'witness-gamma-1', [
        makeDuplicateAsset('Gamma Take.mp4'),
      ]);
      await act(async () => {
        window.dispatchEvent(new Event(ASSET_LIBRARY_CHANGED_EVENT));
        await flush();
      });

      // Dropping after root rotation MUST cancel drag and NEVER call onDrop
      await act(async () => {
        document.dispatchEvent(
          new PointerCtor('pointerup', {
            bubbles: true,
            button: 0,
            clientX: 40,
            clientY: 40,
            pointerId: 1,
          } as PointerEventInit),
        );
      });
      expect(onDrop).not.toHaveBeenCalled();
      expect(document.body.dataset.editorPointerDragging).toBeUndefined();
      // Keep type import referenced
      const _unusedPayloadType: EditorPointerDragPayload | undefined = undefined;
      expect(_unusedPayloadType).toBeUndefined();
    } finally {
      document.elementFromPoint = origElementFromPoint;
      unregisterDnd();
      dropRoot.remove();
    }
  });

  it('drops a delayed preview and revokes its URL when the root changes before preview resolves', async () => {
    const assetCardPreview = await import('./asset-card-preview.js');
    const revokeLateUrl = vi.fn();
    let captureNextPreview = false;
    let resolveDelayedThumb:
      | ((result: { url: string; mimeType: string; source: 'opfs'; revoke: () => void }) => void)
      | undefined;
    vi.spyOn(assetCardPreview, 'resolveAssetThumb').mockImplementation(() => {
      if (captureNextPreview) {
        captureNextPreview = false;
        return new Promise((resolve) => {
          resolveDelayedThumb = resolve;
        });
      }
      return Promise.resolve({ source: 'none', revoke: () => undefined });
    });

    const fixture = installTwoRootFixture();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<AssetLibraryPanel projectId="proj-1" storage={storage} />);
      await flush();
    });

    await act(async () => {
      container?.querySelector<HTMLButtonElement>('button[data-panel-tab-id="video"]')?.click();
      await flush();
    });

    const primaryCard = container.querySelector<HTMLLIElement>(
      `li[data-asset-root="${primaryRoot}"]`,
    )!;
    // Open context menu -> Preview (starts delayed resolveAssetThumb)
    await act(async () => {
      primaryCard.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 8, clientY: 8 }),
      );
    });
    const previewMenuItem = [
      ...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ].find((btn) => btn.textContent?.includes('Preview'))!;
    captureNextPreview = true;
    await act(async () => {
      previewMenuItem.click();
      await flush();
    });
    expect(resolveDelayedThumb).toBeDefined();

    // Rotate primary root to a new root holding identical bytes before preview resolves
    fixture.rotatePrimaryRoot('C:/library-delta', 'witness-delta-1', [
      makeDuplicateAsset('Delta Take.mp4'),
    ]);
    await act(async () => {
      window.dispatchEvent(new Event(ASSET_LIBRARY_CHANGED_EVENT));
      await flush();
    });

    // Late preview resolves -> MUST be revoked and MUST NOT open a preview panel
    await act(async () => {
      resolveDelayedThumb?.({
        url: 'blob:stale-alpha-preview',
        mimeType: 'video/mp4',
        source: 'opfs',
        revoke: revokeLateUrl,
      });
      await flush();
    });

    expect(revokeLateUrl).toHaveBeenCalledOnce();
    expect(container.querySelector('.asset-preview')).toBeNull();
  });
});
