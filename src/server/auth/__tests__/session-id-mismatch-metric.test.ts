import { expect, it, vi } from 'vitest';
import client from 'prom-client';
import { observeSessionIdMismatch } from '../session-metrics';

// The unit setup stubs this module; the counter has to be a real one here.
vi.mock('~/server/prom/client', () => import('@civitai/telemetry/client'));

const series = async () => {
  const metric = await client.register
    .getSingleMetric('civitai_app_session_id_mismatch_total')
    ?.get();
  return Object.fromEntries(
    (metric?.values ?? []).map((v) => [`${v.labels.source}/${v.labels.moderator}`, v.value])
  );
};

it('session_id_mismatch_total starts at 0 for each series and counts by record kind', async () => {
  expect(await series()).toEqual({ 'cache/true': 0, 'cache/false': 0 });
  observeSessionIdMismatch({ source: 'cache', moderator: true });
  expect(await series()).toEqual({ 'cache/true': 1, 'cache/false': 0 });
});
