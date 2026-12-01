# Install Tray Icons

Pick your Linux. Each one installs the same extension, and from then on your normal system update
brings new versions. Tray Icons needs **GNOME Shell 46 or newer**.

## Fedora

```sh
k=$(mktemp) && curl -fsSLo "$k" https://djshiye.github.io/trayicons/RPM-GPG-KEY-trayicons &&
{ [ "$(gpg --show-keys --with-colons "$k" | awk -F: '$1 == "pub" { getline; print $10 }')" = D49A308168257FDBF9D5AE14BD1AC1C6F56A7252 ] || { echo "Stopped: not the Tray Icons key."; false; }; } &&
sudo install -Dm644 "$k" /etc/pki/rpm-gpg/RPM-GPG-KEY-trayicons && sudo rpm --import "$k" &&
printf '[trayicons-setup]\nname=Tray Icons\nbaseurl=https://djshiye.github.io/trayicons/rpms/\nincludepkgs=trayicons\ngpgcheck=1\nrepo_gpgcheck=1\ngpgkey=file:///etc/pki/rpm-gpg/RPM-GPG-KEY-trayicons\nmetadata_expire=1h\n' | sudo tee /etc/yum.repos.d/trayicons-setup.repo >/dev/null &&
sudo dnf install trayicons
sudo rm -f /etc/yum.repos.d/trayicons-setup.repo
```

## Ubuntu and Debian

```sh
k=$(mktemp) && wget -qO "$k" https://djshiye.github.io/trayicons/RPM-GPG-KEY-trayicons &&
{ [ "$(gpg --show-keys --with-colons "$k" | awk -F: '$1 == "pub" { getline; print $10 }')" = D49A308168257FDBF9D5AE14BD1AC1C6F56A7252 ] || { echo "Stopped: not the Tray Icons key."; false; }; } &&
sudo install -Dm644 "$k" /usr/share/keyrings/trayicons.asc &&
printf 'Types: deb\nURIs: https://djshiye.github.io/trayicons/apt/\nSuites: ./\nSigned-By: /usr/share/keyrings/trayicons.asc\n' | sudo tee /etc/apt/sources.list.d/trayicons-setup.sources >/dev/null &&
sudo apt update && sudo apt install trayicons
sudo rm -f /etc/apt/sources.list.d/trayicons-setup.sources
```

## Arch Linux

```sh
k=$(mktemp) && curl -fsSLo "$k" https://djshiye.github.io/trayicons/RPM-GPG-KEY-trayicons &&
{ [ "$(gpg --show-keys --with-colons "$k" | awk -F: '$1 == "pub" { getline; print $10 }')" = D49A308168257FDBF9D5AE14BD1AC1C6F56A7252 ] || { echo "Stopped: not the Tray Icons key."; false; }; } &&
sudo pacman-key --add "$k" &&
sudo pacman-key --lsign-key D49A308168257FDBF9D5AE14BD1AC1C6F56A7252 &&
{ grep -q '^\[trayicons\]' /etc/pacman.conf || printf '\n[trayicons]\nSigLevel = Required DatabaseRequired\nServer = https://djshiye.github.io/trayicons/arch\n' | sudo tee -a /etc/pacman.conf >/dev/null; } &&
sudo pacman -Syu trayicons
```

## Then

1. Run `trayicons-enable` as yourself (not with `sudo`). A system extension that was just installed is
   unknown to the running GNOME Shell, so `gnome-extensions enable` would answer "does not exist" until
   the next login. `trayicons-enable` adds Tray Icons to your list of enabled extensions instead.
2. Log out and back in. The tray appears in the top bar.
3. Open the settings with `gnome-extensions prefs trayicons@djshiye.github.io` (or from the
   **Extensions** app) to hide, reorder or tuck icons into the drawer.

Only one tray can run at a time, so `trayicons-enable` also turns off the AppIndicator extension
(AppIndicator and KStatusNotifierItem Support, and Ubuntu's copy of it) if it is on. If you use a
different tray extension, turn it off in the **Extensions** app.

## Update

Updates come with the rest of your system:

| Linux  | Command                                        |
| ------ | ---------------------------------------------- |
| Fedora | `sudo dnf upgrade --refresh`                   |
| Ubuntu / Debian | `sudo apt update && sudo apt upgrade` |
| Arch   | `sudo pacman -Syu`                             |

Log out and back in once after an update, so GNOME Shell loads the new version (GNOME Shell can't
reload an extension's code while it runs).

They are served from GitHub Pages, and every package and repository index is signed with the
maintainer's own OpenPGP key ([how the signing works](SIGNING.md)). The blocks above trust only the key
with the fingerprint `D49A 3081 6825 7FDB F9D5 AE14 BD1A C1C6 F56A 7252`, so a swapped key file is
refused. If dnf asks you to accept the key, check that it shows that fingerprint (dnf writes it without
spaces: `D49A308168257FDBF9D5AE14BD1AC1C6F56A7252`) and answer `y`.

## Uninstall

Take Tray Icons off your enabled list first (the command goes away with the package), then remove it:

```sh
trayicons-enable --remove
```

| Linux  | Command                          |
| ------ | -------------------------------- |
| Fedora | `sudo dnf remove trayicons`      |
| Ubuntu / Debian | `sudo apt remove trayicons` |
| Arch   | `sudo pacman -R trayicons`       |

Removing the package also removes its update source: `/etc/yum.repos.d/trayicons.repo` on Fedora, the
`trayicons.sources` file in `/etc/apt/sources.list.d` on Ubuntu and Debian. On Arch, delete the
`[trayicons]` block from `/etc/pacman.conf` yourself if you do not want it any more. Your settings
(`dconf`, `/org/gnome/shell/extensions/trayicons/`) are kept, so installing again picks them up; to
clear them, run `dconf reset -f /org/gnome/shell/extensions/trayicons/`.

## Install by hand (without a repository)

Every release has the packages on the [releases page](https://github.com/djshiye/trayicons/releases)
(`trayicons.noarch.rpm`, `trayicons.deb`, `trayicons.pkg.tar.xz`) with a `SHA256SUMS` file. Use the
commands above if you want updates.
