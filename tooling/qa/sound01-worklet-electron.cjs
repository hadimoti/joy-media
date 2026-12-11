'use strict';
// Standalone Electron main process: no JOY application or preload is loaded.
const { app, BrowserWindow, protocol, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
if (path.resolve(app.getPath('userData')) !== path.resolve(payload.profile)) process.exit(2);
app.setPath('userData', payload.profile);
app.setPath('sessionData', payload.profile);
app.setPath('temp', payload.temp);
app.setPath('crashDumps', payload.temp);
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');
protocol.registerSchemesAsPrivileged([
  { scheme: 'sound01', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

async function run(data) {
  const rows = [];
  for (const item of data.cases) {
    const context = new OfflineAudioContext(2, data.left.length, data.sampleRate);
    await context.audioWorklet.addModule('sound01://fixture/worklet.js');
    const options = {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: 'explicit',
      channelInterpretation: 'discrete',
    };
    if (item.setting) options.processorOptions = { setting: item.setting };
    const node = new AudioWorkletNode(context, 'joy-master-limiter', options);
    const errors = [];
    let acknowledgeReset;
    let acknowledgeResume;
    const resetAck = new Promise((resolve) => {
      acknowledgeReset = resolve;
    });
    const resumeAck = new Promise((resolve) => {
      acknowledgeResume = resolve;
    });
    node.port.onmessage = (event) => {
      if (event.data?.type === 'reset-ack' && event.data.id === 1) acknowledgeReset();
      else if (event.data?.type === 'resume-ack' && event.data.id === 1) acknowledgeResume();
      else errors.push(JSON.stringify(event.data));
    };
    node.onprocessorerror = () => errors.push('processorerror');
    const buffer = context.createBuffer(2, data.left.length, data.sampleRate);
    buffer.copyToChannel(Float32Array.from(data.left), 0);
    buffer.copyToChannel(Float32Array.from(data.right), 1);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(node).connect(context.destination);
    source.start();
    const suspended = item.reset ? context.suspend(data.boundary / data.sampleRate) : null;
    const rendering = context.startRendering();
    if (suspended) {
      await suspended;
      node.port.postMessage({ type: 'reset', id: 1 });
      await Promise.race([
        resetAck,
        new Promise((_, reject) =>
          setTimeout(() => reject(Error('reset acknowledgement timed out')), 1000),
        ),
      ]);
      node.port.postMessage({ type: 'resume', id: 1 });
      await Promise.race([
        resumeAck,
        new Promise((_, reject) =>
          setTimeout(() => reject(Error('resume acknowledgement timed out')), 1000),
        ),
      ]);
      await context.resume();
    }
    const result = await rendering;
    let maxError = 0,
      mismatch = null;
    for (let c = 0; c < 2; c++) {
      const actual = result.getChannelData(c);
      for (let i = 0; i < actual.length; i++) {
        const delta = Math.abs(actual[i] - item.expected[c][i]);
        if (!Number.isFinite(actual[i]) || delta > 1e-7)
          mismatch ??= { channel: c, sample: i, actual: actual[i], expected: item.expected[c][i] };
        maxError = Math.max(maxError, delta);
      }
    }
    rows.push({
      name: item.name,
      maxError,
      mismatch,
      errors,
      passed: mismatch === null && errors.length === 0,
    });
  }
  return { rows, passed: rows.every((row) => row.passed) };
}

app
  .whenReady()
  .then(async () => {
    const ses = session.defaultSession;
    ses.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    ses.webRequest.onBeforeRequest((details, callback) =>
      callback({ cancel: !details.url.startsWith('sound01://fixture/') }),
    );
    protocol.handle('sound01', (request) => {
      if (request.url === 'sound01://fixture/worklet.js')
        return new Response(payload.bundle, { headers: { 'Content-Type': 'text/javascript' } });
      if (request.url === 'sound01://fixture/')
        return new Response(
          "<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'self'; connect-src 'none'\">",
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
      `(${run.toString()})(${JSON.stringify(payload)})`,
    );
    // The renderer has no Node integration, so version metadata comes from main.
    result.electron = process.versions.electron;
    result.chrome = process.versions.chrome;
    console.log('SOUND01_RESULT:' + JSON.stringify(result));
    win.destroy();
    app.quit();
  })
  .catch((error) => {
    console.error(error.stack || String(error));
    app.exit(1);
  });
