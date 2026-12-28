import { error, json } from '@sveltejs/kit';
import { Air } from '@civitai/orchestration-client';
import type { RequestHandler } from './$types';
import { requireToken } from '$lib/server/token';
import { orchestratorClient } from '$lib/server/orchestrator';
import { customModelProblem } from '$lib/train-core';

// Select's check of a pasted custom base, so a missing or untrainable one is refused before the
// user builds a dataset for it. The submit runs the same check again.
export const GET: RequestHandler = async ({ locals, url }) => {
  const air = url.searchParams.get('air')?.trim() ?? '';
  if (!Air.isAir(air)) error(400, 'Invalid model AIR.');
  const token = await requireToken(locals, 'The model check is unavailable right now.');
  try {
    return json({ problem: await customModelProblem(orchestratorClient(token), air) });
  } catch {
    error(502, 'The model check is unavailable right now.');
  }
};
