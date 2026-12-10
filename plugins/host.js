// Runs ONE community plugin inside an Electron utilityProcess, so a plugin
// that throws, leaks or spins can't take chud down with it. The plugin is an
// ordinary chud source (see sources/base.js); this host forwards its snapshot
// to the main process whenever it calls ctx.update().
//
// Note: a separate process is crash isolation, not a security sandbox. The
// plugin runs as local Node code with your user's permissions (see SECURITY.md).

const path = require('path');

let source = null;
const post = (msg) => process.parentPort.postMessage(msg);

function snapshot() {
  let threads = [];
  let status = { state: 'offline' };
  try { threads = source.threads() || []; } catch (e) { status = { state: 'offline', detail: e.message }; }
  try { status = source.status() || status; } catch (e) { status = { state: 'offline', detail: e.message }; }
  // Only plain data crosses the process boundary.
  post({ type: 'snapshot', threads: JSON.parse(JSON.stringify(threads)), status });
}

process.parentPort.on('message', (e) => {
  const msg = e.data || {};
  try {
    if (msg.type === 'load') {
      const factory = require(path.join(msg.dir, msg.main || 'index.js'));
      source = typeof factory === 'function' ? factory() : factory;
      source.start({
        update: snapshot,
        log: (...a) => post({ type: 'log', args: a.map(String) }),
        userDataDir: msg.dataDir,
        settings: msg.settings || {},
        openExternal: (url) => post({ type: 'openExternal', url: String(url) }),
        isEnabled: () => true,
      });
      snapshot();
    } else if (msg.type === 'open' && source?.open) {
      source.open(msg.thread);
    } else if (msg.type === 'refresh' && source?.refresh) {
      source.refresh();
      snapshot();
    } else if (msg.type === 'stop') {
      try { source?.stop(); } finally { process.exit(0); }
    }
  } catch (err) {
    post({ type: 'error', message: err.message });
  }
});
