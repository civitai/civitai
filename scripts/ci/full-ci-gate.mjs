#!/usr/bin/env node
/**
 * Should full-ci.yml dispatch the full suite yet? It waits for the PR's own fast checks on the
 * PR's head commit, and answers `dispatch` only once they passed and that commit is still the
 * head. A commit whose fast checks fail, or that a newer push replaces while they run, never
 * starts the unit + component shard run (about 1.6 job-hours each).
 *
 * The fast checks are these jobs of the newest pull_request Lint run on the commit (lint.yml), a
 * matrix job's expanded `<name> (<i>/<n>)` instances included:
 *
 *   FAST_CHECKS  ESLint + Prettier (changed files), Typecheck test files (ratchet),
 *                Package unit tests, Related unit tests + smoke (PR)
 *
 * Per poll (every POLL_S, default 30 s):
 *
 *   PR closed           stop: no dispatch, no status.
 *   head moved          the commit being waited on is superseded: its `full-ci / unit` status
 *                       becomes `error` ("superseded"), and the wait FOLLOWS the new head (pending
 *                       posted there), under the same overall deadline. The label was removed when
 *                       this run started (full-ci.yml, `remove-label`), so a re-add after the push
 *                       starts a new run, which cancels this one (full-ci.yml's concurrency group);
 *                       when nobody re-adds it, following is what keeps the request alive for the
 *                       newest head instead of dropping it silently.
 *   a check failed      stop: no dispatch; `failure` naming the check. (Any conclusion but
 *                       success, skipped, neutral or cancelled.)
 *   a check cancelled   stop once two polls in a row see it (a ready_for_review run cancels the
 *                       draft run and may not be listed yet on the first): no dispatch; `error`.
 *   still running       wait. A run that has not finished and does not list a check yet counts
 *                       as running (the jobs API lists a `needs` job, and a matrix job's
 *                       instances, only once they start).
 *   all passed          dispatch. Skipped counts as passed: a draft PR's run skips all but ESLint.
 *   no PR Lint run      wait NO_RUN_GRACE_S (default 300 s) for one to appear, then dispatch, as
 *                       before this gate existed (lint.yml's `paths:` skips docs-only PRs).
 *   deadline            MAX_WAIT_S (default 1500 s) after the start: no dispatch; `error` saying
 *                       the checks did not finish, add the label again.
 *
 * FAILS OPEN on the API: an error is retried on the next poll, and the third in a row answers
 * `dispatch` (what full-ci.yml did before this gate). A failed status post only warns.
 *
 * Usage (full-ci.yml, the `gate` step):
 *   GH_TOKEN=... GITHUB_REPOSITORY=o/r PR=<n> SHA=<head sha> RUN_URL=<this run> \
 *     node scripts/ci/full-ci-gate.mjs
 *   Writes `dispatch=true|false` and `sha=<commit>` to $GITHUB_OUTPUT, and a summary. With
 *   STATE_FILE set, it writes there the commit it is waiting on, for:
 *
 *   ... node scripts/ci/full-ci-gate.mjs clear-pending
 *   (the step that runs when the job was cancelled or failed): replaces this run's `pending` on
 *   that commit with `error`, only while the newest `full-ci / unit` there is still it.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The PR's fast checks: job names of lint.yml's pull_request jobs (shards: `<name> (<i>/<n>)`). */
export const FAST_CHECKS = [
  'ESLint + Prettier (changed files)',
  'Typecheck test files (ratchet)',
  'Package unit tests',
  'Related unit tests + smoke (PR)',
];

export const CONTEXT = 'full-ci / unit';

const PASSED = new Set(['success', 'skipped', 'neutral']);

/** GitHub caps a commit status description at 140 characters. */
const clip = (s) => (s.length > 140 ? `${s.slice(0, 139)}…` : s);

/**
 * The verdict of one pull_request Lint run (its latest attempt's jobs) on the fast checks.
 *
 * @param {{ status?: string; jobs: Array<{ name?: string; status?: string; conclusion?: string | null }> }} run
 * @returns {{ verdict: 'pass' | 'fail' | 'cancelled' | 'wait'; check?: string; conclusion?: string }}
 */
export function decideChecks(run) {
  let cancelled;
  let waiting = false;
  for (const name of FAST_CHECKS) {
    const mine = run.jobs.filter((j) => j.name === name || j.name?.startsWith(`${name} (`));
    for (const j of mine) {
      if (j.status !== 'completed') {
        waiting = true;
        continue;
      }
      const c = j.conclusion ?? '';
      if (c === 'cancelled') cancelled ??= { check: j.name ?? name, conclusion: c };
      else if (!PASSED.has(c)) return { verdict: 'fail', check: j.name ?? name, conclusion: c };
    }
    if (mine.length === 0 && run.status !== 'completed') waiting = true;
  }
  if (cancelled) return { verdict: 'cancelled', ...cancelled };
  return { verdict: waiting ? 'wait' : 'pass' };
}

/**
 * Poll until the fast checks on the PR's head decide, the head stops being followable, or the
 * deadline passes. Posts `full-ci / unit` along the way (pending while waiting; failure / error
 * when it will not dispatch).
 *
 * @param {{
 *   fetchJson: (path: string) => Promise<any>;
 *   postStatus: (sha: string, state: string, description: string) => Promise<void>;
 *   sleep: (ms: number) => Promise<void>;
 *   now: () => number;
 *   log?: (line: string) => void;
 *   waitingOn?: (sha: string) => void;
 *   repo: string;
 *   pr: string;
 *   sha: string;
 *   maxWaitMs: number;
 *   pollMs: number;
 *   noRunGraceMs: number;
 * }} o
 * @returns {Promise<{ dispatch: boolean; sha: string; reason: string }>}
 */
export async function gate(o) {
  const log = o.log ?? (() => {});
  const waitingOn = o.waitingOn ?? (() => {});
  const post = async (sha, state, description) => {
    if (state === 'pending') waitingOn(sha);
    try {
      await o.postStatus(sha, state, clip(description));
    } catch (err) {
      log(`::warning::could not post ${CONTEXT} ${state} on ${sha}: ${String(err)}`);
    }
  };
  const start = o.now();
  const deadline = start + o.maxWaitMs;
  let sha = o.sha;
  let since = start;
  let errors = 0;
  let cancelledPolls = 0;
  await post(
    sha,
    'pending',
    'Waiting for the PR checks on this commit to pass before the full suite starts'
  );

  for (;;) {
    try {
      const pr = await o.fetchJson(`repos/${o.repo}/pulls/${o.pr}`);
      if (pr?.state !== 'open')
        return { dispatch: false, sha, reason: `the PR is ${pr?.state ?? 'unreadable'}` };
      const head = pr?.head?.sha;
      if (typeof head !== 'string' || !/^[0-9a-f]{40}$/.test(head)) throw new Error('no head sha');
      if (head !== sha) {
        await post(
          sha,
          'error',
          `Not run: superseded by ${head.slice(0, 10)} before the PR checks finished`
        );
        log(`the head moved ${sha.slice(0, 10)} -> ${head.slice(0, 10)}: following it`);
        sha = head;
        since = o.now();
        cancelledPolls = 0;
        await post(
          sha,
          'pending',
          'Waiting for the PR checks on this commit to pass before the full suite starts'
        );
        errors = 0;
        continue;
      }
      const list = await o.fetchJson(
        `repos/${o.repo}/actions/workflows/lint.yml/runs?event=pull_request&head_sha=${sha}&per_page=20`
      );
      const runs = (list?.workflow_runs ?? []).filter((r) => r?.head_sha === sha);
      if (runs.length === 0) {
        if (o.now() - since >= o.noRunGraceMs)
          return {
            dispatch: true,
            sha,
            reason: `no pull_request Lint run on this commit after ${Math.round(
              o.noRunGraceMs / 1000
            )} s: nothing to wait for`,
          };
      } else {
        const newest = runs.reduce((a, b) => (b.id > a.id ? b : a));
        const body = await o.fetchJson(
          `repos/${o.repo}/actions/runs/${newest.id}/jobs?filter=latest&per_page=100`
        );
        if (!Array.isArray(body?.jobs)) throw new Error(`no jobs array for run ${newest.id}`);
        const d = decideChecks({ status: newest.status, jobs: body.jobs });
        if (d.verdict === 'pass')
          return { dispatch: true, sha, reason: 'the PR checks on this commit passed' };
        if (d.verdict === 'fail') {
          const reason = `PR check "${d.check}" ${d.conclusion}`;
          await post(
            sha,
            'failure',
            `Not run: ${reason}. Fix it, then add the full-ci label again`
          );
          return { dispatch: false, sha, reason };
        }
        if (d.verdict === 'cancelled' && ++cancelledPolls >= 2) {
          const reason = `PR check "${d.check}" was cancelled`;
          await post(sha, 'error', `Not run: ${reason}. Add the full-ci label again`);
          return { dispatch: false, sha, reason };
        }
        if (d.verdict !== 'cancelled') cancelledPolls = 0;
      }
      errors = 0;
    } catch (err) {
      errors++;
      log(`::warning::reading the PR checks failed (${errors} in a row): ${String(err)}`);
      if (errors >= 3)
        return {
          dispatch: true,
          sha,
          reason: `reading the PR checks failed ${errors} times in a row: dispatching as before`,
        };
    }
    if (o.now() >= deadline) {
      const min = Math.round(o.maxWaitMs / 60000);
      const reason = `the PR checks did not finish within ${min} min`;
      await post(sha, 'error', `Not run: ${reason}. Add the full-ci label again`);
      return { dispatch: false, sha, reason };
    }
    await o.sleep(Math.min(o.pollMs, Math.max(0, deadline - o.now())));
  }
}

/**
 * After this run failed or was cancelled before lint.yml took over: replace a `pending` this run
 * left on the commit it was waiting on with `error`, so it does not sit pending for good. Only
 * while the newest `full-ci / unit` status there is still this run's pending (a newer full-ci
 * run, or the dispatched Lint run, owns it otherwise).
 *
 * @param {{
 *   fetchJson: (path: string) => Promise<any>;
 *   postStatus: (sha: string, state: string, description: string) => Promise<void>;
 *   repo: string;
 *   sha: string;
 *   runUrl: string;
 * }} o
 * @returns {Promise<boolean>} whether it posted
 */
export async function clearPending(o) {
  if (!/^[0-9a-f]{40}$/.test(o.sha)) return false;
  const statuses = await o.fetchJson(`repos/${o.repo}/commits/${o.sha}/statuses?per_page=100`);
  const latest = (Array.isArray(statuses) ? statuses : []).find((s) => s?.context === CONTEXT);
  if (!latest || latest.state !== 'pending' || latest.target_url !== o.runUrl) return false;
  await o.postStatus(
    o.sha,
    'error',
    'Not run: this full-ci request was cancelled or failed before the full suite started. Add the full-ci label again'
  );
  return true;
}

async function main(mode) {
  const repo = process.env.GITHUB_REPOSITORY ?? '';
  const pr = process.env.PR ?? '';
  const runUrl = process.env.RUN_URL ?? '';
  const stateFile = process.env.STATE_FILE ?? '';
  const api = process.env.GITHUB_API_URL ?? 'https://api.github.com';
  const token = process.env.GH_TOKEN ?? '';
  const out = (k, v) => {
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);
  };
  const summary = (line) => {
    console.log(line);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
  };
  const request = async (method, path, body) => {
    const res = await fetch(`${api}/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status}`);
    return res.json();
  };
  const postStatus = async (s, state, description) => {
    await request('POST', `repos/${repo}/statuses/${s}`, {
      state,
      context: CONTEXT,
      description: clip(`${description} (full-ci for #${pr})`),
      ...(runUrl ? { target_url: runUrl } : {}),
    });
  };

  if (mode === 'clear-pending') {
    let sha = '';
    try {
      sha = stateFile ? readFileSync(stateFile, 'utf8').trim() : '';
    } catch {
      // No file: the gate never posted pending.
    }
    try {
      const posted = await clearPending({
        fetchJson: (p) => request('GET', p),
        postStatus,
        repo,
        sha,
        runUrl,
      });
      console.log(
        posted
          ? `replaced this run's pending ${CONTEXT} on ${sha} with error`
          : 'nothing of this run to clear'
      );
    } catch (err) {
      console.log(`::warning::could not clear this run's pending ${CONTEXT}: ${String(err)}`);
    }
    return;
  }

  const sha = process.env.SHA ?? '';
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[0-9]+$/.test(pr) || !/^[0-9a-f]{40}$/.test(sha)) {
    // Fails open, like an API error: dispatch as before this gate.
    console.log(
      `::warning::bad repository, PR or SHA ('${repo}' '${pr}' '${sha}'): dispatching without the gate`
    );
    out('dispatch', 'true');
    return;
  }
  const result = await gate({
    repo,
    pr,
    sha,
    maxWaitMs: Number(process.env.MAX_WAIT_S ?? 1500) * 1000,
    pollMs: Number(process.env.POLL_S ?? 30) * 1000,
    noRunGraceMs: Number(process.env.NO_RUN_GRACE_S ?? 300) * 1000,
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (line) => console.log(line),
    waitingOn: (s) => {
      if (stateFile) writeFileSync(stateFile, `${s}\n`);
    },
    fetchJson: (path) => request('GET', path),
    postStatus,
  });
  out('dispatch', String(result.dispatch));
  out('sha', result.sha);
  summary(
    `### Full CI gate on \`${result.sha}\`: ${result.dispatch ? 'dispatching' : 'not dispatched'}`
  );
  summary(`${result.reason}.`);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) await main(process.argv[2] ?? 'gate');
