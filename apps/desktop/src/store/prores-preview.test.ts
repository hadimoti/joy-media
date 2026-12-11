import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ProresPreviewController } from './prores-preview.js';
import type { createSavedFolderOriginalControl } from './saved-folder-original-service.js';

it('creates a separately identified derivative and revokes it with its original lease', async () => {
  const root = await mkdtemp(join(tmpdir(), 'joy-prores-test-'));
  try {
    const file = join(root, 'source.mov');
    const fixture = spawnSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=red:size=64x64:rate=5:duration=1',
      '-f',
      'lavfi',
      '-i',
      'sine=sample_rate=48000:duration=1',
      '-c:v',
      'prores_ks',
      '-profile:v',
      '4',
      '-pix_fmt',
      'yuva444p10le',
      '-c:a',
      'pcm_s16le',
      file,
    ]);
    expect(fixture.status).toBe(0);
    const original = await readFile(file);
    const sha256 = createHash('sha256').update(original).digest('hex');
    let current = true;
    const release = vi.fn(async () => {
      current = false;
    });
    const lease = {
      open: async () => ({
        kind: 'opened',
        projectId: 'p',
        assetId: 'a',
        revision: 'r',
        token: 'a'.repeat(48),
        sha256,
        bytes: original.length,
        mimeType: 'video/quicktime',
      }),
      release,
      serve: async (request: Request) =>
        current
          ? new Response(request.method === 'HEAD' ? null : new Uint8Array(original))
          : new Response(null, { status: 404 }),
    } as unknown as ReturnType<typeof createSavedFolderOriginalControl>;
    const control = new ProresPreviewController(lease, root);
    const result = await control.prepare('p', { assetId: 'a', revision: 'r' }, sha256);
    expect(result.kind).toBe('ready');
    if (result.kind !== 'ready') throw new Error('Conversion failed');
    expect(result).toMatchObject({ sourceSha256: sha256, mimeType: 'video/webm' });
    expect(result.sha256).not.toBe(sha256);
    expect(await control.access('other', result.token)).toBeUndefined();
    expect(await control.access('p', result.token)).toBeDefined();
    const url = 'joy-media-app://renderer/_joy-prores-preview/' + result.token;
    const partial = await control.serve(new Request(url, { headers: { range: 'bytes=0-3' } }));
    expect(partial.status).toBe(206);
    expect((await partial.arrayBuffer()).byteLength).toBe(4);
    current = false;
    expect(await control.access('p', result.token)).toBeUndefined();
    expect((await control.serve(new Request(url))).status).toBe(404);
    await control.release('p', result.token);
    expect(release).toHaveBeenCalledOnce();
    expect(await readdir(root)).toEqual(['source.mov']);
    await control.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it('waits for and releases an original lease that opens after shutdown begins', async () => {
  let finish!: (value: unknown) => void;
  const opened = new Promise((resolve) => {
    finish = resolve;
  });
  const release = vi.fn(async () => undefined);
  const lease = { open: () => opened, release } as unknown as ReturnType<
    typeof createSavedFolderOriginalControl
  >;
  const control = new ProresPreviewController(lease);
  const task = control.prepare('p', { assetId: 'a', revision: 'r' }, 'b'.repeat(64));
  const close = control.close();
  finish({
    kind: 'opened',
    projectId: 'p',
    assetId: 'a',
    revision: 'r',
    token: 'a'.repeat(48),
    sha256: 'b'.repeat(64),
    bytes: 1,
    mimeType: 'video/quicktime',
  });
  expect(await task).toEqual({ kind: 'unavailable' });
  await close;
  expect(release).toHaveBeenCalledOnce();
});

it('does not wait for another project when releasing pending work', async () => {
  const finish = new Map<string, (value: unknown) => void>();
  const lease = {
    open: (projectId: string) =>
      new Promise((resolve) => {
        finish.set(projectId, resolve);
      }),
    release: async () => undefined,
  } as unknown as ReturnType<typeof createSavedFolderOriginalControl>;
  const control = new ProresPreviewController(lease);
  const first = control.prepare('a', { assetId: 'a', revision: 'r' }, 'b'.repeat(64));
  const second = control.prepare('b', { assetId: 'b', revision: 'r' }, 'b'.repeat(64));
  const releasing = control.releaseProject('b');
  finish.get('b')!({ kind: 'unavailable' });
  expect(
    await Promise.race([
      releasing.then(() => 'released'),
      new Promise((resolve) => setTimeout(() => resolve('blocked'), 200)),
    ]),
  ).toBe('released');
  finish.get('a')!({ kind: 'unavailable' });
  await Promise.all([first, second]);
  await control.close();
});
