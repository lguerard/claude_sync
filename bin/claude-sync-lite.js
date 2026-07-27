#!/usr/bin/env node
//
// claude-sync-lite — small, honest, cross-platform (Linux/macOS/Windows)
// sync for Claude Code's global config and per-project session history,
// via a private git repo.
//
// Managed config items (two-way, newest-file-wins copy — not symlinks,
// so it works on Windows without admin rights / Developer Mode):
//   CLAUDE.md, settings.json, rules/, agents/, skills/
//
// Deliberately never touched: credentials/auth tokens.
//
// Project session history (~/.claude/projects/<slug>/) is keyed by the
// project's absolute filesystem path, so it does NOT sync automatically
// even for the "same" project on two machines. Use `projects map` to
// tell this tool which local path is which logical project on each
// machine; it translates between the two slugs.
//
// The slug format (path with separators replaced by "-") is
// reverse-engineered from observed Claude Code behavior on Linux/macOS,
// not documented by Anthropic. Run `projects list` on each machine to
// sanity-check it before relying on it — this has NOT been verified on
// Windows.
//
// Nothing here starts itself automatically. `watch` runs in the
// foreground until you Ctrl+C it, or you can wire it into your OS's own
// service manager (systemd/launchd/Task Scheduler) yourself — see
// README.md.

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Command } = require('commander');
const chokidar = require('chokidar');

const CLAUDE_DIR = process.env.CLAUDE_DIR || path.join(os.homedir(), '.claude');
const REPO_DIR = process.env.CLAUDE_SYNC_DIR || path.join(os.homedir(), '.claude-sync-data');
const MACHINE_ID = process.env.CLAUDE_SYNC_MACHINE_ID || os.hostname();
const PULL_INTERVAL_MS = Number(process.env.CLAUDE_SYNC_PULL_INTERVAL || 15) * 1000;
const DEBOUNCE_MS = Number(process.env.CLAUDE_SYNC_DEBOUNCE || 2) * 1000;
const PRUNE_AFTER_DAYS = Number(process.env.CLAUDE_SYNC_PRUNE_DAYS || 7);
const PRUNE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const PROJECT_MAP_FILE = path.join(REPO_DIR, 'project-map.json');

const ITEMS = ['CLAUDE.md', 'settings.json', 'rules', 'agents', 'skills'];

// CLAUDE.md supports "@path" import lines that pull in other files
// (e.g. "@RTK.md"). Those files live alongside CLAUDE.md and must be
// synced too, or CLAUDE.md breaks on any machine that doesn't already
// have them.
const IMPORT_LINE_RE = /^@(\S+)$/;

function claudeMdImports(claudeMdPath) {
  if (!fs.existsSync(claudeMdPath)) return [];
  const content = fs.readFileSync(claudeMdPath, 'utf8');
  const imports = [];
  for (const rawLine of content.split('\n')) {
    const m = IMPORT_LINE_RE.exec(rawLine.trim());
    if (m) imports.push(m[1]);
  }
  return imports;
}

// Union of the static ITEMS and whatever CLAUDE.md (local or repo side,
// in case only one side has the up-to-date import list) currently
// imports, so newly added @imports get picked up without a code change.
function syncItemsList() {
  const imports = [
    ...claudeMdImports(path.join(CLAUDE_DIR, 'CLAUDE.md')),
    ...claudeMdImports(path.join(REPO_DIR, 'CLAUDE.md')),
  ].filter((p) => !path.isAbsolute(p) && !p.split(/[\\/]/).includes('..'));
  return [...new Set([...ITEMS, ...imports])];
}

const color = (code, s) => `\x1b[${code}m${s}\x1b[0m`;
const green = (s) => color(32, s);
const yellow = (s) => color(33, s);
const red = (s) => color(31, s);
const gray = (s) => color(90, s);
const log = (s) => console.log(`[${new Date().toTimeString().slice(0, 8)}] ${s}`);

// --- git helpers -------------------------------------------------------

function git(args, opts = {}) {
  return spawnSync('git', args, { cwd: REPO_DIR, encoding: 'utf8', ...opts });
}

function requireRepo() {
  if (!fs.existsSync(path.join(REPO_DIR, '.git'))) {
    console.error(red(`No sync repo found at ${REPO_DIR}. Run 'claude-sync-lite init <remote-url>' first.`));
    process.exit(1);
  }
}

function currentBranch() {
  const res = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  return res.status === 0 ? res.stdout.trim() : 'main';
}

function isWorkingTreeClean() {
  const res = git(['status', '--porcelain']);
  return res.status === 0 && res.stdout.trim() === '';
}

// --- two-way copy sync (files or whole directory trees) ----------------
// Newest mtime wins; missing side gets the file. This replaces symlinks
// so the tool works identically on Windows, Linux, and macOS.

function statOrNull(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

function listFilesRecursive(dir) {
  const out = [];
  function walk(d, rel) {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === '.git') continue;
      const relPath = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), relPath);
      else out.push(relPath);
    }
  }
  walk(dir, '');
  return out;
}

function twoWaySyncFile(localFile, repoFile) {
  const ls = statOrNull(localFile);
  const rs = statOrNull(repoFile);
  if (!ls && !rs) return;
  if (ls && !rs) {
    fs.mkdirSync(path.dirname(repoFile), { recursive: true });
    fs.copyFileSync(localFile, repoFile);
    return;
  }
  if (!ls && rs) {
    fs.mkdirSync(path.dirname(localFile), { recursive: true });
    fs.copyFileSync(repoFile, localFile);
    return;
  }
  if (ls.mtimeMs > rs.mtimeMs) fs.copyFileSync(localFile, repoFile);
  else if (rs.mtimeMs > ls.mtimeMs) fs.copyFileSync(repoFile, localFile);
}

// Syncs one managed item (a file OR a directory tree) between the local
// ~/.claude/<item> and the repo's copy of it.
function twoWaySyncItem(localPath, repoPath) {
  const ls = statOrNull(localPath);
  const rs = statOrNull(repoPath);
  if (!ls && !rs) return;
  const isDirSomewhere = (ls && ls.isDirectory()) || (rs && rs.isDirectory());
  if (isDirSomewhere) {
    fs.mkdirSync(localPath, { recursive: true });
    fs.mkdirSync(repoPath, { recursive: true });
    const rels = new Set([...listFilesRecursive(localPath), ...listFilesRecursive(repoPath)]);
    for (const rel of rels) {
      twoWaySyncFile(path.join(localPath, rel), path.join(repoPath, rel));
    }
  } else {
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    fs.mkdirSync(path.dirname(repoPath), { recursive: true });
    twoWaySyncFile(localPath, repoPath);
  }
}

// --- project path <-> slug ------------------------------------------------
// Reverse-engineered guess: absolute path with path separators replaced
// by "-" (and, on Windows, the drive-letter colon stripped since ":" is
// not valid in directory names there). Verify with `projects list`.
function pathToSlug(p) {
  return p.replace(/\\/g, '/').replace(/:/g, '').replace(/\//g, '-');
}

// --- project mapping ----------------------------------------------------

function ensureProjectMap() {
  if (!fs.existsSync(PROJECT_MAP_FILE)) fs.writeFileSync(PROJECT_MAP_FILE, '{}\n');
}

function readProjectMap() {
  ensureProjectMap();
  try {
    return JSON.parse(fs.readFileSync(PROJECT_MAP_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeProjectMap(map) {
  fs.writeFileSync(PROJECT_MAP_FILE, `${JSON.stringify(map, null, 2)}\n`);
}

function deepMerge(a, b) {
  const out = { ...a };
  for (const k of Object.keys(b)) {
    if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k]) && out[k] && typeof out[k] === 'object') {
      out[k] = deepMerge(out[k], b[k]);
    } else {
      out[k] = b[k];
    }
  }
  return out;
}

function resolveProjectMapConflict() {
  try {
    const ours = git(['show', ':2:project-map.json']);
    const theirs = git(['show', ':3:project-map.json']);
    const oursJson = ours.status === 0 ? JSON.parse(ours.stdout || '{}') : {};
    const theirsJson = theirs.status === 0 ? JSON.parse(theirs.stdout || '{}') : {};
    writeProjectMap(deepMerge(oursJson, theirsJson));
    git(['add', 'project-map.json']);
    return true;
  } catch {
    return false;
  }
}

function syncOneProject(name) {
  const map = readProjectMap();
  const localPath = map[name] && map[name][MACHINE_ID];
  if (!localPath) return; // not mapped on this machine
  const slug = pathToSlug(localPath);
  const localDir = path.join(CLAUDE_DIR, 'projects', slug);
  const canonicalDir = path.join(REPO_DIR, 'projects', name);
  fs.mkdirSync(canonicalDir, { recursive: true });
  fs.mkdirSync(localDir, { recursive: true });
  twoWaySyncItem(localDir, canonicalDir);
}

function syncAllMappedProjects() {
  const map = readProjectMap();
  for (const name of Object.keys(map)) {
    if (map[name][MACHINE_ID]) syncOneProject(name);
  }
}

function mappedLocalProjectDirs() {
  const map = readProjectMap();
  const dirs = [];
  for (const name of Object.keys(map)) {
    const p = map[name][MACHINE_ID];
    if (p) dirs.push(path.join(CLAUDE_DIR, 'projects', pathToSlug(p)));
  }
  return dirs;
}

// --- core commands --------------------------------------------------------

function cmdInit(remote) {
  fs.mkdirSync(CLAUDE_DIR, { recursive: true });

  if (fs.existsSync(path.join(REPO_DIR, '.git'))) {
    console.log(yellow('Sync repo already exists, re-syncing items instead.'));
  } else if (remote) {
    console.log(`Cloning ${remote} into ${REPO_DIR} ...`);
    const res = spawnSync('git', ['clone', remote, REPO_DIR], { stdio: 'inherit' });
    if (res.status !== 0) {
      console.error(red('Clone failed.'));
      process.exit(1);
    }
  } else {
    console.log(`No remote given — initializing a new local repo at ${REPO_DIR}.`);
    fs.mkdirSync(REPO_DIR, { recursive: true });
    spawnSync('git', ['init', '-b', 'main'], { cwd: REPO_DIR, stdio: 'inherit' });
  }

  ensureProjectMap();

  console.log('Syncing managed items:');
  for (const item of syncItemsList()) {
    twoWaySyncItem(path.join(CLAUDE_DIR, item), path.join(REPO_DIR, item));
    console.log(`  ${item}: synced`);
  }

  git(['add', '-A']);
  if (git(['diff', '--cached', '--quiet']).status !== 0) {
    git(['commit', '-m', `claude-sync-lite: init on ${MACHINE_ID} ${new Date().toISOString()}`]);
    console.log(green('Committed initial state.'));
  }

  if (git(['remote', 'get-url', 'origin']).status === 0) {
    console.log('Pushing initial state...');
    const res = spawnSync('git', ['push', '-u', 'origin', 'main'], { cwd: REPO_DIR, stdio: 'inherit' });
    if (res.status !== 0) console.log(yellow('Push failed — you may need to push manually the first time.'));
  }

  console.log(green("Done. Run 'claude-sync-lite status' to check."));
  console.log('To sync a project\'s session history across machines despite different paths, run:');
  console.log('  claude-sync-lite projects map <name> <local-path>   (on each machine)');
}

function cmdPush(message) {
  requireRepo();
  for (const item of syncItemsList()) {
    twoWaySyncItem(path.join(CLAUDE_DIR, item), path.join(REPO_DIR, item));
  }
  syncAllMappedProjects();
  const msg = message || `sync from ${MACHINE_ID}: ${new Date().toISOString()}`;
  git(['add', '-A']);
  if (git(['diff', '--cached', '--quiet']).status === 0) {
    console.log(gray('Nothing to push — no local changes.'));
    return;
  }
  git(['commit', '-m', msg]);
  if (git(['remote', 'get-url', 'origin']).status !== 0) {
    console.log(yellow('No remote configured — committed locally only.'));
    return;
  }
  let res = git(['push']);
  if (res.status === 0) {
    console.log(green('Pushed.'));
    return;
  }
  if (/rejected|fetch first|non-fast-forward/.test(res.stderr || '')) {
    console.log(yellow("Remote has changes we don't have yet — pulling first, then retrying push."));
    cmdPull();
    res = git(['push']);
    if (res.status === 0) {
      console.log(green('Pushed.'));
    } else {
      console.error(res.stderr);
      console.error(red('Still could not push after pulling — check the repo manually.'));
      process.exitCode = 1;
    }
  } else {
    console.error(res.stderr);
    console.error(red('Push failed.'));
    process.exitCode = 1;
  }
}

function cmdPull() {
  requireRepo();
  if (git(['remote', 'get-url', 'origin']).status === 0) {
    const branch = currentBranch();
    git(['fetch', 'origin']);
    const noCommonAncestor = git(['merge-base', branch, `origin/${branch}`]).status !== 0;
    if (noCommonAncestor) {
      // Another machine squashed old history (see cmdPruneHistory) and
      // force-pushed a rewritten root — our own commit history is just a
      // trail of snapshots, not a source of truth (the files on disk
      // are), so just follow the remote instead of trying to merge.
      const reset = git(['reset', '--hard', `origin/${branch}`]);
      if (reset.status === 0) {
        git(['branch', `--set-upstream-to=origin/${branch}`, branch]);
        console.log(yellow('Remote history was rewritten (pruned) elsewhere — reset local history to match.'));
      } else {
        console.error(red('Remote history was rewritten and could not be reset to automatically:'));
        console.error(reset.stderr);
        console.error(red(`Resolve manually in ${REPO_DIR}.`));
        process.exitCode = 1;
        return;
      }
    }
    const res = noCommonAncestor ? { status: 0 } : git(['pull', '--no-rebase', '--no-edit']);
    if (res.status !== 0) {
      const conflicts = (git(['diff', '--name-only', '--diff-filter=U']).stdout || '').trim();
      if (conflicts === 'project-map.json' && resolveProjectMapConflict()) {
        git(['commit', '--no-edit']);
        console.log(yellow('Auto-merged conflicting project-map.json entries from another machine.'));
      } else {
        console.error(red("Pull failed with conflicts this tool can't resolve automatically:"));
        console.error(res.stderr);
        console.error(conflicts);
        console.error(red(`Resolve manually in ${REPO_DIR}, then push again.`));
        process.exitCode = 1;
        return;
      }
    }
  }
  for (const item of syncItemsList()) {
    twoWaySyncItem(path.join(CLAUDE_DIR, item), path.join(REPO_DIR, item));
  }
  syncAllMappedProjects();
  console.log(green('Pulled and synced.'));
}

// Squashes every commit older than PRUNE_AFTER_DAYS into a single root
// commit carrying that commit's tree, so `git log` doesn't grow forever.
// Commits newer than the cutoff are replayed as-is on top. This rewrites
// history and force-pushes — other machines pick up the rewrite via the
// unrelated-history reset in cmdPull.
function cmdPruneHistory() {
  requireRepo();
  if (!isWorkingTreeClean()) {
    console.log(gray('Skipping history prune — working tree not clean right now.'));
    return;
  }
  const branch = currentBranch();
  const cutoffIso = new Date(Date.now() - PRUNE_AFTER_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const boundary = git(['rev-list', '-1', `--before=${cutoffIso}`, branch]);
  const boundaryCommit = (boundary.stdout || '').trim();
  if (boundary.status !== 0 || !boundaryCommit) return; // nothing old enough yet

  const oldestRoot = git(['rev-list', '--max-parents=0', branch]);
  if (oldestRoot.status === 0 && oldestRoot.stdout.trim() === boundaryCommit) {
    return; // history already starts at (or after) the cutoff
  }

  const treeRes = git(['rev-parse', `${boundaryCommit}^{tree}`]);
  if (treeRes.status !== 0) return;
  const dateLabel = cutoffIso.slice(0, 10);
  const rootRes = git(['commit-tree', treeRes.stdout.trim(), '-m', `claude-sync-lite: squashed history before ${dateLabel}`]);
  if (rootRes.status !== 0) return;
  const newRoot = rootRes.stdout.trim();

  const head = git(['rev-parse', branch]).stdout.trim();
  if (head === boundaryCommit) {
    git(['update-ref', `refs/heads/${branch}`, newRoot]);
  } else {
    const rebase = git(['rebase', '--onto', newRoot, boundaryCommit, branch]);
    if (rebase.status !== 0) {
      git(['rebase', '--abort']);
      console.error(red('History prune failed during rebase — left history untouched.'));
      console.error(rebase.stderr);
      return;
    }
  }

  if (git(['remote', 'get-url', 'origin']).status === 0) {
    const push = git(['push', '--force', 'origin', branch]);
    if (push.status !== 0) {
      console.error(red('History was squashed locally but the force-push failed:'));
      console.error(push.stderr);
      return;
    }
  }
  console.log(green(`Squashed history before ${dateLabel}.`));
}

function cmdStatus() {
  requireRepo();
  console.log(`Repo: ${REPO_DIR}`);
  const remote = git(['remote', 'get-url', 'origin']);
  console.log(remote.status === 0 ? `Remote: ${remote.stdout.trim()}` : yellow('Remote: none set'));
  console.log('\nGit status:');
  spawnSync('git', ['status', '--short', '--branch'], { cwd: REPO_DIR, stdio: 'inherit' });
  console.log('\nManaged items:');
  for (const item of syncItemsList()) {
    const local = path.join(CLAUDE_DIR, item);
    console.log(`  ${item}: ${fs.existsSync(local) ? green('present') : gray('not present')}`);
  }
  const map = readProjectMap();
  const mine = Object.entries(map).filter(([, machines]) => machines[MACHINE_ID]);
  if (mine.length) {
    console.log(`\nMapped projects on ${MACHINE_ID}:`);
    for (const [name, machines] of mine) console.log(`  ${name} -> ${machines[MACHINE_ID]}`);
  }
}

// Session .jsonl files record the real absolute cwd the session was
// started in — more reliable than reverse-guessing a path from the
// dashed slug (which is ambiguous for any path that itself contains
// "-"). Scans the dir's .jsonl files and returns the first cwd found.
function findRealCwd(slugDir) {
  let files;
  try {
    files = fs.readdirSync(slugDir).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return null;
  }
  for (const f of files) {
    let content;
    try {
      content = fs.readFileSync(path.join(slugDir, f), 'utf8');
    } catch {
      continue;
    }
    const m = /"cwd":"([^"]+)"/.exec(content);
    if (m) return m[1];
  }
  return null;
}

// opts.quiet: used by watch mode's periodic re-scan — suppresses the
// per-project chatter and, when nothing new was found, skips the push
// entirely so it doesn't commit/log every tick. Returns the names newly
// mapped on this machine (not previously mapped), so callers like watch
// can start tracking their directories without a restart.
function cmdProjectsMapAll(opts = {}) {
  const quiet = !!opts.quiet;
  requireRepo();
  const projDir = path.join(CLAUDE_DIR, 'projects');
  if (!fs.existsSync(projDir)) {
    if (!quiet) console.log(gray('No local project session dirs found.'));
    return [];
  }
  const map = readProjectMap();
  const newNames = [];
  let skipped = 0;
  for (const entry of fs.readdirSync(projDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const slugDir = path.join(projDir, entry.name);
    const realPath = findRealCwd(slugDir);
    if (!realPath) {
      if (!quiet) console.log(yellow(`  skip ${entry.name}: no cwd found in session files`));
      skipped += 1;
      continue;
    }
    const name = path.basename(realPath);
    const existing = map[name] && map[name][MACHINE_ID];
    if (existing && existing !== realPath) {
      if (!quiet) console.log(yellow(`  skip '${name}': already mapped to ${existing} on ${MACHINE_ID}, won't overwrite with ${realPath}`));
      skipped += 1;
      continue;
    }
    if (!existing) newNames.push(name);
    map[name] = map[name] || {};
    map[name][MACHINE_ID] = realPath;
    fs.mkdirSync(path.join(REPO_DIR, 'projects', name), { recursive: true });
    if (!quiet) console.log(green(`  mapped '${name}' -> ${realPath}`));
  }
  writeProjectMap(map);
  if (!quiet) console.log(`\n${newNames.length} newly mapped, ${skipped} skipped.`);
  if (!quiet || newNames.length > 0) {
    cmdPush(`claude-sync-lite: map-all on ${MACHINE_ID}`);
  }
  return newNames;
}

function cmdProjectsMap(name, localPathArg) {
  requireRepo();
  const resolved = path.resolve(localPathArg || process.cwd());
  const map = readProjectMap();
  map[name] = map[name] || {};
  map[name][MACHINE_ID] = resolved;
  writeProjectMap(map);
  fs.mkdirSync(path.join(REPO_DIR, 'projects', name), { recursive: true });
  console.log(green(`Mapped '${name}' -> ${resolved} on ${MACHINE_ID}`));
  // Commit+push immediately so this doesn't sit as an uncommitted change
  // that could collide with a later pull.
  cmdPush(`claude-sync-lite: map '${name}' on ${MACHINE_ID}`);
}

function cmdProjectsUnmap(name) {
  requireRepo();
  const map = readProjectMap();
  if (map[name]) delete map[name][MACHINE_ID];
  writeProjectMap(map);
  console.log(green(`Unmapped '${name}' on ${MACHINE_ID}`));
}

function cmdProjectsList() {
  const projDir = path.join(CLAUDE_DIR, 'projects');
  console.log(`Local project session dirs under ${projDir}:`);
  if (fs.existsSync(projDir)) {
    for (const entry of fs.readdirSync(projDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const guess = entry.name.replace(/^-/, '/').replace(/-/g, '/');
      console.log(`  ${entry.name}  (guessed path: ${guess})`);
    }
  } else {
    console.log(gray('  none found'));
  }
  console.log(`\nMappings in ${PROJECT_MAP_FILE}:`);
  const map = readProjectMap();
  if (!Object.keys(map).length) console.log(gray('  (empty)'));
  for (const [name, machines] of Object.entries(map)) {
    console.log(`  ${name}:`);
    for (const [m, p] of Object.entries(machines)) console.log(`    ${m} -> ${p}`);
  }
}

function cmdProjectsSync(name) {
  requireRepo();
  if (name) {
    syncOneProject(name);
    console.log(green(`Synced project '${name}'.`));
  } else {
    syncAllMappedProjects();
    console.log(green(`Synced all mapped projects for ${MACHINE_ID}.`));
  }
}

function cmdWatch() {
  requireRepo();
  console.log(`claude-sync-lite watch mode on ${MACHINE_ID}`);
  console.log(`  repo: ${REPO_DIR}`);
  console.log(`  pulling every ${PULL_INTERVAL_MS / 1000}s in the background`);
  console.log('  reacting to local changes via chokidar (cross-platform file watching)');
  console.log('  auto-mapping local projects by folder name...');
  console.log('  Ctrl+C to stop.\n');

  cmdProjectsMapAll();

  const watchDirs = [REPO_DIR, ...mappedLocalProjectDirs()];
  for (const d of watchDirs) fs.mkdirSync(d, { recursive: true });

  // Watch the managed ~/.claude items directly (files and dirs alike) —
  // otherwise edits to CLAUDE.md and its @imports never trigger a push,
  // only the slower periodic pull would eventually pick them up.
  const claudeItemPaths = syncItemsList().map((item) => path.join(CLAUDE_DIR, item));
  for (const p of claudeItemPaths) {
    const st = statOrNull(p);
    fs.mkdirSync(st && st.isDirectory() ? p : path.dirname(p), { recursive: true });
  }

  let pushTimer = null;
  const schedulePush = () => {
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(() => {
      cmdPush();
    }, DEBOUNCE_MS);
  };

  const watcher = chokidar.watch([...watchDirs, ...claudeItemPaths], {
    ignored: (p) => /(^|[/\\])\.git([/\\]|$)/.test(p),
    ignoreInitial: true,
    persistent: true,
  });
  watcher.on('all', () => schedulePush());
  watcher.on('error', (err) => console.error(red(`watcher error: ${err}`)));

  // Re-scan for newly created local projects on every pull tick, so a
  // project started after `watch` launched gets mapped and watched
  // without a restart. mappedLocalProjectDirs() reflects project-map.json
  // as a whole (including names other machines mapped), so this also
  // starts watching directories that came in via a pull from elsewhere.
  const trackedProjectDirs = new Set(mappedLocalProjectDirs());
  const rescanProjects = () => {
    cmdProjectsMapAll({ quiet: true });
    for (const dir of mappedLocalProjectDirs()) {
      if (trackedProjectDirs.has(dir)) continue;
      trackedProjectDirs.add(dir);
      fs.mkdirSync(dir, { recursive: true });
      watcher.add(dir);
      log(`now watching new project dir: ${dir}`);
    }
  };

  const pullTimer = setInterval(() => {
    cmdPull();
    rescanProjects();
  }, PULL_INTERVAL_MS);

  // Once a day, squash commits older than PRUNE_AFTER_DAYS. Runs on the
  // pull tick (retries next tick if the working tree isn't clean yet)
  // rather than its own timer, so it never races a push.
  let lastPruneCheck = 0;
  const pruneTimer = setInterval(() => {
    if (Date.now() - lastPruneCheck < PRUNE_CHECK_INTERVAL_MS) return;
    lastPruneCheck = Date.now();
    cmdPruneHistory();
  }, PULL_INTERVAL_MS);

  const shutdown = () => {
    log('stopping');
    clearInterval(pullTimer);
    clearInterval(pruneTimer);
    watcher.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// --- CLI wiring -------------------------------------------------------------

const program = new Command();
program.name('claude-sync-lite');

program
  .command('init')
  .argument('[remote]', 'git remote URL')
  .action(cmdInit);

program
  .command('push')
  .option('-m, --message <message>', 'commit message')
  .action((opts) => cmdPush(opts.message));

program.command('pull').action(cmdPull);
program.command('status').action(cmdStatus);
program.command('watch').action(cmdWatch);
program.command('prune').action(cmdPruneHistory);

const projects = program.command('projects');
projects
  .command('map')
  .argument('<name>')
  .argument('[path]')
  .action(cmdProjectsMap);
projects
  .command('unmap')
  .argument('<name>')
  .action(cmdProjectsUnmap);
projects
  .command('map-all')
  .action(cmdProjectsMapAll);
projects.command('list').action(cmdProjectsList);
projects
  .command('sync')
  .argument('[name]')
  .action(cmdProjectsSync);

program.parse();
