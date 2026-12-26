# voomy

Self-hosted video library: Node/Express + SQLite backend, React PWA frontend.
Works on macOS, Windows, and Linux (including Raspberry Pi). Only requirement: **Node 22.13+** (uses its built-in SQLite; check with `node -v`).

## Run
    npm start                            # first run installs everything and builds the UI automatically
    npm start -- ~/Movies                # or pass a folder; default is ~/Videos
    # open http://localhost:3000

The folder you pass (or `MEDIA_DIR`) only seeds the list on first run; after that, manage scan folders in **Settings**. Other env vars: `DATA_DIR` (db + thumbnails, default ./data),
`PORT` (default 3000), `FFMPEG_PATH` / `FFPROBE_PATH` (override the bundled binaries).
The app scans on startup; press **Scan now** in Settings after adding files. Top-level folder names become tags.

Scanning goes through **every subfolder, however deep**, and follows symlinked folders (loops are detected). It skips hidden
folders (names starting with `.`) and system folders such as `$RECYCLE.BIN`. Recognized types: mp4, m4v, webm, mkv, mov, avi,
wmv, flv, mpg, mpeg, 3gp, ogv, m2ts, mts. A folder that can't be read, or an unplugged drive, never hides videos you already
imported. If you add a folder while a scan is running, it is scanned right after.

## Notes
- No system ffmpeg needed: `ffmpeg-static` / `ffprobe-static` ship per-platform binaries. If your platform has
  none (rare on Pi 32-bit), install ffmpeg yourself (`brew install ffmpeg`, `apt install ffmpeg`) and it's picked up from PATH.
- Moving to a Pi later: copy the folder (without node_modules), run `npm install` there, and point it at the drive.
  To keep it running on boot, use pm2 (`npm i -g pm2 && pm2 start server/index.js --name voomy -- /mnt/videos && pm2 startup`).
- **Phone app needs HTTPS** (localhost counts). Over plain `http://<ip>:3000` voomy works as a website, but phones won't
  install it properly or keep its launch screen for offline use, so with the server unreachable they show their own
  "can't connect" page instead of voomy's. Settings → Preferences → Offline start tells you whether your current address is OK.
  Two easy ways to get https at home:
  - **Tailscale** (simplest): turn on HTTPS in the Tailscale admin console, then run `tailscale serve --bg 3000` on the
    computer and open the `https://<machine>.<tailnet>.ts.net` address on your phone.
  - **Certificate files**: put `cert.pem` and `key.pem` in the `data` folder (or set `HTTPS_CERT` and `HTTPS_KEY` to their paths)
    and voomy serves https itself. `tailscale cert <machine>.<tailnet>.ts.net` produces a certificate phones already trust.
  - **No account (home network only)**: `brew install mkcert && mkcert -install`, then
    `mkcert -cert-file data/cert.pem -key-file data/key.pem <computer's-IP> <computer-name>.local localhost`.
    AirDrop the file shown by `mkcert -CAROOT` (rootCA.pem) to the iPhone, install it (Settings → Profile Downloaded), then turn it on under
    Settings → General → About → Certificate Trust Settings. Open `https://<computer's-IP>:3000` (give the computer a fixed IP in your router).
  After switching address, add voomy to the home screen again and open it once while the server is running.
  On plain http there is nothing voomy can do: iOS only allows an app to show its own screen offline over https, otherwise Safari's own
  "not connected" page appears.
- Best playback: H.264/AAC in .mp4 or .webm. .mkv/.avi may fail in some browsers, especially iOS/Safari.
- Dev with hot reload: `npm start` in one terminal, `npm run dev` in another (UI on :5173).

## Password & settings
- First visit asks you to create a password (8+ chars). Until you do, anyone who can reach the port could claim it,
  so do this right away, or preset it headlessly with `APP_PASSWORD=... npm start` on first run.
- Settings page: add/remove scan folders (several allowed, e.g. multiple drives) and change the password.
  Changing it logs out all other devices. Folders that are offline (unplugged drive) are skipped without hiding their videos.
- Every new visit asks for the password: opening a new tab or launching the home-screen app again shows the sign-in screen. Reloading a tab does not. The session cookie also disappears when the browser closes and expires after 12 hours at most.
- The password is stored as a salted scrypt hash in `data/library.db`.
  This is solid for a home network, but serve over HTTPS if you expose it beyond that (see PWA note).
- Forgot it? Stop the app and run: `node -e "const{DatabaseSync}=require('node:sqlite');new DatabaseSync('data/library.db').exec(\"DELETE FROM settings WHERE key='pw'\")"` then reopen the app to set a new one.

## Previews & watch page
- Each video gets a 20-frame preview sheet (`data/sprites/`), built in the background after scans, or on first hover.
  Desktop: hover a thumbnail to cycle frames, move the mouse to scrub. Phone: press and hold a thumbnail, slide your finger to scrub.
- Tapping a video opens its own page (the browser/phone back gesture returns to your place in the library) with a
  tap-to-jump "Scenes" strip and "More like this", ranked by shared tags and topped up with random picks.

## Keyboard shortcuts (video page)
Space play/pause, ← / → skip 10 seconds, M mark the current moment, Esc close the video.

## Performers
- The **Performers** tab lists everyone as a round picture with their video count. Each picture is the photo you saved for them (below); until you save one it's the thumbnail of one of their videos (a favorite if they have one, otherwise the earliest added). Tap a performer to see all their videos. Search at the top filters the list.
- To say who's in a video, open it, tap **Edit**, and add names under Performers (existing names are offered as suggestions). Tapping a performer's name on a video opens their page.
- To set a performer's photo, play a video they're in and pause on the frame you want, tap **Edit**, and under **Performer photo** tap "Use current frame as performer photo" next to their name, then Save. The photo is kept separately from the video's own thumbnail, and **Reset** goes back to the automatic one.
- Performers are separate from tags.

## Editing a video
Open a video and tap **Edit**: title, description, performers, tags, scenes (rename or delete) and "use current video frame as thumbnail" are all in one sheet. Nothing changes until you tap **Save**; Cancel or Esc discards.

## Daily order, splash screen and offline behavior
- The library's default order (no search, tags or performer) is shuffled but fixed for the day: it stays the same across reloads and devices and changes at midnight. The sort menu only appears when you're filtering or searching, or on Favorites and Collections.
- When launched from the home screen, voomy shows a short branded splash screen once per launch (not on page reloads while the app is open, and not when you open a video). The splash and the app shell are saved on the device by the service worker, so they appear even if the server is off or unreachable.
- If the server can't be reached, the app says so ("Can't reach voomy", or "You're offline" when the device has no connection) and keeps retrying; if the connection drops while you're using it, a small "Can't reach the server" banner appears and clears itself when it's back. Videos, thumbnails and library data are not saved offline.
- After updating voomy, an installed app may need to be opened twice to pick up the new version.



## If the app ever won't start

If the page can't start (for example after an update left an old copy cached on your phone), voomy now shows a "voomy didn't start" screen after a few seconds instead of a blank page. Tap **Reset and reload** to clear the saved app copy and load fresh.

## Face ID / Touch ID

On an **https** address (see the HTTPS section), open Settings → Account → **Face ID / Touch ID** → *Turn on for this device*. The sign-in screen on that device then shows a **Use Face ID / Touch ID** button next to the password box. voomy only stores a public key; your biometrics never leave the phone. Each device is turned on separately, and *Turn off for this device* removes it. On plain `http://` addresses phones don't allow this (a browser rule), so only the password is offered there.

All password boxes have an eye button to show or hide what you type.

## Remembering where you were

Closing a video returns you to the tab, performer, tag, search and page you were on, even if the phone reloaded the app while the video was open.

## Phone menu

The ☰ button on a phone holds the collapsible **Tags** list (closed until you open it) and **Log out**. Performer and collection pages open with a large photo/icon, the name and video count, with Back and the sort menu underneath.

## Watch statistics

Each video shows how many times it has been watched and when it was last watched. A watch is counted the first time you press play after opening the video (pausing and resuming doesn't add to it). "More like this" shows each video's description under its title.

## Activity

Settings → **Activity** lists sign-ins, failed attempts, sign-outs, password changes and Face ID changes with time, device (e.g. "iPhone · Safari") and network (This computer, Home network, Tailscale or Internet, with the address). The top shows failed attempts in the last 24 hours and your previous sign-in. If you run voomy behind a local reverse proxy (such as `tailscale serve`), the real client address is taken from the proxy. City lookup for internet addresses is optional and off by default (it sends the address to ip-api.com). The log keeps the latest 1000 entries and can be cleared there.

## Finding duplicates

Settings → Library → **Find duplicates** opens a wizard that compares sizes, lengths, resolution, titles/file names and a sample of each file's contents. Groups are labelled *identical* (same file contents), *very likely*, *likely* or *possible*, and the sharpest/largest copy is marked "Suggested keep". Tick the copies to delete (voomy always leaves at least one), or use **Select all but best**. Deleting asks for confirmation and **permanently deletes the files from your drive**; it can optionally copy tags, performers, favorite and watch counts onto the copy you keep. "Not duplicates" hides a group (undo it with the link in the panel). Only files inside your library folders can be deleted. The strictness menu controls how weak a match may be.

## Renaming a file

Edit video now has a **File name** field. Saving renames the real file in its folder (the extension stays). Names that already exist or contain `\ / : * ? " < > |` are refused.

## VR videos (180°, 360°, 3D, Meta Quest)

Mark a video as VR in **Edit → VR video** (voomy suggests a format from file names such as `Name_180_LR.mp4`, `Name_360_TB.mp4`, `Name_VR180_SBS.mp4`). VR videos get a **VR** badge, search for `vr` lists them, and they open in a special viewer instead of the normal player:

- **Drag** to look around, **scroll or pinch** to zoom, tap to play/pause.
- **VR format** button: *shape* (180°, 360° or a flat virtual screen), *layout* (mono, side-by-side 3D, top/bottom 3D) and *swap eyes*. Changes are saved for that video.
- Thumbnails, performer photos and marked moments taken from a VR video use what the viewer is showing (one eye, the direction you're looking and your zoom), so point the view where you want it first.
- *This isn't a VR video* plays it as a normal video (the **VR** chip under the title switches back).
- **Launch headset** appears on devices with a headset (Meta Quest Browser, etc.). In the headset the trigger (or a hand pinch) plays/pauses and the thumbstick left/right skips 10 s; a small panel with time and progress appears for a few seconds after any input.

Headset mode (WebXR) is only allowed by browsers on **secure pages**: an `https://` address (or `localhost`). See the HTTPS section: Tailscale works for phones and computers; for a Quest on your home network the simplest options are a certificate you create yourself (`openssl req -x509 -newkey rsa:2048 -nodes -keyout data/key.pem -out data/cert.pem -days 825 -subj "/CN=voomy" -addext "subjectAltName=IP:YOUR.PC.IP.ADDRESS"`, then open `https://YOUR.PC.IP.ADDRESS:3000` in the Quest browser and accept the certificate warning), or USB debugging with `adb reverse tcp:3000 tcp:3000` and opening `http://localhost:3000` on the headset. Without https the viewer still works by dragging; only the Launch headset button is unavailable. Settings → Preferences → VR videos shows what the current device supports.

High-resolution VR files (5.7K/8K, H.265) need a headset browser that can decode them; 4K H.264/H.265 (HEVC) is the safe choice for Quest.

## Slow disk or network

- Pages never show another page's results. If what's on screen isn't answered yet, you see grey placeholder blocks (cards, Random picks, the title and details, More like this).
- Pages you've already visited come back instantly from memory and refresh quietly underneath. A video opens straight away with the title and details from the card you tapped.
- The server keeps the database in memory (cache, mmap, warm-up on start) and loads tags/performers only for the page being shown. The video itself only loads its metadata until you press play, so it doesn't compete with the page for the disk.
- If the drive is slow to wake or slow overall, keep the voomy data folder (`DATA_DIR`, holds the database and thumbnails) on a fast disk such as the Pi's SD card or an SSD, and only the videos on the big drive.

## Collections

The Collections tab is a library of tiles, each a collage of up to four thumbnails from the videos inside. Tap a tile to open the collection; the Collections chip at the top takes you back. Use the search box to filter them by name.

## Scanning

voomy doesn't scan by itself when it starts: press **Scan now** in Settings → Library (adding a folder also scans it). A running scan shows a progress bar with an **✕**; confirm it and the scan stops, keeping everything already imported. The same ✕ stops "Fix lengths and previews". For a headless setup that should scan on every start, run with `SCAN_ON_START=1 npm start`.

## History

The **History** tab lists every video you've played, newest first, in one block per day: "Watched today", "Watched yesterday", "Watched 3 days ago", "Watched 2 weeks ago" and so on (with the date beside it). Each video appears once, under the last day you watched it. Scroll to the bottom and the next batch loads by itself (a small spinner appears if the drive is slow).

## Lengths and previews (0:00 chips)

After every scan voomy goes back over the whole library and fills in anything missing: the length (including containers that don't store one, which it reads by scanning the file), resolution, thumbnail and scrub preview. Settings → Library → **Fix lengths and previews** runs the same repair right now, retries anything that failed earlier, and shows what's still missing.

## Activity statistics

Settings → Activity starts with library totals (videos, size, hours of footage, added this week), a 14‑day import chart, every scan (when, why, how long, files found, new, repaired, missing) and the most recent imports.

## Stopping and starting

Every time voomy starts it scans your folders again: videos copied in while it was stopped are imported, and their length, resolution and thumbnail are worked out. If voomy was stopped in the middle of a scan (or a file was still being copied), the next start also finishes those half-imported videos. You can also press **Scan** in Settings → Library at any time.

## Bulk edit, delete and the drive indicator

- **Select** (Library, Favorites, Collections, search results): tap cards to pick them, or select all, then add or remove tags and performers, favorite, add to or remove from a collection, or delete.
- **Delete video and file** is at the bottom of the Edit modal. It removes the file from disk permanently, after a confirmation. There is no trash folder.
- **More like this** ranks by shared performers first, then shared tags, then similar length, and fills the rest with random picks.
- **Drive indicator**: if a hard drive is asleep or unplugged, a note appears at the top of the library ("Waking up your drive", "Drive not found") and clears itself. Nothing polls in the background; it checks when you open voomy or return to it.

## Interface

- **Phones**: five tabs along the bottom, Settings behind the gear at the top. Tags sit in a row under the search box: tap one to filter, or tap **Tags** for the full list with counts. The top bar slides away while you scroll down.
- **Computers**: a side bar holds the pages and the tag list.
- **Player**: tap to show the controls, double-tap a side to skip 10 seconds (keep tapping for more), drag the timeline to see preview frames. It also has speed, mark moment, mute, full screen, and AirPlay or picture in picture where the browser offers them. Keys: Space, arrows, F (full screen), M (mark), Esc.
- **Sheets**: drag the top down to close. The Edit sheet asks before throwing away unsaved changes, unless you press Cancel.
- **Thumbnail size** (icon beside Select) and **colours** (Settings → Preferences → Appearance) are remembered per device.
- iPhones keep the icon and status bar style from when the app was added. To get new ones, remove voomy from the Home Screen and add it again.

## Versions

- `claude/stable-2026-12-26`: the app exactly as it was before the redesign. `git checkout claude/stable-2026-12-26 && npm start` goes back. Your `data` folder works with both.
- `claude/redesign`: this version.
