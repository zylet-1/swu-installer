'use strict';
const { app, BrowserWindow, Menu, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const os = require('os');
const swu = require('./lib/swu');
const udiskHost = require('./lib/udisk-host');
const wifi = require('./lib/wifi');

let win = null;

// ---- UDisk Host: share a slice of this computer disk with the printer ----
let hostServer = null;
let hostSettings = null;

function hostSettingsFile() {
  return path.join(app.getPath('userData'), 'udisk-host.json');
}

function loadHostSettings() {
  if (hostSettings) return hostSettings;
  hostSettings = {
    folder: path.join(app.getPath('home'), 'UDisk'),
    quotaMb: 512,
    token: udiskHost.generateToken(),
    enabled: false,
    port: udiskHost.DEFAULT_PORT,
  };
  try {
    const saved = JSON.parse(fs.readFileSync(hostSettingsFile(), 'utf8'));
    hostSettings = { ...hostSettings, ...saved };
  } catch { /* first run */ }
  return hostSettings;
}

function saveHostSettings() {
  fs.mkdirSync(path.dirname(hostSettingsFile()), { recursive: true });
  fs.writeFileSync(hostSettingsFile(), JSON.stringify(hostSettings, null, 2));
}

async function hostStatus() {
  const settings = loadHostSettings();
  const status = {
    folder: settings.folder,
    quotaMb: settings.quotaMb,
    token: settings.token,
    port: settings.port,
    running: Boolean(hostServer),
    addresses: udiskHost.localAddresses().map((a) => ({ ...a, url: `${a.address}:${settings.port}` })),
    usedBytes: 0,
    quotaBytes: settings.quotaMb * 1024 * 1024,
  };
  try { status.usedBytes = udiskHost.usedBytes(settings.folder); } catch { /* folder may not exist yet */ }
  return status;
}

async function startHost() {
  const settings = loadHostSettings();
  if (hostServer) return hostStatus();
  fs.mkdirSync(settings.folder, { recursive: true });
  hostServer = udiskHost.createHostServer({
    folder: settings.folder, quotaMb: settings.quotaMb, token: settings.token,
  });
  try {
    await hostServer.listen(settings.port);
  } catch (err) {
    hostServer = null;
    throw new Error(`Could not start UDisk Host on port ${settings.port}: ${err.message}`);
  }
  settings.enabled = true;
  saveHostSettings();
  return hostStatus();
}

async function stopHost() {
  if (hostServer) {
    await hostServer.close();
    hostServer = null;
  }
  loadHostSettings().enabled = false;
  saveHostSettings();
  return hostStatus();
}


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

// ---- Wi-Fi printers: discovery, favorites, install over SSH ----
function favoritesFile() {
  return path.join(app.getPath('userData'), 'wifi-printers.json');
}

function loadFavorites() {
  try {
    return wifi.sanitizeFavorites(JSON.parse(fs.readFileSync(favoritesFile(), 'utf8')));
  } catch { return []; }
}

function saveFavorites(list) {
  const clean = wifi.sanitizeFavorites(list);
  fs.mkdirSync(path.dirname(favoritesFile()), { recursive: true });
  fs.writeFileSync(favoritesFile(), JSON.stringify(clean, null, 2));
  return clean;
}

async function scanWifiPrinters(onProgress) {
  const hosts = new Set(wifi.subnetHosts(os.networkInterfaces()));
  // Favorites and mDNS results are probed even outside the scanned subnet
  // (for example a Tailscale address).
  for (const fav of loadFavorites()) hosts.add(fav.ip);
  const mdnsIps = await wifi.mdnsDiscover(2000).catch(() => []);
  for (const ip of mdnsIps) hosts.add(ip);
  const printers = await wifi.scanPrinters({ hosts: [...hosts], onProgress });
  const favorites = new Set(loadFavorites().map((f) => f.ip));
  return printers.map((p) => ({ ...p, favorite: favorites.has(p.ip) }));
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

  ipcMain.handle('udisk:status', async () => hostStatus());

  ipcMain.handle('udisk:pick-folder', async () => {
    const result = await dialog.showOpenDialog(win, {
      title: 'Choose the folder to share with the printer',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths.length) return hostStatus();
    loadHostSettings().folder = result.filePaths[0];
    saveHostSettings();
    if (hostServer) { await stopHost(); await startHost(); }
    return hostStatus();
  });

  ipcMain.handle('udisk:set-quota', async (_event, quotaMb) => {
    const value = Math.max(1, Math.round(Number(quotaMb) || 512));
    loadHostSettings().quotaMb = value;
    saveHostSettings();
    if (hostServer) { await stopHost(); await startHost(); }
    return hostStatus();
  });

  ipcMain.handle('udisk:set-enabled', async (_event, enabled) =>
    (enabled ? startHost() : stopHost()));

  ipcMain.handle('udisk:new-token', async () => {
    loadHostSettings().token = udiskHost.generateToken();
    saveHostSettings();
    if (hostServer) { await stopHost(); await startHost(); }
    return hostStatus();
  });

  ipcMain.handle('wifi:scan', async (event) => scanWifiPrinters((progress) => {
    event.sender.send('wifi:scan-progress', progress);
  }));

  ipcMain.handle('wifi:probe', async (_event, ip) => {
    const printer = await wifi.probePrinter(String(ip || '').trim(), 3000);
    if (!printer) {
      throw new Error('No Rinkhals printer answered at this address. Check the IP, that the printer is on and in the same Wi-Fi (or Tailscale), and that Moonraker or a Rinkhals app is running.');
    }
    return { ...printer, favorite: loadFavorites().some((f) => f.ip === printer.ip) };
  });

  ipcMain.handle('wifi:favorites', async () => loadFavorites());

  ipcMain.handle('wifi:set-favorite', async (_event, printer, favorite) => {
    let list = loadFavorites().filter((f) => f.ip !== printer.ip);
    if (favorite) list = [...list, printer];
    return saveFavorites(list);
  });

  // The SSH password arrives from the UI for this install only and is never
  // written to disk. useDefaultPassword selects the public Rinkhals default.
  ipcMain.handle('wifi:install', async (event, file, ip, password, useDefaultPassword, modelHint) => {
    const effectivePassword = useDefaultPassword ? wifi.DEFAULT_SSH_PASSWORD : String(password || '');
    if (!effectivePassword) throw new Error('Type the printer SSH password, or tick the Rinkhals default password option.');
    return wifi.installOverWifi({
      file,
      ip: String(ip || '').trim(),
      password: effectivePassword,
      modelHint: modelHint || null,
      onProgress: (msg) => event.sender.send('wifi:install-progress', msg),
    });
  });

  ipcMain.handle('swu:meta', async () => ({
    models: swu.MODELS,
    repos: swu.GITHUB_REPOS.map(({ repo, label }) => ({ repo, label })),
    platform: process.platform,
    version: app.getVersion(),
  }));
}

app.whenReady().then(async () => {
  registerIpc();
  if (loadHostSettings().enabled) {
    try { await startHost(); } catch { /* shown in the UI status */ }
  }
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  // Keep sharing while the app runs in the background on macOS; elsewhere
  // closing the window stops UDisk Host too (the printer then shows it offline).
  if (process.platform !== 'darwin') app.quit();
});
