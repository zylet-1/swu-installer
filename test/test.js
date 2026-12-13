'use strict';
// Local tests for SWU Installer logic (no real USB drive needed).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const swu = require('../electron/lib/swu');

async function main() {
  // Model detection
  assert.strictEqual(swu.detectModel('app-kobra-gui-k2p-k3.swu'), 'k2p-k3');
  assert.strictEqual(swu.detectModel('app-kobra-sleep-ks1.swu'), 'ks1');
  assert.strictEqual(swu.detectModel('app-kobra-tools-k3m.swu'), 'k3m');
  assert.strictEqual(swu.detectModel('update.swu'), null);
  assert.strictEqual(swu.detectModel('notes.txt'), null);
  console.log('ok - detectModel');

  // Temp workspace with a fake .swu (ZIP header + payload)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'swu-installer-test-'));
  const fakeSwu = path.join(tmp, 'app-kobra-gui-k2p-k3.swu');
  fs.writeFileSync(fakeSwu, Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(4096, 7)]));
  const drive = path.join(tmp, 'usb');
  fs.mkdirSync(drive);

  const info = await swu.describeSwu(fakeSwu);
  assert.strictEqual(info.model, 'k2p-k3');
  assert.strictEqual(info.validZip, true);
  assert.strictEqual(info.size, 4100);
  console.log('ok - describeSwu');

  // Install copies to aGVscF9zb3Nf/update.swu and verifies hash
  const result = await swu.installToDrive(fakeSwu, drive);
  assert.strictEqual(result.target, path.join(drive, 'aGVscF9zb3Nf', 'update.swu'));
  assert.strictEqual(result.verified, true);
  assert.strictEqual(await swu.sha256File(result.target), info.sha256);
  console.log('ok - installToDrive + hash verification');

  // Second install keeps a backup of the previous update.swu
  const result2 = await swu.installToDrive(fakeSwu, drive);
  assert.ok(result2.backup && fs.existsSync(result2.backup));
  console.log('ok - backup of previous update.swu');

  // Non-ZIP file is rejected
  const notSwu = path.join(tmp, 'app-fake-k2p-k3.swu');
  fs.writeFileSync(notSwu, 'this is not a zip');
  await assert.rejects(() => swu.installToDrive(notSwu, drive), /not a ZIP/);
  console.log('ok - rejects non-ZIP file');

  // lsblk parsing: removable USB partition mounted, internal disk ignored
  const lsblk = JSON.stringify({
    blockdevices: [
      { name: 'sda', path: '/dev/sda', size: 500000000000, type: 'disk', rm: false, tran: 'sata',
        children: [{ name: 'sda1', path: '/dev/sda1', size: 499000000000, type: 'part', fstype: 'ext4', label: 'root', mountpoints: ['/'] }] },
      { name: 'sdb', path: '/dev/sdb', size: 16000000000, type: 'disk', rm: true, tran: 'usb',
        children: [{ name: 'sdb1', path: '/dev/sdb1', size: 15900000000, type: 'part', fstype: 'vfat', label: 'KOBRA', mountpoints: ['/media/oskar/KOBRA'] }] },
      { name: 'sdc', path: '/dev/sdc', size: 8000000000, type: 'disk', rm: true, tran: 'usb',
        children: [{ name: 'sdc1', path: '/dev/sdc1', size: 7900000000, type: 'part', fstype: 'exfat', label: 'BIG', mountpoints: [null] }] },
    ],
  });
  const linuxDrives = swu.parseLsblk(lsblk);
  assert.strictEqual(linuxDrives.length, 1);
  assert.strictEqual(linuxDrives[0].root, '/media/oskar/KOBRA');
  assert.strictEqual(linuxDrives[0].label, 'KOBRA');
  assert.strictEqual(swu.isFat32(linuxDrives[0].fsType), true);
  console.log('ok - parseLsblk');

  // Windows drive parsing (single object and array forms)
  const winSingle = swu.parseWindowsDrives(JSON.stringify(
    { DeviceID: 'E:', VolumeName: 'KOBRA', FileSystem: 'FAT32', Size: 15931539456, DriveType: 2 }));
  assert.strictEqual(winSingle.length, 1);
  assert.strictEqual(winSingle[0].root, 'E:\\');
  assert.strictEqual(swu.isFat32(winSingle[0].fsType), true);
  const winArray = swu.parseWindowsDrives(JSON.stringify([
    { DeviceID: 'E:', VolumeName: '', FileSystem: 'exFAT', Size: 64000000000, DriveType: 2 },
    { DeviceID: 'F:', VolumeName: 'BACKUP', FileSystem: 'NTFS', Size: 1000000000, DriveType: 2 },
  ]));
  assert.strictEqual(winArray.length, 2);
  assert.strictEqual(swu.isFat32(winArray[0].fsType), false);
  console.log('ok - parseWindowsDrives');

  // GitHub release asset picking
  const release = { tag_name: 'v1.2.0', assets: [
    { name: 'app-kobra-gui-k2p-k3.swu' }, { name: 'app-kobra-gui-ks1.swu' },
    { name: 'app-kobra-gui-k3m.swu' }, { name: 'Source code (zip)' },
  ] };
  assert.strictEqual(swu.pickReleaseAsset(release, 'ks1', 'app-kobra-gui-ks1.swu').name, 'app-kobra-gui-ks1.swu');
  assert.strictEqual(swu.pickReleaseAsset(release, 'k3m', null).name, 'app-kobra-gui-k3m.swu');
  assert.strictEqual(swu.pickReleaseAsset({ assets: [] }, 'k2p-k3', null), null);
  console.log('ok - pickReleaseAsset');

  // Real .swu from the workspace, if present
  const realSwu = path.join(__dirname, '..', '..', 'kobra-gui', 'dist', 'app-kobra-gui-k2p-k3.swu');
  if (fs.existsSync(realSwu)) {
    const realDrive = path.join(tmp, 'usb-real');
    fs.mkdirSync(realDrive);
    const realResult = await swu.installToDrive(realSwu, realDrive);
    assert.strictEqual(realResult.verified, true);
    console.log('ok - real app-kobra-gui-k2p-k3.swu installed to test folder, ' + realResult.size + ' bytes');
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('ALL TESTS PASSED');
}

main().catch((err) => { console.error(err); process.exit(1); });
