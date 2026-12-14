/** Byte-only building block. The caller must establish project ownership before calling. */
export interface ProjectFontPlatform {
  digest(bytes: ArrayBuffer): Promise<ArrayBuffer>;
  create(family: string, bytes: ArrayBuffer): { load(): Promise<unknown> };
  add(face: { load(): Promise<unknown> }): void;
  delete(face: { load(): Promise<unknown> }): void;
}

const MAX_FONT_BYTES = 20 * 1024 * 1024;
const registeredFontSources = new Map<string, Map<FontFace, ArrayBuffer>>();

/** Reuse the verified bytes when the desktop Monitor renders the same face off-thread. */
export function projectFontSource(family: string): ArrayBuffer | undefined {
  return registeredFontSources.get(family)?.values().next().value;
}

/** Register one verified face under a content-derived, CSS-safe private family name. */
export async function registerProjectFont(
  bytes: Uint8Array,
  expectedSha256: string,
  platform: ProjectFontPlatform = browserPlatform(),
): Promise<{ readonly family: string; dispose(): void }> {
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength < 12 ||
    bytes.byteLength > MAX_FONT_BYTES ||
    !/^[a-f0-9]{64}$/.test(expectedSha256)
  )
    throw new Error('Invalid project font');
  // Snapshot before asynchronous hashing; the same bytes must reach the font parser.
  const copy = new Uint8Array(bytes);
  const signature = Array.from(copy.subarray(0, 4)).join(',');
  if (!['0,1,0,0', '79,84,84,79', '119,79,70,70', '119,79,70,50'].includes(signature)) {
    throw new Error('Invalid project font');
  }
  const digest = new Uint8Array(await platform.digest(copy.buffer));
  const actual = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  if (actual !== expectedSha256) throw new Error('Invalid project font');
  const family = `joy-project-${actual}`;
  const face = platform.create(family, copy.buffer);
  await face.load();
  platform.add(face);
  let disposed = false;
  return {
    family,
    dispose() {
      if (!disposed) {
        disposed = true;
        platform.delete(face);
      }
    },
  };
}

function browserPlatform(): ProjectFontPlatform {
  const sources = new WeakMap<object, { family: string; bytes: ArrayBuffer }>();
  return {
    digest: (bytes) => crypto.subtle.digest('SHA-256', bytes),
    create: (family, bytes) => {
      const face = new FontFace(family, bytes);
      sources.set(face, { family, bytes });
      return face;
    },
    add: (face) => {
      document.fonts.add(face as FontFace);
      const source = sources.get(face)!;
      const registered = registeredFontSources.get(source.family) ?? new Map();
      registered.set(face as FontFace, source.bytes);
      registeredFontSources.set(source.family, registered);
      window.dispatchEvent(new Event('joy-project-fonts-changed'));
    },
    delete: (face) => {
      document.fonts.delete(face as FontFace);
      const family = sources.get(face)!.family;
      const registered = registeredFontSources.get(family);
      registered?.delete(face as FontFace);
      if (registered?.size === 0) registeredFontSources.delete(family);
      window.dispatchEvent(new Event('joy-project-fonts-changed'));
    },
  };
}
