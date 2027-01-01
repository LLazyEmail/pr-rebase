const assert = require('node:assert/strict');
const {run} = require('../actions/auto-rebase/rebase');

(async () => {
  const pr = {number: 1, state: 'open', mergeable: true, mergeable_state: 'behind',
    user: {login: 'someone'}, body: '', base: {ref: 'main', repo: {full_name: 'o/r'}},
    head: {sha: 'aaa', ref: 'change', repo: {full_name: 'o/r'}}};
  let error = 'Bad gateway';
  let listError = false;
  const comments = [];
  const warnings = [];
  let failed = false;
  const github = {rest: {
    pulls: {
      get: async () => ({data: pr}),
      updateBranch: async () => {throw Object.assign(new Error(error), {status: 502});},
      list: async () => ({data: [pr]})
    },
    issues: {
      createComment: async p => comments.push({body: p.body, created_at: pr.head.sha === 'aaa' ? '2027-01-01T01:00:00Z' : pr.head.sha === 'bbb' ? '2027-01-01T02:00:00Z' : '2027-01-01T06:00:00Z', user: {type: 'Bot'}}),
      listComments: 'listComments'
    },
    git: {getCommit: async () => ({data: {committer: {date: pr.head.sha === 'legacy-new' ? '2027-01-01T05:00:00Z' : pr.head.sha === 'bbb' ? '2027-01-01T01:30:00Z' : '2026-12-31T00:00:00Z'}}})},
    repos: {compareCommitsWithBasehead: async () => ({data: {behind_by: 1}})}
  }, paginate: async (fn) => {
    if (fn === 'listComments') {
      if (listError) throw new Error('cannot list comments');
      return comments;
    }
    return [pr];
  }};
  const summary = {addHeading() {return this;}, addCodeBlock() {return this;}, async write() {}};
  const infos = [];
  const core = {summary, info: m => infos.push(m), warning: m => warnings.push(m), error() {}, setFailed() {failed = true;}};
  async function sweep(numbers = '') {
    failed = false;
    await run({github, context: {repo: {owner: 'o', repo: 'r'}}, core, numbers, token: 't', listSkippedConflicts: false});
    assert.equal(failed, true);
  }

  comments.push({body: 'Auto-rebase: Failed: Bad gateway', created_at: '2027-01-01T04:00:00Z',
    user: {type: 'User'}, author_association: 'NONE'});
  await sweep();
  assert.equal(comments.length, 2, 'a contributor comment must not suppress the report');
  assert.equal(comments[1].body, 'Auto-rebase: Failed: Bad gateway');
  await sweep();
  await sweep('1');
  assert.equal(comments.length, 2, 'repeated sweeps must not duplicate the failure');
  assert.match(infos[infos.length - 1], /Failed: Bad gateway/);

  error = 'Another failure';
  await sweep();
  assert.equal(comments.length, 3);
  error = 'Bad gateway';
  await sweep();
  assert.equal(comments.length, 3);

  pr.head.sha = 'bbb';
  await sweep();
  assert.equal(comments.length, 4, 'a new head gets its own failure report');

  comments.splice(0, comments.length, {body: 'Auto-rebase: Failed: Bad gateway', created_at: '2027-01-01T02:00:00Z', user: {type: 'Bot'}});
  await sweep();
  assert.equal(comments.length, 1, 'legacy comments for the current head prevent duplicates');
  pr.head.sha = 'legacy-new';
  await sweep();
  assert.equal(comments.length, 2);

  listError = true;
  pr.head.sha = 'ccc';
  await sweep();
  assert.equal(comments.length, 2);
  assert.match(warnings.join('\n'), /cannot list comments/);
  console.log('auto-rebase failure comments tests: ok');
})().catch(e => {console.error(e); process.exitCode = 1;});
