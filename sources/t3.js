// T3 Code source.
//
// chud subscribes to the local T3 server's live thread list over its
// WebSocket RPC ("orchestration.subscribeShell"), the same stream T3's own
// desktop, web and phone clients use. Every agent T3 runs (Claude, Codex, …)
// shows up here with no hooks and no polling.
//
// Auth: a read-only scoped token minted with the `t3` CLI
// (`t3 auth session issue --scope orchestration:read`), stored in chud's
// userData. It shows up in T3 under Settings → Sharing & access as "chud".

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const T3_HOME = process.env.T3CODE_HOME || path.join(os.homedir(), '.t3');
const RUNTIME_FILE = path.join(T3_HOME, 'userdata', 'server-runtime.json');
const TOKEN_TTL = '30d';
const TOKEN_REISSUE_MS = 25 * 24 * 3600 * 1000; // re-mint before the 30d TTL lapses
const PING_MS = 10000;
const STALE_SOCKET_MS = 35000; // server pongs after 20s idle; no frame for this long = dead

const WORKING = new Set(['preparing', 'queued', 'starting', 'running', 'waiting']);
const FAILED = new Set(['failed']);

const PROVIDER_LABEL = {
  claudeAgent: 'claude', codex: 'codex', opencode: 'opencode', cursor: 'cursor',
  kiro: 'kiro', pi: 'pi', muse: 'muse', fx: 'fx', grok: 'grok', antigravity: 'antigravity',
};

const REQUEST_LABEL = {
  user_input: 'question',
  command: 'approve command',
  'file-read': 'approve file read',
  'file-change': 'approve edit',
  permission: 'approve permission',
  'mcp-elicitation': 'tool needs input',
  dynamic_tool_call: 'approve tool call',
};

const ms = (iso) => (iso ? Date.parse(iso) || 0 : 0);

function t3Bin() {
  const local = path.join(T3_HOME, 'bin', 't3');
  return fs.existsSync(local) ? local : 't3';
}

function readRuntime() {
  try {
    const r = JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8'));
    if (r.origin) return r;
  } catch { /* server not running */ }
  return null;
}

class T3Source {
  constructor() {
    this.id = 't3';
    this.name = 'T3 Code';
    this.ctx = null;
    this.timers = [];
    this.tokenFile = null;
    this.threadMap = new Map(); // id -> ThreadShell
    this.projects = new Map(); // id -> ProjectShell
    this.environmentId = null;
    this.origin = null;
    this.snapshotSequence = 0;
    this.lastSequence = 0;
    this.synced = false;
    this.ws = null;
    this.conn = { state: 'connecting', detail: '' };
    this.backoff = 1000;
    this.reqId = 0;
    this.shellReqId = null;
    this.lastFrameAt = 0;
  }

  // ---------- source contract (sources/base.js) ----------

  start(ctx) {
    this.ctx = ctx;
    this.tokenFile = path.join(ctx.userDataDir, 't3-token.json');
    if (!fs.existsSync(T3_HOME)) { this.conn = { state: 'unavailable', detail: 'T3 Code is not installed' }; return; }
    this.stopped = false;
    this.connect();
    this.timers.push(setInterval(() => this.heartbeat(), PING_MS));
  }

  stop() {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    clearTimeout(this.reconnectTimer);
    if (this.ws) { const ws = this.ws; this.ws = null; try { ws.close(); } catch { /* closing */ } }
    this.synced = false;
  }

  status() {
    const s = this.conn.state;
    return { state: s === 'reconnecting' ? 'connecting' : s, detail: this.conn.detail };
  }

  // A synced T3 vouches for the threads it runs, so other sources hide their copies.
  isLive() { return this.synced && this.conn.state === 'live'; }

  // The T3 server's own port isn't a dev server worth a chip.
  ownPorts() {
    try { return [Number(new URL(this.origin).port)]; } catch { return []; }
  }

  open(thread) {
    const link = this.threadLink(thread.key.slice(this.id.length + 1));
    if (!link) return false;
    this.ctx.openExternal(link);
    return true;
  }

  icon(thread) {
    const icons = this.ctx?.projectIcons;
    if (!icons) return null;
    return icons.iconFor(this.projects.get(thread.projectId), [...this.projects.values()]);
  }

  emit() {
    this.ctx?.update();
  }

  // ---------- token ----------

  loadToken() {
    try {
      const t = JSON.parse(fs.readFileSync(this.tokenFile, 'utf8'));
      if (t.token && Date.now() - t.issuedAt < TOKEN_REISSUE_MS) return t.token;
    } catch { /* none yet */ }
    return null;
  }

  issueToken() {
    return new Promise((resolve, reject) => {
      execFile(t3Bin(), [
        'auth', 'session', 'issue',
        '--scope', 'orchestration:read',
        '--ttl', TOKEN_TTL,
        '--label', 'chud',
        '--token-only',
      ], { timeout: 20000 }, (err, stdout, stderr) => {
        const token = String(stdout || '').trim();
        if (err || !token) return reject(new Error(String(stderr || err?.message || 'no token').trim().split('\n')[0]));
        try {
          fs.mkdirSync(path.dirname(this.tokenFile), { recursive: true });
          fs.writeFileSync(this.tokenFile, JSON.stringify({ token, issuedAt: Date.now() }), { mode: 0o600 });
        } catch { /* keep it in memory for this run */ }
        resolve(token);
      });
    });
  }

  async token(forceNew = false) {
    if (!forceNew) {
      const t = this.loadToken();
      if (t) return t;
    }
    return this.issueToken();
  }

  // ---------- connection ----------

  setConn(state, detail = '') {
    if (this.conn.state === state && this.conn.detail === detail) return;
    this.conn = { state, detail };
    this.emit();
  }

  scheduleReconnect(detail) {
    if (this.stopped) return;
    this.setConn(this.synced ? 'reconnecting' : 'offline', detail);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), this.backoff);
    this.backoff = Math.min(this.backoff * 2, 15000);
  }

  async connect(retriedAuth = false) {
    clearTimeout(this.reconnectTimer);
    const rt = readRuntime();
    if (!rt) return this.scheduleReconnect('T3 Code is not running');
    this.origin = rt.origin;
    try {
      if (!this.environmentId) {
        const env = await (await fetch(`${this.origin}/.well-known/t3/environment`)).json();
        this.environmentId = env.environmentId || null;
      }
      const token = await this.token(retriedAuth);
      const r = await fetch(`${this.origin}/api/auth/websocket-ticket/rpc`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      if (r.status === 401 || r.status === 403) {
        if (!retriedAuth) return this.connect(true); // token revoked or expired: mint a fresh one
        throw new Error('T3 rejected chud’s token');
      }
      if (!r.ok) throw new Error(`ticket HTTP ${r.status}`);
      const { ticket } = await r.json();
      this.openSocket(ticket);
    } catch (e) {
      this.scheduleReconnect(e.message || String(e));
    }
  }

  openSocket(ticket) {
    const url = `${this.origin.replace(/^http/, 'ws')}/ws?wsTicket=${encodeURIComponent(ticket)}&orchestrationProtocol=2`;
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.onopen = () => {
      this.lastFrameAt = Date.now();
      this.shellReqId = String(++this.reqId);
      // Resume from the last applied event when we have one; the server
      // replays from there or falls back to a fresh snapshot.
      const payload = { requestCompletionMarker: true };
      if (this.synced && this.lastSequence) payload.afterSequence = this.lastSequence;
      this.send({ _tag: 'Request', id: this.shellReqId, tag: 'orchestration.subscribeShell', payload, headers: [] });
    };
    ws.onmessage = (e) => {
      this.lastFrameAt = Date.now();
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      this.onFrame(m);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.scheduleReconnect('connection closed');
    };
    ws.onerror = () => { /* onclose follows */ };
  }

  send(msg) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  heartbeat() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (Date.now() - this.lastFrameAt > STALE_SOCKET_MS) {
      try { this.ws.close(); } catch { /* already closing */ }
      return;
    }
    this.send({ _tag: 'Ping' });
  }

  refresh() {
    // Full re-sync: drop the cursor so the server sends an authoritative snapshot.
    this.synced = false;
    this.lastSequence = 0;
    this.backoff = 1000;
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try { ws.close(); } catch { /* ignore */ }
    }
    return this.connect();
  }

  // ---------- RPC frames ----------

  onFrame(m) {
    if (m._tag === 'Chunk') {
      // The server holds the stream after a small window of unacked chunks.
      this.send({ _tag: 'Ack', requestId: m.requestId });
      if (m.requestId !== this.shellReqId) return;
      let changed = false;
      for (const item of m.values || []) changed = this.applyItem(item) || changed;
      if (changed) this.emit();
    } else if (m._tag === 'Exit' && m.requestId === this.shellReqId) {
      const cause = m.exit?.cause?.[0];
      const err = cause?.error;
      if (err?._tag === 'EnvironmentAuthorizationError') {
        try { fs.unlinkSync(this.tokenFile); } catch { /* none */ }
      }
      const detail = err?.message || (m.exit?._tag === 'Success' ? 'stream ended' : 'stream failed');
      if (this.ws) { const ws = this.ws; this.ws = null; try { ws.close(); } catch { /* ignore */ } }
      this.scheduleReconnect(detail);
    }
  }

  applyItem(v) {
    switch (v.kind) {
      case 'snapshot': {
        const s = v.snapshot;
        // A follow-up snapshot carrying resolvedRepositoryIdentityRoots only
        // enriches project identity (threads: []); merge it, never replace.
        const refreshOnly = Array.isArray(v.resolvedRepositoryIdentityRoots);
        if (!refreshOnly) {
          this.threadMap.clear();
          this.projects.clear();
          this.snapshotSequence = s.snapshotSequence || 0;
          this.lastSequence = this.snapshotSequence;
        }
        for (const p of s.projects || []) this.projects.set(p.id, { ...this.projects.get(p.id), ...p });
        for (const t of s.threads || []) this.threadMap.set(t.id, t);
        return true;
      }
      case 'synchronized':
        this.synced = true;
        this.backoff = 1000;
        this.setConn('live');
        return true;
      case 'thread.updated':
        if (this.stale(v)) return false;
        this.threadMap.set(v.thread.id, v.thread);
        return true;
      case 'thread.removed':
        if (this.stale(v)) return false;
        return this.threadMap.delete(v.threadId);
      case 'project.updated':
        if (this.stale(v)) return false;
        this.projects.set(v.project.id, v.project);
        return true;
      case 'project.removed':
        if (this.stale(v)) return false;
        return this.projects.delete(v.projectId);
      default:
        return false;
    }
  }

  stale(v) {
    if (typeof v.sequence !== 'number') return false;
    if (v.sequence <= this.snapshotSequence) return true;
    this.lastSequence = Math.max(this.lastSequence, v.sequence);
    return false;
  }

  // ---------- derived cards ----------

  childrenByParent() {
    const map = new Map();
    for (const t of this.threadMap.values()) {
      const parent = t.lineage?.relationshipToParent === 'subagent' && t.lineage.parentThreadId;
      if (!parent) continue;
      if (!map.has(parent)) map.set(parent, []);
      map.get(parent).push(t);
    }
    return map;
  }

  threads() {
    const now = Date.now();
    const kids = this.childrenByParent();
    const out = [];
    for (const t of this.threadMap.values()) {
      if (t.lineage?.relationshipToParent === 'subagent') continue; // rolled into the parent
      if (t.deletedAt || t.archivedAt) continue;
      out.push(this.card(t, kids.get(t.id) || [], now));
    }
    return out;
  }

  card(t, children, now) {
    const project = this.projects.get(t.projectId);
    const runStatus = t.activityRunStatus || t.status;
    const pending = [t, ...children].map((x) => x.pendingRuntimeRequest)
      .find((r) => r && r.kind !== 'auth_refresh');
    const childWorking = children.some((c) => WORKING.has(c.activityRunStatus || c.status));
    const completedAt = ms(t.latestRunCompletedAt);
    const unseen = completedAt > ms(t.lastVisitedAt);
    const settled = !!t.settledAt && t.settledOverride !== 'active';
    const snoozed = ms(t.snoozedUntil) > now;

    let status;
    let note = '';
    if (pending) {
      status = 'needs-input';
      note = REQUEST_LABEL[pending.kind] || pending.kind;
    } else if (t.pendingGuestMessageCount > 0) {
      status = 'needs-input';
      note = 'guest message';
    } else if (WORKING.has(runStatus) || childWorking) {
      status = 'working';
      if (t.blockedOnThreadWait) note = 'waiting on another thread';
      else if (t.runningSubagentCount > 0) note = `${t.runningSubagentCount} subagent${t.runningSubagentCount > 1 ? 's' : ''}`;
    } else if (t.lastErrorClass === 'usage_limit') {
      status = 'failed';
      note = 'usage limit';
    } else if (FAILED.has(runStatus)) {
      status = 'failed';
      note = t.lastError ? String(t.lastError).split('\n')[0].slice(0, 80) : '';
    } else if (unseen) {
      status = 'done';
    } else {
      status = 'idle';
    }

    const instance = t.modelSelection?.instanceId || t.providerInstanceId || '';
    const lastActivity = Math.max(
      ms(t.activityRunStartedAt), ms(t.latestRunCompletedAt), ms(t.latestRunStartedAt),
      ms(t.latestUserMessageAt), ms(t.updatedAt),
    );
    return {
      key: `t3:${t.id}`,
      title: t.title || 'Untitled thread',
      project: project?.title || null,
      // T3 labels a thread with its repo (owner/name) when it knows one.
      projectLabel: project?.repositoryIdentity?.displayName || project?.title || null,
      projectId: t.projectId || null,
      workspaceRoot: project?.workspaceRoot || null,
      cwd: t.worktreePath || project?.workspaceRoot || null,
      branch: t.branch || null,
      provider: PROVIDER_LABEL[instance] || instance || 'agent',
      model: t.modelSelection?.model || null,
      status,
      note,
      settled: settled || snoozed,
      pinned: !!t.pinnedAt,
      lastActivity,
      startedAt: ms(t.activityRunStartedAt) || ms(t.latestRunStartedAt),
      pullRequest: t.branchPullRequest || null,
    };
  }

  threadLink(id) {
    if (!this.environmentId || !this.threadMap.has(id)) return null;
    return `t3code://threads/${encodeURIComponent(this.environmentId)}/${encodeURIComponent(id)}`;
  }
}

module.exports = function createT3Source() {
  return new T3Source();
};
