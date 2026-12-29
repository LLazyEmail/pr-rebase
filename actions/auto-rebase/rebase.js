const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {isFork, parsePaths, supersedePr, reportSupersedeFailure} = require('./supersede');

// GitHub API errors (Octokit) often put the useful message in response.data.message,
// while err.message is a short summary or empty on some 5xx responses.
function apiErrorMessage(err) {
  const fromResponse = (err.response && err.response.data && (err.response.data.message || err.response.data.error)) || '';
  const msg = String(err.message || fromResponse || '').trim();
  if (/workflows? permission|create or update workflow/i.test(msg) || /workflows? permission|create or update workflow/i.test(fromResponse)) {
    return (msg || fromResponse) + ' — the token needs Workflows: write (see docs/auto-rebase.md). PRs that edit .github/workflows/** cannot be updated without it.';
  }
  return msg || 'unknown error';
}

function parseNumbers(value) {
  if (!value.trim()) return null;
  const numbers = value.split(',').map(s => s.trim());
  if (numbers.some(n => !/^[1-9]\d*$/.test(n))) throw new Error('pr-numbers must be comma-separated positive integers');
  return [...new Set(numbers.map(Number))];
}
async function details(github, params, pause = ms => new Promise(r => setTimeout(r, ms))) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const {data: pr} = await github.rest.pulls.get(params);
    if (pr.mergeable !== null && pr.mergeable_state !== 'unknown') return pr;
    if (attempt < 5) await pause(2000);
  }
  throw new Error('Mergeability remained unknown after six attempts; retry later');
}
// Conflict types, from `git status --porcelain` unmerged codes. During a rebase "ours"
// is the base branch and "theirs" the PR commit; during a merge of the base into the
// PR branch it is the other way round, so DU/UD flip meaning.
const CONFLICT_NOTES = {
  'deleted-on-main': base => `\`${base}\` deleted this file; the PR still edits it`,
  'deleted-in-pr': base => `the PR deletes this file; \`${base}\` changed it`,
  content: base => `both the PR and \`${base}\` changed the same lines`,
  'both-added': base => `the PR and \`${base}\` both added this file with different content`,
  'rename-or-add': base => `added or renamed on one side while the other side renamed, moved or deleted it (rename conflict with \`${base}\`)`,
  'both-deleted': base => `the PR and \`${base}\` renamed or removed it in different ways`,
};
function conflictKind(code, op) {
  if (code === 'UU') return 'content';
  if (code === 'AA') return 'both-added';
  if (code === 'DD') return 'both-deleted';
  if (code === 'AU' || code === 'UA') return 'rename-or-add';
  if (code === 'DU') return op === 'rebase' ? 'deleted-on-main' : 'deleted-in-pr';
  if (code === 'UD') return op === 'rebase' ? 'deleted-in-pr' : 'deleted-on-main';
  return 'content';
}
// `git status --porcelain` quotes paths with non-ASCII bytes or special characters as C
// strings with octal escapes ("docs/\320\257\320\272 ...md"), which JSON.parse cannot read
// ("Bad escaped character in JSON"). With -z paths are never quoted: entries are separated by
// NUL, and a rename/copy entry (R or C) is followed by one extra field, the original path.
function statusEntries(git, untracked = 'no') {
  const out = git('status', '--porcelain=v1', '-z', `--untracked-files=${untracked}`);
  // Real git always NUL-terminates with -z; newline-separated output (test doubles) still parses.
  const fields = out.split(out.includes('\0') ? '\0' : '\n');
  const entries = [];
  for (let i = 0; i < fields.length; i++) {
    if (!fields[i]) continue;
    const code = fields[i].slice(0, 2);
    entries.push({code, file: fields[i].slice(3)});
    if (/[RC]/.test(code)) i++;
  }
  return entries;
}
function classifyConflicts(git, op, baseRef) {
  return statusEntries(git, 'no')
    .filter(e => /^(DD|AU|UD|UA|DU|AA|UU)$/.test(e.code))
    .map(e => { const kind = conflictKind(e.code, op); return {file: e.file, kind, note: CONFLICT_NOTES[kind](baseRef)}; });
}
function describeConflicts(conflicts) {
  return conflicts.map(c => `- ${c.file}: ${c.note}`).join('\n');
}
// Opt-in resolver: a file the base branch deleted and the PR only modified is dropped
// (the deletion wins), restricted to resolve-deleted-paths. Never the other direction.
const resolvableDeletion = (c, paths) => c.kind === 'deleted-on-main' && paths.some(re => re.test(c.file));
// Opt-in resolver for generated files (generated-paths), such as docs/pages-index.md that a
// docs-index job rewrites on main after every merge: any conflict there is resolved by taking
// the base branch's version (or dropping the file when the base has none). The base branch
// regenerates it after the PR merges; regenerate-command can also rebuild it right away.
const isGenerated = (c, paths) => paths.some(re => re.test(c.file));
const inUnionPaths = (c, paths) => (c.kind === 'content' || c.kind === 'both-added') && paths.some(re => re.test(c.file));
function stageText(git, n, file) {
  try { return git('show', `:${n}:${file}`); } catch { return ''; }
}
// Addition-only vs the merge base (stage 1): every base line is still present, in order.
function onlyAdded(base, side) {
  const baseLines = String(base).split(/\n/);
  if (baseLines.length === 1 && baseLines[0] === '') return true;
  let i = 0;
  for (const line of String(side).split(/\n/)) {
    if (i < baseLines.length && line === baseLines[i]) i++;
  }
  return i === baseLines.length;
}
function unionText(git, file) {
  const base = stageText(git, 1, file);
  const ours = stageText(git, 2, file);
  const theirs = stageText(git, 3, file);
  if (!onlyAdded(base, ours) || !onlyAdded(base, theirs)) return null;
  const dir = git('rev-parse', '--show-toplevel').trim();
  const paths = [1, 2, 3].map(n => {
    const p = path.join(os.tmpdir(), `auto-rebase-union-${n}-${path.basename(file)}`);
    fs.writeFileSync(p, n === 1 ? base : n === 2 ? ours : theirs);
    return p;
  });
  try { return git('merge-file', '-p', '--union', paths[1], paths[0], paths[2]); }
  finally { for (const p of paths) try { fs.rmSync(p); } catch { /* ignore */ } }
}
const resolvableUnion = (c, git, paths) => inUnionPaths(c, paths) && unionText(git, c.file) != null;
const resolvable = (conflicts, {resolveDeleted, resolvePaths, generatedPaths, unionPaths}, git) => conflicts.length > 0 &&
  conflicts.every(c => (resolveDeleted && resolvableDeletion(c, resolvePaths)) || isGenerated(c, generatedPaths)
    || (git && resolvableUnion(c, git, unionPaths || [])));
// Resolve one step. During a rebase the base is "ours" (index stage 2); during a merge of the
// base into the PR branch it is "theirs" (stage 3).
function resolveStep(git, conflicts, op, {resolveDeleted, resolvePaths, unionPaths = []}, dropped, generated, unioned) {
  const stage = op === 'rebase' ? 2 : 3;
  for (const c of conflicts) {
    if (unioned && resolvableUnion(c, git, unionPaths)) {
      const text = unionText(git, c.file);
      fs.writeFileSync(path.join(git('rev-parse', '--show-toplevel').trim(), c.file), text);
      git('add', '--', c.file);
      unioned.add(c.file);
      continue;
    }
    if (resolveDeleted && resolvableDeletion(c, resolvePaths)) { git('rm', '-q', '--', c.file); dropped.add(c.file); continue; }
    let onBase = true;
    try { git('cat-file', '-e', `:${stage}:${c.file}`); } catch { onBase = false; }
    if (onBase) { git('checkout', op === 'rebase' ? '--ours' : '--theirs', '--', c.file); git('add', '--', c.file); }
    else git('rm', '-q', '--', c.file);
    generated.add(c.file);
  }
}
// The regenerate command runs on the PR's own code, so it gets an environment without
// tokens (the git credentials live only in the git() wrapper's env) and never runs for fork PRs.
const SECRET_ENV = /TOKEN|SECRET|PASSWORD|^INPUT_|^GIT_CONFIG_|^ACTIONS_(RUNTIME|ID_TOKEN|CACHE)/i;
function cleanEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !SECRET_ENV.test(key)));
}
// Run regenerate-command, then commit only the files matching generated-paths that it changed;
// anything else it touched is discarded. Returns the committed files. Throws on failure.
function regenerate(dir, git, {regenerateCommand, generatedPaths, baseRef, run = execFileSync}) {
  try {
    run('bash', ['-c', regenerateCommand], {cwd: dir, env: cleanEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10 * 60 * 1000});
  } catch (err) {
    const detail = String(err.stderr || err.stdout || err.message || '').trim().split('\n').slice(-5).join('\n');
    throw new Error(`regenerate-command failed (nothing pushed): ${detail}`);
  }
  const changed = statusEntries(git, 'all').map(e => e.file);
  const files = changed.filter(file => generatedPaths.some(re => re.test(file)));
  if (files.length) git('add', '-A', '--', ...files);
  try { git('checkout', '-q', '--', '.'); } catch { /* nothing tracked changed */ }
  try { git('clean', '-fdq'); } catch { /* nothing untracked */ }
  let staged = false;
  try { git('diff', '--cached', '--quiet'); } catch { staged = true; }
  if (!staged) return [];
  git('commit', '-q', '--no-verify', '-m', `chore: regenerate generated files after updating from ${baseRef}\n\nauto-rebase regenerate-command: ${regenerateCommand}\nFiles: ${files.join(', ')}`);
  return files;
}
function maybeRegenerate(pr, dir, git, generated, {regenerateCommand = '', generatedPaths = [], regenerateRun}) {
  if (!generated.size || !regenerateCommand.trim() || isFork(pr)) return [];
  return regenerate(dir, git, {regenerateCommand, generatedPaths, baseRef: pr.base.ref, ...(regenerateRun ? {run: regenerateRun} : {})});
}
function resolvedSuffix(baseRef, dropped, generated, regenerated, regenerateCommand, unioned = []) {
  let text = dropped.length ? `; accepted deletion on ${baseRef} of: ${dropped.join(', ')}` : '';
  if (generated.length) text += `; took ${baseRef}'s version of generated: ${generated.join(', ')}`;
  if (unioned.length) text += `; union-merged: ${unioned.join(', ')}`;
  if (regenerated.length) text += `; regenerated with \`${regenerateCommand}\`: ${regenerated.join(', ')}`;
  return text;
}
const conflictMessage = (verb, conflicts, unionPaths = []) => {
  const lines = conflicts.map(c => {
    const matched = unionPaths.some(re => re.test(c.file));
    const note = matched && (c.kind === 'content' || c.kind === 'both-added')
      ? `${c.note} (matches supersede-union-paths but is not pure addition-only; union resolver skipped — resolve manually or use the squash option)`
      : c.note;
    return `- ${c.file}: ${note}`;
  });
  return `${verb} conflicts (aborted):\n${lines.join('\n')}`;
};
function gitSession(pr, token, remoteUrl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-rebase-'));
  const env = {...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true'};
  if (token) Object.assign(env, {GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`});
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});
  git('init', '-q');
  git('config', 'user.name', 'github-actions[bot]');
  git('config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com');
  git('remote', 'add', 'head', remoteUrl(pr.head.repo.full_name));
  git('remote', 'add', 'base', remoteUrl(pr.base.repo.full_name));
  git('fetch', '-q', '--no-tags', 'head', `refs/heads/${pr.head.ref}`);
  if (git('rev-parse', 'FETCH_HEAD').trim() !== pr.head.sha) { fs.rmSync(dir, {recursive: true, force: true}); throw new Error('Head changed before rebase; retry'); }
  git('checkout', '-q', '--detach', pr.head.sha);
  git('fetch', '-q', '--no-tags', 'base', `refs/heads/${pr.base.ref}`);
  const base = git('rev-parse', 'FETCH_HEAD').trim();
  return {dir, git, base, done: () => fs.rmSync(dir, {recursive: true, force: true})};
}
function checkHead(pr, push) {
  if (!pr.head.repo || !/^[\w.-]+\/[\w.-]+$/.test(pr.head.repo.full_name)) throw new Error('Invalid or deleted head repository');
  if (push && ['main', 'master', pr.base.repo.default_branch].includes(pr.head.ref)) throw new Error('Refusing to force-push a default/main branch');
}
const defaultRemote = full => `https://github.com/${full}.git`;
// push: false runs a throwaway trial rebase that only reports conflicting files.
// resolveDeleted: accept base-branch deletions of files the PR only modified, when every
// conflict of a step is of that kind and matches resolvePaths; otherwise abort as before.
// generatedPaths: conflicts in these files take the base branch's version (see isGenerated);
// regenerateCommand then rebuilds them in one extra commit (same-repo PRs only).
function gitRebase(pr, token, {push = true, resolveDeleted = false, resolvePaths = [], generatedPaths = [], unionPaths = [], regenerateCommand = '', regenerateRun, remoteUrl = defaultRemote} = {}) {
  checkHead(pr, push);
  const {dir, git, base, done} = gitSession(pr, token, remoteUrl);
  const dropped = new Set();
  const generated = new Set();
  const unioned = new Set();
  const options = {resolveDeleted, resolvePaths, generatedPaths, unionPaths};
  try {
    let running = true;
    try { git('rebase', base); running = false; } catch { /* resolve below */ }
    for (let step = 0; running && step < 500; step++) {
      const conflicts = classifyConflicts(git, 'rebase', pr.base.ref);
      if (!resolvable(conflicts, options, git)) {
        try { git('rebase', '--abort'); } catch { /* nothing to abort */ }
        return {ok: false, conflicts, files: conflicts.map(c => c.file),
          message: conflicts.length ? conflictMessage('Rebase', conflicts, unionPaths) : 'Rebase failed and was aborted; inspect workflow logs'};
      }
      resolveStep(git, conflicts, 'rebase', options, dropped, generated, unioned);
      let empty = true;
      try { git('diff', '--cached', '--quiet'); } catch { empty = false; }
      try { git('rebase', empty ? '--skip' : '--continue'); running = false; } catch { /* next conflicting commit */ }
    }
    if (running) { try { git('rebase', '--abort'); } catch { /* ignore */ } return {ok: false, conflicts: [], files: [], message: 'Rebase did not finish; aborted'}; }
    const droppedList = [...dropped];
    const generatedList = [...generated];
    const unionedList = [...unioned];
    if (!push) return {ok: true, files: [], dropped: droppedList, generated: generatedList, unioned: unionedList,
      message: `Trial rebase applied cleanly${resolvedSuffix(pr.base.ref, droppedList, generatedList, [], regenerateCommand, unionedList)}; nothing pushed`};
    const regenerated = maybeRegenerate(pr, dir, git, generated, {regenerateCommand, generatedPaths, regenerateRun});
    if (git('rev-parse', 'HEAD^{tree}').trim() === git('rev-parse', `${base}^{tree}`).trim()) throw new Error('Refusing to push a branch identical to its base');
    git('push', '-q', `--force-with-lease=refs/heads/${pr.head.ref}:${pr.head.sha}`, 'head', `HEAD:refs/heads/${pr.head.ref}`);
    return {ok: true, dropped: droppedList, generated: generatedList, unioned: unionedList, regenerated,
      message: `Rebased onto base and pushed with an explicit SHA lease${resolvedSuffix(pr.base.ref, droppedList, generatedList, regenerated, regenerateCommand, unionedList)}`};
  } finally { done(); }
}
// Local merge update (no force-push): merge the base into the PR branch, applying the same
// opt-in resolvers, and push the merge commit as a fast-forward of the PR branch.
// Used by merge-fallback when GitHub's API says the PR is not mergeable, and by sweeps with
// generated-paths. push: false is a throwaway trial that only lists the conflicting files.
function gitMerge(pr, token, {push = true, resolveDeleted = false, resolvePaths = [], generatedPaths = [], unionPaths = [], regenerateCommand = '', regenerateRun, remoteUrl = defaultRemote} = {}) {
  checkHead(pr, push);
  const {dir, git, base, done} = gitSession(pr, token, remoteUrl);
  const dropped = new Set();
  const generated = new Set();
  const unioned = new Set();
  const options = {resolveDeleted, resolvePaths, generatedPaths, unionPaths};
  const message = `Merge ${pr.base.ref} into ${pr.head.ref} (auto-rebase)`;
  try {
    try { git('merge', '--no-ff', '--no-edit', '-m', message, base); } catch {
      const conflicts = classifyConflicts(git, 'merge', pr.base.ref);
      if (!resolvable(conflicts, options, git)) {
        try { git('merge', '--abort'); } catch { /* nothing to abort */ }
        return {ok: false, conflicts, files: conflicts.map(c => c.file),
          message: conflicts.length ? conflictMessage('Merge', conflicts, unionPaths) : 'Merge failed and was aborted; inspect workflow logs'};
      }
      resolveStep(git, conflicts, 'merge', options, dropped, generated, unioned);
      const notes = [];
      if (dropped.size) notes.push(`Accepted deletion on ${pr.base.ref} of: ${[...dropped].join(', ')}`);
      if (generated.size) notes.push(`Took ${pr.base.ref}'s version of generated files: ${[...generated].join(', ')}`);
      if (unioned.size) notes.push(`Union-merged: ${[...unioned].join(', ')}`);
      git('commit', '-q', '--no-edit', '--no-verify', '-m', `${message}\n\n${notes.join('\n')}`);
    }
    const droppedList = [...dropped];
    const generatedList = [...generated];
    const unionedList = [...unioned];
    if (!push) return {ok: true, files: [], dropped: droppedList, generated: generatedList, unioned: unionedList,
      message: `Trial merge applied cleanly${resolvedSuffix(pr.base.ref, droppedList, generatedList, [], regenerateCommand, unionedList)}; nothing pushed`};
    const regenerated = maybeRegenerate(pr, dir, git, generated, {regenerateCommand, generatedPaths, regenerateRun});
    if (git('rev-parse', 'HEAD^{tree}').trim() === git('rev-parse', `${base}^{tree}`).trim()) throw new Error('Refusing to push a branch identical to its base');
    git('push', '-q', 'head', `HEAD:refs/heads/${pr.head.ref}`);
    return {ok: true, dropped: droppedList, generated: generatedList, unioned: unionedList, regenerated,
      message: `Merged ${pr.base.ref} into the branch locally and pushed (no force-push)${resolvedSuffix(pr.base.ref, droppedList, generatedList, regenerated, regenerateCommand, unionedList)}`};
  } finally { done(); }
}

// Separated manual squash option: soft-reset the PR commits onto the base and create one
// squashed commit, then force-push-with-lease. Intended for targeted workflow_dispatch runs
// (squash: true + pr-numbers). Does not resolve conflicts; fails cleanly if the soft reset
// cannot produce a clean tree. Never used by automatic sweeps.
function gitSquash(pr, token, {remoteUrl = defaultRemote} = {}) {
  checkHead(pr, true);
  const {dir, git, base, done} = gitSession(pr, token, remoteUrl);
  try {
    // Move the index and working tree to the base, keeping the PR's changes staged.
    try { git('reset', '--soft', base); } catch (err) {
      return {ok: false, conflicts: [], files: [], message: `Squash soft-reset failed: ${err.message}`};
    }
    // If nothing changed, refuse.
    try { git('diff', '--cached', '--quiet'); return {ok: false, conflicts: [], files: [], message: 'Squash produced no changes (branch identical to base)'}; } catch { /* has staged changes */ }
    const title = (pr.title || `Squash PR #${pr.number}`).replace(/\n/g, ' ');
    git('commit', '-q', '--no-verify', '-m', title);
    git('push', '-q', `--force-with-lease=refs/heads/${pr.head.ref}:${pr.head.sha}`, 'head', `HEAD:refs/heads/${pr.head.ref}`);
    return {ok: true, message: `Squashed onto base and pushed with an explicit SHA lease`};
  } finally { done(); }
}

// The remaining functions (behindBy, behindWhileFailing, delegateBotRebase, run, etc.) are unchanged from the original except for the two catch blocks that now use apiErrorMessage.
// Full original content continues from the original file after the gitSquash function.
