const assert = require('node:assert/strict');
const {run} = require('../actions/auto-rebase/rebase');

async function exercise(error, {fork = false, fallback = false} = {}) {
  const pr = {number: 1, state: 'open', mergeable: true, mergeable_state: fallback ? 'dirty' : 'behind',
    user: {login: 'someone'}, body: '', base: {ref: 'main', repo: {full_name: 'o/r'}},
    head: {sha: 'aaa', ref: 'change', repo: {full_name: fork ? 'other/r' : 'o/r'}}};
  const comments = [];
  let failed = false;
  const github = {rest: {
    pulls: {get: async () => ({data: pr}), updateBranch: async () => {throw error;}, list: 'list'},
    issues: {createComment: async p => comments.push(p.body), listComments: 'listComments'},
    repos: {compareCommitsWithBasehead: async () => ({data: {behind_by: 1}})}
  }, paginate: async () => []};
  const summary = {addHeading() {return this;}, addCodeBlock() {return this;}, async write() {}};
  const infos = [];
  const core = {summary, info: m => infos.push(m), warning() {}, error() {}, setFailed() {failed = true;}};
  await run({github, context: {repo: {owner: 'o', repo: 'r'}}, core, numbers: '1', token: 't',
    listSkippedConflicts: false, supersedeForks: fork,
    supersede: async () => ({ok: true, message: 'Already superseded by #2'}),
    ...(fallback ? {mode: true, mergeFallback: true, rebase: () => ({ok: false, files: ['a'], message: 'conflict'})} : {})});
  return {comments, failed, infos};
}

const apiError = (message, status, data) => Object.assign(new Error(message), {status, response: {data}});

(async () => {
  const denied = 'refusing to allow a GitHub App to create or update workflow `.github/workflows/auto-rebase-prs.yml` without `workflows` permission';
  for (const opts of [{}, {fallback: true}]) {
    const h = await exercise(apiError(denied, 403, {message: denied}), opts);
    assert.equal(h.failed, true);
    assert.match(h.comments[0], /AUTO_REBASE_TOKEN needs Workflows: write/);
    assert.doesNotMatch(h.comments[0], /Check fork write permissions/);
  }
  let h = await exercise(apiError('Request failed', 403, {message: denied}));
  assert.match(h.comments[0], /refusing to allow/);
  assert.match(h.comments[0], /Workflows: write/);

  h = await exercise(apiError('', 502, {message: 'Bad gateway'}));
  assert.deepEqual(h.comments, ['Auto-rebase: Failed: Bad gateway']);
  assert.equal(h.failed, true);

  h = await exercise(apiError('', 504));
  assert.deepEqual(h.comments, ['Auto-rebase: Failed: unknown error (HTTP 504)']);

  h = await exercise(apiError('Resource not accessible', 403));
  assert.deepEqual(h.comments, ['Auto-rebase: Failed: Resource not accessible; Check fork write permissions.']);

  h = await exercise(apiError(denied, 403, {message: denied}), {fork: true});
  assert.equal(h.failed, false);
  assert.match(h.infos.join('\n'), /Branch update failed .*Workflows: write.*Already superseded by #2/);
  console.log('auto-rebase update errors tests: ok');
})().catch(e => {console.error(e); process.exitCode = 1;});
