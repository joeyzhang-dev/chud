const { app, BrowserWindow, ipcMain, globalShortcut, screen, shell, dialog, nativeImage, utilityProcess, net } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const { SourceManager } = require('./sources');
const plugins = require('./plugins');
const themes = require('./themes');
const { measureNotches, notchFor } = require('./notch');
const { ProjectIcons } = require('./projecticons');

// The window is a fixed transparent canvas docked to a screen edge: by default
// hanging from the top, centred on the notch. The island drawn inside it grows
// and shrinks; everything outside the island lets clicks through.
// The community gallery (themes now; plugins listed with their repos).
const GALLERY_URL = 'https://raw.githubusercontent.com/joeyzhang-dev/chud/main/community/index.json';
const CANVAS_W = 560;
const CANVAS_H = 540;
const NOTCH_SNAP_PX = 150; // drop within this of the notch and it snaps back in
const CORNER_PX = 70; // keep docks this far from screen corners

let win;
let sources; // SourceManager: every enabled agent tool, merged
let screens = []; // NSScreen notch measurements
let currentDisplayId = null;
let expanded = false; // renderer reports this; we don't hop displays while open
let dragTimer = null; // following the cursor while the island is dragged
let dragDock = null;
let lastPlacement = '';

const DEFAULT_SETTINGS = {
  hotkey: 'Control+Shift+Space',
  toggleHotkey: 'Control+Shift+H',
  followDisplay: true,
  density: 'compact', // compact | cozy | comfortable
  rowStyle: 'detailed', // detailed | list | grid
  orb: 'solving', // thinking-orbs state that means "working"
  orbColor: '#7dd3fc', // tint of the working orbs and the "working" label
  peek: true,
  doneSound: true,
  doneSoundDir: path.join(os.homedir(), 'Downloads', 'claude sfx'),
  doneSoundVolume: 1,
  // Where the island lives: null = in the notch (top centre without one), or
  // { edge: 'top'|'bottom'|'left'|'right', pos: 0..1 along that edge }.
  dock: null,
  // Which agent tools to watch (missing = on). Plugins appear here by id too.
  sources: {},
  theme: 'midnight',
};

// ---------- sound ----------

// Random sound from the configured folder when a thread finishes a turn or
// starts waiting on you.
let lastSoundAt = 0;
function playDoneSound() {
  if (!settings.doneSound || !settings.doneSoundDir) return;
  if (Date.now() - lastSoundAt < 2000) return; // several finishes at once = one sound
  const pick = pickRandomSound();
  if (!pick) return;
  lastSoundAt = Date.now();
  execFile('afplay', ['-v', String((settings.doneSoundVolume ?? 1) * pick.vol), pick.file], () => {});
}

function pickRandomSound() {
  try {
    const cfg = settings.soundConfig || {};
    const files = fs.readdirSync(settings.doneSoundDir)
      .filter((x) => /\.(mp3|wav|m4a|aiff|ogg)$/i.test(x))
      .filter((x) => cfg[x]?.enabled !== false);
    if (!files.length) return null;
    const n = files[Math.floor(Math.random() * files.length)];
    return { file: path.join(settings.doneSoundDir, n), vol: cfg[n]?.volume ?? 1 };
  } catch { return null; }
}

// Slider preview: replay at the new volume, killing the previous preview so
// dragging doesn't stack overlapping sounds.
let previewChild = null;
function previewSound(vol) {
  const pick = pickRandomSound();
  if (!pick) return;
  playPreview(pick.file, vol * pick.vol);
}

function playPreview(file, vol) {
  if (previewChild) { try { previewChild.kill(); } catch { /* gone */ } }
  previewChild = execFile('afplay', ['-v', String(Math.min(1, Math.max(0, vol))), file], () => { previewChild = null; });
}

// ---------- placement ----------

function targetDisplay() {
  if (settings.followDisplay) return screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  return screen.getPrimaryDisplay();
}

// Dock the canvas to `dock` on `display` and tell the renderer where the
// island's anchor is inside it. Top docks hang from the very top (over the
// menu bar, where the notch is); the others sit inside the work area so the
// Dock and menu bar stay clear.
function placeOn(display, dock = settings.dock) {
  if (!win || win.isDestroyed() || !display) return;
  const b = display.bounds;
  const wa = display.workArea;
  const notch = notchFor(display, screens);
  const edge = dock?.edge || 'top';
  const inNotch = edge === 'top' && (!dock || dock.notch || typeof dock.pos !== 'number');
  let ax;
  let ay;
  if (edge === 'top') {
    ay = b.y;
    if (inNotch) ax = notch ? b.x + notch.x + notch.width / 2 : b.x + b.width / 2;
    else ax = b.x + dock.pos * b.width;
  } else if (edge === 'bottom') {
    ax = wa.x + dock.pos * wa.width;
    ay = wa.y + wa.height;
  } else {
    ax = edge === 'left' ? wa.x : wa.x + wa.width;
    ay = wa.y + dock.pos * wa.height;
  }
  let x = edge === 'left' ? ax : edge === 'right' ? ax - CANVAS_W : ax - CANVAS_W / 2;
  let y = edge === 'top' ? ay : edge === 'bottom' ? ay - CANVAS_H : ay - CANVAS_H / 2;
  x = Math.round(Math.min(Math.max(x, b.x), b.x + b.width - CANVAS_W));
  y = Math.round(Math.min(Math.max(y, b.y), b.y + b.height - CANVAS_H));
  const key = `${display.id}:${edge}`;
  const jump = key !== lastPlacement; // new edge or screen: no slide from the old spot
  lastPlacement = key;
  win.setBounds({ x, y, width: CANVAS_W, height: CANVAS_H });
  currentDisplayId = display.id;
  const useNotch = inNotch && notch;
  win.webContents.send('geometry', {
    edge,
    jump,
    anchorX: ax - x,
    anchorY: ay - y,
    canvasW: CANVAS_W,
    canvasH: CANVAS_H,
    notch: useNotch ? { width: notch.width, height: notch.height } : null,
    barHeight: useNotch ? notch.height : 32,
  });
}

function followDisplayTick() {
  if (!settings.followDisplay || expanded || dragTimer || !win || win.isDestroyed()) return;
  const d = targetDisplay();
  if (d && d.id !== currentDisplayId) placeOn(d);
}

async function remeasure() {
  screens = await measureNotches();
  placeOn(targetDisplay());
}

// ---------- drag to dock ----------

// The edge nearest the cursor, and how far along it. Near the notch (or the
// top centre of a screen without one) the dock snaps back into the notch.
function dockAtCursor() {
  const pt = screen.getCursorScreenPoint();
  const d = screen.getDisplayNearestPoint(pt);
  const b = d.bounds;
  const dist = { top: pt.y - b.y, bottom: b.y + b.height - pt.y, left: pt.x - b.x, right: b.x + b.width - pt.x };
  const edge = Object.keys(dist).reduce((a, k) => (dist[k] < dist[a] ? k : a), 'top');
  if (edge === 'top') {
    const notch = notchFor(d, screens);
    const cx = notch ? b.x + notch.x + notch.width / 2 : b.x + b.width / 2;
    if (Math.abs(pt.x - cx) < NOTCH_SNAP_PX) return { display: d, dock: { edge: 'top', notch: true } };
  }
  const area = edge === 'top' ? b : d.workArea;
  const horizontal = edge === 'top' || edge === 'bottom';
  const len = horizontal ? area.width : area.height;
  const raw = horizontal ? (pt.x - area.x) / len : (pt.y - area.y) / len;
  const m = CORNER_PX / len;
  const pos = Math.round(Math.min(Math.max(raw, m), 1 - m) * 1000) / 1000;
  return { display: d, dock: { edge, pos } };
}

function dragStart() {
  if (dragTimer) return;
  let last = '';
  dragTimer = setInterval(() => {
    const { display, dock } = dockAtCursor();
    const k = `${display.id}:${JSON.stringify(dock)}`;
    if (k === last) return;
    last = k;
    dragDock = { display, dock };
    placeOn(display, dock);
  }, 8);
}

function dragEnd() {
  if (!dragTimer) return;
  clearInterval(dragTimer);
  dragTimer = null;
  if (!dragDock) return;
  const { dock } = dragDock;
  dragDock = null;
  updateSettings({ dock: dock.notch ? null : dock });
}

// ---------- focus + hotkeys ----------

let prevAppBundle = null;

function frontmostBundle() {
  return new Promise((resolve) => {
    execFile('osascript', ['-e',
      'tell application "System Events" to get bundle identifier of first application process whose frontmost is true',
    ], { timeout: 2000 }, (err, out) => resolve(err ? null : out.trim()));
  });
}

// Focus hotkey: open the island and take the keyboard for ↑↓ / Enter / Esc.
async function onHotkey() {
  if (!win || win.isDestroyed()) return;
  if (win.isFocused()) { returnFocus(); return; }
  prevAppBundle = await frontmostBundle();
  if (!win.isVisible()) win.showInactive();
  app.focus({ steal: true });
  win.focus();
  win.webContents.send('hotkey-focus');
}

function returnFocus() {
  if (prevAppBundle && prevAppBundle !== 'com.github.Electron') {
    execFile('open', ['-b', prevAppBundle], () => {});
  }
  prevAppBundle = null;
  if (win && !win.isDestroyed()) win.webContents.send('nav-clear');
}

function onToggleHotkey() {
  if (!win || win.isDestroyed()) return;
  if (win.isVisible()) win.hide();
  else win.showInactive();
}

function tryRegister(accelerator, fn) {
  if (!accelerator) return true;
  try {
    return globalShortcut.register(accelerator, fn);
  } catch {
    return false;
  }
}

function registerHotkeys() {
  globalShortcut.unregisterAll();
  return {
    okFocus: tryRegister(settings.hotkey, onHotkey),
    okToggle: tryRegister(settings.toggleHotkey, onToggleHotkey),
  };
}

// ---------- settings ----------

let settings = { ...DEFAULT_SETTINGS };
let settingsFile;

function loadSettings() {
  try { settings = { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(settingsFile, 'utf8')) }; } catch { /* first run */ }
}

function saveSettings() {
  try { fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2)); } catch { /* ignore */ }
}

function applySettings() {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('settings', settings);
}

function updateSettings(patch) {
  const prev = { hotkey: settings.hotkey, toggleHotkey: settings.toggleHotkey };
  settings = { ...settings, ...patch };
  delete settings.hotkeyError;
  if ('hotkey' in patch || 'toggleHotkey' in patch) {
    const r = registerHotkeys();
    if (!r.okFocus) {
      settings.hotkey = prev.hotkey;
      settings.hotkeyError = `Could not register "${patch.hotkey}"`;
    }
    if (!r.okToggle) {
      settings.toggleHotkey = prev.toggleHotkey;
      settings.hotkeyError = `Could not register "${patch.toggleHotkey}"`;
    }
    if (!r.okFocus || !r.okToggle) registerHotkeys();
  }
  if ('followDisplay' in patch || 'dock' in patch) placeOn(targetDisplay());
  if ('sources' in patch && sources) sources.applySettings(settings);
  saveSettings();
  applySettings();
}

// ---------- window ----------

function createWindow() {
  win = new BrowserWindow({
    width: CANVAS_W,
    height: CANVAS_H,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    acceptFirstMouse: true, // the first click on the island acts, it doesn't just focus
    type: 'panel', // NSPanel: floats over full-screen apps
    roundedCorners: false,
    enableLargerThanScreen: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  // Above the menu bar, which is where the notch lives.
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setIgnoreMouseEvents(true, { forward: true });

  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !input.meta || input.alt || input.control) return;
    const k = String(input.key).toLowerCase();
    if (k === 's') { event.preventDefault(); win.webContents.send('kb', 'settings'); }
    else if (k === 'r') { event.preventDefault(); win.webContents.send('kb', 'refresh'); }
  });
  win.on('blur', () => win.webContents.send('blur'));
  // CHUD_DEBUG=1 npm start: mirror the island's console into the terminal.
  if (process.env.CHUD_DEBUG) {
    win.webContents.on('console-message', (e) => console.log(`[renderer:${e.level}] ${e.message}`));
  }
  // Links in settings (docs, repos) open in the browser, never in chud.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('did-finish-load', async () => {
    applySettings();
    await remeasure();
    win.showInactive();
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(() => {
  if (app.dock) app.dock.hide(); // lives in the notch, not the Dock
  settingsFile = path.join(app.getPath('userData'), 'hud-settings.json');
  loadSettings();
  createWindow();
  setInterval(followDisplayTick, 250);
  screen.on('display-added', remeasure);
  screen.on('display-removed', remeasure);
  screen.on('display-metrics-changed', remeasure);

  // Raster icons go through nativeImage: big PNGs shrink to 64px and .icns decodes.
  const icons = new ProjectIcons({
    rasterize: (file) => {
      const img = nativeImage.createFromPath(file);
      if (img.isEmpty()) return null;
      const { width } = img.getSize();
      return (width > 64 ? img.resize({ width: 64, quality: 'best' }) : img).toDataURL();
    },
  });
  const userData = app.getPath('userData');
  const openExternal = (url) => shell.openExternal(url);
  sources = new SourceManager({
    userDataDir: userData,
    projectIcons: icons,
    settings,
    openExternal,
    log: (...a) => console.log(...a),
    onState: (state) => { if (win && !win.isDestroyed()) win.webContents.send('state', state); },
    onEvents: (events) => {
      playDoneSound();
      if (settings.peek && win && !win.isDestroyed()) win.webContents.send('peek', events);
    },
  });
  sources.loadBuiltins();
  // Community plugins: each runs in its own utilityProcess (plugins/host.js).
  const pluginsDir = path.join(userData, 'plugins');
  for (const p of plugins.discover(pluginsDir)) {
    sources.add(plugins.pluginSource(p, { utilityProcess, dataRoot: path.join(userData, 'plugin-data'), log: console.log, openExternal }), { plugin: true });
  }
  sources.start();
  app.on('before-quit', () => sources.stop());

  ipcMain.handle('get-state', () => sources.getState());
  // Click a thread: open it in the tool it came from (T3 Code, …).
  ipcMain.handle('focus-session', (_e, key) => (sources.open(String(key)) ? 'opened' : 'no handler'));
  ipcMain.handle('refresh', () => sources.refresh());

  // Themes: built-ins plus <userData>/themes, which the user (or the gallery) fills.
  const themesDir = path.join(userData, 'themes');
  try { fs.mkdirSync(themesDir, { recursive: true }); } catch { /* best effort */ }
  ipcMain.handle('list-themes', () => themes.listThemes(themesDir));
  try {
    fs.watch(themesDir, () => { if (win && !win.isDestroyed()) win.webContents.send('themes-changed'); });
  } catch { /* no watching; reopen settings to see new themes */ }
  ipcMain.on('open-folder', (_e, which) => {
    const dir = which === 'plugins' ? pluginsDir : which === 'themes' ? themesDir : null;
    if (dir) { fs.mkdirSync(dir, { recursive: true }); shell.openPath(dir); }
  });
  // Community gallery: an index in the repo, themes fetched on install.
  ipcMain.handle('gallery', async () => {
    const res = await net.fetch(GALLERY_URL, { cache: 'no-cache' });
    if (!res.ok) throw new Error(`gallery unavailable (HTTP ${res.status})`);
    const index = await res.json();
    const installed = new Set(themes.listThemes(themesDir).map((t) => t.id));
    return {
      themes: (index.themes || []).map((t) => ({ ...t, installed: installed.has(t.id) })),
      plugins: index.plugins || [],
    };
  });
  ipcMain.handle('install-theme', async (_e, url) => {
    if (!/^https:\/\/raw\.githubusercontent\.com\//.test(String(url))) throw new Error('themes install from the community gallery only');
    const res = await net.fetch(url);
    if (!res.ok) throw new Error(`download failed (HTTP ${res.status})`);
    return themes.installTheme(themesDir, await res.text());
  });

  // The renderer knows where the island is; outside it, clicks pass through.
  ipcMain.on('interactive', (_e, on) => {
    if (win && !win.isDestroyed()) win.setIgnoreMouseEvents(!on, { forward: true });
  });
  ipcMain.on('expanded', (_e, on) => { expanded = !!on; });
  ipcMain.on('drag-start', () => dragStart());
  ipcMain.on('drag-end', () => dragEnd());
  ipcMain.on('preview-sound', (_e, v) => {
    const vol = Math.min(1, Math.max(0, Number(v) || 0));
    previewSound(vol);
  });
  ipcMain.handle('list-sounds', () => {
    let files = [];
    try {
      files = fs.readdirSync(settings.doneSoundDir).filter((x) => /\.(mp3|wav|m4a|aiff|ogg)$/i.test(x)).sort();
    } catch { /* folder missing */ }
    const cfg = settings.soundConfig || {};
    return files.map((n) => ({ name: n, enabled: cfg[n]?.enabled !== false, volume: cfg[n]?.volume ?? 1 }));
  });
  ipcMain.on('preview-file', (_e, name, vol) => {
    if (typeof name !== 'string' || name.includes('/') || name.includes('..')) return;
    playPreview(path.join(settings.doneSoundDir, name), Number(vol) || 0);
  });
  ipcMain.handle('pick-sound-dir', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Choose sound folder',
      defaultPath: settings.doneSoundDir || app.getPath('downloads'),
      properties: ['openDirectory'],
    });
    if (r.canceled || !r.filePaths[0]) return settings.doneSoundDir;
    updateSettings({ doneSoundDir: r.filePaths[0] });
    return r.filePaths[0];
  });
  ipcMain.handle('get-settings', () => settings);
  ipcMain.on('set-settings', (_e, patch) => updateSettings(patch));
  ipcMain.on('return-focus', () => returnFocus());
  ipcMain.on('suspend-hotkey', () => globalShortcut.unregisterAll());
  ipcMain.on('resume-hotkey', () => registerHotkeys());
  ipcMain.on('quit', () => app.quit());
  ipcMain.on('open-port', (_e, port) => {
    const n = Number(port);
    if (Number.isInteger(n) && n > 0 && n < 65536) shell.openExternal(`http://localhost:${n}`);
  });

  const r = registerHotkeys();
  if (!r.okFocus || !r.okToggle) {
    const bad = !r.okFocus ? settings.hotkey : settings.toggleHotkey;
    settings.hotkeyError = `Could not register "${bad}" (in use by another app?)`;
  }
});

app.on('will-quit', () => globalShortcut.unregisterAll());

app.on('window-all-closed', () => {
  app.quit();
});
