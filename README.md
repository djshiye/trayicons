<p align="center">
  <img src="trayicons@djshiye.github.io/icons/trayicons.svg" alt="" width="104">
</p>

<h1 align="center">Tray Icons</h1>

<p align="center">
  <strong>Every tray icon, tidy and in your control.</strong><br>
  A modern, fast tray for the GNOME top bar, written from scratch.
</p>

<p align="center">
  GNOME Shell 46 to 51 &nbsp;|&nbsp; Fedora · Ubuntu · Arch &nbsp;|&nbsp; signed packages &nbsp;|&nbsp; GPL-2.0-or-later
</p>

<p align="center">
  <a href="#install"><strong>Install</strong></a> ·
  <a href="#why-tray-icons">Why Tray Icons</a> ·
  <a href="docs/SETTINGS.md">Settings</a> ·
  <a href="docs/TROUBLESHOOTING.md">Help</a> ·
  <a href="https://djshiye.github.io/trayicons/">Website</a>
</p>

<p align="center">
  <img src="docs/screenshots/panel.png" alt="The tray in the top bar, with a chat app's menu open: a check mark, a radio choice, a submenu and a greyed-out item" width="560">
</p>

Apps like Steam, Discord, Slack, Dropbox, Nextcloud and many more put a small icon in the top bar. GNOME
doesn't show those icons by itself. Tray Icons does, and lets you decide which ones you see, in what order,
and which ones wait in a drawer until you need them.

It replaces the *AppIndicator and KStatusNotifierItem Support* extension with a fresh, lighter design and
many more settings.

## Why Tray Icons

<table>
  <tr><td><strong>Your icons, your way</strong></td><td>Show, hide or tuck each icon into a drawer behind a small arrow. Drag them into the order you like, right in the top bar; it is remembered across restarts. Other extensions' icons join in too, with the same spacing. The settings window lists every app that has used the tray, even when it isn't running.</td></tr>
  <tr><td><strong>Never loses an icon</strong></td><td>When an app restarts, its icon comes back in the same place. Icons stay put through screen lock, and apps that started before the tray are found too.</td></tr>
  <tr><td><strong>Real menus</strong></td><td>App menus open as native GNOME menus, with check marks, radio choices, submenus and icons. Left click opens the app, right click shows its menu, middle click and the mouse wheel work too.</td></tr>
  <tr><td><strong>Fits your desktop</strong></td><td>Works with <a href="https://github.com/djshiye/fedora-glass">Fedora Glass</a> and <a href="https://github.com/djshiye/spawn">Spawn</a>: tray icons get Glass's panel effects, and clicks pass between Spawn's menu and the tray. An optional glass pill suits translucent and blurred panels.</td></tr>
  <tr><td><strong>Looks the way you want</strong></td><td>Icon size, spacing, original colours, symbolic icons that follow the panel colour, or greyscale. Opacity, brightness and contrast sliders. Left, centre or right of the top bar.</td></tr>
  <tr><td><strong>Old apps too</strong></td><td>Legacy tray icons from older X11 programs, such as some Wine apps, show up next to the modern ones.</td></tr>
  <tr><td><strong>Safe by design</strong></td><td>Tray Icons never runs programs or commands. It only talks to apps over your session's message bus, checks everything they send, ignores oversized data and stores nothing outside your GNOME settings.</td></tr>
</table>

<p align="center">
  <img src="docs/screenshots/prefs.png" alt="The settings window: four apps, each with a Show, In drawer or Hide choice and buttons to move it left or right" width="49%">
  <img src="docs/screenshots/prefs-appearance.png" alt="Appearance settings: panel area, icon size, spacing, style, and opacity, brightness and contrast sliders" width="49%">
</p>

## Install

Tray Icons comes from its own signed repository. Pick your Linux, copy the block, and paste it into a
terminal. From then on, your normal system update brings new versions.

**Fedora**

```sh
k=$(mktemp) && curl -fsSLo "$k" https://djshiye.github.io/trayicons/RPM-GPG-KEY-trayicons &&
{ [ "$(gpg --show-keys --with-colons "$k" | awk -F: '$1 == "pub" { getline; print $10 }')" = D49A308168257FDBF9D5AE14BD1AC1C6F56A7252 ] || { echo "Stopped: not the Tray Icons key."; false; }; } &&
sudo install -Dm644 "$k" /etc/pki/rpm-gpg/RPM-GPG-KEY-trayicons && sudo rpm --import "$k" &&
printf '[trayicons-setup]\nname=Tray Icons\nbaseurl=https://djshiye.github.io/trayicons/rpms/\nincludepkgs=trayicons\ngpgcheck=1\nrepo_gpgcheck=1\ngpgkey=file:///etc/pki/rpm-gpg/RPM-GPG-KEY-trayicons\nmetadata_expire=1h\n' | sudo tee /etc/yum.repos.d/trayicons-setup.repo >/dev/null &&
sudo dnf install trayicons
sudo rm -f /etc/yum.repos.d/trayicons-setup.repo
```

**Ubuntu and Debian**

```sh
k=$(mktemp) && wget -qO "$k" https://djshiye.github.io/trayicons/RPM-GPG-KEY-trayicons &&
{ [ "$(gpg --show-keys --with-colons "$k" | awk -F: '$1 == "pub" { getline; print $10 }')" = D49A308168257FDBF9D5AE14BD1AC1C6F56A7252 ] || { echo "Stopped: not the Tray Icons key."; false; }; } &&
sudo install -Dm644 "$k" /usr/share/keyrings/trayicons.asc &&
printf 'Types: deb\nURIs: https://djshiye.github.io/trayicons/apt/\nSuites: ./\nSigned-By: /usr/share/keyrings/trayicons.asc\n' | sudo tee /etc/apt/sources.list.d/trayicons-setup.sources >/dev/null &&
sudo apt update && sudo apt install trayicons
sudo rm -f /etc/apt/sources.list.d/trayicons-setup.sources
```

**Arch Linux**

```sh
k=$(mktemp) && curl -fsSLo "$k" https://djshiye.github.io/trayicons/RPM-GPG-KEY-trayicons &&
{ [ "$(gpg --show-keys --with-colons "$k" | awk -F: '$1 == "pub" { getline; print $10 }')" = D49A308168257FDBF9D5AE14BD1AC1C6F56A7252 ] || { echo "Stopped: not the Tray Icons key."; false; }; } &&
sudo pacman-key --add "$k" &&
sudo pacman-key --lsign-key D49A308168257FDBF9D5AE14BD1AC1C6F56A7252 &&
{ grep -q '^\[trayicons\]' /etc/pacman.conf || printf '\n[trayicons]\nSigLevel = Required DatabaseRequired\nServer = https://djshiye.github.io/trayicons/arch\n' | sudo tee -a /etc/pacman.conf >/dev/null; } &&
sudo pacman -Syu trayicons
```

**Then, on every Linux:**

```sh
trayicons-enable
```

Log out and back in. Your tray icons are in the top bar. `trayicons-enable` also turns off the
AppIndicator extension if it was on, because only one tray can run at a time.

- **Settings:** open the **Extensions** app and click the gear next to Tray Icons, or run
  `gnome-extensions prefs trayicons@djshiye.github.io`.
- **Update:** your normal system update (`sudo dnf upgrade`, `sudo apt upgrade`, `sudo pacman -Syu`),
  then log out and back in.
- **Uninstall:** `trayicons-enable --remove` (it turns AppIndicator back on if it turned it off), then
  remove the `trayicons` package. Optional, to drop the signing key too (skip it if you also have
  Fedora Glass, which shares the key): on Fedora `sudo rpm -e $(rpm -q gpg-pubkey | grep f56a7252)`.
  On Arch, first remove the `[trayicons]` entry from `/etc/pacman.conf`, then the key; with the key
  gone and the entry still there, `sudo pacman -Syu` fails. The commands are in
  [docs/INSTALL.md](docs/INSTALL.md#uninstall).

The install blocks only trust the signing key with the fingerprint
`D49A 3081 6825 7FDB F9D5 AE14 BD1A C1C6 F56A 7252`. More detail, and how to install without a
repository, is in [docs/INSTALL.md](docs/INSTALL.md). How the packages are signed is in
[docs/SIGNING.md](docs/SIGNING.md).

## Using it

| Do this | And this happens |
| --- | --- |
| Left click an icon | The app opens or comes to the front (or its menu opens, if you prefer that) |
| Right click an icon | The app's menu opens |
| Middle click an icon | The app's secondary action (often "mute" or "pause") |
| Scroll over an icon | Passed on to the app (volume, for example) |
| Hover an icon | A tooltip with the app's name and status |
| Click the small arrow | Opens or closes the drawer with the icons you tucked away |

An icon glows softly when its app needs your attention (a new message, for example). Every setting is
explained in [docs/SETTINGS.md](docs/SETTINGS.md). If an icon doesn't show up, see
[docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

## For the curious

Tray Icons is a GNOME Shell extension in plain JavaScript (no build step). It runs its own
`org.kde.StatusNotifierWatcher`, the registry apps announce their icons to, reads each icon with the
StatusNotifierItem protocol, draws app menus from `com.canonical.dbusmenu`, and hosts XEmbed icons with
GNOME Shell's own tray manager. Code is in [`trayicons@djshiye.github.io/`](trayicons@djshiye.github.io).

## Credits and licence

Written from scratch by Dino Klisura. It follows the freedesktop StatusNotifierItem specification and
learns from the behaviour of the [AppIndicator extension](https://github.com/ubuntu/gnome-shell-extension-appindicator),
whose code it does not reuse. Licensed under the [GNU GPL, version 2 or later](LICENSE).
