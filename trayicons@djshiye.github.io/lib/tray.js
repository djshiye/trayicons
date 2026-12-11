// SPDX-License-Identifier: GPL-2.0-or-later
// The tray: a row in the top bar holding every tray button, in the user's
// chosen order, with an optional overflow drawer for less important icons.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {
    TrayButton, LegacyTrayButton, clearIconThemeCache, cancelPendingActivations,
} from './trayButton.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {ForeignIcon, isNotTaken} from './foreign.js';
import {Debouncer, cleanString, isIconName, debug, warn} from './util.js';

const MAX_KNOWN_ICONS = 100;
const MAX_ARRIVALS = 256;
const MAX_ORDER = 256;

// The icon the settings window shows for an app. Its installed launcher's
// icon is best: Electron apps (Slack, Teams) name their tray image after a
// temporary file, and Qt apps (Zoom) send pixels with no name at all.
function settingsIconName(item) {
    const icon = item.app?.get_app_info?.()?.get_icon?.();
    const names = icon instanceof Gio.ThemedIcon ? icon.get_names() : [];
    const fromApp = names.find(n => isIconName(n));
    if (fromApp)
        return fromApp;
    const own = item.props?.IconName;
    return isIconName(own) ? own : '';
}

// The hand-closed pointer while an icon is dragged. GNOME 50+ sets cursors
// per actor (the icon holds the pointer grab); older versions on the display.
function setDragCursor(actor, dragging) {
    try {
        if (typeof actor.set_cursor_type === 'function') {
            actor.set_cursor_type(dragging ? Clutter.CursorType.GRABBING : Clutter.CursorType.INHERIT);
        } else if (typeof global.display.set_cursor === 'function') {
            global.display.set_cursor(dragging
                ? Meta.Cursor.GRABBING ?? Meta.Cursor.DND_IN_DRAG
                : Meta.Cursor.DEFAULT);
        }
    } catch (e) {
        debug('drag cursor', e.message);
    }
}

export class Tray {
    constructor(settings, watcher) {
        this._settings = settings;
        this._watcher = watcher;
        this._buttons = new Map(); // uniqueKey (or legacy actor) -> button
        this._foreign = new Map(); // ext:role -> ForeignIcon (other extensions' buttons)
        this._foreignBox = null;   // the panel box they are taken from
        this._foreignIds = [];
        this._arrival = new Map(); // key -> arrival sequence, for stable order
        this._seq = 0;
        this._roleSeq = 0;
        this._legacyManager = null;
        this._drag = null; // {button, inDrawer, startKeys} while an icon is dragged
        this._knownWriter = new Debouncer(1500, () => this._writeKnownIcons());
        this._knownCache = null;   // parsed known-icons, until the setting changes
        this._placing = false;     // true while _placeBox moves our own box

        this._box = new St.BoxLayout({
            style_class: 'trayicons-box',
            y_align: Clutter.ActorAlign.FILL,
            reactive: false,
        });
        this._drawer = this._makeDrawerButton();
        this._applyDrawerSpacing();
        this._box.add_child(this._drawer.container);

        this._placeBox();
        // Another extension (a dock or panel manager) may move the whole tray
        // to a different parent: the buttons we took belong to the old one.
        this._parentId = this._box.connect('parent-set', () => this._onParentSet());
        // When GNOME Shell tears the panel down (logout, shutdown) it destroys our box
        // with everything in it, before disable() runs. From then on nothing may touch
        // the buttons: some are already disposed.
        this._boxGone = false;
        this._layoutIdle = 0;
        this._boxDestroyId = this._box.connect('destroy', () => {
            this._boxGone = true;
        });

        watcher.connectObject(
            'item-added', (_w, item) => this._addItem(item),
            'item-removed', (_w, item) => this._removeItem(item),
            this);
        for (const item of watcher.items)
            this._addItem(item);

        this._settingsIds = [
            ['tray-position', () => this._placeBox()],
            ['tray-index', () => this._placeBox()],
            ['icon-size', () => this._forEach(b => b.updateIcon())],
            ['icon-style', () => this._forEach(b => b.updateIcon())],
            ['icon-spacing', () => {
                this._forEach(b => b.applySpacing());
                this._spaceForeign();
                this._applyDrawerSpacing();
            }],
            ['icon-opacity', () => this._forEach(b => b.updateEffects())],
            ['icon-brightness', () => this._forEach(b => b.updateEffects())],
            ['icon-contrast', () => this._forEach(b => b.updateEffects())],
            ['attention-highlight', () => this._forEach(b => b.updateStatus())],
            ['group-style', () => this._updateGroupStyle()],
            ['icon-order', () => this._onOrderChanged()],
            ['known-icons', () => (this._knownCache = null)],
            ['hidden-icons', () => this._layout()],
            ['collapsed-icons', () => this._layout()],
            ['overflow-expanded', () => this._layout()],
            ['hide-passive', () => this._layout()],
            ['legacy-tray', () => this._updateLegacy()],
        ].map(([key, fn]) => settings.connect(`changed::${key}`, fn));

        // Hide the tray on the lock screen; the watcher stays alive so apps
        // keep their icons registered while the screen is locked.
        this._sessionId = Main.sessionMode.connect('updated', () => this._updateLocked());
        this._themeId = St.TextureCache.get_default().connect('icon-theme-changed', () => {
            clearIconThemeCache();
            this._forEach(b => b.updateIcon());
        });
        // Pixmaps and app image files are loaded at the screen's scale:
        // load them again when it changes.
        this._themeContext = St.ThemeContext.get_for_stage(global.stage);
        this._scaleId = this._themeContext.connect('notify::scale-factor',
            () => this._forEach(b => b.updateIcon()));

        this._updateGroupStyle();
        this._updateLegacy();
        this._updateLocked();
        this._layout();
    }

    // ---- Placement ----------------------------------------------------

    _placeBox() {
        const boxes = {
            left: Main.panel._leftBox,
            center: Main.panel._centerBox,
            right: Main.panel._rightBox,
        };
        const target = boxes[this._settings.get_string('tray-position')] ?? Main.panel._rightBox;
        // Moving to another area: give the extensions' buttons back first,
        // next to where the tray was.
        if (this._foreignBox && this._foreignBox !== target)
            this._releaseForeign();
        const parent = this._box.get_parent();
        this._placing = true;
        try {
            if (parent && parent !== target)
                parent.remove_child(this._box);
            // tray-index counts the area's other buttons, but not the ones the
            // tray takes in (they are inside it once taken, outside before).
            const others = target.get_children().filter(c =>
                c !== this._box && !this._takeableRole(c));
            const ref = others[Math.max(0, this._settings.get_int('tray-index'))];
            let index = ref ? target.get_children().indexOf(ref) : target.get_n_children();
            if (parent === target) {
                if (target.get_children().indexOf(this._box) < index)
                    index--;
                target.set_child_at_index(this._box, index);
            } else {
                target.insert_child_at_index(this._box, index);
            }
        } finally {
            this._placing = false;
        }
        if (!Main.sessionMode.isLocked)
            this._watchForeign(target);
    }

    // Our box got a new parent that we did not choose: let go of the buttons
    // taken from the old one, and take from the new one instead.
    _onParentSet() {
        if (this._placing || !this._box)
            return;
        const parent = this._box.get_parent();
        if (parent === this._foreignBox)
            return;
        this._releaseForeign();
        if (parent && !Main.sessionMode.isLocked)
            this._watchForeign(parent);
        this._layout();
    }

    // ---- Other extensions' buttons -------------------------------------

    /** Takes other extensions' buttons from `box` (the tray's panel box). */
    _watchForeign(box) {
        if (box === this._foreignBox)
            return;
        this._releaseForeign();
        this._foreignBox = box;
        this._foreignIds = [box.connect('child-added', () => this._takeForeignSoon())];
        this._takeForeign();
    }

    // An extension adds its button to the box right after naming it in the
    // status area; take it once that call is done.
    _takeForeignSoon() {
        if (this._foreignIdle || this._boxGone)
            return;
        this._foreignIdle = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._foreignIdle = 0;
            this._takeForeign();
            return GLib.SOURCE_REMOVE;
        });
    }

    /** The status-area name of `container` when the tray may take it in. */
    _takeableRole(container) {
        for (const [role, button] of Object.entries(Main.panel.statusArea)) {
            if (button?.container !== container)
                continue;
            if (isNotTaken(role))
                return null;
            return role;
        }
        return null;
    }

    _takeForeign() {
        const box = this._foreignBox;
        if (!box || !this._box || Main.sessionMode.isLocked)
            return;
        let taken = false;
        for (const container of box.get_children()) {
            const role = this._takeableRole(container);
            const button = role && Main.panel.statusArea[role];
            if (!button || this._foreign.has(`ext:${role}`))
                continue;
            const kids = box.get_children();
            const before = kids.indexOf(container) < kids.indexOf(this._box);
            const icon = new ForeignIcon(role, button, this);
            icon.before = before;
            // Where it sat: right before its nearest neighbour that stays in
            // the panel, so it can go back to the very same place.
            icon.nextSibling = kids.slice(kids.indexOf(container) + 1).find(c =>
                c === this._box ||
                (!this._takeableRole(c) && ![...this._foreign.values()].some(f => f.container === c))) ?? null;
            icon.destroyId = container.connect('destroy', () => this._forgetForeign(icon, true));
            // Its extension may move it elsewhere itself: let it go then.
            icon.parentId = container.connect('parent-set', () => {
                if (!this._movingForeign && container.get_parent() !== this._box)
                    this._forgetForeign(icon);
            });
            this._movingForeign = true;
            icon.moveTo(this._box);
            this._movingForeign = false;
            this._foreign.set(icon.trayKey, icon);
            if (!this._arrival.has(icon.trayKey))
                this._arrival.set(icon.trayKey, this._seq++);
            icon.applySpacing(this._settings.get_int('icon-spacing'));
            taken = true;
            debug('took extension button', role);
        }
        if (taken)
            this._layout();
    }

    // Its extension destroyed it (turned off) or moved it away.
    // `dying`: its button is being destroyed. Its siblings may be going too (the
    // Shell tearing the panel down), so the relayout waits for the main loop.
    _forgetForeign(icon, dying = false) {
        if (this._foreign.get(icon.trayKey) !== icon)
            return;
        this._foreign.delete(icon.trayKey);
        icon.container.disconnect(icon.destroyId);
        icon.container.disconnect(icon.parentId);
        icon.release();
        if (dying || this._boxGone) {
            this._layoutSoon();
            return;
        }
        this._layout();
        // Moved back next to the tray: take it in again.
        this._takeForeignSoon();
    }

    _layoutSoon() {
        if (this._layoutIdle || this._boxGone || !this._box)
            return;
        this._layoutIdle = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._layoutIdle = 0;
            this._layout();
            this._takeForeignSoon();
            return GLib.SOURCE_REMOVE;
        });
    }

    _spaceForeign() {
        const pad = this._settings.get_int('icon-spacing');
        for (const icon of this._foreign.values())
            icon.applySpacing(pad);
    }

    /** Gives every taken button back to its panel box, next to the tray. */
    _releaseForeign() {
        if (this._foreignIdle) {
            GLib.source_remove(this._foreignIdle);
            this._foreignIdle = 0;
        }
        const box = this._foreignBox;
        this._foreignIds.forEach(id => box?.disconnect(id));
        this._foreignIds = [];
        // In their order in the tray: the ones that were before it go back
        // before it, the others after it.
        const kids = this._box?.get_children() ?? [];
        const icons = [...this._foreign.values()]
            .sort((a, b) => kids.indexOf(a.container) - kids.indexOf(b.container));
        this._foreign.clear();
        const home = box && this._box?.get_parent() === box;
        let lastAfter = null; // the last one put after the tray, to keep their order
        this._movingForeign = true;
        for (const icon of icons) {
            const c = icon.container;
            c.disconnect(icon.destroyId);
            c.disconnect(icon.parentId);
            icon.release();
            if (!box) {
                c.get_parent()?.remove_child(c);
                continue;
            }
            const show = icon.wantVisible;
            c.get_parent()?.remove_child(c);
            const next = icon.nextSibling;
            // Only compared, never called: the neighbour may be destroyed.
            if (next && box.get_children().includes(next)) {
                // Back right before the neighbour it had.
                box.insert_child_below(c, next);
            } else if (!home) {
                box.add_child(c);
            } else if (icon.before) {
                box.insert_child_below(c, this._box);
            } else {
                box.insert_child_above(c, lastAfter ?? this._box);
                lastAfter = c;
            }
            c.visible = show; // being added showed it
        }
        this._movingForeign = false;
        this._foreignBox = null;
    }

    _updateGroupStyle() {
        if (this._settings.get_string('group-style') === 'glass')
            this._box.add_style_class_name('trayicons-glass');
        else
            this._box.remove_style_class_name('trayicons-glass');
    }

    _updateLocked() {
        const locked = Main.sessionMode.isLocked;
        // When unlocked: the panel re-adds its own indicators on every
        // session-mode change, which pushes our box to the start of its area.
        // Our handler runs after the panel's, so put the box back in place.
        if (locked) {
            this._icons().forEach(b => b.cancelPress?.());
            this._forEach(b => b.menu?.close?.());
            // The tray hides on the lock screen; extensions' buttons that
            // stay there go back to the panel (taken in again on unlock).
            this._releaseForeign();
        }
        else
            this._placeBox();
        this._box.visible = !locked;
        // Buttons another extension moved out of our box are hidden too.
        this._layout();
    }

    // ---- Drawer (overflow) --------------------------------------------

    _makeDrawerButton() {
        const button = new PanelMenu.Button(0.5, _('Tray drawer'), true);
        button._clickGesture?.set_enabled(false);
        button.add_style_class_name('trayicons-button');
        button.add_style_class_name('trayicons-drawer');
        this._drawerIcon = new St.Icon({
            style_class: 'system-status-icon',
            icon_name: 'pan-start-symbolic',
        });
        button.add_child(this._drawerIcon);
        button.connect('event', (_a, event) => {
            const t = event.type();
            const primary = t === Clutter.EventType.BUTTON_PRESS &&
                event.get_button() === Clutter.BUTTON_PRIMARY;
            if (primary || t === Clutter.EventType.TOUCH_BEGIN) {
                this._settings.set_boolean('overflow-expanded',
                    !this._settings.get_boolean('overflow-expanded'));
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        button.connect('key-press-event', (_a, event) => {
            const sym = event.get_key_symbol();
            if (sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter ||
                sym === Clutter.KEY_space) {
                this._settings.set_boolean('overflow-expanded',
                    !this._settings.get_boolean('overflow-expanded'));
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        return button;
    }

    // The drawer is a plain PanelMenu.Button, so give it the same padding
    // as the tray buttons (TrayButtonBase.applySpacing).
    _applyDrawerSpacing() {
        const pad = this._settings.get_int('icon-spacing');
        this._drawer.style = `-natural-hpadding: ${pad}px; -minimum-hpadding: ${pad}px;`;
    }

    // ---- Items --------------------------------------------------------

    _addItem(item) {
        if (this._buttons.has(item.uniqueKey))
            return;
        const button = new TrayButton(item, this._settings);
        button.dragHandler = this;
        button.connect('tray-changed', (_b, what) => {
            // Only a status change can show or hide an icon; a new title
            // only needs saving for the settings window.
            if (what === 'status')
                this._layout();
            else if (what === 'title')
                this._scheduleKnown();
        });
        this._addButton(item.uniqueKey, button);
    }

    _removeItem(item) {
        const button = this._buttons.get(item.uniqueKey);
        if (!button)
            return;
        this._buttons.delete(item.uniqueKey);
        button.destroy();
        this._layout();
        this._knownWriter.schedule();
    }

    _addButton(id, button) {
        this._buttons.set(id, button);
        if (!this._arrival.has(button.trayKey)) {
            this._arrival.set(button.trayKey, this._seq++);
            this._trimArrival();
        }
        this._box.add_child(button.container);

        // Register like any other indicator, so the panel, Fedora Glass's
        // panel effects and other extensions treat tray icons as first-class
        // panel buttons.
        const role = `trayicons-${this._roleSeq++}`;
        Main.panel.statusArea[role] = button;
        button.connect('destroy', () => {
            if (Main.panel.statusArea[role] === button)
                delete Main.panel.statusArea[role];
        });
        if (typeof Main.panel._onMenuSet === 'function')
            Main.panel._onMenuSet(button);
        else
            Main.panel.menuManager.addMenu(button.menu);

        this._layout();
        this._knownWriter.schedule();
    }

    // App keys are chosen by apps, so keep the arrival map bounded: forget
    // the oldest keys that no current button uses.
    _trimArrival() {
        if (this._arrival.size <= MAX_ARRIVALS)
            return;
        const live = new Set(this._icons().map(b => b.trayKey));
        for (const key of this._arrival.keys()) {
            if (this._arrival.size <= MAX_ARRIVALS)
                break;
            if (!live.has(key))
                this._arrival.delete(key);
        }
    }

    // Saving known-icons is already booked when the writer is pending.
    _scheduleKnown() {
        if (!this._knownWriter.pending)
            this._knownWriter.schedule();
    }

    // "Reset order" empties icon-order: the order then comes from the stored
    // known-icons list, so put that back to the order the apps arrived in.
    _onOrderChanged() {
        if (this._settings.get_strv('icon-order').length === 0)
            this._writeKnownIcons(false, true);
        this._layout();
    }

    /** True when the tray (or the box holding it) stacks icons top to bottom. */
    _isVertical() {
        // St.BoxLayout has `orientation` since GNOME 48 and warns when `vertical` is
        // read; older Shells only have `vertical`.
        const v = a => !!a && ('orientation' in a
            ? a.orientation === Clutter.Orientation.VERTICAL
            : a.vertical === true);
        return v(this._box) || v(this._box?.get_parent());
    }

    /** Tray buttons and taken extension buttons. */
    _icons() {
        return [...this._buttons.values(), ...this._foreign.values()];
    }

    _forEach(fn) {
        for (const b of this._buttons.values())
            fn(b);
    }

    /**
     * Returns key => rank for sorting icons: the user's icon-order first,
     * then the stored known-icons list (kept in top-bar order, so the order
     * survives a new login and the shell disabling and enabling us), then
     * the order the apps arrived in.
     */
    _ranker(knownKeys) {
        const order = this._settings.get_strv('icon-order');
        return key => {
            let i = order.indexOf(key);
            if (i >= 0)
                return i;
            i = knownKeys.indexOf(key);
            if (i >= 0)
                return order.length + i;
            return order.length + knownKeys.length + (this._arrival.get(key) ?? 0);
        };
    }

    /** Sort and show/hide every button according to the settings. */
    _layout() {
        if (!this._box || this._boxGone)
            return;
        const hidden = new Set(this._settings.get_strv('hidden-icons'));
        const collapsed = new Set(this._settings.get_strv('collapsed-icons'));
        const expanded = this._settings.get_boolean('overflow-expanded');
        const hidePassive = this._settings.get_boolean('hide-passive');

        const rank = this._ranker(this._readKnownIcons().map(e => e.key));
        const buttons = this._icons()
            .map(b => [rank(b.trayKey), b])
            .sort(([a], [b]) => a - b)
            .map(([, b]) => b);

        // Drawer icons first (they slide out next to the arrow), then the rest.
        const drawerItems = buttons.filter(b => collapsed.has(b.trayKey) && !hidden.has(b.trayKey));
        const mainItems = buttons.filter(b => !collapsed.has(b.trayKey));

        // Another extension (a dock or panel manager) may have moved a button
        // elsewhere; only order the ones that are still ours.
        // While an icon is dragged it is where the pointer put it.
        let index = 0;
        for (const b of this._drag ? [] : [this._drawer, ...drawerItems, ...mainItems]) {
            if (b.container.get_parent() !== this._box)
                continue;
            // Moving a child always removes, re-adds and relayouts it, even
            // to its own place, and this runs on every status change.
            if (this._box.get_child_at_index(index) !== b.container)
                this._box.set_child_at_index(b.container, index);
            index++;
        }

        const locked = Main.sessionMode.isLocked;
        for (const b of buttons) {
            const key = b.trayKey;
            const passive = hidePassive && b.item?.status === 'Passive';
            const visible = !locked && !hidden.has(key) && !passive &&
                (!collapsed.has(key) || expanded);
            if (b.setShown)
                b.setShown(visible); // an extension's button: it may hide it too
            else
                b.container.visible = visible;
            if (!visible)
                b.menu?.close?.();
        }

        // An extension's button that its own extension hides does not count.
        const anyInDrawer = drawerItems.some(b =>
            !(hidePassive && b.item?.status === 'Passive') &&
            !(b.setShown && !b.wantVisible));
        this._drawer.container.visible = anyInDrawer;
        const vertical = this._isVertical();
        this._drawerIcon.icon_name = vertical
            ? (expanded ? 'pan-down-symbolic' : 'pan-up-symbolic')
            : (expanded ? 'pan-end-symbolic' : 'pan-start-symbolic');
        this._drawer.accessible_name = expanded ? _('Hide extra tray icons') : _('Show more tray icons');
        this._scheduleKnown();
    }

    // ---- Dragging icons to a new place --------------------------------
    //
    // TrayButton tells us when a left press turns into a drag. The icon moves
    // live among the icons of its own group (top bar or drawer); dropping it
    // saves the new order in icon-order, so it stays across restarts.

    /** The visible icons of one group, in top-bar order. */
    _groupButtons(inDrawer) {
        const collapsed = new Set(this._settings.get_strv('collapsed-icons'));
        const kids = this._box.get_children();
        return this._icons()
            .filter(b => b.container.get_parent() === this._box && b.container.visible &&
                collapsed.has(b.trayKey) === inDrawer)
            .sort((a, b) => kids.indexOf(a.container) - kids.indexOf(b.container));
    }

    dragBegin(button) {
        if (this._drag || !this._box || Main.sessionMode.isLocked ||
            button.container.get_parent() !== this._box)
            return false;
        const inDrawer = this._settings.get_strv('collapsed-icons').includes(button.trayKey);
        const group = this._groupButtons(inDrawer);
        if (!group.includes(button))
            return false;
        this._drag = {button, inDrawer, startKeys: group.map(b => b.trayKey)};
        button.menu?.close?.();
        const actor = button.dragActor ?? button;
        actor.add_style_class_name('trayicons-dragging');
        setDragCursor(actor, true);
        return true;
    }

    dragMotion(button, stageX, stageY) {
        if (this._drag?.button !== button)
            return;
        const others = this._groupButtons(this._drag.inDrawer).filter(b => b !== button);
        if (!others.length)
            return;
        // Dash to Panel and others can put the top bar on a screen side,
        // which stacks the tray from top to bottom.
        const vertical = this._isVertical();
        const rtl = !vertical && this._box.get_text_direction() === Clutter.TextDirection.RTL;
        const pos = vertical ? stageY : stageX;
        // How many icons the pointer has passed, in reading order.
        let k = 0;
        for (const b of others) {
            const [bx, by] = b.container.get_transformed_position();
            const [bw, bh] = b.container.get_transformed_size();
            const centre = vertical ? by + bh / 2 : bx + bw / 2;
            if (rtl ? pos < centre : pos > centre)
                k++;
        }
        const kids = this._box.get_children();
        const cur = kids.indexOf(button.container);
        let dest;
        if (k < others.length) {
            dest = kids.indexOf(others[k].container);
            if (cur < dest)
                dest--;
        } else {
            dest = kids.indexOf(others[others.length - 1].container);
            if (cur > dest)
                dest++;
        }
        if (cur >= 0 && dest !== cur)
            this._box.set_child_at_index(button.container, dest);
    }

    dragEnd(button, commit) {
        const drag = this._drag;
        if (drag?.button !== button)
            return;
        this._drag = null;
        const actor = button.dragActor ?? button;
        actor.remove_style_class_name('trayicons-dragging');
        setDragCursor(actor, false);
        if (!this._box)
            return;

        const keys = this._groupButtons(drag.inDrawer).map(b => b.trayKey);
        const at = keys.indexOf(button.trayKey);
        if (!commit || at < 0 || JSON.stringify(keys) === JSON.stringify(drag.startKeys)) {
            this._layout();
            return;
        }
        // Every app's place, the ones not running too, with the dragged icon
        // moved next to its new neighbour.
        const order = this._fullOrder().filter(k => k !== button.trayKey);
        let i = at + 1 < keys.length ? order.indexOf(keys[at + 1]) : order.indexOf(keys[at - 1]) + 1;
        if (i < 0)
            i = order.length;
        order.splice(i, 0, button.trayKey);
        const old = this._settings.get_strv('icon-order');
        const next = order.slice(0, MAX_ORDER);
        if (JSON.stringify(old) === JSON.stringify(next))
            this._layout();
        else
            this._settings.set_strv('icon-order', next); // runs _layout
    }

    /** Every known icon key (running or not), in the current order. */
    _fullOrder() {
        const known = this._readKnownIcons().map(e => e.key);
        const rank = this._ranker(known);
        const live = this._icons().map(b => b.trayKey);
        // Only apps still listed or running: forgotten keys would otherwise
        // pile up until a new place no longer fits under MAX_ORDER.
        const wanted = new Set([...known, ...live]);
        const keys = new Set([
            ...this._settings.get_strv('icon-order').filter(k => wanted.has(k)),
            ...known,
            ...live,
        ]);
        keys.delete('');
        return [...keys].sort((a, b) => rank(a) - rank(b));
    }

    // ---- Known icons (for the preferences window) ----------------------

    /** The stored known-icons entries that parse, in their stored order. */
    _readKnownIcons() {
        if (this._knownCache)
            return this._knownCache;
        const entries = [];
        for (const raw of this._settings.get_strv('known-icons')) {
            try {
                const e = JSON.parse(raw);
                if (typeof e?.key === 'string')
                    entries.push(e);
            } catch {}
        }
        this._knownCache = entries;
        return entries;
    }

    // allInactive: the tray is going away, so no app counts as running.
    // byArrival: sort running apps in the order they arrived, then the others
    // as stored (used when the user resets the order).
    _writeKnownIcons(allInactive = false, byArrival = false) {
        if (!this._settings)
            return;
        const old = this._settings.get_strv('known-icons');
        const stored = this._readKnownIcons();
        const storedKeys = stored.map(e => e.key);
        const live = new Set(this._icons().map(b => b.trayKey));
        const rank = byArrival
            ? key => (live.has(key)
                ? this._arrival.get(key) ?? 0
                : Number.MAX_SAFE_INTEGER / 2 + Math.max(0, storedKeys.indexOf(key)))
            : this._ranker(storedKeys);

        // Every app seen so far, in top-bar order. Apps that are not running
        // keep their place, so they come back to it when they start again.
        const entries = new Map();
        for (const e of stored) {
            if (!entries.has(e.key))
                entries.set(e.key, {...e, active: false, rank: rank(e.key)});
        }
        for (const b of this._buttons.values()) {
            const key = cleanString(b.trayKey, 128);
            entries.set(key, {
                key,
                title: cleanString(b.item.title, 128),
                iconName: settingsIconName(b.item),
                active: !allInactive,
                rank: rank(b.trayKey),
            });
        }
        for (const icon of this._foreign.values()) {
            const key = cleanString(icon.trayKey, 128);
            entries.set(key, {
                key,
                title: cleanString(icon.title, 128),
                iconName: isIconName(icon.iconName) ? icon.iconName : '',
                active: !allInactive,
                rank: rank(icon.trayKey),
            });
        }
        const sorted = [...entries.values()].sort((a, b) => a.rank - b.rank);
        // Over the cap, forget the last apps that are not running.
        let forgot = false;
        while (sorted.length > MAX_KNOWN_ICONS) {
            const i = sorted.findLastIndex(e => !e.active);
            sorted.splice(i >= 0 ? i : sorted.length - 1, 1);
            forgot = true;
        }

        // A new title alone is not worth a write (some apps change theirs
        // every few seconds), unless the stored one is still empty.
        const titles = new Map(stored.map(e => [e.key, e.title]));
        const text = (e, title) => JSON.stringify(
            {key: e.key, title, iconName: e.iconName, active: e.active});
        const wanted = sorted.map(e => text(e, titles.get(e.key) || e.title));
        if (byArrival ? JSON.stringify(old) !== JSON.stringify(sorted.map(e => text(e, e.title)))
            : JSON.stringify(old) !== JSON.stringify(wanted))
            this._settings.set_strv('known-icons', sorted.map(e => text(e, e.title)));

        // Forgotten apps leave no hidden/drawer marks behind.
        if (forgot) {
            const known = new Set(sorted.map(e => e.key));
            for (const name of ['hidden-icons', 'collapsed-icons']) {
                const list = this._settings.get_strv(name);
                const kept = list.filter(k => known.has(k));
                if (kept.length !== list.length)
                    this._settings.set_strv(name, kept);
            }
        }
    }

    // ---- Legacy XEmbed tray -------------------------------------------

    _updateLegacy() {
        const want = this._settings.get_boolean('legacy-tray');
        if (want && !this._legacyManager)
            this._startLegacy();
        else if (!want && this._legacyManager)
            this._stopLegacy();
    }

    _startLegacy() {
        if (!Shell.TrayManager) {
            debug('legacy tray not available in this GNOME version');
            return;
        }
        try {
            // XEmbed icons are drawn on an X background colour; use the
            // panel's so icons without transparency blend in.
            const params = {};
            try {
                const color = Main.panel.get_theme_node().get_background_color();
                if (color.alpha > 0)
                    params.bg_color = color;
            } catch {}
            this._legacyManager = new Shell.TrayManager(params);
            this._legacyManager.connect('tray-icon-added', (_m, icon) => {
                const button = new LegacyTrayButton(icon, this._settings);
                this._addButton(icon, button);
            });
            this._legacyManager.connect('tray-icon-removed', (_m, icon) => {
                const button = this._buttons.get(icon);
                if (!button)
                    return;
                this._buttons.delete(icon);
                button.destroy();
                this._layout();
                this._knownWriter.schedule();
            });
            this._legacyManager.manage_screen(Main.panel);
        } catch (e) {
            warn('legacy tray unavailable:', e.message);
            this._legacyManager = null;
        }
    }

    _stopLegacy() {
        for (const [id, button] of [...this._buttons]) {
            if (button instanceof LegacyTrayButton) {
                this._buttons.delete(id);
                button.destroy();
            }
        }
        try {
            this._legacyManager.unmanage_screen();
        } catch {}
        this._legacyManager = null;
        this._layout();
    }

    destroy() {
        if (this._layoutIdle) {
            GLib.source_remove(this._layoutIdle);
            this._layoutIdle = 0;
        }
        this._drag?.button.cancelPress();
        this._drag = null;
        // Save the order and titles once while the buttons are still here,
        // with nothing marked as running: the tray is off from now on.
        this._knownWriter.cancel();
        this._writeKnownIcons(true);
        this._settingsIds.forEach(id => this._settings.disconnect(id));
        Main.sessionMode.disconnect(this._sessionId);
        St.TextureCache.get_default().disconnect(this._themeId);
        this._themeContext.disconnect(this._scaleId);
        this._watcher.disconnectObject(this);
        if (this._boxGone) {
            // The Shell already destroyed the panel with our box and every button
            // in it (logout, shutdown): each cleaned up on its own 'destroy'. Only
            // let go of them here; touching them would reach disposed objects.
            if (this._foreignIdle)
                GLib.source_remove(this._foreignIdle);
            this._foreignIdle = 0;
            this._foreignIds = [];
            this._foreignBox = null;
            this._foreign.clear();
            this._buttons.clear();
            if (this._legacyManager) {
                try {
                    this._legacyManager.unmanage_screen();
                } catch {}
                this._legacyManager = null;
            }
        } else {
            this._box.disconnect(this._parentId);
            this._box.disconnect(this._boxDestroyId);
            if (this._legacyManager)
                this._stopLegacy();
            // Before the box goes: the extensions' buttons are theirs.
            this._releaseForeign();
            for (const b of this._buttons.values())
                b.destroy();
            this._buttons.clear();
            this._drawer.destroy();
            this._box.destroy();
        }
        this._box = null;
        this._settings = null;
        // The teardown above re-arms the writer (_stopLegacy runs _layout);
        // leave no main-loop source behind.
        this._knownWriter.cancel();
        clearIconThemeCache();
        cancelPendingActivations();
    }
}
