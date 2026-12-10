// Real notch geometry per display, from NSScreen.auxiliaryTopLeftArea /
// auxiliaryTopRightArea (macOS 12+). The notch is the gap between the two
// areas. Read through JXA so chud needs no native module.

const { execFile } = require('child_process');

const JXA = `
ObjC.import("AppKit");
const out = [];
const screens = $.NSScreen.screens;
for (let i = 0; i < screens.count; i++) {
  const s = screens.objectAtIndex(i);
  const f = s.frame;
  let notch = null;
  if (s.respondsToSelector("auxiliaryTopLeftArea")) {
    const l = s.auxiliaryTopLeftArea, r = s.auxiliaryTopRightArea;
    const left = l.origin.x + l.size.width, right = r.origin.x;
    if (l.size.width > 0 && right > left) {
      notch = { x: left - f.origin.x, width: right - left, height: l.size.height };
    }
  }
  out.push({ x: f.origin.x, width: f.size.width, height: f.size.height, notch });
}
JSON.stringify(out);
`;

function measureNotches() {
  return new Promise((resolve) => {
    execFile('osascript', ['-l', 'JavaScript', '-e', JXA], { timeout: 4000 }, (err, out) => {
      if (err) return resolve([]);
      try { resolve(JSON.parse(String(out).trim())); } catch { resolve([]); }
    });
  });
}

// Match an Electron display to an NSScreen by its global x and size (NSScreen
// y is flipped, so it isn't comparable directly).
function notchFor(display, screens) {
  const b = display.bounds;
  const s = screens.find((x) => Math.abs(x.x - b.x) < 1 && Math.abs(x.width - b.width) < 1
    && Math.abs(x.height - b.height) < 1);
  return s?.notch || null;
}

module.exports = { measureNotches, notchFor };
