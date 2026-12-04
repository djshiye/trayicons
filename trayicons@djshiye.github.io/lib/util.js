// SPDX-License-Identifier: GPL-2.0-or-later
// Small shared helpers: input validation, limits and logging.

import GLib from 'gi://GLib';

// Hard limits that protect the shell from misbehaving or hostile clients.
export const LIMITS = Object.freeze({
    MAX_ITEMS: 64,            // tray items accepted at once
    MAX_STRING: 512,          // characters kept from any app-provided string
    MAX_PIXMAP_SIDE: 512,     // largest icon pixmap side we accept (1 MiB of pixels)
    MAX_PIXMAPS: 16,          // pixmaps considered per icon
    MAX_MENU_ITEMS: 500,      // dbusmenu entries rendered per menu
    MAX_MENU_DEPTH: 6,        // nested submenu depth
    MAX_MENU_ICON_BYTES: 512 * 1024,
    DBUS_TIMEOUT_MS: 2000,
});

const BUS_NAME_RE = /^(:[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+|[A-Za-z_-][A-Za-z0-9_-]*(\.[A-Za-z_-][A-Za-z0-9_-]*)+)$/;
const OBJECT_PATH_RE = /^\/([A-Za-z0-9_]+(\/[A-Za-z0-9_]+)*)?$/;
const ICON_NAME_RE = /^[A-Za-z0-9_.+@-]{1,255}$/;
const IMAGE_PATH_RE = /^\/[^\0]*\.(png|svg)$/i;

export function isBusName(s) {
    return typeof s === 'string' && s.length <= 255 && BUS_NAME_RE.test(s);
}

export function isObjectPath(s) {
    return typeof s === 'string' && s.length <= 1024 && OBJECT_PATH_RE.test(s);
}

export function isIconName(s) {
    return typeof s === 'string' && ICON_NAME_RE.test(s);
}

/** An absolute path to an image file, with no parent-directory tricks. */
export function isImagePath(s) {
    return typeof s === 'string' && s.length <= 1024 &&
        IMAGE_PATH_RE.test(s) && !s.split('/').includes('..');
}

/** A trimmed, length-capped, control-character-free copy of an app string. */
export function cleanString(s, max = LIMITS.MAX_STRING) {
    if (typeof s !== 'string')
        return '';
    return s.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').trim().slice(0, max);
}

/** Turn the HTML-ish tooltip text some apps send into plain text. */
export function stripMarkup(s) {
    return cleanString(s)
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]*>/g, '')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
        .replace(/&amp;/g, '&')
        .trim();
}

/** dbusmenu labels use "_" for access keys and "__" for a literal "_". */
export function stripMnemonic(s) {
    return cleanString(s).replace(/__/g, '\u0000').replace(/_/g, '').replace(/\u0000/g, '_');
}

let _debug = false;
export function setDebug(enabled) {
    _debug = !!enabled;
}

export function debug(...args) {
    if (_debug)
        console.log('[Tray Icons]', ...args);
}

export function warn(...args) {
    console.warn('[Tray Icons]', ...args);
}

/** True when a GLib.Error from D-Bus means "this method is not implemented". */
export function isUnknownMethod(e) {
    if (!(e instanceof GLib.Error))
        return false;
    const remote = e.message ?? '';
    return remote.includes('UnknownMethod') || remote.includes('NotSupported') ||
        remote.includes('No such method') || remote.includes('Not implemented');
}

/** True when the error means the peer is gone, so retrying is pointless. */
export function isPeerGone(e) {
    if (!(e instanceof GLib.Error))
        return false;
    const m = e.message ?? '';
    return m.includes('ServiceUnknown') || m.includes('NameHasNoOwner') ||
        m.includes('UnknownObject') || m.includes('Disconnected');
}

/**
 * A tiny debouncer bound to GLib's main loop.
 * Call schedule() any number of times; fn runs once after `ms` of quiet,
 * or at the latest `maxWait` ms after the first unanswered call, so a
 * steady stream of calls (an animated icon, a progress label) still gets
 * through instead of being pushed back for ever.
 */
export class Debouncer {
    constructor(ms, fn, maxWait = ms * 4) {
        this._ms = ms;
        this._fn = fn;
        this._maxWait = Math.max(ms, maxWait);
        this._id = 0;
        this._since = 0;
    }

    schedule() {
        const now = GLib.get_monotonic_time();
        if (this._id) {
            // Past the maximum wait: leave the timeout that is already set.
            if (now - this._since >= (this._maxWait - this._ms) * 1000)
                return;
            GLib.source_remove(this._id);
        } else {
            this._since = now;
        }
        this._id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._ms, () => {
            this._id = 0;
            this._fn();
            return GLib.SOURCE_REMOVE;
        });
    }

    get pending() {
        return this._id !== 0;
    }

    cancel() {
        if (this._id) {
            GLib.source_remove(this._id);
            this._id = 0;
        }
    }
}
