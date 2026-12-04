import { useState } from 'react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BankAmountForm } from '~/components/Buzz/CreatorProgramV2/BankAmountForm';
import type { BuzzSpendType } from '~/shared/constants/buzz.constants';
import { getBankCardLimits } from '~/shared/utils/creator-program.utils';
import { renderWithProviders } from '../../../../../test/component-setup';

const onBank = vi.fn();

type Account = {
  buzzType: BuzzSpendType;
  balance: number;
  bankableRemaining?: number;
  cap?: number;
  bankedThisMonth?: number;
};

/** The form as the Bank Buzz card wires it: limits from `getBankCardLimits`, amount held above. */
function Harness({
  buzzType,
  balance,
  bankableRemaining,
  cap = 100_000,
  bankedThisMonth = 0,
}: Account) {
  const [amount, setAmount] = useState(10_000);
  const { maxBankable, minBankable } = getBankCardLimits({
    accountBalances: [balance],
    selectedBalance: balance,
    cap,
    bankedThisMonth,
    bankableRemaining,
    hasActiveMembership: true,
  });
  return (
    <BankAmountForm
      buzzType={buzzType}
      amount={amount}
      onAmountChange={setAmount}
      minBankable={minBankable}
      maxBankable={maxBankable}
      canBank
      banking={false}
      onBank={onBank}
    />
  );
}

const input = () => page.getByRole('textbox');
const bankButton = () => page.getByRole('button', { name: 'Bank Buzz' });

async function typeAmount(value: string) {
  await userEvent.clear(input());
  await userEvent.type(input(), value);
  await userEvent.tab();
}

beforeEach(() => {
  onBank.mockClear();
});

// Green: a 200,000 balance with 60,000 bankable, the bankable amount being the limit.
// Yellow: a 50,000 balance under the same bankable amount, the balance being the limit.
describe.each([
  { buzzType: 'green', balance: 200_000, max: 60_000 },
  { buzzType: 'yellow', balance: 50_000, max: 50_000 },
] as const)('$buzzType Buzz', ({ buzzType, balance, max }) => {
  test('banks a partial amount as typed', async () => {
    renderWithProviders(
      <Harness buzzType={buzzType} balance={balance} bankableRemaining={60_000} />
    );
    await typeAmount('20000');
    await expect.element(input()).toHaveValue('20,000');
    await userEvent.click(bankButton());
    expect(onBank).toHaveBeenCalledWith(20_000);
  });

  test('Max banks the maximum', async () => {
    renderWithProviders(
      <Harness buzzType={buzzType} balance={balance} bankableRemaining={60_000} />
    );
    await userEvent.click(page.getByRole('button', { name: 'Max' }));
    await expect.element(input()).toHaveValue(max.toLocaleString('en-US'));
    await userEvent.click(bankButton());
    expect(onBank).toHaveBeenCalledWith(max);
  });

  test('an amount typed past the maximum shows and banks the maximum, without leaving the field', async () => {
    renderWithProviders(
      <Harness buzzType={buzzType} balance={balance} bankableRemaining={60_000} />
    );
    await userEvent.clear(input());
    await userEvent.type(input(), '600000');
    await expect.element(input()).toHaveValue(max.toLocaleString('en-US'));
    await userEvent.click(bankButton());
    expect(onBank).toHaveBeenCalledWith(max);
  });
});

describe('with less than the minimum deposit left', () => {
  // 8,000 of the 100,000 cap left.
  const account = { buzzType: 'green', balance: 200_000, bankedThisMonth: 92_000 } as const;

  test('says only the whole remainder can be banked, and Max banks it', async () => {
    renderWithProviders(<Harness {...account} />);
    await expect.element(page.getByText(/only the full amount can be banked/)).toBeInTheDocument();
    // The 10,000 the card starts at is over the 8,000 left, so it cannot be sent.
    await expect.element(bankButton()).toBeDisabled();

    await userEvent.click(page.getByRole('button', { name: 'Max' }));
    await expect.element(input()).toHaveValue('8,000');
    await userEvent.click(bankButton());
    expect(onBank).toHaveBeenCalledWith(8_000);
  });

  test('a balance under the minimum cannot bank, and says why', async () => {
    renderWithProviders(<Harness {...account} balance={6_000} bankedThisMonth={0} />);
    await expect
      .element(page.getByText('You need at least 10,000 Buzz in this account to bank.'))
      .toBeInTheDocument();
    await userEvent.click(page.getByRole('button', { name: 'Max' }));
    await expect.element(input()).toHaveValue('6,000');
    await expect.element(bankButton()).toBeDisabled();
  });

  test('the note stays hidden while the minimum can be met', async () => {
    renderWithProviders(<Harness {...account} bankedThisMonth={0} />);
    await expect.element(input()).toHaveValue('10,000');
    expect(page.getByText(/only the full amount can be banked/).query()).toBeNull();
  });
});
