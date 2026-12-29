// Keep-both-sides rebases and sweep decisions: union-only resolution, atomic aborts,
// clean/blocked/unstable PR selection, and read-only skipped-conflict listings.
// Real Git against local bare repositories; GitHub API calls are mocked.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const R = require('../actions/auto-rebase/rebase');
const {parsePaths} = require('../actions/auto-rebase/supersede');

const tests = [];
const test = (name, fn) => tests.push({name, fn});
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rebase-union-sweep-'));
const apiError = (status, message) => Object.assign(new Error(message), {status});

const INITIAL = {
  'docs/list.md': '# List\nalpha\nbeta\n',
  'docs/manual.md': 'original\n',
  'docs/generated.md': 'generated original\n',
  'README.md': 'readme\n',
};
const LIST = parsePaths('docs/list.md');
const SKIPPED = 'Skipped: conflicts need a manual rebase or a dispatch with rebase-conflicts: true';
const PR_LIST = INITIAL['docs/list.md'] + 'from PR\n';
const BASE_LIST = INITIAL['docs/list.md'] + 'from base\n';

// Each change maps a file to its new content, or to null to delete it.
function fixture(prCommits, baseChanges) {
  const dir = fs.mkdtempSync(path.join(root, 'case-'));
  const bare = path.join(dir, 'remote.git');
  const work = path.join(dir, 'work');
  const sh = (...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com',
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args],
  {cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
  const remote = (...args) => execFileSync('git', ['--git-dir', bare, ...args],
    {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  sh('remote', 'add', 'origin', bare);
  const commit = (changes, message) => {
    for (const [file, text] of Object.entries(changes)) {
      const p = path.join(work, file);
      if (text === null) fs.rmSync(p);
      else {
        fs.mkdirSync(path.dirname(p), {recursive: true});
        fs.writeFileSync(p, text);
      }
    }
    sh('add', '-A');
    sh('commit', '-qm', message);
  };
  commit(INITIAL, 'initial');
  sh('checkout', '-qb', 'feature');
  prCommits.forEach((changes, i) => commit(changes, 'pr commit ' + (i + 1)));
  sh('push', '-q', 'origin', 'feature');
  sh('checkout', '-q', 'main');
  commit(baseChanges, 'base change');
  sh('push', '-q', 'origin', 'main');
  const refs = () => ({main: remote('rev-parse', 'refs/heads/main'), feature: remote('rev-parse', 'refs/heads/feature')});
  const before = refs();
  const pr = {
    number: 1, title: 'Feature', state: 'open', mergeable: false, mergeable_state: 'dirty', labels: [],
    head: {ref: 'feature', sha: before.feature, repo: {full_name: 'o/r'}},
    base: {ref: 'main', repo: {full_name: 'o/r', default_branch: 'main'}},
  };
  return {
    pr, before, refs, remote,
    files: () => remote('ls-tree', '-r', '--name-only', 'refs/heads/feature').split('\n'),
    show: file => remote('show', 'refs/heads/feature:' + file),
    unchanged: () => assert.deepEqual(refs(), before, 'remote branches must not change'),
    rebase: opts => R.gitRebase(pr, '', {remoteUrl: () => bare, ...opts}),
    merge: opts => R.gitMerge(pr, '', {remoteUrl: () => bare, ...opts}),
  };
}

function harness(prs, options = {}) {
  const byNumber = new Map(prs.map(p => [p.number, p]));
  const st = {comments: [], updates: [], compares: [], addedLabels: [], removedLabels: [],
    rebases: [], merges: [], warnings: [], errors: [], failures: [], rows: []};
  const github = {
    paginate: async fn => {
      if (fn === 'list') return prs.map(p => ({number: p.number}));
      if (fn === 'listComments') return st.comments;
      throw new Error('unexpected paginate: ' + fn);
    },
    rest: {
      pulls: {
        list: 'list',
        get: async ({pull_number}) => ({data: byNumber.get(pull_number)}),
        updateBranch: async p => { st.updates.push(p); },
      },
      repos: {
        compareCommitsWithBasehead: async p => {
          st.compares.push(p.basehead);
          const pr = prs.find(item => p.basehead === 'main...' + item.head.sha);
          const value = options.behind ? options.behind[pr.number] : 1;
          if (value instanceof Error) throw value;
          return {data: {behind_by: value}};
        },
      },
      issues: {
        listComments: 'listComments',
        createComment: async p => { st.comments.push({id: st.comments.length + 1, issue_number: p.issue_number, body: p.body}); },
        updateComment: async p => { st.comments.find(c => c.id === p.comment_id).body = p.body; },
        addLabels: async p => {
          if (options.addLabelError) throw options.addLabelError;
          st.addedLabels.push([p.issue_number, ...p.labels]);
        },
        removeLabel: async p => {
          st.removedLabels.push([p.issue_number, p.name]);
          if (options.removeLabelError) throw options.removeLabelError;
        },
      },
    },
  };
  const summary = {
    addHeading() { return this; },
    addCodeBlock() { return this; },
    addTable(t) { st.rows = t.slice(1); return this; },
    async write() {},
  };
  const core = {summary, info() {}, warning: m => st.warnings.push(m), error: m => st.errors.push(m),
    setFailed: m => st.failures.push(m)};
  return {
    st,
    go: (f, opts = {}) => R.run({
      github, context: {repo: {owner: 'o', repo: 'r'}}, core,
      rebase: (p, t, o) => {
        st.rebases.push([p.number, o]);
        if (!f) throw new Error('unexpected rebase');
        return f.rebase(o);
      },
      merge: (p, t, o) => {
        st.merges.push([p.number, o]);
        if (!f) throw new Error('unexpected merge');
        return f.merge(o);
      },
      ...opts,
    }),
  };
}

const mockPr = (number, state, extra = {}) => ({
  number, title: 'PR ' + number, state: 'open', mergeable: state !== 'dirty', mergeable_state: state, labels: [],
  head: {sha: 'sha' + number, ref: 'feature-' + number, repo: {full_name: 'o/r'}},
  base: {ref: 'main', repo: {full_name: 'o/r', default_branch: 'main'}},
  ...extra,
});
const statuses = h => h.st.rows.map(r => r[1]);

test('rebase keeps both sides across successive commits and a trial run pushes nothing', () => {
  const f = fixture([
    {'docs/list.md': '# List\nalpha\nfirst addition\nbeta\n'},
    {'docs/list.md': '# List\nalpha\nfirst addition\nsecond addition\nbeta\n'},
  ], {'docs/list.md': '# List\nalpha\nbase addition\nbeta\n'});

  const trial = f.rebase({push: false, unionPaths: LIST});
  assert.equal(trial.ok, true, trial.message);
  assert.deepEqual(trial.unioned, ['docs/list.md']);
  assert.match(trial.message, /Trial rebase applied cleanly; union-merged: docs\/list\.md; nothing pushed/);
  f.unchanged();

  const result = f.rebase({unionPaths: LIST});
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(result.unioned, ['docs/list.md']);
  assert.deepEqual(result.dropped, []);
  assert.deepEqual(result.generated, []);
  const lines = f.show('docs/list.md').split('\n');
  assert.deepEqual([...lines].sort(),
    ['# List', 'alpha', 'first addition', 'second addition', 'base addition', 'beta'].sort());
  assert.equal(lines[0], '# List');
  assert.equal(lines.at(-1), 'beta');
  assert.ok(lines.indexOf('first addition') < lines.indexOf('second addition'));
  const after = f.refs();
  assert.equal(after.main, f.before.main);
  f.remote('merge-base', '--is-ancestor', f.before.main, after.feature);
  assert.equal(f.remote('rev-list', '--merges', '--count', f.before.main + '..' + after.feature), '0');
});

test('both-added files keep both sides only when union paths allow that exact file', () => {
  for (const op of ['rebase', 'merge']) {
    const f = fixture(
      [{'docs/new.md': '- from PR\n- shared\n'}],
      {'docs/new.md': '- from base\n- shared\n'},
    );
    for (const unionPaths of [[], parsePaths('*.md'), parsePaths('docs/new.txt')]) {
      const refused = f[op]({unionPaths});
      assert.equal(refused.ok, false, refused.message);
      assert.deepEqual(refused.conflicts.map(c => [c.file, c.kind]), [['docs/new.md', 'both-added']]);
      f.unchanged();
    }
    const result = f[op]({unionPaths: parsePaths('docs/*.md')});
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(result.unioned, ['docs/new.md']);
    assert.deepEqual(f.show('docs/new.md').split('\n').sort(), ['- from PR', '- from base', '- shared']);
    f.remote('merge-base', '--is-ancestor', f.before.main, f.refs().feature);
    if (op === 'merge') {
      assert.equal(f.remote('rev-parse', 'refs/heads/feature^1'), f.before.feature, 'merge is a fast-forward of the PR');
    }
  }
});

test('union resolution refuses edits or deletions of existing lines on either side', () => {
  const cases = [
    ['PR edit', '# List\nreplaced alpha\nbeta\n', '# List\nalpha added\nbeta\n'],
    ['base removal', PR_LIST, '# List\nalpha\nbase addition\n'],
    ['PR removal', '# List\nbeta\nnew from PR\n', '# List\nalpha\nadded\nbeta\n'],
    ['both edit the same line', '# List\nPR alpha\nbeta\n', '# List\nbase alpha\nbeta\n'],
  ];
  for (const op of ['rebase', 'merge']) {
    for (const [name, prText, baseText] of cases) {
      const f = fixture([{'docs/list.md': prText}], {'docs/list.md': baseText});
      const result = f[op]({unionPaths: LIST});
      assert.equal(result.ok, false, op + ', ' + name + ': ' + result.message);
      assert.deepEqual(result.files, ['docs/list.md']);
      assert.match(result.message, /matches supersede-union-paths but is not pure addition-only/);
      f.unchanged();
    }
    const deleted = fixture([{'docs/list.md': PR_LIST}], {'docs/list.md': null});
    const result = deleted[op]({unionPaths: LIST});
    assert.equal(result.ok, false, result.message);
    assert.deepEqual(result.conflicts.map(c => c.kind), ['deleted-on-main']);
    assert.doesNotMatch(result.message, /union resolver skipped/);
    deleted.unchanged();
  }
});

test('a later unresolvable commit prevents pushing an earlier union resolution', () => {
  const f = fixture([
    {'docs/list.md': PR_LIST},
    {'docs/manual.md': 'edited by PR\n'},
  ], {
    'docs/list.md': BASE_LIST,
    'docs/manual.md': 'edited by base\n',
  });
  const result = f.rebase({unionPaths: LIST});
  assert.equal(result.ok, false, result.message);
  assert.deepEqual(result.conflicts.map(c => [c.file, c.kind]), [['docs/manual.md', 'content']]);
  f.unchanged();
});

test('combined resolvers change a branch only when every conflict is resolvable', () => {
  const f = fixture([{
    'docs/list.md': PR_LIST,
    'docs/generated.md': 'generated by PR\n',
    'docs/manual.md': 'edited by PR\n',
  }], {
    'docs/list.md': BASE_LIST,
    'docs/generated.md': null,
    'docs/manual.md': null,
  });
  for (const op of ['rebase', 'merge']) {
    const partial = f[op]({push: false, unionPaths: LIST, generatedPaths: parsePaths('docs/generated.md')});
    assert.equal(partial.ok, false, partial.message);
    assert.deepEqual([...partial.files].sort(), ['docs/generated.md', 'docs/list.md', 'docs/manual.md']);
    f.unchanged();
  }
  const opts = {
    unionPaths: LIST,
    generatedPaths: parsePaths('docs/generated.md'),
    resolveDeleted: true,
    resolvePaths: parsePaths('docs/manual.md'),
  };
  const trial = f.rebase({...opts, push: false});
  assert.equal(trial.ok, true, trial.message);
  assert.deepEqual(trial.generated, ['docs/generated.md']);
  f.unchanged();

  const merged = f.merge(opts);
  assert.equal(merged.ok, true, merged.message);
  assert.deepEqual(merged.unioned, ['docs/list.md']);
  assert.deepEqual(merged.generated, ['docs/generated.md']);
  assert.deepEqual(merged.dropped, ['docs/manual.md']);
  assert.deepEqual(f.files(), ['README.md', 'docs/list.md']);
  assert.match(f.show('docs/list.md'), /from PR/);
  assert.match(f.show('docs/list.md'), /from base/);
});

test('clean PRs and other non-behind states stay untouched in sweeps and targeted runs', async () => {
  const states = ['clean', 'has_hooks', 'draft'];
  for (const numbers of ['', '1,2,3']) {
    for (const mode of [false, true]) {
      const h = harness(states.map((state, i) => mockPr(i + 1, state)));
      await h.go(null, {numbers, mode, generatedPaths: 'docs/generated.md', supersedeUnionPaths: 'docs/list.md'});
      assert.deepEqual(h.st.compares, []);
      assert.deepEqual(h.st.updates, []);
      assert.deepEqual(h.st.rebases, []);
      assert.deepEqual(h.st.merges, []);
      assert.deepEqual(h.st.comments, []);
      assert.deepEqual(h.st.failures, []);
      assert.deepEqual(statuses(h), ['up to date', 'up to date', 'up to date']);
      assert.deepEqual(h.st.rows.map(r => r[2]), states.map(s => 'No update required (state: ' + s + ')'));
    }
  }
});

test('mixed sweep updates only behind PRs using their expected head SHAs', async () => {
  const prs = [
    mockPr(1, 'clean', {labels: ['has-conflicts']}),
    mockPr(2, 'blocked', {labels: [{name: 'has-conflicts'}]}),
    mockPr(3, 'blocked'),
    mockPr(4, 'unstable'),
    mockPr(5, 'unstable'),
    mockPr(6, 'behind'),
    mockPr(7, 'blocked'),
  ];
  const h = harness(prs, {behind: {2: 3, 3: 0, 4: 2, 5: 0, 7: new Error('API unavailable')}});
  await h.go(null, {commentOnUpdate: false, conflictLabel: 'has-conflicts'});
  assert.deepEqual(h.st.updates, [2, 4, 6].map(n => ({owner: 'o', repo: 'r', pull_number: n, expected_head_sha: 'sha' + n})));
  assert.deepEqual(h.st.compares, ['main...sha2', 'main...sha3', 'main...sha4', 'main...sha5', 'main...sha7']);
  assert.deepEqual(h.st.removedLabels, [[1, 'has-conflicts'], [2, 'has-conflicts']]);
  assert.deepEqual(statuses(h), ['up to date', 'updated', 'up to date', 'updated', 'up to date', 'updated', 'up to date']);
  assert.deepEqual(h.st.warnings, ['#7: could not compare with main: API unavailable']);
  assert.deepEqual(h.st.comments, []);
  assert.deepEqual(h.st.failures, []);
  assert.deepEqual(h.st.rebases, []);
  assert.deepEqual(h.st.merges, []);
});

test('a closed PR does not stop later PRs, and repeated PR numbers run only once', async () => {
  const h = harness([
    mockPr(1, 'behind', {state: 'closed', labels: ['has-conflicts']}),
    mockPr(2, 'clean'),
    mockPr(3, 'behind'),
  ]);
  await h.go(null, {numbers: '1, 2, 2, 3', conflictLabel: 'has-conflicts', commentOnUpdate: false});
  assert.deepEqual(statuses(h), ['failed', 'up to date', 'updated']);
  assert.deepEqual(h.st.updates.map(u => u.pull_number), [3]);
  assert.deepEqual(h.st.comments.map(c => [c.issue_number, c.body]), [[1, 'Auto-rebase: Failed: PR is not open']]);
  assert.equal(h.st.failures.length, 1);
});

test('skipped-conflict listing reads real Git conflicts without changing either branch', async () => {
  const f = fixture(
    [{'docs/list.md': null, 'docs/new.md': 'PR\n'}],
    {'docs/list.md': 'base edit\n', 'docs/new.md': 'base\n'},
  );
  const h = harness([f.pr]);
  await h.go(f);
  assert.equal(h.st.merges.length, 1);
  assert.equal(h.st.merges[0][1].push, false);
  assert.deepEqual(statuses(h), ['conflict (skipped)']);
  const expected = SKIPPED + '\nConflicting files:\n' +
    '- docs/list.md: the PR deletes this file; `main` changed it\n' +
    '- docs/new.md: the PR and `main` both added this file with different content';
  assert.ok(h.st.warnings.includes('#1: ' + expected), h.st.warnings.join('\n'));
  assert.equal(h.st.rows[0][2], expected.replace(/\s+/g, ' ').slice(0, 160));
  assert.deepEqual(h.st.comments, []);
  assert.deepEqual(h.st.failures, []);
  f.unchanged();

  const disabled = harness([f.pr]);
  await disabled.go(null, {listSkippedConflicts: false});
  assert.deepEqual(disabled.st.merges, []);
  assert.deepEqual(disabled.st.rebases, []);
  assert.equal(disabled.st.rows[0][2], SKIPPED);
  assert.deepEqual(disabled.st.failures, []);
  f.unchanged();
});

test('a failed opt-in sweep merge falls back to a read-only or disabled conflict listing', async () => {
  const f = fixture([{'docs/manual.md': 'PR\n'}], {'docs/manual.md': 'base\n'});
  for (const listSkippedConflicts of [true, false]) {
    const h = harness([f.pr]);
    const calls = [];
    await h.go(f, {
      supersedeUnionPaths: 'docs/list.md',
      listSkippedConflicts,
      merge: (p, t, o) => {
        calls.push(o);
        if (calls.length === 1) throw new Error('temporary merge failure');
        return f.merge(o);
      },
    });
    assert.equal(calls[0].resolveDeleted, false);
    assert.notEqual(calls[0].push, false);
    assert.deepEqual(calls.slice(1).map(o => o.push), listSkippedConflicts ? [false] : []);
    assert.ok(h.st.warnings.some(w => /#1: generated-paths merge failed, skipping it: temporary merge failure/.test(w)));
    assert.deepEqual(statuses(h), ['conflict (skipped)']);
    assert.equal(/docs\/manual\.md/.test(h.st.rows[0][2]), listSkippedConflicts);
    assert.deepEqual(h.st.updates, []);
    assert.deepEqual(h.st.comments, []);
    assert.deepEqual(h.st.failures, []);
    f.unchanged();
  }
});

test('explicit rebase mode keeps both sides and removes stale conflict labels', async () => {
  const f = fixture([{'docs/list.md': PR_LIST}], {'docs/list.md': BASE_LIST});
  f.pr.labels = ['has-conflicts'];
  const h = harness([f.pr]);
  await h.go(f, {numbers: '1', mode: true, supersedeUnionPaths: 'docs/list.md',
    conflictLabel: 'has-conflicts', commentOnUpdate: false});
  assert.deepEqual(h.st.failures, []);
  assert.equal(h.st.rebases.length, 1);
  assert.deepEqual(h.st.merges, []);
  assert.deepEqual(statuses(h), ['updated']);
  assert.deepEqual(h.st.removedLabels, [[1, 'has-conflicts']]);
  assert.match(f.show('docs/list.md'), /from PR/);
  assert.match(f.show('docs/list.md'), /from base/);
});

test('fork PR sweeps never push a union merge', async () => {
  const f = fixture([{'docs/list.md': PR_LIST}], {'docs/list.md': BASE_LIST});
  f.pr.head.repo = {full_name: 'contributor/r'};
  const h = harness([f.pr]);
  await h.go(f, {supersedeUnionPaths: 'docs/list.md'});
  assert.deepEqual(h.st.merges.map(([, o]) => o.push), [false]);
  assert.deepEqual(h.st.rebases, []);
  assert.deepEqual(statuses(h), ['conflict (skipped)']);
  assert.deepEqual(h.st.failures, []);
  f.unchanged();
});

test('label errors warn without stopping the sweep, except for an already-removed label', async () => {
  const missing = harness([mockPr(1, 'clean', {labels: ['has-conflicts']}), mockPr(2, 'behind')],
    {removeLabelError: apiError(404, 'Label does not exist')});
  await missing.go(null, {conflictLabel: 'has-conflicts', commentOnUpdate: false});
  assert.deepEqual(missing.st.removedLabels, [[1, 'has-conflicts']]);
  assert.deepEqual(missing.st.warnings, []);

  const denied = harness([mockPr(1, 'clean', {labels: ['has-conflicts']}), mockPr(2, 'behind')],
    {removeLabelError: apiError(403, 'Forbidden')});
  await denied.go(null, {conflictLabel: 'has-conflicts', commentOnUpdate: false});
  assert.deepEqual(denied.st.warnings, ['Could not update label on #1: Forbidden']);
  assert.deepEqual(denied.st.updates.map(u => u.pull_number), [2]);
  assert.deepEqual(denied.st.failures, []);

  const add = harness([mockPr(1, 'dirty'), mockPr(2, 'behind')], {addLabelError: apiError(403, 'Cannot label')});
  await add.go(null, {conflictLabel: 'has-conflicts', listSkippedConflicts: false, commentOnUpdate: false});
  assert.ok(add.st.warnings.includes('Could not update label on #1: Cannot label'));
  assert.deepEqual(add.st.updates.map(u => u.pull_number), [2]);
  assert.deepEqual(statuses(add), ['conflict (skipped)', 'updated']);
  assert.deepEqual(add.st.failures, []);
});

(async () => {
  try {
    for (const {name, fn} of tests) {
      try {
        await fn();
      } catch (err) {
        err.message = name + ': ' + err.message;
        throw err;
      }
      console.log('ok - ' + name);
    }
    console.log('auto-rebase union and sweep tests: ' + tests.length + ' passed');
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
