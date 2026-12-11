import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { registerHeadlessProjectFonts } from './headless-project-fonts.js';
import type { ProjectFontPlatform } from './project-font-registration.js';

const bytes = new Uint8Array([119, 79, 70, 50, 0, 0, 0, 0, 0, 0, 0, 0]);
const sha256 = createHash('sha256').update(bytes).digest('hex');
const family = `joy-project-${sha256}`;
const project = {
  assets: {
    font: {
      id: 'font',
      kind: 'other',
      sha256,
      bytes: bytes.length,
      descriptor: { mimeType: 'font/woff2' },
    },
  },
  projectFonts: { main: { assetId: 'font', sha256 } },
  visualObjects: { title: { id: 'title', kind: 'text', textStyle: { fontFamily: family } } },
};

function platform() {
  const created: string[] = [];
  const added = vi.fn();
  const removed = vi.fn();
  const api: ProjectFontPlatform = {
    digest: async (data) =>
      new Uint8Array(createHash('sha256').update(new Uint8Array(data)).digest()).buffer,
    create: (name) => {
      created.push(name);
      return { load: async () => undefined };
    },
    add: added,
    delete: removed,
  };
  return { api, created, added, removed };
}

it('registers exactly the verified declared font and releases its face', async () => {
  const value = platform();
  const load = vi.fn(async () => new Blob([bytes]));
  const release = await registerHeadlessProjectFonts(
    project as never,
    load,
    new AbortController().signal,
    value.api,
  );
  expect(load).toHaveBeenCalledWith('font', expect.any(AbortSignal));
  expect(value.created).toEqual([family]);
  expect(value.added).toHaveBeenCalledOnce();
  release();
  release();
  expect(value.removed).toHaveBeenCalledOnce();
});

it('refuses absent, tampered, or undeclared original bytes', async () => {
  const value = platform();
  await expect(
    registerHeadlessProjectFonts(
      project as never,
      async () => undefined,
      new AbortController().signal,
      value.api,
    ),
  ).rejects.toThrow(/font/i);
  await expect(
    registerHeadlessProjectFonts(
      project as never,
      async () => new Blob([new Uint8Array(12)]),
      new AbortController().signal,
      value.api,
    ),
  ).rejects.toThrow(/font/i);
  await expect(
    registerHeadlessProjectFonts(
      { ...project, projectFonts: {} } as never,
      async () => new Blob([bytes]),
      new AbortController().signal,
      value.api,
    ),
  ).rejects.toThrow(/font/i);
  expect(value.added).not.toHaveBeenCalled();
});

it('releases a registered face if cancellation arrives during loading', async () => {
  const controller = new AbortController();
  const value = platform();
  const originalCreate = value.api.create;
  const api: ProjectFontPlatform = {
    ...value.api,
    create: (name, data) => {
      const face = originalCreate(name, data);
      return {
        load: async () => {
          await face.load();
          controller.abort();
        },
      };
    },
  };
  await expect(
    registerHeadlessProjectFonts(
      project as never,
      async () => new Blob([bytes]),
      controller.signal,
      api,
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(value.added).toHaveBeenCalledOnce();
  expect(value.removed).toHaveBeenCalledOnce();
});
