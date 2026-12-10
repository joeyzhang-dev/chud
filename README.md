<p align="center">
  <img src="assets/banner.png" alt="chud: your coding agents, in the notch" width="100%">
</p>

<p align="center">
  <b>Every AI coding agent you run, live in your MacBook's notch.</b><br>
  Who's working. Who needs you. Who just finished. Without switching windows.
</p>

<p align="center">
  <a href="https://github.com/joeyzhang-dev/chud/releases"><b>Download</b></a> ·
  <a href="#install">Install</a> ·
  <a href="docs/themes.md">Themes</a> ·
  <a href="docs/plugins.md">Plugins</a> ·
  <a href="CONTRIBUTING.md">Contribute</a>
</p>

<p align="center">
  <img src="assets/hero.gif" alt="chud in the notch: agents working, one finishes, the list unfolds" width="760">
</p>

## Why

You have five agents running in three apps. chud puts all of them in one place you're already looking at: the notch.

- **⚡ Live.** Thinking orbs while agents work. A card drops out of the notch the moment one finishes or needs you.
- **🎯 One click.** Click a thread and you're in it. Click a port chip and you're on its dev server.
- **🧲 Anywhere.** Lives in the notch, or drag it to any screen edge.
- **🔒 Local.** Reads your agents' local files. Nothing leaves your Mac.

## Works with

| Tool | What you get |
|---|---|
| **T3 Code** | Live, including questions, approvals and subagents |
| **Claude Code** | Terminal and desktop sessions |
| **Codex CLI** | Codex CLI sessions |
| **GitHub Copilot CLI** | Copilot CLI sessions |
| **Gemini CLI** | Gemini CLI sessions |
| **Anything else** | [Write a plugin](docs/plugins.md). It takes about 50 lines. |

Turn each one on or off in **Settings → Sources**. Sessions show up once, even when one tool runs another.

## Make it yours

<p align="center">
  <img src="assets/styles.gif" alt="Resting styles and list layouts" width="760">
</p>

Three resting styles: **Compact**, **Cozy** and **Comfortable**. Three list layouts: **Detailed**, **List** and **Grid**.

<p align="center">
  <img src="assets/settings.gif" alt="Settings: thinking orbs, colours, themes" width="760">
</p>

Nine thinking orbs, any colour you like (RGB mode included), and themes. Five themes are built in, and more come from the [community gallery](community/index.json).

## Install

**Download** the latest `.dmg` from [Releases](https://github.com/joeyzhang-dev/chud/releases), drag it to Applications, and open it.

> Not signed yet. If macOS blocks it, right-click chud → **Open**, or run:
> `xattr -dr com.apple.quarantine /Applications/chud.app`

**From source**

```sh
git clone https://github.com/joeyzhang-dev/chud && cd chud
npm install && npm start
```

You need macOS 13 or later. A notch makes it look best, but any screen works.

## Use it

| Do | To |
|---|---|
| **Hover** | Unfold your threads |
| **Click** | Jump into a thread |
| **Drag** | Dock it to any edge. Drop it near the top to snap it back into the notch |
| **⌃⇧Space** | Open from anywhere (↑ ↓ ↩ esc) |
| **⌃⇧H** | Hide or show |

## Build on it

chud is plain JavaScript with no bundler. Read it in an afternoon.

| Add | Guide |
|---|---|
| Support for a tool | [docs/sources.md](docs/sources.md) |
| A plugin | [docs/plugins.md](docs/plugins.md) · [example](examples/hello-plugin) |
| A theme | [docs/themes.md](docs/themes.md) |

PRs welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md).

## Credits

- Orbs: [thinking-orbs](https://github.com/Jakubantalik/Libraries.dev) by Jakub Antalik (MIT)
- Agent marks: from [T3 Code](https://github.com/pingdotgg/t3code) (MIT). The marks belong to Anthropic and OpenAI.
- Icons: [Lucide](https://lucide.dev) (ISC)

<p align="center"><sub>MIT © the chud contributors</sub></p>
