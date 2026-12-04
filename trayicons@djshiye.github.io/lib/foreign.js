// SPDX-License-Identifier: GPL-2.0-or-later
// Other extensions' top-bar buttons (a clipboard manager, an extension
// list...). The tray takes the ones that sit next to it into its own row, so
// they share its spacing and order and can be dragged like tray icons. Each
// goes back where it was when Tray Icons is turned off.

import Clutter from 'gi://Clutter';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {debug} from './util.js';

// GNOME's own indicators, and buttons other extensions place on purpose
// (Spawn's app menu): never taken.
export const NOT_TAKEN_PREFIXES = ['trayicons-', 'appindicator-'];
export const NOT_TAKEN = new Set([
    'activities', 'appMenu', 'aggregateMenu', 'quickSettings', 'dateMenu',
    'a11y', 'keyboard', 'dwellClick', 'screenRecording', 'screenSharing',
    'spawn',
]);

/**
 * True for a status-area role the tray never takes: the lists above, and
 * anything the session itself puts in the panel (it varies by GNOME version
 * and session mode, so the shell's own list is read too).
 */
export function isNotTaken(role) {
    if (NOT_TAKEN.has(role) || NOT_TAKEN_PREFIXES.some(p => role.startsWith(p)))
        return true;
    const panel = Main.sessionMode?.panel;
    const own = panel && typeof panel === 'object'
        ? Object.values(panel).flatMap(a => (Array.isArray(a) ? a : []))
        : [];
    return own.includes(role);
}

/** True while the left mouse button is held down. */
function primaryHeld(event) {
    return (event.get_state() & Clutter.ModifierType.BUTTON1_MASK) !== 0;
}

export class ForeignIcon {
    /**
     * @param {string} role  its Main.panel.statusArea name
     * @param {PanelMenu.Button} button  the extension's button
     * @param {object} handler  the tray: dragBegin/dragMotion/dragEnd
     */
    constructor(role, button, handler) {
        this.role = role;
        this.button = button;
        this.container = button.container;
        this.trayKey = `ext:${role}`;
        this.item = null;
        this.before = true;      // set by the tray: was it before the tray in its box?
        this.nextSibling = null; // set by the tray: the actor it sat in front of
        this._handler = handler;
        this._press = null;
        this._savedStyle = button.style;
        // The extension's own wish to show its button, kept apart from ours.
        this._wantVisible = this.container.visible;
        this._settingVisible = false;
        this._visibleId = this.container.connect('notify::visible', () => {
            if (!this._settingVisible)
                this._wantVisible = this.container.visible;
        });
        this._spacing = null;
        // The button, not its container: events only pass reactive actors.
        this._capturedId = button.connect('captured-event',
            (_a, event) => this._onEvent(event));
        // Our own icon padding (the shell's leaves a wide gap around icons).
        this._addedClass = !button.has_style_class_name('trayicons-button');
        if (this._addedClass)
            button.add_style_class_name('trayicons-button');
        // GNOME 49+ buttons click from a gesture that fires on press, before
        // a drag can start. Hold it off and click for it at release instead.
        this._gesture = button._clickGesture ?? null;
        this._gestureWanted = false;
        this._gestureId = 0;
        // A press handed straight to the button (Spawn passes clicks on that
        // way) never passes our capture: click for the held-off gesture.
        this._replaying = false;
        this._pressId = button.connect('button-press-event', (_a, event) => {
            if (!this._replaying && this._gestureTakes(event.get_button()))
                this._gesture.emit('recognize');
            return Clutter.EVENT_PROPAGATE;
        });
        this._touchId = button.connect('touch-event', (_a, event) => {
            if (!this._replaying && event.type() === Clutter.EventType.TOUCH_BEGIN &&
                this._gestureTakes(0))
                this._gesture.emit('recognize');
            return Clutter.EVENT_PROPAGATE;
        });
        // PanelMenu.Button turns its gesture on exactly when it has a menu.
        this._menuSetId = 0;
        try {
            this._menuSetId = button.connect('menu-set',
                () => (this._gestureWanted = this.button.menu !== null));
        } catch {} // not a PanelMenu.Button
        if (this._gesture) {
            this._gestureWanted = this._gesture.enabled;
            this._gesture.set_enabled(false);
            this._gestureId = this._gesture.connect('notify::enabled', () => {
                if (!this._gesture.enabled)
                    return;
                // The button turned it on (a new menu): remember, keep it off.
                this._gestureWanted = true;
                this._gesture.set_enabled(false);
            });
        }
    }

    get menu() {
        return this.button.menu ?? null;
    }

    /** The actor that shows the drag highlight and cursor. */
    get dragActor() {
        return this.button;
    }

    /** A name for the settings window. */
    get title() {
        const raw = this.button.accessible_name;
        const name = typeof raw === 'string' && raw.trim() ? raw.trim() : this.role;
        if (/\s/.test(name))
            return name;
        // A code name ("clipboardIndicator", "extension-list"): make it readable.
        return name
            .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
            .replace(/[-_.@]+/g, ' ')
            .trim()
            .replace(/\b\w/g, c => c.toUpperCase());
    }

    /** A theme icon name for the settings window, when the button shows one. */
    get iconName() {
        const find = actor => {
            if (actor instanceof St.Icon)
                return actor.icon_name || actor.gicon?.get_names?.()?.[0] || '';
            for (const child of actor.get_children()) {
                const name = find(child);
                if (name)
                    return name;
            }
            return '';
        };
        try {
            return find(this.button);
        } catch {
            return '';
        }
    }

    /** Moves it into `box` without taking that as the extension's wish
     * (Clutter shows an actor that gets a new parent). */
    moveTo(box, index = -1) {
        this._settingVisible = true;
        try {
            this.container.get_parent()?.remove_child(this.container);
            if (index < 0)
                box.add_child(this.container);
            else
                box.insert_child_at_index(this.container, index);
            this.container.visible = this._wantVisible;
        } finally {
            this._settingVisible = false;
        }
    }

    get wantVisible() {
        return this._wantVisible;
    }

    /** Shows it when both the tray and its extension want it shown. */
    setShown(shown) {
        const visible = shown && this._wantVisible;
        if (this.container.visible === visible)
            return;
        this._settingVisible = true;
        this.container.visible = visible;
        this._settingVisible = false;
    }

    /** True when the button's own click gesture would act on `button` (0: touch). */
    _gestureTakes(button) {
        if (!this._gesture || !this._gestureWanted)
            return false;
        const required = this._gesture.required_button ?? 0;
        return required === 0 || button === 0 || required === button;
    }

    /** Pads it like the tray's own icons (TrayButtonBase.applySpacing). */
    applySpacing(pad) {
        const own = `-natural-hpadding: ${pad}px; -minimum-hpadding: ${pad}px;`;
        // The extension may have set a style of its own since: keep it.
        if (this._spacing !== null && this.button.style !== this._spacing)
            this._savedStyle = this.button.style;
        this._spacing = `${this._savedStyle ?? ''}${this._savedStyle ? ' ' : ''}${own}`;
        this.button.style = this._spacing;
    }

    // ---- Dragging ------------------------------------------------------
    //
    // Panel buttons act on press (GNOME 49+ through a click gesture that
    // fires on press). So a left press waits here; if the icon is let go
    // without being moved it is handed on, as a click, at release.

    _onEvent(event) {
        const T = Clutter.EventType;
        const type = event.type();
        const press = this._press;

        // Other buttons and touch: what the held-off gesture would do, now.
        if ((type === T.BUTTON_PRESS && event.get_button() !== Clutter.BUTTON_PRIMARY) ||
            type === T.TOUCH_BEGIN) {
            this.cancelPress();
            const button = type === T.TOUCH_BEGIN ? 0 : event.get_button();
            if (!this._gestureTakes(button))
                return Clutter.EVENT_PROPAGATE;
            this._gesture.emit('recognize');
            return Clutter.EVENT_STOP;
        }
        if (type === T.BUTTON_PRESS && event.get_button() === Clutter.BUTTON_PRIMARY) {
            this.cancelPress();
            if (this.menu?.isOpen)
                return Clutter.EVENT_PROPAGATE;
            const [x, y] = event.get_coords();
            this._press = {x, y, dragging: false, grab: null, held: null};
            try {
                this._press.held = event.copy();
            } catch {
                this._press = null;
                return Clutter.EVENT_PROPAGATE;
            }
            this._press.grab = this._grab();
            return Clutter.EVENT_STOP;
        }
        if (!press)
            return Clutter.EVENT_PROPAGATE;

        if (type === T.KEY_PRESS && event.get_key_symbol() === Clutter.KEY_Escape) {
            this.cancelPress();
            return Clutter.EVENT_STOP;
        }
        if (type === T.MOTION) {
            if (!primaryHeld(event)) {
                this.cancelPress();
                return Clutter.EVENT_PROPAGATE;
            }
            const [x, y] = event.get_coords();
            if (!press.dragging) {
                const threshold = St.Settings.get().drag_threshold ?? 8;
                if (Math.hypot(x - press.x, y - press.y) < threshold)
                    return Clutter.EVENT_STOP;
                if (!this._startDrag())
                    return Clutter.EVENT_PROPAGATE;
            }
            this._handler.dragMotion(this, x, y);
            return Clutter.EVENT_STOP;
        }
        if (type === T.BUTTON_RELEASE && event.get_button() === Clutter.BUTTON_PRIMARY) {
            const {dragging, held} = press;
            this._endPress();
            if (dragging) {
                this._handler.dragEnd(this, true);
                return Clutter.EVENT_STOP;
            }
            this._click(held);
            return Clutter.EVENT_PROPAGATE;
        }
        // Swallow the rest of a drag, but never crossing events (Clutter
        // requires those to pass).
        const crossing = type === T.ENTER || type === T.LEAVE;
        return press.dragging && !crossing ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
    }

    // A click: what the press would have done. GNOME 49+ buttons act from
    // their click gesture (menu toggle, or the extension's own handler);
    // handlers on the press itself (all versions) get the press back.
    _click(held) {
        try {
            if (this._gestureTakes(Clutter.BUTTON_PRIMARY))
                this._gesture.emit('recognize');
        } catch (e) {
            debug('click gesture failed', e.message);
        }
        this._replaying = true;
        try {
            if (held)
                this.button.event(held, false);
        } catch (e) {
            debug('replaying a press failed', e.message);
        } finally {
            this._replaying = false;
        }
    }

    _grab() {
        try {
            const grab = global.stage.grab(this.button);
            if ('revoked' in grab) {
                grab.connect('notify::revoked', () => {
                    if (grab.revoked && this._press?.grab === grab)
                        this.cancelPress();
                });
            }
            return grab;
        } catch (e) {
            debug('press grab failed', e.message);
            return null;
        }
    }

    _startDrag() {
        const press = this._press;
        this.menu?.close?.();
        if (!this._handler.dragBegin(this)) {
            this.cancelPress();
            return false;
        }
        press.dragging = true;
        press.held = null;
        press.grab ??= this._grab();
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
            this._handler.dragEnd(this, false);
    }

    /** Lets go of the button: its own style, no more event watching. */
    release() {
        this.cancelPress();
        if (this._capturedId) {
            try {
                this.button.disconnect(this._capturedId);
            } catch {}
            this._capturedId = 0;
        }
        try {
            if (this._spacing !== null && this.button.style === this._spacing)
                this.button.style = this._savedStyle;
            if (this._addedClass)
                this.button.remove_style_class_name('trayicons-button');
            this.button.disconnect(this._pressId);
            this.button.disconnect(this._touchId);
            if (this._menuSetId)
                this.button.disconnect(this._menuSetId);
            this.container.disconnect(this._visibleId);
            this.container.visible = this._wantVisible;
            if (this._gesture) {
                this._gesture.disconnect(this._gestureId);
                this._gesture.set_enabled(this._gestureWanted);
            }
        } catch {}
        this._gesture = null;
        this._spacing = null;
        this._handler = null;
    }
}
