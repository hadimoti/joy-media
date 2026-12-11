'use strict';
/* global console, localStorage, navigator, process, require, Response */
/* eslint-disable @typescript-eslint/no-require-imports -- Electron executes this fixture as CommonJS. */

// This harness serves only synthetic in-memory pages. The test runner sets all
// Electron data paths and environment directories to newly created fixtures.
const { app, BrowserWindow, ipcMain, protocol, session } = require('electron');
const path = require('node:path');

const profile = process.env.JOY_CONTEXT_TEST_PROFILE;
const scratch = process.env.JOY_CONTEXT_TEST_SCRATCH;
const helper = process.env.JOY_CONTEXT_TEST_HELPER;
const preload = process.env.JOY_CONTEXT_TEST_PRELOAD;
const mode = process.env.JOY_CONTEXT_TEST_MODE;
const isolatedAtStartup = path.resolve(app.getPath('userData')) === path.resolve(profile);
if (!isolatedAtStartup) process.exit(2);
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.setPath('temp', scratch);
app.setPath('crashDumps', scratch);
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('no-proxy-server');
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'joy-media-app',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

const {
  closeBrowserCaptureContext,
  isBrowserCaptureContextCurrent,
  observeBrowserCaptureContext,
} = require(helper);

let expectedWindow;
let handle;
let oldHandle;
let stage = 'startup';
ipcMain.handle('joy-context-test', (event, operation) => {
  if (operation === 'current') return isBrowserCaptureContextCurrent(handle);
  if (operation === 'old') return isBrowserCaptureContextCurrent(oldHandle);
  const result = observeBrowserCaptureContext(event, expectedWindow);
  if (result.status === 'observed') {
    oldHandle = handle;
    handle = result.handle;
    return {
      status: result.status,
      capture: result.capture,
      persistentIdentity: result.persistentIdentity,
      backup: result.backup,
      migrationEligible: result.migrationEligible,
      emptyHandle: Object.keys(handle).length === 0,
      clonedHandleRejected: !isBrowserCaptureContextCurrent(JSON.parse(JSON.stringify(handle))),
    };
  }
  return result;
});

function windowFor(partition) {
  return new BrowserWindow({
    show: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // Deliberately exercise a hostile subframe capable of sending IPC.
      nodeIntegrationInSubFrames: true,
      preload,
      ...(partition ? { partition } : {}),
    },
  });
}

function call(contents, operation) {
  return contents.executeJavaScript(
    `window.joyContextFixture.invoke(${JSON.stringify(operation)})`,
  );
}

async function syntheticStorage(contents) {
  const script = async (runMode) => {
    const root = await navigator.storage.getDirectory();
    if (runMode === 'seed') {
      localStorage.setItem('port02-synthetic', 'fixture');
      const file = await root.getFileHandle('fixture.bin', { create: true });
      const writer = await file.createWritable();
      await writer.write(new Uint8Array([1, 2, 3]));
      await writer.close();
    }
    let opfs = false;
    try {
      const file = await root.getFileHandle('fixture.bin');
      const bytes = new Uint8Array(await (await file.getFile()).arrayBuffer());
      opfs = bytes.length === 3 && bytes[0] === 1 && bytes[1] === 2 && bytes[2] === 3;
    } catch {
      // An empty second profile has no synthetic file.
    }
    return { storage: localStorage.getItem('port02-synthetic') === 'fixture', opfs };
  };
  return contents.executeJavaScript(`(${script.toString()})(${JSON.stringify(mode)})`);
}

app
  .whenReady()
  .then(async () => {
    const serveFixture = () =>
      new Response('<!doctype html><title>Synthetic fixture</title>', {
        headers: { 'content-type': 'text/html' },
      });
    protocol.handle('joy-media-app', serveFixture);
    session
      .fromPartition('persist:port02-synthetic-alternate')
      .protocol.handle('joy-media-app', serveFixture);
    const editor = windowFor();
    expectedWindow = editor;
    stage = 'main-window';
    await editor.loadURL('joy-media-app://renderer/index.html');
    const actualDefaultSession = editor.webContents.session === session.defaultSession;
    const actualStoragePathMatches =
      path.resolve(session.defaultSession.getStoragePath() || '') === path.resolve(profile);
    const synthetic = await syntheticStorage(editor.webContents);
    const forgedClaims = await call(editor.webContents, {
      origin: 'private-fake-origin',
      profileId: 'private-fake-profile',
      capture: 'private-fake-contents',
    });
    const forgedClaimsNotReturned = !JSON.stringify(forgedClaims).includes('private-fake-');
    const first = await call(editor.webContents, 'observe');
    const currentInitially = await call(editor.webContents, 'current');

    const other = windowFor();
    stage = 'other-window';
    await other.loadURL('joy-media-app://renderer/index.html');
    const otherWindow = await call(other.webContents, 'observe');

    stage = 'subframe';
    await editor.webContents.executeJavaScript(`new Promise((resolve, reject) => {
    const frame = document.createElement('iframe');
    frame.onload = () => resolve(true);
    frame.onerror = () => reject(new Error('fixture frame failed'));
    frame.src = 'joy-media-app://renderer/frame.html';
    document.body.appendChild(frame);
  })`);
    const invalidatedBySubframeNavigation = !(await call(editor.webContents, 'current'));
    const frame = editor.webContents.mainFrame.frames[0];
    const subframe = await call(frame, 'observe');
    const refreshed = await call(editor.webContents, 'observe');
    const oldRejected = !(await call(editor.webContents, 'old'));

    const alternate = windowFor('persist:port02-synthetic-alternate');
    stage = 'alternate-session';
    await alternate.loadURL('joy-media-app://renderer/index.html');
    expectedWindow = alternate;
    const alternateSession = await call(alternate.webContents, 'observe');
    expectedWindow = editor;

    app.setPath('sessionData', scratch);
    stage = 'session-path';
    const mismatchedSessionData = await call(editor.webContents, 'observe');
    app.setPath('sessionData', profile);

    stage = 'navigation';
    await editor.loadURL('joy-media-app://other/index.html');
    const invalidatedByNavigation = !(await call(editor.webContents, 'current'));
    const otherOrigin = await call(editor.webContents, 'observe');
    await editor.loadURL('joy-media-app://renderer/index.html');
    const afterReturn = await call(editor.webContents, 'observe');
    const oldStillRejected = !(await call(editor.webContents, 'old'));
    closeBrowserCaptureContext(handle);
    const closedRejected = !isBrowserCaptureContextCurrent(handle);
    await session.defaultSession.flushStorageData();
    const result = {
      version: process.versions.electron,
      isolatedAtStartup,
      actualDefaultSession,
      actualStoragePathMatches,
      forgedClaims,
      forgedClaimsNotReturned,
      synthetic,
      first,
      currentInitially,
      otherWindow,
      subframe,
      invalidatedBySubframeNavigation,
      refreshed,
      oldRejected,
      alternateSession,
      mismatchedSessionData,
      invalidatedByNavigation,
      otherOrigin,
      afterReturn,
      oldStillRejected,
      closedRejected,
    };
    console.log(`JOY_CONTEXT_RESULT:${JSON.stringify(result)}`);
    app.exit(0);
  })
  .catch(() => {
    console.log(`JOY_CONTEXT_FIXTURE_FAILED:${stage}`);
    app.exit(1);
  });
