import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { createMediaChannelHandlers, type MediaChannelDeps } from './media-channel.js';

describe('configured Whisper word timing', () => {
  it.each(['en-US', 'fa-IR'] as const)(
    'uses valid nested %s words when top-level intervals collapse',
    async (language) => {
      const word = language === 'fa-IR' ? 'سلام' : 'Hello';
      const server = createServer((_request, response) => {
        response.end(
          JSON.stringify({
            words: [{ word: 'invalid', start: 0.1, end: 0.1000001 }],
            segments: [{ words: [{ word, start: 1.25, end: 1.75 }] }],
          }),
        );
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('No test address');
        const deps = {
          whisper: {
            getEndpoint: () => ({
              endpoint: `http://127.0.0.1:${address.port}/v1`,
              modelId: 'synthetic',
            }),
          },
        } as MediaChannelDeps;
        const handlers = createMediaChannelHandlers(deps);
        const result = await handlers['desktop.media.speech.transcribe']({
          language,
          media: new Uint8Array([1]),
          mediaType: 'audio/wav',
        });
        expect(result).toMatchObject({
          ok: true,
          data: { language, words: [{ text: word, startUs: 1_250_000, endUs: 1_750_000 }] },
        });
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
    },
  );
});
