// Themes are data, not code: a JSON file that overrides chud's design tokens
// (the CSS custom properties in renderer/index.html). Built-ins live in this
// folder; yours go in <userData>/themes/. See docs/themes.md.
//
// Only whitelisted tokens with plain colour/length values are accepted, so a
// theme from the community gallery can't inject markup, script or network
// requests (no url(), no braces, no semicolons).

const fs = require('fs');
const path = require('path');

const TOKENS = new Set([
  '--ink', '--fg', '--fg2', '--fg3', '--line', '--hover', '--select',
  '--needs', '--done', '--failed',
  '--R', '--P', '--X',
]);
const SAFE_VALUE = /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\)|hsla?\([\d\s.,%deg]+\)|-?\d+(\.\d+)?(px|rem|em|%)?|transparent)$/i;
const MAX_BYTES = 32 * 1024;

function slug(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'theme';
}

// -> theme or null. Unknown keys / unsafe values are dropped, not fatal.
function parseTheme(text, id) {
  let raw;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!raw || typeof raw.name !== 'string') return null;
  const tokens = {};
  for (const [k, v] of Object.entries(raw.tokens || {})) {
    if (TOKENS.has(k) && typeof v === 'string' && SAFE_VALUE.test(v.trim())) tokens[k] = v.trim();
  }
  return {
    id: id || slug(raw.name),
    name: raw.name.slice(0, 40),
    author: typeof raw.author === 'string' ? raw.author.slice(0, 60) : '',
    description: typeof raw.description === 'string' ? raw.description.slice(0, 140) : '',
    tokens,
  };
}

function readDir(dir, builtin) {
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const n of names) {
    try {
      const file = path.join(dir, n);
      if (fs.statSync(file).size > MAX_BYTES) continue;
      const theme = parseTheme(fs.readFileSync(file, 'utf8'), path.basename(n, '.json'));
      if (theme) out.push({ ...theme, builtin });
    } catch { /* skip unreadable */ }
  }
  return out;
}

function listThemes(userThemesDir) {
  const builtins = readDir(__dirname, true);
  const order = ['midnight', 'graphite', 'aurora', 'ember', 'mono'];
  builtins.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  const ids = new Set(builtins.map((t) => t.id));
  const user = readDir(userThemesDir, false).filter((t) => !ids.has(t.id));
  return [...builtins, ...user];
}

// Save a theme downloaded from the gallery (validated first).
function installTheme(userThemesDir, text) {
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('theme file is too large');
  const theme = parseTheme(text);
  if (!theme) throw new Error('not a valid chud theme');
  fs.mkdirSync(userThemesDir, { recursive: true });
  const file = path.join(userThemesDir, `${theme.id}.json`);
  fs.writeFileSync(file, JSON.stringify({ name: theme.name, author: theme.author, description: theme.description, tokens: theme.tokens }, null, 2));
  return theme;
}

module.exports = { listThemes, installTheme, parseTheme, TOKENS };
