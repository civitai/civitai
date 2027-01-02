import { Group, Text } from '@mantine/core';
import { IconAlertTriangle } from '@tabler/icons-react';

/** NowPayments pay_currency codes where small deposits lose dollars, not cents, in conversion. */
const HIGH_LOSS_COINS: Record<string, string> = {
  xmr: 'XMR',
  usdttrc20: 'USDT on Tron',
};

export function ConversionLossNotice({ code }: { code: string }) {
  const coin = HIGH_LOSS_COINS[code.toLowerCase()];
  if (!coin) return null;

  return (
    <Group gap="xs" wrap="nowrap" align="flex-start" data-testid="conversion-loss-notice">
      <IconAlertTriangle
        size={14}
        className="text-yellow-500"
        style={{ flexShrink: 0, marginTop: 2 }}
      />
      <Text size="xs" c="dimmed">
        Small deposits in {coin} can lose a few dollars to network and conversion costs, so you may
        get less Buzz than the rate suggests. USDC on Base usually loses less than 1%.
      </Text>
    </Group>
  );
}
