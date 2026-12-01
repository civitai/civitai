#!/usr/bin/env node
/**
 * Reads lint.yml's workflow_dispatch runs on one commit for `.github/workflows/full-ci.yml` and
 * answers: is a full-ci dispatch for this PR and commit still queued or running? If so, a new
 * dispatch would only cancel it (lint.yml's dispatch concurrency group) and start the same suites
 * again.
 *
 * A run counts when it is a dispatch by github-actions[bot] (the token full-ci.yml dispatches
 * with) of that exact commit on that branch, whose run name is the one lint.yml's `run-name`
 * gives a dispatch carrying this PR's `pr` input (runName below). That name is what tells a
 * full-ci dispatch for THIS PR apart from a main-batch dispatch or another PR's, since the runs
 * API does not return inputs. And it is not finished yet (queued, waiting, pending, requested or
 * in progress). A finished run never counts: once one passes, lint.yml removes the label, so
 * adding it again is a request for a new run; a failed or cancelled one is retried.
 *
 * Usage:  gh api 'repos/<o>/<r>/actions/workflows/lint.yml/runs?event=workflow_dispatch&head_sha=<sha>' \
 *           | node scripts/ci/full-ci-recent-dispatch.mjs <sha> <branch> <pr>
 *         prints the id of the first run that counts, or nothing; exits non-zero (printing
 *         nothing) on unreadable input, which the caller treats as "nothing found".
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DISPATCH_ACTOR = 'github-actions[bot]';
const UNFINISHED = new Set(['queued', 'waiting', 'pending', 'requested', 'in_progress']);

/** The run name lint.yml's `run-name` gives a dispatch whose `pr` input is `pr`. */
export function runName(pr) {
  return `Lint: full-ci for PR #${pr}`;
}

/**
 * @param {Array<{ id?: number; event?: string; head_sha?: string; head_branch?: string;
 *   status?: string; display_title?: string; actor?: { login?: string } | null }>} runs
 * @param {{ sha: string; branch: string; pr: string }} want
 * @returns {number | null}
 */
export function recentFullCiDispatch(runs, { sha, branch, pr }) {
  for (const run of runs ?? []) {
    if (run?.event !== 'workflow_dispatch') continue;
    if (run.head_sha !== sha || run.head_branch !== branch) continue;
    if (run.actor?.login !== DISPATCH_ACTOR) continue;
    if (run.display_title !== runName(pr)) continue;
    if (UNFINISHED.has(run.status ?? '')) return run.id ?? null;
  }
  return null;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const [sha, branch, pr] = process.argv.slice(2);
  if (!sha || !branch || !pr)
    throw new Error('usage: full-ci-recent-dispatch.mjs <sha> <branch> <pr>');
  const body = JSON.parse(readFileSync(0, 'utf8'));
  if (!Array.isArray(body?.workflow_runs))
    throw new Error('expected a workflow runs API response with a `workflow_runs` array');
  const id = recentFullCiDispatch(body.workflow_runs, { sha, branch, pr });
  if (id !== null) process.stdout.write(`${id}\n`);
}
