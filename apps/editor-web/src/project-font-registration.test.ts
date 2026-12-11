import { createHash, webcrypto } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { registerProjectFont, type ProjectFontPlatform } from './project-font-registration.js';

const fixture = () => new Uint8Array([0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
function platform() {
  const face = { load: vi.fn(async () => undefined) };
  const adapter: ProjectFontPlatform = {
    digest: (bytes) => webcrypto.subtle.digest('SHA-256', bytes),
    create: vi.fn(() => face),
    add: vi.fn(),
    delete: vi.fn(),
  };
  return { adapter, face };
}

describe('project font byte registration building block', () => {
  it('hashes a snapshot, loads before registration, and disposes exactly its face once', async () => {
    const bytes = fixture();
    const expected = hash(bytes);
    const { adapter, face } = platform();
    const pending = registerProjectFont(bytes, expected, adapter);
    bytes[0] = 5;
    const registered = await pending;
    expect(registered.family).toBe(`joy-project-${expected}`);
    expect(face.load).toHaveBeenCalledOnce();
    expect(adapter.add).toHaveBeenCalledWith(face);
    expect(face.load.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(adapter.add).mock.invocationCallOrder[0]!,
    );
    registered.dispose();
    registered.dispose();
    expect(adapter.delete).toHaveBeenCalledOnce();
    expect(adapter.delete).toHaveBeenCalledWith(face);
  });

  it('rejects URLs, oversized or unrecognized bytes, malformed and mismatched identities', async () => {
    const { adapter } = platform();
    const good = fixture();
    for (const [bytes, identity] of [
      ['https://example.invalid/font.woff', hash(good)],
      [new Uint8Array(20 * 1024 * 1024 + 1), hash(good)],
      [new Uint8Array(12), hash(good)],
      [good, 'not-a-digest'],
      [good, '0'.repeat(64)],
    ] as const) {
      await expect(registerProjectFont(bytes as Uint8Array, identity, adapter)).rejects.toThrow(
        'Invalid project font',
      );
    }
    expect(adapter.create).not.toHaveBeenCalled();
  });

  it('does not register a face rejected by the font parser', async () => {
    const { adapter, face } = platform();
    face.load.mockRejectedValueOnce(new Error('bad font'));
    const bytes = fixture();
    await expect(registerProjectFont(bytes, hash(bytes), adapter)).rejects.toThrow();
    expect(adapter.add).not.toHaveBeenCalled();
  });
});
