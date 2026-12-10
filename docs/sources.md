# Writing a source

A **source** teaches chud about one agent tool: T3 Code, Claude Code, Codex, a CLI you wrote. It watches wherever that tool keeps its sessions, and reports them as **threads** in one shared shape. chud merges every enabled source into the island.

There are two ways to ship one:

- **Built in.** Add a file to [`sources/`](../sources) and its id to `BUILTIN` in [`sources/index.js`](../sources/index.js). Pick this for popular tools, and open a PR.
- **As a plugin.** Put the same code in a folder with a manifest, outside the repo. Pick this for niche or private tools. See [plugins.md](plugins.md).

The contract is identical either way. It's documented in [`sources/base.js`](../sources/base.js), and this page walks through it.

## The shape

```js
module.exports = function createMyToolSource() {
  return {
    id: 'my-tool',            // stable, kebab-case
    name: 'My Tool',          // shown in Settings → Sources
    start(ctx) {},            // begin watching; call ctx.update() on changes
    stop() {},                // clear timers, close watchers and sockets
    threads() { return []; }, // the current threads (cheap: called often)
    status() { return { state: 'live' }; },
    open(thread) { return false; },  // optional: focus it in its app
    refresh() {},                    // optional: the ⟳ button
    icon(thread) { return null; },   // optional: a project icon
  };
};
```

`ctx` gives you the following:
- `update()`: coalesced, so call it as often as you like.
- `log(...)`
- `userDataDir`
- `settings`
- `openExternal(url)`
- `isEnabled(sourceId)`

### `status()`

| state | meaning |
|---|---|
| `live` | Watching and up to date. |
| `connecting` | Starting up or reconnecting. |
| `offline` | Should work but can't right now. Put the reason in `detail`. |
| `unavailable` | The tool isn't installed or has no data here. chud stays quiet about it. |

### A thread

| field | |
|---|---|
| `key` | Unique id, `${id}:${nativeId}` |
| `title` | The session's title, or its first prompt |
| `status` | `needs-input` · `working` · `done` · `failed` · `idle` |
| `note` | Short detail: "approve command", "2 subagents" |
| `provider` | The agent: `claude`, `codex`, `gemini`, `copilot`, … (picks the logo) |
| `model` | e.g. `claude-opus-5-5` |
| `cwd` | Working directory. Used for the project icon and localhost port chips |
| `project` / `projectLabel` | Defaults to the cwd's folder name |
| `branch` | git branch |
| `lastActivity` / `startedAt` | ms timestamps |
| `settled` | true when the session is old or archived. It goes behind "Show settled" |
| `ownedBy` | Another source id that already shows this thread (see below) |

**`done` vs `idle`.** `done` means "finished, and you haven't looked yet". If your tool can't tell whether the user looked, use `settleStatus(lastTurnEndedAt)` from `base.js`. It reports `done` for ten minutes after a turn ends, then `idle`.

**`ownedBy`.** Some tools run other tools. T3 Code launches Claude Code and Codex, for example. When your source sees a session another source also reports, set `ownedBy` to that source's id. chud hides your copy while the owner is live, and shows it again if the owner goes away. The Claude Code source does this for sessions whose transcript says `"entrypoint": "t3-code"`.

## What chud does for you

You don't need to handle any of these:
- sorting
- project icons (from the `cwd`)
- port chips
- the "finished" and "needs you" sounds and peeks, which come from status transitions
- dedupe through `ownedBy`
- crash containment, for plugins

## Be a good citizen

- **Poll gently.** Every 3–5s is plenty. `stat` files first, and only re-read the ones that changed.
- **Read the tail.** Read just the end of big logs (64–256 KB), not the whole file.
- **Ignore stale sessions.** Skip anything older than about a week.
- **Never throw out of the contract methods.** A source that breaks should report `offline` with a reason.
- **No network unless the tool is a network service.** And never send session content anywhere.

## Testing

```js
const create = require('./sources/my-tool');
const src = create();
src.start({ update() {}, log: console.log, userDataDir: '/tmp/chud-test', settings: {}, openExternal() {}, isEnabled: () => true });
setTimeout(() => { console.log(src.status(), src.threads()); src.stop(); }, 3000);
```

Then run `npm run check`, and `npm start` to see your threads in the island.
