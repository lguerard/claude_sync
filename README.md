# claude-sync-lite

A small, honest tool for syncing Claude Code's global config — and,
optionally, per-project session history — across machines via a private
git repo. Works on Linux, macOS, and Windows (requires [Git](https://git-scm.com/)
and [Node.js](https://nodejs.org/) >= 18 on each machine).

## What it does

- Syncs `CLAUDE.md`, `settings.json`, `rules/`, `agents/`, `skills/`
  between machines by copying (newest file wins), not symlinking — so
  it works on Windows without admin rights or Developer Mode.
- Never touches credentials or auth tokens.
- Optionally syncs a project's `~/.claude/projects/<slug>/` session
  history across machines even when the project lives at a different
  absolute path on each one (`projects map`).
- `watch` mode reacts to local changes in near real time via
  [chokidar](https://github.com/paulmillr/chokidar) and pulls from the
  remote on a timer, since git has no push notifications.
- `watch` runs `projects map-all` on startup and again on every pull
  tick, so projects are auto-mapped by folder basename with no manual
  `projects map` step, and a project created after `watch` launched
  gets picked up and watched without a restart.
- `watch` also checks once a day whether the sync repo's history is
  older than `CLAUDE_SYNC_PRUNE_DAYS` (default 7) and, if so, squashes
  everything before the cutoff into one commit and force-pushes — so
  `git log` doesn't grow forever. Run `prune` yourself to do this
  on demand instead of waiting for `watch`.
- Nothing runs automatically or in the background unless you explicitly
  run `watch`, or wire it into your OS's own service manager yourself.

## Install

```
npm install -g .        # from this directory, or publish it yourself and npm install -g claude-sync-lite
```

## Usage

```
claude-sync-lite init <git-remote-url>
claude-sync-lite push [-m "message"]
claude-sync-lite pull
claude-sync-lite status
claude-sync-lite watch
claude-sync-lite prune

claude-sync-lite projects map <name> [local-path]   # default: cwd
claude-sync-lite projects map-all                   # auto-map every local project by folder name
claude-sync-lite projects unmap <name>
claude-sync-lite projects list
claude-sync-lite projects sync [name]
```

Run `init` on the first machine with a fresh private git remote (e.g.
a GitLab/GitHub repo, or your own self-hosted server) and again on
every other machine pointed at the same remote.

To sync a project's session history despite different local paths:

```
# On machine A:
claude-sync-lite projects map garmin-coach ~/work/garmin-coach

# On machine B:
claude-sync-lite projects map garmin-coach ~/Projects/garmin-coach
```

If every project already has a distinct folder name, skip the manual
mapping and just run this on each machine instead:

```
claude-sync-lite projects map-all
```

It scans every local `~/.claude/projects/<slug>/` dir, reads the real
absolute path back out of the session `.jsonl` files (the `cwd` field —
more reliable than reverse-guessing the path from the dashed slug), and
maps each one by its folder's basename. If two different local paths
share the same basename on one machine, that one is skipped with a
warning rather than silently overwritten — map it manually instead.

## Real-time sync

```
claude-sync-lite watch
```

Runs in the foreground, Ctrl+C to stop. For unattended background
operation:

- **Linux**: use a systemd user unit (`ExecStart=... claude-sync-lite watch`).
- **macOS**: use a launchd agent (`~/Library/LaunchAgents/*.plist`) running
  `claude-sync-lite watch`.
- **Windows**: use Task Scheduler with a trigger of "at log on", action
  `claude-sync-lite.cmd watch` (or wrap it as a proper Windows service
  with something like [node-windows](https://github.com/coreybutler/node-windows)
  if you want it to survive logout).

None of these are set up for you automatically — that's a deliberate
choice, not an oversight.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `CLAUDE_DIR` | `~/.claude` | Claude Code's config directory |
| `CLAUDE_SYNC_DIR` | `~/.claude-sync-data` | Local clone of your sync repo |
| `CLAUDE_SYNC_MACHINE_ID` | hostname | This machine's identifier in `project-map.json` |
| `CLAUDE_SYNC_PULL_INTERVAL` | `15` | Seconds between background pulls in `watch` mode |
| `CLAUDE_SYNC_DEBOUNCE` | `2` | Seconds of quiet time after a change before pushing |
| `CLAUDE_SYNC_PRUNE_DAYS` | `7` | Commits older than this many days get squashed away by `prune` / `watch` |

## Known limitations

- **The project slug format is a reverse-engineered guess** (absolute
  path with separators replaced by `-`), not something Anthropic
  documents. It's been checked against observed behavior on Linux; it
  has **not** been verified on Windows or macOS. Run `projects list`
  on each machine and compare against what you actually see under
  `~/.claude/projects/` before relying on this.
- Session file merging is "newest file wins" by modification time, not
  a true CRDT merge. Fine for Claude Code's append-mostly, one-file-
  per-session logs; not safe if you ever hand-edit the same session
  file on two machines at once.
- `project-map.json` conflicts (e.g. two machines mapping the same
  project within the same pull window) are auto-resolved with a JSON
  deep-merge. Any other file conflict stops and asks you to resolve it
  by hand in the repo — this tool won't guess at merging your actual
  config files.
- `prune` rewrites history and force-pushes. It's safe across machines
  because the git history here is just a trail of snapshots, not the
  source of truth (the files under `~/.claude` are) — when `pull` sees
  a remote whose history no longer shares an ancestor with the local
  copy, it hard-resets local history to match the remote instead of
  trying to merge. Any local change not yet pushed at that moment isn't
  lost: it's still sitting on disk and gets picked up again by the next
  sync, just under a new commit.

## License

[MIT](LICENSE)
