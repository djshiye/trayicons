// SPDX-License-Identifier: GPL-2.0-or-later
// D-Bus interface definitions used by the tray.

export const WATCHER_BUS_NAME = 'org.kde.StatusNotifierWatcher';
export const WATCHER_OBJECT_PATH = '/StatusNotifierWatcher';
export const ITEM_INTERFACE = 'org.kde.StatusNotifierItem';
export const MENU_INTERFACE = 'com.canonical.dbusmenu';
export const DEFAULT_ITEM_PATH = '/StatusNotifierItem';
export const AYATANA_ITEM_PREFIX = '/org/ayatana/NotificationItem';

export const WatcherXml = `
<node>
  <interface name="org.kde.StatusNotifierWatcher">
    <method name="RegisterStatusNotifierItem">
      <arg type="s" direction="in" name="service"/>
    </method>
    <method name="RegisterStatusNotifierHost">
      <arg type="s" direction="in" name="service"/>
    </method>
    <property name="RegisteredStatusNotifierItems" type="as" access="read"/>
    <property name="IsStatusNotifierHostRegistered" type="b" access="read"/>
    <property name="ProtocolVersion" type="i" access="read"/>
    <signal name="StatusNotifierItemRegistered">
      <arg type="s" name="service"/>
    </signal>
    <signal name="StatusNotifierItemUnregistered">
      <arg type="s" name="service"/>
    </signal>
    <signal name="StatusNotifierHostRegistered"/>
    <signal name="StatusNotifierHostUnregistered"/>
  </interface>
</node>`;

// Properties we read from org.kde.StatusNotifierItem.
export const ITEM_PROPERTIES = [
    'Category', 'Id', 'Title', 'Status', 'IconThemePath',
    'IconName', 'IconPixmap', 'OverlayIconName', 'OverlayIconPixmap',
    'AttentionIconName', 'AttentionIconPixmap', 'ToolTip', 'ItemIsMenu', 'Menu',
];
