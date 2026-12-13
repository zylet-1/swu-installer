'use strict';
// Local tests for UDisk Host (computer side), no printer needed.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const host = require('../electron/lib/udisk-host');

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'udisk-host-test-'));
  const folder = path.join(tmp, 'shared');
  const token = 'test-token-123';
  const server = host.createHostServer({ folder, quotaMb: 1, token });
  const port = await server.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const auth = { Authorization: `Bearer ${token}` };
  try {
    // Token required
    let res = await fetch(`${base}/api/status`);
    assert.strictEqual(res.status, 401);
    res = await fetch(`${base}/api/status`, { headers: { Authorization: 'Bearer wrong' } });
    assert.strictEqual(res.status, 401);
    console.log('ok - token required');

    // Status
    res = await fetch(`${base}/api/status`, { headers: auth });
    let data = await res.json();
    assert.strictEqual(data.ok, true);
    assert.strictEqual(data.quota_bytes, 1024 * 1024);
    assert.strictEqual(data.used_bytes, 0);
    console.log('ok - status');

    // Upload + list + download
    res = await fetch(`${base}/api/upload?path=&name=hello.gcode`, {
      method: 'POST', headers: auth, body: Buffer.from('G28\nM104 S210\n'),
    });
    data = await res.json();
    assert.strictEqual(data.ok, true);
    assert.strictEqual(fs.readFileSync(path.join(folder, 'hello.gcode'), 'utf8'), 'G28\nM104 S210\n');
    res = await fetch(`${base}/api/list?path=`, { headers: auth });
    data = await res.json();
    assert.strictEqual(data.entries.length, 1);
    assert.strictEqual(data.entries[0].name, 'hello.gcode');
    res = await fetch(`${base}/api/download?path=hello.gcode`, { headers: auth });
    assert.strictEqual(await res.text(), 'G28\nM104 S210\n');
    console.log('ok - upload/list/download');

    // Quota: 2 MB into a 1 MB quota is refused, no partial file
    res = await fetch(`${base}/api/upload?path=&name=big.bin`, {
      method: 'POST', headers: auth, body: Buffer.alloc(2 * 1024 * 1024, 1),
    });
    assert.strictEqual(res.status, 507);
    assert.strictEqual(fs.existsSync(path.join(folder, 'big.bin')), false);
    console.log('ok - quota enforced');

    // Path traversal blocked
    res = await fetch(`${base}/api/download?path=${encodeURIComponent('../secret.txt')}`, { headers: auth });
    assert.strictEqual(res.status, 404);
    res = await fetch(`${base}/api/upload?path=${encodeURIComponent('../../tmp')}&name=evil.txt`, {
      method: 'POST', headers: auth, body: Buffer.from('x'),
    });
    // Name is flattened into the shared folder, never outside it.
    assert.strictEqual(fs.existsSync(path.join(tmp, 'evil.txt')), false);
    console.log('ok - path traversal blocked');

    // mkdir + delete
    res = await fetch(`${base}/api/mkdir`, {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'models' }),
    });
    assert.strictEqual((await res.json()).ok, true);
    assert.strictEqual(fs.statSync(path.join(folder, 'models')).isDirectory(), true);
    res = await fetch(`${base}/api/delete`, {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'hello.gcode' }),
    });
    assert.strictEqual((await res.json()).ok, true);
    assert.strictEqual(fs.existsSync(path.join(folder, 'hello.gcode')), false);
    console.log('ok - mkdir/delete');

    // WebDAV with Basic auth (token as password)
    const basic = { Authorization: `Basic ${Buffer.from(`udisk:${token}`).toString('base64')}` };
    res = await fetch(`${base}/dav/note.txt`, { method: 'PUT', headers: basic, body: 'from webdav' });
    assert.strictEqual(res.status, 201);
    res = await fetch(`${base}/dav/`, { method: 'PROPFIND', headers: { ...basic, Depth: '1' } });
    assert.strictEqual(res.status, 207);
    assert.ok((await res.text()).includes('note.txt'));
    res = await fetch(`${base}/dav/note.txt`, { headers: basic });
    assert.strictEqual(await res.text(), 'from webdav');
    console.log('ok - webdav');

    console.log('ALL UDISK HOST TESTS PASSED');
  } finally {
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
