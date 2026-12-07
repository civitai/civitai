import { createHash } from 'node:crypto';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { TRPCError } from '@trpc/server';
import superjson from 'superjson';
import * as z from 'zod';
import type { DB } from '@civitai/db-schema/kysely';
import type { Workflow } from '@civitai/orchestration-client';
import { env } from '~/env/server';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import {
  callRecipeRuns,
  type RecipeRunsCall,
  type RecipeRunsResult,
} from '~/server/services/blocks/recipe-runs.client';
import {
  RECIPE_RUNS_SCHEMAS,
  recipeRunsReader,
  type RecipeRunsReader,
} from '~/server/services/blocks/recipe-runs.read';
import type { RunnerAttemptState } from '~/server/services/blocks/runner-ledger.service';
import { standingRunId } from '~/server/services/blocks/runner-mint.service';
import { runnerMintReads } from '@civitai/db-queries/recipe-runner';
import { outboundFetch } from '~/server/utils/fetch-timeout';
import { getBaseUrl } from '~/server/utils/url-helpers';

/**
 * The recipe runner loop: requests a data.civitai.com recipe-run for each new report a shadow pipe
 * serves, then submits each requested run through the runner's own mint and submit (the same HTTP
 * path an outside runner uses, so every gate on it applies). Settling stays with
 * `recipe-runner-reconcile`, which mirrors the final state back (`mirrorFinalAttempt`).
 *
 * Shadow only: it reads and writes data.civitai.com and the runner's own ledger, and nothing in
 * civitai.com's moderation state (reports, queues, actions, notifications). A pipe whose mode is not
 * `shadow` is skipped. Logs carry URNs, codes and statuses, never report content.
 */

const PIPE_PREFIX = 'urn:data.civitai.com:recipe-runs/pipes/';
const PICKUP_LIMIT = 10;
const REQUEST_LIMIT = 10;
// shortcut: the request side matches the newest reports against the newest runs of the pipe; a report
// older than REPORT_SCAN is never requested. Fits V0 volume; a cursor kept between ticks replaces it
// when a pipe gets more reports between ticks than REPORT_SCAN.
const REPORT_SCAN = 200;
const RUN_SCAN = 1000;
const RECONCILE_SCAN = 50;
/**
 * How long a `submitting` run may have no attempt before it is failed. Must stay longer than the
 * loop's job lock (`lockExpiration` in src/server/jobs/recipe-runner-ledger.ts), so the tick that
 * claimed it is over and a submit it had in flight has reached the ledger.
 */
export const STUCK_SUBMITTING_MS = 30 * 60_000;
const HTTP_TIMEOUT_MS = 30_000;

type Pipe = {
  urn: string;
  slug: string;
  authorizationId: string;
  reportType: string;
  mode: string;
  enabled: boolean;
  recipe: { urn: string; digest: string };
};

export type RunnerAttemptOutcome = 'submitted' | 'unknown' | 'failed' | 'refunded';

/** What a recipe version submits as: the authorized body with only the slot values filled. */
export interface RecipeWorkflow {
  body: Record<string, unknown>;
  runnerSlots?: { path: string; type: 'image' | 'text'; value: string }[];
  /** What submit reserves for it, sent to the mint. */
  amount: number;
}

export type SubmitResult =
  | { kind: 'attempt'; state: RunnerAttemptOutcome; workflowId: string | null }
  /** Refused before any attempt existed (a 4xx answer). */
  | { kind: 'refused'; status: number }
  /** No answer, a 5xx, or a 2xx with no usable ledger state: the submit may have reached it. */
  | { kind: 'ambiguous' };

export interface RecipeRunnerLoopDeps {
  reader: RecipeRunsReader;
  call(call: RecipeRunsCall): Promise<RecipeRunsResult>;
  pipeAuthorizations: Record<string, string>;
  /** The user a standing authorization runs as, or null if it is not usable. */
  authorizationUser(authorizationId: string): Promise<number | null>;
  resolveRecipeWorkflow(recipe: { urn: string; digest: string }): Promise<RecipeWorkflow | null>;
  runnerAccessToken(authorizationId: string): Promise<string | null>;
  mint(
    accessToken: string,
    runner: { authorizationId: string; runKey: string; amount: number }
  ): Promise<{ token: string; runId: string } | null>;
  submit(blockToken: string, workflow: RecipeWorkflow, runId: string): Promise<SubmitResult>;
  /** Ties the attempt of ledger run `runId` to the recipe-run it mirrors. */
  linkAttempt(runId: string, runUrn: string): Promise<void>;
  /** The latest attempt of ledger run `runId`, in any state, or null when it has none. */
  latestAttempt(
    runId: string
  ): Promise<{ attemptId: string; state: RunnerAttemptState; workflowId: string | null } | null>;
  now?: () => number;
  mirrorFinal(
    attemptId: string,
    state: RunnerAttemptState,
    workflowId: string | null
  ): Promise<void>;
}

const log = (
  type: 'info' | 'warning' | 'error',
  message: string,
  payload: Record<string, unknown>
) => logToAxiom({ name: 'recipe-runner-loop', type, message, payload });

const lastSegment = (urn: string) => urn.slice(urn.lastIndexOf('/') + 1);

/**
 * The mint's runKey for a recipe-run. The mint refuses `:` and `/`, which every URN has, so the key is
 * a hash: deterministic, so a run maps to one ledger run id (`standingRunId`).
 */
export function runKeyFor(runUrn: string): string {
  return createHash('sha256').update(runUrn).digest('hex').slice(0, 64);
}

const ok = (r: RecipeRunsResult) => r.kind === 'written' || r.kind === 'unchanged';
const codeOf = (r: RecipeRunsResult) => ('code' in r ? r.code : null);

function readPipe(
  slug: string,
  authorizationId: string,
  record: Record<string, unknown> | undefined
): Pipe | null {
  if (!record) return null;
  const recipe = record.recipe as { urn?: unknown; digest?: unknown } | undefined;
  if (typeof recipe?.urn !== 'string' || typeof recipe.digest !== 'string') return null;
  return {
    urn: `${PIPE_PREFIX}${slug}`,
    slug,
    authorizationId,
    reportType: String(record.reportType),
    mode: String(record.mode),
    enabled: record.enabled === true,
    recipe: { urn: recipe.urn, digest: recipe.digest },
  };
}

/** One tick. Returns counts for the job log. */
export async function runRecipeRunnerLoop(deps: RecipeRunnerLoopDeps) {
  const counts = { pipes: 0, requested: 0, submitted: 0, skipped: 0 };
  const slugs = Object.keys(deps.pipeAuthorizations);
  if (!slugs.length) return counts;

  const pipeRead = await deps.reader.getRecords(
    RECIPE_RUNS_SCHEMAS.pipe,
    slugs.map((s) => `${PIPE_PREFIX}${s}`)
  );
  const pipes = new Map<string, { pipe: Pipe; userId: number }>();
  for (const slug of slugs) {
    const authorizationId = deps.pipeAuthorizations[slug];
    const pipe = readPipe(slug, authorizationId, pipeRead.records.get(`${PIPE_PREFIX}${slug}`));
    if (!pipe) {
      log('warning', 'pipe not read', { pipe: slug });
      continue;
    }
    if (!pipe.enabled) continue;
    // The shadow guard: a live pipe's verdicts would be applied, and this loop never acts.
    if (pipe.mode !== 'shadow') {
      log('warning', 'pipe skipped: not shadow', { pipe: slug, mode: pipe.mode });
      continue;
    }
    if (pipe.recipe.digest === 'latest') {
      log('warning', 'pipe skipped: recipe not pinned', { pipe: slug });
      continue;
    }
    const userId = await deps.authorizationUser(authorizationId);
    if (userId == null) {
      log('warning', 'pipe skipped: authorization not usable', { pipe: slug });
      continue;
    }
    pipes.set(pipe.urn, { pipe, userId });
  }
  counts.pipes = pipes.size;

  const reports = tickReports(deps);
  for (const { pipe, userId } of pipes.values())
    counts.requested += await requestRuns(deps, reports, pipe, userId);
  await reconcileInFlight(deps, pipes);

  let left = PICKUP_LIMIT;
  for (const { pipe } of pipes.values()) {
    if (left <= 0) break;
    // Per served pipe, so runs this loop never submits (an unserved pipe's) cannot fill the window.
    const requested = await deps.reader.listIndex('runs', {
      filter: { status: 'requested', pipe: pipe.urn },
      dir: 'asc',
      cap: left,
    });
    if (!requested.urns.length) continue;
    const runs = await deps.reader.getRecords(RECIPE_RUNS_SCHEMAS.run, requested.urns);
    for (const runUrn of requested.urns) {
      if (left <= 0) break;
      const run = runs.records.get(runUrn);
      if (!run || run.status !== 'requested' || String(run.pipe) !== pipe.urn) {
        counts.skipped++;
        continue;
      }
      // Only a submit spends the tick's budget, so a pipe whose mint refuses cannot starve the rest.
      const outcome = await submitRun(deps, pipe, runUrn, run);
      if (outcome !== 'none') left--;
      if (outcome === 'attempt') counts.submitted++;
      else counts.skipped++;
    }
  }
  return counts;
}

/** The newest reports and their bodies, read once per tick and shared by every pipe. */
function tickReports(deps: RecipeRunnerLoopDeps) {
  let list: ReturnType<RecipeRunsReader['listIndex']> | null = null;
  const bodies = new Map<string, Record<string, unknown>>();
  return {
    list: () => (list ??= deps.reader.listIndex('reports', { dir: 'desc', cap: REPORT_SCAN })),
    async bodies(urns: string[]) {
      const unread = urns.filter((u) => !bodies.has(u));
      if (unread.length) {
        const read = await deps.reader.getRecords(RECIPE_RUNS_SCHEMAS.report, unread);
        for (const [urn, body] of read.records) bodies.set(urn, body);
      }
      return bodies;
    },
  };
}

async function requestRuns(
  deps: RecipeRunnerLoopDeps,
  reports: ReturnType<typeof tickReports>,
  pipe: Pipe,
  userId: number
) {
  const runs = await deps.reader.listIndex('runs', {
    filter: { pipe: pipe.urn },
    dir: 'desc',
    cap: RUN_SCAN,
  });
  // A report whose run was missed only costs a resend (run-request answers `unchanged`), but a failed
  // read would resend for every report: request nothing this tick. A full window is read as is.
  if (!runs.complete && runs.urns.length < RUN_SCAN) return 0;
  const runBodies = await deps.reader.getRecords(RECIPE_RUNS_SCHEMAS.run, runs.urns);
  // A pending run body may be the run of any report, so with one pending no report is known runless.
  if (!runBodies.complete || runBodies.pending.size > 0) return 0;
  const hasRun = new Set([...runBodies.records.values()].map((r) => String(r.report)));

  const noRun = (await reports.list()).urns.filter((u) => !hasRun.has(u));
  if (!noRun.length) return 0;
  // The reason is read before the limit, so reports another pipe serves never crowd this one out.
  const bodies = await reports.bodies(noRun);
  const fresh = noRun
    .filter((u) => bodies.get(u)?.reason === pipe.reportType)
    .slice(0, REQUEST_LIMIT);

  let requested = 0;
  for (const reportUrn of fresh) {
    const result = await deps.call({
      fn: 'run-request',
      input: {
        ref: `${pipe.slug}:${lastSegment(reportUrn)}`,
        pipe: pipe.urn,
        report: reportUrn,
        callerUid: userId,
        ownerUid: userId,
      },
    });
    if (ok(result)) {
      requested++;
      continue;
    }
    const code = codeOf(result);
    log(code === 'ref_taken' ? 'error' : 'warning', 'run-request not written', {
      pipe: pipe.slug,
      report: reportUrn,
      kind: result.kind,
      code,
    });
    if (code === 'pipe_disabled' || result.kind === 'skipped') break;
  }
  return requested;
}

/**
 * Submits one requested run: `attempt` when an attempt now exists for it, `sent` when submit was
 * called but made none (refused, or ambiguous), `none` when it never got as far as submit.
 */
async function submitRun(
  deps: RecipeRunnerLoopDeps,
  pipe: Pipe,
  runUrn: string,
  run: Record<string, unknown>
): Promise<'attempt' | 'sent' | 'none'> {
  const recipe = run.recipe as { urn?: unknown; digest?: unknown } | undefined;
  // Only the recipe the pipe pins. A run requested under another one (the pipe was re-pinned) will
  // never be submitted, so it is closed rather than left to hold its place at the head of the queue.
  if (recipe?.urn !== pipe.recipe.urn || recipe?.digest !== pipe.recipe.digest) {
    // The tick's pipe read may predate a re-pin: close only against a fresh, complete read that has
    // the pipe (one pending its key is not in `records`), else leave it for the next tick.
    const read = await deps.reader.getRecords(RECIPE_RUNS_SCHEMAS.pipe, [pipe.urn]);
    const now = read.complete
      ? readPipe(pipe.slug, pipe.authorizationId, read.records.get(pipe.urn))
      : null;
    if (!now || (recipe?.urn === now.recipe.urn && recipe?.digest === now.recipe.digest)) {
      log('info', 'run left requested: pipe recipe changed this tick', { run: runUrn });
      return 'none';
    }
    const closed = await deps.call({
      fn: 'run-update',
      input: { run: runUrn, status: 'failed', error: 'recipe_not_pinned' },
    });
    log('warning', "run failed: recipe is not the pipe's", {
      run: runUrn,
      pipe: pipe.slug,
      kind: closed.kind,
      code: codeOf(closed),
    });
    return 'none';
  }
  const workflow = await deps.resolveRecipeWorkflow(pipe.recipe);
  if (!workflow) {
    log('info', 'run left requested: recipe has no workflow', {
      run: runUrn,
      recipe: pipe.recipe.urn,
    });
    return 'none';
  }
  const accessToken = await deps.runnerAccessToken(pipe.authorizationId);
  if (!accessToken) {
    log('info', 'run left requested: no runner access token', { run: runUrn, pipe: pipe.slug });
    return 'none';
  }
  // The mint first: it changes nothing, and a refusal leaves the run requested for the next tick.
  // run-update cannot move a run back to requested, so nothing may fail between `submitting` and submit.
  const minted = await deps.mint(accessToken, {
    authorizationId: pipe.authorizationId,
    runKey: runKeyFor(runUrn),
    amount: workflow.amount,
  });
  if (!minted) {
    log('warning', 'run left requested: mint refused', { run: runUrn, pipe: pipe.slug });
    return 'none';
  }

  const claimed = await deps.call({
    fn: 'run-update',
    input: { run: runUrn, status: 'submitting' },
  });
  // Only a write claims it: `unchanged` means another tick already holds it, and a 409 that another
  // writer moved it. Either way, never resend and never submit.
  if (claimed.kind !== 'written') {
    log('warning', 'run not claimed', { run: runUrn, kind: claimed.kind, code: codeOf(claimed) });
    return 'none';
  }

  const result = await deps.submit(minted.token, workflow, minted.runId);
  // An ambiguous submit may not have reserved yet; reconcileInFlight retries on later ticks.
  if (result.kind !== 'refused') await link(deps, minted.runId, runUrn);
  const mirror: RecipeRunsCall =
    result.kind === 'attempt'
      ? {
          fn: 'run-update',
          input: {
            run: runUrn,
            status: result.state,
            ...(result.workflowId ? { workflowId: result.workflowId } : {}),
          },
        }
      : result.kind === 'refused'
      ? {
          fn: 'run-update',
          input: { run: runUrn, status: 'failed', error: `submit_refused_${result.status}` },
        }
      : // Ambiguous: held, never refunded on its own.
        { fn: 'run-update', input: { run: runUrn, status: 'unknown' } };
  const mirrored = await deps.call(mirror);
  if (!ok(mirrored))
    log('error', 'run state not mirrored', {
      run: runUrn,
      status: mirror.fn === 'run-update' ? mirror.input.status : null,
      kind: mirrored.kind,
      code: codeOf(mirrored),
    });
  return result.kind === 'attempt' ? 'attempt' : 'sent';
}

async function link(deps: RecipeRunnerLoopDeps, runId: string, runUrn: string) {
  await deps.linkAttempt(runId, runUrn).catch((error) =>
    logToAxiom({
      name: 'recipe-runner-loop',
      type: 'error',
      message: 'attempt not linked to its run',
      payload: { run: runUrn, runId },
      error: safeError(error),
    })
  );
}

/**
 * Per served pipe, reads its `submitting`, `unknown` and `submitted` runs (newest `RECONCILE_SCAN`
 * of each): links each to its ledger attempt, mirrors a final attempt onto the run, and recovers a
 * run stuck in `submitting`. The reconciler mirrors only once, so this retries any mirror it missed.
 */
async function reconcileInFlight(
  deps: RecipeRunnerLoopDeps,
  pipes: Map<string, { pipe: Pipe; userId: number }>
) {
  // Per served pipe, as pickup is: another pipe's in-flight runs cannot push this pipe's out.
  for (const { pipe } of pipes.values())
    for (const status of ['submitting', 'unknown', 'submitted']) {
      const listed = await deps.reader.listIndex('runs', {
        filter: { status, pipe: pipe.urn },
        dir: 'desc',
        cap: RECONCILE_SCAN,
      });
      if (!listed.urns.length) continue;
      const runs = await deps.reader.getRecords(RECIPE_RUNS_SCHEMAS.run, listed.urns);
      for (const [runUrn, run] of runs.records) {
        if (run.status !== status || String(run.pipe) !== pipe.urn) continue;
        await reconcileRun(deps, pipe, runUrn, run);
      }
    }
}

const ATTEMPT_UNREAD: unique symbol = Symbol('unread');

async function reconcileRun(
  deps: RecipeRunnerLoopDeps,
  pipe: Pipe,
  runUrn: string,
  run: Record<string, unknown>
) {
  const runId = standingRunId(pipe.authorizationId, runKeyFor(runUrn));
  await link(deps, runId, runUrn);
  const attempt = await deps.latestAttempt(runId).catch((error): typeof ATTEMPT_UNREAD => {
    logToAxiom({
      name: 'recipe-runner-loop',
      type: 'error',
      message: 'attempt not read',
      payload: { run: runUrn, runId },
      error: safeError(error),
    });
    return ATTEMPT_UNREAD;
  });
  if (attempt === ATTEMPT_UNREAD) return;
  if (attempt && FINAL_STATES.has(attempt.state)) {
    await deps.mirrorFinal(attempt.attemptId, attempt.state, attempt.workflowId);
    return;
  }
  if (run.status === 'submitting') await recoverSubmitting(deps, runUrn, run, attempt);
}

/**
 * A run claimed `submitting` whose mirror after submit never landed: the tick died between the claim
 * and the submit, or its mirror call failed. The platform cannot move it back to requested, so it
 * takes the state of its attempt, or `failed` once no attempt has come of the claim.
 */
async function recoverSubmitting(
  deps: RecipeRunnerLoopDeps,
  runUrn: string,
  run: Record<string, unknown>,
  attempt: { state: RunnerAttemptState; workflowId: string | null } | null
) {
  let input: Extract<RecipeRunsCall, { fn: 'run-update' }>['input'];
  if (attempt?.state === 'submitted' && attempt.workflowId)
    input = { run: runUrn, status: 'submitted', workflowId: attempt.workflowId };
  else if (attempt)
    // Reserved, mid-submit or ambiguous: held as `unknown` until the ledger settles it.
    input = { run: runUrn, status: 'unknown' };
  else {
    // The platform's time of the claim, the run's last write.
    const claimedAt = Date.parse(String(run.updatedAt ?? ''));
    if (Number.isNaN(claimedAt)) {
      log('warning', 'submitting run has no claim time', { run: runUrn });
      return;
    }
    if ((deps.now ?? Date.now)() - claimedAt < STUCK_SUBMITTING_MS) return;
    input = { run: runUrn, status: 'failed', error: 'submit_not_reached' };
  }
  const moved = await deps.call({ fn: 'run-update', input });
  log(ok(moved) ? 'warning' : 'error', 'stuck submitting run moved', {
    run: runUrn,
    status: input.status,
    kind: moved.kind,
    code: codeOf(moved),
  });
}

export type RecipeVerdict = {
  outcome: 'visible' | 'hidden' | 'removed';
  priority: 'low' | 'normal' | 'high';
  evidence: string[];
  severeClass: boolean;
};

const OUTCOMES = new Set(['visible', 'hidden', 'removed']);
const PRIORITIES = new Set(['low', 'normal', 'high']);
const EVIDENCE_CODE = /^[a-z0-9_.]{1,64}$/;

/**
 * The verdict a workflow's output states, or null when it is not exactly a verdict: signal codes
 * only, at most 16, never free text. Anything else in the output is dropped.
 */
export function verdictFromOutput(output: unknown): RecipeVerdict | null {
  if (!output || typeof output !== 'object') return null;
  const o = output as Record<string, unknown>;
  if (typeof o.outcome !== 'string' || !OUTCOMES.has(o.outcome)) return null;
  if (typeof o.priority !== 'string' || !PRIORITIES.has(o.priority)) return null;
  const evidence = o.evidence ?? [];
  if (!Array.isArray(evidence) || evidence.length > 16) return null;
  if (!evidence.every((e) => typeof e === 'string' && EVIDENCE_CODE.test(e))) return null;
  if (o.severeClass !== undefined && typeof o.severeClass !== 'boolean') return null;
  return {
    outcome: o.outcome as RecipeVerdict['outcome'],
    priority: o.priority as RecipeVerdict['priority'],
    evidence: [...new Set(evidence as string[])],
    severeClass: o.severeClass === true,
  };
}

export const isRecipeRunnerLoopOn = () => isFlipt(FLIPT_FEATURE_FLAGS.RECIPE_RUNNER_LOOP);

/**
 * The attempt's recipe-run link and charge. `listRunnerAttempts` also selects `pd_run_urn`, so
 * settle and refund need the column too (applied on dev and prod 12/02/2026).
 */
export async function readAttemptLink(
  attemptId: string,
  db?: Kysely<DB>
): Promise<{ urn: string | null; charged: number | null } | null> {
  const reader = db ?? (await import('~/server/db/kyselyDb')).kyselyWrite;
  const { rows } = await sql<{ urn: string | null; charged: number | null }>`
    SELECT pd_run_urn AS urn, charged_amount AS charged
    FROM runner_run_attempts WHERE attempt_id = ${attemptId}`.execute(reader);
  return rows[0] ?? null;
}

/** `unread` when the run or its pipe could not be read this time: ask again next tick. */
export type ShadowCheck = 'shadow' | 'not_shadow' | 'unread';

async function liveStillShadow(runUrn: string): Promise<ShadowCheck> {
  const reader = recipeRunsReader();
  return reader ? stillShadow(runUrn, reader, pipeAuthorizationsFromEnv()) : 'unread';
}

/**
 * Whether the run's pipe is still listed, enabled and in shadow. `not_shadow` only on what was read:
 * the pipe is not in the authorization map, or its record says live or disabled. A run or pipe the
 * read did not return (incomplete, pending its key, or left out) is `unread`, never a no.
 */
export async function stillShadow(
  runUrn: string,
  reader: RecipeRunsReader,
  pipeAuthorizations: Record<string, string>
): Promise<ShadowCheck> {
  const run = (await reader.getRecords(RECIPE_RUNS_SCHEMAS.run, [runUrn])).records.get(runUrn);
  if (!run) return 'unread';
  const pipeUrn = String(run.pipe ?? '');
  const slug = pipeUrn.startsWith(PIPE_PREFIX) ? pipeUrn.slice(PIPE_PREFIX.length) : '';
  const authorizationId = pipeAuthorizations[slug];
  if (!authorizationId) return 'not_shadow';
  const read = await reader.getRecords(RECIPE_RUNS_SCHEMAS.pipe, [pipeUrn]);
  const pipe = readPipe(slug, authorizationId, read.records.get(pipeUrn));
  if (!pipe) return 'unread';
  return pipe.enabled && pipe.mode === 'shadow' ? 'shadow' : 'not_shadow';
}

const pipeAuthorizationsSchema = z.record(
  z.string().regex(/^[a-z0-9_-]{1,100}$/),
  z.string().min(1).max(64)
);
let warnedBadMap = false;

/**
 * RECIPE_RUNNER_PIPE_AUTHORIZATIONS, parsed here rather than in the env schema so a bad value stops
 * the loop (logged once) instead of the site's boot.
 */
export function pipeAuthorizationsFromEnv(
  raw = env.RECIPE_RUNNER_PIPE_AUTHORIZATIONS
): Record<string, string> {
  if (!raw?.trim()) return {};
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    value = null;
  }
  const parsed = pipeAuthorizationsSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  if (!warnedBadMap) {
    warnedBadMap = true;
    log('error', 'RECIPE_RUNNER_PIPE_AUTHORIZATIONS is not a JSON object of slug to id', {});
  }
  return {};
}

/** The verdict step's output: the last step's, until the recipe workflow shape is decided. */
const verdictOutput = (workflow: Workflow) =>
  (workflow.steps?.at(-1) as { output?: unknown } | undefined)?.output;

/**
 * Called by the reconciler once an attempt is final: mirrors its state, cost and duration to the
 * recipe-run it serves, then posts the verdict a settled run's output states. An attempt with no
 * recipe-run (made before the loop, or linked by a tick that died) is skipped. A settled attempt whose
 * pipe cannot be read writes nothing, so the run stays in flight and the loop's next tick retries it:
 * once the run is mirrored final it leaves that scan, and a verdict not posted then is lost. Never
 * throws.
 */
export async function mirrorFinalAttempt(
  attemptId: string,
  state: RunnerAttemptState,
  workflow: Workflow,
  deps: {
    readAttempt?: typeof readAttemptLink;
    call?: typeof callRecipeRuns;
    on?: () => Promise<boolean>;
    stillShadow?: (runUrn: string) => Promise<ShadowCheck>;
  } = {}
) {
  const call = deps.call ?? callRecipeRuns;
  try {
    if (!(await (deps.on ?? isRecipeRunnerLoopOn)())) return;
    if (state !== 'settled' && state !== 'failed' && state !== 'refunded') return;
    const attempt = await (deps.readAttempt ?? readAttemptLink)(attemptId);
    const runUrn = attempt?.urn;
    if (!runUrn) {
      log('info', 'final attempt not mirrored: no recipe-run', { attemptId });
      return;
    }
    // The pipe may have gone live or been disabled since the run was submitted.
    const shadow = state === 'settled' ? await (deps.stillShadow ?? liveStillShadow)(runUrn) : null;
    if (shadow === 'unread') {
      log('warning', 'final attempt left for the next tick: pipe not read', { run: runUrn });
      return;
    }
    const started = workflow.startedAt ? Date.parse(workflow.startedAt) : NaN;
    const completed = workflow.completedAt ? Date.parse(workflow.completedAt) : NaN;
    const durationMs = completed - started;
    const updated = await call({
      fn: 'run-update',
      input: {
        run: runUrn,
        status: state,
        ...(workflow.id ? { workflowId: workflow.id } : {}),
        buzz: attempt.charged ?? 0,
        ...(Number.isFinite(durationMs) && durationMs >= 0 ? { durationMs } : {}),
      },
    });
    // A 409 `run_final` means the platform holds a different final state: stop, post no verdict.
    if (!ok(updated)) {
      log('error', 'final state not mirrored', {
        run: runUrn,
        kind: updated.kind,
        code: codeOf(updated),
      });
      return;
    }
    if (state !== 'settled') return;
    if (shadow !== 'shadow') {
      log('warning', 'verdict not posted: pipe no longer served in shadow', { run: runUrn });
      return;
    }
    const verdict = verdictFromOutput(verdictOutput(workflow));
    if (!verdict) {
      log('error', 'verdict not posted: output is not a verdict', { run: runUrn });
      return;
    }
    const posted = await call({ fn: 'verdict-post', input: { run: runUrn, ...verdict } });
    // verdict_exists: an earlier pass posted it; nothing to resend.
    if (!ok(posted) && codeOf(posted) !== 'verdict_exists')
      log('error', 'verdict not posted', { run: runUrn, kind: posted.kind, code: codeOf(posted) });
  } catch (error) {
    logToAxiom({
      name: 'recipe-runner-loop',
      type: 'error',
      message: 'final attempt mirror failed',
      payload: { attemptId },
      error: safeError(error),
    });
  }
}

/**
 * How a recipe version becomes a workflow is not decided yet (a fixed template, or a workflow on
 * recipe@v2). Until it is, no run submits: each is logged and left requested.
 */
async function resolveRecipeWorkflow(): Promise<RecipeWorkflow | null> {
  return null;
}

/**
 * The runner client's access token for the authorization's user, from its offline grant. Custody of
 * the rotating refresh token (store, rotation inside the hub's reuse grace, single-flight per user
 * and client) is designed separately; until it lands, no run submits.
 */
async function runnerAccessToken(): Promise<string | null> {
  return null;
}

async function mint(
  accessToken: string,
  runner: { authorizationId: string; runKey: string; amount: number }
): Promise<{ token: string; runId: string } | null> {
  try {
    const res = await outboundFetch(`${getBaseUrl()}/api/v1/block-tokens`, {
      timeoutMs: HTTP_TIMEOUT_MS,
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runner }),
    });
    const body = (await res.json().catch(() => null)) as {
      token?: unknown;
      runId?: unknown;
      reason?: unknown;
    } | null;
    const minted = res.ok && typeof body?.token === 'string' && typeof body.runId === 'string';
    // Never log the token: status and reason only.
    log(minted ? 'info' : 'warning', minted ? 'runner mint ok' : 'runner mint refused', {
      status: res.status,
      reason: typeof body?.reason === 'string' ? body.reason : null,
      authorizationId: runner.authorizationId,
    });
    return minted ? { token: body!.token as string, runId: body!.runId as string } : null;
  } catch (error) {
    logToAxiom({
      name: 'recipe-runner-loop',
      type: 'error',
      message: 'runner mint failed',
      error: safeError(error),
    });
    return null;
  }
}

const ATTEMPT_STATES = new Set<string>(['submitted', 'unknown', 'failed', 'refunded']);

async function submit(
  blockToken: string,
  workflow: RecipeWorkflow,
  runId: string
): Promise<SubmitResult> {
  let res: Response;
  try {
    res = await outboundFetch(`${getBaseUrl()}/api/trpc/blocks.submitWorkflow`, {
      timeoutMs: HTTP_TIMEOUT_MS,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        superjson.serialize({
          blockToken,
          body: workflow.body,
          idempotencyKey: runId,
          runnerSlots: workflow.runnerSlots,
        })
      ),
    });
  } catch {
    return { kind: 'ambiguous' };
  }
  if (res.status >= 500) return { kind: 'ambiguous' };
  const reply = (await res.json().catch(() => null)) as {
    result?: { data?: { json?: unknown; meta?: unknown } };
  } | null;
  if (!res.ok) return { kind: 'refused', status: res.status };
  const data = reply?.result?.data;
  const result = (data ? superjson.deserialize(data as never) : null) as {
    snapshot?: { workflowId?: unknown };
    runner?: { state?: unknown } | null;
  } | null;
  const state = result?.runner?.state;
  // The ledger state is authoritative; without it the outcome is not known.
  if (typeof state !== 'string' || !ATTEMPT_STATES.has(state)) return { kind: 'ambiguous' };
  const workflowId = result?.snapshot?.workflowId;
  return {
    kind: 'attempt',
    state: state as RunnerAttemptOutcome,
    workflowId: state === 'submitted' && typeof workflowId === 'string' ? workflowId : null,
  };
}

/** A pre-check only: the mint decides, and refuses an authorization this lets through. */
async function authorizationUser(db: Kysely<DB>, authorizationId: string) {
  const row = await runnerMintReads(db).authorization(authorizationId);
  const live = row?.kind === 'standing' && !row.revokedAt && row.expiresAt > new Date();
  return live ? row.userId : null;
}

const FINAL_STATES = new Set<string>(['settled', 'failed', 'refunded']);

export async function latestAttempt(db: Kysely<DB>, runId: string) {
  const { rows } = await sql<{
    attemptId: string;
    state: RunnerAttemptState;
    workflowId: string | null;
  }>`
    SELECT attempt_id AS "attemptId", state, workflow_id AS "workflowId"
    FROM runner_run_attempts WHERE run_id = ${runId}
    ORDER BY attempt_no DESC LIMIT 1`.execute(db);
  return rows[0] ?? null;
}

/** Reads a workflow from the orchestrator: null when it no longer exists, throws on any other error. */
export async function readWorkflowOrNull(workflowId: string): Promise<Workflow | null> {
  const { getWorkflow } = await import('~/server/services/orchestrator/workflows');
  const { internalOrchestratorClient } = await import('~/server/services/orchestrator/client');
  try {
    return await getWorkflow({ client: internalOrchestratorClient, path: { workflowId } });
  } catch (error) {
    if (error instanceof TRPCError && error.code === 'NOT_FOUND') return null;
    throw error;
  }
}

const WORKFLOW_UNREAD: unique symbol = Symbol('workflow unread');

/** A second NOT_FOUND must be at least this far on: one `recipe-runner-loop` tick after the first. */
export const GONE_CONFIRM_MS = 2 * 60_000;
/** Short, so a marker a failed clear left behind cannot confirm a NOT_FOUND long after. */
const GONE_MARKER_TTL_S = 30 * 60;

/**
 * When the attempt's workflow was first read as NOT_FOUND: sets it to `now` if unset (`SET NX`), and
 * answers the stored time. Null when Redis cannot answer, so nothing is mirrored on its word.
 */
export async function noteWorkflowGone(attemptId: string, now: number): Promise<number | null> {
  try {
    const { redis, REDIS_KEYS } = await import('~/server/redis/client');
    const key = `${REDIS_KEYS.BLOCKS.RECIPE_RUNNER_WORKFLOW_GONE}:${attemptId}` as const;
    const set = await redis.set(key, String(now), { NX: true, EX: GONE_MARKER_TTL_S });
    if (set === 'OK') return now;
    const stored = Number(await redis.get(key));
    return Number.isFinite(stored) && stored > 0 ? stored : null;
  } catch (error) {
    logToAxiom({
      name: 'recipe-runner-loop',
      type: 'warning',
      message: 'workflow-gone marker not read',
      payload: { attemptId },
      error: safeError(error),
    });
    return null;
  }
}

/** Clears the attempt's NOT_FOUND marker once its workflow is read again, so a later miss starts over. */
export async function clearWorkflowGone(attemptId: string): Promise<void> {
  try {
    const { redis, REDIS_KEYS } = await import('~/server/redis/client');
    await redis.del(`${REDIS_KEYS.BLOCKS.RECIPE_RUNNER_WORKFLOW_GONE}:${attemptId}` as const);
  } catch (error) {
    // A marker left behind can confirm a later NOT_FOUND until its TTL lapses.
    logToAxiom({
      name: 'recipe-runner-loop',
      type: 'warning',
      message: 'workflow-gone marker not cleared',
      payload: { attemptId },
      error: safeError(error),
    });
  }
}

/**
 * Mirrors a final attempt from the ledger, re-reading its workflow for the output and timings. A
 * settled attempt whose workflow read fails is left for the next tick: mirroring it without the
 * output would post the final state with no verdict, and the run would then leave the scan for good.
 * For a settled attempt, a workflow the orchestrator no longer has is mirrored without its output,
 * since no retry can bring the verdict back, but only once a later tick, at least `GONE_CONFIRM_MS`
 * on, reads NOT_FOUND again: the first NOT_FOUND only records when it was seen (`noteGone`). Other
 * final states mirror at once.
 */
export async function mirrorFinalFromLedger(
  attemptId: string,
  state: RunnerAttemptState,
  workflowId: string | null,
  deps: {
    fetchWorkflow?: (workflowId: string) => Promise<Workflow | null>;
    mirror?: Parameters<typeof mirrorFinalAttempt>[3];
    noteGone?: (attemptId: string, now: number) => Promise<number | null>;
    clearGone?: (attemptId: string) => Promise<void>;
    now?: () => number;
  } = {}
) {
  let workflow: Workflow | null = null;
  if (workflowId) {
    const read = await (deps.fetchWorkflow ?? readWorkflowOrNull)(workflowId).catch(
      (error): typeof WORKFLOW_UNREAD => {
        logToAxiom({
          name: 'recipe-runner-loop',
          type: 'warning',
          message: 'workflow not read for the final mirror',
          payload: { attemptId, workflowId },
          error: safeError(error),
        });
        return WORKFLOW_UNREAD;
      }
    );
    if (read === WORKFLOW_UNREAD && state === 'settled') return;
    if (read === null) {
      if (state === 'settled') {
        // Only a settled attempt has a verdict to lose. No marker (Redis down) or a fresh one:
        // leave it for a later tick.
        const now = (deps.now ?? Date.now)();
        const firstSeen = await (deps.noteGone ?? noteWorkflowGone)(attemptId, now);
        if (firstSeen === null || now - firstSeen < GONE_CONFIRM_MS) return;
      }
      logToAxiom({
        name: 'recipe-runner-loop',
        type: 'warning',
        message: 'workflow gone; final mirror has no output',
        payload: { attemptId, workflowId, state },
      });
    }
    if (read !== null && read !== WORKFLOW_UNREAD && state === 'settled') {
      void (deps.clearGone ?? clearWorkflowGone)(attemptId).catch((error) =>
        logToAxiom({
          name: 'recipe-runner-loop',
          type: 'warning',
          message: 'workflow-gone marker not cleared',
          payload: { attemptId },
          error: safeError(error),
        })
      );
    }
    workflow = read === WORKFLOW_UNREAD ? null : read;
  }
  await mirrorFinalAttempt(
    attemptId,
    state,
    workflow ?? ({ id: workflowId } as Workflow),
    deps.mirror
  );
}

export async function linkAttempt(db: Kysely<DB>, runId: string, runUrn: string) {
  await sql`
    UPDATE runner_run_attempts SET pd_run_urn = ${runUrn}
    WHERE run_id = ${runId} AND pd_run_urn IS NULL`.execute(db);
}

let loggedConfig = false;

/**
 * Once per process, which of the loop's settings are present: presence and a count, never a value.
 * Logged set or unset alike, so a config change shows as a changed line, not as a warning going quiet.
 */
function logConfigOnce(pipeAuthorizations: Record<string, string>) {
  if (loggedConfig) return;
  loggedConfig = true;
  log('info', 'recipe runner configured', {
    index: env.RECIPE_RUNS_INDEX_URL ? 'set' : 'unset',
    registry: env.RECIPE_RUNS_REGISTRY_URL ? 'set' : 'unset',
    allowList: Object.keys(pipeAuthorizations).length,
  });
}

/** The live loop's dependencies, or null when reads are not configured. */
export function liveRecipeRunnerLoopDeps(db: Kysely<DB>): RecipeRunnerLoopDeps | null {
  const pipeAuthorizations = pipeAuthorizationsFromEnv();
  logConfigOnce(pipeAuthorizations);
  const reader = recipeRunsReader();
  if (!reader) return null;
  return {
    reader,
    call: callRecipeRuns,
    pipeAuthorizations,
    authorizationUser: (id) => authorizationUser(db, id),
    resolveRecipeWorkflow,
    runnerAccessToken,
    mint,
    submit,
    linkAttempt: (runId, runUrn) => linkAttempt(db, runId, runUrn),
    latestAttempt: (runId) => latestAttempt(db, runId),
    mirrorFinal: mirrorFinalFromLedger,
  };
}
