import { beforeEach, describe, expect, it, vi } from 'vitest';

const { watchOpenDeposits, sendDigest } = vi.hoisted(() => ({
  watchOpenDeposits: vi.fn(),
  sendDigest: vi.fn(async () => undefined),
}));

vi.mock('~/server/services/nowpayments.service', () => ({ watchOpenDeposits }));
vi.mock('~/server/email/templates/openCryptoDepositDigest.email', () => ({
  openCryptoDepositDigestEmail: { send: sendDigest },
}));
vi.mock('~/server/jobs/job', () => ({
  createJob: (name: string, cron: string, fn: () => Promise<unknown>) => ({
    name,
    cron,
    run: () => ({ result: fn(), cancel: () => Promise.resolve() }),
    options: {},
  }),
}));

import { watchOpenNowpaymentsJob } from '~/server/jobs/watch-open-nowpayments';

const counts = { open: 1, oldestOpenDays: 4, held: 0, finishedUncredited: 0 };
const item = {
  paymentId: '1000000001',
  userId: 1,
  username: 'tester',
  status: 'confirmed',
  payCurrency: 'btc',
  payAmount: 1,
  daysOpen: 4,
  held: false,
};
const ledger = { missing: [], lookupFailed: 0, failedIds: [], notChecked: 0 };
const late = { items: [], problem: null };
const run = () => watchOpenNowpaymentsJob.run({}).result as Promise<Record<string, unknown>>;

beforeEach(() => {
  vi.clearAllMocks();
  sendDigest.mockReset().mockResolvedValue(undefined);
});

describe('watch-open-nowpayments job', () => {
  it('mails the digest to the support inbox when rows have been open 3+ days', async () => {
    watchOpenDeposits.mockResolvedValueOnce({
      checked: 1,
      closed: 0,
      lookupFailed: 0,
      counts,
      digest: [item],
      listed: [],
      ledger,
      late,
    });

    const result = await run();

    expect(sendDigest).toHaveBeenCalledWith({
      to: 'hello@civitai.com',
      items: [item],
      listed: [],
      ledger,
      late,
      counts,
    });
    expect(result).toMatchObject({ digestSent: 1, counts });
  });

  it('sends no digest when nothing has been open 3+ days', async () => {
    watchOpenDeposits.mockResolvedValueOnce({
      checked: 2,
      closed: 2,
      lookupFailed: 0,
      counts: { ...counts, open: 0, oldestOpenDays: 0 },
      digest: [],
      listed: [],
      ledger,
      late,
    });

    const result = await run();

    expect(sendDigest).not.toHaveBeenCalled();
    expect(result.digestSent).toBe(0);
  });

  it('mails the digest for listed payment ids even when no row has been open 3+ days', async () => {
    const listed = [{ paymentId: '1000000002', state: 'awaiting_ok', status: 'finished' }];
    watchOpenDeposits.mockResolvedValueOnce({
      checked: 0,
      closed: 0,
      lookupFailed: 0,
      counts: { ...counts, open: 0, oldestOpenDays: 0 },
      digest: [],
      listed,
      ledger,
      late,
    });

    const result = await run();

    expect(sendDigest).toHaveBeenCalledWith(expect.objectContaining({ items: [], listed }));
    expect(result.listed).toEqual(listed);
  });

  it.each([
    [
      'a credited deposit missing from the ledger',
      {
        missing: [
          {
            paymentId: '1000000003',
            userId: 7,
            username: 'u',
            status: 'finished',
            buzzCredited: 5000,
          },
        ],
      },
    ],
    ['a failed ledger lookup', { lookupFailed: 1, failedIds: ['1000000004'] }],
    ['rows the check left unchecked', { notChecked: 3 }],
    ['a ledger check that did not run', { error: 'buzz down' }],
    ['a ledger check that skipped its list', { warning: 'list unreadable' }],
  ])('mails the digest for %s, with nothing else to report', async (_name, over) => {
    const missingLedger = { ...ledger, ...over };
    watchOpenDeposits.mockResolvedValueOnce({
      checked: 0,
      closed: 0,
      lookupFailed: 0,
      counts: { ...counts, open: 0, oldestOpenDays: 0 },
      digest: [],
      listed: [],
      ledger: missingLedger,
      late,
    });

    await run();

    expect(sendDigest).toHaveBeenCalledWith(
      expect.objectContaining({ items: [], ledger: missingLedger })
    );
  });

  it.each([
    [
      'late deposits to check',
      {
        items: [{ paymentId: '1000000005', status: 'finished', reason: 'excluded' }],
        problem: null,
      },
    ],
    ['a late-deposit search that stopped early', { items: [], problem: 'stopped early' }],
  ])('mails the digest for %s, with nothing else to report', async (_name, news) => {
    watchOpenDeposits.mockResolvedValueOnce({
      checked: 0,
      closed: 0,
      lookupFailed: 0,
      counts: { ...counts, open: 0, oldestOpenDays: 0 },
      digest: [],
      listed: [],
      ledger,
      late: news,
    });

    await run();

    expect(sendDigest).toHaveBeenCalledWith(expect.objectContaining({ items: [], late: news }));
  });

  it('finishes when the digest cannot be sent', async () => {
    watchOpenDeposits.mockResolvedValueOnce({
      checked: 1,
      closed: 0,
      lookupFailed: 0,
      counts,
      digest: [item],
      listed: [],
      ledger,
      late,
    });
    sendDigest.mockRejectedValueOnce(new Error('smtp down'));

    const result = await run();

    expect(result.digestSent).toBe(0);
  });
});
