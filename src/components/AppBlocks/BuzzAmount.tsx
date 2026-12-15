import { Group, Text } from '@mantine/core';
import type { MantineFontSize } from '@mantine/core';
import { IconBolt } from '@tabler/icons-react';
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

/** The colour for a Buzz type the site has no theme for — neutral, never another type's. */
const UNTHEMED_COLOR = 'var(--mantine-color-gray-6)';

function isThemed(type: string): type is BuzzSpendType {
  return type in CurrencyThemeConfig.BUZZ.themes;
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * `type` omitted = a total that may mix types: the plain (yellow) Buzz icon, named "Buzz".
 * `type` given = that type's icon and colour, and its NAME in the accessible label — the
 * colour alone is invisible to a screen reader, and the per-type split under a fee total is
 * nothing but colour otherwise. A type with no theme (the ledger column is free text) is
 * drawn NEUTRAL and named by its own string, rather than silently passing for yellow.
 */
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
  const iconSize = ICON_SIZE[size as string] ?? 16;
  const iconTestId = testId ? `${testId}-icon` : undefined;
  const label = `${type ? `${capitalize(type)} Buzz` : 'Buzz'} ${amount.toLocaleString()}`;
  const themed = type === undefined || isThemed(type);
  return (
    <Group
      gap={2}
      wrap="nowrap"
      role="img"
      aria-label={label}
      data-buzz-figure={type ?? 'yellow'}
      style={{ display: 'inline-flex' }}
    >
      {themed ? (
        <CurrencyIcon
          currency="BUZZ"
          type={type as BuzzSpendType | undefined}
          size={iconSize}
          aria-hidden
          data-testid={iconTestId}
        />
      ) : (
        <IconBolt
          size={iconSize}
          color={UNTHEMED_COLOR}
          fill={UNTHEMED_COLOR}
          aria-hidden
          data-testid={iconTestId}
        />
      )}
      <Text span size={size} fw={fw} c={c} data-testid={testId}>
        {amount.toLocaleString()}
      </Text>
    </Group>
  );
}
