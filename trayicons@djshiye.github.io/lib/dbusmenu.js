// SPDX-License-Identifier: GPL-2.0-or-later
// A com.canonical.dbusmenu client that renders an app's menu as a native
// GNOME Shell popup menu. Menus are fetched when opened (never polled), only
// the part of the tree that changed is rebuilt, and property changes are
// applied to the rows in place.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {iconFromBytes} from './imageLoader.js';
import {MENU_INTERFACE} from './interfaces.js';
import {
    LIMITS, Debouncer, stripMnemonic, isIconName, isPeerGone, debug,
} from './util.js';

const T_NODE = new GLib.VariantType('(ia{sv}av)');
const T_BYTES = new GLib.VariantType('ay');
// GDBus does not check the types of signal bodies, so we do.
const T_LAYOUT_UPDATED = new GLib.VariantType('(ui)');
const T_PROPS_UPDATED = new GLib.VariantType('(a(ia{sv})a(ias))');
const PROP_TYPES = {
    'label': 's', 'type': 's', 'icon-name': 's', 'toggle-type': 's',
    'children-display': 's', 'enabled': 'b', 'visible': 'b', 'toggle-state': 'i',
    'accessible-desc': 's',
};
const MAX_PROPS = 64;
const MAX_NAME_BYTES = 64;
const MAX_LABEL_BYTES = 4096;
// Property names per item in an ItemsPropertiesUpdated "removed" list.
const MAX_REMOVED_PROPS = 16;
// Submenus waiting to be fetched again while the menu is open. Past this,
// fetching the whole menu is simpler.
const MAX_DIRTY_PARENTS = 16;
// ItemsPropertiesUpdated signals held until they are applied. Past these,
// the whole menu is fetched instead.
const MAX_PENDING_SIGNALS = 4;
const MAX_PENDING_BYTES = 4 * LIMITS.MAX_MENU_ICON_BYTES;
// icon-data larger than this (in pixels per side) is not shown. Menu icons
// are 16 logical px, so this covers scale factors up to 8.
const ICON_DATA_MAX_SIDE = 128;
// Only this many rows of a menu show their icon-data, so a menu can't make
// St decode hundreds of images at once. Later rows fall back to icon-name.
const MAX_ICON_DATA_ROWS = 100;
// A GetLayout reply that a signal made stale is dropped and fetched again,
// but at most this many times in a row: an app that changes its menu without
// pause still gets the latest reply we have shown.
const MAX_STALE_DROPS = 2;
// GNOME 46-51 have no mixed ornament: an indeterminate toggle shows as
// unchecked there, and uses one if a later GNOME adds it.
const MIXED_ORNAMENT = PopupMenu.Ornament.MIXED;

/** a{sv} -> plain object with only the properties we use, type-checked. */
function readProps(dict) {
    const out = {};
    const n = Math.min(dict.n_children(), MAX_PROPS);
    for (let i = 0; i < n; i++) {
        const entry = dict.get_child_value(i);
        const name = entry.get_child_value(0);
        if (name.get_size() > MAX_NAME_BYTES)
            continue; // Not one of ours, and not worth copying.
        const key = name.unpack();
        if (key !== 'icon-data' && !Object.hasOwn(PROP_TYPES, key))
            continue;
        const v = entry.get_child_value(1).get_variant();
        if (key === 'icon-data') {
            // Empty bytes mean "no icon" (null, so an update can clear one).
            if (v.is_of_type(T_BYTES) && v.get_size() <= LIMITS.MAX_MENU_ICON_BYTES)
                out[key] = v.get_size() > 0 ? v.get_data_as_bytes() : null;
        } else if (v.get_type_string() === PROP_TYPES[key] && v.get_size() <= MAX_LABEL_BYTES) {
            out[key] = v.unpack();
        }
    }
    return out;
}

/** `as` of property names -> array, or null when there are too many. */
function readNames(array) {
    const n = array.n_children();
    if (n > MAX_REMOVED_PROPS)
        return null;
    const names = [];
    for (let i = 0; i < n; i++) {
        const name = array.get_child_value(i);
        if (name.get_size() <= MAX_NAME_BYTES)
            names.push(name.unpack());
    }
    return names;
}

/** Number of items an ItemsPropertiesUpdated body lists. */
function countEntries(params) {
    return params.get_child_value(0).n_children() + params.get_child_value(1).n_children();
}

/**
 * Turn a GetLayout node `(ia{sv}av)` into {id, props, children}. Children
 * travel as variants of any type the app likes: each one is type-checked
 * before it is read, because reading a wrong type aborts the process.
 */
function parseNode(variant, depth, budget) {
    const id = variant.get_child_value(0).get_int32();
    const props = readProps(variant.get_child_value(1));
    const children = [];
    if (depth < LIMITS.MAX_MENU_DEPTH) {
        const kids = variant.get_child_value(2);
        const n = Math.min(kids.n_children(), budget.left);
        for (let i = 0; i < n && budget.left > 0; i++) {
            // Every child costs budget, valid or not, so an array full of
            // junk can't keep us looping.
            budget.left--;
            const child = kids.get_child_value(i).get_variant();
            if (child.is_of_type(T_NODE))
                children.push(parseNode(child, depth + 1, budget));
        }
    }
    return {id, props, children};
}

function hasIcon(p) {
    return !!p['icon-data'] || isIconName(p['icon-name']);
}

function toggleType(p) {
    const toggle = p['toggle-type'];
    return toggle === 'checkmark' || toggle === 'radio' ? toggle : '';
}

/**
 * What a node with props `p` is shown as: null (nothing), 'separator', or a
 * submenu or item, with or without an icon or a toggle. A row can only be
 * updated in place while this stays the same.
 */
function rowKind(p, hasChildren, depth) {
    if (p.visible === false)
        return null;
    if (p.type === 'separator')
        return 'separator';
    const icon = hasIcon(p) ? '+icon' : '';
    if ((p['children-display'] === 'submenu' || hasChildren) && depth < LIMITS.MAX_MENU_DEPTH)
        return `submenu${icon}`;
    // A row with no text and no icon would only be a blank click target.
    if (!icon && stripMnemonic(p.label ?? '') === '')
        return null;
    return `item${icon}:${toggleType(p)}`;
}

/**
 * The props to remember for a row. icon-data is only marked as present:
 * its bytes keep the whole D-Bus message they came in alive.
 */
function storedProps(p) {
    return p['icon-data'] ? {...p, 'icon-data': true} : p;
}

function setItemIcon(item, gicon) {
    if (item.setIcon) // PopupImageMenuItem; null clears it.
        item.setIcon(gicon);
    else if (item.icon) // PopupSubMenuMenuItem made with an icon.
        item.icon.gicon = gicon;
}

/** Set the text a screen reader reads after the name (St has no property for it). */
function setAccessibleDescription(actor, text) {
    try {
        actor.get_accessible()?.set_description(text);
    } catch {
        // No accessibility support on this actor: nothing to set.
    }
}

/**
 * True when key focus is on something inside `actor`, other than `actor`
 * itself: a rebuild destroys it, and the keyboard user would be left with
 * no focus at all.
 */
function focusInside(actor) {
    const focus = global.stage.get_key_focus();
    return !!focus && focus !== actor && actor.contains(focus);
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
        this._items = new Map(); // id -> entry for each row shown (_createItem)
        this._dirtyParents = new Set();
        // GetLayout(0) in flight (one at a time), whether another is wanted
        // after it, and a count of layout signals to spot stale replies.
        this._refreshing = null;
        this._refreshAgain = false;
        this._layoutGen = 0;
        // Whether the app was told the root menu opened (so it gets 'closed').
        this._openSent = false;
        this._pendingProps = []; // ItemsPropertiesUpdated bodies to apply
        // Rows that exist now, in the root and all submenus. Each GetLayout
        // reply is capped, but refreshing submenus one by one is not, so the
        // whole menu is capped here.
        this._rowCount = 0;
        this._updater = new Debouncer(80, () => this._applyUpdates());

        this._signalId = conn.signal_subscribe(busName, MENU_INTERFACE, null, path,
            null, Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, signal, params) => this._onSignal(signal, params));

        this._openId = menu.connect('open-state-changed', (_m, open) => {
            if (open) {
                this.onOpened();
            } else if (this._openSent) {
                this._openSent = false;
                this._event(0, 'closed');
            }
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
        // Never unpack a whole signal body: the app picks its type and size.
        if (signal === 'LayoutUpdated') {
            if (params.is_of_type(T_LAYOUT_UPDATED))
                this._layoutChanged(params.get_child_value(1).get_int32());
        } else if (signal === 'ItemsPropertiesUpdated') {
            if (params.is_of_type(T_PROPS_UPDATED))
                this._propsChanged(params);
        }
    }

    /** The children of `parent` changed (0 is the whole menu). */
    _layoutChanged(parent) {
        this._dirty = true;
        this._layoutGen++;
        if (!this._menu.isOpen) {
            // The next open fetches the whole menu anyway. Keep nothing, so
            // a stream of signals can't make anything grow.
            this._dirtyParents.clear();
            this._pendingProps = [];
            return;
        }
        this._dirtyParents.add(parent);
        if (this._dirtyParents.size > MAX_DIRTY_PARENTS) {
            this._dirtyParents.clear();
            this._dirtyParents.add(0);
        }
        if (this._dirtyParents.has(0))
            this._pendingProps = []; // The full refresh covers them.
        this._updater.schedule();
    }

    /**
     * Some items' properties changed. While the menu is open, keep the body
     * so the rows can be updated in place: rebuilding would close a submenu
     * the user has open.
     */
    _propsChanged(params) {
        if (!this._menu.isOpen || this._dirtyParents.has(0)) {
            this._layoutChanged(0);
            return;
        }
        const queue = [...this._pendingProps, params];
        const entries = queue.reduce((n, v) => n + countEntries(v), 0);
        const bytes = queue.reduce((n, v) => n + v.get_size(), 0);
        if (queue.length > MAX_PENDING_SIGNALS || entries > LIMITS.MAX_MENU_ITEMS ||
            bytes > MAX_PENDING_BYTES) {
            // Too much to patch: fetching the whole menu costs less.
            this._layoutChanged(0);
            return;
        }
        this._pendingProps = queue;
        this._updater.schedule();
    }

    async _applyUpdates() {
        if (this._destroyed)
            return;
        const parents = [...this._dirtyParents];
        const props = this._pendingProps;
        this._dirtyParents.clear();
        this._pendingProps = [];
        if (!this._menu.isOpen) {
            // Closed meanwhile: the next open fetches everything.
            this._dirty = true;
            return;
        }
        // Rows whose kind changed ask for their own submenu to be rebuilt,
        // which leaves the other open submenus alone.
        const rebuilds = new Set();
        if (parents.includes(0) || !this._applyProps(props, rebuilds) ||
            parents.some(id => !this._items.get(id)?.submenu)) {
            await this.refresh();
            return;
        }
        for (const id of new Set([...parents, ...rebuilds]))
            await this._refreshSubmenu(id);
    }

    /**
     * Apply ItemsPropertiesUpdated bodies to the rows we show. Returns false
     * when some change needs a rebuild of the whole menu instead. A change
     * that only needs one submenu rebuilt adds that submenu's id to `rebuilds`.
     */
    _applyProps(bodies, rebuilds) {
        for (const params of bodies) {
            if (countEntries(params) > LIMITS.MAX_MENU_ITEMS)
                return false;
            const updated = params.get_child_value(0);
            for (let i = 0; i < updated.n_children(); i++) {
                const e = updated.get_child_value(i);
                const id = e.get_child_value(0).get_int32();
                if (!this._updateItem(id, readProps(e.get_child_value(1)), [], rebuilds))
                    return false;
            }
            const removed = params.get_child_value(1);
            for (let i = 0; i < removed.n_children(); i++) {
                const e = removed.get_child_value(i);
                const names = readNames(e.get_child_value(1));
                if (!names || !this._updateItem(e.get_child_value(0).get_int32(), {}, names, rebuilds))
                    return false;
            }
        }
        return true;
    }

    /**
     * Set and unset properties of one row. False if that needs the whole
     * menu rebuilt; a row inside a submenu we know instead adds that
     * submenu to `rebuilds` (and is left as it is until then).
     */
    _updateItem(id, set, unset, rebuilds) {
        const entry = this._items.get(id);
        if (!entry || entry.destroyed)
            return false;
        const old = entry.props;
        const p = {...old, ...set};
        for (const name of unset)
            delete p[name];
        if (rowKind(p, entry.hasChildren, entry.depth) !== entry.kind) {
            if (entry.parentId !== 0 && this._items.get(entry.parentId)?.submenu) {
                rebuilds.add(entry.parentId);
                return true;
            }
            return false;
        }
        const iconChanged = 'icon-data' in set || unset.includes('icon-data') ||
            p['icon-name'] !== old['icon-name'];
        entry.props = storedProps(p);
        this._sync(entry, p, iconChanged);
        return true;
    }

    /**
     * Ask the app to prepare, then (re)build the menu if needed. Call before
     * opening. Resolves to whether the menu has items. Calls made while one
     * is running share it.
     */
    prepare() {
        this._preparing ??= this._prepare().finally(() => {
            this._preparing = null;
            this._preparedAt = GLib.get_monotonic_time();
        });
        return this._preparing;
    }

    async _prepare() {
        const needUpdate = await this._aboutToShow(0);
        if (this._destroyed)
            return false;
        // An empty menu is fetched again too: the background load may have
        // failed, or the app filled its menu later.
        if (this._dirty || needUpdate || this._menu.isEmpty())
            await this.refresh();
        if (this._destroyed)
            return false;
        return !this._menu.isEmpty();
    }

    /**
     * The menu was opened some other way (keyboard, or hovering over from
     * another panel menu): bring it up to date unless that just happened.
     */
    onOpened() {
        // Told now, when it really opens, not when we only prepared it.
        this._openSent = true;
        this._event(0, 'opened');
        const recent = GLib.get_monotonic_time() - (this._preparedAt ?? 0) < 1000 * 1000;
        if (!this._preparing && !recent)
            this.prepare().catch(() => {});
    }

    /**
     * Fetch the whole menu and rebuild it. Only one GetLayout is in flight:
     * a call made meanwhile asks for one more fetch after it, and every
     * caller waits for the last.
     */
    refresh() {
        if (this._refreshing) {
            this._refreshAgain = true;
            return this._refreshing;
        }
        this._refreshing = this._refreshLoop().finally(() => {
            this._refreshing = null;
        });
        return this._refreshing;
    }

    async _refreshLoop() {
        let drops = 0;
        do {
            this._refreshAgain = false;
            const stale = await this._refreshOnce(drops < MAX_STALE_DROPS);
            drops = stale ? drops + 1 : 0;
            if (stale)
                this._refreshAgain = true;
        } while (this._refreshAgain && !this._destroyed);
    }

    /** One GetLayout. Returns true if the reply was dropped as stale. */
    async _refreshOnce(mayDrop) {
        // The reply covers every change announced before this point. Later
        // ones mark the menu dirty again or wait in the queues.
        this._dirty = false;
        this._dirtyParents.clear();
        this._pendingProps = [];
        const gen = this._layoutGen;
        let root;
        try {
            root = await this._getLayout(0);
        } catch (e) {
            this._dirty = true;
            debug('GetLayout failed', e.message);
            return false;
        }
        if (this._destroyed)
            return false;
        // A layout signal came while we waited: this reply may predate it.
        if (mayDrop && gen !== this._layoutGen)
            return true;
        const refocus = this._menu.isOpen && focusInside(this._menu.actor);
        this._items.clear();
        this._menu.removeAll();
        this._fill(this._menu, root.children, 0, 0);
        if (refocus && this._menu.isOpen)
            this._menu.actor.navigate_focus(null, St.DirectionType.TAB_FORWARD, false);
        return false;
    }

    async _refreshSubmenu(id) {
        const entry = this._items.get(id);
        if (!entry?.submenu)
            return;
        // Only the newest request for this submenu may fill it.
        const gen = entry.layoutGen = (entry.layoutGen ?? 0) + 1;
        let node;
        try {
            node = await this._getLayout(id);
        } catch {
            return;
        }
        if (this._destroyed || entry.destroyed || entry.layoutGen !== gen)
            return;
        const menu = entry.item.menu;
        const refocus = menu.isOpen && focusInside(menu.actor);
        menu.removeAll();
        this._fill(menu, node.children, entry.depth + 1, id);
        if (refocus && menu.isOpen)
            menu.actor.navigate_focus(null, St.DirectionType.TAB_FORWARD, false);
    }

    _fill(menu, nodes, depth, parentId) {
        const entries = [];
        for (const node of nodes) {
            const entry = this._createItem(node, depth, parentId);
            if (entry) {
                menu.addMenuItem(entry.item);
                entries.push(entry);
            }
        }
        // When some entries carry a check or dot, give the others the same
        // indent so all labels line up.
        if (entries.some(e => e.toggle)) {
            for (const e of entries) {
                if (!e.toggle)
                    e.item.setOrnament(PopupMenu.Ornament.NONE);
            }
        }
    }

    _createItem(node, depth, parentId) {
        // No closure below may use `node` or `p`: that would keep the parsed
        // reply, icon-data bytes included, alive as long as the row.
        const id = node.id;
        const p = node.props;
        const hasChildren = node.children.length > 0;
        const kind = rowKind(p, hasChildren, depth);
        if (!kind || this._rowCount >= LIMITS.MAX_MENU_ITEMS)
            return null;
        const iconData = this._rowCount < MAX_ICON_DATA_ROWS;
        this._rowCount++;

        let item;
        const submenu = kind.startsWith('submenu');
        if (kind === 'separator') {
            item = new PopupMenu.PopupSeparatorMenuItem();
        } else if (submenu) {
            item = new PopupMenu.PopupSubMenuMenuItem('', hasIcon(p));
            this._fill(item.menu, node.children, depth + 1, id);
        } else {
            item = hasIcon(p)
                ? new PopupMenu.PopupImageMenuItem('', null)
                : new PopupMenu.PopupMenuItem('');
        }

        const entry = {
            item, kind, submenu, hasChildren, depth, parentId, iconData,
            toggle: kind.startsWith('item') ? toggleType(p) : '',
            props: storedProps(p),
            destroyed: false,
        };
        this._items.set(id, entry);
        item.connect('destroy', () => {
            entry.destroyed = true;
            this._rowCount--;
            if (this._items.get(id) === entry)
                this._items.delete(id);
        });
        if (submenu)
            this._watchSubmenu(id, entry);
        else if (kind !== 'separator')
            item.connect('activate', () => this._event(id, 'clicked'));
        this._sync(entry, p, true);
        return entry;
    }

    /** Tell the app when a submenu opens, and let it fill an empty one. */
    _watchSubmenu(id, entry) {
        const menu = entry.item.menu;
        menu.connect('open-state-changed', async (_m, open) => {
            if (!open) {
                this._event(id, 'closed');
                return;
            }
            if (entry.justPrepared) {
                entry.justPrepared = false; // The open below already told it.
                return;
            }
            this._event(id, 'opened');
            if (await this._aboutToShow(id))
                this._refreshSubmenu(id);
        });
        // PopupSubMenu.open() does nothing, and emits nothing, while the
        // submenu is empty. Apps that fill submenus on AboutToShow need to be
        // asked first, so wrap open() on this one submenu.
        const open = menu.open.bind(menu);
        menu.open = (...args) => {
            if (menu.isOpen || !menu.isEmpty()) {
                open(...args);
                return;
            }
            if (entry.filling)
                return;
            entry.filling = true;
            this._event(id, 'opened');
            // The submenu is empty, so fetch it whatever AboutToShow says.
            this._aboutToShow(id).then(() => this._refreshSubmenu(id)).then(() => {
                if (this._destroyed || entry.destroyed || !this._menu.isOpen || menu.isEmpty())
                    return;
                entry.justPrepared = true;
                open(...args);
                // open() bails out without emitting when it can't open.
                entry.justPrepared = false;
            }).catch(() => {}).finally(() => {
                entry.filling = false;
            });
        };
    }

    /** Show props `p` on an existing row of the same kind. */
    _sync(entry, p, iconChanged) {
        if (entry.kind === 'separator')
            return;
        const item = entry.item;
        item.label.text = stripMnemonic(p.label ?? '');
        item.setSensitive(p.enabled !== false);
        // Plain text for screen readers, like the label.
        setAccessibleDescription(item, p['accessible-desc'] ?? '');
        if (entry.toggle) {
            const mark = entry.toggle === 'checkmark' ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.DOT;
            let ornament = PopupMenu.Ornament.NONE;
            if (p['toggle-state'] === 1)
                ornament = mark;
            else if (p['toggle-state'] === -1 && MIXED_ORNAMENT !== undefined)
                ornament = MIXED_ORNAMENT;
            item.setOrnament(ornament);
        }
        if (iconChanged && hasIcon(p))
            this._showIcon(entry, p);
    }

    _showIcon(entry, p) {
        // Rows past the first few ignore icon-data and use icon-name.
        const data = entry.iconData ? p['icon-data'] : null;
        if (data === true)
            return; // Unchanged icon-data, which wins over icon-name.
        const themed = isIconName(p['icon-name']) ? new Gio.ThemedIcon({name: p['icon-name']}) : null;
        // dbusmenu defines icon-data as PNG. iconFromBytes checks the size
        // it claims before St decodes it, in St's worker thread. The bytes
        // are copied, so the icon does not keep the D-Bus reply alive.
        const gicon = data
            ? iconFromBytes(data.get_data(), {maxSide: ICON_DATA_MAX_SIDE, allowSvg: false})
            : null;
        setItemIcon(entry.item, gicon ?? themed);
    }

    destroy() {
        this._destroyed = true;
        this._updater.cancel();
        this._conn.signal_unsubscribe(this._signalId);
        this._menu.disconnect(this._openId);
        this._items.clear();
        this._dirtyParents.clear();
        this._pendingProps = [];
    }
}
