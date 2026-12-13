// Electron main process for k8sight.
//
// Responsibilities:
//   1. Repair PATH — a Finder-launched .app inherits only a minimal PATH, so
//      kubectl (in /opt/homebrew/bin, /usr/local/bin, …) would be invisible to
//      the server's child_process calls. We reconstruct the user's real PATH.
//   2. Start server.js as a child process using Electron's bundled Node
//      (ELECTRON_RUN_AS_NODE), on the fixed backend port 3001.
//   3. Wait for the server to accept connections, then load it in a window.
//   4. Tear the server down on quit (which triggers its port-forward cleanup).
'use strict';

const { app, BrowserWindow, shell, dialog, Menu, utilityProcess, ipcMain } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const crypto = require('crypto');

// electron-updater is optional at runtime (only wired for packaged Win/Linux).
let autoUpdater = null;
try { ({ autoUpdater } = require('electron-updater')); } catch { /* not available */ }

const BACKEND_PORT = 3001;
const SERVER_URL = `http://127.0.0.1:${BACKEND_PORT}`;
const RELEASES_URL = 'https://github.com/praveenraghav01/k8sight/releases/latest';

let serverProcess = null;
let mainWindow = null;

// Per-launch API token. The backend requires it on every API/WebSocket call;
// only this window receives it (over IPC, below), so other local processes,
// other OS users and web pages can't drive the backend. K8SIGHT_API_TOKEN lets
// a developer share one token with a separately started `npm run dev` server.
const API_TOKEN = process.env.K8SIGHT_API_TOKEN || crypto.randomBytes(32).toString('hex');

// --- 1. PATH repair -------------------------------------------------------
// Ask the user's login shell for its PATH, then union with the usual GUI-app
// blind spots. Falls back gracefully if the shell can't be queried.
function resolveUserPath() {
  const common = [
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
    path.join(os.homedir(), '.local', 'bin'),
    path.join(os.homedir(), 'bin'),
  ];

  let shellPath = '';
  try {
    const shell = process.env.SHELL || '/bin/zsh';
    // -l (login) + -i (interactive) so ~/.zprofile / ~/.zshrc PATH edits apply.
    shellPath = execFileSync(shell, ['-lic', 'echo -n "$PATH"'], {
      encoding: 'utf8',
      timeout: 5000,
    }).trim();
  } catch {
    // Non-fatal — we still have `common` and the inherited PATH.
  }

  const parts = [
    ...(shellPath ? shellPath.split(':') : []),
    ...(process.env.PATH ? process.env.PATH.split(':') : []),
    ...common,
  ].filter(Boolean);

  return [...new Set(parts)].join(':');
}

// --- 2. Start the backend -------------------------------------------------
// The backend is ESM (`"type": "module"`). Node's native ESM loader does NOT
// read from inside an asar archive (Electron's asar shim only patches CommonJS
// require/fs), so `import './lib/pty-helper.mjs'` from a packed server.js fails
// at launch. We therefore ship the app unpacked (`asar: false`); server.js and
// node_modules live on the real filesystem, where the ESM loader can read them.
// It's launched with utilityProcess.fork() (not `node server.js`) so it runs on
// Electron's bundled Node; server.js resolves client/dist, VERSION and
// node_modules via import.meta.url.
function serverRoot() {
  return app.getAppPath(); // .../Contents/Resources/app (packaged) or project root (dev)
}

function startServer(fixedPath) {
  const root = serverRoot();
  const serverEntry = path.join(root, 'server.js');

  let stderrTail = '';
  try {
    serverProcess = utilityProcess.fork(serverEntry, [], {
      // Don't set cwd to an asar path (it isn't a real dir) — server.js uses
      // import.meta.url, not cwd, so the default working directory is fine.
      env: {
        ...process.env,
        PATH: fixedPath,
        NODE_ENV: 'production',
        K8SIGHT_API_TOKEN: API_TOKEN,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    dialog.showErrorBox('k8sight', `Failed to start the backend:\n${err.message}`);
    app.quit();
    return;
  }

  serverProcess.stdout?.on('data', (d) => process.stdout.write(`[server] ${d}`));
  serverProcess.stderr?.on('data', (d) => {
    stderrTail = (stderrTail + d).slice(-2000);
    process.stderr.write(`[server] ${d}`);
  });

  // utilityProcess 'exit' reports the exit code only (no signal argument).
  serverProcess.on('exit', (code) => {
    serverProcess = null;
    // If the server dies unexpectedly while the app is up, surface it.
    if (!app.isQuitting && code !== 0 && code !== null) {
      const portTaken = /EADDRINUSE|already in use/i.test(stderrTail);
      const detail = portTaken
        ? `Port ${BACKEND_PORT} is already in use. Another copy of the app or a process on that port is running. Quit it and relaunch.`
        : `The backend exited unexpectedly (code ${code}).` +
          (stderrTail.trim() ? `\n\n${stderrTail.trim().split('\n').slice(-4).join('\n')}` : '');
      dialog.showErrorBox('k8sight', detail);
      app.quit();
    }
  });
}

function stopServer() {
  if (serverProcess) {
    // utilityProcess.kill() sends SIGTERM, letting server.js run its
    // killAllForwards() cleanup handler.
    serverProcess.kill();
    serverProcess = null;
  }
}

// --- 3. Wait for readiness, then show the window --------------------------
function pingServer() {
  return new Promise((resolve) => {
    const req = http.get(SERVER_URL, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(1500, () => {
      req.destroy();
      resolve(false);
    });
  });
}

// True only if the server on the port is *ours*: it accepts this launch's token.
function serverAcceptsToken() {
  return new Promise((resolve) => {
    const req = http.get(`${SERVER_URL}/api/version`, { headers: { 'X-K8sight-Token': API_TOKEN } }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(1500, () => { req.destroy(); resolve(false); });
  });
}

async function waitForServer(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pingServer()) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    title: 'k8sight',
    // Match the app's dark surface — no separate gray macOS title bar. On
    // macOS `hiddenInset` floats the traffic lights over the (black) content;
    // the frontend adds a draggable top strip via the `is-electron` class.
    backgroundColor: '#000000',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 18, y: 15 },
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  decorateWindow(mainWindow);

  // Show a lightweight loading page immediately.
  mainWindow.loadFile(path.join(__dirname, 'loading.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());

  mainWindow.on('closed', () => {
    mainWindow = null;
    // Windows/Linux have no Dock to bring the main window back, so closing it
    // quits (tab windows are remembered and reopen next launch). On macOS tab
    // windows stay open and clicking the Dock icon reopens the main window.
    if (process.platform !== 'darwin' && !app.isQuitting) app.quit();
  });
}

// Shared by the main window and tab windows.
function windowChrome() {
  return {
    title: 'k8sight',
    // Match the app's dark surface — no separate gray macOS title bar. On
    // macOS `hiddenInset` floats the traffic lights over the (black) content;
    // the frontend adds a draggable top strip via the `is-electron` class.
    backgroundColor: '#000000',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 18, y: 15 },
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  };
}

function decorateWindow(win) {
  // Tag the document so the frontend can offset content below the traffic
  // lights and expose a draggable region (CSS `.is-electron` rules). Also track
  // fullscreen so overlays (e.g. the production-mark edge) can match the window:
  // macOS rounds windowed corners (~10px) but is square in fullscreen.
  const syncFullscreen = () => {
    if (win.isDestroyed()) return;
    win.webContents
      .executeJavaScript(`document.documentElement.classList.toggle('is-fullscreen', ${!!win.isFullScreen?.()})`)
      .catch(() => {});
  };
  win.webContents.on('did-finish-load', () => {
    win.webContents
      .executeJavaScript("document.documentElement.classList.add('is-electron')")
      .catch(() => {});
    syncFullscreen();
  });
  win.on('enter-full-screen', syncFullscreen);
  win.on('leave-full-screen', syncFullscreen);

  // Open target=_blank / external links in the default browser, not a new window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http') && !url.startsWith(`${SERVER_URL}/`)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

// --- Tabs in windows ------------------------------------------------------
// A tab window shows one tab of the app (`#tabwin=…&wid=…`). They're
// remembered across restarts: the list (id + bounds) lives in userData, and
// each window's last tab in the page's localStorage (keyed by its id).
const tabWindows = new Map(); // wid -> BrowserWindow
function tabWindowsPath() { return path.join(app.getPath('userData'), 'tab-windows.json'); }
function readTabWindows() {
  try { return JSON.parse(fs.readFileSync(tabWindowsPath(), 'utf8')).filter((w) => w && /^[\w-]{1,64}$/.test(w.wid)); } catch { return []; }
}
let saveTabWindowsTimer = null;
function saveTabWindows() {
  clearTimeout(saveTabWindowsTimer);
  saveTabWindowsTimer = setTimeout(() => {
    const list = [...tabWindows].filter(([, w]) => !w.isDestroyed()).map(([wid, w]) => ({ wid, bounds: w.getBounds() }));
    try { fs.writeFileSync(tabWindowsPath(), JSON.stringify(list)); } catch { /* best effort */ }
  }, 300);
}

// Where a tab window opened from a menu goes: down and right of the window it
// came from, stepping past any window already there, so new windows never
// stack exactly on top of each other.
function cascadeFrom(source) {
  if (!source || source.isDestroyed()) return null;
  const taken = new Set(BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed()).map((w) => { const b = w.getBounds(); return `${b.x},${b.y}`; }));
  const b = source.getBounds();
  let pos = { x: b.x + 32, y: b.y + 32 };
  for (let i = 0; i < 20 && taken.has(`${pos.x},${pos.y}`); i++) pos = { x: pos.x + 32, y: pos.y + 32 };
  return pos;
}

function createTabWindow({ wid, hash, at, bounds, near }) {
  if (!/^[\w-]{1,64}$/.test(String(wid || ''))) return null;
  const { screen } = require('electron');
  const size = { width: bounds?.width || 1100, height: bounds?.height || 760 };
  let pos = bounds && Number.isFinite(bounds.x) ? { x: bounds.x, y: bounds.y } : null;
  if (!pos && at && Number.isFinite(at.x)) pos = { x: Math.round(at.x - 120), y: Math.round(at.y - 20) };
  if (!pos) pos = cascadeFrom(near);
  // Keep the window on a display that exists (a monitor may be gone since).
  if (pos) {
    const area = screen.getDisplayMatching({ ...pos, ...size }).workArea;
    pos = {
      x: Math.min(Math.max(pos.x, area.x), area.x + area.width - 200),
      y: Math.min(Math.max(pos.y, area.y), area.y + area.height - 120),
    };
  }
  const win = new BrowserWindow({ ...windowChrome(), ...size, ...(pos || {}), minWidth: 560, minHeight: 400 });
  decorateWindow(win);
  tabWindows.set(wid, win);
  win.loadURL(`${SERVER_URL}/#${hash || new URLSearchParams({ tabwin: 'restore', wid }).toString()}`);
  win.once('ready-to-show', () => win.show());
  win.on('moved', saveTabWindows);
  win.on('resized', saveTabWindows);
  // Closing a tab window discards its tab; quitting the app keeps it for next launch.
  win.on('closed', () => {
    tabWindows.delete(wid);
    if (!app.isQuitting) saveTabWindows();
  });
  saveTabWindows();
  return win;
}

function restoreTabWindows() {
  for (const { wid, bounds } of readTabWindows()) {
    if (!tabWindows.has(wid)) createTabWindow({ wid, bounds });
  }
}

ipcMain.on('tabwin:open', (event, payload = {}) => {
  if (!isOurPage(event)) return;
  const hash = String(payload.hash || '');
  if (!/^tabwin=/.test(hash) || hash.length > 8192) return;
  const at = payload.at && Number.isFinite(payload.at.x) && Number.isFinite(payload.at.y) ? payload.at : null;
  createTabWindow({ wid: payload.wid, hash, at, near: BrowserWindow.fromWebContents(event.sender) });
});

// Window → Cascade Windows: stack every app window over the screen you're on.
function cascadeWindows() {
  const { screen } = require('electron');
  const wins = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && w.isVisible() && !w.isFullScreen());
  if (!wins.length) return;
  const focused = BrowserWindow.getFocusedWindow() || wins[0];
  const area = screen.getDisplayMatching(focused.getBounds()).workArea;
  const ordered = [mainWindow, ...wins.filter((w) => w !== mainWindow)].filter((w) => w && wins.includes(w));
  const step = 32;
  const width = Math.min(1200, area.width - step * (ordered.length - 1) - 40);
  const height = Math.min(820, area.height - step * (ordered.length - 1) - 40);
  ordered.forEach((w, i) => {
    if (w.isMaximized()) w.unmaximize();
    w.setBounds({ x: area.x + 20 + i * step, y: area.y + 20 + i * step, width: Math.max(560, width), height: Math.max(400, height) });
    w.focus();
  });
}

async function boot() {
  createWindow();

  // Something already serving on the port is only reused if it accepts this
  // launch's token (e.g. `npm run dev` started with the same K8SIGHT_API_TOKEN).
  // Never load an unknown process into the window: it would receive the token.
  if (await pingServer()) {
    if (await serverAcceptsToken()) {
      if (mainWindow) mainWindow.loadURL(SERVER_URL);
      restoreTabWindows();
      return;
    }
    dialog.showErrorBox('k8sight',
      `Port ${BACKEND_PORT} is already in use by another process. Quit it and relaunch k8sight.`);
    app.quit();
    return;
  }

  startServer(resolveUserPath());

  const ready = await waitForServer();
  if (!mainWindow) return; // window closed while we waited

  if (ready && await serverAcceptsToken()) {
    mainWindow.loadURL(SERVER_URL);
    restoreTabWindows();
  } else {
    dialog.showErrorBox(
      'k8sight',
      `The backend did not become ready on port ${BACKEND_PORT} within 30s.\n` +
        `Something else may be using the port. Free it and relaunch.`
    );
    app.quit();
  }
}

// --- App lifecycle --------------------------------------------------------
// Single-instance: the fixed port means two copies can't both bind it.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(buildMenu());
    boot();

    // Background update check shortly after launch (packaged Win/Linux only).
    if (canAutoUpdate() && autoCheckEnabled()) {
      setTimeout(() => checkForUpdates(false), 5000);
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) boot();
      else if (!mainWindow) { createWindow(); mainWindow.loadURL(SERVER_URL); }
    });
  });
}

app.on('window-all-closed', () => {
  // Server-backed app: closing the window quits everything (incl. the backend).
  app.quit();
});

app.on('before-quit', () => {
  app.isQuitting = true;
  stopServer();
});

// --- Auto-update (electron-updater) ---------------------------------------
// Works for packaged Windows (NSIS), Linux (AppImage) and macOS builds. macOS
// OTA is enabled now that release builds are Developer ID-signed & notarized —
// Squirrel.Mac verifies the signature (it rejects ad-hoc builds) and updates
// from the published .zip + latest-mac.yml. If macOS can't self-update (e.g. the
// app is still running from the read-only DMG mount, not /Applications), the
// error handler surfaces it and a manual check falls back to the Releases page.
function updaterPrefsPath() { return path.join(app.getPath('userData'), 'updater-prefs.json'); }
function autoCheckEnabled() {
  try { return JSON.parse(fs.readFileSync(updaterPrefsPath(), 'utf8')).autoCheck !== false; }
  catch { return true; } // default on
}
function setAutoCheck(on) {
  try { fs.writeFileSync(updaterPrefsPath(), JSON.stringify({ autoCheck: !!on })); } catch { /* ignore */ }
}
function updatesConfigured() {
  // electron-updater needs app-update.yml, which is written only into published
  // builds. A local `--dir` / unsigned build doesn't have it, so treat updates as
  // unavailable there rather than letting checkForUpdates throw ENOENT.
  try { return fs.existsSync(path.join(process.resourcesPath, 'app-update.yml')); } catch { return false; }
}
function canAutoUpdate() {
  return !!autoUpdater && app.isPackaged && updatesConfigured();
}

// IPC bridge for the Preferences UI (see electron/preload.cjs). Lets the renderer
// read and change the auto-update preference the menu checkbox also drives.
// The renderer asks for the API token synchronously at startup (preload).
// Only answer our own window, and only for pages served by our backend.
// The page found nothing to close (one tab left, or no workspace yet): close
// the window that asked, as Window → Close always did.
ipcMain.on('window:close', (event) => {
  BrowserWindow.fromWebContents(event.sender)?.close();
});

ipcMain.on('api:token', (event) => {
  event.returnValue = isOurPage(event) ? API_TOKEN : null;
});

// A request from one of our own windows (main or tab window) showing our page.
function isOurPage(event) {
  const url = event.senderFrame?.url || '';
  const ours = (mainWindow && event.sender === mainWindow.webContents)
    || [...tabWindows.values()].some((w) => !w.isDestroyed() && event.sender === w.webContents);
  return !!ours && url.startsWith(`${SERVER_URL}/`);
}

ipcMain.handle('updater:get', () => ({ autoCheck: autoCheckEnabled(), supported: canAutoUpdate() }));
ipcMain.handle('updater:set', (_e, on) => {
  setAutoCheck(on);
  try { Menu.setApplicationMenu(buildMenu()); } catch { /* menu keeps its old checked state */ }
  if (on) checkForUpdates(false); // start checking immediately when re-enabled
  return { autoCheck: autoCheckEnabled(), supported: canAutoUpdate() };
});
ipcMain.handle('updater:check', () => { checkForUpdates(true); return true; });

let updaterWired = false;
let manualCheck = false;
function wireUpdater() {
  if (!autoUpdater || updaterWired) return;
  updaterWired = true;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('update-not-available', () => {
    if (!manualCheck) return;
    manualCheck = false;
    dialog.showMessageBox({ type: 'info', title: 'k8sight', message: "You're up to date", detail: `k8sight ${app.getVersion()} is the latest version.` });
  });
  autoUpdater.on('error', () => {
    if (!manualCheck) return;
    manualCheck = false;
    dialog.showMessageBox({
      type: 'warning', title: 'k8sight', message: "Couldn't check for updates",
      detail: 'Please try again later, or download the latest version from the Releases page.',
      buttons: ['Open Releases', 'OK'], defaultId: 1, cancelId: 1,
    }).then(({ response }) => { if (response === 0) shell.openExternal(RELEASES_URL); });
  });
  autoUpdater.on('update-downloaded', async (info) => {
    manualCheck = false;
    const { response } = await dialog.showMessageBox({
      type: 'info', buttons: ['Restart now', 'Later'], defaultId: 0, cancelId: 1,
      title: 'k8sight', message: `k8sight ${info.version} is ready to install`,
      detail: 'Restart the app to finish updating.',
    });
    if (response === 0) { app.isQuitting = true; autoUpdater.quitAndInstall(); }
  });
}

function checkForUpdates(manual) {
  if (!canAutoUpdate()) {
    // Unsupported (a dev / unsigned --dir run with no update metadata): a manual
    // check offers the Releases page instead of erroring; auto checks stay silent.
    if (manual) {
      dialog.showMessageBox({
        type: 'info', title: 'k8sight', message: 'Updates are delivered to release builds',
        detail: "This build doesn't self-update. You can download the latest version from the Releases page.",
        buttons: ['Open Releases', 'Cancel'], defaultId: 0, cancelId: 1,
      }).then(({ response }) => { if (response === 0) shell.openExternal(RELEASES_URL); });
    }
    return;
  }
  wireUpdater();
  manualCheck = !!manual;
  autoUpdater.checkForUpdates().catch(() => {
    if (!manual) return;
    manualCheck = false;
    dialog.showMessageBox({
      type: 'warning', title: 'k8sight', message: "Couldn't check for updates",
      detail: 'Please try again later, or download the latest version from the Releases page.',
      buttons: ['Open Releases', 'OK'], defaultId: 1, cancelId: 1,
    }).then(({ response }) => { if (response === 0) shell.openExternal(RELEASES_URL); });
  });
}

function updateMenuItems() {
  return [
    { label: 'Check for Updates…', click: () => checkForUpdates(true) },
    {
      label: 'Automatically check for updates',
      type: 'checkbox',
      checked: autoCheckEnabled(),
      enabled: canAutoUpdate(),
      click: (item) => setAutoCheck(item.checked),
    },
  ];
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac
      ? [{
          label: app.name,
          submenu: [
            { role: 'about' },
            { type: 'separator' },
            ...updateMenuItems(),
            { type: 'separator' },
            { role: 'hide' },
            { role: 'hideOthers' },
            { role: 'unhide' },
            { type: 'separator' },
            { role: 'quit' },
          ],
        }]
      : []),
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { label: 'Cascade Windows', click: () => cascadeWindows() },
        { type: 'separator' },
        // Instead of role 'close': let the page close a split-screen tab or
        // group first (see preload onCloseRequest); it sends 'window:close'
        // back when there's nothing left to close but the window.
        {
          label: 'Close',
          accelerator: 'CmdOrCtrl+W',
          click: (_item, win) => {
            const target = win || BrowserWindow.getFocusedWindow();
            if (!target) return;
            // Windows without our preload (none today) can't answer: close directly.
            if (!target.webContents.getLastWebPreferences?.()?.preload) { target.close(); return; }
            target.webContents.send('app:close-request');
          },
        },
      ],
    },
    {
      label: 'Help',
      role: 'help',
      submenu: [
        ...(isMac ? [] : updateMenuItems()),
        ...(isMac ? [] : [{ type: 'separator' }]),
        { label: 'k8sight on GitHub', click: () => shell.openExternal('https://github.com/praveenraghav01/k8sight') },
        { label: 'Releases', click: () => shell.openExternal(RELEASES_URL) },
      ],
    },
  ];
  return Menu.buildFromTemplate(template);
}
