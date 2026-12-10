# Plugins

A plugin is a folder that chud loads at startup. Today a plugin adds a **source**: support for another agent tool. More extension points can follow, such as actions on a thread or extra widgets in the island.

## Install one

1. Open chud's settings (hover the island, click the sliders icon), then **Sources → Plugins folder**. That's `~/Library/Application Support/chud/plugins/`.
2. Drop the plugin's folder in.
3. Restart chud. The plugin appears under **Sources**, tagged *plugin*, with its own on/off switch.

> **Plugins are code.** A plugin runs with your user's permissions, like a VS Code extension or a Homebrew formula. Only install plugins you trust or have read. See [SECURITY.md](../SECURITY.md).

## Make one

The fastest start is [`examples/hello-plugin`](../examples/hello-plugin). Copy it and rename it.

```
my-tool/
  chud-plugin.json
  index.js
```

`chud-plugin.json`:

```json
{
  "id": "my-tool",
  "name": "My Tool",
  "version": "1.0.0",
  "description": "Shows My Tool's sessions in chud.",
  "author": "you",
  "main": "index.js"
}
```

- `id` is lowercase letters, digits and dashes, 2–41 characters, and must be unique.
- `main` defaults to `index.js`.

`index.js` exports a function that returns a source. It's exactly the same contract as a built-in source; see [sources.md](sources.md).

```js
module.exports = function createMyToolSource() {
  return {
    id: 'my-tool',
    name: 'My Tool',
    start(ctx) { /* watch; call ctx.update() on changes */ },
    stop() {},
    threads() { return [/* … */]; },
    status() { return { state: 'live' }; },
  };
};
```

### How plugins run

- **Own process.** Each plugin runs in its own Electron `utilityProcess`, through [`plugins/host.js`](../plugins/host.js). A plugin that crashes, hangs or leaks takes down only itself. It shows as *offline* under Sources, and the rest of chud keeps working.
- **Snapshots.** Your `threads()` and `status()` are sent to chud as plain JSON each time you call `ctx.update()`.
- **Links.** `ctx.openExternal(url)` accepts `https:`, `t3code:`, `vscode:` and `cursor:` links.
- **Storage.** `ctx.userDataDir` is a private folder for your plugin, under `plugin-data/<id>/`.
- **Dependencies.** Plain Node built-ins work. If you need npm packages, vendor them into your folder (`npm install` inside it).

## Share it

Put your plugin in a public GitHub repo. Then open a PR adding it to the `plugins` list in [`community/index.json`](../community/index.json):

```json
{ "id": "my-tool", "name": "My Tool", "author": "you", "description": "…", "repo": "https://github.com/you/chud-my-tool" }
```

Popular tools are welcome as built-in sources too. Open an issue with the **Agent support** template.
