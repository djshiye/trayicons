// SPDX-License-Identifier: GPL-2.0-or-later
// A client-side view of one org.kde.StatusNotifierItem published by an app.
//
// We talk to the app with plain Gio.DBusConnection calls instead of a
// Gio.DBusProxy: many tray apps never emit PropertiesChanged, so a proxy's
// property cache would go stale. Instead we listen for the item's New*
// signals and re-read the properties, coalescing bursts into a single call.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';

import {EventEmitter} from 'resource:///org/gnome/shell/misc/signals.js';

import {ITEM_INTERFACE, ITEM_PROPERTIES} from './interfaces.js';
import {
    LIMITS, Debouncer, cleanString, stripMarkup, isObjectPath, isIconName,
    isImagePath, isUnknownMethod, isPeerGone, debug,
} from './util.js';

// Electron and Chromium give every app the same generic Id, so the Id alone
// can't tell two apps apart (or keep their order and visibility settings).
const GENERIC_ID_RE = /^(chrome_status_icon_\d+|electron.*|qt_?tray.*|tray_?icon.*|\d+)$/i;

/**
 * Convert the spec's ARGB32 (network byte order) pixmaps into a GdkPixbuf,
 * choosing the smallest pixmap that is at least `wanted` pixels wide.
 */
export function pixmapsToPixbuf(pixmaps, wanted) {
    if (!Array.isArray(pixmaps) || pixmaps.length === 0)
        return null;

    const valid = [];
    for (const entry of pixmaps.slice(0, LIMITS.MAX_PIXMAPS)) {
        if (!Array.isArray(entry) || entry.length !== 3)
            continue;
        const [w, h, data] = entry;
        if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0 ||
            w > LIMITS.MAX_PIXMAP_SIDE || h > LIMITS.MAX_PIXMAP_SIDE)
            continue;
        if (!(data instanceof Uint8Array) || data.length !== w * h * 4)
            continue;
        valid.push({w, h, data});
    }
    if (valid.length === 0)
        return null;

    valid.sort((a, b) => a.w - b.w);
    const best = valid.find(p => p.w >= wanted) ?? valid[valid.length - 1];

    const {w, h, data} = best;
    const rgba = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i += 4) {
        rgba[i] = data[i + 1];     // R
        rgba[i + 1] = data[i + 2]; // G
        rgba[i + 2] = data[i + 3]; // B
        rgba[i + 3] = data[i];     // A
    }
    return GdkPixbuf.Pixbuf.new_from_bytes(new GLib.Bytes(rgba),
        GdkPixbuf.Colorspace.RGB, true, 8, w, h, w * 4);
}

function unpackPixmaps(value) {
    // a(iiay) -> [[w, h, Uint8Array], ...]
    return Array.isArray(value) ? value : [];
}

/**
 * Signals:
 *   'changed' (what: 'icon'|'title'|'status'|'tooltip'|'menu')
 *   'destroy'
 */
export class StatusNotifierItem extends EventEmitter {
    constructor(connection, busName, objectPath, registeredName) {
        super();
        this._conn = connection;
        this.busName = busName;            // unique name, e.g. ":1.42"
        this.objectPath = objectPath;
        this.registeredName = registeredName; // well-known name if the app used one
        this.props = {};
        this._serial = 0;
        this._destroyed = false;
        this._activateUnsupported = false;
        this._tokenUnsupported = false;
        this._pendingChanges = new Set();
        this._refresher = new Debouncer(60, () => this._refresh());

        this._signalId = this._conn.signal_subscribe(busName, ITEM_INTERFACE,
            null, objectPath, null, Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, signal, params) => this._onSignal(signal, params));
        this._propsSignalId = this._conn.signal_subscribe(busName,
            'org.freedesktop.DBus.Properties', 'PropertiesChanged', objectPath,
            ITEM_INTERFACE, Gio.DBusSignalFlags.NONE,
            () => this._queue('icon', 'title', 'status', 'tooltip', 'menu'));
    }

    get uniqueKey() {
        return `${this.busName}${this.objectPath}`;
    }

    /** Stable key used for ordering and visibility settings. */
    get key() {
        const id = this.props.Id;
        const title = this.props.Title;
        if (id && !GENERIC_ID_RE.test(id))
            return id;
        if (title)
            return title;
        if (this.registeredName && !this.registeredName.startsWith(':'))
            return this.registeredName;
        return id || this.uniqueKey;
    }

    get title() {
        return this.props.Title || this.props.ToolTip?.title || this.props.Id || '';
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
        const props = await this._fetchAll();
        if (!props)
            throw new Error(`no StatusNotifierItem at ${this.uniqueKey}`);
        this._applyProps(props);
    }

    _call(iface, method, params, replyType = null, timeout = LIMITS.DBUS_TIMEOUT_MS) {
        return new Promise((resolve, reject) => {
            this._conn.call(this.busName, this.objectPath, iface, method, params,
                replyType ? new GLib.VariantType(replyType) : null,
                Gio.DBusCallFlags.NO_AUTO_START, timeout, null,
                (conn, res) => {
                    try {
                        resolve(conn.call_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    async _fetchAll() {
        try {
            const reply = await this._call('org.freedesktop.DBus.Properties', 'GetAll',
                new GLib.Variant('(s)', [ITEM_INTERFACE]), '(a{sv})');
            return reply.recursiveUnpack()[0];
        } catch (e) {
            if (isPeerGone(e))
                return null;
            // Some apps fail GetAll because one getter is broken; read one by one.
            debug(`GetAll failed for ${this.uniqueKey}, falling back`, e.message);
        }

        const props = {};
        await Promise.all(ITEM_PROPERTIES.map(async name => {
            try {
                const r = await this._call('org.freedesktop.DBus.Properties', 'Get',
                    new GLib.Variant('(ss)', [ITEM_INTERFACE, name]), '(v)');
                props[name] = r.recursiveUnpack()[0];
            } catch {
                // Optional property: ignore.
            }
        }));
        return Object.keys(props).length > 0 ? props : null;
    }

    _applyProps(raw) {
        const p = {};
        p.Id = cleanString(raw.Id, 128);
        p.Title = cleanString(raw.Title);
        p.Category = cleanString(raw.Category, 32);
        p.Status = ['Active', 'Passive', 'NeedsAttention'].includes(raw.Status)
            ? raw.Status : 'Active';

        p.IconThemePath = typeof raw.IconThemePath === 'string' &&
            raw.IconThemePath.startsWith('/') && !raw.IconThemePath.split('/').includes('..')
            ? raw.IconThemePath.slice(0, 1024) : '';

        for (const n of ['IconName', 'AttentionIconName', 'OverlayIconName']) {
            const v = raw[n];
            p[n] = isIconName(v) || isImagePath(v) ? v : '';
        }
        for (const n of ['IconPixmap', 'AttentionIconPixmap', 'OverlayIconPixmap'])
            p[n] = unpackPixmaps(raw[n]);

        // ToolTip: (sa(iiay)ss) = icon name, icon pixmaps, title, text
        const tt = raw.ToolTip;
        p.ToolTip = Array.isArray(tt) && tt.length === 4
            ? {title: stripMarkup(tt[2]), text: stripMarkup(tt[3])}
            : null;

        p.ItemIsMenu = raw.ItemIsMenu === true;
        p.Menu = isObjectPath(raw.Menu) ? raw.Menu : '';

        const old = this.props;
        this.props = p;
        this._serial++;
        return old;
    }

    _onSignal(signal, params) {
        if (this._destroyed)
            return;
        switch (signal) {
        case 'NewIcon':
        case 'NewAttentionIcon':
        case 'NewOverlayIcon':
        case 'NewIconThemePath':
            this._queue('icon');
            break;
        case 'NewTitle':
            this._queue('title');
            break;
        case 'NewToolTip':
            this._queue('tooltip');
            break;
        case 'NewMenu':
            this._queue('menu');
            break;
        case 'NewStatus': {
            // The new status travels with the signal: apply it right away.
            const [status] = params.deepUnpack();
            if (['Active', 'Passive', 'NeedsAttention'].includes(status) &&
                status !== this.props.Status) {
                this.props.Status = status;
                this.emit('changed', 'status');
            }
            this._queue('status');
            break;
        }
        }
    }

    _queue(...what) {
        what.forEach(w => this._pendingChanges.add(w));
        this._refresher.schedule();
    }

    async _refresh() {
        const changes = new Set(this._pendingChanges);
        this._pendingChanges.clear();
        const raw = await this._fetchAll();
        if (this._destroyed || !raw)
            return;
        const old = this._applyProps(raw);

        // Only tell listeners about what actually changed.
        const iconKeys = ['IconName', 'IconPixmap', 'AttentionIconName', 'AttentionIconPixmap',
            'OverlayIconName', 'OverlayIconPixmap', 'IconThemePath'];
        if (iconKeys.some(k => old[k] !== this.props[k]))
            changes.add('icon');
        if (old.Title !== this.props.Title || old.Id !== this.props.Id)
            changes.add('title');
        if (old.Status !== this.props.Status)
            changes.add('status');
        if (old.Menu !== this.props.Menu)
            changes.add('menu');
        for (const what of changes)
            this.emit('changed', what);
    }

    // ---- Actions -------------------------------------------------------

    _fire(method, params) {
        return this._call(ITEM_INTERFACE, method, params).catch(e => {
            if (!isUnknownMethod(e) && !isPeerGone(e))
                debug(`${method} failed for ${this.key}:`, e.message);
            throw e;
        });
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
        this._refresher.cancel();
        this._conn.signal_unsubscribe(this._signalId);
        this._conn.signal_unsubscribe(this._propsSignalId);
        this.emit('destroy');
    }
}

