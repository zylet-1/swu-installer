'use strict';
const { app, BrowserWindow, Menu, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const swu = require('./lib/swu');

let win = null;

function createWindow() {
  win = new BrowserWindow({
    width: 860,
    height: 900,
    minWidth: 640,
    minHeight: 640,
    backgroundColor: '#0b1220',
    title: 'SWU Installer',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  Menu.setApplicationMenu(null);
  win.loadFile(path.join(__dirname, 'index.html'));
}

function run(command, args) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 20000, windowsHide: true }, (error, stdout) => {
      resolve({ error, stdout: stdout || '' });
    });
  });
}

async function listDrives() {
  if (process.platform === 'win32') {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', swu.WINDOWS_DRIVE_COMMAND]);
    return swu.parseWindowsDrives(stdout);
  }
  if (process.platform === 'linux') {
    const { stdout } = await run('lsblk', ['-J', '-b', '-o', 'NAME,PATH,SIZE,TYPE,RM,TRAN,FSTYPE,LABEL,MOUNTPOINTS']);
    return swu.parseLsblk(stdout);
  }
  return [];
}

async function githubJson(url, token) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'swu-installer' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(url, { headers });
  if (!response.ok) {
    const hint = response.status === 404
      ? 'Repository or release not found. Private repositories need a GitHub token (paste one below) or download the .swu file yourself and pick it with the file button.'
      : `GitHub answered HTTP ${response.status}.`;
    throw new Error(hint);
  }
  return response.json();
}

// Download the latest .swu for a model from one of Oskar's GitHub repos.
async function downloadFromGithub(repoName, model, token) {
  const entry = swu.GITHUB_REPOS.find((r) => r.repo === repoName);
  if (!entry) throw new Error(`Unknown repository: ${repoName}`);
  if (!swu.MODELS[model]) throw new Error(`Unknown printer model: ${model}`);

  const release = await githubJson(
    `https://api.github.com/repos/${swu.GITHUB_OWNER}/${repoName}/releases/latest`,
    token,
  );
  const asset = swu.pickReleaseAsset(release, model, entry.asset(model));
  if (!asset) {
    throw new Error(`Release ${release.tag_name || ''} of ${repoName} has no .swu file for model ${model}.`);
  }

  const headers = { 'User-Agent': 'swu-installer' };
  let url = asset.browser_download_url;
  if (token) {
    // The API asset URL works for private repositories too.
    url = asset.url;
    headers.Authorization = `Bearer ${token}`;
    headers.Accept = 'application/octet-stream';
  }
  const response = await fetch(url, { headers, redirect: 'follow' });
  if (!response.ok) throw new Error(`Download failed: HTTP ${response.status} for ${asset.name}.`);
  const buffer = Buffer.from(await response.arrayBuffer());

  const dir = path.join(app.getPath('userData'), 'downloads');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, asset.name);
  fs.writeFileSync(file, buffer);

  const info = await swu.describeSwu(file);
  return { ...info, releaseTag: release.tag_name || '', repo: repoName };
}

function registerIpc() {
  ipcMain.handle('swu:pick-file', async () => {
    const result = await dialog.showOpenDialog(win, {
      title: 'Choose a .swu package',
      filters: [{ name: 'SWU packages', extensions: ['swu'] }, { name: 'All files', extensions: ['*'] }],
      properties: ['openFile'],
    });
    if (result.canceled || !result.filePaths.length) return null;
    return swu.describeSwu(result.filePaths[0]);
  });

  ipcMain.handle('swu:describe', async (_event, file) => swu.describeSwu(file));

  ipcMain.handle('swu:pick-folder', async () => {
    const result = await dialog.showOpenDialog(win, {
      title: 'Choose the USB drive folder',
      properties: ['openDirectory'],
    });
    if (result.canceled || !result.filePaths.length) return null;
    const root = result.filePaths[0];
    return { id: root, root, label: path.basename(root) || root, size: null, fsType: '', removable: false, manual: true };
  });

  ipcMain.handle('swu:list-drives', async () => listDrives());

  ipcMain.handle('swu:install', async (_event, file, driveRoot) => {
    const result = await swu.installToDrive(file, driveRoot);
    return result;
  });

  ipcMain.handle('swu:download', async (_event, repo, model, token) =>
    downloadFromGithub(repo, model, token || ''));

  ipcMain.handle('swu:open-external', async (_event, url) => {
    if (/^https:\/\/(github\.com|zylet-1\.github\.io)\//.test(String(url))) {
      await shell.openExternal(url);
      return true;
    }
    return false;
  });

  ipcMain.handle('swu:meta', async () => ({
    models: swu.MODELS,
    repos: swu.GITHUB_REPOS.map(({ repo, label }) => ({ repo, label })),
    platform: process.platform,
    version: app.getVersion(),
  }));
}

app.whenReady().then(() => {
  registerIpc();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
