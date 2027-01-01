# Monolog: technical guide

How Monolog works, how to run it from source, and how the installers are made. If you only want to use it, start with the [README](../README.md).

- [Overview](#overview)
- [Run it from source](#run-it-from-source)
- [Project layout](#project-layout)
- [How a recording is made](#how-a-recording-is-made)
- [Saving and crash recovery](#saving-and-crash-recovery)
- [Requests from the page](#requests-from-the-page)
- [Differences between systems](#differences-between-systems)
- [Settings](#settings)
- [Dark and light](#dark-and-light)
- [Security and privacy](#security-and-privacy)
- [Build the installers](#build-the-installers)
- [Install notes](#install-notes)
- [What has been tested](#what-has-been-tested)

## Overview

Monolog is a desktop app made with Electron. It has three parts, all in JavaScript:

| Part | What it does |
| --- | --- |
| `src/web/index.html` | The recorder you see. Plain HTML, CSS and JavaScript, with no framework and no build step |
| `src/main.js` | The app itself: the window, the menu, permissions, and choosing a folder or a screen |
| `src/server.js` | Keeps the recordings: saves, names, lists, plays and recovers them |

`server.js` is a process of its own, but it belongs to the app. It needs nothing installed, because Electron runs it. By default recordings go in `LOGS`, in the system's Movies or Videos folder.

```mermaid
flowchart LR
  P[index.html] -->|monolog://app/api/...| M[main.js]
  M -->|starts it, and passes requests on| S[server.js]
  S --> L[(LOGS folder)]
```

### How server.js starts and ends

- **Start.** `main.js` starts it as the app opens. It picks a free port on `127.0.0.1` and tells `main.js` which.
- **End.** The two are joined by a line that closes when the app quits or crashes. When it closes, `server.js` recovers any unfinished recording and ends.
- **If `server.js` crashes,** `main.js` starts another, which carries on adding to the same `.part` file. A piece that was being saved at that moment can fail, and then step 5 of [Saving](#saving-and-crash-recovery) applies.
- **If it can't start at all,** the app says so instead of trying again.
- **A new LOGS folder** gets a new `server.js`, and the old one ends.

## Run it from source

You need [Node.js](https://nodejs.org) 22.12 or later.

```sh
git clone https://github.com/vishnurchityala/monolog.git
cd monolog
npm install
npm start
```

To try the app without a camera, use Chromium's pretend devices. `main.js` skips the system's permission checks when it sees this switch. The second switch keeps your real settings out of it:

```sh
npm start -- --use-fake-device-for-media-stream --user-data-dir=/tmp/monolog-test
```

That separate profile still saves to the default `LOGS` folder. To send recordings elsewhere, put a `folder.json` in it first, containing `{"logs": "/some/other/LOGS"}`.

## Project layout

```
src/
  main.js               the app: window, menu, permissions
  server.js             keeps the recordings, in a process of its own
  web/
    index.html          the recorder: markup, styles and code
    handwriting.js      works out and draws the handwritten greeting
    pick.html           the screen and window picker for Windows and Ubuntu
    fonts/              Archivo, Doto, Kalam, Playwrite
docs/                   this guide, and the README's pictures
packaging/              the icon, and the Mac installer's background
electron-builder.yml    how the installers are made
dist/                   built installers (not in git)
```

## How a recording is made

### Picture

Camera, microphone and screen are three separate streams, so turning the camera off while you share never cuts your voice.

Everything visible is painted on one canvas, 1920×1080 or 1280×720, 30 times a second. The canvas is what gets recorded, so the preview is exactly what you get. `state.mix` moves between 0 (you, full frame) and 1 (screen, with you in the bubble), which is the animation you see when switching.

The 30-per-second tick comes from a small worker rather than `requestAnimationFrame`, which stops when the window is hidden. The app also turns off Chromium's background throttling. Both are needed to keep recording at full speed while you're in another window.

### Sound

Web Audio mixes the microphone and the screen's sound into one track. Only the microphone feeds the level meter. The microphone uses echo cancellation and noise suppression.

On Windows and Ubuntu, that same processing is applied to the screen's sound unless it's turned off, and it can silence music altogether. `startScreen()` turns it off there.

### Encoding

`MediaRecorder` does the encoding. The page uses the first of these the system supports:

| Order | Format | Seen on |
| --- | --- | --- |
| 1 | MP4, H.264 High, AAC | Mac |
| 2 | MP4, H.264, AAC | |
| 3 | MP4, H.264 High, Opus | Ubuntu, which has no AAC encoder in Chromium |
| 4 | WebM, VP9, Opus | |
| 5 | WebM, browser's choice | |

Video is 8 Mbps at 1080p and 5 Mbps at 720p. Sound is 160 kbps.

## Saving and crash recovery

```mermaid
flowchart LR
  R[MediaRecorder] -->|a piece every second| C[POST /api/chunk]
  C --> P[rec-TIME.mp4.part]
  P -->|stop: POST /api/finish| F["Video Log 2026-12-31 - Garden plan.mp4"]
  P -->|quiet for 2 minutes| X["Video Log 2026-12-31 - Recovered.mp4"]
```

1. The recorder hands over a piece every second, and `server.js` appends it to a `.part` file. The MP4 grows in two-second steps (`videoKeyFrameIntervalDuration`), so that's about the most a crash can cost.
2. The page sends an empty piece every 10 seconds, even while paused, which updates the file's modified time. That's how `server.js` knows someone is still recording.
3. When you stop, `server.js` renames the file. If the name is taken, it adds `(2)`, `(3)` and so on.
4. When the list of logs is loaded, any `.part` file that has been quiet for 2 minutes is renamed to `Recovered`. `server.js` also recovers its own unfinished files as soon as the app quits or crashes. An MP4 that stopped before any picture was written is deleted.
5. If saving fails partway through, the page keeps the whole recording in memory and downloads it when you stop.

Closing the app during a recording asks first, then stops and saves before quitting.

**File names** are `Video Log YYYY-MM-DD - Title.mp4`. The page reads the date and title back out of the name, so renaming a file renames the log. There is no database. Slashes, colons and control characters are removed from titles, and on Windows so are `* ? " < > |`.

## Requests from the page

The page sends everything to `monolog://app/`. `main.js` answers what needs a window or a dialog, and passes the rest to `server.js`.

| Request | What it does | Answered by |
| --- | --- | --- |
| `GET /api/ping` | Is `server.js` there, and is it recording? Checked before each recording | `server.js` |
| `GET /api/logs` | Recovers unfinished files, then lists logs, newest first | `server.js` |
| `GET /LOGS/<name>` | A video, with range requests so you can seek | `server.js` |
| `POST /api/chunk?part=` | Appends a piece to a `.part` file | `server.js` |
| `POST /api/finish?part=&name=` | Gives the finished file its name | `server.js` |
| `POST /api/finder` | Opens the LOGS folder | `main.js` |
| `GET /api/folder` | Where LOGS is, in words | `main.js` |
| `POST /api/folder` | Asks for a new place. Refused with 409 while recording | `main.js` |
| `GET /api/choices` | Screens and windows for the picker | `main.js` |
| `POST /api/pick?id=` | What was picked | `main.js` |

## Differences between systems

| | Mac | Windows | Ubuntu |
| --- | --- | --- | --- |
| **Camera and mic permission** | macOS asks the first time | One Windows setting covers all desktop apps | No permission step |
| **Choosing what to share** | The system's picker on macOS 15 and later. Before that, the first screen | `pick.html` | `pick.html` on X11. The system's own picker on Wayland |
| **Sound from the screen** | macOS 15 and later | Yes | Yes, through PulseAudio or its PipeWire equivalent |
| **Window buttons** | The usual three, inside the page's top strip | Drawn over the strip | Drawn over the strip |

**Mac picker.** Electron's switch for the system picker leaves out the computer's sound. `main.js` works around that with `_setDisplayMediaRequestHandler`, a private Electron function. Check screen sharing with sound on a Mac whenever you update Electron.

**Window buttons.** On Windows and Ubuntu they have to match the page. The page puts its colour in `<meta name="theme-color">`, and `main.js` recolours the buttons when that changes.

## Settings

The page's settings are in `localStorage`, with an `echo.` prefix:

| Key | Holds | Default |
| --- | --- | --- |
| `name` | Your name. If it's missing, the first-run form is shown | |
| `cam`, `mic` | Chosen devices. If one isn't connected, another is used and your choice is kept | The system's default |
| `pip` | The bubble's place, size and shape | Bottom right, 24%, box |
| `quality` | `1920x1080` or `1280x720` | `1920x1080` |
| `finish` | The [theme](#dark-and-light): `dark`, `light` or `auto` | `dark` |
| `mirror`, `film`, `overlay`, `useCountdown`, `screenAudio` | The switches in Settings | On |

The app keeps the LOGS location in `folder.json`, in Electron's `userData` folder. On a Mac that's `~/Library/Application Support/Monolog/`.

## Dark and light

Monolog opens in dark mode, whatever the system uses. There are two ways to change it:

- **The button next to Settings** switches between dark and light. It shows what you'll get, so in dark mode it's a sun. It's hidden while you record.
- **Theme, in Settings,** also has Auto, which follows the system and changes along with it.

Every colour in `index.html` that differs is written once, as `light-dark(light, dark)`, in the variables at the top. `wear()` picks a side by setting `color-scheme` on the page, and updates the button and the colour behind the [window buttons](#differences-between-systems). The first-run form is always dark.

Older versions saved Auto as `light dark`, even if you had never chosen it. That value now counts as dark.

## Security and privacy

- No part of Monolog sends anything to the internet.
- `server.js` listens only on `127.0.0.1`, and answers only requests that carry a secret. `main.js` makes a new one each time and never gives it to the page, so other apps and websites can't read your recordings through it.
- `server.js` reads and writes only in the LOGS folder.
- `main.js` gives camera, microphone and screen access only to its own page, and blocks new windows and navigation.
- File names from the page must match a strict pattern before they touch the disk.
- `.gitignore` leaves out `LOGS/`, so recordings can't be committed by accident.

## Build the installers

```sh
npm run build            # all six
npm run build:mac
npm run build:windows
npm run build:ubuntu
```

Run this on a Mac, because the Mac installers can't be made anywhere else. The first run downloads Electron for each system. The results go in `dist/`:

| File | For |
| --- | --- |
| `Monolog-Mac-arm64.dmg` | Apple silicon, macOS 13 or later |
| `Monolog-Mac-x64.dmg` | Intel Macs, macOS 13 or later |
| `Monolog-Windows-x64.exe` | Windows on Intel or AMD |
| `Monolog-Windows-arm64.exe` | Windows on ARM |
| `Monolog-Ubuntu-amd64.deb` | Ubuntu on Intel or AMD |
| `Monolog-Ubuntu-arm64.deb` | Ubuntu on ARM |

There are no 32-bit versions, because Electron 45 doesn't have them.

Everything is set in `electron-builder.yml`. Three jobs run at once, which needs a few gigabytes of free memory. If your computer struggles, lower `concurrency.jobs`. If you stop a build partway, check that no `7za` processes are left running.

**The icon** is drawn in `packaging/icon.svg`. `icon.png` (1024 × 1024) and `icon.icns` are made from it, so export both again if you change it.

**The README's pictures** are in `docs/`. They show the page at 1440 × 860 and 1.5× scale. Update them when the page changes.

**Before a release**
- Raise `version` in `package.json`.
- Replace the placeholder `homepage` in `package.json`. The Ubuntu package won't build without one.

**Signing.** The apps aren't signed by a registered developer. The Mac apps have an ad-hoc signature (`identity: "-"`), which lets them run but not pass Gatekeeper's check. Removing the warnings needs an Apple Developer account with notarisation, and a Windows code-signing certificate.

## Install notes

**Mac.** Open Monolog once, then allow it in System Settings → Privacy & Security → **Open Anyway**.

**Windows.** The installer is for the current user only and needs no administrator password. If SmartScreen appears, choose **More info**, then **Run anyway**.

### Ubuntu

```sh
sudo apt install ./Monolog-Ubuntu-amd64.deb    # or -arm64.deb
sudo apt remove monolog                        # to uninstall
```

Uninstalling leaves your recordings alone on every system.

## What has been tested

There are no automated tests in the repository. These were checked by driving the built apps with a pretend camera and microphone. Since recordings moved into `server.js`, only the two Mac apps have been run again, including crashes in the middle of a recording and the dark and light button. Check Ubuntu and Windows before a release.

| | Install and open | Record, save and play | Share a screen |
| --- | :---: | :---: | :---: |
| Mac, Apple silicon | ✓ | ✓ | Not checked |
| Mac, Intel (through Rosetta) | ✓ | ✓ | Not checked |
| Ubuntu 24.04 ARM, X11 | ✓ | ✓ | ✓ |
| Ubuntu 24.04 Intel/AMD, X11 (emulated, small video) | ✓ | ✓ | ✓ |
| Ubuntu on Wayland | Not checked | Not checked | Not checked |
| Windows, both chips | Not checked | Not checked | Not checked |
