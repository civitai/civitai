import { fail } from '@sveltejs/kit';
import { z } from 'zod';
import type { Actions, PageServerLoad } from './$types';
import { isSuper, requiresGrant } from '$lib/server/access';
import { parseForm, parseIdPaste, parseQueryKeys } from '$lib/server/query';
import { getAgreement, getBrowseOptions, getDaily } from '$lib/server/v3-lab/browse';
import { loadLabHead, producerHeadSha } from '$lib/server/v3-lab/head';
import { labDb, resetBreaker, trippedRuns } from '$lib/server/v3-lab/runs';
import { labEnabled, runLab, type LabRefusal } from '$lib/server/v3-lab/service';
import { V3_LAB_LIMITS, V3_LAB_RUN, browseSchema } from '$lib/v3-lab';

// Reads only the keys these panels use, so paging the disagreement list (its own endpoint, `./list`)
// does not rerun them.
const panelFilters = browseSchema.omit({ page: true });

// The panel shows the failure; this keeps the cause in the server log.
const logged = <T>(promise: Promise<T>, what: string) =>
  promise.catch((e) => {
    console.error(`[v3-lab] ${what} read failed`, e);
    throw e;
  });

export const load: PageServerLoad = async ({ locals, url }) => {
  let headSha: string | null = null;
  let headError = false;
  try {
    headSha = loadLabHead()?.sha ?? null;
  } catch (e) {
    console.error('[v3-lab] head is malformed', e);
    headError = true;
  }
  const browse = parseQueryKeys(url, panelFilters);
  const canBrowse = !!locals.grants[V3_LAB_RUN];
  const [producer, tripped, options] = await Promise.all([
    producerHeadSha().catch((e) => {
      console.error('[v3-lab] producer sha read failed', e);
      return null;
    }),
    trippedRuns(labDb()).catch((e) => {
      console.error('[v3-lab] breaker read failed', e);
      return null;
    }),
    canBrowse
      ? getBrowseOptions(browse).catch((e) => {
          console.error('[v3-lab] browse options read failed', e);
          return null;
        })
      : null,
  ]);
  const scope = options?.ref ? { ...browse, ref: options.ref, surface: options.surface } : null;
  const admin = isSuper(locals.user);
  return {
    headSha,
    headError,
    producerSha: producer?.kind === 'one' ? producer.sha : null,
    producerState: producer?.kind ?? 'unreadable',
    stopped: tripped === null ? null : tripped.length > 0,
    // Which images tripped it is an admin's business only.
    tripped: admin ? tripped : null,
    canReset: admin,
    enabled: labEnabled(),
    canBrowse,
    limits: V3_LAB_LIMITS,
    options,
    // Streamed: each panel renders its own pending and failure state.
    daily: scope ? logged(getDaily(scope), 'daily') : null,
    agreement: scope ? logged(getAgreement(scope), 'agreement') : null,
  };
};

const runSchema = z.object({ ids: z.string().max(2000) });

const runIdsSchema = z.object({
  runIds: z
    .string()
    .transform((v) => v.split(',').filter((id) => /^[1-9][0-9]{0,18}$/.test(id)))
    .refine((ids) => ids.length > 0, 'No runs named.'),
});

const REFUSAL: Record<LabRefusal, string> = {
  disabled: 'The Lab is turned off.',
  'orchestrator-not-configured': 'The orchestrator is not configured for this app.',
  'head-not-configured': 'The V3 head is not configured for this app.',
  'no-producer': 'No V3 producer has written yet, so there is no shadow head to match.',
  'producers-split': 'The V3 producers run different heads. Nothing was scored.',
  'head-drift': "This app's head is not the producers' head. Nothing was scored.",
  'nothing-eligible': 'None of these images can be scored.',
  breaker: 'The Lab is stopped after a submit with an unknown outcome. An admin must reset it.',
  'moderator-hourly': `You can score at most ${V3_LAB_LIMITS.perModeratorPerHour} images an hour. Nothing was submitted.`,
  'global-daily': `The Lab's daily limit of ${V3_LAB_LIMITS.globalPerDay} images is reached. Nothing was submitted.`,
};

export const actions: Actions = {
  run: requiresGrant(V3_LAB_RUN, async ({ request, locals }) => {
    const input = parseForm(runSchema, await request.formData());
    if (typeof input === 'string') return fail(400, { error: input });
    const ids = parseIdPaste(input.ids, V3_LAB_LIMITS.perRun);
    if (typeof ids === 'string') return fail(400, { error: ids });

    const result = await runLab(locals.user.id, ids).catch((e) => {
      console.error('[v3-lab] run failed', e);
      return null;
    });
    if (!result)
      return fail(500, {
        error: 'The Lab hit an error. Every image it sent is counted in its limits.',
      });
    if (!result.ok)
      return fail(result.reason === 'nothing-eligible' ? 400 : 409, {
        error: REFUSAL[result.reason],
        refused: result.refused,
      });
    return {
      headSha: result.headSha,
      classes: result.classes,
      scores: result.scores,
      refused: result.refused,
      stopped: result.stopped,
      rejected: result.rejected,
      contextFailed: result.contextFailed,
    };
  }),

  resetBreaker: async ({ request, locals }) => {
    if (!isSuper(locals.user)) return fail(403, { error: 'Only an admin can reset the Lab.' });
    const input = parseForm(runIdsSchema, await request.formData());
    if (typeof input === 'string') return fail(400, { error: input });
    const reset = await resetBreaker(labDb(), locals.user.id, input.runIds);
    if (!reset) return fail(409, { error: 'Those runs were already reset. Reload.' });
    return { reset };
  },
};
