import { randomUUID } from 'node:crypto';
import type { Session } from 'electron';
import { isPermissionGranted } from '../permission-policy.js';
import { originOfPageUrl } from '../origin-policy.js';

const EDITOR_URL = 'joy-media-app://renderer/index.html';
const EDITOR_ORIGIN = 'joy-media-app://renderer';
const GRANT_LIFETIME_MS = 5_000;

type Frame = { readonly url: string };
type Contents = { readonly mainFrame: Frame; getURL(): string };
type EditorWindow = { readonly webContents: Contents; isDestroyed(): boolean };
type FrameEvent = { readonly sender: Contents; readonly senderFrame: Frame | null };
type RequestDetails = {
  readonly isMainFrame: boolean;
  readonly requestingUrl: string;
  readonly mediaTypes?: readonly string[] | undefined;
  readonly securityOrigin?: string | undefined;
};

/** The caller must independently establish that begin follows the recorder's trusted click. */
export function createVoiceoverPermission(options: {
  readonly currentWindow: () => EditorWindow | undefined;
  readonly shuttingDown: () => boolean;
  readonly now?: () => number;
  readonly newId?: () => string;
}) {
  const now = options.now ?? (() => performance.now());
  const newId = options.newId ?? randomUUID;
  let grant: { id: string; contents: Contents; frame: Frame; expiresAt: number } | undefined;

  function trusted(event: FrameEvent): boolean {
    const window = options.currentWindow();
    return (
      !options.shuttingDown() &&
      window !== undefined &&
      !window.isDestroyed() &&
      event.sender === window.webContents &&
      event.senderFrame !== null &&
      event.senderFrame === window.webContents.mainFrame &&
      event.senderFrame.url === EDITOR_URL
    );
  }

  return {
    begin(event: FrameEvent): string | undefined {
      if (!trusted(event) || event.senderFrame === null) return undefined;
      const id = newId();
      grant = {
        id,
        contents: event.sender,
        frame: event.senderFrame,
        expiresAt: now() + GRANT_LIFETIME_MS,
      };
      return id;
    },
    cancel(event: FrameEvent, id: unknown): void {
      if (trusted(event) && typeof id === 'string' && grant?.id === id) grant = undefined;
    },
    revoke(): void {
      grant = undefined;
    },
    check(
      permission: string,
      requestingOrigin: string,
      details: { readonly requestingUrl?: string | undefined },
    ): boolean {
      // A check must never grant media on its own: Chromium can use a positive
      // check without making a request, bypassing the one-shot consumption.
      return isPermissionGranted(permission, details.requestingUrl || requestingOrigin);
    },
    request(contents: Contents, permission: string, details: RequestDetails): boolean {
      if (permission !== 'media')
        return isPermissionGranted(permission, details.requestingUrl || contents.getURL());
      const active = grant;
      if (active === undefined) return false;
      if (now() >= active.expiresAt) {
        grant = undefined;
        return false;
      }
      if (
        contents !== active.contents ||
        details.isMainFrame !== true ||
        !trusted({ sender: contents, senderFrame: active.frame }) ||
        details.requestingUrl !== EDITOR_URL ||
        (details.securityOrigin !== undefined &&
          originOfPageUrl(details.securityOrigin) !== EDITOR_ORIGIN)
      )
        return false;
      // Consume even a malformed or mixed-media request from the authorized frame.
      grant = undefined;
      return (
        Array.isArray(details.mediaTypes) &&
        details.mediaTypes.length === 1 &&
        details.mediaTypes[0] === 'audio'
      );
    },
  };
}

/** Install both Electron hooks together so a check cannot bypass a one-shot request. */
export function installVoiceoverPermission(
  session: Pick<Session, 'setPermissionCheckHandler' | 'setPermissionRequestHandler'>,
  permission: ReturnType<typeof createVoiceoverPermission>,
): void {
  session.setPermissionCheckHandler((_contents, name, origin, details) =>
    permission.check(name, origin, details),
  );
  session.setPermissionRequestHandler((contents, name, callback, details) => {
    callback(permission.request(contents, name, details));
  });
}
