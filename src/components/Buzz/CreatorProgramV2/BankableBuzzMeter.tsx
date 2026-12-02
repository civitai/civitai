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
  const cutover = formatDate(BANKABLE_CUTOVER, 'MMM D', true);
  const segments = [
    {
      key: 'now',
      label: capRemaining === null ? 'Bankable' : 'Bankable this month',
      value: bankableNow,
      color: 'lime.6',
      description:
        capRemaining === null ? 'Bankable with an active membership.' : 'You can bank this now.',
    },
    {
      key: 'over-cap',
      label: 'Over your cap',
      value: overCap,
      color: 'yellow.6',
      description: 'Bankable, but over what your cap allows this month. It stays bankable.',
    },
    {
      key: 'not-bankable',
      label: 'Not bankable',
      value: notBankable,
      color: 'gray.6',
      description: `Generation compensation, rewards${
        boughtBankable ? '' : ', bought Buzz'
      }, and Buzz matched by what you paid other users since ${cutover}. Spending on generation or training comes out of this part first. It is still yours to spend.`,
    },
  ].filter((segment) => segment.value > 0);
  const held = bankableNow + overCap + notBankable;

  return (
    <div className="flex flex-col gap-2 rounded-md border border-gray-3 p-2 dark:border-dark-4">
      <div className="flex items-center justify-between">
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

      {held > 0 && (
        <>
          <Progress.Root size="lg" radius="xl">
            {segments.map((segment) => (
              <Tooltip
                key={segment.key}
                label={`${segment.label}: ${numberWithCommas(segment.value)}`}
                withArrow
              >
                <Progress.Section
                  value={(segment.value / held) * 100}
                  color={segment.color}
                  style={{ minWidth: 8 }}
                />
              </Tooltip>
            ))}
          </Progress.Root>
          <ul className="flex flex-col gap-0.5">
            {segments.map((segment) => (
              <Tooltip key={segment.key} label={segment.description} withArrow multiline w={220}>
                <li className="flex items-center justify-between gap-2 text-xs">
                  <span className="flex items-center gap-1.5">
                    <ColorSwatch
                      color={`var(--mantine-color-${segment.color.replace('.', '-')})`}
                      size={8}
                      radius="xl"
                    />
                    {segment.label}
                  </span>
                  <span className="font-semibold tabular-nums">
                    {numberWithCommas(segment.value)}
                  </span>
                </li>
              </Tooltip>
            ))}
          </ul>
        </>
      )}

      {sum && (
        <BankableSumTable
          sum={sum}
          remaining={bankableRemaining}
          boughtBankable={boughtBankable}
          cutover={cutover}
        />
      )}

      <p className="text-xs">
        {capRemaining === null ? (
          'An active membership is required to bank Buzz.'
        ) : bankableNow > 0 ? (
          <>
            You can bank up to{' '}
            <span className="inline-flex items-center font-bold">
              <CurrencyIcon currency={Currency.BUZZ} size={12} />
              {numberWithCommas(bankableNow)}
            </span>{' '}
            this month, the lower of your bankable Buzz and what is left of your cap.
          </>
        ) : held === 0 ? (
          'You have no Yellow or Green Buzz to bank.'
        ) : limitedBy === 'cap' ? (
          'You have reached your cap for this month.'
        ) : (
          'None of your Buzz is bankable right now.'
        )}
      </p>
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
    <div className="flex flex-col gap-1">
      <dl
        className="flex flex-col gap-0.5 text-xs"
        aria-label="How your bankable Buzz is worked out"
      >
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
          <dt>{sum.shortfall > 0 ? 'Shortfall to refill' : 'Bankable before your cap'}</dt>
          <dd className="tabular-nums">
            {numberWithCommas(sum.shortfall > 0 ? sum.shortfall : remaining)}
          </dd>
        </div>
      </dl>
      {sum.shortfall > 0 && (
        <p className="text-xs">
          You paid other users more than the rest of this sum covers. Your next{' '}
          <span className="inline-flex items-center font-bold">
            <CurrencyIcon currency={Currency.BUZZ} size={12} />
            {numberWithCommas(sum.shortfall)}
          </span>{' '}
          of bankable earnings refill this before any Buzz becomes bankable.
        </p>
      )}
    </div>
  );
}
