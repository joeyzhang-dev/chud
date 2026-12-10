// The contract every chud source implements: built-in ones in this folder and
// community ones loaded as plugins. A source watches one agent tool (T3 Code,
// Claude Code, Codex, …) and reports its threads in one shared shape; chud
// merges every enabled source into the island.
//
// A source is a plain object or class instance:
//
//   {
//     id: 'codex',                    // stable, kebab-case, unique
//     name: 'Codex CLI',              // shown in Settings → Sources
//     start(ctx),                     // begin watching; call ctx.update() whenever threads change
//     stop(),                         // stop timers/watchers/sockets
//     threads(),                      // -> Thread[] (current snapshot, cheap to call)
//     status(),                       // -> { state: 'live'|'connecting'|'offline'|'unavailable', detail? }
//     open?(thread),                  // focus a thread in its app; return true if handled
//     refresh?(),                     // full re-scan (the ⟳ button)
//     icon?(thread),                  // -> Icon | null (project icon); chud falls back to the cwd's favicon
//   }
//
// ctx = { update(), log(...args), userDataDir, settings, isEnabled(id) }
//
// 'unavailable' means the tool isn't installed / has no data on this machine;
// such sources stay out of the way (no banner, greyed in settings).
//
// Thread — one card in the island:
//
//   key           string   unique across sources: `${source.id}:${nativeId}`
//   source        string   the source id
//   title         string   thread / session title
//   status        'needs-input' | 'working' | 'done' | 'failed' | 'idle'
//                   needs-input  waiting on the user (question, approval)
//                   working      a turn is running
//                   done         finished and not looked at yet (if the tool can't tell, use
//                                'done' for ~10 min after a turn ends, then 'idle')
//                   failed       last turn errored
//                   idle         nothing happening
//   note          string?  short status detail ("approve command", "2 subagents")
//   provider      string   agent mark: 'claude' | 'codex' | 'gemini' | 'copilot' | 'cursor' | 'opencode' | …
//   model         string?  model id, e.g. 'claude-opus-5-5', 'gpt-5.5'
//   cwd           string?  working directory (used for project icons and localhost ports)
//   project       string?  project name (defaults to the cwd's folder name)
//   projectLabel  string?  label shown on the card, e.g. 'owner/repo' (defaults to project)
//   branch        string?  git branch
//   lastActivity  number   ms epoch of the latest activity
//   startedAt     number?  ms epoch the running turn started (for "Working 3m")
//   settled       boolean? true = done with / archived; goes behind "Show settled"
//   pinned        boolean?
//   ownedBy       string?  another source id that also reports this thread (e.g. a Claude Code
//                          session launched by T3 Code is ownedBy 't3'); hidden while that source is live
//
// Icon — { kind: 'image', src: dataUrl } | { kind: 'monogram', text, color }
//      | { kind: 'emoji', emoji } | { kind: 'lucide', name, color }

const STATUSES = ['needs-input', 'working', 'done', 'failed', 'idle'];

// Fill defaults and drop anything malformed, so one bad source can't break the island.
function normalizeThread(sourceId, t) {
  if (!t || typeof t !== 'object' || !t.key) return null;
  const project = t.project || (t.cwd ? String(t.cwd).split('/').filter(Boolean).pop() : null);
  return {
    key: String(t.key),
    source: sourceId,
    title: String(t.title || 'Untitled'),
    status: STATUSES.includes(t.status) ? t.status : 'idle',
    note: t.note ? String(t.note) : '',
    provider: String(t.provider || 'agent'),
    model: t.model || null,
    cwd: t.cwd || null,
    project: project || null,
    projectLabel: t.projectLabel || project || null,
    branch: t.branch || null,
    lastActivity: Number(t.lastActivity) || 0,
    startedAt: Number(t.startedAt) || 0,
    settled: !!t.settled,
    pinned: !!t.pinned,
    ownedBy: t.ownedBy || null,
    projectId: t.projectId || null,
    pullRequest: t.pullRequest || null,
  };
}

// "done" for a while after a turn ends, then "idle": for tools that can't say
// whether the user has looked at the result.
const DONE_WINDOW_MS = 10 * 60 * 1000;
function settleStatus(lastTurnEndedAt, now = Date.now()) {
  return lastTurnEndedAt && now - lastTurnEndedAt < DONE_WINDOW_MS ? 'done' : 'idle';
}

module.exports = { STATUSES, normalizeThread, settleStatus, DONE_WINDOW_MS };
