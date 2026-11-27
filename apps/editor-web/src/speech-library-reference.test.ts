import { describe, expect, it, vi } from 'vitest';
import {
  listSpeechLibraryReferences,
  importSpeechLibraryReference,
  loadSpeechLibraryReference,
  storeMaterializedSpeechReference,
} from './speech-library-reference.js';

const digest = 'a'.repeat(64);
const id = `joylib-${digest}`;
const catalog = {
  assets: [
    {
      id,
      kind: 'audio',
      displayName: 'Narration.wav',
      sha256: digest,
      bytes: 44,
      relativePath: `audio/${id}`,
      descriptor: { mimeType: 'audio/wav' },
    },
    {
      id: `joylib-${'b'.repeat(64)}`,
      kind: 'image',
      displayName: 'photo',
      sha256: 'b'.repeat(64),
      bytes: 44,
      relativePath: `images/joylib-${'b'.repeat(64)}`,
      descriptor: { mimeType: 'image/png' },
    },
  ],
};

describe('speech library reference', () => {
  it('offers only exact public content-addressed audio entries and refuses ambiguous or malformed metadata', () => {
    const refs = listSpeechLibraryReferences(catalog);
    expect(refs).toEqual([
      { id, label: 'Narration.wav', sha256: digest, bytes: 44, mimeType: 'audio/wav' },
    ]);
    expect(
      listSpeechLibraryReferences({
        assets: [...catalog.assets, { ...catalog.assets[0], sha256: 'c'.repeat(64) }],
      }),
    ).toEqual([]);
    expect(
      listSpeechLibraryReferences({ assets: [{ ...catalog.assets[0], internal: true }] }),
    ).toEqual([]);
    expect(
      listSpeechLibraryReferences({
        assets: [{ ...catalog.assets[0], relativePath: '../elsewhere' }],
      }),
    ).toEqual([]);
  });

  it('limits streaming reads to the catalog byte count and cancels a larger source', async () => {
    const ref = listSpeechLibraryReferences(catalog)[0]!;
    let canceled = false;
    const response = new Response(
      new ReadableStream({
        pull(controller) {
          controller.enqueue(new Uint8Array(45));
        },
        cancel() {
          canceled = true;
        },
      }),
    );
    await expect(loadSpeechLibraryReference(ref, async () => response)).rejects.toThrow();
    expect(canceled).toBe(true);
  });

  it('does not persist after the project changes while materializing the reference', async () => {
    let release!: (value: ArrayBuffer) => void;
    const pendingBytes = new Promise<ArrayBuffer>((resolve) => {
      release = resolve;
    });
    const blob = { arrayBuffer: () => pendingBytes } as Blob;
    let active = true;
    const persist = vi.fn(async () => undefined);
    const pending = storeMaterializedSpeechReference(
      blob,
      () => {
        if (!active) throw new Error('project changed');
      },
      persist,
    );
    active = false;
    release(new ArrayBuffer(44));
    await expect(pending).rejects.toThrow('project changed');
    expect(persist).not.toHaveBeenCalled();
  });

  it('verifies bytes before import and rejects changed or oversized sources without registering them', async () => {
    const ref = listSpeechLibraryReferences(catalog)[0]!;
    const store = vi.fn(async () => ({
      id,
      label: ref.label,
      sha256: digest,
      bytes: 44,
      kind: 'audio' as const,
    }));
    const load = vi.fn(
      async () =>
        new Blob(
          [new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0, 87, 65, 86, 69, ...new Array(32).fill(0)])],
          { type: 'audio/wav' },
        ),
    );
    const hash = vi.fn(async () => digest);
    expect(await importSpeechLibraryReference(ref, { load, hash, store })).toMatchObject({ id });
    expect(store).toHaveBeenCalledOnce();
    store.mockClear();
    await expect(
      importSpeechLibraryReference(ref, { load, hash: async () => 'b'.repeat(64), store }),
    ).rejects.toThrow();
    expect(store).not.toHaveBeenCalled();
    await expect(
      importSpeechLibraryReference(ref, {
        load: async () => new Blob(['too long!!']),
        hash,
        store,
      }),
    ).rejects.toThrow();
    expect(store).not.toHaveBeenCalled();
  });
});
