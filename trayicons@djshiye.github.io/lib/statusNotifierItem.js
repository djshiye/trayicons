// SPDX-License-Identifier: GPL-2.0-or-later
// A client-side view of one org.kde.StatusNotifierItem published by an app.
//
// We talk to the app with plain Gio.DBusConnection calls instead of a
// Gio.DBusProxy: many tray apps never emit PropertiesChanged, so a proxy's
// property cache would go stale. Instead we listen for the item's New*
// signals and re-read the properties, coalescing bursts into a single call.
//
// Replies are read lazily and type-checked value by value: nothing an app
// sends is converted to JavaScript wholesale, so a malformed reply can't
// crash the shell. Reads are also rate-limited, and an app whose replies are
// huge is read less and less often, so it can't keep the shell busy.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';

import {EventEmitter} from 'resource:///org/gnome/shell/misc/signals.js';

import {ITEM_INTERFACE, ITEM_PROPERTIES} from './interfaces.js';
import {
    LIMITS, Debouncer, cleanString, stripMarkup, isObjectPath, isIconName,
    isImagePath, isUnknownMethod, isPeerGone, debug, warn,
} from './util.js';

// Electron and Chromium give every app the same generic Id, so the Id alone
// can't tell two apps apart (or keep their order and visibility settings).
const GENERIC_ID_RE = /^(chrome_status_icon_\d+|electron.*|qt_?tray.*|tray_?icon.*|\d+)$/i;
// Well-known names that embed a process id change on every launch.
const PID_NAME_RE = /^org\.(kde|freedesktop)\.StatusNotifierItem-\d+-\d+$/;

const MAX_STRING_BYTES = 64 * 1024;
const MAX_PROPERTIES = 64;
const MAX_KEY_BYTES = 64;               // property names are short words
const MAX_INTROSPECT_BYTES = 16 * 1024; // a tray item's XML is a few KiB
const MAX_PIXMAP_BYTES = 4 * 1024 * 1024;   // kept per pixmap property
const PIXMAP_TARGET_SIDE = 64;              // a tray icon is drawn at about this size

// How often an app can make us read its properties. GetAll is never started
// sooner than MIN_FETCH_INTERVAL_MS after the last one. An app whose reply
// breaks the bounds (over MAX_REPLY_BYTES, too many entries, a huge key) is
// read BACKOFF_MS later instead, doubling while it keeps it up. Real items,
// even with 256x256 pixmaps in several sizes, stay far below MAX_REPLY_BYTES.
const MIN_FETCH_INTERVAL_MS = 250;
const MAX_REPLY_BYTES = 2 * 1024 * 1024;
const BACKOFF_MS = 10 * 1000;
const MAX_BACKOFF_MS = 60 * 1000;
// NewStatus carries its value: apply the latest one after this short pause.
const STATUS_DELAY_MS = 100;

// Errors that mean the item's object is no longer there: the app unexported
// it (GDBus and libdbus answer UnknownMethod for an unknown path), or the
// connection is gone. A timeout or an app error is not one of them.
const GONE_ERRORS = new Set([
    'org.freedesktop.DBus.Error.UnknownObject',
    'org.freedesktop.DBus.Error.UnknownInterface',
    'org.freedesktop.DBus.Error.UnknownMethod',
    'org.freedesktop.DBus.Error.ServiceUnknown',
    'org.freedesktop.DBus.Error.NameHasNoOwner',
]);

function isCancelled(e) {
    return !!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
}

function isTimeout(e) {
    return !!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.TIMED_OUT);
}

function isObjectGone(e) {
    if (!(e instanceof GLib.Error) || !Gio.DBusError.is_remote_error(e))
        return false;
    return GONE_ERRORS.has(Gio.DBusError.get_remote_error(e));
}

const T = {
    s: new GLib.VariantType('s'),
    o: new GLib.VariantType('o'),
    b: new GLib.VariantType('b'),
    pixmaps: new GLib.VariantType('a(iiay)'),
    tooltip: new GLib.VariantType('(sa(iiay)ss)'),
};

const WANTED = new Set(ITEM_PROPERTIES);
const PIXMAP_PROPS = new Set(['IconPixmap', 'AttentionIconPixmap', 'OverlayIconPixmap']);

function readString(v) {
    if (!v.is_of_type(T.s) && !v.is_of_type(T.o))
        return '';
    if (v.get_size() > MAX_STRING_BYTES)
        return '';
    return v.unpack();
}

/**
 * a(iiay) -> [[w, h, GLib.Bytes]], only well-formed and reasonably sized.
 * An app may send many sizes; a tray icon needs one, so keep the smallest
 * one that is big enough (PIXMAP_TARGET_SIDE) and the largest smaller one
 * (a fallback if the other is dropped), within MAX_PIXMAP_BYTES in all.
 * Kept data is copied into fresh Bytes: otherwise each one would keep the
 * whole reply it came from alive.
 */
function readPixmaps(v) {
    if (!v.is_of_type(T.pixmaps))
        return [];
    const found = [];
    const n = Math.min(v.n_children(), LIMITS.MAX_PIXMAPS);
    for (let i = 0; i < n; i++) {
        const px = v.get_child_value(i);
        const w = px.get_child_value(0).get_int32();
        const h = px.get_child_value(1).get_int32();
        if (w <= 0 || h <= 0 || w > LIMITS.MAX_PIXMAP_SIDE || h > LIMITS.MAX_PIXMAP_SIDE)
            continue;
        const data = px.get_child_value(2);
        if (data.n_children() !== w * h * 4)
            continue;
        found.push([w, h, data]);
    }
    found.sort((a, b) => a[0] - b[0]);
    const big = found.find(p => p[0] >= PIXMAP_TARGET_SIDE);
    const small = found.filter(p => p[0] < PIXMAP_TARGET_SIDE).pop();
    const out = [];
    let total = 0;
    for (const p of [small, big]) {
        if (!p)
            continue;
        const size = p[0] * p[1] * 4;
        if (total + size > MAX_PIXMAP_BYTES)
            continue;
        total += size;
        out.push([p[0], p[1], new GLib.Bytes(p[2].get_data_as_bytes().toArray())]);
    }
    return out;
}

function readProperty(name, v) {
    if (PIXMAP_PROPS.has(name))
        return readPixmaps(v);
    switch (name) {
    case 'ToolTip':
        // (icon name, icon pixmaps, title, text): the pixmaps are never read.
        if (!v.is_of_type(T.tooltip))
            return null;
        return {
            title: readString(v.get_child_value(2)),
            text: readString(v.get_child_value(3)),
        };
    case 'ItemIsMenu':
        return v.is_of_type(T.b) ? v.get_boolean() : false;
    default:
        return readString(v);
    }
}

/**
 * Read the properties we use from an a{sv}, bounded and type-checked.
 * Returns [properties, whether the dict broke the bounds].
 */
function readProperties(dict) {
    const out = {};
    const total = dict.n_children();
    let abusive = total > MAX_PROPERTIES;
    const n = Math.min(total, MAX_PROPERTIES);
    for (let i = 0; i < n; i++) {
        const entry = dict.get_child_value(i);
        // Check a key's size before turning it into a JS string.
        const key = entry.get_child_value(0);
        if (key.get_size() > MAX_KEY_BYTES) {
            abusive = true;
            continue;
        }
        const name = key.unpack();
        if (WANTED.has(name))
            out[name] = readProperty(name, entry.get_child_value(1).get_variant());
    }
    return [out, abusive];
}

/** How long an error's message is: for D-Bus errors, the app wrote it. */
function errorSize(e) {
    const m = e?.message;
    return typeof m === 'string' ? m.length : 0;
}

function pixmapsEqual(a, b) {
    if (a.length !== b.length)
        return false;
    return a.every(([w, h, bytes], i) =>
        w === b[i][0] && h === b[i][1] && bytes.equal(b[i][2]));
}

/**
 * Convert the spec's ARGB32 (network byte order) pixmaps into a GdkPixbuf,
 * choosing the smallest pixmap that is at least `wanted` pixels wide.
 */
export function pixmapsToPixbuf(pixmaps, wanted) {
    if (!Array.isArray(pixmaps) || pixmaps.length === 0)
        return null;

    const sorted = [...pixmaps].sort((a, b) => a[0] - b[0]);
    const [w, h, bytes] = sorted.find(p => p[0] >= wanted) ?? sorted[sorted.length - 1];
    const data = bytes.toArray();
    if (data.length !== w * h * 4)
        return null;

    const rgba = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i += 4) {
        rgba[i] = data[i + 1];     // R
        rgba[i + 1] = data[i + 2]; // G
        rgba[i + 2] = data[i + 3]; // B
        rgba[i + 3] = data[i];     // A
    }
    const pixbuf = GdkPixbuf.Pixbuf.new_from_bytes(new GLib.Bytes(rgba),
        GdkPixbuf.Colorspace.RGB, true, 8, w, h, w * 4);
    // Some apps only send one large image: shrink it here, once, rather
    // than keep a big texture for a small icon.
    if (wanted > 0 && Math.max(w, h) > wanted) {
        const k = wanted / Math.max(w, h);
        return pixbuf.scale_simple(Math.max(1, Math.round(w * k)),
            Math.max(1, Math.round(h * k)), GdkPixbuf.InterpType.BILINEAR);
    }
    return pixbuf;
}

/**
 * Signals:
 *   'changed' (what: 'icon'|'title'|'status'|'tooltip'|'menu')
 *   'gone' ()  the app removed the item but may still be on the bus;
 *              emitted at most once, never after destroy()
 *   'destroy'
 */
export class StatusNotifierItem extends EventEmitter {
    /**
     * @param {Gio.DBusConnection} connection
     * @param {string} busName  the app's unique bus name, e.g. ":1.42"
     * @param {string} objectPath
     * @param {string} registeredName  the name the app registered with
     * @param {?object} app  the Shell.App (with a .desktop file) running this
     *   item, if known
     */
    constructor(connection, busName, objectPath, registeredName, app = null) {
        super();
        this._conn = connection;
        this.busName = busName;
        this.objectPath = objectPath;
        this.registeredName = registeredName;
        this.app = app;
        this.key = '';
        // Set by the watcher: who the item counts against (see _tooMany).
        this.pid = null;
        this.appId = null;
        this.props = {};
        this._raw = {};             // the properties as last read, unchecked
        this._destroyed = false;
        this._activateUnsupported = false;
        this._tokenUnsupported = false;
        this._objectGone = false;   // a read found the object missing
        // Bumped by reload(): a read that started earlier may have hit the
        // object while the app had it unexported.
        this._generation = 0;
        // Cancelled by destroy(), so no call outlives the item.
        this._cancellable = new Gio.Cancellable();
        this._goneEmitted = false;
        this._refreshing = false;
        this._refreshAgain = false;
        this._refresher = new Debouncer(60, () => this._refresh());
        this._nextFetch = 0;        // monotonic time (us) the next read may start
        this._fetchTimerId = 0;
        this._backoffMs = 0;
        this._warnedAbuse = false;
        this._newStatus = null;
        this._statusDebouncer = new Debouncer(STATUS_DELAY_MS, () => this._applyNewStatus());

        this._signalId = this._conn.signal_subscribe(busName, ITEM_INTERFACE,
            null, objectPath, null, Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, signal, params) => this._onSignal(signal, params));
        this._propsSignalId = this._conn.signal_subscribe(busName,
            'org.freedesktop.DBus.Properties', 'PropertiesChanged', objectPath,
            ITEM_INTERFACE, Gio.DBusSignalFlags.NONE,
            () => this._scheduleRefresh());
    }

    /**
     * Ask for a read soon. A read already booked is left alone: it will see
     * the latest state, and moving it back for every signal would let a
     * flood of them keep it from ever running.
     */
    _scheduleRefresh() {
        if (!this._refresher.pending)
            this._refresher.schedule();
    }

    get uniqueKey() {
        return `${this.busName}${this.objectPath}`;
    }

    /**
     * The key for ordering and visibility settings, chosen once when the item
     * appears so it stays the same while the app runs and across restarts.
     */
    baseKey() {
        const {Id: id, Title: title} = this.props;
        if (id && !GENERIC_ID_RE.test(id))
            return id;
        const appId = this.app?.get_id?.();
        if (appId)
            return appId.replace(/\.desktop$/, '');
        if (title)
            return title;
        const name = this.registeredName;
        if (name && !name.startsWith(':') && !PID_NAME_RE.test(name))
            return name;
        return id || this.uniqueKey;
    }

    get title() {
        return this.props.Title || this.props.ToolTip?.title ||
            this.app?.get_name?.() || this.props.Id || '';
    }

    get status() {
        return this.props.Status || 'Active';
    }

    get menuPath() {
        const p = this.props.Menu;
        // Some apps advertise "/NO_DBUSMENU" or "/" when they have no menu.
        if (!p || p === '/' || p === '/NO_DBUSMENU')
            return null;
        return p;
    }

    get itemIsMenu() {
        return this.props.ItemIsMenu === true;
    }

    get tooltip() {
        const tt = this.props.ToolTip;
        const title = tt?.title || this.title;
        const text = tt?.text || '';
        return text && text !== title ? `${title}\n${text}` : title;
    }

    /** Load all properties once. Rejects if the item is unusable. */
    async init() {
        // This counts as a read too: a signal meanwhile waits for it.
        this._refreshing = true;
        try {
            const [raw, tokens] = await Promise.all([this._fetchAll(), this._acceptsTokens()]);
            if (!raw)
                throw new Error(`no StatusNotifierItem at ${this.uniqueKey}`);
            this._tokenUnsupported = !tokens;
            this._applyProps(raw);
        } finally {
            this._readDone();
        }
    }

    /**
     * False only when the app's own description of the item interface lacks
     * ProvideXdgActivationToken. Chromium and Electron implement the method
     * but don't answer Introspect, so a failed or unhelpful probe proves
     * nothing; provideActivationToken() learns from an UnknownMethod reply.
     */
    async _acceptsTokens() {
        try {
            const reply = await this._call('org.freedesktop.DBus.Introspectable',
                'Introspect', null, '(s)');
            // Parsing is done on the main thread: never parse anything big.
            const v = reply.get_child_value(0);
            if (v.get_size() > MAX_INTROSPECT_BYTES)
                return true;
            const iface = Gio.DBusNodeInfo.new_for_xml(v.unpack()).lookup_interface(ITEM_INTERFACE);
            return iface ? !!iface.lookup_method('ProvideXdgActivationToken') : true;
        } catch {
            return true;
        }
    }

    /**
     * The app registered this item again: read it afresh, and forget what
     * failed calls taught us, since they may have hit the removed object.
     */
    reload() {
        if (this._destroyed)
            return;
        this._activateUnsupported = false;
        this._tokenUnsupported = false;
        // A read in flight began before this and may report the object as
        // gone: _refresh compares generations and reads again.
        this._generation++;
        this._objectGone = false;
        this._scheduleRefresh();
    }

    _call(iface, method, params, replyType = null, timeout = LIMITS.DBUS_TIMEOUT_MS) {
        return new Promise((resolve, reject) => {
            this._conn.call(this.busName, this.objectPath, iface, method, params,
                replyType ? new GLib.VariantType(replyType) : null,
                Gio.DBusCallFlags.NO_AUTO_START, timeout, this._cancellable,
                (conn, res) => {
                    try {
                        resolve(conn.call_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    /**
     * Read every property. Returns null when there is nothing to apply: the
     * app is gone, or not one property could be read.
     */
    async _fetchAll() {
        this._nextFetch = GLib.get_monotonic_time() + MIN_FETCH_INTERVAL_MS * 1000;
        try {
            const reply = await this._call('org.freedesktop.DBus.Properties', 'GetAll',
                new GLib.Variant('(s)', [ITEM_INTERFACE]), '(a{sv})');
            const [raw, broken] = readProperties(reply.get_child_value(0));
            this._noteReply(broken || reply.get_size() > MAX_REPLY_BYTES);
            return raw;
        } catch (e) {
            if (this._destroyed || isCancelled(e))
                return null;
            // An error's message is app text too, and can be just as big.
            if (errorSize(e) > MAX_REPLY_BYTES) {
                this._noteReply(true);
                return null;
            }
            // The object or its app is gone: there is nothing to fall back to.
            if (isPeerGone(e) || isObjectGone(e)) {
                this._objectGone ||= isObjectGone(e);
                return null;
            }
            // A stuck app would stall every single Get just the same.
            if (isTimeout(e)) {
                debug(`GetAll timed out for ${this.uniqueKey}`);
                return null;
            }
            // Some apps fail GetAll because one getter is broken; read one by one.
            debug(`GetAll failed for ${this.uniqueKey}, falling back`, e.message);
        }

        // A property that fails to load (a timeout, say) keeps its last
        // value: an empty Menu would close the menu the user has open.
        const raw = {...this._raw};
        let loaded = 0, bytes = 0, gone = 0;
        await Promise.all(ITEM_PROPERTIES.map(async name => {
            try {
                const r = await this._call('org.freedesktop.DBus.Properties', 'Get',
                    new GLib.Variant('(ss)', [ITEM_INTERFACE, name]), '(v)');
                bytes += r.get_size();
                raw[name] = readProperty(name, r.get_child_value(0).get_variant());
                loaded++;
            } catch (e) {
                // Optional property: ignore.
                bytes += errorSize(e);
                if (isObjectGone(e))
                    gone++;
            }
        }));
        // Not one property, and every call said there is no such object.
        if (!this._destroyed && gone === ITEM_PROPERTIES.length)
            this._objectGone = true;
        // Only an answer ends a back-off; a failure leaves it as it is.
        if (bytes > MAX_REPLY_BYTES || loaded > 0)
            this._noteReply(bytes > MAX_REPLY_BYTES);
        return loaded > 0 ? raw : null;
    }

    /** Read less often from an app whose replies break the bounds. */
    _noteReply(abusive) {
        if (!abusive) {
            this._backoffMs = 0;
            return;
        }
        this._backoffMs = this._backoffMs
            ? Math.min(this._backoffMs * 2, MAX_BACKOFF_MS) : BACKOFF_MS;
        this._nextFetch = GLib.get_monotonic_time() + this._backoffMs * 1000;
        if (!this._warnedAbuse && !this._destroyed) {
            this._warnedAbuse = true;
            warn(`${this.key || this.uniqueKey} sends oversized properties; ` +
                'reading them less often');
        }
    }

    _applyProps(raw) {
        this._raw = raw;
        const p = {};
        p.Id = cleanString(raw.Id ?? '', 128);
        p.Title = cleanString(raw.Title ?? '');
        p.Category = cleanString(raw.Category ?? '', 32);
        p.Status = ['Active', 'Passive', 'NeedsAttention'].includes(raw.Status)
            ? raw.Status : 'Active';

        const themePath = raw.IconThemePath ?? '';
        p.IconThemePath = themePath.startsWith('/') && themePath.length <= 1024 &&
            !themePath.split('/').includes('..') ? themePath : '';

        for (const n of ['IconName', 'AttentionIconName', 'OverlayIconName']) {
            const v = raw[n];
            p[n] = isIconName(v) || isImagePath(v) ? v : '';
        }
        for (const n of PIXMAP_PROPS)
            p[n] = Array.isArray(raw[n]) ? raw[n] : [];

        p.ToolTip = raw.ToolTip
            ? {title: stripMarkup(raw.ToolTip.title), text: stripMarkup(raw.ToolTip.text)}
            : null;
        p.ItemIsMenu = raw.ItemIsMenu === true;
        p.Menu = isObjectPath(raw.Menu) ? raw.Menu : '';

        const old = this.props;
        this.props = p;
        return old;
    }

    _onSignal(signal, params) {
        if (this._destroyed)
            return;
        if (signal === 'NewStatus') {
            // The new status travels with the signal. Keep the latest and
            // apply it shortly (the timer is not pushed back by later
            // signals), so an app flipping it can't make us redraw each time.
            const status = params.n_children() > 0 ? readString(params.get_child_value(0)) : '';
            if (['Active', 'Passive', 'NeedsAttention'].includes(status)) {
                this._newStatus = status;
                if (!this._statusDebouncer.pending)
                    this._statusDebouncer.schedule();
                return;
            }
            // Missing or invalid value: read the real one from the app.
        }
        if (signal.startsWith('New'))
            this._scheduleRefresh();
    }

    _applyNewStatus() {
        const status = this._newStatus;
        this._newStatus = null;
        if (this._destroyed || !status || status === this.props.Status)
            return;
        this.props.Status = status;
        this._raw.Status = status;
        this.emit('changed', 'status');
    }

    async _refresh() {
        if (this._destroyed)
            return;
        // One read at a time: a flood of signals can't pile up calls.
        if (this._refreshing) {
            this._refreshAgain = true;
            return;
        }
        // And not too often. A read already booked will see the latest state.
        if (this._fetchTimerId)
            return;
        const wait = this._nextFetch - GLib.get_monotonic_time();
        if (wait > 0) {
            this._fetchTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
                Math.ceil(wait / 1000), () => {
                    this._fetchTimerId = 0;
                    this._refresh();
                    return GLib.SOURCE_REMOVE;
                });
            return;
        }

        this._refreshing = true;
        const generation = this._generation;
        try {
            const raw = await this._fetchAll();
            if (this._destroyed)
                return;
            if (this._objectGone && generation !== this._generation) {
                // The app registered again (reload) while this read ran: it
                // may have hit the object between unexport and export.
                this._objectGone = false;
                this._refreshAgain = true;
                return;
            }
            if (this._objectGone) {
                // Let the watcher drop it; it may come back by registering again.
                if (!this._goneEmitted) {
                    this._goneEmitted = true;
                    this.emit('gone');
                }
                return;
            }
            if (!raw)
                return;
            const old = this._applyProps(raw);
            for (const what of this._diff(old, this.props))
                this.emit('changed', what);
        } finally {
            this._readDone();
        }
    }

    /** A read has ended: start the one asked for meanwhile, if any. */
    _readDone() {
        this._refreshing = false;
        if (this._refreshAgain && !this._destroyed) {
            this._refreshAgain = false;
            this._scheduleRefresh();
        }
    }

    /** What really changed between two property sets. */
    _diff(a, b) {
        const changes = [];
        const iconNames = ['IconName', 'AttentionIconName', 'OverlayIconName', 'IconThemePath'];
        if (iconNames.some(k => a[k] !== b[k]) ||
            [...PIXMAP_PROPS].some(k => !pixmapsEqual(a[k] ?? [], b[k] ?? [])))
            changes.push('icon');
        if (a.Title !== b.Title || a.Id !== b.Id)
            changes.push('title');
        if (a.Status !== b.Status)
            changes.push('status');
        if (a.ToolTip?.title !== b.ToolTip?.title || a.ToolTip?.text !== b.ToolTip?.text)
            changes.push('tooltip');
        if (a.Menu !== b.Menu || a.ItemIsMenu !== b.ItemIsMenu)
            changes.push('menu');
        return changes;
    }

    // ---- Actions -------------------------------------------------------

    _fire(method, params) {
        return this._call(ITEM_INTERFACE, method, params).catch(e => {
            if (!isUnknownMethod(e) && !isPeerGone(e) && !isCancelled(e))
                debug(`${method} failed for ${this.key}:`, e.message);
            throw e;
        });
    }

    /** False once we know the app ignores activation tokens. */
    get wantsActivationToken() {
        return !this._tokenUnsupported;
    }

    /** Hand the app an XDG activation token so it may raise its window on Wayland. */
    provideActivationToken(token) {
        if (!token || this._tokenUnsupported)
            return;
        this._fire('ProvideXdgActivationToken', new GLib.Variant('(s)', [token]))
            .catch(e => {
                if (isUnknownMethod(e))
                    this._tokenUnsupported = true;
            });
    }

    /** Returns true if the app handled activation, false if it has no Activate. */
    async activate(x, y) {
        if (this._activateUnsupported)
            return false;
        try {
            await this._fire('Activate', new GLib.Variant('(ii)', [x, y]));
            return true;
        } catch (e) {
            // The item may have been unexported: a read will tell.
            if (isObjectGone(e))
                this._scheduleRefresh();
            if (isUnknownMethod(e)) {
                this._activateUnsupported = true;
                return false;
            }
            return true; // App error: don't fall back to a menu it didn't ask for.
        }
    }

    secondaryActivate(x, y) {
        this._fire('SecondaryActivate', new GLib.Variant('(ii)', [x, y])).catch(() => {});
    }

    contextMenu(x, y) {
        this._fire('ContextMenu', new GLib.Variant('(ii)', [x, y])).catch(() => {});
    }

    scroll(delta, orientation) {
        this._fire('Scroll', new GLib.Variant('(is)', [delta, orientation])).catch(() => {});
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._cancellable.cancel();
        this._refresher.cancel();
        this._statusDebouncer.cancel();
        if (this._fetchTimerId)
            GLib.source_remove(this._fetchTimerId);
        this._fetchTimerId = 0;
        this._conn.signal_unsubscribe(this._signalId);
        this._conn.signal_unsubscribe(this._propsSignalId);
        this.emit('destroy');
    }
}
