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

If `trayicons-enable` turned your AppIndicator extension off, `--remove` turns it back on.

| Linux  | Command                          |
| ------ | -------------------------------- |
| Fedora | `sudo dnf remove trayicons`      |
| Ubuntu / Debian | `sudo apt remove trayicons` |
| Arch   | `sudo pacman -R trayicons`       |

Removing the package also removes its update source: `/etc/yum.repos.d/trayicons.repo` on Fedora, the
`trayicons.sources` file in `/etc/apt/sources.list.d` on Ubuntu and Debian. Your settings
(`dconf`, `/org/gnome/shell/extensions/trayicons/`) are kept, so installing again picks them up; to
clear them, run `dconf reset -f /org/gnome/shell/extensions/trayicons/`.

On Arch, the `[trayicons]` entry the install added to `/etc/pacman.conf` stays. This removes it:

```sh
sudo sed -i '/^\[trayicons\]$/{N;N;/\nServer = https:\/\/djshiye\.github\.io\/trayicons\/arch$/d}' /etc/pacman.conf
```

It only removes the entry exactly as the install wrote it. If you changed the entry, it is left
alone: open `/etc/pacman.conf` as root and delete the `[trayicons]` lines yourself.

Optional: remove the signing key too. Skip this if you also have Fedora Glass, because it shares the key.

Fedora:

```sh
sudo rpm -e $(rpm -q gpg-pubkey | grep f56a7252)
```

Arch: remove the `[trayicons]` entry first (see above). If the key is gone while the entry is still
there, every `sudo pacman -Syu` fails. This command stops if the entry is still there:

```sh
{ ! grep -q '^\[trayicons\]' /etc/pacman.conf || { echo "Stopped: remove the [trayicons] entry from /etc/pacman.conf first."; false; }; } &&
sudo pacman-key --delete D49A308168257FDBF9D5AE14BD1AC1C6F56A7252
```

On Ubuntu and Debian the key file goes away with the package.

## Install by hand (without a repository)

The files on the [releases page](https://github.com/djshiye/trayicons/releases) are the plain CI
builds. They are **not signed**, so do not install them. The signed packages are on the website, and
each block below checks the signature before it installs. On Fedora, Ubuntu and Debian the package
then adds the update source, so updates keep coming. On Arch it does not: to get updates, use the
[Arch Linux](#arch-linux) block at the top instead. The commands install the newest version
(`version.txt`).

**Fedora**

```sh
cd "$(mktemp -d)" && k=$PWD/key && curl -fsSLo "$k" https://djshiye.github.io/trayicons/RPM-GPG-KEY-trayicons &&
{ [ "$(gpg --show-keys --with-colons "$k" | awk -F: '$1 == "pub" { getline; print $10 }')" = D49A308168257FDBF9D5AE14BD1AC1C6F56A7252 ] || { echo "Stopped: not the Tray Icons key."; false; }; } &&
v=$(curl -fsSL https://djshiye.github.io/trayicons/version.txt) && printf '%s' "$v" | grep -Eqx '[0-9A-Za-z.~^_+-]+' &&
curl -fsSLO "https://djshiye.github.io/trayicons/rpms/trayicons-$v.noarch.rpm" &&
sudo rpm --import "$k" && rpm --define '_pkgverify_level all' -K "trayicons-$v.noarch.rpm" && sudo dnf install "./trayicons-$v.noarch.rpm"
```

**Ubuntu and Debian**. The `.deb` has no signature of its own. Its checksum is in `Packages`, whose
checksum is in `InRelease`, and `InRelease` is signed. The block reads that checksum only from the
signed part of `InRelease` (what `gpgv --output` writes to `Release`), never from the whole file.

```sh
cd "$(mktemp -d)" && k=$PWD/key && wget -qO "$k" https://djshiye.github.io/trayicons/RPM-GPG-KEY-trayicons &&
{ [ "$(gpg --show-keys --with-colons "$k" | awk -F: '$1 == "pub" { getline; print $10 }')" = D49A308168257FDBF9D5AE14BD1AC1C6F56A7252 ] || { echo "Stopped: not the Tray Icons key."; false; }; } &&
gpg --dearmor < "$k" > key.gpg && u=https://djshiye.github.io/trayicons &&
v=$(wget -qO- $u/version.txt) && printf '%s' "$v" | grep -Eqx '[0-9A-Za-z.~^_+-]+' && d=trayicons_${v%%-*}-1_all.deb &&
wget -q $u/apt/InRelease $u/apt/Packages "$u/apt/$d" &&
gpgv --keyring ./key.gpg --output Release InRelease &&
awk '/^[^ ]/{s=($1 == "SHA256:")} s && NF == 3 && $3 == "Packages" {print $1}' Release | grep -qx "$(sha256sum < Packages | cut -d' ' -f1)" &&
[ "$(awk -v f="./$d" '/^Filename: /{fn=$2} /^SHA256: /{h=$2} /^$/{if(fn==f)print h; fn=h=""} END{if(fn==f)print h}' Packages)" = "$(sha256sum < "$d" | cut -d' ' -f1)" ] &&
sudo apt install "./$d"
```

**Arch Linux**

```sh
cd "$(mktemp -d)" && k=$PWD/key && curl -fsSLo "$k" https://djshiye.github.io/trayicons/RPM-GPG-KEY-trayicons &&
{ [ "$(gpg --show-keys --with-colons "$k" | awk -F: '$1 == "pub" { getline; print $10 }')" = D49A308168257FDBF9D5AE14BD1AC1C6F56A7252 ] || { echo "Stopped: not the Tray Icons key."; false; }; } &&
gpg --dearmor < "$k" > key.gpg && u=https://djshiye.github.io/trayicons &&
v=$(curl -fsSL $u/version.txt) && printf '%s' "$v" | grep -Eqx '[0-9A-Za-z.~^_+-]+' && p=trayicons-${v%%-*}-1-any.pkg.tar.xz &&
curl -fsSLO "$u/arch/$p" && curl -fsSLo check.sig "$u/arch/$p.sig" &&
gpgv --keyring ./key.gpg check.sig "$p" && sudo pacman -U "./$p"
```

Each block stops at the first failed step. A missing or unreadable version file, a wrong key, a bad
signature or a wrong checksum all end it before anything is installed. The newest version is
the only one guaranteed to be on the site; older ones are kept for a while.

Then run `trayicons-enable` and log out and back in, as above.
