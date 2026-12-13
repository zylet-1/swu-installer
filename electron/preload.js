'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('swuInstaller', {
  meta: () => ipcRenderer.invoke('swu:meta'),
  pickFile: () => ipcRenderer.invoke('swu:pick-file'),
  describe: (file) => ipcRenderer.invoke('swu:describe', file),
  pickFolder: () => ipcRenderer.invoke('swu:pick-folder'),
  listDrives: () => ipcRenderer.invoke('swu:list-drives'),
  install: (file, driveRoot) => ipcRenderer.invoke('swu:install', file, driveRoot),
  download: (repo, model, token) => ipcRenderer.invoke('swu:download', repo, model, token),
  openExternal: (url) => ipcRenderer.invoke('swu:open-external', url),
  pathForFile: (file) => webUtils.getPathForFile(file),
});
