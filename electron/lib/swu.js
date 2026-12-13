'use strict';
// Pure, testable helpers for SWU Installer (no Electron dependency).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MODELS = {
  'k2p-k3': 'Kobra 2 Pro / Kobra 3 / Kobra 3 V2',
  'ks1': 'Kobra S1',
  'k3m': 'Kobra 3 Max',
};

const GITHUB_OWNER = 'zylet-1';
const GITHUB_REPOS = [
  { repo: 'swu-installer', label: 'UDisk Share (printer folder as a network disk)', asset: (m) => `app-udisk-share-${m}.swu` },
  { repo: 'kobra-tools', label: 'Kobra Tools (8 apps bundle)', asset: (m) => `app-kobra-tools-${m}.swu` },
  { repo: 'kobra-gui', label: 'Kobra GUI (touchscreen themes)', asset: (m) => `app-kobra-gui-${m}.swu` },
  { repo: 'kobra-sleep', label: 'Kobra Sleep (screen view + touch)', asset: (m) => `app-kobra-sleep-${m}.swu` },
  { repo: 'stl-autoprint', label: 'STL AutoPrint', asset: (m) => `app-stl-autoprint-${m}.swu` },
];

const UPDATE_DIR = 'aGVscF9zb3Nf';
const UPDATE_FILE = 'update.swu';

// Detect the printer model from a .swu file name, e.g. app-kobra-gui-k2p-k3.swu
function detectModel(fileName) {
  const name = path.basename(String(fileName || '')).toLowerCase();
  if (!name.endsWith('.swu')) return null;
  if (/(^|[-_.])k2p-k3([-. _]|$)/.test(name) || name.includes('k2p-k3')) return 'k2p-k3';
  if (/(^|[-_.])ks1([-. _]|$)/.test(name) || name.includes('-ks1')) return 'ks1';
  if (/(^|[-_.])k3m([-. _]|$)/.test(name) || name.includes('-k3m')) return 'k3m';
  return null;
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

// A .swu package is a (password-protected, stored) ZIP archive.
function looksLikeSwu(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(4);
    const read = fs.readSync(fd, buf, 0, 4, 0);
    fs.closeSync(fd);
    return read === 4 && buf[0] === 0x50 && buf[1] === 0x4b; // "PK"
  } catch {
    return false;
  }
}

async function describeSwu(file) {
  const stat = fs.statSync(file);
  return {
    path: file,
    name: path.basename(file),
    size: stat.size,
    model: detectModel(file),
    validZip: looksLikeSwu(file),
    sha256: await sha256File(file),
  };
}

// Copy a .swu package onto a drive as <drive>/aGVscF9zb3Nf/update.swu and
// verify size + SHA-256 of the copy. An existing update.swu is kept as a
// timestamped .bak file instead of being silently destroyed.
async function installToDrive(swuFile, driveRoot) {
  if (!fs.existsSync(swuFile)) throw new Error(`File not found: ${swuFile}`);
  if (!looksLikeSwu(swuFile)) throw new Error('This file does not look like a .swu package (not a ZIP archive).');
  const rootStat = fs.statSync(driveRoot);
  if (!rootStat.isDirectory()) throw new Error(`Drive is not a folder: ${driveRoot}`);

  const targetDir = path.join(driveRoot, UPDATE_DIR);
  fs.mkdirSync(targetDir, { recursive: true });
  const target = path.join(targetDir, UPDATE_FILE);

  let backup = null;
  if (fs.existsSync(target)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backup = path.join(targetDir, `update-${stamp}.swu.bak`);
    fs.renameSync(target, backup);
  }

  const sourceHash = await sha256File(swuFile);
  fs.copyFileSync(swuFile, target);
  // Flush to disk so pulling the USB stick out right after is safer.
  const fd = fs.openSync(target, 'r');
  try { fs.fsyncSync(fd); } catch { /* some filesystems refuse fsync on read fd */ }
  fs.closeSync(fd);

  const copiedHash = await sha256File(target);
  const sourceSize = fs.statSync(swuFile).size;
  const copiedSize = fs.statSync(target).size;
  if (copiedHash !== sourceHash || copiedSize !== sourceSize) {
    throw new Error('Verification failed: the copy on the USB drive does not match the source file. Try again or use another USB drive.');
  }
  return { target, backup, size: copiedSize, sha256: copiedHash, verified: true };
}

function formatBytes(bytes) {
  if (!bytes && bytes !== 0) return '?';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Number(bytes);
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i += 1; }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

function isFat32(fsType) {
  return /^(fat32|vfat|msdos)$/i.test(String(fsType || '').trim());
}

// Parse `lsblk -J -b -o NAME,PATH,SIZE,TYPE,RM,TRAN,FSTYPE,LABEL,MOUNTPOINTS`
// output into a list of removable, mounted partitions.
function parseLsblk(jsonText) {
  let data;
  try { data = JSON.parse(jsonText); } catch { return []; }
  const drives = [];
  const walk = (devices, parentRemovable, parentTran) => {
    for (const dev of devices || []) {
      const removable = parentRemovable || dev.rm === true || dev.rm === 1 || dev.rm === '1';
      const tran = dev.tran || parentTran;
      const mountpoints = (dev.mountpoints || [dev.mountpoint]).filter(Boolean);
      if ((removable || tran === 'usb') && mountpoints.length > 0 && dev.type !== 'disk') {
        drives.push({
          id: dev.path || `/dev/${dev.name}`,
          root: mountpoints[0],
          label: dev.label || dev.name,
          size: dev.size ? Number(dev.size) : null,
          fsType: dev.fstype || '',
          removable: true,
        });
      } else if ((removable || tran === 'usb') && dev.type === 'disk' && mountpoints.length > 0 && !(dev.children || []).length) {
        drives.push({
          id: dev.path || `/dev/${dev.name}`,
          root: mountpoints[0],
          label: dev.label || dev.name,
          size: dev.size ? Number(dev.size) : null,
          fsType: dev.fstype || '',
          removable: true,
        });
      }
      walk(dev.children, removable, tran);
    }
  };
  walk(data.blockdevices, false, null);
  return drives;
}

// Parse the JSON produced by the PowerShell drive query on Windows.
function parseWindowsDrives(jsonText) {
  let data;
  try { data = JSON.parse(jsonText); } catch { return []; }
  const rows = Array.isArray(data) ? data : [data];
  return rows
    .filter((row) => row && row.DeviceID)
    .map((row) => ({
      id: row.DeviceID,
      root: `${row.DeviceID}\\`,
      label: row.VolumeName || row.DeviceID,
      size: row.Size ? Number(row.Size) : null,
      fsType: row.FileSystem || '',
      removable: Number(row.DriveType) === 2,
    }));
}

const WINDOWS_DRIVE_COMMAND =
  "Get-CimInstance Win32_LogicalDisk | Where-Object { $_.DriveType -eq 2 } | " +
  'Select-Object DeviceID, VolumeName, FileSystem, Size, DriveType | ConvertTo-Json -Compress';

// Pick the .swu asset for a model from a GitHub release object.
function pickReleaseAsset(release, model, expectedName) {
  const assets = (release && release.assets) || [];
  if (expectedName) {
    const exact = assets.find((a) => a.name === expectedName);
    if (exact) return exact;
  }
  return assets.find((a) => detectModel(a.name) === model) || null;
}

module.exports = {
  MODELS,
  GITHUB_OWNER,
  GITHUB_REPOS,
  UPDATE_DIR,
  UPDATE_FILE,
  WINDOWS_DRIVE_COMMAND,
  detectModel,
  sha256File,
  looksLikeSwu,
  describeSwu,
  installToDrive,
  formatBytes,
  isFat32,
  parseLsblk,
  parseWindowsDrives,
  pickReleaseAsset,
};
