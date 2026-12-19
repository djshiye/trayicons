%global uuid trayicons@djshiye.github.io
%global extdir %{_datadir}/gnome-shell/extensions/%{uuid}
# Oldest GNOME Shell the package is installable on. Keep in step with "shell-version" in metadata.json.
%global min_shell 46

# The one source of truth for the version is "version-name" in the extension's metadata.json. It is read
# here when the spec is parsed (rpmbuild and rpmspec run from the repository root, as the Release workflow
# does); `--define "tray_version X"` overrides it. %%check refuses a package whose metadata.json differs.
%{!?tray_version:%global tray_version %{lua:
local f = assert(io.open("trayicons@djshiye.github.io/metadata.json"), "run rpmbuild from the repository root")
local v = f:read("*a"):match('"version%-name"%s*:%s*"([0-9.]+)"')
f:close()
assert(v, "no version-name in metadata.json")
print(v)}}

Name:           trayicons
Version:        %{tray_version}
Release:        1%{?dist}
Summary:        A modern, fast tray for GNOME Shell (StatusNotifierItem and legacy icons)

License:        GPL-2.0-or-later
URL:            https://github.com/djshiye/trayicons
# git archive of the repository, with the prefix trayicons-<version>/
Source0:        %{name}-%{version}.tar.gz
BuildArch:      noarch

# glib-compile-schemas, for the schema check in %%check
BuildRequires:  glib2
BuildRequires:  gjs

Requires:       gnome-shell >= %{min_shell}
# glib2's file trigger compiles the schema installed below into gschemas.compiled
Requires:       glib2
# trayicons-enable is a gjs script
Requires:       gjs

%description
Tray Icons shows the status icons of your apps (StatusNotifierItem / AppIndicator) and legacy tray
icons in the GNOME top bar. Hide icons, put them in your own order or tuck them into an overflow drawer,
and keep them through screen lock and app restarts. It fits translucent and blurred panels, so it works
with Fedora Glass and Spawn. It never runs commands for an app and ignores oversized data.

Enable it with the trayicons-enable command (a freshly installed system extension is unknown to the
running shell, so `gnome-extensions enable` fails until the next login) and log out and back in.

The package also installs /etc/yum.repos.d/trayicons.repo and the key its packages are signed with, so
`dnf upgrade` brings new versions.

%prep
%autosetup -n %{name}-%{version}

%build
# Nothing to do: the extension is plain JavaScript.

%install
sh packaging/install-tree.sh "$PWD" %{buildroot}
# Where `dnf upgrade` finds new versions, and the public key its packages are signed with.
install -Dm644 packaging/trayicons.repo %{buildroot}%{_sysconfdir}/yum.repos.d/trayicons.repo
install -Dm644 packaging/RPM-GPG-KEY-trayicons %{buildroot}%{_sysconfdir}/pki/rpm-gpg/RPM-GPG-KEY-trayicons
install -d %{buildroot}%{_docdir}/%{name} %{buildroot}%{_licensedir}/%{name}
for f in README.md docs/INSTALL.md docs/SIGNING.md; do
    if [ -f "$f" ]; then install -pm644 "$f" %{buildroot}%{_docdir}/%{name}/; fi
done
if [ -f LICENSE ]; then install -pm644 LICENSE %{buildroot}%{_licensedir}/%{name}/; fi

%check
cd %{buildroot}%{extdir}
for f in extension.js prefs.js metadata.json stylesheet.css; do test -f "$f"; done
grep -q '"uuid": "%{uuid}"' metadata.json
grep -q '"version-name": "%{version}"' metadata.json
# the schema is installed system-wide, not inside the extension
test ! -e schemas
glib-compile-schemas --strict --dry-run %{buildroot}%{_datadir}/glib-2.0/schemas
test -x %{buildroot}%{_bindir}/trayicons-enable

%files
%{_bindir}/trayicons-enable
%{extdir}/
%{_datadir}/glib-2.0/schemas/org.gnome.shell.extensions.trayicons.gschema.xml
%config(noreplace) %{_sysconfdir}/yum.repos.d/trayicons.repo
%{_sysconfdir}/pki/rpm-gpg/RPM-GPG-KEY-trayicons
%{_docdir}/%{name}
%{_licensedir}/%{name}

%changelog
* Sat Dec 19 2026 Dino Klisura <115914552+djshiye@users.noreply.github.com> - 1.4.1-1
- Packages for Elite 0.2: each app installs from its own signed repository, and takes over its files from the old Elite package

* Fri Dec 11 2026 Dino Klisura <115914552+djshiye@users.noreply.github.com> - 1.4-1
- Logging out no longer fills the log with warnings about panel buttons GNOME Shell already removed

* Fri Dec 04 2026 Dino Klisura <115914552+djshiye@users.noreply.github.com> - 1.3-1
- Keyboard: Enter or Space opens the app, Menu or Shift+F10 opens its menu, tooltips show on focus
- Animated and busy icons keep updating; apps that hide and show their icon quickly keep it
- Faster and lighter: fewer D-Bus reads, smaller icon memory, menus update only what changed
- Settings update in place, arrows always move an icon, Reset really restores the start order
- Extension buttons go back exactly where they were when Tray Icons is turned off

* Thu Dec 03 2026 Dino Klisura <115914552+djshiye@users.noreply.github.com> - 1.2-1
- Other extensions' top-bar icons join the tray: same spacing, drag to rearrange
- Dragging works on side panels (Dash to Panel on the left or right)

* Wed Dec 02 2026 Dino Klisura <115914552+djshiye@users.noreply.github.com> - 1.1-1
- Drag tray icons in the top bar to rearrange them; the order is remembered

* Tue Dec 01 2026 Dino Klisura <115914552+djshiye@users.noreply.github.com> - 1.0-1
- First release
