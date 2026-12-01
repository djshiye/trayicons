// SPDX-License-Identifier: GPL-2.0-or-later
// The tray: a row in the top bar holding every tray button, in the user's
// chosen order, with an optional overflow drawer for less important icons.

import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {TrayButton, LegacyTrayButton, clearIconThemeCache} from './trayButton.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {Debouncer, cleanString, isIconName, debug, warn} from './util.js';

const MAX_KNOWN_ICONS = 100;

export class Tray {
    constructor(settings, watcher) {
        this._settings = settings;
        this._watcher = watcher;
        this._buttons = new Map(); // uniqueKey (or legacy actor) -> button
        this._arrival = new Map(); // key -> arrival sequence, for stable order
        this._seq = 0;
        this._roleSeq = 0;
        this._legacyManager = null;
        this._knownWriter = new Debouncer(1500, () => this._writeKnownIcons());

        this._box = new St.BoxLayout({
            style_class: 'trayicons-box',
            y_align: Clutter.ActorAlign.FILL,
            reactive: false,
        });
        this._drawer = this._makeDrawerButton();
        this._box.add_child(this._drawer.container);

        this._placeBox();

        watcher.connectObject(
            'item-added', (_w, item) => this._addItem(item),
            'item-removed', (_w, item) => this._removeItem(item),
            this);
        for (const item of watcher.items)
            this._addItem(item);

        this._settingsIds = [
            ['tray-position', () => this._placeBox()],
            ['tray-index', () => this._placeBox()],
            ['icon-size', () => this._forEach(b => b.updateIcon())],
            ['icon-style', () => this._forEach(b => b.updateIcon())],
            ['icon-spacing', () => this._forEach(b => b.applySpacing(), true)],
            ['icon-opacity', () => this._forEach(b => b.updateEffects())],
            ['icon-brightness', () => this._forEach(b => b.updateEffects())],
            ['icon-contrast', () => this._forEach(b => b.updateEffects())],
            ['attention-highlight', () => this._forEach(b => b.updateStatus())],
            ['group-style', () => this._updateGroupStyle()],
            ['icon-order', () => this._layout()],
            ['hidden-icons', () => this._layout()],
            ['collapsed-icons', () => this._layout()],
            ['overflow-expanded', () => this._layout()],
            ['hide-passive', () => this._layout()],
            ['legacy-tray', () => this._updateLegacy()],
        ].map(([key, fn]) => settings.connect(`changed::${key}`, fn));

        // Hide the tray on the lock screen; the watcher stays alive so apps
        // keep their icons registered while the screen is locked.
        this._sessionId = Main.sessionMode.connect('updated', () => this._updateLocked());
        this._themeId = St.TextureCache.get_default().connect('icon-theme-changed', () => {
            clearIconThemeCache();
            this._forEach(b => b.updateIcon());
        });

        this._updateGroupStyle();
        this._updateLegacy();
        this._updateLocked();
        this._layout();
    }

    // ---- Placement ----------------------------------------------------

    _placeBox() {
        const boxes = {
            left: Main.panel._leftBox,
            center: Main.panel._centerBox,
            right: Main.panel._rightBox,
        };
        const target = boxes[this._settings.get_string('tray-position')] ?? Main.panel._rightBox;
        const parent = this._box.get_parent();
        if (parent && parent !== target)
            parent.remove_child(this._box);
        const index = Math.min(this._settings.get_int('tray-index'),
            target.get_n_children() - (parent === target ? 1 : 0));
        if (parent === target)
            target.set_child_at_index(this._box, index);
        else
            target.insert_child_at_index(this._box, index);
    }

    _updateGroupStyle() {
        if (this._settings.get_string('group-style') === 'glass')
            this._box.add_style_class_name('trayicons-glass');
        else
            this._box.remove_style_class_name('trayicons-glass');
    }

    _updateLocked() {
        const locked = Main.sessionMode.isLocked;
        if (locked)
            this._forEach(b => b.menu?.close?.());
        this._box.visible = !locked;
    }

    // ---- Drawer (overflow) --------------------------------------------

    _makeDrawerButton() {
        const button = new PanelMenu.Button(0.5, _('Tray drawer'), true);
        button._clickGesture?.set_enabled(false);
        button.add_style_class_name('trayicons-button');
        button.add_style_class_name('trayicons-drawer');
        this._drawerIcon = new St.Icon({
            style_class: 'system-status-icon',
            icon_name: 'pan-start-symbolic',
        });
        button.add_child(this._drawerIcon);
        button.connect('event', (_a, event) => {
            const t = event.type();
            if (t === Clutter.EventType.BUTTON_PRESS || t === Clutter.EventType.TOUCH_BEGIN) {
                this._settings.set_boolean('overflow-expanded',
                    !this._settings.get_boolean('overflow-expanded'));
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        button.connect('key-press-event', (_a, event) => {
            const sym = event.get_key_symbol();
            if (sym === Clutter.KEY_Return || sym === Clutter.KEY_space) {
                this._settings.set_boolean('overflow-expanded',
                    !this._settings.get_boolean('overflow-expanded'));
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        return button;
    }

    // ---- Items --------------------------------------------------------

    _addItem(item) {
        if (this._buttons.has(item.uniqueKey))
            return;
        const button = new TrayButton(item, this._settings);
        button.connect('tray-changed', (_b, what) => {
            if (what === 'title' || what === 'status')
                this._layout();
            if (what === 'title')
                this._knownWriter.schedule();
        });
        this._addButton(item.uniqueKey, button);
    }

    _removeItem(item) {
        const button = this._buttons.get(item.uniqueKey);
        if (!button)
            return;
        this._buttons.delete(item.uniqueKey);
        button.destroy();
        this._layout();
        this._knownWriter.schedule();
    }

    _addButton(id, button) {
        if (!this._arrival.has(button.trayKey))
            this._arrival.set(button.trayKey, this._seq++);
        this._buttons.set(id, button);
        this._box.add_child(button.container);

        // Register like any other indicator, so the panel, Fedora Glass's
        // panel effects and other extensions treat tray icons as first-class
        // panel buttons.
        const role = `trayicons-${this._roleSeq++}`;
        Main.panel.statusArea[role] = button;
        button.connect('destroy', () => {
            if (Main.panel.statusArea[role] === button)
                delete Main.panel.statusArea[role];
        });
        if (typeof Main.panel._onMenuSet === 'function')
            Main.panel._onMenuSet(button);
        else
            Main.panel.menuManager.addMenu(button.menu);

        this._layout();
        this._knownWriter.schedule();
    }

    _forEach(fn, includeDrawer = false) {
        for (const b of this._buttons.values())
            fn(b);
        if (includeDrawer)
            fn(this._drawer);
    }

    /** Sort and show/hide every button according to the settings. */
    _layout() {
        if (!this._box)
            return;
        const order = this._settings.get_strv('icon-order');
        const hidden = new Set(this._settings.get_strv('hidden-icons'));
        const collapsed = new Set(this._settings.get_strv('collapsed-icons'));
        const expanded = this._settings.get_boolean('overflow-expanded');
        const hidePassive = this._settings.get_boolean('hide-passive');

        const rank = key => {
            const i = order.indexOf(key);
            return i >= 0 ? i : order.length + (this._arrival.get(key) ?? 0);
        };
        const buttons = [...this._buttons.values()]
            .sort((a, b) => rank(a.trayKey) - rank(b.trayKey));
        this._ordered = buttons;

        // Drawer icons first (they slide out next to the arrow), then the rest.
        const drawerItems = buttons.filter(b => collapsed.has(b.trayKey) && !hidden.has(b.trayKey));
        const mainItems = buttons.filter(b => !collapsed.has(b.trayKey));

        // Another extension (a dock or panel manager) may have moved a button
        // elsewhere; only order the ones that are still ours.
        let index = 0;
        for (const b of [this._drawer, ...drawerItems, ...mainItems]) {
            if (b.container.get_parent() === this._box)
                this._box.set_child_at_index(b.container, index++);
        }

        for (const b of buttons) {
            const key = b.trayKey;
            const passive = hidePassive && b.item.status === 'Passive';
            const visible = !hidden.has(key) && !passive &&
                (!collapsed.has(key) || expanded);
            b.container.visible = visible;
            if (!visible)
                b.menu?.close?.();
        }

        const anyInDrawer = drawerItems.some(b =>
            !(hidePassive && b.item.status === 'Passive'));
        this._drawer.container.visible = anyInDrawer;
        this._drawerIcon.icon_name = expanded ? 'pan-end-symbolic' : 'pan-start-symbolic';
        this._drawer.accessible_name = expanded ? _('Hide extra tray icons') : _('Show more tray icons');
        this._knownWriter.schedule();
    }

    // ---- Known icons (for the preferences window) ----------------------

    _writeKnownIcons() {
        if (!this._settings)
            return;
        const stored = new Map();
        for (const raw of this._settings.get_strv('known-icons')) {
            try {
                const e = JSON.parse(raw);
                if (e && typeof e.key === 'string')
                    stored.set(e.key, {...e, active: false});
            } catch {}
        }

        // Running apps first, in their top-bar order, then the others.
        const live = new Set(this._buttons.values());
        const running = (this._ordered ?? []).filter(b => live.has(b));
        for (const b of live) {
            if (!running.includes(b))
                running.push(b);
        }
        const entries = new Map();
        for (const b of running) {
            const iconName = b.item.props?.IconName;
            entries.set(b.trayKey, {
                key: cleanString(b.trayKey, 128),
                title: cleanString(b.item.title || b.trayKey, 128),
                iconName: isIconName(iconName) ? iconName : '',
                active: true,
            });
        }
        for (const [key, e] of stored) {
            if (!entries.has(key))
                entries.set(key, e);
        }

        const list = [...entries.values()]
            .slice(0, MAX_KNOWN_ICONS)
            .map(e => JSON.stringify({key: e.key, title: e.title, iconName: e.iconName, active: e.active}));
        const old = this._settings.get_strv('known-icons');
        if (JSON.stringify(old) !== JSON.stringify(list))
            this._settings.set_strv('known-icons', list);
    }

    // ---- Legacy XEmbed tray -------------------------------------------

    _updateLegacy() {
        const want = this._settings.get_boolean('legacy-tray');
        if (want && !this._legacyManager)
            this._startLegacy();
        else if (!want && this._legacyManager)
            this._stopLegacy();
    }

    _startLegacy() {
        if (!Shell.TrayManager) {
            debug('legacy tray not available in this GNOME version');
            return;
        }
        try {
            // XEmbed icons are drawn on an X background colour; use the
            // panel's so icons without transparency blend in.
            const params = {};
            try {
                const color = Main.panel.get_theme_node().get_background_color();
                if (color.alpha > 0)
                    params.bg_color = color;
            } catch {}
            this._legacyManager = new Shell.TrayManager(params);
            this._legacyManager.connect('tray-icon-added', (_m, icon) => {
                const button = new LegacyTrayButton(icon, this._settings);
                this._addButton(icon, button);
            });
            this._legacyManager.connect('tray-icon-removed', (_m, icon) => {
                const button = this._buttons.get(icon);
                if (!button)
                    return;
                this._buttons.delete(icon);
                button.destroy();
                this._layout();
                this._knownWriter.schedule();
            });
            this._legacyManager.manage_screen(Main.panel);
        } catch (e) {
            warn('legacy tray unavailable:', e.message);
            this._legacyManager = null;
        }
    }

    _stopLegacy() {
        for (const [id, button] of [...this._buttons]) {
            if (button instanceof LegacyTrayButton) {
                this._buttons.delete(id);
                button.destroy();
            }
        }
        try {
            this._legacyManager.unmanage_screen();
        } catch {}
        this._legacyManager = null;
        this._layout();
    }

    destroy() {
        this._knownWriter.cancel();
        this._writeKnownIcons();
        this._settingsIds.forEach(id => this._settings.disconnect(id));
        Main.sessionMode.disconnect(this._sessionId);
        St.TextureCache.get_default().disconnect(this._themeId);
        this._watcher.disconnectObject(this);
        if (this._legacyManager)
            this._stopLegacy();
        for (const b of this._buttons.values())
            b.destroy();
        this._buttons.clear();
        this._drawer.destroy();
        this._box.destroy();
        this._box = null;
        this._settings = null;
        clearIconThemeCache();
    }
}
