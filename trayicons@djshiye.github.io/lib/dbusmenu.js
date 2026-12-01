// SPDX-License-Identifier: GPL-2.0-or-later
// A com.canonical.dbusmenu client that renders an app's menu as a native
// GNOME Shell popup menu. Menus are fetched when opened (never polled), and
// only the part of the tree that changed is rebuilt.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {MENU_INTERFACE} from './interfaces.js';
import {
    LIMITS, Debouncer, stripMnemonic, isIconName, isPeerGone, debug,
} from './util.js';

function unpackProps(dict) {
    // a{sv} -> plain object; keep only what we use.
    const out = {};
    for (const [k, v] of Object.entries(dict ?? {})) {
        if (k === 'icon-data') {
            const bytes = v.get_data_as_bytes?.();
            if (bytes && bytes.get_size() <= LIMITS.MAX_MENU_ICON_BYTES)
                out[k] = bytes;
        } else if (['label', 'type', 'icon-name', 'toggle-type', 'children-display'].includes(k)) {
            out[k] = v.unpack();
        } else if (['enabled', 'visible', 'toggle-state'].includes(k)) {
            out[k] = v.unpack();
        }
    }
    return out;
}

/** Turn a GetLayout node `(ia{sv}av)` into {id, props, children}. */
function parseNode(variant, depth, budget) {
    const id = variant.get_child_value(0).unpack();
    const props = unpackProps(variant.get_child_value(1).deepUnpack());
    const children = [];
    if (depth < LIMITS.MAX_MENU_DEPTH) {
        const kids = variant.get_child_value(2);
        const n = kids.n_children();
        for (let i = 0; i < n && budget.left > 0; i++) {
            budget.left--;
            children.push(parseNode(kids.get_child_value(i).get_variant(), depth + 1, budget));
        }
    }
    return {id, props, children};
}

export class DBusMenu {
    /**
     * @param {Gio.DBusConnection} conn
     * @param {string} busName
     * @param {string} path
     * @param {PopupMenu.PopupMenu} menu  the popup to fill
     */
    constructor(conn, busName, path, menu) {
        this._conn = conn;
        this._busName = busName;
        this._path = path;
        this._menu = menu;
        this._destroyed = false;
        this._dirty = true;
        this._submenus = new Map(); // id -> PopupSubMenuMenuItem
        this._dirtyParents = new Set();
        this._updater = new Debouncer(80, () => this._applyUpdates());

        this._signalId = conn.signal_subscribe(busName, MENU_INTERFACE, null, path,
            null, Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, signal, params) => this._onSignal(signal, params));

        this._openId = menu.connect('open-state-changed', (_m, open) => {
            if (!open)
                this._event(0, 'closed');
        });
    }

    _call(method, params, type) {
        return new Promise((resolve, reject) => {
            this._conn.call(this._busName, this._path, MENU_INTERFACE, method, params,
                type ? new GLib.VariantType(type) : null, Gio.DBusCallFlags.NO_AUTO_START,
                LIMITS.DBUS_TIMEOUT_MS, null, (c, res) => {
                    try {
                        resolve(c.call_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    _event(id, type) {
        this._call('Event', new GLib.Variant('(isvu)',
            [id, type, new GLib.Variant('i', 0), global.get_current_time()]), null)
            .catch(e => {
                if (!isPeerGone(e))
                    debug(`menu event ${type} failed`, e.message);
            });
    }

    async _aboutToShow(id) {
        try {
            const [needUpdate] = (await this._call('AboutToShow',
                new GLib.Variant('(i)', [id]), '(b)')).deepUnpack();
            return needUpdate;
        } catch {
            return false; // Optional method.
        }
    }

    async _getLayout(parentId) {
        const reply = await this._call('GetLayout',
            new GLib.Variant('(iias)', [parentId, -1, []]), '(u(ia{sv}av))');
        return parseNode(reply.get_child_value(1), 0, {left: LIMITS.MAX_MENU_ITEMS});
    }

    _onSignal(signal, params) {
        if (signal === 'LayoutUpdated') {
            const [, parent] = params.deepUnpack();
            this._dirtyParents.add(parent);
        } else if (signal === 'ItemsPropertiesUpdated') {
            // Rather than patching single items, refresh the whole root:
            // menus are small and this keeps every state consistent.
            this._dirtyParents.add(0);
        } else {
            return;
        }
        this._dirty = true;
        if (this._menu.isOpen)
            this._updater.schedule();
    }

    async _applyUpdates() {
        if (this._destroyed)
            return;
        const parents = [...this._dirtyParents];
        this._dirtyParents.clear();
        if (parents.includes(0) || parents.some(p => !this._submenus.has(p))) {
            await this.refresh();
            return;
        }
        for (const id of parents)
            await this._refreshSubmenu(id);
    }

    /** Ask the app to prepare, then (re)build the menu. Call before opening. */
    async prepare() {
        this._event(0, 'opened');
        const needUpdate = await this._aboutToShow(0);
        if (this._dirty || needUpdate)
            await this.refresh();
        return !this._menu.isEmpty();
    }

    async refresh() {
        let root;
        try {
            root = await this._getLayout(0);
        } catch (e) {
            debug('GetLayout failed', e.message);
            return;
        }
        if (this._destroyed)
            return;
        this._dirty = false;
        this._submenus.clear();
        this._menu.removeAll();
        this._fill(this._menu, root.children, 0);
    }

    async _refreshSubmenu(id) {
        const item = this._submenus.get(id);
        if (!item)
            return;
        let node;
        try {
            node = await this._getLayout(id);
        } catch {
            return;
        }
        if (this._destroyed || item._trayiconsDestroyed)
            return;
        item.menu.removeAll();
        this._fill(item.menu, node.children, 1);
    }

    _fill(menu, nodes, depth) {
        const items = [];
        for (const node of nodes) {
            const item = this._createItem(node, depth);
            if (item) {
                menu.addMenuItem(item);
                items.push(item);
            }
        }
        // When some entries carry a check or dot, give the others the same
        // indent so all labels line up.
        if (items.some(i => i._trayiconsToggle)) {
            for (const i of items) {
                if (!i._trayiconsToggle && i.setOrnament)
                    i.setOrnament(PopupMenu.Ornament.NONE);
            }
        }
    }

    _createItem(node, depth) {
        const p = node.props;
        if (p.visible === false)
            return null;
        if (p.type === 'separator')
            return new PopupMenu.PopupSeparatorMenuItem();

        const label = stripMnemonic(p.label ?? '');
        const hasSubmenu = p['children-display'] === 'submenu' || node.children.length > 0;
        const icon = this._iconFor(p);

        if (hasSubmenu && depth < LIMITS.MAX_MENU_DEPTH) {
            const sub = new PopupMenu.PopupSubMenuMenuItem(label, !!icon);
            if (icon)
                sub.icon.gicon = icon;
            sub.setSensitive(p.enabled !== false);
            this._fill(sub.menu, node.children, depth + 1);
            this._submenus.set(node.id, sub);
            sub.connect('destroy', () => {
                sub._trayiconsDestroyed = true;
                if (this._submenus.get(node.id) === sub)
                    this._submenus.delete(node.id);
            });
            sub.menu.connect('open-state-changed', async (_m, open) => {
                if (!open)
                    return;
                this._event(node.id, 'opened');
                if (await this._aboutToShow(node.id))
                    this._refreshSubmenu(node.id);
            });
            return sub;
        }

        const item = icon
            ? new PopupMenu.PopupImageMenuItem(label, icon)
            : new PopupMenu.PopupMenuItem(label);
        item.setSensitive(p.enabled !== false);

        const toggle = p['toggle-type'];
        item._trayiconsToggle = toggle === 'checkmark' || toggle === 'radio';
        if (toggle === 'checkmark')
            item.setOrnament(p['toggle-state'] === 1 ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
        else if (toggle === 'radio')
            item.setOrnament(p['toggle-state'] === 1 ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);

        item.connect('activate', () => this._event(node.id, 'clicked'));
        return item;
    }

    _iconFor(p) {
        if (p['icon-data'])
            return Gio.BytesIcon.new(p['icon-data']);
        if (isIconName(p['icon-name']))
            return new Gio.ThemedIcon({name: p['icon-name']});
        return null;
    }

    destroy() {
        this._destroyed = true;
        this._updater.cancel();
        this._conn.signal_unsubscribe(this._signalId);
        this._menu.disconnect(this._openId);
        this._submenus.clear();
    }
}
