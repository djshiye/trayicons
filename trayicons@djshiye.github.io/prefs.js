// Tray Icons - preferences window.
import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gdk from 'gi://Gdk';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const FALLBACK_ICON = 'application-x-executable-symbolic';
const MAX_KNOWN = 200;

const CSS = `
.trayicons-status { font-size: 0.9em; opacity: 0.7; }
.trayicons-about-name { font-size: 1.6em; font-weight: 800; }
`;

// Only plain theme icon names are allowed (no paths, no markup).
function safeIconName(name) {
    return typeof name === 'string' && /^[A-Za-z0-9_.+-]+$/.test(name)
        ? name : FALLBACK_ICON;
}

// Parse the known-icons strings defensively; bad entries are skipped.
function parseKnownIcons(strings) {
    const seen = new Set();
    const result = [];
    for (const text of strings) {
        if (result.length >= MAX_KNOWN)
            break;
        let obj;
        try {
            obj = JSON.parse(text);
        } catch (_e) {
            continue;
        }
        if (!obj || typeof obj !== 'object' || Array.isArray(obj))
            continue;
        if (typeof obj.key !== 'string' || obj.key === '' || seen.has(obj.key))
            continue;
        seen.add(obj.key);
        result.push({
            key: obj.key,
            title: typeof obj.title === 'string' && obj.title !== '' ? obj.title : obj.key,
            iconName: safeIconName(obj.iconName),
            active: obj.active === true,
        });
    }
    return result;
}

// Order by icon-order first, then as the extension listed them.
function sortEntries(entries, order) {
    const byKey = new Map(entries.map(e => [e.key, e]));
    const sorted = [];
    for (const key of order) {
        const e = byKey.get(key);
        if (e) {
            sorted.push(e);
            byKey.delete(key);
        }
    }
    // The extension lists running apps in their top-bar order: keep it.
    return sorted.concat([...byKey.values()]);
}

// Every settings handler made here, so they can all be disconnected when
// the window closes (the settings object outlives the window).
const _handlers = [];
function connectSetting(settings, signal, fn) {
    _handlers.push([settings, settings.connect(signal, fn)]);
}

function disconnectSettings() {
    for (const [settings, id] of _handlers.splice(0))
        settings.disconnect(id);
}

// Link a ComboRow to a string-choice key. choices = [[value, label], ...]
function bindChoice(settings, row, key, choices) {
    const values = choices.map(c => c[0]);
    row.model = Gtk.StringList.new(choices.map(c => c[1]));

    const sync = () => {
        const idx = values.indexOf(settings.get_string(key));
        if (idx >= 0 && row.selected !== idx)
            row.selected = idx;
    };
    sync();

    row.connect('notify::selected', () => {
        const value = values[row.selected];
        if (value !== undefined && settings.get_string(key) !== value)
            settings.set_string(key, value);
    });
    connectSetting(settings, `changed::${key}`, sync);
}

function addComboRow(settings, group, title, key, choices, subtitle = '') {
    const row = new Adw.ComboRow({title, subtitle});
    bindChoice(settings, row, key, choices);
    group.add(row);
    return row;
}

function addSwitchRow(settings, group, title, key, subtitle = '') {
    const row = new Adw.SwitchRow({title, subtitle});
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    group.add(row);
    return row;
}

function addSpinRow(settings, group, title, key, lower, upper, subtitle = '') {
    const row = new Adw.SpinRow({
        title,
        subtitle,
        adjustment: new Gtk.Adjustment({
            lower, upper, step_increment: 1, page_increment: 4,
        }),
    });
    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    group.add(row);
    return row;
}

// A row with a slider (whole percent values) tied to an int key.
function addScaleRow(settings, group, title, key, min, max) {
    const row = new Adw.ActionRow({title});
    const scale = Gtk.Scale.new_with_range(Gtk.Orientation.HORIZONTAL, min, max, 1);
    scale.set({
        hexpand: true,
        width_request: 220,
        valign: Gtk.Align.CENTER,
        draw_value: false,
    });
    if (min < 0)
        scale.add_mark(0, Gtk.PositionType.BOTTOM, null);
    scale.update_property([Gtk.AccessibleProperty.LABEL], [title]);

    // Fixed-width value label, so every slider in the group lines up.
    const value = new Gtk.Label({
        width_chars: 5,
        xalign: 1,
        valign: Gtk.Align.CENTER,
        css_classes: ['numeric', 'dim-label'],
    });
    const showValue = () => {
        value.label = `${Math.round(scale.get_value())}%`;
    };
    scale.connect('value-changed', showValue);

    let updating = false;
    const sync = () => {
        const v = settings.get_int(key);
        if (Math.round(scale.get_value()) !== v) {
            updating = true;
            scale.set_value(v);
            updating = false;
        }
    };
    sync();

    scale.connect('value-changed', () => {
        if (updating)
            return;
        const v = Math.round(scale.get_value());
        if (settings.get_int(key) !== v)
            settings.set_int(key, v);
    });
    connectSetting(settings, `changed::${key}`, sync);

    showValue();
    row.add_suffix(scale);
    row.add_suffix(value);
    group.add(row);
    return row;
}

// Add a string to a list only once; remove it from another.
function withKey(list, key) {
    return list.includes(key) ? list.slice() : [...list, key];
}
function withoutKey(list, key) {
    return list.filter(k => k !== key);
}

function buildIconsPage(settings) {
    const page = new Adw.PreferencesPage({
        title: _('Icons'),
        icon_name: 'view-grid-symbolic',
    });

    const appsGroup = new Adw.PreferencesGroup({
        title: _('Tray apps'),
        description: _('Drag icons in the top bar to rearrange them. Icons in the drawer are tucked behind an arrow button.'),
    });
    page.add(appsGroup);

    const toolsGroup = new Adw.PreferencesGroup({title: _('Tidy up')});
    page.add(toolsGroup);

    // Reset row
    const resetButton = new Gtk.Button({
        label: _('Reset'),
        valign: Gtk.Align.CENTER,
    });
    resetButton.add_css_class('destructive-action');
    const resetRow = new Adw.ActionRow({
        title: _('Reset order and visibility'),
        subtitle: _('Shows every icon again, in the order the apps started.'),
        activatable_widget: resetButton,
    });
    resetRow.add_suffix(resetButton);
    toolsGroup.add(resetRow);
    resetButton.connect('clicked', () => {
        // The extension re-sorts its list of known icons when icon-order is
        // cleared, so that the default order is the order apps started in.
        settings.reset('icon-order');
        settings.reset('hidden-icons');
        settings.reset('collapsed-icons');
    });

    // Forget row
    const forgetButton = new Gtk.Button({
        label: _('Forget'),
        valign: Gtk.Align.CENTER,
    });
    const forgetRow = new Adw.ActionRow({
        title: _('Forget apps that are not running'),
        subtitle: _('Removes them from this list. They come back when they start again.'),
        activatable_widget: forgetButton,
    });
    forgetRow.add_suffix(forgetButton);
    toolsGroup.add(forgetRow);
    forgetButton.connect('clicked', () => {
        // The only writes prefs makes to known-icons.
        const keep = settings.get_strv('known-icons').filter(text => {
            const parsed = parseKnownIcons([text]);
            return parsed.length === 0 || parsed[0].active;
        });
        settings.set_strv('known-icons', keep);
        // Forgotten apps leave no hidden or drawer marks behind.
        const known = new Set(parseKnownIcons(keep).map(e => e.key));
        for (const name of ['hidden-icons', 'collapsed-icons']) {
            const list = settings.get_strv(name);
            const kept = list.filter(k => known.has(k));
            if (kept.length !== list.length)
                settings.set_strv(name, kept);
        }
    });

    // One row per known app, kept between updates so that a change only
    // touches the rows it concerns (focus and open menus survive).
    const rows = new Map(); // key -> {row, image, choice, up, down, iconName}
    let shownKeys = [];      // the keys of `rows` in the order they are in the group
    let emptyPage = null;
    let updateId = 0;
    let syncing = false;     // true while we set widgets from the settings

    const sameList = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

    // Which part of the top bar an icon is in: moving only makes sense
    // among the icons of the same part.
    const groupOf = (key, hidden, collapsed) =>
        hidden.has(key) ? 'hidden' : collapsed.has(key) ? 'drawer' : 'bar';

    // Where the choice dropdown for an icon should point: 0 show, 1 drawer, 2 hide.
    const choiceOf = (key, hidden, collapsed) =>
        hidden.has(key) ? 2 : collapsed.has(key) ? 1 : 0;

    const makeRow = key => {
        const row = new Adw.ActionRow({use_markup: false});
        const image = new Gtk.Image({icon_name: FALLBACK_ICON, pixel_size: 24});
        row.add_prefix(image);

        const choice = Gtk.DropDown.new_from_strings([
            _('Show'), _('In drawer'), _('Hide'),
        ]);
        choice.valign = Gtk.Align.CENTER;
        choice.width_request = 136; // Same width for every row.
        choice.tooltip_text = _('Where this icon appears');
        row.add_suffix(choice);
        // Clicking anywhere on the row opens the dropdown.
        row.activatable_widget = choice;

        choice.connect('notify::selected', () => {
            if (syncing)
                return;
            const h = withoutKey(settings.get_strv('hidden-icons'), key);
            const c = withoutKey(settings.get_strv('collapsed-icons'), key);
            const next = {
                'hidden-icons': choice.selected === 2 ? withKey(h, key) : h,
                'collapsed-icons': choice.selected === 1 ? withKey(c, key) : c,
            };
            // Only write what changed: each write wakes the tray up.
            for (const [name, list] of Object.entries(next)) {
                if (!sameList(settings.get_strv(name), list))
                    settings.set_strv(name, list);
            }
        });

        const makeMover = (iconName, tooltip, delta) => {
            const b = new Gtk.Button({
                icon_name: iconName,
                tooltip_text: tooltip,
                valign: Gtk.Align.CENTER,
            });
            b.add_css_class('flat');
            b.update_property([Gtk.AccessibleProperty.LABEL], [tooltip]);
            b.connect('clicked', () => moveKey(key, delta));
            return b;
        };
        const up = makeMover('go-up-symbolic', _('Move earlier'), -1);
        const down = makeMover('go-down-symbolic', _('Move later'), 1);
        row.add_suffix(up);
        row.add_suffix(down);
        return {row, image, choice, up, down, iconName: null};
    };

    // Swaps an icon with its nearest neighbour in the same part of the top
    // bar, so that every click shows in the bar.
    const moveKey = (key, delta) => {
        const order = currentEntries().map(e => e.key);
        const hidden = new Set(settings.get_strv('hidden-icons'));
        const collapsed = new Set(settings.get_strv('collapsed-icons'));
        const from = order.indexOf(key);
        if (from < 0)
            return;
        const group = groupOf(key, hidden, collapsed);
        let to = from + delta;
        while (to >= 0 && to < order.length &&
               groupOf(order[to], hidden, collapsed) !== group)
            to += delta;
        if (to < 0 || to >= order.length)
            return;
        [order[from], order[to]] = [order[to], order[from]];
        settings.set_strv('icon-order', order);
    };

    const currentEntries = () => sortEntries(
        parseKnownIcons(settings.get_strv('known-icons')),
        settings.get_strv('icon-order'));

    // Brings the list in line with the settings, changing only what differs.
    const update = () => {
        updateId = 0;

        const hiddenList = settings.get_strv('hidden-icons');
        const hidden = new Set(hiddenList);
        const collapsed = new Set(settings.get_strv('collapsed-icons'));
        const entries = currentEntries();
        const keys = entries.map(e => e.key);

        resetRow.sensitive = settings.get_strv('icon-order').length > 0 ||
            hidden.size > 0 || collapsed.size > 0;
        forgetRow.sensitive = entries.some(e => !e.active);

        // A friendly note instead of an empty list.
        if (entries.length === 0) {
            if (!emptyPage) {
                emptyPage = new Adw.StatusPage({
                    icon_name: 'view-grid-symbolic',
                    title: _('No tray icons yet'),
                    description: _('Apps that put an icon in the top bar show up here.'),
                });
                emptyPage.add_css_class('compact');
                appsGroup.add(emptyPage);
            }
        } else if (emptyPage) {
            appsGroup.remove(emptyPage);
            emptyPage = null;
        }

        const focus = appsGroup.get_root()?.get_focus?.() ?? null;
        syncing = true;
        try {
            // Rows of apps that are gone.
            for (const [key, r] of [...rows]) {
                if (!keys.includes(key)) {
                    appsGroup.remove(r.row);
                    rows.delete(key);
                    shownKeys = shownKeys.filter(k => k !== key);
                }
            }

            const display = Gdk.Display.get_default();
            const iconTheme = display ? Gtk.IconTheme.get_for_display(display) : null;
            const fresh = [];
            for (const entry of entries) {
                let r = rows.get(entry.key);
                if (!r) {
                    r = makeRow(entry.key);
                    rows.set(entry.key, r);
                    fresh.push(entry.key);
                }
                if (r.row.title !== entry.title)
                    r.row.title = entry.title;
                // Buttons of other extensions are not apps that run or not.
                const subtitle = entry.key.startsWith('ext:') ? _('Extension button')
                    : entry.active ? _('Running') : _('Not running');
                if (r.row.subtitle !== subtitle)
                    r.row.subtitle = subtitle;
                r.choice.update_property([Gtk.AccessibleProperty.LABEL],
                    [_('Visibility of %s').replace('%s', entry.title)]);

                // Icons that only the app ships (in its own folder) are not in
                // the icon theme; show a plain app icon instead of a broken one.
                // GTK also tries the "-symbolic" variant of a name, so do we.
                if (r.iconName !== entry.iconName) {
                    r.iconName = entry.iconName;
                    const known = iconTheme?.has_icon(entry.iconName) ||
                        iconTheme?.has_icon(`${entry.iconName}-symbolic`);
                    r.image.icon_name = known ? entry.iconName : FALLBACK_ICON;
                }

                const want = choiceOf(entry.key, hidden, collapsed);
                if (r.choice.selected !== want)
                    r.choice.selected = want;
            }

            // The group has no way to move a row: only when the order really
            // changed (or rows were added in the middle), put them back in order.
            const wanted = keys.slice();
            const present = shownKeys.filter(k => rows.has(k));
            if (fresh.length > 0 || !sameList(present, wanted.filter(k => present.includes(k)))) {
                for (const k of present)
                    appsGroup.remove(rows.get(k).row);
                for (const k of wanted)
                    appsGroup.add(rows.get(k).row);
                shownKeys = wanted;
                // Taking a row out drops the keyboard focus: give it back.
                if (focus && focus.get_mapped?.())
                    focus.grab_focus();
            }

            // An arrow is live only when there is a neighbour to swap with.
            const groups = keys.map(k => groupOf(k, hidden, collapsed));
            keys.forEach((k, i) => {
                const r = rows.get(k);
                r.up.sensitive = groups.slice(0, i).includes(groups[i]);
                r.down.sensitive = groups.slice(i + 1).includes(groups[i]);
            });
        } finally {
            syncing = false;
        }
    };

    // Update once, outside the signal that triggered it.
    const scheduleUpdate = () => {
        if (updateId !== 0)
            return;
        updateId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            update();
            return GLib.SOURCE_REMOVE;
        });
    };

    for (const key of ['known-icons', 'icon-order', 'hidden-icons', 'collapsed-icons'])
        connectSetting(settings, `changed::${key}`, scheduleUpdate);

    update();
    page._cancelRebuild = () => {
        if (updateId !== 0) {
            GLib.source_remove(updateId);
            updateId = 0;
        }
    };
    return page;
}

function buildAppearancePage(settings) {
    const page = new Adw.PreferencesPage({
        title: _('Appearance'),
        icon_name: 'preferences-desktop-appearance-symbolic',
    });

    const placement = new Adw.PreferencesGroup({title: _('Placement')});
    page.add(placement);
    addComboRow(settings, placement, _('Panel area'), 'tray-position', [
        ['left', _('Left')],
        ['center', _('Center')],
        ['right', _('Right')],
    ]);
    addSpinRow(settings, placement, _('Position in area'), 'tray-index', 0, 20,
        _('0 puts the tray first'));

    const icons = new Adw.PreferencesGroup({title: _('Icons')});
    page.add(icons);
    addSpinRow(settings, icons, _('Icon size (px)'), 'icon-size', 12, 32);
    addSpinRow(settings, icons, _('Icon spacing (px)'), 'icon-spacing', 0, 16);
    addComboRow(settings, icons, _('Icon style'), 'icon-style', [
        ['original', _('Original colors')],
        ['symbolic', _('Symbolic (follow panel color)')],
        ['desaturate', _('Grayscale')],
    ]);
    addScaleRow(settings, icons, _('Opacity'), 'icon-opacity', 30, 100);
    addScaleRow(settings, icons, _('Brightness'), 'icon-brightness', -50, 50);
    addScaleRow(settings, icons, _('Contrast'), 'icon-contrast', -50, 50);

    const panel = new Adw.PreferencesGroup({title: _('Panel integration')});
    page.add(panel);
    addComboRow(settings, panel, _('Background'), 'group-style', [
        ['none', _('None')],
        ['glass', _('Glass pill (for translucent or blurred panels)')],
    ]);

    // Puts back only the look of the tray; which icons are shown, hidden or
    // in the drawer is on the Icons page and is left alone.
    const resetGroup = new Adw.PreferencesGroup();
    page.add(resetGroup);
    const resetButton = new Gtk.Button({
        label: _('Reset appearance'),
        valign: Gtk.Align.CENTER,
    });
    const resetRow = new Adw.ActionRow({
        title: _('Reset appearance'),
        subtitle: _('Puts the placement, size, spacing, style and background back to their defaults.'),
        activatable_widget: resetButton,
    });
    resetRow.add_suffix(resetButton);
    resetGroup.add(resetRow);
    resetButton.connect('clicked', () => {
        for (const key of ['tray-position', 'tray-index', 'icon-size', 'icon-spacing',
            'icon-style', 'icon-opacity', 'icon-brightness', 'icon-contrast', 'group-style'])
            settings.reset(key);
    });

    return page;
}

function buildBehaviorPage(settings) {
    const page = new Adw.PreferencesPage({
        title: _('Behavior'),
        icon_name: 'input-mouse-symbolic',
    });

    const mouse = new Adw.PreferencesGroup({title: _('Mouse')});
    page.add(mouse);
    addComboRow(settings, mouse, _('Left click'), 'left-click-action', [
        ['activate', _('Open the app')],
        ['menu', _('Show the menu')],
    ]);
    addComboRow(settings, mouse, _('Middle click'), 'middle-click-action', [
        ['secondary', _('Secondary action')],
        ['menu', _('Show the menu')],
        ['none', _('Do nothing')],
    ]);
    addSwitchRow(settings, mouse, _('Mouse wheel'), 'scroll-enabled',
        _('Pass scrolling over an icon on to the app'));

    const display = new Adw.PreferencesGroup({title: _('Display')});
    page.add(display);
    addSwitchRow(settings, display, _('Show tooltips'), 'show-tooltips');
    addSwitchRow(settings, display, _('Hide idle icons'), 'hide-passive',
        _('Some apps mark their icon as idle when nothing is happening'));
    addSwitchRow(settings, display, _('Highlight icons that need attention'),
        'attention-highlight');

    const compat = new Adw.PreferencesGroup({
        title: _('Compatibility'),
        description: _('Buttons from other extensions next to the tray are managed too: drag them to reorder, and they get the same spacing. Hide or tuck them away on the Icons page.'),
    });
    page.add(compat);
    addSwitchRow(settings, compat, _('Legacy tray icons'), 'legacy-tray',
        _('Icons from older X11 apps, such as some Wine programs'));
    addSwitchRow(settings, compat, _('Debug logging'), 'debug-logging',
        _('Writes extra details to the system log, for troubleshooting'));

    return page;
}

function openUri(window, uri) {
    try {
        if (typeof Gtk.UriLauncher === 'function') {
            new Gtk.UriLauncher({uri}).launch(window, null, (launcher, res) => {
                try {
                    launcher.launch_finish(res);
                } catch (_e) {
                    // Dismissed or no handler; nothing useful to tell the user.
                }
            });
        } else {
            Gtk.show_uri(window, uri, Gdk.CURRENT_TIME);
        }
    } catch (_e) {
        // Ignore: opening a link is a convenience only.
    }
}

function buildAboutPage(window, metadata, extensionPath) {
    const page = new Adw.PreferencesPage({
        title: _('About'),
        icon_name: 'help-about-symbolic',
    });

    const group = new Adw.PreferencesGroup();
    page.add(group);

    const header = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 6,
        halign: Gtk.Align.CENTER,
        margin_top: 12,
        margin_bottom: 12,
    });
    const logo = Gtk.Image.new_from_file(`${extensionPath}/icons/trayicons.svg`);
    logo.set({pixel_size: 96, margin_bottom: 6});
    header.append(logo);

    const name = new Gtk.Label({label: metadata.name ?? _('Tray Icons')});
    name.add_css_class('trayicons-about-name');
    header.append(name);

    const versionText = metadata['version-name'] ?? metadata.version;
    if (versionText !== undefined) {
        const version = new Gtk.Label({label: _('Version %s').replace('%s', String(versionText))});
        version.add_css_class('trayicons-status');
        header.append(version);
    }

    const blurb = new Gtk.Label({
        label: _('A friendly, modern tray for your top bar. See your apps\' status icons in one tidy place, and choose which to show, tuck away or hide.'),
        wrap: true,
        justify: Gtk.Justification.CENTER,
        max_width_chars: 48,
        margin_top: 6,
    });
    header.append(blurb);
    group.add(header);

    const links = new Adw.PreferencesGroup();
    page.add(links);

    if (typeof metadata.url === 'string' && /^https?:\/\//.test(metadata.url)) {
        const linkRow = new Adw.ActionRow({
            title: _('Project website'),
            subtitle: metadata.url,
            activatable: true,
            use_markup: false,
        });
        linkRow.add_suffix(new Gtk.Image({icon_name: 'adw-external-link-symbolic'}));
        linkRow.connect('activated', () => openUri(window, metadata.url));
        links.add(linkRow);
    }

    const privacy = new Adw.ActionRow({
        title: _('Privacy & security'),
        subtitle: _('Tray Icons never runs programs or commands. It only talks to apps over the session message bus, ignores oversized icon data, and stores nothing outside your GNOME settings.'),
        use_markup: false,
    });
    privacy.add_prefix(new Gtk.Image({icon_name: 'security-high-symbolic'}));
    links.add(privacy);

    return page;
}

export default class TrayIconsPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        window.set_default_size(640, 720);
        window.search_enabled = true;

        // Small inline stylesheet, removed again when the window closes.
        const provider = new Gtk.CssProvider();
        let styled = false;
        try {
            if (typeof provider.load_from_string === 'function')
                provider.load_from_string(CSS);
            else
                provider.load_from_data(CSS, -1);
            const display = Gdk.Display.get_default();
            if (display) {
                Gtk.StyleContext.add_provider_for_display(
                    display, provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
                styled = true;
            }
        } catch (_e) {
            // Styling is cosmetic only.
        }

        const iconsPage = buildIconsPage(settings);
        window.add(iconsPage);
        window.add(buildAppearancePage(settings));
        window.add(buildBehaviorPage(settings));
        window.add(buildAboutPage(window, this.metadata, this.path));

        window.connect('close-request', () => {
            iconsPage._cancelRebuild?.();
            disconnectSettings();
            if (styled) {
                const display = Gdk.Display.get_default();
                if (display)
                    Gtk.StyleContext.remove_provider_for_display(display, provider);
            }
            return false;
        });
    }
}
