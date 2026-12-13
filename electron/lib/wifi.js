'use strict';
// Wi-Fi / LAN support for SWU Installer: find Rinkhals printers on the local
// network and install .swu app packages over SSH, no USB drive needed.
// Pure Node (ssh2 is loaded lazily), testable without Electron.
const fs = require('fs');
const net = require('net');
const dgram = require('dgram');
const zlib = require('zlib');
const path = require('path');
const PASSWORDS = require('./swu-passwords');

const APP_PORTS = [7130, 7131, 7132, 7133, 7134, 7135, 7136, 7137, 7138];
const MOONRAKER_PORT = 7125;
const SSH_PORT = 22;
const APPS_ROOT = '/useremain/home/rinkhals/apps';
// Public default SSH password of Rinkhals (documented upstream). Offered in
// the UI as an explicit option; a custom password can be typed instead and
// is never saved to disk.
const DEFAULT_SSH_PASSWORD = 'rockchip';
const DEFAULT_SSH_USER = 'root';

// ---------------------------------------------------------------- IP utils
function parseIpv4(ip) {
  const parts = String(ip || '').trim().split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => Number.isNaN(n) || n > 255)) return null;
  return nums;
}

// Only private LAN and Tailscale (100.64.0.0/10) addresses are allowed, so
// the installer can never be pointed at a public internet host.
function isPrivateIp(ip) {
  const n = parseIpv4(ip);
  if (!n) return false;
  if (n[0] === 10) return true;
  if (n[0] === 172 && n[1] >= 16 && n[1] <= 31) return true;
  if (n[0] === 192 && n[1] === 168) return true;
  if (n[0] === 100 && n[1] >= 64 && n[1] <= 127) return true; // Tailscale CGNAT
  if (n[0] === 127) return true;
  return false;
}

function ipToInt(n) { return ((n[0] << 24) >>> 0) + (n[1] << 16) + (n[2] << 8) + n[3]; }
function intToIp(v) { return [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].join('.'); }

// Host addresses to scan, derived from this computer's network interfaces.
// Each interface contributes its subnet (capped at /24 worth of hosts).
function subnetHosts(interfaces) {
  const hosts = new Set();
  for (const list of Object.values(interfaces || {})) {
    for (const iface of list || []) {
      if (!iface || iface.family !== 'IPv4' || iface.internal) continue;
      const addr = parseIpv4(iface.address);
      const mask = parseIpv4(iface.netmask || '255.255.255.0');
      if (!addr || !mask || !isPrivateIp(iface.address)) continue;
      const network = ipToInt(addr) & ipToInt(mask);
      const broadcast = network | (~ipToInt(mask) >>> 0);
      const count = broadcast - network - 1;
      if (count <= 0 || count > 1022) {
        // Very large network: scan only the local /24 around this computer.
        const base = ipToInt(addr) & 0xffffff00;
        for (let i = 1; i < 255; i += 1) hosts.add(intToIp(base + i));
      } else {
        for (let v = network + 1; v < broadcast; v += 1) hosts.add(intToIp(v));
      }
      hosts.delete(iface.address);
    }
  }
  return [...hosts];
}

// ------------------------------------------------------------- HTTP probing
function httpGet(ip, port, urlPath, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const req = require('http').get(
      { host: ip, port, path: urlPath, timeout: timeoutMs },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; if (body.length > 65536) req.destroy(); });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

async function httpGetJson(ip, port, urlPath, timeoutMs) {
  const res = await httpGet(ip, port, urlPath, timeoutMs);
  if (!res || res.status !== 200) return null;
  try { return JSON.parse(res.body); } catch { return null; }
}

function tcpOpen(ip, port, timeoutMs = 450) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: ip, port });
    const done = (value) => { socket.destroy(); resolve(value); };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

// Map a Moonraker device_type string to a .swu model id.
function modelFromDeviceType(deviceType) {
  const text = String(deviceType || '').toLowerCase();
  if (!text) return null;
  if (text.includes('s1')) return 'ks1';
  if (text.includes('max')) return 'k3m';
  if (text.includes('kobra')) return 'k2p-k3';
  return null;
}

// Ask one address whether it is a Rinkhals printer and what it runs.
async function probePrinter(ip, timeoutMs = 2500) {
  if (!isPrivateIp(ip)) return null;
  const info = await httpGetJson(ip, MOONRAKER_PORT, '/printer/info', timeoutMs);
  const result = info && info.result ? info.result : null;
  const apps = [];
  await Promise.all(APP_PORTS.map(async (port) => {
    const status = await httpGetJson(ip, port, '/status', Math.min(timeoutMs, 1500));
    if (status && (status.ok === true || status.state || status.version)) {
      apps.push({ port, version: status.version || null, state: status.state || null });
    }
  }));
  apps.sort((a, b) => a.port - b.port);
  const ssh = await tcpOpen(ip, SSH_PORT, Math.min(timeoutMs, 1200));
  if (!result && !apps.length && !ssh) return null;
  if (!result && !apps.length) return null; // SSH alone is not proof of a printer
  return {
    ip,
    name: (result && (result.hostname || result.device_type)) || `Printer at ${ip}`,
    deviceType: (result && result.device_type) || null,
    model: modelFromDeviceType(result && result.device_type),
    state: (result && result.state) || null,
    moonraker: Boolean(result),
    ssh,
    apps,
  };
}

async function scanPrinters({ hosts, concurrency = 96, onProgress } = {}) {
  const list = (hosts || []).filter(isPrivateIp);
  const found = [];
  let index = 0;
  let done = 0;
  async function worker() {
    while (index < list.length) {
      const ip = list[index];
      index += 1;
      // Quick gate: a printer answers on Moonraker, an app port or SSH.
      const open = await Promise.any([
        tcpOpen(ip, MOONRAKER_PORT, 400),
        tcpOpen(ip, 7137, 400),
        tcpOpen(ip, 7130, 400),
        tcpOpen(ip, SSH_PORT, 400),
      ]).catch(() => false);
      if (open) {
        const printer = await probePrinter(ip, 2000).catch(() => null);
        if (printer) found.push(printer);
      }
      done += 1;
      if (onProgress) onProgress({ done, total: list.length, found: found.length });
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length || 1) }, worker));
  found.sort((a, b) => ipToInt(parseIpv4(a.ip)) - ipToInt(parseIpv4(b.ip)));
  return found;
}

// ------------------------------------------------------------------- mDNS
function encodeDnsName(name) {
  const parts = [];
  for (const label of name.split('.')) {
    if (!label) continue;
    parts.push(Buffer.from([label.length]), Buffer.from(label));
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

function buildMdnsQuery(services) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(services.length, 4); // QDCOUNT
  const questions = services.map((service) => {
    const tail = Buffer.alloc(4);
    tail.writeUInt16BE(12, 0); // PTR
    tail.writeUInt16BE(1, 2); // IN
    return Buffer.concat([encodeDnsName(service), tail]);
  });
  return Buffer.concat([header, ...questions]);
}

function readDnsName(buf, offset) {
  const labels = [];
  let pos = offset;
  let jumped = false;
  let next = offset;
  for (let guard = 0; guard < 32; guard += 1) {
    if (pos >= buf.length) break;
    const len = buf[pos];
    if (len === 0) { if (!jumped) next = pos + 1; break; }
    if ((len & 0xc0) === 0xc0) {
      if (!jumped) next = pos + 2;
      pos = ((len & 0x3f) << 8) | buf[pos + 1];
      jumped = true;
      continue;
    }
    labels.push(buf.toString('utf8', pos + 1, pos + 1 + len));
    pos += 1 + len;
  }
  return { name: labels.join('.'), next };
}

// Extract IPv4 addresses (A records) from an mDNS response packet.
function parseMdnsResponse(buf) {
  const ips = [];
  if (!Buffer.isBuffer(buf) || buf.length < 12) return ips;
  const qd = buf.readUInt16BE(4);
  const counts = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10);
  let pos = 12;
  for (let i = 0; i < qd && pos < buf.length; i += 1) {
    pos = readDnsName(buf, pos).next + 4;
  }
  for (let i = 0; i < counts && pos + 10 <= buf.length; i += 1) {
    pos = readDnsName(buf, pos).next;
    if (pos + 10 > buf.length) break;
    const type = buf.readUInt16BE(pos);
    const rdlen = buf.readUInt16BE(pos + 8);
    const rdata = pos + 10;
    if (type === 1 && rdlen === 4 && rdata + 4 <= buf.length) {
      ips.push([buf[rdata], buf[rdata + 1], buf[rdata + 2], buf[rdata + 3]].join('.'));
    }
    pos = rdata + rdlen;
  }
  return ips;
}

function mdnsDiscover(timeoutMs = 2500) {
  return new Promise((resolve) => {
    const ips = new Set();
    let socket;
    try {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch { resolve([]); return; }
    const finish = () => { try { socket.close(); } catch { /* already closed */ } resolve([...ips]); };
    const timer = setTimeout(finish, timeoutMs);
    socket.on('error', () => { clearTimeout(timer); finish(); });
    socket.on('message', (msg) => {
      for (const ip of parseMdnsResponse(msg)) if (isPrivateIp(ip)) ips.add(ip);
    });
    socket.bind(5353, () => {
      try {
        socket.addMembership('224.0.0.251');
        const query = buildMdnsQuery([
          '_moonraker._tcp.local', '_http._tcp.local', '_ssh._tcp.local',
        ]);
        socket.send(query, 5353, '224.0.0.251');
      } catch { clearTimeout(timer); finish(); }
    });
  });
}

// ------------------------------------------------------------ .swu unpack
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c;
  }
  return table;
})();

function crc32Update(crc, byte) {
  return CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
}

// Traditional PKWARE (ZipCrypto) decryption, as used by .swu packages.
function zipCryptoDecrypt(data, password) {
  let keys = [305419896, 591751049, 878082192];
  const updateKeys = (byte) => {
    keys[0] = crc32Update(keys[0], byte);
    keys[1] = (keys[1] + (keys[0] & 0xff)) >>> 0;
    keys[1] = (Math.imul(keys[1], 134775813) + 1) >>> 0;
    keys[2] = crc32Update(keys[2], (keys[1] >>> 24) & 0xff);
  };
  for (const byte of Buffer.from(String(password), 'utf8')) updateKeys(byte);
  const out = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i += 1) {
    const temp = (keys[2] | 2) >>> 0;
    const plain = data[i] ^ (((Math.imul(temp, temp ^ 1)) >>> 8) & 0xff);
    out[i] = plain;
    updateKeys(plain);
  }
  return out;
}

// Minimal ZIP reader: central directory, stored/deflate, ZipCrypto.
function readZipEntries(buffer, password) {
  let eocd = -1;
  for (let i = buffer.length - 22; i >= 0 && i >= buffer.length - 22 - 65536; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a ZIP archive.');
  const count = buffer.readUInt16LE(eocd + 10);
  let pos = buffer.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    if (buffer.readUInt32LE(pos) !== 0x02014b50) throw new Error('Broken ZIP central directory.');
    const flags = buffer.readUInt16LE(pos + 8);
    const method = buffer.readUInt16LE(pos + 10);
    const crc = buffer.readUInt32LE(pos + 16);
    const compSize = buffer.readUInt32LE(pos + 20);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const localOffset = buffer.readUInt32LE(pos + 42);
    const name = buffer.toString('utf8', pos + 46, pos + 46 + nameLen);
    entries.push({ name, flags, method, crc, compSize, localOffset });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  for (const entry of entries) {
    const p = entry.localOffset;
    if (buffer.readUInt32LE(p) !== 0x04034b50) throw new Error('Broken ZIP local header.');
    const nameLen = buffer.readUInt16LE(p + 26);
    const extraLen = buffer.readUInt16LE(p + 28);
    const dataStart = p + 30 + nameLen + extraLen;
    let data = buffer.subarray(dataStart, dataStart + entry.compSize);
    if (entry.flags & 0x1) {
      if (!password) throw new Error('This package is password-protected and no password is known for its model.');
      data = zipCryptoDecrypt(data, password);
      const checkByte = (entry.flags & 0x8) ? (buffer.readUInt16LE(p + 10) >> 8) & 0xff : (entry.crc >>> 24) & 0xff;
      if (data.length < 12 || data[11] !== checkByte) {
        throw new Error('Wrong package password for this printer model.');
      }
      data = data.subarray(12);
    }
    if (entry.method === 0) entry.data = Buffer.from(data);
    else if (entry.method === 8) entry.data = zlib.inflateRawSync(data);
    else throw new Error(`Unsupported ZIP compression method ${entry.method}.`);
    delete entry.localOffset;
  }
  return entries;
}

// Minimal tar reader (ustar + GNU longname + pax path override).
function readTarEntries(buffer) {
  const entries = [];
  let pos = 0;
  let longName = null;
  let paxPath = null;
  while (pos + 512 <= buffer.length) {
    const header = buffer.subarray(pos, pos + 512);
    if (header.every((b) => b === 0)) break;
    const readStr = (start, len) => header.toString('utf8', start, start + len).replace(/\0.*$/, '');
    let name = readStr(0, 100);
    const prefix = readStr(345, 155);
    if (prefix) name = `${prefix}/${name}`;
    const mode = parseInt(readStr(100, 8).trim() || '644', 8);
    const size = parseInt(readStr(124, 12).trim() || '0', 8);
    const type = String.fromCharCode(header[156] || 48);
    const data = buffer.subarray(pos + 512, pos + 512 + size);
    if (type === 'L') longName = data.toString('utf8').replace(/\0.*$/, '');
    else if (type === 'x' || type === 'g') {
      const match = data.toString('utf8').match(/\d+ path=([^\n]+)/);
      if (match) paxPath = match[1];
    } else {
      entries.push({
        name: paxPath || longName || name,
        mode,
        type,
        data: type === '0' || type === '\0' || type === '' ? Buffer.from(data) : null,
      });
      longName = null;
      paxPath = null;
    }
    pos += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

function cleanPackagePath(name) {
  let clean = String(name || '').replace(/\\/g, '/');
  clean = clean.replace(/^\.\//, '').replace(/^\/+/, '');
  if (clean.startsWith('update_swu/')) clean = clean.slice('update_swu/'.length);
  if (clean.startsWith('update_swu/')) clean = clean.slice('update_swu/'.length);
  return clean;
}

// Unpack a .swu package in memory: decrypt the ZIP, read setup.tar.gz and
// return the Rinkhals apps inside (directories with app.json + app.sh).
function parseSwuPackage(buffer, modelHint) {
  const modelsToTry = modelHint && PASSWORDS[modelHint]
    ? [modelHint, ...Object.keys(PASSWORDS).filter((m) => m !== modelHint)]
    : Object.keys(PASSWORDS);
  let lastError = null;
  for (const model of modelsToTry) {
    try {
      const zipEntries = readZipEntries(buffer, PASSWORDS[model]);
      const setup = zipEntries.find((e) => /(^|\/)setup\.tar\.gz$/.test(e.name));
      if (!setup) throw new Error('No setup.tar.gz inside this .swu package.');
      const tarEntries = readTarEntries(zlib.gunzipSync(setup.data));
      const files = tarEntries
        .filter((e) => e.data)
        .map((e) => ({ path: cleanPackagePath(e.name), mode: e.mode, data: e.data }))
        .filter((e) => e.path && !e.path.split('/').includes('..'));
      const appNames = new Set();
      for (const file of files) {
        const parts = file.path.split('/');
        if (parts.length === 2 && (parts[1] === 'app.json' || parts[1] === 'app.sh')) {
          appNames.add(parts[0]);
        }
      }
      const apps = [...appNames]
        .filter((name) =>
          files.some((f) => f.path === `${name}/app.json`) &&
          files.some((f) => f.path === `${name}/app.sh`))
        .sort()
        .map((name) => {
          const appFiles = files
            .filter((f) => f.path.startsWith(`${name}/`))
            .map((f) => ({ path: f.path.slice(name.length + 1), mode: f.mode, data: f.data }));
          let appInfo = {};
          try {
            appInfo = JSON.parse(appFiles.find((f) => f.path === 'app.json').data.toString('utf8'));
          } catch { /* keep empty */ }
          return {
            name,
            displayName: appInfo.name || name,
            version: appInfo.version || null,
            depends: Array.isArray(appInfo.depends) ? appInfo.depends : [],
            files: appFiles,
          };
        });
      return {
        model,
        apps,
        hasUpdateScript: files.some((f) => f.path === 'update.sh'),
        fileCount: files.length,
      };
    } catch (err) {
      lastError = err;
      if (!/password/i.test(err.message)) throw err;
    }
  }
  throw lastError || new Error('Could not unpack this .swu package.');
}

// --------------------------------------------------------------- favorites
function sanitizeFavorites(list) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || !isPrivateIp(item.ip) || seen.has(item.ip)) continue;
    seen.add(item.ip);
    out.push({
      ip: item.ip,
      name: String(item.name || '').slice(0, 80),
      deviceType: item.deviceType ? String(item.deviceType).slice(0, 80) : null,
      model: item.model || null,
    });
  }
  return out.slice(0, 32);
}

// ---------------------------------------------------------- SSH installing
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function sshConnect({ ip, password, user = DEFAULT_SSH_USER, timeoutMs = 12000 }) {
  const { Client } = require('ssh2');
  return new Promise((resolve, reject) => {
    const client = new Client();
    const timer = setTimeout(() => {
      client.end();
      reject(new Error(`SSH connection to ${ip} timed out. Is the printer on and in the same Wi-Fi?`));
    }, timeoutMs);
    client.once('ready', () => { clearTimeout(timer); resolve(client); });
    client.once('error', (err) => {
      clearTimeout(timer);
      const hint = /authentication|auth/i.test(err.message)
        ? 'SSH login failed. Check the SSH password (Rinkhals default is offered as an option).'
        : `SSH connection to ${ip} failed: ${err.message}`;
      reject(new Error(hint));
    });
    client.connect({
      host: ip, port: SSH_PORT, username: user, password,
      readyTimeout: timeoutMs, tryKeyboard: true,
    });
    client.on('keyboard-interactive', (_name, _instr, _lang, prompts, finish) => {
      finish(prompts.map(() => password));
    });
  });
}

function sshExec(client, command, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    client.exec(command, (err, stream) => {
      if (err) { reject(err); return; }
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        stream.close();
        reject(new Error(`Command on the printer timed out: ${command}`));
      }, timeoutMs);
      stream.on('data', (d) => { stdout += d; });
      stream.stderr.on('data', (d) => { stderr += d; });
      stream.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code: code || 0, stdout, stderr });
      });
    });
  });
}

function sftpSession(client) {
  return new Promise((resolve, reject) => {
    client.sftp((err, sftp) => (err ? reject(err) : resolve(sftp)));
  });
}

function sftpMkdirp(sftp, dir) {
  const parts = dir.split('/').filter(Boolean);
  let current = '';
  return parts.reduce(
    (promise, part) => promise.then(() => new Promise((resolve) => {
      current += `/${part}`;
      sftp.mkdir(current, () => resolve()); // ignore "already exists"
    })),
    Promise.resolve(),
  );
}

function sftpWrite(sftp, remotePath, data) {
  return new Promise((resolve, reject) => {
    const stream = sftp.createWriteStream(remotePath);
    stream.on('error', reject);
    stream.on('close', resolve);
    stream.end(data);
  });
}

// Install the apps from a .swu package onto a printer over SSH. The previous
// version of each app is kept as a backup on the printer.
async function installOverWifi({ file, ip, password, modelHint, onProgress }) {
  const progress = (msg) => { if (onProgress) onProgress(msg); };
  if (!isPrivateIp(ip)) {
    throw new Error('Only printers in your local network or Tailscale can be used (private IP address required).');
  }
  if (!fs.existsSync(file)) throw new Error(`File not found: ${file}`);
  progress(`Unpacking ${path.basename(file)}…`);
  const pkg = parseSwuPackage(fs.readFileSync(file), modelHint);
  if (!pkg.apps.length) {
    throw new Error('No Rinkhals app found inside this package, so it cannot be installed over Wi-Fi. Use a USB drive for this package.');
  }
  progress(`Package model: ${pkg.model}; apps inside: ${pkg.apps.map((a) => a.displayName).join(', ')}`);
  progress(`Connecting to ${ip} over SSH…`);
  const client = await sshConnect({ ip, password });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const installed = [];
  try {
    const check = await sshExec(client, `test -d ${APPS_ROOT} && echo ok`);
    if (!check.stdout.includes('ok')) {
      throw new Error('Rinkhals apps folder not found on this device. Is Rinkhals installed on the printer?');
    }
    const sftp = await sftpSession(client);
    for (const app of pkg.apps) {
      const dest = `${APPS_ROOT}/${app.name}`;
      const staging = `${APPS_ROOT}/.swu-staging-${app.name}-${stamp}`;
      progress(`Uploading ${app.displayName}${app.version ? ` ${app.version}` : ''}…`);
      await sshExec(client, `rm -rf ${shellQuote(staging)} && mkdir -p ${shellQuote(staging)}`);
      for (const appFile of app.files) {
        const remote = `${staging}/${appFile.path}`;
        await sftpMkdirp(sftp, path.posix.dirname(remote));
        await sftpWrite(sftp, remote, appFile.data);
      }
      progress(`Installing ${app.displayName} (previous version is backed up)…`);
      const script = [
        `DEST=${shellQuote(dest)}`,
        `STAGING=${shellQuote(staging)}`,
        `BACKUP=${shellQuote(`${APPS_ROOT}/.swu-backups/${app.name}-${stamp}`)}`,
        'if [ -f "$DEST/app.sh" ]; then "$DEST/app.sh" stop 2>/dev/null; fi',
        'mkdir -p "$(dirname "$BACKUP")"',
        'if [ -d "$DEST" ]; then mv "$DEST" "$BACKUP"; fi',
        'mv "$STAGING" "$DEST"',
        // Keep user data from the previous version where it makes sense.
        'for keep in share screen_backup theme_cache.json; do ' +
          'if [ -e "$BACKUP/$keep" ] && [ ! -e "$DEST/$keep" ]; then cp -r "$BACKUP/$keep" "$DEST/$keep"; fi; done',
        'chmod +x "$DEST/app.sh"',
        `touch "$DEST/.enabled" ${shellQuote(`${APPS_ROOT}/${app.name}.enabled`)}`,
        `rm -f "$DEST/.disabled" ${shellQuote(`${APPS_ROOT}/${app.name}.disabled`)}`,
        '"$DEST/app.sh" start 2>/dev/null',
        'sleep 1',
        '"$DEST/app.sh" status 2>/dev/null; echo "exit:$?"',
      ].join('; ');
      const result = await sshExec(client, script, 90000);
      installed.push({
        name: app.name,
        displayName: app.displayName,
        version: app.version,
        backup: `${APPS_ROOT}/.swu-backups/${app.name}-${stamp}`,
        statusOutput: result.stdout.trim().slice(-300),
      });
      progress(`Installed ${app.displayName}.`);
    }
  } finally {
    client.end();
  }
  progress('Checking the printer apps over the network…');
  const printer = await probePrinter(ip, 3000).catch(() => null);
  return { model: pkg.model, installed, printer };
}

module.exports = {
  APP_PORTS,
  MOONRAKER_PORT,
  SSH_PORT,
  APPS_ROOT,
  DEFAULT_SSH_PASSWORD,
  DEFAULT_SSH_USER,
  parseIpv4,
  isPrivateIp,
  subnetHosts,
  modelFromDeviceType,
  probePrinter,
  scanPrinters,
  buildMdnsQuery,
  parseMdnsResponse,
  mdnsDiscover,
  zipCryptoDecrypt,
  readZipEntries,
  readTarEntries,
  parseSwuPackage,
  sanitizeFavorites,
  shellQuote,
  installOverWifi,
};
