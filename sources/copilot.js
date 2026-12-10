// GitHub Copilot CLI sessions, read from Copilot's SQLite session store.
//
// Copilot keeps a session index in ~/.copilot/session-store.db ($COPILOT_HOME
// overrides the home), with
//   sessions(id, cwd, branch, summary, updated_at)
//   turns(session_id, turn_index, user_message, assistant_response, timestamp)
// and per-session details in ~/.copilot/session-state/<id>/workspace.yaml
// (`name:` = chat title, `client_name:` = which client ran it). This is the
// same query chud's pre-refactor collector used against a real store
// (git show ba39389:collector.js, pollCopilot); recent Copilot builds keep
// this store in native code, so the schema can't be re-checked from its JS.
// If the query fails the source reports 'offline' with the sqlite error.
//
// Copilot writes the store at turn BOUNDARIES, so a fresh turn row means a
// turn just finished: we report 'done' → 'idle', never 'working', and can't
// see pending approvals. We read it with the macOS sqlite3 CLI (-readonly).

const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { settleStatus } = require('./base');

const ID = 'copilot';
const COPILOT_DIR = path.join(process.env.COPILOT_HOME || os.homedir(), '.copilot');
const DB = path.join(COPILOT_DIR, 'session-store.db');
const STATE_DIR = path.join(COPILOT_DIR, 'session-state');

const POLL_MS = 5000;
const SETTLE_AFTER_MS = 6 * 3600 * 1000; // idle this long → behind "Show settled" (these tools have no settle of their own)

const SQL = `
  SELECT s.id, s.cwd, s.branch, s.summary, s.updated_at,
         (SELECT MAX(t.timestamp) FROM turns t WHERE t.session_id = s.id) AS last_turn_at,
         (SELECT MIN(t.timestamp) FROM turns t WHERE t.session_id = s.id) AS first_turn_at,
         (SELECT substr(t.user_message, 1, 300) FROM turns t WHERE t.session_id = s.id ORDER BY t.turn_index ASC LIMIT 1) AS first_user
  FROM sessions s
  WHERE s.updated_at > datetime('now', '-7 days')
  ORDER BY s.updated_at DESC LIMIT 60`;

function clean(s, max = 140) {
  if (!s) return null;
  const t = String(s).replace(/\s+/g, ' ').trim();
  if (!t || t.startsWith('<')) return null;
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

// SQLite datetime('now') strings are UTC without a zone.
function parseDbTime(v) {
  if (!v) return 0;
  if (typeof v === 'number') return v > 1e12 ? v : v * 1000;
  const s = String(v);
  return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z') || Date.parse(s) || 0;
}

function sqliteJson(db, sql) {
  return new Promise((resolve, reject) => {
    const run = (args, retried) => execFile('sqlite3', args, { timeout: 4000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        if (!retried && /readonly/i.test(String(stderr))) return run(args.slice(1), true); // old sqlite3 without -readonly
        return reject(new Error(String(stderr || err.message).trim().split('\n')[0]));
      }
      try { resolve(JSON.parse(stdout || '[]')); } catch (e) { reject(e); }
    });
    run(['-readonly', '-json', db, sql], false);
  });
}

module.exports = function createCopilotSource() {
  let ctx = null;
  let timer = null;
  let busy = false;
  let stopped = true;
  let conn = { state: 'connecting' };
  let snapshot = [];
  let snapshotJson = '[]';
  let rows = [];
  let dbSig = '';
  const meta = new Map(); // id -> { mtimeMs, title, client }

  const log = (...a) => { try { ctx?.log?.(...a); } catch { /* ignore */ } };

  function setConn(state, detail) {
    if (conn.state === state && conn.detail === detail) return false;
    conn = detail ? { state, detail } : { state };
    return true;
  }

  async function sessionMeta(id) {
    const fp = path.join(STATE_DIR, String(id).replace(/[^\w.-]/g, ''), 'workspace.yaml');
    try {
      const st = await fsp.stat(fp);
      const cached = meta.get(id);
      if (cached && cached.mtimeMs === st.mtimeMs) return cached;
      const y = await fsp.readFile(fp, 'utf8');
      const unq = (v) => (v ? v.trim().replace(/^(['"])(.*)\1$/, '$2') : null);
      const m = {
        mtimeMs: st.mtimeMs,
        title: unq((y.match(/^name:\s*(.+)$/m) || [])[1]),
        client: unq((y.match(/^client_name:\s*(.+)$/m) || [])[1]),
      };
      meta.set(id, m);
      return m;
    } catch {
      return {};
    }
  }

  async function poll() {
    let sig;
    try {
      const st = await fsp.stat(DB);
      let wal = 0;
      try { wal = (await fsp.stat(DB + '-wal')).mtimeMs; } catch { /* no WAL */ }
      sig = `${st.size}:${st.mtimeMs}:${wal}`;
    } catch {
      rows = [];
      meta.clear();
      return setConn('unavailable', 'no ~/.copilot/session-store.db');
    }
    if (sig === dbSig && conn.state === 'live') return false;
    try {
      const r = await sqliteJson(DB, SQL);
      rows = Array.isArray(r) ? r : [];
      dbSig = sig;
    } catch (e) {
      return setConn('offline', `session store: ${e.message}`);
    }
    for (const r of rows) r.meta = await sessionMeta(r.id);
    return setConn('live');
  }

  function build() {
    const now = Date.now();
    return rows.map((r) => {
      // updated_at is bumped when a client merely loads a session; the last
      // turn is the real activity.
      const lastActivity = parseDbTime(r.last_turn_at) || parseDbTime(r.updated_at);
      const status = settleStatus(lastActivity, now);
      const m = r.meta || {};
      const client = m.client || '';
      return {
        key: `${ID}:${r.id}`,
        source: ID,
        title: clean(m.title) || clean(r.summary) || clean(r.first_user) || 'Copilot session',
        status,
        note: '',
        provider: 'copilot',
        model: null,
        cwd: r.cwd || null,
        project: r.cwd ? path.basename(r.cwd) : null,
        branch: r.branch || null,
        lastActivity,
        startedAt: 0,
        settled: now - lastActivity > SETTLE_AFTER_MS,
        // Sessions T3 Code runs through Copilot's ACP server identify as a t3 client.
        ownedBy: /\bt3\b|t3[-_ ]?code/i.test(client) ? 't3' : null,
      };
    }).sort((a, b) => b.lastActivity - a.lastActivity || a.key.localeCompare(b.key));
  }

  async function tick() {
    if (busy || stopped) return;
    busy = true;
    let changed = false;
    try {
      changed = (await poll()) || false;
      const next = conn.state === 'live' ? build() : [];
      const json = JSON.stringify(next);
      if (json !== snapshotJson) { snapshot = next; snapshotJson = json; changed = true; }
    } catch (e) {
      log('poll failed', e && e.message);
      changed = setConn('offline', String(e && e.message || e)) || changed;
    } finally {
      busy = false;
    }
    if (changed && !stopped) { try { ctx?.update?.(); } catch { /* ignore */ } }
  }

  return {
    id: ID,
    name: 'GitHub Copilot CLI',
    start(c) {
      ctx = c || {};
      stopped = false;
      tick();
      timer = setInterval(tick, POLL_MS);
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      timer = null;
    },
    threads() { return snapshot; },
    status() { return conn; },
    open() { return false; }, // Copilot has no session deep links
    refresh() {
      dbSig = '';
      meta.clear();
      return tick();
    },
  };
};
