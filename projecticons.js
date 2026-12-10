// Project icons, resolved the way T3 Code's sidebar does it:
//   1. the project's own icon override (monogram / emoji / lucide)
//   2. a favicon in the workspace (well-known paths, then <link rel=icon>
//      declared in an index.html / root route, then Flutter's web/favicon.png)
//   3. the icon of another project in the same repository
//   4. a coloured monogram of the project name
// Ported from T3's ProjectFaviconResolver / ProjectFavicon (MIT, T3 Tools Inc.).

const fs = require('fs');
const path = require('path');

const CANDIDATES = [
  'favicon.svg', 'favicon.ico', 'favicon.png',
  'public/favicon.svg', 'public/favicon.ico', 'public/favicon.png',
  'app/favicon.ico', 'app/favicon.png', 'app/icon.svg', 'app/icon.png', 'app/icon.ico',
  'src/favicon.ico', 'src/favicon.svg', 'src/app/favicon.ico', 'src/app/icon.svg', 'src/app/icon.png',
  'assets/icon.svg', 'assets/icon.png', 'assets/logo.svg', 'assets/logo.png',
  '.idea/icon.svg', 'Resources/AppIcon.icns', 'AppIcon.icns',
];
const FALLBACK_CANDIDATES = ['web/favicon.png'];
const SOURCE_FILES = [
  'index.html', 'public/index.html', 'app/routes/__root.tsx', 'src/routes/__root.tsx',
  'app/root.tsx', 'src/root.tsx', 'src/index.html',
];
const MAX_BYTES = 1024 * 1024;
const TTL_MS = 10 * 60 * 1000;

// T3's project colours (Tailwind 400s, as T3 renders them in dark mode).
const COLORS = {
  gray: '#9ca3af', red: '#f87171', orange: '#fb923c', amber: '#fbbf24', yellow: '#facc15',
  lime: '#a3e635', green: '#4ade80', emerald: '#34d399', teal: '#2dd4bf', cyan: '#22d3ee',
  sky: '#38bdf8', blue: '#60a5fa', indigo: '#818cf8', violet: '#a78bfa', purple: '#c084fc',
  fuchsia: '#e879f9', pink: '#f472b6', rose: '#fb7185',
};
const COLOR_ORDER = Object.keys(COLORS);

const MIME = { '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

// Keep a resolved path inside the workspace (no ../ escapes).
function within(root, rel) {
  const p = path.resolve(root, rel);
  return p === root || p.startsWith(root + path.sep) ? p : null;
}

function iconFromSource(root, sourceFile) {
  const file = within(root, sourceFile);
  if (!file || !isFile(file)) return null;
  let text;
  try { text = fs.readFileSync(file, 'utf8').slice(0, 128 * 1024); } catch { return null; }
  text = text.replace(/<!--[\s\S]*?-->/g, '');
  const hrefs = [];
  // <link rel="icon" href="…"> in HTML, and { rel: 'icon', href: '…' } in route heads.
  for (const m of text.matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0];
    if (!/\brel\s*=\s*["'][^"']*\bicon\b/i.test(tag)) continue;
    const h = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i);
    if (h) hrefs.push(h[1]);
  }
  for (const m of text.matchAll(/rel\s*:\s*["'][^"']*\bicon\b[^"']*["'][^}]*?href\s*:\s*["']([^"']+)["']/gi)) hrefs.push(m[1]);
  for (const href of hrefs) {
    if (/^(?:[a-z]+:)?\/\//i.test(href) || href.startsWith('data:')) continue;
    const clean = href.split(/[?#]/)[0];
    const tries = clean.startsWith('/')
      ? [path.join('public', clean), clean.slice(1)]
      : [path.join(path.dirname(sourceFile), clean)];
    for (const t of tries) {
      const p = within(root, t);
      if (p && isFile(p)) return p;
    }
  }
  return null;
}

function findIconFile(root) {
  if (!root) return null;
  for (const c of CANDIDATES) {
    const p = within(root, c);
    if (p && isFile(p)) return p;
  }
  for (const s of SOURCE_FILES) {
    const p = iconFromSource(root, s);
    if (p) return p;
  }
  for (const c of FALLBACK_CANDIDATES) {
    const p = within(root, c);
    if (p && isFile(p)) return p;
  }
  return null;
}

function monogram(name) {
  const words = String(name || '').normalize('NFKC').match(/[\p{L}\p{N}]+/gu) || [];
  if (!words.length) return '?';
  const first = [...words[0]][0];
  const second = words[1] ? [...words[1]][0] : '';
  return (first + second).toUpperCase();
}

function colorFor(name) {
  const seed = String(name || '').normalize('NFKC').trim().toLocaleLowerCase('en-US') || 'project';
  let i = 0;
  for (const g of seed) i = (i * 31 + (g.codePointAt(0) || 0)) % COLOR_ORDER.length;
  return COLOR_ORDER[i];
}

class ProjectIcons {
  // rasterize(file) -> data URL | null: lets Electron's nativeImage shrink big
  // PNGs and decode .icns. Without it, raster files are inlined as-is.
  constructor({ rasterize } = {}) {
    this.rasterize = rasterize || null;
    this.files = new Map(); // workspaceRoot -> { file, at }
    this.urls = new Map(); // file -> data URL
  }

  fileFor(root) {
    const hit = this.files.get(root);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.file;
    const file = findIconFile(root);
    this.files.set(root, { file, at: Date.now() });
    return file;
  }

  dataUrl(file) {
    if (this.urls.has(file)) return this.urls.get(file);
    let url = null;
    try {
      const ext = path.extname(file).toLowerCase();
      if (ext !== '.svg' && this.rasterize) url = this.rasterize(file);
      if (!url && MIME[ext] && fs.statSync(file).size <= MAX_BYTES) {
        url = `data:${MIME[ext]};base64,${fs.readFileSync(file).toString('base64')}`;
      }
    } catch { url = null; }
    this.urls.set(file, url);
    return url;
  }

  imageFor(project) {
    const file = project?.workspaceRoot ? this.fileFor(project.workspaceRoot) : null;
    return file ? this.dataUrl(file) : null;
  }

  // -> { kind: 'image', src } | { kind: 'monogram', text, color } | { kind: 'emoji', emoji } | { kind: 'lucide', name, color }
  iconFor(project, allProjects) {
    if (!project) return { kind: 'lucide', name: 'message-square-dashed', color: COLORS.gray };
    const o = project.projectIcon;
    if (o?.kind === 'monogram') return { kind: 'monogram', text: o.text, color: COLORS[o.color] || COLORS.gray };
    if (o?.kind === 'emoji') return { kind: 'emoji', emoji: o.emoji };
    if (o?.kind === 'lucide') return { kind: 'lucide', name: o.name, color: COLORS[o.color] || COLORS.gray };
    const own = this.imageFor(project);
    if (own) return { kind: 'image', src: own };
    // Same repository, another checkout or sub-project: borrow its icon.
    const key = project.repositoryIdentity?.canonicalKey;
    if (key) {
      for (const other of allProjects) {
        if (other.id === project.id || other.repositoryIdentity?.canonicalKey !== key) continue;
        const src = this.imageFor(other);
        if (src) return { kind: 'image', src };
      }
    }
    return { kind: 'monogram', text: monogram(project.title), color: COLORS[colorFor(project.title)] };
  }
}

module.exports = { ProjectIcons };
