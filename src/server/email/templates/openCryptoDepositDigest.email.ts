import { createEmail } from '~/server/email/templates/base.email';
import { renderEmailSummary, simpleEmailWithTemplate } from '~/server/email/templates/util';
import { OPEN_DEPOSIT_DIGEST_AFTER_DAYS } from '~/server/common/chain-config';

export type OpenDepositDigestItem = {
  paymentId: string;
  userId: number;
  username: string;
  status: string;
  payCurrency: string;
  payAmount: number | null;
  daysOpen: number;
  held: boolean;
};

/** Where the watch left a payment id support listed for it (nowpayments:watch-payment-ids). */
export type ListedPaymentState =
  | 'no_row' // NowPayments still has it waiting; no row yet
  | 'awaiting_ok' // finished or partially_paid, not on the credit-ok list: not credited
  | 'credited' // the ledger has its credit: it can come off the list
  | 'left_alone' // excluded from automatic credit, or the exclusions could not be read
  | 'in_flight' // confirming/confirmed/sending, not on the credit-ok list: no row written
  | 'recorded' // processed this run: it now has a row
  | 'has_row' // has a row the watch already follows
  | 'held' // held for review; left alone
  | 'lookup_failed'; // NowPayments could not be read

export type ListedPaymentDigestItem = {
  paymentId: string;
  state: ListedPaymentState;
  /** NowPayments' status when it was read this run, else the row's. */
  status: string | null;
};

const LISTED_STATE_LABEL: Record<ListedPaymentState, string> = {
  no_row: 'no row yet, waiting at NowPayments',
  awaiting_ok: 'paid, awaiting credit confirmation (not credited)',
  credited: 'paid and already credited; can come off the watch list',
  left_alone: 'paid, left for a person to review (not credited)',
  in_flight: 'in flight at NowPayments, not tracked until confirmed for credit',
  recorded: 'now has a row',
  has_row: 'has a row',
  held: 'held for review',
  lookup_failed: 'NowPayments lookup failed',
};

/** A deposit row marked credited whose Buzz transaction is not in the ledger. */
export type LedgerMissingDigestItem = {
  paymentId: string;
  userId: number | null;
  username: string;
  /** The row's status; null when a support-added id has no row. */
  status: string | null;
  buzzCredited: number | null;
};

export type LedgerCheckReport = {
  missing: LedgerMissingDigestItem[];
  lookupFailed: number;
  /** The ids whose lookup failed; listed and tried again next run. */
  failedIds: string[];
  /** Past the per-run cap or time budget; left for the next run. */
  notChecked: number;
  /** Set when the check did not run; the counts are then zero, not clean. */
  error?: string;
  /** Set when the check ran but part of it was skipped. */
  warning?: string;
};

/** Why a paid deposit, late or held, is not credited yet. */
const LATE_REASON_LABEL = {
  excluded: 'on the list of payments to review by hand',
  member_asked: 'on the list of payments to review by hand, and the member has asked for it',
  awaiting_ok: 'on the watch list, awaiting credit confirmation',
  held: 'held for review',
  since_credited: 'on the list of payments to review by hand, and since credited',
  no_member: 'the order names no member',
  no_address_owner: 'the deposit address has no owner on record',
  other_address_owner: 'the order names a different member than the address owner',
  failed: 'the last attempt to check or credit it failed; it is tried again every run',
  unreadable: 'NowPayments returned a record we cannot read',
  before_start: 'NowPayments last changed it before the start time, or gives no date',
  deferred: 'not reached before the last run ended; it is tried again every run',
};
export type LateDepositReason = keyof typeof LATE_REASON_LABEL;
export const LATE_DEPOSIT_REASONS = Object.keys(LATE_REASON_LABEL) as LateDepositReason[];

export type LateDepositDigestItem = {
  paymentId: string;
  /** NowPayments' status, or `held` when only our own row lists it. */
  status: string;
  reason: LateDepositReason;
};

export type LateDepositDigest = {
  items: LateDepositDigestItem[];
  /** Why the list may be missing some; null when it is whole. */
  problem: string | null;
};

const LATE_NOTE = 'Late or held deposits not credited:';

const lateLine = (i: LateDepositDigestItem) =>
  `Payment ${i.paymentId}: ${LATE_REASON_LABEL[i.reason]} (${i.status})`;

export type OpenCryptoDepositDigestData = {
  to: string;
  items: OpenDepositDigestItem[];
  /** Listed payment ids and where each stands; empty when none are listed. */
  listed?: ListedPaymentDigestItem[];
  ledger?: LedgerCheckReport;
  late?: LateDepositDigest;
  counts: { open: number; oldestOpenDays: number; held: number; finishedUncredited: number };
};

const ledgerSummary = (l: LedgerCheckReport) =>
  l.error
    ? `Ledger check did not run: ${l.error}`
    : `Marked credited but no Buzz transaction: ${l.missing.length}. Ledger lookups failed: ${
        l.lookupFailed
      }${
        l.failedIds.length
          ? ` (${l.failedIds.join(', ')}${
              l.lookupFailed > l.failedIds.length
                ? ` and ${l.lookupFailed - l.failedIds.length} more`
                : ''
            })`
          : ''
      }. Not checked this run: ${l.notChecked}.${l.warning ? ` Warning: ${l.warning}.` : ''}`;

const LEDGER_NOTE =
  'These deposits are marked credited, but the Buzz ledger has no transaction for them. Hand them to the NowPayments desk; do not credit them from this digest.';

const ledgerLine = (i: LedgerMissingDigestItem) =>
  `Payment ${i.paymentId}: ${i.username} (${i.userId ?? 'no row'}), ${
    i.buzzCredited ?? 'no'
  } Buzz marked credited${i.status ? ` (${i.status})` : ''}`;

const received = (i: OpenDepositDigestItem) =>
  i.payAmount != null
    ? `${i.payAmount} ${i.payCurrency.toUpperCase()}`
    : i.payCurrency.toUpperCase();

const summary = ({ counts }: OpenCryptoDepositDigestData) =>
  `Open: ${counts.open}, oldest ${counts.oldestOpenDays} days. Held for review: ${counts.held}. Finished but uncredited: ${counts.finishedUncredited}.`;

const listedLine = (i: ListedPaymentDigestItem) =>
  `Payment ${i.paymentId}: ${LISTED_STATE_LABEL[i.state]}${i.status ? ` (${i.status})` : ''}`;

/** Arrives as a Freshdesk ticket; its reader finds it by the words before the colon. */
export const digestSubject = ({
  items,
  listed,
  ledger,
  late,
}: Pick<OpenCryptoDepositDigestData, 'items' | 'listed' | 'ledger' | 'late'>) =>
  `NP open-payment digest: ${items.length} crypto deposit${
    items.length === 1 ? '' : 's'
  } still open${listed?.length ? `, ${listed.length} listed` : ''}${
    late?.items.length ? `, ${late.items.length} late or held, not credited` : ''
  }${ledger?.missing.length ? `, ${ledger.missing.length} credited but not in the ledger` : ''}`;

export const openCryptoDepositDigestEmail = createEmail({
  template: 'openCryptoDepositDigest',
  mailClass: 'transactional',
  header: ({ to, items, listed, ledger, late }: OpenCryptoDepositDigestData) => ({
    subject: digestSubject({ items, listed, ledger, late }),
    to,
    from: 'Civitai Support <hello@civitai.com>',
  }),
  html(data: OpenCryptoDepositDigestData) {
    const rows = data.items
      .map(
        (i) => `
        <tr>
          <td style="padding:6px; border-bottom:1px solid #eee;">${i.paymentId}</td>
          <td style="padding:6px; border-bottom:1px solid #eee;">${i.username} (${i.userId})</td>
          <td style="padding:6px; border-bottom:1px solid #eee;">${received(i)}</td>
          <td style="padding:6px; border-bottom:1px solid #eee;">${i.status}</td>
          <td style="padding:6px; border-bottom:1px solid #eee;">${i.daysOpen}</td>
        </tr>`
      )
      .join('');
    return simpleEmailWithTemplate({
      icon: '🧾',
      accent: 'gray',
      eyebrow: 'Staff: crypto deposits',
      header: `${data.items.length} crypto deposit${data.items.length === 1 ? '' : 's'} still open`,
      body: `
      <p>
        NowPayments received money for these deposits, but after ${OPEN_DEPOSIT_DIGEST_AFTER_DAYS}+ days the payment has not
        finished, so no Buzz has been credited. They are checked again every day and credited
        automatically if they finish.
      </p>
      ${renderEmailSummary([
        { label: 'Open', value: `${data.counts.open}` },
        { label: 'Oldest open', value: `${data.counts.oldestOpenDays} days` },
        { label: 'Held for review', value: `${data.counts.held}` },
        { label: 'Finished but uncredited', value: `${data.counts.finishedUncredited}` },
      ])}${
        data.listed?.length
          ? `
      <p>Listed payment ids (no IPN row):</p>
      <ul>${data.listed.map((i) => `<li>${listedLine(i)}</li>`).join('')}</ul>`
          : ''
      }${
        data.late?.items.length
          ? `
      <p>${LATE_NOTE}</p>
      <ul>${data.late.items.map((i) => `<li>${lateLine(i)}</li>`).join('')}</ul>`
          : ''
      }${data.late?.problem ? `<p>${data.late.problem}</p>` : ''}${
        data.ledger
          ? `
      <p>${ledgerSummary(data.ledger)}</p>${
              data.ledger.missing.length
                ? `
      <p>${LEDGER_NOTE}</p>
      <ul>${data.ledger.missing.map((i) => `<li>${ledgerLine(i)}</li>`).join('')}</ul>`
                : ''
            }`
          : ''
      }
      <div style="overflow-x:auto;">
        <table cellpadding="0" cellspacing="0" style="border-collapse:collapse; font-size:13px; min-width:520px;">
          <thead>
            <tr style="text-align:left; border-bottom:2px solid #ddd;">
              <th style="padding:6px;">Payment ID</th>
              <th style="padding:6px;">User</th>
              <th style="padding:6px;">Received</th>
              <th style="padding:6px;">NP status</th>
              <th style="padding:6px;">Days open</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`,
    });
  },
  text(data: OpenCryptoDepositDigestData) {
    const lines = data.items.map(
      (i) =>
        `- Payment ${i.paymentId} | ${i.username} (${i.userId}) | ${received(i)} | ${i.status} | ${
          i.daysOpen
        } days open`
    );
    return [
      `${data.items.length} crypto deposit(s) received money at NowPayments but have not finished after ${OPEN_DEPOSIT_DIGEST_AFTER_DAYS}+ days, so no Buzz has been credited. They are checked daily and credited automatically if they finish.`,
      summary(data),
      ...lines,
      ...(data.listed?.length
        ? ['Listed payment ids (no IPN row):', ...data.listed.map((i) => `- ${listedLine(i)}`)]
        : []),
      ...(data.late?.items.length
        ? [LATE_NOTE, ...data.late.items.map((i) => `- ${lateLine(i)}`)]
        : []),
      ...(data.late?.problem ? [data.late.problem] : []),
      ...(data.ledger ? [ledgerSummary(data.ledger)] : []),
      ...(data.ledger?.missing.length
        ? [LEDGER_NOTE, ...data.ledger.missing.map((i) => `- ${ledgerLine(i)}`)]
        : []),
    ].join('\n');
  },
  testData: async () => ({
    to: 'hello@civitai.com',
    items: [
      {
        paymentId: '1000000001',
        userId: 1,
        username: 'Testerson',
        status: 'confirmed',
        payCurrency: 'usdcbase',
        payAmount: 4.99,
        daysOpen: 5,
        held: false,
      },
    ],
    counts: { open: 1, oldestOpenDays: 5, held: 0, finishedUncredited: 0 },
  }),
});
