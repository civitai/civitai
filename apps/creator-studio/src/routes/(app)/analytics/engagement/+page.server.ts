import type { PageServerLoad } from './$types';
import { safeError } from '@civitai/axiom';
import { readTableSort } from '$lib/server/table-sort';
import { getHotRanks, getModelEngagement, hotRankAsOf } from '$lib/server/engagement';
import { getNotifiedCounts, type NotifiedCounts } from '$lib/server/notified';
import { getLogger } from '$lib/server/logger';
import { withTimeoutFallback } from '$lib/server/timeout';

// The extra columns must never hold up or take down the engagement list: ClickHouse can stall for minutes,
// and the notified count scans every follower.
const EXTRA_COLUMN_TIMEOUT_MS = 3000;
const TIMED_OUT = Symbol('timed out');

export const load: PageServerLoad = async ({ locals, cookies }) => {
  const userId = locals.user.id;
  const [engagement, hotRanks, notifiedRead] = await Promise.all([
    getModelEngagement({ userId }).catch(() => null),
    withTimeoutFallback(
      getHotRanks({ userId }).catch((error) => {
        getLogger().logToAxiom({
          name: 'engagement-hot-rank-unavailable',
          error: safeError(error),
        });
        return null;
      }),
      EXTRA_COLUMN_TIMEOUT_MS,
      null
    ),
    withTimeoutFallback<NotifiedCounts | null | typeof TIMED_OUT>(
      getNotifiedCounts({ userId }).catch((error) => {
        getLogger().logToAxiom({
          name: 'engagement-notified-unavailable',
          error: safeError(error),
        });
        return null;
      }),
      EXTRA_COLUMN_TIMEOUT_MS,
      TIMED_OUT
    ),
  ]);
  if (notifiedRead === TIMED_OUT) getLogger().logToAxiom({ name: 'engagement-notified-timeout' });
  const notified = notifiedRead === TIMED_OUT ? null : notifiedRead;
  return {
    engagement,
    // null = the read failed or timed out; { day: null } = no snapshot day is complete yet.
    hotRanks,
    // null = the read failed or timed out.
    notified,
    hotRankAsOf: hotRankAsOf(hotRanks?.day ?? null),
    tableSort: readTableSort(cookies, 'engagement'),
  };
};
