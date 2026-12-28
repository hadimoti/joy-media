// Hand-written CommonJS preload script.
//
// Sandboxed Electron preload scripts must be CommonJS: ESM preload support is version-
// and platform-dependent and this bridge is the single most security-critical file in the
// desktop host, so it is kept out of the tsc/NodeNext ESM build entirely rather than risk a
// silent loader fallback. Keep it small and dependency-free.
'use strict';
/* global process */

const { contextBridge, ipcRenderer, webUtils } = require('electron');
const {
  IPC_CHANNELS,
  DROP_FILES_ENDPOINT,
  DROPPED_IMPORT_PROGRESS_CHANNEL,
} = require('./ipc-channels.cjs');

const IPC_ENDPOINT = 'joy-desktop-ipc';
const AGENT_STREAM_EVENT_CHANNEL = 'joy-desktop-agent-stream-v1-event';
const ACP_STREAM_EVENT_CHANNEL = 'joy-desktop-acp-v1-event';
const ACP_REVEAL_EXPORT_CHANNEL = 'joy-desktop-acp-reveal-export';
const TELEGRAM_CHANNEL_REQUEST_EVENT = 'joy-desktop-telegram-v1-request';
const TELEGRAM_STATUS_EVENT = 'joy-desktop-telegram-v1-status';
const DROP_AUTH_WINDOW_MS = 2000;
const TEST_API_BASE_ARGUMENT = '--joy-media-test-api-base-url=';
const enabledChannels = Object.freeze(
  IPC_CHANNELS.filter(
    (channel) =>
      channel !== 'desktop.media.project.folder.paired-title' ||
      process.argv.includes('--joy-media-paired-title'),
  ),
);
let authorizedDrop;
let voiceoverClick = false;
let supportCopyClick = false;
let signInCopyClick = false;
let chromeClick = false;
let clickSerial = 0;

// Only a real activation of the matching button can arm its own bridge.
// Clear the marker at the end of the event turn, even if the renderer never uses it.
window.addEventListener(
  'click',
  (event) => {
    voiceoverClick = false;
    supportCopyClick = false;
    signInCopyClick = false;
    chromeClick = false;
    const serial = ++clickSerial;
    if (
      process.isMainFrame !== true ||
      event.isTrusted !== true ||
      !event.target ||
      typeof event.target.closest !== 'function'
    )
      return;
    const button = event.target.closest('button[data-joy-voiceover-record="true"]');
    const copy = event.target.closest('button[data-joy-support-copy="true"]');
    voiceoverClick = Boolean(button && !button.disabled);
    supportCopyClick = Boolean(copy && !copy.disabled);
    const signIn = event.target.closest('button[data-joy-chatgpt-copy="true"]');
    signInCopyClick = Boolean(signIn && !signIn.disabled);
    const chrome = event.target.closest('button[data-joy-chatgpt-chrome="true"]');
    chromeClick = Boolean(chrome && !chrome.disabled);
    if (!voiceoverClick && !supportCopyClick && !signInCopyClick && !chromeClick) return;
    setTimeout(() => {
      if (clickSerial === serial) {
        voiceoverClick = false;
        supportCopyClick = false;
        signInCopyClick = false;
        chromeClick = false;
      }
    }, 0);
  },
  true,
);

/** @param {unknown} file */
function droppedFileEntry(file) {
  const name = file && typeof file.name === 'string' ? file.name.slice(0, 255) : 'unnamed file';
  let path = '';
  try {
    path = webUtils.getPathForFile(file);
  } catch {
    // A JavaScript-created File has no filesystem-backed path. Main will skip it.
  }
  return {
    path,
    name,
    size: file && typeof file.size === 'number' ? file.size : -1,
    lastModified: file && typeof file.lastModified === 'number' ? file.lastModified : -1,
    type: file && typeof file.type === 'string' ? file.type : '',
  };
}

function sameDroppedEntry(left, right) {
  return (
    left.path === right.path &&
    left.name === right.name &&
    left.size === right.size &&
    left.lastModified === right.lastModified &&
    left.type === right.type
  );
}

// The editor may reorder a drop (it sorts by name; Windows Explorer lists the grabbed
// file first), so match each received file to one distinct captured file in any order.
function sameDroppedFiles(expected, received) {
  if (expected.length !== received.length) return false;
  const unmatched = [...expected];
  return received.every((candidate) => {
    const index = unmatched.findIndex((entry) => sameDroppedEntry(entry, candidate));
    if (index === -1) return false;
    unmatched.splice(index, 1);
    return true;
  });
}
function captureAuthorizedFiles(files) {
  authorizedDrop = undefined;
  const list = Array.from(files ?? []);
  if (list.length === 0 || list.length > 512) return;
  authorizedDrop = {
    entries: list.map(droppedFileEntry),
    expiresAt: Date.now() + DROP_AUTH_WINDOW_MS,
  };
}

// The editor must consume this capture-phase authorization from its drop or file-picker handler.
window.addEventListener(
  'drop',
  (event) => {
    authorizedDrop = undefined;
    if (process.isMainFrame !== true || event.isTrusted !== true || !event.dataTransfer) return;
    captureAuthorizedFiles(event.dataTransfer.files);
  },
  true,
);

window.addEventListener(
  'change',
  (event) => {
    const target = event.target;
    if (
      process.isMainFrame !== true ||
      event.isTrusted !== true ||
      !target ||
      typeof target.tagName !== 'string' ||
      target.tagName.toUpperCase() !== 'INPUT' ||
      target.type !== 'file'
    ) {
      return;
    }
    captureAuthorizedFiles(target.files);
  },
  true,
);

/** @param {string} channel @param {unknown} [payload] */
async function invoke(channel, payload) {
  if (!enabledChannels.includes(channel)) {
    throw new Error(`Blocked IPC channel: ${channel}`);
  }
  const request = { origin: window.location.origin, channel, payload };
  const result = await ipcRenderer.invoke(IPC_ENDPOINT, request);
  if (!result || result.ok !== true) {
    throw new Error((result && result.error) || 'IPC request failed');
  }
  return result.data;
}

contextBridge.exposeInMainWorld('joyDesktop', {
  channels: enabledChannels,
  invoke,
  ...(process.isMainFrame === true
    ? {
        onAgentStreamV1(listener) {
          if (typeof listener !== 'function') throw new TypeError('Invalid stream listener');
          let active = true;
          const receive = (_event, message) => {
            if (active) listener(message);
          };
          ipcRenderer.on(AGENT_STREAM_EVENT_CHANNEL, receive);
          return () => {
            if (!active) return;
            active = false;
            ipcRenderer.removeListener(AGENT_STREAM_EVENT_CHANNEL, receive);
          };
        },
        onAcpStreamEvent(listener) {
          if (typeof listener !== 'function') throw new TypeError('Invalid ACP listener');
          let active = true;
          const receive = (_event, message) => {
            if (active) listener(message);
          };
          ipcRenderer.on(ACP_STREAM_EVENT_CHANNEL, receive);
          return () => {
            if (!active) return;
            active = false;
            ipcRenderer.removeListener(ACP_STREAM_EVENT_CHANNEL, receive);
          };
        },
        onTelegramChannelRequest(listener) {
          if (typeof listener !== 'function')
            throw new TypeError('Invalid Telegram channel listener');
          let active = true;
          const receive = (_event, message) => {
            if (active) listener(message);
          };
          ipcRenderer.on(TELEGRAM_CHANNEL_REQUEST_EVENT, receive);
          return () => {
            if (!active) return;
            active = false;
            ipcRenderer.removeListener(TELEGRAM_CHANNEL_REQUEST_EVENT, receive);
          };
        },
        onTelegramStatus(listener) {
          if (typeof listener !== 'function')
            throw new TypeError('Invalid Telegram status listener');
          let active = true;
          const receive = (_event, message) => {
            if (active) listener(message);
          };
          ipcRenderer.on(TELEGRAM_STATUS_EVENT, receive);
          return () => {
            if (!active) return;
            active = false;
            ipcRenderer.removeListener(TELEGRAM_STATUS_EVENT, receive);
          };
        },
        async acpRevealExport(exportId) {
          if (typeof exportId !== 'string' || !/^exp_[A-Za-z0-9_-]{8,128}$/.test(exportId)) {
            return { ok: false, error: 'Invalid export reference.' };
          }
          const result = await ipcRenderer.invoke(ACP_REVEAL_EXPORT_CHANNEL, exportId);
          return result && typeof result === 'object'
            ? {
                ok: result.ok === true,
                ...(typeof result.error === 'string' ? { error: result.error } : {}),
              }
            : { ok: false, error: 'Unable to reveal export.' };
        },
      }
    : {}),
  ...(process.platform === 'win32'
    ? {
        async signInChatGptChrome(id) {
          if (process.isMainFrame !== true || !chromeClick) return false;
          chromeClick = false;
          if (id !== undefined && (typeof id !== 'string' || !id || id.length > 256)) return false;
          return (await ipcRenderer.invoke('joy-desktop-chatgpt-chrome', id)) === true;
        },
      }
    : {}),
  async copyChatGptSignInLink() {
    if (process.isMainFrame !== true || !signInCopyClick) return false;
    signInCopyClick = false;
    const result = await ipcRenderer.invoke('joy-desktop-copy-chatgpt-link');
    return result?.ok === true;
  },
  async copySupportReport(report) {
    if (process.isMainFrame !== true || !supportCopyClick) return false;
    supportCopyClick = false;
    if (typeof report !== 'string' || report.length > 65536) return false;
    const result = await ipcRenderer.invoke('joy-desktop-copy-support-report', report);
    return result?.ok === true;
  },
  beginVoiceoverMicrophoneAccess() {
    if (process.isMainFrame !== true || !voiceoverClick)
      throw new Error('Microphone access requires a trusted recorder action');
    voiceoverClick = false;
    const result = ipcRenderer.sendSync('joy-desktop-voiceover-permission', { action: 'begin' });
    if (!result || result.ok !== true || typeof result.grant !== 'string' || !result.grant)
      throw new Error('Microphone access is unavailable in this window');
    return result.grant;
  },
  endVoiceoverMicrophoneAccess(id) {
    if (typeof id !== 'string' || !id) return;
    try {
      ipcRenderer.sendSync('joy-desktop-voiceover-permission', { action: 'cancel', id });
    } catch {
      // Main also revokes on navigation, renderer exit, and grant expiry.
    }
  },
  profileSettings(request) {
    const result = ipcRenderer.sendSync('joy-desktop-profile-settings', request);
    if (!result || result.ok !== true) {
      const code =
        result && typeof result.code === 'string' && /^PROFILE_[A-Z_]+$/.test(result.code)
          ? result.code
          : 'PROFILE_STORAGE_UNAVAILABLE';
      // Electron does not preserve custom Error properties across contextBridge.
      throw new Error(
        code + ': ' + ((result && result.error) || 'Profile settings request failed'),
      );
    }
    return result.data;
  },
  claimFreshAgentPolicy() {
    if (process.isMainFrame !== true) return false;
    let state = 'unknown';
    try {
      state =
        window.localStorage.getItem('joy-media.agent-policy.v2') === null &&
        window.localStorage.getItem('joy-media.agent-settings.v1') === null
          ? 'absent'
          : 'existing';
    } catch {
      /* An unreadable policy is never fresh authority. */
    }
    try {
      return ipcRenderer.sendSync('joy-desktop-fresh-agent-policy', state) === true;
    } catch {
      return false;
    }
  },
  async importDroppedFiles(files) {
    if (!Array.isArray(files) || files.length > 512) {
      throw new Error('Dropped media list is invalid');
    }
    const drop = authorizedDrop;
    authorizedDrop = undefined;
    const entries = files.map(droppedFileEntry);
    if (
      drop === undefined ||
      Date.now() >= drop.expiresAt ||
      !sameDroppedFiles(drop.entries, entries)
    ) {
      throw new Error('Dropped files must come from the current trusted drop or file-picker event');
    }
    const result = await ipcRenderer.invoke(DROP_FILES_ENDPOINT, entries);
    if (!result || result.ok !== true) {
      throw new Error((result && result.error) || 'Dropped files could not be prepared');
    }
    return result.data;
  },
  onDroppedImportProgress(listener) {
    if (typeof listener !== 'function') throw new Error('Progress listener must be a function');
    const handler = (_event, progress) => {
      if (
        !progress ||
        typeof progress.ticketId !== 'string' ||
        (progress.stage !== 'hash' && progress.stage !== 'store') ||
        typeof progress.ratio !== 'number'
      ) {
        return;
      }
      listener({
        ticketId: progress.ticketId,
        stage: progress.stage,
        ratio: Math.min(1, Math.max(0, progress.ratio)),
      });
    };
    ipcRenderer.on(DROPPED_IMPORT_PROGRESS_CHANNEL, handler);
    return () => ipcRenderer.removeListener(DROPPED_IMPORT_PROGRESS_CHANNEL, handler);
  },
});

// The main process adds this argument only in explicit test mode after loopback-only
// endpoint validation. Do not read renderer-controlled location state to pick an API.
const testApiArgument =
  typeof process === 'object' && Array.isArray(process.argv)
    ? process.argv.find((argument) => argument.startsWith(TEST_API_BASE_ARGUMENT))
    : undefined;
if (testApiArgument !== undefined) {
  contextBridge.exposeInMainWorld(
    '__JOY_MEDIA_API_BASE__',
    testApiArgument.slice(TEST_API_BASE_ARGUMENT.length),
  );
}

module.exports = {
  IPC_CHANNELS,
  IPC_ENDPOINT,
  DROP_FILES_ENDPOINT,
  DROPPED_IMPORT_PROGRESS_CHANNEL,
};
