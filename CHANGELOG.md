# Changelog

All notable changes to MineDash are listed here. The version-specific section for whichever release you're running is shown in the "What's new" popup the first time MineDash starts after an update.

## v1.5.0 — 2026-12-25

### Added

- **See and manage installed plugins on Paper servers.** The Plugins tab has a new **Installed** list where you can turn plugins off, delete them, or drop in a .jar. It works offline too.
- **Force stop** for servers that hang. If a server is still running 15 seconds after you press Stop, the button changes to Force stop.
- **Play modded instances offline.** Once a Fabric, Forge or NeoForge instance has been launched, it no longer needs a connection to start.
- **Any image works as a server icon.** MineDash resizes it for you.

### Fixed

- **Paper servers can be created again.** Paper shut down the service MineDash used to download them. Searching for and installing plugins works again too.
- **Closing MineDash now saves your servers.** Running servers used to be cut off without saving, or kept running in the background. MineDash now stops them properly first, also before installing an update.
- **Fabric, Forge and NeoForge servers now install on every PC.** The first start used to crash MineDash if Node.js wasn't installed. A failed install no longer leaves the server stuck as "online".
- **Automatic backups keep going after a restart.** They used to stop for good the first time the server restarted.
- **Your servers, instances and accounts are safe from bad timing.** A crash or a full drive while saving could wipe those lists. MineDash now keeps a backup copy and recovers by itself.
- **A failed restore or storage move no longer loses files.** Your current files stay in place until the new ones are ready.
- **Pressing Stop is never treated as a crash**, so a stopped server no longer starts itself again.
- **Deleting a running Forge or NeoForge server really stops it.**
- **The console no longer jumps around.** Scroll up to read and it stays there. The command box also stays selected after you send a command.
- **If your graphics card or PC runs out of memory, MineDash no longer blames a mod.** It turns off the shader pack or lowers the memory setting instead.
- **More NeoForge and Fabric mod conflicts are recognised** and fixed automatically.
- Data packs go into the world your server is using, special characters in the server message show correctly, and mods no longer show as installed when only an add-on for them is.

## v1.4.3 — 2026-11-14

### Fixed

- **The crash auto-fix now recognises newer NeoForge's "these mods are incompatible" error.** For example, "Mod sodium is incompatible with iris below 1.11.8". MineDash used to miss this and only said it couldn't tell what caused the crash. Now it fixes the conflict, for example by rolling back the update that caused it.
- **No more false "damaged mod file" alarms** after a failed NeoForge start.

## v1.4.2 — 2026-11-14

### Added

- **MineDash now fixes many more kinds of crashes by itself.** When the game or a server crashes, MineDash works out why and fixes it if it can do so safely, then starts it again:
  - A mod that doesn't work with your Minecraft or loader version is swapped for one that does, trying test (beta) versions when no regular release works. A version that already crashed is never put back.
  - If no version of a mod works with the newest NeoForge yet, MineDash keeps that instance on an older NeoForge build until the mod catches up. Instance settings shows this, with a **Use newest** button.
  - Client-only mods are moved out of servers, mods made for a different loader are turned off, duplicate copies are removed, and damaged mod files are downloaded again.
  - Broken config files are reset, with a backup kept.
  - The right Java is installed when a mod needs a newer one, and memory is raised when the game runs out.
- **Crashes MineDash can't fix are explained in plain English.** For example, a graphics driver crash, a port that's already in use, or a damaged world. MineDash never turns off a mod that may add blocks or items to your worlds; it tells you instead.

### Fixed

- **Changing a Forge or NeoForge server's RAM now takes effect.** The new amount wasn't being applied to these servers before.

## v1.4.1 — 2026-11-14

### Fixed

- **Minecraft 26.x now shows up for Fabric and Forge.** Since Minecraft switched to year-based version numbers (26.1, 26.2, 26.3…), the Fabric and Forge version lists only showed versions up to 1.21.11. Every 26.x release is now listed for servers and launcher instances.
- **NeoForge on Minecraft 26.x works properly.** NeoForge 26.x was shown as a nonexistent "1.26.x" version, so no mods could be found for it, installed mods like Iris were flagged as the wrong version, and the game failed to launch. NeoForge 26.x now uses the real Minecraft version, and existing instances fix themselves automatically. If mods went missing from one of them, reinstall those mods.
- **Forge instances failing to launch with "Could not find main class".** A part of Forge that MineDash downloaded could end up broken on some networks, which stopped that instance from launching again. MineDash now ships it built in.

## v1.4.0 — 2026-09-26

### Added

- **New MineDash logo**, shown in the title bar, the taskbar and the app icon.
- **A splash screen when MineDash opens.** The logo appears straight away while MineDash starts up, then glides onto the title bar once the app is ready.
- **Create instances from the Instances tab.** A new **New instance** button lets you pick a name, loader and version without going through the Play screen first.
- **The crash auto-fix looks cooler now.** When MineDash fixes your mods and relaunches the game, you'll see it happen on screen just before the game window opens.
- **A proper icon for Vanilla** wherever loaders are shown.

### Changed

- **The first-run guided tour has been removed.**
- **Game logs are easier to read.** The game console, crash log and instance Logs panel now use the app's regular font.

### Fixed

- **MineDash opens much faster.** Every launch waited about 15 seconds before the window appeared, even though everything was ready in under a second. The window now shows as soon as MineDash is ready.
- **Instances no longer launch on a Java that's too old.** An instance that never had its own Java set could start on the global Java from Settings even when that version was too old for it (for example Java 8 for Minecraft 1.21). MineDash now picks a suitable Java instead, and the instance's Java panel says clearly when it's using the launcher default.
- **Deleting an instance:** the confirmation box now scrolls into view instead of opening off-screen.
- **The play button on instance cards** no longer shrinks oddly when you hover it.

## v1.3.32 — 2026-09-25

### Fixed

- **The crash auto-fix no longer downgrades mods that were working.** After fixing a real conflict (such as rolling a Sodium beta back to the version that worked with Iris), the auto-fix could keep going and "fix" a conflict that didn't exist, swapping Sodium 0.8.7 for the much older 0.8.0. It now only changes mods that Minecraft's error message actually names.
- **Mods bundled inside other mods no longer cause false conflicts.** Some mods ship their own copy of another mod inside them (Distant Horizons includes an older Fabric API, for example). MineDash sometimes checked your mods against that bundled copy instead of the one you installed, and reported conflicts that don't exist. It now checks against the copy Minecraft actually loads.

## v1.3.3 — 2026-09-25

### Added

- **Worlds tab for servers.** Every world your server has is listed with its seed, game mode, size and when it was last played. Import a downloaded map from a .zip (with real progress), switch the server to any world with one click, and rename, duplicate, export or delete worlds. Nothing is ever copied around just to switch — every world stays on disk until you delete it.
- **Custom maps keep their Nether and End on Paper servers.** Paper stores the Nether and End in separate folders, while almost every downloadable map ships them inside the world folder, so the Nether and End used to silently regenerate. MineDash now converts a map to whatever your server reads, both ways, when you import it or switch to it.
- **Files tab for servers.** Browse, edit, upload, download, rename and delete anything in your server's folder, and extract zips in place. Config files open in a built-in editor. Uploads ask before replacing a file that's already there, and the editor warns you instead of overwriting a file the running server changed after you opened it.
- **Mod updates for servers.** The Mods tab can now check every mod for updates and update them one at a time or all at once, just like launcher instances already could.
- **Drag and drop for instance worlds and screenshots**, plus copy-to-clipboard and download buttons for screenshots.

### Fixed

- **Importing a big map no longer eats your RAM.** Maps used to be loaded into memory in full to be unpacked — a 1 GB map needed over 3 GB of RAM, and maps over about 2 GB failed outright. They're now unpacked straight from disk to disk, using well under 100 MB whatever the size.
- **Imports stay on MineDash's own drive.** Uploaded maps, files and mods were staged in Windows' temp folder, which is usually on C: — so if MineDash keeps its data on another drive, every import was copied across drives a second time (a long pause at "Adding world"), and a nearly-full C: drive could make imports fail. Everything is now staged inside MineDash's own data folder, and leftovers from an interrupted import are cleaned up automatically.
- **Changing a mod's version no longer leaves both versions installed.** Picking a different version from "Change version" (in a server's Mods tab or a launcher instance) installed the new file next to the old one, and two copies of the same mod stop Minecraft from starting. The old version is now swapped out once the new one has downloaded, and kept as a backup instead of deleted. In the launcher, a failed download no longer leaves you with neither version.
- **Mod updates are checked for compatibility.** An update is no longer offered when it would conflict with your other mods — for example the Sodium update that refuses to run beside your Iris version — and beta versions aren't offered if you're on a release. MineDash offers the newest version that actually works instead, and shows which versions it skipped and why.
- **The crash auto-fix repairs incompatible mods properly.** When the game or a server crashes because two mods are incompatible, MineDash now rolls back the update that caused it, or swaps in a version that fits. It used to install another copy of a mod and crash the same way again.
- **Updates can't break other mods.** An update that would remove something another mod needs is refused, and anything an updated mod newly needs is offered for one-click install.
- **Several fixes for worlds and files:** a map's own Nether is never deleted when both layouts hold one, deleting the active world is refused on Windows even when the name's capitalisation differs, world names with accents load correctly on older Minecraft versions, and saving a file keeps its original line endings.

### Security

- **Websites can no longer control MineDash.** MineDash's background service accepted requests from any web page open in your browser, which a malicious site could have used to drive it — including writing a downloaded file outside your mods folder. It now only accepts requests from the MineDash app itself, and install requests with a file name that tries to leave the mods folder are refused.

## v1.3.2 — 2026-09-20

### Added

- **Offline mode.** MineDash now notices when your PC has no internet and hides the parts that can't work without it, instead of filling them with "failed to connect" errors. The Browse tab disappears, the Browse/Modpacks/Data Packs tabs inside a server's Mods tab collapse to a short "browsing unavailable" note, and a Paper server's Plugins tab is hidden. An **Offline** chip next to the tabs explains why. Everything local keeps working exactly as before: your servers, the console, backups, scheduled tasks, installed mods and launcher instances. The tabs come back on their own within a few seconds of the connection returning.
- **All release notes, any time.** **Settings → Updates → All release notes** opens a window listing every MineDash version ever released, newest first, with the one you're running marked "Current". Pick any version to read what changed in it.

### Fixed

- **Modpack servers no longer lose mods they need.** Installing a pack could strip out mods like Athena, Fusion or Simply Tooltips, and the server would then refuse to start, complaining about the very mods that were removed. Modrinth marks those as having "no server-side function", which MineDash was reading as "must not be installed" — but other mods in the pack list them as required dependencies, and Minecraft won't load without them. MineDash now reads each mod's own dependency list, and **never removes a mod that another installed mod requires**, whatever its author marked it as. A server that's already broken this way repairs itself the next time you start it: the missing mods are put back automatically before the server launches.
- **"Remove client-only mods from server installs" now actually does what it says.** The setting was being ignored by the cleanup that ran on every server start, so client-mod removal happened whether it was on or off — and mods you had deliberately installed yourself kept disappearing. The setting is now respected everywhere, and anything you installed past the client-only warning is left alone for good.
- **Mods the server depends on are labelled as such.** In the Mods tab, a mod another mod requires now shows a green **Required** badge instead of an amber "Client" one, and the "clean client-only mods" button skips them and tells you how many it kept.
- **Missing mods are found on Modrinth far more reliably.** When a server crashed for a missing mod, MineDash often reported "Could not find the missing mods on Modrinth" for mods that are plainly there — and occasionally installed a completely different mod that happened to share a name. It now checks that a match is really a mod for your loader and Minecraft version, searches smarter (a mod ID like `simplytooltips` now finds "Simply Tooltips"), and verifies the downloaded file really is the mod that was missing before keeping it.
- **A server's Play button keeps its download progress when you navigate away.** Starting a join from a server's page and then switching tabs made the button snap back to "Play" even though the download was still running in the background; it now shows the real progress when you come back, and progress for one server no longer appears on another server's button.

---

## v1.3.1 — 2026-06-18

### Added

- **A switch to keep every mod when installing a modpack as a server.** Under **Settings → General → Server modpacks**, you can now turn off "Remove client-only mods from server installs." Leave it on (the default) and MineDash strips out client-only mods like Sodium or Iris that would crash a dedicated server; turn it off if a pack's required mods are being removed and you'd rather install everything the pack ships.

### Fixed

- **Installing a modpack as a server no longer drops mods it actually needs.** Big packs like Pixelmon and Cobblemon mark some required mods as merely "optional" on the server side, and MineDash was mistaking those for client-only mods and stripping them out — so the new server installed without them and could crash on start. MineDash now keeps every mod the server is able to run, and only removes the ones that genuinely can't run on a dedicated server.
- **"Install as server" from the Browse tab no longer fails on large modpacks.** Installing a big pack used to fail with a "Failed to fetch" error because the whole download was forced through a single browser request. The download now runs entirely on the backend, so even multi-hundred-megabyte packs (Pixelmon's 400 MB+ main jar included) install reliably.
- **A real progress percentage when installing a modpack as a server.** The Browse install popup now shows live progress with the exact percentage as each mod downloads, instead of a generic spinning bar that never told you how far along it was.

---

## v1.3.0 — 2026-06-17

### Added

- **A proper home for every launcher instance — Prism-style.** Clicking **Manage** on an instance now opens a redesigned panel with a sidebar: **Settings, Java, Mods, Resource Packs, Shaders, Worlds, Screenshots,** and **Logs**, each on its own page (Mods and Shaders are hidden for vanilla instances).
  - **Per-instance Settings** — override any of the global Minecraft settings (Game Window, Launcher Behavior, Console, Custom Commands, Environment Variables, Tweaks) for just this instance, with a simple Custom/Global toggle on each. Leave it on Global to follow your defaults, flip to Custom when one pack needs something different.
  - **Enable/disable mods, resource packs, and shaders** with a per-row toggle — just like the server Mods tab — without deleting anything. Disabled files keep their place and their metadata.
  - **A real Worlds manager.** Each singleplayer world now shows its game mode, seed, and when you last played it (read straight from the save). You can **Join** a world directly (quick-play), rename it, copy its seed, reset its icon, open its data packs, export or duplicate it, delete it, or **import a world from a .zip**.

### Fixed

- **Modpack mods no longer silently go missing.** Installing a modpack — into a server *or* a launcher instance — could quietly drop needed mods (including a pack's huge main jar, like Pixelmon's 400 MB+ file) and still tell you it succeeded. The downloader now streams large files straight to disk instead of holding them in memory, aborts and retries a download that stalls mid-file, retries transient failures up to three times per mirror, and — if a mod genuinely can't be fetched — tells you exactly which ones failed instead of claiming the install worked. Stop still cancels cleanly mid-download.
- **Cancelling "Install as server" from Browse no longer leaves a half-built server behind.** Hitting cancel while a modpack was installing as a server used to abort your end of the connection while the build quietly finished anyway, so the server still showed up fully created. Cancel now tears down the partial server instead of saving it.
- **Stop actually stops a modpack install on the Browse tab.** The Stop button would flip to "Stopping…" but the install kept running to completion. It now cancels the moment you click it.
- **Gallery images are crisp full-screen.** Clicking a screenshot in a mod or modpack's gallery opened a blurry, upscaled thumbnail; it now loads the original full-resolution image.
- **Tidier account rows.** In **Settings → Accounts**, the second account row no longer wraps its "OFFLINE" chip and "Last used" time into a ragged, taller row — every account row keeps the same clean height.

---

## v1.1.28 — 2026-06-17

### Added

- **A proper Minecraft settings hub.** **Settings → Minecraft** is a new home for everything that shapes a game launch, organised into tabs:
  - **Game Window** — set the window size, launch in fullscreen, hide MineDash to the tray when the game opens, and (new) quit MineDash automatically when the game closes.
  - **Custom Commands** — run your own command *before* a launch (a failure cancels the launch) and *after* the game exits — handy for backups or syncing. Useful variables like `$INST_NAME`, `$INST_DIR` and `$INST_JAVA` are filled in for you.
  - **Environment Variables** — add your own `NAME` / `value` pairs that get passed straight to the game's Java process.
  - **Tweaks** — point the game at your system's **GLFW / OpenAL** libraries instead of the bundled ones (advanced — handy for certain graphics/audio or Linux fixes).
- **A live game console.** MineDash can now show the game's real-time output in an in-app console while you play, so you can see exactly why a modded launch failed. Choose whether it opens **on launch**, only **on a crash** (default), or **hides when the game exits** — under **Settings → Minecraft → General**.
- **Play-time tracking.** MineDash now records how long you spend in each instance and shows it on the instance's **Manage** panel, plus a running total on the **Instances** page. You can turn recording off, hide the per-instance or total figures, or always show durations in hours — under **Settings → Minecraft → General**.

### Fixed

- **Gallery images open at full size.** Clicking a screenshot in a mod or modpack's gallery now opens it large instead of as a tiny thumbnail.

---

## v1.1.27 — 2026-06-17

### Added

- **Light, Dark, and OLED themes.** MineDash can now match your taste — pick **Light**, **Dark**, **OLED** (true black, easy on the eyes and on a laptop battery), or **Sync with system** under **Settings → Appearance**. The whole app re-colours instantly.
- **A real home for each launcher instance.** Click **Manage** on any instance to open a dedicated panel: rename it, give it its own amount of RAM, jump to its Java / worlds / folder, export it, or read its **logs and crash reports** right inside MineDash. You can also long-press an instance (or hit **Select**) to tick several at once and delete them in one go.

### Changed

- **No more "Java N Required" pop-up.** Creating a server never stops you to install Java anymore — MineDash quietly downloads the exact Java your Minecraft version needs the first time you start the server, and shows the progress in the console.
- **Official loader logos in the launcher too.** The **Play** tab and the **Create Server** picker now show the real Fabric / Forge / NeoForge marks (matching the Browse page) instead of generic icons.
- **Server stats tidied into Overview.** The CPU / RAM / Storage / Players cards now live in the server's **Overview** tab instead of sitting above every tab — so the tabs no longer jump when you switch between them, and the other tabs get more room. CPU reads 0% until the server is actually online.
- **Smoother launcher animations.** The launcher's title and tabs now glide into place when you switch views (with a little slot-machine roll on the title), and **Browse** eases up to the top of the list on a new search instead of snapping.

### Fixed

- **The "use ElyBy skins" switch stays put.** It used to flip back off the moment you saved your settings.
- **Mod page tabs sit still.** The underline under the tabs on a mod's detail page no longer jumps around or freezes when the page first opens.

---

## v1.1.26 — 2026-06-16

### Security

- **The MineDash backend is no longer reachable from your network.** The local service that controls your servers — running console commands, deleting servers, reading files — had no password and was listening on every network connection, so anyone on the same Wi-Fi, LAN, or VPN (including the Radmin / MineDash Connect networks you invite friends onto) could have reached it. It now listens only on your own PC (`127.0.0.1`). We also added path-safety checks to the file, backup, and mod routes as a second layer of protection. **Updating is recommended for anyone who plays with friends.**

### Changed

- **Browse filters got a cleaner, Modrinth-style look.** The filter panel on the left of Browse is now a set of tidy, collapsible cards — Game version, Loader, Category — each row with its own icon, including the official Fabric / Forge / NeoForge / Quilt logos.
- **Browse results now show the official loader logo.** Each result shows the real Fabric / Forge / NeoForge / Quilt mark instead of a generic wrench — hover it to see the loader's name.
- **Browse jumps back to the top when you change pages or type.** Paging forward, or switching between Mods / Shaders / Resource Packs, used to leave you scrolled halfway down the new list. It now starts at the top every time.
- **Instances look richer.** Your instance cards now show cover art and a small loader badge in the corner so you can tell them apart at a glance.
- **Settings → Java now matches the rest of the app.** The Java picker in Settings is the same clean row-picker used everywhere else (Automatic / a managed Java / your system Java / a custom path) instead of a plain text box.
- **RAM sliders now match your actual RAM.** The memory slider tops out at how much RAM your PC really has, instead of a fixed cap, so you can give servers and the game the right amount.
- **Launcher tabs stay put.** The tabs along the top of the launcher no longer shuffle around when you switch between them.

### Fixed

- **No more double green outline.** Search boxes and inputs sometimes drew two stacked green rings when focused — it's a single clean ring now.
- **The background service recovers from crashes on its own.** If the service that runs your servers ever hits an unexpected error, MineDash now restarts it automatically instead of leaving the app unresponsive.

---

## v1.1.25 — 2026-06-14

### Fixed

- **MineDash Connect: joining a friend actually works now.** The tunnel was being torn down the moment you closed the "Join a friend" window — but since MineDash is also the launcher, you *had* to close it to start the game, so Minecraft always hit "Connection refused / getsockopt". The connection now stays alive after you close that window; a small **"Connected to friend"** indicator (bottom-left) shows the address and a Disconnect button while you play. Only Disconnect ends it.

---

## v1.1.24 — 2026-06-14

### Fixed

- **MineDash Connect: friends can actually join now.** Joining a hosted session no longer fails in Minecraft with a "getsockopt" / connection-refused error. The join address now uses `127.0.0.1` instead of `localhost` — on many Windows PCs `localhost` resolved to IPv6 (`::1`), where the tunnel wasn't listening.
- **MineDash Connect: the host now shows "Friend connected".** The host side previously stayed stuck on "Connecting…" even after the tunnel was live.

---

## v1.1.23 — 2026-06-14

### Added

- **Play with friends — no Radmin needed (Beta).** A new way to let a friend join your server straight through MineDash. In the **Network** tab, click **Host a direct session** and send your friend the invite code — they paste it under **Join a friend**, send the reply code back, and they're connected. No VPN, no router setup. You both need MineDash, and on very strict networks it might not connect yet — Radmin VPN is still there as a fallback.

---

## v1.1.21 — 2026-06-13

### Added

- **Live World Map.** Every Paper, Fabric, Forge, and NeoForge server now has a **Map** tab. One click installs and configures [BlueMap](https://bluemap.bluecolored.de/) — along with anything it needs, like Fabric API — then embeds an explorable, 3D map of your world right inside MineDash, complete with live player markers. Share it with friends using the LAN or VPN link in the Map tab; they open it in any browser, no MineDash required.

  Heads up: the map renders in the background, so on a brand-new world it can look **black for a minute** — it fills in as you and your players explore, and MineDash auto-refreshes the view so the first render shows up on its own. Regenerating a world now also clears the old map so the new one renders from scratch.

---

## v1.1.2 — 2026-06-12

### Fixed

- **Tooltips no longer get clipped behind cards.** The new branded tooltips were being cut off or hidden behind neighbouring rows when they appeared inside a card — in Browse especially. They now float cleanly above everything, wherever they're triggered.
- **Smoother tab underline in project details.** The green bar under the Description / Gallery / Versions / Dependencies tabs now glides between tabs instead of jumping around when you switch.

---

## v1.1.1 — 2026-06-12

### Changed

- **Every tooltip now matches the MineDash look.** Hovering over buttons, badges, and stats used to show the operating system's default yellow-on-black tooltip in most places — now every hover hint uses the same dark, rounded, smoothly-fading style across the whole app: server actions, backups, players, mods, the launcher, Browse, and settings. Longer hints wrap into a neat bubble instead of one endless line.

---

## v1.1.0 — 2026-06-12

### Added

- **The launcher now manages Java for you.** Every launch picks the exact Java version your Minecraft version needs (straight from Mojang's own data — old Forge on 1.16, brand-new snapshots, everything in between) and downloads it automatically if it's missing, with progress shown right on the launch screen. Servers and the launcher share one Java pool, so nothing is downloaded twice. Want control? Each instance's menu has a new **Java runtime** picker: stay on Automatic, pin a specific Java version, use your system Java, or point at any java.exe yourself.
- **One-click mod updates.** The Installed tab now checks all your mods against Modrinth in a single pass — exact file matching, no false alarms — and shows an *Update available* badge on anything outdated, plus an **Update all** button that swaps in the new versions and keeps your modpack tracking intact.
- **Worlds & screenshots manager.** Open any instance's menu → *Worlds & screenshots* to see your singleplayer worlds with size and last-played date, duplicate one before a risky experiment, download it as a zip to share or back up, or delete old ones. The screenshots tab shows everything you've captured in-game with a full-size viewer.
- **Export instances as .mrpack.** Share any instance — mods, configs, options — as a standard Modrinth modpack file from the instance menu. Friends can import it into MineDash, Prism Launcher, or ATLauncher; mods that are on Modrinth download from there automatically, so the file stays small.

---

## v1.0.99 — 2026-06-11

### Changed

- **MineDash is now open source!** The full source code lives at [github.com/proffesionalprogrammer/minedash](https://github.com/proffesionalprogrammer/minedash) under the MIT license. Issues and pull requests are welcome.
- **Updates now come straight from the main repository.** Releases are published on the main `minedash` repo instead of the separate `minedash-releases` mirror. This update is the switchover — once you're on v1.0.99, all future updates arrive from the new location automatically. Nothing to do on your end.

---

## v1.0.98 — 2026-06-11

### Changed

- **Faster startup and a lighter, snappier app.** MineDash now loads only the screen you land on and pulls in the rest (Browse, Instances, Settings, the server dashboard, and modpack details) on demand, so the app opens noticeably quicker.
- **Smoother server consoles.** The live console no longer stutters when a server floods the log during startup — incoming lines are batched and drawn together, so even a busy modded boot stays responsive.
- **Lower background CPU and disk usage.** While a server page is open, MineDash was re-scanning the whole instance folder once a second to size it; storage is now measured on a gentler schedule and cached, and the dashboard no longer re-renders the entire app every couple of seconds. Idle resource use is meaningfully lower.

---

## v1.0.97 — 2026-06-11

### Added

- **Choose where MineDash stores its downloads.** A new **Settings → Storage** section lets you move all MineDash data — game files, server instances, backups, and managed Java runtimes — to another folder or drive (great if C: is filling up). Pick a folder, click *Move data here*, and restart when prompted; *Move back to default* undoes it. MineDash refuses to move while servers or downloads are running, and falls back to the default location if the chosen drive ever goes missing.
- **Refresh skin button.** Changed your skin on ely.by and MineDash still shows the old one? Each account in **Settings → Accounts** now has a refresh button that re-fetches your head instantly. Cached skins also expire much sooner on their own.

### Fixed

- **Stop download now actually stops the download.** Clicking *Stop download* right after launching could reset the button while the download quietly carried on in the background until the version showed up as "Installed". Cancels are now honoured no matter how early you click.

---

## v1.0.96 — 2026-06-02

### Fixed

- **MineDash no longer launches a duplicate window.** Opening MineDash while it's already running (including from the tray) now brings the existing window to the front instead of starting a second copy.
- **"Failed to fetch" on startup in v1.0.94.** The previous build shipped without the `pngjs` module the launcher-skins feature needs, so the backend crashed on boot and the app loaded with no server behind it. `pngjs` is now declared as a top-level dependency so it's bundled into the packaged app, and the backend starts cleanly.

---

## v1.0.94 — 2026-05-29

### Added

- **Player skins now show for everyone — no login required.** MineDash now ships CustomSkinLoader into every modded client (Fabric/Forge/NeoForge/Quilt) at launch, pointed at Ely.by. Skins are resolved by username, so offline accounts render each other's skins even on offline-mode servers — something the Ely.by login path couldn't do. Set your skin once at ely.by (your in-game name must match your Ely.by account name) and everyone running MineDash sees it.

---

## v1.0.93 — 2026-05-27

### Added

- **First-run onboarding tour.** A short, skippable guided tour now runs the first time you launch MineDash — it walks you through the Launcher/Servers top bar, signing in (or playing offline), picking a loader and version, and one-click modpack installs, so new users know where everything lives.

### Changed

- **App-wide motion polish.** Animations across the app are now smoother and snappier, driven by a shared brand-coloured motion system. Server cards stagger in on the home screen, stat-card sparklines draw themselves in, online indicators pulse in brand green, and the Network and console-search panels animate into place. Modals everywhere share one consistent, quick spring (with faster exits), and switching tabs is now a clean crossfade instead of a vertical slide.

### Fixed

- **Mods tab no longer jumps upward when you open it.** Tab content used to slide up a few pixels as it appeared; tabs now swap in place.
- **Instance dropdown flicker** on the Play tab.

---

## v1.0.92 — 2026-05-26

### Added

- **Open profile folder from the launcher.** The Instance row on the Play tab now has a folder button next to Rename/Delete that opens the on-disk profile directory in your file explorer. No more digging through `%AppData%\MineDash\launcher-clients\…` to drop a manual mod or check what configs the modpack wrote.

### Fixed

- **Deleting a modpack in the launcher actually removes it.** Hitting the trash icon on an installed modpack used to silently do nothing — the backend's content-delete endpoint had no handler for `modpack` and returned 400. Modpack installs now record the full list of paths they wrote (mods + overrides), and Delete wipes every tracked file, prunes the empty directories it left behind, and clears the manifest entry so the UI flips back to "Install".
- **NeoForge servers no longer pop a separate "Minecraft server" GUI window** beside the in-app console. Modern Forge's `run.bat` hardcodes `nogui`; NeoForge's doesn't, so the bundled server.jar was booting its Swing GUI. MineDash now passes `nogui` through to `run.bat`/`run.sh`, which is forwarded to the JVM via `%*` / `$@`. Closing the rogue window no longer kills the server because the rogue window is gone.

---

## v1.0.91 — 2026-05-26

### Fixed

- **NeoForge "failed to fetch" the moment you click Play.** v1.0.7 forced IPv4-first DNS for outbound HTTP, but only in the main backend process. NeoForge installs run inside a forked worker subprocess (introduced in v1.0.9 for instant cancel), and `dns.setDefaultResultOrder` is process-local — the worker didn't inherit it, so its fetches to `maven.neoforged.net` were still hitting AAAA records that time out on networks with broken IPv6. The setting is now applied inside the worker too.

### Changed

- **Branded number inputs in Settings.** The Window Size width/height fields used the OS-default spinner arrows, which rendered in light grey and clashed with the dark UI. Replaced them with stacked chevron buttons in the brand grey-to-green palette.

---

## v1.0.9 — 2026-05-24

### Added

- **Drag-and-drop multi-upload in both the launcher Content tab and the server Mods tab.** Drop one jar, ten jars, or a mix of jars and packs straight onto the panel — a green dashed overlay appears while you're hovering, and dropping uploads them all in one request with per-file success reporting. The file-picker buttons also accept multi-select now. Drop a single `.zip` on the server Mods panel and you still get the "Extract Modpack?" prompt.
- **Manual mod upload for the launcher.** New Upload button beside the search bar (and the drag-drop target) lets you install mods Modrinth doesn't host — CurseForge-only stuff like FTB Quests, or anything you downloaded by hand. Uploaded files are marked client-extras so the per-server Play sync won't wipe them on launch.
- **Sort and pagination in the launcher Content tab.** Relevance / Downloads / Newest / Updated dropdown and prev/next page buttons, mirroring the server-side Mods tab.
- **Per-server launcher instance.** Hitting Play on a server now creates (or reuses) a dedicated launcher profile named after the server instead of dumping mods into the shared default instance. Switching between servers no longer smashes their mod lists together.
- **Modpack install progress that survives tab switches.** Install state lives at the App level and rehydrates from a shared map when you come back to the tab — no more "the bar reset to Install but it was actually still going" UX. Works for both server and launcher modpack installs.

### Changed

- **Launch now runs in a forked subprocess for instant cancel.** Clicking Stop during a download used to require waiting for mclc's current file to finish (sometimes 30 s+ on a 200 MB asset) because mclc has no safe abort API. The whole launch sequence — Microsoft auth refresh, Fabric/Forge/NeoForge install, asset/library download, JVM spawn, dep-crash retry — now runs in a child Node process. Stop sends a polite cancel IPC (the worker `taskkill /F /T`s any sub-children on Windows), then SIGKILLs the worker after 2.5 s if it doesn't go quietly. End-to-end cancel is now sub-3 s even mid-download.

### Fixed

- **Content tab in the launcher opens instantly instead of taking 20 s on big modpacks.** The icon-enrichment cache was re-checking every "miss" entry (every CurseForge-only mod, every niche library) on every Content open — SHA1-hashing them from disk and re-asking Modrinth for a guaranteed 404. A 500-mod Prominence install made that a 20-second wait every single time. `lookedUp: true` is now final, and first-ever opens get a 1.5 s enrichment budget with the rest finishing in the background. Subsequent opens are instant.
- **Browse search no longer dies during the first content load.** When Modrinth rate-limits the proxy during the initial enrichment burst, the search now silently retries once after 1.5 s instead of leaving "Modrinth failed" up until you type something. No manual reload needed.
- **Newly-installed mods get wrong-version / wrong-loader warnings on the very next listing** — the install endpoint persists the version's `game_versions` and `loaders` immediately so no SHA1 round-trip is needed.
- **Modpack importer now filters dozens more client-only mods out of dedicated servers.** Added patterns for ColorWheel, FancyMenu, Konkrete, Forge Config Screen, Configured, Drippy Loading Screen, EMF/ETF, cull-leaves, sound physics, Xaero Map Plus, Free Cam, Replay Mod, presence-footsteps, ambient sounds, Not Enough Animations, and more. The Prominence-style "I installed a 500-mod pack and the server crashes on startup" report should be much rarer.

---

## v1.0.8 — 2026-05-23

### Added

- **Auto-managed Java per server.** MineDash now downloads the exact Java major your server needs (1.20.x → Java 17, 1.21.5- → Java 21, 1.21.6+ → Java 25) into a managed pool the first time you start that server. Progress streams into the server console. You never have to install Java by hand again, and a 1.20.1 server stops failing because the system Java is too new for it.
- **"Install automatically" in the Java setup modal.** Hit the green button and MineDash fetches the right JDK from Adoptium with a progress bar — no more leaving the app to download an installer.
- **Mod tab flags broken mods + one-click fix.** The Mods tab now shows badges for **Client** (would crash a dedicated server), **Wrong version** (mod isn't built for this MC version), and **Wrong loader** (Forge jar in a Fabric server, etc.). An amber banner at the top offers "Clean client mods" (moves them to the per-server stash) and "Repair versions" (looks up a compatible Modrinth build and swaps the jar in place).
- **Same fixer on the launcher side.** Launcher → Installed view gets the wrong-version / wrong-loader badges and a Repair button. Client-only cleanup is intentionally not exposed there — those are exactly the mods the launcher wants.
- **Mixin crash detection.** When a mod's mixin injection fails on startup (the classic ModernFix / Forge-version-skew scenario), the crash banner now names the actual culprit ("ModernFix failed a mixin injection — disable or update the mod") and offers a one-click **Disable ModernFix** button right on the banner.
- **Modpack install progress inside the server's Modpack tab.** Click Install on a modpack and the button fills with a live percentage as files land — same UX the Launcher tab already had. No more frozen spinner for 5 minutes.
- **MineDash auto-restores from tray when Minecraft closes.** Paired with "After launching: hide", MineDash now pops back up on its own once you exit the game. No more hunting for the tray icon.

### Fixed

- **MineDash no longer installs older mod versions when newer ones exist.** Auto-install and Repair used to occasionally pick v82 of a mod instead of v92 — Modrinth's filtered version list isn't always newest-first. The selector now tie-breaks by `date_published` so the latest compatible release always wins.
- **Java required-version modal showed up behind the Create Server modal.** First-time users never saw the prompt to install Java and just got mysterious crashes. The modal now sits on top where it belongs.
- **Server's cmd.exe console window stays hidden.** Starting a server no longer pops a separate Windows console next to MineDash — the in-app console viewer is the only place server output appears (which means you can't accidentally close the cmd window and kill your server anymore).
- **Stop downloading button in the launcher is honest now.** `minecraft-launcher-core` provides no way to interrupt a download mid-file, so the button used to claim it stopped while bytes kept flowing in the background. It now sits in a "Stopping — current file has to finish first…" state until the download genuinely ends, and the kill happens the instant the JVM tries to spawn.

---

## v1.0.4 — 2026-05-22

### Added

- **Per-Minecraft-version Java check.** MineDash now matches the Java version it needs to the MC version you're running — 1.16 wants Java 8, 1.17 wants 16, 1.18–1.20.4 wants 17, 1.20.5–1.21.5 wants 21, 1.21.6+ wants 25. The check runs after you pick a version (not before opening the Create modal), and when you start a server with the wrong Java the same setup modal pops up with the right download link and copy for that specific MC version instead of always nagging about Java 25.
- **Whitelist, Ops, and Banlist editor.** The Players tab now has a Lists sub-view with tabs for Whitelist, Operators, Banned, and Banned IPs. Add and remove inline. While the server is offline MineDash writes the JSON files directly; while it's running it sends the matching console command so the server stays the source of truth. Offline-mode names resolve via Mojang first and fall back to offline UUIDs, so cracked usernames work too.
- **Console search, level filter, and jump-to-match.** The console header gained a search box (Enter / Shift+Enter to step through matches, Esc to clear), a regex toggle, INFO / WARN / ERROR chips for level filtering, and a match counter with prev/next controls. Auto-scroll pauses while a search is active so you can actually read the line you found.
- **Differential updates.** Future MineDash updates download only the changed blocks of the installer (~5–10 MB) instead of the full ~80 MB exe every time. No change on your end — this kicks in starting with the v1.0.4 → next-version hop.

---

## v1.0.3 — 2026-05-22

### Added

- **"What's new in this version" button in Settings.** Re-opens the changelog popup on demand. If you upgraded to v1.0.2 and never saw the popup (it shipped *in* v1.0.2, so the first run silent-skipped as a "fresh install"), open Settings and click it to read the notes you missed.
- **Modpack import now stashes client-only mods instead of dropping them.** Mods filtered out of the server during `.mrpack` import are saved to a per-server `.minedash-client-mods/` folder. When you hit Play on that server, the launcher pushes those jars into your client profile alongside the server's mods so your client ends up with the full modpack. `client-overrides/mods/` from the mrpack is also picked up.
- **Auto self-heal at server start.** Every server start scans `mods/` for jars matching the client-only deny-list and moves them out before the JVM launches. Servers imported before v1.0.3, or jars dragged in by hand, heal themselves on the next start. The console viewer logs which jars were moved.

### Fixed

- **Client-only deny-list now catches mods with bracketed prefixes.** Pack authors often ship jars named `[Embeddium] sodiumextras-…jar` or `[钠／Embeddium：附属] sodiumextras-…jar`. The filename matcher now strips leading `[…]` tags (and chains of them) before testing patterns, so the deny-list catches these correctly.
- **Deny-list expanded.** Added Zoomify, Controlling, InvMove, JECharacters, Xaero's WorldMap, InventoryProfilesNext, EnhancedVisuals, ItemPhysicLite (incl. the `Lite` / `Full` suffixed forms), Smooth Swapping, CustomSkinLoader, JourneyMap, and several first-person camera mods.
- **`sodiumextras` and `itemphysiclite` filename patterns** no longer require a strict separator after the prefix — `sodiumextras-…` and `ItemPhysicLite_…` are now matched.

---

## v1.0.2 — 2026-05-21

### Added

- **"What's new" popup.** MineDash now shows a one-time recap of every change the first time it launches on a new version. Dismiss it once and it won't come back for that version.
- **Version label in Settings.** Open the gear menu — your current MineDash version is listed at the bottom so you can tell at a glance what you're running.
- **Auto-update polls every minute while the window is focused.** Previously the app only checked for updates at launch; now it picks up new releases within ~1 minute of them going live. Polling pauses while MineDash is minimized or tray-hidden so we're not pinging the network for nothing.

### Fixed

- **Modpack server import no longer drags in client-only mods.** Previously, importing a `.mrpack` could install rendering-only mods like Oculus, Iris, Sodium, Rubidium, and friends into the server's `mods/` folder — which crashes a dedicated server the moment it starts. The importer now applies a stricter env-flag check plus a deny-list of well-known client-only mod filename patterns, so these get skipped whether they came from `files[]` or from `overrides/mods/`.

---

## v1.0.1 — 2026-05-21

### Added

- Startup log line `[Electron] MineDash X.Y.Z starting` so the auto-update flow is debuggable from the log file alone.

---

## v1.0.0 — 2026-05-21

Initial public release.

### Highlights

- **Local Minecraft server management.** Run vanilla, Paper, Fabric, Forge, and NeoForge servers on your own PC with one-click start/stop, RAM control, and live console.
- **Built-in Minecraft launcher.** Sign in with Microsoft or use an offline name, pick a loader and version, and launch — assets, libraries, and the loader installer are all handled automatically.
- **Modrinth + Hangar browsers** for mods (Fabric/Forge/NeoForge) and plugins (Paper) directly inside MineDash.
- **`.mrpack` modpack import.** Upload a Modrinth modpack and MineDash builds the server, downloads all mods, and extracts overrides.
- **Scheduled tasks.** Per-server backup / restart / command schedules with weekday + time selectors.
- **Backups with pinning.** Auto-prune keeps the last N backups; pinned backups survive cleanup.
- **Crash banners with auto-recovery.** If a server crashes due to a missing dependency, MineDash searches Modrinth and reinstalls the mod automatically.
- **Auto-updater.** New releases are downloaded in the background; a toast asks you to relaunch when ready. Source code is private; release artifacts are mirrored to the public [`minedash-releases`](https://github.com/proffesionalprogrammer/minedash-releases) repo.
