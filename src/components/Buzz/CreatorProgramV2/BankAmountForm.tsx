import { Button } from '@mantine/core';
import { IconPigMoney } from '@tabler/icons-react';
import { CurrencyIcon } from '~/components/Currency/CurrencyIcon';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { Tooltip } from '~/components/MantineOverlays';
import { NumberInputWrapper } from '~/libs/form/components/NumberInputWrapper';
import type { BuzzSpendType } from '~/shared/constants/buzz.constants';
import { MIN_BANK_AMOUNT } from '~/shared/constants/creator-program.constants';
import { Currency } from '~/shared/utils/prisma/enums';
import { numberWithCommas } from '~/utils/number-helpers';

type Props = {
  buzzType: BuzzSpendType;
  amount: number;
  onAmountChange: (amount: number) => void;
  minBankable: number;
  maxBankable: number;
  canBank: boolean;
  banking: boolean;
  onBank: (amount: number) => void;
};

/** The Bank Buzz card's amount input, bank button and Max: the amount `onBank` gets is the one shown. */
export function BankAmountForm({
  buzzType,
  amount,
  onAmountChange,
  minBankable,
  maxBankable,
  canBank,
  banking,
  onBank,
}: Props) {
  return (
    <>
      <div className="flex items-end">
        <NumberInputWrapper
          label="Buzz"
          labelProps={{ className: 'hidden' }}
          leftSection={<CurrencyIcon currency={Currency.BUZZ} type={buzzType} size={18} />}
          value={amount ? amount : undefined}
          min={minBankable}
          max={maxBankable}
          disabled={!canBank}
          onChange={(value) => {
            onAmountChange(Math.min(Number(value ?? MIN_BANK_AMOUNT), maxBankable));
          }}
          styles={{
            input: {
              borderTopRightRadius: 0,
              borderBottomRightRadius: 0,
              border: 0,
            },
          }}
          step={1000}
          allowDecimal={false}
          clampToMax
        />
        <Tooltip
          label={canBank ? 'Bank now!' : 'Active membership required to bank'}
          position="top"
        >
          <LegacyActionIcon
            miw={40}
            variant="filled"
            color="lime.7"
            className="rounded-l-none"
            h={36}
            aria-label="Bank Buzz"
            loading={banking}
            disabled={!canBank || amount < minBankable || amount > maxBankable}
            onClick={() => onBank(amount)}
          >
            <IconPigMoney size={24} />
          </LegacyActionIcon>
        </Tooltip>
      </div>
      <Button
        size="compact-xs"
        variant="outline"
        disabled={!canBank || amount === maxBankable}
        onClick={() => onAmountChange(maxBankable)}
      >
        Max
      </Button>
      {canBank && maxBankable > 0 && maxBankable < minBankable && (
        <p className="text-xs text-dimmed">
          You need at least {numberWithCommas(minBankable)} Buzz in this account to bank.
        </p>
      )}
      {canBank &&
        maxBankable > 0 &&
        maxBankable === minBankable &&
        minBankable < MIN_BANK_AMOUNT && (
          <p className="text-xs text-dimmed">
            You can bank at most {numberWithCommas(maxBankable)} Buzz right now, under the{' '}
            {numberWithCommas(MIN_BANK_AMOUNT)} minimum, so only the full amount can be banked.
          </p>
        )}
    </>
  );
}
