// Google Gemini CLI sessions, read from its chat recordings.
//
// Format (google-gemini/gemini-cli @ 35ffa2f, 2026-12-09):
//   packages/core/src/services/chatRecordingService.ts
//   packages/core/src/services/chatRecordingTypes.ts
//   packages/core/src/config/storage.ts, projectRegistry.ts, utils/paths.ts
//
// Location: <home>/.gemini/tmp/<project-id>/chats/session-<YYYY-MM-DDTHH-MM>-<id8>.jsonl
// where <home> is $GEMINI_CLI_HOME or the user's home, and <project-id> is a
// short slug whose owner path is in tmp/<slug>/.project_root (and in
// ~/.gemini/projects.json as { projects: { "<path>": "<slug>" } }); older
// installs used sha256(projectRoot) as the folder name. Subagent chats live in
// chats/<parentSessionId>/<id>.jsonl and are skipped. Older versions wrote a
// single ConversationRecord as session-*.json; we read those too.
//
// The .jsonl file is append-only; each line is one of
//   { sessionId, projectHash, startTime, lastUpdated, kind?, summary? }   metadata
//   { $set: { lastUpdated?, summary?, kind?, … } }                          metadata update
//   { id, timestamp, type: 'user'|'gemini'|'info'|'error'|'warning', content,
//     displayContent?, toolCalls?: [{ id, name, status, … }], model? }      message (re-appended on update; last wins)
//   { $rewindTo: messageId }                                                drop that message and everything after it
//   { $patch: { removeIds?, … } }                                           message patches
// Tool calls are recorded as 'scheduled' when the model asks for them and
// rewritten with their final status when they finish. 'awaiting_approval' is
// never persisted, so approvals can't be seen: a turn waiting on one reads as
// 'working'.

const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { settleStatus } = require('./base');

const ID = 'gemini';
const GEMINI_DIR = path.join(process.env.GEMINI_CLI_HOME || os.homedir(), '.gemini');
const TMP_DIR = path.join(GEMINI_DIR, 'tmp');
const REGISTRY = path.join(GEMINI_DIR, 'projects.json');

const POLL_MS = 4000;
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const SETTLE_AFTER_MS = 6 * 3600 * 1000; // idle this long → behind "Show settled" (these tools have no settle of their own)
const TAIL_BYTES = 256 * 1024;
const HEAD_BYTES = 64 * 1024;
const MAX_INCREMENT = 4 * 1024 * 1024;
const MAX_LEGACY_JSON = 8 * 1024 * 1024;
const RECENT_WRITE_MS = 5 * 60 * 1000;
const LIVE_SILENT_MS = 60 * 60 * 1000;
const FAILED_FOR_MS = 24 * 3600 * 1000;

const RUNNING_TOOL = new Set(['scheduled', 'validating', 'executing', 'awaiting_approval']);

const ms = (iso) => (iso ? Date.parse(iso) || 0 : 0);

function clean(s, max = 140) {
  if (!s) return null;
  const t = String(s).replace(/\s+/g, ' ').trim();
  if (!t) return null;
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

// PartListUnion: string | Part | Part[]
function partsText(c) {
  if (!c) return '';
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map(partsText).join(' ');
  if (typeof c === 'object' && typeof c.text === 'string' && !c.thought) return c.text;
  return '';
}

function newState() {
  return { sessionId: null, kind: null, summary: null, startTime: 0, firstPrompt: null, order: [], msgs: new Map() };
}

function applyRecord(s, r) {
  if (!r || typeof r !== 'object') return;
  if (typeof r.$rewindTo === 'string') {
    const i = s.order.indexOf(r.$rewindTo);
    if (i >= 0) for (const id of s.order.splice(i)) s.msgs.delete(id);
    return;
  }
  if (r.$patch && typeof r.$patch === 'object') {
    for (const id of r.$patch.removeIds || []) {
      s.msgs.delete(id);
      const i = s.order.indexOf(id);
      if (i >= 0) s.order.splice(i, 1);
    }
    return;
  }
  if (r.$set && typeof r.$set === 'object') {
    if (r.$set.summary) s.summary = r.$set.summary;
    if (r.$set.kind) s.kind = r.$set.kind;
    if (Array.isArray(r.$set.messages)) for (const m of r.$set.messages) applyRecord(s, m); // legacy checkpoint
    return;
  }
  if (typeof r.id === 'string' && typeof r.type === 'string') {
    const m = {
      type: r.type,
      ts: ms(r.timestamp),
      model: r.model || null,
      tools: Array.isArray(r.toolCalls) ? r.toolCalls.map((t) => ({ name: t.displayName || t.name, status: t.status })) : [],
      text: r.type === 'user' || r.type === 'error' ? clean(partsText(r.displayContent || r.content), 200) : null,
    };
    if (!s.msgs.has(r.id)) s.order.push(r.id);
    s.msgs.set(r.id, m);
    if (m.type === 'user' && m.text && !s.firstPrompt && !m.text.startsWith('/')) s.firstPrompt = m.text;
    if (s.order.length > 400) for (const id of s.order.splice(0, s.order.length - 200)) s.msgs.delete(id);
    return;
  }
  if (typeof r.sessionId === 'string') {
    s.sessionId = s.sessionId || r.sessionId;
    if (r.kind) s.kind = r.kind;
    if (r.summary) s.summary = r.summary;
    if (r.startTime) s.startTime = s.startTime || ms(r.startTime);
  }
}

function parseLines(s, text) {
  for (const line of text.split('\n')) {
    if (!line || line.charCodeAt(0) !== 123) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    applyRecord(s, r);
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

// cwds of running `gemini` processes (it's a node script, so match the args).
function geminiCwds() {
  return new Promise((resolve) => {
    execFile('ps', ['-axo', 'pid=,args='], { timeout: 4000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err && !stdout) return resolve(new Set());
      const pids = [];
      for (const line of String(stdout).split('\n')) {
        const m = line.match(/^\s*(\d+)\s+(.*)$/);
        if (m && /(?:^|\/)gemini(?:\s|$)|gemini-cli/.test(m[2]) && !/\bgrep\b/.test(m[2])) pids.push(m[1]);
      }
      if (!pids.length) return resolve(new Set());
      execFile('lsof', ['-a', '-d', 'cwd', '-p', pids.join(','), '-Fn'], { timeout: 4000 }, (_e, out) => {
        const cwds = new Set();
        for (const l of String(out || '').split('\n')) if (l.startsWith('n')) cwds.add(l.slice(1));
        resolve(cwds);
      });
    });
  });
}

module.exports = function createGeminiSource() {
  let ctx = null;
  let timer = null;
  let busy = false;
  let stopped = true;
  let conn = { state: 'connecting' };
  let snapshot = [];
  let snapshotJson = '[]';
  const files = new Map(); // path -> { size, mtimeMs, offset, state, head, cwd }
  const roots = new Map(); // project dir name -> project root path
  let registrySig = '';
  let byHash = new Map(); // sha256(path) -> path, for legacy hash-named dirs
  let liveCwds = new Set();

  const log = (...a) => { try { ctx?.log?.(...a); } catch { /* ignore */ } };

  function setConn(state, detail) {
    if (conn.state === state && conn.detail === detail) return false;
    conn = detail ? { state, detail } : { state };
    return true;
  }

  async function readRegistry() {
    try {
      const st = await fsp.stat(REGISTRY);
      const sig = `${st.size}:${st.mtimeMs}`;
      if (sig === registrySig) return;
      registrySig = sig;
      const data = JSON.parse(await fsp.readFile(REGISTRY, 'utf8'));
      byHash = new Map();
      for (const [p, slug] of Object.entries(data?.projects || {})) {
        if (!roots.has(slug)) roots.set(slug, p);
        byHash.set(crypto.createHash('sha256').update(p).digest('hex'), p);
      }
    } catch { /* no registry yet */ }
  }

  async function projectRoot(dirName) {
    if (roots.has(dirName)) return roots.get(dirName);
    let root = null;
    try { root = (await fsp.readFile(path.join(TMP_DIR, dirName, '.project_root'), 'utf8')).trim() || null; } catch { /* legacy */ }
    if (!root && byHash.has(dirName)) root = byHash.get(dirName);
    if (root) roots.set(dirName, root);
    return root;
  }

  async function readJsonl(fp, entry, st) {
    const fresh = !entry.state || st.size < entry.offset || st.size - entry.offset > MAX_INCREMENT;
    let start = entry.offset;
    let skipPartial = false;
    if (fresh) {
      entry.state = newState();
      start = Math.max(0, st.size - TAIL_BYTES);
      skipPartial = start > 0;
      if (start > 0 && !entry.head) {
        const head = newState();
        const hb = (await readRange(fp, 0, Math.min(HEAD_BYTES, start))).toString('utf8');
        parseLines(head, hb.slice(0, hb.lastIndexOf('\n') + 1));
        entry.head = { sessionId: head.sessionId, kind: head.kind, summary: head.summary, startTime: head.startTime, firstPrompt: head.firstPrompt };
      }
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
    if (entry.head) {
      s.sessionId = s.sessionId || entry.head.sessionId;
      s.kind = s.kind || entry.head.kind;
      s.summary = s.summary || entry.head.summary;
      s.startTime = s.startTime || entry.head.startTime;
      s.firstPrompt = entry.head.firstPrompt || s.firstPrompt;
    }
  }

  async function readLegacyJson(fp, entry, st) {
    entry.state = newState();
    if (st.size > MAX_LEGACY_JSON) return;
    const rec = JSON.parse(await fsp.readFile(fp, 'utf8'));
    applyRecord(entry.state, { sessionId: rec.sessionId, projectHash: rec.projectHash, startTime: rec.startTime, kind: rec.kind, summary: rec.summary });
    for (const m of rec.messages || []) applyRecord(entry.state, m);
  }

  async function scan() {
    try {
      await fsp.access(GEMINI_DIR);
    } catch {
      files.clear();
      return setConn('unavailable', 'no ~/.gemini');
    }
    await readRegistry();
    const now = Date.now();
    const seen = new Set();
    let projects = [];
    try { projects = await fsp.readdir(TMP_DIR, { withFileTypes: true }); } catch { /* no chats yet */ }
    for (const p of projects) {
      if (stopped) return false;
      if (!p.isDirectory()) continue;
      const chats = path.join(TMP_DIR, p.name, 'chats');
      let names = [];
      try { names = (await fsp.readdir(chats)).filter((n) => n.startsWith('session-') && (n.endsWith('.jsonl') || n.endsWith('.json'))); } catch { continue; }
      const stats = await Promise.all(names.map((n) => fsp.stat(path.join(chats, n)).then((st) => [n, st], () => null)));
      let root;
      for (const r of stats) {
        if (!r) continue;
        const [n, st] = r;
        if (!st.isFile() || now - st.mtimeMs > MAX_AGE_MS) continue;
        // A .json and its migrated .jsonl can coexist; the .jsonl wins.
        if (n.endsWith('.json') && names.includes(n + 'l')) continue;
        const fp = path.join(chats, n);
        seen.add(fp);
        let entry = files.get(fp);
        if (!entry) { entry = { size: 0, mtimeMs: 0, offset: 0, state: null, head: null, cwd: null, name: n }; files.set(fp, entry); }
        if (entry.cwd === null) {
          if (root === undefined) root = await projectRoot(p.name);
          entry.cwd = root || '';
        }
        if (entry.state && entry.size === st.size && entry.mtimeMs === st.mtimeMs) continue;
        try {
          if (n.endsWith('.jsonl')) await readJsonl(fp, entry, st);
          else await readLegacyJson(fp, entry, st);
        } catch (e) {
          log('read failed', fp, e.message);
        }
        entry.size = st.size;
        entry.mtimeMs = st.mtimeMs;
      }
    }
    for (const fp of [...files.keys()]) if (!seen.has(fp)) files.delete(fp);
    const midTurn = [...files.values()].some((f) => f.state && turnState(f.state).inTurn);
    liveCwds = midTurn ? await geminiCwds() : new Set();
    return setConn('live');
  }

  function turnState(s) {
    let last = null;
    let lastUser = null;
    let model = null;
    for (let i = s.order.length - 1; i >= 0; i--) {
      const m = s.msgs.get(s.order[i]);
      if (!m) continue;
      if (!model && m.type === 'gemini' && m.model) model = m.model;
      if (!last && (m.type === 'user' || m.type === 'gemini' || m.type === 'error')) last = m;
      if (!lastUser && m.type === 'user') lastUser = m;
      if (last && lastUser && model) break;
    }
    const running = last && last.type === 'gemini' ? last.tools.find((t) => RUNNING_TOOL.has(t.status)) : null;
    return {
      last,
      model,
      lastUser,
      inTurn: !!last && (last.type === 'user' || !!running),
      runningTool: running ? running.name : null,
    };
  }

  function build() {
    const now = Date.now();
    const out = [];
    for (const f of files.values()) {
      const s = f.state;
      if (!s || s.kind === 'subagent' || !s.order.length) continue;
      const id = s.sessionId || f.name.replace(/\.jsonl?$/, '');
      const t = turnState(s);
      const lastActivity = (t.last && t.last.ts) || f.mtimeMs;
      const silentFor = now - f.mtimeMs;
      const cwd = f.cwd || null;
      const isLive = !!cwd && liveCwds.has(cwd);

      let status;
      let note = '';
      let startedAt = 0;
      if (t.inTurn && (silentFor < RECENT_WRITE_MS || (isLive && silentFor < LIVE_SILENT_MS))) {
        status = 'working';
        startedAt = (t.lastUser && t.lastUser.ts) || 0;
        if (t.runningTool) note = t.runningTool;
      } else if (t.last && t.last.type === 'error' && now - lastActivity < FAILED_FOR_MS) {
        status = 'failed';
        note = clean(t.last.text, 80) || '';
      } else {
        status = settleStatus(lastActivity, now);
      }

      out.push({
        key: `${ID}:${id}`,
        source: ID,
        title: clean(s.summary) || clean(s.firstPrompt) || clean(t.lastUser && t.lastUser.text) || 'Gemini session',
        status,
        note,
        provider: 'gemini',
        model: t.model,
        cwd,
        project: cwd ? path.basename(cwd) : null,
        branch: null, // not recorded in chat files
        lastActivity,
        startedAt,
        settled: status !== 'working' && now - lastActivity > SETTLE_AFTER_MS,
        ownedBy: null,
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
    name: 'Gemini CLI',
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
    open() { return false; }, // terminal sessions can't be focused reliably
    refresh() {
      files.clear();
      roots.clear();
      registrySig = '';
      return tick();
    },
  };
};

module.exports.parseLines = parseLines;
module.exports.newState = newState;
