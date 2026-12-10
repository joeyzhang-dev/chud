// Claude Code sessions, read from their on-disk transcripts.
//
// Every Claude Code session (terminal CLI, the Claude desktop app's Code tab,
// and sessions T3 Code launches) appends to
//   ~/.claude/projects/<slugified-cwd>/<sessionId>.jsonl
// (or $CLAUDE_CONFIG_DIR/projects). One JSON object per line: `user` /
// `assistant` turns (assistant entries carry message.model and
// message.stop_reason), `system` entries (stop_hook_summary at the end of a
// turn), and metadata lines (custom-title, agent-name, summary, last-prompt…).
// Conversation lines carry cwd, gitBranch, sessionId, version, timestamp and
// `entrypoint` ('cli', 'claude-desktop', 't3-code', …). Subagent transcripts
// live in <sessionId>/subagents/ and are not shown as cards.
//
// Cheap by design: every few seconds we stat the files touched in the last
// week and only read the bytes appended since the last poll (the first read
// of a big file takes just its tail, plus its head once for the first prompt).

const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { settleStatus } = require('./base');

const ID = 'claude-code';
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');

const POLL_MS = 4000;
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const SETTLE_AFTER_MS = 6 * 3600 * 1000; // idle this long → behind "Show settled" (these tools have no settle of their own)
const TAIL_BYTES = 256 * 1024;
const HEAD_BYTES = 64 * 1024;
const MAX_INCREMENT = 4 * 1024 * 1024; // more new bytes than this: re-tail instead
const RECENT_WRITE_MS = 3 * 60 * 1000; // mid-turn + written this recently = working
const LIVE_SILENT_MS = 60 * 60 * 1000; // mid-turn + live process: working for up to this long
const FAILED_FOR_MS = 24 * 3600 * 1000;

// Tools that block on the user. A pending call to one of these is an honest
// "needs input"; anything else pending could be a slow tool or a permission
// prompt, and the transcript can't tell those apart.
const ASK_TOOLS = { AskUserQuestion: 'question', ExitPlanMode: 'approve plan' };

const ENDED_STOP_REASONS = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'refusal', 'pause_turn']);

function clean(s, max = 140) {
  if (!s) return null;
  const t = String(s).replace(/\s+/g, ' ').trim();
  if (!t) return null;
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join(' ');
  }
  return '';
}

const ts = (iso) => (iso ? Date.parse(iso) || 0 : 0);

function newState() {
  return {
    sessionId: null, cwd: null, branch: null, entrypoint: null, model: null,
    customTitle: null, summary: null, agentName: null, firstPrompt: null, lastPrompt: null,
    lastKind: null, // 'prompt' | 'tool_use' | 'tool_result' | 'partial' | 'end' | 'interrupt' | 'error' | 'local'
    pendingTool: null, turnStart: 0, turnEnd: 0, lastTs: 0, error: null,
  };
}

// A real typed prompt (not a tool result, meta line, or harness wrapper).
function promptText(e) {
  if (e.isMeta || e.isCompactSummary || e.isVisibleInTranscriptOnly) return null;
  const c = e.message?.content;
  if (Array.isArray(c) && c.some((b) => b && b.type === 'tool_result')) return null;
  const t = textOf(c).trim();
  if (!t) return null;
  return t;
}

function applyEntry(s, e) {
  if (!e || typeof e !== 'object') return;
  if (e.sessionId && !s.sessionId) s.sessionId = e.sessionId;
  switch (e.type) {
    case 'custom-title': if (e.customTitle) s.customTitle = e.customTitle; return;
    case 'summary': if (e.summary) s.summary = e.summary; return;
    case 'agent-name': if (e.agentName) s.agentName = e.agentName; return;
    case 'last-prompt': if (e.lastPrompt && !s.lastPrompt) s.lastPrompt = e.lastPrompt; return;
    case 'relocated': if (e.relocatedCwd) s.cwd = e.relocatedCwd; return;
    default: break;
  }
  if (e.type !== 'user' && e.type !== 'assistant' && e.type !== 'system') return;
  if (e.isSidechain) return; // pre-subagents-folder versions inlined subagent turns
  if (e.cwd) s.cwd = e.cwd;
  if (e.gitBranch) s.branch = e.gitBranch;
  if (e.entrypoint) s.entrypoint = e.entrypoint;
  const at = ts(e.timestamp);
  if (at) s.lastTs = Math.max(s.lastTs, at);

  if (e.type === 'user') {
    const c = e.message?.content;
    if (Array.isArray(c) && c.some((b) => b && b.type === 'tool_result')) {
      s.lastKind = 'tool_result';
      s.pendingTool = null;
      return;
    }
    const t = promptText(e);
    if (!t) return;
    if (t.startsWith('[Request interrupted by user')) {
      s.lastKind = 'interrupt';
      s.turnEnd = at || s.turnEnd;
      s.pendingTool = null;
      return;
    }
    if (t.startsWith('<local-command-stdout>') || t.startsWith('<local-command-stderr>')) {
      s.lastKind = 'local'; // a local slash command (/model, /clear…) answered without a model turn
      s.turnEnd = at || s.turnEnd;
      return;
    }
    if (t.startsWith('<local-command-caveat>') || t.startsWith('<system-reminder>')) return;
    const isCommand = t.startsWith('<command-');
    const shown = isCommand ? (t.match(/<command-name>([^<]*)<\/command-name>/) || [])[1] || null : t;
    if (shown && !s.firstPrompt) s.firstPrompt = shown;
    if (shown) s.lastPrompt = shown;
    s.lastKind = 'prompt';
    s.turnStart = at || s.turnStart;
    s.pendingTool = null;
    s.error = null;
    return;
  }

  if (e.type === 'assistant') {
    const m = e.message || {};
    if (e.isApiErrorMessage || m.model === '<synthetic>') {
      if (e.isApiErrorMessage) {
        s.lastKind = 'error';
        s.error = clean(textOf(m.content), 80) || 'API error';
        s.turnEnd = at || s.turnEnd;
      }
      return;
    }
    if (m.model) s.model = m.model;
    const blocks = Array.isArray(m.content) ? m.content : [];
    const toolUse = blocks.find((b) => b && b.type === 'tool_use');
    if (toolUse || m.stop_reason === 'tool_use') {
      s.lastKind = 'tool_use';
      if (toolUse) s.pendingTool = toolUse.name || s.pendingTool;
    } else if (ENDED_STOP_REASONS.has(m.stop_reason)) {
      s.lastKind = 'end';
      s.turnEnd = at || s.turnEnd;
      s.pendingTool = null;
    } else {
      s.lastKind = 'partial';
    }
    return;
  }

  // system
  if (e.subtype === 'stop_hook_summary') {
    if (s.lastKind !== 'error') s.lastKind = 'end';
    s.turnEnd = at || s.turnEnd;
    s.pendingTool = null;
  } else if (e.subtype === 'api_error' && e.level === 'error') {
    s.error = clean(e.content || e.error?.message, 80) || s.error;
  }
}

function parseLines(s, text) {
  for (const line of text.split('\n')) {
    if (!line || line.charCodeAt(0) !== 123 /* { */) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    applyEntry(s, e);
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

// ps + lsof: which sessions still have a claude process attached. Ids come
// from --resume/--session-id; processes without one are matched by cwd.
function claudeProcesses(cwdCache) {
  return new Promise((resolve) => {
    execFile('ps', ['-axo', 'pid=,args='], { timeout: 4000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      const ids = new Set();
      const noId = [];
      if (err && !stdout) return resolve({ ids, cwds: new Set() });
      for (const line of String(stdout).split('\n')) {
        const m = line.match(/^\s*(\d+)\s+(.*)$/);
        if (!m) continue;
        const args = m[2];
        if (!/(?:^|\/)claude(?:\s|$)/.test(args) || /\bgrep\b/.test(args)) continue;
        const id = (args.match(/--(?:resume|session-id)[= ]([0-9a-f-]{36})/) || args.match(/\s-r\s+([0-9a-f-]{36})/) || [])[1];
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

module.exports = function createClaudeCodeSource() {
  let ctx = null;
  let timer = null;
  let busy = false;
  let stopped = true;
  let conn = { state: 'connecting' };
  let snapshot = [];
  let snapshotJson = '[]';
  const files = new Map(); // path -> { size, mtimeMs, offset, state, headDone }
  const pidCwds = new Map();
  let live = { ids: new Set(), cwds: new Set() };

  const log = (...a) => { try { ctx?.log?.(...a); } catch { /* ignore */ } };

  function setConn(state, detail) {
    if (conn.state === state && conn.detail === detail) return false;
    conn = detail ? { state, detail } : { state };
    return true;
  }

  async function readFile(fp, entry, st) {
    const fresh = !entry.state || st.size < entry.offset || st.size - entry.offset > MAX_INCREMENT;
    let start = entry.offset;
    let skipPartial = false;
    if (fresh) {
      entry.state = newState();
      start = Math.max(0, st.size - TAIL_BYTES);
      skipPartial = start > 0;
      if (start > 0 && !entry.headDone) {
        // The first prompt (a fallback title) sits at the top of the file.
        const head = newState();
        const hb = (await readRange(fp, 0, Math.min(HEAD_BYTES, start))).toString('utf8');
        parseLines(head, hb.slice(0, hb.lastIndexOf('\n') + 1));
        entry.headPrompt = head.firstPrompt;
        entry.headDone = true;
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
    if (!entry.state.firstPrompt && entry.headPrompt) entry.state.firstPrompt = entry.headPrompt;
    entry.size = st.size;
    entry.mtimeMs = st.mtimeMs;
  }

  async function scan() {
    try {
      await fsp.access(PROJECTS_DIR);
    } catch {
      files.clear();
      return setConn('unavailable', 'no ~/.claude/projects');
    }
    const now = Date.now();
    const seen = new Set();
    let dirs = [];
    try { dirs = await fsp.readdir(PROJECTS_DIR, { withFileTypes: true }); } catch (e) { return setConn('offline', e.message); }
    for (const d of dirs) {
      if (stopped) return false;
      if (!d.isDirectory()) continue;
      const dir = path.join(PROJECTS_DIR, d.name);
      let names = [];
      try { names = await fsp.readdir(dir); } catch { continue; }
      const jsonl = names.filter((n) => n.endsWith('.jsonl'));
      const stats = await Promise.all(jsonl.map((n) => fsp.stat(path.join(dir, n)).then((st) => [n, st], () => null)));
      for (const r of stats) {
        if (!r) continue;
        const [n, st] = r;
        if (!st.isFile() || now - st.mtimeMs > MAX_AGE_MS) continue;
        const fp = path.join(dir, n);
        seen.add(fp);
        let entry = files.get(fp);
        if (!entry) { entry = { size: 0, mtimeMs: 0, offset: 0, state: null, id: n.slice(0, -6) }; files.set(fp, entry); }
        if (entry.state && entry.size === st.size && entry.mtimeMs === st.mtimeMs) continue;
        try { await readFile(fp, entry, st); } catch (e) { log('read failed', fp, e.message); }
      }
    }
    for (const fp of [...files.keys()]) if (!seen.has(fp)) files.delete(fp);

    // Only pay for ps/lsof when some session looks mid-turn.
    const midTurn = [...files.values()].some((f) => f.state && isMidTurn(f.state));
    live = midTurn ? await claudeProcesses(pidCwds) : { ids: new Set(), cwds: new Set() };
    return setConn('live');
  }

  function isMidTurn(s) {
    return s.lastKind === 'prompt' || s.lastKind === 'tool_use' || s.lastKind === 'tool_result' || s.lastKind === 'partial';
  }

  function build() {
    const now = Date.now();
    // Newest session per cwd, for crediting a process we could only match by cwd.
    const newestByCwd = new Map();
    for (const f of files.values()) {
      const s = f.state;
      if (!s || !s.cwd) continue;
      const cur = newestByCwd.get(s.cwd);
      if (!cur || f.mtimeMs > cur.mtimeMs) newestByCwd.set(s.cwd, f);
    }
    const out = [];
    for (const f of files.values()) {
      const s = f.state;
      if (!s) continue;
      const id = f.id; // the file name is the session id
      if (!s.lastTs && !s.firstPrompt && !s.customTitle) continue; // metadata-only stub
      const lastActivity = s.lastTs || f.mtimeMs;
      const isLive = live.ids.has(id) || (s.cwd && live.cwds.has(s.cwd) && newestByCwd.get(s.cwd) === f);
      const silentFor = now - f.mtimeMs;

      let status;
      let note = '';
      let startedAt = 0;
      if (isMidTurn(s) && (silentFor < RECENT_WRITE_MS || (isLive && silentFor < LIVE_SILENT_MS))) {
        if (s.lastKind === 'tool_use' && ASK_TOOLS[s.pendingTool]) {
          status = 'needs-input';
          note = ASK_TOOLS[s.pendingTool];
        } else {
          status = 'working';
          startedAt = s.turnStart || 0;
          if (s.lastKind === 'tool_use' && s.pendingTool) note = s.pendingTool;
        }
      } else if (s.lastKind === 'error' && now - (s.turnEnd || lastActivity) < FAILED_FOR_MS) {
        status = 'failed';
        note = s.error || '';
      } else {
        // Ended, interrupted, or a mid-turn transcript nobody is writing any more.
        status = settleStatus(s.turnEnd || lastActivity, now);
      }

      const title = clean(s.customTitle) || clean(s.summary) || clean(s.agentName)
        || clean(s.firstPrompt) || clean(s.lastPrompt) || 'Claude Code session';
      out.push({
        key: `${ID}:${id}`,
        source: ID,
        title,
        status,
        note,
        provider: 'claude',
        model: s.model || null,
        cwd: s.cwd || null,
        project: s.cwd ? path.basename(s.cwd) : null,
        branch: s.branch && s.branch !== 'HEAD' ? s.branch : null,
        lastActivity,
        startedAt,
        settled: status !== 'working' && status !== 'needs-input' && now - lastActivity > SETTLE_AFTER_MS,
        ownedBy: s.entrypoint === 't3-code' ? 't3' : null,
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
    name: 'Claude Code',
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
    open() { return false; }, // no reliable way to focus a CLI/desktop session
    refresh() {
      files.clear();
      pidCwds.clear();
      return tick();
    },
  };
};

// Exposed for tests.
module.exports.parseLines = parseLines;
module.exports.newState = newState;
