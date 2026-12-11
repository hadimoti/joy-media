import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync } from 'fflate';
import { expect, it } from 'vitest';
import { exportOtioCuts } from '@joy-media/timeline-engine';
import { createOtiozBundle, otiozOutsideProject } from './otioz-bundle.js';

it('streams deduplicated verified media into portable ASWF bundle entries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'joy-otioz-'));
  try {
    const source = join(root, 'private-source.bin');
    const bytes = Buffer.from('synthetic owned original');
    await writeFile(source, bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const exported = exportOtioCuts({
      id: 'v',
      kind: 'video',
      name: 'V',
      order: 0,
      enabled: true,
      locked: false,
      clips: [
        {
          id: 'a',
          kind: 'video',
          assetId: 'asset-a',
          startUs: 0,
          durationUs: 123456,
          sourceInUs: 17,
        },
        {
          id: 'b',
          kind: 'video',
          assetId: 'asset-b',
          startUs: 123456,
          durationUs: 789012,
          sourceInUs: 23,
        },
      ],
    });
    if (!exported.ok) throw new Error('cut list refused');
    const output = join(root, 'stage.otioz');
    const media = ['asset-a', 'asset-b'].map((assetId) => ({
      assetId,
      path: source,
      sha256,
      bytes: bytes.length,
      extension: 'mp4' as const,
    }));
    const report = await createOtiozBundle(output, exported.value, media);
    const archive = await readFile(output);
    expect(report).toMatchObject({
      bytes: archive.length,
      sha256: createHash('sha256').update(archive).digest('hex'),
      mediaCount: 1,
    });
    const entries = unzipSync(archive);
    expect(Object.keys(entries).sort()).toEqual([
      'content.otio',
      `media/${sha256}.mp4`,
      'version.txt',
    ]);
    expect(Buffer.from(entries['version.txt']!).toString()).toBe('1.0.0');
    expect(Buffer.from(entries[`media/${sha256}.mp4`]!)).toEqual(bytes);
    const json = Buffer.from(entries['content.otio']!).toString();
    expect(json).not.toContain(root);
    const clips = JSON.parse(json).tracks.children[0].children;
    expect(
      clips.map(
        (clip: { media_references: { DEFAULT_MEDIA: { target_url: string } } }) =>
          clip.media_references.DEFAULT_MEDIA.target_url,
      ),
    ).toEqual([`media/${sha256}.mp4`, `media/${sha256}.mp4`]);
    await expect(createOtiozBundle(output, exported.value, media)).rejects.toThrow();
    await expect(
      createOtiozBundle(
        join(root, 'changed.otioz'),
        exported.value,
        media.map((item) => ({ ...item, sha256: '0'.repeat(64) })),
      ),
    ).rejects.toThrow('changed');
    const controller = new AbortController();
    const reason = new Error('cancelled');
    controller.abort(reason);
    await expect(
      createOtiozBundle(join(root, 'cancelled.otioz'), exported.value, media, controller.signal),
    ).rejects.toBe(reason);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('refuses the project folder and a junction to it before staging', async () => {
  const root = await mkdtemp(join(tmpdir(), 'joy-otioz-path-'));
  try {
    const project = join(root, 'source.joyproj');
    const inside = join(project, 'assets');
    const alias = join(root, 'alias');
    await mkdir(inside, { recursive: true });
    await symlink(inside, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(otiozOutsideProject(project, join(inside, 'bundle.otioz'))).rejects.toThrow(
      'outside',
    );
    await expect(otiozOutsideProject(project, join(alias, 'bundle.otioz'))).rejects.toThrow(
      'outside',
    );
    expect(await otiozOutsideProject(project, join(root, 'bundle.otioz'))).toContain(
      'bundle.otioz',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
