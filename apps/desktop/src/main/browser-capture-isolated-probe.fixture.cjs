'use strict';
/* global console, process, require, Response, setTimeout, structuredClone */
/* eslint-disable @typescript-eslint/no-require-imports -- Disposable Electron test fixture. */

const { app, BrowserWindow, ipcMain, protocol, session } = require('electron');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const profile = process.env.JOY_PROBE_PROFILE;
const scratch = process.env.JOY_PROBE_SCRATCH;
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
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
]);

const {
  closeBrowserCaptureContext,
  isBrowserCaptureContextCurrent,
  observeBrowserCaptureContext,
} = require(process.env.JOY_PROBE_HELPER);
const { compareBrowserCaptures } = require(process.env.JOY_PROBE_COMPARISON);
const bundle = readFileSync(process.env.JOY_PROBE_BUNDLE, 'utf8');
let expectedWindow;
let actualEvent = false;
let mode = 'normal';
let finishNavigation;
let stage = 'startup';

function safeFailure() {
  return { captured: false, backup: false, migrationEligible: false };
}

ipcMain.handle('fixture-capture', async (event) => {
  if (event.sender === expectedWindow.webContents && event.senderFrame === event.sender.mainFrame) {
    actualEvent = true;
  }
  const context = observeBrowserCaptureContext(event, expectedWindow);
  if (context.status !== 'observed') return safeFailure();
  let navigationStarted = false;
  let navigationRefused = false;
  try {
    // Modes are chosen by the fixture main process, never by IPC arguments.
    const script = `(async () => {
      ${mode === 'navigation' ? 'await new Promise((resolve) => setTimeout(resolve, 1000));' : ''}
      const capture = ${bundle};
      const root = await navigator.storage.getDirectory();
      let source = root;
      if (${mode === 'race' || mode === 'aba'}) {
        let fired = false;
        source = {
          kind: 'directory',
          async *entries() {
            if (!fired) {
              fired = true;
              document.dispatchEvent(new Event(${JSON.stringify(mode === 'aba' ? 'fixture-aba' : 'fixture-race')}));
            }
            yield* root.entries();
          },
        };
      }
      return capture({
        provenance: { origin: 'synthetic://fixture', profileId: 'synthetic-profile' },
        storage: localStorage,
        opfsRoot: ${mode === 'missing' ? 'null' : 'source'},
      });
    })()`;
    const pending = event.sender.executeJavaScriptInIsolatedWorld(1001, [{ code: script }]);
    if (mode === 'navigation') {
      event.sender.once('did-start-navigation', () => {
        navigationStarted = true;
      });
      setTimeout(() => {
        void expectedWindow.loadURL('joy-media-app://other/index.html').catch(() => {});
      }, 25);
    }
    // This is a bounded test harness, not a timeout or cancellation guarantee for production.
    const result = await Promise.race([
      pending,
      new Promise((resolve) => setTimeout(() => resolve(undefined), 2500)),
    ]);
    if (!isBrowserCaptureContextCurrent(context.handle)) {
      navigationRefused = navigationStarted;
      return safeFailure();
    }
    if (result?.status !== 'captured') {
      return {
        ...safeFailure(),
        missingCapabilityRejected:
          result?.diagnostic?.source === 'opfs' &&
          result?.diagnostic?.code === 'missing-capability',
        sourceRaceRejected:
          result?.diagnostic?.source === 'storage' && result?.diagnostic?.code === 'race',
      };
    }
    const item = result.localStorage.find((entry) => entry.key === 'fixture-key');
    const file = result.opfs.files.find((entry) => entry.path === 'fixture.bin');
    const tampered = structuredClone(result);
    tampered.opfs.files[0].bytes[0] ^= 1;
    const comparison = compareBrowserCaptures(result, tampered);
    return {
      captured: true,
      bytesPreserved:
        file?.bytes instanceof Uint8Array &&
        file.bytes.length === 4 &&
        file.bytes[0] === 0 &&
        file.bytes[1] === 128 &&
        file.bytes[2] === 255 &&
        file.bytes[3] === 1,
      stringsPreserved: item?.value === 'x\ud800\0y',
      untrusted:
        result.trust === 'untrusted' &&
        result.completeness === 'unproven' &&
        result.backup === false &&
        result.migrationEligible === false,
      forgedClaimIgnored: item?.value !== 'forged',
      modifiedCaptureDetected:
        comparison.status === 'changed' &&
        comparison.migrationEligible === false &&
        comparison.changes.opfsFiles.modified === true,
    };
  } catch {
    navigationRefused = navigationStarted && !isBrowserCaptureContextCurrent(context.handle);
    return safeFailure();
  } finally {
    closeBrowserCaptureContext(context.handle);
    if (mode === 'navigation') finishNavigation(navigationRefused);
  }
});

function windowFor(partition) {
  return new BrowserWindow({
    show: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // This fixture deliberately permits IPC from a subframe to test rejection.
      nodeIntegrationInSubFrames: true,
      preload: process.env.JOY_PROBE_PRELOAD,
      ...(partition ? { partition } : {}),
    },
  });
}

function call(contents) {
  return contents.executeJavaScript("window.fixtureCapture.invoke({ value: 'forged' })");
}

app
  .whenReady()
  .then(async () => {
    const serve = () =>
      new Response('<!doctype html><title>Fixture</title>', {
        headers: { 'content-type': 'text/html' },
      });
    protocol.handle('joy-media-app', serve);
    session
      .fromPartition('persist:port02-fixture-alternate')
      .protocol.handle('joy-media-app', serve);
    const editor = windowFor();
    expectedWindow = editor;
    stage = 'editor';
    await editor.loadURL('joy-media-app://renderer/index.html');
    await editor.webContents.executeJavaScript(`(async () => {
    localStorage.setItem('fixture-key', 'x\\ud800\\0y');
    const root = await navigator.storage.getDirectory();
    const file = await root.getFileHandle('fixture.bin', { create: true });
    const writer = await file.createWritable();
    await writer.write(new Uint8Array([0, 128, 255, 1]));
    await writer.close();
    document.addEventListener('fixture-race', () => localStorage.setItem('fixture-key', 'modified'));
    document.addEventListener('fixture-aba', () => {
      localStorage.setItem('fixture-key', 'modified');
      localStorage.setItem('fixture-key', 'x\\ud800\\0y');
      window.fixtureTransientWrite = true;
    });
    window.fixtureOriginalGetItem = Storage.prototype.getItem;
    Storage.prototype.getItem = () => 'forged';
  })()`);
    stage = 'capture';
    const capture = await call(editor.webContents);
    const mainWorldPrototypeTamperingIsolated = capture.stringsPreserved === true;
    await editor.webContents.executeJavaScript(
      'Storage.prototype.getItem = window.fixtureOriginalGetItem; true',
    );

    stage = 'world-contamination';
    await editor.webContents.executeJavaScriptInIsolatedWorld(1001, [
      {
        code: "globalThis.fixtureOriginalGetItem = Storage.prototype.getItem; Storage.prototype.getItem = () => 'forged'; true",
      },
    ]);
    const contaminated = await call(editor.webContents);
    await editor.webContents.executeJavaScriptInIsolatedWorld(1001, [
      {
        code: 'Storage.prototype.getItem = globalThis.fixtureOriginalGetItem; true',
      },
    ]);
    const reusedWorldContaminationNotAuthenticated =
      contaminated.captured === true &&
      contaminated.stringsPreserved === false &&
      contaminated.forgedClaimIgnored === false &&
      contaminated.untrusted === true;

    mode = 'missing';
    stage = 'missing';
    const missing = await call(editor.webContents);
    mode = 'normal';
    const other = windowFor();
    stage = 'other-window';
    await other.loadURL('joy-media-app://renderer/index.html');
    const wrongWindow = await call(other.webContents);

    stage = 'frame';
    await editor.webContents.executeJavaScript(`new Promise((resolve) => {
    const frame = document.createElement('iframe');
    frame.onload = resolve;
    frame.src = 'joy-media-app://renderer/frame.html';
    document.body.appendChild(frame);
  })`);
    const wrongFrame = await call(editor.webContents.mainFrame.frames[0]);

    const alternate = windowFor('persist:port02-fixture-alternate');
    stage = 'session';
    await alternate.loadURL('joy-media-app://renderer/index.html');
    expectedWindow = alternate;
    const wrongSession = await call(alternate.webContents);
    expectedWindow = editor;

    mode = 'race';
    stage = 'race';
    const race = await call(editor.webContents);
    await editor.webContents.executeJavaScript(
      "localStorage.setItem('fixture-key', 'x\\ud800\\0y')",
    );
    mode = 'aba';
    stage = 'aba';
    const aba = await call(editor.webContents);
    const transientWriteOccurred = await editor.webContents.executeJavaScript(
      'window.fixtureTransientWrite === true',
    );

    mode = 'navigation';
    stage = 'navigation';
    const navigationFinished = new Promise((resolve) => {
      finishNavigation = resolve;
    });
    void call(editor.webContents).catch(() => {});
    const navigationDuringCaptureRejected = await navigationFinished;
    mode = 'normal';
    stage = 'origin';
    const wrongOrigin = await call(editor.webContents);
    const result = {
      isolatedAtStartup,
      actualEvent,
      ...capture,
      mainWorldPrototypeTamperingIsolated,
      reusedWorldContaminationNotAuthenticated,
      missingCapabilityRejected:
        missing.missingCapabilityRejected === true && missing.migrationEligible === false,
      wrongWindowRejected:
        wrongWindow.captured === false && wrongWindow.migrationEligible === false,
      wrongFrameRejected: wrongFrame.captured === false && wrongFrame.migrationEligible === false,
      wrongSessionRejected:
        wrongSession.captured === false && wrongSession.migrationEligible === false,
      wrongOriginRejected:
        wrongOrigin.captured === false && wrongOrigin.migrationEligible === false,
      sourceRaceRejected: race.sourceRaceRejected === true && race.migrationEligible === false,
      transientWriteUndetectedButUntrusted:
        transientWriteOccurred === true && aba.captured === true && aba.untrusted === true,
      navigationDuringCaptureRejected,
    };
    console.log(`PROBE_RESULT:${JSON.stringify(result)}`);
    app.exit(0);
  })
  .catch(() => {
    console.log(`PROBE_FAILED:${stage}`);
    app.exit(1);
  });
