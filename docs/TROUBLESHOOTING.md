# When something doesn't look right

## No icons at all

1. Check that Tray Icons is on: open the **Extensions** app, or run
   `gnome-extensions info trayicons@djshiye.github.io` and look for `State: ACTIVE`.
   Right after installing, run `trayicons-enable` and log out and back in.
2. Make sure no other tray extension is on (AppIndicator and KStatusNotifierItem Support, Ubuntu
   AppIndicators, or another tray). Only one tray can run at a time. `trayicons-enable` turns
   AppIndicator off for you (and `trayicons-enable --remove` turns it back on).
3. Check which tray owns the icon registry:
   ```sh
   gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus \
     --method org.freedesktop.DBus.GetNameOwner org.kde.StatusNotifierWatcher
   ```
   If it shows a name but your tray is empty, another program is acting as the tray. The system log
   then says `another program owns org.kde.StatusNotifierWatcher`.

## One app's icon is missing

- Open the settings: if the app is listed there with **Hide** or **In drawer**, set it to **Show**.
- Turn off **Hide idle icons** in Behavior: the app may mark its icon as idle.
- Some apps only add a tray icon when an option in their own settings is on (Discord, Steam and
  Telegram all have one).
- Flatpak apps need permission to talk to the tray. Most have it. If one doesn't, Flatseal can add
  `org.kde.StatusNotifierWatcher` under *Session Bus: Talks*.

## An icon looks generic, or has a square behind it

The app asked for an icon your icon theme doesn't have. Try *Original colours* in Appearance, or
another icon theme. For safety, Tray Icons only draws PNG images that an app ships itself; it
skips an app's own SVG files (a crafted SVG can stall the desktop) and uses the app's PNG or
built-in picture instead, or a plain icon if it has neither. Legacy (X11) icons are drawn by the app on the panel's colour, so on a
see-through panel they can show a small square behind them: that comes from the app and can't be
removed.

## Clicking an icon does nothing

Some apps have no "open" action. Set **Left click** to *Show the menu* in Behavior, or right click the
icon. On Wayland, an app may need a moment to raise its window.

## Collect details for a bug report

1. Turn on **Debug logging** in Behavior.
2. Reproduce the problem.
3. Run `journalctl --user -b -g "Tray Icons" --no-pager | tail -n 100` and attach the output to an
   [issue](https://github.com/djshiye/trayicons/issues). It contains app names, nothing else about you.
4. Turn **Debug logging** off again.
