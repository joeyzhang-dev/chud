// Runs every enabled source (built-in ones in this folder, community ones
// from plugins) and merges their threads into the one list the island shows.
//
// Also owns what's common to all sources: de-duplicating threads two tools
// both report (`ownedBy`), project icons, localhost port chips, and spotting
// turn transitions (finished / needs you) for the sound and the peek.

const os = require('os');
const { execFile } = require('child_process');
const { normalizeThread } = require('./base');

// Built-ins, in the order Settings lists them. A missing file is skipped, so a
// source can be removed without touching this list.
const BUILTIN = ['t3', 'claude-code', 'codex', 'copilot', 'gemini'];
const RANK = { 'needs-input': 0, working: 1, failed: 2, done: 3, idle: 4 };
const PORT_POLL_MS = 5000;
const TICK_MS = 15000; // re-emit so relative times ("3m") stay fresh

class SourceManager {
  constructor({ userDataDir, projectIcons, settings, openExternal, onState, onEvents, log }) {
    this.userDataDir = userDataDir;
    this.projectIcons = projectIcons;
    this.settings = settings || {};
    this.openExternal = openExternal || (() => {});
    this.onState = onState || (() => {});
    this.onEvents = onEvents || (() => {});
    this.log = log || (() => {});
    this.sources = new Map(); // id -> { source, running, plugin? }
    this.prevStatus = new Map(); // thread key -> status
    this.ports = new Map(); // cwd root -> [{ port, cmd }]
    this.iconCache = new Map(); // iconKey -> icon
    this.timers = [];
    this.updateTimer = null;
  }

  loadBuiltins() {
    for (const id of BUILTIN) {
      let factory;
      try { factory = require(`./${id}`); } catch (e) {
        if (e.code !== 'MODULE_NOT_FOUND') this.log(`source ${id} failed to load:`, e.message);
        continue;
      }
      this.add(factory());
    }
  }

  add(source, meta = {}) {
    if (!source || !source.id || this.sources.has(source.id)) return;
    this.sources.set(source.id, { source, running: false, ...meta });
  }

  enabled(id) {
    return this.settings.sources?.[id] !== false;
  }

  start() {
    this.applySettings(this.settings);
    this.timers.push(setInterval(() => this.pollPorts(), PORT_POLL_MS));
    this.timers.push(setInterval(() => this.emit(), TICK_MS));
    this.pollPorts();
  }

  // Start / stop sources as they're switched on and off in Settings.
  applySettings(settings) {
    this.settings = settings || {};
    for (const [id, entry] of this.sources) {
      const want = this.enabled(id);
      if (want && !entry.running) {
        entry.running = true;
        try {
          entry.source.start({
            update: () => this.update(),
            log: (...a) => this.log(`[${id}]`, ...a),
            userDataDir: this.userDataDir,
            settings: this.settings,
            projectIcons: this.projectIcons,
            openExternal: this.openExternal,
            isEnabled: (other) => this.enabled(other),
          });
        } catch (e) { this.log(`source ${id} failed to start:`, e.message); }
      } else if (!want && entry.running) {
        entry.running = false;
        try { entry.source.stop(); } catch { /* best effort */ }
        for (const key of this.prevStatus.keys()) if (key.startsWith(`${id}:`)) this.prevStatus.delete(key);
      }
    }
    this.update();
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    for (const entry of this.sources.values()) {
      if (entry.running) try { entry.source.stop(); } catch { /* best effort */ }
      entry.running = false;
    }
  }

  // Sources call this freely; coalesce bursts into one render.
  update() {
    if (this.updateTimer) return;
    this.updateTimer = setTimeout(() => { this.updateTimer = null; this.emit(); }, 40);
  }

  statusOf(entry) {
    try { return entry.source.status() || { state: 'offline' }; } catch { return { state: 'offline', detail: 'source error' }; }
  }

  isLive(id) {
    const entry = this.sources.get(id);
    if (!entry?.running) return false;
    if (typeof entry.source.isLive === 'function') return entry.source.isLive();
    return this.statusOf(entry).state === 'live';
  }

  collect() {
    const out = [];
    for (const [id, entry] of this.sources) {
      if (!entry.running) continue;
      let list = [];
      try { list = entry.source.threads() || []; } catch (e) { this.log(`source ${id} threads() failed:`, e.message); }
      for (const raw of list) {
        const t = normalizeThread(id, raw);
        if (!t) continue;
        if (!t.key.startsWith(`${id}:`)) t.key = `${id}:${t.key}`;
        // Another live source already shows this thread (e.g. T3 runs this Claude session).
        if (t.ownedBy && t.ownedBy !== id && this.isLive(t.ownedBy)) continue;
        out.push(t);
      }
    }
    out.sort((a, b) => (RANK[a.status] - RANK[b.status]) || (b.lastActivity - a.lastActivity)
      || a.key.localeCompare(b.key));
    return out;
  }

  // ---------- icons ----------

  iconKey(t) {
    return t.projectId ? `${t.source}:p:${t.projectId}` : t.cwd ? `cwd:${t.cwd}` : `name:${t.project || t.title}`;
  }

  iconFor(t) {
    const key = this.iconKey(t);
    if (this.iconCache.has(key)) return [key, this.iconCache.get(key)];
    let icon = null;
    const entry = this.sources.get(t.source);
    try { icon = entry?.source.icon?.(t) || null; } catch { icon = null; }
    if (!icon && this.projectIcons) {
      if (t.cwd) {
        const src = this.projectIcons.imageFor({ workspaceRoot: t.cwd });
        if (src) icon = { kind: 'image', src };
      }
      if (!icon) icon = this.projectIcons.iconFor({ id: key, title: t.project || t.title, workspaceRoot: t.cwd }, []);
    }
    this.iconCache.set(key, icon);
    // Icons can change (a favicon appears); let them refresh now and then.
    setTimeout(() => this.iconCache.delete(key), 10 * 60 * 1000).unref?.();
    return [key, icon];
  }

  // ---------- state ----------

  getState() {
    const sessions = this.collect();
    const icons = {};
    for (const t of sessions) {
      const [key, icon] = this.iconFor(t);
      t.iconKey = key;
      if (!(key in icons)) icons[key] = icon;
      t.ports = this.portsFor(t.cwd);
    }

    // Turn transitions: a running turn ended, or a thread started needing you.
    // A thread seen for the first time is only recorded, so connecting (or a
    // source starting) doesn't fire for everything that already happened.
    const events = [];
    for (const t of sessions) {
      const prev = this.prevStatus.get(t.key);
      if (prev && prev !== t.status && (prev === 'working' || t.status === 'needs-input')) {
        const kind = t.status === 'needs-input' || t.status === 'failed' ? t.status : 'finished';
        events.push({ kind, card: t });
      }
      this.prevStatus.set(t.key, t.status);
    }
    if (events.length) this.onEvents(events);

    const sources = [];
    for (const [id, entry] of this.sources) {
      const st = entry.running ? this.statusOf(entry) : { state: 'off' };
      sources.push({ id, name: entry.source.name || id, enabled: this.enabled(id), plugin: !!entry.plugin, ...st });
    }
    return { sessions, icons, connection: this.connection(sources), sources, updatedAt: Date.now() };
  }

  // One line for the banner: fine if anything is live; otherwise say why not.
  connection(sources) {
    const on = sources.filter((s) => s.enabled && s.state !== 'off');
    if (on.some((s) => s.state === 'live')) return { state: 'live' };
    const connecting = on.find((s) => s.state === 'connecting');
    if (connecting) return { state: 'connecting', detail: `${connecting.name}${connecting.detail ? ` · ${connecting.detail}` : ''}` };
    const offline = on.find((s) => s.state === 'offline');
    if (offline) return { state: 'offline', detail: `${offline.name}${offline.detail ? ` · ${offline.detail}` : ''}` };
    return { state: 'offline', detail: 'No supported agent tools found on this Mac' };
  }

  emit() {
    this.onState(this.getState());
  }

  open(key) {
    const t = this.collect().find((x) => x.key === key);
    if (!t) return false;
    const entry = this.sources.get(t.source);
    try { return !!entry?.source.open?.(t); } catch { return false; }
  }

  refresh() {
    this.iconCache.clear();
    for (const entry of this.sources.values()) {
      if (entry.running) try { entry.source.refresh?.(); } catch { /* best effort */ }
    }
    this.update();
  }

  // ---------- localhost ports, for every source ----------

  // Ports are credited to the deepest thread cwd containing the server's cwd
  // (see pollPorts), so a worktree's dev server isn't also shown on every
  // thread in the main checkout.
  portsFor(cwd) {
    return (cwd && this.ports.get(cwd)) || [];
  }

  pollPorts() {
    if (this.portsBusy) return;
    const cwds = new Set(this.collect().map((t) => t.cwd).filter((c) => c && c !== '/' && c !== os.homedir()));
    if (!cwds.size) { this.ports = new Map(); return; }
    const ignore = new Set();
    for (const entry of this.sources.values()) {
      if (entry.running) try { for (const p of entry.source.ownPorts?.() || []) ignore.add(p); } catch { /* none */ }
    }
    this.portsBusy = true;
    listeningProcesses().then((rows) => {
      const next = new Map();
      for (const r of rows) {
        if (!r.cwd || r.cwd === '/' || ignore.has(r.port)) continue;
        // 49152+ is macOS's ephemeral range: agent helpers, language and MCP
        // servers, not dev servers anyone wants a chip for.
        if (r.port >= 49152) continue;
        // Credit the port to the deepest thread cwd that contains the server's cwd.
        let owner = null;
        for (const c of cwds) {
          if ((r.cwd === c || r.cwd.startsWith(c + '/')) && (!owner || c.length > owner.length)) owner = c;
        }
        if (!owner) continue;
        const list = next.get(owner) || [];
        if (!list.some((p) => p.port === r.port)) list.push({ port: r.port, cmd: r.cmd });
        next.set(owner, list);
      }
      for (const list of next.values()) list.sort((a, b) => a.port - b.port);
      const changed = JSON.stringify([...next]) !== JSON.stringify([...this.ports]);
      this.ports = next;
      if (changed) this.update();
    }).finally(() => { this.portsBusy = false; });
  }
}

// Every process LISTENing on TCP, with its cwd. Dev servers detach from any
// terminal, so cwd is the only reliable link back to a checkout.
function listeningProcesses() {
  return new Promise((resolve) => {
    execFile('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { timeout: 5000 }, (err, stdout) => {
      if (err && !stdout) return resolve([]);
      const byPid = new Map();
      for (const line of String(stdout).split('\n').slice(1)) {
        const f = line.trim().split(/\s+/);
        if (f.length < 9) continue;
        const pid = f[1];
        const port = parseInt(String(f[8]).split(':').pop(), 10);
        if (!pid || !Number.isFinite(port)) continue;
        const entry = byPid.get(pid) || { pid, cmd: f[0], ports: new Set() };
        entry.ports.add(port);
        byPid.set(pid, entry);
      }
      const pids = [...byPid.keys()];
      if (!pids.length) return resolve([]);
      execFile('lsof', ['-a', '-d', 'cwd', '-p', pids.join(','), '-Fn'], { timeout: 5000 }, (_e, out2) => {
        const cwds = new Map();
        let cur = null;
        for (const line of String(out2 || '').split('\n')) {
          if (line.startsWith('p')) cur = line.slice(1);
          else if (line.startsWith('n') && cur) cwds.set(cur, line.slice(1));
        }
        const rows = [];
        for (const e of byPid.values()) {
          const cwd = cwds.get(e.pid) || null;
          for (const port of e.ports) rows.push({ pid: e.pid, port, cmd: e.cmd, cwd });
        }
        resolve(rows);
      });
    });
  });
}

module.exports = { SourceManager, BUILTIN };
