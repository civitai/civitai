import { Group, Text } from '@mantine/core';
import type { MantineFontSize, MantineSize } from '@mantine/core';
import { IconBolt } from '@tabler/icons-react';
import { CURRENCY_ICON_SIZE } from '~/components/Currency/CurrencyBadge';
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

/** The colour for a Buzz figure no single theme describes — neutral, never another type's. */
const NEUTRAL_COLOR = 'var(--mantine-color-gray-6)';

function isThemed(type: string): type is BuzzSpendType {
  return type in CurrencyThemeConfig.BUZZ.themes;
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * Which icon, colour and accessible name a figure gets:
 *   - `type` given → that type;
 *   - else `byBuzzType` with ONE non-zero type → that type (an all-blue day is blue);
 *   - else `byBuzzType` with SEVERAL → `mixed`: a NEUTRAL icon, with the split spelled out in
 *     the accessible name and tooltip — a yellow icon there would claim it is all yellow;
 *   - else (no information) → the plain yellow Buzz icon, named just "Buzz".
 * A type with no site theme (the ledger column is free text) is drawn neutral and named by
 * its own string, rather than silently passing for yellow.
 */
function resolveFigure(
  amount: number,
  type: string | undefined,
  byBuzzType: Record<string, number> | undefined
): { kind: string; themed: BuzzSpendType | null; label: string } {
  const total = amount.toLocaleString();
  const parts = Object.entries(byBuzzType ?? {})
    .filter(([, buzz]) => buzz > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  const single = type ?? (parts.length === 1 ? parts[0][0] : undefined);
  if (single)
    return {
      kind: single,
      themed: isThemed(single) ? single : null,
      label: `${capitalize(single)} Buzz ${total}`,
    };
  if (parts.length > 1)
    return {
      kind: 'mixed',
      themed: null,
      label: `Buzz ${total}: ${parts
        .map(([t, buzz]) => `${capitalize(t)} ${buzz.toLocaleString()}`)
        .join(', ')}`,
    };
  return { kind: 'yellow', themed: 'yellow', label: `Buzz ${total}` };
}

export function BuzzAmount({
  amount,
  type,
  byBuzzType,
  size = 'sm',
  fw = 600,
  c,
  testId,
}: {
  amount: number;
  type?: string;
  /** The figure's per-type split, when known — decides the icon if `type` is not given. */
  byBuzzType?: Record<string, number>;
  size?: MantineFontSize;
  fw?: number;
  c?: string;
  testId?: string;
}) {
  const iconSize = CURRENCY_ICON_SIZE[size as MantineSize] ?? CURRENCY_ICON_SIZE.md;
  const iconTestId = testId ? `${testId}-icon` : undefined;
  const figure = resolveFigure(amount, type, byBuzzType);
  return (
    <Group
      gap={2}
      wrap="nowrap"
      role="img"
      aria-label={figure.label}
      title={figure.kind === 'mixed' ? figure.label : undefined}
      data-buzz-figure={figure.kind}
      style={{ display: 'inline-flex' }}
    >
      {figure.themed ? (
        <CurrencyIcon
          currency="BUZZ"
          type={figure.themed}
          size={iconSize}
          aria-hidden
          data-testid={iconTestId}
        />
      ) : (
        <IconBolt
          size={iconSize}
          color={NEUTRAL_COLOR}
          fill={NEUTRAL_COLOR}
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
