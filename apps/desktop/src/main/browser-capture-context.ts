import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { app, session } from 'electron';
import type {
  BrowserWindow,
  IpcMainInvokeEvent,
  Session,
  WebContents,
  WebFrameMain,
} from 'electron';
import { isAllowedEditorOrigin, originOfPageUrl } from '../origin-policy.js';

/** A main-process-only observation. It does not authenticate any renderer-supplied capture. */
export type BrowserCaptureContextResult =
  | {
      readonly status: 'observed';
      readonly handle: object;
      readonly capture: 'unverified';
      readonly persistentIdentity: 'unsupported';
      readonly backup: false;
      readonly migrationEligible: false;
    }
  | {
      readonly status: 'unsupported';
      readonly capture: 'unverified';
      readonly persistentIdentity: 'unsupported';
      readonly backup: false;
      readonly migrationEligible: false;
    };

type ProfileDirectory = { readonly path: string; readonly device: bigint; readonly inode: bigint };
type Observation = {
  readonly window: BrowserWindow;
  readonly contents: WebContents;
  readonly frame: WebFrameMain;
  readonly session: Session;
  readonly directory: ProfileDirectory;
  active: boolean;
  revoke: () => void;
};

// The empty handle is meaningful only by object identity in this main-process module.
// Cloning, serializing, or sending it to a renderer destroys that identity.
const observations = new WeakMap<object, Observation>();
const activeByContents = new WeakMap<WebContents, Observation>();

function unsupported(): BrowserCaptureContextResult {
  return {
    status: 'unsupported',
    capture: 'unverified',
    persistentIdentity: 'unsupported',
    backup: false,
    migrationEligible: false,
  };
}

function profileDirectory(currentSession: Session): ProfileDirectory | undefined {
  const storage = currentSession.getStoragePath();
  const userData = app.getPath('userData');
  const sessionData = app.getPath('sessionData');
  if (storage === null || !isAbsolute(storage) || !isAbsolute(userData) || !isAbsolute(sessionData))
    return undefined;
  const canonical = realpathSync.native(userData);
  if (realpathSync.native(sessionData) !== canonical || realpathSync.native(storage) !== canonical)
    return undefined;
  const stat = statSync(canonical, { bigint: true });
  if (!stat.isDirectory() || stat.dev === 0n || stat.ino === 0n) return undefined;
  return { path: canonical, device: stat.dev, inode: stat.ino };
}

function current(observation: Observation): boolean {
  if (
    !observation.active ||
    !app.isReady() ||
    observation.window.isDestroyed() ||
    observation.contents.isDestroyed() ||
    observation.window.webContents !== observation.contents ||
    observation.contents.mainFrame !== observation.frame ||
    observation.contents.session !== observation.session ||
    observation.session !== session.defaultSession
  )
    return false;
  const origin = originOfPageUrl(observation.frame.url);
  if (origin === undefined || !isAllowedEditorOrigin(origin, true)) return false;
  const directory = profileDirectory(observation.session);
  return (
    directory !== undefined &&
    directory.path === observation.directory.path &&
    directory.device === observation.directory.device &&
    directory.inode === observation.directory.inode
  );
}

/**
 * Observe only a real IPC event supplied by main and main's own editor window.
 * The caller must keep the returned handle in main and check it around any later work.
 * This checks a context, not the provenance, integrity, or completeness of capture bytes.
 */
export function observeBrowserCaptureContext(
  event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>,
  window: BrowserWindow | undefined,
): BrowserCaptureContextResult {
  let observation: Observation | undefined;
  try {
    if (
      !app.isReady() ||
      window === undefined ||
      window.isDestroyed() ||
      event.sender !== window.webContents ||
      event.sender.isDestroyed() ||
      event.senderFrame === null ||
      event.senderFrame !== event.sender.mainFrame ||
      event.sender.session !== session.defaultSession
    )
      return unsupported();
    const origin = originOfPageUrl(event.senderFrame.url);
    if (origin === undefined || !isAllowedEditorOrigin(origin, true)) return unsupported();
    const directory = profileDirectory(event.sender.session);
    if (directory === undefined) return unsupported();

    // Only one live observation per webContents, so abandoned handles cannot add listeners forever.
    activeByContents.get(event.sender)?.revoke();
    observation = {
      window,
      contents: event.sender,
      frame: event.senderFrame,
      session: event.sender.session,
      directory,
      active: true,
      revoke: () => {
        if (!observation?.active) return;
        observation.active = false;
        observation.contents.removeListener('did-start-navigation', observation.revoke);
        observation.contents.removeListener('render-process-gone', observation.revoke);
        observation.contents.removeListener('destroyed', observation.revoke);
        observation.window.removeListener('closed', observation.revoke);
        if (activeByContents.get(observation.contents) === observation)
          activeByContents.delete(observation.contents);
      },
    };
    observation.contents.once('did-start-navigation', observation.revoke);
    observation.contents.once('render-process-gone', observation.revoke);
    observation.contents.once('destroyed', observation.revoke);
    observation.window.once('closed', observation.revoke);
    activeByContents.set(observation.contents, observation);
    if (!current(observation)) {
      observation.revoke();
      return unsupported();
    }
    const handle = Object.freeze({});
    observations.set(handle, observation);
    return {
      status: 'observed',
      handle,
      capture: 'unverified',
      persistentIdentity: 'unsupported',
      backup: false,
      migrationEligible: false,
    };
  } catch {
    observation?.revoke();
    return unsupported();
  }
}

/** Rechecks the actual window, frame, session and directory; exceptions fail closed. */
export function isBrowserCaptureContextCurrent(handle: unknown): boolean {
  if (typeof handle !== 'object' || handle === null) return false;
  const observation = observations.get(handle);
  if (observation === undefined) return false;
  try {
    if (current(observation)) return true;
  } catch {
    // Do not expose filesystem paths or exception messages.
  }
  observation.revoke();
  return false;
}

export function closeBrowserCaptureContext(handle: unknown): void {
  if (typeof handle !== 'object' || handle === null) return;
  observations.get(handle)?.revoke();
  observations.delete(handle);
}
