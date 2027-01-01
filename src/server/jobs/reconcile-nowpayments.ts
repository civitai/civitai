import { createJob } from './job';
import {
  creditLateDeposits,
  reconcileDeposits,
  retryFailedDeposits,
} from '~/server/services/nowpayments.service';
import { RECONCILE_LOOKBACK_HOURS } from '~/server/services/nowpayments-late-deposits';
import { logToAxiom } from '~/server/logging/client';
import dayjs from '~/shared/utils/dayjs';

// How far into the run the late-deposit phase may start a page, then a credit: the lock below lasts
// 10 minutes, and one NowPayments page can take two.
const LATE_LIST_CUTOFF_MS = 5 * 60 * 1000;
const LATE_CREDIT_CUTOFF_MS = 8 * 60 * 1000;

export const reconcileNowpaymentsJob = createJob(
  'reconcile-nowpayments',
  '*/10 * * * *', // Every 10 minutes
  async () => {
    const startedAt = Date.now();

    // Phase 1: Rolling-window reconciliation.
    // NP's list API filters by created_at only, so a moving cursor permanently
    // misses any payment that reaches finished/partially_paid after the cursor
    // passes its creation time. Re-sweep a wide fixed lookback every run instead;
    // processDeposit is idempotent, so re-processing settled deposits is a no-op.
    const now = dayjs.utc();
    const dateFrom = now.subtract(RECONCILE_LOOKBACK_HOURS, 'hour').toISOString();
    const dateTo = now.subtract(1, 'minute').toISOString(); // Exclude present to avoid webhook race

    let results;
    try {
      results = await reconcileDeposits({ dateFrom, dateTo });
    } catch (e) {
      logToAxiom({
        name: 'reconcile-nowpayments-job',
        type: 'error',
        message: `Reconciliation API error`,
        dateFrom,
        dateTo,
        error: e instanceof Error ? e.message : String(e),
      });
      results = null;
    }

    if (results) {
      logToAxiom({
        name: 'reconcile-nowpayments-job',
        type: 'info',
        message: `Reconciliation complete: ${results.newlyProcessed} processed, ${results.alreadyProcessed} already done, ${results.failed} failed`,
        dateFrom,
        dateTo,
        totalPayments: results.totalPayments,
        completedPayments: results.completedPayments,
        alreadyProcessed: results.alreadyProcessed,
        newlyProcessed: results.newlyProcessed,
        failed: results.failed,
        skipped: results.skipped,
      });
    }

    // Phase 2: Retry sweep for buzz_failed deposits (no window, runs every time)
    let retryResults = { retried: 0, succeeded: 0, failed: 0, exhausted: 0, held: 0 };
    try {
      retryResults = await retryFailedDeposits();
    } catch (e) {
      logToAxiom({
        name: 'reconcile-nowpayments-job',
        type: 'error',
        message: `Retry sweep error`,
        error: e instanceof Error ? e.message : String(e),
      });
    }

    if (retryResults.retried > 0) {
      logToAxiom({
        name: 'reconcile-nowpayments-job',
        type: retryResults.exhausted > 0 ? 'error' : 'info',
        message: `Retry sweep: ${retryResults.succeeded} succeeded, ${retryResults.failed} still failing, ${retryResults.exhausted} exhausted, ${retryResults.held} held`,
        ...retryResults,
      });
    }

    // Phase 3: Deposits on older addresses, which phase 1 does not list, found by when they changed.
    let late: Awaited<ReturnType<typeof creditLateDeposits>> | null = null;
    try {
      late = await creditLateDeposits({
        listUntil: startedAt + LATE_LIST_CUTOFF_MS,
        creditUntil: startedAt + LATE_CREDIT_CUTOFF_MS,
      });
      const attention =
        late.reported.length > 0 || late.held > 0 || late.failed > 0 || !late.complete;
      logToAxiom({
        name: 'reconcile-nowpayments-job',
        type: attention ? 'warning' : 'info',
        message: `Late deposits: ${late.credited} credited, ${late.held} held, ${late.failed} failed, ${late.reported.length} not credited${late.complete ? '' : ' (search incomplete)'}`,
        payload: late,
      });
    } catch (e) {
      logToAxiom({
        name: 'reconcile-nowpayments-job',
        type: 'error',
        message: `Late deposit sweep error`,
        error: e instanceof Error ? e.message : String(e),
      });
    }

    return {
      late,
      dateFrom,
      dateTo,
      ...(results ?? { totalPayments: 0, completedPayments: 0, alreadyProcessed: 0, newlyProcessed: 0, failed: 0, skipped: 0 }),
      retryResults,
    };
  },
  {
    lockExpiration: 10 * 60, // 10 minutes — API pagination + processing can be slow
  }
);
