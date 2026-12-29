// Manual squash: targeted PR selection, fork and protected-branch skips, failure isolation,
// and rewriting/cleaning up real local Git repositories. No network access.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {run, gitSquash} = require('../actions/auto-rebase/rebase');

const tests = [];
const test = (name, fn) => tests.push({name, fn});
const repo = {owner: 'o', repo: 'r'};
const makePr = (number, headRepo = {full_name: 'o/r'}) => ({
  number, state: 'open', mergeable: true, mergeable_state: 'clean',
  head: {sha: 'abc', ref: 'feature-' + number, repo: headRepo},
  base: {ref: 'main', repo: {full_name: 'o/r', default_branch: 'main'}},
});

function harness(prs = []) {
  const st = {gets: [], squashes: [], comments: [], warnings: [], infos: [], failures: []};
  const byNumber = new Map(prs.map(p => [p.number, p]));
  const github = {
    rest: {
      pulls: {
        list: 'list',
        get: async params => {
          assert.equal(params.owner, repo.owner);
          assert.equal(params.repo, repo.repo);
          st.gets.push(params.pull_number);
          if (!byNumber.has(params.pull_number)) throw new Error('Not Found');
          return {data: byNumber.get(params.pull_number)};
        },
      },
      issues: {
        createComment: async p => { st.comments.push([p.issue_number, p.body]); },
      },
    },
    paginate: async () => { throw new Error('manual squash must never enumerate all PRs'); },
  };
  const core = {
    info: m => st.infos.push(m),
    warning: m => st.warnings.push(m),
    setFailed: m => st.failures.push(m),
  };
  const go = opts => run({
    github, context: {repo}, core, squash: true, token: 'test-token',
    squashFn: (pr, token) => {
      st.squashes.push([pr.number, token]);
      return {ok: true, message: 'Squashed #' + pr.number};
    },
    ...opts,
  });
  return {st, go, github};
}

test('squash refuses missing or whitespace-only PR selections', async () => {
  for (const opts of [{}, {numbers: ''}, {numbers: ' \t\r\n '}]) {
    const h = harness([makePr(1)]);
    await h.go(opts);
    assert.equal(h.st.failures.length, 1);
    assert.match(h.st.failures[0], /squash requires pr-numbers.*refusing to squash all open PRs/);
    assert.deepEqual(h.st.gets, []);
    assert.deepEqual(h.st.squashes, []);
  }
});

test('squash rejects the entire selection when any PR number is invalid', async () => {
  for (const numbers of ['1,', ',1', '1,,2', '1,0', '1,-2', '1,02', '1,#2', '1 2', '1,2.5']) {
    const h = harness([makePr(1), makePr(2)]);
    await assert.rejects(h.go({numbers}), /pr-numbers must be comma-separated positive integers/, numbers);
    assert.deepEqual(h.st.gets, [], numbers);
    assert.deepEqual(h.st.squashes, [], numbers);
  }
});

test('squash deduplicates a whitespace-separated target list and keeps first-seen order', async () => {
  const h = harness([makePr(1), makePr(2), makePr(3), makePr(4)]);
  await h.go({numbers: '\n 3,\t1, 3 ,2,\r\n1 '});
  assert.deepEqual(h.st.gets, [3, 1, 2]);
  assert.deepEqual(h.st.squashes, [[3, 'test-token'], [1, 'test-token'], [2, 'test-token']]);
  assert.deepEqual(h.st.comments, [[3, 'Squashed #3'], [1, 'Squashed #1'], [2, 'Squashed #2']]);
  assert.deepEqual(h.st.failures, []);
});

test('squash skips fork and deleted-fork PRs without failing or posting comments', async () => {
  const h = harness([makePr(1, {full_name: 'contributor/r'}), makePr(2, null), makePr(3)]);
  await h.go({numbers: '1,2,3', commentOnUpdate: false});
  assert.deepEqual(h.st.squashes, [[3, 'test-token']]);
  assert.deepEqual(h.st.warnings, ['#1: skipping squash on fork PR', '#2: skipping squash on fork PR']);
  assert.deepEqual(h.st.infos, ['#3: Squashed #3']);
  assert.deepEqual(h.st.comments, []);
  assert.deepEqual(h.st.failures, []);
});

test('squash continues after failed results and thrown errors, failing the run once', async () => {
  const h = harness([makePr(1), makePr(3), makePr(4)]);
  const attempted = [];
  await h.go({
    numbers: '1,2,3,4',
    squashFn: async pr => {
      attempted.push(pr.number);
      if (pr.number === 1) return {ok: false, message: 'no changes'};
      if (pr.number === 3) throw new Error('push rejected');
      return {ok: true, message: 'done'};
    },
  });
  assert.deepEqual(attempted, [1, 3, 4]);
  assert.deepEqual(h.st.warnings, [
    '#1: squash failed: no changes',
    '#2: squash error: Not Found',
    '#3: squash error: push rejected',
  ]);
  assert.deepEqual(h.st.comments, [[4, 'done']]);
  assert.deepEqual(h.st.failures, ['One or more squashes failed']);
});

test('squash reports a comment failure and still processes later selected PRs', async () => {
  const h = harness([makePr(1), makePr(2)]);
  h.github.rest.issues.createComment = async p => {
    if (p.issue_number === 1) throw new Error('comment denied');
    h.st.comments.push([p.issue_number, p.body]);
  };
  await h.go({numbers: '1,2'});
  assert.deepEqual(h.st.squashes, [[1, 'test-token'], [2, 'test-token']]);
  assert.deepEqual(h.st.warnings, ['#1: squash error: comment denied']);
  assert.deepEqual(h.st.comments, [[2, 'Squashed #2']]);
  assert.deepEqual(h.st.failures, ['One or more squashes failed']);
});

function gitFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'squash-test-'));
  const bare = path.join(root, 'remote.git');
  const work = path.join(root, 'work');
  const temp = path.join(root, 'temp');
  fs.mkdirSync(temp);
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=T', '-c', 'user.email=t@example.com',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args,
  ], {cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
  const remote = (...args) => execFileSync('git', ['--git-dir', bare, ...args],
    {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
  let pr;
  const cleanup = () => fs.rmSync(root, {recursive: true, force: true});
  try {
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    execFileSync('git', ['init', '-q', '-b', 'main', work]);
    git('remote', 'add', 'origin', bare);
    fs.writeFileSync(path.join(work, 'keep.txt'), 'original\n');
    fs.writeFileSync(path.join(work, 'remove.txt'), 'remove me\n');
    git('add', '.');
    git('commit', '-qm', 'initial');
    git('checkout', '-qb', 'feature');
    fs.writeFileSync(path.join(work, 'keep.txt'), 'first change\n');
    git('commit', '-qam', 'first');
    git('rm', '-q', 'remove.txt');
    fs.writeFileSync(path.join(work, 'додано file.txt'), 'added\n');
    git('add', '.');
    git('commit', '-qm', 'second');
    fs.writeFileSync(path.join(work, 'keep.txt'), 'final change\n');
    git('commit', '-qam', 'third');
    git('push', '-q', 'origin', 'main', 'feature');
    pr = makePr(42);
    Object.assign(pr, {title: 'Improve files', commits: 3});
    pr.head.ref = 'feature';
    pr.head.sha = remote('rev-parse', 'refs/heads/feature');
  } catch (err) {
    cleanup();
    throw err;
  }
  return {
    root, bare, work, temp, git, remote, pr, cleanup,
    head: () => remote('rev-parse', 'refs/heads/feature'),
    main: () => remote('rev-parse', 'refs/heads/main'),
    squash(options = {}) {
      const previous = process.env.TMPDIR;
      process.env.TMPDIR = temp;
      try {
        return gitSquash(pr, '', {remoteUrl: () => bare, ...options});
      } finally {
        if (previous === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = previous;
        assert.deepEqual(fs.readdirSync(temp), [], 'squash removes its temporary working directory');
      }
    },
  };
}

async function withGit(fn) {
  const f = gitFixture();
  try { await fn(f); } finally { f.cleanup(); }
}

test('squash combines several commits while preserving the final tree and main', () => withGit(f => {
  f.pr.title = 'Improve files\nand\nremove unused content';
  const main = f.main();
  const original = f.pr.head.sha;
  const result = f.squash();
  assert.deepEqual(result, {ok: true, message: 'Squashed 3 onto main and force-pushed with lease'});
  const head = f.head();
  assert.notEqual(head, original);
  assert.equal(f.remote('show', '-s', '--format=%P', head), main);
  assert.equal(f.remote('rev-parse', head + '^{tree}'), f.remote('rev-parse', original + '^{tree}'));
  assert.equal(f.remote('show', '-s', '--format=%B', head),
    'Improve files and remove unused content\n\nSquashed by auto-rebase manual squash option.\nPR: #42');
  assert.equal(f.main(), main);
  assert.equal(f.remote('show', head + ':додано file.txt'), 'added');
  assert.throws(() => f.remote('cat-file', '-e', head + ':remove.txt'));
}));

test('squash uses a fallback title when the PR has no title or commit count', () => withGit(f => {
  delete f.pr.title;
  delete f.pr.commits;
  const result = f.squash();
  assert.equal(result.ok, true);
  assert.equal(result.message, 'Squashed commits onto main and force-pushed with lease');
  assert.equal(f.remote('show', '-s', '--format=%s', f.head()), 'Squash PR #42');
}));

test('squash does not push a PR whose commits revert all of their changes', () => withGit(f => {
  f.git('checkout', '-q', '-b', 'reverted', 'main');
  fs.writeFileSync(path.join(f.work, 'temporary.txt'), 'temporary\n');
  f.git('add', '.');
  f.git('commit', '-qm', 'add temporary file');
  f.git('rm', '-q', 'temporary.txt');
  f.git('commit', '-qm', 'remove temporary file');
  f.git('push', '-q', 'origin', 'reverted');
  f.pr.head.ref = 'reverted';
  f.pr.head.sha = f.remote('rev-parse', 'refs/heads/reverted');
  const before = f.remote('show-ref');
  assert.deepEqual(f.squash(), {
    ok: false, conflicts: [], files: [],
    message: 'Squash produced no changes (branch identical to base)',
  });
  assert.equal(f.remote('show-ref'), before);
}));

test('squash aborts before rewriting when the PR head changed after it was read', () => withGit(f => {
  const actual = f.head();
  f.pr.head.sha = f.main();
  assert.throws(() => f.squash(), /Head changed before rebase; retry/);
  assert.equal(f.head(), actual);
}));

test('squash lease preserves a concurrent push made before the squash writes', () => withGit(f => {
  fs.writeFileSync(path.join(f.work, 'concurrent.txt'), 'newer work\n');
  f.git('add', '.');
  f.git('commit', '-qm', 'concurrent change');
  const concurrent = f.git('rev-parse', 'HEAD');
  f.git('push', '-q', 'origin', 'HEAD:refs/heads/concurrent');
  const wrapper = path.join(f.root, 'bin');
  fs.mkdirSync(wrapper);
  const realGit = execFileSync('bash', ['-c', 'command -v git'], {encoding: 'utf8'}).trim();
  const script = path.join(wrapper, 'git');
  fs.writeFileSync(script, '#!' + process.execPath + '\n' + [
    "const {execFileSync} = require('node:child_process');",
    'const args = process.argv.slice(2);',
    'const real = ' + JSON.stringify(realGit) + ';',
    "if (args[2] === 'push') {",
    '  execFileSync(real, ' + JSON.stringify(['--git-dir', f.bare, 'update-ref', 'refs/heads/feature', concurrent]) + ', {stdio: "inherit"});',
    '}',
    'try { execFileSync(real, args, {stdio: "inherit"}); } catch (e) { process.exit(e.status || 1); }',
  ].join('\n') + '\n');
  fs.chmodSync(script, 0o755);
  const previous = process.env.PATH;
  try {
    process.env.PATH = wrapper + path.delimiter + previous;
    assert.throws(() => f.squash(), err => {
      assert.match(String(err.stderr), /stale info|rejected/);
      return true;
    });
  } finally {
    process.env.PATH = previous;
  }
  assert.equal(f.head(), concurrent);
}));

test('squash reports a rejected push and removes its working directory', () => withGit(f => {
  const hook = path.join(f.bare, 'hooks', 'pre-receive');
  fs.writeFileSync(hook, '#!/bin/sh\necho squash-push-denied >&2\nexit 1\n');
  fs.chmodSync(hook, 0o755);
  const before = f.remote('show-ref');
  assert.throws(() => f.squash(), err => {
    assert.match(String(err.stderr), /squash-push-denied/);
    return true;
  });
  assert.equal(f.remote('show-ref'), before);
}));

test('squash refuses protected branches and invalid head repositories before accessing the remote', () => {
  let accessed = 0;
  const remoteUrl = () => { accessed++; throw new Error('unexpected remote access'); };
  for (const ref of ['main', 'master', 'trunk']) {
    const pr = makePr(1);
    pr.head.ref = ref;
    pr.base.repo.default_branch = 'trunk';
    assert.throws(() => gitSquash(pr, '', {remoteUrl}), /Refusing to force-push a default\/main branch/);
  }
  for (const head of [null, {full_name: ''}, {full_name: '../o/r'}, {full_name: 'o/r;bad'}]) {
    assert.throws(() => gitSquash(makePr(1, head), '', {remoteUrl}), /Invalid or deleted head repository/);
  }
  assert.equal(accessed, 0);
});

test('manual squash run integrates real Git history with a mixed set of selected PRs', async () => {
  const f = gitFixture();
  try {
    const h = harness([f.pr, makePr(43, {full_name: 'contributor/r'})]);
    await h.go({numbers: '43,42,42', squashFn: pr => {
      assert.equal(pr.number, 42);
      return f.squash();
    }});
    assert.deepEqual(h.st.failures, []);
    assert.deepEqual(h.st.warnings, ['#43: skipping squash on fork PR']);
    assert.deepEqual(h.st.comments, [[42, 'Squashed 3 onto main and force-pushed with lease']]);
    assert.equal(f.remote('show', '-s', '--format=%P', f.head()), f.main());
  } finally {
    f.cleanup();
  }
});

(async () => {
  for (const t of tests) {
    await t.fn();
    console.log('ok - ' + t.name);
  }
  console.log('auto-rebase squash tests: ' + tests.length + ' passed');
})().catch(err => { console.error(err); process.exitCode = 1; });
