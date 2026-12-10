// Community plugins: folders in <userData>/plugins/<name>/ with a
// chud-plugin.json manifest. Today a plugin contributes a source (support for
// another agent tool); see docs/plugins.md.
//
// Each plugin runs in its own utilityProcess (plugins/host.js). Main keeps a
// proxy that satisfies the source contract from the latest snapshot.

const fs = require('fs');
const path = require('path');

const ID = /^[a-z0-9][a-z0-9-]{1,40}$/;

function readManifest(dir) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'chud-plugin.json'), 'utf8'));
    if (!ID.test(m.id || '') || !m.name) return null;
    if (!fs.existsSync(path.join(dir, m.main || 'index.js'))) return null;
    return m;
  } catch { return null; }
}

function discover(pluginsDir) {
  try { fs.mkdirSync(pluginsDir, { recursive: true }); } catch { /* read-only? */ }
  let names = [];
  try { names = fs.readdirSync(pluginsDir); } catch { return []; }
  const out = [];
  for (const name of names) {
    const dir = path.join(pluginsDir, name);
    try { if (!fs.statSync(dir).isDirectory()) continue; } catch { continue; }
    const manifest = readManifest(dir);
    if (manifest) out.push({ dir, manifest });
  }
  return out;
}

// A source whose real implementation lives in another process.
function pluginSource({ dir, manifest }, { utilityProcess, dataRoot, log, openExternal }) {
  let child = null;
  let threads = [];
  let status = { state: 'connecting' };
  let ctx = null;
  return {
    id: manifest.id,
    name: manifest.name,
    plugin: { version: manifest.version || '0.0.0', author: manifest.author || '', description: manifest.description || '', dir },
    start(c) {
      ctx = c;
      child = utilityProcess.fork(path.join(__dirname, 'host.js'), [], { serviceName: `chud plugin ${manifest.id}`, stdio: 'pipe' });
      child.on('message', (m) => {
        if (m.type === 'snapshot') { threads = Array.isArray(m.threads) ? m.threads : []; status = m.status || status; ctx.update(); }
        else if (m.type === 'log') log(`[plugin ${manifest.id}]`, ...m.args);
        else if (m.type === 'error') { status = { state: 'offline', detail: m.message }; ctx.update(); }
        else if (m.type === 'openExternal' && /^(https?|t3code|vscode|cursor):/i.test(m.url)) openExternal(m.url);
      });
      child.on('exit', (code) => {
        if (!child) return;
        child = null;
        status = { state: 'offline', detail: `stopped (exit ${code})` };
        ctx.update();
      });
      const dataDir = path.join(dataRoot, manifest.id);
      try { fs.mkdirSync(dataDir, { recursive: true }); } catch { /* best effort */ }
      child.postMessage({ type: 'load', dir, main: manifest.main, dataDir, settings: ctx.settings?.pluginSettings?.[manifest.id] || {} });
    },
    stop() {
      const c = child;
      child = null;
      if (c) { try { c.postMessage({ type: 'stop' }); } catch { /* gone */ } setTimeout(() => { try { c.kill(); } catch { /* gone */ } }, 1500); }
      threads = [];
      status = { state: 'off' };
    },
    threads: () => threads,
    status: () => status,
    open(thread) { if (!child) return false; child.postMessage({ type: 'open', thread }); return true; },
    refresh() { child?.postMessage({ type: 'refresh' }); },
  };
}

module.exports = { discover, pluginSource, readManifest };
