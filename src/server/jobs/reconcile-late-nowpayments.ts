import { createJob } from './job';
import { creditLateDeposits } from '~/server/services/nowpayments.service';
import { logToAxiom } from '~/server/logging/client';

// How far into the run a NowPayments page, then a credit, may start. Both leave room for the last
// one to finish inside the lock, which ends before the next hourly run.
const LIST_CUTOFF_MS = 25 * 60 * 1000;
const CREDIT_CUTOFF_MS = 40 * 60 * 1000;

/** Credits deposits on addresses older than reconcile-nowpayments lists, found by when they changed. */
export const reconcileLateNowpaymentsJob = createJob(
  'reconcile-late-nowpayments',
  '25 * * * *',
  async () => {
    const startedAt = Date.now();
    const late = await creditLateDeposits({
      listUntil: startedAt + LIST_CUTOFF_MS,
      creditUntil: startedAt + CREDIT_CUTOFF_MS,
    });
    if (!late) return { enabled: false };

    logToAxiom({
      name: 'reconcile-late-nowpayments-job',
      type:
        late.unread || late.notRechecked || late.unidentified
          ? 'error'
          : late.failed
          ? 'warning'
          : 'info',
      message: `Late deposits: ${late.credited} credited, ${late.open} open (${late.held} held, ${
        late.failed
      } failed, ${late.notRechecked} not re-checked)${
        late.unread ? '; stopped before reading every change' : ''
      }${late.unidentified ? `; ${late.unidentified} paid with no usable payment id` : ''}`,
      payload: { ...late, durationMs: Date.now() - startedAt },
    });
    return late;
  },
  // A run outlives the scheduler's request, and a second one beside it would overwrite its progress.
  { lockExpiration: 50 * 60, keepLockOnDisconnect: true }
);
