import type { BuzzReadOptions } from '@civitai/buzz';
import { dbRead } from '~/server/db/client';
import { dbKV } from '~/server/db/db-helpers';
import nowpaymentsCaller from '~/server/http/nowpayments/nowpayments.caller';
import { logToAxiom } from '~/server/logging/client';
import { getTransactionByExternalId } from '~/server/services/buzz.service';
import { manualPayinCreditExternalId } from '~/server/services/nowpayments-settle-decision';
import type { LedgerCheckReport } from '~/server/email/templates/openCryptoDepositDigest.email';
import { limitConcurrency } from '~/server/utils/concurrency-helpers';
import dayjs from '~/shared/utils/dayjs';

/**
 * Deposits marked credited with no Buzz transaction, whose lookup failed, or that the time
 * budget left unchecked, as `{ id, since }`. Re-checked every run until a crediting transaction appears, the row stops
 * being marked credited, or the entry is LEDGER_MISSING_TTL_DAYS old. Support may add a bare id.
 */
export const WATCH_LEDGER_MISSING_KEY = 'nowpayments:watch-ledger-missing';
/** Overlaps the daily run, so one missed run leaves no gap. */
const WINDOW_HOURS = 48;
/** Most window rows checked per run; the list has its own cap of the same size. */
const CAP = 2000;
/** Failed-lookup ids named in the digest; the rest are counted. */
const FAILED_IDS_SHOWN = 50;
/** Skips rows credited moments ago, which a lagging ledger read could miss. */
const SETTLE_MINUTES = 10;
/** Keeps the list, and the digest it feeds, from growing without end. */
const LEDGER_MISSING_TTL_DAYS = 14;
/** Bounded so a Buzz outage cannot hold the job past its lock. */
const READ_OPTIONS: BuzzReadOptions = { retries: 1, timeoutMs: 10_000 };
/** No new lookup starts after this; the rest wait for the next run. */
const BUDGET_MS = 20 * 60 * 1000;
const CONCURRENCY = 5;

/** Desk credits for a below-minimum deposit; written by the NowPayments desk, not this repo. */
const goodwillCreditExternalId = (paymentId: number) => `np-goodwill-${paymentId}`;

export type LedgerWatchDeps = {
  /** Read only: the Buzz ledger by external id. */
  findTransaction: (externalId: string) => Promise<unknown>;
  getPaymentStatus: (paymentId: number) => Promise<{ payin_hash?: string | null } | null>;
  kv: {
    get: (key: string) => Promise<unknown>;
    set: (key: string, value: unknown) => Promise<void>;
  };
  now: () => Date;
};

const defaultDeps: LedgerWatchDeps = {
  findTransaction: (externalId) => getTransactionByExternalId(externalId, READ_OPTIONS),
  getPaymentStatus: (paymentId) => nowpaymentsCaller.getPaymentStatus(paymentId),
  kv: {
    get: (key) => dbKV.get<unknown>(key, []),
    set: async (key, value) => {
      await dbKV.set(key, value);
    },
  },
  now: () => new Date(),
};

type Entry = { id: number; since: string };
type LedgerState = 'present' | 'missing' | 'lookup_failed' | 'not_checked';

const log = (type: 'info' | 'warning' | 'error', message: string, extra: object = {}) =>
  logToAxiom({ name: 'nowpayments-ledger-watch', type, message, payload: extra });

/** A bare id (number or digit string, as support types it) is first seen now. */
const toEntry = (raw: unknown, now: string): Entry | null => {
  const asId = (v: unknown) => {
    const n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : v;
    return Number.isSafeInteger(n) && (n as number) > 0 ? (n as number) : null;
  };
  if (raw && typeof raw === 'object' && 'id' in raw) {
    const id = asId((raw as { id: unknown }).id);
    const since = (raw as { since?: unknown }).since;
    return id
      ? { id, since: typeof since === 'string' && dayjs(since).isValid() ? since : now }
      : null;
  }
  const id = asId(raw);
  return id ? { id, since: now } : null;
};

/** Deduped by id, keeping the earliest since. null when the list cannot be read. */
const parseList = (value: unknown, now: string): Map<number, Entry> | null => {
  if (value == null) return new Map();
  if (!Array.isArray(value)) return null;
  const entries = new Map<number, Entry>();
  for (const raw of value) {
    const e = toEntry(raw, now);
    if (!e) continue;
    const prev = entries.get(e.id);
    if (!prev || e.since < prev.since) entries.set(e.id, e);
  }
  return entries;
};

const readList = async (deps: LedgerWatchDeps, now: string) => {
  try {
    const list = parseList(await deps.kv.get(WATCH_LEDGER_MISSING_KEY), now);
    if (!list) log('error', 'Ledger watch list is not an array; ignored');
    return list;
  } catch (e) {
    log('error', 'Ledger watch list unreadable', {
      error: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
};

/** Read only. A Buzz or NowPayments error is lookup_failed, never missing. */
const ledgerState = async (deps: LedgerWatchDeps, paymentId: number): Promise<LedgerState> => {
  try {
    if (await deps.findTransaction(`np-deposit-${paymentId}`)) return 'present';
    if (await deps.findTransaction(goodwillCreditExternalId(paymentId))) return 'present';
    // processDeposit marks a deposit credited, with no np-deposit row, when a hand grant under
    // its payin hash already paid it.
    const payment = await deps.getPaymentStatus(paymentId);
    if (!payment) throw new Error('not found on NowPayments');
    if (
      payment.payin_hash &&
      (await deps.findTransaction(manualPayinCreditExternalId(payment.payin_hash)))
    )
      return 'present';
    return 'missing';
  } catch (e) {
    log('error', 'Ledger lookup for credited deposit failed', {
      paymentId,
      error: e instanceof Error ? e.message : String(e),
    });
    return 'lookup_failed';
  }
};

const mapLimited = async <T, R>(items: T[], fn: (item: T) => Promise<R>) => {
  const out: R[] = new Array(items.length);
  await limitConcurrency(
    items.map((item, i) => async () => {
      out[i] = await fn(item);
    }),
    CONCURRENCY
  );
  return out;
};

/**
 * Reports deposits marked credited (finished with buzzCredited) that have no crediting Buzz
 * transaction: rows updated in the last 48h (bar the last few minutes), plus the listed ids, up
 * to the cap for each. Never credits and never writes a deposit row; its only write is the list.
 */
export const checkCreditedDepositsInLedger = async (
  deps: LedgerWatchDeps = defaultDeps
): Promise<LedgerCheckReport> => {
  const nowDate = deps.now();
  const now = nowDate.toISOString();
  const windowWhere = {
    status: 'finished',
    buzzCredited: { not: null },
    updatedAt: {
      gte: dayjs.utc(nowDate).subtract(WINDOW_HOURS, 'hour').toDate(),
      lt: dayjs.utc(nowDate).subtract(SETTLE_MINUTES, 'minute').toDate(),
    },
  };
  const select = {
    paymentId: true,
    userId: true,
    status: true,
    buzzCredited: true,
    user: { select: { username: true } },
  } as const;

  const [list, inWindow, windowTotal] = await Promise.all([
    readList(deps, now),
    dbRead.cryptoDeposit.findMany({
      where: windowWhere,
      select,
      // Oldest first: past the cap, the rows left for the next run are the newest, which stay
      // in the window longest.
      orderBy: { updatedAt: 'asc' },
      take: CAP,
    }),
    dbRead.cryptoDeposit.count({ where: windowWhere }),
  ]);

  const expiredBefore = dayjs.utc(nowDate).subtract(LEDGER_MISSING_TTL_DAYS, 'day');
  const listed = [...(list ?? new Map<number, Entry>()).values()];
  const expired = listed.filter((e) => dayjs.utc(e.since).isBefore(expiredBefore)).map((e) => e.id);
  if (expired.length)
    log('warning', 'Ledger watch entries expired unresolved; dropped', { paymentIds: expired });
  // Oldest first, so an entry nearest expiry is checked before one past the cap.
  const live = listed
    .filter((e) => !expired.includes(e.id))
    .sort((a, b) => a.since.localeCompare(b.since));
  const listedIds = live.slice(0, CAP).map((e) => e.id);
  const pastCap = live.slice(CAP).map((e) => e.id);

  const listedRows = listedIds.length
    ? await dbRead.cryptoDeposit.findMany({
        where: { paymentId: { in: listedIds.map((id) => BigInt(id)) } },
        select,
      })
    : [];

  type Row = (typeof inWindow)[number];
  const rows = new Map<number, Row | null>(listedIds.map((id) => [id, null]));
  for (const row of [...inWindow, ...listedRows]) rows.set(Number(row.paymentId), row);

  // A listed id whose row is no longer marked credited (held, owed) is the open report's to follow.
  const markedCredited = (row: Row | null) =>
    !row || (row.status === 'finished' && row.buzzCredited != null);
  const notCredited = listedIds.filter((id) => !markedCredited(rows.get(id) ?? null));
  if (notCredited.length)
    log('info', 'Listed deposit no longer marked credited; dropped from the ledger watch', {
      paymentIds: notCredited,
    });

  const deadline = Date.now() + BUDGET_MS;
  const checked = await mapLimited(
    [...rows.keys()].filter((id) => markedCredited(rows.get(id) ?? null)),
    async (paymentId) => ({
      paymentId,
      state: Date.now() < deadline ? await ledgerState(deps, paymentId) : ('not_checked' as const),
    })
  );

  const wasListed = new Set(listed.map((e) => e.id));
  const resolved = checked
    .filter((c) => c.state === 'present' && wasListed.has(c.paymentId))
    .map((c) => c.paymentId);
  if (resolved.length)
    log('info', 'Credited deposit now in the Buzz ledger; dropped from the watch', {
      paymentIds: resolved,
    });

  // Checked or budget-skipped, an unresolved row is listed so it outlives the window. Window rows
  // past the cap are only counted (notChecked), and the digest is sent for them.
  const add = checked.filter((c) => c.state !== 'present').map((c) => c.paymentId);
  const drop = new Set([...resolved, ...notCredited, ...expired]);
  try {
    // Re-read just before writing, so ids support added during the run are kept. A list that
    // cannot be read is never rewritten.
    const raw = await deps.kv.get(WATCH_LEDGER_MISSING_KEY);
    const current = parseList(raw, now);
    if (!current) throw new Error('not an array');
    for (const id of add) if (!current.has(id)) current.set(id, { id, since: now });
    const next = [...current.values()].filter((e) => !drop.has(e.id));
    if (JSON.stringify(next) !== JSON.stringify(raw ?? []))
      await deps.kv.set(WATCH_LEDGER_MISSING_KEY, next);
  } catch (e) {
    log('error', 'Ledger watch list not saved', {
      missing: add,
      error: e instanceof Error ? e.message : String(e),
    });
  }

  const failedIds = checked
    .filter((c) => c.state === 'lookup_failed')
    .map((c) => String(c.paymentId));
  return {
    ...(list ? {} : { warning: 'the re-check list could not be read; listed ids were skipped' }),
    missing: checked
      .filter((c) => c.state === 'missing')
      .map(({ paymentId }) => {
        const row = rows.get(paymentId);
        return {
          paymentId: String(paymentId),
          userId: row?.userId ?? null,
          username: row?.user?.username ?? 'unknown',
          status: row?.status ?? null,
          buzzCredited: row?.buzzCredited ?? null,
        };
      }),
    lookupFailed: failedIds.length,
    failedIds: failedIds.slice(0, FAILED_IDS_SHOWN),
    notChecked:
      Math.max(0, windowTotal - inWindow.length) +
      pastCap.length +
      checked.filter((c) => c.state === 'not_checked').length,
  };
};
