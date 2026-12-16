import type { Kysely } from 'kysely';
import { sql, type RawBuilder } from '@civitai/db/kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { dbRead } from './db';
import { getClickhouse } from './clickhouse';
import { clickhouseDate } from './clickhouse-date';
import { escapeLike } from './like';
import { accountStatus, usersByIds, type AccountStatus } from './users.service';

// Retool's Bulk Ban. Two halves: a preflight + ban loop, and the ban-evasion queries that build the
// list in the first place (registration IPs, email-domain clustering, accounts sharing an IP).
//
// Retool's investigation queries carried hardcoded account ids, one email domain and four IPs — a saved
// scratchpad from a past case. Ported as shapes with inputs; re-running someone else's investigation by
// default would be worse than not having them.

export type BanCandidate = {
  id: number;
  username: string | null;
  email: string | null;
  bannedAt: Date | null;
  deletedAt: Date | null;
};

/**
 * Retool's `ListUsers` + `getEmails` + `query16` as one preflight. `bannedAt`/`deletedAt` come back
 * rather than being filtered out: "3 of these 40 are already banned" is what the moderator needs to
 * see BEFORE pressing the button, and Retool's version silently dropped them.
 */
export async function getBanCandidates(ids: number[]): Promise<BanCandidate[]> {
  if (!ids.length) return [];
  return dbRead
    .selectFrom('User')
    .select(['id', 'username', 'email', 'bannedAt', 'deletedAt'])
    .where('id', 'in', ids)
    .orderBy('id')
    .execute() as Promise<BanCandidate[]>;
}

/** Retool's `query12`: the same list keyed by username, which is the other way a list arrives. */
export async function resolveUsernamesToIds(usernames: string[]): Promise<number[]> {
  if (!usernames.length) return [];
  const rows = await dbRead
    .selectFrom('User')
    .select('id')
    .where('username', 'in', usernames)
    .execute();
  return rows.map((r) => r.id);
}

export type IpCluster = { ip: string; registrations: number };

/**
 * Retool's `GetIP`. Registration events only: a shared *login* IP is weak evidence (mobile carriers,
 * offices), while a shared *registration* IP across many accounts is the ban-evasion signal.
 */
export async function getRegistrationIps(userIds: number[]): Promise<IpCluster[]> {
  if (!userIds.length) return [];
  const rows = await getClickhouse().$query<{ ip: string; registrations: string }>(`
    SELECT ip, COUNT(*) AS registrations
    FROM default.userActivities
    WHERE targetUserId IN (${userIds.join(',')})
      AND type = 'Registration'
    GROUP BY ip
    ORDER BY registrations DESC
    LIMIT 100
  `);
  return rows.map((r) => ({ ip: r.ip, registrations: Number(r.registrations) }));
}

export type DomainCluster = { domain: string; accounts: number };

/** Retool's `GetEmail`: a disposable-domain ring shows up as one domain with a high count. */
export async function getEmailDomains(userIds: number[]): Promise<DomainCluster[]> {
  if (!userIds.length) return [];
  const rows = await dbRead
    .selectFrom('User')
    .select([
      sql<string>`substring(email from '@(.+)$')`.as('domain'),
      sql<string>`count(*)`.as('accounts'),
    ])
    .where('id', 'in', userIds)
    .groupBy(sql`substring(email from '@(.+)$')`)
    .orderBy(sql`count(*) desc`)
    .execute();
  return rows
    .filter((r) => r.domain)
    .map((r) => ({ domain: r.domain, accounts: Number(r.accounts) }));
}

/** A Bulk Ban domain row. The same five fields `getBanCandidates` shows this grant for a pasted id. */
export type DomainAccount = BanCandidate;

export type DomainSearch = {
  domains: string[];
  /** false hides banned and deleted accounts: the ones a list could not act on. */
  includeBanned: boolean;
  localPart?: string;
  usernamePrefix?: string;
  /** The last id of the previous page. */
  before?: number | null;
};

export type DomainAccounts = {
  accounts: DomainAccount[];
  nextCursor: number | null;
  /** Counted on the first page only (`null` after it), and only up to `DOMAIN_COUNT_CAP`. */
  total: number | null;
  totalCapped: boolean;
};

export type DomainSearchRefusal = { refused: string };

export const DOMAIN_PAGE_SIZE = 100;
export const DOMAIN_MAX_DOMAINS = 5;
export const DOMAIN_MIN_TERM = 3;
/** "Select all matching" adds at most what `banAll` accepts in one run. */
export const DOMAIN_SELECT_ALL_CAP = 1000;
const DOMAIN_COUNT_CAP = 10_000;
/** Every lookup query runs under it. A domain with millions of accounts and a loose filter is the case. */
export const DOMAIN_SEARCH_TIMEOUT_MS = 5_000;

export const DOMAIN_TIMEOUT_MESSAGE =
  'The search took too long. Narrow it: add a longer local part, or search a smaller domain.';

/**
 * 🔴 These two expressions are matched character-for-character by the indexes in
 * `20280115120000_user_email_domain_lookup_indexes`: an expression index is used only when the
 * predicate's text is the indexed text. Reword either one and the lookup seq-scans `User`.
 */
const DOMAIN_SQL = sql<string>`lower(substring(email from '@(.+)$'))`;
const LOCAL_PART_SQL = sql<string>`regexp_replace(lower(split_part(split_part(email, '@', 1), '+', 1)), '[._-]', '', 'g')`;

export const normalizeDomain = (d: string) => d.trim().replace(/^@/, '').toLowerCase();

/** The input side of `LOCAL_PART_SQL`: lower, cut at the first `+`, then drop `.`, `-` and `_`. */
export const normalizeLocalPart = (s: string) =>
  s.trim().split('@')[0].split('+')[0].toLowerCase().replace(/[._-]/g, '');

const prefixLike = (term: string) => `${escapeLike(term)}%`;

// 57014 is also a manual cancel or a client abort; only the timeout's message means "too broad".
const isStatementTimeout = (e: unknown) =>
  (e as { code?: string }).code === '57014' &&
  ((e as { message?: string }).message ?? '').includes('statement timeout');

/** Checks the input before any query runs. A string is the refusal to show. */
export function validateDomainSearch(input: DomainSearch): DomainSearch | DomainSearchRefusal {
  const domains = [...new Set(input.domains.map(normalizeDomain).filter(Boolean))];
  if (!domains.length) return { refused: 'Enter an email domain.' };
  if (domains.length > DOMAIN_MAX_DOMAINS)
    return { refused: `Search at most ${DOMAIN_MAX_DOMAINS} domains at once.` };
  if (domains.some((d) => !/^[a-z0-9.-]+\.[a-z0-9-]+$/.test(d)))
    return { refused: 'That is not an email domain.' };

  const localPart = input.localPart ? normalizeLocalPart(input.localPart) : '';
  const usernamePrefix = input.usernamePrefix?.trim().toLowerCase() ?? '';
  if (input.localPart?.trim() && localPart.length < DOMAIN_MIN_TERM)
    return {
      refused: `The local part needs at least ${DOMAIN_MIN_TERM} characters once dots, dashes, underscores and anything after + are removed.`,
    };
  if (usernamePrefix && usernamePrefix.length < DOMAIN_MIN_TERM)
    return { refused: `The username prefix needs at least ${DOMAIN_MIN_TERM} characters.` };

  return {
    domains,
    includeBanned: input.includeBanned,
    localPart: localPart || undefined,
    usernamePrefix: usernamePrefix || undefined,
    before: input.before ?? null,
  };
}

/**
 * The predicates a domain branch carries, shared by the page and the count so the count can never
 * describe a different set from the list.
 *
 * Username prefix has no index of its own: `User_username_key` is a btree on citext under the
 * database collation, which Postgres cannot use for a `LIKE` prefix. It rides on the domain (or
 * local-part) index as a filter, and the statement timeout turns a too-broad one into a message.
 */
function branchFilters(s: DomainSearch, domain: RawBuilder<unknown>) {
  const where = [sql`${DOMAIN_SQL} = ${domain}`];
  if (!s.includeBanned) where.push(sql`"bannedAt" IS NULL AND "deletedAt" IS NULL`);
  if (s.localPart) where.push(sql`${LOCAL_PART_SQL} LIKE ${prefixLike(s.localPart)}`);
  if (s.usernamePrefix) where.push(sql`lower(username::text) LIKE ${prefixLike(s.usernamePrefix)}`);
  return where;
}

async function runDomainPage(
  db: Kysely<DB>,
  s: DomainSearch,
  limit: number
): Promise<DomainAccount[]> {
  const where = branchFilters(s, sql`d.domain`);
  if (s.before) where.push(sql`id < ${s.before}`);
  // One branch per domain so each walks its own (domain, id DESC) range in index order and stops at
  // `limit` rows; keyset on `id`, never OFFSET, so a page is the same rows however deep it is.
  const { rows } = await sql<DomainAccount>`
    SELECT u.id, u.username, u.email, u."bannedAt", u."deletedAt"
    FROM unnest(${s.domains}::text[]) AS d(domain)
    CROSS JOIN LATERAL (
      SELECT id, username, email, "bannedAt", "deletedAt"
      FROM "User"
      WHERE ${sql.join(where, sql` AND `)}
      ORDER BY id DESC
      LIMIT ${limit}
    ) u
    ORDER BY u.id DESC
    LIMIT ${limit}
  `.execute(db);
  return rows;
}

async function countDomain(db: Kysely<DB>, s: DomainSearch): Promise<number> {
  const { rows } = await sql<{ total: string }>`
    SELECT count(*) AS total FROM (
      SELECT 1 FROM unnest(${s.domains}::text[]) AS d(domain)
      CROSS JOIN LATERAL (
        SELECT 1 FROM "User" WHERE ${sql.join(branchFilters(s, sql`d.domain`), sql` AND `)}
        LIMIT ${DOMAIN_COUNT_CAP + 1}
      ) x
      LIMIT ${DOMAIN_COUNT_CAP + 1}
    ) t
  `.execute(db);
  return Number(rows[0]?.total ?? 0);
}

const inLookupTransaction = <T>(fn: (trx: Kysely<DB>) => Promise<T>) =>
  dbRead
    .transaction()
    .setAccessMode('read only')
    .execute(async (trx) => {
      await sql.raw(`SET LOCAL statement_timeout = ${DOMAIN_SEARCH_TIMEOUT_MS}`).execute(trx);
      return fn(trx);
    });

/**
 * Retool's `query15`, grown into a census: every account on a domain, newest first, banned and
 * deleted ones included and marked unless `includeBanned` is off. It pages by keyset because marking
 * means the list never drains as it is worked (see `getAccountsOnIps`), so without a cursor the rest
 * of a large domain is unreachable.
 *
 * Takes a search `validateDomainSearch` returned. A statement timeout comes back as a refusal, never
 * as rows from a partial scan; any other failure throws.
 */
export async function getAccountsOnDomains(
  s: DomainSearch
): Promise<DomainAccounts | DomainSearchRefusal> {
  try {
    return await inLookupTransaction(async (trx) => {
      const rows = await runDomainPage(trx, s, DOMAIN_PAGE_SIZE + 1);
      const accounts = rows.slice(0, DOMAIN_PAGE_SIZE);
      const total = s.before ? null : await countDomain(trx, s);
      return {
        accounts,
        nextCursor: rows.length > DOMAIN_PAGE_SIZE ? accounts[accounts.length - 1].id : null,
        total: total === null ? null : Math.min(total, DOMAIN_COUNT_CAP),
        totalCapped: total !== null && total > DOMAIN_COUNT_CAP,
      };
    });
  } catch (e) {
    if (isStatementTimeout(e)) return { refused: DOMAIN_TIMEOUT_MESSAGE };
    throw e;
  }
}

/** "Select all matching": the bannable ids on the search, newest first, up to one `banAll` run. */
export async function getBannableIdsOnDomains(
  s: DomainSearch
): Promise<{ ids: number[]; more: boolean } | DomainSearchRefusal> {
  try {
    const rows = await inLookupTransaction((trx) =>
      runDomainPage(trx, { ...s, includeBanned: false, before: null }, DOMAIN_SELECT_ALL_CAP + 1)
    );
    return {
      ids: rows.slice(0, DOMAIN_SELECT_ALL_CAP).map((r) => r.id),
      more: rows.length > DOMAIN_SELECT_ALL_CAP,
    };
  } catch (e) {
    if (isStatementTimeout(e)) return { refused: DOMAIN_TIMEOUT_MESSAGE };
    throw e;
  }
}

export type Tipper = { userId: number; tips: number; total: number };

/**
 * Retool's `GetUsers`, and the only query in that export that ORIGINATES a ban list rather than
 * annotating one: given accounts that received suspicious tips, who paid them. A farm shows up as a
 * wall of young accounts each tipping the same handful of recipients.
 *
 * Retool hardcoded its five recipients, a 50 floor and `fromAccountId > 5400000` — that last one is a
 * "recently created" proxy, since account ids ascend. All three are inputs here; the id floor is what
 * separates a farm from a popular creator's genuine supporters.
 *
 * `buzzTransactions` is 1.5B rows sorted by date, so a recipient filter alone scans it. Retool accepted
 * that and ran unbounded; `days = 0` keeps that default rather than silently narrowing what a moderator
 * sees, and the caller can bound it to prune partitions when the window is known.
 */
export async function getTippersTo(
  recipientIds: number[],
  { minAmount = 50, minAccountId = 0, days = 0, limit = 500 } = {}
): Promise<Tipper[]> {
  const ids = recipientIds.filter((n) => Number.isInteger(n) && n > 0);
  if (!ids.length) return [];

  const bound =
    Number.isInteger(days) && days > 0 ? `AND date >= now() - INTERVAL ${days} DAY` : '';
  const rows = await getClickhouse().$query<{
    fromAccountId: string;
    tips: string;
    total: string;
  }>(`
    SELECT fromAccountId, count() AS tips, sum(amount) AS total
    FROM default.buzzTransactions
    WHERE toAccountId IN (${ids.join(',')})
      AND type = 'tip'
      AND amount >= ${Number(minAmount) || 0}
      AND fromAccountId > ${Number(minAccountId) || 0}
      ${bound}
    GROUP BY fromAccountId
    ORDER BY total DESC
    LIMIT ${limit}
  `);
  return rows.map((r) => ({
    userId: Number(r.fromAccountId),
    tips: Number(r.tips),
    total: Number(r.total),
  }));
}

export type IpAccount = {
  userId: number;
  registeredAt: string | null;
  username: string | null;
  /** `gone` is an id ClickHouse still holds a registration for and Postgres has no account for.
   *  Only `active` can be banned, and the panel adds only those to the list. */
  status: AccountStatus;
};

/** `total` is what the IPs actually carry, which `accounts.length` cannot say once the cap bites;
 *  `offset` is where this page starts, so the panel can walk past it. */
export type IpAccounts = { accounts: IpAccount[]; total: number; offset: number; limit: number };

/**
 * Retool's `UsersByIp` — the step that grows a list from one account to a ring. Capped: an IP behind a
 * carrier NAT can carry thousands of unrelated registrations, and a moderator must not be handed that
 * as a ban list.
 *
 * 🔴 **Newest first, and the cap is reported rather than hidden.** This ordered by `targetUserId`,
 * which ascends with age — so the cap kept the OLDEST registrations and dropped everything newer, on
 * a list whose entire purpose is a ring that is still registering accounts. On one reported IP that
 * meant 500 of 908 shown, the visible half ending sixteen months before the newest registration.
 * `total` exists so the panel can say "500 of 908" instead of deriving a count from `.length` and
 * stating the cap as the answer.
 *
 * Already-banned accounts are MARKED, not filtered. Filtering would make the list drain as it is
 * worked — but it would also hide that a ring has been actioned before, which is what a moderator
 * reads it for.
 *
 * 🔴 **Marking is why this PAGES.** Filtering is what would otherwise make the cap survivable: ban
 * the visible rows, re-run, get the next ones. Marking removes that, so without an offset the same
 * 500 rows come back forever and the rest of the ring is unreachable by any sequence of actions —
 * the reported bug, merely relocated. The two decisions are a pair; do not keep the marking and
 * drop the paging.
 *
 * `targetUserId` is the ORDER's tiebreaker, not decoration: bot registrations share a timestamp to
 * the second, and an unstable sort silently repeats and skips rows across pages.
 */
export async function getAccountsOnIps(
  ips: string[],
  { limit = 500, offset = 0 }: { limit?: number; offset?: number } = {}
): Promise<IpAccounts> {
  if (!ips.length) return { accounts: [], total: 0, offset: 0, limit };
  const escaped = ips.map((ip) => `'${ip.replace(/'/g, "''")}'`).join(',');
  const where = `WHERE ip IN (${escaped}) AND type = 'Registration'`;

  const [rows, totals] = await Promise.all([
    getClickhouse().$query<{ targetUserId: string; time: string }>(`
      SELECT targetUserId, min(time) AS time
      FROM default.userActivities
      ${where}
      GROUP BY targetUserId
      ORDER BY time DESC, targetUserId DESC
      LIMIT ${limit} OFFSET ${offset}
    `),
    getClickhouse().$query<{ total: string }>(`
      SELECT uniqExact(targetUserId) AS total FROM default.userActivities ${where}
    `),
  ]);

  const byId = await usersByIds(rows.map((r) => Number(r.targetUserId)));
  return {
    accounts: rows.map((r) => {
      const userId = Number(r.targetUserId);
      const user = byId.get(userId);
      return {
        userId,
        registeredAt: r.time ? clickhouseDate(r.time) : null,
        username: user?.username ?? null,
        status: accountStatus(user),
      };
    }),
    total: Number(totals[0]?.total ?? 0),
    offset,
    limit,
  };
}
