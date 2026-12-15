// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_VISION_MODEL_CATALOG,
  type TrackerFrame,
  type VisionModelCatalogEntry,
} from '@joy-media/visual-effects';
import {
  createEmptyEditorProject,
  type JoyProjectV1,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import { InspectorPanel } from './InspectorPanel.js';
import {
  MaskInspector,
  maskProviderReady,
  maskRuntimeStatus,
  type LocalMotionTrackResult,
} from './MaskInspector.js';
import { inspectMaskVisionModelInventory } from './mask-model-status.js';
import {
  defaultMaskSettings,
  readMaskSettings,
  writeMaskSettings,
  type MaskSettings,
} from './masking.js';
import type { BrowserControlPlaneClient } from './control-plane-client.js';
import { importMaskResult } from './mask-result-import.js';

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = false;
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
});

describe('MaskInspector', () => {
  it.each(['derivative', 'bytes', 'import'] as const)(
    'does not attach an in-flight %s after switching target or project',
    async (stage) => {
      Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
        value: true,
        configurable: true,
      });
      let finish!: (value: string) => void;
      const pending = new Promise<string>((resolve) => {
        finish = resolve;
      });
      const derivative = vi.fn(() =>
        stage === 'derivative' ? pending : Promise.resolve('derivative'),
      );
      const bytes = vi.fn(() => (stage === 'bytes' ? pending : Promise.resolve('bytes')));
      const imported = vi.fn(() => (stage === 'import' ? pending : Promise.resolve('asset')));
      const attach = vi.fn(() => 'asset');
      const job = {
        id: 'job',
        state: 'completed',
        progress: 100,
        derivative: { assetId: 'result' },
      };
      const client = {
        workers: vi.fn().mockResolvedValue([]),
        jobs: vi.fn().mockResolvedValue([job]),
      } as unknown as BrowserControlPlaneClient;
      const container = document.createElement('div');
      document.body.append(container);
      const root = createRoot(container);
      let projectId = 'project-a';
      let targetId = 'target-a';
      let settings: MaskSettings = {
        ...defaultMaskSettings('image'),
        lastJob: { id: 'job', state: 'queued', progress: 0 },
      };
      const render = () =>
        root.render(
          <MaskInspector
            projectId={projectId}
            projectTitle="Test"
            target={{ targetId, assetId: targetId, kind: 'image' }}
            settings={settings}
            onChange={() => undefined}
            onClear={() => undefined}
            client={client}
            onApplyResult={(_job, current) =>
              importMaskResult({ current, derivative, bytes, import: imported, attach })
            }
          />,
        );
      try {
        await act(async () => {
          render();
        });
        expect(
          stage === 'derivative' ? derivative : stage === 'bytes' ? bytes : imported,
        ).toHaveBeenCalled();
        if (stage === 'bytes') projectId = 'project-b';
        else targetId = 'target-b';
        settings = defaultMaskSettings('image');
        await act(async () => {
          render();
        });
        await act(async () => {
          finish('done');
          await pending;
        });
        expect(attach).not.toHaveBeenCalled();
        if (stage === 'derivative') expect(bytes).not.toHaveBeenCalled();
        if (stage === 'bytes') expect(imported).not.toHaveBeenCalled();
      } finally {
        act(() => root.unmount());
        container.remove();
      }
    },
  );

  it('uses the latest settings when an in-flight import attaches', async () => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    let finish!: (value: string) => void;
    const pending = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const attach = vi.fn(() => 'asset');
    const client = {
      workers: vi.fn().mockResolvedValue([]),
      jobs: vi
        .fn()
        .mockResolvedValue([
          { id: 'job', state: 'completed', progress: 100, derivative: { assetId: 'result' } },
        ]),
    } as unknown as BrowserControlPlaneClient;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    let settings: MaskSettings = {
      ...defaultMaskSettings('image'),
      lastJob: { id: 'job', state: 'queued', progress: 0 },
    };
    const render = () =>
      root.render(
        <MaskInspector
          projectId="project"
          projectTitle="Test"
          target={{ targetId: 'target', assetId: 'source', kind: 'image' }}
          settings={settings}
          onChange={() => undefined}
          onClear={() => undefined}
          client={client}
          onApplyResult={(_job, current) =>
            importMaskResult({
              current,
              derivative: async () => 'd',
              bytes: async () => 'b',
              import: () => pending,
              attach,
            })
          }
        />,
      );
    try {
      await act(async () => {
        render();
      });
      settings = { ...settings, invert: true, edge: { ...settings.edge, featherPx: 30 } };
      await act(async () => {
        render();
      });
      await act(async () => {
        finish('asset');
        await pending;
      });
      expect(attach).toHaveBeenCalledWith(
        'asset',
        expect.objectContaining({ invert: true, edge: expect.objectContaining({ featherPx: 30 }) }),
      );
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('does not attach an import after cancellation begins', async () => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    let finishImport!: (value: string) => void;
    const pendingImport = new Promise<string>((resolve) => {
      finishImport = resolve;
    });
    let finishCancel!: (value: { id: string; state: 'canceled'; progress: number }) => void;
    const pendingCancel = new Promise<{ id: string; state: 'canceled'; progress: number }>(
      (resolve) => {
        finishCancel = resolve;
      },
    );
    const attach = vi.fn(() => 'asset');
    const client = {
      workers: vi.fn().mockResolvedValue([]),
      cancel: vi.fn(() => pendingCancel),
      jobs: vi
        .fn()
        .mockResolvedValue([
          { id: 'job', state: 'completed', progress: 100, derivative: { assetId: 'result' } },
        ]),
    } as unknown as BrowserControlPlaneClient;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const settings: MaskSettings = {
      ...defaultMaskSettings('image'),
      lastJob: { id: 'job', state: 'queued', progress: 0 },
    };
    try {
      await act(async () => {
        root.render(
          <MaskInspector
            projectId="project"
            projectTitle="Test"
            target={{ targetId: 'target', assetId: 'source', kind: 'image' }}
            settings={settings}
            onChange={() => undefined}
            onClear={() => undefined}
            client={client}
            onApplyResult={(_job, current) =>
              importMaskResult({
                current,
                derivative: async () => 'd',
                bytes: async () => 'b',
                import: () => pendingImport,
                attach,
              })
            }
          />,
        );
      });
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[aria-label="Cancel mask job"]')!.click();
      });
      await act(async () => {
        finishImport('asset');
        await pendingImport;
      });
      expect(attach).not.toHaveBeenCalled();
      await act(async () => {
        finishCancel({ id: 'job', state: 'canceled', progress: 0 });
        await pendingCancel;
      });
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
  it.each(['ensure', 'enqueue', 'cancel', 'poll'] as const)(
    'isolates an old %s reply after a target or project switch',
    async (stage) => {
      Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
        value: true,
        configurable: true,
      });
      let resolve!: (value: unknown) => void;
      const pending = new Promise<unknown>((done) => {
        resolve = done;
      });
      const job = { id: 'old-job', state: 'queued', progress: 0 } as const;
      const client = {
        workers: vi.fn().mockResolvedValue([
          {
            paired: true,
            revoked: false,
            lastSeenAt: Date.now(),
            capabilities: ['mask.image'],
            holdsAllLocalAssets: true,
          },
        ]),
        ensureProject: vi.fn(() => (stage === 'ensure' ? pending : Promise.resolve())),
        enqueueMask: vi.fn(() => (stage === 'enqueue' ? pending : Promise.resolve(job))),
        cancel: vi.fn(() => pending),
        jobs: vi
          .fn()
          .mockImplementationOnce(() => (stage === 'poll' ? pending : Promise.resolve([])))
          .mockResolvedValue([]),
      } as unknown as BrowserControlPlaneClient;
      const container = document.createElement('div');
      document.body.append(container);
      const root = createRoot(container);
      let projectId = 'project-a';
      let targetId = 'target-a';
      let settings: MaskSettings = {
        ...defaultMaskSettings('image'),
        ...(stage === 'cancel' || stage === 'poll' ? { lastJob: job } : {}),
      };
      const onChange = vi.fn((next: MaskSettings) => {
        settings = next;
      });
      const onApplyResult = vi.fn(async () => 'result');
      const render = () =>
        root.render(
          <MaskInspector
            projectId={projectId}
            projectTitle="Test"
            target={{ targetId, assetId: targetId, kind: 'image' }}
            settings={settings}
            onChange={onChange}
            onApplyResult={onApplyResult}
            onClear={() => undefined}
            client={client}
          />,
        );
      try {
        await act(async () => {
          render();
        });
        if (stage !== 'poll')
          await act(async () => {
            container
              .querySelector<HTMLButtonElement>(
                stage === 'cancel' ? '[aria-label="Cancel mask job"]' : '.mask-primary-action',
              )!
              .click();
          });
        expect(
          stage === 'poll'
            ? client.jobs
            : stage === 'cancel'
              ? client.cancel
              : stage === 'ensure'
                ? client.ensureProject
                : client.enqueueMask,
        ).toHaveBeenCalled();
        projectId = stage === 'enqueue' ? 'project-b' : projectId;
        targetId = stage !== 'enqueue' ? 'target-b' : targetId;
        settings = {
          ...defaultMaskSettings('image'),
          ...(stage === 'poll' ? { lastJob: job } : {}),
        };
        await act(async () => {
          render();
        });
        if (stage === 'ensure') {
          targetId = 'target-a';
          await act(async () => {
            render();
          });
        }
        onChange.mockClear();
        await act(async () => {
          resolve(
            stage === 'poll'
              ? [{ ...job, state: 'completed', derivative: { assetId: 'result' } }]
              : stage === 'ensure'
                ? undefined
                : { ...job, state: 'canceled' },
          );
          await pending;
        });
        expect(onChange).not.toHaveBeenCalled();
        expect(onApplyResult).not.toHaveBeenCalled();
        if (stage === 'ensure') expect(client.enqueueMask).not.toHaveBeenCalled();
      } finally {
        act(() => root.unmount());
        container.remove();
      }
    },
  );
  it('submits the selected matte settings without losing later feather and invert edits', async () => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    let finish!: (job: { id: string; state: 'queued'; progress: number }) => void;
    const pending = new Promise<{ id: string; state: 'queued'; progress: number }>((resolve) => {
      finish = resolve;
    });
    const enqueueMask = vi.fn<(...args: unknown[]) => typeof pending>(() => pending);
    const client = {
      workers: vi.fn().mockResolvedValue([
        {
          id: 'local',
          paired: true,
          revoked: false,
          lastSeenAt: Date.now(),
          capabilities: ['mask.image'],
          holdsAllLocalAssets: true,
        },
      ]),
      ensureProject: vi.fn().mockResolvedValue(undefined),
      enqueueMask,
    } as unknown as BrowserControlPlaneClient;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    let settings: MaskSettings = defaultMaskSettings('image');
    const onChange = vi.fn((next: MaskSettings) => {
      settings = next;
    });
    const render = () =>
      root.render(
        <MaskInspector
          projectId="project"
          projectTitle="Test"
          target={{ targetId: 'image', assetId: 'asset', kind: 'image' }}
          settings={settings}
          onChange={onChange}
          onApplyResult={async () => 'result'}
          onClear={() => undefined}
          client={client}
        />,
      );
    try {
      await act(async () => {
        render();
      });
      await act(async () => {
        container.querySelector<HTMLButtonElement>('.mask-primary-action')!.click();
      });
      expect(enqueueMask).toHaveBeenCalledOnce();
      expect(enqueueMask.mock.calls[0]![4]).toMatchObject({
        edge: { featherPx: 2 },
        invert: false,
        output: 'matte',
      });

      const feather = container.querySelector<HTMLInputElement>('[aria-label="Feather slider"]')!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          feather,
          '30',
        );
        feather.dispatchEvent(new Event('input', { bubbles: true }));
        feather.dispatchEvent(new Event('pointerup', { bubbles: true }));
      });
      act(render);
      const invert = [...container.querySelectorAll('label')]
        .find((label) => label.textContent?.trim() === 'Invert')!
        .querySelector('input')!;
      act(() => invert.click());
      act(render);
      expect(settings.edge.featherPx).toBe(30);
      expect(settings.invert).toBe(true);

      await act(async () => {
        finish({ id: 'job', state: 'queued', progress: 0 });
        await pending;
      });
      expect(settings).toMatchObject({
        edge: { featherPx: 30 },
        invert: true,
        lastJob: { id: 'job' },
      });
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
  it('preserves edits made while canceling the same target job', async () => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    let finish!: (value: { id: string; state: 'canceled'; progress: number }) => void;
    const pending = new Promise<{ id: string; state: 'canceled'; progress: number }>((resolve) => {
      finish = resolve;
    });
    const client = {
      workers: vi.fn().mockResolvedValue([]),
      jobs: vi.fn().mockResolvedValue([]),
      cancel: vi.fn(() => pending),
    } as unknown as BrowserControlPlaneClient;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    let settings: MaskSettings = {
      ...defaultMaskSettings('image'),
      lastJob: { id: 'job', state: 'queued', progress: 0 },
    };
    const onChange = vi.fn((next: MaskSettings) => {
      settings = next;
    });
    const render = () =>
      root.render(
        <MaskInspector
          projectId="project"
          projectTitle="Test"
          target={{ targetId: 'target', assetId: 'asset', kind: 'image' }}
          settings={settings}
          onChange={onChange}
          onApplyResult={async () => 'result'}
          onClear={() => undefined}
          client={client}
        />,
      );
    try {
      await act(async () => {
        render();
      });
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[aria-label="Cancel mask job"]')!.click();
      });
      settings = { ...settings, invert: true, edge: { ...settings.edge, featherPx: 30 } };
      await act(async () => {
        render();
      });
      await act(async () => {
        finish({ id: 'job', state: 'canceled', progress: 5 });
        await pending;
      });
      expect(settings).toMatchObject({
        invert: true,
        edge: { featherPx: 30 },
        lastJob: { id: 'job', state: 'canceled' },
      });
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
  it('renders a compact professional video masking surface in the Inspector', () => {
    const markup = renderToStaticMarkup(
      <MaskInspector
        projectId="project-1"
        projectTitle="Masking"
        target={{
          targetId: 'clip-1',
          clipId: 'clip-1',
          assetId: 'video-1',
          kind: 'video',
          durationUs: 5_000_000,
        }}
        settings={defaultMaskSettings('video')}
        onChange={() => undefined}
        onApplyResult={async () => 'mask-result'}
        onClear={() => undefined}
      />,
    );

    expect(markup).toContain('aria-label="Mask controls"');
    expect(markup).toContain('SAM 3.1');
    expect(markup).toContain('SAM 2.1 + Grounding DINO');
    expect(markup).toContain('BiRefNet');
    expect(markup).toContain('aria-label="Subject selection mode"');
    expect(markup).toContain('aria-label="Tracking direction"');
    expect(markup).toContain('Create Mask');
    expect(markup).toContain('Remove BG');
  });

  it('distinguishes a live photo Worker from video tracking and stale pairings', () => {
    const photoWorker = {
      id: 'worker-photo',
      paired: true,
      revoked: false,
      capabilities: ['mask.image'],
      localAssetIds: ['photo-1'],
      lastSeenAt: 1_000,
    } as const;

    expect(
      maskRuntimeStatus({ kind: 'image', assetId: 'photo-1' }, [photoWorker], 2_000),
    ).toMatchObject({
      state: 'ready',
      label: 'Photo ready',
    });
    expect(
      maskRuntimeStatus({ kind: 'video', assetId: 'video-1' }, [photoWorker], 2_000),
    ).toMatchObject({
      state: 'model-missing',
      label: 'Photo masks ready · add SAM 2',
    });
    expect(
      maskRuntimeStatus({ kind: 'image', assetId: 'photo-1' }, [photoWorker], 40_000),
    ).toMatchObject({
      state: 'offline',
      label: 'Local device offline',
    });
  });

  it('uses a current Worker inventory to disable unavailable providers', () => {
    const worker = {
      id: 'worker-models',
      paired: true,
      revoked: false,
      capabilities: ['mask.image'],
      lastSeenAt: 1_000,
      modelInventory: {
        managerVersion: '0.1.0',
        cacheStatus: 'ready' as const,
        models: [
          { modelId: 'birefnet', version: 'local-onnx', state: 'ready' },
          { modelId: 'sam2-grounded', version: '2.1-local', state: 'not-installed' },
        ],
      },
    } as const;

    expect(maskProviderReady('birefnet', [worker], 2_000)).toBe(true);
    expect(maskProviderReady('sam2-grounded', [worker], 2_000)).toBe(false);
    expect(maskProviderReady('sam3', [worker], 2_000)).toBe(false);
  });

  it('OF-063: ignores worker-spoofed digests/sourceUrl/license and fails closed against pinned catalog entries', () => {
    const expectedHash = 'a'.repeat(64);
    const wrongHash = 'b'.repeat(64);
    const pinnedCatalog: readonly VisionModelCatalogEntry[] = [
      {
        ...DEFAULT_VISION_MODEL_CATALOG[0]!,
        expectedSha256: expectedHash,
        expectedBytes: 1024,
        provisioned: true,
        sourceUrl: 'https://huggingface.co/ZhengPeng7/BiRefNet',
        license: 'MIT',
      },
      {
        ...DEFAULT_VISION_MODEL_CATALOG[1]!,
        expectedSha256: expectedHash,
        expectedBytes: 2048,
        provisioned: true,
        sourceUrl: 'https://github.com/facebookresearch/sam2',
        license: 'Apache-2.0',
      },
      {
        ...DEFAULT_VISION_MODEL_CATALOG[2]!,
        revoked: true,
        revocationReason: 'Revoked by catalog policy',
      },
    ];

    const now = 10_000;
    const spoofedWorker = {
      id: 'worker-spoofed',
      paired: true,
      revoked: false,
      capabilities: ['mask.image', 'mask.video'],
      holdsAllLocalAssets: true,
      lastSeenAt: now - 500,
      modelInventory: {
        managerVersion: '0.2.0',
        cacheStatus: 'ready' as const,
        models: [
          {
            modelId: 'birefnet',
            version: '1.0',
            state: 'ready',
            actualSha256: wrongHash,
            expectedSha256: wrongHash, // Worker claims wrong digest matches itself!
            sourceUrl: 'https://untrusted.example.invalid/birefnet',
            license: 'Proprietary-Spoof',
          },
          {
            modelId: 'sam2-grounded',
            version: '2.1',
            state: 'ready',
            // Missing actualSha256 even though catalog digest is pinned
            sourceUrl: 'https://untrusted.example.invalid/sam2',
            license: 'Proprietary-Spoof',
          },
          {
            modelId: 'sam3',
            version: '3.1',
            state: 'ready',
          },
        ],
      },
    } as const;

    const report = inspectMaskVisionModelInventory([spoofedWorker], 35_000, now, pinnedCatalog);
    expect(report.models[0]).toMatchObject({
      modelId: 'birefnet',
      state: 'digest-mismatch',
      expectedSha256: expectedHash,
      observedSha256: wrongHash,
      sourceUrl: 'https://huggingface.co/ZhengPeng7/BiRefNet',
      license: 'MIT',
    });
    expect(report.models[1]).toMatchObject({
      modelId: 'sam2-grounded',
      state: 'digest-mismatch',
      expectedSha256: expectedHash,
      sourceUrl: 'https://github.com/facebookresearch/sam2',
      license: 'Apache-2.0',
    });
    expect(report.models[2]).toMatchObject({
      modelId: 'sam3',
      state: 'revoked',
      revoked: true,
    });

    // Fail closed even when worker claims ready, and reject catalog-revoked models even without inventory
    expect(maskProviderReady('birefnet', [spoofedWorker], now, pinnedCatalog)).toBe(false);
    expect(maskProviderReady('sam2-grounded', [spoofedWorker], now, pinnedCatalog)).toBe(false);
    expect(maskProviderReady('sam3', [spoofedWorker], now, pinnedCatalog)).toBe(false);
    expect(maskProviderReady('sam3', [], now, pinnedCatalog)).toBe(false);
  });

  it('OF-063: displays recoverable per-feature model status for missing, digest-mismatch, and revoked models with zero network calls', async () => {
    const worker = {
      id: 'worker-provenance',
      paired: true,
      revoked: false,
      capabilities: ['mask.image', 'mask.video'],
      holdsAllLocalAssets: true,
      lastSeenAt: Date.now(),
      modelInventory: {
        managerVersion: '0.2.0',
        cacheStatus: 'ready' as const,
        models: [
          { modelId: 'birefnet', version: '1.0', state: 'ready', license: 'MIT' },
          {
            modelId: 'sam2-grounded',
            version: '2.1',
            state: 'failed',
            errorCode: 'DIGEST_MISMATCH',
          },
          {
            modelId: 'sam3',
            version: '3.1',
            state: 'revoked',
            revoked: true,
            errorCode: 'MODEL_REVOKED',
          },
        ],
      },
    } as const;

    const report = inspectMaskVisionModelInventory([worker], 35_000, worker.lastSeenAt + 100);
    expect(report.networkRequestsMade).toBe(0);
    expect(report.backgroundPaidGeneration).toBe(false);
    expect(report.models.map((m) => [m.modelId, m.state])).toEqual([
      ['birefnet', 'ready'],
      ['sam2-grounded', 'digest-mismatch'],
      ['sam3', 'revoked'],
    ]);
    expect(report.features.find((f) => f.feature === 'portrait.matte')).toMatchObject({
      state: 'ready',
      autoDownloadAllowed: false,
      paidGenerationAllowed: false,
    });
    expect(report.features.find((f) => f.feature === 'track.planar')).toMatchObject({
      state: 'digest-mismatch',
      recoverable: true,
      autoDownloadAllowed: false,
    });

    expect(maskProviderReady('birefnet', [worker], worker.lastSeenAt + 100)).toBe(true);
    expect(maskProviderReady('sam2-grounded', [worker], worker.lastSeenAt + 100)).toBe(false);
    expect(maskProviderReady('sam3', [worker], worker.lastSeenAt + 100)).toBe(false);

    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    const client = {
      workers: vi.fn().mockResolvedValue([worker]),
      jobs: vi.fn().mockResolvedValue([]),
    } as unknown as BrowserControlPlaneClient;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <MaskInspector
            projectId="p1"
            projectTitle="Test"
            target={{ targetId: 'clip-1', assetId: 'video-1', kind: 'video' }}
            settings={defaultMaskSettings('video')}
            onChange={() => undefined}
            onApplyResult={async () => undefined}
            onClear={() => undefined}
            client={client}
          />,
        );
      });
      const region = container.querySelector('[aria-label="Local model status"]');
      expect(region?.textContent).toContain('Digest mismatch');
      expect(region?.textContent).toContain('Revoked');
      expect(region?.textContent).toContain('MIT');
      expect(region?.textContent).toContain('Apache-2.0');
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('OF-060 / T2: selects quality tiers (fast, balanced, quality) and runs local 2D point and planar tracking with editable keyframes', async () => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    const width = 48;
    const height = 48;
    const frames: TrackerFrame[] = [0, 1, 2].map((f) => {
      const rgba = new Uint8Array(width * height * 4);
      const cx = 20 + f * 3;
      const cy = 20 + f * 2;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const idx = (y * width + x) * 4;
          const inside = Math.abs(x - cx) <= 7 && Math.abs(y - cy) <= 7;
          const checker = ((Math.floor(x - cx + 10) + Math.floor(y - cy + 10)) & 1) === 0;
          const v = inside ? (checker ? 240 : 40) : 25;
          rgba[idx] = v;
          rgba[idx + 1] = inside ? 200 : 25;
          rgba[idx + 2] = 30;
          rgba[idx + 3] = 255;
        }
      }
      return { width, height, rgba };
    });

    const client = {
      workers: vi.fn().mockResolvedValue([]),
      jobs: vi.fn().mockResolvedValue([]),
    } as unknown as BrowserControlPlaneClient;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    let settings: MaskSettings = defaultMaskSettings('video');
    const onChange = vi.fn((next: MaskSettings) => {
      settings = next;
    });
    const render = () =>
      root.render(
        <MaskInspector
          projectId="p-track"
          projectTitle="Track"
          target={{ targetId: 'clip-1', clipId: 'clip-1', assetId: 'video-1', kind: 'video' }}
          settings={settings}
          onChange={onChange}
          onApplyResult={async () => undefined}
          onClear={() => undefined}
          client={client}
          trackFrames={frames}
          frameRate={{ num: 24, den: 1 }}
        />,
      );

    try {
      await act(async () => {
        render();
      });

      // Switch quality tier to quality
      const qualityBtn = [
        ...container.querySelectorAll('[aria-label="Matte quality tier"] button'),
      ].find((b) => b.textContent === 'quality') as HTMLButtonElement;
      await act(async () => {
        qualityBtn.click();
      });
      act(render);
      expect(settings.qualityTier).toBe('quality');

      // Run 2D Point tracking
      const trackBtn = [...container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Track Point'),
      )!;
      await act(async () => {
        trackBtn.click();
      });
      act(render);
      expect(settings.motionTrack?.status).toBe('completed');
      expect(settings.motionTrack?.keyframes).toHaveLength(3);
      expect(settings.motionTrack?.keyframes?.[1]?.timeUs).toBe(41_667);

      // Edit Keyframe 0 X coordinate manually
      const kf0X = container.querySelector<HTMLInputElement>('[aria-label="Keyframe 0 X"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          kf0X,
          '0.75',
        );
        kf0X.dispatchEvent(new Event('input', { bubbles: true }));
        kf0X.dispatchEvent(new Event('change', { bubbles: true }));
      });
      act(render);
      expect(settings.motionTrack?.keyframes?.[0]?.x).toBe(0.75);

      // Switch to Planar 4-Corner mode and track planar quad
      const planarBtn = [
        ...container.querySelectorAll('[aria-label="Motion tracking mode"] button'),
      ].find((b) => b.textContent?.includes('Planar')) as HTMLButtonElement;
      await act(async () => {
        planarBtn.click();
      });
      act(render);
      const trackPlanarBtn = [...container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Track Planar'),
      )!;
      await act(async () => {
        trackPlanarBtn.click();
      });
      act(render);
      expect(settings.motionTrack?.mode).toBe('planar');
      expect(settings.motionTrack?.keyframes).toHaveLength(3);

      // Verify writeMaskSettings / readMaskSettings persistence round-trip
      const baseProject = {
        schemaVersion: 1 as const,
        id: 'p-track',
        title: 'Track',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        rootCompositionId: 'root',
        settings: { defaultLocale: 'en' },
        compositions: {
          root: {
            id: 'root',
            name: 'Root',
            width: 1920,
            height: 1080,
            pixelAspectRatio: { num: 1, den: 1 },
            frameRate: { num: 24, den: 1 },
            durationUs: 1_000_000,
            background: '#000000',
            tracks: [],
          },
        },
        assets: {},
        variables: {},
        markers: [],
        visualObjects: {},
        captionDocuments: {},
        pluginData: {},
      };
      const saved = JSON.parse(JSON.stringify(writeMaskSettings(baseProject, 'clip-1', settings)));
      const reopened = readMaskSettings(saved, 'clip-1', 'video');
      expect(reopened.qualityTier).toBe('quality');
      expect(reopened.motionTrack?.keyframes).toHaveLength(3);
      expect(reopened.motionTrack?.mode).toBe('planar');
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('cancels and isolates in-flight local motion tracking on target switch', async () => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    let resolveTrack!: (res: LocalMotionTrackResult) => void;
    let capturedSignal!: AbortSignal;
    const pendingTrack = new Promise<LocalMotionTrackResult>((resolve) => {
      resolveTrack = resolve;
    });
    const onTrackMotion = vi.fn((_req, signal: AbortSignal) => {
      capturedSignal = signal;
      return pendingTrack;
    });
    const client = {
      workers: vi.fn().mockResolvedValue([]),
      jobs: vi.fn().mockResolvedValue([]),
    } as unknown as BrowserControlPlaneClient;

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    let targetId = 'clip-a';
    let settings = defaultMaskSettings('video');
    const onChange = vi.fn((next: MaskSettings) => {
      settings = next;
    });
    const render = () =>
      root.render(
        <MaskInspector
          projectId="p1"
          projectTitle="Test"
          target={{ targetId, assetId: targetId, kind: 'video' }}
          settings={settings}
          onChange={onChange}
          onApplyResult={async () => undefined}
          onClear={() => undefined}
          client={client}
          onTrackMotion={onTrackMotion}
        />,
      );

    try {
      await act(async () => {
        render();
      });
      const trackBtn = [...container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Track Point'),
      )!;
      await act(async () => {
        trackBtn.click();
      });
      expect(onTrackMotion).toHaveBeenCalledTimes(1);
      expect(capturedSignal.aborted).toBe(false);

      // Cancel active tracking
      const cancelBtn = container.querySelector<HTMLButtonElement>(
        '[aria-label="Cancel motion tracking"]',
      )!;
      await act(async () => {
        cancelBtn.click();
      });
      expect(capturedSignal.aborted).toBe(true);

      // Switch target and ensure stale resolution does not overwrite new target
      targetId = 'clip-b';
      settings = defaultMaskSettings('video');
      onChange.mockClear();
      await act(async () => {
        render();
      });
      await act(async () => {
        resolveTrack({
          status: 'completed',
          keyframes: [
            {
              frameIndex: 0,
              timeUs: 0,
              x: 0.1,
              y: 0.1,
              confidence: 0.9,
              status: 'tracked',
              outOfFrame: false,
            },
          ],
        });
        await pendingTrack;
      });
      expect(onChange).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('mounts InspectorPanel with Mask tab and runs local point + planar motion tracking at project frameRate', async () => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('offline control plane'));

    const project = createEmptyEditorProject({
      projectId: 'p-insp',
      title: 'Inspector Mask Track',
      now: '2026-12-09T00:00:00.000Z',
      width: 1920,
      height: 1080,
      fps: 24,
      durationUs: 500_000,
    }).visual;
    const clipObject: VisualObjectV1 = {
      id: 'obj-video-1',
      kind: 'null',
      transform: {
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
    };
    let currentProject: JoyProjectV1 = {
      ...project,
      visualObjects: { [clipObject.id]: clipObject },
      assets: {
        'asset-video-1': {
          id: 'asset-video-1',
          kind: 'video',
          displayName: 'Motion Clip',
          descriptor: { mimeType: 'video/mp4', width: 1280, height: 720, durationUs: 250_000 },
        },
      },
    };

    const onMaskSettingsChange = vi.fn((next: MaskSettings) => {
      currentProject = writeMaskSettings(currentProject, 'clip-1', next);
    });

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const render = () =>
      root.render(
        <InspectorPanel
          object={clipObject}
          selectedClipId="clip-1"
          allObjects={currentProject.visualObjects}
          playheadUs={0}
          project={currentProject}
          maskTarget={{
            targetId: 'clip-1',
            clipId: 'clip-1',
            assetId: 'asset-video-1',
            kind: 'video',
            durationUs: 250_000,
            playheadUs: 0,
          }}
          maskProjectId="cp-1"
          maskProjectTitle="Inspector Mask Track"
          onMaskSettingsChange={onMaskSettingsChange}
          onApplyMaskResult={async () => undefined}
          onClearMask={() => undefined}
          onSetStatic={() => undefined}
          onDispatch={() => undefined}
          tabRequest={{ tab: 'mask', serial: 1 }}
        />,
      );

    try {
      await act(async () => {
        render();
      });

      const trackPointBtn = [...container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Track Point'),
      )!;
      expect(trackPointBtn).toBeDefined();
      await act(async () => {
        trackPointBtn.click();
      });
      await act(async () => {
        render();
      });

      const pointSettings = readMaskSettings(currentProject, 'clip-1', 'video');
      expect(pointSettings.motionTrack?.status).toBe('completed');
      expect(pointSettings.motionTrack?.keyframes?.length).toBeGreaterThanOrEqual(3);
      expect(pointSettings.motionTrack?.keyframes?.[2]?.timeUs).toBe(83_334);

      const planarBtn = [
        ...container.querySelectorAll('[aria-label="Motion tracking mode"] button'),
      ].find((b) => b.textContent?.includes('Planar')) as HTMLButtonElement;
      await act(async () => {
        planarBtn.click();
      });
      await act(async () => {
        render();
      });

      const trackPlanarBtn = [...container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Track Planar'),
      )!;
      await act(async () => {
        trackPlanarBtn.click();
      });
      await act(async () => {
        render();
      });

      const planarSettings = readMaskSettings(currentProject, 'clip-1', 'video');
      expect(planarSettings.motionTrack?.mode).toBe('planar');
      expect(planarSettings.motionTrack?.status).toBe('completed');
      expect(planarSettings.motionTrack?.keyframes?.[2]?.timeUs).toBe(83_334);
    } finally {
      fetchSpy.mockRestore();
      act(() => root.unmount());
      container.remove();
    }
  });
});
