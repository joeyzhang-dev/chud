// T3 Code as chud's only source of truth.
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
const PORT_POLL_MS = 5000;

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
  constructor({ userDataDir, onState, onTurnEnded, icons }) {
    this.icons = icons || null; // ProjectIcons
    this.tokenFile = path.join(userDataDir, 't3-token.json');
    this.onState = onState || (() => {});
    this.onTurnEnded = onTurnEnded || (() => {});
    this.threads = new Map(); // id -> ThreadShell
    this.projects = new Map(); // id -> ProjectShell
    this.ports = new Map(); // thread id -> [{port, cmd}]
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
    this.prevStatus = new Map(); // id -> last derived status, for turn-end sounds
  }

  start() {
    this.connect();
    setInterval(() => this.heartbeat(), PING_MS);
    setInterval(() => this.emit(), 15000); // relative times
    setInterval(() => this.pollPorts(), PORT_POLL_MS);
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
          this.threads.clear();
          this.projects.clear();
          this.snapshotSequence = s.snapshotSequence || 0;
          this.lastSequence = this.snapshotSequence;
        }
        for (const p of s.projects || []) this.projects.set(p.id, { ...this.projects.get(p.id), ...p });
        for (const t of s.threads || []) this.threads.set(t.id, t);
        if (!refreshOnly && !this.synced) this.primeStatuses();
        return true;
      }
      case 'synchronized':
        this.synced = true;
        this.backoff = 1000;
        this.setConn('live');
        return true;
      case 'thread.updated':
        if (this.stale(v)) return false;
        this.threads.set(v.thread.id, v.thread);
        return true;
      case 'thread.removed':
        if (this.stale(v)) return false;
        return this.threads.delete(v.threadId);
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

  // Seed transition tracking from the first snapshot so connecting doesn't
  // play a sound for every thread that finished before chud started.
  primeStatuses() {
    for (const s of this.cards()) this.prevStatus.set(s.key, s.status);
  }

  // ---------- derived cards ----------

  childrenByParent() {
    const map = new Map();
    for (const t of this.threads.values()) {
      const parent = t.lineage?.relationshipToParent === 'subagent' && t.lineage.parentThreadId;
      if (!parent) continue;
      if (!map.has(parent)) map.set(parent, []);
      map.get(parent).push(t);
    }
    return map;
  }

  cards() {
    const now = Date.now();
    const kids = this.childrenByParent();
    const out = [];
    for (const t of this.threads.values()) {
      if (t.lineage?.relationshipToParent === 'subagent') continue; // rolled into the parent
      if (t.deletedAt || t.archivedAt) continue;
      out.push(this.card(t, kids.get(t.id) || [], now));
    }
    const rank = { 'needs-input': 0, working: 1, failed: 2, done: 3, idle: 4 };
    out.sort((a, b) => (rank[a.status] - rank[b.status]) || (b.lastActivity - a.lastActivity)
      || a.key.localeCompare(b.key));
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
      key: t.id,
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
      ports: this.ports.get(t.id) || [],
      pullRequest: t.branchPullRequest || null,
    };
  }

  getState() {
    const sessions = this.cards();
    // Turn ended (working → anything else) or a thread started needing you:
    // the main process plays the sound and the notch peeks the thread.
    const events = [];
    for (const s of sessions) {
      const prev = this.prevStatus.get(s.key);
      if (prev && prev !== s.status && (prev === 'working' || s.status === 'needs-input')) {
        const kind = s.status === 'needs-input' || s.status === 'failed' ? s.status : 'finished';
        events.push({ kind, card: s });
      }
      this.prevStatus.set(s.key, s.status);
    }
    if (events.length && this.synced) this.onTurnEnded(events);
    const icons = {};
    if (this.icons) {
      const all = [...this.projects.values()];
      for (const s of sessions) {
        if (s.projectId && !(s.projectId in icons)) icons[s.projectId] = this.icons.iconFor(this.projects.get(s.projectId), all);
      }
    }
    return { sessions, icons, connection: this.conn, updatedAt: Date.now() };
  }

  emit() {
    this.onState(this.getState());
  }

  threadLink(id) {
    if (!this.environmentId || !this.threads.has(id)) return null;
    return `t3code://threads/${encodeURIComponent(this.environmentId)}/${encodeURIComponent(id)}`;
  }

  // ---------- localhost ports owned by a thread's checkout ----------

  pollPorts() {
    if (this.portsBusy || !this.threads.size) return;
    this.portsBusy = true;
    listeningProcesses().then((rows) => {
      const next = new Map();
      const roots = [];
      for (const t of this.threads.values()) {
        if (t.lineage?.relationshipToParent === 'subagent') continue;
        const root = t.worktreePath || this.projects.get(t.projectId)?.workspaceRoot;
        if (root && root !== '/' && root !== os.homedir()) roots.push([t.id, root]);
      }
      for (const r of rows) {
        if (!r.cwd || r.cwd === '/' || r.port === Number(new URL(this.origin || 'http://x:0').port)) continue;
        // Most specific root wins, so a worktree's dev server isn't also
        // credited to every thread working in the main checkout.
        let best = 0;
        const owners = [];
        for (const [id, root] of roots) {
          if (r.cwd !== root && !r.cwd.startsWith(root + '/')) continue;
          if (root.length > best) { best = root.length; owners.length = 0; }
          if (root.length === best) owners.push(id);
        }
        for (const id of owners) {
          const list = next.get(id) || [];
          if (!list.some((p) => p.port === r.port)) list.push({ port: r.port, cmd: r.cmd });
          next.set(id, list);
        }
      }
      for (const list of next.values()) list.sort((a, b) => a.port - b.port);
      const changed = JSON.stringify([...next]) !== JSON.stringify([...this.ports]);
      this.ports = next;
      if (changed) this.emit();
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

module.exports = { T3Source };
