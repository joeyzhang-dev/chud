# Security policy

## Reporting a vulnerability

Please **do not** open a public issue for security problems.

Report them privately through GitHub's private vulnerability reporting:
go to the repository's **Security** tab and choose
**[Report a vulnerability](https://github.com/joeyzhang-dev/chud/security/advisories/new)**.
Include what you found, how to reproduce it, the chud version (or commit), and
your macOS version.

We'll acknowledge the report as soon as we can, keep you updated while we work
on a fix, and credit you in the advisory unless you'd rather stay anonymous.

## Supported versions

chud is young; fixes land on the latest release only. Please check that the
problem still exists there before reporting.

## What chud has access to

chud is a local app. It has no server and sends nothing anywhere on its own;
it reads the state of the agent tools on your machine and draws it.

- **Local data.** Sources read session files and local APIs of the agent tools
  you use (T3 Code, Claude Code, Codex, …) with your user's permissions.
- **T3 Code token.** To talk to the T3 Code server running on your machine,
  chud mints a read-only, scoped token with the `t3` CLI and keeps it in its
  userData folder (`~/Library/Application Support/chud/t3-token.json`, file
  mode `0600`). It is only sent to that local T3 server. Anything running as
  your user can read it; treat it like any other local credential. Deleting
  the file (or revoking the token in T3 Code) removes it.
- **Plugins and themes run as code.** Community plugins are loaded as local
  JavaScript with the same permissions as chud itself, which is the same as
  your user account. A plugin can read your files and run commands. Only
  install plugins you have read or whose author you trust. chud does not
  sandbox or review them.

Reports about any of the above (for example, the token being exposed beyond
its folder, a plugin escaping where it should be confined, or a renderer
exposure through `preload.js`) are very welcome.

## Out of scope

- Problems that need an attacker who already runs code as your user.
- Malicious plugins you chose to install (see above), unless chud loaded one
  without you asking it to.
- Vulnerabilities in Electron, Node.js, or the agent tools themselves; please
  report those upstream (we'll still update quickly once a fix exists).
