import type { AssetRecordV1 } from '@joy-media/project-schema';
import { inspectFolderMediaImport } from './folder-media-preview.js';

const CHANNEL = 'desktop.media.project.folder.prores-preview';
const HASH = /^[a-f0-9]{64}$/u;
const TOKEN = /^[a-f0-9]{48}$/u;

/** A monitor-only derivative: the native endpoint retains the saved-original lease. */
export async function openProresPreview(projectId: string, asset: AssetRecordV1) {
  const bridge = window.joyDesktop;
  if (
    window.location.origin !== 'joy-media-app://renderer' ||
    !bridge?.channels?.includes(CHANNEL) ||
    asset.kind !== 'video' ||
    asset.originalIdentity !== undefined ||
    typeof asset.sha256 !== 'string' ||
    !HASH.test(asset.sha256) ||
    asset.descriptor?.mimeType?.toLowerCase() !== 'video/quicktime' ||
    document.createElement('video').canPlayType('video/quicktime; codecs="ap4h"') !== ''
  )
    return undefined;
  const saved = await inspectFolderMediaImport(projectId);
  if (saved.kind !== 'ready') return undefined;
  const response: unknown = await bridge.invoke(CHANNEL, {
    version: 1,
    action: 'open',
    projectId,
    assetId: asset.id,
    revision: saved.revision,
    sha256: asset.sha256,
  });
  if (!response || typeof response !== 'object') return undefined;
  const result = response as Record<string, unknown>;
  if (result.kind === 'unsupported' || result.kind === 'unavailable') return undefined;
  const token =
    result.kind === 'ready' && typeof result.token === 'string' && TOKEN.test(result.token)
      ? result.token
      : undefined;
  let released = false;
  const release = () => {
    if (released || !token) return;
    released = true;
    void bridge
      .invoke(CHANNEL, { version: 1, action: 'release', projectId, token })
      .catch(() => undefined);
  };
  if (
    !token ||
    result.sourceSha256 !== asset.sha256 ||
    typeof result.sha256 !== 'string' ||
    !HASH.test(result.sha256) ||
    typeof result.bytes !== 'number' ||
    !Number.isSafeInteger(result.bytes) ||
    result.bytes < 1 ||
    result.bytes >= 1024 ** 3 ||
    result.mimeType !== 'video/webm'
  ) {
    release();
    throw new Error(
      'The saved video preview could not be prepared. Check available disk space and try again.',
    );
  }
  return {
    url: 'joy-media-app://renderer/_joy-prores-preview/' + token,
    mimeType: 'video/webm',
    release,
  };
}
