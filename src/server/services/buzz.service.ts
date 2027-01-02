import { TRPCError } from '@trpc/server';
import type { BuzzReadOptions, BuzzWriteOptions } from '@civitai/buzz';
import type { Dayjs } from 'dayjs';
import dayjs from '~/shared/utils/dayjs';
import { env } from '~/env/server';
import { clickhouse } from '~/server/clickhouse/client';
import {
  clickhouseTransactionTypeExclusionPredicate,
  clickhouseTransactionTypePredicate,
  fromClickhouseTransactionType,
  toClickhouseTransactionType,
} from '~/server/clickhouse/transaction-type';
import { CacheTTL, specialCosmeticRewards } from '~/server/common/constants';
import { NotificationCategory } from '~/server/common/enums';
import { dbRead, dbWrite } from '~/server/db/client';
import { REDIS_KEYS } from '~/server/redis/client';
import type {
  BuzzAccountType,
  BuzzApiAccountType,
  BuzzSpendType,
} from '~/shared/constants/buzz.constants';
import type {
  ClaimWatchedAdRewardInput,
  CompensationSource,
  CompleteStripeBuzzPurchaseTransactionInput,
  CreateBuzzTransactionInput,
  CreateMultiAccountBuzzTransactionInput,
  // CreateMultiAccountBuzzTransactionResponse,
  GetBuzzMovementsBetweenAccounts,
  GetBuzzMovementsBetweenAccountsResponse,
  // GetBuzzTransactionResponse,
  GetDailyBuzzCompensationInput,
  GetEarnPotentialSchema,
  GetTransactionsReportResultSchema,
  GetTransactionsReportSchema,
  ExportUserBuzzTransactionsSchema,
  GetUserBuzzAccountSchema,
  GetUserBuzzTransactionsMultiSchema,
  GetUserBuzzTransactionsSchema,
  BuzzTransactionDetails,
  PreviewMultiAccountTransactionInput,
  // PreviewMultiAccountTransactionResponse,
  RefundMultiAccountTransactionInput,
  // RefundMultiAccountTransactionResponse,
} from '~/server/schema/buzz.schema';
import {
  getUserBuzzTransactionsWithLedgerTypeResponse,
  createMultiAccountBuzzTransactionResponse,
  refundMultiAccountTransactionResponse,
  previewMultiAccountTransactionResponse,
  getTransactionsReportResultSchema,
} from '~/server/schema/buzz.schema';
import {
  buzzBankTypesSql,
  BuzzTypes,
  buzzSpendTypes,
  CASH_SETTLED_ALIASES,
  coercePurchasedBuzzType,
  TransactionType,
} from '~/shared/constants/buzz.constants';
import { PLATFORM_REVENUE_SOURCES_SQL } from '@civitai/buzz';
import { clampRewardMultiplier } from '~/server/rewards/multiplier';
import type { PaymentIntentMetadataSchema } from '~/server/schema/stripe.schema';
import { paymentIntentMetadataSchema } from '~/server/schema/stripe.schema';
import { createNotification } from '~/server/services/notification.service';
import { logToAxiom } from '~/server/logging/client';
import { createCachedObject, fetchThroughCache } from '~/server/utils/cache-helpers';
import {
  runClickHouseRead,
  throwBadRequestError,
  throwInsufficientFundsError,
  withRetries,
} from '~/server/utils/errorHandling';
import { getServerStripe } from '~/server/utils/get-server-stripe';
import { getUserByUsername, getUsers } from './user.service';
import { getBaseUrl } from '~/server/utils/url-helpers';
import { parseBuzzTransactionDetails } from '~/utils/buzz';
import { toCsv, toCsvRows } from '~/utils/csv';
import {
  WORKFLOW_ID_DETAILS_KEY,
  WORKFLOW_REFUND_TYPE,
  createWorkflowRefundMerger,
  netReportBucket,
} from '~/utils/buzz-transaction-display';
import type { ReportBucketSums } from '~/utils/buzz-transaction-display';
import { isDefined } from '~/utils/type-guards';
import { numberWithCommas } from '~/utils/number-helpers';
import { grantCosmetics } from '~/server/services/cosmetic.service';
import { getBuzzBulkMultiplier } from '~/server/utils/buzz-helpers';
import { toPascalCase } from '~/utils/string-helpers';
import { withBuzzTipAttribution } from '~/server/services/buzz-tip-attribution';
import { redactTransactionCounterparty } from '~/server/services/buzz-transaction-redaction';
import { createBalanceDisplayReader } from '~/server/services/buzz-balance-display';
import { buzzService } from '~/server/services/buzz-client';
import { bankableMarkSql, type BankableMark } from '~/server/services/creator-program-bankable';
import {
  createBuzzTransactionMany,
  getMultipliersForUser,
  getTransactionByExternalId,
} from '~/server/services/buzz-payout';

export {
  buzzService,
  createBuzzTransactionMany,
  getMultipliersForUser,
  getTransactionByExternalId,
};
export {
  deleteMultipliersForUserCache,
  getGlobalRewardsBonusMultiplier,
  getMultipliersForUserCache,
} from '~/server/services/buzz-payout';
// import type { BuzzAccountType as PrismaBuzzAccountType } from '~/shared/utils/prisma/enums';
// import { adWatchedReward } from '~/server/rewards';

type AccountType = 'User' | 'CreatorProgramBank' | 'CashPending' | 'CashSettled';

type BuzzAccountsResponse<T extends BuzzAccountType = BuzzAccountType> = Record<T, number>;
type BuzzAccountResponse = {
  id: number;
  balance: number;
  lifetimeBalance: number;
};

async function getUserBuzzAccountByAccountId(accountId: number): Promise<BuzzAccountResponse> {
  return buzzService.getAccount(accountId);
}

async function getUserBuzzAccountByAccountType(
  accountId: number,
  accountType: BuzzAccountType
): Promise<BuzzAccountResponse> {
  return buzzService.getUserBuzzByAccountType(accountId, accountType);
}

export async function getUserBuzzAccountByAccountTypes<T extends BuzzAccountType>(
  accountId: number,
  accountTypes: T[],
  opts?: BuzzReadOptions
): Promise<BuzzAccountsResponse<T>> {
  const data = await buzzService.getUserAccounts(accountId, accountTypes, opts);
  return Object.entries(data).reduce((acc, [key, value]) => {
    const type = BuzzTypes.toClientType(key as BuzzApiAccountType);
    if (!type) return acc;
    return { ...acc, [type]: value };
  }, {} as BuzzAccountsResponse<T>);
}

export async function getUserBuzzAccounts({ userId }: { userId: number }) {
  return await getUserBuzzAccountByAccountTypes(userId, buzzSpendTypes);
}

// `buzz.getBuzzAccount` (the header and the client's `useBuzz` hook; see buzz-balance-display.ts):
// bounded, with a last-good fallback that is off unless flagged. The server never charges on this
// figure; spend paths re-read the balance themselves.
const readBalanceForDisplay = createBalanceDisplayReader((userId, opts) =>
  getUserBuzzAccountByAccountTypes(userId, buzzSpendTypes, opts)
);
export async function getUserBuzzAccountsForDisplay({ userId }: { userId: number }) {
  return readBalanceForDisplay(userId);
}

async function fetchUserBuzzAccounts({
  accountId,
  accountType,
  accountTypes,
}: GetUserBuzzAccountSchema) {
  return accountType
    ? getUserBuzzAccountByAccountType(accountId, accountType)
    : accountTypes
    ? getUserBuzzAccountByAccountTypes(accountId, accountTypes)
    : getUserBuzzAccountByAccountId(accountId);
}

export async function getUserBuzzAccount({
  accountId,
  accountType,
  accountTypes,
}: GetUserBuzzAccountSchema) {
  const data = await fetchUserBuzzAccounts({ accountId, accountType, accountTypes });

  let res: (Omit<BuzzAccountResponse, 'lifetimeBalance'> & {
    accountType: BuzzAccountType;
    lifetimeBalance: number | null;
  })[] = [];

  if (accountTypes) {
    res = Object.entries(data as BuzzAccountsResponse).map(([type, balance]) => ({
      id: accountId,
      balance,
      lifetimeBalance: null,
      accountType: type as BuzzAccountType,
    }));
  } else {
    res = [
      {
        ...(data as BuzzAccountResponse),
        accountType: accountType ?? 'yellow',
      },
    ];
  }

  return res;
}

export async function getUserBuzzTransactions({
  accountId,
  accountType,
  includeTipAttribution = false,
  ...query
}: GetUserBuzzTransactionsSchema & {
  accountId: number;
  accountType?: BuzzAccountType;
  includeTipAttribution?: boolean;
}) {
  // Parse incoming data
  const data = await buzzService.getAccountTransactions(accountId, {
    accountType,
    query: {
      type: query.type,
      cursor: query.cursor,
      start: query.start,
      end: query.end,
      limit: query.limit,
      descending: true,
    },
  });

  const { cursor, transactions } = getUserBuzzTransactionsWithLedgerTypeResponse.parse(data);

  // Return early if no transactions
  if (transactions.length === 0) return { cursor, transactions: [] };

  // Remove duplicate user ids
  const toUserIds = new Set(
    transactions.filter((t) => isUserAccount(t.toAccountType)).map((t) => t.toAccountId)
  );
  const fromUserIds = new Set(
    transactions.filter((t) => isUserAccount(t.fromAccountType)).map((t) => t.fromAccountId)
  );
  // Remove account 0 (central bank)
  toUserIds.delete(0);
  fromUserIds.delete(0);

  const userIds = [...new Set([...toUserIds, ...fromUserIds])];
  const users = userIds.length ? await getUsers({ ids: userIds }) : [];
  const usersById = new Map(users.map((user) => [user.id, user]));

  return {
    cursor,
    transactions: transactions.map(({ ledgerType, ...t }) => {
      const row = redactTransactionCounterparty({
        ...t,
        toUser: isUserAccount(t.toAccountType) ? usersById.get(t.toAccountId) : undefined,
        fromUser: isUserAccount(t.fromAccountType) ? usersById.get(t.fromAccountId) : undefined,
      });
      return withBuzzTipAttribution(includeTipAttribution ? ledgerType : undefined, accountId, row);
    }),
  };
}

export {
  clickhouseTransactionTypeExclusionPredicate,
  clickhouseTransactionTypePredicate,
  fromClickhouseTransactionType,
  toClickhouseTransactionType,
};

// Lowercase-only: toString(uuid) is always lowercase and ClickHouse compares
// strings byte-wise, so an uppercase cursor would land on the wrong side of the
// entire result set rather than erroring.
const CURSOR_PATTERN = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\|([0-9a-f-]{36})$/;

function toClickhouseCursor(cursor: string) {
  const match = CURSOR_PATTERN.exec(cursor);
  if (!match) throw throwBadRequestError('Invalid cursor');

  // A String literal, not toUUID: the predicate's left side is
  // toString(transactionId), and ClickHouse refuses to compare String with UUID.
  return `(toDateTime('${match[1]}'), '${match[2]}')`;
}

function toClickhouseDate(date: Date) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

type ClickhouseBuzzTransaction = {
  transactionId: string;
  date: string;
  type: string;
  amount: number;
  fromAccountId: number;
  fromAccountType: string;
  toAccountId: number;
  toAccountType: string;
  description: string;
  details: string;
  externalTransactionId: string;
  bankable?: BankableMark | '';
};

// Each direction is its own query. Wrapping both in a UNION ALL defeats
// projection selection — measured at 388M rows / 2.7 GiB for a 370-day export,
// versus ~32K rows when each branch runs standalone against byFromAccount /
// byToAccount. The two result sets are merged in-process instead.
function buildBranchQuery({
  direction,
  accountId,
  accountTypes,
  type,
  start,
  end,
  cursor,
  limit,
  ordered = true,
  withBankable,
}: TransactionQueryParams & { direction: 'from' | 'to' }) {
  const types = accountTypes.map((t) => `'${t}'`).join(',');
  const clauses = [
    `${direction}AccountId = ${accountId}`,
    `${direction}AccountType IN (${types})`,
    `date >= '${toClickhouseDate(start)}'`,
    `date <= '${toClickhouseDate(end)}'`,
    cursor ? `(date, toString(transactionId)) < ${toClickhouseCursor(cursor)}` : null,
    type !== undefined ? clickhouseTransactionTypePredicate(type) : null,
  ].filter(isDefined);

  return `
    SELECT transactionId, date, type, amount, fromAccountId, fromAccountType, toAccountId, toAccountType, description, details, externalTransactionId${
      withBankable ? `, ${bankableMarkSql(accountId, withBankable)} AS bankable` : ''
    }
    FROM buzzTransactions
    WHERE ${clauses.join(' AND ')}
    ${ordered ? 'ORDER BY date DESC, toString(transactionId) DESC' : ''}
    ${limit ? `LIMIT ${limit}` : ''}
  `;
}

function buildBranchCountQuery(params: TransactionQueryParams & { direction: 'from' | 'to' }) {
  const rows = buildBranchQuery({ ...params, ordered: false, limit: undefined });
  return `SELECT count() AS count FROM (${rows})`;
}

async function queryTransactionCount(query: string) {
  const [result] = await queryCounts(query);
  return Number(result?.count ?? 0);
}

type TransactionQueryParams = {
  accountId: number;
  accountTypes: BuzzSpendType[];
  type?: TransactionType;
  start: Date;
  end: Date;
  cursor?: string;
  limit?: number;
  // An ORDER BY makes ClickHouse abandon the byFromAccount / byToAccount
  // projections — measured at 13M rows read versus 92K for the same slice. Paths
  // that already bound the row count sort in-process instead.
  ordered?: boolean;
  withBankable?: { boughtBankable: boolean };
};

// The cost budget is what actually bounds a wide request, but it fails OPEN on a
// Redis error — correct for a read-only export, and it would otherwise leave
// nothing at all bounding range width during an outage. A 200-year range walks
// 2,400 empty slices. This is a sanity ceiling, not a product limit.
const MAX_TRANSACTION_RANGE_YEARS = 10;

export function assertValidTransactionRange({ start, end }: { start: Date; end: Date }) {
  if (end < start) throw throwBadRequestError('The end date must be after the start date');
  if (dayjs(end).diff(start, 'year', true) > MAX_TRANSACTION_RANGE_YEARS)
    throw throwBadRequestError(
      `Date ranges are limited to ${MAX_TRANSACTION_RANGE_YEARS} years. Narrow the range and try again.`
    );
}

// Sorted the same way ClickHouse sorts them, so a cursor built from the last row
// of one page resumes exactly where that page stopped.
function sortTransactionsDesc(rows: ClickhouseBuzzTransaction[]) {
  return rows.sort((a, b) =>
    a.date === b.date ? b.transactionId.localeCompare(a.transactionId) : a.date < b.date ? 1 : -1
  );
}

async function fetchTransactionBranches(params: TransactionQueryParams) {
  const [to, from] = await Promise.all([
    queryTransactions(buildBranchQuery({ ...params, direction: 'to' })),
    queryTransactions(buildBranchQuery({ ...params, direction: 'from' })),
  ]);

  // A transfer between the caller's own accounts matches both branches.
  const byId = new Map<string, ClickhouseBuzzTransaction>();
  for (const row of [...to, ...from]) byId.set(row.transactionId, row);

  return sortTransactionsDesc([...byId.values()]);
}

function parseDetails(details: string) {
  if (!details) return undefined;
  try {
    return JSON.parse(details) as BuzzTransactionDetails;
  } catch {
    return undefined;
  }
}

// $query embeds the full generated SQL in its error message, which the client
// surfaces verbatim in a toast. A failure here is ours, not the caller's, so it
// stays a 5xx — BAD_REQUEST is classified as a client fault and would keep a
// ClickHouse outage off the error board.
async function queryTransactions(query: string) {
  try {
    return await clickhouse!.$query<ClickhouseBuzzTransaction>(query);
  } catch (error) {
    logToAxiom({
      name: 'buzz-transactions-query',
      type: 'error',
      message: (error as Error).message,
      stack: (error as Error).stack,
    });
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Could not load transactions right now. Please try again shortly.',
    });
  }
}

async function queryCounts(query: string) {
  try {
    return await clickhouse!.$query<{ count: number }>(query);
  } catch (error) {
    logToAxiom({
      name: 'buzz-transactions-count',
      type: 'error',
      message: (error as Error).message,
      stack: (error as Error).stack,
    });
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Could not load transactions right now. Please try again shortly.',
    });
  }
}

// Only a spend account's id is a user id: a Creator Program bank's is its month (202612), which is
// also some member's id.
const isUserAccount = (accountType: string) => buzzSpendTypes.some((t) => t === accountType);

async function hydrateTransactions(rows: ClickhouseBuzzTransaction[], accountId: number) {
  const userIds = new Set<number>();
  for (const { fromAccountId, fromAccountType, toAccountId, toAccountType } of rows) {
    if (fromAccountId !== 0 && isUserAccount(fromAccountType)) userIds.add(fromAccountId);
    if (toAccountId !== 0 && isUserAccount(toAccountType)) userIds.add(toAccountId);
  }

  const users = userIds.size ? await getUsers({ ids: [...userIds] }) : [];
  const usersById = new Map(users.map((u) => [u.id, u]));

  return rows.map((row) => {
    const transaction = redactTransactionCounterparty({
      ...toSignedTransaction(row, accountId),
      bankable: row.bankable || null,
      fromUser: isUserAccount(row.fromAccountType) ? usersById.get(row.fromAccountId) : undefined,
      toUser: isUserAccount(row.toAccountType) ? usersById.get(row.toAccountId) : undefined,
    });
    return withBuzzTipAttribution(row.type, accountId, transaction);
  });
}

// A ClickHouse row as the account sees it: the list and the CSV export both start here.
function toSignedTransaction(row: ClickhouseBuzzTransaction, accountId: number) {
  return {
    date: new Date(`${row.date.replace(' ', 'T')}Z`),
    type: fromClickhouseTransactionType(row.type),
    // ClickHouse stores every amount as a positive magnitude; the direction
    // lives in which side of the transaction the account is on.
    amount: row.fromAccountId === accountId ? -row.amount : row.amount,
    fromAccountId: row.fromAccountId,
    toAccountId: row.toAccountId,
    fromAccountType: row.fromAccountType as BuzzAccountType,
    toAccountType: row.toAccountType as BuzzAccountType,
    description: row.description || null,
    details: parseDetails(row.details),
    externalTransactionId: row.externalTransactionId || null,
  };
}

// The busiest real account-month is ~575K rows (account 4882089, 2025-02, of
// 9.9M transactions all-time), so a calendar month is NOT a safe unit on its
// own. A slice over this is bisected in time rather than refused — density
// degrades gracefully instead of hitting a wall the user cannot act on, since
// narrowing a date range can never make a month smaller.
const MAX_SLICE_ROWS = 100_000;

// Below this a slice can't usefully be split further, so it is fetched whatever
// its size. A single second holding 100K transactions is not a real shape.
const MIN_SLICE_SECONDS = 1;

export async function countTransactionRows(params: TransactionQueryParams) {
  const [to, from] = await Promise.all([
    queryTransactionCount(buildBranchCountQuery({ ...params, direction: 'to' })),
    queryTransactionCount(buildBranchCountQuery({ ...params, direction: 'from' })),
  ]);

  return to + from;
}

// Yields the rows for [start, end] newest-first, bisecting until each fetched
// chunk is small enough to hold in memory. Counting first is cheap (~400ms even
// on the densest month) and projection-backed, so it costs far less than
// materializing a slice to discover it was too big.
async function* emitSliceRows(
  params: TransactionQueryParams,
  start: Dayjs,
  end: Dayjs
): AsyncGenerator<ClickhouseBuzzTransaction[]> {
  // Fetching with a bound is self-detecting: an unordered LIMIT keeps the
  // projection (measured 105ms / 32K rows read, versus 206ms / 89K unbounded),
  // so one query both answers "is this slice too dense?" and returns the rows
  // when it isn't. A separate count pre-pass would double the queries on every
  // slice to learn the same thing.
  const rows = await fetchTransactionBranches({
    ...params,
    start: start.toDate(),
    end: end.toDate(),
    ordered: false,
    limit: MAX_SLICE_ROWS + 1,
  });

  if (rows.length > MAX_SLICE_ROWS) {
    if (end.diff(start, 'second') > MIN_SLICE_SECONDS) {
      const mid = start.add(end.diff(start) / 2, 'millisecond');
      // Newer half first — the whole walk is descending.
      yield* emitSliceRows(params, mid.add(1, 'second'), end);
      yield* emitSliceRows(params, start, mid);
      return;
    }

    // Can't split an interval below a second, and the bounded fetch above is
    // truncated. Re-read it whole rather than emit a short slice: this is a
    // financial export, where a missing row is both invisible and wrong.
    // Unreachable in practice — the densest second on record holds 48 rows.
    const complete = await fetchTransactionBranches({
      ...params,
      start: start.toDate(),
      end: end.toDate(),
      ordered: false,
      limit: undefined,
    });

    if (complete.length) yield complete;
    return;
  }

  if (rows.length) yield rows;
}

// Walks the range one calendar month at a time, newest first. Each slice is
// fetched unordered so ClickHouse can use the byFromAccount / byToAccount
// projections, then sorted in-process. Slices are strictly ordered relative to
// one another, so concatenating them yields a globally descending sequence.
async function* walkTransactionSlices(params: TransactionQueryParams) {
  const rangeStart = dayjs(params.start);
  // The UI's default `end` is the end of the current month, so without this every
  // default export walks a wholly empty future slice and is charged for it.
  const rangeEnd = dayjs.min(dayjs(params.end), dayjs());
  // Seeded from the cursor rather than the range end: the cursor only filters
  // rows, so without this every deep page re-walks each earlier month and pays
  // two empty queries per month above it.
  const cursorDate = params.cursor
    ? dayjs(`${params.cursor.split('|')[0].replace(' ', 'T')}Z`)
    : null;
  let sliceEnd = cursorDate?.isValid() && cursorDate.isBefore(rangeEnd) ? cursorDate : rangeEnd;

  while (!sliceEnd.isBefore(rangeStart)) {
    const sliceStart = dayjs.max(sliceEnd.subtract(1, 'month'), rangeStart);

    yield* emitSliceRows(params, sliceStart, sliceEnd);
    if (sliceStart.isSame(rangeStart)) return;

    // Exclusive upper bound on the next slice so a transaction landing exactly
    // on the boundary second is never emitted twice.
    sliceEnd = sliceStart.subtract(1, 'second');
  }
}

export async function getUserBuzzTransactionsMulti({
  accountId,
  limit = 100,
  boughtBankable = false,
  ...input
}: GetUserBuzzTransactionsMultiSchema & { accountId: number; boughtBankable?: boolean }) {
  if (!clickhouse) throw throwBadRequestError('Transaction history is temporarily unavailable');

  assertValidTransactionRange(input);

  // An ORDER BY would cost the projection — 33M rows read per page view versus
  // ~54K — so pages are assembled from unordered slices instead. One extra row
  // tells us whether another page exists.
  const rows: ClickhouseBuzzTransaction[] = [];
  for await (const slice of walkTransactionSlices({
    accountId,
    ...input,
    withBankable: { boughtBankable },
  })) {
    for (const row of slice) rows.push(row);
    if (rows.length > limit) break;
  }

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];

  return {
    cursor: hasMore && last ? `${last.date}|${last.transactionId}` : null,
    transactions: await hydrateTransactions(page, accountId),
  };
}

const EXPORT_COLUMNS = [
  'date',
  'type',
  'amount',
  'accountType',
  'fromUser',
  'toUser',
  'description',
  'entityUrl',
  'externalTransactionId',
];

// The export's row is the signed transaction, which `createWorkflowRefundMerger` folds so a workflow's
// charge and refund leave as one net row, exactly as the transaction list shows them.
type ExportRow = ReturnType<typeof toSignedTransaction>;

// Resolved usernames carry across slices — a heavy account has orders of
// magnitude fewer counterparties than rows.
async function formatExportBatch(
  rows: ExportRow[],
  accountId: number,
  usernames: Map<number, string>
) {
  const missing = new Set<number>();
  for (const row of rows) {
    for (const [id, type] of [
      [row.fromAccountId, row.fromAccountType],
      [row.toAccountId, row.toAccountType],
    ] as const)
      if (id !== 0 && isUserAccount(type) && !usernames.has(id)) missing.add(id);
  }
  if (missing.size) {
    for (const user of await getUsers({ ids: [...missing] })) {
      if (user.username) usernames.set(user.id, user.username);
    }
  }

  const baseUrl = getBaseUrl();

  return toCsvRows(
    rows.map((row) => {
      const isDebit = row.fromAccountId === accountId;
      const { type } = row;
      const { url } = parseBuzzTransactionDetails(row.details, type);
      const entityUrl = !url ? '' : url.startsWith('http') ? url : `${baseUrl}${url}`;

      return [
        row.date.toISOString(),
        TransactionType[type],
        // Signed in `toSignedTransaction`; a folded workflow row carries its net here.
        row.amount,
        isDebit ? row.fromAccountType : row.toAccountType,
        counterpartyName(row.fromAccountId, row.fromAccountType, usernames),
        counterpartyName(row.toAccountId, row.toAccountType, usernames),
        row.description,
        entityUrl,
        redactTransactionCounterparty({ type, externalTransactionId: row.externalTransactionId })
          .externalTransactionId ?? '',
      ];
    })
  );
}

export function getTransactionExportFilename(input: ExportUserBuzzTransactionsSchema) {
  const range = [input.start, input.end].map((date) => toClickhouseDate(date).slice(0, 10));
  return `civitai-transactions_${input.accountTypes.join('-')}_${range.join('_')}.csv`;
}

// Yields CSV text incrementally so an export of any size costs a bounded amount
// of memory on both the pod and the client.
export async function* streamUserBuzzTransactionsCsv({
  accountId,
  ...input
}: ExportUserBuzzTransactionsSchema & { accountId: number }) {
  if (!clickhouse) throw throwBadRequestError('Transaction export is temporarily unavailable');

  assertValidTransactionRange(input);

  // The header row is held back until the first slice comes back. Yielding it
  // up front would commit the response headers before any query ran, which turns
  // the likeliest failure — ClickHouse unavailable on slice one — into an
  // unexplained aborted download instead of a readable error.
  const header = `${toCsv(EXPORT_COLUMNS, [])}\r\n`;
  const usernames = new Map<number, string>();
  let started = false;
  // A workflow's refund lands just after its charge, so the two can fall in different slices; the
  // merger holds the slice's oldest rows back until the next slice has been seen.
  const merger = createWorkflowRefundMerger<ExportRow>();

  for await (const rows of walkTransactionSlices({ ...input, accountId })) {
    const ready = merger.push(rows.map((row) => toSignedTransaction(row, accountId)));
    const body = ready.length ? await formatExportBatch(ready, accountId, usernames) : undefined;
    if (!started) {
      started = true;
      yield header;
    }
    if (body) yield `${body}\r\n`;
  }

  const rest = merger.flush();
  // Only a slice can fill the merger, so the header is already out when anything is left.
  if (rest.length) yield `${await formatExportBatch(rest, accountId, usernames)}\r\n`;

  // A range with no transactions still gets a well-formed, header-only file.
  if (!started) yield header;
}

function counterpartyName(accountId: number, accountType: string, usernames: Map<number, string>) {
  if (accountId === 0) return 'Civitai';
  if (!isUserAccount(accountType)) return '';
  return usernames.get(accountId) ?? `User ${accountId}`;
}

export async function createBuzzTransaction(
  {
    entityId,
    entityType,
    toAccountId,
    amount,
    details,
    insufficientFundsErrorMsg,
    ...payload
  }: CreateBuzzTransactionInput & {
    fromAccountId: number;
    fromAccountType?: BuzzAccountType;
    insufficientFundsErrorMsg?: string;
  },
  // Optional per-call overrides. Absent, the client's write defaults apply: no deadline (the call
  // waits for Buzz's answer), and a retry only when the request provably never left.
  opts?: BuzzWriteOptions
) {
  if (entityType && entityId && toAccountId === undefined) {
    const [{ userId } = { userId: undefined }] = await dbWrite.$queryRawUnsafe<
      [{ userId?: number }]
    >(`
        SELECT i."userId"
        FROM "${entityType}" i
        WHERE i.id = ${entityId}
      `);

    if (!userId) {
      throw throwBadRequestError('Entity not found');
    }

    toAccountId = userId;
  }

  if (toAccountId === undefined) {
    throw throwBadRequestError('No target account provided');
  }

  if (toAccountId === payload.fromAccountId) {
    throw throwBadRequestError('You cannot send Buzz to the same account');
  }

  if (amount <= 0) {
    throw throwBadRequestError('Invalid amount');
  }

  const account = !payload.fromAccountType
    ? await getUserBuzzAccountByAccountId(payload.fromAccountId)
    : await getUserBuzzAccountByAccountType(payload.fromAccountId, payload.fromAccountType);

  // 0 is the bank so technically, it always has funding.
  if (
    payload.fromAccountId !== 0 &&
    payload.fromAccountType !== 'creatorProgramBank' &&
    (account?.balance ?? 0) < amount
  ) {
    throw throwInsufficientFundsError(insufficientFundsErrorMsg);
  }

  // The package requires an id so a lost response can be looked up. A caller with a business
  // key passes one derived from it (and a retry of that caller reuses it); for one that does
  // not, this id is minted ONCE per call, before the client's own retries, so the client never
  // resends a write under a second id. It does not make a caller's own re-run idempotent.
  const externalTransactionId = payload.externalTransactionId || crypto.randomUUID();
  return postBuzzTransaction(
    { ...payload, entityId, entityType, toAccountId, amount, details, externalTransactionId },
    opts
  );
}

type PostBuzzTransactionInput = Omit<CreateBuzzTransactionInput, 'toAccountId'> & {
  fromAccountId: number;
  fromAccountType?: BuzzAccountType;
  toAccountId: number;
  externalTransactionId: string;
};

async function postBuzzTransaction(
  { entityId, entityType, details, externalTransactionId, ...payload }: PostBuzzTransactionInput,
  opts?: BuzzWriteOptions
) {
  const data = await buzzService.createTransaction(
    {
      ...payload,
      externalTransactionId,
      details: {
        ...(details ?? {}),
        entityId: entityId ?? details?.entityId,
        entityType: entityType ?? details?.entityType,
      },
    },
    opts
  );

  // The key it was filed under, so a caller can reconcile by it (`getTransactionByExternalId`).
  return { ...data, externalTransactionId };
}

/**
 * Resends a write under the same `externalTransactionId` after its first send ended with an
 * unknown outcome. The ledger keeps external ids unique: one it already holds is answered with
 * 200 and the EXISTING transaction's id, moving nothing (on a short balance too, since it checks
 * for a committed id before answering "insufficient funds"); one it does not hold is charged now,
 * once, and a first send still in flight then loses on the unique index. Either way one charge.
 *
 * No balance pre-check: the balance it would read may already reflect the first send's charge.
 * A 200 with a null id is the ledger's "insufficient funds" for an id it does not hold.
 */
export async function resendBuzzTransaction(input: PostBuzzTransactionInput) {
  return postBuzzTransaction(input);
}

export async function upsertBuzzTip({
  amount,
  entityId,
  entityType,
  fromAccountId,
  toAccountId,
  description,
  toAccountType,
}: Pick<CreateBuzzTransactionInput, 'amount' | 'toAccountId' | 'description' | 'toAccountType'> & {
  entityId: number;
  entityType: string;
  toAccountId: number;
  fromAccountId: number;
}) {
  // Store this action in the DB:
  const existingRecord = await dbWrite.buzzTip.findUnique({
    where: {
      entityType_entityId_fromUserId: {
        entityId,
        entityType,
        fromUserId: fromAccountId,
      },
    },
    select: {
      amount: true,
    },
  });

  if (existingRecord) {
    // Update it:
    await dbWrite.buzzTip.update({
      where: {
        entityType_entityId_fromUserId: {
          entityId,
          entityType,
          fromUserId: fromAccountId,
        },
      },
      data: {
        amount: existingRecord.amount + amount,
      },
    });
  } else {
    await dbWrite.buzzTip.create({
      data: {
        amount,
        entityId,
        entityType,
        toUserId: toAccountId,
        fromUserId: fromAccountId,
      },
    });
  }

  if (toAccountId !== 0) {
    const fromUser = await dbWrite.user.findUnique({
      where: { id: fromAccountId },
      select: { username: true },
    });

    await createNotification({
      type: 'tip-received',
      userId: toAccountId,
      category: NotificationCategory.Buzz,
      key: `tip-received:${crypto.randomUUID()}`,
      details: {
        amount: amount,
        user: fromUser?.username,
        fromUserId: fromAccountId,
        message: description,
        entityId,
        entityType,
        toAccountType,
      },
    });
  }
}

const MAX_RETRIES = 3;

export async function completeStripeBuzzTransaction({
  amount,
  stripePaymentIntentId,
  details,
  userId,
  // This is a safeguard in case for some reason something fails when getting
  // payment intent or buzz from another endpoint.
  retry = 0,
}: CompleteStripeBuzzPurchaseTransactionInput & { userId: number; retry?: number }): Promise<{
  transactionId: string;
}> {
  let stage = 'init';
  let rejected = false;
  try {
    const stripe = await getServerStripe();
    if (!stripe) {
      throw throwBadRequestError('Stripe not available');
    }

    stage = 'stripe.paymentIntents.retrieve';
    const paymentIntent = await stripe.paymentIntents.retrieve(stripePaymentIntentId, {
      expand: ['payment_method'],
    });

    if (!paymentIntent || paymentIntent.status !== 'succeeded') {
      throw throwBadRequestError('Payment intent not found');
    }

    const metadata: PaymentIntentMetadataSchema =
      paymentIntent.metadata as PaymentIntentMetadataSchema;

    // Credit what getPaymentIntent recorded on the intent, to the user it was created for.
    // getPaymentIntent charges buzzAmount / 10 in the currency's minor unit, whatever the currency.
    stage = 'verifyPurchase';
    const parsed = paymentIntentMetadataSchema.safeParse(paymentIntent.metadata);
    const rejection = !parsed.success
      ? 'not a buzz purchase'
      : parsed.data.userId !== Number(userId)
      ? 'user mismatch'
      : parsed.data.buzzAmount !== Number(amount)
      ? 'amount mismatch'
      : paymentIntent.amount * 10 !== parsed.data.buzzAmount
      ? 'charge mismatch'
      : null;
    if (rejection || !parsed.success) {
      rejected = true;
      logToAxiom(
        {
          name: 'buzz-purchase-completion-rejected',
          type: 'warning',
          reason: rejection,
          userId,
          stripePaymentIntentId,
          requestedAmount: amount,
        },
        'webhooks'
      );
      throw throwBadRequestError('Unable to complete this purchase');
    }
    const purchaseDetails = { ...parsed.data, stripePaymentIntentId };
    // The reprocess path passes raw string metadata; carry the parsed numbers from here on.
    amount = parsed.data.buzzAmount;
    userId = parsed.data.userId;

    if (metadata.transactionId) {
      // Avoid double down on buzz
      return { transactionId: metadata.transactionId };
    }

    stage = 'getMultipliersForUser';
    const { purchasesMultiplier } = await getMultipliersForUser(userId);

    stage = 'getBuzzBulkMultiplier';
    const { totalCustomBuzz, blueBuzzAdded, bulkBuzzMultiplier } = getBuzzBulkMultiplier({
      buzzAmount: amount,
      purchasesMultiplier,
    });
    const buzzAmount = totalCustomBuzz;

    stage = 'buzzApi.transaction';
    const data = (await buzzService.createTransaction({
      amount: buzzAmount,
      fromAccountId: 0,
      toAccountId: userId,
      toAccountType: coercePurchasedBuzzType(metadata.buzzType),
      type: TransactionType.Purchase,
      description: `Purchase of ${amount} Buzz via Stripe. ${
        purchasesMultiplier && purchasesMultiplier > 1
          ? 'Multiplier applied due to membership. '
          : ''
      }${
        bulkBuzzMultiplier > 1 ? 'Bulk purchase bonus applied. ' : ''
      }A total of ${numberWithCommas(buzzAmount)} Buzz was added to your account.`,
      details: purchaseDetails,
      externalTransactionId: paymentIntent.id,
    })) as { transactionId: string };

    // Write transactionId immediately so any subsequent failure lets the retry
    // path skip the main grant via the early-return above.
    stage = 'stripe.paymentIntents.update:transactionId';
    await stripe.paymentIntents.update(stripePaymentIntentId, {
      metadata: {
        transactionId: data.transactionId,
        buzzAmountWithMultiplier: buzzAmount,
        multiplier: purchasesMultiplier,
      },
    });

    // Sub-grants use per-grant metadata flags so retries skip already-completed
    // steps. Each flag is written immediately after its grant succeeds.
    if (blueBuzzAdded > 0 && !metadata.blueBuzzGranted) {
      stage = 'buzzApi.blueBuzzReward';
      await createBuzzTransaction({
        amount: blueBuzzAdded,
        fromAccountId: 0,
        toAccountId: userId,
        toAccountType: 'blue',
        externalTransactionId: `${paymentIntent.id}-bulk-reward`,
        type: TransactionType.Purchase,
        description: `A total of ${numberWithCommas(
          blueBuzzAdded
        )} Blue Buzz was added to your account for Bulk purchase.`,
        details: purchaseDetails,
      });
      stage = 'stripe.paymentIntents.update:blueBuzzGranted';
      await stripe.paymentIntents.update(stripePaymentIntentId, {
        metadata: { blueBuzzGranted: 'true' },
      });
    }

    if (bulkBuzzMultiplier > 1 && !metadata.cosmeticsGranted) {
      stage = 'cosmetic.grant';
      await grantCosmetics({
        userId,
        cosmeticIds: specialCosmeticRewards.bulkBuzzRewards,
      });
      stage = 'stripe.paymentIntents.update:cosmeticsGranted';
      await stripe.paymentIntents.update(stripePaymentIntentId, {
        metadata: { cosmeticsGranted: 'true' },
      });
    }

    // 2024-12-12: Deprecated
    // await eventEngine.processPurchase({
    //   userId,
    //   amount,
    // });

    return data;
  } catch (error) {
    const err = error as Error;
    if (rejected) throw error;
    const willRetry = retry < MAX_RETRIES;
    logToAxiom(
      {
        name: 'stripe-webhook',
        type: willRetry ? 'warning' : 'error',
        stage: `completeStripeBuzzTransaction:${stage}`,
        stripePaymentIntentId,
        userId,
        amount,
        buzzType: (details as any)?.buzzType,
        retry,
        maxRetries: MAX_RETRIES,
        willRetry,
        message: `completeStripeBuzzTransaction failed at ${stage}: ${err?.message ?? String(err)}`,
        error: err?.message ?? String(err),
        stack: err?.stack,
      },
      'webhooks'
    );

    if (willRetry) {
      return completeStripeBuzzTransaction({
        amount,
        stripePaymentIntentId,
        details,
        userId,
        retry: retry + 1,
      });
    }

    throw error;
  }
}

export async function refundTransaction(
  transactionId: string,
  description?: string,
  details?: MixedObject,
  // A refund made while holding a charge-key lock needs a deadline (refundUnlessRecorded).
  opts?: BuzzWriteOptions
) {
  return buzzService.refundTransaction(transactionId, { description, details }, opts);
}

/**
 * The bank (account 0) is a system ledger, not a balance-constrained account, so what it is
 * credited in is bookkeeping: it pays out in colours it was never credited in. Callers paying the
 * bank may omit the destination type and land here; callers paying a USER may not, because for
 * them the colour is the payout.
 */
const BANK_LEDGER_ACCOUNT_TYPE = 'yellow' satisfies BuzzAccountType;

type MultiAccountBuzzDestination =
  | { toAccountId: 0; toAccountType?: BuzzAccountType }
  | { toAccountId: number; toAccountType: BuzzAccountType };

export async function createMultiAccountBuzzTransaction(
  input: Omit<CreateMultiAccountBuzzTransactionInput, 'toAccountId' | 'toAccountType'> & {
    fromAccountId: number;
  } & MultiAccountBuzzDestination,
  opts?: BuzzWriteOptions
) {
  if (input.toAccountId !== 0 && !input.toAccountType)
    throw throwBadRequestError(
      `toAccountType is required when paying account ${input.toAccountId}; only the bank (account 0) may omit it`
    );

  const data = await buzzService.createMultiTransaction(
    { ...input, toAccountType: input.toAccountType ?? BANK_LEDGER_ACCOUNT_TYPE },
    opts
  );

  return createMultiAccountBuzzTransactionResponse.parse(data);
}

export async function refundMultiAccountTransaction(
  input: RefundMultiAccountTransactionInput,
  opts?: BuzzWriteOptions
) {
  const data = await buzzService.refundMultiTransaction(input, opts);

  return refundMultiAccountTransactionResponse.parse(data);
}

export async function previewMultiAccountTransaction(input: PreviewMultiAccountTransactionInput) {
  const { fromAccountId, fromAccountTypes, amount } = input;

  const data = await buzzService.previewMultiTransaction({
    fromAccountId,
    amount,
    fromAccountTypes,
  });

  return previewMultiAccountTransactionResponse.parse(data);
}

export async function getAccountSummary({
  accountIds,
  accountType = 'yellow',
  start,
  end,
  window,
}: {
  accountIds: number | number[];
  accountType?: BuzzSpendType;
  start?: Date;
  end?: Date;
  window?: 'hour' | 'day' | 'week' | 'month' | 'year';
}) {
  if (!Array.isArray(accountIds)) accountIds = [accountIds];

  const dataRaw = await buzzService.getAccountSummary(accountType, {
    query: { accountId: accountIds, descending: false, start, end, window },
  });

  return Object.fromEntries(
    Object.entries(dataRaw).map(([accountId, { data }]) => [
      parseInt(accountId),
      data.map((d) => ({ ...d, date: new Date(d.date) })),
    ])
  );
}

/**
 * Gets the top contributors for the specified account(s).
 *
 * @param accountIds - Single account ID or array of account IDs to get contributors for
 * @param accountType - Type of account (e.g., 'User'). Defaults to 'User'
 * @param start - Optional start date to filter contributions
 * @param end - Optional end date to filter contributions
 * @param limit - Maximum number of contributors to return. Defaults to 100
 * @param all - When true, contributedBalance will be the sum of all transactions for that user.
 *              The value can be negative if the user has received more from that account than what they put in.
 *              When false, only considers positive contributions. Defaults to false
 */
export async function getTopContributors({
  accountIds,
  accountType = 'yellow',
  start,
  end,
  limit = 100,
  all = false,
}: {
  accountIds: number | number[];
  accountType?: BuzzSpendType | 'creatorProgramBank' | 'creatorProgramBankGreen';
  start?: Date;
  end?: Date;
  limit?: number;
  all?: boolean;
}) {
  if (!Array.isArray(accountIds)) accountIds = [accountIds];

  const dataRaw = await buzzService.getContributors(accountType, {
    query: { accountId: accountIds, limit, start, end, all: all || undefined },
  });

  return Object.fromEntries(
    Object.entries(dataRaw).map(([accountId, contributors]) => [
      parseInt(accountId),
      contributors.map((d) => ({ userId: d.accountId, amount: d.contributedBalance })),
    ])
  );
}

export async function pingBuzzService() {
  return buzzService.ping();
}

type BuzzClaimRequest = { id: string; userId: number };
type BuzzClaimDetails = {
  title: string;
  description: string;
  amount: number;
  accountType: BuzzSpendType;
  useMultiplier?: boolean;
};
export type BuzzClaimResult =
  | {
      status: 'unavailable';
      details: BuzzClaimDetails;
      reason: string;
    }
  | { status: 'available'; details: BuzzClaimDetails; claimId: string }
  | { status: 'claimed'; details: BuzzClaimDetails; claimedAt: Date };

export async function getClaimStatus({ id, userId }: BuzzClaimRequest) {
  const claimable = await dbWrite.buzzClaim.findUnique({
    where: { key: id },
  });

  const details = {
    title: claimable?.title ?? 'Unknown',
    description: claimable?.description ?? 'Unknown',
    amount: claimable?.amount ?? 0,
    accountType: BuzzTypes.toClientType(
      (claimable?.accountType ?? 'User') as BuzzApiAccountType
    ) as BuzzSpendType,
    useMultiplier: claimable?.useMultiplier ?? false,
  } as BuzzClaimDetails;

  function unavailable(reason: string) {
    return {
      status: 'unavailable',
      reason,
      details,
    } as BuzzClaimResult;
  }

  if (!claimable) return unavailable(`We couldn't find this reward`);
  if (claimable.availableStart && claimable.availableStart > new Date())
    return unavailable('This reward is not available yet');
  if (claimable.availableEnd && claimable.availableEnd < new Date())
    return unavailable('This reward is no longer available');
  if (claimable.limit && claimable.claimed > claimable.limit)
    return unavailable("This reward has reached it's claim limit");

  const query = claimable.transactionIdQuery.replace('${userId}', userId.toString());
  let transactionId: string | undefined;
  try {
    const transactionIdRows = await dbWrite.$queryRawUnsafe<{ transactionId: string }[]>(query);
    if (transactionIdRows.length === 0) return unavailable('You are not eligible for this reward');
    transactionId = transactionIdRows[0].transactionId;
    if (transactionId === undefined) throw new Error('No transaction id');
  } catch (err) {
    return unavailable(`There was a problem checking your eligibility for this reward`);
  }

  const transaction = await getTransactionByExternalId(transactionId);
  if (transaction) {
    return {
      status: 'claimed',
      details,
      claimedAt: transaction.date,
    } as BuzzClaimResult;
  }

  return {
    status: 'available',
    details,
    claimId: transactionId,
  } as BuzzClaimResult;
}

export async function claimBuzz({ id, userId }: BuzzClaimRequest) {
  const claimStatus = await getClaimStatus({ id, userId });
  if (claimStatus.status !== 'available') return claimStatus;

  const { rewardsMultiplier } = await getMultipliersForUser(userId);

  const priorTransaction = await getTransactionByExternalId(claimStatus.claimId);
  if (priorTransaction) {
    return {
      status: 'claimed',
      details: claimStatus.details,
      claimedAt: priorTransaction.date,
    } as BuzzClaimResult;
  }

  // Update the claim count
  await dbWrite.$executeRaw`
    UPDATE "BuzzClaim"
    SET claimed = claimed + 1
    WHERE key = ${id}
  `;

  // Create the transaction
  await createBuzzTransaction({
    amount: claimStatus.details.useMultiplier
      ? Math.ceil(claimStatus.details.amount * clampRewardMultiplier(rewardsMultiplier))
      : claimStatus.details.amount,
    externalTransactionId: claimStatus.claimId,
    fromAccountId: 0,
    toAccountId: userId,
    type: TransactionType.Reward,
    description: `Claimed reward: ${claimStatus.details.title}. ${
      claimStatus.details.useMultiplier
        ? `Original amount: ${claimStatus.details.amount}. Multiplier: ${rewardsMultiplier}x`
        : ''
    }`,
    toAccountType: claimStatus.details.accountType ?? 'user',
  });

  return {
    status: 'claimed',
    details: claimStatus.details,
    claimedAt: new Date(),
  } as BuzzClaimResult;
}

type EarnPotential = {
  users: number;
  jobs: number;
  avg_job_cost: number;
  avg_ownership: number;
  total_comp: number;
  total_tips: number;
  total: number;
};
const CREATOR_COMP_PERCENT = 0.25;
const TIP_PERCENT = 0.25;

export async function getEarnPotential({ userId, username }: GetEarnPotentialSchema) {
  if (!clickhouse) return;
  if (!userId && !username) return;
  if (!userId && username) {
    const user = await getUserByUsername({ username, select: { id: true } });
    if (!user) return;
    userId = user.id;
  }

  const [potential] = await clickhouse.$query<EarnPotential>`
    WITH user_resources AS (
      SELECT
        mv.id as id,
        m.type = 'Checkpoint' as is_base_model
      FROM civitai_pg.Model m
      JOIN civitai_pg.ModelVersion mv ON mv.modelId = m.id
      WHERE m.userId = ${userId}
    ), resource_jobs AS (
      SELECT
        arrayJoin(resourcesUsed) AS modelVersionId, createdAt, cost as jobCost, jobId, userId
      FROM orchestration.jobs
      WHERE jobType IN ('TextToImageV2', 'TextToImage', 'Comfy')
        AND arrayExists(x -> x IN (SELECT id FROM user_resources), resourcesUsed)
        AND createdAt > subtractDays(now(), 30)
        AND modelVersionId NOT IN (250708, 250712, 106916) -- Exclude models that are not eligible for compensation
    ), resource_ownership AS (
      SELECT
        rj.*,
        rj.modelVersionId IN (SELECT id FROM user_resources WHERE is_base_model) as isBaseModel,
        rj.modelVersionId IN (SELECT id FROM user_resources) as isOwner
      FROM resource_jobs rj
    ), data AS (
      SELECT
        jobId,
        userId,
        CEIL(MAX(jobCost)) as job_cost,
        job_cost * ${CREATOR_COMP_PERCENT} as creator_comp,
        CEIL(job_cost * ${TIP_PERCENT}) as full_tip,
        count(modelVersionId) as resource_count,
        countIf(isOwner) as owned_resource_count,
        owned_resource_count/resource_count as owned_ratio,
        full_tip * owned_ratio as tip,
        creator_comp * if(MAX(isBaseModel) = 1, 0.25, 0) as base_model_comp,
        creator_comp * 0.75 * owned_ratio as resource_comp,
        if(MAX(isBaseModel) = 1, 0.25, 0) + 0.75 * owned_ratio as full_ratio,
        base_model_comp + resource_comp as total_comp,
        total_comp + tip as total
      FROM resource_ownership
      GROUP BY jobId, userId
    )
    SELECT
      uniq(userId) as users,
      count(jobId) as jobs,
      if(isNaN(avg(job_cost)), 0, avg(job_cost)) as avg_job_cost,
      if(isNaN(avg(full_ratio)), 0, avg(full_ratio)) as avg_ownership,
      floor(SUM(total_comp)) as total_comp,
      floor(SUM(tip)) as total_tips,
      floor(SUM(total)) as total
    FROM data;
  `;

  return potential;
}

const earnedCache = createCachedObject<{ id: number; earned: number }>({
  key: REDIS_KEYS.BUZZ.EARNED,
  idKey: 'id',
  lookupFn: async (ids) => {
    if (ids.length === 0 || !clickhouse) return {};

    const results = await clickhouse.$query<{ id: number; earned: number }>`
      SELECT
        toAccountId as id,
        SUM(amount) as earned
      FROM buzzTransactions
      WHERE (
        (type IN ('compensation')) -- Generation
        OR (type = 'purchase' AND fromAccountId != 0) -- Early Access
      )
      AND toAccountType IN (${buzzBankTypesSql})
      AND toAccountId IN (${ids})
      AND toStartOfMonth(date) = toStartOfMonth(subtractMonths(now(), 1))
      GROUP BY toAccountId;
    `;

    return Object.fromEntries(results.map((r) => [r.id, { id: r.id, earned: Number(r.earned) }]));
  },
  ttl: CacheTTL.day,
});

export async function getPoolForecast({ userId, username }: GetEarnPotentialSchema) {
  if (!clickhouse) return;
  if (!userId && !username) return;
  if (!userId && username) {
    const user = await getUserByUsername({ username, select: { id: true } });
    if (!user) return;
    userId = user.id;
  }
  if (!userId) return;

  const poolSize = await fetchThroughCache(
    REDIS_KEYS.BUZZ.POTENTIAL_POOL,
    async () => {
      const results = await clickhouse!.$query<{ balance: number }>`
        SELECT
          SUM(amount) AS balance
        FROM buzzTransactions
        WHERE toAccountType IN (${buzzBankTypesSql})
        AND (
          (type IN ('compensation')) -- Generation
          OR (type = 'purchase' AND fromAccountId != 0) -- Early Access
        )
        AND toAccountId != 0
        AND toStartOfMonth(date) = toStartOfMonth(subtractMonths(now(), 1));
    `;
      if (!results.length) return 135000000;
      return results[0].balance;
    },
    { ttl: CacheTTL.day }
  );

  const poolValue = await fetchThroughCache(
    REDIS_KEYS.BUZZ.POTENTIAL_POOL_VALUE,
    async () => {
      const results = await clickhouse!.$query<{ balance: number }>`
        SELECT
            SUM(amount) / 1000 AS balance
        FROM buzzTransactions
        WHERE toAccountType IN (${buzzBankTypesSql})
        AND type = 'purchase'
        AND fromAccountId = 0
        AND externalTransactionId NOT LIKE 'renewalBonus:%'
        AND toStartOfMonth(date) = toStartOfMonth(subtractMonths(now(), 1));
      `;
      if (!results.length || !env.CREATOR_POOL_TAXES || !env.CREATOR_POOL_PORTION) return 35000;
      const gross = results[0].balance;
      const taxesAndFees = gross * (env.CREATOR_POOL_TAXES / 100);
      const poolValue = (gross - taxesAndFees) * (env.CREATOR_POOL_PORTION / 100);
      return poolValue;
    },
    { ttl: CacheTTL.day }
  );

  const results = await earnedCache.fetch(userId);

  return {
    poolSize,
    poolValue,
    earned: results[userId]?.earned ?? 0,
  };
}

type Row = {
  modelVersionId: number;
  date: Date;
  accountType: string;
  total: number;
};

// Cash spellings seen in orchestration.resourceCompensations for licenseFee rows; the table also carries the
// lower-cased variants elsewhere, so both are listed.
const CASH_ACCOUNT_TYPES_SQL = "'CashSettled', 'cashSettled', 'CashPending', 'cashPending'";

// Compensation is everything that is neither a license fee, a tip nor platform revenue, so one-off sources
// such as `compensation_recovered_20260507` stay in it. Tips are generator-chosen, so they get their own tab.
const COMPENSATION_SOURCE_SQL: Record<CompensationSource, string> = {
  compensation: `NOT IN ('licenseFee', 'tip', ${PLATFORM_REVENUE_SOURCES_SQL})`,
  licenseFee: "= 'licenseFee'",
  tip: "= 'tip'",
};

export const getDailyCompensationRewardByUser = async ({
  userId,
  date = new Date(),
  accountType,
  source = 'compensation',
}: GetDailyBuzzCompensationInput) => {
  const modelVersions = await dbRead.modelVersion.findMany({
    where: { model: { userId }, status: 'Published' },
    select: {
      id: true,
      name: true,
      model: { select: { name: true } },
    },
  });

  const hasPublishedResources = modelVersions.length > 0;
  if (!clickhouse || !modelVersions.length) return { resources: [], hasPublishedResources };
  // Capture the narrowed (non-undefined) client so the read closure below keeps the
  // type guard — TS doesn't propagate the `!clickhouse` narrowing into a callback.
  const ch = clickhouse;

  const minDate = dayjs.utc(date).startOf('day').startOf('month').toDate();
  const maxDate = dayjs.utc(date).endOf('day').endOf('month').toDate();

  const versionIds = modelVersions.map((v) => v.id);
  // A transient ClickHouse connection blip in this read (e.g. `socket hang up`) is a
  // retryable dependency outage, not a query fault — map it to a retryable 503 (so the
  // client backs off + retries) instead of the whole compensation query 500ing. A real
  // query/schema fault (non-connection CH error) still surfaces raw. Same class as the
  // #3064 New Order counter fix / #2978 / #3049.
  const generationData = await runClickHouseRead(
    () => ch.$query<Row>`
      SELECT
        date,
        modelVersionId,
        accountType,
        SUM(FLOOR(amount))::int AS total
      FROM orchestration.resourceCompensations
      WHERE date BETWEEN ${minDate} AND ${maxDate}
        AND modelVersionId IN (${versionIds})
        AND amount > 0
        AND source ${COMPENSATION_SOURCE_SQL[source]}
        -- We do this weird conversion here because the DB sometimes has Yellow and sometimes User. Yellow being the alias for User.
        -- License fees can also settle to CASH, which the caller renders in its own panel rather than under the
        -- buzz selector — so cash rows bypass the filter. The buzz rows must not: summing yellow+blue+green under
        -- a control that says "Yellow" made the chart disagree with the yellow transaction list by exactly the
        -- blue+green amount, which reads as missing payouts.
        AND ${
          accountType
            ? `(accountType IN ('${BuzzTypes.toApiType(accountType)}', '${toPascalCase(
                accountType
              )}')${
                source === 'licenseFee' ? ` OR accountType IN (${CASH_ACCOUNT_TYPES_SQL})` : ''
              })`
            : '1=1'
        }
      GROUP BY modelVersionId, accountType, date
      ORDER BY date DESC, total DESC
    `,
    {
      path: 'buzz-compensation',
      message: 'Daily Buzz compensation is temporarily unavailable, please retry.',
    }
  );

  if (!generationData.length) return { resources: [], hasPublishedResources };

  // cashData totals are in pennies — CH stores cashSettled amounts in
  // tenths-of-a-penny, so divide by 10.
  const resources = modelVersions
    .map(({ model, ...version }) => {
      const versionRows = generationData.filter((x) => x.modelVersionId === version.id);
      const buzzByDate = new Map<string, number>();
      const cashByDate = new Map<string, number>();
      for (const row of versionRows) {
        const day = dayjs(row.date).format('YYYY-MM-DD');
        if (CASH_SETTLED_ALIASES.has(row.accountType)) {
          cashByDate.set(day, (cashByDate.get(day) ?? 0) + Math.floor(row.total / 10));
        } else {
          buzzByDate.set(day, (buzzByDate.get(day) ?? 0) + row.total);
        }
      }
      const data = Array.from(buzzByDate.entries()).map(([createdAt, total]) => ({
        createdAt,
        total,
      }));
      const cashData = Array.from(cashByDate.entries()).map(([createdAt, total]) => ({
        createdAt,
        total,
      }));
      const totalSum = data.reduce((acc, x) => acc + x.total, 0);
      const cashCents = cashData.reduce((acc, x) => acc + x.total, 0);
      return {
        ...version,
        modelName: model.name,
        data,
        cashData,
        totalSum,
        cashCents,
      };
    })
    .filter((v) => v.data.length > 0 || v.cashCents > 0)
    .sort((a, b) => b.totalSum + b.cashCents - (a.totalSum + a.cashCents));

  return { resources, hasPublishedResources };
};

export async function claimWatchedAdReward({
  key,
  userId,
  ip,
}: ClaimWatchedAdRewardInput & { userId: number; ip?: string }) {
  throw new Error('claimWatchedAdReward not implemented');
  // const rewardDetails = await adWatchedReward.getUserRewardDetails(userId);
  // if (!rewardDetails) return false;

  // const awardedPercent =
  //   rewardDetails.cap && rewardDetails.awarded !== -1
  //     ? rewardDetails.awarded / rewardDetails.cap
  //     : 0;
  // if (awardedPercent >= 1) return false;

  // const token = generateSecretHash(key);
  // const match = await dbRead.adToken.findFirst({
  //   where: { token, userId },
  //   select: { expiresAt: true, createdAt: true },
  // });
  // // if token doesn't exist or is expired, it's invalid
  // if (!match || (match.expiresAt && match.expiresAt < new Date())) return false;

  // // if token was created less than 15 seconds ago, it's invalid
  // const now = new Date();
  // if (now.getTime() - match.createdAt.getTime() < 15000) return false;

  // // await adWatchedReward.apply({ token, userId }, ip);
  // await dbWrite.adToken.update({
  //   where: { token },
  //   data: { expiresAt: new Date() },
  // });

  // return true;
}

type TransactionsReportWindow = GetTransactionsReportSchema['window'];

// Cash-out plumbing, excluded from BOTH sides of the chart. At creator volume one of these bars is
// thousands of times the tallest other one, so the axis scales to it and every other bar renders under
// a pixel; measured over the 89 creators who cashed out in a 30-day window, tallest bar over median
// day falls 39.5x -> 4.1x once they are out.
//
// Which side each type lands on, over 180 days of production rows:
//   bank        yellow/green -> creatorProgramBank   the Spent bar. 2,174 rows, max 10,477,563.
//   extract     creatorProgramBank -> yellow/green   the GAINED bar. 79 rows, max 500,000.
//   withdrawal  cashSettled -> yellow, toAccountId 0  neither, inside any window this chart can
//               render today. Kept because the type has credited a creator's yellow out of the
//               program bank as recently as 2025-08-07 (8 rows, max 5,233,644) and debited it
//               directly until 2025-02-27 — both shapes land on a bar when they occur.
//
// So the gained branch is not defence-in-depth — `extract` reaches it and nothing else would remove
// it. Nothing legitimate is lost there: an `extract` credit is the creator's own banked Buzz coming
// back, the mirror of the `bank` debit already excluded on the other side.
//
// A `purchase` credit is deliberately NOT here. It is much larger than `extract` (max 3,549,405) but
// it is buzz the creator bought or was sold — a real gain on a gained/spent chart, and for a creator
// selling access it is their revenue.
const CHART_EXCLUDED_TYPES = [
  TransactionType.Bank,
  TransactionType.Withdrawal,
  TransactionType.Extract,
];

const REPORT_BUCKET_SQL: Record<TransactionsReportWindow, string> = {
  hour: 'toStartOfHour(date)',
  day: 'toDate(date)',
  week: 'toMonday(date)',
  month: 'toStartOfMonth(date)',
};

// The ClickHouse form of how `buzz-transaction-display.ts` recognises a workflow refund, built from
// its constants: a Refund credit whose `details.workflowId` is a non-empty STRING, as
// `detailsWorkflowId` requires. The JSONType test is load-bearing: JSONExtractString alone answers
// '123' for `{"workflowId":123}` and 'true' for a boolean, which the row pairing rejects. A missing
// key and unparseable details both read as JSONType 'Null'. The branch this is used in already pins
// the account and currency.
//
// Cheap conditions first, so ClickHouse's short-circuit evaluation of AND can skip parsing `details` on
// every credit that is not a positive refund. Debits never reach it.
const REPORT_WORKFLOW_REFUND_SQL = `(${clickhouseTransactionTypePredicate(
  WORKFLOW_REFUND_TYPE
)} AND amount > 0 AND JSONType(details, '${WORKFLOW_ID_DETAILS_KEY}') = 'String' AND JSONExtractString(details, '${WORKFLOW_ID_DETAILS_KEY}') != '')`;

// Buckets are UTC on both sides: the `date` column is written UTC and `toClickhouseDate` compares in
// UTC, so a local-calendar bucket sequence would key off by the host's offset and every bucket would
// read zero.
function reportBucketStart(value: Dayjs, window: TransactionsReportWindow) {
  switch (window) {
    case 'hour':
      return value.startOf('hour');
    case 'day':
      return value.startOf('day');
    // ClickHouse `toMonday`. dayjs `startOf('week')` is locale-dependent and lands on Sunday here.
    case 'week':
      return value.startOf('day').subtract((value.day() + 6) % 7, 'day');
    case 'month':
      return value.startOf('month');
  }
}

// The query returns raw per-bucket sums: credits split into workflow refunds and everything else, and
// debits. `netReportBucket` turns them into the chart's spent and gained, so a workflow refund is
// netted against spending on its own date and neither bar goes negative. Refunds are not re-dated onto
// their charge's bucket: that costs far more memory in this query. Credits are read once.
function buildTransactionsReportQuery({
  userId,
  accountType,
  window,
  start,
  end,
}: {
  userId: number;
  accountType: BuzzSpendType;
  window: TransactionsReportWindow;
  start: Date;
  end: Date;
}) {
  const bucket = REPORT_BUCKET_SQL[window];
  const excluded = clickhouseTransactionTypeExclusionPredicate(CHART_EXCLUDED_TYPES);
  const range = `date >= '${toClickhouseDate(start)}' AND date < '${toClickhouseDate(end)}'`;

  return `
    SELECT bucket, sum(other) AS other, sum(refunds) AS refunds, sum(debits) AS debits
    FROM (
      SELECT ${bucket} AS bucket, ${REPORT_WORKFLOW_REFUND_SQL} AS workflowRefund,
        if(workflowRefund, 0, amount) AS other, if(workflowRefund, amount, 0) AS refunds,
        0 AS debits
      FROM buzzTransactions
      WHERE toAccountId = ${userId} AND toAccountType = '${accountType}' AND ${range}
        AND ${excluded}
      UNION ALL
      SELECT ${bucket} AS bucket, 0 AS workflowRefund, 0 AS other, 0 AS refunds, amount AS debits
      FROM buzzTransactions
      WHERE fromAccountId = ${userId} AND fromAccountType = '${accountType}' AND ${range}
        AND ${excluded}
    )
    GROUP BY bucket
  `;
}

// ClickHouse answers 64-bit sums as strings; `netReportBucket` reads either.
type ClickhouseReportBucket = ReportBucketSums & { bucket: string };

export async function getTransactionsReport({
  userId,
  ...input
}: GetTransactionsReportSchema & { userId: number }) {
  const window = input.window;
  const accountType = input.accountType ?? 'yellow';

  // The range is derived from the bucket sequence rather than the other way round. The chart keys each
  // dataset by a `MMM-DD` label, so two buckets that format alike overwrite each other: a 12-month
  // window started a calendar year back spans THIRTEEN months, and its first and last both render as
  // `Aug-01`. Counting back whole buckets from the last one keeps every label distinct and stops the
  // first bucket being a partial period drawn as a whole one. `week` is pinned at the WIDEST the old
  // calendar subtraction reached: that varied 5 or 6 by weekday and month length (5 on 790 of 1,200
  // enumerated days, 6 on the rest), and a window whose length depends on today's date is worse than
  // either number.
  const lastBucket = reportBucketStart(dayjs.utc(), window);
  const firstBucket =
    window === 'hour'
      ? lastBucket.startOf('day')
      : window === 'day'
      ? lastBucket.subtract(7, 'day')
      : window === 'week'
      ? lastBucket.subtract(5, 'week')
      : lastBucket.subtract(11, 'month');
  // End date is always the start of the next day
  const endDate = dayjs().add(1, 'day').startOf('day');

  // The buzz service's report endpoint answers with pre-aggregated spent/gained per bucket and carries
  // no transaction type, so the cash-out exclusion cannot be expressed against it. It stays the
  // fallback for both ways ClickHouse can be unavailable — unconfigured, or the query failing — because
  // it degrades to showing the cash-out, which is what the chart did before this. Throwing instead
  // leaves the client rendering "no data on the provided timeframe" over a creator's real activity.
  const fallback = async () => {
    try {
      const data = await buzzService.getUserTransactionsReport(userId, {
        accountType,
        window,
        start: firstBucket.toDate(),
        end: endDate.toDate(),
      });

      return getTransactionsReportResultSchema.parse(data);
    } catch (error) {
      // `mapError` already turns every buzz-service HTTP status into a TRPCError carrying the
      // BuzzApiError as `cause`. Re-wrapping one would relabel a 404 as a 500 — counting it in the
      // 5xx SLO, and burying the status a level deeper than `getBuzzApiStatus` looks.
      if (error instanceof TRPCError) throw error;

      // What is left is transport-level: refused, aborted, DNS. The handler's own try/catch cannot
      // wrap it, being synchronous around an async call, so it would reach the client raw.
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Could not load the Buzz report right now. Please try again shortly.',
        cause: error,
      });
    }
  };

  if (!clickhouse) return fallback();

  const rows = await queryTransactionsReport(
    buildTransactionsReportQuery({
      userId,
      accountType,
      window,
      start: firstBucket.toDate(),
      end: endDate.toDate(),
    })
  );

  if (!rows) return fallback();

  const totals = new Map(
    rows.map((row) => [reportBucketStart(dayjs.utc(row.bucket), window).valueOf(), row])
  );

  // Every bucket in the range is emitted whether it has rows or not. The chart draws one bar per
  // returned bucket, so dropping the empty ones would silently shorten the axis instead of showing a
  // quiet day, and an account with no activity at all would render as a broken chart rather than a
  // flat one.
  const report: GetTransactionsReportResultSchema = [];
  let cursor = firstBucket;
  while (!cursor.isAfter(lastBucket)) {
    const next = cursor.add(1, window);
    const row = totals.get(cursor.valueOf());
    report.push({
      date: cursor.format('YYYY-MM-DDTHH:mm:ss'),
      start: cursor.format('YYYY-MM-DDTHH:mm:ss'),
      end: next.format('YYYY-MM-DDTHH:mm:ss'),
      accounts: [
        {
          accountType,
          ...netReportBucket(row ?? { other: 0, refunds: 0, debits: 0 }),
        },
      ],
    });
    cursor = next;
  }

  return report;
}

// Returns undefined rather than throwing so the caller can fall back to the buzz service. An empty
// array is a real answer here — a creator with no activity in the window — so the two cannot share a
// value.
//
// The trade this makes: a ClickHouse outage silently reverts the chart to its pre-exclusion behaviour
// — the cash-out bar returns and the page looks normal. That is deliberate (a working chart beats an
// error), and it means the ONLY signal is this log line. Alert on it rather than on the UI.
async function queryTransactionsReport(query: string) {
  try {
    return await clickhouse!.$query<ClickhouseReportBucket>(query);
  } catch (error) {
    logToAxiom({
      name: 'buzz-transactions-report',
      type: 'error',
      message: (error as Error).message,
      stack: (error as Error).stack,
    });

    return undefined;
  }
}

export async function getCounterPartyBuzzTransactions({
  accountId,
  accountType,
  counterPartyAccountId,
  counterPartyAccountType,
}: GetBuzzMovementsBetweenAccounts) {
  return withRetries(
    async () => {
      // if (isProd) logToAxiom({ type: 'buzz', id: accountId }, 'connection-testing').catch();

      return buzzService.getCounterparties<GetBuzzMovementsBetweenAccountsResponse>(accountId, {
        accountType,
        query: {
          accountId: counterPartyAccountId,
          accountType: counterPartyAccountType ?? 'yellow',
        },
      });
    },
    3,
    1500
  );
}

const providerDisplayNames: Record<string, string> = {
  nowpayments: 'NOWPayments',
  coinbase: 'Coinbase',
  emerchantpay: 'EmerchantPay',
};

export const grantBuzzPurchase = async ({
  amount,
  userId,
  externalTransactionId,
  description,
  accountType,
  provider,
  ...data
}: {
  amount: number;
  userId: number;
  externalTransactionId: string;
  description?: string;
  accountType?: BuzzAccountType;
  provider?: string;
} & MixedObject) => {
  const { purchasesMultiplier } = await getMultipliersForUser(userId);
  const { blueBuzzAdded, totalCustomBuzz, bulkBuzzMultiplier } = getBuzzBulkMultiplier({
    buzzAmount: amount,
    purchasesMultiplier,
  });

  const displayProvider = provider ? providerDisplayNames[provider] ?? provider : undefined;

  // Give user the buzz assuming it hasn't been given
  const { transactionId } = await createBuzzTransaction({
    fromAccountId: 0,
    toAccountId: userId,
    toAccountType: accountType ?? 'yellow',
    amount: totalCustomBuzz,
    type: TransactionType.Purchase,
    externalTransactionId,
    description:
      description ??
      `Purchase of ${numberWithCommas(amount)} Buzz${
        displayProvider ? ` via ${displayProvider}` : ''
      }. ${
        purchasesMultiplier && purchasesMultiplier > 1
          ? 'Multiplier applied due to membership. '
          : ''
      }A total of ${numberWithCommas(totalCustomBuzz)} Buzz was added to your account.`,
    details: {
      ...data,
    },
  });

  if (!transactionId) {
    throw new Error('Failed to create Buzz transaction');
  }

  if (blueBuzzAdded > 0) {
    await createBuzzTransaction({
      amount: blueBuzzAdded,
      fromAccountId: 0,
      toAccountId: userId,
      toAccountType: 'blue',
      externalTransactionId: `${transactionId}-bulk-reward`,
      type: TransactionType.Purchase,
      description: `A total of ${numberWithCommas(
        blueBuzzAdded
      )} Blue Buzz was added to your account for Bulk purchase.`,
      details: {
        ...data,
      },
    });
  }

  if (bulkBuzzMultiplier > 1) {
    const cosmeticIds = specialCosmeticRewards.bulkBuzzRewards;
    await grantCosmetics({
      userId,
      cosmeticIds,
    });
  }

  return transactionId;
};

export async function getMultiAccountTransactionsByPrefix(
  externalTransactionIdPrefix: string,
  opts?: BuzzReadOptions
) {
  const data = await buzzService.listMultiTransactions({ externalTransactionIdPrefix }, opts);

  return data.map((item) => ({
    ...item,
    accountType: BuzzTypes.toClientType(item.accountType),
  }));
}

export async function getAccountsBalances({
  accountIds,
  accountTypes,
}: {
  accountIds: number[];
  accountTypes: BuzzAccountType[];
}) {
  if (accountIds.length === 0) return [];
  if (accountTypes.length === 0) return [];

  const data = await buzzService.getAccountBalances({
    accountId: accountIds,
    accountType: accountTypes,
  });

  return data.map((item) => ({
    ...item,
    accountType: BuzzTypes.toClientType(item.accountType),
  }));
}
