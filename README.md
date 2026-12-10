# chud

An always-on-top macOS overlay for your [T3 Code](https://github.com/pingdotgg/t3code)
threads. You get one card per thread, for every agent T3 runs (Claude, Codex and the
rest), with live status. At a glance you can see which agent is working, which one
needs you, and which one just finished.

## What a card shows

- **Thread title**, the T3 project it belongs to, and the agent (`CLAUDE`, `CODEX`, …)
- **Status**:
  - `NEEDS YOU`: a question or an approval is waiting, including one from a subagent.
  - `WORKING`: shows how long the turn has run, plus any subagents or waits.
  - `DONE`: finished and you haven't looked yet.
  - `FAILED`: includes usage limits.
  - `IDLE`
- **Branch**
- **localhost port chips** for dev servers running from the thread's checkout. Click
  one to open it.
- **Click a card** (or press ↑↓ then Enter) to open that thread in the T3 Code app.

Threads T3 has settled go behind a toggle. A sound plays when a thread finishes or
starts needing you. You choose the folder and set the volume for each sound in ⚙.

## Run

```sh
npm install
npm start
```

You need T3 Code running on this Mac. The window starts at the top-right of the
display your cursor is on.

**Hotkeys** (configurable in ⚙):
- `⌃⇧Space`: focus the overlay
- `⌃⇧H`: hide or show it
- `⌘S`: settings, while focused
- `⌘R`: re-sync, while focused

## How it talks to T3

chud subscribes to the local T3 server's live thread list
(`orchestration.subscribeShell` over its WebSocket RPC). This is the same stream
T3's desktop, web and phone apps use. Updates are pushed, so nothing polls the
agents and you don't set up any hooks.

On first launch chud runs
`t3 auth session issue --scope orchestration:read --label chud --ttl 30d` and keeps
the token in its userData folder with mode 0600. The token can only read, and it
appears in T3 under **Settings → Sharing & access** as `chud`. If you revoke it,
chud mints a new one the next time it connects.

The server address comes from `~/.t3/userdata/server-runtime.json`, so a port
change gets picked up automatically.
