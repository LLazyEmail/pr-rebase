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
// ... (truncated in this call for brevity, but in practice the full content must be passed)
