// SPDX-License-Identifier: GPL-2.0-or-later
// Our own org.kde.StatusNotifierWatcher: the registry apps announce their
// tray icons to. It also tracks app restarts ("spawn" handling): an icon is
// dropped the moment its app leaves the bus, and accepted again as soon as the
// app re-registers, keeping its saved position and visibility.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {EventEmitter} from 'resource:///org/gnome/shell/misc/signals.js';

import {
    WATCHER_BUS_NAME, WATCHER_OBJECT_PATH, WatcherXml, DEFAULT_ITEM_PATH,
    AYATANA_ITEM_PREFIX, ITEM_INTERFACE,
} from './interfaces.js';
import {StatusNotifierItem} from './statusNotifierItem.js';
import {LIMITS, isBusName, isObjectPath, debug, warn} from './util.js';

const DBUS = 'org.freedesktop.DBus';

/**
 * Signals:
 *   'item-added' (StatusNotifierItem)
 *   'item-removed' (StatusNotifierItem)
 *   'name-lost' ()  another program took over the watcher name
 */
export class StatusNotifierWatcher extends EventEmitter {
    constructor() {
        super();
        this._conn = Gio.DBus.session;
        this._items = new Map();    // uniqueKey -> StatusNotifierItem
        this._pending = new Set();  // uniqueKeys being initialised
        this._cancellable = new Gio.Cancellable();

        this._dbusImpl = Gio.DBusExportedObject.wrapJSObject(WatcherXml, this);
        this._dbusImpl.export(this._conn, WATCHER_OBJECT_PATH);

        // One subscription for every app leaving the bus (cheaper than one
        // name watch per item).
        this._ownerChangedId = this._conn.signal_subscribe(DBUS, DBUS,
            'NameOwnerChanged', '/org/freedesktop/DBus', null,
            Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _sig, params) => {
                const [name, oldOwner, newOwner] = params.deepUnpack();
                if (oldOwner && !newOwner)
                    this._onNameVanished(name);
            });

        this._ownId = Gio.bus_own_name_on_connection(this._conn, WATCHER_BUS_NAME,
            Gio.BusNameOwnerFlags.ALLOW_REPLACEMENT | Gio.BusNameOwnerFlags.REPLACE,
            () => this._onNameAcquired(),
            () => this._onNameLost());
    }

    get items() {
        return [...this._items.values()];
    }

    // ---- D-Bus interface (called through wrapJSObject) -----------------

    RegisterStatusNotifierItemAsync([service], invocation) {
        const sender = invocation.get_sender();
        let busName, path;

        if (typeof service === 'string' && service.startsWith('/')) {
            // Ayatana style: the argument is an object path on the caller.
            busName = sender;
            path = service;
        } else {
            busName = service;
            path = DEFAULT_ITEM_PATH;
        }

        if (!isBusName(busName) || !isObjectPath(path)) {
            invocation.return_dbus_error('org.freedesktop.DBus.Error.InvalidArgs',
                'Invalid StatusNotifierItem service');
            return;
        }

        invocation.return_value(null);
        this._addItem(busName, path, sender);
    }

    RegisterStatusNotifierHostAsync(_params, invocation) {
        // The shell is the only host; accept politely.
        invocation.return_value(null);
    }

    get RegisteredStatusNotifierItems() {
        return [...this._items.values()].map(i => `${i.busName}${i.objectPath}`);
    }

    get IsStatusNotifierHostRegistered() {
        return true;
    }

    get ProtocolVersion() {
        return 0;
    }

    // ---- Registration ---------------------------------------------------

    async _resolveOwner(name) {
        if (name.startsWith(':'))
            return name;
        const reply = await new Promise((resolve, reject) => {
            this._conn.call(DBUS, '/org/freedesktop/DBus', DBUS, 'GetNameOwner',
                new GLib.Variant('(s)', [name]), new GLib.VariantType('(s)'),
                Gio.DBusCallFlags.NONE, LIMITS.DBUS_TIMEOUT_MS, this._cancellable,
                (c, res) => {
                    try {
                        resolve(c.call_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
        });
        return reply.deepUnpack()[0];
    }

    async _addItem(name, path, sender = null) {
        let owner;
        try {
            owner = await this._resolveOwner(name);
        } catch (e) {
            debug(`ignoring ${name}${path}: no owner`, e.message);
            return;
        }
        // An app may only register items it owns (or a name it owns).
        if (sender && owner !== sender) {
            debug(`ignoring ${name}${path}: registered by ${sender}, owned by ${owner}`);
            return;
        }

        const uniqueKey = `${owner}${path}`;
        if (this._items.has(uniqueKey) || this._pending.has(uniqueKey))
            return;
        if (this._items.size + this._pending.size >= LIMITS.MAX_ITEMS) {
            warn(`too many tray items, ignoring ${uniqueKey}`);
            return;
        }

        this._pending.add(uniqueKey);
        const item = new StatusNotifierItem(this._conn, owner, path, name);
        try {
            await item.init();
        } catch (e) {
            debug(`could not load ${uniqueKey}:`, e.message);
            item.destroy();
            this._pending.delete(uniqueKey);
            return;
        }
        this._pending.delete(uniqueKey);

        if (this._destroyed) {
            item.destroy();
            return;
        }

        this._items.set(uniqueKey, item);
        debug(`added ${item.key} (${uniqueKey})`);
        this._emitDBus('StatusNotifierItemRegistered', uniqueKey);
        this.emit('item-added', item);
    }

    _removeItem(item) {
        if (!this._items.delete(item.uniqueKey))
            return;
        debug(`removed ${item.key} (${item.uniqueKey})`);
        this._emitDBus('StatusNotifierItemUnregistered', item.uniqueKey);
        this.emit('item-removed', item);
        item.destroy();
    }

    _onNameVanished(name) {
        // A unique name going away means the whole app left; a well-known
        // name going away only retires the items registered under it.
        const unique = name.startsWith(':');
        for (const item of [...this._items.values()]) {
            if (unique ? item.busName === name : item.registeredName === name)
                this._removeItem(item);
        }
    }

    _emitDBus(signal, value) {
        try {
            this._dbusImpl.emit_signal(signal, new GLib.Variant('(s)', [value]));
        } catch (e) {
            debug('emit failed', e.message);
        }
    }

    // ---- Bus name ownership --------------------------------------------

    _onNameAcquired() {
        debug('watcher name acquired');
        try {
            this._dbusImpl.emit_signal('StatusNotifierHostRegistered', null);
        } catch {}
        // Apps normally re-register when a watcher appears. Some don't, so
        // look for items that already exist on the bus.
        this._scanExisting().catch(e => debug('scan failed', e.message));
    }

    _onNameLost() {
        if (this._destroyed)
            return;
        warn('another program owns org.kde.StatusNotifierWatcher. ' +
            'If the AppIndicator extension is enabled, turn it off.');
        this.emit('name-lost');
    }

    _callAsync(dest, path, iface, method, params, type) {
        return new Promise((resolve, reject) => {
            this._conn.call(dest, path, iface, method, params,
                type ? new GLib.VariantType(type) : null,
                Gio.DBusCallFlags.NO_AUTO_START, 800, this._cancellable,
                (c, res) => {
                    try {
                        resolve(c.call_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    async _introspect(name, path) {
        const [xml] = (await this._callAsync(name, path,
            'org.freedesktop.DBus.Introspectable', 'Introspect', null, '(s)')).deepUnpack();
        return Gio.DBusNodeInfo.new_for_xml(xml);
    }

    async _scanName(name) {
        const found = [];
        try {
            const node = await this._introspect(name, DEFAULT_ITEM_PATH);
            if (node.lookup_interface(ITEM_INTERFACE))
                found.push(DEFAULT_ITEM_PATH);
        } catch {}
        try {
            const node = await this._introspect(name, AYATANA_ITEM_PREFIX);
            for (const child of node.nodes.slice(0, 8)) {
                const path = `${AYATANA_ITEM_PREFIX}/${child.path}`;
                if (isObjectPath(path))
                    found.push(path);
            }
        } catch {}
        for (const path of found)
            this._addItem(name, path);
    }

    async _scanExisting() {
        const [names] = (await this._callAsync(DBUS, '/org/freedesktop/DBus', DBUS,
            'ListNames', null, '(as)')).deepUnpack();
        const self = this._conn.get_unique_name();
        const queue = names.filter(n => n.startsWith(':') && n !== self);

        // A few at a time, so a slow app can't stall the rest.
        const workers = Array.from({length: 6}, async () => {
            while (queue.length && !this._destroyed)
                await this._scanName(queue.shift());
        });
        await Promise.all(workers);
    }

    destroy() {
        this._destroyed = true;
        this._cancellable.cancel();
        for (const item of [...this._items.values()])
            this._removeItem(item);
        if (this._ownId)
            Gio.bus_unown_name(this._ownId);
        this._ownId = 0;
        this._conn.signal_unsubscribe(this._ownerChangedId);
        this._dbusImpl.unexport();
        this._dbusImpl = null;
    }
}
