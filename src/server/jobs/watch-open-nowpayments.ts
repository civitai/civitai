import { createJob } from './job';
import { watchOpenDeposits } from '~/server/services/nowpayments.service';
import { openCryptoDepositDigestEmail } from '~/server/email/templates/openCryptoDepositDigest.email';
import { logToAxiom } from '~/server/logging/client';

const DIGEST_TO = 'hello@civitai.com';

export const watchOpenNowpaymentsJob = createJob(
  'watch-open-nowpayments',
  '0 13 * * *', // Daily
  async () => {
    const { digest, listed, ledger, late, ...result } = await watchOpenDeposits();

    let digestSent = 0;
    // A ledger check that failed or was cut short is news too: its counts are not a clean bill.
    const ledgerNews =
      ledger.missing.length > 0 ||
      ledger.lookupFailed > 0 ||
      ledger.notChecked > 0 ||
      !!ledger.error ||
      !!ledger.warning;
    if (digest.length || listed.length || ledgerNews || late.items.length || !late.complete) {
      try {
        await openCryptoDepositDigestEmail.send({
          to: DIGEST_TO,
          items: digest,
          listed,
          ledger,
          late,
          counts: result.counts,
        });
        digestSent = digest.length;
      } catch (e) {
        logToAxiom({
          name: 'watch-open-nowpayments-job',
          type: 'error',
          message: 'Failed to send open-deposit digest',
          count: digest.length,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }

    logToAxiom({
      name: 'watch-open-nowpayments-job',
      type: result.counts.finishedUncredited > 0 || ledgerNews ? 'warning' : 'info',
      message: `Open deposits: ${result.counts.open} open (oldest ${result.counts.oldestOpenDays}d), ${result.closed} closed, ${result.counts.held} held, ${result.counts.finishedUncredited} finished but uncredited, ${ledger.missing.length} credited but not in the ledger`,
      ...result.counts,
      checked: result.checked,
      closed: result.closed,
      lateFinished: result.lateFinished,
      lookupFailed: result.lookupFailed,
      digestSent,
      listed: listed.length,
      listedAwaitingOk: listed.filter((l) => l.state === 'awaiting_ok').length,
      payload: {
        creditedNotInLedger: ledger.missing.length,
        ledgerLookupFailed: ledger.lookupFailed,
        ledgerNotChecked: ledger.notChecked,
        ledgerError: ledger.error,
        lateNotCredited: late.items.length,
        lateComplete: late.complete,
      },
    });

    return { ...result, listed, ledger, late, digestSent };
  },
  {
    lockExpiration: 30 * 60,
  }
);
