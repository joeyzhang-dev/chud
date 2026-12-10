#!/usr/bin/env node
// Synthesises chud's built-in alert sounds into sounds/*.wav. They're original
// (additive / FM synthesis + a small Schroeder reverb), so there's nothing to
// license. Re-run after tweaking: `node scripts/make-sounds.js`.

const fs = require('fs');
const path = require('path');

const SR = 48000;
const OUT = path.join(__dirname, '..', 'sounds');
const TAU = Math.PI * 2;

const buf = (sec) => new Float32Array(Math.ceil(sec * SR));

// One decaying partial. `glide` is an optional (t) => frequency.
function tone(out, { at = 0, f, amp = 1, attack = 0.002, decay = 0.4, glide = null, phase = 0 }) {
  const start = Math.floor(at * SR);
  let ph = phase;
  for (let i = 0; start + i < out.length; i++) {
    const t = i / SR;
    const env = (t < attack ? Math.sin((t / attack) * Math.PI / 2) : 1) * Math.exp(-t / decay);
    if (env < 1e-5 && t > attack) break;
    ph += TAU * (glide ? glide(t) : f) / SR;
    out[start + i] += amp * env * Math.sin(ph);
  }
}

// Bell / glass: a fundamental plus slightly inharmonic overtones that die faster.
function bell(out, at, f, amp = 1, decay = 0.9) {
  const parts = [[1, 1, 1], [2.0, 0.22, 0.5], [2.76, 0.12, 0.32], [5.4, 0.05, 0.14], [8.93, 0.02, 0.08]];
  for (const [r, a, d] of parts) tone(out, { at, f: f * r, amp: amp * a, decay: decay * d });
}

// Mallet: woody, quick, with a bright tick on top.
function mallet(out, at, f, amp = 1) {
  tone(out, { at, f, amp, attack: 0.003, decay: 0.26 });
  tone(out, { at, f: f * 4, amp: amp * 0.18, attack: 0.001, decay: 0.035 });
  tone(out, { at, f: f * 10, amp: amp * 0.05, attack: 0.001, decay: 0.012 });
}

// FM pluck: carrier with a decaying modulation index, so it starts bright and mellows.
function fm(out, { at = 0, f, ratio = 1.5, index = 3, idxDecay = 0.12, amp = 1, decay = 0.5 }) {
  const start = Math.floor(at * SR);
  let pc = 0, pm = 0;
  for (let i = 0; start + i < out.length; i++) {
    const t = i / SR;
    const env = Math.min(1, t / 0.003) * Math.exp(-t / decay);
    if (env < 1e-5 && t > 0.01) break;
    pm += TAU * f * ratio / SR;
    pc += TAU * f / SR;
    const I = index * Math.exp(-t / idxDecay);
    out[start + i] += amp * env * Math.sin(pc + I * Math.sin(pm));
  }
}

// Small Freeverb-style reverb: eight damped combs into four allpasses.
function reverb(x, { mix = 0.2, size = 1, damp = 0.3, fb = 0.74 } = {}) {
  const combs = [25.3, 26.9, 28.9, 30.7, 32.2, 33.8, 35.3, 36.7].map((ms) => ({ d: Math.round(ms * size * SR / 1000), b: null, i: 0, lp: 0 }));
  const aps = [12.6, 10.0, 7.7, 5.1].map((ms) => ({ d: Math.round(ms * SR / 1000), b: null, i: 0 }));
  for (const c of combs) c.b = new Float32Array(c.d);
  for (const a of aps) a.b = new Float32Array(a.d);
  const y = new Float32Array(x.length);
  for (let n = 0; n < x.length; n++) {
    let s = 0;
    for (const c of combs) {
      const o = c.b[c.i];
      c.lp = o * (1 - damp) + c.lp * damp;
      c.b[c.i] = x[n] + c.lp * fb;
      c.i = (c.i + 1) % c.d;
      s += o;
    }
    s *= 0.125;
    for (const a of aps) {
      // Freeverb-style allpass
      const o = a.b[a.i];
      a.b[a.i] = s + o * 0.5;
      a.i = (a.i + 1) % a.d;
      s = o - s;
    }
    y[n] = x[n] * (1 - mix) + s * mix * 2.2;
  }
  return y;
}

// Peak to -3 dBFS, soft-clip just in case, fade the tail, trim silence.
function finish(x) {
  let peak = 0;
  for (const v of x) peak = Math.max(peak, Math.abs(v));
  const g = peak ? 0.5 / peak : 1; // -6 dBFS: alerts, not music
  let end = x.length;
  while (end > 0 && Math.abs(x[end - 1] * g) < 0.0008) end--;
  end = Math.min(x.length, end + Math.floor(0.02 * SR));
  const y = x.slice(0, end);
  const fade = Math.floor(0.03 * SR);
  for (let i = 0; i < y.length; i++) {
    let v = Math.tanh(y[i] * g * 1.05) / Math.tanh(1.05);
    const k = y.length - i;
    if (k < fade) v *= k / fade;
    y[i] = v;
  }
  return y;
}

function wav(file, x) {
  const data = Buffer.alloc(x.length * 2);
  for (let i = 0; i < x.length; i++) data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, x[i])) * 32767), i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(SR, 24); h.writeUInt32LE(SR * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, data]));
}

const N = { C5: 523.25, E5: 659.25, G5: 783.99, B5: 987.77, D6: 1174.66, E6: 1318.51, G6: 1567.98, A6: 1760, B6: 1975.53 };

const SOUNDS = {
  // done
  glass() {
    const x = buf(1.8);
    bell(x, 0, N.E6, 0.8, 0.8);
    bell(x, 0.075, N.B6, 0.6, 0.9);
    return reverb(x, { mix: 0.22, size: 1.3 });
  },
  pop() {
    const x = buf(0.6);
    tone(x, { f: 0, amp: 1, attack: 0.001, decay: 0.05, glide: (t) => 360 + 820 * (1 - Math.exp(-t / 0.016)) });
    tone(x, { at: 0.085, f: 0, amp: 0.4, attack: 0.001, decay: 0.04, glide: (t) => 520 + 980 * (1 - Math.exp(-t / 0.014)) });
    return reverb(x, { mix: 0.12, size: 0.8 });
  },
  bloom() {
    const x = buf(2.2);
    [N.C5, N.E5, N.G5, N.B5].forEach((f, k) => {
      for (const c of [-4, 4]) {
        const fd = f * Math.pow(2, c / 1200);
        tone(x, { at: k * 0.05, f: fd, amp: 0.3, attack: 0.03, decay: 0.75 });
        tone(x, { at: k * 0.05, f: fd * 2, amp: 0.06, attack: 0.02, decay: 0.3 });
      }
    });
    return reverb(x, { mix: 0.3, size: 1.5 });
  },
  drip() {
    const x = buf(0.7);
    tone(x, { f: 0, amp: 1, attack: 0.001, decay: 0.06, glide: (t) => 700 * Math.pow(1700 / 700, Math.min(1, t / 0.05)) });
    tone(x, { at: 0.12, f: 0, amp: 0.38, attack: 0.001, decay: 0.05, glide: (t) => 900 * Math.pow(2100 / 900, Math.min(1, t / 0.045)) });
    return reverb(x, { mix: 0.2, size: 1.1 });
  },
  shimmer() {
    const x = buf(1.6);
    fm(x, { f: N.C5 * 2, ratio: 1.5, index: 2.6, idxDecay: 0.14, amp: 0.7, decay: 0.5 });
    fm(x, { at: 0.06, f: N.G6, ratio: 2.01, index: 1.4, idxDecay: 0.1, amp: 0.35, decay: 0.45 });
    return reverb(x, { mix: 0.28, size: 1.4 });
  },
  tick() {
    const x = buf(0.4);
    tone(x, { f: 2400, amp: 1, attack: 0.0005, decay: 0.008 });
    tone(x, { f: 4800, amp: 0.25, attack: 0.0005, decay: 0.004 });
    tone(x, { at: 0.07, f: 3100, amp: 0.6, attack: 0.0005, decay: 0.008 });
    return reverb(x, { mix: 0.18, size: 0.7 });
  },
  // needs you
  nudge() {
    const x = buf(1.0);
    mallet(x, 0, N.G5, 0.9);
    mallet(x, 0.14, N.D6, 0.8);
    return reverb(x, { mix: 0.18, size: 1.1 });
  },
  knock() {
    const x = buf(0.9);
    for (const [at, a] of [[0, 1], [0.11, 0.75]]) {
      tone(x, { at, f: 0, amp: a, attack: 0.001, decay: 0.07, glide: (t) => 210 + 140 * Math.exp(-t / 0.01) });
      tone(x, { at, f: 1200, amp: a * 0.12, attack: 0.0005, decay: 0.01 });
    }
    return reverb(x, { mix: 0.15, size: 0.9 });
  },
  ping() {
    const x = buf(1.5);
    tone(x, { f: N.A6, amp: 0.8, attack: 0.002, decay: 0.4 });
    tone(x, { f: N.A6 * 2.0, amp: 0.1, attack: 0.002, decay: 0.15 });
    tone(x, { at: 0.16, f: N.A6, amp: 0.45, attack: 0.002, decay: 0.35 });
    return reverb(x, { mix: 0.25, size: 1.2 });
  },
};

fs.mkdirSync(OUT, { recursive: true });
for (const [name, make] of Object.entries(SOUNDS)) {
  const x = finish(make());
  wav(path.join(OUT, `${name}.wav`), x);
  console.log(`${name}.wav  ${(x.length / SR).toFixed(2)}s`);
}
