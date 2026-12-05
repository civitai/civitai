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
 * Per poll (every POLL_S, default 60 s), ONE API call while the PR's Lint run is still going:
 * the pull_request Lint runs on the commit. The PR itself is read only on the first poll, every
 * PR_EVERY_POLLS-th poll after it (default 5), once the newest run has completed, and before a
 * no-run dispatch; the run's jobs only once it has completed. Every GET is conditional
 * (If-None-Match on the last ETag), and a 304 does not count against the GITHUB_TOKEN budget,
 * which every workflow in the repository shares. So a waiting gate makes at most ~72 counted
 * requests an hour (60 run listings + 12 PR reads), plus 2 when the run completes.
 *
 *   PR closed           stop: no dispatch; `error` ("the PR was closed while waiting"), so a
 *                       reopened PR does not show a pending that nothing will replace.
 *   head moved          the commit being waited on is superseded: its `full-ci / unit` status
 *                       becomes `error` ("superseded"), and the wait FOLLOWS the new head (pending
 *                       posted there), under the same overall deadline. The label was removed when
 *                       this run started (full-ci.yml, `remove-label`), so a re-add after the push
 *                       starts a new run, which cancels this one (full-ci.yml's concurrency group);
 *                       when nobody re-adds it, following is what keeps the request alive for the
 *                       newest head instead of dropping it silently. A push cancels the PR's Lint
 *                       run on the old commit, so the move is seen once that run completes, or at
 *                       the next periodic PR read.
 *   still running       wait (the newest run has not completed; its jobs are not read).
 *   a check failed      stop: no dispatch; `failure` naming the check. (Any conclusion but
 *                       success, skipped, neutral or cancelled.)
 *   a check cancelled   stop once two polls in a row see it (a ready_for_review run cancels the
 *                       draft run and may not be listed yet on the first): no dispatch; `error`.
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
 *   Writes `dispatch=true|false` and `sha=<commit>` to $GITHUB_OUTPUT, a summary, and one line
 *   per poll with `x-ratelimit-remaining` from the last API answer. With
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
 *   prEveryPolls?: number;
 *   onPoll?: (poll: number, sha: string) => void;
 * }} o
 * @returns {Promise<{ dispatch: boolean; sha: string; reason: string }>}
 */
export async function gate(o) {
  const log = o.log ?? (() => {});
  const waitingOn = o.waitingOn ?? (() => {});
  const onPoll = o.onPoll ?? (() => {});
  const prEvery = Math.max(1, o.prEveryPolls ?? 5);
  const post = async (sha, state, description) => {
    if (state === 'pending') waitingOn(sha);
    try {
      await o.postStatus(sha, state, clip(description));
    } catch (err) {
      log(`::warning::could not post ${CONTEXT} ${state} on ${sha}: ${String(err)}`);
    }
  };
  const WAITING = 'Waiting for the PR checks on this commit to pass before the full suite starts';
  const start = o.now();
  const deadline = start + o.maxWaitMs;
  let sha = o.sha;
  let since = start;
  let errors = 0;
  let cancelledPolls = 0;
  // Polls on the current commit; the PR is read on the first and every prEvery-th after it.
  let poll = 0;
  await post(sha, 'pending', WAITING);

  for (;;) {
    let moved = false;
    try {
      poll++;
      const list = await o.fetchJson(
        `repos/${o.repo}/actions/workflows/lint.yml/runs?event=pull_request&head_sha=${sha}&per_page=20`
      );
      const runs = (list?.workflow_runs ?? []).filter((r) => r?.head_sha === sha);
      const newest = runs.length ? runs.reduce((a, b) => (b.id > a.id ? b : a)) : undefined;
      const settled = newest?.status === 'completed';
      const graceOver = !newest && o.now() - since >= o.noRunGraceMs;
      if (settled || graceOver || (poll - 1) % prEvery === 0) {
        const pr = await o.fetchJson(`repos/${o.repo}/pulls/${o.pr}`);
        if (pr?.state !== 'open') {
          const reason = `the PR was ${pr?.state ?? 'unreadable'} while waiting`;
          await post(sha, 'error', `Not run: ${reason}. Add the full-ci label again`);
          return { dispatch: false, sha, reason };
        }
        const head = pr?.head?.sha;
        if (typeof head !== 'string' || !/^[0-9a-f]{40}$/.test(head))
          throw new Error('no head sha');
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
          poll = 0;
          moved = true;
          await post(sha, 'pending', WAITING);
        }
      }
      if (!moved) {
        if (graceOver)
          return {
            dispatch: true,
            sha,
            reason: `no pull_request Lint run on this commit after ${Math.round(
              o.noRunGraceMs / 1000
            )} s: nothing to wait for`,
          };
        if (newest && settled) {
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
        } else {
          cancelledPolls = 0;
        }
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
    onPoll(poll, sha);
    if (o.now() >= deadline) {
      const min = Math.round(o.maxWaitMs / 60000);
      const reason = `the PR checks did not finish within ${min} min`;
      await post(sha, 'error', `Not run: ${reason}. Add the full-ci label again`);
      return { dispatch: false, sha, reason };
    }
    // A moved head is read again at once (the next poll lists the new commit's runs).
    if (moved) continue;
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

/**
 * The CLI, with its environment, `fetch` and `sleep` passed in (tests run it with a fake API).
 * Every GET is conditional: it sends the last ETag seen for that path and reuses the cached body
 * on a 304, which does not count against the GITHUB_TOKEN rate limit.
 *
 * @param {string} mode `gate` (default) or `clear-pending`
 * @param {Record<string, string | undefined>} env
 * @param {typeof fetch} fetchImpl
 * @param {(ms: number) => Promise<void>} [sleep]
 * @param {(line: string) => void} [print]
 */
export async function main(
  mode,
  env,
  fetchImpl,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  print = (line) => console.log(line)
) {
  const repo = env.GITHUB_REPOSITORY ?? '';
  const pr = env.PR ?? '';
  const runUrl = env.RUN_URL ?? '';
  const stateFile = env.STATE_FILE ?? '';
  const api = env.GITHUB_API_URL ?? 'https://api.github.com';
  const token = env.GH_TOKEN ?? '';
  const out = (k, v) => {
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${k}=${v}\n`);
  };
  const summary = (line) => {
    print(line);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n`);
  };
  /** @type {Map<string, { etag: string; body: any }>} */
  const cache = new Map();
  let remaining = 'unknown';
  let calls = 0;
  let notModified = 0;
  const request = async (method, path, body) => {
    const cached = method === 'GET' ? cache.get(path) : undefined;
    const res = await fetchImpl(`${api}/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        ...(cached ? { 'if-none-match': cached.etag } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    calls++;
    remaining = res.headers.get('x-ratelimit-remaining') ?? remaining;
    if (res.status === 304 && cached) {
      notModified++;
      return cached.body;
    }
    if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status}`);
    const json = await res.json();
    const etag = res.headers.get('etag');
    if (method === 'GET' && etag) cache.set(path, { etag, body: json });
    return json;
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
      print(
        posted
          ? `replaced this run's pending ${CONTEXT} on ${sha} with error`
          : 'nothing of this run to clear'
      );
    } catch (err) {
      print(`::warning::could not clear this run's pending ${CONTEXT}: ${String(err)}`);
    }
    return;
  }

  const sha = env.SHA ?? '';
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[0-9]+$/.test(pr) || !/^[0-9a-f]{40}$/.test(sha)) {
    // Fails open, like an API error: dispatch as before this gate.
    print(
      `::warning::bad repository, PR or SHA ('${repo}' '${pr}' '${sha}'): dispatching without the gate`
    );
    out('dispatch', 'true');
    return;
  }
  const result = await gate({
    repo,
    pr,
    sha,
    maxWaitMs: Number(env.MAX_WAIT_S ?? 1500) * 1000,
    pollMs: Number(env.POLL_S ?? 60) * 1000,
    noRunGraceMs: Number(env.NO_RUN_GRACE_S ?? 300) * 1000,
    prEveryPolls: Number(env.PR_EVERY_POLLS ?? 5),
    now: () => Date.now(),
    sleep,
    log: print,
    waitingOn: (s) => {
      if (stateFile) writeFileSync(stateFile, `${s}\n`);
    },
    onPoll: (n, s) =>
      print(
        `poll ${n} on ${s.slice(
          0,
          10
        )}: ${calls} API calls so far (${notModified} answered 304), x-ratelimit-remaining=${remaining}`
      ),
    fetchJson: (path) => request('GET', path),
    postStatus,
  });
  out('dispatch', String(result.dispatch));
  out('sha', result.sha);
  summary(
    `### Full CI gate on \`${result.sha}\`: ${result.dispatch ? 'dispatching' : 'not dispatched'}`
  );
  summary(`${result.reason}.`);
  summary(`${calls} API calls (${notModified} answered 304, which the rate limit does not count).`);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) await main(process.argv[2] ?? 'gate', process.env, fetch);
