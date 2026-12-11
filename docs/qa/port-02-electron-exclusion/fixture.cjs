'use strict';

// Synthetic Electron application. The controller supplies only paths it created.
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, protocol, session } = require('electron');

const config = JSON.parse(fs.readFileSync(process.env.JOY_PROBE_CONFIG, 'utf8'));
const inside = (child, parent) => {
  const relative = path.relative(parent, child);
  return (
    relative !== '' &&
    !relative.startsWith('..' + path.sep) &&
    relative !== '..' &&
    !path.isAbsolute(relative)
  );
};
if (
  !inside(config.profile, config.root) ||
  !inside(config.control, config.root) ||
  !inside(process.execPath, config.root) ||
  !inside(process.env.USERPROFILE, config.root)
) {
  throw new Error('Refusing paths outside the disposable probe root');
}

const eventFile = path.join(config.control, 'events.jsonl');
const record = (type, data = {}) =>
  fs.appendFileSync(eventFile, JSON.stringify({ type, pid: process.pid, ...data }) + '\n');

app.setPath('userData', config.profile);
app.setPath('sessionData', config.profile);
if (config.appId) app.setAppUserModelId(config.appId);
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('no-proxy-server');
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'joy-media-app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
]);

const acquired = config.requestLock
  ? app.requestSingleInstanceLock({ probe: config.instance })
  : null;
record('lock', {
  requested: config.requestLock,
  acquired,
  holdingLock: app.hasSingleInstanceLock(),
  executable: process.execPath,
  appPath: app.getAppPath(),
  isPackaged: app.isPackaged,
  defaultApp: Boolean(process.defaultApp),
  name: app.getName(),
  version: app.getVersion(),
  appId: config.appId,
  userData: app.getPath('userData'),
  sessionData: app.getPath('sessionData'),
  electron: process.versions.electron,
  chrome: process.versions.chrome,
});
if (config.requestLock && !acquired) {
  app.quit();
} else {
  app.on('second-instance', () => record('second-instance'));
  app
    .whenReady()
    .then(async () => {
      session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) =>
        callback(false),
      );
      session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
        callback({ cancel: !details.url.startsWith('joy-media-app://renderer/') });
      });
      protocol.handle('joy-media-app', (request) => {
        if (request.url !== 'joy-media-app://renderer/index.html')
          return new Response('Not found', { status: 404 });
        return new Response('<!doctype html><title>Disposable storage probe</title>', {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      });
      const win = new BrowserWindow({
        show: false,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      await win.loadURL('joy-media-app://renderer/index.html');
      const info = await win.webContents.executeJavaScript(
        '({ origin: location.origin, href: location.href, initial: Object.fromEntries(Object.entries(localStorage)) })',
      );
      record('ready', { ...info, storagePath: session.defaultSession.getStoragePath() });
      let busy = false;
      const timer = setInterval(async () => {
        if (busy) return;
        const commandPath = path.join(config.control, 'command.json');
        if (!fs.existsSync(commandPath)) return;
        busy = true;
        let command;
        try {
          command = JSON.parse(fs.readFileSync(commandPath, 'utf8'));
          fs.unlinkSync(commandPath);
          if (command.op === 'quit') {
            clearInterval(timer);
            session.defaultSession.flushStorageData();
            record('quit', { seq: command.seq });
            app.quit();
            return;
          }
          if (command.op === 'release') {
            app.releaseSingleInstanceLock();
            record('response', {
              seq: command.seq,
              value: { holdingLock: app.hasSingleInstanceLock() },
            });
            return;
          }
          if (command.op !== 'read' && command.op !== 'write') throw new Error('Unknown operation');
          const operation =
            command.op === 'write'
              ? `localStorage.setItem(${JSON.stringify(command.key)}, ${JSON.stringify(command.value)});`
              : '';
          const value = await win.webContents.executeJavaScript(
            `(() => { ${operation} return {origin: location.origin, values: Object.fromEntries(Object.entries(localStorage))}; })()`,
          );
          session.defaultSession.flushStorageData();
          record('response', { seq: command.seq, value });
        } catch (error) {
          record('error', { seq: command?.seq, message: String(error?.stack || error) });
        } finally {
          busy = false;
        }
      }, 50);
    })
    .catch((error) => {
      record('fatal', { message: String(error?.stack || error) });
      app.exit(1);
    });
}
