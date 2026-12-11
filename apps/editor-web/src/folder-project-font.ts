import { registerProjectFont, type ProjectFontPlatform } from './project-font-registration.js';

const CHANNEL = 'desktop.media.project.folder.font-read';
const unavailable = undefined;

type FontIdentity = { readonly sha256: string; readonly bytes: number; readonly mimeType: string };
type Bridge = {
  readonly channels: readonly string[];
  invoke(channel: string, payload: unknown): Promise<unknown>;
};

/** The identity must come from the current saved project. The native worker independently checks it. */
export async function loadFolderProjectFont(
  bridge: Bridge,
  projectId: string,
  fontId: string,
  identity: FontIdentity,
  stillCurrent: () => boolean,
  platform?: ProjectFontPlatform,
): Promise<{ readonly family: string; dispose(): void } | undefined> {
  const current = () => {
    try {
      return stillCurrent();
    } catch {
      return false;
    }
  };
  if (
    !bridge.channels.includes(CHANNEL) ||
    !current() ||
    !/^[a-f0-9]{64}$/u.test(identity.sha256) ||
    !Number.isSafeInteger(identity.bytes) ||
    identity.bytes < 12 ||
    identity.bytes > 20 * 1024 * 1024 ||
    !['font/ttf', 'font/otf', 'font/woff', 'font/woff2'].includes(identity.mimeType)
  )
    return unavailable;
  try {
    const response = await bridge.invoke(CHANNEL, { version: 1, projectId, fontId });
    if (!current() || !response || typeof response !== 'object' || Array.isArray(response))
      return unavailable;
    const value = response as Record<string, unknown>;
    if (
      value.kind !== 'ready' ||
      value.sha256 !== identity.sha256 ||
      value.bytes !== identity.bytes ||
      value.mimeType !== identity.mimeType ||
      !(value.data instanceof Uint8Array) ||
      value.data.byteLength !== identity.bytes
    )
      return unavailable;
    const registration = await registerProjectFont(value.data, identity.sha256, platform);
    if (!current()) {
      registration.dispose();
      return unavailable;
    }
    return registration;
  } catch {
    return unavailable;
  }
}
