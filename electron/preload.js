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
  udiskStatus: () => ipcRenderer.invoke('udisk:status'),
  udiskPickFolder: () => ipcRenderer.invoke('udisk:pick-folder'),
  udiskSetQuota: (quotaMb) => ipcRenderer.invoke('udisk:set-quota', quotaMb),
  udiskSetEnabled: (enabled) => ipcRenderer.invoke('udisk:set-enabled', enabled),
  udiskNewToken: () => ipcRenderer.invoke('udisk:new-token'),
  wifiScan: () => ipcRenderer.invoke('wifi:scan'),
  wifiProbe: (ip) => ipcRenderer.invoke('wifi:probe', ip),
  wifiFavorites: () => ipcRenderer.invoke('wifi:favorites'),
  wifiSetFavorite: (printer, favorite) => ipcRenderer.invoke('wifi:set-favorite', printer, favorite),
  wifiInstall: (file, ip, password, useDefaultPassword, modelHint) =>
    ipcRenderer.invoke('wifi:install', file, ip, password, useDefaultPassword, modelHint),
  onWifiScanProgress: (cb) => ipcRenderer.on('wifi:scan-progress', (_e, progress) => cb(progress)),
  onWifiInstallProgress: (cb) => ipcRenderer.on('wifi:install-progress', (_e, msg) => cb(msg)),
});
