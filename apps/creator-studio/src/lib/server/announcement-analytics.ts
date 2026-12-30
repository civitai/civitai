import { dbRead } from '$lib/server/db';
import { getClickhouse } from '$lib/server/clickhouse';
import { createCache } from '$lib/server/cache';
import { IMPRESSION_ENTITY } from '$lib/server/view-entities';
import { entityImpressionTotalsSql } from '$lib/server/analytics-sql';
import type { AnnouncementRow } from '$lib/server/announcements';
import { CLICK_LINK_MAX, LINK_TEXT_MAX } from '$lib/announcements';

// Pruning floor for the `actions` reads below, and deliberately EARLIER than the date creators are
// shown. `actions` is ORDER BY (time, type), so a type filter alone reads all 92.8M rows and only a
// `time` bound touches the primary key. It must be <= the first possible row and is otherwise free
// to be conservative: no row of these types can predate the deploy. Server-only — it has no meaning
// in a browser, and keeping it out of `$lib/impressions.ts` keeps two similar-looking dates from
// sitting next to each other where one of them would read as the start of counting.
const ACTIONS_FLOOR = '2026-08-28';

// Links read per announcement, busiest first. An announcement shows at most three at a time; the rest
// are ones since edited or removed, which only count towards the total.
const LINKS_PER_ANNOUNCEMENT = 50;

export type AnnouncementMetrics = {
  /** Per announcement id. A missing id means no rows, which is a real zero — both reads are all-time. */
  impressions: Record<number, number>;
  clicks: Record<number, number>;
  /**
   * Clicks on each of an announcement's current links, in their order. Two identical buttons each carry
   * their shared count, so do not sum these; use `otherClicks` for the remainder.
   */
  linkClicks: Record<number, number[]>;
  /** The rest of `clicks`: links since edited or removed, clicks that named no link, and links not read. */
  otherClicks: Record<number, number>;
  /** How many people mute this creator's announcements right now. Postgres, so retroactive and exact. */
  mutedNow: number;
  /** Followers, i.e. who a non-profile-only announcement can reach before mutes are subtracted. */
  followers: number;
};

// Ten minutes: these are read on every load of a page the creator also composes on, so a save
// or a delete re-runs the load. `mutedNow` stays outside the cache — it is the one figure a
// creator can change by asking someone, and it is a single indexed count.
const announcementClickhouse = createCache({
  // Bump the version when `readClickhouse`'s return shape changes, or cached values of the old shape are
  // read after a deploy.
  name: 'announcement-metrics-v2',
  ttlSeconds: 600,
  fetch: ({ userId, ids }: { userId: number; ids: string }) => readClickhouse(userId, ids),
});

/**
 * Reach, click-through and mutes for a creator's own announcements.
 *
 * Reads what the platform already writes: `daily_impressions` for reach, `actions` for the
 * link click and the mute events. Nothing announcement-specific is stored.
 *
 * The two halves are not equally trustworthy and the difference matters if this is ever used
 * for more than showing a creator their own numbers: impressions arrive from the browser on
 * an unauthenticated beacon, while mute events are written server-side from the mutation that
 * performs the mute.
 */
export async function getAnnouncementMetrics(
  userId: number,
  announcements: Pick<AnnouncementRow, 'id' | 'links'>[]
): Promise<AnnouncementMetrics> {
  const [mutedNow, followers, { impressions, clickRows }] = await Promise.all([
    countMutes(userId),
    countFollowers(userId),
    announcementClickhouse.get({ userId, ids: announcements.map((a) => a.id).join(',') }),
  ]);

  return { impressions, ...tallyClicks(clickRows, announcements), mutedNow, followers };
}

async function countMutes(userId: number): Promise<number> {
  const row = await dbRead
    .selectFrom('UserAnnouncementMute')
    .where('creatorId', '=', userId)
    .select(({ fn }) => fn.countAll<string>().as('count'))
    .executeTakeFirst();

  return Number(row?.count ?? 0);
}

/**
 * `UserMetric` rather than counting `UserEngagement`: that table is keyed `(userId, targetUserId)`
 * and indexed `(type, userId)`, so counting a creator's FOLLOWERS — the target side — matches no
 * index. The rollup is a primary-key lookup.
 */
async function countFollowers(userId: number): Promise<number> {
  const row = await dbRead
    .selectFrom('UserMetric')
    .where('userId', '=', userId)
    .where('timeframe', '=', 'AllTime')
    .select('followerCount')
    .executeTakeFirst();

  return Number(row?.followerCount ?? 0);
}

export type ClickRow = {
  id: number | string;
  /** Both empty for a click recorded before the event named its link. */
  link: string;
  linkText: string;
  clicks: number | string;
  /** Clicks on the announcement as a whole, including links past `LINKS_PER_ANNOUNCEMENT`. */
  total: number | string;
};

export function tallyClicks(
  rows: ClickRow[],
  announcements: Pick<AnnouncementRow, 'id' | 'links'>[]
): Pick<AnnouncementMetrics, 'clicks' | 'linkClicks' | 'otherClicks'> {
  const key = (id: number | string, link: string, linkText: string) =>
    JSON.stringify([Number(id), link, linkText]);

  const clicks: AnnouncementMetrics['clicks'] = {};
  const byLink = new Map<string, number>();
  for (const row of rows) {
    const id = Number(row.id);
    clicks[id] = Number(row.total);
    byLink.set(key(id, row.link, row.linkText), Number(row.clicks));
  }

  const buttons = announcements.map(({ id, links }) => ({
    id,
    keys: links.map(({ link, linkText }) =>
      key(id, link.slice(0, CLICK_LINK_MAX), linkText.slice(0, LINK_TEXT_MAX))
    ),
  }));
  const linkClicks = Object.fromEntries(
    buttons.map(({ id, keys }) => [id, keys.map((k) => byLink.get(k) ?? 0)])
  );
  // Distinct keys: two identical buttons share one count.
  const otherClicks = Object.fromEntries(
    buttons.map(({ id, keys }) => [
      id,
      [...new Set(keys)].reduce((left, k) => left - (byLink.get(k) ?? 0), clicks[id] ?? 0),
    ])
  );
  return { clicks, linkClicks, otherClicks };
}

async function readClickhouse(
  userId: number,
  idList: string
): Promise<Pick<AnnouncementMetrics, 'impressions'> & { clickRows: ClickRow[] }> {
  const ch = getClickhouse();

  const [impressionRows, clickRows] = await Promise.all([
    idList
      ? ch.$query<{ id: number | string; impressions: number | string }>(
          entityImpressionTotalsSql(IMPRESSION_ENTITY.announcement, idList)
        )
      : [],
    idList
      ? ch.$query<ClickRow>(
          // 🔴 `time >= …` is the only predicate that prunes. `actions` is ORDER BY (time, type),
          // so a `type` filter alone reads every one of its 92.8M rows (measured: 11,157 of 11,157
          // marks, ~900ms) and gets worse by ~215M rows a year. The floor is the day the feature
          // shipped, and no row of these types can predate it.
          `SELECT JSONExtractUInt(details, 'announcementId') AS id,
                  JSONExtractString(details, 'link') AS link,
                  JSONExtractString(details, 'linkText') AS linkText,
                  count() AS clicks,
                  sum(count()) OVER (PARTITION BY id) AS total
           FROM actions
           WHERE time >= toDate('${ACTIONS_FLOOR}')
             AND type = 'Announcement_Click'
             AND JSONExtractUInt(details, 'creatorId') = ${userId}
             AND id IN (${idList})
           GROUP BY id, link, linkText
           ORDER BY id, clicks DESC
           LIMIT ${LINKS_PER_ANNOUNCEMENT} BY id`
        )
      : [],
  ]);

  return {
    impressions: Object.fromEntries(
      impressionRows.map((r) => [Number(r.id), Number(r.impressions)])
    ),
    clickRows,
  };
}
