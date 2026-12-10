// Alert sounds: the built-ins in sounds/ (made by scripts/make-sounds.js) plus
// whatever the user drops into <userData>/sounds. A sound is named by id:
// "glass" for a built-in, "user:<file name>" for one of theirs.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const AUDIO = /\.(wav|mp3|m4a|aac|aif|aiff|caf|flac|ogg)$/i;
const MAX_BYTES = 8 * 1024 * 1024;

// In a packaged build sounds/ is unpacked from the asar so afplay can read it.
const BUILTIN_DIR = path.join(__dirname, 'sounds').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);

// Order and grouping for Settings. `for` is only a hint for which event a
// sound suits; any sound can go on any event.
const BUILTIN = [
  { id: 'glass', name: 'Glass', for: 'done' },
  { id: 'bloom', name: 'Bloom', for: 'done' },
  { id: 'pop', name: 'Pop', for: 'done' },
  { id: 'drip', name: 'Drip', for: 'done' },
  { id: 'shimmer', name: 'Shimmer', for: 'done' },
  { id: 'tick', name: 'Tick', for: 'done' },
  { id: 'nudge', name: 'Nudge', for: 'attention' },
  { id: 'knock', name: 'Knock', for: 'attention' },
  { id: 'ping', name: 'Ping', for: 'attention' },
];
const DEFAULTS = { done: 'glass', attention: 'nudge' };

class SoundBank {
  constructor(userDir) {
    this.userDir = userDir;
    this.child = null;
  }

  ensureDir() {
    try { fs.mkdirSync(this.userDir, { recursive: true }); } catch { /* best effort */ }
    return this.userDir;
  }

  list() {
    let user = [];
    try {
      user = fs.readdirSync(this.userDir).filter((n) => AUDIO.test(n) && !n.startsWith('.')).sort((a, b) => a.localeCompare(b))
        .map((n) => ({ id: `user:${n}`, name: n.replace(AUDIO, ''), user: true }));
    } catch { /* no folder yet */ }
    return { builtin: BUILTIN, user };
  }

  // id -> absolute path, or null if it isn't a sound we know (or it's gone).
  resolve(id) {
    if (typeof id !== 'string' || !id) return null;
    let file;
    if (id.startsWith('user:')) {
      const n = id.slice(5);
      if (!n || n.includes('/') || n.includes('\\') || n.startsWith('.') || !AUDIO.test(n)) return null;
      file = path.join(this.userDir, n);
    } else {
      if (!BUILTIN.some((b) => b.id === id)) return null;
      file = path.join(BUILTIN_DIR, `${id}.wav`);
    }
    return fs.existsSync(file) ? file : null;
  }

  // The sound for an event, falling back to the default if theirs was deleted.
  // `null` in settings means that event is silent.
  forEvent(settings, kind) {
    const chosen = settings.sounds?.[kind];
    if (chosen === null) return null;
    return this.resolve(chosen) || this.resolve(DEFAULTS[kind]);
  }

  // Raw bytes, so the renderer can decode, draw the waveform and preview it.
  bytes(id) {
    const file = this.resolve(id);
    if (!file) return null;
    try {
      if (fs.statSync(file).size > MAX_BYTES) return null;
      return fs.readFileSync(file);
    } catch { return null; }
  }

  play(file, volume) {
    if (!file) return;
    const v = Math.min(1, Math.max(0, Number(volume) || 0));
    if (!v) return;
    if (this.child) { try { this.child.kill(); } catch { /* gone */ } }
    this.child = execFile('afplay', ['-v', String(v), file], () => { this.child = null; });
  }

  // Copy dropped files in. Returns how many landed.
  import(paths) {
    this.ensureDir();
    let n = 0;
    for (const p of Array.isArray(paths) ? paths : []) {
      try {
        if (typeof p !== 'string' || !AUDIO.test(p)) continue;
        const st = fs.statSync(p);
        if (!st.isFile() || st.size > MAX_BYTES) continue;
        let base = path.basename(p).replace(/^\.+/, '');
        let dest = path.join(this.userDir, base);
        for (let i = 2; fs.existsSync(dest); i++) {
          dest = path.join(this.userDir, base.replace(AUDIO, (ext) => ` ${i}${ext}`));
        }
        fs.copyFileSync(p, dest);
        n++;
      } catch { /* skip that one */ }
    }
    return n;
  }
}

module.exports = { SoundBank, BUILTIN, DEFAULTS };
