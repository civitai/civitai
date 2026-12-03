import { ColorSwatch, Progress } from '@mantine/core';
import { Tooltip } from '~/components/MantineOverlays';
import { IconInfoCircle } from '@tabler/icons-react';
import { CurrencyIcon } from '~/components/Currency/CurrencyIcon';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { BANKABLE_CUTOVER } from '~/shared/constants/creator-program.constants';
import { getBankableBreakdown } from '~/shared/utils/creator-program.utils';
import { Currency } from '~/shared/utils/prisma/enums';
import { formatDate } from '~/utils/date-helpers';
import { numberWithCommas } from '~/utils/number-helpers';

export type BankableSum = {
  snapshot: number;
  earned: number;
  bought: number;
  paid: number;
  banked: number;
  shortfall: number;
};

export function BankableBuzzMeter({
  balance,
  bankableRemaining,
  capRemaining,
  sum,
  boughtBankable = false,
  onOpenInfo,
}: {
  balance: number;
  bankableRemaining: number;
  /** `null` when nothing can be banked at all: no active membership, or no cap. */
  capRemaining: number | null;
  /** The terms of `bankableRemaining`, since the cutover. */
  sum?: BankableSum;
  boughtBankable?: boolean;
  onOpenInfo: () => void;
}) {
  const { bankableNow, overCap, notBankable, limitedBy } = getBankableBreakdown({
    balance,
    bankableRemaining,
    capRemaining: capRemaining ?? Infinity,
  });
  const catchUp = sum?.shortfall ?? 0;
  const cutover = formatDate(BANKABLE_CUTOVER, 'MMM D', true);
  // Paying other users past the bankable amount is charged to the bankable side as a catch-up, so
  // Not bankable is shown before that payment came out of it.
  const segments = [
    {
      key: 'catch-up',
      label: 'Catch-up',
      value: catchUp,
      display: `−${numberWithCommas(catchUp)}`,
      color: 'red.6',
      description: `You've paid other users ${numberWithCommas(
        catchUp
      )} more than you had bankable. Your next bankable earnings go to catch-up first.`,
    },
    {
      key: 'now',
      label: 'Bankable',
      value: bankableNow,
      color: 'lime.6',
      description:
        capRemaining === null ? 'Bankable with an active membership.' : 'You can bank this now.',
    },
    {
      key: 'over-cap',
      label: 'Over cap',
      value: overCap,
      color: 'yellow.6',
      description: 'Bankable, but over what your cap allows this month. It stays bankable.',
    },
    {
      key: 'not-bankable',
      label: 'Not bankable',
      value: notBankable + catchUp,
      color: 'gray.6',
      description: `Generation compensation, rewards${
        boughtBankable ? '' : ', bought Buzz'
      }, and Buzz matched by what you paid other users since ${cutover}. Spending on generation or training comes out of this part first. It is still yours to spend.`,
    },
  ].filter((segment) => segment.value > 0);
  const barTotal = segments.reduce((total, segment) => total + segment.value, 0);

  return (
    <div className="flex flex-col gap-2 rounded-md border border-gray-3 p-2 dark:border-dark-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <p className="text-sm font-bold">Bankable Buzz</p>
          <LegacyActionIcon
            color="gray"
            variant="subtle"
            aria-label="What counts as bankable"
            onClick={onOpenInfo}
          >
            <IconInfoCircle size={14} />
          </LegacyActionIcon>
        </div>
        {capRemaining !== null && (
          <span
            className={`inline-flex items-center text-lg font-bold tabular-nums ${
              bankableNow > 0 ? 'text-lime-7 dark:text-lime-5' : ''
            }`}
            aria-label="Bankable now"
          >
            <CurrencyIcon currency={Currency.BUZZ} size={16} />
            {numberWithCommas(bankableNow)}
          </span>
        )}
      </div>

      {barTotal > 0 && (
        <>
          <Progress.Root size="lg" radius="xl">
            {segments.map((segment) => (
              <Tooltip
                key={segment.key}
                label={`${segment.label}: ${segment.display ?? numberWithCommas(segment.value)}`}
                withArrow
              >
                <Progress.Section
                  value={(segment.value / barTotal) * 100}
                  color={segment.color}
                  striped={segment.key === 'catch-up'}
                  style={{ minWidth: 8 }}
                />
              </Tooltip>
            ))}
          </Progress.Root>
          <ul className="text-dimmed flex flex-wrap gap-x-3 gap-y-0.5 text-xs">
            {segments.map((segment) => (
              <Tooltip key={segment.key} label={segment.description} withArrow multiline w={220}>
                <li className="flex items-center gap-1">
                  <ColorSwatch
                    color={`var(--mantine-color-${segment.color.replace('.', '-')})`}
                    size={8}
                    radius="xl"
                  />
                  {segment.label}{' '}
                  <span
                    className={`font-semibold tabular-nums ${
                      segment.key === 'catch-up' ? 'text-red-6' : 'text-gray-9 dark:text-white'
                    }`}
                  >
                    {segment.display ?? numberWithCommas(segment.value)}
                  </span>
                </li>
              </Tooltip>
            ))}
          </ul>
        </>
      )}

      <p className="text-xs">
        {capRemaining === null ? (
          'An active membership is required to bank Buzz.'
        ) : catchUp > 0 ? (
          <>
            Your next <span className="font-bold">{numberWithCommas(catchUp)}</span> bankable Buzz
            goes to catch-up.
          </>
        ) : bankableNow > 0 ? (
          limitedBy === 'cap' ? (
            'Up to what is left of your cap this month.'
          ) : (
            'All of your bankable Buzz, within your cap.'
          )
        ) : barTotal === 0 ? (
          'You have no Yellow or Green Buzz to bank.'
        ) : limitedBy === 'cap' ? (
          'You have reached your cap for this month.'
        ) : (
          'None of your Buzz is bankable right now.'
        )}
      </p>

      {sum && (
        <details className="text-xs">
          <summary className="cursor-pointer text-blue-6 dark:text-blue-4">
            {catchUp > 0 ? 'Why?' : 'How is this worked out?'}
          </summary>
          <BankableSumTable
            sum={sum}
            remaining={bankableRemaining}
            boughtBankable={boughtBankable}
            cutover={cutover}
          />
        </details>
      )}
    </div>
  );
}

function BankableSumTable({
  sum,
  remaining,
  boughtBankable,
  cutover,
}: {
  sum: BankableSum;
  remaining: number;
  boughtBankable: boolean;
  cutover: string;
}) {
  const rows = [
    { label: `Held on ${cutover}`, sign: '', value: sum.snapshot },
    { label: 'Earned', sign: '+', value: sum.earned },
    ...(boughtBankable ? [{ label: 'Bought', sign: '+', value: sum.bought }] : []),
    { label: 'Paid to other users', sign: '−', value: sum.paid },
    { label: 'Banked, net of extractions', sign: '−', value: sum.banked },
  ];

  return (
    <div className="mt-1 flex flex-col gap-1">
      {sum.shortfall > 0 && (
        <p>
          You&apos;ve paid other users{' '}
          <span className="inline-flex items-center font-bold">
            <CurrencyIcon currency={Currency.BUZZ} size={12} />
            {numberWithCommas(sum.shortfall)}
          </span>{' '}
          more than you had bankable. Your next {numberWithCommas(sum.shortfall)} of bankable
          earnings go to catch-up, and after that your earnings are bankable.
        </p>
      )}
      <dl className="flex flex-col gap-0.5" aria-label="How your bankable Buzz is worked out">
        {rows.map((row) => (
          <div key={row.label} className="flex items-center justify-between gap-2">
            <dt>
              {row.sign && <span className="inline-block w-3">{row.sign}</span>}
              {row.label}
            </dt>
            <dd className="tabular-nums">{numberWithCommas(row.value)}</dd>
          </div>
        ))}
        <div className="flex items-center justify-between gap-2 border-t border-gray-3 pt-0.5 font-semibold dark:border-dark-4">
          <dt>{sum.shortfall > 0 ? 'Catch-up' : 'Bankable before your cap'}</dt>
          <dd className="tabular-nums">
            {numberWithCommas(sum.shortfall > 0 ? sum.shortfall : remaining)}
          </dd>
        </div>
      </dl>
    </div>
  );
}
