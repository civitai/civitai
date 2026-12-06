import type { NextApiRequest, NextApiResponse } from 'next';
import * as z from 'zod';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import { exportUserBuzzTransactionsSchema } from '~/server/schema/buzz.schema';
import {
  assertValidTransactionRange,
  countTransactionRows,
  getTransactionExportFilename,
  streamUserBuzzTransactionsCsv,
} from '~/server/services/buzz.service';
import { getFeatureFlagsAsync } from '~/server/services/feature-flags.service';
import { resolveUsageLimit } from '~/server/services/usage-limit-config.service';
import { AuthedEndpoint, sendRestRateLimited } from '~/server/utils/endpoint-helpers';
import { usageLimitMeta } from '~/server/utils/rate-limit-error';
import { logToAxiom } from '~/server/logging/client';
import { TransactionType, buzzSpendTypes } from '~/shared/constants/buzz.constants';
import { TokenScope } from '~/shared/constants/token-scope.constants';

export const config = {
  api: { responseLimit: false },
};

// Cost-weighted by ROWS, not by months of range. Those diverge wildly and in
// the wrong direction: one month of the densest account is 575K rows while an
// all-time export of a normal one is 288K, so charging per month would bill the
// cheaper request 34x more and leave the expensive one effectively unlimited.
// The hourly budget is `account.transaction-exports` in the usage-limit registry.
const ROWS_PER_BUDGET_UNIT = 25_000;
const RATE_LIMIT_WINDOW_SECONDS = 3600;

const querySchema = z.object({
  accountTypes: z
    .string()
    .transform((value) => value.split(','))
    .pipe(z.array(z.enum(buzzSpendTypes)).min(1)),
  start: z.coerce.date(),
  end: z.coerce.date(),
  // Digits only. `min(1)` counts characters, so ' ', '0x2' and '1e1' all pass it
  // and Number(' ') is 0 — silently narrowing the export to Tips.
  type: z.string().regex(/^\d+$/).transform(Number).pipe(z.enum(TransactionType)).optional(),
});

// Fixed-window per-user limiter. Fails OPEN: a redis blip shouldn't block a
// read-only export of the caller's own data. Shares the trpc limit namespace
// rather than minting a key in the redis package for one endpoint.
const budgetKey = (userId: number) => `${REDIS_KEYS.TRPC.LIMIT.BASE}:buzz:export:${userId}`;

// Read-only: lets the probe predict a 429 without spending anything.
async function exportBudgetSpent(userId: number) {
  try {
    return Number(await redis.get(budgetKey(userId) as never)) || 0;
  } catch {
    return 0;
  }
}

async function chargeExportBudget(userId: number, cost: number, budget: number) {
  const key = budgetKey(userId);
  try {
    // Checked before charging: incrementing first would bill a refused request
    // its full cost, so a user could be locked out having downloaded nothing.
    if ((Number(await redis.get(key as never)) || 0) + cost > budget) return false;

    const count = await redis.incrBy(key as never, cost);
    // The window must stay fixed: refreshing the TTL on every request would let
    // a user who retries through their 429s hold the counter open forever.
    // Repairing a missing TTL still covers a pod dying between INCR and EXPIRE.
    if (count === 1) await redis.expire(key as never, RATE_LIMIT_WINDOW_SECONDS);
    else if ((await redis.ttl(key as never)) < 0)
      await redis.expire(key as never, RATE_LIMIT_WINDOW_SECONDS);

    return count <= budget;
  } catch {
    return true;
  }
}

async function sendOverBudget(
  res: NextApiResponse,
  userId: number,
  budget: number,
  message: string
) {
  const [spent, ttl] = await Promise.all([
    exportBudgetSpent(userId),
    redis.ttl(budgetKey(userId) as never).catch(() => -1),
  ]);
  return sendRestRateLimited(
    res,
    message,
    usageLimitMeta('account.transaction-exports', ttl > 0 ? ttl : RATE_LIMIT_WINDOW_SECONDS, {
      limit: budget,
      used: spent,
      windowSeconds: RATE_LIMIT_WINDOW_SECONDS,
    })
  );
}

export default AuthedEndpoint(
  async function downloadUserTransactions(req: NextApiRequest, res: NextApiResponse, user) {
    // Kill switch: flipping `buzz-transaction-export` off in Flipt closes the
    // endpoint as well as the button, so a client holding a stale page or a
    // bookmarked URL can't keep the load coming.
    // Async, not the sync variant: the sync path only consults Flipt if some
    // earlier request in this process already initialised it, so on a freshly
    // started pod the kill switch would silently evaluate to its static default
    // (on) — exactly when a deploy or scale-up makes you reach for it.
    if (!(await getFeatureFlagsAsync({ user, req })).buzzTransactionExport)
      return res.status(404).json({ error: 'Not found' });

    const parsed = querySchema.safeParse(req.query);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid parameters' });

    const input = exportUserBuzzTransactionsSchema.safeParse(parsed.data);
    if (!input.success) return res.status(400).json({ error: 'Invalid parameters' });

    // Validate the range before spending any of the caller's hourly quota.
    try {
      assertValidTransactionRange(input.data);
    } catch (error) {
      return res.status(400).json({ error: (error as Error).message });
    }

    // Counting up front is cheap and projection-backed, and it's the only honest
    // basis for both the price and the probe's answer.
    let rows: number;
    try {
      rows = await countTransactionRows({ ...input.data, accountId: user.id });
    } catch {
      return res.status(500).json({ error: 'Could not export transactions right now.' });
    }

    const cost = Math.max(1, Math.ceil(rows / ROWS_PER_BUDGET_UNIT));
    const overBudget = `You've exported a lot of history in the past hour. Wait a bit, or pick a narrower date range — this one covers ${rows.toLocaleString()} transactions.`;

    // A browser-driven download can't show the user a server error, so the UI
    // probes first. The probe spends nothing and only predicts.
    const { limit: budget } = await resolveUsageLimit('account.transaction-exports', undefined);
    if (req.query.probe) {
      if ((await exportBudgetSpent(user.id)) + cost > budget)
        return sendOverBudget(res, user.id, budget, overBudget);

      return res.status(200).json({ ok: true, rows });
    }

    if (!(await chargeExportBudget(user.id, cost, budget)))
      return sendOverBudget(res, user.id, budget, overBudget);

    const filename = getTransactionExportFilename(input.data);

    try {
      for await (const chunk of streamUserBuzzTransactionsCsv({
        ...input.data,
        accountId: user.id,
      })) {
        if (!res.headersSent) {
          res.setHeader('Content-Type', 'text/csv; charset=utf-8');
          res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
          // no-transform and X-Accel-Buffering match the SSE endpoint in
          // api/admin/clear-cache-by-pattern: without them an nginx-family proxy
          // buffers the whole body before forwarding a byte, which holds the
          // entire CSV in memory one hop out and undoes the streaming.
          res.setHeader('Cache-Control', 'private, no-store, no-transform');
          res.setHeader('X-Accel-Buffering', 'no');
          // Chunked with no Content-Length: proxies and Chrome's download manager
          // both behave better when the headers are committed up front rather
          // than riding along with the first body write.
          res.flushHeaders();
          // Excel reads a UTF-8 CSV as the system codepage without a BOM.
          res.write('\ufeff');
        }
        res.write(chunk);
      }
    } catch (error) {
      logToAxiom({
        name: 'buzz-transactions-export',
        type: 'error',
        message: (error as Error).message,
        stack: (error as Error).stack,
        userId: user.id,
      });

      if (!res.headersSent)
        return res.status(500).json({ error: 'Could not export transactions right now.' });

      // The status is already committed, so ending normally would hand the user a
      // truncated CSV that looks complete. Destroying the socket aborts the
      // chunked response so the browser reports a failed download instead.
      return res.destroy();
    }

    return res.end();
  },
  ['GET'],
  { allowBanned: true, scope: { scope: TokenScope.BuzzRead } }
);
