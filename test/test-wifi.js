'use strict';
// Tests for electron/lib/wifi.js: LAN discovery logic, .swu unpacking,
// favorites, mDNS parsing. Uses a mock printer on localhost.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const wifi = require('../electron/lib/wifi');

let passed = 0;
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed += 1; console.log(`ok - ${name}`); })
    .catch((err) => { console.error(`FAIL - ${name}: ${err.message}`); process.exitCode = 1; });
}

async function main() {
  await check('isPrivateIp accepts LAN/Tailscale, rejects public', () => {
    for (const ip of ['192.168.1.50', '10.0.0.5', '172.16.3.4', '100.78.76.74', '127.0.0.1']) {
      assert.strictEqual(wifi.isPrivateIp(ip), true, ip);
    }
    for (const ip of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '999.1.1.1', 'printer.local', '']) {
      assert.strictEqual(wifi.isPrivateIp(ip), false, ip);
    }
  });

  await check('subnetHosts expands the local /24 and skips self', () => {
    const hosts = wifi.subnetHosts({
      wlan0: [{ family: 'IPv4', internal: false, address: '192.168.1.10', netmask: '255.255.255.0' }],
      lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1', netmask: '255.0.0.0' }],
    });
    assert.strictEqual(hosts.length, 253);
    assert.ok(hosts.includes('192.168.1.50'));
    assert.ok(!hosts.includes('192.168.1.10'));
  });

  await check('modelFromDeviceType maps Kobra models', () => {
    assert.strictEqual(wifi.modelFromDeviceType('Anycubic Kobra 3 V2'), 'k2p-k3');
    assert.strictEqual(wifi.modelFromDeviceType('Anycubic Kobra 2 Pro'), 'k2p-k3');
    assert.strictEqual(wifi.modelFromDeviceType('Anycubic Kobra S1'), 'ks1');
    assert.strictEqual(wifi.modelFromDeviceType('Anycubic Kobra 3 Max'), 'k3m');
    assert.strictEqual(wifi.modelFromDeviceType(''), null);
  });

  await check('parseSwuPackage unpacks real packages for all models', () => {
    for (const model of ['k2p-k3', 'ks1', 'k3m']) {
      const file = path.join(__dirname, '..', 'dist', `app-udisk-share-${model}.swu`);
      const pkg = wifi.parseSwuPackage(fs.readFileSync(file));
      assert.strictEqual(pkg.model, model);
      assert.strictEqual(pkg.apps.length, 1);
      assert.strictEqual(pkg.apps[0].name, 'udisk-share');
      assert.ok(pkg.apps[0].files.some((f) => f.path === 'app.sh'));
      assert.ok(pkg.apps[0].files.some((f) => f.path === 'udisk_share.py'));
      assert.strictEqual(pkg.hasUpdateScript, true);
    }
  });

  await check('parseSwuPackage rejects garbage', () => {
    assert.throws(() => wifi.parseSwuPackage(Buffer.from('not a zip at all........')));
  });

  await check('sanitizeFavorites drops public IPs and duplicates', () => {
    const list = wifi.sanitizeFavorites([
      { ip: '192.168.1.50', name: 'Kobra', model: 'k2p-k3' },
      { ip: '192.168.1.50', name: 'dupe' },
      { ip: '8.8.8.8', name: 'public' },
      { ip: '100.78.76.74', name: 'tailscale' },
      null,
    ]);
    assert.strictEqual(list.length, 2);
    assert.strictEqual(list[0].name, 'Kobra');
  });

  await check('mDNS query/response roundtrip parsing', () => {
    const query = wifi.buildMdnsQuery(['_moonraker._tcp.local']);
    assert.strictEqual(query.readUInt16BE(4), 1);
    // Craft a response: one A record for printer.local -> 192.168.1.50
    const name = Buffer.concat([
      Buffer.from([7]), Buffer.from('printer'),
      Buffer.from([5]), Buffer.from('local'),
      Buffer.from([0]),
    ]);
    const header = Buffer.alloc(12);
    header.writeUInt16BE(0x8400, 2);
    header.writeUInt16BE(1, 6); // ANCOUNT
    const tail = Buffer.alloc(10);
    tail.writeUInt16BE(1, 0); // A
    tail.writeUInt16BE(1, 2); // IN
    tail.writeUInt32BE(120, 4);
    tail.writeUInt16BE(4, 8);
    const packet = Buffer.concat([header, name, tail, Buffer.from([192, 168, 1, 50])]);
    assert.deepStrictEqual(wifi.parseMdnsResponse(packet), ['192.168.1.50']);
    assert.deepStrictEqual(wifi.parseMdnsResponse(Buffer.from([1, 2, 3])), []);
  });

  // Mock printer: Moonraker on 7125 is privileged-free but may collide;
  // bind the mock to 127.0.0.1:7125 only if free, else skip probe checks.
  const server = http.createServer((req, res) => {
    if (req.url === '/printer/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        result: {
          device_type: 'Anycubic Kobra 3 V2', hostname: 'kobra-test', state: 'ready',
        },
      }));
    } else {
      res.writeHead(404); res.end();
    }
  });
  const bound = await new Promise((resolve) => {
    server.once('error', () => resolve(false));
    server.listen(wifi.MOONRAKER_PORT, '127.0.0.1', () => resolve(true));
  });
  if (bound) {
    await check('probePrinter identifies a mock Moonraker printer', async () => {
      const printer = await wifi.probePrinter('127.0.0.1', 2000);
      assert.ok(printer, 'printer found');
      assert.strictEqual(printer.name, 'kobra-test');
      assert.strictEqual(printer.model, 'k2p-k3');
      assert.strictEqual(printer.state, 'ready');
    });
    await check('scanPrinters finds the mock printer in a host list', async () => {
      const found = await wifi.scanPrinters({ hosts: ['127.0.0.1', '127.0.0.2'] });
      assert.strictEqual(found.length, 1);
      assert.strictEqual(found[0].ip, '127.0.0.1');
    });
    await check('probePrinter refuses public IPs', async () => {
      assert.strictEqual(await wifi.probePrinter('8.8.8.8', 300), null);
    });
    server.close();
  } else {
    console.log('skip - port 7125 busy, mock printer tests skipped');
  }

  await check('installOverWifi refuses public IPs before touching network', async () => {
    await assert.rejects(
      wifi.installOverWifi({
        file: path.join(__dirname, '..', 'dist', 'app-udisk-share-k2p-k3.swu'),
        ip: '8.8.8.8', password: 'x',
      }),
      /local network or Tailscale/,
    );
  });

  console.log(passed ? `\n${passed} checks passed` : 'no checks ran');
  if (!process.exitCode) console.log('ALL TESTS PASSED');
}

main();
