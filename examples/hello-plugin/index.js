// The smallest useful chud source: one pretend thread that works for 20s,
// then finishes. Copy this folder into chud's plugins folder
// (Settings → Sources → Plugins folder), restart chud, and it shows up.
//
// The contract is sources/base.js in the chud repo.

module.exports = function createHelloSource() {
  let timer = null;
  let ctx = null;
  const startedAt = Date.now();

  return {
    id: 'hello',
    name: 'Hello (example)',

    start(c) {
      ctx = c;
      // Re-render every 5s so the status can move from working to done.
      timer = setInterval(() => ctx.update(), 5000);
    },

    stop() {
      clearInterval(timer);
    },

    threads() {
      const working = Date.now() - startedAt < 20000;
      return [{
        key: 'hello:demo',
        title: 'Say hello to chud',
        status: working ? 'working' : 'done',
        provider: 'claude',
        project: 'hello-plugin',
        lastActivity: Date.now(),
        startedAt: working ? startedAt : 0,
      }];
    },

    status() {
      return { state: 'live' };
    },

    open() {
      ctx.openExternal('https://github.com/joeyzhang-dev/chud/blob/main/docs/plugins.md');
      return true;
    },
  };
};
