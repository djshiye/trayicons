// SPDX-License-Identifier: GPL-2.0-or-later
// Safe handling of images that apps hand us: files named by IconName or found
// in an app's IconThemePath, and dbusmenu icon-data.
//
// Apps choose these bytes, so nothing here trusts them:
// - only regular files (never a FIFO, device or directory) of a bounded size,
//   with only a few file reads in flight across the whole extension;
// - only PNG (and SVG while SVG_ALLOWED is on), recognised by their content,
//   never by the file name;
// - a PNG's chunks are walked and checked before anything decodes it: its
//   width and height are bounded and compressed text chunks are refused, so
//   a tiny file can't ask for gigabytes;
// - an SVG may not load anything from outside itself (no images, external
//   references, data: URIs or entities), and we set the size it is drawn at;
// - nothing is decoded here. The result is a Gio.BytesIcon holding our own
//   checked copy of the bytes: St decodes it in its worker thread, never on
//   the shell's main thread, and does not keep it in its global texture
//   cache (a BytesIcon has no string form, so St can't use it as a key).

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio._promisify(Gio.File.prototype, 'query_info_async', 'query_info_finish');
Gio._promisify(Gio.File.prototype, 'read_async', 'read_finish');
Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async', 'read_bytes_finish');
Gio._promisify(Gio.InputStream.prototype, 'close_async', 'close_finish');
Gio._promisify(Gio.FileInputStream.prototype, 'query_info_async', 'query_info_finish');

/** Largest image file we read. Tray icons are a few kilobytes. */
export const MAX_IMAGE_FILE_BYTES = 1024 * 1024;
/** Largest PNG side we let St decode (4 MiB of pixels at most). */
export const MAX_RASTER_SIDE = 1024;
/**
 * Whether app SVGs are drawn at all. Off: no text check can bound the work
 * of drawing an SVG, and St does it in GLib's shared worker pool, where it
 * can't be stopped. A 161-byte file with a long dashed line takes librsvg
 * 16 s, a zigzag one over a minute, and each icon change starts another.
 * Turn this on only once SVGs are drawn in a process that can be killed.
 */
export const SVG_ALLOWED = false;
/** Largest SVG we accept: icons are text of a few kilobytes. */
const MAX_SVG_BYTES = 256 * 1024;
/** Most <use> elements in one SVG, so one file can't draw itself millions of times. */
const MAX_SVG_USES = 64;
/**
 * File reads in flight, across the whole extension. A path the app swaps
 * for a FIFO (or a hung FUSE mount) blocks a GIO worker thread for good and
 * cancelling does not free it; this keeps that to a few threads.
 */
const MAX_FILE_LOADS = 4;
let _fileLoads = 0;
/**
 * Loads waiting for one of those slots, first come first served. Bounded, so
 * a flood of icon changes can't pile up promises without end; past it a load
 * gives up (null) like an unreadable file.
 */
const MAX_FILE_WAITERS = 32;
const _fileWaiters = [];

/**
 * Take one of the MAX_FILE_LOADS slots, waiting in line when all are busy.
 * Resolves to false when the line is full. Rejects (and leaves the line) if
 * `cancellable` is cancelled while waiting, so a destroyed button never
 * holds a place or later takes a slot nobody will free.
 * @returns {Promise<boolean>}
 */
function acquireFileSlot(cancellable) {
    cancellable?.set_error_if_cancelled();
    if (_fileLoads < MAX_FILE_LOADS && _fileWaiters.length === 0) {
        _fileLoads++;
        return Promise.resolve(true);
    }
    if (_fileWaiters.length >= MAX_FILE_WAITERS)
        return Promise.resolve(false);
    return new Promise((resolve, reject) => {
        const waiter = {cancellable, handlerId: 0, grant: null};
        waiter.grant = () => {
            if (waiter.handlerId)
                cancellable.disconnect(waiter.handlerId);
            resolve(true);
        };
        if (cancellable) {
            waiter.handlerId = cancellable.connect('cancelled', () => {
                const at = _fileWaiters.indexOf(waiter);
                if (at < 0)
                    return; // Already given a slot.
                _fileWaiters.splice(at, 1);
                waiter.handlerId = 0;
                try {
                    cancellable.set_error_if_cancelled();
                } catch (e) {
                    reject(e);
                }
            });
        }
        _fileWaiters.push(waiter);
    });
}

/** Give a slot back: the next in line, if any, takes it over. */
function releaseFileSlot() {
    const next = _fileWaiters.shift();
    if (next)
        next.grant(); // The slot passes on; the count stays.
    else
        _fileLoads--;
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
// libpng inflates these while reading, up to megabytes each.
const PNG_REFUSED_CHUNKS = new Set(['zTXt', 'iTXt']);
const PNG_CHUNK_TYPE_RE = /^[A-Za-z]{4}$/;

function isCancelled(e) {
    return e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
}

function u32(data, at) {
    return ((data[at] << 24) >>> 0) + (data[at + 1] << 16) + (data[at + 2] << 8) + data[at + 3];
}

/** True if `data` is a PNG whose every chunk we are happy to let libpng read. */
function checkPng(data, maxSide) {
    let at = PNG_MAGIC.length;
    let iccp = false;
    // Each step moves at least 12 bytes forward, so this ends.
    while (at + 12 <= data.length) {
        const len = u32(data, at);
        // Length, type, data and CRC must all be inside the buffer.
        if (len > data.length - at - 12)
            return false;
        const type = String.fromCharCode(data[at + 4], data[at + 5], data[at + 6], data[at + 7]);
        if (!PNG_CHUNK_TYPE_RE.test(type) || PNG_REFUSED_CHUNKS.has(type))
            return false;
        if (at === PNG_MAGIC.length) {
            // IHDR comes first: width and height, before any pixels.
            if (type !== 'IHDR' || len !== 13)
                return false;
            const w = u32(data, at + 8), h = u32(data, at + 12);
            if (w === 0 || h === 0 || w > maxSide || h > maxSide)
                return false;
        } else if (type === 'IHDR') {
            return false;
        }
        // libpng inflates a colour profile too: allow at most one.
        if (type === 'iCCP') {
            if (iccp)
                return false;
            iccp = true;
        }
        if (type === 'IEND')
            return true;
        at += 12 + len;
    }
    return false; // Cut short: no IEND.
}

// SVG numbers, as allowed in width, height and viewBox.
const NUM = String.raw`[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?`;
const SVG_LENGTH_RE = /^\s*(\d+(?:\.\d*)?|\.\d+)\s*(?:px)?\s*$/;
const SVG_VIEWBOX_RE = new RegExp(String.raw`^\s*(${NUM})[\s,]+(${NUM})[\s,]+(${NUM})[\s,]+(${NUM})\s*$`);
const SVG_ATTR_RE = /\s+([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
const SVG_TAG_END_RE = /\s*(\/?)>/y;
const XML_ENCODING_RE = /\sencoding\s*=\s*["']([^"']*)["']/;
// Anything that could load or decode data from outside the file, hide
// text from the checks below, or make it huge.
const SVG_REFUSED = [
    /\0/,                    // libxml2 would read another encoding
    /&#/,                    // character references can hide any text
    /\\/,                    // and so can CSS escapes
    /data:/i,
    /@import/i,
    /<!ENTITY/i,
    /<!DOCTYPE[^>]*\[/i,     // an internal DTD subset
    /<[\w.:-]*image/i,       // <image>, <feImage>, with any prefix
    // A CSS width or height (on the root they override the size we set).
    /(?<![\w-])(?:width|height)(?![\w-])(?!\s*=)/i,
];
// Only same-document references, like href="#a" and url(#a).
const HREF_RE = /href/gi;
const SAFE_HREF_RE = /(?<![\w.:-])(?:xlink:)?href\s*=\s*(?:"#[\w.-]+"|'#[\w.-]+')/g;
const URL_RE = /url\s*\(/gi;
const SAFE_URL_RE = /url\(\s*(?:"#[\w.-]+"|'#[\w.-]+'|#[\w.-]+)\s*\)/gi;
const USE_RE = /<[\w.-]*:?use[\s/>]/gi;

function count(text, re) {
    return text.match(re)?.length ?? 0;
}

/**
 * Check an SVG and give back a copy drawn at `size` pixels (keeping its
 * shape), or null if it is not one we accept.
 * @param {Uint8Array} data
 * @returns {?Uint8Array}
 */
function checkSvg(data, size) {
    if (data.length > MAX_SVG_BYTES)
        return null;
    let text;
    try {
        // Strict UTF-8: the checks must see the text libxml2 will see.
        text = new TextDecoder('utf-8', {fatal: true}).decode(data);
    } catch {
        return null;
    }
    if (SVG_REFUSED.some(re => re.test(text)))
        return null;
    if (count(text, HREF_RE) !== count(text, SAFE_HREF_RE) ||
        count(text, URL_RE) !== count(text, SAFE_URL_RE) ||
        count(text, USE_RE) > MAX_SVG_USES)
        return null;

    // Skip the prolog: white space, an XML declaration (UTF-8 only),
    // comments, processing instructions and a DOCTYPE. Then the root
    // element must be <svg>.
    let at = 0;
    for (;;) {
        const rest = text.slice(at);
        const space = /^\s+/.exec(rest);
        if (space) {
            at += space[0].length;
            continue;
        }
        let end = -1;
        if (rest.startsWith('<?')) {
            end = rest.indexOf('?>') + 2;
            const encoding = XML_ENCODING_RE.exec(rest.slice(0, end));
            if (end > 1 && encoding && !/^utf-?8$/i.test(encoding[1]))
                return null;
        } else if (rest.startsWith('<!--')) {
            end = rest.indexOf('-->', 4) + 3;
        } else if (rest.startsWith('<!')) {
            end = rest.indexOf('>') + 1;
        } else {
            break;
        }
        if (end < 3)
            return null; // Never closed.
        at += end;
    }
    if (!/^<svg[\s/>]/.test(text.slice(at, at + 5)))
        return null;

    // Read the root tag's attributes.
    const attrs = new Map();
    const kept = [];
    let pos = at + 4;
    for (;;) {
        SVG_ATTR_RE.lastIndex = pos;
        const m = SVG_ATTR_RE.exec(text);
        if (!m)
            break;
        if (attrs.has(m[1]))
            return null;
        attrs.set(m[1], m[2] ?? m[3]);
        if (m[1] !== 'width' && m[1] !== 'height')
            kept.push(m[0]);
        pos = SVG_ATTR_RE.lastIndex;
    }
    SVG_TAG_END_RE.lastIndex = pos;
    const tagEnd = SVG_TAG_END_RE.exec(text);
    if (!tagEnd)
        return null;

    // Its shape. Without a definite size librsvg would size it by its
    // content, so it needs a plain width and height or a viewBox.
    const length = name => {
        if (!attrs.has(name))
            return null;
        const m = SVG_LENGTH_RE.exec(attrs.get(name));
        return m ? Number(m[1]) : NaN;
    };
    let w = length('width'), h = length('height');
    let viewBox = null;
    if (attrs.has('viewBox')) {
        const m = SVG_VIEWBOX_RE.exec(attrs.get('viewBox'));
        if (!m)
            return null;
        viewBox = {w: Number(m[3]), h: Number(m[4])};
        if (!(viewBox.w > 0 && viewBox.h > 0 && isFinite(viewBox.w) && isFinite(viewBox.h)))
            return null;
    }
    if (Number.isNaN(w) || Number.isNaN(h) || w === 0 || h === 0)
        return null;
    let addViewBox = '';
    if (w !== null && h !== null) {
        // Drawn at a new size, the content must scale with it.
        if (!viewBox)
            addViewBox = ` viewBox="0 0 ${w} ${h}"`;
    } else if (viewBox) {
        if (w === null && h === null)
            [w, h] = [viewBox.w, viewBox.h];
        else if (w === null)
            w = h * viewBox.w / viewBox.h;
        else
            h = w * viewBox.h / viewBox.w;
    } else {
        return null;
    }
    if (!isFinite(w) || !isFinite(h))
        return null;

    // Draw it to fit `size` x `size`: St draws a BytesIcon at the size the
    // file asks for, so this bounds its memory and keeps it sharp.
    const scale = size / Math.max(w, h);
    const outW = Math.max(1, Math.round(w * scale));
    const outH = Math.max(1, Math.round(h * scale));
    const root = `<svg${kept.join('')} width="${outW}" height="${outH}"${addViewBox}${tagEnd[1]}>`;
    return new TextEncoder().encode(
        text.slice(0, at) + root + text.slice(SVG_TAG_END_RE.lastIndex));
}

/**
 * What kind of image `data` holds: 'png', 'svg', or null for anything else
 * (including PNGs over `maxSide` or with chunks we refuse, gzip-compressed
 * SVG, SVGs that fail the checks above, and any SVG while SVG_ALLOWED is off).
 * @param {Uint8Array} data
 * @param {number} maxSide  largest PNG width or height accepted
 */
export function sniffImage(data, maxSide = MAX_RASTER_SIDE) {
    if (!data || data.length === 0 || data.length > MAX_IMAGE_FILE_BYTES)
        return null;
    if (data.length >= 8 && PNG_MAGIC.every((b, i) => data[i] === b))
        return checkPng(data, maxSide) ? 'png' : null;
    if (data[0] === 0x1f && data[1] === 0x8b)
        return null; // gzip (.svgz)
    return SVG_ALLOWED && checkSvg(data, maxSide) ? 'svg' : null;
}

/**
 * A Gio.BytesIcon for image bytes from an app, or null if they are not an
 * image we accept. The icon holds a private, checked copy: the caller's
 * buffer may change afterwards without effect.
 * @param {Uint8Array|GLib.Bytes} data
 * @param {object} options
 * @param {number} [options.maxSide]  largest PNG width or height accepted,
 *   and the most an SVG is drawn at
 * @param {boolean} [options.allowSvg]  only has effect while SVG_ALLOWED is on
 * @param {number} [options.size]  device pixels an SVG is drawn at (at most
 *   maxSide); defaults to maxSide
 * @returns {?Gio.Icon}
 */
export function iconFromBytes(data, {maxSide = MAX_RASTER_SIDE, allowSvg = true, size} = {}) {
    if (data instanceof GLib.Bytes)
        data = data.toArray();
    if (!(data instanceof Uint8Array) || data.length === 0 ||
        data.length > MAX_IMAGE_FILE_BYTES)
        return null;
    // Our own copy, so what we check is what St decodes.
    const copy = data.slice();
    let checked = null;
    if (copy.length >= 8 && PNG_MAGIC.every((b, i) => copy[i] === b)) {
        if (checkPng(copy, maxSide))
            checked = copy;
    } else if (allowSvg && SVG_ALLOWED && !(copy[0] === 0x1f && copy[1] === 0x8b)) {
        const side = Math.min(maxSide, Math.max(1, Math.round(size ?? maxSide)));
        checked = checkSvg(copy, side);
    }
    return checked ? Gio.BytesIcon.new(new GLib.Bytes(checked)) : null;
}

/**
 * Read an image file an app pointed us at, with every check above.
 * @param {string} path  absolute path
 * @param {object} options  as for iconFromBytes (SVG is allowed)
 * @param {?Gio.Cancellable} cancellable
 * @returns {Promise<?Gio.Icon>} null if the file is not usable (or far too
 *   many reads are queued). Reads past the limit wait their turn.
 */
export async function loadImageFile(path, {maxSide = MAX_RASTER_SIDE, size} = {},
    cancellable = null) {
    if (!await acquireFileSlot(cancellable))
        return null;
    const file = Gio.File.new_for_path(path);
    let stream;
    try {
        // Follows symlinks: a link to a FIFO is refused like the FIFO itself.
        const info = await file.query_info_async('standard::type,standard::size',
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancellable);
        if (info.get_file_type() !== Gio.FileType.REGULAR ||
            info.get_size() > MAX_IMAGE_FILE_BYTES)
            return null;
        stream = await file.read_async(GLib.PRIORITY_DEFAULT, cancellable);
        // The path may have been swapped since the check: look at what was
        // really opened (fstat, in a worker thread like the rest).
        const opened = await stream.query_info_async('standard::type',
            GLib.PRIORITY_DEFAULT, cancellable);
        if (opened.get_file_type() !== Gio.FileType.REGULAR)
            return null;

        // Read at most one byte more than the limit, so an oversized file
        // (it may have grown since the check) is noticed and refused.
        const chunks = [];
        let total = 0;
        for (;;) {
            const chunk = await stream.read_bytes_async(MAX_IMAGE_FILE_BYTES + 1 - total,
                GLib.PRIORITY_DEFAULT, cancellable);
            const n = chunk.get_size();
            if (n === 0)
                break;
            chunks.push(chunk.toArray());
            total += n;
            if (total > MAX_IMAGE_FILE_BYTES)
                return null;
        }
        if (total === 0)
            return null;
        const data = new Uint8Array(total);
        let at = 0;
        for (const c of chunks) {
            data.set(c, at);
            at += c.length;
        }
        return iconFromBytes(data, {maxSide, allowSvg: true, size});
    } catch (e) {
        if (isCancelled(e))
            throw e;
        return null;
    } finally {
        // Each await above settles only once its GIO worker has really
        // finished, so a stuck open or read keeps its slot.
        releaseFileSlot();
        stream?.close_async(GLib.PRIORITY_DEFAULT, null).catch(() => {});
    }
}
