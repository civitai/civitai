import { Prisma } from '@prisma/client';
import { dbRead } from '~/server/db/client';
import { STATUS_ACCRUED, STATUS_SETTLED } from './author-fee-accrual.service';

export type AuthorFeeBucket = {
  count: number;
  feeBuzz: number;
  /** Whole Buzz per buzz type; the author is paid in the type the viewer paid with. */
  byBuzzType: Record<string, number>;
};

export type AuthorFeeAppEarnings = {
  appBlockId: string;
  accrued: AuthorFeeBucket;
  settled: AuthorFeeBucket;
};

/**
 * ONE ROW PER UTC DAY, summed — the per-app revenue page's history. It replaced a list of the
 * last 20 individual fee rows, where one busy day filled the whole table with repeats of the
 * same app and date.
 *
 * Keyed on `accrued_at` (when the viewer was charged), so a day's row splits into what is
 * still pending and what the daily batch has paid.
 */
export type AuthorFeeDayRow = {
  /** `YYYY-MM-DD`, UTC — the same day boundary the daily settlement batch uses. */
  day: string;
  /** Fees charged that day, pending and paid together. */
  count: number;
  feeBuzz: number;
  /** Of `feeBuzz`, what is still pending payout. */
  pendingBuzz: number;
  /** Of `feeBuzz`, what the daily batch has paid. */
  paidBuzz: number;
  /** Whole Buzz per buzz type, both statuses. */
  byBuzzType: Record<string, number>;
};

export type AuthorFeeEarnings = {
  /** Charged to viewers, not yet paid to the author. */
  accrued: AuthorFeeBucket;
  /** Paid to the author's Buzz account by the daily settlement. */
  settled: AuthorFeeBucket;
  /** Highest total first. */
  byApp: AuthorFeeAppEarnings[];
  /**
   * Newest day first, at most {@link AUTHOR_FEE_DAILY_LIMIT} days that had a fee, within the
   * same window as `settled`.
   */
  daily: AuthorFeeDayRow[];
  /**
   * ⚠️ ALWAYS EMPTY — kept only so a browser bundle from before `daily` existed, answered by
   * this API during a rollout, reads an empty list instead of crashing on `.length` of
   * `undefined`. Nothing reads it any more; delete it in any release after this one ships.
   */
  recent: never[];
  /**
   * Set when no range was asked for: `settled`, the per-app paid figures and `daily` then cover
   * only the last this-many days. `accrued` is never windowed when no range is given. `null` for an explicit range.
   */
  paidWindowDays: number | null;
};

/** How many days of history `daily` carries — "short", on purpose: totals live above it. */
export const AUTHOR_FEE_DAILY_LIMIT = 14;

/**
 * The default window for paid fees when the caller gives no range, so a revenue load does not group
 * an owner's or app's whole fee history.
 */
export const AUTHOR_FEE_DEFAULT_WINDOW_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

const emptyBucket = (): AuthorFeeBucket => ({ count: 0, feeBuzz: 0, byBuzzType: {} });

export function emptyAuthorFeeEarnings(): AuthorFeeEarnings {
  return {
    accrued: emptyBucket(),
    settled: emptyBucket(),
    byApp: [],
    daily: [],
    recent: [],
    paidWindowDays: null,
  };
}

function addTo(bucket: AuthorFeeBucket, buzzType: string, count: number, feeBuzz: number) {
  bucket.count += count;
  bucket.feeBuzz += feeBuzz;
  bucket.byBuzzType[buzzType] = (bucket.byBuzzType[buzzType] ?? 0) + feeBuzz;
}

type DayGroupRow = {
  day: string;
  status: string;
  buzzType: string;
  count: number | bigint;
  feeBuzz: number | bigint | null;
};

/**
 * Fold `(day, status, buzz_type)` groups into one row per day, newest first, capped.
 *
 * Exported for the unit test of the fold itself; the SQL that feeds it is covered against
 * real Postgres in `author-fee-earnings.pglite.test.ts`.
 */
export function foldDailyRows(rows: DayGroupRow[], limit = AUTHOR_FEE_DAILY_LIMIT) {
  const days = new Map<string, AuthorFeeDayRow>();
  for (const r of rows) {
    // The status CHECK allows only these two; an unknown value is not money owed or paid.
    if (r.status !== STATUS_ACCRUED && r.status !== STATUS_SETTLED) continue;
    let d = days.get(r.day);
    if (!d) {
      d = { day: r.day, count: 0, feeBuzz: 0, pendingBuzz: 0, paidBuzz: 0, byBuzzType: {} };
      days.set(r.day, d);
    }
    const fee = Number(r.feeBuzz ?? 0);
    d.count += Number(r.count);
    d.feeBuzz += fee;
    if (r.status === STATUS_SETTLED) d.paidBuzz += fee;
    else d.pendingBuzz += fee;
    d.byBuzzType[r.buzzType] = (d.byBuzzType[r.buzzType] ?? 0) + fee;
  }
  return [...days.values()].sort((a, b) => b.day.localeCompare(a.day)).slice(0, limit);
}

/**
 * The caller's author-fee earnings from `block_author_fee_accrual`.
 *
 * Scoped by the snapshotted `app_owner_user_id`, so an ex-owner still sees what they earned before a
 * transfer, and a caller naming an app they do not own gets zeros.
 *
 * With no `from`/`to`, settled fees and the daily history cover the last
 * {@link AUTHOR_FEE_DEFAULT_WINDOW_DAYS} days (an `accrued_at` range on
 * `block_author_fee_accrual_owner_idx`), but PENDING fees are read without a window. A fee normally
 * settles in the daily batch after its UTC day ends, yet `settleBlockAuthorFees` can leave rows
 * `accrued` indefinitely: while the author-fee flag is off, for a day skipped as oversized, or for
 * an owner whose mint the Buzz service keeps rejecting. A window on pending would hide money still
 * owed. The pending read filters `status = 'accrued'`, which `block_author_fee_accrual_settlement_idx`
 * leads with; that set is normally about a day of rows.
 */
export async function getAuthorFeeEarningsForOwner({
  ownerUserId,
  appBlockId,
  from,
  to,
  now = new Date(),
}: {
  ownerUserId: number;
  appBlockId?: string;
  from?: Date;
  to?: Date;
  /** Injectable clock for the default window. */
  now?: Date;
}): Promise<AuthorFeeEarnings> {
  const scope = { appOwnerUserId: ownerUserId, ...(appBlockId ? { appBlockId } : {}) };
  const explicit = !!(from || to);
  const asked = explicit
    ? { accruedAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } }
    : {};
  // The window `settled` and `daily` share: the asked range, or the default lookback.
  const windowFrom = explicit
    ? from
    : new Date(now.getTime() - AUTHOR_FEE_DEFAULT_WINDOW_DAYS * DAY_MS);
  const windowTo = explicit ? to : undefined;
  const windowed = explicit ? asked : { accruedAt: { gte: windowFrom } };
  const group = (where: Prisma.BlockAuthorFeeAccrualWhereInput) =>
    dbRead.blockAuthorFeeAccrual.groupBy({
      by: ['appBlockId', 'status', 'buzzType'],
      where,
      _sum: { feeBuzz: true },
      _count: true,
    });

  // The daily history reads the same window as `settled` (`windowFrom`/`windowTo`), grouped by
  // the UTC day in the database so a busy app returns at most days x statuses x buzz types
  // rows rather than one per fee. `accrued_at` is a timestamptz, so `AT TIME ZONE 'UTC'` is
  // what pins the day boundary to UTC regardless of the session time zone.
  const dailySql = Prisma.sql`
    SELECT to_char(date_trunc('day', "accrued_at" AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS "day",
           "status",
           "buzz_type" AS "buzzType",
           count(*)::int AS "count",
           sum("fee_buzz")::bigint AS "feeBuzz"
    FROM "block_author_fee_accrual"
    WHERE "app_owner_user_id" = ${ownerUserId}
      ${appBlockId ? Prisma.sql`AND "app_block_id" = ${appBlockId}` : Prisma.empty}
      ${windowFrom ? Prisma.sql`AND "accrued_at" >= ${windowFrom}` : Prisma.empty}
      ${windowTo ? Prisma.sql`AND "accrued_at" <= ${windowTo}` : Prisma.empty}
    GROUP BY 1, 2, 3
  `;

  const [pendingGroups, settledGroups, dayGroups] = await Promise.all([
    group({ ...scope, ...asked, status: STATUS_ACCRUED }),
    group({ ...scope, ...windowed, status: STATUS_SETTLED }),
    dbRead.$queryRaw<DayGroupRow[]>(dailySql),
  ]);

  const result = emptyAuthorFeeEarnings();
  const apps = new Map<string, AuthorFeeAppEarnings>();
  for (const row of [...pendingGroups, ...settledGroups]) {
    const bucketKey =
      row.status === STATUS_SETTLED ? 'settled' : row.status === STATUS_ACCRUED ? 'accrued' : null;
    // The status CHECK allows only these two; an unknown value is not money owed or paid.
    if (!bucketKey) continue;
    const feeBuzz = row._sum.feeBuzz ?? 0;
    let app = apps.get(row.appBlockId);
    if (!app) {
      app = { appBlockId: row.appBlockId, accrued: emptyBucket(), settled: emptyBucket() };
      apps.set(row.appBlockId, app);
    }
    addTo(result[bucketKey], row.buzzType, row._count, feeBuzz);
    addTo(app[bucketKey], row.buzzType, row._count, feeBuzz);
  }

  result.byApp = [...apps.values()].sort(
    (a, b) =>
      b.accrued.feeBuzz + b.settled.feeBuzz - (a.accrued.feeBuzz + a.settled.feeBuzz) ||
      a.appBlockId.localeCompare(b.appBlockId)
  );
  result.daily = foldDailyRows(dayGroups);
  result.paidWindowDays = explicit ? null : AUTHOR_FEE_DEFAULT_WINDOW_DAYS;
  return result;
}
