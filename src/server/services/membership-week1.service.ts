import { sql, type Kysely } from 'kysely';
import { withThrottleRetry } from '@civitai/email';
import type { FliptVariantDetail } from '@civitai/flipt';
import type { SendSystemNoticesInput, SendSystemNoticesResult } from '@civitai/notifications';
import { utc } from '@civitai/db/kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { USER_ACTIVITY_SOURCES } from '~/server/clickhouse/activity-sources';
import { clickhouse } from '~/server/clickhouse/client';
import { clickhouseTransactionTypeExclusionPredicate } from '~/server/clickhouse/transaction-type';
import { kyselyRead, kyselyWrite } from '~/server/db/kyselyDb';
import {
  MEMBERSHIP_TIP_EMAIL_TYPE,
  membershipWeek1Email,
  type MembershipWeek1EmailData,
} from '~/server/email/templates/membershipWeek1.email';
import { getFliptVariantDetailSync, readFliptBoolean } from '~/server/flipt/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { notifications } from '~/server/notifications/client';
import { getInfiniteImagesSchema } from '~/server/schema/image.schema';
import { resolveExperimentAssignment } from '~/server/services/experiments.service';
import { getAllImages } from '~/server/services/image.service';
import { getEmailUnsubscribeUrl } from '~/server/services/notification-email.service';
import { publicBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { TransactionType } from '~/shared/constants/buzz.constants';
import { experiments } from '~/shared/constants/experiments.constants';
import { getMembershipPaymentMethod } from '~/shared/utils/membership-history';
import type { SessionUser } from '~/types/session';

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_S = DAY_MS / 1000;
/** Re-read on each activity pass, for ClickHouse rows that landed late. Bits are OR'd, so it is safe. */
const ACTIVITY_OVERLAP_MS = 60 * 60 * 1000;
const TRACKED_DAYS = 7;
const IDLE_DAYS = 3;
/** Active on this many days: the member has formed the habit, so the later notices stop. */
export const STOP_AT_ACTIVE_DAYS = 4;

// Placeholder until the flag-on PR sets it 8 weeks after the flag goes on.
export const MEMBERSHIP_WEEK1_ENROL_UNTIL = new Date('2099-01-01T00:00:00Z');
export const MEMBERSHIP_WEEK1_CAMPAIGN = 'membership-week1';

type Segment = 'new' | 'idle';
type NoticeColumn = 'day1NoticeAt' | 'day3NoticeAt' | 'day5NoticeAt';

export type MembershipGrant = { userId: number; grantAt: Date; first: boolean };

const daysSince = (from: Date, now: Date) => Math.floor((now.getTime() - from.getTime()) / DAY_MS);
const seconds = (date: Date) => Math.floor(date.getTime() / 1000);
const countDays = (bits: number) => bits.toString(2).split('1').length - 1;

/**
 * Card-paid monthly memberships whose current period started 1 to 4 days ago, not yet enrolled.
 * `first` is what Postgres can tell: no other membership row for the user, and this one started with
 * this period. History only goes back to migration 20261122120000, so the caller also checks Buzz.
 */
export async function getRecentCardGrants(db: Kysely<DB>, now: Date): Promise<MembershipGrant[]> {
  const rows = await db
    .selectFrom('CustomerSubscription as cs')
    .innerJoin('Product as p', 'p.id', 'cs.productId')
    .innerJoin('Price as pr', 'pr.id', 'cs.priceId')
    .innerJoin('CustomerSubscriptionHistory as h', (join) =>
      join
        .onRef('h.userId', '=', 'cs.userId')
        .onRef('h.buzzType', '=', 'cs.buzzType')
        .on('h.closedAt', 'is', null)
    )
    .where('cs.status', '=', 'active')
    .where('pr.interval', '=', 'month')
    .where('cs.currentPeriodStart', '>', utc(new Date(now.getTime() - (IDLE_DAYS + 1) * DAY_MS)))
    .where('cs.currentPeriodStart', '<=', utc(new Date(now.getTime() - DAY_MS)))
    .select((eb) => [
      'cs.userId',
      'cs.currentPeriodStart as grantAt',
      'cs.buzzType as slot',
      'cs.metadata',
      'p.provider',
      'p.metadata as productMetadata',
      'h.startedAt',
      eb
        .exists(
          eb
            .selectFrom('CustomerSubscriptionHistory as other')
            .select('other.id')
            .whereRef('other.userId', '=', 'cs.userId')
            .whereRef('other.id', '!=', 'h.id')
        )
        .as('hadAnother'),
    ])
    .orderBy('cs.currentPeriodStart')
    .execute();

  const byUser = new Map<number, MembershipGrant>();
  for (const row of rows) {
    if (getMembershipPaymentMethod(row) !== 'card') continue;
    if ((row.metadata as Record<string, unknown> | null)?.modExtension) continue;
    if (byUser.has(row.userId)) continue;
    const startedWithPeriod = Math.abs(row.startedAt.getTime() - row.grantAt.getTime()) < DAY_MS;
    byUser.set(row.userId, {
      userId: row.userId,
      grantAt: row.grantAt,
      first: startedWithPeriod && !row.hadAnother,
    });
  }
  if (!byUser.size) return [];
  const enrolled = await db
    .selectFrom('MembershipWeek1Enrollment')
    .select('userId')
    .where('userId', 'in', [...byUser.keys()])
    .execute();
  for (const { userId } of enrolled) byUser.delete(userId);
  return [...byUser.values()];
}

type QueryClickhouse = <T extends object>(query: string) => Promise<T[]>;

const idList = (ids: number[]) => ids.map((id) => Math.trunc(id)).join(',');

/** ClickHouse expression: the unix second of the row's user's own grant. */
const grantSecondsSql = (column: string, grants: { userId: number; grantAt: Date }[]) =>
  `transform(toInt64(${column}), [${idList(grants.map((g) => g.userId))}], [${grants
    .map((g) => seconds(g.grantAt))
    .join(',')}], 0)`;

/** Of these grants' users, those with a Buzz bonus from an earlier membership. */
async function getEarlierMembers(query: QueryClickhouse, grants: MembershipGrant[]) {
  if (!grants.length) return new Set<number>();
  // The day of margin keeps this grant's own bonus, if written early, from counting.
  const rows = await query<{ userId: number }>(`
    SELECT DISTINCT toAccountId AS userId
    FROM buzzTransactions
    WHERE toAccountId IN (${idList(grants.map((g) => g.userId))})
      AND startsWith(description, 'Membership bonus')
      AND toInt64(toUnixTimestamp(date)) < ${grantSecondsSql('toAccountId', grants)} - ${DAY_S}
    SETTINGS max_execution_time = 60`);
  return new Set(rows.map((r) => Number(r.userId)));
}

/** Of these grants' users, those who spent Buzz in the 30 days before the grant. */
async function getPriorSpenders(query: QueryClickhouse, grants: MembershipGrant[]) {
  if (!grants.length) return new Set<number>();
  const grantAt = grantSecondsSql('fromAccountId', grants);
  const earliest = Math.min(...grants.map((g) => seconds(g.grantAt))) - 30 * DAY_S;
  const rows = await query<{ userId: number }>(`
    SELECT DISTINCT fromAccountId AS userId
    FROM buzzTransactions
    WHERE fromAccountId IN (${idList(grants.map((g) => g.userId))})
      AND date >= toDateTime(${earliest})
      AND toInt64(toUnixTimestamp(date)) >= ${grantAt} - ${30 * DAY_S}
      AND toInt64(toUnixTimestamp(date)) < ${grantAt}
      AND ${clickhouseTransactionTypeExclusionPredicate([
        TransactionType.Bank,
        TransactionType.Withdrawal,
        TransactionType.Extract,
      ])}
    SETTINGS max_execution_time = 60`);
  return new Set(rows.map((r) => Number(r.userId)));
}

/** Bitmask per user of the days (0-6 after their grant) they were active, over [from, to). */
async function getActiveDays(
  query: QueryClickhouse,
  grants: { userId: number; grantAt: Date }[],
  { from, to }: { from: Date; to: Date }
) {
  const bits = new Map<number, number>();
  if (!grants.length) return bits;
  // Serially: four concurrent scans of the busiest tables buy a daily job nothing.
  for (const source of USER_ACTIVITY_SOURCES) {
    const rows = await query<{ userId: number; day: number | string }>(`
      SELECT DISTINCT userId,
        intDiv(toInt64(toUnixTimestamp(time)) - ${grantSecondsSql(
          'userId',
          grants
        )}, ${DAY_S}) AS day
      FROM default.${source}
      WHERE userId IN (${idList(grants.map((g) => g.userId))})
        AND time >= toDateTime(${seconds(from)}) AND time < toDateTime(${seconds(to)})
        AND toInt64(toUnixTimestamp(time)) >= ${grantSecondsSql('userId', grants)}
      SETTINGS max_execution_time = 30`);
    for (const row of rows) {
      const day = Number(row.day);
      if (day < 0 || day >= TRACKED_DAYS) continue;
      const userId = Number(row.userId);
      bits.set(userId, (bits.get(userId) ?? 0) | (1 << day));
    }
  }
  return bits;
}

/** The recipient, read on the primary: an opt-out, ban or address change since the grant must hold. */
async function getEmailRecipient(db: Kysely<DB>, userId: number) {
  return (
    db
      .selectFrom('User as u')
      .select('u.email')
      .where('u.id', '=', userId)
      .where('u.email', 'is not', null)
      .where('u.emailVerified', 'is not', null)
      .where('u.deletedAt', 'is', null)
      .where('u.bannedAt', 'is', null)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('UserEmailNotificationOptOut as o')
              .select('o.userId')
              .whereRef('o.userId', '=', 'u.id')
              .where('o.type', '=', MEMBERSHIP_TIP_EMAIL_TYPE)
          )
        )
      )
      // Tips turned off covers the email too: the settings row then shows its email switch as off.
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('UserNotificationSettings as s')
              .select('s.userId')
              .whereRef('s.userId', '=', 'u.id')
              .where('s.type', '=', MEMBERSHIP_TIP_EMAIL_TYPE)
          )
        )
      )
      .executeTakeFirst()
  );
}

/** Up to three images the member hearted, at the public level only: email has no blur. */
async function getHeartedThumbnails(userId: number) {
  const input = getInfiniteImagesSchema.parse({
    reactions: ['Heart'],
    types: ['image'],
    browsingLevel: publicBrowsingLevelsFlag,
    period: 'AllTime',
    sort: 'Newest',
    limit: 3,
    include: [],
  });
  const { items } = await getAllImages({ ...input, user: { id: userId } as SessionUser });
  return items.map(({ id, url }) => ({ id, url }));
}

export type MembershipWeek1Deps = {
  read: Kysely<DB>;
  write: Kysely<DB>;
  queryClickhouse: QueryClickhouse;
  /** The experiment flag for one user; `null` when it can't be read. */
  getFlag: (userId: number) => FliptVariantDetail | null;
  /** Whether members can see the settings row that turns the tips off; `null` when it can't be read. */
  isOptOutShown: () => Promise<boolean | null>;
  sendSystemNotices: (input: SendSystemNoticesInput) => Promise<SendSystemNoticesResult>;
  getThumbnails: (userId: number) => Promise<{ id: number; url: string }[]>;
  sendEmail: (data: MembershipWeek1EmailData, userId: number) => Promise<void>;
  now: Date;
  enrolUntil: Date;
  checkIfCanceled: () => void;
};

const { fliptKey } = experiments.membershipWeek1Nudge;

const defaultDeps = (): MembershipWeek1Deps => ({
  read: kyselyRead,
  write: kyselyWrite,
  queryClickhouse: async (query) => {
    if (!clickhouse) throw new Error('ClickHouse is not configured');
    return clickhouse.$query(query);
  },
  getFlag: (userId) =>
    getFliptVariantDetailSync(fliptKey, String(userId), { userId: String(userId) }),
  isOptOutShown: () => readFliptBoolean('membership-tips'),
  sendSystemNotices: notifications.sendSystemNotices,
  getThumbnails: getHeartedThumbnails,
  sendEmail: (data, userId) =>
    withThrottleRetry(() =>
      membershipWeek1Email.send(data, {
        userId,
        campaign: MEMBERSHIP_WEEK1_CAMPAIGN,
        variant: 'nudge',
      })
    ),
  now: new Date(),
  enrolUntil: MEMBERSHIP_WEEK1_ENROL_UNTIL,
  checkIfCanceled: () => undefined,
});

const logFailure = (step: string, e: unknown, userId?: number) =>
  logToAxiom({
    type: 'error',
    name: 'membership-week1-nudge',
    message: `${step} failed`,
    // An email rejection's message can name the address, so that step logs only the error's class.
    error: step === 'email' ? { name: (e as Error)?.name } : safeError(e),
    payload: { userId },
  });

const heartsPath = (username: string) =>
  `/user/${encodeURIComponent(username)}/images?section=reactions&reactions=Heart`;
const GENERATE_PATH = '/generate';

// The bell shows only the message (a notice's `title` is for push), so each message stands alone.
export const MEMBERSHIP_WEEK1_NOTICES = {
  picksReady: "Your picks are ready to remix: images you've hearted.",
  todaysPicks: "Today's picks: back to what you've hearted. Pick one to remix.",
  idle: 'Pick up where you left off. The generator is ready when you are.',
};

type DueNotice = { column: NoticeColumn; day: 1 | 3 | 5; message: string; hearts: boolean };

/** The notice an enrolled, nudged member is due today, or null. Each has a two-day window, so a missed run catches up. */
export function getDueNotice(
  row: { segment: string; grantAt: Date; activeDays: number; activityReadThrough: Date } & Record<
    NoticeColumn,
    Date | null
  >,
  now: Date
): DueNotice | null {
  const day = daysSince(row.grantAt, now);
  if (countDays(row.activeDays) >= STOP_AT_ACTIVE_DAYS) return null;
  if (row.segment === 'idle') {
    if (day < 3 || day >= 5 || row.day3NoticeAt) return null;
    return {
      column: 'day3NoticeAt',
      day: 3,
      message: MEMBERSHIP_WEEK1_NOTICES.idle,
      hearts: false,
    };
  }
  if (day >= 1 && day < 3 && !row.day1NoticeAt)
    return {
      column: 'day1NoticeAt',
      day: 1,
      message: MEMBERSHIP_WEEK1_NOTICES.picksReady,
      hearts: true,
    };
  const message = MEMBERSHIP_WEEK1_NOTICES.todaysPicks;
  if (day >= 3 && day < 5 && !row.day3NoticeAt)
    return { column: 'day3NoticeAt', day: 3, message, hearts: true };
  // Held until their activity is read through day 5, or a failed read would skip the stop above.
  const readThroughDay5 = daysSince(row.grantAt, row.activityReadThrough) >= 5;
  if (day >= 5 && day < TRACKED_DAYS && !row.day5NoticeAt && readThroughDay5)
    return { column: 'day5NoticeAt', day: 5, message, hearts: true };
  return null;
}

const isEmailDue = (row: { segment: string; grantAt: Date; emailAt: Date | null }, now: Date) => {
  if (row.emailAt) return false;
  const day = daysSince(row.grantAt, now);
  return row.segment === 'idle' ? day >= 3 && day < 5 : day >= 1 && day < 3;
};

async function enrol(deps: MembershipWeek1Deps, counts: Record<string, number>) {
  const { read, write, queryClickhouse, now } = deps;
  const count = (key: string, n = 1) => (counts[key] = (counts[key] ?? 0) + n);
  const grants = await getRecentCardGrants(read, now);
  const candidates: (MembershipGrant & { segment: Segment })[] = [];

  // Each read fails closed: its members are skipped, never enrolled on a guess.
  const isIdleDay = (g: MembershipGrant) => daysSince(g.grantAt, now) === IDLE_DAYS;
  const maybeNew = grants.filter((g) => g.first);
  const renewed = grants.filter((g) => !g.first && isIdleDay(g));
  try {
    const earlier = await getEarlierMembers(queryClickhouse, maybeNew);
    for (const g of maybeNew) {
      if (!earlier.has(g.userId)) {
        if (!isIdleDay(g)) candidates.push({ ...g, segment: 'new' });
      } else if (isIdleDay(g)) renewed.push(g);
      else count('waiting:returning');
    }
  } catch (e) {
    count('skipped:error', maybeNew.length);
    logFailure('first-grant read', e);
  }
  try {
    const spenders = await getPriorSpenders(queryClickhouse, renewed);
    const spent = renewed.filter((g) => spenders.has(g.userId));
    count('skipped:passive', renewed.length - spent.length);
    const active = await getActiveDays(queryClickhouse, spent, {
      from: new Date(Math.min(...spent.map((g) => g.grantAt.getTime()))),
      to: now,
    });
    const idleMask = (1 << IDLE_DAYS) - 1;
    for (const g of spent) {
      if ((active.get(g.userId) ?? 0) & idleMask) count('skipped:active');
      else candidates.push({ ...g, segment: 'idle' });
    }
  } catch (e) {
    count('skipped:error', renewed.length);
    logFailure('idle read', e);
  }

  for (const { userId, grantAt, segment } of candidates) {
    deps.checkIfCanceled();
    const { variant, assignment } = resolveExperimentAssignment(
      'membershipWeek1Nudge',
      deps.getFlag(userId)
    );
    // `override` is a dev-only FLIPT_LOCAL_OVERRIDES entry; every other non-rule arm is not randomised.
    if (assignment !== 'rule' && assignment !== 'override') {
      count(`skipped:${assignment}`);
      continue;
    }
    const { numInsertedOrUpdatedRows } = await write
      .insertInto('MembershipWeek1Enrollment')
      .values({
        userId,
        segment,
        variant,
        grantAt: utc(grantAt),
        activityReadThrough: utc(grantAt),
      })
      .onConflict((oc) => oc.column('userId').doNothing())
      .executeTakeFirst();
    if (numInsertedOrUpdatedRows) count(`enrolled:${segment}:${variant}`);
  }
}

/** Brings both arms' `activeDays` up to now. A failed read leaves the row to be re-read next run. */
async function updateActivity({ write, queryClickhouse, now }: MembershipWeek1Deps) {
  const rows = await write
    .selectFrom('MembershipWeek1Enrollment')
    .select(['userId', 'grantAt', 'activityReadThrough'])
    .where('activityReadThrough', '<', sql<Date>`"grantAt" + interval '7 days'`)
    .execute();
  if (!rows.length) return;
  const from = Math.min(...rows.map((r) => r.activityReadThrough.getTime())) - ACTIVITY_OVERLAP_MS;
  let bits: Map<number, number>;
  try {
    bits = await getActiveDays(queryClickhouse, rows, { from: new Date(from), to: now });
  } catch (e) {
    logFailure('activity read', e);
    return;
  }
  for (const { userId } of rows) {
    await write
      .updateTable('MembershipWeek1Enrollment')
      .set({
        activeDays: sql<number>`"activeDays" | ${bits.get(userId) ?? 0}::int`,
        activityReadThrough: sql<Date>`LEAST(${utc(now)}, "grantAt" + interval '7 days')`,
      })
      .where('userId', '=', userId)
      .execute();
  }
}

async function sendDue(deps: MembershipWeek1Deps, counts: Record<string, number>) {
  const { write, now } = deps;
  const count = (key: string) => (counts[key] = (counts[key] ?? 0) + 1);
  const rows = await write
    .selectFrom('MembershipWeek1Enrollment as m')
    .innerJoin('User as u', 'u.id', 'm.userId')
    .where('m.variant', '=', 'nudge')
    .where('m.grantAt', '>', utc(new Date(now.getTime() - TRACKED_DAYS * DAY_MS)))
    // A membership refunded or ended since enrolment gets no more tips.
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('CustomerSubscription as cs')
          .select('cs.userId')
          .whereRef('cs.userId', '=', 'm.userId')
          .where('cs.status', '=', 'active')
      )
    )
    .selectAll('m')
    .select((eb) => [
      'u.username',
      eb
        .exists(
          eb
            .selectFrom('ImageReaction as r')
            .select('r.id')
            .whereRef('r.userId', '=', 'm.userId')
            .where('r.reaction', '=', 'Heart')
        )
        .as('hasHearts'),
    ])
    .execute();

  for (const row of rows) {
    deps.checkIfCanceled();
    const { userId, segment } = row;
    const hearts = row.hasHearts && row.username ? heartsPath(row.username) : null;
    const notice = getDueNotice(row, now);
    if (notice && (!notice.hearts || hearts)) {
      try {
        // One sendId per member: a sendId fixes its url, and the hearts page is the member's own. It
        // also makes a retry on a later day the same send, so nobody gets a day's notice twice.
        const { counts: buckets } = await deps.sendSystemNotices({
          sendId: `${MEMBERSHIP_WEEK1_CAMPAIGN}-d${notice.day}-${userId}`,
          mode: 'send',
          type: 'membership-tip',
          message: notice.message,
          url: notice.hearts && hearts ? hearts : GENERATE_PATH,
          userIds: [userId],
          sentBy: 'run-jobs:membership-week1-nudge',
          reason: `Week-1 membership nudge, day ${notice.day}`,
        });
        if (buckets.queued || buckets.alreadySent) {
          await write
            .updateTable('MembershipWeek1Enrollment')
            .set({ [notice.column]: utc(now) })
            .where('userId', '=', userId)
            .execute();
          count(`notice:day${notice.day}`);
        } else count('notice:not-reachable');
      } catch (e) {
        count('notice:failed');
        logFailure('notice', e, userId);
        // The email waits for the notice's retry, so the two go out together.
        continue;
      }
    }

    if (!isEmailDue(row, now)) continue;
    try {
      const recipient = await getEmailRecipient(write, userId);
      if (!recipient?.email) {
        count('email:not-reachable');
        continue;
      }
      const data: MembershipWeek1EmailData = {
        to: recipient.email,
        unsubscribeUrl: getEmailUnsubscribeUrl(userId, MEMBERSHIP_TIP_EMAIL_TYPE),
        ...(segment === 'idle'
          ? { kind: 'idle' as const }
          : {
              kind: 'new' as const,
              heartsPath: hearts,
              images: hearts ? await deps.getThumbnails(userId) : [],
            }),
      };
      const claimed = await write
        .updateTable('MembershipWeek1Enrollment')
        .set({ emailAt: utc(now) })
        .where('userId', '=', userId)
        .where('emailAt', 'is', null)
        .returning('userId')
        .executeTakeFirst();
      if (!claimed) continue;
      await deps.sendEmail(data, userId);
      count(`email:${segment}`);
    } catch (e) {
      // Not unclaimed: a send that timed out may have gone out, and one lost email beats two.
      count('email:failed');
      logFailure('email', e, userId);
    }
  }
}

/**
 * The daily run: enrol members a day or more into a new period, record both arms' active days, and
 * send the nudge arm what is due. Turning the flag off stops all of it at the next run.
 */
export async function runMembershipWeek1Nudge(overrides: Partial<MembershipWeek1Deps> = {}) {
  const deps = { ...defaultDeps(), ...overrides };
  // The rule covers every user, so any id tells whether the flag is on.
  const gate = deps.getFlag(0);
  if (!gate) throw new Error(`${fliptKey} could not be read; nothing was enrolled or sent`);
  if (!gate.match) return { status: 'off' as const };
  if (!(await deps.isOptOutShown()))
    throw new Error('membership-tips is off or unreadable, so members could not turn the tips off');

  const counts: Record<string, number> = {};
  if (deps.now < deps.enrolUntil) await enrol(deps, counts);
  await updateActivity(deps);
  await sendDue(deps, counts);
  return { status: 'ran' as const, counts };
}
