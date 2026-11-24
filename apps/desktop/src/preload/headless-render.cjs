const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('joyHeadlessRender', {
  request: () => ipcRenderer.invoke('joy.headless-render.request'),
  append: (bytes) => ipcRenderer.invoke('joy.headless-render.append', bytes),
  finish: (verification) => ipcRenderer.invoke('joy.headless-render.finish', verification),
  fail: (message) => ipcRenderer.invoke('joy.headless-render.fail', message),
});
