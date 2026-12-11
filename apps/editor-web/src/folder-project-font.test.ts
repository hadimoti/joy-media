import { createHash, webcrypto } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { loadFolderProjectFont } from './folder-project-font.js';
import type { ProjectFontPlatform } from './project-font-registration.js';

const bytes = new Uint8Array([0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const sha256 = createHash('sha256').update(bytes).digest('hex');
const identity = { sha256, bytes: bytes.length, mimeType: 'font/ttf' };

describe('folder project font client', () => {
  it('validates the saved identity and registers only verified bytes', async () => {
    const face = { load: vi.fn(async () => undefined) };
    const platform: ProjectFontPlatform = {
      digest: (b) => webcrypto.subtle.digest('SHA-256', b),
      create: vi.fn(() => face),
      add: vi.fn(),
      delete: vi.fn(),
    };
    const bridge = {
      channels: ['desktop.media.project.folder.font-read'],
      invoke: vi.fn(async () => ({ kind: 'ready', ...identity, data: bytes })),
    };
    const result = await loadFolderProjectFont(
      bridge,
      'project',
      'body',
      identity,
      () => true,
      platform,
    );
    expect(result?.family).toBe(`joy-project-${sha256}`);
    expect(bridge.invoke).toHaveBeenCalledWith('desktop.media.project.folder.font-read', {
      version: 1,
      projectId: 'project',
      fontId: 'body',
    });
    result?.dispose();
    expect(platform.delete).toHaveBeenCalledOnce();
    expect(
      await loadFolderProjectFont(
        bridge,
        'project',
        'body',
        { ...identity, bytes: 13 },
        () => true,
        platform,
      ),
    ).toBeUndefined();
  });
  it('disposes a face when the project changes during loading', async () => {
    let finish!: () => void;
    const face = {
      load: () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    };
    const platform: ProjectFontPlatform = {
      digest: (b) => webcrypto.subtle.digest('SHA-256', b),
      create: () => face,
      add: vi.fn(),
      delete: vi.fn(),
    };
    const bridge = {
      channels: ['desktop.media.project.folder.font-read'],
      invoke: async () => ({ kind: 'ready', ...identity, data: bytes }),
    };
    let current = true;
    const pending = loadFolderProjectFont(
      bridge,
      'project',
      'body',
      identity,
      () => current,
      platform,
    );
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    current = false;
    finish();
    expect(await pending).toBeUndefined();
    expect(platform.delete).toHaveBeenCalledOnce();
  });
});
