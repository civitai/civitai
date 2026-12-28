import { fail } from '@sveltejs/kit';
import { z } from 'zod';
import type { Actions, PageServerLoad } from './$types';
import { isSuper, requiresGrant } from '$lib/server/access';
import { parseForm, parseQueryKeys } from '$lib/server/query';
import { getAgreement, getBrowseOptions, getDaily } from '$lib/server/v3-lab/browse';
import { loadLabHeads } from '$lib/server/v3-lab/head';
import { labDb, resetBreaker, trippedRuns } from '$lib/server/v3-lab/runs';
import {
  labEnabled,
  labHeadViews,
  labLinksEnabled,
  runLab,
  type LabRefusal,
} from '$lib/server/v3-lab/service';
import {
  V3_LAB_LIMITS,
  V3_LAB_RUN,
  browseSchema,
  parseSources,
  type LabRunView,
} from '$lib/v3-lab';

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
  let heads: ReturnType<typeof loadLabHeads> = [];
  let headError = false;
  try {
    heads = loadLabHeads();
  } catch (e) {
    console.error('[v3-lab] heads are malformed', e);
    headError = true;
  }
  const browse = parseQueryKeys(url, panelFilters);
  const canBrowse = !!locals.grants[V3_LAB_RUN];
  const [headViews, tripped, options] = await Promise.all([
    labHeadViews(heads),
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
    heads: headViews,
    headError,
    stopped: tripped === null ? null : tripped.length > 0,
    // Which images tripped it is an admin's business only.
    tripped: admin ? tripped : null,
    canReset: admin,
    enabled: labEnabled(),
    linksEnabled: labLinksEnabled(),
    canBrowse,
    limits: V3_LAB_LIMITS,
    options,
    // Streamed: each panel renders its own pending and failure state.
    daily: scope ? logged(getDaily(scope), 'daily') : null,
    agreement: scope ? logged(getAgreement(scope), 'agreement') : null,
  };
};

const runSchema = z.object({ ids: z.string().max(25_000) });

const runIdsSchema = z.object({
  runIds: z
    .string()
    .transform((v) => v.split(',').filter((id) => /^[1-9][0-9]{0,18}$/.test(id)))
    .refine((ids) => ids.length > 0, 'No runs named.'),
});

const REFUSAL: Record<LabRefusal, string> = {
  disabled: 'The Lab is turned off.',
  'links-disabled':
    'Links to images outside Civitai are turned off. Paste Civitai image links or ids.',
  'orchestrator-not-configured': 'The orchestrator is not configured for this app.',
  'head-not-configured': 'No live V3 head the Lab may show is configured for this app.',
  breaker: 'The Lab is stopped after a submit with an unknown outcome. An admin must reset it.',
  'moderator-hourly': `You can score at most ${V3_LAB_LIMITS.perModeratorPerHour} images an hour. Nothing was submitted.`,
  'global-daily': `The Lab's daily limit of ${V3_LAB_LIMITS.globalPerDay} images is reached. Nothing was submitted.`,
};

export const actions: Actions = {
  run: requiresGrant(V3_LAB_RUN, async ({ request, locals }) => {
    const input = parseForm(runSchema, await request.formData());
    if (typeof input === 'string') return fail(400, { error: input });
    const sources = parseSources(input.ids, V3_LAB_LIMITS.perRun);
    if (typeof sources === 'string') return fail(400, { error: sources });

    const result = await runLab(locals.user, sources).catch((e) => {
      console.error('[v3-lab] run failed', e);
      return null;
    });
    if (!result)
      return fail(500, {
        error: 'The Lab hit an error. Every image it sent is counted in its limits.',
      });
    if (!result.ok) return fail(409, { error: REFUSAL[result.reason] });
    const { ok: _ok, ...view } = result;
    return view satisfies LabRunView;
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
