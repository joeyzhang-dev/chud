const { app, BrowserWindow, ipcMain, globalShortcut, screen, shell, dialog, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const { T3Source } = require('./t3source');
const { measureNotches, notchFor } = require('./notch');
const { ProjectIcons } = require('./projecticons');

// The window is a fixed transparent canvas docked to a screen edge: by default
// hanging from the top, centred on the notch. The island drawn inside it grows
// and shrinks; everything outside the island lets clicks through.
const CANVAS_W = 560;
const CANVAS_H = 540;
const NOTCH_SNAP_PX = 150; // drop within this of the notch and it snaps back in
const CORNER_PX = 70; // keep docks this far from screen corners

let win;
let source;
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
  peek: true,
  doneSound: true,
  doneSoundDir: path.join(os.homedir(), 'Downloads', 'claude sfx'),
  doneSoundVolume: 1,
  // Where the island lives: null = in the notch (top centre without one), or
  // { edge: 'top'|'bottom'|'left'|'right', pos: 0..1 along that edge }.
  dock: null,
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

