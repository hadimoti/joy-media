const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('joyHeadlessRender', {
  request: () => ipcRenderer.invoke('joy.headless-render.request'),
  append: (bytes) => ipcRenderer.invoke('joy.headless-render.append', bytes),
  beginNativeAac: (info) => ipcRenderer.invoke('joy.headless-render.native-aac.begin', info),
  beginNativeProres: (info) => ipcRenderer.invoke('joy.headless-render.native-prores.begin', info),
  beginNativePngSequence: (info) =>
    ipcRenderer.invoke('joy.headless-render.native-png-sequence.begin', info),
  appendNativeAudio: (bytes) => ipcRenderer.invoke('joy.headless-render.native-aac.append', bytes),
  finishNativeAac: () => ipcRenderer.invoke('joy.headless-render.native-aac.finish'),
  finishNativePngSequence: () =>
    ipcRenderer.invoke('joy.headless-render.native-png-sequence.finish'),
  finish: (verification) => ipcRenderer.invoke('joy.headless-render.finish', verification),
  fail: (message) => ipcRenderer.invoke('joy.headless-render.fail', message),
});
