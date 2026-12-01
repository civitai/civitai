#!/usr/bin/env node
/**
 * Reads lint.yml's workflow_dispatch runs on one commit for `.github/workflows/full-ci.yml` and
 * answers: is there already a full-ci dispatch for this commit that makes another one pointless?
 *
 * A run counts when it is a dispatch by github-actions[bot] (the token full-ci.yml dispatches
 * with) of that exact commit on that branch, and it is either
 *
 *   - not finished yet (queued, waiting, pending, requested or in progress): a new dispatch would
 *     only cancel it (lint.yml's dispatch concurrency group) and start the same suites again, or
 *   - finished with `success` within the last WINDOW_SECONDS: the full suite already passed on
 *     this commit, minutes ago.
 *
 * A failed, cancelled or older run does not count, so re-adding the label still retries those.
 *
 * Usage:  gh api 'repos/<o>/<r>/actions/workflows/lint.yml/runs?event=workflow_dispatch&head_sha=<sha>' \
 *           | node scripts/ci/full-ci-recent-dispatch.mjs <sha> <branch>
 *         prints the id of the first run that counts, or nothing; exits non-zero (printing
 *         nothing) on unreadable input, which the caller treats as "nothing found".
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const WINDOW_SECONDS = 600;
export const DISPATCH_ACTOR = 'github-actions[bot]';
const UNFINISHED = new Set(['queued', 'waiting', 'pending', 'requested', 'in_progress']);

/**
 * @param {Array<{ id?: number; event?: string; head_sha?: string; head_branch?: string;
 *   status?: string; conclusion?: string | null; updated_at?: string;
 *   actor?: { login?: string } | null }>} runs
 * @param {{ sha: string; branch: string; now: number }} want  `now` in epoch milliseconds
 * @returns {number | null}
 */
export function recentFullCiDispatch(runs, { sha, branch, now }) {
  for (const run of runs ?? []) {
    if (run?.event !== 'workflow_dispatch') continue;
    if (run.head_sha !== sha || run.head_branch !== branch) continue;
    if (run.actor?.login !== DISPATCH_ACTOR) continue;
    if (UNFINISHED.has(run.status ?? '')) return run.id ?? null;
    if (run.status !== 'completed' || run.conclusion !== 'success') continue;
    const finished = Date.parse(run.updated_at ?? '');
    if (Number.isNaN(finished)) continue;
    const age = (now - finished) / 1000;
    if (age >= 0 && age <= WINDOW_SECONDS) return run.id ?? null;
  }
  return null;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const [sha, branch] = process.argv.slice(2);
  if (!sha || !branch) throw new Error('usage: full-ci-recent-dispatch.mjs <sha> <branch>');
  const body = JSON.parse(readFileSync(0, 'utf8'));
  if (!Array.isArray(body?.workflow_runs))
    throw new Error('expected a workflow runs API response with a `workflow_runs` array');
  const id = recentFullCiDispatch(body.workflow_runs, { sha, branch, now: Date.now() });
  if (id !== null) process.stdout.write(`${id}\n`);
}
