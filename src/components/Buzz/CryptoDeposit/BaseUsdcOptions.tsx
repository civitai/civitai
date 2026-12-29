import { Anchor, Stack, Text } from '@mantine/core';
import type { CurrencySelectionState } from './CurrencySelector';

interface Props {
  ticker: string;
  network: Pick<NonNullable<CurrencySelectionState['selectedNetwork']>, 'code' | 'network'> | null;
}

export function BaseUsdcOptions({ ticker, network }: Props) {
  // The selector defaults to USDCBASE before the payable networks load.
  if (
    ticker.toLowerCase() !== 'usdc' ||
    network?.network?.toLowerCase() !== 'base' ||
    network.code?.toLowerCase() !== 'usdcbase'
  )
    return null;

  return (
    <details>
      <summary className="cursor-pointer text-sm">Need USDC on Base?</summary>
      <Stack gap={6} mt="xs">
        <Text size="xs">
          Check the currency selector first. You may be able to deposit directly. If you need to
          convert, compare quotes on Bitpont. Bitpont may earn a fee on eligible routes. Check gas,
          fees and the minimum you’ll receive.
        </Text>
        <Text size="xs" fw={600}>
          Receive USDC in your own wallet. Never use your Buzz deposit address as the bridge
          recipient.
        </Text>
        <ul className="m-0 list-disc space-y-1 pl-5">
          <li>
            <Anchor
              size="sm"
              href="https://www.bitpont.com/swap/base/eth/usdc/#swap-workspace"
              target="_blank"
              rel="noopener noreferrer"
            >
              Swap ETH for USDC on Base
            </Anchor>
          </li>
          <li>
            <Anchor
              size="sm"
              href="https://www.bitpont.com/bridge/ethereum/usdc/base/usdc/#bridgeTicket"
              target="_blank"
              rel="noopener noreferrer"
            >
              Bridge USDC from Ethereum to Base
            </Anchor>
          </li>
          <li>
            <Anchor
              size="sm"
              href="https://www.bitpont.com/bridge/solana/usdc/base/usdc/#bridgeTicket"
              target="_blank"
              rel="noopener noreferrer"
            >
              Bridge USDC from Solana to Base
            </Anchor>
          </li>
          <li>
            <Anchor
              size="sm"
              href="https://www.bitpont.com/bridge/evm-56/usdc/base/usdc/#bridgeTicket"
              target="_blank"
              rel="noopener noreferrer"
            >
              Bridge Binance-Peg USDC from BNB Smart Chain to Base
            </Anchor>
          </li>
        </ul>
        <Text size="xs">
          Once USDC arrives, return here and check the network and minimum again. Send USDC on Base
          from your wallet as a separate transfer.
        </Text>
      </Stack>
    </details>
  );
}
