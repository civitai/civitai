import { Group, Text } from '@mantine/core';
import type { MantineFontSize } from '@mantine/core';
import { CurrencyIcon } from '~/components/Currency/CurrencyIcon';
import type { BuzzSpendType } from '~/shared/constants/buzz.constants';
import { CurrencyThemeConfig } from '~/shared/constants/currency-theme.constants';

/**
 * A Buzz amount on the author dashboards: the site's Buzz icon (coloured by Buzz type —
 * yellow, blue, green) and the number. Replaces the generic tabler bolt the revenue cards
 * used to draw, which carried no type colour at all.
 *
 * `testId` goes on the NUMBER, so a test can anchor the figure exactly
 * (`toHaveTextContent(/^7$/)`), and `<testId>-icon` on the icon, so a test can prove the
 * icon is the currency icon of the right type rather than any svg. Every figure also carries
 * `data-buzz-figure`, which is what lets a test assert that EVERY Buzz amount on a surface
 * has its icon.
 */

const ICON_SIZE: Record<string, number> = { xs: 12, sm: 14, md: 16, lg: 18, xl: 20 };

/** An unknown type string (the ledger is free text) falls back to yellow rather than crash. */
function buzzType(type: string | undefined): BuzzSpendType {
  return type && type in CurrencyThemeConfig.BUZZ.themes ? (type as BuzzSpendType) : 'yellow';
}

export function BuzzAmount({
  amount,
  type,
  size = 'sm',
  fw = 600,
  c,
  testId,
}: {
  amount: number;
  type?: string;
  size?: MantineFontSize;
  fw?: number;
  c?: string;
  testId?: string;
}) {
  const resolved = buzzType(type);
  return (
    <Group gap={2} wrap="nowrap" data-buzz-figure={resolved} style={{ display: 'inline-flex' }}>
      <CurrencyIcon
        currency="BUZZ"
        type={resolved}
        size={ICON_SIZE[size as string] ?? 16}
        aria-hidden
        data-testid={testId ? `${testId}-icon` : undefined}
      />
      <Text span size={size} fw={fw} c={c} data-testid={testId}>
        {amount.toLocaleString()}
      </Text>
    </Group>
  );
}
