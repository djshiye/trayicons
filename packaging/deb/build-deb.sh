#!/bin/sh
# Builds the Ubuntu/Debian package: packaging/deb/build-deb.sh VERSION OUT_DIR
# Needs dpkg-deb and python3 only. Run from the source folder.
set -eu
ver="$1"
out="$2"
case "$ver" in *[!0-9.]*|'') echo "bad version: $ver" >&2; exit 1 ;; esac
src="$(pwd)"
root="$(mktemp -d)"
chmod 755 "$root"
trap 'rm -rf "$root"' EXIT
sh packaging/install-tree.sh "$src" "$root"
# Docs and the licence live in /usr/share/doc on Debian.
install -d "$root/usr/share/doc/trayicons"
for f in README.md docs/INSTALL.md docs/SIGNING.md; do
    if [ -f "$f" ]; then install -m644 "$f" "$root/usr/share/doc/trayicons/"; fi
done
if [ -f LICENSE ]; then install -m644 LICENSE "$root/usr/share/doc/trayicons/LICENSE"; fi
echo "Tray Icons is licensed GPL-2.0-or-later; see /usr/share/common-licenses/GPL-2 on Debian and Ubuntu." > "$root/usr/share/doc/trayicons/copyright"
# The repository it updates from, its key and the pin that lets only trayicons through.
# The source and the pin are not conffiles: postinst puts them in /etc/apt from here and
# postrm takes them out again, so `apt remove` never leaves a source whose key is gone.
install -Dm644 packaging/deb/trayicons.sources "$root/usr/share/trayicons/apt/trayicons.sources"
install -Dm644 packaging/deb/trayicons.pref "$root/usr/share/trayicons/apt/trayicons.pref"
install -Dm644 packaging/RPM-GPG-KEY-trayicons "$root/usr/share/keyrings/trayicons.asc"

install -d "$root/DEBIAN"
size="$(du -sk --exclude=DEBIAN "$root" | cut -f1)"
sed -e "s/@VERSION@/$ver-1/" -e "s/@SIZE@/$size/" packaging/deb/control.in > "$root/DEBIAN/control"
install -m755 packaging/deb/postinst "$root/DEBIAN/"
# postrm knows our source and pin by their entries (comments aside), as postinst does.
entries_sum() { sed -e 's/[[:space:]]*$//' -e '/^#/d' -e '/^$/d' "$1" | sha256sum | cut -d' ' -f1; }
sed -e "s/@SOURCES_SUM@/$(entries_sum packaging/deb/trayicons.sources)/" \
    -e "s/@PREF_SUM@/$(entries_sum packaging/deb/trayicons.pref)/" packaging/deb/postrm > "$root/DEBIAN/postrm"
chmod 755 "$root/DEBIAN/postrm"
(cd "$root" && find . -path ./DEBIAN -prune -o -type f -printf '%P\n' | LC_ALL=C sort | xargs -d '\n' md5sum) > "$root/DEBIAN/md5sums"
mkdir -p "$out"
# xz for both members, so the signing script can read the control file with Python alone.
SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git log -1 --format=%ct 2>/dev/null || date +%s)}" \
    dpkg-deb --root-owner-group -Zxz --build "$root" "$out/trayicons_${ver}-1_all.deb" >/dev/null
echo "$out/trayicons_${ver}-1_all.deb"
