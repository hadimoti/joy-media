import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, relative, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  materializeProjectFolderAsset,
  readSavedProjectLifecycleFromDatabase,
  type ProjectFolderHandle,
} from '@joy-media/project-persistence/desktop';

const unavailable = { kind: 'unavailable' } as const;
const fontMimes = ['font/ttf', 'font/otf', 'font/woff', 'font/woff2'];

/** Only a saved projectFonts entry can authorize a font read. */
export async function readFolderFont(
  handle: ProjectFolderHandle,
  db: DatabaseSync,
  fontId: string,
  scratchRoot?: string,
) {
  const state = readSavedProjectLifecycleFromDatabase(db, handle.projectId);
  if (state.kind !== 'found' || state.state !== 'active') return unavailable;
  const visual = state.head.bundle.visual;
  const font =
    visual.projectFonts && Object.hasOwn(visual.projectFonts, fontId)
      ? visual.projectFonts[fontId]
      : undefined;
  const asset =
    font && Object.hasOwn(visual.assets, font.assetId) ? visual.assets[font.assetId] : undefined;
  const mime = asset?.descriptor?.mimeType;
  if (
    !font ||
    !asset ||
    asset.id !== font.assetId ||
    asset.kind !== 'other' ||
    asset.originalIdentity !== undefined ||
    !/^[a-f0-9]{64}$/u.test(font.sha256) ||
    asset.sha256 !== font.sha256 ||
    typeof asset.bytes !== 'number' ||
    !Number.isSafeInteger(asset.bytes) ||
    asset.bytes < 12 ||
    asset.bytes > 20 * 1024 * 1024 ||
    typeof mime !== 'string' ||
    !fontMimes.includes(mime)
  )
    return unavailable;
  const scratch = await realpath(scratchRoot ?? tmpdir());
  const root = await realpath(handle.root);
  const relation = relative(root, scratch);
  if (!isAbsolute(relation) && relation !== '..' && !relation.startsWith('..' + sep))
    return unavailable;
  const result = await materializeProjectFolderAsset(
    handle,
    { id: asset.id, kind: 'other', sha256: font.sha256, bytes: asset.bytes, mimeType: mime },
    scratch,
  );
  if (!result.ok) return unavailable;
  try {
    const data = await readFile(result.value.path);
    if (
      data.length !== asset.bytes ||
      createHash('sha256').update(data).digest('hex') !== font.sha256
    )
      return unavailable;
    const current = readSavedProjectLifecycleFromDatabase(db, handle.projectId);
    if (
      current.kind !== 'found' ||
      current.state !== 'active' ||
      current.head.revision !== state.head.revision
    )
      return unavailable;
    return {
      kind: 'ready' as const,
      sha256: font.sha256,
      bytes: asset.bytes,
      mimeType: mime,
      data: new Uint8Array(data),
    };
  } finally {
    await result.value.dispose();
  }
}
