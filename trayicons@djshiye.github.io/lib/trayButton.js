// SPDX-License-Identifier: GPL-2.0-or-later
// Panel buttons: one per tray icon. TrayButton shows a StatusNotifierItem,
// LegacyTrayButton hosts an old-style XEmbed icon.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {DBusMenu} from './dbusmenu.js';
import {loadImageFile, MAX_IMAGE_FILE_BYTES, SVG_ALLOWED} from './imageLoader.js';
import {pixmapsToPixbuf} from './statusNotifierItem.js';
import {isIconName, isImagePath, debug} from './util.js';

const TOOLTIP_DELAY_MS = 450;
// A tooltip shown this soon after another one went away appears at once, as
// when sweeping the pointer along the row of icons.
const TOOLTIP_WARM_US = 800 * 1000;
const TOOLTIP_GAP = 6;
// A menu that took longer than this to load is not popped open: the user
// has likely moved on.
const LATE_MENU_OPEN_US = 1000 * 1000;
const FALLBACK_ICON = 'application-x-executable-symbolic';

// Limits for listing an app's own icon folder (IconThemePath). The app
// decides what is in it, so every listing is bounded.
const INDEX_MAX_DIRS = 64;           // folders listed per icon folder
const INDEX_MAX_ENTRIES = 4096;      // entries read per icon folder
const INDEX_CACHE_MAX = 32;          // icon folders whose listing is kept
const INDEX_CACHE_MAX_FILES = 8192;  // image files kept, all listings together
const INDEX_REBUILD_US = 2 * 1000 * 1000; // a name seen missing for the first time may list the folder again after this
const MISSING_TTL_US = 30 * 1000 * 1000;  // a name known to be missing is looked up again, by listing, after this
const MISSING_MAX = 64;                   // missing names remembered per icon folder

// Icon theme folder names: "22x22", "16x16@2", "scalable" or "symbolic".
const SIZE_DIR_RE = /^(\d{1,4})x\1(?:@([1-9]\d?))?$/;
const IMAGE_FILE_RE = /^(.+)\.(png|svg)$/;

Gio._promisify(Gio.File.prototype, 'enumerate_children_async', 'enumerate_children_finish');
Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async', 'next_files_finish');
Gio._promisify(Gio.FileEnumerator.prototype, 'close_async', 'close_finish');

// The system icon theme, for checking whether a named icon exists.
let _defaultTheme = null;
// Listings of app icon folders, least recently used first: folder -> index.
const _iconIndexes = new Map();
// Image files held by the listings in _iconIndexes.
let _indexedFiles = 0;
// Cancellables of listings that are still running.
const _indexBuilds = new Set();
// When the last tooltip went away (monotonic µs), for the "warm" mode.
let _tooltipHiddenAt = -Infinity;

/** Set the text a screen reader reads after the name (St has no property for it). */
function setAccessibleDescription(actor, text) {
    try {
        actor.get_accessible()?.set_description(text ?? '');
    } catch {
        // No accessibility support on this actor: nothing to set.
    }
}

export function clearIconThemeCache() {
    _defaultTheme = null;
    for (const cancellable of _indexBuilds)
        cancellable.cancel();
    _indexBuilds.clear();
    _iconIndexes.clear();
    _indexedFiles = 0;
}

function isCancelled(e) {
    return e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
}

function hasThemeIcon(name, size) {
    _defaultTheme ??= new St.IconTheme();
    try {
        return _defaultTheme.lookup_icon(name, size, 0) !== null;
    } catch {
        return false;
    }
}

/** Which icon and pixmaps an item wants right now (attention or normal). */
function iconSource(item) {
    const p = item.props;
    const attention = item.status === 'NeedsAttention' &&
        (p.AttentionIconName || p.AttentionIconPixmap.length);
    return {
        name: attention ? p.AttentionIconName : p.IconName,
        pixmaps: attention ? p.AttentionIconPixmap : p.IconPixmap,
        themePath: p.IconThemePath,
    };
}

/** What an icon theme folder holds, from its name; null if it isn't one. */
function sizeFolder(name) {
    if (name === 'scalable' || name === 'symbolic')
        return {px: 0, scalable: true};
    const m = SIZE_DIR_RE.exec(name);
    return m ? {px: Number(m[1]) * Number(m[2] ?? 1), scalable: false} : null;
}

/**
 * Read up to `budget.entries` entries of one folder, with their type
 * (symlinks followed) and size. GIO does this in a worker thread.
 */
async function listFolder(path, budget, cancellable) {
    const enumerator = await Gio.File.new_for_path(path).enumerate_children_async(
        'standard::name,standard::type,standard::size', Gio.FileQueryInfoFlags.NONE,
        GLib.PRIORITY_DEFAULT, cancellable);
    const infos = [];
    try {
        while (budget.entries > 0) {
            const batch = await enumerator.next_files_async(Math.min(budget.entries, 128),
                GLib.PRIORITY_DEFAULT, cancellable);
            if (batch.length === 0)
                break;
            budget.entries -= batch.length;
            infos.push(...batch);
        }
    } finally {
        enumerator.close_async(GLib.PRIORITY_DEFAULT, null).catch(() => {});
    }
    return infos;
}

/**
 * List the image files in an app's icon folder. It may hold them directly
 * (Electron does), be an icon theme itself (<size>/<context>/name.png), or
 * hold themes (hicolor/<size>/<context>/name.png).
 * @returns {Promise<{icons: Map<string, object[]>, files: number}>}
 *   icons: icon name -> the files that provide it
 */
async function buildIndex(root, cancellable) {
    const icons = new Map();
    let files = 0;
    const budget = {entries: INDEX_MAX_ENTRIES};
    // Breadth first, so a deep or wide tree can't use up the limits alone.
    const queue = [{path: root, level: 'root', size: null}];
    for (let dirs = 0; dirs < INDEX_MAX_DIRS && queue.length && budget.entries > 0; dirs++) {
        const {path, level, size} = queue.shift();
        let infos;
        try {
            infos = await listFolder(path, budget, cancellable);
        } catch (e) {
            if (isCancelled(e))
                throw e;
            continue; // Unreadable or gone: skip it.
        }
        for (const info of infos) {
            const name = info.get_name();
            const type = info.get_file_type();
            if (type === Gio.FileType.DIRECTORY) {
                const sized = level === 'root' || level === 'theme' ? sizeFolder(name) : null;
                if (sized)
                    queue.push({path: `${path}/${name}`, level: 'size', size: sized});
                else if (level === 'root')
                    queue.push({path: `${path}/${name}`, level: 'theme', size: null});
                else if (level === 'size')
                    queue.push({path: `${path}/${name}`, level: 'context', size});
                continue;
            }
            // Only regular files: never a FIFO, device or socket.
            if (type !== Gio.FileType.REGULAR || info.get_size() > MAX_IMAGE_FILE_BYTES ||
                (level !== 'root' && level !== 'context'))
                continue;
            const m = IMAGE_FILE_RE.exec(name);
            if (!m || !isIconName(m[1]))
                continue; // No icon name could ask for it.
            if (m[2] === 'svg' && !SVG_ALLOWED)
                continue; // We would refuse it: let a PNG of the icon win.
            const list = icons.get(m[1]) ?? [];
            // `path` is shared by every file in this folder.
            list.push({folder: path, ext: m[2], themed: level === 'context',
                px: size?.px ?? 0, scalable: size?.scalable ?? false});
            icons.set(m[1], list);
            files++;
        }
    }
    return {icons, files};
}

/** Drop least recently used listings until the cache is within its limits. */
function trimIndexes(keep) {
    for (const [folder, index] of _iconIndexes) {
        if (_iconIndexes.size <= INDEX_CACHE_MAX && _indexedFiles <= INDEX_CACHE_MAX_FILES)
            break;
        if (index === keep)
            continue;
        _indexedFiles -= index.files;
        _iconIndexes.delete(folder);
    }
}

function startIndex(folder, missing) {
    const cancellable = new Gio.Cancellable();
    _indexBuilds.add(cancellable);
    // `missing` (name -> when it was found missing) survives a new listing,
    // so names that the folder never had don't make us list it again and again.
    const index = {startedAt: GLib.get_monotonic_time(), files: 0, icons: null,
        missing: missing ?? new Map()};
    index.icons = buildIndex(folder, cancellable).then(({icons, files}) => {
        // Count it only while it is cached: it may have been dropped meanwhile.
        if (_iconIndexes.get(folder) === index) {
            index.files = files;
            _indexedFiles += files;
            trimIndexes(index);
        }
        return icons;
    }, e => {
        if (isCancelled(e)) {
            if (_iconIndexes.get(folder) === index)
                _iconIndexes.delete(folder);
            throw e;
        }
        debug('could not list icon folder', e.message);
        return new Map();
    }).finally(() => _indexBuilds.delete(cancellable));
    return index;
}

/**
 * The listing of an app's icon folder, from the cache or started now. With
 * `rebuild`, a listing older than INDEX_REBUILD_US is made again.
 */
function iconIndex(folder, rebuild = false) {
    let index = _iconIndexes.get(folder);
    const missing = index?.missing;
    if (index) {
        _iconIndexes.delete(folder); // Re-added below as the most recent.
        if (rebuild && GLib.get_monotonic_time() - index.startedAt > INDEX_REBUILD_US) {
            _indexedFiles -= index.files;
            index = null;
        }
    }
    index ??= startIndex(folder, missing);
    _iconIndexes.set(folder, index);
    trimIndexes(index);
    return index;
}

/** How well a file fits `px` pixels: lower is better. */
function fileRank(file, px) {
    if (!file.themed) // Loose files last, SVG before PNG.
        return 1e7 + (file.ext === 'svg' ? 0 : 1);
    if (file.scalable)
        return file.ext === 'svg' ? 1e6 : 4e6;
    if (file.px === px)
        return 0;
    return file.px > px ? 2e6 + file.px - px : 3e6 + px - file.px;
}

/**
 * Find icon `name` in an app's own icon folder, at the size that best fits
 * `px` pixels. The folder is listed asynchronously and within limits (never
 * on the shell's main thread), and the listing is cached.
 * @returns {Promise<?string>} the file's path
 */
async function findInThemePath(folder, name, px, cancellable) {
    let index = iconIndex(folder);
    let icons = await index.icons;
    if (!icons.has(name)) {
        const now = GLib.get_monotonic_time();
        const missedAt = index.missing.get(name);
        const known = missedAt !== undefined && now - missedAt < MISSING_TTL_US;
        let settled = now - index.startedAt > INDEX_REBUILD_US;
        if (!known && settled) {
            // The app may have added the file since: list the folder again.
            index = iconIndex(folder, true);
            icons = await index.icons;
            settled = true;
        }
        // Remember a miss only once the listing is old enough that the app
        // has had its chance to write the file; a fresh listing may still
        // be ahead of it.
        if (!known && settled && !icons.has(name)) {
            index.missing.delete(name);
            index.missing.set(name, now);
            if (index.missing.size > MISSING_MAX)
                index.missing.delete(index.missing.keys().next().value);
        }
    }
    cancellable.set_error_if_cancelled();

    let best = null, bestRank = Infinity;
    for (const file of icons.get(name) ?? []) {
        const rank = fileRank(file, px);
        // Ties go to the first path in sort order, so the choice is stable.
        if (rank < bestRank || (rank === bestRank && file.folder < best.folder)) {
            best = file;
            bestRank = rank;
        }
    }
    return best ? `${best.folder}/${name}.${best.ext}` : null;
}

/**
 * Load an image file an app named. Its own "-symbolic" images are marked
 * for recolouring, as St would have done.
 */
async function loadIconFile(path, px, cancellable) {
    const gicon = await loadImageFile(path, {size: px}, cancellable);
    if (!gicon)
        return null;
    const symbolic = /-symbolic\.(png|svg)$/i.test(path);
    return {gicon, symbolic, recolor: symbolic};
}

function samePixmaps(a, b) {
    return a.length === b.length && a.every(([w, h, bytes], i) =>
        w === b[i][0] && h === b[i][1] && bytes.equal(b[i][2]));
}

/**
 * The pixbuf for an item's pixmaps at `px` pixels. The last two made (the
 * normal and the attention icon) are kept on `owner`, so a change that
 * leaves the pixmaps alone (a status change, say) and blinking between the
 * two icons do not convert them again.
 */
function pixmapsPixbuf(owner, pixmaps, px) {
    const cache = owner._pixmapCache;
    const at = cache.findIndex(c => c.px === px &&
        (c.pixmaps === pixmaps || samePixmaps(c.pixmaps, pixmaps)));
    if (at >= 0) {
        const [hit] = cache.splice(at, 1);
        cache.push(hit); // Most recently used last.
        return hit.pixbuf;
    }
    const pixbuf = pixmapsToPixbuf(pixmaps, px);
    if (pixbuf) {
        cache.push({pixmaps, px, pixbuf});
        if (cache.length > 2)
            cache.shift();
    }
    return pixbuf;
}

/**
 * Pick the best icon for an item. App files are always read and checked by
 * us (never handed to St by path), within imageLoader's limits.
 * @param {object} owner  keeps the last two pixmap conversions
 * @param {number} px  the icon's size in device pixels
 * @returns {Promise<{gicon: Gio.Icon, symbolic: boolean, recolor: boolean}>}
 *   recolor: gicon is an app's own symbolic image, to be painted in the
 *   panel's colour
 */
async function resolveIcon(owner, item, size, px, wantSymbolic, cancellable) {
    const {name, pixmaps, themePath} = iconSource(item);

    if (name && isImagePath(name)) {
        const icon = await loadIconFile(name, px, cancellable);
        if (icon)
            return icon;
    } else if (name && isIconName(name)) {
        const names = wantSymbolic && !name.endsWith('-symbolic')
            ? [`${name}-symbolic`, name] : [name];
        for (const n of names) {
            // The app's own icon folder first, then the system theme.
            if (themePath) {
                const path = await findInThemePath(themePath, n, px, cancellable);
                const icon = path && await loadIconFile(path, px, cancellable);
                if (icon)
                    return icon;
            }
            if (hasThemeIcon(n, size) || (n === name && !pixmaps.length)) {
                return {gicon: new Gio.ThemedIcon({name: n}),
                    symbolic: n.endsWith('-symbolic'), recolor: false};
            }
        }
    }

    const pixbuf = pixmapsPixbuf(owner, pixmaps, px);
    if (pixbuf)
        return {gicon: pixbuf, symbolic: false, recolor: false};

    return {gicon: new Gio.ThemedIcon({name: FALLBACK_ICON}), symbolic: true, recolor: false};
}

// Paints every pixel in one colour, keeping the image's alpha: how St
// shows symbolic icons, for an app's own symbolic image that St can't
// recolour itself. The colour is premultiplied, like the texture.
const TINT_DECLARATIONS = 'uniform vec4 trayicons_tint;\n';
const TINT_CODE = 'cogl_color_out = trayicons_tint * cogl_color_out.a;\n';

let _TintEffect = null;

/** The tint effect class, made on first use for this GNOME version. */
function tintEffectClass() {
    if (_TintEffect)
        return _TintEffect;
    if (Shell.GLSLEffect) {
        // GNOME 46-50. The snippet hook moved from Shell to Cogl in 48.
        const hook = Shell.SnippetHook?.FRAGMENT ?? Cogl.SnippetHook.FRAGMENT;
        _TintEffect = GObject.registerClass(
        class TrayIconsTintEffect extends Shell.GLSLEffect {
            _init(params) {
                super._init(params);
                this._tintLocation = this.get_uniform_location('trayicons_tint');
            }

            vfunc_build_pipeline() {
                this.add_glsl_snippet(hook, TINT_DECLARATIONS, TINT_CODE, false);
            }

            setTint(rgba) {
                this.set_uniform_float(this._tintLocation, 4, rgba);
                this.queue_repaint();
            }
        });
    } else {
        // GNOME 51 dropped Shell.GLSLEffect for Clutter.ShaderEffect snippets.
        _TintEffect = GObject.registerClass(
        class TrayIconsTintEffect extends Clutter.ShaderEffect {
            vfunc_get_static_snippet() {
                return Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT,
                    TINT_DECLARATIONS, TINT_CODE);
            }

            setTint(rgba) {
                this.set_uniform_float('trayicons_tint', 4, rgba);
                this.queue_repaint();
            }
        });
    }
    return _TintEffect;
}

/** True while the left mouse button is held down. */
function primaryHeld() {
    try {
        const [, , mods] = global.get_pointer();
        return (mods & Clutter.ModifierType.BUTTON1_MASK) !== 0;
    } catch {
        return false;
    }
}

/** True when two touch events belong to the same finger. GJS wraps each
 * ClutterEventSequence in a new object, so compare their slots. */
function sameSequence(a, b) {
    if (!a || !b)
        return false;
    try {
        return a.get_slot() === b.get_slot();
    } catch {
        return a === b;
    }
}

/** True while it is fine to show a menu or tooltip for `actor`. */
function canInteract(actor) {
    return actor.mapped && !Main.sessionMode.isLocked;
}

/** Shared look-and-feel for both kinds of tray button. */
const TrayButtonBase = GObject.registerClass(
class TrayButtonBase extends PanelMenu.Button {
    _init(settings, accessibleName, dontCreateMenu) {
        super._init(0.5, accessibleName, dontCreateMenu);
        // GNOME 49+ opens panel menus from a click gesture. Tray icons need
        // every button (left, middle, right, scroll), so turn it off and read
        // raw events instead. Spawn recognises such buttons and replays
        // clicks to them.
        this._clickGesture?.set_enabled(false);
        this._settings = settings;
        this.add_style_class_name('trayicons-button');
        this._tooltip = null;
        this._tooltipTimeout = 0;

        this.connect('notify::hover', () => this._onHover());
        // Keyboard users get the tooltip too, when focus reaches the icon.
        this.connect('key-focus-in', () => this._onKeyFocus(true));
        this.connect('key-focus-out', () => this._onKeyFocus(false));
        this.connect('destroy', () => this._hideTooltip());
        this.applySpacing();
    }

    get trayKey() {
        return '';
    }

    tooltipText() {
        return '';
    }

    applySpacing() {
        const pad = this._settings.get_int('icon-spacing');
        this.style = `-natural-hpadding: ${pad}px; -minimum-hpadding: ${pad}px;`;
    }

    // The stage's key focus is asked directly: on GNOME 51,
    // has_key_focus() says false even for the focused actor.
    _hasFocus() {
        return global.stage.get_key_focus() === this;
    }

    // GNOME 51 opens a button's menu on Return or Space with a key
    // controller on the button, which sees keys before vfunc_event does. Put
    // one of ours ahead of it, so those keys do what a left click does; it
    // still handles the rest (the arrow key that opens the menu). Older
    // GNOME has no such controller and sends keys to vfunc_event.
    _takeKeysFirst() {
        const theirs = this.menu?._keyController;
        if (!Clutter.KeyController || !theirs || !this.get_actions().includes(theirs))
            return;
        const ours = new Clutter.KeyController();
        ours.connect('key-press', () => {
            const event = Clutter.get_current_event();
            return event?.type() === Clutter.EventType.KEY_PRESS && this._onKeyPress(event)
                ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
        });
        this.remove_action(theirs);
        this.add_action(ours);
        this.add_action(theirs);
    }

    /** Keys that act on the focused icon; true if `event` was one of them. */
    _onKeyPress(event) {
        if (!this._hasFocus())
            return false;
        const key = event.get_key_symbol();
        if (key === Clutter.KEY_Return || key === Clutter.KEY_KP_Enter ||
            key === Clutter.KEY_space) {
            this._hideTooltip();
            this._keyActivate(event);
            return true;
        }
        const state = event.get_state();
        if (key === Clutter.KEY_Menu ||
            (key === Clutter.KEY_F10 && (state & Clutter.ModifierType.SHIFT_MASK) !== 0)) {
            this._hideTooltip();
            return this._keyMenu();
        }
        return false;
    }

    /** What Return, Space or Enter do: the same as a left click. */
    _keyActivate() {}

    /** What the Menu key or Shift+F10 do. True if there was something to do. */
    _keyMenu() {
        return false;
    }

    _onKeyFocus(focused) {
        if (!focused) {
            this._hideTooltip();
            return;
        }
        if (this._settings.get_boolean('show-tooltips') && !this.menu?.isOpen)
            this._showTooltip(true);
    }

    /** The tooltip text changed: update what is shown, and the spoken description. */
    refreshTooltip() {
        const text = this.tooltipText();
        setAccessibleDescription(this, text);
        if (!this._tooltip)
            return;
        if (!text) {
            this._hideTooltip();
            return;
        }
        this._tooltip.text = text;
        this._placeTooltip();
    }

    _onHover() {
        if (this.hover && this._settings.get_boolean('show-tooltips') && !this.menu?.isOpen) {
            if (this._tooltip)
                return;
            if (GLib.get_monotonic_time() - _tooltipHiddenAt < TOOLTIP_WARM_US) {
                // Another tooltip was just closed: no waiting.
                this._showTooltip(true);
            } else if (!this._tooltipTimeout) {
                this._tooltipTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
                    TOOLTIP_DELAY_MS, () => {
                        this._tooltipTimeout = 0;
                        this._showTooltip();
                        return GLib.SOURCE_REMOVE;
                    });
            }
        } else {
            this._hideTooltip();
        }
    }

    _showTooltip(instant = false) {
        const text = this.tooltipText();
        if (!text || !(this.hover || this._hasFocus()) || this.menu?.isOpen ||
            !canInteract(this))
            return;
        if (!this._tooltip) {
            // Plain text only: app strings are never parsed as markup.
            this._tooltip = new St.Label({style_class: 'dash-label trayicons-tooltip'});
            // The real width is known only once the label is styled.
            this._tooltip.connect('notify::width', () => this._placeTooltip());
            Main.uiGroup.add_child(this._tooltip);
        }
        this._tooltip.text = text;
        this._tooltip.show();
        this._placeTooltip();
        if (instant) {
            this._tooltip.opacity = 255;
        } else {
            this._tooltip.opacity = 0;
            this._tooltip.ease({opacity: 255, duration: 120, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        }
    }

    _placeTooltip() {
        if (!this._tooltip)
            return;
        const [x, y] = this.get_transformed_position();
        const [w, h] = this.get_transformed_size();
        const tw = Math.max(this._tooltip.width, this._tooltip.get_preferred_width(-1)[1]);
        const th = Math.max(this._tooltip.height, this._tooltip.get_preferred_height(tw)[1]);
        const monitor = Main.layoutManager.findMonitorForActor(this);
        const clamp = (v, lo, size, extent) => Math.max(lo + 4, Math.min(v, lo + extent - size - 4));
        // A side panel (Dash to Panel can put the bar on the left or right):
        // icons are much taller than wide, or the bar itself is.
        const [pw, ph] = Main.panel.get_transformed_size();
        const vertical = h > w * 1.5 || ph > pw;
        let tx, ty;
        if (vertical && monitor) {
            const leftSide = x + w / 2 < monitor.x + monitor.width / 2;
            tx = leftSide ? x + w + TOOLTIP_GAP : x - tw - TOOLTIP_GAP;
            ty = clamp(Math.round(y + h / 2 - th / 2), monitor.y, th, monitor.height);
        } else {
            tx = Math.round(x + w / 2 - tw / 2);
            ty = y + h + TOOLTIP_GAP;
            if (monitor) {
                tx = clamp(tx, monitor.x, tw, monitor.width);
                // No room below (a bottom panel): show it above the icon.
                if (ty + th > monitor.y + monitor.height - 4)
                    ty = y - th - TOOLTIP_GAP;
            }
        }
        this._tooltip.set_position(Math.round(tx), Math.round(ty));
    }

    _hideTooltip() {
        if (this._tooltipTimeout) {
            GLib.source_remove(this._tooltipTimeout);
            this._tooltipTimeout = 0;
        }
        if (this._tooltip) {
            this._tooltip.destroy();
            this._tooltip = null;
            _tooltipHiddenAt = GLib.get_monotonic_time();
        }
    }

    _eventCoords() {
        const [x, y] = this.get_transformed_position();
        const [w, h] = this.get_transformed_size();
        return [Math.round(x + w / 2), Math.round(y + h)];
    }
});

export const TrayButton = GObject.registerClass({
    Signals: {'tray-changed': {param_types: [GObject.TYPE_STRING]}},
}, class TrayButton extends TrayButtonBase {
    _init(item, settings) {
        super._init(settings, item.title || item.key, false);
        this.item = item;
        this._dbusMenu = null;
        this._menuLoading = false;
        this._iconLoading = false;
        this._iconReload = false;
        // Paints an app's own symbolic image in the text colour; only there
        // while one is shown.
        this._tint = null;
        this._tintColor = null;
        // The last two pixmaps converted for this icon (see pixmapsPixbuf).
        this._pixmapCache = [];

        this._icon = new St.Icon({
            style_class: 'system-status-icon trayicons-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._icon);
        this.menu.actor.add_style_class_name('trayicons-menu');
        this._takeKeysFirst();
        // With fractional scaling St draws icons at the monitor's scale,
        // not the theme's: load app images for that, again when it changes.
        this._icon.connect('resource-scale-changed', () => this.updateIcon());

        this._desaturate = new Clutter.DesaturateEffect({factor: 1.0, enabled: false});
        this._brightness = new Clutter.BrightnessContrastEffect({enabled: false});
        this._icon.add_effect_with_name('trayicons-desaturate', this._desaturate);
        this._icon.add_effect_with_name('trayicons-brightness', this._brightness);

        item.connectObject(
            'changed', (_i, what) => this._onItemChanged(what),
            this);

        this.menu.connect('open-state-changed', (_m, open) => {
            if (open) {
                this._hideTooltip();
                // The menu takes the pointer: no click or drag follows.
                this.cancelPress();
            }
        });

        this._cancellable = new Gio.Cancellable();
        this._press = null;
        this._dragHandler = null;
        this.connect('destroy', () => {
            this.cancelPress();
            this._dragHandler = null;
            this._cancellable.cancel();
            this._dbusMenu?.destroy();
            this._dbusMenu = null;
            // The icon's effects go with it.
            this._tint = null;
            this._pixmapCache = [];
        });
        // The panel's text colour can change (overview, lock screen, theme).
        this._icon.connect('style-changed', () => this._updateTint());

        this._wrapMenuOpen();
        this._setupMenu();
        this.updateIcon();
        this.updateStatus();
        setAccessibleDescription(this, this.tooltipText());
    }

    get trayKey() {
        return this.item.key;
    }

    tooltipText() {
        return this.item.tooltip;
    }

    _setupMenu() {
        const path = this.item.menuPath;
        if (path && path === this._menuPath)
            return; // Same menu: keep it (and keep it open if it is).
        this._menuPath = path;
        this._dbusMenu?.destroy();
        this._dbusMenu = null;
        this.menu.close();
        this.menu.removeAll();
        // Fetched only when the user opens it (see _wrapMenuOpen), never
        // ahead: an app could otherwise make us build menus at will.
        if (path)
            this._dbusMenu = new DBusMenu(Gio.DBus.session, this.item.busName, path, this.menu);
    }

    /**
     * PopupMenu.open() does nothing while the menu is empty, so opening it
     * from the keyboard or by hovering over from another panel menu would
     * be lost when it was never loaded. Wrap this menu's open() (only this
     * instance) to load it first. Clicks load it in _toggleMenu instead.
     */
    _wrapMenuOpen() {
        const menu = this.menu;
        const open = menu.open.bind(menu);
        menu.open = (...args) => {
            if (menu.isOpen || !menu.isEmpty())
                return open(...args);
            this._openEmptyMenu(open, args);
            return false;
        };
    }

    async _openEmptyMenu(open, args) {
        const event = Clutter.get_current_event();
        const byKey = event?.type() === Clutter.EventType.KEY_PRESS;
        // Return or Space on the focused icon does what a left click does
        // when there is no menu to show. Arrow keys and hovering never
        // activate.
        const key = byKey ? event.get_key_symbol() : 0;
        const activates = this._hasFocus() && (key === Clutter.KEY_Return ||
            key === Clutter.KEY_KP_Enter || key === Clutter.KEY_space);
        if (!this._dbusMenu) {
            if (activates)
                this._primary();
            return;
        }
        if (this._menuLoading)
            return;
        const manager = Main.panel.menuManager;
        const activeMenu = manager.activeMenu;
        const startedAt = GLib.get_monotonic_time();
        this._menuLoading = true;
        try {
            await this._dbusMenu.prepare();
        } catch (e) {
            debug('menu prepare failed', e.message);
        } finally {
            this._menuLoading = false;
        }
        // The app decides how long that took: the button may be gone, the
        // screen locked or the icon hidden by now.
        if (this._cancellable.is_cancelled() || !canInteract(this))
            return;
        // Act only if what asked for it still holds: meanwhile the user may
        // have opened or closed a menu, or moved on.
        if (GLib.get_monotonic_time() - startedAt > LATE_MENU_OPEN_US ||
            manager.activeMenu !== activeMenu)
            return;
        const stillWanted = byKey
            ? this._hasFocus()
            : activeMenu?.isOpen && this._pointerOver(); // Hovered over from another menu.
        if (!stillWanted)
            return;
        if (this.menu.isEmpty()) {
            // An empty dbusmenu: from the keyboard, do what a click does.
            if (activates)
                this._primary();
            return;
        }
        open(...args);
        // As the shell does for menus opened from the keyboard.
        if (byKey && this.menu.isOpen)
            this.menu.actor.navigate_focus(null, St.DirectionType.TAB_FORWARD, false);
    }

    /** True while the pointer is over this button. */
    _pointerOver() {
        const [x, y] = global.get_pointer();
        const actor = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
        return actor !== null && this.contains(actor);
    }

    _onItemChanged(what) {
        switch (what) {
        case 'icon':
            this.updateIcon();
            break;
        case 'status':
            this.updateStatus();
            this.updateIcon();
            break;
        case 'menu':
            this._setupMenu();
            break;
        case 'title':
            this.accessible_name = this.item.title || this.item.key;
            // The tooltip falls back to the title.
            this.refreshTooltip();
            break;
        case 'tooltip':
            this.refreshTooltip();
            break;
        }
        this.emit('tray-changed', what);
    }

    async updateIcon() {
        // One load at a time, so a slow or stuck file can hold at most one
        // I/O thread per icon. A request that comes in meanwhile runs after.
        if (this._iconLoading) {
            this._iconReload = true;
            return;
        }
        this._iconLoading = true;
        try {
            do {
                this._iconReload = false;
                await this._loadIcon();
            } while (this._iconReload && !this._cancellable.is_cancelled());
        } finally {
            this._iconLoading = false;
        }
    }

    async _loadIcon() {
        const size = this._settings.get_int('icon-size');
        const style = this._settings.get_string('icon-style');
        // As St works out the size it draws icons at (st-icon.c).
        const scale = Math.ceil(St.ThemeContext.get_for_stage(global.stage).scale_factor *
            this._icon.get_resource_scale());
        let result;
        try {
            result = await resolveIcon(this, this.item, size, size * scale,
                style === 'symbolic', this._cancellable);
        } catch (e) {
            if (this._cancellable.is_cancelled())
                return; // The button is gone.
            if (isCancelled(e))
                this._iconReload = true; // Icon folder listings were cleared: look again.
            else
                debug('icon lookup failed', e.message);
            return;
        }
        if (this._cancellable.is_cancelled())
            return;
        this._icon.icon_size = size;
        this._icon.gicon = result.gicon;
        this._symbolic = result.symbolic;
        this._setTinted(result.recolor);
        this.updateEffects();
    }

    /**
     * St recolours symbolic icons only when it finds them by name or file
     * name; an app's own symbolic image reaches it as bytes, so we paint
     * it in the text colour with an effect instead.
     */
    _setTinted(tinted) {
        if (!tinted) {
            if (this._tint) {
                this._icon.remove_effect(this._tint);
                this._tint = null;
            }
            return;
        }
        if (!this._tint) {
            try {
                this._tint = new (tintEffectClass())();
            } catch (e) {
                debug('no tint effect', e.message);
                return; // Shown in its own colours.
            }
            this._tintColor = null;
            this._icon.add_effect_with_name('trayicons-tint', this._tint);
        }
        this._updateTint();
    }

    /** Give the tint the icon's text colour, again whenever it changes. */
    _updateTint() {
        // Not styled yet (get_theme_node() would complain): 'style-changed'
        // brings us back once it is.
        const node = this._icon.peek_theme_node();
        if (!this._tint || !node)
            return;
        const {red, green, blue, alpha} = node.get_foreground_color();
        const color = `${red},${green},${blue},${alpha}`;
        if (color === this._tintColor)
            return;
        this._tintColor = color;
        // Text colours can be translucent; St applies that to symbolic icons too.
        const a = alpha / 255;
        this._tint.setTint([red / 255 * a, green / 255 * a, blue / 255 * a, a]);
    }

    updateEffects() {
        const style = this._settings.get_string('icon-style');
        this._desaturate.enabled = style === 'desaturate' ||
            (style === 'symbolic' && !this._symbolic);
        applyToneEffects(this._icon, this._brightness, this._settings);
    }

    updateStatus() {
        const attention = this.item.status === 'NeedsAttention' &&
            this._settings.get_boolean('attention-highlight');
        if (attention)
            this.add_style_class_name('trayicons-attention');
        else
            this.remove_style_class_name('trayicons-attention');
    }

    // ---- Input --------------------------------------------------------

    vfunc_event(event) {
        const type = event.type();
        if (type === Clutter.EventType.BUTTON_PRESS) {
            this._hideTooltip();
            // A press while one is in progress: its release went to someone
            // else (a menu, the lock screen). Start over, without the grab.
            this.cancelPress();
            const button = event.get_button();
            if (button === Clutter.BUTTON_PRIMARY)
                this._pressPrimary(event);
            else if (button === Clutter.BUTTON_MIDDLE)
                this._middle();
            else if (button === Clutter.BUTTON_SECONDARY)
                this._toggleMenu();
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.TOUCH_BEGIN) {
            this._hideTooltip();
            this.cancelPress();
            this._pressPrimary(event);
            return Clutter.EVENT_STOP;
        }
        if (this._press && this._pressEvent(event, type))
            return Clutter.EVENT_STOP;
        if (type === Clutter.EventType.KEY_PRESS && this._onKeyPress(event))
            return Clutter.EVENT_STOP;
        if (type === Clutter.EventType.SCROLL)
            return this._scroll(event);
        return Clutter.EVENT_PROPAGATE;
    }

    // Keys are read here, ahead of PanelMenu.Button's own handling, so that
    // Return and Space do what a left click does instead of always toggling
    // the menu.
    _keyActivate() {
        this._primary(true);
    }

    _keyMenu() {
        this._toggleMenu(true);
        return true;
    }

    // ---- Left click or drag -------------------------------------------
    //
    // A left press can start a click or a drag to another place in the top
    // bar, so the click happens on release, once it is clear the icon was
    // not moved. Right and middle clicks still act on press.

    /** Set by the tray: receives dragBegin/dragMotion/dragEnd. */
    set dragHandler(handler) {
        this._dragHandler = handler;
    }

    _pressPrimary(event) {
        if (this.menu.isOpen) {
            this.menu.close();
            return;
        }
        const touch = event.type() === Clutter.EventType.TOUCH_BEGIN;
        // A press replayed after its button was let go (Spawn passes a
        // click on): there is no release coming, so click now.
        if (!this._dragHandler || (!touch && !primaryHeld())) {
            this._primary();
            return;
        }
        const [x, y] = event.get_coords();
        this._press = {
            x, y, touch,
            sequence: touch ? event.get_event_sequence() : null,
            dragging: false,
            grab: null,
        };
        // Keep getting the pointer while it leaves the icon.
        try {
            const grab = global.stage.grab(this);
            this._press.grab = grab;
            // Something above us took the input (a modal dialog): give up.
            if ('revoked' in grab) {
                grab.connect('notify::revoked', () => {
                    if (grab.revoked && this._press?.grab === grab)
                        this.cancelPress();
                });
            }
        } catch (e) {
            debug('press grab failed', e.message);
        }
    }

    // Returns true when the event belonged to the press in progress.
    _pressEvent(event, type) {
        const press = this._press;
        const T = Clutter.EventType;
        const ours = press.touch
            ? (type === T.TOUCH_UPDATE || type === T.TOUCH_END || type === T.TOUCH_CANCEL) &&
              sameSequence(event.get_event_sequence(), press.sequence)
            : type === T.MOTION ||
              (type === T.BUTTON_RELEASE && event.get_button() === Clutter.BUTTON_PRIMARY);
        if (type === T.KEY_PRESS && event.get_key_symbol() === Clutter.KEY_Escape) {
            this.cancelPress();
            return true;
        }
        if (!ours)
            return false;

        if (type === T.TOUCH_CANCEL ||
            (type === T.MOTION && (event.get_state() & Clutter.ModifierType.BUTTON1_MASK) === 0)) {
            // Cancelled, or the release went elsewhere (the button is up).
            this.cancelPress();
            return true;
        }
        const [x, y] = event.get_coords();
        if (type === T.MOTION || type === T.TOUCH_UPDATE) {
            if (!press.dragging) {
                const threshold = St.Settings.get().drag_threshold ?? 8;
                if (Math.hypot(x - press.x, y - press.y) < threshold)
                    return true;
                press.dragging = this._dragHandler?.dragBegin(this) ?? false;
                if (!press.dragging) {
                    // Not movable now (the tray says no): no click either.
                    this._endPress();
                    return true;
                }
            }
            this._dragHandler.dragMotion(this, x, y);
            return true;
        }
        // Released.
        const dragged = press.dragging;
        this._endPress();
        if (dragged)
            this._dragHandler?.dragEnd(this, true);
        else
            this._primary();
        return true;
    }

    _endPress() {
        const press = this._press;
        this._press = null;
        press?.grab?.dismiss();
        return press;
    }

    /** Stops a press or drag in progress; a drag puts the icon back. */
    cancelPress() {
        const press = this._endPress();
        if (press?.dragging)
            this._dragHandler?.dragEnd(this, false);
    }

    async _primary(byKey = false) {
        if (this.menu.isOpen) {
            this.menu.close();
            return;
        }
        if (this._settings.get_string('left-click-action') === 'menu' || this.item.itemIsMenu) {
            this._toggleMenu(byKey);
            return;
        }
        const token = activationToken(this.item);
        this.item.provideActivationToken(token);
        const [x, y] = this._eventCoords();
        const handled = await this.item.activate(x, y);
        if (this._cancellable.is_cancelled()) {
            // Destroyed meanwhile (the extension may be off): no timers now.
            completeActivation(token);
            return;
        }
        finishActivation(token);
        if (!handled && canInteract(this))
            this._toggleMenu(byKey);
    }

    _middle() {
        switch (this._settings.get_string('middle-click-action')) {
        case 'secondary': {
            const [x, y] = this._eventCoords();
            const token = activationToken(this.item);
            this.item.provideActivationToken(token);
            this.item.secondaryActivate(x, y);
            finishActivation(token);
            break;
        }
        case 'menu':
            this._toggleMenu();
            break;
        }
    }

    async _toggleMenu(byKey = false) {
        if (this.menu.isOpen) {
            this.menu.close();
            return;
        }
        if (this._dbusMenu) {
            const manager = Main.panel.menuManager;
            const activeMenu = manager.activeMenu;
            const startedAt = GLib.get_monotonic_time();
            let hasItems = false;
            try {
                hasItems = await this._dbusMenu.prepare();
            } catch (e) {
                debug('menu prepare failed', e.message);
            }
            // The app decides how long that took: the button may be gone,
            // the screen locked or the icon hidden meanwhile. Never open a
            // menu then, nor one the user has long moved on from (a slow
            // app) or after another menu was opened or closed.
            if (this._cancellable.is_cancelled() || !canInteract(this))
                return;
            if (manager.activeMenu !== activeMenu)
                return;
            // A slow app: open only if the user is still at the icon, so a
            // menu never pops up long after they moved on.
            if (GLib.get_monotonic_time() - startedAt > LATE_MENU_OPEN_US &&
                !(byKey ? this._hasFocus() : this._pointerOver()))
                return;
            if (hasItems) {
                this.menu.open();
                // As the shell does for menus opened from the keyboard.
                if (byKey && this.menu.isOpen)
                    this.menu.actor.navigate_focus(null, St.DirectionType.TAB_FORWARD, false);
                return;
            }
        }
        // No usable dbusmenu: let the app show its own menu.
        const [x, y] = this._eventCoords();
        this.item.contextMenu(x, y);
    }

    _scroll(event) {
        if (!this._settings.get_boolean('scroll-enabled'))
            return Clutter.EVENT_PROPAGATE;
        // Mutter turns every wheel notch and every touchpad step into one
        // discrete (up/down/left/right) event, real or emulated, on Wayland
        // and X11 alike. The smooth events that come with them are ignored,
        // so each step is sent exactly once.
        let dx = 0, dy = 0;
        switch (event.get_scroll_direction()) {
        case Clutter.ScrollDirection.UP: dy = 1; break;
        case Clutter.ScrollDirection.DOWN: dy = -1; break;
        case Clutter.ScrollDirection.LEFT: dx = -1; break;
        case Clutter.ScrollDirection.RIGHT: dx = 1; break;
        }
        // KDE semantics: positive vertical delta means "up", 120 per notch.
        if (dy)
            this.item.scroll(dy * 120, 'vertical');
        if (dx)
            this.item.scroll(dx * 120, 'horizontal');
        return Clutter.EVENT_STOP;
    }

});

/** Wraps an old XEmbed icon (Shell.TrayIcon) in a panel button. */
export const LegacyTrayButton = GObject.registerClass(
class LegacyTrayButton extends TrayButtonBase {
    _init(trayIcon, settings) {
        super._init(settings, trayIcon.title || trayIcon.wm_class || 'Tray icon', true);
        this.trayIcon = trayIcon;
        this.add_style_class_name('trayicons-legacy');

        this._bin = new St.Bin({y_align: Clutter.ActorAlign.CENTER});
        this.add_child(this._bin);
        this._bin.set_child(trayIcon);

        this._brightness = new Clutter.BrightnessContrastEffect({enabled: false});
        this._desaturate = new Clutter.DesaturateEffect({factor: 1.0, enabled: false});
        this._bin.add_effect(this._desaturate);
        this._bin.add_effect(this._brightness);

        this.connect('destroy', () => {
            // The tray manager owns the icon actor; detach it before we go.
            if (this.trayIcon.get_parent() === this._bin)
                this._bin.set_child(null);
        });

        // Titles can arrive after the icon: keep the spoken name current.
        trayIcon.connectObject('notify::title', () => {
            this.accessible_name = this.trayIcon.title || this.trayIcon.wm_class || 'Tray icon';
            this.refreshTooltip();
        }, this);

        this.updateIcon();
        setAccessibleDescription(this, this.tooltipText());
    }

    get trayKey() {
        const name = this.trayIcon.wm_class || this.trayIcon.title || 'unknown';
        return `legacy:${name}`;
    }

    get item() {
        // Minimal item-like view used by the tray for bookkeeping.
        return {
            key: this.trayKey,
            title: this.trayIcon.title || this.trayIcon.wm_class || '',
            status: 'Active',
            props: {IconName: ''},
        };
    }

    tooltipText() {
        return this.trayIcon.title || this.trayIcon.wm_class || '';
    }

    updateIcon() {
        const size = this._settings.get_int('icon-size');
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        this.trayIcon.set_size(size * scale, size * scale);
        this.updateEffects();
    }

    updateEffects() {
        const style = this._settings.get_string('icon-style');
        this._desaturate.enabled = style !== 'original';
        applyToneEffects(this._bin, this._brightness, this._settings);
    }

    updateStatus() {}

    vfunc_event(event) {
        const type = event.type();
        // Only button releases are clicks. Scrolling is not forwarded as a
        // click (it would press a button), and is left to propagate.
        if (type === Clutter.EventType.BUTTON_RELEASE) {
            this._hideTooltip();
            this._forwardClick(event);
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.BUTTON_PRESS)
            return Clutter.EVENT_STOP;
        if (type === Clutter.EventType.KEY_PRESS && this._onKeyPress(event))
            return Clutter.EVENT_STOP;
        return Clutter.EVENT_PROPAGATE;
    }

    _forwardClick(event) {
        try {
            this.trayIcon.click(event);
        } catch (e) {
            debug('legacy click failed', e.message);
        }
    }

    // Return, Space or Enter: the tray icon takes key events as clicks.
    _keyActivate(event) {
        this._forwardClick(event);
    }
});

function applyToneEffects(actor, effect, settings) {
    const opacity = settings.get_int('icon-opacity');
    const brightness = settings.get_int('icon-brightness') / 100;
    const contrast = settings.get_int('icon-contrast') / 100;
    actor.opacity = Math.round(255 * opacity / 100);
    effect.enabled = brightness !== 0 || contrast !== 0;
    effect.set_brightness(brightness);
    effect.set_contrast(contrast);
}

// A stand-in app identity that only names the activation request; it is
// never launched. The app's own AppInfo must not be used: its id makes the
// shell mark a closed-to-tray app as starting and take keyboard focus from
// the window the user is typing in.
let _standInAppInfo = null;
const ACTIVATION_GRACE_MS = 1500;
const _activationTimers = new Set();

/** Stop pending activation clean-ups (on disable). */
export function cancelPendingActivations() {
    for (const id of _activationTimers)
        GLib.source_remove(id);
    _activationTimers.clear();
    _standInAppInfo = null;
}

/**
 * An XDG activation token, so the app may bring its window to the front on
 * Wayland. Only for apps that accept one.
 */
function activationToken(item) {
    if (!item.wantsActivationToken)
        return null;
    try {
        const ctx = global.create_app_launch_context(global.get_current_time(), -1);
        _standInAppInfo ??= Gio.AppInfo.create_from_commandline('true', 'Tray Icons',
            Gio.AppInfoCreateFlags.NONE);
        return ctx.get_startup_notify_id(_standInAppInfo, []);
    } catch (e) {
        debug('no activation token', e.message);
        return null;
    }
}

/** End the activation for `token` now, so the pointer is not left "busy". */
function completeActivation(token) {
    if (!token)
        return;
    try {
        const seq = Shell.WindowTracker.get_default().get_startup_sequences()
            .find(s => s.get_id() === token);
        if (seq && !seq.get_completed())
            seq.complete();
    } catch (e) {
        debug('could not end activation', e.message);
    }
}

/**
 * If the app did not use its token (it only hid a window, say), end the
 * activation after a moment.
 */
function finishActivation(token) {
    if (!token)
        return;
    const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ACTIVATION_GRACE_MS, () => {
        _activationTimers.delete(id);
        completeActivation(token);
        return GLib.SOURCE_REMOVE;
    });
    _activationTimers.add(id);
}
