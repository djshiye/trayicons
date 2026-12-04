// SPDX-License-Identifier: GPL-2.0-or-later
// Our own org.kde.StatusNotifierWatcher: the registry apps announce their
// tray icons to. It also tracks app restarts ("spawn" handling): an icon is
// dropped the moment its app leaves the bus, and accepted again as soon as the
// app re-registers, keeping its saved position and visibility.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import {EventEmitter} from 'resource:///org/gnome/shell/misc/signals.js';

import {
    WATCHER_BUS_NAME, WATCHER_OBJECT_PATH, WatcherXml, DEFAULT_ITEM_PATH,
    AYATANA_ITEM_PREFIX, ITEM_INTERFACE,
} from './interfaces.js';
import {StatusNotifierItem} from './statusNotifierItem.js';
import {LIMITS, isBusName, isObjectPath, debug, warn} from './util.js';

const DBUS = 'org.freedesktop.DBus';

const MAX_ITEMS_PER_APP = 8;                // per process or app, pending included
const MAX_INTROSPECT_BYTES = 64 * 1024;     // real documents are a few KiB
const RESCAN_INTERVAL_MS = 30 * 1000;
const MAX_CGROUP_BYTES = 4096;

// Registrations allowed per second, and in one burst: per sender, and in
// all. Each one costs a few calls to the app and maybe a new button.
const SENDER_RATE = 4;
const SENDER_BURST = 8;
const GLOBAL_RATE = 20;
const GLOBAL_BURST = 40;
const MAX_BUCKETS = 1024;   // senders tracked at once; full buckets go first

/** A token bucket: {tokens, time}. Refill it up to `now` (us). */
function refill(bucket, rate, burst, now) {
    bucket.tokens = Math.min(burst, bucket.tokens + (now - bucket.time) * rate / 1e6);
    bucket.time = now;
}

// The systemd units apps are launched in name the app's desktop id (see
// systemd.io/DESKTOP_ENVIRONMENTS): app-<launcher>-<id>-<digits>.scope and
// app-<launcher>-<id>@<anything>.service from launchers such as GNOME Shell
// and Flatpak, app-<id>@<anything>.service from systemd's autostart
// generator, and snap.<name>.<app>-<uuid>.scope or .service from snapd,
// whose desktop id is <name>_<app>.
const LAUNCHER = '(?:gnome|flatpak|kde|xfce|cinnamon|mate|budgie|lxqt)';
const APP_UNIT_RES = [
    new RegExp(`^app-${LAUNCHER}-(.+)-\\d+\\.scope$`),
    new RegExp(`^app-${LAUNCHER}-([^@]+)@[^@]*\\.service$`),
    /^app-([^@]+)@[^@]*\.service$/,
];
const SNAP_UNIT_RE = /^snap\.([a-z0-9][a-z0-9_-]*)\.([A-Za-z0-9][A-Za-z0-9-]*?)(?:-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.scope|\.service)$/;
const DESKTOP_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,250}$/;

/**
 * The desktop app id that the text of /proc/<pid>/cgroup names, or null.
 * Only the cgroup v2 line counts; its last part is the process's unit.
 */
export function appIdFromCgroup(text) {
    const line = text.split('\n').find(l => l.startsWith('0::'));
    if (!line)
        return null;
    const unit = line.slice(line.lastIndexOf('/') + 1);
    let id = null;
    for (const re of APP_UNIT_RES) {
        const m = re.exec(unit);
        if (m) {
            id = m[1];
            break;
        }
    }
    if (id === null) {
        const m = SNAP_UNIT_RE.exec(unit);
        if (m)
            id = `${m[1]}_${m[2]}`;
    }
    if (id === null)
        return null;
    // systemd writes "-" and other special characters as \xNN.
    id = id.replace(/\\x([0-9a-fA-F]{2})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
    return DESKTOP_ID_RE.test(id) ? id : null;
}

/** Read at most `max` bytes from the start of a file, off the main thread. */
function readHead(file, max, cancellable) {
    return new Promise((resolve, reject) => {
        file.read_async(GLib.PRIORITY_DEFAULT, cancellable, (f, res) => {
            let stream;
            try {
                stream = f.read_finish(res);
            } catch (e) {
                reject(e);
                return;
            }
            stream.read_bytes_async(max, GLib.PRIORITY_DEFAULT, cancellable, (s, res2) => {
                try {
                    resolve(s.read_bytes_finish(res2));
                } catch (e) {
                    reject(e);
                }
                s.close_async(GLib.PRIORITY_DEFAULT, null, (s2, res3) => {
                    try {
                        s2.close_finish(res3);
                    } catch {}
                });
            });
        });
    });
}

/**
 * Thrown by the StatusNotifierWatcher constructor when another tray
 * extension in this shell already serves the watcher. A watcher that threw
 * leaves nothing behind.
 */
export class WatcherInUseError extends Error {
    constructor() {
        super('Another tray extension (probably AppIndicator) already serves ' +
            'org.kde.StatusNotifierWatcher in this shell');
        this.name = 'WatcherInUseError';
    }
}

/**
 * Signals:
 *   'item-added' (StatusNotifierItem)
 *   'item-removed' (StatusNotifierItem)
 *   'name-lost' ()  another program holds the watcher name and won't give it up
 */
export class StatusNotifierWatcher extends EventEmitter {
    constructor() {
        super();
        this._conn = Gio.DBus.session;
        this._items = new Map();    // uniqueKey -> StatusNotifierItem
        // uniqueKey -> {owner, name, pid, appId, gone, item, retry} for items
        // being set up
        this._pending = new Map();
        // Registration rate limits: sender -> bucket, and one for everyone.
        this._buckets = new Map();
        this._globalBucket = {tokens: GLOBAL_BURST, time: GLib.get_monotonic_time()};
        this._goneIds = new Map();  // item -> its 'gone' handler id
        this._cancellable = new Gio.Cancellable();
        this._lastScan = null;      // monotonic time (us) of the last bus scan

        // Export first: if it fails, nothing else has been set up yet.
        this._dbusImpl = Gio.DBusExportedObject.wrapJSObject(WatcherXml, this);
        try {
            this._dbusImpl.export(this._conn, WATCHER_OBJECT_PATH);
        } catch (e) {
            this._dbusImpl = null;
            // Another tray extension in this shell already serves the
            // watcher on the connection we share with it.
            // (extension.js reports it, once.)
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS))
                throw e;
            throw new WatcherInUseError();
        }

        // One subscription for every app leaving the bus (cheaper than one
        // name watch per item).
        this._ownerChangedId = this._conn.signal_subscribe(DBUS, DBUS,
            'NameOwnerChanged', '/org/freedesktop/DBus', null,
            Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _sig, params) => {
                const [name, oldOwner, newOwner] = params.deepUnpack();
                if (oldOwner && !newOwner) {
                    // Unique names are never reused, so its allowance can go.
                    this._buckets.delete(name);
                    this._onNameVanished(name);
                }
            });

        // Take the name from a watcher that allows it, but never allow it
        // ourselves: whoever took it could hijack every app's registration,
        // or take it and give it back to make us rescan the bus.
        this._ownId = Gio.bus_own_name_on_connection(this._conn, WATCHER_BUS_NAME,
            Gio.BusNameOwnerFlags.REPLACE,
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

        // Cheap checks first: junk calls must not use up the shared
        // allowance that real apps need. A unique name that is not the
        // caller's would be refused later anyway (see _addItem).
        if (!isBusName(busName) || !isObjectPath(path) ||
            (busName.startsWith(':') && busName !== sender)) {
            invocation.return_dbus_error('org.freedesktop.DBus.Error.InvalidArgs',
                'Invalid StatusNotifierItem service');
            return;
        }

        if (!this._takeToken(sender)) {
            invocation.return_dbus_error('org.freedesktop.DBus.Error.LimitsExceeded',
                'Too many StatusNotifierItem registrations, try again later');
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

    /** Spend one registration from the sender's and the global allowance. */
    _takeToken(sender) {
        const now = GLib.get_monotonic_time();
        refill(this._globalBucket, GLOBAL_RATE, GLOBAL_BURST, now);
        let bucket = this._buckets.get(sender);
        if (bucket) {
            refill(bucket, SENDER_RATE, SENDER_BURST, now);
        } else {
            if (this._buckets.size >= MAX_BUCKETS)
                this._pruneBuckets(now);
            // Still full: a flood of fresh senders shares the global limit.
            bucket = {tokens: SENDER_BURST, time: now};
            if (this._buckets.size < MAX_BUCKETS)
                this._buckets.set(sender, bucket);
        }
        if (bucket.tokens < 1 || this._globalBucket.tokens < 1)
            return false;
        bucket.tokens--;
        this._globalBucket.tokens--;
        return true;
    }

    /** Forget senders whose allowance has refilled: they are as new. */
    _pruneBuckets(now) {
        for (const [sender, bucket] of this._buckets) {
            refill(bucket, SENDER_RATE, SENDER_BURST, now);
            if (bucket.tokens >= SENDER_BURST)
                this._buckets.delete(sender);
        }
    }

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
        // Registering again tells us the app (re)exported the item, maybe
        // after removing it: read it afresh instead of keeping old state.
        const existing = this._items.get(uniqueKey);
        if (existing) {
            existing.reload();
            return;
        }
        const pending = this._pending.get(uniqueKey);
        if (pending) {
            // The one being set up is already doomed (its app hid the item
            // and showed it again): try again once it has been dropped.
            // Only the latest request is kept, so this can't pile up.
            if (pending.gone)
                pending.retry = [name, path, sender];
            return;
        }
        if (this._items.size + this._pending.size >= LIMITS.MAX_ITEMS) {
            warn(`too many tray items, ignoring ${uniqueKey}`);
            return;
        }

        // Reserve the slot at once, so a vanishing owner is noticed while
        // the item is set up (see _onNameVanished).
        const entry = {owner, name, pid: null, appId: null, gone: false, item: null, retry: null};
        this._pending.set(uniqueKey, entry);
        const drop = (item = null) => {
            item?.destroy();
            if (this._pending.get(uniqueKey) === entry)
                this._pending.delete(uniqueKey);
            if (entry.retry && !this._destroyed)
                this._addItem(...entry.retry);
        };

        // One app can't take every slot, however many connections it opens:
        // count by process, and by installed app once that is known.
        entry.pid = await this._pidFor(owner);
        if (this._destroyed || entry.gone || this._tooMany(entry)) {
            drop();
            return;
        }
        const app = await this._appFor(entry.pid);
        entry.appId = app?.get_id() ?? null;
        if (this._destroyed || entry.gone || this._tooMany(entry)) {
            drop();
            return;
        }

        const item = new StatusNotifierItem(this._conn, owner, path, name, app);
        // Kept on the entry so destroy() can stop it while it loads.
        entry.item = item;
        try {
            await item.init();
        } catch (e) {
            debug(`could not load ${uniqueKey}:`, e.message);
            drop(item);
            return;
        }
        // The app may have left while it was loading: unique names never
        // come back, so adding it now would leave a dead icon.
        if (this._destroyed || entry.gone) {
            drop(item);
            return;
        }
        item.pid = entry.pid;
        item.appId = entry.appId;

        // Two running apps may look alike (same generic Id and no title):
        // give the second one its own key so settings apply to one app only.
        const base = item.baseKey();
        // An old item with that key may be a leftover of the same app whose
        // connection is already gone (its NameOwnerChanged is still on the
        // way): drop it so the new one keeps the plain key and its settings.
        // A live one stays; one process may own two icons.
        for (const old of [...this._items.values()]) {
            if (old.key !== base)
                continue;
            if (!await this._hasOwner(old.busName))
                this._removeItem(old);
        }
        if (this._destroyed || entry.gone) {
            drop(item);
            return;
        }
        this._pending.delete(uniqueKey);
        const taken = new Set([...this._items.values()].map(i => i.key));
        let key = base;
        for (let n = 2; taken.has(key); n++)
            key = `${base}#${n}`;
        item.key = key;

        this._items.set(uniqueKey, item);
        // The app removed the item but stayed on the bus.
        this._goneIds.set(item, item.connect('gone', () => this._removeItem(item)));
        debug(`added ${item.key} (${uniqueKey})`);
        this._emitDBus('StatusNotifierItemRegistered', uniqueKey);
        this.emit('item-added', item);
    }

    /**
     * Whether the app behind a pending entry already has its share of items.
     * Items count as the same app's when they share a process, an installed
     * app, or a connection (when the process could not be found).
     */
    _tooMany(entry) {
        const same = e => e !== entry && (e.owner === entry.owner ||
            (entry.pid !== null && e.pid === entry.pid) ||
            (entry.appId !== null && e.appId === entry.appId));
        const items = [...this._items.values()].map(i => ({owner: i.busName, pid: i.pid, appId: i.appId}));
        const own = [...items, ...this._pending.values()].filter(same).length;
        if (own < MAX_ITEMS_PER_APP)
            return false;
        debug(`too many tray items from ${entry.owner} (pid ${entry.pid}), ignoring one`);
        return true;
    }

    /** Whether a unique name is still on the bus (true when unsure). */
    async _hasOwner(name) {
        try {
            const reply = await this._callAsync(DBUS, '/org/freedesktop/DBus', DBUS,
                'NameHasOwner', new GLib.Variant('(s)', [name]), '(b)');
            return reply.get_child_value(0).get_boolean();
        } catch {
            return true;
        }
    }

    /** The process id behind a bus connection, or null. */
    async _pidFor(uniqueName) {
        try {
            const reply = await this._callAsync(DBUS, '/org/freedesktop/DBus', DBUS,
                'GetConnectionUnixProcessID', new GLib.Variant('(s)', [uniqueName]), '(u)');
            const pid = reply.get_child_value(0).get_uint32();
            return pid > 0 ? pid : null;
        } catch {
            return null;
        }
    }

    /**
     * The installed app (Shell.App) behind a process, or null. It is
     * found from the systemd unit the process was launched in, so it is the
     * same on every launch and needs no open window. A Flatpak app's D-Bus
     * proxy runs in the app's own unit.
     */
    async _appFor(pid) {
        if (pid === null)
            return null;
        try {
            const bytes = await readHead(Gio.File.new_for_path(`/proc/${pid}/cgroup`),
                MAX_CGROUP_BYTES, this._cancellable);
            const id = appIdFromCgroup(new TextDecoder().decode(bytes.toArray()));
            if (!id)
                return null;
            const appSystem = Shell.AppSystem.get_default();
            // Launchers drop the ".desktop" suffix, but an app id may end in
            // it too (the Flatpak org.telegram.desktop), so try both.
            const app = appSystem.lookup_app(`${id}.desktop`) ??
                (id.endsWith('.desktop') ? appSystem.lookup_app(id) : null);
            // Only apps with a .desktop file: a window-backed one has no
            // lasting id or name.
            return app?.get_app_info() ? app : null;
        } catch {
            return null;
        }
    }

    _removeItem(item) {
        // Only the item we hold under that key, and only once.
        if (this._items.get(item.uniqueKey) !== item)
            return;
        this._items.delete(item.uniqueKey);
        const goneId = this._goneIds.get(item);
        this._goneIds.delete(item);
        if (goneId)
            item.disconnect(goneId);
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
        // Items still loading are dropped once they finish.
        for (const entry of this._pending.values()) {
            if (unique ? entry.owner === name : entry.name === name)
                entry.gone = true;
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
        // look for items that already exist on the bus. A scan talks to
        // every program on the bus, so later acquisitions rescan only if the
        // last scan was a while ago.
        const now = GLib.get_monotonic_time();
        if (this._lastScan !== null && now - this._lastScan < RESCAN_INTERVAL_MS * 1000) {
            debug('skipping rescan');
            return;
        }
        this._lastScan = now;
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
        const reply = await this._callAsync(name, path,
            'org.freedesktop.DBus.Introspectable', 'Introspect', null, '(s)');
        // The XML is parsed on the main thread, and a deeply nested document
        // crashes the shell when it is freed: check the size before reading.
        // This also bounds the number of child nodes.
        const xml = reply.get_child_value(0);
        if (xml.get_size() > MAX_INTROSPECT_BYTES)
            throw new Error(`introspection data of ${name} is too large`);
        return Gio.DBusNodeInfo.new_for_xml(xml.unpack());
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
        // Items still loading would otherwise outlive the watcher.
        for (const entry of this._pending.values()) {
            entry.gone = true;
            entry.retry = null;
            entry.item?.destroy();
        }
        this._pending.clear();
        if (this._ownId)
            Gio.bus_unown_name(this._ownId);
        this._ownId = 0;
        this._conn.signal_unsubscribe(this._ownerChangedId);
        this._dbusImpl?.unexport();
        this._dbusImpl = null;
    }
}
