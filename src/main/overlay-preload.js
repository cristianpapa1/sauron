'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('sauronOverlay', {
  start: () => ipcRenderer.invoke('overlay:start'),
  claim: () => ipcRenderer.send('overlay:claim'),
  confirm: (rect) => ipcRenderer.send('overlay:confirm', rect),
  whole: () => ipcRenderer.send('overlay:whole'),
  cancel: () => ipcRenderer.send('overlay:cancel'),
  onDrop: (fn) => ipcRenderer.on('overlay:drop', () => fn()),
});
