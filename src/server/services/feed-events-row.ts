import { formatClickhouseDateTime64 } from '~/server/clickhouse/datetime';
import type { TrackFeedInput } from '~/server/schema/track.schema';
import { pageRouteLabel } from '~/server/utils/page-routes';
import {
  FEED_EVENT_FILTER_KEYS,
  FEED_EVENT_FILTER_VALUE_MAX,
  FEED_EVENT_FILTER_VALUE_PATTERN,
  FEED_EVENT_SORT_PATTERN,
} from '~/shared/constants/feed-events.constants';

// The feed events row, apart from the recorder that samples and buffers it
// (feed-events.service.ts). Kept free of the ClickHouse client and Flipt so the beacon-go golden
// generator (apps/beacon-go/testdata/golden/gen.ts) builds its expected rows with this very code.

export type FeedEventViewer = {
  userId: number;
  memberType: string;
  /** The personal-hot-lead flag; null when signed out (no cohort). */
  personalHotLead?: boolean | null;
};

export type FeedEventRow = {
  time: string;
  event: TrackFeedInput['event'];
  userId: number;
  memberType: string;
  sessionKey: string;
  feed: TrackFeedInput['feed'];
  page: string;
  sort: string;
  pageIndex: number;
  filters: Record<string, string>;
  entityType: string;
  entityId: number;
  position: number;
  seenIds: number[];
  personalHotLead: boolean | null;
};

/** Keeps only the keys this feed may carry, with values shaped like a filter control's. */
export function allowedFilters(
  feed: TrackFeedInput['feed'],
  filters: Record<string, string>
): Record<string, string> {
  const allowed = FEED_EVENT_FILTER_KEYS[feed];
  const kept: Record<string, string> = {};
  for (const key of allowed) {
    const value = filters[key];
    if (
      typeof value === 'string' &&
      value.length <= FEED_EVENT_FILTER_VALUE_MAX &&
      FEED_EVENT_FILTER_VALUE_PATTERN.test(value)
    )
      kept[key] = value;
  }
  return kept;
}

export function buildFeedEventRow(
  input: TrackFeedInput,
  viewer: FeedEventViewer,
  at: number
): FeedEventRow {
  return {
    time: formatClickhouseDateTime64(at),
    event: input.event,
    userId: viewer.userId,
    memberType: viewer.memberType,
    sessionKey: input.sessionKey,
    feed: input.feed,
    page: pageRouteLabel(input.page),
    sort: input.sort === '' || FEED_EVENT_SORT_PATTERN.test(input.sort) ? input.sort : 'other',
    pageIndex: input.pageIndex,
    filters: allowedFilters(input.feed, input.filters),
    entityType: input.event === 'click' ? input.entityType ?? '' : '',
    entityId: input.event === 'click' ? input.entityId ?? 0 : 0,
    position: input.event === 'click' ? input.position ?? 0 : 0,
    seenIds: input.event === 'seen' ? input.seenIds ?? [] : [],
    personalHotLead: viewer.personalHotLead ?? null,
  };
}
