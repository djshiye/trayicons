// SPDX-License-Identifier: GPL-2.0-or-later
// Tray Icons: a modern StatusNotifierItem / AppIndicator tray for GNOME Shell.

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {StatusNotifierWatcher} from './lib/watcher.js';
import {Tray} from './lib/tray.js';
import {setDebug} from './lib/util.js';

export default class TrayIconsExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        setDebug(this._settings.get_boolean('debug-logging'));
        this._debugId = this._settings.connect('changed::debug-logging',
            () => setDebug(this._settings.get_boolean('debug-logging')));

        // The tray subscribes to the watcher before the watcher asks the bus
        // for its name, so no early registration can be missed.
        this._watcher = new StatusNotifierWatcher();
        this._tray = new Tray(this._settings, this._watcher);
    }

    // The extension also runs on the lock screen ("unlock-dialog" session
    // mode). The tray is hidden there, but the watcher keeps running so apps
    // don't lose their icons every time the screen locks.
    disable() {
        this._tray?.destroy();
        this._tray = null;
        this._watcher?.destroy();
        this._watcher = null;
        if (this._debugId)
            this._settings.disconnect(this._debugId);
        this._debugId = 0;
        this._settings = null;
    }
}
