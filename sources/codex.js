// OpenAI Codex sessions (CLI, IDE extension and Codex desktop), read from
// their rollout files.
//
// Codex appends every session to
//   $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<local-start-time>-<threadId>.jsonl
// ($CODEX_HOME defaults to ~/.codex). Each line is { timestamp, type, payload }:
//   session_meta   first line: id, cwd, originator, cli_version, source,
//                  thread_source, git { branch, commit_hash, repository_url }
//   turn_context   per turn: model, cwd, approval_policy, effort
//   event_msg      payload.type task_started / task_complete / turn_aborted /
//                  user_message / agent_message / error / item_completed / …
//   response_item  model I/O: message, function_call, reasoning, …
// Thread names live in $CODEX_HOME/session_index.jsonl ({ id, thread_name }).
// Subagent and guardian (auto-review) threads have an object `source` with a
// `subagent` key; they're not shown as cards.
//
// T3 Code drives Codex through `codex app-server` with
// CODEX_INTERNAL_ORIGINATOR_OVERRIDE='T3 Code' (seen in T3 Code's server
// bundle, codexAppServerEnvironment), so those rollouts carry
// session_meta.originator === 'T3 Code' and are ownedBy 't3'.
//
// Approval requests are not written to rollouts, so a turn blocked on an
// approval reads as 'working'.

const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { settleStatus } = require('./base');

const ID = 'codex';
const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const SESSIONS_DIR = path.join(CODEX_HOME, 'sessions');
const INDEX_FILE = path.join(CODEX_HOME, 'session_index.jsonl');

const POLL_MS = 4000;
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const DAY_DIRS_BACK_MS = 30 * 24 * 3600 * 1000; // resumed sessions append to their original day's file
const SETTLE_AFTER_MS = 6 * 3600 * 1000; // idle this long → behind "Show settled" (these tools have no settle of their own)
const TAIL_BYTES = 256 * 1024;
const HEAD_BYTES = 512 * 1024; // session_meta embeds base instructions; it can be big
const MAX_INCREMENT = 4 * 1024 * 1024;
const RECENT_WRITE_MS = 10 * 60 * 1000; // a running turn writes token_count/item events often
const LIVE_SILENT_MS = 60 * 60 * 1000;
const FAILED_FOR_MS = 24 * 3600 * 1000;
const INDEX_TAIL_BYTES = 1024 * 1024;

const T3_ORIGINATOR = /^t3[ -]?code/i;

const ms = (iso) => (iso ? Date.parse(iso) || 0 : 0);

function clean(s, max = 140) {
  if (!s) return null;
  const t = String(s).replace(/\s+/g, ' ').trim();
  if (!t) return null;
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

// Codex wraps context it injects (AGENTS.md, environment, skills…) in tags or
// headings; a typed prompt doesn't start with those.
function isInjected(t) {
  return /^\s*(<|# AGENTS\.md|## Referenced chats|\[Image)/.test(t);
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join(' ');
}

function newState() {
  return {
    meta: null, model: null, cwd: null, firstPrompt: null, lastPrompt: null,
    inTurn: false, turnStart: 0, turnEnd: 0, lastTs: 0, error: null, aborted: false,
  };
}

function notePrompt(s, text) {
  const t = String(text || '').trim();
  if (!t || isInjected(t)) return;
  if (!s.firstPrompt) s.firstPrompt = t;
  s.lastPrompt = t;
}

function applyLine(s, l) {
  if (!l || typeof l !== 'object') return;
  const p = l.payload || {};
  const at = ms(l.timestamp);
  if (l.type === 'session_meta') {
    if (!s.meta) s.meta = p;
    if (p.cwd && !s.cwd) s.cwd = p.cwd;
    return;
  }
  if (at && l.type !== 'session_meta') s.lastTs = Math.max(s.lastTs, at);
  if (l.type === 'turn_context') {
    if (p.model) s.model = p.model;
    if (p.cwd) s.cwd = p.cwd;
    return;
  }
  if (l.type === 'response_item') {
    if (p.type === 'message' && p.role === 'user') notePrompt(s, contentText(p.content));
    return;
  }
  if (l.type !== 'event_msg') return;
  switch (p.type) {
    case 'task_started':
      s.inTurn = true;
      s.turnStart = (p.started_at ? p.started_at * 1000 : 0) || at || s.turnStart;
      s.error = null;
      s.aborted = false;
      break;
    case 'task_complete':
      s.inTurn = false;
      s.turnEnd = at || s.turnEnd;
      break;
    case 'turn_aborted':
      s.inTurn = false;
      s.turnEnd = at || s.turnEnd;
      s.aborted = true;
      break;
    case 'error':
      s.error = clean(p.message, 80) || 'error';
      break;
    case 'user_message':
      notePrompt(s, p.message);
      break;
    case 'item_completed':
      if (p.item?.type === 'UserMessage') notePrompt(s, contentText(p.item.content));
      break;
    default:
      break;
  }
}

function parseLines(s, text) {
  for (const line of text.split('\n')) {
    if (!line || line.charCodeAt(0) !== 123) continue;
    let l;
    try { l = JSON.parse(line); } catch { continue; }
    applyLine(s, l);
  }
}

async function readRange(fp, start, end) {
  const len = Math.max(0, end - start);
  if (!len) return Buffer.alloc(0);
  const fh = await fsp.open(fp, 'r');
  try {
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fh.read(buf, 0, len, start);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

function isSubagent(meta) {
  if (!meta) return false;
  const src = meta.source;
  if (src && typeof src === 'object' && src.subagent) return true;
  return meta.thread_source === 'subagent' || meta.thread_source === 'guardian_review';
}

function parentOf(meta) {
  return meta?.source?.subagent?.thread_spawn?.parent_thread_id || null;
}

// Interactive `codex` processes: ids from `codex resume <id>`, the rest by cwd.
// (The desktop app's shared `codex app-server` can't be tied to one thread.)
function codexProcesses(cwdCache) {
  return new Promise((resolve) => {
    execFile('ps', ['-axo', 'pid=,args='], { timeout: 4000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      const ids = new Set();
      const noId = [];
      if (err && !stdout) return resolve({ ids, cwds: new Set() });
      for (const line of String(stdout).split('\n')) {
        const m = line.match(/^\s*(\d+)\s+(.*)$/);
        if (!m) continue;
        const args = m[2];
        if (!/(?:^|\/)codex(?:\s|$)/.test(args) || /app-server|\bmcp\b|\bgrep\b/.test(args)) continue;
        const id = (args.match(/\bresume\s+([0-9a-f-]{36})/) || [])[1];
        if (id) ids.add(id);
        else noId.push(m[1]);
      }
      const unknown = noId.filter((pid) => !cwdCache.has(pid));
      const finish = () => {
        const cwds = new Set();
        for (const pid of noId) if (cwdCache.get(pid)) cwds.add(cwdCache.get(pid));
        for (const pid of [...cwdCache.keys()]) if (!noId.includes(pid)) cwdCache.delete(pid);
        resolve({ ids, cwds });
      };
      if (!unknown.length) return finish();
      execFile('lsof', ['-a', '-d', 'cwd', '-p', unknown.join(','), '-Fn'], { timeout: 4000 }, (_e, out) => {
        let cur = null;
        for (const l of String(out || '').split('\n')) {
          if (l.startsWith('p')) cur = l.slice(1);
          else if (l.startsWith('n') && cur) cwdCache.set(cur, l.slice(1));
        }
        for (const pid of unknown) if (!cwdCache.has(pid)) cwdCache.set(pid, null);
        finish();
      });
    });
  });
}

module.exports = function createCodexSource() {
  let ctx = null;
  let timer = null;
  let busy = false;
  let stopped = true;
  let conn = { state: 'connecting' };
  let snapshot = [];
  let snapshotJson = '[]';
  const files = new Map(); // path -> { id, size, mtimeMs, offset, state, head }
  const names = new Map(); // thread id -> thread_name
  let indexStat = null;
  const pidCwds = new Map();
  let live = { ids: new Set(), cwds: new Set() };

  const log = (...a) => { try { ctx?.log?.(...a); } catch { /* ignore */ } };

  function setConn(state, detail) {
    if (conn.state === state && conn.detail === detail) return false;
    conn = detail ? { state, detail } : { state };
    return true;
  }

  async function readIndex() {
    let st;
    try { st = await fsp.stat(INDEX_FILE); } catch { names.clear(); indexStat = null; return; }
    if (indexStat && indexStat.size === st.size && indexStat.mtimeMs === st.mtimeMs) return;
    const start = Math.max(0, st.size - INDEX_TAIL_BYTES);
    const text = (await readRange(INDEX_FILE, start, st.size)).toString('utf8');
    names.clear();
    for (const line of text.split('\n')) {
      if (!line.startsWith('{')) continue;
      try {
        const r = JSON.parse(line);
        if (r.id && r.thread_name) names.set(r.id, r.thread_name); // later lines win
      } catch { /* partial line */ }
    }
    indexStat = { size: st.size, mtimeMs: st.mtimeMs };
  }

  async function readFile(fp, entry, st) {
    const fresh = !entry.state || st.size < entry.offset || st.size - entry.offset > MAX_INCREMENT;
    let start = entry.offset;
    let skipPartial = false;
    if (fresh) {
      entry.state = newState();
      if (!entry.head) {
        // session_meta + the first prompt: read once per file.
        const head = newState();
        const hb = (await readRange(fp, 0, Math.min(HEAD_BYTES, st.size))).toString('utf8');
        parseLines(head, hb.slice(0, hb.lastIndexOf('\n') + 1));
        entry.head = { meta: head.meta, firstPrompt: head.firstPrompt, model: head.model, cwd: head.cwd };
      }
      start = Math.max(0, st.size - TAIL_BYTES);
      skipPartial = start > 0;
    }
    const buf = await readRange(fp, start, st.size);
    let from = 0;
    if (skipPartial) {
      const nl = buf.indexOf(10);
      from = nl < 0 ? buf.length : nl + 1;
    }
    const lastNl = buf.lastIndexOf(10);
    if (lastNl >= from) {
      parseLines(entry.state, buf.subarray(from, lastNl + 1).toString('utf8'));
      entry.offset = start + lastNl + 1;
    } else {
      entry.offset = start + from;
    }
    const s = entry.state;
    if (!s.meta) s.meta = entry.head.meta;
    if (!s.firstPrompt) s.firstPrompt = entry.head.firstPrompt;
    if (!s.model) s.model = entry.head.model;
    if (!s.cwd) s.cwd = entry.head.cwd;
    entry.size = st.size;
    entry.mtimeMs = st.mtimeMs;
  }

  // sessions/YYYY/MM/DD dirs from the last month, newest first.
  async function dayDirs(now) {
    const out = [];
    const list = async (d) => { try { return (await fsp.readdir(d)).filter((n) => /^\d+$/.test(n)); } catch { return []; } };
    for (const y of await list(SESSIONS_DIR)) {
      for (const m of await list(path.join(SESSIONS_DIR, y))) {
        for (const d of await list(path.join(SESSIONS_DIR, y, m))) {
          const day = Date.UTC(+y, +m - 1, +d);
          if (now - day > DAY_DIRS_BACK_MS + 24 * 3600 * 1000) continue;
          out.push(path.join(SESSIONS_DIR, y, m, d));
        }
      }
    }
    return out;
  }

  async function scan() {
    try {
      await fsp.access(SESSIONS_DIR);
    } catch {
      files.clear();
      return setConn('unavailable', 'no ~/.codex/sessions');
    }
    const now = Date.now();
    try { await readIndex(); } catch (e) { log('index read failed', e.message); }
    const seen = new Set();
    for (const dir of await dayDirs(now)) {
      if (stopped) return false;
      let entries = [];
      try { entries = (await fsp.readdir(dir)).filter((n) => n.startsWith('rollout-') && n.endsWith('.jsonl')); } catch { continue; }
      const stats = await Promise.all(entries.map((n) => fsp.stat(path.join(dir, n)).then((st) => [n, st], () => null)));
      for (const r of stats) {
        if (!r) continue;
        const [n, st] = r;
        if (!st.isFile() || now - st.mtimeMs > MAX_AGE_MS) continue;
        const fp = path.join(dir, n);
        seen.add(fp);
        let entry = files.get(fp);
        if (!entry) {
          const id = (n.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/) || [])[1] || n;
          entry = { id, size: 0, mtimeMs: 0, offset: 0, state: null, head: null };
          files.set(fp, entry);
        }
        if (entry.state && entry.size === st.size && entry.mtimeMs === st.mtimeMs) continue;
        try { await readFile(fp, entry, st); } catch (e) { log('read failed', fp, e.message); }
      }
    }
    for (const fp of [...files.keys()]) if (!seen.has(fp)) files.delete(fp);
    const midTurn = [...files.values()].some((f) => f.state?.inTurn && !isSubagent(f.state.meta));
    live = midTurn ? await codexProcesses(pidCwds) : { ids: new Set(), cwds: new Set() };
    return setConn('live');
  }

  function build() {
    const now = Date.now();
    const runningKids = new Map(); // parent id -> running subagent count
    const newestByCwd = new Map();
    for (const f of files.values()) {
      const s = f.state;
      if (!s) continue;
      if (isSubagent(s.meta)) {
        const parent = parentOf(s.meta);
        if (parent && s.inTurn && now - f.mtimeMs < RECENT_WRITE_MS) runningKids.set(parent, (runningKids.get(parent) || 0) + 1);
        continue;
      }
      if (s.cwd) {
        const cur = newestByCwd.get(s.cwd);
        if (!cur || f.mtimeMs > cur.mtimeMs) newestByCwd.set(s.cwd, f);
      }
    }
    const out = [];
    for (const f of files.values()) {
      const s = f.state;
      if (!s || isSubagent(s.meta)) continue;
      const id = s.meta?.id || f.id;
      const lastActivity = s.lastTs || f.mtimeMs;
      const silentFor = now - f.mtimeMs;
      const isLive = live.ids.has(id) || (s.cwd && live.cwds.has(s.cwd) && newestByCwd.get(s.cwd) === f);
      const kids = runningKids.get(id) || 0;

      let status;
      let note = '';
      let startedAt = 0;
      if (s.inTurn && (silentFor < RECENT_WRITE_MS || (isLive && silentFor < LIVE_SILENT_MS) || kids > 0)) {
        status = 'working';
        startedAt = s.turnStart || 0;
        if (kids) note = `${kids} subagent${kids > 1 ? 's' : ''}`;
      } else if (s.error && !s.inTurn && now - (s.turnEnd || lastActivity) < FAILED_FOR_MS) {
        status = 'failed';
        note = s.error;
      } else {
        status = settleStatus(s.turnEnd || lastActivity, now);
        if (s.aborted && status === 'done') note = 'interrupted';
      }

      const meta = s.meta || {};
      const cwd = s.cwd || meta.cwd || null;
      out.push({
        key: `${ID}:${id}`,
        source: ID,
        title: clean(names.get(id)) || clean(s.firstPrompt) || clean(s.lastPrompt) || 'Codex session',
        status,
        note,
        provider: 'codex',
        model: s.model || null,
        cwd,
        project: cwd ? path.basename(cwd) : null,
        branch: meta.git?.branch || null,
        lastActivity,
        startedAt,
        settled: status !== 'working' && now - lastActivity > SETTLE_AFTER_MS,
        ownedBy: T3_ORIGINATOR.test(String(meta.originator || '')) ? 't3' : null,
      });
    }
    out.sort((a, b) => b.lastActivity - a.lastActivity || a.key.localeCompare(b.key));
    return out;
  }

  async function tick() {
    if (busy || stopped) return;
    busy = true;
    let changed = false;
    try {
      changed = (await scan()) || false;
      const next = conn.state === 'unavailable' ? [] : build();
      const json = JSON.stringify(next);
      if (json !== snapshotJson) { snapshot = next; snapshotJson = json; changed = true; }
    } catch (e) {
      log('scan failed', e && e.message);
      changed = setConn('offline', String(e && e.message || e)) || changed;
    } finally {
      busy = false;
    }
    if (changed && !stopped) { try { ctx?.update?.(); } catch { /* ignore */ } }
  }

  return {
    id: ID,
    name: 'Codex',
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
    open() { return false; }, // no reliable deep link into the CLI or desktop app
    refresh() {
      files.clear();
      indexStat = null;
      pidCwds.clear();
      return tick();
    },
  };
};

module.exports.parseLines = parseLines;
module.exports.newState = newState;
