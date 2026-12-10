// chud's colour picker: lives inside the island (the native <input type=color>
// opens a system panel that macOS places half outside our window).
//
//   ┌──────────────────────────────┐
//   │  saturation × brightness     │   drag anywhere in the square
//   └──────────────────────────────┘
//   ━━━━━━━━━━━━ hue ━━━━━━━━━━━━━━
//   (orb)  [HEX|RGB|HSL]  fields…  ⌖
//
// ColorPicker.mount(el, { onChange(hex), preview(hex) -> html }) → { set(hex) }

(function () {
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  // ---- colour math (h: 0–360, s/v/l: 0–1, r/g/b: 0–255) ----
  function hsvToRgb(h, s, v) {
    const f = (n) => {
      const k = (n + h / 60) % 6;
      return v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
    };
    return [f(5), f(3), f(1)].map((x) => Math.round(x * 255));
  }
  function rgbToHsv(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b);
    const d = max - Math.min(r, g, b);
    let h = 0;
    if (d) {
      if (max === r) h = ((g - b) / d) % 6;
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h = (h * 60 + 360) % 360;
    }
    return [h, max ? d / max : 0, max];
  }
  function hsvToHsl(h, s, v) {
    const l = v * (1 - s / 2);
    return [h, l === 0 || l === 1 ? 0 : (v - l) / Math.min(l, 1 - l), l];
  }
  function hslToHsv(h, s, l) {
    const v = l + s * Math.min(l, 1 - l);
    return [h, v ? 2 * (1 - l / v) : 0, v];
  }
  const toHex = (rgb) => '#' + rgb.map((x) => x.toString(16).padStart(2, '0')).join('');
  const fromHex = (hex) => {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return null;
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  };

  const EYEDROPPER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m2 22 1-1h3l9-9"/><path d="M3 21v-3l9-9"/><path d="m15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4Z"/></svg>';

  function mount(root, { onChange, preview }) {
    root.innerHTML = `
      <div class="cp-sv"><div class="cp-sv-thumb"></div></div>
      <div class="cp-hue"><div class="cp-hue-thumb"></div></div>
      <div class="cp-row">
        <span class="cp-preview"></span>
        <div class="cp-modes" role="tablist">
          <button type="button" data-m="hex" class="on">HEX</button><button type="button" data-m="rgb">RGB</button><button type="button" data-m="hsl">HSL</button>
        </div>
        <div class="cp-fields"></div>
        ${window.EyeDropper ? `<button type="button" class="cp-drop" title="Pick a colour from the screen">${EYEDROPPER}</button>` : ''}
      </div>`;
    const sv = root.querySelector('.cp-sv');
    const svThumb = root.querySelector('.cp-sv-thumb');
    const hue = root.querySelector('.cp-hue');
    const hueThumb = root.querySelector('.cp-hue-thumb');
    const fields = root.querySelector('.cp-fields');
    const prev = root.querySelector('.cp-preview');
    let h = 200, s = 0.5, v = 0.98;
    let mode = 'hex';
    let lastPreview = '';

    const hex = () => toHex(hsvToRgb(h, s, v));

    function paint(skipFields) {
      const pure = toHex(hsvToRgb(h, 1, 1));
      sv.style.setProperty('--cp-hue', pure);
      svThumb.style.left = `${s * 100}%`;
      svThumb.style.top = `${(1 - v) * 100}%`;
      svThumb.style.setProperty('--c', hex());
      hueThumb.style.left = `${(h / 360) * 100}%`;
      hueThumb.style.setProperty('--c', pure);
      root.style.setProperty('--cp', hex());
      // Only rebuild the preview orb when the colour changes, so it keeps animating.
      if (preview && lastPreview !== hex()) {
        lastPreview = hex();
        prev.innerHTML = preview(hex());
      }
      if (!skipFields) renderFields();
    }

    function renderFields() {
      const rgb = hsvToRgb(h, s, v);
      if (mode === 'hex') {
        fields.innerHTML = `<label class="cp-f wide"><input data-k="hex" value="${hex().slice(1).toUpperCase()}" maxlength="6" spellcheck="false"><span>#</span></label>`;
      } else if (mode === 'rgb') {
        fields.innerHTML = ['R', 'G', 'B'].map((k, i) => `<label class="cp-f"><input data-k="${k}" value="${rgb[i]}" inputmode="numeric"><span>${k}</span></label>`).join('');
      } else {
        const [hh, ss, ll] = hsvToHsl(h, s, v);
        const vals = [Math.round(hh), Math.round(ss * 100), Math.round(ll * 100)];
        fields.innerHTML = ['H', 'S', 'L'].map((k, i) => `<label class="cp-f"><input data-k="${k}" value="${vals[i]}" inputmode="numeric"><span>${k}</span></label>`).join('');
      }
    }

    // Dragging fires a lot; hand colours out at most every ~60ms (and once at the end).
    let emitTimer = null;
    let pending = null;
    function emit(final) {
      pending = hex();
      if (final) { clearTimeout(emitTimer); emitTimer = null; onChange(pending); return; }
      if (emitTimer) return;
      emitTimer = setTimeout(() => { emitTimer = null; onChange(pending); }, 60);
    }

    function drag(el, move) {
      el.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        el.setPointerCapture(e.pointerId);
        el.classList.add('dragging');
        const at = (ev) => {
          const r = el.getBoundingClientRect();
          move(clamp((ev.clientX - r.left) / r.width, 0, 1), clamp((ev.clientY - r.top) / r.height, 0, 1));
          paint();
          emit(false);
        };
        at(e);
        const up = () => {
          el.classList.remove('dragging');
          el.removeEventListener('pointermove', at);
          emit(true);
        };
        el.addEventListener('pointermove', at);
        el.addEventListener('pointerup', up, { once: true });
        el.addEventListener('pointercancel', up, { once: true });
      });
    }
    drag(sv, (x, y) => { s = x; v = 1 - y; });
    drag(hue, (x) => { h = x * 360; });

    root.querySelector('.cp-modes').addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      mode = b.dataset.m;
      root.querySelectorAll('.cp-modes button').forEach((x) => x.classList.toggle('on', x === b));
      renderFields();
    });

    fields.addEventListener('input', (e) => {
      const ins = [...fields.querySelectorAll('input')];
      if (mode === 'hex') {
        const rgb = fromHex(ins[0].value.replace(/[^0-9a-f]/gi, ''));
        if (!rgb) return;
        [h, s, v] = rgbToHsv(...rgb);
      } else if (mode === 'rgb') {
        const rgb = ins.map((x) => clamp(parseInt(x.value, 10) || 0, 0, 255));
        [h, s, v] = rgbToHsv(...rgb);
      } else {
        const [hh, ss, ll] = ins.map((x) => parseFloat(x.value) || 0);
        [h, s, v] = hslToHsv(clamp(hh, 0, 360), clamp(ss, 0, 100) / 100, clamp(ll, 0, 100) / 100);
      }
      paint(true);
      emit(false);
    });
    fields.addEventListener('change', () => { renderFields(); emit(true); });
    // ↑↓ nudge a number field (⇧ for ×10), like a design tool.
    fields.addEventListener('keydown', (e) => {
      if (mode === 'hex' || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
      e.preventDefault();
      const step = (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 10 : 1);
      e.target.value = (parseInt(e.target.value, 10) || 0) + step;
      e.target.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const drop = root.querySelector('.cp-drop');
    if (drop) drop.addEventListener('click', async () => {
      const hold = (on) => root.dispatchEvent(new CustomEvent('cp-hold', { detail: on }));
      hold(true);
      try {
        const { sRGBHex } = await new window.EyeDropper().open();
        const rgb = fromHex(sRGBHex);
        if (rgb) { [h, s, v] = rgbToHsv(...rgb); paint(); emit(true); }
      } catch { /* cancelled */ }
      hold(false);
    });

    paint();
    return {
      set(hexValue) {
        const rgb = fromHex(hexValue);
        if (!rgb || toHex(rgb) === hex()) return;
        const [nh, ns, nv] = rgbToHsv(...rgb);
        // Greys have no hue: keep the slider where it was.
        h = ns ? nh : h; s = ns; v = nv;
        if (!fields.contains(document.activeElement)) paint();
      },
    };
  }

  window.ColorPicker = { mount };
})();
