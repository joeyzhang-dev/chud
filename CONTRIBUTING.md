# Contributing to chud

Thanks for helping out. chud is small on purpose: plain JavaScript, no
bundler, no framework, one Electron window. This page covers how to run it,
where things live, and what a good pull request looks like.

By taking part you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
Security problems go through [SECURITY.md](SECURITY.md), not public issues.

## Development setup

You need:

- **macOS** (chud draws around the notch and uses macOS-only window levels; it
  will not run usefully elsewhere)
- **Node.js 22** or newer, with npm
- **T3 Code** (optional): the T3 source shows nothing without it, but the other
  sources and the UI work fine

```sh
git clone https://github.com/joeyzhang-dev/chud.git
cd chud
npm install
npm start          # runs the app with Electron, straight from the source tree
```

There's no build step for development: edit a file, quit chud, and run
`npm start` again.

Before you push:

```sh
npm run check      # must pass; CI runs the same thing
```

`npm run check` ([scripts/check.js](scripts/check.js)) has no dependencies. It
syntax-checks every `.js` file, checks that every `<script src>` in
`renderer/index.html` exists, that every `$('id')` in `renderer/renderer.js`
has a matching element, that every source implements the source contract, and
that vendored files ship with their license.

To try a packaged build:

```sh
npm run dist:dir   # unpacked chud.app in dist/ (fast, for local testing)
npm run dist       # .dmg and .zip in dist/ (what a release ships)
```

Local builds are unsigned unless you have a Developer ID certificate in your
keychain.

## Project layout

```
main.js            main process: window, docking, hotkeys, settings, sources
preload.js         the only bridge between main and renderer (contextBridge)
notch.js           notch / menu-bar geometry per display
projecticons.js    project icons (favicons, monograms) for thread rows
sources/           one file per agent tool; each implements sources/base.js
  base.js          the source contract and the shared Thread shape
renderer/          the UI: index.html, renderer.js and helpers, plain JS, no bundler
  vendor/          vendored third-party code, each file with a matching .LICENSE
plugins/, themes/  community-style plugins and themes (see the docs below)
scripts/check.js   the zero-dependency check `npm run check` runs
docs/              guides for sources, themes and plugins
```

## Adding a source (a new agent tool)

A source watches one tool (its session files, a local API, a socket) and
reports threads in the shared shape described at the top of
[sources/base.js](sources/base.js). The full walkthrough, with a minimal
example, is in [docs/sources.md](docs/sources.md).

In short: add `sources/<tool>.js` exporting a function that returns an object
with `id`, `name`, `start`, `stop`, `threads` and `status` (plus the optional
`open`, `refresh` and `icon`), register it, and make sure it reports
`unavailable` cleanly on machines where the tool isn't installed.
`npm run check` verifies the shape.

If you'd like a source but can't write it, open an
[agent support request](https://github.com/joeyzhang-dev/chud/issues/new?template=agent_support.yml)
with where the tool keeps its sessions.

## Themes and plugins

- Themes: see [docs/themes.md](docs/themes.md).
- Plugins: see [docs/plugins.md](docs/plugins.md).

Plugins run as local code with the user's permissions, so keep them small,
readable and free of network calls they don't need.

## Code style

- Plain modern JavaScript (CommonJS in the main process, classic scripts in the
  renderer). No TypeScript, no bundler, no framework.
- Small, focused files. If a file grows a second job, split it.
- Comments explain *why*, not *what*. The code says what.
- No new runtime dependencies without a good reason; vendor small things into
  `renderer/vendor/` with their license instead of adding a package.
- Match the formatting around you; [.editorconfig](.editorconfig) sets the
  basics (2 spaces, LF, final newline).
- Keep the renderer cheap: chud is always on screen, so avoid work on every
  frame and timers that never stop.

## Commits

We use [Conventional Commits](https://www.conventionalcommits.org/), as in
`git log`:

```
feat(ui): peek when a thread finishes or needs you
feat(main): persist settings, including dock and peek
fix: port chips attach to every session of the owning project
refactor: remove the cmux terminal mirror
docs: rewrite the README for T3 Code
chore(deps): upgrade Electron 33 → 45
```

Common types are `feat`, `fix`, `docs`, `refactor`, `chore` and `perf`; the
scope (`main`, `ui`, `preload`, `sources`, …) is optional. Write the subject in
the imperative, lower case, no trailing period. One logical change per commit.

## Pull requests

1. Fork, branch from `main`, and keep the PR focused on one thing.
2. Run `npm run check` and make sure it passes.
3. Run the app (`npm start`) and try your change for real, on a display with
   and without a notch if it touches layout.
4. Fill in the PR template: what changed, why, and how you tested it.
   Screenshots or a short recording help a lot for UI changes.
5. Update docs (`README.md`, `docs/`) when behavior or setup changes.

Thanks again for contributing.
