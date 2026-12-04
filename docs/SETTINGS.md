# Settings

Open the settings from the **Extensions** app (the gear next to Tray Icons), or run
`gnome-extensions prefs trayicons@djshiye.github.io`. Every change applies at once: there is no
Save button.

## Icons

Every app that has put an icon in the tray is listed here, in the order you see them in the top bar.
Apps that aren't running right now stay on the list, so you can set them up before they start.

| Setting | What it does |
| --- | --- |
| **Show / In drawer / Hide** | *Show* puts the icon in the top bar. *In drawer* tucks it behind the small arrow at the start of the tray; click the arrow to open or close the drawer. *Hide* never shows it. |
| **Move earlier / Move later** (the arrow buttons) | Swaps the icon with the next one in the same place (top bar or drawer), so every click shows. The order is kept when the app restarts. |
| **Reset order and visibility** | Shows every icon again and puts them back in the order the apps started (running apps first). |
| **Forget apps that are not running** | Clears them from the list, along with any hide or drawer choice made for them. They come back the next time they start. |

You can also drag an icon in the top bar: press it, move it left or right, and let go. The new place is saved the same way, and kept after a restart or a new login. Press Esc while dragging to put it back. Icons in the drawer can be dragged among themselves while the drawer is open.

Other extensions' icons that sit next to the tray (a clipboard manager, an extension list and so on) join it too: they get the same spacing, can be dragged into place, and are listed here so you can hide them or tuck them into the drawer. GNOME's own icons (Quick Settings, the clock, the keyboard layout) stay where GNOME puts them. Turning Tray Icons off puts every extension icon back where it was.

## Appearance

| Setting | What it does | Default |
| --- | --- | --- |
| **Panel area** | Left, centre or right part of the top bar. | Right |
| **Position in area** | 0 puts the tray first in that area; higher numbers move it past other buttons. | 0 |
| **Icon size** | In pixels, 12 to 32. | 16 |
| **Icon spacing** | Space on each side of an icon, in pixels. | 4 |
| **Icon style** | *Original colours*; *Symbolic*, which uses the monochrome version of an icon when your icon theme has one, so it matches the rest of the top bar (icons without one turn grey); or *Greyscale* for every icon. | Original colours |
| **Opacity, Brightness, Contrast** | Fine-tune how icons look, for example to calm down a very bright icon on a light panel. | 100%, 0%, 0% |
| **Background** | *None*, or *Glass pill*: a soft translucent rounded background behind the whole tray, made for translucent and blurred panels such as Fedora Glass. | None |

Below the table, **Reset appearance** puts every setting on this page back to its default; the Icons page is left alone.

## Behavior

| Setting | What it does | Default |
| --- | --- | --- |
| **Left click** | *Open the app*, or *Show the menu*. Apps that have no "open" action always show their menu. | Open the app |
| **Middle click** | The app's *Secondary action*, *Show the menu*, or *Do nothing*. | Secondary action |
| **Mouse wheel** | Passes scrolling over an icon on to the app. | On |
| **Show tooltips** | Shows the app's name and status when you hover an icon. | On |
| **Hide idle icons** | Some apps mark their icon as idle when nothing is happening. This hides those until they become active again. | Off |
| **Highlight icons that need attention** | A soft glow behind an icon whose app wants your attention. | On |
| **Legacy tray icons** | Shows icons from older X11 programs, such as some Wine apps. | On |
| **Debug logging** | Writes extra details to the system log. Turn it on only when asked, while looking into a problem. | Off |

## From a terminal

All settings live under `/org/gnome/shell/extensions/trayicons/`. For example:

```sh
gsettings --schemadir /usr/share/glib-2.0/schemas set org.gnome.shell.extensions.trayicons icon-size 18
dconf dump /org/gnome/shell/extensions/trayicons/ > tray-settings.ini   # back up
dconf load /org/gnome/shell/extensions/trayicons/ < tray-settings.ini   # restore
dconf reset -f /org/gnome/shell/extensions/trayicons/                   # back to defaults
```
