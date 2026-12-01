// SPDX-License-Identifier: GPL-2.0-or-later
// Panel buttons: one per tray icon. TrayButton shows a StatusNotifierItem,
// LegacyTrayButton hosts an old-style XEmbed icon.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {DBusMenu} from './dbusmenu.js';
import {pixmapsToPixbuf} from './statusNotifierItem.js';
import {isIconName, isImagePath, debug} from './util.js';

const TOOLTIP_DELAY_MS = 450;
const FALLBACK_ICON = 'application-x-executable-symbolic';

// One St.IconTheme per app-supplied IconThemePath, shared by all buttons.
const _themeCache = new Map();
let _defaultTheme = null;

function themeFor(path) {
    if (!path) {
        _defaultTheme ??= new St.IconTheme();
        return _defaultTheme;
    }
    let theme = _themeCache.get(path);
    if (!theme) {
        theme = new St.IconTheme();
        theme.append_search_path(path);
        _themeCache.set(path, theme);
    }
    return theme;
}

export function clearIconThemeCache() {
    _themeCache.clear();
    _defaultTheme = null;
}

function lookupFile(theme, name, size) {
    try {
        const info = theme.lookup_icon(name, size, 0);
        const file = info?.get_filename();
        return file ? Gio.FileIcon.new(Gio.File.new_for_path(file)) : null;
    } catch {
        return null;
    }
}

/**
 * Pick the best Gio.Icon for an item.
 * @returns {{gicon: Gio.Icon, symbolic: boolean}}
 */
function resolveIcon(item, size, wantSymbolic) {
    const p = item.props;
    const attention = item.status === 'NeedsAttention' &&
        (p.AttentionIconName || p.AttentionIconPixmap.length);
    const name = attention ? p.AttentionIconName : p.IconName;
    const pixmaps = attention ? p.AttentionIconPixmap : p.IconPixmap;

    if (name && isImagePath(name))
        return {gicon: Gio.FileIcon.new(Gio.File.new_for_path(name)), symbolic: false};

    if (name && isIconName(name)) {
        // App-private icon folder first, then the system theme.
        if (p.IconThemePath) {
            const theme = themeFor(p.IconThemePath);
            const sym = wantSymbolic && lookupFile(theme, `${name}-symbolic`, size);
            if (sym)
                return {gicon: sym, symbolic: true};
            const file = lookupFile(theme, name, size);
            if (file)
                return {gicon: file, symbolic: name.endsWith('-symbolic')};
        }

        const theme = themeFor(null);
        if (wantSymbolic && !name.endsWith('-symbolic') &&
            lookupFile(theme, `${name}-symbolic`, size))
            return {gicon: new Gio.ThemedIcon({name: `${name}-symbolic`}), symbolic: true};

        if (lookupFile(theme, name, size) || !pixmaps.length)
            return {gicon: new Gio.ThemedIcon({name}), symbolic: name.endsWith('-symbolic')};
    }

    const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
    const pixbuf = pixmapsToPixbuf(pixmaps, size * scale);
    if (pixbuf)
        return {gicon: pixbuf, symbolic: false};

    return {gicon: new Gio.ThemedIcon({name: FALLBACK_ICON}), symbolic: true};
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

    _onHover() {
        if (this.hover && this._settings.get_boolean('show-tooltips') && !this.menu?.isOpen) {
            if (!this._tooltipTimeout) {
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

    _showTooltip() {
        const text = this.tooltipText();
        if (!text || !this.hover || this.menu?.isOpen)
            return;
        if (!this._tooltip) {
            // Plain text only: app strings are never parsed as markup.
            this._tooltip = new St.Label({style_class: 'dash-label trayicons-tooltip'});
            // The real width is known only once the label is styled.
            this._tooltip.connect('notify::width', () => this._placeTooltip());
            Main.uiGroup.add_child(this._tooltip);
        }
        this._tooltip.text = text;
        this._tooltip.opacity = 0;
        this._tooltip.show();
        this._placeTooltip();
        this._tooltip.ease({opacity: 255, duration: 120, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
    }

    _placeTooltip() {
        if (!this._tooltip)
            return;
        const [x, y] = this.get_transformed_position();
        const [w, h] = this.get_transformed_size();
        const tw = Math.max(this._tooltip.width, this._tooltip.get_preferred_width(-1)[1]);
        const monitor = Main.layoutManager.findMonitorForActor(this);
        let tx = Math.round(x + w / 2 - tw / 2);
        if (monitor)
            tx = Math.max(monitor.x + 4, Math.min(tx, monitor.x + monitor.width - tw - 4));
        this._tooltip.set_position(tx, Math.round(y + h + 6));
    }

    _hideTooltip() {
        if (this._tooltipTimeout) {
            GLib.source_remove(this._tooltipTimeout);
            this._tooltipTimeout = 0;
        }
        if (this._tooltip) {
            this._tooltip.destroy();
            this._tooltip = null;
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
        this._scrollAccum = 0;

        this._icon = new St.Icon({
            style_class: 'system-status-icon trayicons-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._icon);
        this.menu.actor.add_style_class_name('trayicons-menu');

        this._desaturate = new Clutter.DesaturateEffect({factor: 1.0});
        this._brightness = new Clutter.BrightnessContrastEffect();
        this._icon.add_effect_with_name('trayicons-desaturate', this._desaturate);
        this._icon.add_effect_with_name('trayicons-brightness', this._brightness);

        item.connectObject(
            'changed', (_i, what) => this._onItemChanged(what),
            this);

        this.menu.connect('open-state-changed', (_m, open) => {
            if (open)
                this._hideTooltip();
        });

        this.connect('destroy', () => {
            this._dbusMenu?.destroy();
            this._dbusMenu = null;
        });

        this._setupMenu();
        this.updateIcon();
        this.updateStatus();
    }

    get trayKey() {
        return this.item.key;
    }

    tooltipText() {
        return this.item.tooltip;
    }

    _setupMenu() {
        this._dbusMenu?.destroy();
        this._dbusMenu = null;
        this.menu.removeAll();
        const path = this.item.menuPath;
        if (path)
            this._dbusMenu = new DBusMenu(Gio.DBus.session, this.item.busName, path, this.menu);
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
            break;
        }
        this.emit('tray-changed', what);
    }

    updateIcon() {
        const size = this._settings.get_int('icon-size');
        const style = this._settings.get_string('icon-style');
        const {gicon, symbolic} = resolveIcon(this.item, size, style === 'symbolic');
        this._icon.icon_size = size;
        this._icon.gicon = gicon;
        this._symbolic = symbolic;
        this.updateEffects();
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
            const button = event.get_button();
            if (button === Clutter.BUTTON_PRIMARY)
                this._primary();
            else if (button === Clutter.BUTTON_MIDDLE)
                this._middle();
            else if (button === Clutter.BUTTON_SECONDARY)
                this._toggleMenu();
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.TOUCH_BEGIN) {
            this._hideTooltip();
            this._primary();
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.SCROLL)
            return this._scroll(event);
        return Clutter.EVENT_PROPAGATE;
    }

    vfunc_key_press_event(event) {
        const sym = event.get_key_symbol();
        if (sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter ||
            sym === Clutter.KEY_space) {
            this._toggleMenu();
            return Clutter.EVENT_STOP;
        }
        return super.vfunc_key_press_event(event);
    }

    async _primary() {
        if (this.menu.isOpen) {
            this.menu.close();
            return;
        }
        if (this._settings.get_string('left-click-action') === 'menu' || this.item.itemIsMenu) {
            this._toggleMenu();
            return;
        }
        this.item.provideActivationToken(activationToken());
        const [x, y] = this._eventCoords();
        const handled = await this.item.activate(x, y);
        if (!handled)
            this._toggleMenu();
    }

    _middle() {
        switch (this._settings.get_string('middle-click-action')) {
        case 'secondary': {
            const [x, y] = this._eventCoords();
            this.item.provideActivationToken(activationToken());
            this.item.secondaryActivate(x, y);
            break;
        }
        case 'menu':
            this._toggleMenu();
            break;
        }
    }

    async _toggleMenu() {
        if (this.menu.isOpen) {
            this.menu.close();
            return;
        }
        if (this._dbusMenu) {
            let hasItems = false;
            try {
                hasItems = await this._dbusMenu.prepare();
            } catch (e) {
                debug('menu prepare failed', e.message);
            }
            if (hasItems && this.get_stage()) {
                this.menu.open();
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
        let dx = 0, dy = 0;
        switch (event.get_scroll_direction()) {
        case Clutter.ScrollDirection.UP: dy = 1; break;
        case Clutter.ScrollDirection.DOWN: dy = -1; break;
        case Clutter.ScrollDirection.LEFT: dx = -1; break;
        case Clutter.ScrollDirection.RIGHT: dx = 1; break;
        case Clutter.ScrollDirection.SMOOTH: {
            // Smooth scrolling: accumulate until we have a whole notch.
            const [, sdy] = event.get_scroll_delta();
            this._scrollAccum += sdy;
            if (Math.abs(this._scrollAccum) < 1)
                return Clutter.EVENT_STOP;
            dy = this._scrollAccum > 0 ? -1 : 1;
            this._scrollAccum = 0;
            break;
        }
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

        this._brightness = new Clutter.BrightnessContrastEffect();
        this._desaturate = new Clutter.DesaturateEffect({factor: 1.0});
        this._bin.add_effect(this._desaturate);
        this._bin.add_effect(this._brightness);

        this.connect('destroy', () => {
            // The tray manager owns the icon actor; detach it before we go.
            if (this.trayIcon.get_parent() === this._bin)
                this._bin.set_child(null);
        });

        this.updateIcon();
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
        if (type === Clutter.EventType.BUTTON_RELEASE || type === Clutter.EventType.SCROLL) {
            this._hideTooltip();
            try {
                this.trayIcon.click(event);
            } catch (e) {
                debug('legacy click failed', e.message);
            }
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.BUTTON_PRESS)
            return Clutter.EVENT_STOP;
        return Clutter.EVENT_PROPAGATE;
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

function activationToken() {
    try {
        const ctx = global.create_app_launch_context(global.get_current_time(), -1);
        return ctx.get_startup_notify_id(null, []);
    } catch {
        return null;
    }
}
