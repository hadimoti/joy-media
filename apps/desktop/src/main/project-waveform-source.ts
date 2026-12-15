import { createHash } from 'node:crypto';
import { mkdtemp, open, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { createProjectFolderControl } from '../store/project-folder-service.js';
import { SAVED_ORIGINAL_TOKEN } from '../store/saved-folder-original.js';
import type { WaveformSourceResolution } from './waveform-peak-ipc.js';

type SavedSources = Pick<
  ReturnType<typeof createProjectFolderControl>,
  | 'openSavedOriginalForWaveform'
  | 'checkSavedOriginalLive'
  | 'releaseSavedOriginal'
  | 'serveSavedOriginal'
>;
interface ProjectRequest {
  readonly projectId: string;
  readonly projectAssetId: string;
  readonly revision: string;
}

/** Keep the saved head lease alive until the verified worker and its last freshness check finish. */
export function createProjectWaveformResolver(folder: SavedSources, tempRoot: string) {
  return async (
    { projectId, projectAssetId, revision }: ProjectRequest,
    signal: AbortSignal,
  ): Promise<WaveformSourceResolution> => {
    signal.throwIfAborted();
    const opened = await folder.openSavedOriginalForWaveform(projectId, {
      assetId: projectAssetId,
      revision,
    });
    if (!opened || typeof opened !== 'object' || !('kind' in opened))
      return { kind: 'unavailable' };
    if (opened.kind === 'stale' || opened.kind === 'missing') return { kind: opened.kind };
    if (opened.kind === 'busy') return { kind: 'busy' };
    if (opened.kind === 'unsupported-size') return { kind: 'unsupported' };
    if (
      opened.kind !== 'opened' ||
      !('token' in opened) ||
      typeof opened.token !== 'string' ||
      !SAVED_ORIGINAL_TOKEN.test(opened.token)
    )
      return { kind: 'unavailable' };
    const token = opened.token;
    let directory: string | undefined;
    let ownedPath: string | undefined;
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      try {
        await folder.releaseSavedOriginal(projectId, token);
      } finally {
        if (ownedPath) await unlink(ownedPath);
        if (directory) await rmdir(directory);
      }
    };
    const isCurrent = () => !released && !signal.aborted;
    const revalidate = async () => {
      if (!isCurrent()) return false;
      const live = await folder.checkSavedOriginalLive(projectId, token);
      return isCurrent() && live.kind === 'current' && live.revision === revision;
    };
    let transferred = false;
    try {
      if (
        !('projectId' in opened) ||
        opened.projectId !== projectId ||
        !('assetId' in opened) ||
        opened.assetId !== projectAssetId ||
        !('revision' in opened) ||
        opened.revision !== revision ||
        !('sha256' in opened) ||
        typeof opened.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(opened.sha256) ||
        !('bytes' in opened) ||
        typeof opened.bytes !== 'number' ||
        !Number.isSafeInteger(opened.bytes) ||
        opened.bytes < 1
      )
        return { kind: 'stale' };
      if (opened.bytes > 0xffffffff + 8) return { kind: 'unsupported' };
      const { bytes, sha256 } = opened;
      if (!(await revalidate())) return { kind: 'stale' };
      directory = await mkdtemp(join(tempRoot, 'joy-waveform-'));
      const path = join(directory, 'source.wav');
      const file = await open(path, 'wx', 0o600);
      ownedPath = path;
      const hash = createHash('sha256');
      let length = 0;
      try {
        const response = await folder.serveSavedOriginal(
          new Request('joy-media-app://renderer/_joy-saved-folder-original/' + token, { signal }),
        );
        if (!response.ok || !response.body) return { kind: 'unavailable' };
        const reader = response.body.getReader();
        try {
          for (;;) {
            signal.throwIfAborted();
            const part = await reader.read();
            if (part.done) break;
            length += part.value.length;
            if (length > bytes) return { kind: 'stale' };
            hash.update(part.value);
            await file.writeFile(part.value, { signal });
          }
        } finally {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }
      } finally {
        await file.close();
      }
      if (length !== bytes || hash.digest('hex') !== sha256 || !(await revalidate()))
        return { kind: 'stale' };
      transferred = true;
      return {
        kind: 'resolved',
        source: { path, witness: { sha256, sourceBytes: bytes }, isCurrent, revalidate, release },
      };
    } finally {
      if (!transferred) await release();
    }
  };
}
