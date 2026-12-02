#!/bin/bash
# Installs, upgrades and removes the built Fedora package the way dnf does, on a Fedora
# system (the Release workflow runs it in a Fedora container):
#
#   packaging/rpm-install-test.sh OUT_DIR VERSION REPOSITORY      (GH_TOKEN set, gh installed)
#
# 1. the new package on a clean system, a check of what it installed, then remove;
# 2. the previous release's package, then the upgrade to the new one.
# The older package is taken from the signed dnf-repo.tar.gz of the latest earlier release
# (published, not a prerelease, version below this one) and installed only after rpmkeys
# verifies its signature against packaging/RPM-GPG-KEY-trayicons in a private rpm root. The
# upgrade step is skipped, and says so, when there is no earlier signed release (the first
# one); a bundle that can't be fetched or a signature that doesn't verify fails.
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
# The old package is only trusted after its signature is checked. It comes from the signed
# dnf-repo.tar.gz of an earlier published release (never from the loose release assets, which
# anyone with write access can swap), and is checked against the key in this checkout, in a
# private rpm root that trusts nothing else.
older() { [ "$1" != "$ver" ] && [ "$(printf '%s\n%s\n' "$1" "$ver" | sort -V | head -1)" = "$1" ]; }
tags="$(gh api "repos/$repo/releases?per_page=100" --jq '.[] | select(.draft == false and .prerelease == false) | .tag_name')"
bundle=""
for t in $(printf '%s\n' "$tags" | grep -E '^v[0-9]+(\.[0-9]+)*$' | sort -rV); do
    older "${t#v}" || continue
    if gh api "repos/$repo/releases/tags/$t" --jq '.assets[].name' | grep -qx dnf-repo.tar.gz; then
        prev="$t"; mkdir "$work/prev"
        gh release download "$prev" --repo "$repo" -p dnf-repo.tar.gz -D "$work/prev"
        bundle="$work/prev/dnf-repo.tar.gz"
        break
    fi
done
if [ -z "$bundle" ]; then
    echo "no earlier signed release: upgrade step skipped (this is the first release)"
else
    names="$(tar -tzf "$bundle")"
    # Only plain files and folders under rpms/, apt/ and arch/, with plain names (as repo.yml checks).
    ! printf '%s\n' "$names" | grep -Evx 'rpms/?|rpms/repodata/?|rpms/[A-Za-z0-9._+~^-]+\.rpm|rpms/repodata/[A-Za-z0-9._-]+|apt/?|apt/[A-Za-z0-9._+~-]+|arch/?|arch/[A-Za-z0-9._+~-]+' >/dev/null \
        || { echo "$prev's signed repository has unexpected files in it" >&2; exit 1; }
    mkdir "$work/x" "$work/rpmroot"
    tar -xzf "$bundle" -C "$work/x" --no-same-owner --no-same-permissions rpms
    old="$(ls "$work"/x/rpms/trayicons-"${prev#v}"-*.noarch.rpm 2>/dev/null | head -1 || true)"
    [ -n "$old" ] || { echo "$prev's signed repository has no trayicons ${prev#v} package" >&2; exit 1; }
    key="$(dirname "$(realpath "$0")")/RPM-GPG-KEY-trayicons"
    rpmkeys --root "$work/rpmroot" --import "$key"
    rpmkeys --root "$work/rpmroot" --define '_pkgverify_level all' --checksig "$old" \
        || { echo "$prev package is not signed by the Tray Icons key: stopping" >&2; exit 1; }
    [ "$(rpm -qp --nosignature --qf '%{name} %{version}' "$old")" = "trayicons ${prev#v}" ] \
        || { echo "$prev package is not trayicons ${prev#v}" >&2; exit 1; }
    cp "$old" "$work/old.noarch.rpm"
    dnf_install "$work/old.noarch.rpm"
    dnf_install "$new"
    installed_ok
    [ "$(rpm -q --qf '%{version}' trayicons)" = "$ver" ]
    dnf_remove trayicons
    gone
fi
say "ok"
