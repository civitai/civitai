import { getWorkflow, submitWorkflow, type Workflow } from '@civitai/orchestration-client';
import { scoreRatingHead } from '@civitai/shared/rating-head';
import { env } from '$env/dynamic/private';
import type { RoleUser } from '../access';
import { dbWrite } from '../db';
import { getOrchestratorClient, isGoneStatus, isOrchestratorConfigured } from '../orchestrator';
import {
  sourceLabel,
  type LabChip,
  type LabContext,
  type LabHeadView,
  type LabRunView,
  type LabScore,
  type LabSource,
} from '$lib/v3-lab';
import { readLabContext } from './context';
import { csamRefused } from './csam-refusal';
import { headShown, loadLabHeads, producerHeadShas, type LabHead } from './head';
import {
  flagRun,
  isTripped,
  labDb,
  reserveRuns,
  settleRun,
  type ReserveRefusal,
  type RunOutcome,
} from './runs';
import { fetchUrlSource, urlSourceHost } from './url-source';
import { buildEmbedWorkflow, embedImageUrl, readEmbedding } from './workflow';

const WAIT_SECONDS = 20;
const REQUEST_TIMEOUT_MS = (WAIT_SECONDS + 10) * 1000;
/** Split evenly across the sources pasted: each waits on its own share only, never on time other
 *  sources took. A link's fetch comes out of its share. One not finished inside it reads as failed. */
const BATCH_BUDGET_MS = 120_000;
/** Statuses that mean the orchestrator turned the request away before running it. Anything else,
 *  408 and gateway errors included, may have run and trips the breaker. */
const REJECTED = new Set([400, 401, 403, 404, 409, 413, 415, 422, 429]);
const TERMINAL = new Set(['succeeded', 'failed', 'expired', 'canceled']);

/** 🔴 Off unless set to exactly `true`: every run is a paid orchestrator job. */
export const labEnabled = () => env.V3_LAB_ENABLED === 'true';
/** 🔴 Off unless exactly `true`. The orchestrator re-fetches a link outside our fetch guard, so links
 *  stay off until it embeds bytes we send. Turning it on needs the Mod Lead's GO. */
export const labLinksEnabled = () => env.V3_LAB_URL_SOURCES === 'true';

export type LabRefusal =
  | 'disabled'
  | 'links-disabled'
  | 'orchestrator-not-configured'
  | 'head-not-configured'
  | ReserveRefusal;

export type RunLabResult = ({ ok: true } & LabRunView) | { ok: false; reason: LabRefusal };

/** The loaded heads as the page lists them, each marked when every producer of it runs its sha. */
export async function labHeadViews(heads: LabHead[]): Promise<LabHeadView[]> {
  const producers = await producerHeadShas().catch((e) => {
    console.error('[v3-lab] producer sha read failed', e);
    return null;
  });
  return heads.map(({ name, question, status, sha }) => {
    const shadowShas = producers && [...(producers.get(name) ?? [])].sort();
    const inShadow = shadowShas?.length === 1 && shadowShas[0] === sha;
    return { name, question, status, sha, shadowShas, inShadow };
  });
}

const argmax = (p: number[]) => p.reduce((best, v, k) => (v > p[best] ? k : best), 0);

/**
 * Every head's chip for one embedding. Pending heads are listed, never scored. `flag`: a live
 * `mature` head and a live `minor` head both read a flag class as their top class.
 */
export function scoreHeads(heads: LabHead[], vector: number[]) {
  const tops = new Map<LabHead, string>();
  for (const h of heads)
    if (h.status === 'live') tops.set(h, h.head.classes[argmax(scoreRatingHead(h.head, vector))]);
  const reads = (role: 'mature' | 'minor') =>
    [...tops].some(([h, top]) => h.role === role && !!h.flagClasses?.includes(top));
  const flag = reads('mature') && reads('minor');
  const chips: LabChip[] = heads.map((h) => {
    // 🔴 While the flag has no alert path, no minor chip is shown at all: one withheld only on a
    // flagged reading would itself say the flag fired.
    const withheld = h.status === 'live' && !headShown(h);
    if (h.status !== 'live' || withheld) return { name: h.name, probs: null, top: null, withheld };
    const probs = scoreRatingHead(h.head, vector);
    return {
      name: h.name,
      probs: Object.fromEntries(h.head.classes.map((c, k) => [c, probs[k]])),
      top: tops.get(h) ?? null,
      withheld: false,
    };
  });
  return { chips, flag };
}

type Planned = {
  source: LabSource;
  label: string;
  imageId: number | null;
  /** The vector-sync URL of a Civitai image; null for a link, fetched in turn. */
  embedUrl: string | null;
  refused: boolean;
};

/**
 * Embeds each source once and scores it with every loaded head, one submit at a time. A refusal of
 * the request is decided before anything is submitted. A Civitai id `csamRefused` names is never sent,
 * checked again right before its submit and again before display. A stop (breaker, a failed submit)
 * leaves the rest unsent.
 */
export async function runLab(
  user: NonNullable<RoleUser> & { id: number },
  sources: LabSource[]
): Promise<RunLabResult> {
  if (!labEnabled()) return { ok: false, reason: 'disabled' };
  if (!labLinksEnabled() && sources.some((s) => s.kind === 'url'))
    return { ok: false, reason: 'links-disabled' };
  if (!isOrchestratorConfigured()) return { ok: false, reason: 'orchestrator-not-configured' };
  const heads = loadLabHeads();
  const live = heads.filter((h) => h.status === 'live');
  // Every run is paid: refuse one whose readings would all be withheld.
  if (!live.some(headShown)) return { ok: false, reason: 'head-not-configured' };

  const ids = sources.flatMap((s) => (s.kind === 'civitai' ? [s.imageId] : []));
  const refusedIds = await csamRefused(user, ids);
  const allowedIds = ids.filter((id) => !refusedIds.has(id));
  const images = allowedIds.length
    ? await dbWrite
        .selectFrom('Image')
        .select(['id', 'url', 'type'])
        .where('id', 'in', allowedIds)
        .execute()
    : [];
  const urlById = new Map<number, string>();
  for (const image of images) {
    const url = image.type === 'image' ? embedImageUrl(image.url) : null;
    if (url) urlById.set(image.id, url);
  }
  const planned: Planned[] = sources.map((source) => {
    const label = sourceLabel(source);
    if (source.kind === 'url')
      return { source, label, imageId: null, embedUrl: null, refused: !urlSourceHost(source.url) };
    const embedUrl = urlById.get(source.imageId) ?? null;
    return { source, label, imageId: source.imageId, embedUrl, refused: !embedUrl };
  });

  const db = labDb();
  const reserved = await reserveRuns(
    db,
    user.id,
    planned.map((p) => ({
      imageId: p.imageId,
      sourceHost: p.source.kind === 'url' ? new URL(p.source.url).hostname.toLowerCase() : null,
      refused: p.refused,
    })),
    live.map((h) => `${h.name}@${h.sha}`).join(',')
  );
  if (!reserved.ok) return { ok: false, reason: reserved.reason };

  const shareMs = BATCH_BUDGET_MS / planned.length;
  const refused = new Set(planned.filter((p) => p.refused).map((p) => p.label));
  const results = new Map<
    string,
    { vector: number[] | null; runId: string; sha256: string | null }
  >();
  const unfetchable = new Set<string>();
  let stopped = false;
  let rejectedLabel: string | null = null;
  for (const [i, p] of planned.entries()) {
    const runId = reserved.runs[i];
    if (!runId) continue;
    const deadline = Date.now() + shareMs;
    let notSent: 'held' | 'stopped' | null = null;
    let embedUrl = p.embedUrl;
    let sha256: string | null = null;
    try {
      if (stopped || (await isTripped(db))) notSent = 'stopped';
      // 🔴 Re-checked per image, right before its submit: a flag can land while the batch runs.
      else if (p.imageId !== null && (await csamRefused(user, [p.imageId])).size) notSent = 'held';
      else if (p.source.kind === 'url') {
        const fetched = await fetchUrlSource(p.source.url, deadline - Date.now());
        if (fetched) ({ finalUrl: embedUrl, sha256 } = fetched);
        else {
          unfetchable.add(p.label);
          notSent = 'held';
        }
      }
    } catch (e) {
      // Nothing was sent for this run: settle it as not sent rather than leave it to be swept as
      // abandoned. If the moderator DB is what failed, the settle fails too and the sweep trips.
      console.error('[v3-lab] pre-submit check failed', { runId, error: e });
      notSent = 'stopped';
    }
    if (notSent === 'stopped') stopped = true;
    if (notSent === 'held' && !unfetchable.has(p.label)) refused.add(p.label);
    if (notSent || !embedUrl) {
      await settleRun(db, runId, { notSent: notSent ?? 'held' });
      continue;
    }
    const { outcome, workflow } = await embedOne(embedUrl, deadline);
    if (!(await settleRun(db, runId, outcome)))
      console.error('[v3-lab] run row did not settle', { runId, outcome });
    if ('rejected' in outcome) rejectedLabel = p.label;
    if ('unknown' in outcome || 'rejected' in outcome) stopped = true;
    if ('rejected' in outcome) continue;
    results.set(p.label, {
      vector: workflow ? readEmbedding(workflow.steps) : null,
      runId,
      sha256,
    });
  }

  // And again before anything is shown, for every Civitai id still standing.
  const shownIds = planned.flatMap((p) =>
    p.imageId !== null && !refused.has(p.label) ? [p.imageId] : []
  );
  const lateRefused = await csamRefused(user, shownIds);
  for (const p of planned)
    if (p.imageId !== null && lateRefused.has(p.imageId)) refused.add(p.label);

  // The context is optional per row: a failed read must not throw away embeddings already paid for.
  let contextFailed = false;
  const context = await readLabContext(
    planned.flatMap((p) =>
      p.imageId !== null && !refused.has(p.label) && results.get(p.label)?.vector ? [p.imageId] : []
    )
  ).catch((e) => {
    console.error('[v3-lab] context read failed', e);
    contextFailed = true;
    return new Map<number, LabContext>();
  });

  const scores: LabScore[] = [];
  for (const p of planned) {
    if (refused.has(p.label)) continue;
    const base = { label: p.label, imageId: p.imageId };
    const result = results.get(p.label);
    if (unfetchable.has(p.label)) scores.push({ ...base, state: 'unfetchable' });
    else if (result?.vector) {
      const { chips, flag } = scoreHeads(heads, result.vector);
      // A failed flag write must not change what the moderator sees, or a 500 tells them it flagged.
      if (flag)
        // Code (or a non-pg error's name) and constraint only: a pg error's detail carries the
        // failing row, hash included.
        await flagRun(db, result.runId, result.sha256).catch(
          (e: { code?: string; name?: string; constraint?: string }) =>
            console.error(
              '[v3-lab] flag write failed',
              result.runId,
              e?.code ?? e?.name,
              e?.constraint
            )
        );
      const ctx = p.imageId === null ? null : context.get(p.imageId) ?? null;
      scores.push({ ...base, state: 'scored', chips, context: ctx });
    } else scores.push({ ...base, state: result ? 'failed' : 'skipped' });
  }
  // The batch flags speak only for rows still shown: one tied to a source refused at display would
  // say it passed the gate before it was refused.
  return {
    ok: true,
    heads: await labHeadViews(heads),
    scores,
    refused: planned.filter((p) => refused.has(p.label)).map((p) => p.label),
    stopped: scores.some((s) => s.state === 'skipped'),
    rejected: rejectedLabel !== null && !refused.has(rejectedLabel),
    contextFailed,
  };
}

async function embedOne(
  imageUrl: string,
  deadline: number
): Promise<{ outcome: RunOutcome; workflow: Workflow | null }> {
  const waitFor = (ms: number) => Math.min(WAIT_SECONDS, Math.floor(ms / 1000));
  let workflow: Workflow | undefined;
  let status: number | undefined;
  try {
    const { data, response } = await submitWorkflow({
      client: getOrchestratorClient(),
      body: buildEmbedWorkflow(imageUrl),
      query: { wait: Math.max(1, waitFor(deadline - Date.now())) },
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
