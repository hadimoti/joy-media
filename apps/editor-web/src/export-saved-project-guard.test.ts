import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssetRecordV1, JoyProjectV1 } from '@joy-media/project-schema';
import type { IsolatedCompositionCaptureInput } from './media-observation/isolated-composition-capture.js';

const capture = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('./media-observation/isolated-composition-capture.js', () => ({
  createIsolatedCompositionCapture: capture.create,
}));

import { assertSavedProjectExportCurrent } from './export-saved-project-guard.js';
import { exportSavedStillPng } from './export-saved-still.js';
import { ProjectMediaResolver } from './project-media-resolver.js';

const projectId = 'synthetic-project';
const revision = 'saved-r1';
const inspectChannel = 'desktop.media.project.folder.import-stream';
const exportChannel = 'desktop.media.project.folder.export-original';
const previewChannel = 'desktop.media.project.folder.preview';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture() {
  const state = { current: true, head: revision };
  const matchesSavedDraft = vi.fn(async (_revision: string) => true);
  const assertOriginalsCurrent = vi.fn(async (_signal: AbortSignal) => {});
  const invoke = vi.fn(async (_channel: string, _payload: unknown): Promise<unknown> => ({
    kind: 'ready',
    revision: state.head,
  }));
  vi.stubGlobal('window', {
    location: { origin: 'joy-media-app://renderer' },
    joyDesktop: {
      channels: [previewChannel, previewChannel + '.release', inspectChannel, exportChannel],
      invoke,
    },
  });
  const controller = new AbortController();
  const options = {
    projectId,
    revision,
    signal: controller.signal,
    isSessionCurrent: () => state.current,
    matchesSavedDraft,
    assertOriginalsCurrent,
  };
  return { state, matchesSavedDraft, assertOriginalsCurrent, invoke, controller, options };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  capture.create.mockReset();
});

describe('saved project export guard', () => {
  it('checks the complete draft, original handles and the native head for the same project', async () => {
    const f = fixture();
    await assertSavedProjectExportCurrent(f.options);
    expect(f.matchesSavedDraft).toHaveBeenCalledExactlyOnceWith(revision);
    expect(f.assertOriginalsCurrent).toHaveBeenCalledExactlyOnceWith(f.controller.signal);
    expect(f.invoke).toHaveBeenCalledExactlyOnceWith(inspectChannel, {
      version: 1,
      projectId,
      request: { action: 'inspect' },
    });
  });

  it('refuses a missing revision, missing authority, dirty draft or switched session', async () => {
    const f = fixture();
    await expect(
      assertSavedProjectExportCurrent({ ...f.options, revision: undefined }),
    ).rejects.toThrow(/saved revision/);
    await expect(
      assertSavedProjectExportCurrent({ ...f.options, matchesSavedDraft: undefined }),
    ).rejects.toThrow(/saved revision/);
    f.matchesSavedDraft.mockResolvedValueOnce(false);
    await expect(assertSavedProjectExportCurrent(f.options)).rejects.toThrow(/saved revision/);
    f.state.current = false;
    await expect(assertSavedProjectExportCurrent(f.options)).rejects.toThrow(/saved revision/);
    expect(f.assertOriginalsCurrent).not.toHaveBeenCalled();
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it.each([{ kind: 'unbound' }, { kind: 'unavailable' }, { kind: 'ready', revision: 'saved-r2' }])(
    'refuses native head $kind when it is not the confirmed revision',
    async (head) => {
      const f = fixture();
      f.invoke.mockResolvedValueOnce(head);
      await expect(assertSavedProjectExportCurrent(f.options)).rejects.toThrow(/saved revision/);
    },
  );

  it('allows an unbound root-DB project when project.head.inspect confirms the exact revision', async () => {
    const f = fixture();
    const headInspectChannel = 'desktop.media.project.head.inspect';
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: {
        channels: [
          previewChannel,
          previewChannel + '.release',
          inspectChannel,
          exportChannel,
          headInspectChannel,
        ],
        invoke: f.invoke,
      },
    });
    f.invoke
      .mockResolvedValueOnce({ kind: 'unbound' })
      .mockResolvedValueOnce({ kind: 'found', revision });
    await expect(assertSavedProjectExportCurrent(f.options)).resolves.toBeUndefined();
    expect(f.invoke).toHaveBeenNthCalledWith(2, headInspectChannel, {
      version: 1,
      projectId,
    });
  });

  it.each([{ kind: 'found', revision: 'saved-r2' }, { kind: 'missing' }, { kind: 'purged' }])(
    'refuses an unbound project when project.head.inspect returns $kind',
    async (rootHead) => {
      const f = fixture();
      const headInspectChannel = 'desktop.media.project.head.inspect';
      vi.stubGlobal('window', {
        location: { origin: 'joy-media-app://renderer' },
        joyDesktop: {
          channels: [
            previewChannel,
            previewChannel + '.release',
            inspectChannel,
            exportChannel,
            headInspectChannel,
          ],
          invoke: f.invoke,
        },
      });
      f.invoke.mockResolvedValueOnce({ kind: 'unbound' }).mockResolvedValueOnce(rootHead);
      await expect(assertSavedProjectExportCurrent(f.options)).rejects.toThrow(/saved revision/);
    },
  );

  it.each(['draft', 'originals', 'head'] as const)(
    'refuses a project switch while checking %s',
    async (stage) => {
      const f = fixture();
      const entered = deferred();
      const resume = deferred();
      if (stage === 'draft')
        f.matchesSavedDraft.mockImplementationOnce(async () => {
          entered.resolve();
          await resume.promise;
          return true;
        });
      if (stage === 'originals')
        f.assertOriginalsCurrent.mockImplementationOnce(async () => {
          entered.resolve();
          await resume.promise;
        });
      if (stage === 'head')
        f.invoke.mockImplementationOnce(async () => {
          entered.resolve();
          await resume.promise;
          return { kind: 'ready', revision };
        });
      const pending = assertSavedProjectExportCurrent(f.options);
      await entered.promise;
      f.state.current = false;
      resume.resolve();
      await expect(pending).rejects.toThrow(/saved revision/);
    },
  );

  it('observes cancellation while the native head check is pending', async () => {
    const f = fixture();
    const entered = deferred();
    const resume = deferred();
    f.invoke.mockImplementationOnce(async () => {
      entered.resolve();
      await resume.promise;
      return { kind: 'ready', revision };
    });
    const pending = assertSavedProjectExportCurrent(f.options);
    await entered.promise;
    f.controller.abort();
    resume.resolve();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('saved still export with the production original resolver', () => {
  it.each(['current', 'new head', 'revoked original'] as const)(
    'publishes only with a %s',
    async (outcome) => {
      const f = fixture();
      const bytes = new TextEncoder().encode('synthetic original image');
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const asset: AssetRecordV1 = {
        id: 'image-1',
        kind: 'image',
        displayName: 'image.png',
        bytes: bytes.length,
        sha256,
        descriptor: { mimeType: 'image/png' },
      };
      const token = 'a'.repeat(48);
      const opened = {
        kind: 'opened',
        projectId,
        revision,
        assetId: asset.id,
        token,
        bytes: bytes.length,
        sha256,
        mimeType: 'image/png',
      };
      f.invoke.mockImplementation(async (channel, payload) => {
        if (channel === inspectChannel) return { kind: 'ready', revision: f.state.head };
        if (channel === exportChannel && (payload as { action: string }).action === 'open')
          return opened;
        return { kind: 'released' };
      });
      const cachedProxy = vi.fn(async () => new Blob(['synthetic proxy']));
      const project = {
        id: projectId,
        assets: { [asset.id]: asset },
        visualObjects: {},
      } as unknown as JoyProjectV1;
      const resolver = new ProjectMediaResolver({
        projectId: 'synthetic-catalog',
        project,
        savedExportRevision: revision,
        controlPlaneReady: false,
        client: { assets: async () => [] },
        originalCache: { get: cachedProxy },
      });
      f.assertOriginalsCurrent.mockImplementation((signal) =>
        resolver.assertExportOriginalsCurrent(signal),
      );
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          outcome === 'revoked original'
            ? new Response(null, { status: 404 })
            : new Response(null, { headers: { 'content-length': String(bytes.length) } }),
        ),
      );
      const png = new Blob(['synthetic png'], { type: 'image/png' });
      const release = vi.fn();
      const download = vi.fn();
      capture.create.mockReturnValue({
        composition: { snapshot: {}, readiness: { check: async () => ({ asset: 'ready' }) } },
        paintFrame: async () => {
          expect(await resolver.resolveForExport(asset.id)).toMatchObject({
            source: 'desktop',
            provenance: 'project-folder-original',
            savedRevision: revision,
          });
          if (outcome === 'new head') f.state.head = 'saved-r2';
          return { toBlob: (callback: (blob: Blob) => void) => callback(png) };
        },
        release,
      });
      const action = exportSavedStillPng({
        visualProject: project,
        timelineProject: {} as IsolatedCompositionCaptureInput['timelineProject'],
        loadProjectAssetBlob: async () => undefined,
        timeUs: 0,
        signal: f.controller.signal,
        assertCurrent: (signal) => assertSavedProjectExportCurrent({ ...f.options, signal }),
        download,
        filename: 'synthetic.png',
      });
      if (outcome === 'current') {
        await action;
        expect(download).toHaveBeenCalledExactlyOnceWith(png, 'synthetic.png');
      } else {
        await expect(action).rejects.toThrow();
        expect(download).not.toHaveBeenCalled();
      }
      expect(cachedProxy).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledOnce();
      resolver.clear();
    },
  );
});
