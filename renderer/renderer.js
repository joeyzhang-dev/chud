// chud's island. It lives in the notch by default, or docked anywhere on a
// screen edge (press, drag, let go). Three shapes:
//   collapsed – hugs the notch (or a small tab/pill on other edges); wings show
//               working / needs-you at a glance
//   peek      – a live activity that drops out when a thread finishes or needs you
//   open      – hover (or the hotkey) to unfold every current thread
const $ = (id) => document.getElementById(id);
const island = $('island');

let state = { sessions: [], connection: { state: 'connecting' } };
let lastSettings = {};
let geom = { edge: 'top', notch: { width: 185, height: 32 }, barH: 32, anchorX: 280, anchorY: 0, canvasW: 560, canvasH: 540 };
let mode = 'collapsed'; // collapsed | peek | open
let keyboardMode = false; // opened by the hotkey: stays open until Esc / blur
let showSettled = false;
let density = 'compact'; // compact | cozy | comfortable: how much the resting island shows
let rowStyle = 'detailed'; // detailed | list | grid: how threads look in the open island
let orbState = 'solving'; // which thinking orb means "working"
let sel = -1;

const OPEN_W = 500;
const WING_W = 58;
const PEEK_W = 420;
const PEEK_H = 62;
const TAB_W = 34; // side docks: the collapsed vertical tab
const TAB_H = 86;
const EDGE_GAP = 10; // keep the open island this far from the canvas sides
const HOVER_OPEN_MS = 110;
const LEAVE_CLOSE_MS = 320;

// lucide circle-check / circle-alert (ISC), drawn on a 24-unit grid so the
// mark is optically centred in its ring at any size.
const CHECK_SVG = '<svg class="check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9.75"/><path d="m8.25 12.25 2.5 2.5 5-5"/></svg>';
const ALERT_SVG = '<svg class="bang" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9.75"/><path d="M12 7.75v5"/><path d="M12 16.25h.01"/></svg>';

const TINT = { working: '#7dd3fc', 'needs-input': '#fcd34d' };
// Orb colours to pick from (Settings → Thinking orb); amber is left out
// because it means "needs you".
const ORB_COLORS = [
  ['#7dd3fc', 'Sky'], ['#6ee7b7', 'Mint'], ['#bef264', 'Lime'], ['#f9a8d4', 'Pink'],
  ['#c4b5fd', 'Violet'], ['#fca5a5', 'Coral'], ['#f4f4f5', 'White'],
];
const HEX = /^#[0-9a-f]{6}$/i;

// Status marks. Live states get a thinking orb (your pick for working, a
// listening orb for "needs you"); settled ones get a crisp icon.
function glyph(status, px = 14) {
  // Orbs are dot fields: below ~17px the dots smear, so they get a floor.
  const orbPx = Math.max(px, 17);
  if (status === 'working') return Orbs.html(orbState, orbPx, TINT.working);
  if (status === 'needs-input') return Orbs.html('listening', orbPx, TINT['needs-input']);
  if (status === 'failed') return ALERT_SVG;
  if (status === 'done') return CHECK_SVG;
  return '';
}

// T3's wording: approvals and questions read differently.
function statusLabel(s) {
  if (s.status === 'needs-input') {
    if (s.note === 'question') return 'Awaiting input';
    if (s.note === 'guest message') return 'Guest request';
    return 'Approval';
  }
  return { working: 'Working', failed: 'Failed', done: 'Done' }[s.status] || '';
}

// claude-opus-5-5 → Opus 5.5 · gpt-5.5 → GPT-5.5
function modelLabel(m) {
  if (!m) return '';
  const parts = String(m).replace(/^claude-/, '').split('-');
  if (/^gpt$/i.test(parts[0])) return 'GPT-' + parts.slice(1).join('.');
  const name = parts.filter((x) => !/^\d+$/.test(x));
  const ver = parts.filter((x) => /^\d+$/.test(x)).join('.');
  return [name.map((x) => x[0].toUpperCase() + x.slice(1)).join(' '), ver].filter(Boolean).join(' ');
}

function logoHtml(provider, cls = '') {
  const svg = LOGOS[provider];
  if (svg) return `<span class="logo ${cls}" title="${esc(provider)}">${svg}</span>`;
  return `<span class="logo letter ${cls}" title="${esc(provider)}">${esc((provider || '?')[0].toUpperCase())}</span>`;
}

// The project's icon the way T3's sidebar shows it (resolved in the main process).
function iconHtml(s, lg = false) {
  const i = (state.icons || {})[s.iconKey || s.projectId];
  const c = lg ? ' lg' : '';
  if (!i || i.kind === 'lucide') {
    return `<span class="picon lucide${c}" style="color:${i?.color || '#9ca3af'}">${NO_PROJECT_SVG}</span>`;
  }
  if (i.kind === 'image') return `<span class="picon${c}"><img src="${esc(i.src)}" alt=""></span>`;
  if (i.kind === 'emoji') return `<span class="picon emoji${c}">${esc(i.emoji)}</span>`;
  return `<span class="picon mono${c}" style="color:${esc(i.color)}">${esc(i.text)}</span>`;
}

function esc(s) {
  const d = document.createElement('span');
  d.textContent = s == null ? '' : String(s);
  return d.innerHTML;
}

function timeAgo(ts) {
  if (!ts) return '';
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return `${Math.floor(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

// T3 settles a thread once you're done with it; settled threads go behind the
// toggle unless they come back to life.
const isCurrent = (s) => s.status === 'working' || s.status === 'needs-input' || !s.settled;
const sessions = () => state.sessions || [];
const countBy = (st) => sessions().filter((s) => s.status === st).length;

// ---------- shape: a spring, not a CSS transition ----------
//
// Width, height, the centre along the edge and the corner radius each ride a
// damped spring. Retargeting mid-flight keeps the current velocity, so a hover
// that changes its mind bends the motion instead of restarting it — that's
// what makes Dynamic-Island motion feel physical.

// Each property gets its own spring (k = stiffness, c = damping), so the
// shape doesn't scale uniformly: opening, the width leads and the height drops
// in a beat later with a touch of bounce; closing, the height tucks up first
// and the width follows. That stagger is most of the Dynamic Island feel.
const sp = (k, c) => ({ k, c });
const springs = (w, h, pos, r) => ({ w, h, cx: pos, cy: pos, r });
const SPRING = {
  open: springs(sp(420, 33), sp(250, 23), sp(380, 36), sp(300, 30)),
  peek: springs(sp(380, 28), sp(270, 21), sp(380, 36), sp(300, 28)),
  close: springs(sp(320, 34), sp(520, 45), sp(420, 40), sp(420, 40)),
  // settings ↔ list: a softer morph between two open shapes
  morph: springs(sp(300, 30), sp(230, 26), sp(300, 30), sp(300, 30)),
  drag: springs(sp(700, 52), sp(700, 52), sp(700, 52), sp(700, 52)),
};
let morphing = false;
const KEYS = ['w', 'h', 'cx', 'cy', 'r'];
const anim = Object.fromEntries(KEYS.map((k) => [k, { x: 0, v: 0, t: 0 }]));
let animReady = false;
let springCfg = SPRING.close;
let rafId = 0;
let lastFrame = 0;

function retarget(target, cfg, jump) {
  springCfg = cfg;
  for (const k of KEYS) {
    anim[k].t = target[k];
    if (jump || !animReady) { anim[k].x = target[k]; anim[k].v = 0; }
  }
  animReady = true;
  if (jump) paint();
  if (!rafId) { lastFrame = performance.now(); rafId = requestAnimationFrame(step); }
}

function step(now) {
  const dt = Math.min(0.034, Math.max(0.001, (now - lastFrame) / 1000));
  lastFrame = now;
  const n = 4; // sub-steps keep stiff springs stable at 60 and 120 Hz
  const h = dt / n;
  let moving = false;
  for (const k of KEYS) {
    const s = anim[k];
    const { k: stiff, c: damp } = springCfg[k];
    for (let i = 0; i < n; i++) {
      const a = -stiff * (s.x - s.t) - damp * s.v;
      s.v += a * h;
      s.x += s.v * h;
    }
    if (Math.abs(s.x - s.t) < 0.04 && Math.abs(s.v) < 0.04) { s.x = s.t; s.v = 0; } else moving = true;
  }
  paint();
  if (moving) rafId = requestAnimationFrame(step);
  else { rafId = 0; settled(); }
}

function paint() {
  const w = Math.max(0, anim.w.x);
  const h = Math.max(0, anim.h.x);
  const { edge, canvasW, canvasH } = geom;
  let left;
  let top;
  if (edge === 'left') { left = 0; top = anim.cy.x - h / 2; }
  else if (edge === 'right') { left = canvasW - w; top = anim.cy.x - h / 2; }
  else if (edge === 'bottom') { left = anim.cx.x - w / 2; top = canvasH - h; }
  else { left = anim.cx.x - w / 2; top = 0; }
  island.style.width = `${w}px`;
  island.style.height = `${h}px`;
  island.style.left = `${left}px`;
  island.style.top = `${top}px`;
  island.style.setProperty('--r', `${Math.max(0, anim.r.x)}px`);
}

// Once a collapse finishes, drop the body it was hiding.
function settled() {
  if (mode !== 'peek') island.classList.remove('show-peek');
  if (mode !== 'open') island.classList.remove('show-panel');
}

// The open/peek header: beside the camera it must match the notch; anywhere
// else it gets room to breathe so the title sits on the same inset as the rows.
const HEAD_H = 44;
const headH = () => (geom.notch ? geom.barH : HEAD_H);

const hasWings = () => !!($('wing-l').innerHTML || $('wing-r').innerHTML);
const vertical = () => geom.edge === 'left' || geom.edge === 'right';

// Resting styles. Compact is just the wings; Cozy adds the thread that matters
// most right now; Comfortable keeps the top three in view.
const STYLES = {
  cozy: { rows: 1, w: { notch: 380, edge: 350, side: 270 } },
  comfortable: { rows: 3, w: { notch: 420, edge: 390, side: 300 } },
};
let restCount = 0;

function restWidth() {
  const st = STYLES[density];
  return geom.notch ? st.w.notch : vertical() ? st.w.side : st.w.edge;
}

function targetShape() {
  const { barH } = geom;
  const camW = geom.notch ? geom.notch.width : 0;
  if (mode === 'open') return { w: OPEN_W, h: headH() + $('body').offsetHeight, r: 24 };
  if (mode === 'peek') return { w: Math.max(PEEK_W, camW + 160), h: headH() + PEEK_H, r: 22 };
  if (restCount) return { w: restWidth(), h: barH + $('rest').offsetHeight, r: 18 };
  if (vertical()) return hasWings() ? { w: TAB_W, h: TAB_H, r: 14 } : { w: 6, h: 54, r: 3 };
  if (geom.notch) return { w: camW + (hasWings() ? WING_W * 2 : 0), h: barH, r: 10 };
  return hasWings() ? { w: WING_W * 2 + 6, h: barH, r: 13 } : { w: 62, h: 6, r: 3 };
}

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi));

function layout(jump = false) {
  // The resting rows keep a fixed width for the current dock, so they're
  // revealed rather than reflowed as the island grows.
  if (STYLES[density]) document.documentElement.style.setProperty('--rest-w', `${restWidth()}px`);
  const t = targetShape();
  const { canvasW, canvasH, anchorX, anchorY } = geom;
  t.cx = clamp(anchorX, t.w / 2 + EDGE_GAP, canvasW - t.w / 2 - EDGE_GAP);
  t.cy = clamp(anchorY, t.h / 2 + EDGE_GAP, canvasH - t.h / 2 - EDGE_GAP);
  const collapsed = mode === 'collapsed';
  island.classList.toggle('resting', collapsed && restCount > 0);
  island.classList.toggle('tab', collapsed && vertical() && hasWings() && !restCount);
  island.classList.toggle('handle', collapsed && !geom.notch && !hasWings());
  // In the notch with nothing to say: exactly notch-sized, invisible.
  island.classList.toggle('bare', collapsed && !!geom.notch && !hasWings());
  const cfg = dragging ? SPRING.drag : morphing && mode === 'open' ? SPRING.morph
    : mode === 'open' ? SPRING.open : mode === 'peek' ? SPRING.peek : SPRING.close;
  retarget(t, cfg, jump);
}

function setMode(next) {
  if (next === mode) return;
  mode = next;
  island.classList.toggle('peek', mode === 'peek');
  island.classList.toggle('open', mode === 'open');
  if (mode === 'peek') island.classList.add('show-peek');
  if (mode === 'open') {
    island.classList.remove('show-peek');
    island.classList.add('show-panel', 'entering');
    clearTimeout(setMode.enterTimer);
    setMode.enterTimer = setTimeout(() => island.classList.remove('entering'), 900);
  }
  if (mode === 'peek') island.classList.remove('show-panel');
  document.documentElement.style.setProperty('--body-w', `${mode === 'peek' ? Math.max(PEEK_W, (geom.notch?.width || 0) + 160) : OPEN_W}px`);
  window.hud.setExpanded(mode !== 'collapsed');
  if (mode !== 'open') { sel = -1; closeSettings(); }
  layout();
}

function applyGeometry(g) {
  const jump = g.jump || !animReady;
  geom = {
    edge: g.edge || 'top',
    notch: g.notch || null,
    barH: g.barHeight || 32,
    anchorX: g.anchorX,
    anchorY: g.anchorY,
    canvasW: g.canvasW,
    canvasH: g.canvasH,
  };
  island.dataset.edge = geom.edge;
  // In the notch the island must stay pure black or the camera cutout shows.
  island.classList.toggle('in-notch', !!geom.notch);
  const root = document.documentElement.style;
  root.setProperty('--cam-w', `${geom.notch ? geom.notch.width : 0}px`);
  root.setProperty('--bar-h', `${geom.barH}px`);
  root.setProperty('--head-h', `${headH()}px`);
  layout(jump);
}

// ---------- collapsed wings ----------

// Left wing: the agents at work (their marks turn while they run). Right wing:
// where things stand — a spinner, a count that needs you, or a check.
function renderWings() {
  const all = sessions();
  const working = all.filter((s) => s.status === 'working');
  const needs = all.filter((s) => s.status === 'needs-input');
  const done = all.filter((s) => s.status === 'done');
  const failed = all.filter((s) => s.status === 'failed' && isCurrent(s));
  const active = [...needs, ...working];
  let left = '';
  let right = '';
  if (active.length) {
    const providers = [...new Set(active.map((s) => s.provider))].slice(0, 2);
    left = `<span class="logos">${providers.map((p) =>
      logoHtml(p, working.some((s) => s.provider === p) ? 'spinning' : '')).join('')}</span>`;
  } else if (done.length) {
    left = iconHtml(done[0]);
  } else if (failed.length) {
    left = iconHtml(failed[0]);
  }
  if (needs.length) right = `${glyph('needs-input', 20)}<span class="count needs-input">${needs.length}</span>`;
  else if (working.length) right = `${glyph('working', 20)}${working.length > 1 ? `<span class="count working">${working.length}</span>` : ''}`;
  else if (done.length) right = `<span class="done">${CHECK_SVG}</span>${done.length > 1 ? `<span class="count done">${done.length}</span>` : ''}`;
  else if (failed.length) right = `<span class="failed">${ALERT_SVG}</span>`;
  // Cozy / Comfortable with nothing live: label the bar so the rows below it
  // don't hang under an empty strip.
  const open = all.filter(isCurrent).length;
  if (!left && !right && density !== 'compact' && open) left = `<span class="rest-label">${open} open</span>`;
  $('wing-l').innerHTML = left;
  $('wing-r').innerHTML = right;
  // The header's own orb: thinking while anything runs, breathing otherwise.
  const live = working.length + needs.length;
  const want = live ? `${orbState}:live` : 'breathing:idle';
  if ($('brand-orb').dataset.want !== want) {
    $('brand-orb').dataset.want = want;
    $('brand-orb').innerHTML = live ? Orbs.html(orbState, 18, '#f4f4f5') : Orbs.html('breathing', 18, '#71717a');
  }
  const title = [needs.length && `${needs.length} need you`, working.length && `${working.length} working`,
    done.length && `${done.length} done`].filter(Boolean).join(' · ');
  island.title = mode === 'collapsed' ? title : '';
}

// ---------- open list ----------

function pillHtml(s) {
  if (s.status === 'idle') return `<span class="pill idle">${timeAgo(s.lastActivity)}</span>`;
  const elapsed = s.status === 'working' && s.startedAt ? `<span class="idle">${timeAgo(s.startedAt)}</span>` : '';
  const label = s.status === 'working' ? `<span class="shimmer">${statusLabel(s)}</span>` : statusLabel(s);
  return `<span class="pill ${s.status}">${glyph(s.status)}${label}${elapsed}</span>`;
}

// Dev servers a thread is running: a live dot and the port, nothing else.
// Two at most; the rest fold into "+n" until you ask for them.
const ARROW_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7"/><path d="M8 7h9v9"/></svg>';
const openPorts = new Set(); // card keys showing every port
function portsHtml(s) {
  const list = s.ports || [];
  if (!list.length) return '';
  const shown = openPorts.has(s.key) ? list : list.slice(0, 2);
  const chips = shown.map((p) =>
    `<button type="button" class="port" data-port="${p.port}" title="open localhost:${p.port} · ${esc(p.cmd)}"><i></i><span>${p.port}</span>${ARROW_SVG}</button>`).join('');
  const more = list.length - shown.length;
  return `<span class="ports">${chips}${more ? `<button type="button" class="port more" data-more="${esc(s.key)}" title="${list.slice(2).map((p) => p.port).join(', ')}">+${more}</button>` : ''}</span>`;
}

// One thread, laid out like a row in T3's sidebar:
//   [icon] owner/repo                     ◌ Working 3m
//   Thread title
//   note · ⎇ branch · model        :3000  [agent]
// List: one dense line per thread.
//   [icon] Thread title ……………… ◌ Working 3m [agent]
function lineHtml(s, i) {
  return `
    <div class="card line${isCurrent(s) ? '' : ' settled'}" style="--i:${Math.min(i, 12)}" data-key="${esc(s.key)}" title="${esc(s.projectLabel || 'No project')} · open in T3 Code">
      ${iconHtml(s)}<span class="title">${esc(s.title)}</span>${pillHtml(s)}${logoHtml(s.provider, 'sm' + (s.status === 'working' ? ' spinning' : ''))}
    </div>`;
}

// Grid: two-up tiles.
//   [icon]          [agent]
//   Thread title over
//   two lines
//   ◌ Working 3m
//   owner/repo
function tileHtml(s, i) {
  return `
    <div class="card tile${isCurrent(s) ? '' : ' settled'}" style="--i:${Math.min(i, 12)}" data-key="${esc(s.key)}" title="Open in T3 Code">
      <div class="t1">${iconHtml(s, true)}<span class="gap"></span>${logoHtml(s.provider, 'sm' + (s.status === 'working' ? ' spinning' : ''))}</div>
      <div class="title">${esc(s.title)}</div>
      <div class="t3">${pillHtml(s)}</div>
      <div class="repo">${esc(s.projectLabel || 'No project')}</div>
    </div>`;
}

function cardHtml(s, i = 0) {
  if (rowStyle === 'list') return lineHtml(s, i);
  if (rowStyle === 'grid') return tileHtml(s, i);
  const meta = [];
  if (s.note) meta.push(`<span class="ell note">${esc(s.note)}</span>`);
  if (s.branch) meta.push(`<span class="ell">⎇ ${esc(s.branch)}</span>`);
  if (s.model) meta.push(`<span class="ell">${esc(modelLabel(s.model))}</span>`);
  const ports = portsHtml(s);
  return `
    <div class="card${isCurrent(s) ? '' : ' settled'}" style="--i:${Math.min(i, 12)}" data-key="${esc(s.key)}" title="Open in T3 Code">
      <div class="r1">${iconHtml(s)}<span class="repo">${esc(s.projectLabel || 'No project')}</span>${pillHtml(s)}</div>
      <div class="title">${esc(s.title)}</div>
      <div class="r3"><span class="meta">${meta.join('<span>·</span>')}</span>${ports}${logoHtml(s.provider, 'sm' + (s.status === 'working' ? ' spinning' : ''))}</div>
    </div>`;
}

const CONN_TEXT = {
  connecting: 'Connecting to T3 Code…',
  reconnecting: 'Reconnecting to T3 Code…',
  offline: 'Not connected to T3 Code',
};

function renderList() {
  const all = sessions();
  const conn = state.connection || {};
  const current = all.filter(isCurrent);
  const settled = all.filter((s) => !isCurrent(s));
  const live = countBy('working') + countBy('needs-input');
  $('count').textContent = live ? `${live} active` : `${current.length} open`;

  const banner = $('conn');
  banner.classList.toggle('hidden', conn.state === 'live');
  banner.classList.toggle('bad', conn.state === 'offline');
  banner.textContent = (CONN_TEXT[conn.state] || '') + (conn.detail && conn.state !== 'live' ? ` · ${conn.detail}` : '');

  let html;
  if (!all.length) {
    html = conn.state === 'live'
      ? '<div class="empty">No threads yet. Start one in T3 Code.</div>'
      : '<div class="empty">Waiting for T3 Code…</div>';
  } else {
    html = current.length ? current.map((s, i) => cardHtml(s, i)).join('') : '<div class="empty">All caught up. Every thread is settled.</div>';
    if (settled.length) {
      html += `<button class="toggle" id="toggle-settled"><span class="chev">${showSettled ? '▾' : '▸'}</span>
        ${showSettled ? 'Hide' : 'Show'} ${settled.length} settled</button>`;
      if (showSettled) html += settled.map((s, i) => cardHtml(s, current.length + i)).join('');
    }
  }
  $('list').className = `rows-${rowStyle}`;
  $('list').innerHTML = html;
  applySel();
}

// ---------- resting rows (Cozy / Comfortable) ----------

function miniStatus(s) {
  if (s.status === 'idle') return `<span class="pill idle">${timeAgo(s.lastActivity)}</span>`;
  const label = s.status === 'working' ? timeAgo(s.startedAt || s.lastActivity) : statusLabel(s);
  return `<span class="pill ${s.status}">${glyph(s.status)}${esc(label)}</span>`;
}

function renderRest() {
  const st = STYLES[density];
  // Threads arrive ranked (needs you, working, failed, done, then most recent),
  // so this is "what matters now", topped up with recent open threads when
  // nothing is happening.
  const rows = st ? sessions().filter(isCurrent).slice(0, st.rows) : [];
  restCount = rows.length;
  island.classList.toggle('comfortable', density === 'comfortable');
  $('rest').innerHTML = rows.map((s) => `
    <div class="mini" data-key="${esc(s.key)}" title="Open in T3 Code">
      ${iconHtml(s)}<span class="t">${esc(s.title)}</span>${miniStatus(s)}${logoHtml(s.provider, 'sm' + (s.status === 'working' ? ' spinning' : ''))}
    </div>`).join('');
}

// ---------- sources (Settings) ----------

const SOURCE_MARK = { t3: 't3', 'claude-code': 'claude', codex: 'codex', copilot: 'copilot', gemini: 'gemini' };
const SOURCE_STATE = { live: 'Connected', connecting: 'Connecting…', offline: 'Not connected', unavailable: 'Not installed', off: 'Off' };

function renderSources() {
  const list = state.sources || [];
  const html = list.map((src) => {
    const st = src.enabled ? (src.state || 'offline') : 'off';
    const detail = st === 'offline' && src.detail ? ` · ${esc(src.detail)}` : '';
    return `
      <div class="row src" data-id="${esc(src.id)}">
        ${logoHtml(SOURCE_MARK[src.id] || src.id, 'src-mark')}
        <div class="rl"><div class="rt">${esc(src.name)}${src.plugin ? ' <span class="tag">plugin</span>' : ''}</div>
          <div class="rs"><span class="src-dot ${st}"></span>${SOURCE_STATE[st] || st}${detail}</div></div>
        <label class="switch"><input type="checkbox" data-src="${esc(src.id)}" ${src.enabled ? 'checked' : ''}><span></span></label>
      </div>`;
  }).join('');
  if ($('sources').dataset.html !== html) { $('sources').dataset.html = html; $('sources').innerHTML = html || '<div class="row"><div class="rs">No sources found.</div></div>'; }
}

// ---------- themes ----------

let themeList = [];
let themeId = 'midnight';
let appliedTokens = [];

function applyTheme() {
  const theme = themeList.find((t) => t.id === themeId) || themeList[0];
  const root = document.documentElement.style;
  for (const k of appliedTokens) root.removeProperty(k);
  appliedTokens = [];
  for (const [k, v] of Object.entries(theme?.tokens || {})) { root.setProperty(k, v); appliedTokens.push(k); }
  document.querySelectorAll('#themes .theme-card').forEach((c) => c.classList.toggle('on', c.dataset.v === (theme?.id || '')));
}

function themeCardHtml(t) {
  const v = (k, d) => t.tokens[k] || d;
  return `
    <button type="button" class="theme-card" data-v="${esc(t.id)}" title="${esc(t.description || t.name)}">
      <div class="th-pv" style="--t-ink:${esc(v('--ink', '#000'))};--t-fg:${esc(v('--fg', '#f4f4f5'))};--t-fg2:${esc(v('--fg2', '#a1a1aa'))};--t-needs:${esc(v('--needs', '#fcd34d'))};--t-done:${esc(v('--done', '#6ee7b7'))};--t-fail:${esc(v('--failed', '#fca5a5'))}">
        <span class="th-row"><i class="d needs"></i><b style="width:58%"></b></span>
        <span class="th-row"><i class="d work"></i><b style="width:44%"></b></span>
        <span class="th-row"><i class="d done"></i><b style="width:52%"></b></span>
      </div>
      <div class="st-name">${esc(t.name)}</div><div class="st-sub">${esc(t.builtin ? 'Built in' : t.author ? `by ${t.author}` : 'Yours')}</div>
    </button>`;
}

async function loadThemes() {
  try { themeList = (await window.hud.listThemes()) || []; } catch { themeList = []; }
  $('themes').innerHTML = themeList.map(themeCardHtml).join('');
  applyTheme();
}

async function openGallery() {
  const box = $('gallery');
  box.classList.add('open');
  box.innerHTML = '<div class="rs gal-msg">Loading the community gallery…</div>';
  try {
    const g = await window.hud.gallery();
    const items = g.themes.map((t) => `
      <div class="row gal">
        <div class="rl"><div class="rt">${esc(t.name)}</div><div class="rs">${esc(t.description || '')}${t.author ? ` · by ${esc(t.author)}` : ''}</div></div>
        <button type="button" class="chip gal-get" data-url="${esc(t.url)}" ${t.installed ? 'disabled' : ''}>${t.installed ? 'Installed' : 'Get'}</button>
      </div>`).join('');
    box.innerHTML = items || '<div class="rs gal-msg">No community themes yet. Be the first: see docs/themes.md.</div>';
  } catch (e) {
    box.innerHTML = `<div class="rs gal-msg">Couldn’t reach the gallery. ${esc(e.message || '')}</div>`;
  }
}

function render() {
  renderWings();
  renderSources();
  renderRest();
  renderList();
  layout();
}

// ---------- peek (live activity) ----------

const peekQueue = [];
let peekTimer = null;
let peeking = null;

function enqueuePeek(events) {
  for (const e of events) {
    const i = peekQueue.findIndex((q) => q.card.key === e.card.key);
    if (i >= 0) peekQueue.splice(i, 1);
    peekQueue.push(e);
  }
  if (mode === 'collapsed') nextPeek();
}

function nextPeek() {
  clearTimeout(peekTimer);
  if (mode === 'open') { peekQueue.length = 0; return; }
  const e = peekQueue.shift();
  if (!e) { peeking = null; if (mode === 'peek') setMode('collapsed'); return; }
  peeking = e;
  const c = e.card;
  const label = e.kind === 'finished' ? 'Done' : e.kind === 'failed' ? 'Failed' : statusLabel(c);
  const cls = e.kind === 'finished' ? 'done' : e.kind;
  $('peek-icon').innerHTML = iconHtml(c, true);
  $('peek-title').textContent = c.title;
  $('peek-sub').innerHTML = `<span class="${cls}">${glyph(cls)}</span><span class="lbl ${cls}">${label}</span>`
    + `<span class="repo">· ${esc(c.projectLabel || 'No project')}</span>`;
  $('peek-logo').innerHTML = logoHtml(c.provider, 'peek-logo');
  setMode('peek');
  peekTimer = setTimeout(() => { if (!hovering) nextPeek(); }, e.kind === 'needs-input' ? 7000 : 4200);
}

$('peek').addEventListener('click', (ev) => {
  ev.stopPropagation();
  if (peeking) window.hud.focusSession(peeking.card.key);
  peekQueue.length = 0;
  peeking = null;
  setMode('collapsed');
});

// ---------- hover + click-through ----------

let hovering = false;
let interactive = false;
let hoverTimer = null;
let leaveTimer = null;
let recording = false; // a hotkey field is capturing keys
let holdOpen = false; // the colour picker's eyedropper is out

function insideIsland(x, y) {
  const r = island.getBoundingClientRect();
  const m = island.classList.contains('handle') ? 16 : 9; // the idle handle is thin; be generous
  return x >= r.left - m && x <= r.right + m && y >= r.top - m && y <= r.bottom + m;
}

function setHover(inside) {
  if (dragging || press) return; // a press owns the pointer until it ends
  if (inside !== interactive) {
    interactive = inside;
    window.hud.setInteractive(inside);
  }
  if (inside === hovering) return;
  hovering = inside;
  clearTimeout(hoverTimer);
  clearTimeout(leaveTimer);
  if (inside) {
    // A peek waits a beat longer, so brushing past it doesn't unfold everything.
    // A peek or a resting row waits a beat longer, so brushing past (or reaching
    // for a row) doesn't unfold everything.
    const wait = mode === 'peek' || restCount ? 300 : HOVER_OPEN_MS;
    hoverTimer = setTimeout(() => { clearTimeout(peekTimer); setMode('open'); }, wait);
  } else if (!keyboardMode && !recording && !holdOpen) {
    leaveTimer = setTimeout(() => collapse(), LEAVE_CLOSE_MS);
  }
}

function collapse() {
  keyboardMode = false;
  setMode('collapsed');
  if (peekQueue.length) setTimeout(nextPeek, 350);
}

// ---------- drag to dock ----------
//
// Press and drag the island anywhere: it sticks to the nearest screen edge as
// you move (the main process follows the cursor and moves the window), and
// stays where you let go. Near the notch it snaps back into it.

let press = null; // { x, y, id }
let dragging = false;
let swallowClick = false;
const NO_DRAG = '.card, .icon-btn, .port, input, button, #settings, #toggle-settled';

island.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || e.target.closest(NO_DRAG)) return;
  // When open, only the header bar is a handle; the list scrolls and clicks.
  if (mode === 'open' && !e.target.closest('.bar')) return;
  press = { x: e.screenX, y: e.screenY, id: e.pointerId };
  island.setPointerCapture(e.pointerId);
  island.classList.add('pressed');
});

island.addEventListener('pointermove', (e) => {
  if (!press || dragging) return;
  if (Math.hypot(e.screenX - press.x, e.screenY - press.y) < 5) return;
  dragging = true;
  clearTimeout(hoverTimer);
  clearTimeout(leaveTimer);
  clearTimeout(peekTimer);
  keyboardMode = false;
  island.classList.remove('pressed');
  island.classList.add('dragging');
  setMode('collapsed');
  window.hud.dragStart();
});

function endPress() {
  if (!press) return;
  press = null;
  island.classList.remove('pressed');
  if (!dragging) return;
  dragging = false;
  swallowClick = true;
  setTimeout(() => { swallowClick = false; }, 60);
  island.classList.remove('dragging');
  window.hud.dragEnd();
  layout();
}
island.addEventListener('pointerup', endPress);
island.addEventListener('pointercancel', endPress);
island.addEventListener('lostpointercapture', endPress);
island.addEventListener('click', (e) => {
  if (swallowClick) { e.stopPropagation(); e.preventDefault(); return; }
  // A click on the collapsed island opens it straight away.
  const mini = mode === 'collapsed' && e.target.closest('.mini');
  if (mini) { e.stopPropagation(); clearTimeout(hoverTimer); window.hud.focusSession(mini.dataset.key); return; }
  if (mode === 'collapsed' && !e.target.closest(NO_DRAG)) { clearTimeout(hoverTimer); setMode('open'); }
}, true);

// With click-through on, the window still receives forwarded mouse moves.
document.addEventListener('mousemove', (e) => setHover(insideIsland(e.clientX, e.clientY)));
document.addEventListener('mouseleave', () => setHover(false));
window.hud.onBlur(() => {
  if (dragging) endPress();
  if (keyboardMode && !hovering) collapse();
});

// ---------- clicks ----------

$('list').addEventListener('click', (e) => {
  const chip = e.target.closest('.port');
  if (chip?.dataset.more) {
    e.stopPropagation();
    openPorts.has(chip.dataset.more) ? openPorts.delete(chip.dataset.more) : openPorts.add(chip.dataset.more);
    renderList();
    return;
  }
  if (chip) { e.stopPropagation(); window.hud.openPort(chip.dataset.port); return; }
  if (e.target.closest('#toggle-settled')) {
    showSettled = !showSettled;
    sel = -1;
    renderList();
    layout();
    return;
  }
  const card = e.target.closest('.card');
  if (!card?.dataset.key) return;
  window.hud.focusSession(card.dataset.key);
  collapse();
});

$('refresh').addEventListener('click', async (e) => {
  const el = e.currentTarget;
  el.classList.add('spin');
  try { await window.hud.refresh(); } finally { setTimeout(() => el.classList.remove('spin'), 720); }
});

function closeSettings() {
  clearTimeout(swapTimer);
  $('settings').classList.add('hidden');
  $('listview').classList.remove('hidden');
  for (const v of [$('settings'), $('listview')]) v.classList.remove('view-out', 'view-in');
  $('gear').classList.remove('active');
}

// List ↔ settings: the outgoing view blurs away, the island morphs to the new
// height on a softer spring, and the incoming view cascades in piece by piece.
let swapTimer = null;
let morphTimer = null;
function swapView(toSettings) {
  const from = toSettings ? $('listview') : $('settings');
  const to = toSettings ? $('settings') : $('listview');
  $('gear').classList.toggle('active', toSettings);
  clearTimeout(swapTimer);
  to.classList.remove('view-out');
  from.classList.remove('view-in');
  from.classList.add('view-out');
  swapTimer = setTimeout(() => {
    from.classList.add('hidden');
    from.classList.remove('view-out');
    morphing = true;
    clearTimeout(morphTimer);
    morphTimer = setTimeout(() => { morphing = false; }, 900);
    to.classList.remove('hidden', 'view-in');
    if (toSettings) to.scrollTop = 0; // always open at the top
    void to.offsetWidth; // restart the cascade
    to.classList.add('view-in');
    if (!toSettings) {
      island.classList.add('entering');
      clearTimeout(setMode.enterTimer);
      setMode.enterTimer = setTimeout(() => island.classList.remove('entering'), 900);
    }
    layout();
  }, 120);
}
$('gear').addEventListener('click', () => swapView($('settings').classList.contains('hidden')));
// Settings sections cascade in order.
[...$('settings').children].forEach((el, i) => el.style.setProperty('--i', Math.min(i, 16)));
$('quit').addEventListener('click', () => window.hud.quit());
$('renotch').addEventListener('click', () => { window.hud.setSettings({ dock: null }); collapse(); });

// Keep the island's height in step with whatever the panel shows.
new ResizeObserver(() => { if (mode === 'open') layout(); }).observe($('body'));

// ---------- keyboard (hotkey flow) ----------

function cards() { return [...document.querySelectorAll('#list .card')]; }

function applySel() {
  cards().forEach((c, i) => c.classList.toggle('selected', i === sel));
  if (sel >= 0) cards()[sel]?.scrollIntoView({ block: 'nearest' });
}

function moveSel(delta) {
  const n = cards().length;
  if (!n) return;
  sel = sel < 0 ? 0 : Math.min(n - 1, Math.max(0, sel + delta));
  applySel();
}

window.hud.onHotkeyFocus(() => {
  keyboardMode = true;
  clearTimeout(peekTimer);
  setMode('open');
  sel = 0;
  applySel();
});
window.hud.onNavClear(() => { sel = -1; applySel(); });
window.hud.onKb((a) => {
  if (mode !== 'open') return;
  if (a === 'settings') $('gear').click();
  else if (a === 'refresh') $('refresh').click();
});

window.addEventListener('keydown', (e) => {
  if (e.target.closest?.('input, .keys')) return; // typing in a field, or recording a shortcut
  if (e.key === 'ArrowDown' || e.key === 'j') { e.preventDefault(); moveSel(1); }
  else if (e.key === 'ArrowUp' || e.key === 'k') { e.preventDefault(); moveSel(-1); }
  else if (e.key === 'Enter' && sel >= 0) {
    e.preventDefault();
    const k = cards()[sel]?.dataset.key;
    if (k) window.hud.focusSession(k);
    collapse();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    collapse();
    window.hud.returnFocus();
  }
});

// ---------- settings ----------

function applySettingsUI(s) {
  lastSettings = s;
  const nextDensity = STYLES[s.density] ? s.density : 'compact';
  document.querySelectorAll('#density .style-card').forEach((b) => b.classList.toggle('on', b.dataset.v === nextDensity));
  const nextOrb = Orbs.STATES.includes(s.orb) ? s.orb : 'solving';
  document.querySelectorAll('#orbpick .orb-pick').forEach((b) => b.classList.toggle('on', b.dataset.v === nextOrb));
  if (nextOrb !== orbState) { orbState = nextOrb; $('brand-orb').dataset.want = ''; }
  // 'rgb' = RGB mode: the working colour cycles through the spectrum.
  const nextTint = s.orbColor === 'rgb' ? 'rgb' : HEX.test(s.orbColor || '') ? s.orbColor.toLowerCase() : '#7dd3fc';
  if (nextTint !== TINT.working) {
    TINT.working = nextTint;
    const root = document.documentElement;
    root.classList.toggle('rgb-mode', nextTint === 'rgb');
    if (nextTint === 'rgb') root.style.removeProperty('--working');
    else root.style.setProperty('--working', nextTint);
    document.querySelectorAll('#orbpick canvas.orb').forEach((c) => { c.dataset.tint = nextTint; });
    $('brand-orb').dataset.want = '';
  }
  const preset = nextTint === 'rgb' || ORB_COLORS.some(([c]) => c === nextTint);
  document.querySelectorAll('#orbtint .tint').forEach((b) => {
    const on = b.classList.contains('custom') ? !preset : b.dataset.v === nextTint;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  });
  $('orbtint').querySelector('.custom').style.setProperty('--c', preset ? 'transparent' : nextTint);
  if (nextTint !== 'rgb') picker.set(nextTint);
  if ((s.theme || 'midnight') !== themeId) { themeId = s.theme || 'midnight'; applyTheme(); }
  const nextRows = ['detailed', 'list', 'grid'].includes(s.rowStyle) ? s.rowStyle : 'detailed';
  document.querySelectorAll('#rowstyle .style-card').forEach((b) => b.classList.toggle('on', b.dataset.v === nextRows));
  if (nextDensity !== density || nextRows !== rowStyle || $('brand-orb').dataset.want === '') {
    density = nextDensity;
    rowStyle = nextRows;
    render();
  }
  $('peek-on').checked = s.peek !== false;
  $('follow').checked = !!s.followDisplay;
  $('done-sound').checked = !!s.doneSound;
  if (document.activeElement !== $('done-vol')) setVolumeUI(s.doneSoundVolume ?? 0.7);
  Sounds.sync(s);
  if (document.activeElement !== $('hotkey')) $('hotkey').innerHTML = capsHtml(s.hotkey);
  if (document.activeElement !== $('toggle-hotkey')) $('toggle-hotkey').innerHTML = capsHtml(s.toggleHotkey);
  const hint = $('hotkey-hint');
  hint.classList.toggle('error', !!s.hotkeyError);
  hint.textContent = s.hotkeyError || 'Works from any app · ↑↓ to move · Enter opens in T3 · Esc closes';
}

const KEY_SYM = { Command: '⌘', Control: '⌃', Alt: '⌥', Shift: '⇧', Space: 'Space', Return: '↩', Tab: '⇥', Up: '↑', Down: '↓', Left: '←', Right: '→' };
function capsHtml(acc) {
  if (!acc) return '<span class="unset">Not set</span>';
  return acc.split('+').map((p) => `<kbd>${esc(KEY_SYM[p] || p)}</kbd>`).join('');
}
function setVolumeUI(v) {
  $('done-vol').value = v;
  $('done-vol').style.setProperty('--p', `${Math.round(v * 100)}%`);
  $('done-vol-v').textContent = `${Math.round(v * 100)}%`;
}
// The style previews wear the real agent marks.
document.querySelectorAll('.pv-logo').forEach((el) => { el.innerHTML = LOGOS[el.dataset.p] || ''; });

// Working-orb picker: every engine state, live, in the working tint.
$('orbpick').innerHTML = Orbs.STATES.map((st) => `
  <button type="button" class="orb-pick" data-v="${st}" title="${st[0].toUpperCase() + st.slice(1)}">
    ${Orbs.html(st, 28, TINT.working)}<span>${st}</span>
  </button>`).join('');
$('orbpick').addEventListener('click', (e) => {
  const b = e.target.closest('.orb-pick');
  if (b) window.hud.setSettings({ orb: b.dataset.v });
});
// Orb colour: presets, RGB mode, and a custom colour from chud's own picker
// (renderer/colorpicker.js), which unfolds inline under the swatches.
$('orbtint').innerHTML = ORB_COLORS.map(([c, name]) =>
  `<button type="button" class="tint" role="radio" data-v="${c}" style="--c:${c}" title="${name}" aria-label="${name}"></button>`).join('')
  + '<button type="button" class="tint rgb" role="radio" data-v="rgb" title="RGB mode" aria-label="RGB mode"></button>'
  + '<button type="button" class="tint custom" role="radio" title="Custom colour" aria-label="Custom colour"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 6v12M6 12h12"/></svg></button>';
const picker = ColorPicker.mount($('picker'), {
  onChange: (hex) => window.hud.setSettings({ orbColor: hex }),
  preview: (hex) => Orbs.html(orbState, 22, hex),
});
function togglePicker(open) {
  $('picker-wrap').classList.toggle('open', open);
  $('orbtint').querySelector('.custom').setAttribute('aria-expanded', String(open));
}
$('orbtint').addEventListener('click', (e) => {
  const b = e.target.closest('.tint');
  if (!b) return;
  if (b.classList.contains('custom')) {
    const open = !$('picker-wrap').classList.contains('open');
    togglePicker(open);
    // Opens on the current colour; nothing changes until you pick.
    if (open && TINT.working !== 'rgb') picker.set(TINT.working);
    return;
  }
  togglePicker(false);
  window.hud.setSettings({ orbColor: b.dataset.v });
});
// The eyedropper roams outside the island; don't fold it away meanwhile.
$('picker').addEventListener('cp-hold', (e) => { holdOpen = e.detail; });
$('sources').addEventListener('change', (e) => {
  const id = e.target.dataset?.src;
  if (!id) return;
  window.hud.setSettings({ sources: { ...(lastSettings.sources || {}), [id]: e.target.checked } });
});
$('themes').addEventListener('click', (e) => {
  const b = e.target.closest('.theme-card');
  if (b) window.hud.setSettings({ theme: b.dataset.v });
});
$('open-themes').addEventListener('click', () => window.hud.openFolder('themes'));
$('open-plugins').addEventListener('click', () => window.hud.openFolder('plugins'));
$('get-themes').addEventListener('click', () => {
  if ($('gallery').classList.contains('open')) { $('gallery').classList.remove('open'); return; }
  openGallery();
});
$('gallery').addEventListener('click', async (e) => {
  const b = e.target.closest('.gal-get');
  if (!b || b.disabled) return;
  b.disabled = true;
  b.textContent = 'Getting…';
  try {
    const t = await window.hud.installTheme(b.dataset.url);
    b.textContent = 'Installed';
    await loadThemes();
    window.hud.setSettings({ theme: t.id });
  } catch (err) {
    b.disabled = false;
    b.textContent = 'Retry';
    b.title = err.message || 'Install failed';
  }
});
window.hud.onThemesChanged(loadThemes);
loadThemes();
$('rowstyle').addEventListener('click', (e) => {
  const b = e.target.closest('.style-card');
  if (b) window.hud.setSettings({ rowStyle: b.dataset.v });
});
$('density').addEventListener('click', (e) => {
  const b = e.target.closest('.style-card');
  if (b) window.hud.setSettings({ density: b.dataset.v });
});
$('peek-on').addEventListener('change', (e) => window.hud.setSettings({ peek: e.target.checked }));
$('follow').addEventListener('change', (e) => window.hud.setSettings({ followDisplay: e.target.checked }));

// ---------- sounds ----------
// One sound per event. Tiles show the real waveform (decoded here, which is
// also how previews play) and light up left to right while they sound.

const Sounds = (() => {
  const BARS = 22;
  const ICON = {
    none: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4.7a.7.7 0 0 0-1.2-.5L6.4 7.6A1.4 1.4 0 0 1 5.4 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.4a1.4 1.4 0 0 1 1 .4l3.4 3.4a.7.7 0 0 0 1.2-.5z"/><path d="m22 9-6 6"/><path d="m16 9 6 6"/></svg>',
    add: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></svg>',
    x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>',
  };
  let ctx = null;
  let ev = 'done';
  let list = { builtin: [], user: [] };
  let chosen = { done: 'glass', attention: 'nudge' };
  let volume = 0.7;
  const cache = new Map(); // id -> Promise<{ buffer, bars }>
  let playing = null; // { id, src, start, dur }

  const audio = () => (ctx ||= new AudioContext());

  function decode(id) {
    if (!cache.has(id)) {
      cache.set(id, (async () => {
        const bytes = await window.hud.soundBytes(id);
        if (!bytes) throw new Error('missing');
        const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        const buffer = await audio().decodeAudioData(ab);
        // Peak per slice, square-rooted so quiet tails still read.
        const data = buffer.getChannelData(0);
        const step = Math.max(1, Math.floor(data.length / BARS));
        const peaks = [];
        for (let b = 0; b < BARS; b++) {
          let p = 0;
          for (let i = b * step, e = Math.min(data.length, i + step); i < e; i += 4) p = Math.max(p, Math.abs(data[i]));
          peaks.push(p);
        }
        const max = Math.max(...peaks) || 1;
        return { buffer, bars: peaks.map((p) => Math.sqrt(p / max)) };
      })());
      cache.get(id).catch(() => cache.delete(id));
    }
    return cache.get(id);
  }

  const barsHtml = (cls, hs) => `<span class="bars ${cls}">${hs.map((h, k) => `<i style="--h:${h.toFixed(3)};--k:${k}"></i>`).join('')}</span>`;
  const IDLE = Array.from({ length: BARS }, (_, k) => 0.18 + 0.1 * Math.sin(k * 0.7));

  function tile(item, n) {
    return `<button type="button" class="snd-tile" data-id="${esc(item.id)}" style="--n:${n}" title="${esc(item.name)}">
      ${item.user ? `<span class="x" data-trash="${esc(item.id)}" title="Move to Trash">${ICON.x}</span>` : ''}
      <span class="wave loading">${barsHtml('lo', IDLE)}${barsHtml('hi', IDLE)}</span>
      <span class="nm">${esc(item.name)}</span></button>`;
  }

  function render() {
    const items = [...list.builtin, ...list.user];
    $('snd-grid').innerHTML = items.map(tile).join('')
      + `<button type="button" class="snd-tile none" data-id="" style="--n:${items.length}" title="No sound"><span class="glyph">${ICON.none}</span><span class="nm">None</span></button>`
      // "Add" stretches over whatever the last row has left, so the grid ends square.
      + `<button type="button" class="snd-tile add" data-add style="--n:${items.length + 1};grid-column:span ${4 - ((items.length + 1) % 4)}" title="Add your own sounds"><span class="glyph">${ICON.add}</span><span class="nm">Add your own</span></button>`;
    for (const item of items) {
      decode(item.id).then(({ bars }) => {
        const w = $('snd-grid').querySelector(`.snd-tile[data-id="${CSS.escape(item.id)}"] .wave`);
        if (!w) return;
        w.classList.remove('loading');
        w.innerHTML = barsHtml('lo', bars) + barsHtml('hi', bars);
      }, () => {});
    }
    mark();
  }

  function nameOf(id) {
    if (id === null) return 'None';
    return [...list.builtin, ...list.user].find((x) => x.id === id)?.name || '';
  }

  // Selection, tab and the "· Glass" labels: cheap, so run on every settings push.
  function mark() {
    $('snd').dataset.ev = ev;
    $('snd-seg').dataset.ev = ev;
    $('snd-seg').querySelectorAll('button').forEach((b) => {
      b.classList.toggle('on', b.dataset.ev === ev);
      b.setAttribute('aria-selected', String(b.dataset.ev === ev));
    });
    $('ev-nm-done').textContent = nameOf(chosen.done);
    $('ev-nm-attention').textContent = nameOf(chosen.attention);
    const cur = chosen[ev] === null ? '' : chosen[ev];
    $('snd-grid').querySelectorAll('.snd-tile[data-id]').forEach((t) => t.classList.toggle('on', t.dataset.id === cur));
  }

  function stop() {
    if (!playing) return;
    try { playing.src.stop(); } catch { /* ended */ }
    $('snd-grid').querySelector('.snd-tile.playing')?.classList.remove('playing');
    playing = null;
  }

  async function play(id, vol = volume) {
    stop();
    if (!id || vol <= 0) return;
    let snd;
    try { snd = await decode(id); } catch { return; }
    const a = audio();
    if (a.state === 'suspended') await a.resume();
    const src = a.createBufferSource();
    const gain = a.createGain();
    gain.gain.value = vol;
    src.buffer = snd.buffer;
    src.connect(gain).connect(a.destination);
    src.start();
    const me = { id, src, start: a.currentTime, dur: snd.buffer.duration };
    playing = me;
    src.onended = () => { if (playing === me) stop(); };
    const tick = () => {
      if (playing !== me) return;
      const t = $('snd-grid').querySelector(`.snd-tile[data-id="${CSS.escape(id)}"]`);
      if (t) {
        t.classList.add('playing');
        t.style.setProperty('--prog', Math.min(1, (a.currentTime - me.start) / me.dur).toFixed(3));
      }
      requestAnimationFrame(tick);
    };
    tick();
  }

  async function reload() {
    list = await window.hud.listSounds();
    for (const k of [...cache.keys()]) if (k.startsWith('user:')) cache.delete(k);
    render();
  }

  $('snd-seg').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-ev]');
    if (!b || b.dataset.ev === ev) return;
    ev = b.dataset.ev;
    mark();
    play(chosen[ev]);
  });

  $('snd-grid').addEventListener('click', async (e) => {
    const trash = e.target.closest('[data-trash]');
    if (trash) {
      e.stopPropagation();
      const id = trash.dataset.trash;
      if (await window.hud.trashSound(id)) {
        const next = { ...chosen };
        for (const k of Object.keys(next)) if (next[k] === id) next[k] = undefined;
        if (Object.values(next).includes(undefined)) {
          window.hud.setSettings({ sounds: { done: next.done ?? 'glass', attention: next.attention ?? 'nudge' } });
        }
        reload();
      }
      return;
    }
    const t = e.target.closest('.snd-tile');
    if (!t) return;
    if (t.dataset.add !== undefined) {
      holdOpen = true; // the picker is its own window; don't fold away behind it
      try { if (await window.hud.pickSounds()) await reload(); } finally { holdOpen = false; }
      return;
    }
    const id = t.dataset.id || null;
    chosen = { ...chosen, [ev]: id };
    mark();
    window.hud.setSettings({ sounds: chosen });
    if (id) play(id); else stop();
  });

  // Drop files on the sound section to add them.
  const snd = $('snd');
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  snd.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; depth++; snd.classList.add('dropping'); });
  snd.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; snd.classList.remove('dropping'); } });
  snd.addEventListener('drop', async (e) => {
    e.preventDefault();
    depth = 0;
    snd.classList.remove('dropping');
    if (e.dataTransfer?.files?.length && await window.hud.importSounds(e.dataTransfer.files)) reload();
  });
  // Anywhere else, a dropped file must not navigate the window away.
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => e.preventDefault());

  $('open-sounds').addEventListener('click', () => window.hud.openFolder('sounds'));
  window.hud.onSoundsChanged(() => { clearTimeout(reload.t); reload.t = setTimeout(reload, 250); });

  return {
    load: reload,
    sync(s) {
      chosen = { done: 'glass', attention: 'nudge', ...(s.sounds || {}) };
      volume = s.doneSoundVolume ?? 0.7;
      mark();
    },
    previewCurrent(vol) { play(chosen[ev], vol); },
  };
})();
Sounds.load();

$('done-sound').addEventListener('change', (e) => {
  window.hud.setSettings({ doneSound: e.target.checked });
  if (e.target.checked) Sounds.previewCurrent();
});
let volPreviewTimer = null;
$('done-vol').addEventListener('input', (e) => {
  const v = parseFloat(e.target.value);
  setVolumeUI(v);
  window.hud.setSettings({ doneSoundVolume: v });
  clearTimeout(volPreviewTimer);
  volPreviewTimer = setTimeout(() => Sounds.previewCurrent(v), 180);
});

// Hotkey recorder: click the field, press the combo.
function accFromEvent(e) {
  const mods = [];
  if (e.metaKey) mods.push('Command');
  if (e.ctrlKey) mods.push('Control');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  const code = e.code;
  let key = null;
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
  else if (/^Digit\d$/.test(code)) key = code.slice(5);
  else if (/^F\d{1,2}$/.test(code)) key = code;
  else if (code === 'Space') key = 'Space';
  else if (code.startsWith('Arrow')) key = code.slice(5);
  else if (code === 'Enter') key = 'Return';
  else if (code === 'Tab') key = 'Tab';
  else {
    const punct = { Minus: '-', Equal: '=', Comma: ',', Period: '.', Slash: '/', Backquote: '`', Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']', Backslash: '\\' };
    key = punct[code] || null;
  }
  if (!key) return null;
  if (!mods.length && !/^F\d/.test(key)) return null; // bare keys only for F-keys
  return [...mods, key].join('+');
}

function prettyMods(e) {
  return [e.metaKey && '⌘', e.ctrlKey && '⌃', e.altKey && '⌥', e.shiftKey && '⇧'].filter(Boolean).join('');
}

function setupRecorder(inputId, settingsKey) {
  const el = $(inputId);
  el.addEventListener('focus', () => {
    recording = true;
    window.hud.suspendHotkey();
    el.innerHTML = '<span class="rec">Press shortcut…</span>';
    $('hotkey-hint').textContent = 'Press keys · Esc cancels · ⌫ clears';
  });
  el.addEventListener('blur', () => {
    recording = false;
    window.hud.resumeHotkey();
    applySettingsUI(lastSettings);
  });
  el.addEventListener('keydown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') { el.blur(); return; }
    if (e.key === 'Backspace' || e.key === 'Delete') {
      window.hud.setSettings({ [settingsKey]: '' });
      el.blur();
      return;
    }
    const acc = accFromEvent(e);
    if (acc) {
      window.hud.setSettings({ [settingsKey]: acc });
      el.blur();
    } else {
      const mods = prettyMods(e);
      el.innerHTML = mods ? [...mods].map((m) => `<kbd>${m}</kbd>`).join('') + '<span class="rec">…</span>' : '<span class="rec">Press shortcut…</span>';
    }
  });
}
setupRecorder('hotkey', 'hotkey');
setupRecorder('toggle-hotkey', 'toggleHotkey');

// ---------- wiring ----------

window.hud.onGeometry(applyGeometry);
window.hud.onSettings(applySettingsUI);
window.hud.getSettings().then(applySettingsUI);
window.hud.onPeek(enqueuePeek);
window.hud.onState((s) => { state = s; render(); });
window.hud.getState().then((s) => { state = s; render(); });
setInterval(() => { if (mode === 'open') renderList(); }, 15000); // relative times
