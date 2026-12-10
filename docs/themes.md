# Themes

A theme is a small JSON file that recolours chud. Themes are pure data with no code, so they're safe to share and install from the community gallery.

## Use one

Open settings → **Theme**. You have three options:

- **Pick a built-in.** Midnight, Graphite, Aurora, Ember or Mono.
- **Browse the gallery.** Click **Browse community themes** to install one from the gallery.
- **Add your own.** Click **Themes folder** and drop a `.json` file in. It shows up right away.

While the island is docked in the notch, it stays pure black whatever the theme, so the camera cutout never shows. Themes apply fully everywhere else.

## Make one

```json
{
  "name": "Matcha",
  "author": "you",
  "description": "Calm greens on near-black.",
  "tokens": {
    "--ink": "#0b100b",
    "--fg": "#eef6e9",
    "--fg2": "#a5b89c",
    "--fg3": "#62735c",
    "--line": "rgba(170,220,150,0.11)",
    "--hover": "rgba(170,220,150,0.07)",
    "--select": "rgba(170,220,150,0.12)",
    "--needs": "#f2d675",
    "--done": "#9fe39a",
    "--failed": "#f29a8a"
  }
}
```

| token | what it colours |
|---|---|
| `--ink` | the island itself |
| `--fg` / `--fg2` / `--fg3` | primary, secondary and quiet text |
| `--line` | dividers |
| `--hover` / `--select` | row hover and keyboard selection |
| `--needs` / `--done` / `--failed` | status colours |
| `--R` / `--P` / `--X` | outer corner radius, panel padding, row padding |

The working colour isn't part of the theme. You choose it under **Thinking orb**.

Values must be plain colours (`#hex`, `rgb()`, `rgba()`, `hsl()`) or lengths (`12px`). Anything else is dropped. That includes unknown tokens, `url(…)`, and anything with braces or semicolons. This is what makes gallery themes safe.

## Share it

Open a PR that does two things:

1. Adds your file to [`community/themes/`](../community/themes).
2. Adds an entry to the `themes` list in [`community/index.json`](../community/index.json). The `url` must point at the raw file on GitHub.

Once it's merged, everyone can install it from **Browse community themes**.
