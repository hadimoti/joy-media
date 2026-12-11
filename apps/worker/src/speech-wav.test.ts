import { describe, expect, it } from 'vitest';
import { validateWav } from './local-speech.js';

function chunk(id: string, content: Buffer): Buffer {
  const result = Buffer.alloc(8 + content.length + (content.length % 2));
  result.write(id, 0, 'ascii');
  result.writeUInt32LE(content.length, 4);
  content.copy(result, 8);
  return result;
}

function wav(...extra: Buffer[]): Buffer {
  const format = Buffer.alloc(16);
  format.writeUInt16LE(1, 0);
  format.writeUInt16LE(1, 2);
  format.writeUInt32LE(24000, 4);
  format.writeUInt32LE(48000, 8);
  format.writeUInt16LE(2, 12);
  format.writeUInt16LE(16, 14);
  const body = Buffer.concat([
    Buffer.from('WAVE'),
    chunk('fmt ', format),
    ...extra,
    chunk('data', Buffer.alloc(4800)),
  ]);
  const header = Buffer.alloc(8);
  header.write('RIFF');
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

describe('speech WAV duration', () => {
  it('measures standard PCM audio', () => {
    expect(validateWav(wav())).toBe(100000);
  });

  it('reads audio data after an odd-sized metadata chunk containing the word data', () => {
    expect(validateWav(wav(chunk('JUNK', Buffer.from('metadata!'))))).toBe(100000);
  });

  it('rejects a chunk extending beyond the declared RIFF container', () => {
    const bytes = wav();
    bytes.writeUInt32LE(36, 4);
    expect(() => validateWav(bytes)).toThrow();
  });

  it('rejects a metadata chunk whose declared length exceeds the container', () => {
    const bytes = wav(chunk('JUNK', Buffer.from('x')));
    bytes.writeUInt32LE(bytes.length, 40);
    expect(() => validateWav(bytes)).toThrow();
  });
});
