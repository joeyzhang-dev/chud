// Thinking orbs: chud's working / needs-you indicators, drawn with the
// thinking-orbs engine (vendor/thinking-orbs.js, MIT).
//
// Markup is just a <canvas class="orb" data-state data-px data-tint>, so the
// rest of the renderer can keep building HTML strings. One shared clock and one
// rAF loop paint every orb on screen, which keeps a re-rendered list in phase
// instead of restarting each animation.

(function () {
  const T = window.ThinkingOrbs;
  const STATES = ['working', 'searching', 'solving', 'listening', 'connecting', 'weaving', 'composing', 'breathing', 'shaping'];
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const dpr = () => Math.min(2, window.devicePixelRatio || 1);
  const presets = new Map(); // `${state}:${size}` -> resolved preset

  function preset(state, size) {
    const key = `${state}:${size}`;
    if (!presets.has(key)) presets.set(key, T.resolvePreset(state, size));
    return presets.get(key);
  }

  function parseTint(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return undefined;
    const n = parseInt(m[1], 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
  }

  // RGB mode: the hue turns once every 6s on the page clock, the same clock
  // the CSS `rgb-hue` animation runs on, so orbs and labels stay in step.
  function rainbow() {
    const h = ((performance.now() / 1000) % 6) / 6 * 360;
    const s = 0.9, l = 0.74;
    const a = s * Math.min(l, 1 - l);
    const f = (n) => { const k = (n + h / 30) % 12; return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); };
    return { r: f(0), g: f(8), b: f(4) };
  }

  // The engine ships two tuned designs: 20 (inline) and 64 (avatar). Draw the
  // nearer one and scale it to the slot.
  function draw(canvas, tSec) {
    const state = STATES.includes(canvas.dataset.state) ? canvas.dataset.state : 'solving';
    const px = Number(canvas.dataset.px) || 16;
    const size = px > 34 ? 64 : 20;
    const ratio = dpr();
    const want = Math.round(px * ratio);
    if (canvas.width !== want) { canvas.width = want; canvas.height = want; }
    const ctx = canvas.getContext('2d');
    const { mode, speed, opts } = preset(state, size);
    const k = (px / size) * ratio;
    ctx.setTransform(k, 0, 0, k, 0, 0);
    ctx.clearRect(0, 0, size, size);
    const frame = T.MODE_FRAMES[mode](size, tSec * speed * (Number(canvas.dataset.speed) || 1), opts);
    const tint = canvas.dataset.tint === 'rgb' ? rainbow() : parseTint(canvas.dataset.tint);
    T.paintFrame(ctx, frame, true, tint);
  }

  let raf = 0;
  function loop() {
    const list = document.querySelectorAll('canvas.orb');
    if (!list.length || document.hidden) { raf = 0; return; }
    const t = reduced.matches ? 0.6 : performance.now() / 1000;
    for (const c of list) {
      // Skip orbs nobody can see (inside a collapsed panel, etc.).
      if (c.offsetParent === null) continue;
      draw(c, t);
    }
    raf = reduced.matches ? 0 : requestAnimationFrame(loop);
  }
  function kick() { if (!raf) raf = requestAnimationFrame(loop); }

  // New orbs appear whenever the list re-renders; start painting them.
  new MutationObserver(kick).observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener('visibilitychange', kick);
  reduced.addEventListener('change', kick);

  window.Orbs = {
    STATES,
    html(state, px, tint, cls = '') {
      return `<canvas class="orb ${cls}" data-state="${state}" data-px="${px}"${tint ? ` data-tint="${tint}"` : ''} style="width:${px}px;height:${px}px" aria-hidden="true"></canvas>`;
    },
    kick,
    // Paint every visible orb once, right now (first frame, tests, previews).
    paintNow(tSec = performance.now() / 1000) {
      for (const c of document.querySelectorAll('canvas.orb')) if (c.offsetParent !== null) draw(c, tSec);
    },
  };
})();
