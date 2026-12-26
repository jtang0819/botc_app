#!/usr/bin/env node
'use strict';
// R15 intake filter: which GitHub issues may become factory tasks.
// The repo is public, so anyone can open an issue. Only two kinds are picked:
//   - issues the repo owner opened
//   - issues carrying the `factory` label (outsiders can't add labels themselves)
// Input is GitHub's REST shape (GET /repos/{owner}/{repo}/issues). author_association is set by
// GitHub, not by the author. Anything missing or malformed is not picked.
const LABEL = 'factory';

function isFactoryIssue(issue) {
  if (!issue || typeof issue !== 'object') return false;
  if (issue.pull_request) return false; // the issues endpoint lists pull requests too
  if (issue.author_association === 'OWNER') return true;
  const labels = Array.isArray(issue.labels) ? issue.labels : [];
  return labels.some((l) => (typeof l === 'string' ? l : l?.name) === LABEL);
}

function pickIssues(issues) {
  if (!Array.isArray(issues)) throw new TypeError('expected an array of issues');
  return issues.filter(isFactoryIssue);
}

module.exports = { LABEL, isFactoryIssue, pickIssues };

// CLI: issues JSON on stdin, picked issues JSON on stdout.
if (require.main === module) {
  const input = require('fs').readFileSync(0, 'utf8');
  process.stdout.write(`${JSON.stringify(pickIssues(JSON.parse(input)), null, 2)}\n`);
}
