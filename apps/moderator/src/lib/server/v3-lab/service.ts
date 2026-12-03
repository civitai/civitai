import { getWorkflow, submitWorkflow, type Workflow } from '@civitai/orchestration-client';
import { scoreRatingHead } from '@civitai/shared/rating-head';
import { env } from '$env/dynamic/private';
import { dbWrite } from '../db';
import { getOrchestratorClient, isGoneStatus, isOrchestratorConfigured } from '../orchestrator';
import type { LabScore } from '$lib/v3-lab';
import { v3AllowedIds } from './allowed';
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
/** No new submit starts after this much of a batch has passed; the rest are skipped, not sent. */
const BATCH_BUDGET_MS = 120_000;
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
  | 'nothing-eligible'
  | ReserveRefusal;

export type RunLabResult =
  | {
      ok: true;
      headSha: string;
      classes: string[];
      scores: LabScore[];
      refused: number[];
      stopped: boolean;
    }
  | { ok: false; reason: LabRefusal; refused: number[] };

/**
 * Embeds and scores `imageIds` with the Lab's head. Every refusal below is decided before anything
 * is submitted, and an id `v3_allowed` does not pass is never sent.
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

  const allowed = await v3AllowedIds(imageIds);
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
  const refused = imageIds.filter((id) => !urlById.has(id));

  const db = labDb();
  const reserved = await reserveRuns(
    db,
    moderatorId,
    imageIds.map((imageId) => ({ imageId, refused: !urlById.has(imageId) })),
    lab.sha
  );
  // Refused ids are reported only with a request that was recorded.
  if (!reserved.ok) return { ok: false, reason: reserved.reason, refused: [] };
  if (!eligible.length) return { ok: false, reason: 'nothing-eligible', refused };

  const started = Date.now();
  const vectors = new Map<number, number[]>();
  const done = new Set<number>();
  const heldMidBatch = new Set<number>();
  let stopped = false;
  for (const run of reserved.runs) {
    if (!stopped && (Date.now() - started > BATCH_BUDGET_MS || (await isTripped(db))))
      stopped = true;
    // 🔴 Re-checked per image, right before its submit: a hold can land while the batch runs.
    const url = urlById.get(run.imageId);
    const held = !stopped && !!url && !(await v3AllowedIds([run.imageId])).has(run.imageId);
    if (held) heldMidBatch.add(run.imageId);
    if (stopped || held || !url) {
      await settleRun(db, run.id, { skipped: true });
      continue;
    }
    const { outcome, workflow } = await embedOne(url);
    if (!(await settleRun(db, run.id, outcome)))
      console.error('[v3-lab] run row did not settle', { runId: run.id, outcome });
    if ('unknown' in outcome || 'rejected' in outcome) stopped = true;
    if ('skipped' in outcome || 'rejected' in outcome) continue;
    done.add(run.imageId);
    const vector = workflow ? readEmbedding(workflow.steps) : null;
    if (vector) vectors.set(run.imageId, vector);
  }

  // And again before anything is shown.
  const stillAllowed = await v3AllowedIds([...vectors.keys()]);
  const context = await readLabContext([...stillAllowed]);
  const scores: LabScore[] = [];
  for (const id of eligible) {
    const vector = vectors.get(id);
    if (heldMidBatch.has(id) || (vector && !stillAllowed.has(id))) {
      refused.push(id);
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
  return { ok: true, headSha: lab.sha, classes: lab.head.classes, scores, refused, stopped };
}

async function embedOne(
  imageUrl: string
): Promise<{ outcome: RunOutcome; workflow: Workflow | null }> {
  let workflow: Workflow | undefined;
  let status: number | undefined;
  try {
    const { data, response } = await submitWorkflow({
      client: getOrchestratorClient(),
      body: buildEmbedWorkflow(imageUrl),
      query: { wait: WAIT_SECONDS },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    workflow = data;
    status = response?.status;
  } catch (e) {
    console.error('[v3-lab] submit failed', { error: e });
  }
  if (!workflow?.id) {
    console.error('[v3-lab] submit returned no workflow', { status });
    // A 4xx is the orchestrator refusing the request, so nothing ran; anything else may have.
    return {
      outcome: status && status >= 400 && status < 500 ? { rejected: status } : { unknown: true },
      workflow: null,
    };
  }
  const workflowId = workflow.id;

  // Ephemeral: once terminal the workflow is gone, so its result comes back on the submit or a held
  // poll. One that finished between the two is lost and reads as failed.
  if (!TERMINAL.has(String(workflow.status))) {
    try {
      const { data, response } = await getWorkflow({
        client: getOrchestratorClient(),
        path: { workflowId },
        query: { wait: WAIT_SECONDS, until: 'completion' },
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
