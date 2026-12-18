const { app, session } = require('electron');
const { mkdirSync, writeFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

const root = process.env.JOY_V116_PROFILE;
const output = process.env.JOY_V116_OUTPUT;
const entry = process.env.JOY_V116_MAIN;
if (!root || !output || !entry) throw new Error('0A must launch with isolated test paths');

const names = {
  home: 'user',
  appData: 'roaming',
  userData: 'profile',
  sessionData: 'session',
  documents: 'documents',
  downloads: 'downloads',
  temp: 'temp',
  crashDumps: 'crash-dumps',
};
for (const [name, leaf] of Object.entries(names)) {
  const path = join(root, leaf);
  mkdirSync(path, { recursive: true });
  app.setPath(name, path);
}
if (homedir().toLowerCase() !== app.getPath('home').toLowerCase()) {
  throw new Error('Node and Electron home directories differ');
}
writeFileSync(
  join(output, 'electron-paths.json'),
  JSON.stringify(
    {
      electron: process.versions.electron,
      node: process.versions.node,
      packaged: app.isPackaged,
      paths: Object.fromEntries(Object.keys(names).map((name) => [name, app.getPath(name)])),
      env: Object.fromEntries(
        ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'JOY_MEDIA_HOME'].map(
          (name) => [name, process.env[name]],
        ),
      ),
    },
    null,
    2,
  ),
);

const startup = Date.now();
app.on('ready', () => {
  session.defaultSession.webRequest.onBeforeRequest(
    { urls: ['http://*/*', 'https://*/*'] },
    ({ url }, respond) => {
      const { hostname } = new URL(url);
      respond({ cancel: !['localhost', '127.0.0.1', '[::1]'].includes(hostname) });
    },
  );
});
app.on('browser-window-created', (_event, window) => {
  window.webContents.once('did-finish-load', () => {
    if (!window.webContents.getURL().startsWith('joy-media-app://renderer/')) return;
    writeFileSync(
      join(output, 'renderer-load.json'),
      JSON.stringify({ elapsedMs: Date.now() - startup }),
    );
  });
});

import(pathToFileURL(entry).href).catch((error) => {
  console.error(error);
  app.exit(1);
});
