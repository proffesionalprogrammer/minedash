const { app, BrowserWindow, shell, ipcMain, screen, Tray, Menu, dialog, session } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { fork } = require('child_process');

const isDev = !app.isPackaged;
let backendProcess = null;
let mainWindow = null;
let tray = null;
// Backend supervision. The backend is the lifeline for the whole UI, so if it
// dies unexpectedly we re-fork it (see the exit handler in startBackend). A
// crash-loop guard caps rapid restarts so a backend that can't start doesn't
// peg the CPU respawning forever; isQuitting suppresses restarts during a normal
// shutdown (before-quit kills it on purpose).
let isQuitting = false;
let relaunchAfterQuit = false;
let backendRestartAttempts = 0;
let lastBackendStart = 0;
const MAX_BACKEND_RESTARTS = 5;
// Update-poll timer is created when the window is focused and cleared when it
// blurs / hides. Per-minute polling while the user is actively in the app gets
// new releases in front of them within ~60s of going live; the focus gate
// avoids waking the network every minute while MineDash is tray-hidden.
let updatePollTimer = null;
const UPDATE_POLL_INTERVAL_MS = 60 * 1000;

// ─── Single-instance lock ────────────────────────────────────────────────────
// MineDash must be a singleton: a second copy would fork its own backend on the
// same port 3001 (the listen would fail) and confuse the user with a duplicate
// window. If we don't hold the lock, another instance is already running —
// quit immediately and let that instance surface itself via 'second-instance'.
const gotInstanceLock = app.requestSingleInstanceLock();
if (!gotInstanceLock) {
  app.quit();
} else {
  // Fired in the primary instance when the user launches MineDash again
  // (or hits a shortcut). Restore + show + focus the existing window instead
  // of letting a duplicate spawn.
  app.on('second-instance', () => {
    // Opened again while the last session is still saving its servers: come
    // back once that's done instead of ignoring the click.
    if (isQuitting) { relaunchAfterQuit = true; return; }
    // Still starting up — the splash is what's on screen.
    if (splashWindow && !splashWindow.isDestroyed()) { splashWindow.focus(); return; }
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  });
}

// Render at 100% regardless of Windows display scaling — otherwise the UI
// inherits the OS scale factor and overflows on 125% / 150% laptop screens.
app.commandLine.appendSwitch('force-device-scale-factor', '1');

// ─── Log file (packaged only) ──────────────────────────────────────────────────
function getLogPath() {
  return path.join(app.getPath('userData'), 'minedash-main.log');
}
// Keep one previous log; appended to forever, it only ever grew.
try {
  if (app.isPackaged && fs.statSync(getLogPath()).size > 5 * 1024 * 1024) fs.renameSync(getLogPath(), `${getLogPath()}.old`);
} catch (_) { /* no log yet */ }
function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}\n`;
  process.stdout.write(line);
  if (app.isPackaged) {
    try { fs.appendFileSync(getLogPath(), line); } catch (_) {}
  }
}

// ─── Resource Paths ────────────────────────────────────────────────────────────
function getResourcePath(...parts) {
  return app.isPackaged
    ? path.join(process.resourcesPath, ...parts)
    : path.join(__dirname, '..', ...parts);
}

// ─── Backend Launcher ──────────────────────────────────────────────────────────
function startBackend() {
  // In packaged builds the backend lives inside app.asar (huge install-time
  // speedup: NSIS unpacks one archive instead of thousands of small files).
  // Electron's fork() can require from asar because the forked process is
  // also an Electron child with the asar fs patches loaded.
  const backendEntry = app.isPackaged
    ? path.join(process.resourcesPath, 'app.asar', 'backend', 'index.js')
    : path.join(__dirname, '..', 'backend', 'index.js');
  // cwd must be a real directory on disk — asar paths are virtual and
  // setting them as cwd fails. The backend doesn't rely on cwd (everything
  // resolves through MINEDASH_DATA_DIR), so userData is fine.
  const userDataDir = app.getPath('userData');
  const backendCwd = userDataDir;

  log('[Electron] Starting backend at:', backendEntry);
  log('[Electron] Backend cwd:', backendCwd);
  log('[Electron] User data dir:', userDataDir);
  log('[Electron] Entry exists:', fs.existsSync(backendEntry));

  lastBackendStart = Date.now();
  backendProcess = fork(backendEntry, [], {
    cwd: backendCwd,
    env: {
      ...process.env,
      MINEDASH_DATA_DIR: userDataDir,
      MINEDASH_ELECTRON: 'true',
    },
    silent: true, // capture stdout/stderr so we can log them
  });

  backendProcess.stdout.on('data', (d) => log('[Backend]', d.toString().trimEnd()));
  backendProcess.stderr.on('data', (d) => log('[Backend ERR]', d.toString().trimEnd()));

  backendProcess.on('error', (err) => {
    log('[Electron] Backend process error:', err.message);
  });

  backendProcess.on('exit', (code, signal) => {
    log(`[Electron] Backend exited — code: ${code}, signal: ${signal}`);
    backendProcess = null;

    // Normal shutdown (before-quit killed it on purpose) — don't resurrect it.
    if (isQuitting) return;

    // Another program has the port: restarting can't help, saying so can.
    if (code === PORT_IN_USE_EXIT_CODE) {
      dialog.showErrorBox('MineDash can\'t start',
        'Another program on this PC is using port 3001, which MineDash needs. Close it (or restart the PC) and open MineDash again.');
      return;
    }

    // If it had been up for a while it was healthy; this is a fresh fault, so
    // reset the budget. Only genuine rapid crash-loops should hit the cap.
    if (Date.now() - lastBackendStart > 60_000) backendRestartAttempts = 0;

    if (backendRestartAttempts >= MAX_BACKEND_RESTARTS) {
      log(`[Electron] Backend crashed ${MAX_BACKEND_RESTARTS}× in quick succession — giving up auto-restart.`);
      dialog.showErrorBox('MineDash stopped working',
        `Its background service keeps crashing, so nothing will load. Restart MineDash; if it happens again, the reason is at the end of:\n\n${getLogPath()}`);
      return;
    }
    backendRestartAttempts++;
    log(`[Electron] Backend died unexpectedly — restarting (attempt ${backendRestartAttempts}/${MAX_BACKEND_RESTARTS})…`);
    // Small delay so a port still held by the dying process is released first.
    setTimeout(() => { if (!isQuitting) startBackend(); }, 1000);
  });
}

const PORT_IN_USE_EXIT_CODE = 98; // keep in sync with backend/index.js

// Ask the backend to stop every running Minecraft server (saving its world) and
// exit, and wait for it. Killing it outright ended the servers mid-game, or left
// a run.bat server's JVM running with nothing attached to it.
let backendStopping = null;
function stopBackend() {
  const proc = backendProcess;
  if (!proc) return Promise.resolve();
  if (backendStopping) return backendStopping;
  log('[Electron] Stopping the backend…');
  backendStopping = new Promise((resolve) => {
    // The backend gives servers 45 s before ending them; this is past that.
    const giveUp = setTimeout(() => { log('[Electron] Backend didn\'t stop — killing it'); proc.kill(); resolve(); }, 60000);
    proc.once('exit', () => { clearTimeout(giveUp); resolve(); });
    const req = http.request({ host: '127.0.0.1', port: 3001, path: '/api/shutdown', method: 'POST' }, res => res.resume());
    req.on('error', () => proc.kill()); // not answering — nothing left to wait for
    req.setTimeout(5000, () => req.destroy(new Error('timeout')));
    req.end();
  });
  return backendStopping;
}

// ─── Backend Ready Check ───────────────────────────────────────────────────────
// Probes 127.0.0.1, never `localhost`: Electron 28's Node 18 resolves localhost
// to ::1 first, the backend only listens on 127.0.0.1, so every probe got
// ECONNREFUSED and startup sat out the whole timeout (15s) on every launch even
// though the backend was up in under a second.
function waitForBackend(retries = 100, delay = 150) {
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const req = http.get('http://127.0.0.1:3001/api/servers', (res) => {
        res.resume();
        resolve();
      });
      // A timeout ends up here too (destroy emits it). Retrying from both places
      // doubled the number of probes with every timeout.
      req.on('error', () => {
        if (retries-- <= 0) {
          reject(new Error('Backend failed to start within timeout'));
        } else {
          setTimeout(attempt, delay);
        }
      });
      req.setTimeout(400, () => req.destroy(new Error('timeout')));
    };
    attempt();
  });
}

// ─── Window ────────────────────────────────────────────────────────────────────
// The backend only accepts requests from MineDash itself (see ALLOWED_ORIGINS
// in backend/index.js). The renderer is a file:// page, whose Origin is "null"
// — which any website can also send from a sandboxed iframe — so every request
// the app makes to the backend, websockets included, gets a fixed Origin no
// web page can forge.
const APP_ORIGIN = 'minedash://app'; // keep in sync with backend/index.js
function stampBackendOrigin() {
  const urls = ['http', 'ws'].flatMap(scheme =>
    ['localhost', '127.0.0.1'].map(host => `${scheme}://${host}:3001/*`));
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls }, (details, callback) => {
    const headers = details.requestHeaders;
    for (const key of Object.keys(headers)) if (key.toLowerCase() === 'origin') delete headers[key];
    headers.Origin = APP_ORIGIN;
    callback({ requestHeaders: headers });
  });
}

// Where the main window opens: 88% of the primary work area, capped, centred.
// The splash uses the same bounds so its logo can fly to the title bar.
function mainWindowBounds() {
  const { x, y, width: sw, height: sh } = screen.getPrimaryDisplay().workArea;
  const width  = Math.min(1400, Math.round(sw * 0.88));
  const height = Math.min(900,  Math.round(sh * 0.88));
  return { x: x + Math.round((sw - width) / 2), y: y + Math.round((sh - height) / 2), width, height };
}

// ─── Splash ────────────────────────────────────────────────────────────────────
// A frameless window painted the instant Electron is ready, so a click on the
// exe gets feedback right away instead of nothing until the backend is up and
// React has rendered. It's transparent and click-through, covering exactly
// where the main window will open, with the logo in its centre: at handoff the
// logo shrinks onto the title-bar logo (flyLogoHome) and the splash closes.
// Handoff waits at least SPLASH_MIN_MS after the splash appeared: splash.html
// builds the "M" pixel by pixel (done at ~1.45 s), and a fast start shouldn't
// cut that off.
const SPLASH_MIN_MS = 1600;
let splashWindow = null;
let splashShownAt = 0;
function createSplash() {
  splashShownAt = Date.now();
  splashWindow = new BrowserWindow({
    ...mainWindowBounds(),
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    show: false,
    skipTaskbar: false,
    title: 'MineDash',
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  // Most of it is empty space over the desktop — let clicks through.
  splashWindow.setIgnoreMouseEvents(true);
  splashWindow.once('ready-to-show', () => {
    splashShownAt = Date.now();
    splashWindow?.show();
  });
  splashWindow.on('closed', () => { splashWindow = null; });
  splashWindow.loadFile(path.join(__dirname, 'splash.html'));
}
function closeSplash() {
  if (splashWindow && !splashWindow.isDestroyed()) splashWindow.destroy();
  splashWindow = null;
}

// The main window's first frames on screen are slow (a dropped frame or two).
// While the splash is still building the logo, reveal() puts the window up
// fully transparent and click-through so those frames are spent unseen;
// showMain() then just makes it opaque, and the flight starts without a hitch.
let mainPrewarmed = false;
function prewarmMain() {
  if (mainPrewarmed || mainWindow.isVisible()) return;
  mainPrewarmed = true;
  mainWindow.setOpacity(0);
  mainWindow.setIgnoreMouseEvents(true);
  mainWindow.showInactive();
}
function showMain() {
  if (!mainPrewarmed) { mainWindow.show(); return; }
  mainPrewarmed = false;
  mainWindow.setIgnoreMouseEvents(false);
  mainWindow.setOpacity(1);
  mainWindow.focus();
}

// Show the main window with the splash logo flying onto the title-bar logo
// ([data-app-logo] in TitleBar.jsx), which stays hidden until it lands. Any
// failure (no title bar yet, a window gone) falls back to a plain swap.
async function flyLogoHome() {
  const splash = splashWindow;
  let target = null;
  try {
    if (splash && !splash.isDestroyed()) {
      target = await mainWindow.webContents.executeJavaScript(`(async () => {
        for (const until = Date.now() + 1500; Date.now() < until; ) {
          const el = document.querySelector('[data-app-logo]');
          const r = el && el.getBoundingClientRect();
          if (r && r.width) { el.style.visibility = 'hidden'; return { x: r.left, y: r.top, size: r.width }; }
          await new Promise(res => setTimeout(res, 50));
        }
        return null;
      })()`);
    }
  } catch (_) { target = null; }

  if (!target || !splash || splash.isDestroyed()) {
    log('[Electron] Title-bar logo not found — plain splash handoff');
    showMain();
    closeSplash();
    return;
  }
  // Keep the splash above the main window it's about to land on.
  splash.setAlwaysOnTop(true, 'floating');
  showMain();
  // One frame for the window to turn opaque — too short to read as a pause.
  await new Promise(res => setTimeout(res, 20));
  try {
    const main = mainWindow.getContentBounds();
    const own = splash.getContentBounds();
    await splash.webContents.executeJavaScript(
      `flyTo(${main.x + target.x - own.x}, ${main.y + target.y - own.y}, ${target.size})`);
    log('[Electron] Splash logo landed on the title bar');
  } catch (_) { /* land wherever it got to */ }
  try {
    await mainWindow.webContents.executeJavaScript(
      `(() => { const el = document.querySelector('[data-app-logo]'); if (el) el.style.visibility = ''; })()`);
  } catch (_) {}
  closeSplash();
}

// `backendReady` lets the window be built while the backend is still booting:
// creating the BrowserWindow (a new renderer process) overlaps the backend's
// startup, and the page itself only loads once the API answers — the UI fetches
// servers/settings on mount and would otherwise render its error states.
async function createWindow(backendReady = Promise.resolve()) {
  mainWindow = new BrowserWindow({
    ...mainWindowBounds(),
    minWidth: 800,
    minHeight: 560,
    backgroundColor: '#111111',
    frame: false,
    // Shown on first paint (below) so the splash hands straight over to the
    // rendered app instead of to an empty dark frame.
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: false,
    },
  });

  let revealing = false;
  const reveal = () => {
    if (revealing || !mainWindow || mainWindow.isDestroyed()) return;
    // Let the splash finish building the logo before the app replaces it.
    const splashLeft = splashWindow ? SPLASH_MIN_MS - (Date.now() - splashShownAt) : 0;
    if (splashLeft > 0) { prewarmMain(); setTimeout(reveal, splashLeft); return; }
    revealing = true;
    if (mainWindow.isVisible() && !mainPrewarmed) { closeSplash(); return; }
    log('[Electron] Window shown');
    flyLogoHome().catch(() => {
      if (mainWindow && !mainWindow.isDestroyed()) showMain();
      closeSplash();
    });
  };
  mainWindow.once('ready-to-show', reveal);

  mainWindow.on('maximize',   () => mainWindow?.webContents.send('window-maximized', true));
  mainWindow.on('unmaximize', () => mainWindow?.webContents.send('window-maximized', false));

  // Open external links in system browser. Web and mail links only: mod
  // descriptions are written by strangers, and openExternal on a file:// or a
  // custom-protocol link runs whatever is registered for it.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https?|mailto):/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  // The window only ever shows the app itself. Anything else trying to take it
  // over — a file dropped outside a drop zone, a stray link without
  // target=_blank — would replace the UI with no way back (the window is
  // frameless). Backend URLs stay allowed: some exports are started with
  // `window.location.href = http://localhost:3001/...` and arrive as downloads.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const current = mainWindow.webContents.getURL().split('#')[0];
    if (url.split('#')[0] === current || url.startsWith('http://localhost:3001/')) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(url) && !/^https?:\/\/localhost[:/]/i.test(url)) shell.openExternal(url);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  await backendReady;
  if (!mainWindow) return;
  // Safety net: if the page never paints (renderer failed to load), still show
  // the window rather than leaving the user staring at the splash forever.
  setTimeout(reveal, 15000);
  if (isDev) {
    mainWindow.loadURL('http://localhost:5173');
    mainWindow.webContents.openDevTools();
  } else {
    const indexPath = getResourcePath('renderer', 'index.html');
    mainWindow.loadFile(indexPath);
  }
}

// ─── Adaptation overlay ───────────────────────────────────────────────────────
// When the launcher's crash auto-fix has repaired the mods and is about to
// relaunch the game, the renderer asks for Mahoraga's wheel to turn. It gets its
// own transparent, click-through, always-on-top window covering the screen —
// the game window has just died and MineDash itself may be hidden in the tray,
// so drawing inside the main window would often go unseen. The page
// (frontend/public/adaptation.html) closes itself when the animation ends.
let adaptationWindow = null;
ipcMain.on('show-adaptation', (_event, fixes) => {
  if (adaptationWindow && !adaptationWindow.isDestroyed()) adaptationWindow.destroy();
  const list = (Array.isArray(fixes) ? fixes : []).slice(0, 4).map(f => String(f).slice(0, 200));
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const win = new BrowserWindow({
    ...display.bounds,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  adaptationWindow = win;
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setIgnoreMouseEvents(true);
  win.once('ready-to-show', () => { if (!win.isDestroyed()) win.showInactive(); });
  win.on('closed', () => { if (adaptationWindow === win) adaptationWindow = null; });
  // The page closes itself; this only catches a page that never finished.
  setTimeout(() => { if (!win.isDestroyed()) win.destroy(); }, 10000);
  const query = { fixes: JSON.stringify(list) };
  if (isDev) {
    win.loadURL(`http://localhost:5173/adaptation.html?${new URLSearchParams(query)}`);
  } else {
    win.loadFile(getResourcePath('renderer', 'adaptation.html'), { query });
  }
});

// ─── Auto Updater ──────────────────────────────────────────────────────────────
// Reads releases from the main proffesionalprogrammer/minedash repo (public
// since v1.0.99 — releases previously lived in the minedash-releases mirror).
// The publish config in package.json generates app-update.yml at build time so
// electron-updater knows where to look. No GitHub token is needed at runtime
// because the repo is public — only the CI workflow needs a token
// (to *write* releases).
//
// Flow: on launch, check the releases feed. If a newer version exists, download
// the installer in the background. When it's ready, emit `updater-update-downloaded`
// to the renderer so a toast can ask the user to relaunch — quitAndInstall()
// runs the new installer which swaps the binary and restarts.
function setupAutoUpdater() {
  if (isDev) return;

  autoUpdater.logger = {
    info:  (m) => log('[Updater]', m),
    warn:  (m) => log('[Updater WARN]', m),
    error: (m) => log('[Updater ERR]', m),
    debug: () => {},
  };
  autoUpdater.autoDownload = true;
  // Don't surprise-install on quit — we wait for the user to click the toast
  // so an in-progress task (e.g. Minecraft launching) doesn't get killed.
  autoUpdater.autoInstallOnAppQuit = false;

  autoUpdater.on('update-available', (info) => {
    log('[Updater] Update available:', info?.version);
    mainWindow?.webContents.send('updater-update-available', { version: info?.version });
  });
  autoUpdater.on('update-not-available', () => {
    // Quiet — checking is a background concern, no UI noise.
  });
  autoUpdater.on('download-progress', (p) => {
    mainWindow?.webContents.send('updater-download-progress', {
      percent: p?.percent || 0,
      bytesPerSecond: p?.bytesPerSecond || 0,
      transferred: p?.transferred || 0,
      total: p?.total || 0,
    });
  });
  autoUpdater.on('update-downloaded', (info) => {
    log('[Updater] Update downloaded:', info?.version);
    mainWindow?.webContents.send('updater-update-downloaded', { version: info?.version });
  });
  autoUpdater.on('error', (err) => {
    // Common harmless errors at runtime:
    //  - 404 on first install when no release exists yet
    //  - net::ERR_INTERNET_DISCONNECTED when offline
    // Surface them in the log but don't pop UI for them.
    log('[Updater] Error:', err?.message || String(err));
  });

  autoUpdater.checkForUpdates().catch((err) => {
    log('[Updater] Initial check failed:', err?.message || String(err));
  });

  // Focused-only polling. We start a 1-minute interval as soon as the window
  // is focused and tear it down on blur/hide so a backgrounded MineDash isn't
  // generating idle network chatter. Re-checking when focus returns picks up
  // any release that landed during the away period.
  const startPolling = () => {
    if (updatePollTimer) return;
    updatePollTimer = setInterval(() => {
      autoUpdater.checkForUpdates().catch((err) => {
        log('[Updater] Poll failed:', err?.message || String(err));
      });
    }, UPDATE_POLL_INTERVAL_MS);
  };
  const stopPolling = () => {
    if (!updatePollTimer) return;
    clearInterval(updatePollTimer);
    updatePollTimer = null;
  };
  if (mainWindow?.isFocused()) startPolling();
  mainWindow?.on('focus', () => {
    // Also do an immediate check on focus — if the user came back after lunch
    // they shouldn't wait another full minute to find out about a release.
    autoUpdater.checkForUpdates().catch(() => {});
    startPolling();
  });
  mainWindow?.on('blur', stopPolling);
  mainWindow?.on('hide', stopPolling);
  mainWindow?.on('show', () => { if (mainWindow.isFocused()) startPolling(); });
}

// Renderer asks us to quit and run the installer. The installer swaps the
// binary and relaunches into the new version.
ipcMain.on('updater-quit-and-install', async () => {
  // Servers are stopped first: once the installer is running it closes
  // MineDash itself, without waiting for anything to save.
  isQuitting = true;
  mainWindow?.hide();
  await stopBackend();
  autoUpdater.quitAndInstall();
});


// ─── Window Control IPC ────────────────────────────────────────────────────────
ipcMain.on('window-minimize',    () => mainWindow?.minimize());
ipcMain.on('window-maximize',    () => mainWindow?.isMaximized() ? mainWindow.unmaximize() : mainWindow?.maximize());
ipcMain.on('window-close',       () => mainWindow?.close());
ipcMain.handle('window-is-maximized', () => mainWindow?.isMaximized() ?? false);

// Renderer asks what version of MineDash is running so it can display it in
// Settings and decide whether to show the "What's new" popup. Source of truth
// is package.json (electron-builder bakes its `version` field into the app).
ipcMain.handle('app-get-version', () => app.getVersion());

// Native folder picker — used by Settings → Storage to choose where game and
// server files live. Returns the absolute path, or null if the user cancelled.
ipcMain.handle('dialog-select-folder', async () => {
  if (!mainWindow) return null;
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose MineDash data folder',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

// Full app relaunch — needed after the data folder moves, since the backend
// computes every path at boot. before-quit kills the backend cleanly.
ipcMain.on('app-relaunch', () => {
  app.relaunch();
  app.quit();
});

// Quit MineDash entirely — driven by the "Quit when the game closes" setting
// (useLaunchSession fires this on the game's close event). before-quit tears
// down the backend cleanly.
ipcMain.on('app-quit', () => {
  app.quit();
});

// Hide MineDash to the system tray. Called from useLaunchSession when the
// user's "After launching" setting is 'hide' — keeping the backend alive
// (servers, scheduled tasks) while the game owns the screen.
ipcMain.on('window-hide-to-tray', () => {
  if (!mainWindow) return;
  ensureTray();
  mainWindow.hide();
});

// Restore the window from tray. useLaunchSession fires this on the game's
// 'close' event so the user gets MineDash back automatically once Minecraft
// exits, instead of leaving them to hunt for the tray icon.
ipcMain.on('window-show-from-tray', () => {
  if (!mainWindow) return;
  showFromTray();
});

// ─── System Tray ───────────────────────────────────────────────────────────────
function ensureTray() {
  if (tray) return;
  // `__dirname` resolves into app.asar in packaged builds, but the Tray
  // constructor reads through the asar fs patches just fine — no need to
  // unpack the icon.
  const iconPath = path.join(__dirname, 'assets', 'icon.ico');
  try {
    tray = new Tray(iconPath);
  } catch (err) {
    log('[Electron] Tray init failed:', err.message);
    return;
  }
  tray.setToolTip('MineDash');
  const menu = Menu.buildFromTemplate([
    { label: 'Show MineDash', click: showFromTray },
    { type: 'separator' },
    { label: 'Quit', click: () => { app.quit(); } },
  ]);
  tray.setContextMenu(menu);
  // Single click (Windows convention) restores the window. On macOS the
  // context menu opens on click anyway, so this is a no-op there.
  tray.on('click', showFromTray);
}

function showFromTray() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// ─── App Lifecycle ─────────────────────────────────────────────────────────────
app.whenReady().then(async () => {
  // If we lost the single-instance race, app.quit() is already in flight —
  // don't fork a backend that would fight for port 3001.
  if (!gotInstanceLock) return;
  // Log the running version up front so the auto-update flow is debuggable
  // from the log file alone — if the toast misfires you can grep this line to
  // see which version actually got loaded vs. what's on the releases feed.
  log(`[Electron] MineDash ${app.getVersion()} starting`);
  createSplash();
  startBackend();
  stampBackendOrigin();

  const backendReady = waitForBackend().then(
    () => log('[Electron] Backend is ready'),
    (err) => log('[Electron] WARNING:', err.message, '— showing window anyway'),
  );
  await createWindow(backendReady);
  setupAutoUpdater();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', (event) => {
  // Mark this as a deliberate shutdown so the backend exit handler doesn't try
  // to re-fork the process we're intentionally ending here.
  isQuitting = true;
  if (!backendProcess) {
    if (relaunchAfterQuit) app.relaunch();
    return;
  }
  // Hold the quit until the servers have saved. The windows go right away, so
  // closing MineDash still feels instant; with no server running it is.
  event.preventDefault();
  for (const win of BrowserWindow.getAllWindows()) win.hide();
  tray?.setToolTip('MineDash — saving your servers…');
  stopBackend().then(() => { backendProcess = null; app.quit(); });
});
