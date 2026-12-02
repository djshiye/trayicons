// SPDX-License-Identifier: GPL-2.0-or-later
// Tray Icons: a modern StatusNotifierItem / AppIndicator tray for GNOME Shell.

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {ExtensionState} from 'resource:///org/gnome/shell/misc/extensionUtils.js';

import {StatusNotifierWatcher, WatcherInUseError} from './lib/watcher.js';
import {Tray} from './lib/tray.js';
import {setDebug, warn} from './lib/util.js';

// The "another tray extension is on" notification is shown once per shell
// session, however often we are disabled and enabled again (a screen lock
// can do that).
let conflictNotified = false;

// Tray extensions that serve the same StatusNotifierWatcher.
const OTHER_TRAYS = [
    'appindicatorsupport@rgcjonas.gmail.com',
    'ubuntu-appindicators@ubuntu.com',
];

export default class TrayIconsExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        setDebug(this._settings.get_boolean('debug-logging'));
        this._debugId = this._settings.connect('changed::debug-logging',
            () => setDebug(this._settings.get_boolean('debug-logging')));

        if (this._otherTrayEnabled()) {
            this._waitForWatcher();
            return;
        }

        // If anything fails, undo what was built so a later enable starts
        // clean; the error shows in the Extensions app.
        try {
            this._start();
        } catch (e) {
            if (!(e instanceof WatcherInUseError)) {
                this.disable();
                throw e;
            }
            this._waitForWatcher();
        }
    }

    // The tray connects to the watcher before any app can register (the bus
    // name is only acquired on a later main-loop turn), so no early
    // registration is missed. Throws WatcherInUseError, with nothing built,
    // when another tray extension in this shell already serves the watcher.
    _start() {
        this._watcher = new StatusNotifierWatcher();
        this._tray = new Tray(this._settings, this._watcher);
    }

    // True while the user has another tray extension turned on. Its own
    // enabled flag is used, not its state: on the lock screen the shell
    // disables it for the session mode but it stays "enabled", and taking
    // the watcher then would swap the trays at every lock and login. One
    // that failed or does not fit this shell version holds nothing.
    _otherTrayEnabled() {
        return OTHER_TRAYS.some(uuid => {
            const ext = Main.extensionManager.lookup(uuid);
            return ext?.enabled &&
                ext.state !== ExtensionState.ERROR &&
                ext.state !== ExtensionState.OUT_OF_DATE;
        });
    }

    _stop() {
        this._tray?.destroy();
        this._tray = null;
        this._watcher?.destroy();
        this._watcher = null;
    }

    // Throwing from enable() would leave Tray Icons in the error state until
    // the next login, so stay enabled but idle, and try again whenever an
    // extension changes state (for example when the other one is turned off).
    _waitForWatcher() {
        warn('another tray extension (such as AppIndicator) serves the ' +
            'StatusNotifierWatcher; Tray Icons will start when it is turned off');
        if (!conflictNotified) {
            conflictNotified = true;
            Main.notify(_('Tray Icons is waiting'),
                _('Another tray extension, such as AppIndicator, is turned on. Tray Icons will start by itself as soon as you turn that one off in the Extensions app.'));
        }
        this._stateChangedId = Main.extensionManager.connect(
            'extension-state-changed', (_m, extension) => this._retry(extension));
    }

    _retry(extension) {
        // Our own state changes free nothing, and a retry must never run
        // inside another one.
        if (this._retrying || !this._stateChangedId || extension?.uuid === this.uuid)
            return;
        // Turned off by the user, not just paused for the lock screen.
        if (this._otherTrayEnabled())
            return;
        this._retrying = true;
        try {
            this._start();
        } catch (e) {
            if (e instanceof WatcherInUseError)
                return; // Still taken: wait for the next change.
            // Anything else: undo and stop trying. Turning Tray Icons off
            // and on again shows the error in the Extensions app.
            this._stop();
            logError(e, '[Tray Icons] could not start');
        } finally {
            this._retrying = false;
        }
        Main.extensionManager.disconnect(this._stateChangedId);
        this._stateChangedId = 0;
    }

    // The extension also runs on the lock screen ("unlock-dialog" session
    // mode). The tray is hidden there, but the watcher keeps running so apps
    // don't lose their icons every time the screen locks.
    disable() {
        if (this._stateChangedId)
            Main.extensionManager.disconnect(this._stateChangedId);
        this._stateChangedId = 0;
        this._stop();
        if (this._debugId)
            this._settings.disconnect(this._debugId);
        this._debugId = 0;
        this._settings = null;
    }
}
