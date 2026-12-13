# SWU Installer

Install Rinkhals app packages (`.swu`) on Anycubic Kobra printers from a USB
drive or over your local Wi-Fi — without remembering folder names or
renaming files by hand, and without a USB drive at all if you use Wi-Fi.

Works with every printer model Rinkhals packages are built for:

| Package suffix | Printer models |
| --- | --- |
| `k2p-k3` | Kobra 2 Pro, Kobra 3, Kobra 3 V2 |
| `ks1` | Kobra S1 |
| `k3m` | Kobra 3 Max |

## Downloads

- **Windows:** `SWU-Installer-1.2.0-x64.exe` (portable, no installation;
  SmartScreen may warn because the app is not code-signed — choose
  *More info → Run anyway*)
- **Linux:** `SWU-Installer-1.2.0-x86_64.AppImage`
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

## Install over Wi-Fi (no USB drive)

Since 1.2.0, SWU Installer can install a package straight onto a printer
in your local Wi-Fi (or Tailscale) — no USB drive, no walking to the
printer.

1. Choose a package as above (local file or download from GitHub).
2. Scroll to **Install over Wi-Fi** and click **Scan local network**.
   The app scans your local subnet for Moonraker (port 7125), Rinkhals
   apps (7130–7138) and SSH (22), and also asks mDNS. Found printers
   show their name, model and running apps. You can also type the
   printer IP address manually and click **Check IP**.
   Star (☆) a printer to save it as a favorite; favorites are checked
   first on every scan.
3. Pick the printer. If the package model does not match the printer
   model reported by Moonraker, the app warns you.
4. SSH login: tick **Use the default Rinkhals SSH password** (the public
   default from the Rinkhals documentation), or untick it and type your
   own printer SSH password. The password is used for this install only
   and is never saved to disk.
5. Click **Install over Wi-Fi** and confirm. The app unpacks the `.swu`
   package on your computer, uploads the app over SSH to
   `/useremain/home/rinkhals/apps/`, enables it, restarts it and checks
   that the printer apps answer over the network. Progress is shown in
   the app. Bundle packages with several apps (for example Kobra Tools)
   install all their apps in one go.

Safety: only private LAN and Tailscale addresses are accepted — the app
refuses public internet addresses. Before anything is replaced, the
previous version of each app is moved to
`/useremain/home/rinkhals/apps/.swu-backups/` on the printer, and user
data folders (`share/`, `screen_backup/`) are carried over. App settings
(`*.config` next to the apps) are never touched. Packages without a
Rinkhals app inside cannot be installed over Wi-Fi; use a USB drive for
those. Only install packages you trust, on a network you trust.

## UDisk Host + UDisk Share — a slice of your computer disk on the printer

Since 1.1.0, SWU Installer can also **give the printer a slice of your
computer disk**: pick a folder on the computer, set how much space the
printer may use (quota), and turn sharing on. The printer app **UDisk
Share** then shows that computer folder as the printer u-disk — the web
page and WebDAV on the printer proxy the files from the computer.

1. In SWU Installer, scroll to **UDisk Host**: choose the folder, set the
   space limit (MB), and turn on *Share this folder with the printer*.
   The app shows the computer address (home network and Tailscale) and a
   token. Keep SWU Installer running while the printer uses the disk.
2. On the printer screen open **Manage apps → UDisk Share** (settings
   icon) and set **Disk source** = `computer`, **Computer address** and
   **Computer token** exactly as shown in SWU Installer, and
   **Storage quota (MB)** to at least the limit set on the computer
   (the smaller of the two quotas wins).
3. Open `http://PRINTER-IP:7138/` — you see the computer folder. Uploads
   land in that folder on the computer and are refused once the quota is
   full. If the computer is off or sharing is turned off, the printer
   shows a clear "computer offline" message instead of files.
4. Set **Disk source** back to `printer` to use a folder on the printer
   itself again, as in 1.0.0.

Security: UDisk Host (port 7139 on the computer) requires the token for
every request and enforces the quota; the printer caps it further with
its own quota setting. Only use it on a trusted network (home Wi-Fi or
Tailscale) and never forward port 7139 or 7138 from the internet.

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
  - **Disk source** — `printer` (folder on the printer) or `computer`
    (folder on your computer via UDisk Host, see above), plus
    **Computer address** and **Computer token** for the computer source.
  - **Storage quota (MB)** — uploads that would exceed the quota are
    refused; with the computer source it caps the computer quota further.
  - **Read-only** on/off — block uploads, deletes and WebDAV writes.
- Install it like any other package: download `app-udisk-share-<model>.swu`
  from the Releases page (or pick *UDisk Share* inside SWU Installer),
  copy it to a USB drive with SWU Installer, insert the drive into the
  printer and enable the app in Manage apps.
- With the printer source there is no password: only use UDisk Share on
  a trusted network (home Wi-Fi or Tailscale), never expose port 7138
  to the internet. The computer source is protected by the UDisk Host
  token.

## Building from source

```sh
cd electron
npm install
npm test            # logic tests, no USB drive needed
node ../test/test-udisk-host.js   # UDisk Host (computer) tests
node ../test/test-wifi.js         # Wi-Fi discovery + .swu unpacking tests
python3 ../test/test_udisk_proxy.py  # computer host + printer proxy tests
npm run dist        # Linux AppImage
npm run dist:win    # Windows portable EXE
```

The UDisk Share `.swu` packages are built with the standard Rinkhals.Apps
build tools (`build_swu` from `rinkhals-community/Rinkhals.Apps`) from the
app in `rinkhals-app/udisk-share/`.

## License

MIT
