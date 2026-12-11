import { describe, expect, it, vi } from 'vitest';
import { startSavedProjectFonts, supportsDesktopSavedProjectFonts } from './saved-project-fonts.js';

const sha = 'a'.repeat(64);
const asset = {
  id: 'asset',
  kind: 'other',
  sha256: sha,
  bytes: 12,
  descriptor: { mimeType: 'font/ttf' },
};
const visual = {
  assets: { asset },
  projectFonts: { one: { assetId: 'asset', sha256: sha }, two: { assetId: 'asset', sha256: sha } },
};

describe('saved project font lifecycle', () => {
  it('requires the packaged renderer and both desktop capabilities', () => {
    const channels = ['desktop.media.project.folder.font-read', 'desktop.media.project.head.get'];
    expect(supportsDesktopSavedProjectFonts('joy-media-app://renderer', channels)).toBe(true);
    expect(supportsDesktopSavedProjectFonts('https://example.test', channels)).toBe(false);
    expect(supportsDesktopSavedProjectFonts('joy-media-app://renderer', channels.slice(0, 1))).toBe(
      false,
    );
  });
  it('rejects declarations with an external identity', async () => {
    const load = vi.fn();
    const unsafe = {
      ...visual,
      assets: { asset: { ...asset, originalIdentity: { url: 'https://example.test/font' } } },
    };
    const stop = startSavedProjectFonts({
      projectId: 'p',
      revision: 'r',
      read: async () => ({
        kind: 'found',
        projectId: 'p',
        revision: 'r',
        bundle: { visual: unsafe },
      }),
      load,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(load).not.toHaveBeenCalled();
    stop();
  });
  it('loads one verified face for duplicate declarations and disposes it at teardown', async () => {
    const dispose = vi.fn();
    const load = vi.fn(async () => ({ family: 'private', dispose }));
    const stop = startSavedProjectFonts({
      projectId: 'p',
      revision: 'r',
      read: async () => ({ kind: 'found', projectId: 'p', revision: 'r', bundle: { visual } }),
      load,
    });
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    stop();
    stop();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
  it('ignores a mismatched saved revision and never loads draft or remote paths', async () => {
    const load = vi.fn();
    const stop = startSavedProjectFonts({
      projectId: 'p',
      revision: 'r',
      read: async () => ({ kind: 'found', projectId: 'p', revision: 'other', bundle: { visual } }),
      load,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(load).not.toHaveBeenCalled();
    stop();
  });
  it('disposes an in-flight registration after a project switch', async () => {
    let finish!: (value: { family: string; dispose: () => void }) => void;
    const dispose = vi.fn();
    const load = vi.fn(
      () =>
        new Promise<{ family: string; dispose: () => void }>((resolve) => {
          finish = resolve;
        }),
    );
    const stop = startSavedProjectFonts({
      projectId: 'p',
      revision: 'r',
      read: async () => ({ kind: 'found', projectId: 'p', revision: 'r', bundle: { visual } }),
      load,
    });
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    stop();
    finish({ family: 'private', dispose });
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
  });
});

