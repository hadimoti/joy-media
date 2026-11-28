import type { ReplacementVerdict } from './media-relink.js';

/** Use only an explicit native classification; a failed IPC is never local-only. */
export async function restoreDesktopOriginal(
  bridge: { invoke(channel: string, payload?: unknown): Promise<unknown> },
  request: { projectId: string; expectedRevision: string; assetId: string; bytes: number },
  file: Blob,
  stillWanted: () => boolean,
  assertActive: () => void,
): Promise<ReplacementVerdict> {
  const prefix = 'desktop.media.project.original.restore.';
  let begun = false;
  try {
    assertActive();
    if (!stillWanted()) return { ok: false, reason: 'stale' };
    const result = await bridge.invoke(prefix + 'begin', request);
    if (typeof result !== 'object' || result === null || !('kind' in result))
      return { ok: false, reason: 'write-failed' };
    if (result.kind === 'local-only') return { ok: true };
    if (result.kind !== 'native') return { ok: false, reason: 'write-failed' };
    begun = true;
    for (let offset = 0; offset < file.size; offset += 4 * 1024 * 1024) {
      assertActive();
      if (!stillWanted()) return { ok: false, reason: 'stale' };
      const chunk = new Uint8Array(
        await file.slice(offset, offset + 4 * 1024 * 1024).arrayBuffer(),
      );
      await bridge.invoke(prefix + 'chunk', { ...request, offset, chunk });
    }
    assertActive();
    if (!stillWanted()) return { ok: false, reason: 'stale' };
    await bridge.invoke(prefix + 'finish', request);
    begun = false;
    return { ok: true };
  } catch {
    return { ok: false, reason: 'write-failed' };
  } finally {
    if (begun) await bridge.invoke(prefix + 'abort', request).catch(() => undefined);
  }
}
