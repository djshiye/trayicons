#!/bin/sh
# Puts Tray Icons' files into a package tree, for the Ubuntu (.deb) and Arch (.pkg.tar.xz)
# packages. The Fedora RPM (trayicons.spec) lays out the same files.
#
#   packaging/install-tree.sh SOURCE_DIR DEST_DIR
#
# Paths are the same on all three: the extension in /usr/share/gnome-shell/extensions, its
# settings schema in /usr/share/glib-2.0/schemas (glib compiles it when a package is installed:
# an rpm file trigger, a dpkg trigger, a pacman hook) and the trayicons-enable helper in /usr/bin.
set -eu
src="$1"
dest="$2"
uuid=trayicons@djshiye.github.io
ext="$dest/usr/share/gnome-shell/extensions/$uuid"

install -d "$ext"
cp -r "$src/$uuid/." "$ext/"
# The schema lives in the system schema folder, compiled there by glib. The extension finds it
# there when it has no schemas/ folder of its own (getSettings() falls back to the default
# source), and a leftover gschemas.compiled in the extension would be a second copy to go stale.
schema="$(ls "$ext"/schemas/*.gschema.xml)"
[ "$(echo "$schema" | wc -l)" -eq 1 ] || { echo "expected one schema in $uuid/schemas" >&2; exit 1; }
install -Dm644 "$schema" "$dest/usr/share/glib-2.0/schemas/$(basename "$schema")"
rm -r "$ext/schemas"
find "$ext" -type d -exec chmod 755 {} +
find "$ext" -type f -exec chmod 644 {} +

install -Dm755 "$src/packaging/trayicons-enable" "$dest/usr/bin/trayicons-enable"
