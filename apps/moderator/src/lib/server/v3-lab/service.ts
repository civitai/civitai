import { getWorkflow, submitWorkflow, type Workflow } from '@civitai/orchestration-client';
import { scoreRatingHead } from '@civitai/shared/rating-head';
import { env } from '$env/dynamic/private';
import { dbWrite } from '../db';
import { getOrchestratorClient, isGoneStatus, isOrchestratorConfigured } from '../orchestrator';
import type { LabContext, LabRunView, LabScore } from '$lib/v3-lab';
import { routedToGeneral } from './v3-route';
import { readLabContext } from './context';
import { loadLabHead, producerHeadSha } from './head';
import {
  isTripped,
  labDb,
  reserveRuns,
  settleRun,
  type ReserveRefusal,
  type RunOutcome,
} from './runs';
import { buildEmbedWorkflow, embedImageUrl, readEmbedding } from './workflow';

const WAIT_SECONDS = 20;
const REQUEST_TIMEOUT_MS = (WAIT_SECONDS + 10) * 1000;
/** Split evenly across the ids pasted: each id waits on its own share only, never on time other ids
 *  took. One that has not finished inside its share reads as failed. */
const BATCH_BUDGET_MS = 120_000;
/** Statuses that mean the orchestrator turned the request away before running it. Anything else,
 *  408 and gateway errors included, may have run and trips the breaker. */
const REJECTED = new Set([400, 401, 403, 404, 409, 413, 415, 422, 429]);
const TERMINAL = new Set(['succeeded', 'failed', 'expired', 'canceled']);

/** 🔴 Off unless set to exactly `true`: every run is a paid orchestrator job. */
export const labEnabled = () => env.V3_LAB_ENABLED === 'true';

export type LabRefusal =
  | 'disabled'
  | 'orchestrator-not-configured'
  | 'head-not-configured'
  | 'no-producer'
  | 'producers-split'
  | 'head-drift'
  | ReserveRefusal;

export type RunLabResult =
  | ({ ok: true } & LabRunView)
  | { ok: false; reason: LabRefusal; refused: number[] };

/**
 * Embeds and scores `imageIds` with the Lab's head, one submit at a time. A refusal of the request
 * is decided before anything is submitted. Inside the batch each id is checked against `v3_route`
 * again right before its own submit, and a stop (breaker, a failed submit) leaves the rest unsent.
 * An id `v3_route` does not route to general is never sent.
 */
export async function runLab(moderatorId: number, imageIds: number[]): Promise<RunLabResult> {
  if (!labEnabled()) return { ok: false, reason: 'disabled', refused: [] };
  if (!isOrchestratorConfigured())
    return { ok: false, reason: 'orchestrator-not-configured', refused: [] };
  const lab = loadLabHead();
  if (!lab) return { ok: false, reason: 'head-not-configured', refused: [] };
  // 🔴 "Try it" must show the V3 that runs in shadow, never another head.
  const producer = await producerHeadSha();
  if (producer.kind === 'none') return { ok: false, reason: 'no-producer', refused: [] };
  if (producer.kind === 'split') return { ok: false, reason: 'producers-split', refused: [] };
  if (producer.sha !== lab.sha) return { ok: false, reason: 'head-drift', refused: [] };

  const allowed = await routedToGeneral(imageIds);
  const images = allowed.size
    ? await dbWrite
        .selectFrom('Image')
        .select(['id', 'url', 'type'])
        .where('id', 'in', [...allowed])
        .execute()
    : [];
  const urlById = new Map<number, string>();
  for (const image of images) {
    const url = image.type === 'image' ? embedImageUrl(image.url) : null;
    if (url) urlById.set(image.id, url);
  }
  const eligible = imageIds.filter((id) => urlById.has(id));
  const refused = new Set(imageIds.filter((id) => !urlById.has(id)));
  // In paste order whatever the reason or the moment, so the list says nothing about when.
  const inOrder = () => imageIds.filter((id) => refused.has(id));

  const db = labDb();
  const reserved = await reserveRuns(
    db,
    moderatorId,
    imageIds.map((imageId) => ({ imageId, refused: !urlById.has(imageId) })),
    lab.sha
  );
  // Refused ids are reported only with a request that was recorded.
  if (!reserved.ok) return { ok: false, reason: reserved.reason, refused: [] };

  const shareMs = BATCH_BUDGET_MS / imageIds.length;
  const vectors = new Map<number, number[]>();
  const done = new Set<number>();
  const heldMidBatch = new Set<number>();
  let stopped = false;
  let rejectedId: number | null = null;
  for (const run of reserved.runs) {
    const url = urlById.get(run.imageId);
    let held = false;
    if (!stopped && url) {
      try {
        if (await isTripped(db)) stopped = true;
        // 🔴 Re-checked per image, right before its submit: a hold can land while the batch runs.
        else held = !(await routedToGeneral([run.imageId])).has(run.imageId);
      } catch (e) {
        // Nothing was sent for this run: settle it as not sent rather than leave it to be swept as
        // abandoned. If the moderator DB is what failed, the settle fails too and the sweep trips.
        console.error('[v3-lab] pre-submit check failed', { runId: run.id, error: e });
        stopped = true;
      }
    }
    if (held) heldMidBatch.add(run.imageId);
    if (stopped || held || !url) {
      await settleRun(db, run.id, { notSent: held || !url ? 'held' : 'stopped' });
      continue;
    }
    const { outcome, workflow } = await embedOne(url, shareMs);
    if (!(await settleRun(db, run.id, outcome)))
      console.error('[v3-lab] run row did not settle', { runId: run.id, outcome });
    if ('rejected' in outcome) rejectedId = run.imageId;
    if ('unknown' in outcome || 'rejected' in outcome) stopped = true;
    if ('rejected' in outcome) continue;
    done.add(run.imageId);
    const vector = workflow ? readEmbedding(workflow.steps) : null;
    if (vector) vectors.set(run.imageId, vector);
  }

  // And again before anything is shown, for every id the batch did not already refuse: a stopped or
  // failed one gets the refused wording too once it is held.
  const stillAllowed = await routedToGeneral(eligible.filter((id) => !heldMidBatch.has(id)));
  // The context is optional per row: a failed read must not throw away embeddings already paid for.
  let contextFailed = false;
  const context = await readLabContext(
    [...vectors.keys()].filter((id) => stillAllowed.has(id))
  ).catch((e) => {
    console.error('[v3-lab] context read failed', e);
    contextFailed = true;
    return new Map<number, LabContext>();
  });
  const scores: LabScore[] = [];
  for (const id of eligible) {
    const vector = vectors.get(id);
    if (heldMidBatch.has(id) || !stillAllowed.has(id)) {
      refused.add(id);
      continue;
    }
    if (vector) {
      const probs = scoreRatingHead(lab.head, vector);
      scores.push({
        imageId: id,
        state: 'scored',
        probs: Object.fromEntries(lab.head.classes.map((c, k) => [c, probs[k]])),
        context: context.get(id) ?? null,
      });
    } else scores.push({ imageId: id, state: done.has(id) ? 'failed' : 'skipped' });
  }
  // The batch flags speak only for rows still shown: one tied to an id refused at display would say
  // that id passed the gate before it was held.
  return {
    ok: true,
    headSha: lab.sha,
    classes: lab.head.classes,
    scores,
    refused: inOrder(),
    stopped: scores.some((s) => s.state === 'skipped'),
    rejected: rejectedId !== null && !refused.has(rejectedId),
    contextFailed,
  };
}

async function embedOne(
  imageUrl: string,
  shareMs: number
): Promise<{ outcome: RunOutcome; workflow: Workflow | null }> {
  const deadline = Date.now() + shareMs;
  const waitFor = (ms: number) => Math.min(WAIT_SECONDS, Math.floor(ms / 1000));
  let workflow: Workflow | undefined;
  let status: number | undefined;
  try {
    const { data, response } = await submitWorkflow({
      client: getOrchestratorClient(),
      body: buildEmbedWorkflow(imageUrl),
      query: { wait: Math.max(1, waitFor(shareMs)) },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    workflow = data;
    status = response?.status;
  } catch (e) {
    console.error('[v3-lab] submit failed', { error: e });
  }
  if (!workflow?.id) {
    console.error('[v3-lab] submit returned no workflow', { status });
    // A definite refusal means nothing ran; anything else may have.
    return {
      outcome: status && REJECTED.has(status) ? { rejected: status } : { unknown: true },
      workflow: null,
    };
  }
  const workflowId = workflow.id;

  // Ephemeral: once terminal the workflow is gone, so its result comes back on the submit or a held
  // poll. One that finished between the two is lost and reads as failed.
  const pollWait = waitFor(deadline - Date.now());
  if (!TERMINAL.has(String(workflow.status)) && pollWait > 0) {
    try {
      const { data, response } = await getWorkflow({
        client: getOrchestratorClient(),
        path: { workflowId },
        query: { wait: pollWait, until: 'completion' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (data) workflow = data;
      else if (response && isGoneStatus(response.status))
        return { outcome: { workflowId, workflowStatus: 'gone' }, workflow: null };
    } catch (e) {
      console.error('[v3-lab] poll failed', { workflowId, error: e });
    }
  }
  const state = String(workflow.status ?? 'unknown');
  return {
    outcome: { workflowId, workflowStatus: TERMINAL.has(state) ? state : `unfinished:${state}` },
    workflow: TERMINAL.has(state) ? workflow : null,
  };
}
