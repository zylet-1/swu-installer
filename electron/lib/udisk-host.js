'use strict';
/*
 * UDisk Host - share a folder on this computer with the printer.
 *
 * Part of SWU Installer 1.1.0. The printer app (UDisk Share 1.1.0,
 * source = computer) proxies its web page and WebDAV to this server, so a
 * chosen slice of the computer disk appears on the printer as its u-disk.
 *
 * Server (default port 7139), token required on every request
 * (Authorization: Bearer <token>, X-Token: <token>, or HTTP Basic with the
 * token as password for WebDAV clients):
 *   GET    /api/status                 -> {ok, used_bytes, quota_bytes, ...}
 *   GET    /api/list?path=rel          -> {ok, entries:[{name,dir,size,path}]}
 *   GET    /api/download?path=rel      -> file bytes
 *   POST   /api/upload?path=rel&name=f  -> raw body, quota enforced
 *   POST   /api/mkdir   {path}         -> create folder
 *   POST   /api/delete  {path}         -> delete file/folder
 *   /dav/...                           -> WebDAV (PROPFIND/GET/PUT/DELETE/MKCOL)
 *
 * Pure Node standard library so it can also run standalone for tests:
 *   node lib/udisk-host.js --folder DIR --quota-mb 512 --token SECRET --port 7139
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const VERSION = '1.1.0';
const DEFAULT_PORT = 7139;

function generateToken() {
  // Short enough to type on the printer screen, long enough to be a secret.
  return crypto.randomBytes(9).toString('base64url');
}

function localAddresses() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const addr of addrs || []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        out.push({ name, address: addr.address, tailscale: addr.address.startsWith('100.') });
      }
    }
  }
  // Tailscale first: it works even when the printer is on another network.
  out.sort((a, b) => Number(b.tailscale) - Number(a.tailscale));
  return out;
}

function safePath(root, rel) {
  const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const target = path.normalize(path.join(root, clean));
  const base = path.normalize(root);
  if (target !== base && !target.startsWith(base + path.sep)) return null;
  return target;
}

function usedBytes(root) {
  let total = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) {
        try { total += fs.statSync(full).size; } catch { /* ignore */ }
      }
    }
  }
  return total;
}

function listDir(root, rel) {
  const target = safePath(root, rel);
  if (!target || !fs.existsSync(target) || !fs.statSync(target).isDirectory()) return null;
  const entries = fs.readdirSync(target, { withFileTypes: true }).map((entry) => {
    const isDir = entry.isDirectory();
    let size = null;
    if (!isDir) {
      try { size = fs.statSync(path.join(target, entry.name)).size; } catch { size = 0; }
    }
    return {
      name: entry.name,
      dir: isDir,
      size,
      path: [String(rel || '').replace(/\/+$/, ''), entry.name].filter(Boolean).join('/'),
    };
  });
  entries.sort((a, b) => (a.dir === b.dir
    ? a.name.toLowerCase().localeCompare(b.name.toLowerCase())
    : (a.dir ? -1 : 1)));
  return entries;
}

function tokenOk(req, token) {
  if (!token) return false;
  const auth = req.headers.authorization || '';
  let given = '';
  if (auth.startsWith('Bearer ')) given = auth.slice(7).trim();
  else if (auth.startsWith('Basic ')) {
    const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
    given = decoded.includes(':') ? decoded.slice(decoded.indexOf(':') + 1) : decoded;
  } else if (req.headers['x-token']) given = String(req.headers['x-token']).trim();
  if (!given || given.length !== token.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));
}

function sendJson(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': body.length });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

// Stream an upload to disk enforcing quota; removes partial file on overflow.
function receiveUpload(req, root, target, quotaBytes) {
  return new Promise((resolve) => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const existing = fs.existsSync(target) && fs.statSync(target).isFile()
      ? fs.statSync(target).size : 0;
    const baseUsed = usedBytes(root) - existing;
    const declared = Number(req.headers['content-length'] || 0);
    if (declared && baseUsed + declared > quotaBytes) {
      req.resume();
      req.on('end', () => resolve({ ok: false, code: 507, error: 'Storage quota exceeded' }));
      req.on('error', () => resolve({ ok: false, code: 507, error: 'Storage quota exceeded' }));
      return;
    }
    const out = fs.createWriteStream(target);
    let written = 0;
    let refused = false;
    req.on('data', (chunk) => {
      written += chunk.length;
      if (!refused && baseUsed + written > quotaBytes) {
        refused = true;
        out.destroy();
        try { fs.unlinkSync(target); } catch { /* ignore */ }
      } else if (!refused) {
        out.write(chunk);
      }
    });
    req.on('end', () => {
      if (refused) return resolve({ ok: false, code: 507, error: 'Storage quota exceeded' });
      out.end(() => resolve({ ok: true, size: written }));
    });
    req.on('error', () => {
      out.destroy();
      try { fs.unlinkSync(target); } catch { /* ignore */ }
      resolve({ ok: false, code: 400, error: 'Upload failed' });
    });
  });
}

function createHostServer(options) {
  const root = path.resolve(options.folder);
  const quotaBytes = Math.max(1, Number(options.quotaMb || 512)) * 1024 * 1024;
  const token = String(options.token || '');
  fs.mkdirSync(root, { recursive: true });

  const status = () => {
    const used = usedBytes(root);
    return {
      ok: true, app: 'udisk-host', version: VERSION,
      used_bytes: used, quota_bytes: quotaBytes,
      free_bytes: Math.max(0, quotaBytes - used),
    };
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const pathname = decodeURIComponent(url.pathname);
      if (!tokenOk(req, token)) {
        res.writeHead(401, {
          'Content-Type': 'application/json',
          'WWW-Authenticate': 'Basic realm="UDisk Host"',
        });
        return res.end(JSON.stringify({ ok: false, error: 'Bad or missing token' }));
      }

      if (pathname === '/api/status' && req.method === 'GET') {
        return sendJson(res, 200, status());
      }
      if (pathname === '/api/list' && req.method === 'GET') {
        const rel = url.searchParams.get('path') || '';
        const entries = listDir(root, rel);
        if (!entries) return sendJson(res, 404, { ok: false, error: 'Folder not found' });
        return sendJson(res, 200, { ok: true, path: rel, entries, ...status() });
      }
      if (pathname === '/api/download' && (req.method === 'GET' || req.method === 'HEAD')) {
        const target = safePath(root, url.searchParams.get('path') || '');
        if (!target || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
          return sendJson(res, 404, { ok: false, error: 'Not found' });
        }
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': fs.statSync(target).size,
          'Content-Disposition': `attachment; filename="${path.basename(target).replace(/"/g, '')}"`,
        });
        if (req.method === 'HEAD') return res.end();
        return fs.createReadStream(target).pipe(res);
      }
      if (pathname === '/api/upload' && req.method === 'POST') {
        const rel = url.searchParams.get('path') || '';
        const name = path.basename(String(url.searchParams.get('name') || '').replace(/\\/g, '/'));
        const target = name ? safePath(root, [rel, name].filter(Boolean).join('/')) : null;
        if (!target || target === root) return sendJson(res, 400, { ok: false, error: 'Bad file name' });
        const result = await receiveUpload(req, root, target, quotaBytes);
        if (!result.ok) return sendJson(res, result.code, { ok: false, error: result.error });
        return sendJson(res, 200, { ok: true, size: result.size, ...status() });
      }
      if (pathname === '/api/mkdir' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const target = safePath(root, body.path || '');
        if (!target || target === root) return sendJson(res, 400, { ok: false, error: 'Bad path' });
        fs.mkdirSync(target, { recursive: true });
        return sendJson(res, 200, { ok: true });
      }
      if (pathname === '/api/delete' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const target = safePath(root, body.path || '');
        if (!target || target === root || !fs.existsSync(target)) {
          return sendJson(res, 404, { ok: false, error: 'Not found' });
        }
        fs.rmSync(target, { recursive: true, force: true });
        return sendJson(res, 200, { ok: true, ...status() });
      }

      // WebDAV under /dav/ (direct mounting from Windows/Linux/macOS).
      if (pathname === '/dav' || pathname.startsWith('/dav/')) {
        const rel = pathname.slice(4).replace(/^\/+/, '');
        const target = safePath(root, rel);
        if (req.method === 'OPTIONS') {
          res.writeHead(200, { DAV: '1', Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, PROPFIND', 'Content-Length': 0 });
          return res.end();
        }
        if (!target) return sendJson(res, 400, { ok: false, error: 'Bad path' });
        if (req.method === 'PROPFIND') {
          if (!fs.existsSync(target)) return sendJson(res, 404, { ok: false, error: 'Not found' });
          const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
          const items = [{ rel, full: target }];
          if (fs.statSync(target).isDirectory() && req.headers.depth !== '0') {
            for (const e of listDir(root, rel) || []) items.push({ rel: e.path, full: path.join(root, e.path) });
          }
          const parts = ['<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">'];
          for (const item of items) {
            const isDir = fs.statSync(item.full).isDirectory();
            const href = '/dav/' + item.rel.split('/').filter(Boolean).map(encodeURIComponent).join('/') + (isDir ? '/' : '');
            parts.push(`<D:response><D:href>${esc(href)}</D:href><D:propstat><D:prop>`);
            parts.push(`<D:displayname>${esc(path.basename(item.full) || 'UDisk Host')}</D:displayname>`);
            parts.push(isDir ? '<D:resourcetype><D:collection/></D:resourcetype>'
              : `<D:resourcetype/><D:getcontentlength>${fs.statSync(item.full).size}</D:getcontentlength>`);
            parts.push('</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>');
          }
          parts.push('</D:multistatus>');
          const body = Buffer.from(parts.join(''));
          res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8', 'Content-Length': body.length });
          return res.end(body);
        }
        if (req.method === 'GET' || req.method === 'HEAD') {
          if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
            return sendJson(res, 404, { ok: false, error: 'Not found' });
          }
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fs.statSync(target).size });
          if (req.method === 'HEAD') return res.end();
          return fs.createReadStream(target).pipe(res);
        }
        if (req.method === 'PUT') {
          if (target === root) return sendJson(res, 400, { ok: false, error: 'Bad path' });
          const created = !fs.existsSync(target);
          const result = await receiveUpload(req, root, target, quotaBytes);
          if (!result.ok) return sendJson(res, result.code, { ok: false, error: result.error });
          res.writeHead(created ? 201 : 204, { 'Content-Length': 0 });
          return res.end();
        }
        if (req.method === 'DELETE') {
          if (target === root || !fs.existsSync(target)) return sendJson(res, 404, { ok: false, error: 'Not found' });
          fs.rmSync(target, { recursive: true, force: true });
          res.writeHead(204, { 'Content-Length': 0 });
          return res.end();
        }
        if (req.method === 'MKCOL') {
          if (fs.existsSync(target)) return sendJson(res, 405, { ok: false, error: 'Already exists' });
          fs.mkdirSync(target, { recursive: true });
          res.writeHead(201, { 'Content-Length': 0 });
          return res.end();
        }
      }
      return sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: String(err && err.message || err) });
    }
  });

  return {
    server,
    status,
    listen(port) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port || DEFAULT_PORT, '0.0.0.0', () => resolve(server.address().port));
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

module.exports = { VERSION, DEFAULT_PORT, generateToken, localAddresses, safePath, usedBytes, listDir, createHostServer };

if (require.main === module) {
  const args = process.argv.slice(2);
  const get = (name, fallback) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
  };
  const host = createHostServer({
    folder: get('--folder', path.join(os.homedir(), 'UDisk')),
    quotaMb: Number(get('--quota-mb', '512')),
    token: get('--token', generateToken()),
  });
  host.listen(Number(get('--port', String(DEFAULT_PORT)))).then((port) => {
    console.log(`UDisk Host ${VERSION} on port ${port}`);
    console.log('Addresses:', localAddresses().map((a) => `${a.address}:${port}`).join(', '));
  });
}
