# SWU Installer

Install Rinkhals app packages (`.swu`) on Anycubic Kobra printers from a USB
drive — without remembering folder names or renaming files by hand.

Works with every printer model Rinkhals packages are built for:

| Package suffix | Printer models |
| --- | --- |
| `k2p-k3` | Kobra 2 Pro, Kobra 3, Kobra 3 V2 |
| `ks1` | Kobra S1 |
| `k3m` | Kobra 3 Max |

## Downloads

- **Windows:** `SWU-Installer-1.0.0-x64.exe` (portable, no installation;
  SmartScreen may warn because the app is not code-signed — choose
  *More info → Run anyway*)
- **Linux:** `SWU-Installer-1.0.0-x86_64.AppImage`
  (`chmod +x` it, then run it)

## How to use

1. **Choose a package** — drag & drop a `.swu` file, click to browse, or
   download the latest package straight from GitHub (UDisk Share from this
   repository, plus Kobra Tools, Kobra GUI, Kobra Sleep and STL AutoPrint).
   Private repositories need a GitHub token with repo access; the token is
   kept in memory only and never saved.
2. **Check the printer model** — the model is detected from the file name
   (`...-k2p-k3.swu`, `...-ks1.swu`, `...-k3m.swu`) and the app warns you if
   it does not match the model you selected.
3. **Pick the USB drive** — removable drives are listed with name, size and
   file system. The printer only reads **FAT32** drives with an **MBR**
   partition table, so the app warns you about other file systems. It never
   formats anything by itself; formatting instructions are included in the app.
4. **Install** — the app creates the `aGVscF9zb3Nf` folder on the drive,
   copies the package as `update.swu` (keeping the previous one as a
   timestamped backup) and verifies the copy by size and SHA-256.
5. Safely eject the drive, insert it into the powered-on printer, wait for
   the beep, then enable the app in **Manage apps** on the printer screen.

## UDisk Share (printer add-on)

This repository also contains **UDisk Share**, a Rinkhals app that shares a
folder on the printer as a small network disk — give your printer a bit of
storage you can reach from your computer or phone.

- Web page on port **7138**: file list, upload, download, delete, folders,
  storage usage bar.
- **WebDAV** at `http://PRINTER-IP:7138/dav/` — map it as a network drive
  on Windows, or connect from Files/Finder on Linux/macOS.
- Settings in **Manage apps → UDisk Share** on the printer screen:
  - **Share enabled** on/off — turn sharing off without uninstalling;
    when off, the web page and WebDAV refuse all file access.
  - **Storage quota (MB)** — uploads that would exceed the quota are refused.
  - **Read-only** on/off — block uploads, deletes and WebDAV writes.
- Install it like any other package: download `app-udisk-share-<model>.swu`
  from the Releases page (or pick *UDisk Share* inside SWU Installer),
  copy it to a USB drive with SWU Installer, insert the drive into the
  printer and enable the app in Manage apps.
- There is no password: only use UDisk Share on a trusted network
  (home Wi-Fi or Tailscale), never expose port 7138 to the internet.

## Building from source

```sh
cd electron
npm install
npm test            # logic tests, no USB drive needed
npm run dist        # Linux AppImage
npm run dist:win    # Windows portable EXE
```

The UDisk Share `.swu` packages are built with the standard Rinkhals.Apps
build tools (`build_swu` from `rinkhals-community/Rinkhals.Apps`) from the
app in `rinkhals-app/udisk-share/`.

## License

MIT
