'use strict';
// Separate synthetic process; the JOY application and its preload are never loaded.
const { app, BrowserWindow, protocol, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const data = JSON.parse(fs.readFileSync(0, 'utf8'));
if (path.resolve(app.getPath('userData')) !== path.resolve(data.profile)) process.exit(2);
app.setPath('userData', data.profile);
app.setPath('sessionData', data.profile);
app.setPath('temp', data.temp);
app.setPath('crashDumps', data.temp);
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');
protocol.registerSchemesAsPrivileged([
  { scheme: 'sound01', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

async function run(fixture) {
  // Compiled verbatim project modules, passed without mocks into a real Web Audio graph.
  const [controllerModule, busModule] = globalThis.sound01Modules;
  const { PreviewMasterLimiter } = controllerModule;
  const { createPreviewMixBus, connectPreviewMixSource } = busModule;
  const rows = [];
  const cases = [
    { name: 'disabled', expected: 'disabled' },
    { name: 'enabled', expected: 'enabled' },
    { name: 'enabled-then-disabled', expected: 'disabled' },
    { name: 'enabled-disabled-enabled', expected: 'enabled' },
    { name: 'reset-at-boundary', expected: 'reset' },
    { name: 'cancel-silence', expected: 'silence' },
    { name: 'dispose-silence', expected: 'silence' },
  ];
  for (const item of cases) {
    const context = new OfflineAudioContext(2, fixture.length, fixture.sampleRate);
    const bus = createPreviewMixBus(context);
    const statuses = [];
    const limiter = new PreviewMasterLimiter(
      context,
      bus,
      'sound01://fixture/worklet.js',
      (status) => statuses.push(status),
    );
    const waitActive = async () => {
      const deadline = performance.now() + 5000;
      while (statuses.at(-1) !== 'active') {
        if (statuses.at(-1) === 'error' || performance.now() > deadline)
          throw Error(`${item.name}: controller did not activate: ${statuses}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    for (const channels of fixture.signals) {
      const buffer = context.createBuffer(2, fixture.length, fixture.sampleRate);
      channels.forEach((samples, channel) =>
        buffer.copyToChannel(Float32Array.from(samples), channel),
      );
      const source = context.createBufferSource();
      source.buffer = buffer;
      connectPreviewMixSource(source, bus);
      source.start();
    }
    if (item.name === 'disabled') limiter.set(undefined);
    else {
      limiter.set(fixture.setting);
      await waitActive();
      if (item.name === 'enabled-then-disabled' || item.name === 'enabled-disabled-enabled')
        limiter.set(undefined);
      if (item.name === 'enabled-disabled-enabled') {
        limiter.set(fixture.setting);
        await waitActive();
      }
      if (item.name === 'cancel-silence') limiter.cancel();
      if (item.name === 'dispose-silence') limiter.dispose();
    }
    const suspended =
      item.name === 'reset-at-boundary'
        ? context.suspend(fixture.boundary / fixture.sampleRate)
        : null;
    const rendering = context.startRendering();
    if (suspended) {
      await suspended;
      const seek = limiter.reset();
      await seek.ready;
      if (statuses.at(-1) === 'error') throw Error(`${item.name}: reset was not acknowledged`);
      seek.finish();
      await waitActive();
      await context.resume();
    }
    const rendered = await rendering;
    const expected =
      item.expected === 'silence'
        ? [new Array(fixture.length).fill(0), new Array(fixture.length).fill(0)]
        : fixture[item.expected];
    let maxError = 0,
      mismatch = null,
      peak = 0;
    for (let c = 0; c < 2; c++) {
      const actual = rendered.getChannelData(c);
      for (let i = 0; i < actual.length; i++) {
        const delta = Math.abs(actual[i] - expected[c][i]);
        if (!Number.isFinite(actual[i]) || !Number.isFinite(expected[c][i]) || delta > 1e-6)
          mismatch ??= { channel: c, sample: i, actual: actual[i], expected: expected[c][i] };
        maxError = Math.max(maxError, delta);
        peak = Math.max(peak, Math.abs(actual[i]));
      }
    }
    const errorStatus = statuses.includes('error');
    rows.push({
      name: item.name,
      statuses,
      peak,
      maxError,
      mismatch,
      passed: !mismatch && !errorStatus,
    });
    limiter.dispose();
  }
  return { rows, passed: rows.every((row) => row.passed) };
}

app
  .whenReady()
  .then(async () => {
    const ses = session.defaultSession;
    ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    ses.webRequest.onBeforeRequest((details, callback) =>
      callback({ cancel: !details.url.startsWith('sound01://fixture/') }),
    );
    protocol.handle('sound01', (request) => {
      if (request.url === 'sound01://fixture/worklet.js')
        return new Response(data.worklet, { headers: { 'Content-Type': 'text/javascript' } });
      if (request.url === 'sound01://fixture/modules.js')
        return new Response(`globalThis.sound01Modules = [${data.rendererModules}];`, {
          headers: { 'Content-Type': 'text/javascript' },
        });
      if (request.url === 'sound01://fixture/')
        return new Response(
          '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\'; connect-src \'none\'"><script src="/modules.js"></script>',
          { headers: { 'Content-Type': 'text/html' } },
        );
      return new Response('', { status: 404 });
    });
    const win = new BrowserWindow({
      show: false,
      webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
    });
    await win.loadURL('sound01://fixture/');
    const result = await win.webContents.executeJavaScript(
      `(${run.toString()})(${JSON.stringify(data)})`,
    );
    result.electron = process.versions.electron;
    result.chrome = process.versions.chrome;
    console.log('SOUND01_INTEGRATED:' + JSON.stringify(result));
    win.destroy();
    app.quit();
  })
  .catch((error) => {
    console.error(error.stack || String(error));
    app.exit(1);
  });
