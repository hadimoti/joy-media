import {
  initializeDesktopProfileSettings,
  readDesktopProfileSettings,
  writeDesktopProfileSetting,
} from '@joy-media/project-persistence/desktop';
import {
  profileRecord,
  ProfileSettingsError,
  type ProfileSettingsBridgeRequest,
} from '@joy-media/project-persistence';
import { isAllowedEditorOrigin, originOfPageUrl } from '../origin-policy.js';
import { isElectronObjectDestroyedError } from './trusted-window-delivery.js';

/** Main verifies the real editor frame before entering this bounded, two-key-only dispatcher. */
export function dispatchProfileSettingsBridge(profile: string, request: unknown): unknown {
  if (!profileRecord(request))
    throw new ProfileSettingsError('PROFILE_INVALID', 'Invalid profile request.');
  const message = request as unknown as ProfileSettingsBridgeRequest;
  if (message.action === 'initialize')
    return initializeDesktopProfileSettings(profile, message.legacy);
  if (message.action === 'read') return readDesktopProfileSettings(profile);
  if (message.action === 'write')
    return writeDesktopProfileSetting(
      profile,
      message.key,
      message.value,
      message.expectedRevision,
    );
  throw new ProfileSettingsError('PROFILE_INVALID', 'Unknown profile request.');
}

/** A stable code survives the preload boundary; no saved bytes enter the error. */
export function profileSettingsBridgeFailure(error: unknown) {
  return {
    ok: false as const,
    code: error instanceof ProfileSettingsError ? error.code : 'PROFILE_STORAGE_UNAVAILABLE',
    error:
      'Profile settings were not saved. Reload the editor to review its current revision; malformed records are preserved.',
  };
}

/** Reject subframes and other windows even if their URL has the editor origin. */
export function isProfileSettingsMainFrame(
  event: {
    readonly sender: unknown;
    readonly senderFrame: {
      readonly url: string;
      readonly detached?: boolean;
      isDestroyed?: () => boolean;
    } | null;
  },
  window:
    | {
        isDestroyed?: () => boolean;
        readonly webContents: {
          isDestroyed?: () => boolean;
          readonly mainFrame: unknown;
        };
      }
    | undefined,
): boolean {
  if (!window) return false;
  try {
    if (typeof window.isDestroyed === 'function' && window.isDestroyed()) return false;
    const wc = window.webContents;
    if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) return false;
    const mainFrame = wc.mainFrame;
    if (
      event.sender !== wc ||
      event.senderFrame === null ||
      event.senderFrame !== mainFrame ||
      event.senderFrame.detached === true ||
      (typeof event.senderFrame.isDestroyed === 'function' && event.senderFrame.isDestroyed())
    ) {
      return false;
    }
    const origin = originOfPageUrl(event.senderFrame.url ?? '');
    return origin !== undefined && isAllowedEditorOrigin(origin);
  } catch (error) {
    if (isElectronObjectDestroyedError(error)) return false;
    throw error;
  }
}
