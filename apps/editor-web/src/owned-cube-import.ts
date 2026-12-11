import { MAX_CUBE_LUT_BYTES, parseCubeLut } from '@joy-media/renderer-pixi';
import { importFolderMedia, inspectFolderMediaImport } from './folder-media-preview.js';

export async function validateCubeBlob(blob: Blob): Promise<string> {
  if (blob.size < 1 || blob.size > MAX_CUBE_LUT_BYTES)
    throw new Error('Choose a .cube file no larger than 32 MiB.');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  parseCubeLut(bytes);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function retainedCubeNotice(id: string, cleanupWarning: boolean): string {
  return `Project changed after folder publication; verified original ${id} retained without attaching${cleanupWarning ? '; staging cleanup pending' : ''}`;
}

/** Validate and publish a LUT only to the current native project folder. */
export async function importOwnedCube(file: File, projectId: string, current: () => boolean) {
  if (
    !/\.cube$/iu.test(file.name) ||
    file.name.length > 255 ||
    /[\\/]/u.test(file.name) ||
    file.size < 1 ||
    file.size > MAX_CUBE_LUT_BYTES
  )
    throw new Error('Choose a .cube file no larger than 32 MiB.');
  const check = () => {
    if (!current()) throw new Error('The project or color target changed during LUT import.');
  };
  check();
  const sha256 = await validateCubeBlob(file);
  check();
  const folder = await inspectFolderMediaImport(projectId);
  check();
  if (folder.kind !== 'ready')
    throw new Error('Save this project in a JOY Desktop folder before importing a LUT.');
  const id = 'folder-import-' + crypto.randomUUID().replaceAll('-', '');
  const asset = {
    id,
    kind: 'lut' as const,
    displayName: file.name,
    sha256,
    bytes: file.size,
    descriptor: { mimeType: 'application/x-cube' },
  };
  const result = await importFolderMedia(
    projectId,
    folder.revision,
    { ...asset, mimeType: asset.descriptor.mimeType },
    file,
    current,
  );
  if (result !== 'restored' && result !== 'restored-cleanup-pending')
    throw new Error(
      result === 'unconfirmed'
        ? `Folder publication unconfirmed for ${id}; reconcile before retrying, do not use the shared library`
        : 'The project LUT could not be safely imported.',
    );
  const cleanupWarning = result === 'restored-cleanup-pending';
  if (!current()) throw new Error(retainedCubeNotice(id, cleanupWarning));
  return { asset, cleanupWarning };
}
