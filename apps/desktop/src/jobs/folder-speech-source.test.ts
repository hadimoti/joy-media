import { describe, expect, it, vi } from 'vitest';
import { createFolderSpeechSource } from './folder-speech-source.js';
import type { DispatchJob } from './job-dispatch.js';

describe('saved folder speech source', () => {
  it('streams the admitted identity and releases it; rejects a changed revision identity', async () => {
    const token = 'a'.repeat(48);
    const binding = {
      projectId: 'project-1',
      revision: 'rev-1',
      assetId: 'asset-1',
      sha256: 'b'.repeat(64),
      bytes: 3,
    };
    const openSavedOriginal = vi.fn(async () => ({
      kind: 'opened',
      token,
      ...binding,
      mimeType: 'audio/wav',
    }));
    const releaseSavedOriginal = vi.fn(async () => undefined);
    const serveSavedOriginal = vi.fn(
      async () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-length': '3' } }),
    );
    const open = createFolderSpeechSource({
      openSavedOriginal,
      releaseSavedOriginal,
      serveSavedOriginal,
    });
    const job = {
      jobType: 'speech.transcribe',
      refId: 'asset-1',
      payloadJson: JSON.stringify({ folderSource: binding }),
    } as DispatchJob;
    const source = await open(job);
    const chunks: Buffer[] = [];
    for await (const chunk of source.stream) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3]));
    source.release();
    source.release();
    expect(releaseSavedOriginal).toHaveBeenCalledTimes(1);
    openSavedOriginal.mockResolvedValueOnce({
      kind: 'opened',
      token,
      ...binding,
      revision: 'new',
      mimeType: 'audio/wav',
    });
    await expect(open(job)).rejects.toThrow('Saved speech source is unavailable');
    expect(releaseSavedOriginal).toHaveBeenCalledTimes(2);
  });
});
