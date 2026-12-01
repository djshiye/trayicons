#!/bin/bash
# Installs, upgrades and removes the built Fedora package the way dnf does, on a Fedora
# system (the Release workflow runs it in a Fedora container):
#
#   packaging/rpm-install-test.sh OUT_DIR VERSION REPOSITORY      (GH_TOKEN set, gh installed)
#
# 1. the new package on a clean system, a check of what it installed, then remove;
# 2. the previous release's package, then the upgrade to the new one.
# The older package comes from the release's own assets, checked against that release's
# SHA256SUMS. The upgrade step is skipped, and says so, when there is no earlier release
# (the first one); a package that can't be fetched or doesn't match fails.
set -euo pipefail
out="$(realpath "$1")" ver="$2" repo="$3"
case "$ver" in *[!0-9.]*|'') echo "bad version: $ver" >&2; exit 1 ;; esac
new="$(ls "$out"/trayicons-"$ver"-*.noarch.rpm)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
uuid=trayicons@djshiye.github.io
say() { printf '\n== %s\n' "$*"; }

# The package's own repository file is switched off: these checks are about the files in
# $out and the old release, not about what the website serves. dnf refuses an option for a
# repository it doesn't know, and on a clean PC there is none until the package brings its file.
repo_off() { if grep -qs '^\[trayicons\]' /etc/yum.repos.d/*.repo; then echo --setopt=trayicons.enabled=0; fi; }
dnf_install() { dnf install -y -q --setopt=install_weak_deps=False $(repo_off) "$@" >/dev/null; }
dnf_remove() { dnf remove -y -q $(repo_off) "$@" >/dev/null; }

installed_ok() {
    local f
    for f in /usr/share/gnome-shell/extensions/$uuid/{extension.js,prefs.js,metadata.json,stylesheet.css} \
             /usr/share/glib-2.0/schemas/org.gnome.shell.extensions.trayicons.gschema.xml \
             /usr/bin/trayicons-enable /etc/yum.repos.d/trayicons.repo /etc/pki/rpm-gpg/RPM-GPG-KEY-trayicons; do
        [ -e "$f" ] || { echo "missing: $f" >&2; return 1; }
    done
    [ ! -e /usr/share/gnome-shell/extensions/$uuid/schemas ] || { echo "schemas/ must not be in the extension" >&2; return 1; }
    grep -q "\"version-name\": \"$ver\"" /usr/share/gnome-shell/extensions/$uuid/metadata.json
    # glib's file trigger compiled the schema into the system cache: it must be readable from there.
    gjs -c "
      const Gio = imports.gi.Gio;
      const src = Gio.SettingsSchemaSource.get_default();
      if (!src.lookup('org.gnome.shell.extensions.trayicons', true)) imports.system.exit(1);"
    # The helper must at least parse and refuse a bad option (no session bus in a container).
    ! trayicons-enable --bogus 2>/dev/null
}

gone() {
    [ ! -e /usr/share/gnome-shell/extensions/$uuid ] && [ ! -e /usr/bin/trayicons-enable ] &&
    [ ! -e /etc/yum.repos.d/trayicons.repo ] && [ ! -e /etc/pki/rpm-gpg/RPM-GPG-KEY-trayicons ]
}

say "clean install of $new"
dnf_install "$new"
installed_ok
say "remove"
dnf_remove trayicons
gone

say "upgrade from the previous release"
prev="$(gh api "repos/$repo/releases" --jq '[.[] | select(.draft == false) | .tag_name] | map(select(test("^v[0-9]"))) | .[]' 2>/dev/null | sort -rV | grep -vx "v$ver" | head -1 || true)"
if [ -z "$prev" ]; then
    echo "no earlier release: upgrade step skipped"
else
    d="$work/$prev"; mkdir -p "$d"
    for n in SHA256SUMS trayicons.noarch.rpm; do
        id="$(gh api "repos/$repo/releases/tags/$prev" --jq ".assets[] | select(.name == \"$n\") | .id")"
        [ -n "$id" ] || { echo "$prev has no $n" >&2; exit 1; }
        gh api -H 'Accept: application/octet-stream' "repos/$repo/releases/assets/$id" > "$d/$n"
    done
    (cd "$d" && grep ' trayicons.noarch.rpm$' SHA256SUMS | sha256sum --quiet -c -) || { echo "$prev package does not match its SHA256SUMS" >&2; exit 1; }
    # No signature check here: the package is unsigned until Dino's PC signs it, and this test
    # is about the files. The repository workflow checks every signature before it publishes.
    dnf_install "$d/trayicons.noarch.rpm"
    dnf_install "$new"
    installed_ok
    [ "$(rpm -q --qf '%{version}' trayicons)" = "$ver" ]
    dnf_remove trayicons
    gone
fi
say "ok"
